// The daily round and the landing queue (spec part C), and the meeting
// routine's lease (spec part B): the round lands what is queued before it
// syncs, never starts its model while the queue still holds anything, lands
// again after its model, and waits with the lock released while a routine's
// lease is fresh. A queue is notified only for what a person must act on,
// once (ruling R19), and --check neither waits nor lands (ruling R18). Run in
// this process, against test/helpers/curate-world.mjs with `autoMerge` (a
// fake gh scripted per branch, the bare remote on this machine), so a test
// can hand the round its waits and watch its steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCurate } from '../src/commands/curate.mjs';
import { acquireLock } from '../src/guards/lock.mjs';
import { LEASE_TTL_MS, leasePath, readLease, removeLease, writeLease } from '../src/intraday/lease.mjs';
import { enqueue, notifiedPath, queuePath, readLanded, readQueue } from '../src/landing/queue.mjs';
import { runLand } from '../src/commands/land.mjs';
import { createTranslator } from '../src/lang.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { green } from './helpers/fake-gh-land.mjs';
import { git } from './helpers/git-repo.mjs';
import { FAKE, makeCurateWorld, note } from './helpers/curate-world.mjs';

const t = createTranslator('en');
const MERGE = { status: 0, stderr: '' };
const merged = (commit) => green(commit, { state: 'MERGED', mergeable: 'UNKNOWN' });
const red = (commit) => green(commit, { statusCheckRollup: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'FAILURE' }] });

// `steps` is every step the round reached, in order (the landing step
// fetches too, so FETCH_HEAD no longer tells whether sync ran).
async function curateInProcess(w, deps = {}, args = []) {
  assert.equal(w.machine.claude_bin, FAKE, 'this test must run the fake claude, never the real one');
  const out = [];
  const err = [];
  const steps = [];
  const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } };
  const onStep = (step) => { steps.push(step); deps.onStep?.(step); };
  const status = await runCurate(args, io, t, { env: w.env, cwd: w.vault, networkIntervalMs: 10, ...deps, onStep });
  return { status, stdout: out.join(''), stderr: err.join(''), steps };
}

const ghVerb = (w, verb) => w.ghCalls().filter((call) => call.args[0] === 'pr' && call.args[1] === verb);
// The landing step's own views: the only ones asking for the checks.
const landViews = (w) => ghVerb(w, 'view').filter((call) => call.args.join(' ').includes('statusCheckRollup'));
const modelRan = (w) => existsSync(w.files.stdinFile);
const queued = (w) => readQueue(w.vault, w.env);
// The default branch moves on without the vault: a configuration edit
// published from the other clone, which the vault has not fetched.
function publishConfig(w, edit) {
  git(w.elsewhere, ['pull', '-q', 'origin', 'main']);
  const file = join(w.elsewhere, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  edit(config);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  git(w.elsewhere, ['commit', '-q', '-am', 'configuration changed on the default branch']);
  git(w.elsewhere, ['push', '-q', 'origin', 'main']);
}
// The round's own signal handler, as a forwarded signal reaches it. SIGALRM,
// because nothing else in a test process listens to it: node:test's children
// write a diagnostic report, environment included, on SIGUSR2.
const signalRound = () => process.emit('SIGALRM', 'SIGALRM');
// A landing that gives up on a wait at once, so a slow CI costs no time.
const NO_WAIT = { landingDeps: { now: () => 0, sleep: async () => {}, maxWaitMs: 0 } };
const slow = (commit) => green(commit, { statusCheckRollup: [{ __typename: 'CheckRun', name: 'validate', status: 'IN_PROGRESS', conclusion: '' }] });
// A round that writes one note and proposes it, and the step hook that
// scripts gh for the pull request it opened, once its model is done.
const proposing = (w) => w.scenario({ actions: [{ write: { path: 'notes/meeting.md', content: note('Meeting') } }, w.proposeAction('notes/meeting.md')] });
const answerOwn = (w, views) => (step) => {
  if (step === 'land') for (const entry of queued(w).entries) w.landSpec({ [entry.branch]: { views: views(entry.commit), merge: MERGE } });
};

test('a queued green pull request is merged before sync and the round syncs onto it', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/queued', { 'notes/landed.md': note('Landed') });
  // The merge happens on the server: the remote's main moves to the queued commit.
  w.landSpec({ 'bot/queued': { views: [green(commit), merged(commit)], merge: { ...MERGE, run: ['git', '--git-dir', w.remote, 'update-ref', 'refs/heads/main', commit] } } });
  const steps = [];
  const r = await curateInProcess(w, { onStep: (step) => steps.push(step) });
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(steps.indexOf('landing') < steps.indexOf('sync'), steps.join(', '));
  assert.deepEqual(ghVerb(w, 'merge').map((call) => call.args.slice(0, 4)), [['pr', 'merge', '7', '--merge']]);
  assert.equal(existsSync(join(w.vault, 'notes/landed.md')), true, 'the round synced onto the merge, through the insteadOf rule');
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), commit);
  assert.equal(queued(w).entries.length, 0);
  // Nothing queued after the model: no closing pass, nothing fetched (ruling R20b).
  assert.deepEqual(w.lastRun().landing, { start: { landed: [7], kept: [], dropped: [], problem: null }, end: null });
  assert.equal(readLanded(w.vault, { env: w.env }).records[0].branch, 'bot/queued');
  assert.ok(modelRan(w));
});

