// `brain-kit prompt intraday`: the start of one run of the meeting routine
// (spec part A). The routine is a scheduled task of the Claude desktop
// application, the only place that reads Claude Meetings (fact F1): its prompt
// runs this command with Bash and follows what it prints, which is either one
// stop line (`intraday.stop`, telling the session to end and change nothing)
// or the routine's instructions. After the checkout's configuration says the
// routine is on, in order:
//
//   1. the kit lock, never waited for (held: lock_held);
//   2. the lease in the git common dir: a fresh one is another session at
//      work (lease_fresh); otherwise this run writes its own, which keeps the
//      daily round and the next routine runs out while the session works,
//      until `land --intraday` removes it or it expires;
//   3. the landing (spec part C) under the rules at the default branch's tip:
//      the routine never runs without auto-merge there (ruling R27,
//      auto_merge_off), and whatever is still queued afterwards stops the run
//      (landing_pending), so a capture waiting to land is never captured twice;
//   4. the kit's worktree `intraday` at the default branch's fetched tip
//      (spec part B; worktree_failed);
//   5. the instructions, from the worktree's configuration and overlay, the
//      tip's, which must still have the routine and auto-merge on (ruling
//      R29); only `land --vault` names the vault itself. Then the lock is
//      released.
//
// Rules that cannot be read (offline, a tip whose configuration does not load)
// merge nothing: a queue holding anything stops the run as landing_pending, and
// an empty one goes on to step 4, whose own fetch and the tip's configuration
// decide; no instruction is printed unless that configuration has auto-merge on.
//
// Every stop exits 0, as the briefing's refusals do: the session reads the line
// and ends. disabled, lock_held and lease_fresh are silent and record nothing
// (the next run tries again); config_invalid, lock_unusable, auto_merge_off,
// landing_pending and worktree_failed need a person and are recorded as outcome
// `stopped`, notified once per condition (./run-record.mjs). A stop after step 2
// removes the lease it wrote. The record of a run that goes on is
// `land --intraday`'s to write.
import { EXIT } from '../exit-codes.mjs';
import { ConfigError, loadConfig } from '../config.mjs';
import { acquireLock } from '../guards/lock.mjs';
import { GuardError } from '../guards/location.mjs';
import { addDays, localDay, startOfDay } from '../guards/watermark.mjs';
import { runLanding } from '../landing/land.mjs';
import { holdsAnything, readQueue } from '../landing/queue.mjs';
import { stateDirFor } from '../state.mjs';
import { prepareKitWorktree } from '../worktree.mjs';
import { intradayTemplate, langFor, promptOutsideVault, renderIntradayPrompt } from '../commands/prompt.mjs';
import { readLease, removeLease, writeLease } from './lease.mjs';
import { readIntradayRun, recordIntradayRunOf } from './run-record.mjs';

const MAX_DAYS_BACK = 7;
// Ruling R28: the routine's Bash call lasts two minutes, so the command prints
// within 110 s. The rules' fetch keeps its 2 x 15 s (src/landing/land.mjs); the
// landing ends 50 s after the command started; the worktree's fetch gets 15 s
// for each of its two network calls.
const LANDING_MS = 50000;
const WORKTREE_FETCH_TIMEOUT_MS = 15000;

// Where the window starts: the vault's midnight (`tz`) of the earlier of
// yesterday and the day of the last run that ended well (lastGoodAt, captured
// or nothing_new), at most seven days back, never before startDay. A lastGoodAt
// that is not a time counts as none. Days compare as YYYY-MM-DD strings.
export function intradayWindow({ startDay, lastGoodAt, now, tz }) {
  const today = localDay(now, tz);
  let day = addDays(today, -1);
  if (typeof lastGoodAt === 'string' && !Number.isNaN(Date.parse(lastGoodAt))) {
    const good = localDay(new Date(lastGoodAt), tz);
    if (good < day) day = good;
  }
  if (day < addDays(today, -MAX_DAYS_BACK)) day = addDays(today, -MAX_DAYS_BACK);
  if (typeof startDay === 'string' && day < startDay) day = startDay;
  return { since: startOfDay(day, tz), sinceDay: day };
}

