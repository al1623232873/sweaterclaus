import { createHash, type Hash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { assertLockOwned, atomicWrite, withDataDirLock } from './data-lock.js';
import { AppError } from './errors.js';
import { redact } from './redaction.js';
import { commitJournal, logLine } from './journal.js';
import type { Upload } from '../connectors/box-connector.js';
import type { IssuePayload, IssueResult } from '../connectors/github-connector.js';

export type RemoteResult = {issue?:IssueResult;folder?:string;folderUrl?:string;svg?:Upload;markdown?:Upload};
export type ActionStatus = 'pending'|'executing'|'executed'|'failed'|'uncertain'|'rejected';
export type Claim = {claim:string;startedAt:string;leaseExpiresAt:number;ownerInstanceId:string;ownerPid:number};
type Identity = {
  slug:string; live:boolean; source:'demo'|'github'; auditedAt:string; target:string; gatewayFingerprint:string;
};
export type Proposal = Identity & (
  {kind:'github_stocking_issue';payload:IssuePayload} |
  {kind:'box_receipt_upload';payload:{svg:string;markdown:string;svgContent:string;receipt:string}}
);
// Older ledgers have only actionId and lifecycle data. New entries always
// include the business identity and bind it to the first frozen payload.
export type Receipt = Partial<Claim & Identity> & {
  actionId:string;status:ActionStatus;result:RemoteResult;error?:string;
  kind?:Proposal['kind'];payload?:Proposal['payload'];payloadHash?:string;title?:string;
};
export const hashPayload = (payload:Proposal['payload']) =>
  createHash('sha256').update(JSON.stringify(payload)).digest('hex');
interface Event { seq:number; at:string; actor:string; event:string; detail:string; prev:string;metadata?:Receipt }
export type LedgerEntry = Event & { hash:string };
type Summary = {ok:boolean; count:number; head:string; entries:LedgerEntry[]};
const digest = (e:Event) => createHash('sha256').update(JSON.stringify(e)).digest('hex');
const genesis = '0'.repeat(64);
class ReceiptIndex extends Map<string,Receipt> {
  // Keep IDs after dropping their receipts so a restored state file cannot
  // put retired demo decisions back into the active queue.
  readonly retiredDemoIds = new Set<string>();
}
const decisions = new Map<string,ActionStatus>([
  ['EXECUTING','executing'],['BOX_FOLDER_RECORDED','executing'],['BOX_SVG_RECORDED','executing'],
  ['BOX_MARKDOWN_RECORDED','executing'],['EXECUTED','executed'],['REJECTED','rejected'],
  ['FAILED','failed'],['UNCERTAIN','uncertain'],['INTERRUPTED','uncertain'],
]);

function checkPayload(meta:Receipt,prior?:Receipt) {
  if ((meta.payload && hashPayload(meta.payload) !== meta.payloadHash) ||
      (prior?.payloadHash && meta.payloadHash && prior.payloadHash !== meta.payloadHash))
    throw new AppError(503,'AUDIT_CHAIN_INVALID');
}

// Fold events in chain order. Status advances independently of artifact
// receipts so a later failure or rejection cannot erase earlier progress.
function indexEntry(index:ReceiptIndex, entry:LedgerEntry) {
  // A deliberate demo reset retires only simulated decisions. They must
  // not be recreated on the next read or suppress new demo proposals.
  if (entry.event === 'DEMO_RESET') {
    for (const [id,receipt] of index) {
      if (receipt.live !== false) continue;
      index.retiredDemoIds.add(id);
      index.delete(id);
    }
    return;
  }
  const meta = entry.metadata;
  const decision = decisions.get(entry.event) ?? meta?.status;
  const terminal = decision === 'executed' || decision === 'rejected';
  const id = meta?.actionId ?? (terminal ? entry.detail.split(' · ').at(-1) : undefined);
  if (!id || !decision || (meta?.live === false && index.retiredDemoIds.has(id))) return;
  const prior = index.get(id);
  const closed = prior?.status === 'executed' || prior?.status === 'rejected';
  const status = closed && !terminal ? prior.status : decision;
  index.set(id,{
    ...prior,...meta,actionId:id,status,error:meta?.error,
    gatewayFingerprint:prior?.gatewayFingerprint ?? meta?.gatewayFingerprint,
    result:{...prior?.result,...meta?.result},
  });
}
export async function readOptional(path:string) {
  try { return await readFile(path,'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return null; }
}

async function signature(path:string) {
  try {
    const s = await stat(path,{bigint:true});
    return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return 'missing';
  }
}

export class AuditLedger {
  private file:string;
  private mark:string;
  private seen = {count:0, head:genesis};
  private cache?: {key:string; summary:Summary; prefix:Hash; bytes:number; index:ReceiptIndex};
  constructor(private dir:string) {
    this.file = join(dir,'audit-ledger.ndjson');
    this.mark = join(dir,'audit-ledger.hwm.json');
  }

  async verifyIntegrity() {
    return (await this.verifyDisk()).ok;
  }

  private chainIntact(entries:LedgerEntry[]) {
    let head = genesis;
    for (const [index,entry] of entries.entries()) {
      const {hash,...event} = entry;
      if (event.seq !== index+1 || event.prev !== head || digest(event) !== hash) return false;
      head = hash;
    }
    return true;
  }

  // Call inside the same directory transaction as state reads and writes.
  async inspectLocked() {
    this.cache = undefined;
    const key = await this.signature();
    const [raw,hwm] = await Promise.all([readOptional(this.file),readOptional(this.mark)]);
    const invalid = {ok:false,count:0,head:'',entries:[] as LedgerEntry[]};
    if ((raw === null) !== (hwm === null) || (raw !== null && !raw.endsWith('\n'))) return invalid;
    try {
      const entries:LedgerEntry[] = raw ? raw.slice(0,-1).split('\n').map(line => JSON.parse(line)) : [];
      const head = entries.at(-1)?.hash ?? genesis;
      const count = entries.length;
      const saved = hwm === null ? {count:0,head:genesis} : JSON.parse(hwm);
      if (saved.count !== count || saved.head !== head || !this.chainIntact(entries) ||
          count < this.seen.count || (this.seen.count && entries[this.seen.count-1]?.hash !== this.seen.head))
        return invalid;
      if (key !== await this.signature()) return invalid;
      const summary = {ok:true,count,head,entries:entries.slice(-50).reverse()};
      const index = new ReceiptIndex();
      for (const entry of entries) {
        if (entry.metadata) checkPayload(entry.metadata,index.get(entry.metadata.actionId));
        indexEntry(index,structuredClone(entry));
      }
      this.seen = {count,head};
      this.cache = {key,summary:structuredClone(summary),prefix:createHash('sha256').update(raw ?? ''),
        bytes:Buffer.byteLength(raw ?? ''),index};
      return {ok:true,count,head,entries};
    } catch { return invalid; }
  }

  async verifyDisk() {
    return withDataDirLock(this.dir,async () => {
      this.cache = undefined;
      return this.inspectLocked();
    });
  }

  private async signature() {
    return (await Promise.all([signature(this.file),signature(this.mark)])).join('|');
  }

  async summaryLocked():Promise<Summary> {
    const key = await this.signature();
    if (this.cache?.key === key) return structuredClone(this.cache.summary);
    const checked = await this.inspectLocked();
    return {...checked,entries:checked.entries.slice(-50).reverse()};
  }

  async receiptsLocked() {
    const summary = await this.summaryLocked();
    return summary.ok ? this.cache?.index : undefined;
  }

  private async verified() {
    const summary = await this.summaryLocked();
    if (!summary.ok || !this.cache) throw new AppError(503,'AUDIT_CHAIN_INVALID');
    const prefix = this.cache.prefix.copy();
    return {summary,prefix,previous:summary.count ? prefix.copy().digest('hex') : null,
      bytes:this.cache.bytes,index:this.cache.index};
  }

  async saveStateLocked(state:string) {
    const {previous,bytes} = await this.verified();
    await commitJournal(this.dir,atomicWrite,previous,bytes,null,state);
  }

  async appendLocked(event:string, actor:string, detail:string, state:string|null = null, metadata?:Receipt) {
    const {summary:current,prefix,previous,bytes,index} = await this.verified();
    if (metadata) {
      const previousReceipt = index.get(metadata.actionId);
      checkPayload(metadata,previousReceipt);
      if (metadata.payload && previousReceipt?.payload) {
        // The issue body or certificate pair is stored once per action.
        const {payload,...reference} = metadata;
        metadata = reference;
      }
    }
    const fields = {seq:current.count+1,at:new Date().toISOString(),actor:redact(actor),event,
      detail:redact(detail),prev:current.head,...(metadata && {metadata})};
    const entry = {...fields,hash:digest(fields)};
    const mark = {count:entry.seq,head:entry.hash};
    this.cache = undefined;
    await commitJournal(this.dir,atomicWrite,previous,bytes,entry,state);
    this.seen = mark;
    const summary = {ok:true,...mark, entries:[structuredClone(entry),...current.entries.slice(0,49)]};
    indexEntry(index,structuredClone(entry));
    const line = logLine(entry);
    const key = await this.signature();
    assertLockOwned(this.dir);
    this.cache = {key,summary,prefix:prefix.update(line),bytes:bytes+Buffer.byteLength(line),index};
    return entry;
  }
  async append(event:string, actor:string, detail:string) {
    return withDataDirLock(this.dir,() => this.appendLocked(event,actor,detail));
  }
}