test('a queue still holding a pull request stops the round before the model, exit 75 landing_pending', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/red');
  w.landSpec({ 'bot/red': { views: [red(commit)], merge: MERGE } });
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'landing_pending');
  assert.match(last.reason, /bot\/red \(checks_failed\)/);
  assert.deepEqual(last.landing.start.kept, [{ branch: 'bot/red', reason: 'checks_failed' }]);
  assert.equal(modelRan(w), false, 'no model');
  assert.equal(r.steps.includes('sync'), false, 'no sync');
  assert.equal(ghVerb(w, 'merge').length, 0);
  assert.equal(w.watermark(), null);
  assert.equal(queued(w).entries.length, 1);
  assert.deepEqual(w.notifications().map((call) => call.at(-1)), [last.reason]);
  assert.deepEqual(w.roundFiles(), [], 'the lock is released');
});

test('the same landing_pending twice in a row notifies once', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/red');
  w.landSpec({ 'bot/red': { views: [red(commit)], merge: MERGE } });
  assert.equal((await curateInProcess(w)).status, EXIT.TEMPFAIL);
  assert.equal((await curateInProcess(w)).status, EXIT.TEMPFAIL);
  assert.equal(w.lastRun().reasonCode, 'landing_pending');
  assert.equal(w.notifications().length, 1, 'said once');
  // The same branch held for another reason is a new condition.
  w.landSpec({ 'bot/red': { views: [green(commit, { mergeable: 'CONFLICTING' })], merge: MERGE } });
  assert.equal((await curateInProcess(w)).status, EXIT.TEMPFAIL);
  assert.equal(w.notifications().length, 2);
  assert.match(w.notifications()[1].at(-1), /bot\/red \(conflicting\)/);
});

test('the round\'s own pull request is landed at the end when green', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  proposing(w);
  const steps = [];
  // GitHub, once CI passed on the pull request the round just opened.
  const answer = answerOwn(w, (c) => [green(c), merged(c)]);
  const r = await curateInProcess(w, { onStep: (step) => { steps.push(step); answer(step); } });
  assert.equal(r.status, EXIT.OK, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'proposed');
  assert.ok(steps.indexOf('cleanup') < steps.indexOf('land') && steps.indexOf('land') < steps.indexOf('watermark'), steps.join(', '));
  assert.deepEqual(last.landing.end, { landed: [7], kept: [], dropped: [], problem: null });
  assert.equal(queued(w).entries.length, 0);
  assert.deepEqual(readLanded(w.vault, { env: w.env }).records.map((rec) => rec.branch), [last.proposed.branch]);
  assert.equal(ghVerb(w, 'create').length, 1, 'propose opened it with the land script in place');
  assert.deepEqual(w.notifications(), []);
});

