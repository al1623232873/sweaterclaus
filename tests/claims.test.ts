import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach,expect,it,vi } from 'vitest';
import { SweaterService } from '../src/core/sweater-service.js';
import { assertLockOwned,withDataDirLock } from '../src/core/data-lock.js';
import { LiveSpritesGitHubClient } from '../src/connectors/github-connector.js';
import { LiveSpritesBoxClient } from '../src/connectors/box-connector.js';
import { CLAIM_LEASE_MS,GUARD_MS } from '../src/connectors/gateway-write.js';
import { app,mockGateway,tempDir } from './helpers.js';

afterEach(()=>vi.restoreAllMocks());

async function fixture() {
  const mode={issue:201,markdown:201,version:false,versionId:'901',stars:1,holdIssue:undefined as Promise<void>|undefined};
  const calls={issues:0,folders:0,svg:0,markdown:0,versions:0};
  const base=await mockGateway(async(req,res)=>{
    const send=(code:number,data:unknown)=>{
      res.writeHead(code,{'Content-Type':'application/json'});
      res.end(JSON.stringify(data));
    };
    if(req.method!=='POST') return send(200,req.url==='/gh/repos/org/repo'?{private:false,stargazers_count:mode.stars}:[]);
    const chunks:Buffer[]=[];
    for await(const chunk of req) chunks.push(chunk);
    const body=Buffer.concat(chunks).toString();
    if(req.url?.endsWith('/issues')) {
      calls.issues++;
      if(calls.issues===1) await mode.holdIssue;
      return send(mode.issue,{number:1});
    }
    if(req.url==='/box/2.0/folders') {
      calls.folders++;
      return send(201,{id:'900'});
    }
    if(req.url==='/box/upload/files/901/content') {
      calls.versions++;
      return send(201,{entries:[{id:mode.versionId}]});
    }
    if(req.url==='/box/upload/files/content') {
      if(body.includes('.svg"')) {
        calls.svg++;
        if(mode.version) return send(409,{context_info:{conflicts:{name:body.match(/filename="([^"]+)"/)?.[1],id:'901',type:'file'}}});
        return send(201,{entries:[{id:'901'}]});
      }
      calls.markdown++;
      return send(mode.markdown,{entries:[{id:'902'}]});
    }
    send(404,{});
  });
  const dir=await tempDir();
  const env={SWEATER_DATA_DIR:dir,SWEATER_DEFAULT_REPOS:'org/repo',SWEATER_MODE:'live',
    GITHUB_GATEWAY_BASE_URL:base+'/gh',BOX_GATEWAY_BASE_URL:base+'/box'};
  const service=new SweaterService(env);
  await service.init();
  const [issue,box]=(await service.state()).actions;
  return {env,dir,service,calls,mode,issue,box,file:join(dir,'state.json')};
}

it('keeps an in-flight POST owned across worker threads sharing a PID and separate module memory',async()=>{
  const {env,service,dir,issue,calls,mode}=await fixture();
  const worker=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{
      const {tsImport}=await import('tsx/esm/api');
      const {SweaterService}=await tsImport('../src/core/sweater-service.ts',workerData.parent);
      const service=new SweaterService(workerData.env);
      parentPort.once('message',async ({id,expires})=>{
        Date.now=()=>expires-59000;
        await service.init();
        const action=(await service.state()).actions.find(a=>a.id===id);
        try {
          await service.approveAction(id,{confirmUncertainRetry:true});
          parentPort.postMessage({duplicate:true});
        } catch(e) {
          parentPort.postMessage({pid:process.pid,status:action.status,code:e.code,http:e.status});
        }
      });
      parentPort.postMessage('ready');
    })();
  `,{eval:true,execArgv:[],workerData:{env,parent:import.meta.url},
    env:{...process.env,TSX_DISABLE_CACHE:'1',TMP:dir,TEMP:dir,TMPDIR:dir}});
  let release!:()=>void;
  mode.holdIssue=new Promise<void>(done=>{release=done;});
  try {
    await once(worker,'message');
    const first=service.approveAction(issue.id);
    try {
      await vi.waitFor(()=>expect(calls.issues).toBe(1),{timeout:10000});
      const active=(await service.state()).actions[0];
      const result=once(worker,'message');
      worker.postMessage({id:issue.id,expires:active.leaseExpiresAt});
      expect((await result)[0]).toEqual({pid:process.pid,status:'executing',code:'ACTION_ALREADY_EXECUTING',http:409});
    } finally {
      release();
      expect((await first).status).toBe('executed');
    }
    expect(calls.issues).toBe(1);
    expect((await service.ledger.verifyDisk()).ok).toBe(true);
  } finally {await worker.terminate();}
});

it.each(['reject','retry'])('stops an executor paused before dispatch after a second instance takes over to %s',async(choice)=>{
  const {service,env,issue,calls}=await fixture();
  const other=new SweaterService(env);
  await other.init();
  let resume!:()=>void,entered!:()=>void;
  const paused=new Promise<void>(done=>{entered=done;});
  const wait=new Promise<void>(done=>{resume=done;});
  const original=LiveSpritesGitHubClient.prototype.createIssue;
  vi.spyOn(LiveSpritesGitHubClient.prototype,'createIssue').mockImplementationOnce(async function(this:LiveSpritesGitHubClient,...args){
    entered();
    await wait;
    return original.apply(this,args);
  });
  const first=service.approveAction(issue.id);
  await paused;
  const active=(await other.state()).actions[0];
  expect(active.claim).toBeTruthy();
  const expiry=active.leaseExpiresAt!;
  expect(expiry-Date.parse(active.startedAt!)).toBe(CLAIM_LEASE_MS);
  const clock=vi.spyOn(Date,'now').mockReturnValue(expiry+GUARD_MS);
  try {
    expect((await other.state()).actions[0].status).toBe('executing');
    clock.mockReturnValue(expiry+GUARD_MS+1);
    expect((await other.state()).actions[0].status).toBe('uncertain');
    if(choice==='reject') await other.rejectAction(issue.id);
    else {
      const second=await other.approveAction(issue.id,{confirmUncertainRetry:true});
      expect(second.claim).not.toBe(active.claim);
    }
    expect(calls.issues).toBe(choice==='reject'?0:1);
  } finally {
    resume();
    await expect(first).rejects.toMatchObject({status:409,code:'STALE_ACTION'});
  }
  expect(calls.issues).toBe(choice==='reject'?0:1);
  expect((await service.state()).actions[0].status).toBe(choice==='reject'?'rejected':'executed');
  expect((await service.ledger.verifyDisk()).ok).toBe(true);
});

it('checks disk ownership before fetch even with time remaining on the original lease',async()=>{
  const {service,issue,file,calls}=await fixture();
  const original=LiveSpritesGitHubClient.prototype.createIssue;
  vi.spyOn(LiveSpritesGitHubClient.prototype,'createIssue').mockImplementationOnce(async function(this:LiveSpritesGitHubClient,...args){
    const data=JSON.parse(await readFile(file,'utf8'));
    data.actions[0].claim='a-different-owner';
    await writeFile(file,JSON.stringify(data));
    return original.apply(this,args);
  });
  await expect(service.approveAction(issue.id)).rejects.toMatchObject({status:409,code:'STALE_ACTION'});
  expect(calls.issues).toBe(0);
});

it('uses a separate lease check for the Box version POST and bounds the initial timeout',async()=>{
  const {env,mode,calls}=await fixture();
  const box=new LiveSpritesBoxClient(env.BOX_GATEWAY_BASE_URL);
  mode.version=true;
  const now=Date.now();
  vi.spyOn(Date,'now').mockReturnValue(now);
  const timeout=vi.spyOn(AbortSignal,'timeout');
  const check=vi.fn()
    .mockResolvedValueOnce({leaseExpiresAt:now+16000,timeoutMs:20000})
    .mockResolvedValueOnce({leaseExpiresAt:now+GUARD_MS,timeoutMs:14000});
  await expect(box.uploadFile('900','a.svg',new Blob(['svg']),check)).rejects.toMatchObject({status:409,code:'STALE_ACTION'});
  expect(check).toHaveBeenCalledTimes(2);
  expect(timeout).toHaveBeenCalledWith(14000);
  expect(calls.svg).toBe(1);
  expect(calls.versions).toBe(0);
});

it('stops a Box archive when version 901 responds with file ID 909',async()=>{
  const {service,mode,box,calls}=await fixture();
  mode.version=true;
  mode.versionId='909';
  await expect(service.approveAction(box.id)).rejects.toMatchObject({status:502,code:'BOX_INVALID_UPLOAD_RESPONSE'});
  const action=(await service.state()).actions.find(a=>a.id===box.id)!;
  expect(action).toMatchObject({status:'uncertain',result:{folder:'900'}});
  expect(action.result?.svg).toBeUndefined();
  await expect(service.approveAction(box.id)).rejects.toThrow('UNCERTAIN_ACTION_CONFIRMATION_REQUIRED');
  expect(calls).toMatchObject({folders:1,svg:1,versions:1,markdown:0});
});

it('does not reclaim a foreign claim until strictly after the guard even if its PID has exited',async()=>{
  const {service,file}=await fixture();
  const snapshot=JSON.parse(await readFile(file,'utf8'));
  const expiry=Date.now()+CLAIM_LEASE_MS;
  Object.assign(snapshot.actions[0],{status:'executing',ownerPid:2147483646,ownerInstanceId:'another-worker',
    startedAt:new Date(expiry-CLAIM_LEASE_MS).toISOString(),claim:'old',leaseExpiresAt:expiry});
  await writeFile(file,JSON.stringify(snapshot));
  const time=vi.spyOn(Date,'now').mockReturnValue(expiry+GUARD_MS);
  expect((await service.state()).actions[0].status).toBe('executing');
  time.mockReturnValue(expiry+GUARD_MS+1);
  expect((await service.state()).actions[0].status).toBe('uncertain');
});

it.each(['executed','rejected','uncertain','partial'])('recovers a missing v2 %s decision over a different v1 draft ID',async(outcome)=>{
  const {env,service,file,issue,box,mode,calls}=await fixture();
  const partial=outcome==='partial';
  const old=partial?box:issue;
  const pending=await readFile(file);
  mode.stars=2;
  await service.auditRepo('org/repo','visitor');
  const v2=(await service.state()).actions.find(a=>a.kind===old.kind)!;
  expect(v2.id).not.toBe(old.id);
  expect(v2.auditedAt).not.toBe(old.auditedAt);
  if(outcome==='rejected') await service.rejectAction(v2.id);
  if(outcome==='executed') await service.approveAction(v2.id);
  if(outcome==='uncertain') {
    mode.issue=504;
    await expect(service.approveAction(v2.id)).rejects.toThrow('GITHUB_HTTP_504');
  }
  if(partial) {
    mode.markdown=403;
    await expect(service.approveAction(v2.id)).rejects.toThrow('BOX_HTTP_403');
  }
  const events=(await service.ledger.verifyDisk()).entries.filter(e=>e.metadata?.actionId===v2.id);
  expect(events.filter(e=>e.metadata?.payload)).toHaveLength(1);
  const payloadHash=createHash('sha256').update(JSON.stringify(v2.payload)).digest('hex');
  for(const {metadata} of events) expect(metadata).toMatchObject({
    slug:v2.slug,kind:v2.kind,live:true,gatewayFingerprint:v2.gatewayFingerprint,
    payloadHash,title:expect.any(String),target:v2.target,result:expect.any(Object),
  });
  const before={...calls};
  let worker=service;
  for(const path of ['claim','sync','restart']) {
    const snapshot=JSON.parse(pending.toString());
    if (path==='sync') Object.assign(snapshot.actions.find((a:{id:string})=>a.id===old.id),
      {status:'failed',slug:old.slug.toUpperCase()});
    await writeFile(file,JSON.stringify(snapshot));
    if(path==='sync') await worker.sync();
    if(path==='restart') {
      worker=new SweaterService(env);
      await worker.init();
      await worker.sync();
    }
    // No read of state() should be necessary to fence a restored draft.
    await expect(worker.approveAction(old.id,{confirmUncertainRetry:true})).rejects.toThrow('ACTION_NOT_FOUND');
    const restored=(await worker.state()).actions.filter(a=>a.kind===v2.kind && a.live===v2.live);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({...v2,status:partial?'failed':outcome});
    if(partial) expect(restored[0].result).toMatchObject({folder:'900',svg:{id:'901'}});
    else {
      const code=outcome==='uncertain'?'UNCERTAIN_ACTION_CONFIRMATION_REQUIRED':'ACTION_ALREADY_'+outcome.toUpperCase();
      await expect(worker.approveAction(v2.id)).rejects.toMatchObject({status:409,code});
    }
    expect(calls).toEqual(before);
  }
  if(partial) {
    mode.markdown=201;
    const done=await worker.approveAction(v2.id);
    expect(done.result).toMatchObject({svg:{id:'901'},markdown:{id:'902'}});
    expect(done.payload).toEqual(v2.payload);
    expect(calls).toMatchObject({folders:1,svg:1,markdown:2});
  }
  expect(calls.issues).toBe(partial || outcome==='rejected'?0:1);
  expect((await worker.ledger.verifyDisk()).ok).toBe(true);
});

it('backfills ID-only decisions from an exact match before a later rollback removes that proposal',async()=>{
  const {service,env,file,mode,issue,calls}=await fixture();
  const pending=await readFile(file);
  mode.stars++;
  await service.sync();
  const current=(await service.state()).actions[0];
  expect(current.id).not.toBe(issue.id);
  await withDataDirLock(service.dir,()=>service.ledger.appendLocked('REJECTED','operator',current.id,null,
    {actionId:current.id,status:'rejected',result:{}}));
  expect((await service.state()).actions[0]).toMatchObject({...current,status:'rejected'});
  await writeFile(file,pending);
  const restarted=new SweaterService(env);
  await restarted.init();
  const recovered=await restarted.state();
  expect(recovered.actions.find(a=>a.id===current.id)).toMatchObject({...current,status:'rejected'});
  expect(recovered.actions.some(a=>a.id===issue.id)).toBe(false);
  expect(calls.issues).toBe(0);
});

it('replays a rejection after a 504 against a pending snapshot on both claim and startup',async()=>{
  const {service,file,mode,issue,calls,env}=await fixture();
  const pending=await readFile(file);
  mode.issue=504;
  await expect(service.approveAction(issue.id)).rejects.toThrow('GITHUB_HTTP_504');
  expect((await service.state()).actions[0].status).toBe('uncertain');
  await service.rejectAction(issue.id);
  for(const restart of [false,true]) {
    await writeFile(file,pending);
    const worker=restart ? new SweaterService(env) : service;
    if(restart) {
      await worker.init();
      expect(JSON.parse(await readFile(file,'utf8')).actions[0].status).toBe('rejected');
    }
    await expect(worker.approveAction(issue.id,{confirmUncertainRetry:true}))
      .rejects.toMatchObject({status:409,code:'ACTION_ALREADY_REJECTED'});
    expect(JSON.parse(await readFile(file,'utf8')).actions[0].status).toBe('rejected');
  }
  expect(calls.issues).toBe(1);
  expect((await service.ledger.verifyDisk()).ok).toBe(true);
});

it('replays partial Box results after restoring a pending snapshot over a Markdown 403',async()=>{
  const {service,file,mode,box,calls}=await fixture();
  const pending=await readFile(file);
  mode.markdown=403;
  await expect(service.approveAction(box.id)).rejects.toThrow('BOX_HTTP_403');
  expect((await service.state()).actions[1].status).toBe('failed');
  await writeFile(file,pending);
  mode.markdown=201;
  const result=await service.approveAction(box.id);
  expect(result.result).toMatchObject({folder:'900',svg:{id:'901'},markdown:{id:'902'}});
  expect(calls).toMatchObject({folders:1,svg:1,markdown:2});
});

it('merges a prior SVG even when later failed and rejected events lack a result',async()=>{
  const {service,file,box}=await fixture();
  const pending=await readFile(file);
  const svg={id:'901',name:'a.svg',status:201,version:false,demo:false};
  await withDataDirLock(service.dir,async()=>{
    for(const [event,status,result] of [
      ['BOX_FOLDER_RECORDED','executing',{folder:'900'}],['BOX_SVG_RECORDED','executing',{svg}],
      ['FAILED','failed',{}],['REJECTED','rejected',{}],
    ] as const) await service.ledger.appendLocked(event,'operator',box.id,null,{actionId:box.id,status,result});
  });
  await writeFile(file,pending);
  expect((await service.state()).actions[1]).toMatchObject({status:'rejected',result:{folder:'900',svg}});
});

it.each(['github','box'])('rebinds an untouched %s draft when only its gateway changes',async(provider)=>{
  const {service,env,box,issue,calls}=await fixture();
  const replacement=await fixture();
  const old=provider==='box'?box:issue;
  const untouched=provider==='box'?issue:box;
  const key=provider==='box'?'BOX_GATEWAY_BASE_URL':'GITHUB_GATEWAY_BASE_URL';
  env[key]=replacement.env[key];
  await service.sync();
  const {actions}=await service.state();
  const fresh=actions.find(a=>a.kind===old.kind)!;
  expect(actions).toContainEqual(untouched);
  expect(actions).toHaveLength(2);
  expect(fresh.status).toBe('pending');
  expect(fresh.auditedAt).toBe(old.auditedAt);
  expect(fresh.id).not.toBe(old.id);
  expect(fresh.gatewayFingerprint).toBe(createHash('sha256').update(env[key]+'|'+old.target).digest('hex'));
  await expect(service.approveAction(old.id)).rejects.toThrow('ACTION_NOT_FOUND');
  expect((await service.approveAction(fresh.id)).status).toBe('executed');
  expect(calls).toEqual({issues:0,folders:0,svg:0,markdown:0,versions:0});
  expect(replacement.calls).toMatchObject(provider==='box'?{folders:1,svg:1,markdown:1}:{issues:1});
});

it('keeps an uncertain issue bound to its first gateway even without a returned issue ID',async()=>{
  const {service,env,mode,issue}=await fixture();
  mode.issue=504;
  await expect(service.approveAction(issue.id)).rejects.toThrow('GITHUB_HTTP_504');
  const replacement=await fixture();
  env.GITHUB_GATEWAY_BASE_URL=replacement.env.GITHUB_GATEWAY_BASE_URL;
  await service.sync();
  await expect(service.approveAction(issue.id,{confirmUncertainRetry:true})).rejects.toMatchObject({
    status:409,code:'CONNECTOR_CHANGED',
  });
  expect(replacement.calls.issues).toBe(0);
});

it('pins a partial Box upload to the original gateway across sync and snapshot restore',async()=>{
  const {service,env,box,mode,calls,file}=await fixture();
  const pending=await readFile(file);
  expect(box.gatewayFingerprint).toBe(createHash('sha256').update(env.BOX_GATEWAY_BASE_URL+'|0').digest('hex'));
  mode.markdown=403;
  await expect(service.approveAction(box.id)).rejects.toThrow('BOX_HTTP_403');
  let otherRequests=0;
  const original=env.BOX_GATEWAY_BASE_URL;
  env.BOX_GATEWAY_BASE_URL=await mockGateway((_req,res)=>{otherRequests++;res.end('{}');});
  await service.sync();
  for(const restore of [false,true]) {
    if(restore) await writeFile(file,pending);
    await expect(service.approveAction(box.id)).rejects.toMatchObject({status:409,code:'CONNECTOR_CHANGED'});
  }
  expect(otherRequests).toBe(0);
  env.BOX_GATEWAY_BASE_URL=original;
  mode.markdown=201;
  await service.sync();
  expect((await service.approveAction(box.id)).result?.svg?.id).toBe('901');
  expect(calls.svg).toBe(1);
});

it('commits and releases a separate preflight transaction before every HTTP write',async()=>{
  const {service,dir,issue,box}=await fixture();
  const original=globalThis.fetch;
  const exec=DatabaseSync.prototype.exec;
  let commits=0;
  const dispatches:number[]=[];
  vi.spyOn(DatabaseSync.prototype,'exec').mockImplementation(function(this:DatabaseSync,sql){
    const result=exec.call(this,sql);
    if(sql==='COMMIT') commits++;
    return result;
  });
  const signals=vi.spyOn(AbortSignal,'timeout');
  vi.spyOn(globalThis,'fetch').mockImplementation((input,init)=>{
    if (init?.method==='POST') {
      expect(()=>assertLockOwned(dir)).toThrow('LOCK_LOST');
      dispatches.push(commits);
    }
    return original(input,init);
  });
  await service.approveAction(issue.id);
  await service.approveAction(box.id);
  expect(dispatches).toHaveLength(4);
  expect(new Set(dispatches).size).toBe(4);
  expect(signals.mock.calls.filter(([ms])=>ms===20000)).toHaveLength(4);
});

it.each(['GitHub issue','Box version'])('never starts a %s POST when its preflight COMMIT fails',async(kind)=>{
  const {service,env,issue,box,calls,mode}=await fixture();
  const second=new SweaterService(env);
  await second.init();
  const github=kind==='GitHub issue';
  mode.version=!github;
  const id=github?issue.id:box.id;
  const path=github?'/issues':'/box/upload/files/901/content';
  const original=globalThis.fetch;
  let inFlight=0,peak=0;
  const requests=vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
    if (!String(url).endsWith(path)) return original(url,init);
    peak=Math.max(peak,++inFlight);
    try { return await original(url,init); }
    finally { inFlight--; }
  });
  const create=vi.spyOn(LiveSpritesGitHubClient.prototype,'createIssue');
  const exec=DatabaseSync.prototype.exec;
  const error=new Error('simulated preflight COMMIT failure');
  let injected=false;
  const fault=vi.spyOn(DatabaseSync.prototype,'exec').mockImplementation(function(this:DatabaseSync,sql){
    // Arm only after the claim has committed. For Box, wait until the
    // initial upload has returned its 409 and the version check runs.
    const ready=github ? create.mock.calls.length===1 : calls.svg===1;
    if (!injected && sql==='COMMIT' && ready) {
      injected=true;
      throw error;
    }
    return exec.call(this,sql);
  });
  await expect(service.approveAction(id)).rejects.toMatchObject({status:503,code:'PREFLIGHT_STORAGE_FAILED',cause:error});
  fault.mockRestore();
  expect(injected).toBe(true);
  const state=await second.state();
  const action=state.actions.find(a=>a.id===id)!;
  expect(action.status).toBe('executing');
  if (!github) expect(action.result).toEqual({folder:'900',folderUrl:'https://app.box.com/folder/900'});
  expect(state.ledger.entries.some(e=>e.metadata?.actionId===id && e.event==='UNCERTAIN')).toBe(false);
  for (const confirmUncertainRetry of [false,true])
    await expect(second.approveAction(id,{confirmUncertainRetry})).rejects.toMatchObject({status:409,code:'ACTION_ALREADY_EXECUTING'});
  expect(requests.mock.calls.filter(([url])=>String(url).endsWith(path))).toHaveLength(0);
  expect(requests).toHaveBeenCalledTimes(github?0:2);
  expect({inFlight,peak}).toEqual({inFlight:0,peak:0});
  expect(calls).toEqual({issues:0,folders:github?0:1,svg:github?0:1,versions:0,markdown:0});
  expect((await service.ledger.verifyDisk()).ok).toBe(true);
});

it('rechecks the deadline after a slow COMMIT consumes the dispatch window',async()=>{
  const {service,issue}=await fixture();
  const now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  const requests=vi.spyOn(globalThis,'fetch');
  const create=vi.spyOn(LiveSpritesGitHubClient.prototype,'createIssue');
  const exec=DatabaseSync.prototype.exec;
  vi.spyOn(DatabaseSync.prototype,'exec').mockImplementation(function(this:DatabaseSync,sql){
    const result=exec.call(this,sql);
    if(sql==='COMMIT' && create.mock.calls.length) clock.mockReturnValue(now+CLAIM_LEASE_MS-GUARD_MS);
    return result;
  });
  await expect(service.approveAction(issue.id)).rejects.toMatchObject({status:409,code:'STALE_ACTION'});
  expect(requests).not.toHaveBeenCalled();
});

it('keeps a dispatched request executing until the aborted fetch promise actually settles',async()=>{
  const {service,env,issue}=await fixture();
  const second=new SweaterService(env);
  await second.init();
  const controller=new AbortController();
  vi.spyOn(AbortSignal,'timeout').mockReturnValue(controller.signal);
  let settle!:(error:unknown)=>void;
  const pending=new Promise<Response>((_,reject)=>{settle=reject;});
  const requests=vi.spyOn(globalThis,'fetch').mockReturnValueOnce(pending);
  const outcome=expect(service.approveAction(issue.id)).rejects.toThrow('GATEWAY_UNAVAILABLE');
  try {
    await vi.waitFor(()=>expect(requests).toHaveBeenCalledTimes(1),{timeout:10000});
    expect(requests.mock.calls[0][1]?.signal).toBe(controller.signal);
    controller.abort();
    expect((await second.state()).actions[0].status).toBe('executing');
    await expect(second.approveAction(issue.id,{confirmUncertainRetry:true})).rejects.toThrow('ACTION_ALREADY_EXECUTING');
  } finally {
    settle(controller.signal.reason);
    await outcome;
  }
  expect((await second.state()).actions[0].status).toBe('uncertain');
  expect(requests).toHaveBeenCalledTimes(1);
});

it.each(['GitHub','Box'])('waits for %s error response cleanup before recording an uncertain outcome',async(provider)=>{
  const {service,issue,box}=await fixture();
  const id=provider==='GitHub'?issue.id:box.id;
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const cancel=vi.fn(()=>pending);
  const response=new Response(new ReadableStream({cancel}),{status:504});
  vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(response);
  const outcome=expect(service.approveAction(id)).rejects.toThrow(provider.toUpperCase()+'_HTTP_504');
  try {
    await vi.waitFor(()=>expect(cancel).toHaveBeenCalledTimes(1),{timeout:10000});
    expect((await service.state()).actions.find(a=>a.id===id)?.status).toBe('executing');
  } finally {
    release();
    await outcome;
  }
  expect((await service.state()).actions.find(a=>a.id===id)?.status).toBe('uncertain');
});

it('removes pre-reset demo decisions from restored snapshots without dropping live history or later decisions',async()=>{
  const {service,env,issue,box,file}=await fixture();
  await service.approveAction(issue.id);
  await service.rejectAction(box.id);
  const live=(await service.state()).actions;
  env.SWEATER_MODE='demo';
  await service.sync();
  const demo=(await service.state()).actions.filter(a=>!a.live);
  await service.rejectAction(demo[0].id);
  await service.approveAction(demo[1].id);
  const beforeReset=await readFile(file);
  await service.sync(true);

  await writeFile(file,beforeReset);
  expect((await service.state()).actions).toEqual(live);
  expect(JSON.parse(await readFile(file,'utf8')).actions).toEqual(live);
  await service.sync();
  const fresh=(await service.state()).actions.find(a=>!a.live && a.kind===demo[0].kind)!;
  expect(fresh.id).not.toBe(demo[0].id);
  await service.rejectAction(fresh.id);

  await writeFile(file,beforeReset);
  const restarted=new SweaterService(env);
  await restarted.init();
  const restored=await restarted.state();
  expect(restored.actions.filter(a=>a.live)).toEqual(live);
  expect(restored.actions.filter(a=>!a.live)).toHaveLength(2);
  expect(restored.actions.find(a=>a.id===fresh.id)?.status).toBe('rejected');
  for (const old of demo) expect(restored.actions.some(a=>a.id===old.id)).toBe(false);
  expect(restored.ledger.ok).toBe(true);
});

it('also refuses to retry a GitHub issue using a different gateway',async()=>{
  const {service,env,issue,mode,calls}=await fixture();
  mode.issue=403;
  await expect(service.approveAction(issue.id)).rejects.toThrow('GITHUB_HTTP_403');
  let writes=0;
  env.GITHUB_GATEWAY_BASE_URL=await mockGateway((req,res)=>{
    if (req.method==='POST') writes++;
    res.end(JSON.stringify(req.url==='/repos/org/repo'?{private:false}:[]));
  });
  await service.sync();
  await expect(service.approveAction(issue.id)).rejects.toMatchObject({status:409,code:'CONNECTOR_CHANGED'});
  expect(writes).toBe(0);
  expect(calls.issues).toBe(1);
});

it('reports the saved sources and local connectors separately on workers sharing the same directory',async()=>{
  const {env,service}=await fixture();
  const demo=await app({...env,SWEATER_MODE:'demo'});
  const liveView=await service.state();
  expect(liveView).toMatchObject({providerMismatch:true,snapshotSource:'demo',runtime:{badge:'LIVE: BOX + GITHUB'}});
  expect(liveView.repos.map(r=>r.source)).toEqual(['demo']);
  await service.sync();
  const demoView=await (await demo.get('state')).json();
  expect(demoView).toMatchObject({providerMismatch:true,snapshotSource:'github',runtime:{badge:'SANDBOX DEMO'}});
  expect(demoView.repos.map((r:{source:string})=>r.source)).toEqual(['github']);
  expect(await service.state()).toMatchObject({providerMismatch:false,snapshotSource:'github'});
});
