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
  assert.deepEqual(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')), { told: { 'curador/red:checks_failed': later(1).toISOString() }, seen: {} });
  // The same branch kept for another reason is another condition.
  const conflict = { branch: 'curador/red', reason: 'conflicting' };
  assert.deepEqual(dueNotices(dir, [conflict], { now: later(3) }), [conflict]);
});

// The follow-up of 03/12/2026: a wait's two hours are the condition's, from the first run that saw it.
test('dueNotices: a wait is due once the same branch and reason have been seen for two hours', () => {
  const dir = repo();
  enqueue(dir, entry('curador/slow'));
  for (const reason of ['checks_pending', 'checks_missing', 'mergeable_unknown', 'deadline', 'fetch_failed', 'view_failed']) {
    const slow = { branch: 'curador/slow', reason };
    assert.deepEqual(dueNotices(dir, [slow], { now: later(300) }), [], `${reason}: first seen, though queued five hours ago`);
    assert.deepEqual(dueNotices(dir, [slow], { now: later(419) }), [], reason);
    assert.deepEqual(dueNotices(dir, [slow], { now: later(420) }), [slow], reason);
    assert.deepEqual(dueNotices(dir, [slow], { now: later(540) }), [], `${reason}: once`);
  }
  assert.equal(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')).seen['curador/slow:fetch_failed'], later(300).toISOString());
});

test('dueNotices: an entry queued at 21:45 that meets a failed fetch at 07:00 is not said then, and is after two hours of it', () => {
  const dir = repo();
  enqueue(dir, { ...entry('curador/night'), at: '2026-12-02T21:45:00.000Z' });
  const night = { branch: 'curador/night', reason: 'fetch_failed' };
  const morning = (hm) => ({ now: new Date(`2026-12-03T${hm}:00.000Z`) });
  assert.deepEqual(dueNotices(dir, [night], morning('07:00')), []);
  assert.deepEqual(dueNotices(dir, [night], morning('08:45')), []);
  assert.deepEqual(dueNotices(dir, [night], morning('09:00')), [night]);
  assert.deepEqual(dueNotices(dir, [night], morning('09:15')), [], 'once');
});

test('dueNotices: branches neither queued nor kept are pruned; a record that does not read is rewritten', () => {
  const dir = repo();
  for (const branch of ['curador/a', 'curador/b', 'curador/c']) enqueue(dir, entry(branch));
  const a = { branch: 'curador/a', reason: 'checks_failed' };
  const b = { branch: 'curador/b', reason: 'conflicting' };
  const c = { branch: 'curador/c', reason: 'checks_pending' };
  dueNotices(dir, [a, b, c], { now: later(1) });
  assert.deepEqual(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')).seen, { 'curador/c:checks_pending': later(1).toISOString() });
  dropFromQueue(dir, 'curador/a');
  dropFromQueue(dir, 'curador/c');
  assert.deepEqual(dueNotices(dir, [b], { now: later(2) }), []);
  assert.deepEqual(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')), { told: { 'curador/b:conflicting': later(1).toISOString() }, seen: {} }, 'first-seen times are pruned the same way');
  writeFileSync(notifiedPath(dir), '{ not json');
  assert.deepEqual(dueNotices(dir, [b], { now: later(3) }), [b], 'an unreadable record counts as empty');
  assert.deepEqual(JSON.parse(readFileSync(notifiedPath(dir), 'utf8')), { told: { 'curador/b:conflicting': later(3).toISOString() }, seen: {} });
});
