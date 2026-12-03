import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runLand } from '../src/commands/land.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { createTranslator } from '../src/lang.mjs';
import { acquireLock, currentIdentity } from '../src/guards/lock.mjs';
import { GUARD_FILES } from '../src/guards/location.mjs';
import { enqueue } from '../src/landing/queue.mjs';
import { leasePath, readLease, writeLease } from '../src/intraday/lease.mjs';
import { readIntradayRun } from '../src/intraday/run-record.mjs';
import { intradayWindow } from '../src/intraday/prompt.mjs';
import { localDay } from '../src/guards/watermark.mjs';
import { STATE_FILES } from '../src/state.mjs';
import { shownInstant } from '../src/doctor/checks.mjs';
import { makeProposeWorld } from './helpers/propose-world.mjs';

const t = createTranslator('en');

// The landing step is stubbed: what is tested is how `land --intraday` closes the run.
function setup() {
  const w = makeProposeWorld();
  const notes = join(w.base, 'notes.txt');
  const script = join(w.base, 'notify.sh');
  writeFileSync(script, `#!/bin/sh\necho "$1" >> '${notes}'\n`);
  chmodSync(script, 0o755);
  mkdirSync(w.env.BRAIN_KIT_STATE_DIR, { recursive: true });
  writeFileSync(join(w.env.BRAIN_KIT_STATE_DIR, 'machine.json'), JSON.stringify({ vault_id: 'v', canonical_path: w.vault, claude_bin: '/bin/true', model: null, paths: { watermark: 'w', last_run: 'l', log_dir: 'd' }, notify_command: [script] }));
  w.notified = () => (existsSync(notes) ? readFileSync(notes, 'utf8').trim().split('\n') : []);
  return w;
}

const rules = { config: { git: { auto_merge: true } }, problem: null };
const queueResult = (over = {}) => ({ landed: [], kept: [], dropped: [], problem: null, ...over });

async function land(w, args, { result = queueResult(), ...deps } = {}) {
  let stderr = '';
  const io = { stdout: { write: () => {} }, stderr: { write: (s) => { stderr += s; } } };
  const code = await runLand(['--vault', w.vault, ...args], io, t, { env: w.env, cwd: w.vault, landingConfig: () => rules, landQueue: async () => result, ...deps });
  return { code, stderr };
}
const stateFile = (w, name) => join(w.env.BRAIN_KIT_STATE_DIR, name);

test('land --intraday writes last-run-intraday and removes the lease', async () => {
  const w = setup();
  assert.equal(writeLease(w.vault, { env: w.env }).ok, true);
  const run = await land(w, ['--intraday', '--outcome', 'captured'], { result: queueResult({ landed: [{ number: 7, title: 'x', url: 'u' }] }) });
  assert.equal(run.code, EXIT.OK, run.stderr);
  const record = readIntradayRun(w.env.BRAIN_KIT_STATE_DIR);
  assert.equal(record.outcome, 'captured');
  assert.deepEqual(record.landed, [7]);
  assert.deepEqual(record.queued, []);
  assert.equal(record.lastGoodAt, record.at);
  assert.equal(readLease(w.vault, { env: w.env }).state, 'absent');
});

test('connector_missing notifies once across two runs', async () => {
  const w = setup();
  await land(w, ['--intraday', '--outcome', 'connector_missing']);
  await land(w, ['--intraday', '--outcome', 'connector_missing']);
  assert.equal(w.notified().length, 1);
  await land(w, ['--intraday', '--outcome', 'nothing_new']);
  await land(w, ['--intraday', '--outcome', 'connector_missing']);
  assert.equal(w.notified().length, 2);
});

test('kept entries notify only for a reason that is not a wait reason', async () => {
  const w = setup();
  await land(w, ['--intraday', '--outcome', 'captured'], { result: queueResult({ kept: [{ branch: 'a', reason: 'checks_pending' }] }) });
  assert.equal(w.notified().length, 0);
  assert.deepEqual(readIntradayRun(w.env.BRAIN_KIT_STATE_DIR).queued, ['a']);
  await land(w, ['--intraday', '--outcome', 'captured'], { result: queueResult({ kept: [{ branch: 'b', reason: 'checks_failed' }] }) });
  assert.equal(w.notified().length, 1);
  assert.match(w.notified()[0], /b \(checks_failed\)/);
});

