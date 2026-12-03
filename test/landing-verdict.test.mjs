import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checksState, landingVerdict, pathAllowed } from '../src/landing/verdict.mjs';

const COMMIT = 'a'.repeat(40);
const entry = { branch: 'b', commit: COMMIT, at: '2026-12-02T00:00:00.000Z', opened: true };
const opts = { autoMergePaths: ['notes/', 'index.md'], ci: 'github-actions', defaultBranch: 'main' };
const ok = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
const pr = (extra = {}) => ({ state: 'OPEN', mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: COMMIT, files: [{ path: 'notes/a.md' }], statusCheckRollup: [ok], ...extra });
const verdict = (extra, o = opts) => landingVerdict(pr(extra), entry, o);

test('each reason maps to its action', () => {
  assert.deepEqual(verdict({}), { action: 'merge', reason: 'ok' });
  assert.deepEqual(verdict({ state: 'MERGED', mergeable: 'UNKNOWN' }), { action: 'drop', reason: 'merged' });
  assert.deepEqual(verdict({ state: 'CLOSED' }), { action: 'drop', reason: 'closed' });
  assert.deepEqual(verdict({ baseRefName: 'other' }), { action: 'drop', reason: 'wrong_base' });
  assert.deepEqual(verdict({ headRefOid: 'b'.repeat(40) }), { action: 'drop', reason: 'moved_head' });
  assert.deepEqual(verdict({ files: [{ path: 'scripts/x.md' }] }), { action: 'drop', reason: 'path_outside' });
  assert.deepEqual(verdict({ files: [{ path: 'notes/x.txt' }] }), { action: 'drop', reason: 'not_markdown' });
  assert.deepEqual(verdict({ mergeable: 'CONFLICTING' }), { action: 'keep', reason: 'conflicting' });
  assert.deepEqual(verdict({ mergeable: 'UNKNOWN' }), { action: 'wait', reason: 'mergeable_unknown' });
  assert.deepEqual(verdict({ statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '' }] }), { action: 'wait', reason: 'checks_pending' });
  assert.deepEqual(verdict({ statusCheckRollup: [] }), { action: 'wait', reason: 'checks_missing' });
  assert.deepEqual(verdict({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }), { action: 'keep', reason: 'checks_failed' });
});

test('100 files keeps as too_many_files', () => {
  const files = Array.from({ length: 100 }, (_, i) => ({ path: `notes/${i}.md` }));
  assert.deepEqual(verdict({ files }), { action: 'keep', reason: 'too_many_files' });
});

test('a StatusContext SUCCESS counts as success', () => {
  assert.equal(checksState([{ __typename: 'StatusContext', state: 'SUCCESS' }]), 'success');
  assert.equal(checksState([{ state: 'ERROR' }]), 'failed');
  assert.equal(checksState([ok, { status: 'COMPLETED', conclusion: 'SKIPPED' }, { status: 'COMPLETED', conclusion: 'NEUTRAL' }]), 'success');
});

test('ci none merges without checks', () => {
  assert.deepEqual(verdict({ statusCheckRollup: [] }, { ...opts, ci: 'none' }), { action: 'merge', reason: 'ok' });
});

test('paths match exactly: folder prefix, exact file, no case folding, no backslash', () => {
  assert.equal(pathAllowed('notes/a.md', ['notes/']), true);
  assert.equal(pathAllowed('notes2/a.md', ['notes/']), false);
  assert.equal(pathAllowed('Notes/a.md', ['notes/']), false);
  assert.equal(pathAllowed('index.md', ['index.md']), true);
  assert.equal(pathAllowed('index.md.md', ['index.md']), false);
  assert.equal(pathAllowed('notes/a.md', ['notes\\']), false);
});

test('zero files keeps as no_files', () => {
  assert.deepEqual(verdict({ files: [] }), { action: 'keep', reason: 'no_files' });
});
