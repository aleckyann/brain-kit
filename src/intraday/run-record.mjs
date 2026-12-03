// The meeting routine's own run record, in the vault's state directory. It is
// never last-run.json (the daily round's), the watermark or incidents.jsonl.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadMachine } from '../config.mjs';
import { ensureStateDir, stateDirFor, STATE_FILES, writePrivate } from '../state.mjs';
import { notify } from '../notify.mjs';
import { shownInstant } from '../doctor/checks.mjs';
import { NOTICE_WAITS, dueNotices } from '../landing/queue.mjs';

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

// The routine's alarm (ruling R39, as the follow-up of 03/12/2026 reads it) counts a bad stretch from
// its first bad record, badSince, never from the last good run: the night between the last tick and
// the first is longer than the alarm's six hours. Bad records are failed, connector_missing and the
// stops; partial captured meetings, so it ends a stretch as a good run does. A record whose reason is
// a wait (offline, lock_held) or the owner's brake (auto_merge_off, which has its own single notice)
// neither starts nor ends one. Said once per badSince.
const ENDS_BAD_STRETCH = [...GOOD, 'partial'];
const NEITHER = ['offline', 'lock_held', 'auto_merge_off'];
const SILENT_MS = 6 * 60 * 60 * 1000;

// `kept` ({ branch, reason }[]) is the landing's leftovers, kept whole (the briefing reads their
// reasons); `queued` is their branches and `needsPerson` the `branch:reason` pairs whose reason is
// not a wait. The outcome's own notice is said once per routine, when `condition` (outcome and
// reason) changes; the queue's (`root` given) by the rule both routines share (ruling R42,
// dueNotices), so a red pull request is said once, whatever this or the daily round recorded in
// between. reason 'lock_held' (another run holds the lock and lands the queue) and 'offline' (the next
// run retries, ruling R34) say nothing and keep the condition before them, so no notice is said again
// because one of them fell in between.
export function recordIntradayRun({ stateDir, root, machine, env, now = new Date(), outcome, reason = null, landed = [], kept = [], t }) {
  const previous = readIntradayRun(stateDir);
  const waiting = reason === 'lock_held' || reason === 'offline';
  const neither = NEITHER.includes(reason);
  const bad = !neither && !ENDS_BAD_STRETCH.includes(outcome);
  let badSince = previous?.badSince ?? null;
  if (!neither) badSince = bad ? (badSince ?? now.toISOString()) : null;
  const silent = bad && now.getTime() - Date.parse(badSince) >= SILENT_MS && previous?.silenceNotified !== badSince;
  const condition = waiting ? (previous?.condition ?? null) : `${outcome}:${reason ?? ''}`;
  const record = {
    at: now.toISOString(),
    outcome,
    reason,
    landed,
    queued: kept.map((k) => k.branch),
    needsPerson: kept.filter((k) => !NOTICE_WAITS.includes(k.reason)).map((k) => `${k.branch}:${k.reason}`).sort(),
    kept,
    lastGoodAt: GOOD.includes(outcome) ? now.toISOString() : (previous?.lastGoodAt ?? null),
    badSince,
    silenceNotified: silent ? badSince : (previous?.silenceNotified ?? null),
    condition,
  };
  ensureStateDir(stateDir);
  writePrivate(join(stateDir, STATE_FILES.LAST_RUN_INTRADAY), `${JSON.stringify(record, null, 2)}\n`);
  if (waiting) return;
  if (silent) notify({ machine, env, text: t('intraday.notify_silent', { since: shownInstant(badSince), outcome }) });
  const stopOutcome = outcome === 'connector_missing' || outcome === 'stopped';
  if (stopOutcome && condition !== (previous?.condition ?? null)) {
    notify({ machine, env, text: t(outcome === 'stopped' ? 'intraday.notify_stopped' : 'intraday.notify_connector_missing', { reason: reason ?? '' }) });
  }
  const due = root === undefined ? [] : dueNotices(root, kept, { env, now });
  if (due.length > 0) notify({ machine, env, text: t('intraday.notify_kept', { branches: due.map((k) => `${k.branch} (${k.reason})`).join(', ') }) });
}

// recordIntradayRun for the vault at `root`, from a command that closes or stops
// a run: never throws, since the record must not turn the command's end into a
// failure (one that fails is said on stderr). No machine file: no notification.
export function recordIntradayRunOf(root, { env, now, outcome, reason = null, landed = [], kept = [], t, io }) {
  const stateDir = stateDirFor(root, env);
  let machine = null;
  try { machine = loadMachine(stateDir); } catch { /* no machine file: no notification */ }
  try {
    recordIntradayRun({ stateDir, root, machine, env, now, outcome, reason, landed, kept, t });
  } catch (error) {
    io.stderr.write(`${t('land.record_failed', { detail: error.code ?? error.message })}\n`);
  }
}
