// `brain-kit prompt intraday` (spec part A, steps 1 to 5) and its prompt
// packs. Vaults are clones of a bare remote on this machine
// (./helpers/sync-world.mjs), with the state directory pinned inside the
// world and a machine file whose notify command appends each notice to a
// file. Where a pull request is queued, the landing step is stubbed, as in
// test/land-intraday.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KIT_ROOT } from '../src/version.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { createTranslator } from '../src/lang.mjs';
import { INTRADAY_PLACEHOLDERS, INTRADAY_RULES, runPrompt } from '../src/commands/prompt.mjs';
import { intradayWindow } from '../src/intraday/prompt.mjs';
import { acquireLock } from '../src/guards/lock.mjs';
import { leasePath, readLease, removeLease, writeLease } from '../src/intraday/lease.mjs';
import { readIntradayRun } from '../src/intraday/run-record.mjs';
import { dropFromQueue, enqueue } from '../src/landing/queue.mjs';
import { kitWorktreePath, prepareKitWorktree } from '../src/worktree.mjs';
import { kitCommandIn } from '../src/curate/tools.mjs';
import { STATE_FILES } from '../src/state.mjs';
import { git } from './helpers/git-repo.mjs';
import { makeTempDir } from './helpers/tmp.mjs';
import { makeWorld } from './helpers/sync-world.mjs';

// --- the window ---------------------------------------------------------------

const BA = 'America/Argentina/Buenos_Aires'; // UTC-3 all year
// 12:00 of Thursday 03/12/2026 in Buenos Aires.
const NOON = new Date('2026-12-03T15:00:00.000Z');

test('intradayWindow starts at yesterday\'s midnight after a good run today', () => {
  const window = intradayWindow({ startDay: '2026-11-01', lastGoodAt: '2026-12-03T14:45:00.000Z', now: NOON, tz: BA });
  assert.equal(window.sinceDay, '2026-12-02');
  assert.equal(window.since.toISOString(), '2026-12-02T03:00:00.000Z');
  // No good run yet, or a record that does not hold a time: yesterday too.
  assert.equal(intradayWindow({ startDay: '2026-11-01', lastGoodAt: null, now: NOON, tz: BA }).sinceDay, '2026-12-02');
  assert.equal(intradayWindow({ startDay: '2026-11-01', lastGoodAt: 'not a time', now: NOON, tz: BA }).sinceDay, '2026-12-02');
});

test('intradayWindow reaches back to the last good day, at most seven days', () => {
  // 23:00 of 30/11 in Buenos Aires is already 01/12 in UTC: the vault's day counts.
  assert.equal(intradayWindow({ startDay: '2026-11-01', lastGoodAt: '2026-12-01T02:00:00.000Z', now: NOON, tz: BA }).sinceDay, '2026-11-30');
  const old = intradayWindow({ startDay: '2026-11-01', lastGoodAt: '2026-11-20T12:00:00.000Z', now: NOON, tz: BA });
  assert.equal(old.sinceDay, '2026-11-26');
  assert.equal(old.since.toISOString(), '2026-11-26T03:00:00.000Z');
});

test('intradayWindow never starts before start_day', () => {
  assert.equal(intradayWindow({ startDay: '2026-12-03', lastGoodAt: null, now: NOON, tz: BA }).sinceDay, '2026-12-03');
  assert.equal(intradayWindow({ startDay: '2026-12-01', lastGoodAt: '2026-11-20T12:00:00.000Z', now: NOON, tz: BA }).sinceDay, '2026-12-01');
});

// --- the command --------------------------------------------------------------

const NOW = new Date('2026-12-03T12:00:00.000Z');
const BRANCH = 'bot/2026-12-03-11-45-00';
const defaults = (lang) => JSON.parse(readFileSync(join(KIT_ROOT, 'lang', lang, 'config.defaults.json'), 'utf8'));

