// The meeting routine's own run record, in the vault's state directory. It is
// never last-run.json (the daily round's), the watermark or incidents.jsonl.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMachine } from '../config.mjs';
import { ensureStateDir, stateDirFor, STATE_FILES, writePrivate } from '../state.mjs';
import { notify } from '../notify.mjs';
import { WAIT_REASONS } from '../landing/verdict.mjs';

export function readIntradayRun(stateDir) {
  try {
    const record = JSON.parse(readFileSync(join(stateDir, STATE_FILES.LAST_RUN_INTRADAY), 'utf8'));
    return record !== null && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch {
    return null;
  }
}

// Only these move lastGoodAt, where the next window starts: failed and partial (a run that left an
// ended meeting for later, rulings R31 and L1) keep it, so the meetings left behind stay inside the window.
const GOOD = ['captured', 'nothing_new'];

// A rules problem the next run fixes by itself (the fetch failed) waits like a pending check.
const WAITING = [...WAIT_REASONS, 'fetch_failed'];

// `kept` ({ branch, reason }[]) is the landing's leftovers; `queued` is their branches and
// `needsPerson` the `branch:reason` pairs whose reason is not a wait. Each condition is notified
// once: the outcome one when outcome or reason change, the kept one when the needsPerson set changes.
// reason 'lock_held' (another run holds the lock and lands the queue) and 'offline' (the next run retries,
// ruling R34) never notify.
export function recordIntradayRun({ stateDir, machine, env, now = new Date(), outcome, reason = null, landed = [], kept = [], t }) {
  const previous = readIntradayRun(stateDir);
  const queued = kept.map((k) => k.branch);
  const needsPerson = kept.filter((k) => !WAITING.includes(k.reason)).map((k) => `${k.branch}:${k.reason}`).sort();
  const record = {
    at: now.toISOString(),
    outcome,
    reason,
    landed,
    queued,
    needsPerson,
    lastGoodAt: GOOD.includes(outcome) ? now.toISOString() : (previous?.lastGoodAt ?? null),
  };
  ensureStateDir(stateDir);
  writePrivate(join(stateDir, STATE_FILES.LAST_RUN_INTRADAY), `${JSON.stringify(record, null, 2)}\n`);
  if (reason === 'lock_held' || reason === 'offline') return;
  const stopOutcome = outcome === 'connector_missing' || outcome === 'stopped';
  if (stopOutcome && !(previous !== null && previous.outcome === outcome && (previous.reason ?? null) === reason)) {
    notify({ machine, env, text: t(outcome === 'stopped' ? 'intraday.notify_stopped' : 'intraday.notify_connector_missing', { reason: reason ?? '' }) });
  }
  if (needsPerson.length > 0 && JSON.stringify(previous?.needsPerson ?? []) !== JSON.stringify(needsPerson)) {
    notify({ machine, env, text: t('intraday.notify_kept', { branches: needsPerson.map((n) => n.replace(':', ' (') + ')').join(', ') }) });
  }
}

// recordIntradayRun for the vault at `root`, from a command that closes or stops
// a run: never throws, since the record must not turn the command's end into a
// failure (one that fails is said on stderr). No machine file: no notification.
export function recordIntradayRunOf(root, { env, now, outcome, reason = null, landed = [], kept = [], t, io }) {
  const stateDir = stateDirFor(root, env);
  let machine = null;
  try { machine = loadMachine(stateDir); } catch { /* no machine file: no notification */ }
  try {
    recordIntradayRun({ stateDir, machine, env, now, outcome, reason, landed, kept, t });
  } catch (error) {
    io.stderr.write(`${t('land.record_failed', { detail: error.code ?? error.message })}\n`);
  }
}
