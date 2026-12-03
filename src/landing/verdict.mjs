// The pure decisions of the landing step: given what gh reports about a pull
// request and the queue entry, what happens to it. No I/O here.
import { GH_FILE_LIMIT } from '../commands/verify.mjs';

const SUCCESS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

// GitHub reports paths with `/`, case-sensitive; compared exactly, never normalized.
// A folder entry ends in `/`, a file entry is the exact path.
export function pathAllowed(path, autoMergePaths) {
  return autoMergePaths.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
}

// 'success' | 'pending' | 'failed' | 'missing' for gh's statusCheckRollup.
export function checksState(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'missing';
  const states = rollup.map((c) => {
    if (c?.status !== undefined) {
      if (c.status !== 'COMPLETED') return 'pending';
      return SUCCESS.has(c.conclusion) ? 'success' : 'failed';
    }
    if (c?.state === 'SUCCESS') return 'success';
    return c?.state === 'PENDING' || c?.state === 'EXPECTED' ? 'pending' : 'failed';
  });
  if (states.includes('failed')) return 'failed';
  return states.includes('pending') ? 'pending' : 'success';
}

const verdict = (action, reason) => ({ action, reason });

export function landingVerdict(pr, entry, { autoMergePaths, ci, defaultBranch }) {
  if (pr.state === 'MERGED') return verdict('drop', 'merged');
  if (pr.state !== 'OPEN') return verdict('drop', 'closed');
  if (pr.baseRefName !== defaultBranch) return verdict('drop', 'wrong_base');
  if (pr.headRefOid !== entry.commit) return verdict('drop', 'moved_head');
  const files = Array.isArray(pr.files) ? pr.files : [];
  if (files.length >= GH_FILE_LIMIT) return verdict('keep', 'too_many_files');
  if (files.length === 0) return verdict('drop', 'path_outside');
  const paths = files.map((f) => f.path);
  if (paths.some((p) => !p.endsWith('.md'))) return verdict('drop', 'not_markdown');
  if (paths.some((p) => !pathAllowed(p, autoMergePaths))) return verdict('drop', 'path_outside');
  if (pr.mergeable === 'CONFLICTING') return verdict('keep', 'conflicting');
  if (pr.mergeable !== 'MERGEABLE') return verdict('wait', 'mergeable_unknown');
  if (ci === 'github-actions') {
    const state = checksState(pr.statusCheckRollup);
    if (state === 'pending') return verdict('wait', 'checks_pending');
    if (state === 'missing') return verdict('wait', 'checks_missing');
    if (state === 'failed') return verdict('keep', 'checks_failed');
  }
  return verdict('merge', 'ok');
}
