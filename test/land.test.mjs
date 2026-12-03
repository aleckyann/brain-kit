import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runLand } from '../src/commands/land.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { enqueue, readLanded, readQueue, queuePath } from '../src/landing/queue.mjs';
import { createTranslator } from '../src/lang.mjs';
import { writeLand, green } from './helpers/fake-gh-land.mjs';
import { git } from './helpers/git-repo.mjs';
import { makeProposeWorld } from './helpers/propose-world.mjs';

const t = createTranslator('en');
const COMMIT = 'c'.repeat(40);
const BR = 'bot/x';

function world({ autoMerge = true } = {}) {
  const w = makeProposeWorld();
  const file = join(w.vault, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.git.auto_merge = autoMerge;
  config.git.auto_merge_paths = ['notes/'];
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  git(w.vault, ['config', 'remote.origin.url', 'https://github.com/ana/vault.git']);
  assert.equal(enqueue(w.vault, { branch: BR, commit: COMMIT, at: '2026-12-02T00:00:00.000Z', opened: true }, { env: w.env }).ok, true);
  return w;
}

async function land(w, spec, deps = {}) {
  const env = spec === null ? w.env : { ...w.env, FAKE_GH_LAND: writeLand(w.base, spec) };
  let clock = 0;
  let stdout = '';
  let stderr = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
  const code = await runLand([], io, t, { env, cwd: w.vault, now: () => clock, sleep: async (ms) => { clock += ms; }, pollMs: 5000, maxWaitMs: 90000, ...deps });
  return { code, stdout, stderr };
}
const merge = { status: 0, stderr: '' };
const calls = (w, verb) => w.ghCalls().filter((c) => c.args[1] === verb);

test('merges a green pull request, records it in the landed log and empties the queue', async () => {
  const w = world();
  const run = await land(w, { [BR]: { views: [green(COMMIT)], merge } });
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(readQueue(w.vault, w.env).entries.length, 0);
  const { records } = readLanded(w.vault, { env: w.env });
  assert.equal(records.length, 1);
  assert.deepEqual({ ...records[0], at: undefined }, { at: undefined, number: 7, title: 'Record', url: 'https://example.invalid/ana/vault/pull/7', branch: BR, commit: COMMIT });
});

test('passes --match-head-commit with the queued commit', async () => {
  const w = world();
  await land(w, { [BR]: { views: [green(COMMIT)], merge } });
  assert.deepEqual(calls(w, 'merge').map((c) => c.args), [['pr', 'merge', BR, '--merge', '--match-head-commit', COMMIT, '--repo', 'github.com/ana/vault']]);
});

test('an empty rollup is polled until checks succeed within the budget', async () => {
  const w = world();
  const run = await land(w, { [BR]: { views: [green(COMMIT, { statusCheckRollup: [] }), green(COMMIT, { statusCheckRollup: [] }), green(COMMIT)], merge } });
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(w, 'view').length, 3);
  assert.equal(calls(w, 'merge').length, 1);
});

test('a pull request still pending after the budget is kept and the exit is 3', async () => {
  const w = world();
  const run = await land(w, { [BR]: { views: [green(COMMIT, { statusCheckRollup: [] })], merge } });
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /bot\/x \(checks_missing\)/);
  assert.equal(calls(w, 'merge').length, 0);
  assert.equal(readQueue(w.vault, w.env).entries.length, 1);
});

test('mergeable UNKNOWN then MERGEABLE merges', async () => {
  const w = world();
  const run = await land(w, { [BR]: { views: [green(COMMIT, { mergeable: 'UNKNOWN' }), green(COMMIT)], merge } });
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(w, 'merge').length, 1);
});

test('a merged or closed pull request is dropped without a merge call', async () => {
  for (const state of ['MERGED', 'CLOSED']) {
    const w = world();
    const run = await land(w, { [BR]: { views: [green(COMMIT, { state, mergeable: 'UNKNOWN' })], merge } });
    assert.equal(run.code, EXIT.OK, run.stderr);
    assert.equal(calls(w, 'merge').length, 0);
    assert.equal(readQueue(w.vault, w.env).entries.length, 0);
    assert.equal(readLanded(w.vault, { env: w.env }).records.length, 0);
  }
});

test('a failed merge keeps the entry', async () => {
  const w = world();
  const run = await land(w, { [BR]: { views: [green(COMMIT)], merge: { status: 1, stderr: 'head moved' } } });
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /merge_failed/);
  assert.equal(readQueue(w.vault, w.env).entries.length, 1);
});

test('auto_merge off prints land.disabled and calls no gh', async () => {
  const w = world({ autoMerge: false });
  const run = await land(w, null);
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.stdout.trim(), t('land.disabled'));
  assert.equal(w.ghCalls().length, 0);
});

test('an unreadable queue merges nothing and exits 1', async () => {
  const w = world();
  writeFileSync(queuePath(w.vault, w.env), '{not json');
  const run = await land(w, { [BR]: { views: [green(COMMIT)], merge } });
  assert.equal(run.code, EXIT.FAILURE);
  assert.equal(w.ghCalls().length, 0);
});

test('every gh call carries --repo', async () => {
  const w = world();
  await land(w, { [BR]: { views: [green(COMMIT)], merge } });
  assert.ok(w.ghCalls().length >= 2);
  for (const c of w.ghCalls()) assert.deepEqual(c.args.slice(-2), ['--repo', 'github.com/ana/vault']);
});

test('an unresolvable repository keeps every entry with no_repo and calls no gh', async () => {
  const w = world();
  git(w.vault, ['config', 'remote.origin.url', w.remote]);
  const run = await land(w, { [BR]: { views: [green(COMMIT)], merge } });
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /bot\/x \(no_repo\)/);
  assert.equal(w.ghCalls().length, 0);
});