test('lastGoodAt is carried forward by a failed run and moved by nothing_new', async () => {
  const w = setup();
  const dir = w.env.BRAIN_KIT_STATE_DIR;
  await land(w, ['--intraday', '--outcome', 'captured']);
  const first = readIntradayRun(dir).lastGoodAt;
  assert.ok(first);
  await new Promise((r) => setTimeout(r, 15));
  await land(w, ['--intraday', '--outcome', 'failed']);
  assert.equal(readIntradayRun(dir).lastGoodAt, first);
  assert.equal(readIntradayRun(dir).outcome, 'failed');
  await new Promise((r) => setTimeout(r, 15));
  await land(w, ['--intraday', '--outcome', 'nothing_new']);
  const last = readIntradayRun(dir);
  assert.notEqual(last.lastGoodAt, first);
  assert.equal(last.lastGoodAt, last.at);
});

// R31: a run the cap of max_meetings cut short left meetings for the next one.
test('partial keeps lastGoodAt and notifies nothing, so the next window still reaches the older day', async () => {
  const w = setup();
  const dir = w.env.BRAIN_KIT_STATE_DIR;
  const older = new Date(Date.now() - 3 * 86400000).toISOString();
  writeFileSync(stateFile(w, STATE_FILES.LAST_RUN_INTRADAY), JSON.stringify({ at: older, outcome: 'captured', reason: null, landed: [], queued: [], needsPerson: [], lastGoodAt: older }));
  const run = await land(w, ['--intraday', '--outcome', 'partial']);
  assert.equal(run.code, EXIT.OK, run.stderr);
  const record = readIntradayRun(dir);
  assert.equal(record.outcome, 'partial');
  assert.equal(record.lastGoodAt, older);
  // No notice of its own (R31); the one notice is R39's, the routine silent since three days.
  assert.deepEqual(w.notified(), [t('intraday.notify_silent', { since: shownInstant(older), outcome: 'partial' })]);
  const window = intradayWindow({ startDay: '2026-01-01', lastGoodAt: record.lastGoodAt, now: new Date(), tz: 'UTC' });
  assert.equal(window.sinceDay, localDay(new Date(older), 'UTC'));
});

test('land --intraday never writes last-run.json, the watermark or incidents.jsonl', async () => {
  const w = setup();
  await land(w, ['--intraday', '--outcome', 'failed']);
  for (const name of [STATE_FILES.LAST_RUN, STATE_FILES.WATERMARK, STATE_FILES.INCIDENTS]) assert.equal(existsSync(stateFile(w, name)), false, name);
});

test('an unknown outcome exits 2, and --intraday without an outcome too', async () => {
  const w = setup();
  assert.equal((await land(w, ['--intraday', '--outcome', 'bogus'])).code, EXIT.USAGE);
  assert.equal((await land(w, ['--intraday'])).code, EXIT.USAGE);
  assert.equal((await land(w, ['--outcome', 'captured'])).code, EXIT.USAGE);
  assert.equal(existsSync(stateFile(w, STATE_FILES.LAST_RUN_INTRADAY)), false);
});

test('without --intraday no run record is written', async () => {
  const w = setup();
  await land(w, []);
  assert.equal(existsSync(stateFile(w, STATE_FILES.LAST_RUN_INTRADAY)), false);
});

test('R22: the config fetch gets 15s per remote call and the queue the deadline minus the time spent', async () => {
  const w = setup();
  let clock = 1000;
  let fetchTimeout;
  let deadline;
  await land(w, [], {
    now: () => clock,
    landingConfig: (root, o) => { fetchTimeout = o.timeout; clock += 30000; return rules; },
    landQueue: async (root, o) => { deadline = o.deadlineMs; return queueResult(); },
  });
  assert.equal(fetchTimeout, 15000);
  assert.equal(deadline, 70000);
  // Small values: the budget never goes negative.
  await land(w, [], {
    now: () => clock, deadlineMs: 50, fetchTimeoutMs: 5,
    landingConfig: (root, o) => { fetchTimeout = o.timeout; clock += 1000; return rules; },
    landQueue: async (root, o) => { deadline = o.deadlineMs; return queueResult(); },
  });
  assert.equal(fetchTimeout, 5);
  assert.equal(deadline, 0);
});

