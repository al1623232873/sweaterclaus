import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from './errors.js';
import type { LedgerEntry } from './audit-ledger.js';
import { assertLockOwned } from './data-lock.js';

type Write = (path:string, text:string)=>Promise<void>;
type Transaction = {
  before:{ledger:string|null; mark:string|null; state:string|null};
  entry:LedgerEntry|null;
  state:string|null;
} & ({version:1} | {version:2;epoch:number;beforeBytes:number;appendUtf8:string});
const sha = (bytes:string|Buffer) => createHash('sha256').update(bytes).digest('hex');
const fingerprint = (bytes:Buffer|null) => bytes === null ? null : sha(bytes);
const paths = (dir:string) => ({
  log:join(dir,'audit-ledger.ndjson'), mark:join(dir,'audit-ledger.hwm.json'),
  state:join(dir,'state.json'), journal:join(dir,'tx.journal.json'),
});
const invalid = () => new AppError(503,'AUDIT_CHAIN_INVALID');
const hwm = (e:LedgerEntry) => JSON.stringify({count:e.seq,head:e.hash});
export const logLine = (e:LedgerEntry) => JSON.stringify(e)+'\n';

async function read(path:string) {
  try { return await readFile(path); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}

async function syncDirectory(dir:string) {
  if (process.platform === 'win32') return;
  const handle = await open(dir,'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function finish(dir:string,tx:Transaction,write:Write,done={written:0,mark:false,state:false}) {
  const p = paths(dir);
  if (tx.entry) {
    const line = Buffer.from(logLine(tx.entry));
    // A fully visible line may still have been interrupted before fsync.
    if (done.written < line.length || !done.mark) {
      assertLockOwned(dir);
      const file = await open(p.log,'a',0o600);
      try {
        let offset = done.written;
        while (offset < line.length) {
          assertLockOwned(dir);
          const n = writeSync(file.fd,line,offset,line.length-offset);
          if (!n) throw new Error('LEDGER_SHORT_WRITE');
          offset += n;
        }
        await file.sync();
      }
      finally { await file.close(); }
    }
    if (!done.mark) {
      assertLockOwned(dir);
      await write(p.mark,hwm(tx.entry));
    }
  }
  if (tx.state !== null && !done.state) {
    assertLockOwned(dir);
    await write(p.state,tx.state);
  }
  await syncDirectory(dir);
  assertLockOwned(dir);
  unlinkSync(p.journal);
  await syncDirectory(dir);
}

// The verified prefix hash can be copied from the ledger's streaming hash.
// The journal needs only the new line, never the entire ledger.
export async function commitJournal(dir:string,write:Write,ledger:string|null,beforeBytes:number,entry:LedgerEntry|null,state:string|null) {
  const p = paths(dir);
  const [mark,previous] = await Promise.all([read(p.mark),read(p.state)]);
  const epoch = assertLockOwned(dir);
  if (previous && JSON.parse(previous.toString()).epoch > epoch) throw new AppError(409,'LOCK_LOST');
  const tx:Transaction = {version:2,epoch,beforeBytes,appendUtf8:entry ? logLine(entry) : '',
    before:{ledger,mark:fingerprint(mark),state:fingerprint(previous)},entry,
    state:state === null ? null : JSON.stringify({...JSON.parse(state),epoch})};
  assertLockOwned(dir);
  await write(p.journal,JSON.stringify({tx,checksum:sha(JSON.stringify(tx))}));
  await syncDirectory(dir);
  await finish(dir,tx,write);
}

// Called under the directory lock before readers or writers can see a torn commit.
export async function recoverJournal(dir:string,write:Write) {
  const p = paths(dir);
  const raw = await read(p.journal);
  if (raw === null) return;
  let tx:Transaction;
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    tx = parsed.tx;
    if (![1,2].includes(tx.version) || !tx.before || parsed.checksum !== sha(JSON.stringify(tx))) throw invalid();
    if (tx.entry) {
      const {hash,...fields} = tx.entry;
      if (hash !== sha(JSON.stringify(fields))) throw invalid();
    }
    if (tx.state !== null) JSON.parse(tx.state);
    if (tx.version === 2 && (!Number.isSafeInteger(tx.beforeBytes) || tx.beforeBytes < 0 ||
        !Number.isSafeInteger(tx.epoch) || tx.epoch < 1 ||
        tx.appendUtf8 !== (tx.entry ? logLine(tx.entry) : '') ||
        (tx.state !== null && JSON.parse(tx.state).epoch !== tx.epoch))) throw invalid();
  } catch { throw invalid(); }

  // Validate all three images before any repair. Work in bytes so a torn
  // UTF-8 code point is recoverable without decoding the partial line.
  const [log,mark,state] = await Promise.all([read(p.log),read(p.mark),read(p.state)]);
  const ownerEpoch = assertLockOwned(dir);
  const bytes = log ?? Buffer.alloc(0);
  const suffix = Buffer.from(tx.entry ? logLine(tx.entry) : '');
  // Old journals only carried the digest. Find the last complete boundary.
  const before = tx.version === 2 ? tx.beforeBytes : fingerprint(log) === tx.before.ledger
    ? bytes.length : bytes.lastIndexOf(10,bytes.length-2)+1;
  const written = bytes.length-before;
  if (written < 0 || written > suffix.length ||
      (before ? sha(bytes.subarray(0,before)) : null) !== tx.before.ledger ||
      !bytes.subarray(before).equals(suffix.subarray(0,written)) ||
      (!tx.entry && fingerprint(log) !== tx.before.ledger)) throw invalid();
  const done = {
    written,
    mark:!!(tx.entry && mark?.equals(Buffer.from(hwm(tx.entry)))),
    state:tx.state !== null && !!state?.equals(Buffer.from(tx.state)),
  };
  if ((!done.mark && fingerprint(mark) !== tx.before.mark) ||
      (!done.state && fingerprint(state) !== tx.before.state)) throw invalid();
  if (tx.version === 2 && (tx.epoch > ownerEpoch ||
      (state && JSON.parse(state.toString()).epoch > tx.epoch))) throw invalid();
  await finish(dir,tx,write,done);
}
