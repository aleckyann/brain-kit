// The pure decisions of the landing step: given what gh reports about a pull
// request, the paths the queued commit changes and the queue entry, what
// happens to it. No I/O here. Only a pull request that is explicitly MERGED or
// CLOSED is dropped; anything else that is not safe to merge stays queued.
import { posix } from 'node:path';

const SUCCESS = new Set(['SUCCESS']);
const NEUTRAL = new Set(['NEUTRAL', 'SKIPPED']);
const INSTRUCTION_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'gemini.md']);

// The reasons a pull request is kept only until the next run tries again: the
// three a verdict waits on, and `deadline`, land.mjs's own for an entry its
// deadline did not reach. A person is told about one only once the same branch
// and reason have been seen for two hours (ruling R42, dueNotices in ./queue.mjs).
export const WAIT_REASONS = Object.freeze(['mergeable_unknown', 'checks_pending', 'checks_missing', 'deadline']);

// GitHub reports paths with `/`, case-sensitive; compared exactly, never normalized.
// A folder entry ends in `/`, a file entry is the exact path.
export function pathAllowed(path, autoMergePaths) {
  return autoMergePaths.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
}

// 'success' | 'pending' | 'failed' | 'missing' for gh's statusCheckRollup.
// Success needs at least one real SUCCESS: a rollup of only NEUTRAL/SKIPPED is missing.
export function checksState(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'missing';
  const states = rollup.map((c) => {
    if (c?.status !== undefined) {
      if (c.status !== 'COMPLETED') return 'pending';
      if (SUCCESS.has(c.conclusion)) return 'success';
      return NEUTRAL.has(c.conclusion) ? 'neutral' : 'failed';
    }
    if (c?.state === 'SUCCESS') return 'success';
    return c?.state === 'PENDING' || c?.state === 'EXPECTED' ? 'pending' : 'failed';
  });
  if (states.includes('failed')) return 'failed';
  if (states.includes('pending')) return 'pending';
  return states.includes('success') ? 'success' : 'missing';
}

const verdict = (action, reason) => ({ action, reason });

// `paths`: vault-relative paths the queued commit changes (null inside the list
// for one outside the vault, { irregular } for a symlink or gitlink); null for the whole list when the commit is missing locally.
export function landingVerdict(pr, entry, { autoMergePaths, ci, defaultBranch, paths }) {
  if (pr === null || typeof pr !== 'object') return verdict('keep', 'unknown_state');
  if (pr.state === 'MERGED') return verdict('drop', 'merged');
  if (pr.state === 'CLOSED') return verdict('drop', 'closed');
  if (pr.state !== 'OPEN') return verdict('keep', 'unknown_state');
  if (pr.baseRefName !== defaultBranch) return verdict('keep', 'wrong_base');
  if (pr.headRefOid !== entry.commit) return verdict('keep', 'moved_head');
  if (paths === null) return verdict('keep', 'commit_missing');
  if (paths.length === 0) return verdict('keep', 'no_files');
  if (paths.some((p) => p !== null && typeof p === 'object')) return verdict('keep', 'not_regular_file');
  if (paths.some((p) => p !== null && INSTRUCTION_FILES.has(posix.basename(p).toLowerCase()))) return verdict('keep', 'instruction_file');
  if (paths.some((p) => p === null || !p.endsWith('.md'))) return verdict('keep', paths.some((p) => p === null) ? 'path_outside' : 'not_markdown');
  if (paths.some((p) => !pathAllowed(p, autoMergePaths))) return verdict('keep', 'path_outside');
  if (pr.mergeable === 'CONFLICTING') return verdict('keep', 'conflicting');
  if (pr.mergeable !== 'MERGEABLE') return verdict('wait', 'mergeable_unknown');
  // Checks are required unless the configuration says `none`: an absent key is not "none".
  if (ci !== 'none') {
    const state = checksState(pr.statusCheckRollup);
    if (state === 'pending') return verdict('wait', 'checks_pending');
    if (state === 'missing') return verdict('wait', 'checks_missing');
    if (state === 'failed') return verdict('keep', 'checks_failed');
  }
  return verdict('merge', 'ok');
}
