// The intraday lease: a time-bounded marker in the git common dir, so every
// worktree and environment sees it. A crashed session leaves it behind and it
// expires on its own. Callers treat 'invalid' like 'stale'.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { locateRepository } from '../guards/location.mjs';
import { writePrivate } from '../state.mjs';

const NAME = 'brain-kit-intraday.lease';
export const LEASE_TTL_MS = 1800000;

export const leasePath = (root, env = process.env) => join(locateRepository(root, env).commonDir, NAME);

const isTime = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

// { state: 'absent' | 'fresh' | 'stale' | 'invalid', at?, expiresAt? }; never throws.
export function readLease(root, { env = process.env, now = new Date() } = {}) {
  let text;
  try {
    text = readFileSync(leasePath(root, env), 'utf8');
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'absent' : 'invalid' };
  }
  let lease;
  try {
    lease = JSON.parse(text);
  } catch {
    return { state: 'invalid' };
  }
  if (lease === null || typeof lease !== 'object' || !isTime(lease.at) || !isTime(lease.expiresAt)) return { state: 'invalid' };
  const { at, expiresAt } = lease;
  const end = Date.parse(expiresAt);
  // A lease the kit wrote is never more than one TTL ahead and never ends before it starts.
  if (Date.parse(at) > end || end - now.getTime() > LEASE_TTL_MS) return { state: 'invalid' };
  return { state: now.getTime() < end ? 'fresh' : 'stale', at, expiresAt };
}

export function writeLease(root, { env = process.env, now = new Date(), ttlMs = LEASE_TTL_MS } = {}) {
  try {
    const at = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    writePrivate(leasePath(root, env), `${JSON.stringify({ at, expiresAt })}\n`);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: typeof error.code === 'string' ? error.code : 'error' };
  }
}

export function removeLease(root, { env = process.env } = {}) {
  try {
    rmSync(leasePath(root, env), { force: true });
  } catch { /* nothing to remove, or nothing readable: the TTL covers it */ }
}
