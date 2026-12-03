// `propose` fills the landing queue when git.auto_merge is on, in a round or
// by hand, and does nothing about it when the key is absent or false.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runPropose } from '../src/commands/propose.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { acquireLock } from '../src/guards/lock.mjs';
import { readQueue, queuePath } from '../src/landing/queue.mjs';
import { createTranslator } from '../src/lang.mjs';
import { walkVault } from '../src/vault.mjs';
import { git } from './helpers/git-repo.mjs';
import { BRANCH, NOW, makeProposeWorld, note } from './helpers/propose-world.mjs';

const t = createTranslator('en');

async function propose(world, argv, env = world.env) {
  let stdout = '';
  let stderr = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
  const code = await runPropose(argv, io, t, { env, cwd: world.vault, now: () => NOW, walkVault, tmpdir: world.tmp });
  return { code, stdout, stderr };
}

// The config change is committed in the other clone and pulled, as a person would.
function setAutoMerge(world, value) {
  git(world.elsewhere, ['pull', '-q']);
  const file = join(world.elsewhere, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.git.auto_merge = value;
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  git(world.elsewhere, ['commit', '-q', '-am', 'auto merge']);
  git(world.elsewhere, ['push', '-q', 'origin', 'main']);
  git(world.vault, ['pull', '-q']);
}

function bareCloneOf(world, name) {
  const dir = join(world.base, name);
  git(world.base, ['clone', '-q', '--bare', world.remote, dir]);
  return dir;
}

const entries = (world) => readQueue(world.vault, world.env).entries;

test('with auto_merge on, an opened pull request is queued with its branch and commit', async () => {
  const world = makeProposeWorld();
  setAutoMerge(world, true);
  world.write('notes/a.md', note('A'));
  const run = await propose(world, ['A', '--only', 'notes/a.md']);
  assert.equal(run.code, EXIT.OK, run.stderr);
  const [entry, ...rest] = entries(world);
  assert.equal(rest.length, 0);
  assert.deepEqual(entry, { branch: BRANCH, commit: world.remoteSha(`refs/heads/${BRANCH}`), at: NOW.toISOString(), opened: true });
});

test('with auto_merge absent or false, no queue file exists after propose', async () => {
  const absent = makeProposeWorld();
  absent.write('notes/a.md', note('A'));
  assert.equal((await propose(absent, ['A', '--only', 'notes/a.md'])).code, EXIT.OK);
  assert.equal(existsSync(queuePath(absent.vault, absent.env)), false);
  const off = makeProposeWorld();
  setAutoMerge(off, false);
  off.write('notes/a.md', note('A'));
  assert.equal((await propose(off, ['A', '--only', 'notes/a.md'])).code, EXIT.OK);
  assert.equal(existsSync(queuePath(off.vault, off.env)), false);
});

test('a partial publish is queued with opened false', async () => {
  const world = makeProposeWorld();
  setAutoMerge(world, true);
  const first = bareCloneOf(world, 'first.git');
  const second = bareCloneOf(world, 'second.git');
  git(world.vault, ['config', '--add', 'remote.origin.pushurl', first]);
  git(world.vault, ['config', '--add', 'remote.origin.pushurl', second]);
  writeFileSync(join(second, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  world.write('notes/a.md', note('A'));
  const run = await propose(world, ['A', '--only', 'notes/a.md']);
  assert.equal(run.code, EXIT.DEGRADED, run.stderr);
  assert.deepEqual(entries(world), [{ branch: BRANCH, commit: git(first, ['rev-parse', BRANCH]).trim(), at: NOW.toISOString(), opened: false }]);
});

test('inside a round the published branch is queued as well', async () => {
  const world = makeProposeWorld();
  setAutoMerge(world, true);
  world.write('notes/a.md', note('A'));
  const round = acquireLock(world.vault, { command: 'curate', env: world.env, now: NOW });
  try {
    const run = await propose(world, ['A', '--only', 'notes/a.md'], { ...world.env, BRAIN_KIT_ROUND_TOKEN: round.token });
    assert.equal(run.code, EXIT.OK, run.stderr);
    assert.deepEqual(entries(world).map((e) => [e.branch, e.opened]), [[BRANCH, true]]);
  } finally {
    round.release();
  }
});

test('adding to an open pull request replaces the queued commit', async () => {
  const world = makeProposeWorld();
  setAutoMerge(world, true);
  world.write('notes/a.md', note('A'));
  assert.equal((await propose(world, ['A', '--only', 'notes/a.md'])).code, EXIT.OK);
  const first = entries(world)[0].commit;
  world.write('notes/a.md', `${note('A')}more\n`);
  const run = await propose(world, ['A again', '--only', 'notes/a.md']);
  assert.equal(run.code, EXIT.OK, run.stderr);
  const second = world.remoteSha(`refs/heads/${BRANCH}`);
  assert.notEqual(second, first);
  assert.deepEqual(entries(world).map((e) => [e.branch, e.commit, e.opened]), [[BRANCH, second, true]]);
});

test('a queue that cannot be written leaves the pull request open, exits 3 and names the file', async () => {
  const world = makeProposeWorld();
  setAutoMerge(world, true);
  const file = queuePath(world.vault, world.env);
  mkdirSync(file); // a directory where the queue file belongs
  world.write('notes/a.md', note('A'));
  const run = await propose(world, ['A', '--only', 'notes/a.md']);
  assert.equal(run.code, EXIT.DEGRADED, run.stderr);
  assert.ok(run.stderr.includes(t('propose.queue_failed', { file })), run.stderr);
  assert.equal(world.ghCalls().filter((c) => c.args[1] === 'create').length, 1, 'the pull request was opened');
});
