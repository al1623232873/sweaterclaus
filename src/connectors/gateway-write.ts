import { AppError } from '../core/errors.js';

export const CLAIM_LEASE_MS = 60_000;
export const GUARD_MS = 15_000;
const MAX_WRITE_MS = 20_000;
export type Preflight = () => Promise<{leaseExpiresAt:number;timeoutMs:number}>;

export function remainingWriteMs(leaseExpiresAt:number) {
  const remaining = leaseExpiresAt-Date.now();
  if (!(remaining > GUARD_MS)) throw new AppError(409,'STALE_ACTION');
  return Math.min(MAX_WRITE_MS,Math.max(1_000,remaining-2_000));
}

export async function gatewayPost(url:string,init:RequestInit,preflight?:Preflight) {
  let timeoutMs = MAX_WRITE_MS;
  if (preflight) {
    // The permit is returned only after SQLite commits and releases the lock.
    // A pause during COMMIT can consume part or all of the safe window.
    const permit = await preflight();
    timeoutMs = Math.min(permit.timeoutMs,remainingWriteMs(permit.leaseExpiresAt));
  }
  // Await the actual request, including abort rejection, before the caller
  // can checkpoint a gateway outcome or allow a confirmed retry.
  return await fetch(url,{...init,method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
}
