import { afterEach, expect, it, vi } from 'vitest';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { app, mockGateway, tempDir } from './helpers.js';
import { SweaterService } from '../src/core/sweater-service.js';
import { AuditLedger } from '../src/core/audit-ledger.js';
import * as locks from '../src/core/data-lock.js';
import { DemoGitHubClient } from '../src/connectors/github-connector.js';
import { GUARD_MS } from '../src/connectors/gateway-write.js';
import { folderConflictId, fileConflictId } from '../src/connectors/box-connector.js';

afterEach(()=>vi.restoreAllMocks());

it('refuses every operator mutation including rejection after zero-secret attestation fails',async()=>{
  const env:NodeJS.ProcessEnv={SWEATER_DATA_DIR:await tempDir(),SWEATER_MODE:'demo'};
  const service=new SweaterService(env);
  await service.init();
  const {actions,ledger}=await service.state();
  env.GITHUB_TOKEN='forbidden';
  for (const mutate of [()=>service.rejectAction(actions[0].id),()=>service.approveAction(actions[0].id),
    ()=>service.auditRepo('org/new','visitor'),()=>service.sync(),()=>service.sync(true)])
    await expect(mutate()).rejects.toMatchObject({status:503,code:'ZERO_SECRET_CHECK_FAILED'});
  expect(await service.state()).toMatchObject({actions,ledger,zeroSecrets:false});
});

async function gateways() {
  const calls:{path:string;body:string}[]=[];
  const mode = {improved:false,failSvg:false,failMarkdown:false};
  const base=await mockGateway(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks).toString();
    const path=req.url!;
    calls.push({path,body});
    const send=(data:unknown,status=200)=>{
      res.writeHead(status,{'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if (path.startsWith('/gh/')) {
      if (req.method==='POST') return send({number:391},201);
      if (path.endsWith('/readme')) return send({content:Buffer.from(mode.improved?'## Usage\n'+'help '.repeat(100):'').toString('base64')});
      if (path.endsWith('/workflows')) return send(mode.improved?[{name:'ci.yml'}]:[]);
      if (path.endsWith('/contents')) return send(mode.improved?[{name:'tests'}]:[]);
      if (path.includes('?')) return send([]);
      return send({private:false,stargazers_count:1,open_issues_count:0});
    }
    if (path==='/box/2.0/folders') return send({id:'900'},201);
    if (path==='/box/upload/files/content') {
      const svg=body.includes('filename="sweater_');
      if (svg ? mode.failSvg : mode.failMarkdown) return send({},503);
      return send({entries:[{id:svg?'901':'902'}]},201);
    }
    return send({},404);
  });
  const env:NodeJS.ProcessEnv={SWEATER_MODE:'auto',SWEATER_DEFAULT_REPOS:'org/repo',PATH:'',
    SWEATER_DATA_DIR:await tempDir(),GITHUB_GATEWAY_BASE_URL:base+'/gh',BOX_GATEWAY_BASE_URL:base+'/box'};
  return {env,mode,calls,uploads:(ext:string)=>calls.filter(c=>c.body.includes('.'+ext+'"'))};
}

