// `brain-kit land [--vault <dir>]`: merge the queued record pull requests that are safe.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXIT } from '../exit-codes.mjs';
import { CONFIG_FILENAME } from '../config.mjs';
import { findVaultRoot } from '../vault.mjs';
import { acquireLock } from '../guards/lock.mjs';
import { GuardError } from '../guards/location.mjs';
import { FETCH_TIMEOUT_MS, runLanding } from '../landing/land.mjs';
import { fastForwardVault } from '../worktree.mjs';
import { removeLease } from '../intraday/lease.mjs';
import { recordIntradayRunOf } from '../intraday/run-record.mjs';

// partial (rulings R31 and L1): an ended meeting left for a later run (the cap of max_meetings, no summary yet, a truncated listing).
const OUTCOMES = ['captured', 'nothing_new', 'partial', 'connector_missing', 'failed'];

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
      // R25 and M10: this session is done whatever the lock says (held: its holder lands the queue;
      // unusable: a person's to fix, and the next run stops on it), so its record and lease close anyway.
      if (intraday) closeIntradayRun({ root, env, outcome, reason: error.exitCode === EXIT.TEMPFAIL ? 'lock_held' : 'lock_unusable', closing: { landed: [], kept: [] }, t, io });
      return error.exitCode;
    }
    throw error;
  }
  let closing = { landed: [], kept: [] };
  try {
    // The rules are the default branch's, fetched now; the checkout's copy does not count (ruling R20).
    const result = await runLanding(root, { env, deps });
    if (result.disabled) {
      io.stdout.write(`${t('land.disabled')}\n`);
      return EXIT.OK;
    }
    // No rules, no merge: what is queued stays, each entry saying why.
    if (result.rulesProblem !== null) io.stderr.write(`${t('land.no_rules', { problem: result.rulesProblem })}\n`);
    const { landed, kept, dropped, problem } = result;
    closing = { landed, kept };
    if (problem !== null) {
      io.stderr.write(`${t('land.queue_unreadable')}\n`);
      return EXIT.FAILURE;
    }
    // M3: a pull request found already merged is never said as merged by this run.
    for (const r of landed) io.stdout.write(`${t(r.found_merged === true ? 'land.found_merged' : 'land.landed', { number: r.number, title: r.title, url: r.url })}\n`);
    for (const branch of dropped) io.stdout.write(`${t('land.dropped', { branch })}\n`);
    for (const k of kept) io.stderr.write(`${t('land.kept', { branch: k.branch, reason: k.reason })}\n`);
    return kept.length > 0 ? EXIT.DEGRADED : EXIT.OK;
  } catch (error) {
    io.stderr.write(`${t('land.failed', { detail: error.message })}\n`);
    return EXIT.FAILURE;
  } finally {
    if (intraday) closeIntradayRun({ root, env, outcome, closing, t, io });
    // Ruling R37: what landed reaches the person's checkout, which the briefing reads, where that
    // is safe; after the run's record, so a session cut short at its Bash call's end loses only this.
    if (closing.landed.length > 0) sayFastForward(io, t, fastForwardVault(root, { env, timeout: FETCH_TIMEOUT_MS }));
    lock.release();
  }
}

function sayFastForward(io, t, done) {
  if (done.result === 'fast_forwarded') io.stdout.write(`${t('land.vault_fast_forwarded', { from: done.from.slice(0, 12), to: done.to.slice(0, 12) })}\n`);
  else io.stdout.write(`${t('land.vault_left', { reason: done.reason ?? done.result })}\n`);
}

// Never throws: the run's own record and lease must not turn a landing into a failure. The lease
// goes first (M5), so a notify program that hangs never keeps the daily round waiting on it.
function closeIntradayRun({ root, env, outcome, reason = null, closing, t, io }) {
  removeLease(root, { env });
  recordIntradayRunOf(root, { env, outcome, reason, landed: closing.landed.map((r) => r.number), kept: closing.kept, t, io });
}
