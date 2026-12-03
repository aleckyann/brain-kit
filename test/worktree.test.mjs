import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { clearFolder, fastForwardVault, kitWorktreePath, prepareKitWorktree } from '../src/worktree.mjs';
import { git, CLEAN_ENV } from './helpers/git-repo.mjs';
import { makeWorld, repoState } from './helpers/sync-world.mjs';
import { fingerprint } from './helpers/propose-world.mjs';
import { stateRootFor, vaultIdFor } from '../src/state.mjs';

function world() {
  const w = makeWorld({ prefix: 'brain-kit-worktree-' });
  // HOME and XDG_STATE_HOME stay inside the world, so no worktree lands in the real home.
  return { ...w, env: { ...w.env } };
}

test('kitWorktreePath sits beside the state root, outside any vault state dir', () => {
  const w = world();
  const path = kitWorktreePath(w.vault, 'curate', w.env);
  assert.equal(path, join(dirname(stateRootFor(w.env)), 'brain-kit-worktrees', vaultIdFor(w.vault), 'curate'));
});

test('first use adds a detached worktree at the fetched tip', () => {
  const w = world();
  w.publish(1);
  const result = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.created, true);
  assert.equal(result.path, kitWorktreePath(w.vault, 'curate', w.env));
  assert.equal(result.tip, w.sha('refs/heads/main', w.elsewhere));
  assert.equal(git(result.path, ['rev-parse', 'HEAD']).trim(), result.tip);
  assert.equal(git(result.path, ['branch', '--show-current']).trim(), '');
});

test('a later use discards files left in the worktree and moves to the new tip', () => {
  const w = world();
  const first = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  writeFileSync(join(first.path, 'index.md'), 'edited\n');
  writeFileSync(join(first.path, 'stray.md'), 'stray\n');
  w.publish(1);
  const second = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.created, false);
  assert.notEqual(second.tip, first.tip);
  assert.equal(git(second.path, ['rev-parse', 'HEAD']).trim(), second.tip);
  assert.equal(existsSync(join(second.path, 'stray.md')), false);
  assert.equal(readFileSync(join(second.path, 'index.md'), 'utf8'), '# Index\n');
  assert.equal(git(second.path, ['status', '--porcelain']), '');
});

test('a worktree folder deleted by hand is recreated', () => {
  const w = world();
  const first = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  rmSync(first.path, { recursive: true, force: true });
  const second = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.created, true);
  assert.equal(git(second.path, ['rev-parse', 'HEAD']).trim(), second.tip);
});

// R28: the meeting routine's preparation fits its Bash call.
test('a fetch timeout bounds each network call of the preparation', () => {
  const w = world();
  // An ssh that never answers: without the timeout, ls-remote waits ten seconds for it.
  const ssh = join(w.base, 'silent-ssh');
  writeFileSync(ssh, '#!/bin/sh\nexec sleep 10 2>/dev/null\n');
  chmodSync(ssh, 0o755);
  git(w.vault, ['remote', 'set-url', 'origin', 'ssh://example.invalid/remote.git']);
  const started = Date.now();
  const result = prepareKitWorktree(w.vault, 'intraday', { env: { ...w.env, GIT_SSH: ssh, GIT_SSH_VARIANT: 'simple' }, timeout: 500 });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(Date.now() - started < 5000, `the preparation took ${Date.now() - started} ms`);
});

test('an unreachable remote gives offline and changes nothing', () => {
  const w = world();
  git(w.vault, ['remote', 'set-url', 'origin', 'ssh://no-such-host.invalid/repo.git']);
  const before = repoState(w.vault);
  const result = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'offline', JSON.stringify(result));
  assert.equal(existsSync(kitWorktreePath(w.vault, 'curate', w.env)), false);
  assert.deepEqual(repoState(w.vault), before);
});

test('a vault with no remote gives no_default_branch', () => {
  const w = world();
  git(w.vault, ['remote', 'remove', 'origin']);
  const result = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.deepEqual([result.ok, result.reason], [false, 'no_default_branch']);
});

test('the main checkout keeps its branch and its dirty files', () => {
  const w = world();
  writeFileSync(join(w.vault, 'index.md'), 'my uncommitted edit\n');
  writeFileSync(join(w.vault, 'draft.md'), 'draft\n');
  w.publish(1);
  const before = repoState(w.vault);
  const result = prepareKitWorktree(w.vault, 'intraday', { env: w.env });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = repoState(w.vault);
  assert.equal(after.head, before.head);
  assert.equal(after.status, before.status);
  assert.equal(readFileSync(join(w.vault, 'index.md'), 'utf8'), 'my uncommitted edit\n');
  assert.equal(git(w.vault, ['symbolic-ref', '--short', 'HEAD']).trim(), 'main');
});

test('a name outside the allowed alphabet is refused', () => {
  const w = world();
  assert.throws(() => kitWorktreePath(w.vault, '../x', w.env), TypeError);
});

test('a stale registration with the folder still present is repaired', () => {
  const w = world();
  const first = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  rmSync(join(w.vault, '.git', 'worktrees'), { recursive: true, force: true });
  const second = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.path, first.path);
  assert.equal(git(second.path, ['rev-parse', 'HEAD']).trim(), second.tip);
});

test('a non-empty plain directory at the worktree path is replaced', () => {
  const w = world();
  const path = kitWorktreePath(w.vault, 'curate', w.env);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'half.txt'), 'half made\n');
  const result = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(existsSync(join(path, 'half.txt')), false);
  assert.equal(git(path, ['rev-parse', 'HEAD']).trim(), result.tip);
});