// `root` and `config` as src/commands/prompt.mjs resolved them from the vault's
// checkout (null when there is no vault, or its configuration does not load);
// `t` speaks the checkout's language. Test seams: `deps.packsDir`,
// `deps.landing` (runLanding's, its `now` the clock of R28's budget) and
// `deps.prepareKitWorktree`.
export async function runIntradayPrompt({ root, config, env = process.env, now = new Date(), io, t, deps = {} }) {
  const clock = deps.landing?.now ?? Date.now;
  const started = clock();
  let leased = false;
  const stop = (reason) => {
    if (leased) removeLease(root, { env });
    io.stdout.write(`${t('intraday.stop', { reason })}\n`);
    return EXIT.OK;
  };
  const recorded = (reason, pass = { landed: [], kept: [] }) => {
    recordIntradayRunOf(root, { env, now, outcome: 'stopped', reason, landed: pass.landed.map((r) => r.number), kept: pass.kept, t, io });
    return stop(reason);
  };

  // No vault at the path the task names: nowhere to record anything either.
  if (root === null) return stop('config_invalid');
  if (config === null) return recorded('config_invalid');
  if (config.intraday?.enabled !== true) return stop('disabled');

  let lock;
  try {
    lock = acquireLock(root, { command: 'prompt intraday', env });
  } catch (error) {
    if (!(error instanceof GuardError)) throw error;
    if (error.exitCode === EXIT.TEMPFAIL) return stop('lock_held');
    // Not a repository, no hard links, a reclaim that died: no retry fixes these.
    io.stderr.write(`${t(error.messageKey, error.params)}\n`);
    return recorded('lock_unusable');
  }
  try {
    if (readLease(root, { env, now }).state === 'fresh') return stop('lease_fresh');
    // shortcut: a lease that cannot be written beside the lock just taken is told as the lock's problem; give it a reason of its own if it is ever seen.
    if (!writeLease(root, { env, now }).ok) return recorded('lock_unusable');
    leased = true;

    let pass;
    try {
      pass = await runLanding(root, { env, deps: { ...deps.landing, deadlineMs: Math.max(0, LANDING_MS - (clock() - started)) } });
    } catch {
      pass = { disabled: false, landed: [], kept: [] };
    }
    // The tip turned the routine off along with auto-merge: as a routine turned off here, silent.
    if (pass.disabled) return pass.config.intraday?.enabled === true ? recorded('auto_merge_off', pass) : stop('disabled');
    if (holdsAnything(readQueue(root, env))) return recorded('landing_pending', pass);

    // shortcut: the vault is the worktree's top level, as for the daily round (propose refuses a vault below it anyway).
    let prepared;
    try {
      prepared = (deps.prepareKitWorktree ?? prepareKitWorktree)(root, 'intraday', { env, timeout: WORKTREE_FETCH_TIMEOUT_MS });
    } catch (error) {
      prepared = { ok: false, reason: 'git_failed', detail: error.message };
    }
    if (!prepared.ok) {
      io.stderr.write(`${t('intraday.worktree_failed', { reason: prepared.reason, detail: prepared.detail })}\n`);
      return recorded('worktree_failed');
    }

    // The tip's configuration and overlay: the window needs its days, the session
    // its instructions. A time zone Intl does not know, or a prompt outside the
    // worktree or unreadable, is the configuration's to fix.
    let tip;
    let lang;
    let template;
    try {
      tip = loadConfig(prepared.path);
      lang = langFor(tip, env);
      if (tip.intraday?.enabled !== true) return stop('disabled');
      // Unreachable while validateConfig refuses the routine without auto-merge (R27); kept as the gate R29 names.
      if (tip.git?.auto_merge !== true) return recorded('auto_merge_off');
      localDay(now, tip.vault?.timezone);
      if (promptOutsideVault(prepared.path, tip, 'intraday') !== null) return recorded('config_invalid');
      template = intradayTemplate({ vaultRoot: prepared.path, config: tip, lang, packsDir: deps.packsDir });
    } catch (error) {
      if (!(error instanceof ConfigError) && !(error instanceof RangeError) && typeof error.code !== 'string') throw error;
      return recorded('config_invalid');
    }
    const lastGoodAt = readIntradayRun(stateDirFor(root, env))?.lastGoodAt ?? null;
    const { since } = intradayWindow({ startDay: tip.intraday.start_day, lastGoodAt, now, tz: tip.vault?.timezone });
    io.stdout.write(renderIntradayPrompt(template, { vaultRoot: root, config: tip, lang, worktree: prepared.path, since, now, packsDir: deps.packsDir }));
    return EXIT.OK;
  } finally {
    lock.release();
  }
}