test('the round\'s own pull request still waiting for its checks at the end is not notified, and leaves the exit alone', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  proposing(w);
  const r = await curateInProcess(w, { ...NO_WAIT, onStep: answerOwn(w, (c) => [green(c, { statusCheckRollup: [] })]) });
  assert.equal(r.status, EXIT.OK, r.stderr);
  const last = w.lastRun();
  assert.deepEqual(last.landing.end.kept, [{ branch: last.proposed.branch, reason: 'checks_missing' }]);
  assert.deepEqual(w.notifications(), [], 'the next run retries a wait');
  assert.deepEqual(w.watermark(), { transcripts: last.window.days.at(-1) }, 'the mark still moves');
});

test('the round\'s own pull request red at the end is one notice, and the next round it stops is not notified again', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  proposing(w);
  const r = await curateInProcess(w, { onStep: answerOwn(w, (c) => [red(c)]) });
  assert.equal(r.status, EXIT.OK, r.stderr);
  const { branch } = w.lastRun().proposed;
  assert.deepEqual(w.notifications().map((call) => call.at(-1)), [t('curate.notice_landing_kept', { branch, reason: 'checks_failed' })]);
  const next = await curateInProcess(w);
  assert.equal(next.status, EXIT.TEMPFAIL, next.stderr);
  assert.equal(w.lastRun().reasonCode, 'landing_pending');
  assert.equal(w.notifications().length, 1, 'said at the end of the last round already');
});

test('a queue held by a pull request with slow CI stops the round unsaid; once red, it is said once', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/slow');
  w.landSpec({ 'bot/slow': { views: [slow(commit)], merge: MERGE } });
  const r = await curateInProcess(w, NO_WAIT);
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  assert.equal(w.lastRun().reasonCode, 'landing_pending');
  assert.match(w.lastRun().reason, /bot\/slow \(checks_pending\)/);
  assert.equal(modelRan(w), false, 'fail-closed all the same');
  assert.deepEqual(w.notifications(), [], 'the next run retries a wait');
  w.landSpec({ 'bot/slow': { views: [red(commit)], merge: MERGE } });
  for (let i = 0; i < 2; i += 1) assert.equal((await curateInProcess(w, NO_WAIT)).status, EXIT.TEMPFAIL);
  assert.match(w.lastRun().reason, /bot\/slow \(checks_failed\)/);
  assert.deepEqual(w.notifications().map((call) => call.at(-1)), [w.lastRun().reason]);
});

test('--check neither waits for a fresh lease nor lands: it says what the lease and the queue are', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/green');
  w.landSpec({ 'bot/green': { views: [green(commit), merged(commit)], merge: MERGE } });
  writeLease(w.vault, { env: w.env });
  const started = Date.now();
  const r = await curateInProcess(w, { leasePollMs: 60000 }, ['--check']);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(Date.now() - started < 30000, 'it did not wait');
  assert.deepEqual(w.ghCalls(), [], 'no landing view, no merge');
  assert.deepEqual(queued(w).entries.map((e) => e.branch), ['bot/green'], 'the queue is as it was');
  assert.equal(readLease(w.vault, { env: w.env }).state, 'fresh', 'the lease is as it was');
  assert.match(r.stdout, /Meeting routine lease: fresh/);
  assert.match(r.stdout, /Landing queue: ok, 1 queued \(bot\/green\)/);
  assert.doesNotMatch(w.logText(), /lease_wait/);
});

test('a fresh lease makes the round wait with the lock released, then run', async () => {
  const w = makeCurateWorld();
  assert.equal(writeLease(w.vault, { env: w.env }).ok, true);
  let lockFree = null;
  let endedAt = null;
  // The routine's own session: it takes the lock for its propose and land, then ends its lease.
  const routine = setTimeout(() => {
    try {
      acquireLock(w.vault, { command: 'land', env: w.env }).release();
      lockFree = true;
    } catch {
      lockFree = false;
    }
    removeLease(w.vault, { env: w.env });
    endedAt = Date.now();
  }, 200);
  const steps = [];
  const r = await curateInProcess(w, { leasePollMs: 20, onStep: (step) => steps.push(step) });
  clearTimeout(routine);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(lockFree, true, 'the lock was free while the round waited');
  assert.notEqual(endedAt, null, 'the round waited for the routine');
  assert.ok(statSync(w.files.stdinFile).mtimeMs >= endedAt, 'the model started after the lease ended');
  assert.deepEqual(steps.slice(0, 4), ['machine', 'lock', 'lease', 'network']);
  assert.match(w.logText(), /lease_wait/);
  assert.deepEqual(w.roundFiles(), []);
});