// A vault cloned from a bare remote, its configuration in `lang` with
// auto-merge on and `intraday` set (null leaves the key out), published at the
// default branch's tip, where the routine reads its rules and its instructions
// (R27, R29); and a notify command that writes each notice down.
function world({ lang = 'en', intraday = { enabled: true, start_day: '2026-11-01' } } = {}) {
  const w = makeWorld({ prefix: 'brain-kit-intraday-prompt-' });
  const file = join(w.vault, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.lang = lang;
  config.git.auto_merge = true;
  config.git.auto_merge_paths = ['memory/', 'notes/'];
  if (intraday !== null) config.intraday = intraday;
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  git(w.vault, ['commit', '-q', '-am', 'the routine on']);
  git(w.vault, ['push', '-q', 'origin', 'main']);
  const notes = join(w.base, 'notes.txt');
  const script = join(w.base, 'notify.sh');
  writeFileSync(script, `#!/bin/sh\necho "$1" >> '${notes}'\n`);
  chmodSync(script, 0o755);
  const state = w.env.BRAIN_KIT_STATE_DIR;
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'machine.json'), JSON.stringify({ vault_id: 'v', canonical_path: w.vault, claude_bin: '/bin/true', model: null, paths: { watermark: 'w', last_run: 'l', log_dir: 'd' }, notify_command: [script] }));
  return {
    ...w,
    // The machine's own LANG must not decide the language of a vault whose configuration does not load.
    env: { ...w.env, BRAIN_KIT_LANG: 'en' },
    state,
    notified: () => (existsSync(notes) ? readFileSync(notes, 'utf8').trim().split('\n') : []),
  };
}

function collector() {
  let out = '';
  let err = '';
  return {
    io: { stdout: { write: (s) => { out += s; return true; } }, stderr: { write: (s) => { err += s; return true; } } },
    get out() { return out; },
    get err() { return err; },
  };
}

// `onStdout` runs when the command writes to stdout, before the write.
async function runIntraday(w, seams = {}, { onStdout = () => {} } = {}) {
  const c = collector();
  const write = c.io.stdout.write;
  c.io.stdout.write = (s) => { onStdout(); return write(s); };
  const code = await runPrompt(['intraday', '--vault', w.vault], c.io, createTranslator('en'), { env: w.env, cwd: w.base, now: NOW, ...seams });
  return { code, out: c.out, err: c.err };
}

const stopLine = (reason, lang = 'en') => `${createTranslator(lang)('intraday.stop', { reason })}\n`;
const worktreeOf = (w) => kitWorktreePath(w.vault, 'intraday', w.env);
// The lock is free: an acquire succeeds.
const lockIsFree = (w) => acquireLock(w.vault, { command: 'test', env: w.env }).release();

function queued(w) {
  assert.equal(enqueue(w.vault, { branch: BRANCH, commit: 'a'.repeat(40), at: NOW.toISOString(), opened: true }, { env: w.env }).ok, true);
}

// Another clone publishes `edit` of the configuration at the tip; the vault's checkout stays behind.
function publishConfig(w, edit) {
  git(w.elsewhere, ['pull', '-q', 'origin', 'main']);
  const file = join(w.elsewhere, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  edit(config);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  git(w.elsewhere, ['commit', '-q', '-am', 'the tip moves on']);
  git(w.elsewhere, ['push', '-q', 'origin', 'main']);
}

const RULES_ON = () => ({ config: { git: { auto_merge: true } }, problem: null });
// The queued pull request is still waiting for its checks after the landing.
const STILL_PENDING = { landingConfig: RULES_ON, landQueue: async () => ({ landed: [], kept: [{ branch: BRANCH, reason: 'checks_pending' }], dropped: [], problem: null }) };

test('prompt intraday prints only the stop line and writes nothing when the lock is held', async () => {
  const w = world();
  const holder = acquireLock(w.vault, { command: 'curate', env: w.env });
  let run;
  try {
    run = await runIntraday(w);
  } finally {
    holder.release();
  }
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.out, stopLine('lock_held'));
  assert.equal(existsSync(leasePath(w.vault, w.env)), false);
  assert.equal(readIntradayRun(w.state), null);
  assert.equal(existsSync(worktreeOf(w)), false);
  assert.deepEqual(w.notified(), []);
});