test('I1: [red] then [red, slow] then [red] notifies once for red', async () => {
  const w = setup();
  const red = { branch: 'red', reason: 'checks_failed' };
  const slow = { branch: 'slow', reason: 'checks_pending' };
  for (const kept of [[red], [red, slow], [red]]) await land(w, ['--intraday', '--outcome', 'captured'], { result: queueResult({ kept }) });
  assert.equal(w.notified().length, 1);
  assert.deepEqual(readIntradayRun(w.env.BRAIN_KIT_STATE_DIR).needsPerson, ['red:checks_failed']);
  assert.deepEqual(readIntradayRun(w.env.BRAIN_KIT_STATE_DIR).queued, ['red']);
});

test('R25: with the lock held, --intraday still records the run, removes the lease, never notifies and exits 75', async () => {
  const w = setup();
  assert.equal(writeLease(w.vault, { env: w.env }).ok, true);
  const holder = acquireLock(w.vault, { command: 'curate', env: w.env });
  let run;
  try {
    run = await land(w, ['--intraday', '--outcome', 'connector_missing'], { env: w.env });
  } finally { holder.release(); }
  assert.equal(run.code, EXIT.TEMPFAIL, run.stderr);
  const record = readIntradayRun(w.env.BRAIN_KIT_STATE_DIR);
  assert.equal(record.outcome, 'connector_missing');
  assert.equal(record.reason, 'lock_held');
  assert.deepEqual(record.landed, []);
  assert.deepEqual(record.queued, []);
  assert.equal(readLease(w.vault, { env: w.env }).state, 'absent');
  assert.equal(w.notified().length, 0);
});

test('R26: a fetch that failed waits (no notice), a config that is missing or invalid notifies once; the reason stays in the record', async () => {
  const w = setup();
  // Queued just now: under R42 a wait is said only after two hours.
  assert.equal(enqueue(w.vault, { branch: 'bot/x', commit: 'a'.repeat(40), at: new Date().toISOString(), opened: true }, { env: w.env }).ok, true);
  const dir = w.env.BRAIN_KIT_STATE_DIR;
  await land(w, ['--intraday', '--outcome', 'captured'], { landingConfig: () => ({ config: null, problem: 'fetch_failed' }) });
  assert.equal(w.notified().length, 0);
  assert.deepEqual(readIntradayRun(dir).queued, ['bot/x']);
  for (let i = 0; i < 2; i += 1) await land(w, ['--intraday', '--outcome', 'captured'], { landingConfig: () => ({ config: null, problem: 'config_invalid' }) });
  assert.equal(w.notified().length, 1);
  assert.match(w.notified()[0], /bot\/x \(config_invalid\)/);
});

// Ruling R42: one notice rule for the queue in both routines.

test('R42: a lock_held close in between does not make the routine say a still-red pull request again', async () => {
  const w = setup();
  const redKept = queueResult({ kept: [{ branch: 'red', reason: 'checks_failed' }] });
  await land(w, ['--intraday', '--outcome', 'captured'], { result: redKept });
  assert.equal(w.notified().length, 1);
  const holder = acquireLock(w.vault, { command: 'curate', env: w.env });
  try {
    assert.equal((await land(w, ['--intraday', '--outcome', 'captured'])).code, EXIT.TEMPFAIL);
  } finally { holder.release(); }
  await land(w, ['--intraday', '--outcome', 'captured'], { result: redKept });
  assert.equal(w.notified().length, 1, 'said once, whatever was recorded in between');
});

test('R42: a fetch that has failed for more than two hours is said once', async () => {
  const w = setup();
  assert.equal(enqueue(w.vault, { branch: 'bot/x', commit: 'a'.repeat(40), at: new Date(Date.now() - 3 * 3600000).toISOString(), opened: true }, { env: w.env }).ok, true);
  for (let i = 0; i < 2; i += 1) await land(w, ['--intraday', '--outcome', 'captured'], { landingConfig: () => ({ config: null, problem: 'fetch_failed' }) });
  assert.deepEqual(w.notified(), [t('intraday.notify_kept', { branches: 'bot/x (fetch_failed)' })]);
});

// Ruling R39: nothing else watches the routine's health.
const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
const previousRun = (w, fields) => writeFileSync(stateFile(w, STATE_FILES.LAST_RUN_INTRADAY), JSON.stringify({ at: hoursAgo(1), outcome: 'failed', reason: null, landed: [], queued: [], needsPerson: [], ...fields }));

