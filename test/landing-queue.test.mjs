// The landing queue and the landed log in the git common dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLanded, dropFromQueue, dueNotices, enqueue, landedLogPath, notifiedPath, queuePath, readLanded, readQueue } from '../src/landing/queue.mjs';

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bk-queue-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}

const entry = (branch, commit = 'a'.repeat(40), opened = false) => ({ branch, commit, at: '2026-12-02T10:00:00.000Z', opened });

test('enqueue then readQueue returns the entry', () => {
  const dir = repo();
  assert.equal(readQueue(dir).state, 'absent');
  assert.deepEqual(enqueue(dir, entry('curador/a')), { ok: true });
  const read = readQueue(dir);
  assert.equal(read.state, 'ok');
  assert.deepEqual(read.entries, [entry('curador/a')]);
});

test('enqueue of the same branch replaces its commit and opened', () => {
  const dir = repo();
  enqueue(dir, entry('curador/a'));
  enqueue(dir, entry('curador/a', 'b'.repeat(40), true));
  assert.deepEqual(readQueue(dir).entries, [entry('curador/a', 'b'.repeat(40), true)]);
});

test('enqueue refuses a malformed entry', () => {
  const dir = repo();
  assert.deepEqual(enqueue(dir, { ...entry('x'), commit: 'nope' }), { ok: false, code: 'invalid_entry' });
  assert.equal(readQueue(dir).state, 'absent');
});

test('dropFromQueue removes only that branch', () => {
  const dir = repo();
  enqueue(dir, entry('curador/a'));
  enqueue(dir, entry('curador/b'));
  assert.deepEqual(dropFromQueue(dir, 'curador/a'), { ok: true });
  assert.deepEqual(readQueue(dir).entries.map((e) => e.branch), ['curador/b']);
  dropFromQueue(dir, 'curador/b');
  assert.equal(readQueue(dir).state, 'absent');
});

test('a queue file of another shape reads as invalid, never as absent or empty', () => {
  const dir = repo();
  writeFileSync(queuePath(dir), JSON.stringify({ format: 1, proposals: [] }));
  assert.equal(readQueue(dir).state, 'invalid');
  assert.deepEqual(enqueue(dir, entry('curador/a')), { ok: false, code: 'invalid' });
});

test('the queue and landed paths are the same from a linked worktree', () => {
  const dir = repo();
  const linked = join(dir, '..', `${dir.split('/').pop()}-wt`);
  git(dir, 'worktree', 'add', '-q', '-b', 'curador/wt', linked);
  const real = realpathSync(linked);
  assert.equal(queuePath(real), queuePath(dir));
  assert.equal(landedLogPath(real), landedLogPath(dir));
  enqueue(real, entry('curador/wt'));
  assert.equal(readQueue(dir).entries.length, 1);
});

test('readLanded returns records at or after since and counts corrupt lines', () => {
  const dir = repo();
  assert.deepEqual(readLanded(dir), { records: [], corrupt: 0 });
  const rec = (at, number) => ({ at, number, title: 't', url: 'https://example.invalid/pull/1', branch: 'curador/a', commit: 'a'.repeat(40) });
  appendLanded(dir, rec('2026-12-01T10:00:00.000Z', 1));
  appendFileSync(landedLogPath(dir), 'not json\n[1]\n');
  appendLanded(dir, rec('2026-12-02T10:00:00.000Z', 2));
  const since = readLanded(dir, { since: new Date('2026-12-02T00:00:00.000Z') });
  assert.deepEqual(since.records.map((r) => r.number), [2]);
  assert.equal(since.corrupt, 2);
  assert.equal(readLanded(dir).records.length, 2);
});

// Ruling R42: one rule for the queue notices of both routines, recorded once in the common dir.
const AT = Date.parse('2026-12-02T10:00:00.000Z');
const later = (minutes) => new Date(AT + minutes * 60000);

test('dueNotices: a reason a person must act on is due at once, and only once', () => {
  const dir = repo();
  enqueue(dir, entry('curador/red'));
  const red = { branch: 'curador/red', reason: 'checks_failed' };
  assert.deepEqual(dueNotices(dir, [red], { now: later(1) }), [red]);
  assert.deepEqual(dueNotices(dir, [red], { now: later(2) }), [], 'told already');
  assert.deepEqual(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')), { 'curador/red:checks_failed': later(1).toISOString() });
  // The same branch kept for another reason is another condition.
  const conflict = { branch: 'curador/red', reason: 'conflicting' };
  assert.deepEqual(dueNotices(dir, [conflict], { now: later(3) }), [conflict]);
});

test('dueNotices: a wait is due only once its queue entry has waited more than two hours', () => {
  const dir = repo();
  enqueue(dir, entry('curador/slow'));
  for (const reason of ['checks_pending', 'checks_missing', 'mergeable_unknown', 'deadline', 'fetch_failed', 'view_failed']) {
    const slow = { branch: 'curador/slow', reason };
    assert.deepEqual(dueNotices(dir, [slow], { now: later(119) }), [], reason);
    assert.deepEqual(dueNotices(dir, [slow], { now: later(121) }), [slow], reason);
    assert.deepEqual(dueNotices(dir, [slow], { now: later(240) }), [], `${reason}: once`);
  }
  // A wait for a branch the queue does not hold has no age to measure: never due.
  assert.deepEqual(dueNotices(dir, [{ branch: 'curador/gone', reason: 'checks_pending' }], { now: later(600) }), []);
});

test('dueNotices: branches neither queued nor kept are pruned; a record that does not read is rewritten', () => {
  const dir = repo();
  enqueue(dir, entry('curador/a'));
  enqueue(dir, entry('curador/b'));
  const a = { branch: 'curador/a', reason: 'checks_failed' };
  const b = { branch: 'curador/b', reason: 'conflicting' };
  dueNotices(dir, [a, b], { now: later(1) });
  dropFromQueue(dir, 'curador/a');
  assert.deepEqual(dueNotices(dir, [b], { now: later(2) }), []);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(notifiedPath(dir), 'utf8'))), ['curador/b:conflicting']);
  writeFileSync(notifiedPath(dir), '{ not json');
  assert.deepEqual(dueNotices(dir, [b], { now: later(3) }), [b], 'an unreadable record counts as empty');
  assert.deepEqual(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')), { 'curador/b:conflicting': later(3).toISOString() });
});