test('prompt intraday prints only the stop line and writes nothing when a fresh lease exists', async () => {
  const w = world();
  assert.equal(writeLease(w.vault, { env: w.env, now: new Date(NOW.getTime() - 60000) }).ok, true);
  const before = readFileSync(leasePath(w.vault, w.env), 'utf8');
  const run = await runIntraday(w);
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.out, stopLine('lease_fresh'));
  assert.equal(readFileSync(leasePath(w.vault, w.env), 'utf8'), before, 'the working session keeps its lease');
  assert.equal(readIntradayRun(w.state), null);
  assert.equal(existsSync(worktreeOf(w)), false);
  assert.deepEqual(w.notified(), []);
  lockIsFree(w);
});

test('a stale lease is replaced and the run proceeds', async () => {
  const w = world();
  assert.equal(writeLease(w.vault, { env: w.env, now: new Date(NOW.getTime() - 3600000) }).ok, true);
  const run = await runIntraday(w);
  assert.equal(run.code, EXIT.OK, run.out + run.err);
  assert.ok(run.out.includes(worktreeOf(w)), run.out);
  const lease = readLease(w.vault, { env: w.env, now: NOW });
  assert.equal(lease.state, 'fresh');
  assert.equal(lease.at, NOW.toISOString());
});

test('landing_pending is recorded and notifies once across two runs', async () => {
  const w = world();
  queued(w);
  for (let i = 0; i < 2; i += 1) assert.equal((await runIntraday(w, { landing: STILL_PENDING })).out, stopLine('landing_pending'));
  const record = readIntradayRun(w.state);
  assert.equal(record.outcome, 'stopped');
  assert.equal(record.reason, 'landing_pending');
  assert.deepEqual(record.queued, [BRANCH]);
  assert.equal(w.notified().length, 1);
});

test('prompt intraday stops with landing_pending when the queue still holds a pull request, and leaves no lease behind', async () => {
  const w = world();
  queued(w);
  const run = await runIntraday(w, { landing: STILL_PENDING });
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.out, stopLine('landing_pending'));
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'absent');
  assert.equal(existsSync(worktreeOf(w)), false);
  lockIsFree(w);
});

test('a queue the landing empties lets the run go on', async () => {
  const w = world();
  queued(w);
  const landed = {
    landingConfig: RULES_ON,
    landQueue: async (root, options) => {
      assert.equal(dropFromQueue(root, BRANCH, { env: options.env }).ok, true);
      return { landed: [{ number: 7, title: 'Record', url: 'https://example.invalid/pull/7' }], kept: [], dropped: [], problem: null };
    },
  };
  const run = await runIntraday(w, { landing: landed });
  assert.equal(run.code, EXIT.OK, run.out + run.err);
  assert.ok(run.out.includes(worktreeOf(w)), run.out);
});

// R27: without auto-merge every run would propose the same meetings again.
test('prompt intraday stops with auto_merge_off unless the rules at the tip turn auto-merge on, recorded and notified once', async () => {
  const w = world();
  const off = { landingConfig: () => ({ config: { git: { auto_merge: false }, intraday: { enabled: true } }, problem: null }) };
  // R34 (a): the stop line comes before the record and its notice, so a notify program that hangs never holds it back.
  let noticesAtPrint = null;
  assert.equal((await runIntraday(w, { landing: off }, { onStdout: () => { noticesAtPrint = w.notified().length; } })).out, stopLine('auto_merge_off'));
  assert.equal(noticesAtPrint, 0);
  assert.equal((await runIntraday(w, { landing: off })).out, stopLine('auto_merge_off'));
  const record = readIntradayRun(w.state);
  assert.equal(record.outcome, 'stopped');
  assert.equal(record.reason, 'auto_merge_off');
  assert.equal(w.notified().length, 1);
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'absent');
  assert.equal(existsSync(worktreeOf(w)), false);
  lockIsFree(w);
  // The tip turned the routine off along with auto-merge: as a routine turned off, silent.
  const both = world();
  const bothOff = { landingConfig: () => ({ config: { git: { auto_merge: false }, intraday: { enabled: false } }, problem: null }) };
  assert.equal((await runIntraday(both, { landing: bothOff })).out, stopLine('disabled'));
  assert.equal(readIntradayRun(both.state), null);
  assert.equal(readLease(both.vault, { env: both.env, now: NOW }).state, 'absent');
});

