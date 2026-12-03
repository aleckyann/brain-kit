// The machine's notify program, run once with the text as its last argument.
// A failure never stops the caller; it is only logged.
import { spawnSync } from 'node:child_process';
import { expandHome } from './doctor/checks.mjs';

const NOTIFY_TIMEOUT_MS = 30000;

export function notify({ machine, env, text, log = () => {} }) {
  if (!Array.isArray(machine?.notify_command) || machine.notify_command.length === 0) return;
  const [program, ...args] = machine.notify_command;
  const notified = spawnSync(expandHome(program, env), [...args, text], { env, stdio: 'ignore', timeout: NOTIFY_TIMEOUT_MS });
  if (notified.error || notified.status !== 0) log('notify_failed', { status: notified.status, error: notified.error ? notified.error.code : null });
}
