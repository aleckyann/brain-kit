// The landing step: merge each queued pull request once it is safe, server side
// through gh. It never takes the lock: its callers hold it.
import { run } from '../exec.mjs';
import { ghEnvOf } from '../commands/propose.mjs';
import { defaultBranch } from '../git.mjs';
import { appendLanded, dropFromQueue, readQueue } from './queue.mjs';
import { landingVerdict } from './verdict.mjs';

const VIEW_FIELDS = 'state,mergeable,statusCheckRollup,baseRefName,headRefOid,files,number,title,url';

export async function landQueue(root, {
  config, env = process.env, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  pollMs = 5000, maxWaitMs = 90000, ghTimeoutMs = 120000,
}) {
  const result = { landed: [], kept: [], dropped: [], problem: null };
  const queue = readQueue(root, env);
  if (queue.state === 'invalid' || queue.state === 'unreadable') return { ...result, problem: 'queue_unreadable' };
  const found = defaultBranch(root, { env });
  const options = { autoMergePaths: config.git.auto_merge_paths ?? [], ci: config.git.ci, defaultBranch: found.bare };
  const gh = (args) => run('gh', args, { cwd: root, env: ghEnvOf(env), timeout: ghTimeoutMs });
  const started = now();

  for (const entry of queue.entries) {
    if (found.bare === null) { result.kept.push({ branch: entry.branch, reason: 'no_default_branch' }); continue; }
    for (;;) {
      const view = gh(['pr', 'view', entry.branch, '--json', VIEW_FIELDS]);
      let pr = null;
      try { pr = view.status === 0 ? JSON.parse(view.stdout) : null; } catch { pr = null; }
      if (pr === null || typeof pr !== 'object') { result.kept.push({ branch: entry.branch, reason: 'view_failed' }); break; }
      const { action, reason } = landingVerdict(pr, entry, options);
      if (action === 'wait') {
        if (now() - started < maxWaitMs) { await sleep(pollMs); continue; }
        result.kept.push({ branch: entry.branch, reason });
      } else if (action === 'keep') {
        result.kept.push({ branch: entry.branch, reason });
      } else if (action === 'drop') {
        dropFromQueue(root, entry.branch, { env });
        result.dropped.push(entry.branch);
      } else if (gh(['pr', 'merge', entry.branch, '--merge', '--match-head-commit', entry.commit]).status !== 0) {
        // A head that moved meanwhile lands here too: the next round sees it and drops it.
        result.kept.push({ branch: entry.branch, reason: 'merge_failed' });
      } else {
        const record = { at: new Date(now()).toISOString(), number: pr.number, title: pr.title, url: pr.url, branch: entry.branch, commit: entry.commit };
        appendLanded(root, record, { env });
        dropFromQueue(root, entry.branch, { env });
        result.landed.push(record);
      }
      break;
    }
  }
  return result;
}