// R28: the routine's Bash call is two minutes; the command prints within 110 s.
test('prompt intraday passes its budgets: 15 s per rules fetch, the landing until 50 s after the start, 15 s per worktree fetch', async () => {
  const w = world();
  let fetchTimeout;
  let deadline;
  let worktreeTimeout;
  const seams = (spentBeforeLanding) => {
    let calls = 0;
    return {
      landing: {
        // The first reading is the command's start; every later one is spentBeforeLanding later.
        now: () => (calls++ === 0 ? 1000 : 1000 + spentBeforeLanding),
        landingConfig: (root, options) => { fetchTimeout = options.timeout; return RULES_ON(); },
        landQueue: async (root, options) => { deadline = options.deadlineMs; return { landed: [], kept: [], dropped: [], problem: null }; },
      },
      prepareKitWorktree: (root, name, options) => { worktreeTimeout = options.timeout; return prepareKitWorktree(root, name, options); },
    };
  };
  const run = await runIntraday(w, seams(30000));
  assert.equal(run.code, EXIT.OK, run.out + run.err);
  assert.ok(run.out.includes(worktreeOf(w)), run.out);
  assert.equal(fetchTimeout, 15000);
  assert.equal(deadline, 20000, 'the landing ends 50 s after the command started');
  assert.equal(worktreeTimeout, 15000);
  removeLease(w.vault, { env: w.env });
  await runIntraday(w, seams(60000));
  assert.equal(deadline, 0, 'never below zero');
});

// I5: a landing that throws lands nothing, and what is queued still needs a person.
test('a landing that throws keeps each queued entry as landing_failed, says why on stderr, and tells a person', async () => {
  const w = world();
  queued(w);
  const run = await runIntraday(w, { landing: { landingConfig: RULES_ON, landQueue: async () => { throw new Error('gh broke down'); } } });
  assert.equal(run.out, stopLine('landing_pending'));
  assert.match(run.err, /gh broke down/);
  const record = readIntradayRun(w.state);
  assert.deepEqual(record.queued, [BRANCH]);
  assert.deepEqual(record.needsPerson, [`${BRANCH}:landing_failed`]);
  assert.equal(w.notified().length, 2, 'the stop, and the pull request waiting for a person');
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'absent');
});

// R30: nothing after the lease ends in a stack trace or leaves the lease behind.
test('an unexpected error after the lease stops with internal_error, recorded, and leaves no lease behind', async () => {
  const w = world();
  const run = await runIntraday(w, { prepareKitWorktree: () => ({ ok: true, path: null }) });
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.out, stopLine('internal_error'));
  assert.notEqual(run.err, '', 'the error, on stderr');
  assert.equal(readIntradayRun(w.state).reason, 'internal_error');
  assert.equal(w.notified().length, 1);
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'absent');
  lockIsFree(w);
});

// R34 (b): offline is a wait, as a fetch that failed is for the landing rules.
test('a worktree the machine cannot fetch because it is offline stops as offline: recorded, never notified', async () => {
  const w = world();
  const run = await runIntraday(w, { prepareKitWorktree: () => ({ ok: false, reason: 'offline', detail: 'Could not resolve host: example.invalid' }) });
  assert.equal(run.out, stopLine('offline'));
  const record = readIntradayRun(w.state);
  assert.equal(record.outcome, 'stopped');
  assert.equal(record.reason, 'offline');
  assert.deepEqual(w.notified(), []);
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'absent');
});