test('a lease a crashed session left behind holds the round only until it expires, not a poll longer', async () => {
  const w = makeCurateWorld();
  writeLease(w.vault, { env: w.env, ttlMs: 400 });
  const started = Date.now();
  const r = await curateInProcess(w, { leasePollMs: 60000 });
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(Date.now() - started < 30000, 'the round woke at the expiry, not after the 60 s poll');
  assert.match(w.logText(), /lease_wait/);
  assert.ok(modelRan(w));
});

test('a stale lease does not delay the round', async () => {
  for (const write of [
    (w) => writeLease(w.vault, { env: w.env, now: new Date(Date.now() - LEASE_TTL_MS - 60000) }),
    (w) => writeFileSync(leasePath(w.vault, w.env), 'not a lease\n'),
  ]) {
    const w = makeCurateWorld();
    write(w);
    const started = Date.now();
    const r = await curateInProcess(w, { leasePollMs: 60000 });
    assert.equal(r.status, EXIT.OK, r.stderr);
    assert.ok(Date.now() - started < 30000);
    assert.doesNotMatch(w.logText(), /lease_wait/);
    assert.ok(modelRan(w));
  }
});

test('a lease still fresh when the wait ends postpones the round, exit 75 lease_held, before the network', async () => {
  const w = makeCurateWorld();
  writeLease(w.vault, { env: w.env });
  const r = await curateInProcess(w, { leasePollMs: 20, leaseTtlMs: 150 });
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  assert.equal(w.lastRun().reasonCode, 'lease_held');
  assert.equal(existsSync(w.networkMarker), false);
  assert.equal(modelRan(w), false);
  assert.deepEqual(w.roundFiles(), [], 'the lock is released');
  assert.equal(w.notifications().length, 1);
});

test('a lock another command keeps through the whole wait postpones the round, exit 75 lock_held', async () => {
  const w = makeCurateWorld();
  writeLease(w.vault, { env: w.env });
  let held = null;
  const routine = setTimeout(() => {
    held = acquireLock(w.vault, { command: 'land', env: w.env });
    removeLease(w.vault, { env: w.env });
  }, 50);
  const r = await curateInProcess(w, { leasePollMs: 20, leaseTtlMs: 300 });
  clearTimeout(routine);
  held?.release();
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  assert.notEqual(held, null);
  assert.equal(w.lastRun().reasonCode, 'lock_held');
  assert.equal(modelRan(w), false);
});

test('with auto_merge off no gh pr view is called', async () => {
  const w = makeCurateWorld({ autoMerge: true, config: (c) => { c.git.auto_merge = false; } });
  const commit = w.queuePr('bot/red');
  w.landSpec({ 'bot/red': { views: [red(commit)], merge: MERGE } });
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.deepEqual(w.ghCalls(), []);
  assert.deepEqual(w.lastRun().landing, { start: null, end: null });
  assert.ok(modelRan(w), 'a queue means nothing to a vault that does not land');
});

test('an unreadable queue stops the round with landing_pending', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  writeFileSync(queuePath(w.vault, w.env), '{ not json');
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'landing_pending');
  assert.match(last.reason, /queue_unreadable/);
  assert.equal(last.landing.start.problem, 'queue_unreadable');
  assert.equal(modelRan(w), false);
  assert.equal(r.steps.includes('sync'), false);
  assert.deepEqual(w.ghCalls(), []);
  assert.deepEqual(w.notifications().map((call) => call.at(-1)), [last.reason], 'a person must act on it');
});

