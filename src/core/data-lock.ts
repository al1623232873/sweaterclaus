import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { renameSync } from 'node:fs';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from './errors.js';
import { recoverJournal } from './journal.js';

type Owner = {db:DatabaseSync;epoch:number;active:boolean};
const held = new AsyncLocalStorage<Map<string,Owner>>();
const queues = new Map<string,Promise<void>>();

export function assertLockOwned(dir:string) {
  const owner = held.getStore()?.get(resolve(dir));
  if (!owner?.active || !owner.db.isTransaction) throw new AppError(409,'LOCK_LOST');
  return owner.epoch;
}

export async function atomicWrite(path:string,text:string) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  const file = await open(tmp,'wx',0o600);
  try {
    try { await file.writeFile(text); await file.sync(); }
    finally { await file.close(); }
    if (held.getStore()?.has(resolve(dirname(path)))) assertLockOwned(dirname(path));
    renameSync(tmp,path);
  } catch (e) {
    await unlink(tmp).catch(err=>{ if (err.code !== 'ENOENT') throw err; });
    throw e;
  }
}

// SQLite rolls back a killed writer, while its independently fsynced state
// or prepared journal may already carry the next epoch. Also import the
// previous file-lock counter on upgrade.
async function diskEpoch(dir:string,name:string) {
  try {
    const data = JSON.parse(await readFile(join(dir,name),'utf8'));
    const value = name === '.sweaterclaus.epoch' ? data :
      name === 'tx.journal.json' ? data?.tx?.epoch : data?.epoch;
    return Number.isSafeInteger(value) && value > 0 ? value as number : 0;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    if (e instanceof SyntaxError) throw new AppError(503,'AUDIT_CHAIN_INVALID');
    throw e;
  }
}

function busy(e:unknown) {
  const error = e as {code?:string;errcode?:number};
  return error.code === 'SQLITE_BUSY' || ((error.errcode ?? 0) & 255) === 5;
}

async function begin(db:DatabaseSync) {
  const deadline = performance.now()+20000;
  for (;;) {
    try {
      // SQLite's own busy timeout is zero. Wait asynchronously so a worker
      // holding the transaction can always make progress on this event loop.
      // This database is only a mutex. Acquire the exclusive lock here so
      // a competing reader cannot force an upgrade to fail at COMMIT.
      db.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;');
      return;
    } catch (e) {
      if (!busy(e)) throw e;
      if (performance.now() >= deadline) throw new AppError(503,'DATA_LOCK_BUSY');
      await delay(12+Math.random()*35);
    }
  }
}

async function transaction<T>(dir:string,operation:()=>Promise<T>|T) {
  const db = new DatabaseSync(join(dir,'.sweaterclaus.lock.sqlite'));
  const owner:Owner = {db,epoch:0,active:false};
  try {
    await begin(db);
    db.exec('CREATE TABLE IF NOT EXISTS lock_meta (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL);'+
      'INSERT OR IGNORE INTO lock_meta VALUES (1,0);');
    const floor = Math.max(...await Promise.all(['state.json','tx.journal.json','.sweaterclaus.epoch']
      .map(name=>diskEpoch(dir,name))));
    db.prepare('UPDATE lock_meta SET epoch = max(epoch, ?) + 1 WHERE id=1').run(floor);
    owner.epoch = Number(db.prepare('SELECT epoch FROM lock_meta WHERE id=1').get()?.epoch);
    if (!Number.isSafeInteger(owner.epoch)) throw new AppError(503,'INVALID_LOCK_EPOCH');
    owner.active = true;
    const result = await held.run(new Map(held.getStore()).set(dir,owner),async()=>{
      await recoverJournal(dir,atomicWrite);
      return await operation();
    });
    db.exec('COMMIT');
    return result;
  } finally {
    owner.active = false;
    try { if (db.isTransaction) db.exec('ROLLBACK'); }
    finally { db.close(); }
  }
}

// The callback runs before COMMIT. Return the data needed for external
// requests and start them only after awaiting this function successfully.
export async function withDataDirLock<T>(dir:string,operation:()=>Promise<T>|T):Promise<T> {
  const key = resolve(dir);
  if (held.getStore()?.get(key)?.active) throw new AppError(500,'RECURSIVE_DATA_LOCK');
  const previous = queues.get(key) ?? Promise.resolve();
  let release!:()=>void;
  const current = new Promise<void>(done=>{release=done;});
  queues.set(key,current);
  await previous;
  try {
    await mkdir(key,{recursive:true});
    return await transaction(key,operation);
  } finally {
    release();
    if (queues.get(key) === current) queues.delete(key);
  }
}