test('R39: a run that is not good, more than six hours after the last good one, is said once per lastGoodAt', async () => {
  const w = setup();
  const good = hoursAgo(7);
  previousRun(w, { lastGoodAt: good });
  for (let i = 0; i < 2; i += 1) await land(w, ['--intraday', '--outcome', 'failed']);
  assert.deepEqual(w.notified(), [t('intraday.notify_silent', { since: shownInstant(good), outcome: 'failed' })]);
  await land(w, ['--intraday', '--outcome', 'nothing_new']);
  assert.equal(w.notified().length, 1, 'a good run says nothing');
  // Hours later the routine falls silent again: a new lastGoodAt, said once more.
  const later = hoursAgo(8);
  previousRun(w, { ...readIntradayRun(w.env.BRAIN_KIT_STATE_DIR), lastGoodAt: later });
  await land(w, ['--intraday', '--outcome', 'failed']);
  assert.deepEqual(w.notified().slice(1), [t('intraday.notify_silent', { since: shownInstant(later), outcome: 'failed' })]);
});

test('R39: within six hours of the last good run nothing is said; with no good run ever, the first record counts', async () => {
  const w = setup();
  previousRun(w, { lastGoodAt: hoursAgo(5) });
  await land(w, ['--intraday', '--outcome', 'failed']);
  assert.deepEqual(w.notified(), []);
  const never = setup();
  const first = hoursAgo(7);
  previousRun(never, { lastGoodAt: null, firstAt: first });
  await land(never, ['--intraday', '--outcome', 'failed']);
  assert.deepEqual(never.notified(), [t('intraday.notify_silent', { since: shownInstant(first), outcome: 'failed' })]);
  assert.equal(readIntradayRun(never.env.BRAIN_KIT_STATE_DIR).firstAt, first, 'the first record\'s time is carried');
});

// M5: the lease goes before the record and its notices, so a notify program that hangs never keeps the daily round waiting.
test('M5: land --intraday removes the lease before it records and notifies', async () => {
  const w = setup();
  const seen = join(w.base, 'lease-at-notify.txt');
  const script = join(w.base, 'notify-lease.sh');
  writeFileSync(script, `#!/bin/sh\nif [ -e '${leasePath(w.vault, w.env)}' ]; then echo lease >> '${seen}'; else echo none >> '${seen}'; fi\n`);
  chmodSync(script, 0o755);
  const machine = JSON.parse(readFileSync(stateFile(w, 'machine.json'), 'utf8'));
  writeFileSync(stateFile(w, 'machine.json'), JSON.stringify({ ...machine, notify_command: [script] }));
  assert.equal(writeLease(w.vault, { env: w.env }).ok, true);
  await land(w, ['--intraday', '--outcome', 'connector_missing']);
  assert.equal(readFileSync(seen, 'utf8'), 'none\n', 'the notice ran with the lease already gone');
});

// M10: a lock that cannot be used closes the run as a held one does (R25), with its own reason.
test('M10: with a lock that cannot be used, --intraday still records the run as lock_unusable and removes the lease', async () => {
  const w = setup();
  assert.equal(writeLease(w.vault, { env: w.env }).ok, true);
  // A lock left by a dead holder, and the marker of a reclaim that died: no run can take the lock until a person removes it.
  const me = currentIdentity();
  const dead = () => ({ pid: spawnSync(process.execPath, ['-e', '']).pid, host: me.host, command: 'curate', startedAt: '2026-12-02T09:00:00.000Z', machineId: me.machineId, bootId: me.bootId, pidNamespace: me.pidNamespace });
  writeFileSync(join(w.vault, '.git', GUARD_FILES.LOCK), `${JSON.stringify(dead())}\n`);
  writeFileSync(join(w.vault, '.git', GUARD_FILES.LOCK_RECLAIM), `${JSON.stringify(dead())}\n`);
  const run = await land(w, ['--intraday', '--outcome', 'captured']);
  assert.equal(run.code, EXIT.FAILURE, run.stderr);
  const record = readIntradayRun(w.env.BRAIN_KIT_STATE_DIR);
  assert.equal(record.outcome, 'captured');
  assert.equal(record.reason, 'lock_unusable');
  assert.equal(readLease(w.vault, { env: w.env }).state, 'absent');
});
