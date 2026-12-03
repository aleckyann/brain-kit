// The landing step: merge each queued pull request once it is safe, server side
// through gh. It never takes the lock: its callers hold it.
// The gate assumes the local repository is not hostile: whoever can write the local .git can push to the default branch directly, since the repository has no branch protection and hooks are local.
import { run } from '../exec.mjs';
import { ghEnvOf } from '../commands/propose.mjs';
import { defaultBranch, defaultBranchUpstream, runGit } from '../git.mjs';
import { githubRepoOf, remoteUrl } from '../commands/verify.mjs';
import { landingConfig } from './config.mjs';
import { appendLanded, dropFromQueue, readLanded, readQueue } from './queue.mjs';
import { landingVerdict } from './verdict.mjs';

const VIEW_FIELDS = 'state,mergeable,statusCheckRollup,baseRefName,headRefOid,number,title,url';
// M6: the merge commit's body, so GitHub's history tells the kit's merges from the owner's.
export const MERGE_BODY = 'Landed by brain-kit once its landing checks passed; nobody reviewed it before the merge.';
// A merge starts only with this much of the deadline left, so it can finish.
const MIN_MERGE_MS = 15000;

// The paths the queued commit changes against where it left the default branch,
// from the local repository (gh's file list hides the origin of a rename), made
// vault-relative: null inside the list for a path outside the vault, { irregular }
// for one that is not a regular file or a deletion on the new side (a symlink or a gitlink);
// null for the whole list when the commit is not here. Replacement objects are
// ignored and plumbing is used, so no configuration or `git replace` changes what is listed.
function changedPaths(root, ref, commit, prefix, env) {
  const git = (args) => runGit(root, ['--no-replace-objects', ...args], { env });
  if (git(['cat-file', '-e', `${commit}^{commit}`]).status !== 0) return null;
  const base = git(['merge-base', ref, commit]);
  if (base.status !== 0) return null;
  const diff = git(['diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '--raw', '-z', base.stdout.trim(), commit]);
  if (diff.status !== 0) return null;
  const tokens = diff.stdout.split('\0');
  const paths = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const newMode = tokens[i].split(' ')[1];
    const path = tokens[i + 1];
    const regular = newMode === '100644' || newMode === '100755' || newMode === '000000';
    if (!path.startsWith(prefix)) paths.push(null);
    else paths.push(regular ? path.slice(prefix.length) : { irregular: path.slice(prefix.length) });
  }
  return paths;
}

export async function landQueue(root, {
  config, env = process.env, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollMs = 5000, maxWaitMs = 90000, ghTimeoutMs = 120000, deadlineMs = 100000,
}) {
  const result = { landed: [], kept: [], dropped: [], problem: null };
  if (config.git?.auto_merge !== true) return result;
  const queue = readQueue(root, env);
  if (queue.state === 'invalid' || queue.state === 'unreadable') return { ...result, problem: 'queue_unreadable' };
  const found = defaultBranch(root, { env }) ?? { bare: null, ref: null };
  const options = { autoMergePaths: config.git.auto_merge_paths ?? [], ci: config.git.ci, defaultBranch: found.bare };
  // The repository gh is told to ask about: the one the default branch's remote names, as verify does.
  const upstream = found.bare === null ? { local: true } : defaultBranchUpstream(root, found, { env });
  // The diff base must be that same remote's tracking ref, never a local branch.
  const baseRef = !upstream.local && found.ref === `refs/remotes/${upstream.remote}/${found.bare}` ? found.ref : null;
  const repo = upstream.local ? null : githubRepoOf(remoteUrl(root, upstream.remote, env));
  const prefixed = runGit(root, ['rev-parse', '--show-prefix'], { env });
  const prefix = prefixed.status === 0 ? prefixed.stdout.replace(/\n$/, '') : null;
  const ghEnv = ghEnvOf(env);
  delete ghEnv.GH_REPO;
  const started = now();
  const deadline = started + deadlineMs;
  const gh = (args) => run('gh', [...args, '--repo', repo], { cwd: root, env: ghEnv, timeout: Math.max(1, Math.min(ghTimeoutMs, deadline - now())) });
  const view = (branch) => {
    const out = gh(['pr', 'view', branch, '--json', VIEW_FIELDS]);
    try { return out.status === 0 ? JSON.parse(out.stdout) : null; } catch { return null; }
  };
  const keep = (branch, reason) => result.kept.push({ branch, reason });
  const drop = (branch) => {
    if (dropFromQueue(root, branch, { env }).ok) return true;
    keep(branch, 'queue_write_failed');
    return false;
  };
  // Records the merge; false (entry kept) when the log cannot be written, so the
  // next run finds the pull request MERGED and records it then.
  const record = (entry, pr, foundMerged) => {
    try {
      const have = readLanded(root, { env }).records.some((r) => r.number === pr.number && r.commit === entry.commit);
      const rec = { at: new Date(now()).toISOString(), number: pr.number, title: pr.title, url: pr.url, branch: entry.branch, commit: entry.commit };
      if (foundMerged) rec.found_merged = true;
      if (!have) appendLanded(root, rec, { env });
      result.landed.push(rec);
      return true;
    } catch {
      keep(entry.branch, 'landed_log_failed');
      return false;
    }
  };

  for (const entry of queue.entries) {
    if (now() >= deadline) { keep(entry.branch, 'deadline'); continue; }
    if (found.bare === null || baseRef === null) { keep(entry.branch, 'no_default_branch'); continue; }
    if (repo === null) { keep(entry.branch, 'no_repo'); continue; }
    if (prefix === null) { keep(entry.branch, 'no_default_branch'); continue; }
    let paths;
    for (;;) {
      if (now() >= deadline) { keep(entry.branch, 'deadline'); break; }
      const pr = view(entry.branch);
      if (pr === null || typeof pr !== 'object') { keep(entry.branch, 'view_failed'); break; }
      if (pr.state === 'OPEN' && paths === undefined) paths = changedPaths(root, baseRef, entry.commit, prefix, env);
      const { action, reason } = landingVerdict(pr, entry, { ...options, paths });
      if (action === 'wait') {
        if (now() - started < maxWaitMs) { await sleep(pollMs); continue; }
        keep(entry.branch, reason);
      } else if (action === 'drop') {
        // Merged with the head we queued: the merge happened without us noticing (a gh that died after it).
        const ok = reason !== 'merged' || pr.headRefOid !== entry.commit || record(entry, pr, true);
        if (ok && drop(entry.branch)) result.dropped.push(entry.branch);
      } else if (action !== 'merge') {
        keep(entry.branch, reason);
      } else if (deadline - now() < MIN_MERGE_MS) {
        keep(entry.branch, 'deadline');
      } else if (gh(['pr', 'merge', String(pr.number), '--merge', '--match-head-commit', entry.commit, '--body', MERGE_BODY]).status !== 0) {
        // A head that moved meanwhile lands here too: the next round sees it and keeps it with moved_head.
        keep(entry.branch, 'merge_failed');
      } else {
        const after = view(entry.branch);
        if (after?.state !== 'MERGED') keep(entry.branch, 'merge_unconfirmed');
        else if (record(entry, after, false)) drop(entry.branch);
      }
      break;
    }
  }
  return result;
}

// R22: a landing fits the two-minute Bash call a routine runs it in. The rules'
// fetch asks the remote twice, 15 s each; the queue gets what is left of 100 s.
export const FETCH_TIMEOUT_MS = 15000;
const TOTAL_MS = 100000;

// One landing, for a caller that holds the lock (`land`, `prompt intraday`): the
// rules from the default branch's tip, fetched now (ruling R20), then the queue.
// `disabled` when those rules turn auto-merge off, with `config`, the
// configuration at the tip that says so; `rulesProblem` names why there are no
// rules, and then nothing merges and every queued entry is kept with that
// reason. `deps` are the test seams runLand takes (landingConfig, landQueue,
// now, sleep, pollMs, maxWaitMs, ghTimeoutMs, deadlineMs, fetchTimeoutMs).
export async function runLanding(root, { env = process.env, deps = {} } = {}) {
  const clock = deps.now ?? Date.now;
  const started = clock();
  const rules = (deps.landingConfig ?? landingConfig)(root, { env, timeout: deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS });
  if (rules.problem === null && rules.config.git?.auto_merge !== true) return { disabled: true, config: rules.config, rulesProblem: null, landed: [], kept: [], dropped: [], problem: null };
  if (rules.problem !== null) {
    const queue = readQueue(root, env);
    const unreadable = queue.state === 'invalid' || queue.state === 'unreadable';
    const kept = queue.entries.map((e) => ({ branch: e.branch, reason: rules.problem }));
    return { disabled: false, rulesProblem: rules.problem, landed: [], kept, dropped: [], problem: unreadable ? 'queue_unreadable' : null };
  }
  const result = await (deps.landQueue ?? landQueue)(root, {
    config: rules.config, env, now: deps.now, sleep: deps.sleep, pollMs: deps.pollMs, maxWaitMs: deps.maxWaitMs, ghTimeoutMs: deps.ghTimeoutMs, deadlineMs: Math.max(0, (deps.deadlineMs ?? TOTAL_MS) - (clock() - started)),
  });
  return { disabled: false, rulesProblem: null, ...result };
}