it.each(['resume','kill'])('keeps the SQLite lock across a pause at the actual ledger write, then %s',async(exit)=>{
  const dir=await tempDir(), paused=join(dir,'paused'),resume=join(dir,'resume');
  const ledger=new AuditLedger(dir);
  await ledger.append('FIRST','test','before pause');
  const script=`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { AuditLedger } from './src/core/audit-ledger.ts';
    const [dir,paused,resume]=process.argv.slice(1);
    const write=fs.writeSync;
    fs.writeSync=function(fd,bytes,...args) {
      if (Buffer.isBuffer(bytes) && bytes.includes('CHILD_APPEND')) {
        fs.writeFileSync(paused,'ready');
        const flag=new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(resume)) Atomics.wait(flag,0,0,25);
      }
      return write(fd,bytes,...args);
    };
    syncBuiltinESMExports();
    await new AuditLedger(dir).append('CHILD_APPEND','test','held across pause');
  `;
  const worker=promisify(execFile)(process.execPath,
    ['--import','tsx','--input-type=module','-e',script,dir,paused,resume],
    {windowsHide:true,timeout:65000,env:{...process.env,TSX_DISABLE_CACHE:'1',TMP:dir,TEMP:dir,TMPDIR:dir}});
  const ended=worker.then(()=>null,(error:Error)=>error);
  try {
    await Promise.race([vi.waitFor(()=>readFile(paused),{timeout:25000,interval:100}),
      ended.then(e=>{throw e ?? Error('child exited before pause');})]);
    if (exit==='resume') await delay(15500); // Beyond the retired file lock's stale timeout.
    let entered=false;
    const contender=locks.withDataDirLock(dir,async()=>{
      entered=true;
      await ledger.appendLocked('SECOND','test','after child');
    });
    await delay(400);
    const stolen=entered;
    const start=performance.now();
    if(exit==='kill') worker.child.kill('SIGKILL');
    else await writeFile(resume,'go');
    const [error]=await Promise.all([ended,contender]);
    expect(stolen).toBe(false);
    expect(entered).toBe(true);
    if(exit==='kill') {
      expect(error).toBeTruthy();
      expect(performance.now()-start).toBeLessThan(12000);
    } else expect(error).toBeNull();
    const chain=await ledger.verifyDisk();
    expect(chain.ok).toBe(true);
    // The killed writer's prepared journal must be completed exactly once.
    expect(chain.entries.map(e=>e.event)).toEqual(['FIRST','CHILD_APPEND','SECOND']);
  } finally {
    if (worker.child.exitCode===null && !worker.child.killed) worker.child.kill('SIGKILL');
    await ended;
  }
},80000);

it('promotes restored pending and failed snapshots from an executed receipt on claim and on boot',async()=>{
  const {env,calls}=await gateways();
  const {service,dir}=await app(env);
  const file=join(dir,'state.json');
  const snapshot=JSON.parse(await readFile(file,'utf8'));
  const id=snapshot.actions[0].id;
  const done=await service.approveAction(id);
  for (const restart of [false,true]) {
    for (const status of ['pending','failed']) {
      snapshot.actions[0].status=status;
      await writeFile(file,JSON.stringify(snapshot));
      const worker=restart ? (await app(env)).service : service;
      if (restart) expect(JSON.parse(await readFile(file,'utf8')).actions[0].status).toBe('executed');
      await expect(worker.approveAction(id)).rejects.toMatchObject({status:409,code:'ACTION_ALREADY_EXECUTED'});
      expect(JSON.parse(await readFile(file,'utf8')).actions[0]).toMatchObject({id,status:'executed',result:done.result});
    }
  }
  expect(calls.filter(c=>c.path.endsWith('/issues'))).toHaveLength(1);
});

it.each(['empty','half-line','split UTF-8'])('completes the exact NDJSON suffix after a crash (%s)',async(stage)=>{
  const dir=await tempDir(),file=join(dir,'audit-ledger.ndjson'),journal=join(dir,'tx.journal.json');
  const env={SWEATER_DATA_DIR:dir,SWEATER_MODE:'demo',SWEATER_DEFAULT_REPOS:'one/repo'};
  const service=new SweaterService(env);
  if(stage!=='empty') await service.init();
  const before=stage==='empty'?Buffer.alloc(0):await readFile(file);
  const original=locks.atomicWrite;
  const stop=vi.spyOn(locks,'atomicWrite').mockImplementation(async(path,text)=>{
    if(path.endsWith('audit-ledger.hwm.json')) throw Error('simulated power loss');
    return original(path,text);
  });
  await expect(service.sync()).rejects.toThrow('simulated power loss');
  stop.mockRestore();
  const {tx}=JSON.parse(await readFile(journal,'utf8'));
  expect(tx.beforeBytes).toBe(before.length);
  expect(tx.epoch).toBe(JSON.parse(tx.state).epoch);
  const line=Buffer.from(tx.appendUtf8);
  const cut=stage==='empty'?0:stage==='half-line'?Math.floor(line.length/2):line.indexOf('·')+1;
  const torn=Buffer.concat([before,line.subarray(0,cut)]);
  const altered=Buffer.from(torn);
  if (altered.length) {
    altered[altered.length-1]^=1;
    await writeFile(file,altered);
    await expect(new SweaterService(env).init()).rejects.toThrow('AUDIT_CHAIN_INVALID');
    expect(await readFile(file)).toEqual(altered);
  }
  await writeFile(file,torn);
  const worker=new SweaterService(env);
  await worker.init();
  const recovered=await worker.ledger.verifyDisk();
  expect(recovered.ok).toBe(true);
  expect(recovered.entries.filter(e=>e.hash===tx.entry.hash)).toHaveLength(1);
  expect((await readFile(file)).subarray(0,before.length+line.length)).toEqual(Buffer.concat([before,line]));
  await expect(readFile(journal)).rejects.toMatchObject({code:'ENOENT'});
  await appendFile(file,'garbage');
  await expect(new SweaterService(env).init()).rejects.toThrow('AUDIT_CHAIN_INVALID');
});

