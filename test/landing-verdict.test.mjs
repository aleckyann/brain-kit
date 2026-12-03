import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checksState, landingVerdict, pathAllowed, WAIT_REASONS } from '../src/landing/verdict.mjs';

const COMMIT = 'a'.repeat(40);
const entry = { branch: 'b', commit: COMMIT, at: '2026-12-02T00:00:00.000Z', opened: true };
const opts = { autoMergePaths: ['notes/', 'index.md'], ci: 'github-actions', defaultBranch: 'main', paths: ['notes/a.md'] };
const ok = { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' };
const pr = (extra = {}) => ({ state: 'OPEN', mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: COMMIT, statusCheckRollup: [ok], ...extra });
const verdict = (extra, o = {}) => landingVerdict(pr(extra), entry, { ...opts, ...o });
const keep = (reason) => ({ action: 'keep', reason });

test('each reason maps to its action: only MERGED and CLOSED drop', () => {
  assert.deepEqual(verdict({}), { action: 'merge', reason: 'ok' });
  assert.deepEqual(verdict({ state: 'MERGED', mergeable: 'UNKNOWN' }), { action: 'drop', reason: 'merged' });
  assert.deepEqual(verdict({ state: 'CLOSED' }), { action: 'drop', reason: 'closed' });
  assert.deepEqual(verdict({ state: 'DRAFT' }), keep('unknown_state'));
  assert.deepEqual(landingVerdict({}, entry, opts), keep('unknown_state'));
  assert.deepEqual(landingVerdict([], entry, opts), keep('unknown_state'));
  assert.deepEqual(verdict({ baseRefName: 'other' }), keep('wrong_base'));
  assert.deepEqual(verdict({ headRefOid: 'b'.repeat(40) }), keep('moved_head'));
  assert.deepEqual(verdict({}, { paths: ['scripts/x.md'] }), keep('path_outside'));
  assert.deepEqual(verdict({}, { paths: ['notes/x.txt'] }), keep('not_markdown'));
  assert.deepEqual(verdict({}, { paths: null }), keep('commit_missing'));
  assert.deepEqual(verdict({ mergeable: 'CONFLICTING' }), keep('conflicting'));
  assert.deepEqual(verdict({ mergeable: 'UNKNOWN' }), { action: 'wait', reason: 'mergeable_unknown' });
  assert.deepEqual(verdict({ statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '' }] }), { action: 'wait', reason: 'checks_pending' });
  assert.deepEqual(verdict({ statusCheckRollup: [] }), { action: 'wait', reason: 'checks_missing' });
  assert.deepEqual(verdict({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }), keep('checks_failed'));
});

test('WAIT_REASONS holds every reason a verdict waits on, the deadline\'s, and no reason a verdict keeps for', () => {
  const waits = [verdict({ mergeable: 'UNKNOWN' }), verdict({ statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: '' }] }), verdict({ statusCheckRollup: [] })];
  for (const v of waits) assert.ok(v.action === 'wait' && WAIT_REASONS.includes(v.reason), v.reason);
  const kept = [verdict({ mergeable: 'CONFLICTING' }), verdict({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }), verdict({ headRefOid: 'b'.repeat(40) }), verdict({}, { paths: ['scripts/x.md'] })];
  for (const v of kept) assert.ok(v.action === 'keep' && !WAIT_REASONS.includes(v.reason), v.reason);
  assert.ok(WAIT_REASONS.includes('deadline'), 'an entry the run\'s deadline did not reach waits too');
});

test('zero files keeps as no_files', () => {
  assert.deepEqual(verdict({}, { paths: [] }), keep('no_files'));
});

test('every file must pass: one bad path among good ones does not merge', () => {
  assert.deepEqual(verdict({}, { paths: ['notes/a.md', 'scripts/x.md'] }), keep('path_outside'));
  assert.deepEqual(verdict({}, { paths: ['notes/a.md', 'notes/b.txt'] }), keep('not_markdown'));
  assert.deepEqual(verdict({}, { paths: ['notes/a.md', null] }), keep('path_outside'));
  assert.deepEqual(verdict({}, { paths: ['notes/a.md', 'index.md'] }), { action: 'merge', reason: 'ok' });
});

test('an agent instruction file is kept at any depth', () => {
  for (const p of ['notes/CLAUDE.md', 'notes/deep/AGENTS.md', 'notes/GEMINI.md']) assert.deepEqual(verdict({}, { paths: [p] }), keep('instruction_file'), p);
  assert.deepEqual(verdict({}, { paths: ['notes/claude-notes.md'] }), { action: 'merge', reason: 'ok' });
});

test('instruction file names match case-insensitively, CLAUDE.local.md included', () => {
  for (const p of ['notes/claude.md', 'notes/CLAUDE.local.md', 'notes/Agents.MD']) assert.deepEqual(verdict({}, { paths: [p] }), keep('instruction_file'), p);
});

test('a symlink or gitlink among the paths is not_regular_file', () => {
  assert.deepEqual(verdict({}, { paths: ['notes/a.md', { irregular: 'notes/x.md' }] }), keep('not_regular_file'));
});

test('every check must pass', () => {
  assert.equal(checksState([ok, { status: 'COMPLETED', conclusion: 'FAILURE' }]), 'failed');
  assert.equal(checksState([ok, { status: 'IN_PROGRESS', conclusion: '' }]), 'pending');
  assert.equal(checksState([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }]), 'failed');
});

test('a StatusContext SUCCESS counts as success', () => {
  assert.equal(checksState([{ __typename: 'StatusContext', state: 'SUCCESS' }]), 'success');
  assert.equal(checksState([{ state: 'ERROR' }]), 'failed');
  assert.equal(checksState([ok, { status: 'COMPLETED', conclusion: 'SKIPPED' }, { status: 'COMPLETED', conclusion: 'NEUTRAL' }]), 'success');
});

test('a rollup of only NEUTRAL or SKIPPED is missing', () => {
  assert.equal(checksState([{ status: 'COMPLETED', conclusion: 'SKIPPED' }]), 'missing');
  assert.equal(checksState([{ status: 'COMPLETED', conclusion: 'NEUTRAL' }, { status: 'COMPLETED', conclusion: 'SKIPPED' }]), 'missing');
});

test('ci none merges without checks; ci absent still requires them', () => {
  assert.deepEqual(verdict({ statusCheckRollup: [] }, { ci: 'none' }), { action: 'merge', reason: 'ok' });
  const failing = [{ status: 'COMPLETED', conclusion: 'FAILURE' }];
  assert.deepEqual(verdict({ statusCheckRollup: failing }, { ci: undefined }), keep('checks_failed'));
  assert.deepEqual(verdict({ statusCheckRollup: [] }, { ci: undefined }), { action: 'wait', reason: 'checks_missing' });
});

test('paths match exactly: folder prefix, exact file, no case folding, no backslash', () => {
  assert.equal(pathAllowed('notes/a.md', ['notes/']), true);
  assert.equal(pathAllowed('notes2/a.md', ['notes/']), false);
  assert.equal(pathAllowed('Notes/a.md', ['notes/']), false);
  assert.equal(pathAllowed('index.md', ['index.md']), true);
  assert.equal(pathAllowed('index.md.md', ['index.md']), false);
  assert.equal(pathAllowed('notes/a.md', ['notes\\']), false);
});
