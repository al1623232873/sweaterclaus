import { createServer, type Server, type RequestListener } from 'node:http';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, vi } from 'vitest';
import { createApp } from '../src/server/index.js';

// These integration tests fsync real files and start local servers on shared CI disks.
vi.setConfig({testTimeout:60000,hookTimeout:30000});

const dirs:string[] = [];
const servers: Server[] = [];
export async function tempDir() {
  const root = resolve('artifacts');
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,'sweater-test-'));
  dirs.push(dir);
  return dir;
}
afterEach(async()=>{
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>(done=>s.close(()=>done()));
  }
  for (const d of dirs.splice(0)) await rm(d,{recursive:true,force:true});
});

async function listen(server:Server) {
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
  servers.push(server);
  return 'http://127.0.0.1:'+(server.address() as {port:number}).port;
}
export async function mockGateway(handler:RequestListener) {
  return listen(createServer(handler));
}
export async function app(settings:NodeJS.ProcessEnv = {},webRoot?:string) {
  const dir = settings.SWEATER_DATA_DIR || await tempDir();
  const {server,service} = await createApp({SWEATER_MODE:'demo',SWEATER_DATA_DIR:dir,...settings},webRoot);
  const base = await listen(server);
  const key = (await readFile(join(dir,'operator.key'),'utf8')).trim();
  const get = (path:string) => fetch(base+'/api/'+path);
  const post = (path:string,body:unknown={},auth='')=>fetch(base+'/api/'+path,{
    method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json',...(auth && {'x-sweaterclaus-key':auth})}
  });
  return {base,get,post,dir,key,service};
}