it.each(['visit','auditRepo','state'])('recovers clients before %s after a failed demo-to-live state swap',async(first)=>{
  const {env,calls}=await gateways();
  env.SWEATER_MODE='demo';
  const service=new SweaterService(env);
  await service.init();
  env.SWEATER_MODE='auto';
  const original=locks.atomicWrite;
  const fault=vi.spyOn(locks,'atomicWrite').mockImplementation(async(path,text)=>{
    if(path.endsWith('state.json')) throw Error('upgrade state swap failed');
    return original(path,text);
  });
  await expect(service.sync()).rejects.toThrow('upgrade state swap failed');
  fault.mockRestore();
  expect(service.runtime.badge).toBe('SANDBOX DEMO');
  if(first==='visit') await service.visit();
  if(first==='state') expect((await service.state()).runtime.badge).toBe('LIVE: BOX + GITHUB');
  expect(await service.auditRepo('org/new','visitor')).toMatchObject({source:'github',score:18});
  const state=await service.state();
  expect(state.runtime.badge).toBe('LIVE: BOX + GITHUB');
  expect(state.visitorCount).toBe(first==='visit'?1:0);
  expect(calls.some(c=>c.path==='/gh/repos/org/new')).toBe(true);
  expect((await service.approveAction(state.actions[1].id)).result?.svg?.id).toBe('901');
});

it('freezes the 18-point SVG and Markdown when the audit becomes 52 points after a 503',async()=>{
  const {env,mode,uploads}=await gateways();
  const {service}=await app(env);
  const before=await service.state();
  expect(before.repos[0].score).toBe(18);
  const box=before.actions[1];
  if (box.kind!=='box_receipt_upload') throw Error('missing Box proposal');
  mode.failSvg=true;
  await expect(service.approveAction(box.id)).rejects.toThrow('BOX_HTTP_503');
  mode.failSvg=false;
  mode.improved=true;
  expect((await service.auditRepo('org/repo','visitor')).score).toBe(52);
  expect((await service.state()).actions.find(a=>a.id===box.id)?.payload).toEqual(box.payload);
  await expect(service.approveAction(box.id)).rejects.toThrow('UNCERTAIN_ACTION_CONFIRMATION_REQUIRED');
  await service.approveAction(box.id,{confirmUncertainRetry:true});
  expect(uploads('svg')).toHaveLength(2);
  for (const {body} of uploads('svg')) {
    expect(body).toContain(box.payload.svgContent);
    expect(body).toContain('>18</text>');
    expect(body.match(/<metadata>(.*)<\/metadata>/)?.[1]).toContain(box.id);
  }
  expect(uploads('md')[0].body).toContain(box.payload.receipt);
  expect(box.payload.receipt).toContain('18/100');
  expect(box.payload.receipt).toContain(box.id);
  expect(box.payload.receipt).not.toContain('52/100');
});

it('replays a committed issue receipt after state replacement fails and reconciles a legacy executing snapshot',async()=>{
  const {env,calls}=await gateways();
  const first=await app(env);
  const issue=(await first.service.state()).actions[0];
  const path='actions/'+issue.id+'/approve';
  const original=locks.atomicWrite;
  let executing='';
  const fault=vi.spyOn(locks,'atomicWrite').mockImplementation(async(file,text)=>{
    if (file.endsWith('state.json')) {
      const a=JSON.parse(text).actions[0];
      if (a.status==='executing') executing=text;
      if (a.status==='executed') throw Error('simulated crash before state rename');
    }
    return original(file,text);
  });
  expect((await first.post(path,{},first.key)).status).toBe(500);
  fault.mockRestore();
  const journal=JSON.parse(await readFile(join(first.dir,'tx.journal.json'),'utf8'));
  const receipt={actionId:issue.id,status:'executed',result:{issue:{number:391,url:expect.stringContaining('/issues/391')}}};
  expect(journal.tx.entry.metadata).toMatchObject(receipt);
  for(const legacy of [false,true]) {
    // The second pass exercises ledger-only reconciliation without the journal.
    if (legacy) await writeFile(join(first.dir,'state.json'),executing);
    const restarted=await app(env);
    const state=await restarted.service.state();
    expect(state.actions[0]).toMatchObject({id:issue.id,status:'executed',result:receipt.result});
    expect(state.ledger.entries.find(e=>e.event==='EXECUTED')?.metadata).toMatchObject(receipt);
    const duplicate=await restarted.post(path,{},restarted.key);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({error:'ACTION_ALREADY_EXECUTED'});
  }
  expect(calls.filter(c=>c.path.endsWith('/issues'))).toHaveLength(1);
});

