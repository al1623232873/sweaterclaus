import { open, readFile, readdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as locks from '../src/core/data-lock.js';
import { AuditLedger } from '../src/core/audit-ledger.js';
import { SweaterService } from '../src/core/sweater-service.js';
import { DemoGitHubClient } from '../src/connectors/github-connector.js';
import { CLAIM_LEASE_MS,GUARD_MS } from '../src/connectors/gateway-write.js';
import { app, mockGateway, tempDir } from './helpers.js';

vi.mock('node:fs/promises',async importOriginal=>{
  const fs=await importOriginal<typeof import('node:fs/promises')>();
  return {...fs,open:vi.fn(fs.open)};
});
afterEach(()=>vi.restoreAllMocks());

it('respects the full claim guard after a lock release failure, then allows confirmed recovery',async()=>{
  const {service,dir}=await app();
  const {id}=(await service.state()).actions[0];
  const create=vi.spyOn(DemoGitHubClient.prototype,'createIssue');
  const original=DatabaseSync.prototype.exec;
  const fault=vi.spyOn(DatabaseSync.prototype,'exec').mockImplementation(function(this:DatabaseSync,sql){
    if (sql==='COMMIT') throw Error('release I/O error');
    return original.call(this,sql);
  });
  await expect(service.approveAction(id)).rejects.toThrow('release I/O error');
  fault.mockRestore();
  const claim=JSON.parse(await readFile(join(dir,'state.json'),'utf8')).actions[0];
  expect(claim.status).toBe('executing');
  expect(create).not.toHaveBeenCalled();
  const clock=vi.spyOn(Date,'now').mockReturnValue(claim.leaseExpiresAt+GUARD_MS);
  await expect(service.approveAction(id,{confirmUncertainRetry:true})).rejects.toMatchObject({status:409,code:'ACTION_ALREADY_EXECUTING'});
  clock.mockReturnValue(claim.leaseExpiresAt+GUARD_MS+1);
  expect((await service.state()).actions[0].status).toBe('uncertain');
  await expect(service.approveAction(id)).rejects.toMatchObject({status:409,code:'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED'});
  await service.approveAction(id,{confirmUncertainRetry:true});
  expect(create).toHaveBeenCalledTimes(1);
});

it('imports the previous epoch, ignores legacy PID files and fences callbacks outside the transaction',async()=>{
  const dir=await tempDir();
  await writeFile(join(dir,'.sweaterclaus.epoch'),'18');
  await writeFile(join(dir,'.sweaterclaus.lock'),process.ppid+':legacy');
  const first=await locks.withDataDirLock(dir,()=>locks.assertLockOwned(dir));
  expect(first).toBe(19);
  expect(()=>locks.assertLockOwned(dir)).toThrow('LOCK_LOST');
  expect(await locks.withDataDirLock(dir,()=>locks.assertLockOwned(dir))).toBe(20);
});

it('rolls back a failed SQLite transaction and closes its handle',async()=>{
  const dir=await tempDir();
  await expect(locks.withDataDirLock(dir,async()=>{
    expect(locks.assertLockOwned(dir)).toBe(1);
    throw Error('abort');
  })).rejects.toThrow('abort');
  expect(await locks.withDataDirLock(dir,()=>locks.assertLockOwned(dir))).toBe(1);
  expect(await readdir(dir)).toEqual(['.sweaterclaus.lock.sqlite']);
});

it('cleans up failed atomic writes and failed renames',async()=>{
  const dir=await tempDir();
  const failWrite=async(path:string)=>{
    const file=await open(path,'wx');
    vi.spyOn(file,'writeFile').mockRejectedValueOnce(new Error('disk full'));
    return file;
  };
  vi.mocked(open).mockImplementationOnce(path=>failWrite(String(path)));
  await expect(locks.atomicWrite(join(dir,'state.json'),'{}')).rejects.toThrow('disk full');
  await expect(locks.atomicWrite(dir,'{}')).rejects.toThrow();
  expect((await readdir(join(dir,'..'))).some(name=>name.startsWith(dir.split(/[\\/]/).at(-1)+'.'))).toBe(false);
  expect(await readdir(dir)).toEqual([]);
  expect(await locks.withDataDirLock(dir,()=>true)).toBe(true);
});

it('recovers orphaned approvals at boot and on a later disk reload without issuing a write',async()=>{
  const {service,dir}=await app();
  const path=join(dir,'state.json');
  const seed=async(index:number)=>{
    const state=JSON.parse(await readFile(path,'utf8'));
    Object.assign(state.actions[index],{status:'executing',startedAt:new Date(Date.now()-CLAIM_LEASE_MS-GUARD_MS-1).toISOString(),
      ownerInstanceId:'previous-server',ownerPid:process.pid});
    await writeFile(path,JSON.stringify(state));
    return state.actions[index].id;
  };
  const issue=await seed(0);
  const restarted=await app({SWEATER_DATA_DIR:dir});
  const warning=expect.stringContaining('uncertain');
  expect((await restarted.service.state()).actions[0]).toMatchObject({id:issue,status:'uncertain',error:warning});
  const box=await seed(1);
  expect((await service.state()).actions[1]).toMatchObject({id:box,status:'uncertain',error:warning});
  expect((await service.state()).ledger.entries.filter(e=>e.event==='INTERRUPTED')).toHaveLength(2);
  const denied=await restarted.post('actions/'+issue+'/approve');
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({error:'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED'});
  expect((await restarted.post('actions/'+issue+'/approve',{confirmUncertainRetry:'true'})).status).toBe(409);
  expect((await restarted.post('actions/'+issue+'/approve',{confirmUncertainRetry:true})).status).toBe(200);
  expect((await restarted.service.rejectAction(box)).status).toBe('rejected');
});

it('skips a busy oldest custom repo and evicts the next one with differently cased actions',async()=>{
  const {dir,service}=await app({SWEATER_DEFAULT_REPOS:'default/one'});
  const path=join(dir,'state.json'), state=JSON.parse(await readFile(path,'utf8'));
  for (let i=0;i<15;i++) {
    state.repos.push({...state.repos[0],slug:'custom/item'+i});
    state.actions.push({...state.actions[0],slug:'CUSTOM/Item'+i,id:'custom-'+i});
  }
  await writeFile(path,JSON.stringify(state));
  let release!:()=>void, entered!:()=>void;
  const wait=new Promise<void>(done=>{release=done;});
  const started=new Promise<void>(done=>{entered=done;});
  vi.spyOn(DemoGitHubClient.prototype,'createIssue').mockImplementation(async()=>{
    entered(); await wait; return {demo:true,status:201,number:101};
  });
  const write=service.approveAction('custom-0');
  try {
    await started;
    const active=(await service.state()).actions.find(a=>a.id==='custom-0');
    expect(active).toMatchObject({status:'executing',ownerInstanceId:service.instanceId,startedAt:expect.any(String)});
    await service.auditRepo('custom/newest','visitor');
    const next=await service.state();
    expect(next.repos.map(r=>r.slug)).toContain('custom/item0');
    expect(next.repos.map(r=>r.slug)).not.toContain('custom/item1');
    expect(next.repos.map(r=>r.slug)).toContain('custom/newest');
    expect(next.actions.some(a=>a.id==='custom-1')).toBe(false);
  } finally { release(); await write; }
  expect((await service.state()).actions.find(a=>a.id==='custom-0')?.status).toBe('executed');
});

it('expires a stale approval even when the foreign PID was reused',async()=>{
  const {dir,service}=await app();
  const path=join(dir,'state.json'), state=JSON.parse(await readFile(path,'utf8'));
  Object.assign(state.actions[0],{status:'executing',ownerPid:process.ppid,ownerInstanceId:'gone',
    startedAt:new Date(Date.now()-600000).toISOString()});
  await writeFile(path,JSON.stringify(state));
  expect((await service.state()).actions[0]).toMatchObject({status:'uncertain',error:expect.stringContaining('uncertain')});
});

it('keeps both Box IDs and suppresses duplicate proposals across case variants',async()=>{
  const {service}=await app({SWEATER_DEFAULT_REPOS:'Org/Tool,org/tool'});
  const box=(await service.state()).actions[1];
  const done=await service.approveAction(box.id);
  expect(done.result?.markdown?.id).toBeTruthy();
  expect(done.result?.svg?.id).toBeTruthy();
  expect((await service.auditRepo('ORG/TOOL','visitor')).slug).toBe('Org/Tool');
  const next=await service.state();
  expect(next.repos).toHaveLength(1);
  expect(next.actions).toHaveLength(2);
  expect(next.actions[1]).toEqual(done);
});

it('publishes an auto upgrade only after persistence and purges demo data even when live reads fail',async()=>{
  const dir=await tempDir();
  const env:NodeJS.ProcessEnv={SWEATER_MODE:'auto',PATH:'',SWEATER_DATA_DIR:dir,SWEATER_DEFAULT_REPOS:'org/tool'};
  const service=new SweaterService(env);
  await service.init();
  const first=await service.state();
  const endpoint=await mockGateway((_req,res)=>{res.writeHead(404);res.end('{}');});
  env.GITHUB_GATEWAY_BASE_URL=endpoint+'/gh';
  env.BOX_GATEWAY_BASE_URL=endpoint+'/box';
  const original=locks.atomicWrite;
  const failure=vi.spyOn(locks,'atomicWrite').mockImplementation(async(path,text)=>{
    if (path.endsWith('tx.journal.json')) throw new Error('simulated disk failure');
    return original(path,text);
  });
  await expect(service.sync()).rejects.toThrow('simulated disk failure');
  failure.mockRestore();
  const unchanged=await service.state();
  expect(unchanged.runtime).toEqual(first.runtime);
  expect(unchanged.warnings).toEqual(first.warnings);
  expect(unchanged.actions).toEqual(first.actions);
  await service.auditRepo('custom/fixture','visitor');
  const archived=await service.approveAction(first.actions[1].id);
  expect(archived.result?.svg?.demo).toBe(true);
  await service.sync();
  const updated=await service.state();
  expect(updated.runtime.badge).toBe('LIVE: BOX + GITHUB');
  expect(updated.warnings[0]).toContain('GITHUB_HTTP_404');
  expect(updated.repos).toEqual([]);
  expect(updated.actions).toEqual([archived]);
  await expect(service.auditRepo('custom/fixture','visitor')).rejects.toThrow('GITHUB_HTTP_404');
});

it('blocks real Box writes for custom and default simulated audits when only Box connects',async()=>{
  const env:NodeJS.ProcessEnv={SWEATER_MODE:'auto',PATH:'',SWEATER_DATA_DIR:await tempDir(),SWEATER_DEFAULT_REPOS:'org/one'};
  const service=new SweaterService(env);
  await service.init();
  await service.auditRepo('org/two','visitor');
  env.BOX_GATEWAY_BASE_URL='http://localhost/box';
  await service.sync();
  const state=await service.state();
  expect(state.repos).toHaveLength(2);
  expect(state.actions.filter(a=>a.live)).toEqual([]);
  for (const action of state.actions.filter(a=>a.kind==='box_receipt_upload'))
    await expect(service.approveAction(action.id)).rejects.toThrow('MIXED_MODE_WRITE_BLOCKED');
});

it.each([0,1])('keeps the last verified ledger usable after a failed journal write with %i prior entries',async(count)=>{
  const dir=await tempDir(), ledger=new AuditLedger(dir);
  if (count) await ledger.append('SYNC','system','first');
  const before=await ledger.verifyDisk();
  vi.spyOn(locks,'atomicWrite').mockRejectedValueOnce(new Error('journal failed'));
  await expect(ledger.append('ABORT','test','uncommitted')).rejects.toThrow('journal failed');
  expect(await ledger.verifyDisk()).toEqual(before);
  expect((await ledger.append('RECOVER','test','success')).seq).toBe(count+1);
  expect(await new AuditLedger(dir).verifyIntegrity()).toBe(true);
});

it('caches only verified dashboard summaries and checks both file signatures',async()=>{
  const {service,dir,get}=await app();
  const inspect=vi.spyOn(service.ledger,'inspectLocked');
  const state=async()=> (await (await get('state')).json()).ledger;
  expect((await state()).ok).toBe(true);
  expect((await state()).ok).toBe(true);
  expect(inspect).toHaveBeenCalledTimes(0);
  await get('audit/verify');
  await get('audit/verify');
  expect(inspect).toHaveBeenCalledTimes(2);
  await state();
  const mark=join(dir,'audit-ledger.hwm.json');
  const saved=await readFile(mark,'utf8');
  await writeFile(mark,'{}');
  expect((await state()).ok).toBe(false);
  await writeFile(mark,saved);
  expect((await state()).ok).toBe(true);
  await writeFile(join(dir,'audit-ledger.ndjson'),'incomplete\n');
  expect((await state()).ok).toBe(false);
});
