// Worktrees the kit owns, so a routine never reads, restores or commits a
// person's uncommitted edit in the vault's main checkout. Nobody works in
// them: every use brings one to the default branch's freshly fetched tip and
// discards whatever an earlier run left there. They sit outside every vault's
// state dir, because machine registration counts any extra folder in there as
// another vault's state (src/commands/machine.mjs).
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { OFFLINE_PATTERNS, defaultBranch, defaultBranchUpstream, fetch, runGit } from './git.mjs';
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