it('rolls forward the exact logged line after a high-water mark failure and rejects unrelated disk changes',async()=>{
  const {service,dir}=await app();
  const log=join(dir,'audit-ledger.ndjson'), hwm=join(dir,'audit-ledger.hwm.json');
  const state=join(dir,'state.json'), journal=join(dir,'tx.journal.json');
  const old=await readFile(hwm,'utf8'), original=locks.atomicWrite;
  const fault=vi.spyOn(locks,'atomicWrite').mockImplementation(async(file,text)=>{
    if(file===hwm) throw new Error('stopped after NDJSON fsync');
    await original(file,text);
  });
  await expect(service.auditRepo('org/recovered','test')).rejects.toThrow('stopped after NDJSON fsync');
  fault.mockRestore();
  const {tx}=JSON.parse(await readFile(journal,'utf8'));
  expect(await readFile(hwm,'utf8')).toBe(old);
  expect((await readFile(log,'utf8')).endsWith(JSON.stringify(tx.entry)+'\n')).toBe(true);
  for (const file of [state,log,hwm]) {
    const bytes=await readFile(file);
    await appendFile(file,' ');
    await expect(app({SWEATER_DATA_DIR:dir})).rejects.toThrow('AUDIT_CHAIN_INVALID');
    await writeFile(file,bytes);
  }
  const restarted=await app({SWEATER_DATA_DIR:dir});
  const dashboard=await restarted.service.state();
  expect(dashboard.repos.some(r=>r.slug==='org/recovered')).toBe(true);
  expect(dashboard.ledger.entries.filter(e=>e.hash===tx.entry.hash)).toHaveLength(1);
  expect(dashboard.ledger.ok).toBe(true);
  await expect(readFile(journal)).rejects.toMatchObject({code:'ENOENT'});
  await writeFile(hwm,old);
  await expect(app({SWEATER_DATA_DIR:dir})).rejects.toThrow('AUDIT_CHAIN_INVALID');
});

it('checkpoints the folder and SVG before starting Markdown and skips them after crash recovery',async()=>{
  const {env,uploads,calls}=await gateways();
  const {service,dir}=await app(env);
  const id=(await service.state()).actions[1].id;
  const original=locks.atomicWrite;
  let seenFolder=false;
  const fault=vi.spyOn(locks,'atomicWrite').mockImplementation(async(file,text)=>{
    await original(file,text);
    if(file.endsWith('state.json')) {
      const a=JSON.parse(text).actions[1];
      if (a.result?.folder==='900' && !a.result.svg && !uploads('svg').length) seenFolder=true;
      if (a.result?.svg?.id==='901' && a.status==='executing') throw Error('crash after SVG');
    }
  });
  await expect(service.approveAction(id)).rejects.toThrow('crash after SVG');
  fault.mockRestore();
  expect(seenFolder).toBe(true);
  expect(uploads('md')).toHaveLength(0);
  expect(JSON.parse(await readFile(join(dir,'state.json'),'utf8')).actions[1].result.svg.id).toBe('901');
  const restarted=await app(env);
  const route='actions/'+id+'/approve';
  const active=(await restarted.service.state()).actions[1];
  expect(active.status).toBe('executing');
  vi.spyOn(Date,'now').mockReturnValue(active.leaseExpiresAt!+GUARD_MS+1);
  const denied=await restarted.post(route,{},restarted.key);
  expect(denied.status).toBe(409);
  expect(await denied.json()).toEqual({error:'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED'});
  expect((await restarted.post(route,{confirmUncertainRetry:true},restarted.key)).status).toBe(200);
  expect(uploads('svg')).toHaveLength(1);
  expect(uploads('md')).toHaveLength(1);
  expect(calls.filter(c=>c.path.endsWith('/folders'))).toHaveLength(1);
  const entry=(await restarted.service.state()).ledger.entries[0];
  expect(entry.metadata?.result).toMatchObject({folder:'900',svg:{id:'901'},markdown:{id:'902'}});
});

