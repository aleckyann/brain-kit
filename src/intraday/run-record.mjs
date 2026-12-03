// The meeting routine's own run record, in the vault's state directory. It is
// never last-run.json (the daily round's), the watermark or incidents.jsonl.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateDir, STATE_FILES, writePrivate } from '../state.mjs';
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

const GOOD = ['captured', 'nothing_new'];

// `kept` ({ branch, reason }[]) is the landing's leftovers; `queued` is their branches.
// A condition is notified once: only when outcome, reason or kept set differ from the last record.
export function recordIntradayRun({ stateDir, machine, env, now = new Date(), outcome, reason = null, landed = [], kept = [], t }) {
  const previous = readIntradayRun(stateDir);
  const queued = kept.map((k) => k.branch);
  const record = {
    at: now.toISOString(),
    outcome,
    reason,
    landed,
    queued,
    lastGoodAt: GOOD.includes(outcome) ? now.toISOString() : (previous?.lastGoodAt ?? null),
  };
  ensureStateDir(stateDir);
  writePrivate(join(stateDir, STATE_FILES.LAST_RUN_INTRADAY), `${JSON.stringify(record, null, 2)}\n`);
  const needsPerson = kept.filter((k) => !WAIT_REASONS.includes(k.reason));
  const condition = outcome === 'connector_missing' || outcome === 'stopped' || needsPerson.length > 0;
  const sameKept = JSON.stringify(previous?.queued ?? []) === JSON.stringify(queued);
  const unchanged = previous !== null && previous.outcome === outcome && (previous.reason ?? null) === reason && sameKept;
  if (!condition || unchanged) return;
  const text = needsPerson.length > 0 && outcome !== 'connector_missing' && outcome !== 'stopped'
    ? t('intraday.notify_kept', { branches: needsPerson.map((k) => `${k.branch} (${k.reason})`).join(', ') })
    : t(outcome === 'stopped' ? 'intraday.notify_stopped' : 'intraday.notify_connector_missing', { reason: reason ?? '' });
  notify({ machine, env, text });
}
