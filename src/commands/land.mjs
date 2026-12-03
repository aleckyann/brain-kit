// `brain-kit land [--vault <dir>]`: merge the queued record pull requests that are safe.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT } from '../exit-codes.mjs';
import { CONFIG_FILENAME } from '../config.mjs';
import { findVaultRoot } from '../vault.mjs';
import { acquireLock } from '../guards/lock.mjs';
import { GuardError } from '../guards/location.mjs';
import { landingConfig } from '../landing/config.mjs';
import { landQueue } from '../landing/land.mjs';
import { removeLease } from '../intraday/lease.mjs';
import { recordIntradayRun } from '../intraday/run-record.mjs';
import { loadMachine } from '../config.mjs';
import { stateDirFor } from '../state.mjs';
import { readQueue } from '../landing/queue.mjs';

const OUTCOMES = ['captured', 'nothing_new', 'connector_missing', 'failed'];
// R22: the whole call fits a two-minute Bash call.
// The landing config fetch asks the remote twice (published branch, then fetch): 15s each, 30s at most.
const FETCH_TIMEOUT_MS = 15000;
const TOTAL_MS = 100000;

export async function runLand(argv, io, t, deps = {}) {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  let dir;
  let intraday = false;
  let outcome = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--help' || argv[i] === '-h') { io.stdout.write(`${t('land.usage')}\n`); return EXIT.OK; }
    if (argv[i] === '--vault' && argv[i + 1] !== undefined) { dir = argv[i + 1]; i += 1; continue; }
    if (argv[i] === '--intraday') { intraday = true; continue; }
    if (argv[i] === '--outcome' && argv[i + 1] !== undefined) { outcome = argv[i + 1]; i += 1; continue; }
    io.stderr.write(`${t('land.bad_argument', { arg: argv[i] })}\n${t('land.usage')}\n`);
    return EXIT.USAGE;
  }
  if (intraday !== (outcome !== null) || (intraday && !OUTCOMES.includes(outcome))) {
    io.stderr.write(`${t('land.bad_outcome', { outcomes: OUTCOMES.join('|') })}\n${t('land.usage')}\n`);
    return EXIT.USAGE;
  }
  const startDir = dir === undefined ? cwd : resolve(cwd, dir);
  if (!existsSync(startDir) || !statSync(startDir).isDirectory()) {
    io.stderr.write(`${t('land.path_not_a_directory', { dir: startDir })}\n`);
    return EXIT.USAGE;
  }
  const root = findVaultRoot(startDir);
  if (!root) {
    io.stderr.write(`${t('land.no_vault', { dir: startDir, config: CONFIG_FILENAME, index: 'index.md' })}\n`);
    return EXIT.USAGE;
  }
  let lock;
  try {
    lock = acquireLock(root, { command: 'land', env });
  } catch (error) {
    if (error instanceof GuardError) {
      io.stderr.write(`${t(error.messageKey, error.params)}\n`);
      // R25: whoever holds the lock lands the queue; this session is done, so its record and lease close anyway.
      if (intraday && error.exitCode === EXIT.TEMPFAIL) closeIntradayRun({ root, env, outcome, reason: 'lock_held', closing: { landed: [], kept: [] }, t, io });
      return error.exitCode;
    }
    throw error;
  }
  const started = (deps.now ?? Date.now)();
  let closing = { landed: [], kept: [] };
  try {
    // The rules are the default branch's, fetched now; the checkout's copy does not count (ruling R20).
    const rules = (deps.landingConfig ?? landingConfig)(root, { env, timeout: deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS });
    if (rules.problem === null && rules.config.git?.auto_merge !== true) {
      io.stdout.write(`${t('land.disabled')}\n`);
      return EXIT.OK;
    }
    let result;
    if (rules.problem === null) {
      result = await (deps.landQueue ?? landQueue)(root, {
        config: rules.config, env, now: deps.now, sleep: deps.sleep, pollMs: deps.pollMs, maxWaitMs: deps.maxWaitMs, ghTimeoutMs: deps.ghTimeoutMs, deadlineMs: Math.max(0, (deps.deadlineMs ?? TOTAL_MS) - ((deps.now ?? Date.now)() - started)),
      });
    } else {
      // No rules, no merge: what is queued stays, each entry saying why.
      io.stderr.write(`${t('land.no_rules', { problem: rules.problem })}\n`);
      const queue = readQueue(root, env);
      const unreadable = queue.state === 'invalid' || queue.state === 'unreadable';
      result = { landed: [], dropped: [], kept: queue.entries.map((e) => ({ branch: e.branch, reason: rules.problem })), problem: unreadable ? 'queue_unreadable' : null };
    }
    const { landed, kept, dropped, problem } = result;
    closing = { landed, kept };
    if (problem !== null) {
      io.stderr.write(`${t('land.queue_unreadable')}\n`);
      return EXIT.FAILURE;
    }
    for (const r of landed) io.stdout.write(`${t('land.landed', { number: r.number, title: r.title, url: r.url })}\n`);
    for (const branch of dropped) io.stdout.write(`${t('land.dropped', { branch })}\n`);
    for (const k of kept) io.stderr.write(`${t('land.kept', { branch: k.branch, reason: k.reason })}\n`);
    return kept.length > 0 ? EXIT.DEGRADED : EXIT.OK;
  } catch (error) {
    io.stderr.write(`${t('land.failed', { detail: error.message })}\n`);
    return EXIT.FAILURE;
  } finally {
    if (intraday) closeIntradayRun({ root, env, outcome, closing, t, io });
    lock.release();
  }
}

// Never throws: the run's own record and lease must not turn a landing into a failure.
function closeIntradayRun({ root, env, outcome, reason = null, closing, t, io }) {
  const stateDir = stateDirFor(root, env);
  let machine = null;
  try { machine = loadMachine(stateDir); } catch { /* no machine file: no notification */ }
  try {
    recordIntradayRun({ stateDir, machine, env, outcome, reason, landed: closing.landed.map((r) => r.number), kept: closing.kept, t });
  } catch (error) {
    io.stderr.write(`${t('land.record_failed', { detail: error.code ?? error.message })}\n`);
  }
  removeLease(root, { env });
}
