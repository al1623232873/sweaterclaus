import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OPERATOR_HEADER, operatorVerifier } from './operator-key.js';
import { SweaterService } from '../core/sweater-service.js';
import { AppError } from '../core/errors.js';
import { validateRepoSlug } from '../connectors/github-connector.js';

const headers = {
  'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY', 'Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  'Cache-Control':'no-store',
};
const types:Record<string,string> = {'.js':'text/javascript','.css':'text/css','.html':'text/html',
  '.png':'image/png','.svg':'image/svg+xml','.woff2':'font/woff2','.ico':'image/x-icon'};
const local = (host:string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) || host === '::1';
function reply(res:ServerResponse, data:unknown, status = 200) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(data));
}
async function readBody(req:IncomingMessage) {
  const limit = 2*1024*1024;
  if (Number(req.headers['content-length']) > limit) throw new AppError(413,'BODY_TOO_LARGE');
  const chunks:Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > limit) throw new AppError(413,'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  try { return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
  catch { throw new AppError(400,'INVALID_JSON'); }
}
export class AuditLimits {
  private recent:{ip:string; at:number}[] = [];
  take(ip:string, now=Date.now()) {
    this.recent = this.recent.filter(r => r.at > now-60000);
    if (this.recent.length >= 30 || this.recent.filter(r => r.ip === ip).length >= 6)
      throw new AppError(429,'RATE_LIMITED');
    this.recent.push({ip,at:now});
  }
}

async function staticPage(path:string,res:ServerResponse,service:SweaterService,webRoot:string) {
  const missing = new AppError(404,'NOT_FOUND');
  if (path !== '/' && !extname(path)) throw missing;
  let root:string;
  try { root = realpathSync(webRoot); } catch { throw missing; }
  const file = resolve(root,'.' + (path === '/' ? '/index.html' : path));
  if (!file.startsWith(root + sep) || !Object.hasOwn(types,extname(file))) throw missing;
  const actual = await realpath(file).catch(() => '');
  if (!actual.startsWith(root+sep)) throw missing;
  const content = await readFile(actual);
  if (path === '/') await service.visit();
  res.writeHead(200,{'Content-Type':types[extname(file)]});
  res.end(content);
}

export async function createApp(env = process.env,webRoot = resolve('dist/web')) {
  const service = new SweaterService(env);
  await service.init();
  const authorized = await operatorVerifier(service.dir);
  const limits = new AuditLimits();
  const publicView = env.SWEATER_PUBLIC_VIEW === '1';
  const server = createServer(async (req,res) => {
    for (const [name,value] of Object.entries(headers)) res.setHeader(name,value);
    try {
      const raw = req.url?.split('?')[0] || '/';
      let path:string;
      try { path = decodeURIComponent(raw); }
      catch { throw new AppError(400,'INVALID_PATH'); }
      if (!path.startsWith('/') || /[\\:\x00-\x1f]|\/\.\.?(?:\/|$)|\/\//.test(path))
        throw new AppError(400,'INVALID_PATH');
      const publicHost = !local(req.headers.host || '') || !local(env.HOST || '127.0.0.1') ||
        !!req.headers['x-sprite-public-internet'];
      const needsOperator = (live:boolean) => publicView || live || publicHost;
      if (req.method === 'GET') {
        if (path === '/api/health') return reply(res,{ok:true,mode:(await service.currentRuntime()).badge});
        if (path === '/api/state') {
          const state = await service.state();
          const operatorRequired = needsOperator(state.runtime.isLive);
          return reply(res,{...state,operatorRequired,auditNeedsKey:!publicView && operatorRequired});
        }
        if (path === '/api/audit/verify') {
          const {ok,count,head} = await service.ledger.verifyDisk();
          return reply(res,{ok,count,head});
        }
        const match = path.match(/^\/api\/repos\/([^/]+\/[^/]+)\/sweater\.svg$/);
        if (match) {
          const slug = validateRepoSlug(match[1]);
          const version = new URLSearchParams(req.url?.split('?')[1]).get('v');
          const svg = await service.certificate(slug,version);
          res.writeHead(200,{'Content-Type':'image/svg+xml; charset=utf-8',
            'Content-Security-Policy':"default-src 'none'; sandbox",
            'Content-Disposition':`attachment; filename="sweater_${slug.replace('/','_')}.svg"`});
          return res.end(svg);
        }
        if (!path.startsWith('/api/')) return await staticPage(path,res,service,webRoot);
      }
      if (req.method === 'POST') {
        const audit = path === '/api/audit-repo';
        const action = path.match(/^\/api\/actions\/([a-zA-Z0-9_-]+)\/(approve|reject)$/);
        if (!audit && !action && path !== '/api/sync' && path !== '/api/reset-demo')
          throw new AppError(404,'NOT_FOUND');
        const keyed = authorized(req.headers[OPERATOR_HEADER]);
        const runtime = await service.currentRuntime();
        if ((!audit || !publicView) && needsOperator(runtime.isLive) && !keyed)
          throw new AppError(401,'OPERATOR_KEY_REQUIRED');
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new AppError(403,'CROSS_SITE_REQUEST');
        if (audit && !keyed) {
          const fly = req.headers['fly-client-ip'];
          const client = runtime.sprite && typeof fly === 'string' && isIP(fly) ? fly : null;
          limits.take(client || req.socket.remoteAddress || 'unknown');
        }
        const body = await readBody(req);
        if (audit) {
          const repo = await service.auditRepo(validateRepoSlug(body?.slug ?? body?.repo),keyed ? 'operator':'visitor');
          return reply(res,repo);
        }
        if (service.runtime.isLive && !keyed) throw new AppError(401,'OPERATOR_KEY_REQUIRED');
        if (action) return reply(res,action[2] === 'approve'
          ? await service.approveAction(action[1],{keyed,confirmUncertainRetry:body?.confirmUncertainRetry === true})
          : await service.rejectAction(action[1],keyed));
        return reply(res,await service.sync(path === '/api/reset-demo'));
      }
      throw new AppError(404,'NOT_FOUND');
    } catch (e) {
      req.resume();
      const error = e instanceof AppError ? e : new AppError(500,'REQUEST_FAILED');
      if (error.status === 429) res.setHeader('Retry-After','60');
      reply(res,{error:error.code},error.status);
    }
  });
  return {server,service};
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const {server,service} = await createApp();
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8080);
  server.listen(port,host,() => console.log(`SweaterClaus · ${service.runtime.badge} · http://${host}:${port}`));
}