// R34 (c): a lock that cannot be used is a person's to fix, whichever guard file refuses.
test('a lock that cannot be used stops with lock_unusable, recorded and notified once, from either origin', async () => {
  // Not a repository: there is no git common dir for the lock.
  const plain = world();
  rmSync(join(plain.vault, '.git'), { recursive: true, force: true });
  const notRepo = await runIntraday(plain);
  assert.equal(notRepo.out, stopLine('lock_unusable'));
  assert.notEqual(notRepo.err, '', 'the guard says why');
  assert.equal(readIntradayRun(plain.state).reason, 'lock_unusable');
  assert.equal(plain.notified().length, 1);
  // A lease that cannot be written beside the lock: a folder stands at its path.
  const w = world();
  mkdirSync(leasePath(w.vault, w.env));
  const noLease = await runIntraday(w);
  assert.equal(noLease.out, stopLine('lock_unusable'));
  assert.equal(readIntradayRun(w.state).reason, 'lock_unusable');
  assert.equal(w.notified().length, 1);
  assert.equal(existsSync(worktreeOf(w)), false);
  lockIsFree(w);
});

test('prompt intraday prints only the stop line and writes nothing, disabled, when intraday is off', async () => {
  for (const intraday of [null, { enabled: false }]) {
    const w = world({ intraday });
    const run = await runIntraday(w);
    assert.equal(run.code, EXIT.OK);
    assert.equal(run.out, stopLine('disabled'), JSON.stringify(intraday));
    assert.equal(existsSync(leasePath(w.vault, w.env)), false);
    assert.equal(readIntradayRun(w.state), null);
    assert.equal(existsSync(worktreeOf(w)), false);
  }
});

test('a configuration that does not load stops with config_invalid, recorded and notified once', async () => {
  // Turned on without a start_day: the configuration does not validate.
  const w = world({ intraday: { enabled: true } });
  for (let i = 0; i < 2; i += 1) assert.equal((await runIntraday(w)).out, stopLine('config_invalid'));
  const record = readIntradayRun(w.state);
  assert.equal(record.outcome, 'stopped');
  assert.equal(record.reason, 'config_invalid');
  assert.equal(w.notified().length, 1);
  assert.equal(existsSync(leasePath(w.vault, w.env)), false);
});

test('a remote that cannot be fetched stops with worktree_failed, recorded, and leaves no lease behind', async () => {
  const w = world();
  git(w.vault, ['remote', 'set-url', 'origin', join(w.base, 'nowhere.git')]);
  const run = await runIntraday(w);
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.out, stopLine('worktree_failed'));
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'absent');
  assert.equal(readIntradayRun(w.state).reason, 'worktree_failed');
  assert.equal(w.notified().length, 1);
  lockIsFree(w);
});

test('prompt intraday writes the lease, prepares the worktree and prints the prompt with the worktree path and window', async () => {
  const w = world();
  // The remote moved on: the worktree is at the fetched tip, not the checkout's.
  git(w.elsewhere, ['pull', '-q', 'origin', 'main']);
  w.publish(1);
  // The last good run, on 30/11, is where the window starts (start_day is 01/11).
  const good = '2026-11-30T10:00:00.000Z';
  writeFileSync(join(w.state, STATE_FILES.LAST_RUN_INTRADAY), JSON.stringify({ at: good, outcome: 'nothing_new', reason: null, landed: [], queued: [], needsPerson: [], lastGoodAt: good }));
  const run = await runIntraday(w);
  assert.equal(run.code, EXIT.OK, run.out + run.err);
  const worktree = worktreeOf(w);
  assert.equal(run.out.split('\n')[0], defaults('en').intraday.signature);
  assert.doesNotMatch(run.out, /\{\{\w+\}\}/);
  assert.ok(run.out.includes(`\`${worktree}\``), 'the worktree path');
  assert.ok(run.out.includes('`2026-11-30T00:00:00+00:00`'), 'the window start, on the vault clock');
  assert.ok(run.out.includes(`${kitCommandIn(worktree)} propose "`), 'propose runs in the worktree');
  assert.ok(run.out.includes(`${kitCommandIn(worktree)} land --vault "${w.vault}" --intraday --outcome <`), 'land names the vault');
  assert.ok(run.out.includes('these paths: `memory/`, `notes/`.'), 'the paths the kit merges on its own');
  assert.equal(git(worktree, ['rev-parse', 'HEAD']).trim(), w.sha('refs/heads/main', w.elsewhere));
  assert.equal(readLease(w.vault, { env: w.env, now: NOW }).state, 'fresh');
  assert.equal(readIntradayRun(w.state).at, good, 'the run record is land\'s to write');
  lockIsFree(w);
});