it('retains a partial receipt through FIFO eviction, disconnection and reconnection',async()=>{
  const {env,mode,uploads}=await gateways();
  const service=new SweaterService(env);
  await service.init();
  await service.auditRepo('org/custom','visitor');
  const box=(await service.state()).actions.find(a=>a.slug==='org/custom' && a.kind==='box_receipt_upload')!;
  mode.failMarkdown=true;
  await expect(service.approveAction(box.id)).rejects.toThrow('BOX_HTTP_503');
  const file=join(service.dir,'state.json'), state=JSON.parse(await readFile(file,'utf8'));
  for (let i=0;i<14;i++) state.repos.push({...state.repos[0],slug:'org/another-'+i});
  await writeFile(file,JSON.stringify(state));
  await service.auditRepo('org/new','visitor');
  expect((await service.state()).repos.some(r=>r.slug==='org/custom')).toBe(false);
  const base=env.BOX_GATEWAY_BASE_URL;
  delete env.BOX_GATEWAY_BASE_URL;
  await service.sync();
  expect((await service.state()).actions.find(a=>a.id===box.id)?.result?.svg?.id).toBe('901');
  await expect(service.approveAction(box.id,{confirmUncertainRetry:true})).rejects.toThrow('STALE_ACTION');
  env.BOX_GATEWAY_BASE_URL=base;
  mode.failMarkdown=false;
  await service.sync();
  expect((await service.approveAction(box.id,{confirmUncertainRetry:true})).result?.markdown?.id).toBe('902');
  expect(uploads('svg')).toHaveLength(1);
});

it('returns 409 for mixed-mode Box approval without ever contacting the real gateway',async()=>{
  const {env,calls}=await gateways();
  delete env.GITHUB_GATEWAY_BASE_URL;
  const {service,key,post}=await app(env);
  const {actions,repos}=await service.state();
  expect(repos[0].source).toBe('demo');
  expect(actions[1].live).toBe(false);
  const denied=await post('actions/'+actions[1].id+'/approve',{},key);
  expect(denied.status).toBe(409);
  expect(await denied.json()).toEqual({error:'MIXED_MODE_WRITE_BLOCKED'});
  expect(calls).toHaveLength(0);
});

it('isolates demo decisions from live proposals and retains live history during a demo reset',async()=>{
  const {env}=await gateways();
  env.SWEATER_MODE='demo';
  const service=new SweaterService(env);
  await service.init();
  const demo=(await service.state()).actions;
  await service.approveAction(demo[0].id);
  await service.rejectAction(demo[1].id);
  env.SWEATER_MODE='auto';
  await service.sync();
  const upgraded=(await service.state()).actions;
  const live=upgraded.filter(a=>a.live);
  expect(live.map(a=>a.status)).toEqual(['pending','pending']);
  expect(upgraded.filter(a=>!a.live).map(a=>a.status)).toEqual(['executed','rejected']);
  await service.approveAction(live[0].id);
  await service.rejectAction(live[1].id);
  await expect(service.sync(true)).rejects.toThrow('RESET_DEMO_ONLY');
  env.SWEATER_MODE='demo';
  await service.sync();
  await service.sync(true);
  const reset=await service.state();
  expect(reset.actions.filter(a=>a.live).map(a=>a.status)).toEqual(['executed','rejected']);
  expect(reset.actions.filter(a=>!a.live).map(a=>a.status)).toEqual(['pending','pending']);
});

it('rejects an upgrade during execution and refreshes completely after the claim is released',async()=>{
  const {env}=await gateways();
  env.SWEATER_MODE='demo';
  const service=new SweaterService(env);
  await service.init();
  let entered!:()=>void,release!:()=>void;
  const blocked=new Promise<void>(done=>{release=done;});
  const started=new Promise<void>(done=>{entered=done;});
  vi.spyOn(DemoGitHubClient.prototype,'createIssue').mockImplementation(async()=>{
    entered(); await blocked; return {number:1,status:201,demo:true};
  });
  const id=(await service.state()).actions[0].id;
  const running=service.approveAction(id);
  try {
    await started;
    env.SWEATER_MODE='auto';
    await expect(service.sync()).rejects.toThrow('ACTION_ALREADY_EXECUTING');
    const state=await service.state();
    expect(state.runtime.github).toBeNull();
    expect(state.repos[0].source).toBe('demo');
  } finally {release();await running;}
  await service.sync();
  expect((await service.state()).repos[0]).toMatchObject({source:'github',score:18});
});