test('an ignored file left in the worktree is gone after the next use', () => {
  const w = world();
  const first = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  git(first.path, ['config', 'core.excludesFile', join(w.base, 'ignore')]);
  writeFileSync(join(w.base, 'ignore'), 'out.log\n');
  writeFileSync(join(first.path, 'out.log'), 'old output\n');
  const second = prepareKitWorktree(w.vault, 'curate', { env: w.env });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(existsSync(join(second.path, 'out.log')), false);
});

test('a folder outside the worktrees root, or holding the vault, is never removed', () => {
  const w = world();
  const outside = join(w.base, 'precious');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep\n');
  assert.match(clearFolder(w.vault, outside, w.env), /refusing/);
  assert.match(clearFolder(w.vault, w.base, w.env), /refusing/);
  assert.match(clearFolder(w.vault, w.vault, w.env), /refusing/);
  assert.equal(existsSync(join(outside, 'keep.txt')), true);
  assert.equal(existsSync(join(w.vault, 'index.md')), true);
});

// --- fastForwardVault (ruling R37): the person's checkout follows the tip only when that is safe.

// The checkout as a person would compare it: HEAD, every ref, packed-refs, config, the index's
// bytes and every file's bytes, mode and modification time. The remote-tracking ref is fetched
// first, so a skip that fetched leaves the very same value.
function settled(w) {
  git(w.vault, ['fetch', '-q', 'origin']);
  return fingerprint(w.vault);
}

test('fastForwardVault brings a clean checkout on the default branch to the fetched tip', () => {
  const w = world();
  const from = w.sha('HEAD');
  w.publish(2);
  const result = fastForwardVault(w.vault, { env: w.env });
  const tip = w.sha('refs/heads/main', w.elsewhere);
  assert.deepEqual(result, { result: 'fast_forwarded', from, to: tip });
  assert.equal(w.sha('HEAD'), tip);
  assert.equal(git(w.vault, ['symbolic-ref', '--short', 'HEAD']).trim(), 'main');
  assert.equal(git(w.vault, ['status', '--porcelain=v1', '--untracked-files=all']), '');
  assert.deepEqual(fastForwardVault(w.vault, { env: w.env }), { result: 'up_to_date' }, 'a second call finds it level');
});

test('fastForwardVault skips, the checkout byte for byte unchanged, when dirty, on another branch, mid-operation, not behind or with an ignored file in the way', () => {
  const cases = {
    dirty: (w) => { writeFileSync(join(w.vault, 'index.md'), 'my uncommitted edit\n'); },
    untracked: (w) => { writeFileSync(join(w.vault, 'draft.md'), 'my draft\n'); },
    other_branch: (w) => { git(w.vault, ['checkout', '-q', '-b', 'side']); },
    detached: (w) => { git(w.vault, ['checkout', '-q', '--detach']); },
    operation_in_progress: (w) => {
      git(w.vault, ['checkout', '-q', '-b', 'side']);
      w.commitLocal(1);
      git(w.vault, ['checkout', '-q', 'main']);
      git(w.vault, ['merge', '-q', '--no-ff', '--no-commit', 'side']);
    },
    not_fast_forward: (w) => { w.commitLocal(1); },
    ignored_in_the_way: (w) => {
      // A draft git ignores here that the tip now tracks: a fast-forward would replace it without a word.
      git(w.vault, ['config', 'core.excludesFile', join(w.base, 'ignore')]);
      writeFileSync(join(w.base, 'ignore'), 'draft.md\n');
      writeFileSync(join(w.vault, 'draft.md'), 'the person\'s own draft\n');
      git(w.elsewhere, ['pull', '-q', 'origin', 'main']);
      writeFileSync(join(w.elsewhere, 'draft.md'), 'published\n');
      git(w.elsewhere, ['add', 'draft.md']);
      git(w.elsewhere, ['commit', '-q', '-m', 'publish a draft']);
      git(w.elsewhere, ['push', '-q', 'origin', 'main']);
    },
  };
  for (const [reason, arrange] of Object.entries(cases)) {
    const w = world();
    w.publish(1);
    arrange(w);
    const before = settled(w);
    const result = fastForwardVault(w.vault, { env: w.env });
    const expected = ['untracked'].includes(reason) ? 'dirty' : reason === 'detached' ? 'other_branch' : reason;
    assert.equal(result.result, 'skipped', `${reason}: ${JSON.stringify(result)}`);
    assert.equal(result.reason, expected, `${reason}: ${JSON.stringify(result)}`);
    assert.deepEqual(fingerprint(w.vault), before, reason);
  }
});

test('fastForwardVault never throws: a remote it cannot reach, or a folder that is no repository, is one skip', () => {
  const w = world();
  w.publish(1);
  git(w.vault, ['remote', 'set-url', 'origin', join(w.base, 'nowhere.git')]);
  const before = fingerprint(w.vault);
  const result = fastForwardVault(w.vault, { env: w.env });
  assert.deepEqual([result.result, result.reason], ['skipped', 'fetch_failed'], JSON.stringify(result));
  assert.deepEqual(fingerprint(w.vault), before);
  const plain = join(w.base, 'plain');
  mkdirSync(plain);
  assert.equal(fastForwardVault(plain, { env: w.env }).result, 'skipped');
});