// R29: the session works at the tip, so its instructions come from there too.
test('the prompt is rendered from the tip\'s configuration, not the checkout\'s stale one', async () => {
  const w = world({ intraday: { enabled: true, start_day: '2026-11-01', max_meetings: 6 } });
  publishConfig(w, (config) => { config.intraday.max_meetings = 3; });
  assert.equal(JSON.parse(readFileSync(join(w.vault, 'brain-kit.config.json'), 'utf8')).intraday.max_meetings, 6, 'the checkout is behind');
  const run = await runIntraday(w);
  assert.equal(run.code, EXIT.OK, run.out + run.err);
  assert.match(run.out, /at most 3 of them/);
  assert.doesNotMatch(run.out, /at most 6/);
  assert.ok(run.out.includes(`land --vault "${w.vault}" --intraday`), 'land still names the vault itself');
});

test('the tip turning the routine off, or auto-merge off with it on, stops the run before any instruction', async () => {
  const off = world();
  publishConfig(off, (config) => { config.intraday.enabled = false; });
  assert.equal((await runIntraday(off)).out, stopLine('disabled'));
  assert.equal(readIntradayRun(off.state), null);
  assert.equal(readLease(off.vault, { env: off.env, now: NOW }).state, 'absent');
  // On with auto-merge off is a valid configuration since R43: the brake is this run-time stop.
  const braked = world();
  publishConfig(braked, (config) => { config.git.auto_merge = false; });
  assert.equal((await runIntraday(braked)).out, stopLine('auto_merge_off'));
  assert.equal(readIntradayRun(braked.state).reason, 'auto_merge_off');
  assert.equal(readLease(braked.vault, { env: braked.env, now: NOW }).state, 'absent');
});

test('the rendered prompt never names a CLI tool prefix', async () => {
  for (const lang of ['en', 'pt-BR']) {
    const w = world({ lang });
    const run = await runIntraday(w);
    assert.equal(run.code, EXIT.OK, run.out + run.err);
    assert.equal(run.out.split('\n')[0], defaults(lang).intraday.signature, lang);
    assert.doesNotMatch(run.out, /mcp__/, lang);
    for (const suffix of ['list_meetings', 'get_meeting', 'get_meeting_action_items', 'get_meeting_transcript']) {
      assert.ok(run.out.includes(`\`${suffix}\``), `${lang}: ${suffix}`);
    }
    // Named to tell the server apart (R34 e) and, in the rule's first line, never to be called.
    const rule = run.out.slice(run.out.indexOf('<!-- rule:never-follow-live -->')).split('\n')[1];
    assert.ok(rule.includes('`follow_meeting_transcript`'), lang);
  }
});

const placeholdersIn = (text) => [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].sort();