// Ruling R20: the landing rules come from the default branch's fetched tip, never from the checkout.
// Ruling R20b: fetched only when the queue holds something.

test('the landing step fetches the tip for its rules only when the queue holds something', async () => {
  let fetchedBeforeSync = null;
  const probe = (w) => (step) => { if (step === 'sync') fetchedBeforeSync = existsSync(join(w.vault, '.git', 'FETCH_HEAD')); };
  const empty = makeCurateWorld({ autoMerge: true });
  let r = await curateInProcess(empty, { onStep: probe(empty) });
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(fetchedBeforeSync, false, 'nothing queued: nothing fetched before sync');
  assert.doesNotMatch(empty.logText(), /landing_skipped|land_skipped/);
  const full = makeCurateWorld({ autoMerge: true });
  const commit = full.queuePr('bot/queued');
  full.landSpec({ 'bot/queued': { views: [green(commit), merged(commit)], merge: MERGE } });
  r = await curateInProcess(full, { onStep: probe(full) });
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(fetchedBeforeSync, true, 'a queued pull request: the landing step fetched the tip');
  assert.deepEqual(full.lastRun().landing.start.landed, [7]);
});

test('auto-merge turned on at the tip lands the queue though the checkout still has it off', async () => {
  const w = makeCurateWorld({ autoMerge: true, config: (c) => { c.git.auto_merge = false; } });
  publishConfig(w, (c) => { c.git.auto_merge = true; });
  const commit = w.queuePr('bot/queued');
  w.landSpec({ 'bot/queued': { views: [green(commit), merged(commit)], merge: MERGE } });
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(ghVerb(w, 'merge').length, 1);
  assert.deepEqual(w.lastRun().landing.start.landed, [7]);
  assert.equal(queued(w).entries.length, 0);
  assert.ok(modelRan(w));
});

test('auto-merge turned off at the tip merges nothing though the checkout still has it on', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  publishConfig(w, (c) => { c.git.auto_merge = false; });
  const commit = w.queuePr('bot/queued');
  w.landSpec({ 'bot/queued': { views: [green(commit), merged(commit)], merge: MERGE } });
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.deepEqual(w.ghCalls(), [], 'no landing view, no merge');
  assert.equal(queued(w).entries.length, 1);
  assert.deepEqual(w.lastRun().landing, { start: null, end: null });
  assert.match(w.logText(), /landing_skipped/);
  assert.ok(modelRan(w));
});

test('a configuration the tip cannot give merges nothing, and a queue holding anything stops the round before the model', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  publishConfig(w, (c) => { c.git.auto_merge = 'yes'; });
  const commit = w.queuePr('bot/queued');
  w.landSpec({ 'bot/queued': { views: [green(commit), merged(commit)], merge: MERGE } });
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'landing_pending');
  assert.match(last.reason, /bot\/queued \(config_invalid\)/);
  assert.deepEqual(w.ghCalls(), []);
  assert.equal(modelRan(w), false);
  assert.equal(r.steps.includes('sync'), false);
  assert.equal(w.notifications().length, 1);
});

test('auto-merge turned on between the landing step and sync still stops the round on its queue', async () => {
  const w = makeCurateWorld({ autoMerge: true, config: (c) => { c.git.auto_merge = false; } });
  w.queuePr('bot/queued');
  const r = await curateInProcess(w, { onStep: (step) => { if (step === 'sync') publishConfig(w, (c) => { c.git.auto_merge = true; }); } });
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'landing_pending');
  assert.match(w.logText(), /landing_skipped.*auto_merge_off/, 'the landing step found auto-merge off');
  assert.deepEqual(last.landing.start, { landed: [], kept: [], dropped: [], problem: null });
  assert.match(last.reason, /bot\/queued/);
  assert.equal(modelRan(w), false);
  assert.deepEqual(w.ghCalls(), []);
  assert.deepEqual(w.notifications(), [], 'the next round lands it: nothing for a person to do');
});

// Ruling R21: a signal ends a landing's wait, and the closing landing never starts after one.

