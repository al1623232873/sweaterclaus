import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it,expect } from 'vitest';
import { app, tempDir } from './helpers.js';
import { AuditLimits } from '../src/server/index.js';

it.each([
  ['public view',{SWEATER_PUBLIC_VIEW:'1'}],
  ['live mode',{SWEATER_MODE:'live',PATH:''}],
  ['public host',{HOST:'0.0.0.0'}],
] as const)('guards all four operator routes in %s',async(_name,env)=>{
  const {service,post,get,key,dir}=await app(env);
  const actions=(await service.state()).actions;
  const routes=['actions/'+actions[0].id+'/approve','actions/'+actions[1].id+'/reject','sync','reset-demo'];
  for (const route of routes) {
    for (const guess of ['','wrong-key']) {
      const response=await post(route,{},guess);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({error:'OPERATOR_KEY_REQUIRED'});
    }
  }
  expect(await (await get('state')).text()).not.toContain(key);
  if (process.platform!=='win32') expect((await stat(join(dir,'operator.key'))).mode & 0o777).toBe(0o600);
  for (const route of routes) {
    const status=(await post(route,{},key)).status;
    expect(status).toBe(route==='reset-demo' && service.runtime.isLive ? 409:200);
  }
  const body={slug:'santa/tools'};
  expect((await post('audit-repo',body)).status).toBe('SWEATER_PUBLIC_VIEW' in env?200:401);
  expect((await post('audit-repo',body,key)).status).toBe(200);
});
it('serves public JSON and downloadable SVG with defensive headers',async()=>{
  const {get}=await app({SWEATER_PUBLIC_VIEW:'1'});
  for (const route of ['health','state','audit/verify','repos/superfly/flyctl/sweater.svg']) {
    const r=await get(route);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    if (route.endsWith('.svg')) {
      expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(r.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
      expect(r.headers.get('content-disposition')).toBe('attachment; filename="sweater_superfly_flyctl.svg"');
      expect(await r.text()).toContain('superfly/flyctl');
    } else expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  }
});
it('rejects traversal, bad slugs, cross-site POST, and bodies over 2 MiB',async()=>{
  const {base,post}=await app();
  expect((await fetch(base+'/%2e%2e%2fdata/operator.key')).status).toBe(400);
  expect((await fetch(base+'/data/operator.key')).status).toBe(404);
  const response=await post('audit-repo',{slug:'superfly/../flyctl'});
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({error:'INVALID_REPO_SLUG'});
  expect((await post('audit-repo',{slug:'x'.repeat(2*1024*1024)})).status).toBe(413);
  expect((await fetch(base+'/api/sync',{method:'POST',headers:{'sec-fetch-site':'cross-site'}})).status).toBe(403);
});
it('limits requests per IP even with changing forwarded headers',async()=>{
  const {base,service,key,post}=await app({SWEATER_PUBLIC_VIEW:'1'});
  service.runtime.sprite=false;
  for(let i=0;i<7;i++){
    const r=await fetch(base+'/api/audit-repo',{method:'POST',headers:{'x-forwarded-for':'203.0.113.'+i,'fly-client-ip':'192.0.2.'+i},
      body:JSON.stringify({slug:'org/test-'+i})});
    expect(r.status).toBe(i<6?200:429);
    if (i===6) expect(await r.json()).toEqual({error:'RATE_LIMITED'});
  }
  expect((await post('audit-repo',{slug:'org/unlocked'},key)).status).toBe(200);
  expect((await post('audit-repo',{slug:'org/unlocked'},'wrong')).status).toBe(429);
});
it('uses valid Fly client addresses on Sprites, falls back to the socket and excludes operators',async()=>{
  const {base,key,post}=await app({SPRITE_NAME:'sweater-test',SWEATER_PUBLIC_VIEW:'1'});
  // Invalid bodies consume the visitor budget without touching disk.
  const send=async (ip:string,i=0)=> (await fetch(base+'/api/audit-repo',{method:'POST',
    headers:{'fly-client-ip':ip,'x-forwarded-for':'192.0.2.'+i},body:'{}'})).status;
  for(let i=0;i<6;i++) expect(await send('192.0.2.17',i)).toBe(400);
  expect(await send('192.0.2.17',7)).toBe(429);
  expect(await send('2001:db8::1')).toBe(400);
  for(let i=0;i<6;i++) expect(await send('invalid-'+i)).toBe(400);
  expect((await post('audit-repo',{})).status).toBe(429);
  for(let i=0;i<17;i++) expect(await send('198.51.100.'+(i+1))).toBe(400);
  expect(await send('198.51.100.222')).toBe(429);
  expect((await post('audit-repo',{slug:'org/unlocked'},key)).status).toBe(200);
});
it('resolves symlinked web roots, contains child links and counts only the SPA entry',async()=>{
  const dir=await tempDir(), real=join(dir,'site'), link=join(dir,'linked'), outside=join(dir,'private');
  await mkdir(real);
  await mkdir(outside);
  await writeFile(join(real,'index.html'),'<h1>Workshop</h1>');
  await writeFile(join(outside,'page.html'),'outside');
  await symlink(real,link,'junction');
  await symlink(outside,join(real,'outside'),'junction');
  const {base,service}=await app({BOX_WATCH_FOLDER_ID:'   '},link);
  expect((await fetch(base+'/unknown')).status).toBe(404);
  expect((await fetch(base+'/outside/page.html')).status).toBe(404);
  expect((await fetch(base+'/index.html')).status).toBe(200);
  expect((await service.state()).visitorCount).toBe(0);
  expect(await (await fetch(base+'/')).text()).toBe('<h1>Workshop</h1>');
  expect((await service.state()).visitorCount).toBe(1);
  expect((await service.state()).actions[1].target).toBe('0');
});
it('applies the global sliding window independently of the per-IP budget',()=>{
  const limits=new AuditLimits();
  for(let i=0;i<30;i++) limits.take('ip'+i,i);
  expect(()=>limits.take('new',59999)).toThrow('RATE_LIMITED');
  limits.take('new',60000);
  expect(()=>limits.take('new',60000)).toThrow('RATE_LIMITED');
});
it('evicts only the oldest custom audit, retains its successors and preserves defaults',async()=>{
  const {service}=await app();
  for(let i=0;i<16;i++) await service.auditRepo('org/test-'+i,'visitor');
  const snap=await service.state();
  expect(snap.repos.map(r=>r.slug)).toEqual([...service.defaultRepos,...Array.from({length:15},(_,i)=>'org/test-'+(i+1))]);
  expect(snap.actions).toHaveLength(36);
  expect(snap.actions.some(a=>a.slug==='org/test-0')).toBe(false);
},90000);
it('keeps approvals, a capped counter, and operator key across restarts and refreshes',async()=>{
  const {dir,key,service,post}=await app();
  const id=(await service.state()).actions[0].id;
  expect((await post('actions/'+id+'/approve')).status).toBe(200);
  await Promise.all(Array.from({length:5},()=>service.visit()));
  const restarted=await app({SWEATER_DATA_DIR:dir});
  expect(restarted.key).toBe(key);
  expect((await restarted.service.state()).visitorCount).toBe(5);
  expect((await restarted.post('actions/'+id+'/approve')).status).toBe(409);
  const path=join(dir,'state.json');
  const state=JSON.parse(await readFile(path,'utf8'));
  await writeFile(path,JSON.stringify({...state,visitorCount:99999999}));
  await service.visit();
  expect((await service.state()).visitorCount).toBe(99999999);
});
it('fails closed on tampering before any approval can run',async()=>{
  const {dir,service,get,post}=await app();
  const id=(await service.state()).actions[0].id;
  await writeFile(join(dir,'audit-ledger.ndjson'),'corrupt\n');
  expect(await (await get('audit/verify')).json()).toMatchObject({ok:false});
  expect((await post('actions/'+id+'/approve')).status).toBe(503);
  expect((await service.state()).actions[0].status).toBe('pending');
});
