// Worktrees the kit owns, so a routine never reads, restores or commits a
// person's uncommitted edit in the vault's main checkout. Nobody works in
// them: every use brings one to the default branch's freshly fetched tip and
// discards whatever an earlier run left there. They sit outside every vault's
// state dir, because machine registration counts any extra folder in there as
// another vault's state (src/commands/machine.mjs).
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultBranch, defaultBranchUpstream, fetch, runGit } from './git.mjs';
import { stateRootFor, vaultIdFor } from './state.mjs';
import { OFFLINE_PATTERNS } from './commands/curate.mjs';

const NAME = /^[a-z][a-z0-9-]*$/;

export function kitWorktreePath(vaultRoot, name, env = process.env) {
  if (!NAME.test(name)) throw new TypeError(`a kit worktree name matches ${NAME} (got ${JSON.stringify(name)})`);
  return join(dirname(stateRootFor(env)), 'brain-kit-worktrees', vaultIdFor(vaultRoot), name);
}

const failure = (reason, detail) => ({ ok: false, reason, detail });
const gitFailure = (result) => failure('git_failed', result.stderr.trim() || `git exited with status ${result.status}`);

export function prepareKitWorktree(vaultRoot, name, { env = process.env } = {}) {
  const path = kitWorktreePath(vaultRoot, name, env);
  const found = defaultBranch(vaultRoot, { env });
  if (found === null || found.bare === null) return failure('no_default_branch', 'no default branch found');
  const upstream = defaultBranchUpstream(vaultRoot, found, { env });
  if (upstream.local || !upstream.remote) return failure('no_default_branch', 'the default branch has no remote');

  if (runGit(vaultRoot, ['remote', 'get-url', upstream.remote], { env }).status !== 0) return failure('no_default_branch', `no remote named ${upstream.remote}`);

  const fetched = fetch(vaultRoot, upstream.remote, { branch: upstream.branch, env });
  if (fetched.status !== 'fetched') {
    const detail = fetched.detail ?? `fetch ${fetched.status}`;
    return failure(fetched.status === 'failed' && OFFLINE_PATTERNS.some((re) => re.test(detail)) ? 'offline' : 'fetch_failed', detail);
  }
  const tip = fetched.sha;

  // A folder that still has its .git link is a live worktree; anything else
  // (deleted by hand, half made) is pruned from the bookkeeping and re-added.
  if (existsSync(join(path, '.git'))) {
    const reset = runGit(path, ['reset', '--hard', '--quiet', tip], { env });
    if (reset.status !== 0) return gitFailure(reset);
    const clean = runGit(path, ['clean', '-fdq'], { env });
    if (clean.status !== 0) return gitFailure(clean);
    return { ok: true, path, tip, created: false };
  }
  mkdirSync(dirname(path), { recursive: true });
  const prune = runGit(vaultRoot, ['worktree', 'prune'], { env });
  if (prune.status !== 0) return gitFailure(prune);
  const added = runGit(vaultRoot, ['worktree', 'add', '--detach', '--force', path, tip], { env });
  if (added.status !== 0) return gitFailure(added);
  return { ok: true, path, tip, created: true };
}
