// The landing queue and the landed log in the git common dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLanded, dropFromQueue, enqueue, landedLogPath, queuePath, readLanded, readQueue } from '../src/landing/queue.mjs';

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
