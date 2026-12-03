// The prefix of the id of the meeting routine's desktop task
// (`brain-kit-intraday-<vault_id>`), defined once for the two modules that
// need the literal: the schedule command, which builds the id, and
// src/sources/transcripts-claude-code.mjs, whose self-trace filter reads it
// in the `name` of the envelope the desktop application wraps a scheduled
// task's prompt in. A leaf module, like src/briefing/task-id.mjs: it imports
// nothing, so the transcripts source can take it without a cycle.
export const INTRADAY_TASK_PREFIX = 'brain-kit-intraday-';

export function intradayTaskId(vaultId) {
  return `${INTRADAY_TASK_PREFIX}${vaultId}`;
}
