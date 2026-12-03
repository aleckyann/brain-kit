// Worktrees the kit owns, so a routine never reads, restores or commits a
// person's uncommitted edit in the vault's main checkout. Nobody works in
// them: every use brings one to the default branch's freshly fetched tip and
// discards whatever an earlier run left there. They sit outside every vault's
// state dir, because machine registration counts any extra folder in there as
// another vault's state (src/commands/machine.mjs).
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  OFFLINE_PATTERNS, currentBranch, defaultBranch, defaultBranchUpstream, dirtyPaths, fetch, ignoredInTheWay, operationInProgress, resolveCommit, runGit,
} from './git.mjs';
import { stateRootFor, vaultIdFor } from './state.mjs';

const NAME = /^[a-z][a-z0-9-]*$/;

export function kitWorktreePath(vaultRoot, name, env = process.env) {
  if (!NAME.test(name)) throw new TypeError(`a kit worktree name matches ${NAME} (got ${JSON.stringify(name)})`);
  return join(dirname(stateRootFor(env)), 'brain-kit-worktrees', vaultIdFor(vaultRoot), name);
}

const failure = (reason, detail) => ({ ok: false, reason, detail });
const gitFailure = (result) => failure('git_failed', result.stderr.trim() || `git exited with status ${result.status}`);

// `timeout` bounds each network call of the fetch (ms); without it, fetch's own default.
export function prepareKitWorktree(vaultRoot, name, { env = process.env, timeout } = {}) {
  const path = kitWorktreePath(vaultRoot, name, env);
  const found = defaultBranch(vaultRoot, { env });
  if (found === null || found.bare === null) return failure('no_default_branch', 'no default branch found');
  const upstream = defaultBranchUpstream(vaultRoot, found, { env });
  if (upstream.local || !upstream.remote) return failure('no_default_branch', 'the default branch has no remote');

  if (runGit(vaultRoot, ['remote', 'get-url', upstream.remote], { env }).status !== 0) return failure('no_default_branch', `no remote named ${upstream.remote}`);

  const fetched = fetch(vaultRoot, upstream.remote, { branch: upstream.branch, env, timeout });
  if (fetched.status !== 'fetched') {
    const detail = fetched.detail ?? `fetch ${fetched.status}`;
    return failure(fetched.status === 'failed' && OFFLINE_PATTERNS.some((re) => re.test(detail)) ? 'offline' : 'fetch_failed', detail);
  }
  const tip = fetched.sha;

  // A live worktree is registered in this vault's common dir; anything else
  // (deleted by hand, half made, registration pruned) is cleared and re-added.
  if (isRegistered(vaultRoot, path, env)) {
    const reset = runGit(path, ['reset', '--hard', '--quiet', tip], { env });
    const clean = reset.status === 0 ? runGit(path, ['clean', '-ffdxq'], { env }) : reset;
    if (clean.status === 0) return { ok: true, path, tip, created: false };
  }
  const cleared = clearFolder(vaultRoot, path, env);
  if (cleared !== null) return failure('git_failed', cleared);
  mkdirSync(dirname(path), { recursive: true });
  const prune = runGit(vaultRoot, ['worktree', 'prune'], { env });
  if (prune.status !== 0) return gitFailure(prune);
  const added = runGit(vaultRoot, ['worktree', 'add', '--detach', '--force', path, tip], { env });
  if (added.status !== 0) return gitFailure(added);
  return { ok: true, path, tip, created: true };
}

// True when `path` is a worktree of this very vault: its git dir sits under
// this repository's common dir.
function isRegistered(vaultRoot, path, env) {
  if (!existsSync(join(path, '.git'))) return false;
  const inside = runGit(path, ['rev-parse', '--absolute-git-dir'], { env });
  const common = runGit(vaultRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { env });
  if (inside.status !== 0 || common.status !== 0) return false;
  return resolve(inside.stdout.trim()).startsWith(join(resolve(common.stdout.trim()), 'worktrees') + sep);
}

// Removes the folder at `path` only when it is strictly inside this vault's
// worktrees root and neither is nor contains the vault root. Returns null on
// success, else the reason nothing was deleted.
export function clearFolder(vaultRoot, path, env = process.env) {
  if (!existsSync(path)) return null;
  const root = join(dirname(stateRootFor(env)), 'brain-kit-worktrees', vaultIdFor(vaultRoot));
  const real = realpathSync(path);
  const realRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const vault = realpathSync(vaultRoot);
  if (!real.startsWith(realRoot + sep) || real === vault || vault.startsWith(real + sep)) {
    return `refusing to remove ${path}: not strictly inside ${root}`;
  }
  rmSync(real, { recursive: true, force: true });
  return null;
}

// Ruling R37: the vault's own checkout, which the briefing reads, brought to the default branch's
// freshly fetched tip, only where that cannot touch a person's work: it is on the default branch,
// no operation is half done, `git status` shows nothing, the tip descends from HEAD and no ignored
// file is in the way (`git merge --ff-only` replaces one without a word, and an ignored file is
// where another session keeps a draft). Otherwise it is left exactly as it is: never a branch
// switched, a stash, a reset or a failure. Callers hold the kit lock. `timeout` bounds each network
// call of the fetch. Returns { result: 'fast_forwarded', from, to }, { result: 'up_to_date' } or
// { result: 'skipped', reason, detail? }, for the caller's one line.
export function fastForwardVault(root, { env = process.env, timeout } = {}) {
  const skipped = (reason, detail) => (detail === undefined ? { result: 'skipped', reason } : { result: 'skipped', reason, detail });
  try {
    const found = defaultBranch(root, { env });
    if (found === null || found.bare === null) return skipped('no_default_branch');
    const upstream = defaultBranchUpstream(root, found, { env });
    if (upstream.local || !upstream.remote || !upstream.branch) return skipped('no_default_branch');
    if (currentBranch(root, { env }) !== found.bare) return skipped('other_branch');
    if (operationInProgress(root, { env }) !== null) return skipped('operation_in_progress');
    if (dirtyPaths(root, { env }).length > 0) return skipped('dirty');
    const fetched = fetch(root, upstream.remote, { branch: upstream.branch, env, timeout });
    if (fetched.status !== 'fetched') return skipped('fetch_failed', fetched.detail ?? fetched.status);
    const head = resolveCommit(root, 'HEAD', { env });
    if (head === fetched.sha) return { result: 'up_to_date' };
    if (head === null || runGit(root, ['merge-base', '--is-ancestor', head, fetched.sha], { env }).status !== 0) return skipped('not_fast_forward');
    if (ignoredInTheWay(root, [fetched.sha], { env }).length > 0) return skipped('ignored_in_the_way');
    const merged = runGit(root, ['merge', '--ff-only', '-q', fetched.sha], { env });
    if (merged.status !== 0 || resolveCommit(root, 'HEAD', { env }) !== fetched.sha) return skipped('merge_failed', merged.stderr.trim() || `git exited with status ${merged.status}`);
    return { result: 'fast_forwarded', from: head, to: fetched.sha };
  } catch (error) {
    return skipped('git_failed', error instanceof Error ? error.message : String(error));
  }
}
