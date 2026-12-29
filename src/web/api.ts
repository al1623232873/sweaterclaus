import type { Dashboard } from '../core/sweater-service';

let operatorKey = '';
export function useKey(value:string) { operatorKey = value.trim(); }
export function hasKey() { return !!operatorKey; }

async function request<T>(path:string,body?:object):Promise<T> {
  const response = await fetch('/api/'+path,{redirect:'error',...(body && {
    method:'POST',headers:{'Content-Type':'application/json',...(operatorKey && {'x-sweaterclaus-key':operatorKey})},
    body:JSON.stringify(body),
  })});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) useKey('');
    throw new Error(response.status === 401 ? 'OPERATOR_KEY_REQUIRED' :
      typeof data?.error === 'string' ? data.error : 'HTTP_'+response.status);
  }
  if (!data || typeof data !== 'object' || !Object.keys(data).length) throw new Error('INVALID_RESPONSE');
  return data;
}
const object = (value:unknown):value is Record<string,unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const strings = (...values:unknown[])=>values.every(v=>typeof v === 'string');
const numbers = (...values:unknown[])=>values.every(Number.isFinite);
const timestamp = (value:unknown)=>typeof value === 'string' && Number.isFinite(Date.parse(value));
const source = (value:unknown)=>value === 'github' || value === 'demo';
function validRepo(r:unknown) {
  return object(r) && strings(r.slug,r.description,r.license,r.verdict,r.roast,r.headline) &&
    numbers(r.stars,r.openCount,r.score) && source(r.source) && timestamp(r.auditedAt) &&
    Array.isArray(r.checks) && r.checks.length === 10 && r.checks.every(c=>
      object(c) && strings(c.id,c.name,c.evidence,c.fix) && numbers(c.points,c.max)) &&
    Array.isArray(r.checklist) && strings(...r.checklist);
}
function validAction(a:unknown) {
  if (!object(a) || !strings(a.id,a.slug,a.target) || typeof a.live !== 'boolean' ||
    !source(a.source) || !timestamp(a.auditedAt) || !object(a.payload) ||
    typeof a.status !== 'string' || !['pending','executing','failed','uncertain','executed','rejected'].includes(a.status) ||
    (a.error !== undefined && typeof a.error !== 'string')) return false;
  const p = a.payload;
  return a.kind === 'github_stocking_issue'
    ? strings(p.title,p.body) && Array.isArray(p.labels) && strings(...p.labels)
    : a.kind === 'box_receipt_upload' && strings(p.svg,p.markdown,p.receipt);
}
function validDashboard(d:unknown):d is Dashboard {
  if (!object(d) || !object(d.runtime) || !object(d.ledger)) return false;
  const {runtime,ledger} = d;
  return [d.zeroSecrets,d.operatorRequired,d.auditNeedsKey,d.providerMismatch,runtime.isLive,runtime.sprite,ledger.ok]
    .every(v=>typeof v==='boolean') && strings(runtime.badge,runtime.mode,ledger.head) &&
    (source(d.snapshotSource) || d.snapshotSource==='mixed' || d.snapshotSource==='empty') &&
    [runtime.github,runtime.box].every(v=>v===null || typeof v==='string') &&
    Number.isSafeInteger(d.visitorCount) && Number.isSafeInteger(ledger.count) &&
    Array.isArray(d.warnings) && strings(...d.warnings) &&
    Array.isArray(ledger.entries) && ledger.entries.every(e=>object(e) && Number.isSafeInteger(e.seq) &&
      strings(e.actor,e.event,e.detail,e.hash,e.prev,e.at)) &&
    Array.isArray(d.repos) && d.repos.every(validRepo) && Array.isArray(d.actions) && d.actions.every(validAction);
}
export async function fetchState():Promise<Dashboard> {
  const data = await request<unknown>('state');
  if (!validDashboard(data)) throw new Error('INVALID_RESPONSE');
  return data;
}
export const verify = () => request<{ok:boolean;count:number}>('audit/verify');
export const post = (path:string,body:object = {}) => request(path,body);
