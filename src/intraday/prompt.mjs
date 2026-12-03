// `brain-kit prompt intraday`: the start of one run of the meeting routine
// (spec part A). The routine is a scheduled task of the Claude desktop
// application, the only place that reads Claude Meetings (fact F1): its prompt
// runs this command with Bash and follows what it prints, which is either one
// stop line (`intraday.stop`, telling the session to end and change nothing)
// or the routine's instructions. In order:
//
//   1. the kit lock, never waited for (held: lock_held);
//   2. the lease in the git common dir: a fresh one is another session at
//      work (lease_fresh); otherwise this run writes its own, which keeps the
//      daily round and the next routine runs out while the session works,
//      until `land --intraday` removes it or it expires;
//   3. the landing (spec part C, within ruling R22's budget), only when the
//      queue holds anything: whatever it still holds afterwards stops the run
//      (landing_pending), so a capture waiting to land is never captured twice;
//   4. the kit's worktree `intraday` at the default branch's fetched tip
//      (spec part B; worktree_failed), then the lock is released;
//   5. the instructions: the vault's overlay at intraday.prompt or the pack's
//      lang/<code>/prompts/intraday.md, with the worktree and the window.
//
// Every stop exits 0, as the briefing's refusals do: the session reads the line
// and ends. disabled, lock_held and lease_fresh are silent and record nothing
// (the next run tries again); config_invalid, lock_unusable, landing_pending and
// worktree_failed need a person and are recorded as outcome `stopped`, notified
// once per condition (./run-record.mjs). A stop after step 2 removes the lease
// it wrote. The record of a run that goes on is `land --intraday`'s to write.
import { EXIT } from '../exit-codes.mjs';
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

// `root` and `config` as src/commands/prompt.mjs resolved them (null when there
// is no vault, or its configuration does not load); `t` speaks the vault's
// language. `deps.packsDir` is where the packs are; `deps.landing` holds the
// landing's test seams (src/landing/land.mjs, runLanding).
export async function runIntradayPrompt({ root, config, env = process.env, now = new Date(), io, t, deps = {} }) {
  const stop = (reason) => {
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
  // The window needs the vault's days and the session its instructions: a time
  // zone Intl does not know, or a prompt outside the vault or unreadable, is the
  // configuration's to fix.
  const lang = langFor(config, env);
  let template;
  try {
    localDay(now, config.vault?.timezone);
    if (promptOutsideVault(root, config, 'intraday') !== null) return recorded('config_invalid');
    template = intradayTemplate({ vaultRoot: root, config, lang, packsDir: deps.packsDir });
  } catch (error) {
    if (!(error instanceof RangeError) && typeof error.code !== 'string') throw error;
    return recorded('config_invalid');
  }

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

    const pending = await landingLeftovers(root, env, deps.landing);
    if (pending !== null) {
      removeLease(root, { env });
      return recorded('landing_pending', pending);
    }

    // shortcut: the vault is the worktree's top level, as for the daily round (propose refuses a vault below it anyway).
    let prepared;
    try {
      prepared = prepareKitWorktree(root, 'intraday', { env });
    } catch (error) {
      prepared = { ok: false, reason: 'git_failed', detail: error.message };
    }
    if (!prepared.ok) {
      io.stderr.write(`${t('intraday.worktree_failed', { reason: prepared.reason, detail: prepared.detail })}\n`);
      removeLease(root, { env });
      return recorded('worktree_failed');
    }

    const lastGoodAt = readIntradayRun(stateDirFor(root, env))?.lastGoodAt ?? null;
    const { since } = intradayWindow({ startDay: config.intraday.start_day, lastGoodAt, now, tz: config.vault?.timezone });
    io.stdout.write(renderIntradayPrompt(template, { vaultRoot: root, config, lang, worktree: prepared.path, since, now, t, packsDir: deps.packsDir }));
    return EXIT.OK;
  } finally {
    lock.release();
  }
}

// The landing pass that left something queued, or null when nothing stops the
// run: a queue that holds nothing is not landed, so no rules are fetched (ruling
// R20b), and with auto-merge off at the tip the queue is no concern of the
// routine's, as of the daily round's. A landing that throws lands nothing.
async function landingLeftovers(root, env, deps) {
  if (!holdsAnything(readQueue(root, env))) return null;
  let pass;
  try {
    pass = await runLanding(root, { env, deps });
  } catch {
    pass = { disabled: false, landed: [], kept: [] };
  }
  return !pass.disabled && holdsAnything(readQueue(root, env)) ? pass : null;
}
