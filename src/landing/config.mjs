// The landing rules (git.auto_merge, auto_merge_paths, ci) every landing
// obeys: the configuration at the default branch's tip, fetched now, never
// the local checkout's, which can lag behind it (ruling R20). So a brake
// applied on GitHub reaches the next landing, and auto-merge turned on there
// lands what it queues.
import { CONFIG_FILENAME, validateConfig } from '../config.mjs';
import { decodeBytes } from '../io.mjs';
import { defaultBranch, defaultBranchUpstream, fetch, runGit } from '../git.mjs';

// { config, problem }: a valid configuration and null, or null and why there
// is none (no_default_branch, fetch_failed, config_missing, config_unreadable,
// config_invalid). The tip is the one land.mjs diffs against.
export function landingConfig(root, { env = process.env, timeout } = {}) {
  const none = (problem) => ({ config: null, problem });
  const found = defaultBranch(root, { env });
  if (found === null || found.bare === null) return none('no_default_branch');
  const upstream = defaultBranchUpstream(root, found, { env });
  if (upstream.local) return none('no_default_branch');
  let fetched;
  try {
    fetched = fetch(root, upstream.remote, { branch: found.bare, env, timeout });
  } catch {
    return none('fetch_failed');
  }
  if (fetched.status !== 'fetched') return none('fetch_failed');
  const prefixed = runGit(root, ['rev-parse', '--show-prefix'], { env });
  if (prefixed.status !== 0) return none('config_missing');
  const path = `${prefixed.stdout.replace(/\n$/, '')}${CONFIG_FILENAME}`;
  const shown = runGit(root, ['--no-replace-objects', 'cat-file', '-p', `${fetched.ref}:${path}`], { env, encoding: 'buffer' });
  if (shown.status !== 0) return none('config_missing');
  let config;
  try {
    config = JSON.parse(decodeBytes(shown.stdout));
  } catch {
    return none('config_unreadable');
  }
  return validateConfig(config).length > 0 ? none('config_invalid') : { config, problem: null };
}
