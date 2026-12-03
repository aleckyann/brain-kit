import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { kitWorktreePath, prepareKitWorktree } from '../src/worktree.mjs';
import { git, CLEAN_ENV } from './helpers/git-repo.mjs';
import { makeWorld, repoState } from './helpers/sync-world.mjs';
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
