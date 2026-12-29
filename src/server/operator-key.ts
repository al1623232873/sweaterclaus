import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { chmod } from 'node:fs/promises';
import { atomicWrite, withDataDirLock } from '../core/data-lock.js';
import { readOptional } from '../core/audit-ledger.js';

export const OPERATOR_HEADER = 'x-sweaterclaus-key';
const hash = (value:string) => createHash('sha256').update(value).digest();

export async function operatorVerifier(dir:string) {
  const expected = await withDataDirLock(dir,async () => {
    const path = join(dir,'operator.key');
    const existing = await readOptional(path);
    const key = existing?.trim() || randomBytes(32).toString('hex');
    if (!existing?.trim()) await atomicWrite(path,key+'\n');
    await chmod(path,0o600);
    return hash(key);
  });
  return (input: string | string[] | undefined) =>
    typeof input === 'string' && timingSafeEqual(hash(input),expected);
}