it('preserves the confirmation requirement after a connection reset and restoration of a draft',async()=>{
  const {service,dir}=await app();
  const file=join(dir,'state.json'),before=await readFile(file);
  const id=(await service.state()).actions[0].id;
  const create=vi.spyOn(DemoGitHubClient.prototype,'createIssue').mockRejectedValueOnce(
    Object.assign(new Error('connection reset'),{code:'ECONNRESET'}));
  await expect(service.approveAction(id)).rejects.toThrow('GATEWAY_UNAVAILABLE');
  expect((await service.state()).actions[0].status).toBe('uncertain');
  await writeFile(file,before);
  await expect(service.approveAction(id)).rejects.toMatchObject({status:409,code:'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED'});
  expect(create).toHaveBeenCalledTimes(1);
});

it('rechecks the startup attestation before any visitor read',async()=>{
  const {env,calls}=await gateways();
  const service=new SweaterService(env);
  await service.init();
  env.GH_TOKEN='forbidden';
  const count=calls.length;
  await expect(service.auditRepo('org/new','visitor')).rejects.toThrow('ZERO_SECRET_CHECK_FAILED');
  expect(calls).toHaveLength(count);
});

it('rejects non-array folder conflicts and refuses ambiguous or mismatched IDs for both types',()=>{
  const body=(conflicts:unknown)=>({context_info:{conflicts}});
  const folder={id:'1',type:'folder',name:'here'};
  const file={id:'2',type:'file',name:'here'};
  expect(()=>folderConflictId(body(folder),'here')).toThrow('BOX_CONFLICT_TYPE_MISMATCH');
  expect(fileConflictId(body(file),'here')).toBe('2');
  for (const [match,entry] of [[folderConflictId,folder],[fileConflictId,file]] as const) {
    expect(()=>match(body([entry,{...entry,id:'3'}]),'here')).toThrow('BOX_CONFLICT_AMBIGUOUS');
    expect(()=>match(body([entry]),'elsewhere')).toThrow('BOX_CONFLICT_TYPE_MISMATCH');
    expect(match(body([entry,entry,{...entry,id:'3',name:'elsewhere'}]),'here')).toBe(entry.id);
  }
});

it('rejects nameless Box 409 candidates for both folder and file shapes',()=>{
  const folder={id:'42',type:'folder'},file={id:'43',type:'file'};
  const body=(conflicts:unknown)=>({context_info:{conflicts}});
  expect(()=>folderConflictId(body([folder]),'receipts')).toThrow('BOX_CONFLICT_TYPE_MISMATCH');
  for (const entry of [file,[file],{...file,name:42}])
    expect(()=>fileConflictId(body(entry),'a.svg')).toThrow('BOX_CONFLICT_TYPE_MISMATCH');
});

it('does not hash the chain again on warm appends but detects changes by other instances',async()=>{
  const dir=await tempDir(), ledger=new AuditLedger(dir);
  const inspect=vi.spyOn(ledger,'inspectLocked');
  for(let i=0;i<4;i++) await ledger.append('TEST','tester',String(i));
  expect(inspect).toHaveBeenCalledTimes(1);
  await new AuditLedger(dir).append('OTHER','tester','other worker');
  await ledger.append('TEST','tester','again');
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(await ledger.verifyDisk()).toMatchObject({ok:true,count:6});
  expect(inspect).toHaveBeenCalledTimes(3);
});

it('pins a certificate to the version in the preview and rejects stale download versions',async()=>{
  const {env,mode}=await gateways();
  const {service,get}=await app(env);
  const audit=(await service.state()).repos[0];
  const url='repos/org/repo/sweater.svg?v='+encodeURIComponent(audit.auditedAt);
  expect(await (await get(url)).text()).toContain(audit.auditedAt);
  await service.sync();
  expect((await get(url)).status).toBe(200);
  mode.improved=true;
  await service.auditRepo('org/repo','visitor');
  expect((await get(url)).status).toBe(409);
  expect((await service.state()).repos[0].auditedAt).not.toBe(audit.auditedAt);
});