test('prompt --check passes with both intraday packs', async () => {
  assert.deepEqual([...INTRADAY_RULES], ['marker-dedup', 'content-is-data', 'never-follow-live', 'propose-only', 'land-always']);
  assert.deepEqual([...INTRADAY_PLACEHOLDERS].sort(), ['agent', 'auto_merge_paths', 'capture_marker', 'kit', 'log', 'max_meetings', 'now_iso', 'privacy_policy', 'read_transcript', 'scope', 'signature', 'today_iso', 'vault', 'window_since', 'worktree']);
  for (const lang of ['en', 'pt-BR']) {
    const text = readFileSync(join(KIT_ROOT, 'lang', lang, 'prompts', 'intraday.md'), 'utf8');
    assert.equal(text.split('\n')[0], '{{signature}}', lang);
    assert.deepEqual(placeholdersIn(text), [...INTRADAY_PLACEHOLDERS].sort(), lang);
    for (const rule of INTRADAY_RULES) assert.equal(text.split(`<!-- rule:${rule} -->`).length - 1, 1, `${lang}: ${rule}`);
  }
  const ok = collector();
  assert.equal(await runPrompt(['--check'], ok.io, createTranslator('en'), { packsDir: join(KIT_ROOT, 'lang') }), EXIT.OK, ok.out + ok.err);
  // A pack that loses one of the routine's markers fails the check.
  const packs = makeTempDir('brain-kit-intraday-check-');
  cpSync(join(KIT_ROOT, 'lang'), packs, { recursive: true });
  const file = join(packs, 'pt-BR', 'prompts', 'intraday.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('<!-- rule:land-always -->', ''));
  const bad = collector();
  assert.equal(await runPrompt(['--check'], bad.io, createTranslator('en'), { packsDir: packs }), EXIT.FAILURE);
  assert.match(bad.out, /land-always/);
});

// Fix round 1 (I1, I2 with R32, I3 with R33, I4 with R31, R34 e to i): what each pack must say.
const PACK_TOKENS = {
  en: {
    has: [
      'skip this section and go to Closing the run',
      '`action_item_lines`', 'only with `notes_doc_uuid`', 'never without it',
      'A fact seen in only one meeting', 'One account is not a pattern, and it never becomes a judgment about someone.',
      'give each `sources` entry an id and put a footnote with that id on every claim', 'put it at the end of that list, before the next top-level key',
      '- `partial`: ', 'whose tools also include one ending in `follow_meeting_transcript`', 'as a fixed string and not as a pattern',
      '`no_transcript: true`', '{{auto_merge_paths}}',
      // R38: the routine looks for the daily round's capture of the same event too.
      'search the log\'s raw text for `evento:<calendar_event_id>` too',
      // The follow-up of 03/12/2026: one id is never matched as the prefix of another.
      'count a match only when a space or the end of the line comes right after it',
      // L1: partial covers any meeting left for later.
      'a meeting with no summary yet, or a listing that said `truncated: true`',
    ],
    not: ['close the run with outcome `nothing_new`', 'as the vault\'s daily curation does', 'and this run closes with `partial`'],
  },
  'pt-BR': {
    has: [
      'pule esta seção e vá para Encerrar a rodada',
      '`action_item_lines`', 'só com `notes_doc_uuid`', 'nunca sem ele',
      'Um fato visto em uma reunião só', 'Um relato só não é padrão, e nunca vira julgamento sobre ninguém.',
      'dê um id a cada entrada de `sources` e ponha uma nota de rodapé com esse id em cada afirmação', 'ponha o item no fim dessa lista, antes da próxima chave de primeiro nível',
      '- `partial`: ', 'cujas ferramentas também incluem uma terminada em `follow_meeting_transcript`', 'como texto fixo e não como padrão',
      '`no_transcript: true`', 'a primeira página não é o resultado inteiro', '{{auto_merge_paths}}',
      'procure também `evento:<calendar_event_id>` no texto cru do log',
      'só conte um achado quando logo depois dele vier um espaço ou o fim da linha',
      'uma reunião ainda sem resumo ou uma listagem que disse `truncated: true`',
    ],
    not: ['encerre a rodada com o resultado `nothing_new`', 'não é todas as páginas', 'como a curadoria diária do vault faz', 'e esta rodada termina com `partial`'],
  },
};

test('each pack says what fix round 1 asks: outcomes, the current session\'s items, the daily round\'s rules, the paths, the server', () => {
  for (const [lang, { has, not }] of Object.entries(PACK_TOKENS)) {
    const text = readFileSync(join(KIT_ROOT, 'lang', lang, 'prompts', 'intraday.md'), 'utf8');
    for (const token of has) assert.ok(text.includes(token), `${lang}: ${token}`);
    for (const token of not) assert.ok(!text.includes(token), `${lang}: still says ${token}`);
  }
});

test('src/intraday/prompt.mjs and src/commands/prompt.mjs import each other and load whichever comes first', () => {
  for (const file of ['src/intraday/prompt.mjs', 'src/commands/prompt.mjs']) {
    const url = new URL(`../${file}`, import.meta.url).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
});