test('a signal during the starting landing\'s wait for checks exits as interrupted, promptly', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/slow');
  w.landSpec({ 'bot/slow': { views: [slow(commit)], merge: MERGE } });
  // The signal comes once the landing has asked gh and is waiting on the checks.
  const watch = setInterval(() => { if (landViews(w).length > 0) { clearInterval(watch); signalRound(); } }, 10);
  const started = Date.now();
  const r = await curateInProcess(w, { landingDeps: { pollMs: 50, maxWaitMs: 20000 } });
  clearInterval(watch);
  assert.equal(r.status, EXIT.FAILURE, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'interrupted');
  assert.equal(last.landing.start.problem, 'landing_failed');
  assert.ok(Date.now() - started < 10000, 'the signal ended the wait');
  assert.equal(modelRan(w), false);
  assert.equal(queued(w).entries.length, 1);
});

test('a signal after the model\'s propose skips the closing landing and exits promptly', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  proposing(w);
  const answer = answerOwn(w, (c) => [slow(c)]);
  const started = Date.now();
  const r = await curateInProcess(w, {
    landingDeps: { pollMs: 50, maxWaitMs: 20000 },
    onStep: (step) => {
      if (step === 'evidence') signalRound();
      answer(step);
    },
  });
  assert.equal(r.status, EXIT.FAILURE, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'interrupted');
  assert.equal(last.landing.end, null, 'no landing after the signal');
  assert.deepEqual(landViews(w), []);
  assert.ok(Date.now() - started < 10000);
  assert.equal(queued(w).entries.length, 1, 'the next run lands it');
});

// Ruling R23: the closing landing reads its rules inside the same never-throw boundary as its pass.

test('a git failure reading the closing landing\'s rules leaves the finished round\'s exit alone', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  proposing(w);
  // A git that fails `rev-parse --show-prefix` once the model is done, where
  // defaultBranch throws rather than answer.
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: w.env }).stdout.trim();
  const wrap = join(w.base, 'gitwrap');
  const broken = join(w.base, 'git-broken');
  mkdirSync(wrap);
  writeFileSync(join(wrap, 'git'), `#!/bin/sh\nif [ -e '${broken}' ] && [ "$1" = rev-parse ] && [ "$2" = --show-prefix ]; then echo 'fatal: forced' >&2; exit 128; fi\nexec '${realGit}' "$@"\n`);
  chmodSync(join(wrap, 'git'), 0o755);
  const r = await curateInProcess(w, {
    env: { ...w.env, PATH: `${wrap}:${w.env.PATH}` },
    onStep: (step) => { if (step === 'land') writeFileSync(broken, ''); },
  });
  assert.equal(r.status, EXIT.OK, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'proposed');
  assert.equal(last.landing.end, null);
  assert.match(w.logText(), /land_skipped.*landing_failed/);
  assert.deepEqual(w.watermark(), { transcripts: last.window.days.at(-1) }, 'the mark still moves');
  assert.equal(queued(w).entries.length, 1, 'the next run lands it');
});

// Ruling R42: one notice rule for the queue in both routines, recorded once in the git common dir.

const landIntraday = (w) => runLand(['--vault', w.vault, '--intraday', '--outcome', 'captured'], { stdout: { write: () => {} }, stderr: { write: () => {} } }, t, { env: w.env, cwd: w.vault });

test('a red pull request the daily round said is not said again by the meeting routine', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/red');
  w.landSpec({ 'bot/red': { views: [red(commit)], merge: MERGE } });
  assert.equal((await curateInProcess(w)).status, EXIT.TEMPFAIL);
  assert.equal(w.notifications().length, 1);
  assert.equal(await landIntraday(w), EXIT.DEGRADED);
  assert.equal(w.notifications().length, 1, 'the routine met the same condition: said already');
});

test('a red pull request the meeting routine said is not said again by the daily round', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/red');
  w.landSpec({ 'bot/red': { views: [red(commit)], merge: MERGE } });
  assert.equal(await landIntraday(w), EXIT.DEGRADED);
  assert.deepEqual(w.notifications().map((call) => call.at(-1)), [t('intraday.notify_kept', { branches: 'bot/red (checks_failed)' })]);
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  assert.equal(w.lastRun().reasonCode, 'landing_pending');
  assert.equal(w.notifications().length, 1, 'the round met the same condition: said already');
});

