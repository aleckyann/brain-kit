// The intraday lease in the git common dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEASE_TTL_MS, leasePath, readLease, removeLease, writeLease } from '../src/intraday/lease.mjs';

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bk-lease-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

const T0 = new Date('2026-12-02T10:00:00.000Z');
const after = (ms) => new Date(T0.getTime() + ms);

test('absent when there is no file', () => {
  assert.deepEqual(readLease(repo(), { now: T0 }), { state: 'absent' });
});

test('fresh before expiresAt', () => {
  const dir = repo();
  assert.deepEqual(writeLease(dir, { now: T0 }), { ok: true });
  assert.deepEqual(readLease(dir, { now: after(LEASE_TTL_MS - 1) }), {
    state: 'fresh', at: T0.toISOString(), expiresAt: after(LEASE_TTL_MS).toISOString(),
  });
});

test('stale at and after expiresAt', () => {
  const dir = repo();
  writeLease(dir, { now: T0 });
  assert.equal(readLease(dir, { now: after(LEASE_TTL_MS) }).state, 'stale');
  assert.equal(readLease(dir, { now: after(LEASE_TTL_MS + 1) }).state, 'stale');
});

test('unreadable content is invalid', () => {
  const dir = repo();
  for (const text of ['not json', '{}', '{"at":"x","expiresAt":"y"}', '[]']) {
    writeFileSync(leasePath(dir), text);
    assert.equal(readLease(dir, { now: T0 }).state, 'invalid', text);
  }
});

test('a lease that expires far ahead, or ends before it starts, is invalid', () => {
  const dir = repo();
  writeLease(dir, { now: T0, ttlMs: 365 * 24 * 3600 * 1000 });
  assert.equal(readLease(dir, { now: T0 }).state, 'invalid');
  writeFileSync(leasePath(dir), JSON.stringify({ at: after(1000).toISOString(), expiresAt: T0.toISOString() }));
  assert.equal(readLease(dir, { now: T0 }).state, 'invalid');
});

test('removeLease deletes the file and tolerates a missing one', () => {
  const dir = repo();
  writeLease(dir, { now: T0 });
  removeLease(dir);
  assert.equal(readLease(dir, { now: T0 }).state, 'absent');
  removeLease(dir);
});

test('the same path from a linked worktree', () => {
  const dir = repo();
  const linked = join(realpathSync(mkdtempSync(join(tmpdir(), 'bk-lease-wt-'))), 'wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'other', linked);
  assert.equal(leasePath(linked), leasePath(dir));
  writeLease(linked, { now: T0 });
  assert.equal(readLease(dir, { now: T0 }).state, 'fresh');
});