// The follow-up of 03/12/2026: the two hours are the wait's own, from the first run that met it.
test('a wait is said once the same wait has been seen for two hours, never by its queue entry\'s age, and once only', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  const commit = w.queuePr('bot/slow');
  // Queued three hours ago: that alone says nothing.
  assert.equal(enqueue(w.vault, { branch: 'bot/slow', commit, at: new Date(Date.now() - 3 * 3600000).toISOString(), opened: true }, { env: w.env }).ok, true);
  w.landSpec({ 'bot/slow': { views: [slow(commit)], merge: MERGE } });
  assert.equal((await curateInProcess(w, NO_WAIT)).status, EXIT.TEMPFAIL);
  assert.deepEqual(w.notifications(), [], 'first seen by this round');
  // The same wait, first seen three hours ago.
  const record = JSON.parse(readFileSync(notifiedPath(w.vault, w.env), 'utf8'));
  assert.ok('bot/slow:checks_pending' in record.seen, JSON.stringify(record));
  record.seen['bot/slow:checks_pending'] = new Date(Date.now() - 3 * 3600000).toISOString();
  writeFileSync(notifiedPath(w.vault, w.env), JSON.stringify(record));
  for (let i = 0; i < 2; i += 1) assert.equal((await curateInProcess(w, NO_WAIT)).status, EXIT.TEMPFAIL);
  assert.match(w.lastRun().reason, /bot\/slow \(checks_pending\)/);
  assert.deepEqual(w.notifications().map((call) => call.at(-1)), [w.lastRun().reason]);
});

test('a default branch the round cannot fetch holds the queue as a wait: unsaid at first', async () => {
  const w = makeCurateWorld({ autoMerge: true });
  w.queuePr('bot/queued');
  git(w.vault, ['config', 'remote.origin.url', join(w.base, 'nowhere.git')]);
  const r = await curateInProcess(w);
  assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
  assert.equal(w.lastRun().reasonCode, 'landing_pending');
  assert.match(w.lastRun().reason, /bot\/queued \(fetch_failed\)/);
  assert.deepEqual(w.lastRun().landing.start.kept, [{ branch: 'bot/queued', reason: 'fetch_failed' }]);
  assert.deepEqual(w.notifications(), [], 'a fetch that failed waits, as in the meeting routine');
});

// Ruling R41: the daily round waits a little for a lock a kit command holds (the meeting
// routine's ticks can meet 09:30, 14:00 and 20:00, and it holds the lock for seconds).
test('a lock a kit command holds for a moment is waited for, and the round runs', async () => {
  const w = makeCurateWorld();
  const held = acquireLock(w.vault, { command: 'land', env: w.env });
  const release = setTimeout(() => held.release(), 150);
  const r = await curateInProcess(w, { lockPollMs: 20, lockWaitMs: 10000 });
  clearTimeout(release);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(modelRan(w));
  assert.match(w.logText(), /lock_wait \{"command":"land"\}/);
});

test('a lock a kit command keeps past the wait postpones the round, exit 75 lock_held, after waiting; --check never waits', async () => {
  const w = makeCurateWorld();
  const held = acquireLock(w.vault, { command: 'land', env: w.env });
  try {
    let started = Date.now();
    const r = await curateInProcess(w, { lockPollMs: 20, lockWaitMs: 200 });
    assert.equal(r.status, EXIT.TEMPFAIL, r.stderr);
    assert.ok(Date.now() - started >= 200, 'it waited for the lock first');
    assert.equal(w.lastRun().reasonCode, 'lock_held');
    assert.equal(modelRan(w), false);
    started = Date.now();
    const checked = await curateInProcess(w, { lockPollMs: 20, lockWaitMs: 60000 }, ['--check']);
    assert.equal(checked.status, EXIT.TEMPFAIL, checked.stderr);
    assert.ok(Date.now() - started < 30000, '--check never waits');
  } finally {
    held.release();
  }
});
