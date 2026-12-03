// The daily round in the kit's own worktree (spec part B, `curate.worktree`):
// git work, the model's working directory, its configuration and prompt, the
// round record, the snapshot, the cleanup and the leftovers are the
// worktree's; state, lock, watermark, last-run and the transcripts source's
// {vault} stay the vault's. Every world here runs WITHOUT BRAIN_KIT_STATE_DIR,
// which makes stateDirFor ignore the path it is handed (a state dir keyed to
// the worktree would pass unseen): the state dir is derived from
// XDG_STATE_HOME, inside the world, as on a person's machine. Run in this
// process, against test/helpers/curate-world.mjs, so a test can watch the
// round's steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runCurate } from '../src/commands/curate.mjs';
import { createTranslator } from '../src/lang.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { stateDirFor, stateRootFor } from '../src/state.mjs';
import { kitWorktreePath } from '../src/worktree.mjs';
import { readLanded, readQueue } from '../src/landing/queue.mjs';
import { claudeProjectName } from '../src/sources/transcripts-claude-code.mjs';
import { git } from './helpers/git-repo.mjs';
import { afterPush, fingerprint } from './helpers/propose-world.mjs';
import { FAKE, makeCurateWorld, note, utcDay, withConnectors } from './helpers/curate-world.mjs';
import { green } from './helpers/fake-gh-land.mjs';
import { assistant, user } from './helpers/transcripts-world.mjs';

const t = createTranslator('en');
const ROUND_STEPS = ['machine', 'lock', 'lease', 'network', 'index_lock', 'landing', 'worktree', 'config', 'window', 'snapshot', 'cli', 'sources', 'model', 'evidence', 'cleanup', 'land', 'watermark'];

// A curate world with curate.worktree on (committed and pushed), its
// machine.json moved to the state dir the vault's own path derives.
function worktreeWorld(edit = () => {}, { autoMerge = false } = {}) {
  const w = makeCurateWorld({ autoMerge, config: (c) => { c.curate.worktree = true; edit(c); } });
  const { BRAIN_KIT_STATE_DIR: _pinned, ...env } = w.env;
  const state = stateDirFor(w.vault, env);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  renameSync(w.machineFile, join(state, 'machine.json'));
  const read = (name) => {
    const file = join(state, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  };
  return {
    ...w,
    env,
    state,
    work: kitWorktreePath(w.vault, 'curate', env),
    lastRun: () => read('last-run.json'),
    watermark: () => read('watermark.json')?.sources ?? null,
    logText: () => {
      const dir = join(state, 'logs');
      return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.log')).map((n) => readFileSync(join(dir, n), 'utf8')).join('') : '';
    },
  };
}

async function round(w, deps = {}, args = []) {
  assert.equal(w.machine.claude_bin, FAKE, 'this test must run the fake claude, never the real one');
  const out = [];
  const err = [];
  const steps = [];
  const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } };
  const onStep = (step) => { steps.push(step); deps.onStep?.(step); };
  const status = await runCurate(args, io, t, { env: w.env, cwd: w.vault, networkIntervalMs: 10, ...deps, onStep });
  return { status, stdout: out.join(''), stderr: err.join(''), steps };
}

// The round records (and their guards) in the worktree's own git dir.
function worktreeRecords(w) {
  const dir = git(w.work, ['rev-parse', '--absolute-git-dir']).trim();
  return readdirSync(dir).filter((name) => name.startsWith('brain-kit-round-'));
}

const proposing = (w) => w.scenario({ actions: [{ write: { path: 'notes/meeting.md', content: note('Meeting') } }, w.proposeAction('notes/meeting.md')] });

test('the model runs in the kit worktree, not in the vault', async () => {
  const w = worktreeWorld();
  const cwdFile = join(w.base, 'model-cwd');
  w.scenario({ actions: [{ run: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(cwdFile)}, process.cwd())`] }] });
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(readFileSync(cwdFile, 'utf8'), w.work);
  assert.deepEqual(r.steps, ROUND_STEPS, 'worktree in place of sync and dirty');
  assert.equal(git(w.work, ['rev-parse', 'HEAD']).trim(), w.remoteSha('refs/heads/main'), 'at the default branch\'s tip');
  assert.equal(git(w.work, ['branch', '--show-current']).trim(), '', 'detached');
  assert.equal(git(w.vault, ['branch', '--show-current']).trim(), 'main', 'the vault keeps its branch');
  assert.equal(w.lastRun().reasonCode, 'nothing_proposed');
});

test('a dirty main checkout does not postpone the round and its files are untouched', async () => {
  const w = worktreeWorld();
  writeFileSync(join(w.vault, 'index.md'), '# Index\n\nmy uncommitted edit\n');
  writeFileSync(join(w.vault, 'draft.md'), 'my draft\n');
  const before = fingerprint(w.vault);
  proposing(w);
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'proposed');
  const { branch } = last.proposed;
  assert.deepEqual(fingerprint(w.vault), afterPush(before, branch, w.remoteSha(`refs/heads/${branch}`)), 'HEAD, refs, index, config and every file as they were');
  assert.equal(existsSync(join(w.vault, '.git', 'brain-kit-snapshot.json')), false, 'the round\'s snapshot is the worktree\'s');
  assert.equal(existsSync(join(w.work, 'draft.md')), false, 'the person\'s edits never reach the worktree');
  assert.equal(readFileSync(join(w.work, 'index.md'), 'utf8'), '# Index\n');
  assert.deepEqual(w.changedIn(w.remoteSha(`refs/heads/${branch}`)), ['A\tnotes/meeting.md']);
});

test('the configuration and the prompt are the worktree\'s, never the person\'s uncommitted edit', async () => {
  const w = worktreeWorld();
  const file = join(w.vault, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.curate.max_turns = 7;
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  // A draft overlay kept outside the vault and linked in: judged and read in
  // the vault, the round would refuse it (prompt_outside) or run it.
  const draft = join(w.base, 'draft-curate.md');
  writeFileSync(draft, `${config.curate.signature}\n\nA draft overlay the person has not proposed.\n`);
  mkdirSync(join(w.vault, '.brain-kit', 'prompts'), { recursive: true });
  symlinkSync(draft, join(w.vault, '.brain-kit', 'prompts', 'curate.md'));
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  const argv = JSON.parse(readFileSync(w.files.argvFile, 'utf8'));
  assert.equal(argv[argv.indexOf('--max-turns') + 1], String(w.config.curate.max_turns), 'the tip\'s limit');
  assert.doesNotMatch(readFileSync(w.files.stdinFile, 'utf8'), /draft overlay/);
});

test('the user rules are mirrored against the worktree: one naming the vault\'s own folder is denied to the model', async () => {
  const w = worktreeWorld(withConnectors({ meetingNotes: false }));
  w.userSettings({ permissions: { allow: [`Edit(/${w.vault}/**)`] } });
  const r = await round(w, {}, ['--check']);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(r.steps.includes('worktree'));
  assert.match(r.stdout, /Mode: connectors \(.*\): 1 user allow rule\(s\) mirrored as denies/);
  const command = r.stdout.split('\n').find((line) => line.startsWith(`Command: ${FAKE} `));
  const argv = JSON.parse(command.slice(`Command: ${FAKE} `.length));
  assert.ok(argv.slice(argv.indexOf('--disallowedTools')).includes(`Edit(/${w.vault}/**)`), argv.join(' '));
});

test('last-run and the watermark stay in the vault\'s state dir', async () => {
  const w = worktreeWorld();
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(r.steps.includes('worktree'), 'the round worked in the worktree');
  assert.deepEqual(readdirSync(stateRootFor(w.env)), [basename(w.state)], 'no state dir keyed to the worktree');
  assert.equal(existsSync(stateDirFor(w.work, w.env)), false);
  assert.equal(w.lastRun().exit, EXIT.OK);
  assert.deepEqual(w.watermark(), { transcripts: utcDay(-1) });
  assert.match(w.logText(), /"exit":0/);
  assert.ok(!w.work.startsWith(`${w.state}/`), 'the worktree sits outside the vault\'s state dir');
});

test('the round record written by propose in the worktree is read', async () => {
  const w = worktreeWorld();
  proposing(w);
  let during = null;
  const r = await round(w, { onStep: (step) => { if (step === 'evidence') during = worktreeRecords(w); } });
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(during.filter((name) => name.endsWith('.json')).length, 1, 'propose wrote it in the worktree\'s git dir');
  const creates = w.ghCalls().filter((call) => call.args[1] === 'create');
  assert.equal(creates.length, 1);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'proposed');
  assert.equal(last.proposed.branch, creates[0].args[creates[0].args.indexOf('--head') + 1]);
  assert.deepEqual(last.proposed.paths, ['notes/meeting.md']);
  assert.deepEqual(last.leftovers, []);
  assert.equal(git(w.work, ['status', '--porcelain=v1', '--untracked-files=all']), '', 'the proposal was brought back to the tip in the worktree');
  assert.deepEqual(worktreeRecords(w), [], 'the record and its guard are removed');
  assert.deepEqual(readdirSync(join(w.vault, '.git')).filter((n) => n.startsWith('brain-kit-round-') || n === 'brain-kit.lock'), []);
  assert.equal(existsSync(join(w.vault, 'notes', 'meeting.md')), false);
});

test('leftovers are reported in last-run and gone at the next round', async () => {
  const w = worktreeWorld();
  w.scenario({ actions: [{ write: { path: 'notes/unproposed.md', content: note('Unproposed') } }] });
  const first = await round(w);
  assert.equal(first.status, EXIT.FAILURE, first.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'leftovers');
  assert.deepEqual(last.leftovers, ['notes/unproposed.md']);
  assert.equal(last.worktree, w.work, 'last-run says where the paths are');
  assert.equal(last.reason, t('curate.leftovers_worktree', { paths: 'notes/unproposed.md', worktree: w.work }));
  assert.ok(last.reason.includes(w.work), last.reason);
  assert.match(last.reason, /the next round, which discards them and reads the day again; the watermark did not move/);
  assert.equal(existsSync(join(w.work, 'notes', 'unproposed.md')), true, 'left where the model wrote it');
  assert.equal(existsSync(join(w.vault, 'notes', 'unproposed.md')), false);
  assert.equal(w.watermark(), null);

  w.scenario();
  const second = await round(w);
  assert.equal(second.status, EXIT.OK, second.stderr);
  assert.equal(existsSync(join(w.work, 'notes', 'unproposed.md')), false, 'discarded with the worktree\'s reset');
  assert.deepEqual(w.lastRun().leftovers, []);
  assert.deepEqual(w.watermark(), { transcripts: utcDay(-1) });
});

test('a proposal edited after the push is reported in the worktree, where the next round discards it', async () => {
  const w = worktreeWorld();
  w.scenario({
    actions: [
      { write: { path: 'notes/a.md', content: note('A') } },
      { write: { path: 'notes/b.md', content: note('B') } },
      w.proposeAction('notes/a.md', 'notes/b.md'),
      { write: { path: 'notes/b.md', content: note('B edited after the push') } },
    ],
  });
  const r = await round(w);
  assert.equal(r.status, EXIT.FAILURE, r.stderr);
  assert.ok(r.stderr.includes(t('curate.cleanup_changed_worktree', { paths: 'notes/b.md', worktree: w.work })), r.stderr);
  const last = w.lastRun();
  assert.deepEqual(last.leftovers, ['notes/b.md']);
  assert.equal(last.reason, t('curate.leftovers_worktree', { paths: 'notes/b.md', worktree: w.work }));
});

test('a round record that cannot be read is left in the worktree\'s git dir, and the reason says where and what the next round does', async () => {
  const w = worktreeWorld();
  // A worktree's `.git` is a file: the record's place is the git dir git names.
  const write = "const dir = require('node:child_process').execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim(); require('node:fs').writeFileSync(dir + '/brain-kit-round-' + process.env.BRAIN_KIT_ROUND_TOKEN + '.json', 'garbage')";
  w.scenario({ actions: [{ write: { path: 'notes/x.md', content: note('X') } }, { run: [process.execPath, '-e', write] }] });
  const r = await round(w);
  assert.equal(r.status, EXIT.FAILURE, r.stderr);
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'record_invalid');
  const dir = git(w.work, ['rev-parse', '--absolute-git-dir']).trim();
  assert.equal(last.reason, t('curate.record_invalid_worktree', { file: 'brain-kit-round-<token>.json', dir, worktree: w.work }));
  assert.equal(worktreeRecords(w).filter((name) => name.endsWith('.json')).length, 1, 'the record is left');
  assert.equal(existsSync(join(w.work, 'notes', 'x.md')), true);
  assert.equal(w.watermark(), null);
});

test('the vault\'s own index.lock is no concern of a worktree round: left where it is, and no repair is recorded', async () => {
  const w = worktreeWorld();
  // The lock step 4b moves in a round that works in the vault (test/incidents/2026-10-06-orphan-index-lock.test.mjs).
  const lock = join(w.vault, '.git', 'index.lock');
  writeFileSync(lock, '');
  const then = new Date(Date.now() - 20 * 60 * 1000);
  utimesSync(lock, then, then);
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.deepEqual(r.steps, ROUND_STEPS, 'the step list stays the plan\'s');
  assert.deepEqual(readdirSync(join(w.vault, '.git')).filter((n) => n.startsWith('index.lock')), ['index.lock'], 'neither moved nor renamed');
  assert.deepEqual(w.lastRun().repairs, []);
  assert.doesNotMatch(w.logText(), /index_lock/);
});

test('the transcripts source still resolves the vault\'s own project', async () => {
  const w = worktreeWorld((c) => {
    c.sources.transcripts.include_projects = ['{vault}'];
    // The world lives under the temporary directory, whose project names the default patterns leave out.
    c.sources.transcripts.exclude_path_patterns = [];
  });
  const at = `${utcDay(-1)}T12:00:00.000Z`;
  // One session in the vault's own project, two in the worktree's: a round keyed to the worktree reads two.
  for (const [project, count] of [[claudeProjectName(w.vault), 1], [claudeProjectName(w.work), 2]]) {
    mkdirSync(join(w.projects, project), { recursive: true });
    for (let i = 0; i < count; i += 1) {
      const file = join(w.projects, project, `${String(i + 1).padStart(8, '0')}-1111-4222-8333-444444444444.jsonl`);
      writeFileSync(file, `${[user(`Ana decides number ${i + 1}`, at), assistant('Noted.', at)].map((l) => JSON.stringify(l)).join('\n')}\n`);
    }
  }
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(r.steps.includes('worktree'), 'the round worked in the worktree');
  assert.deepEqual(w.lastRun().sources.transcripts, { kept: 1, read: 1, advanced: true, noTimestamp: 0 });
});

test('a worktree the round cannot prepare ends it as sync would: offline 69, any other failure 1', async () => {
  const offline = worktreeWorld();
  git(offline.vault, ['remote', 'set-url', 'origin', 'ssh://no-such-host.invalid/repo.git']);
  let r = await round(offline);
  assert.equal(r.status, EXIT.UNAVAILABLE, r.stderr);
  assert.equal(offline.lastRun().reasonCode, 'sync_offline');
  assert.equal(existsSync(offline.files.stdinFile), false, 'no model');

  const remoteless = worktreeWorld();
  git(remoteless.vault, ['remote', 'remove', 'origin']);
  r = await round(remoteless);
  assert.equal(r.status, EXIT.FAILURE, r.stderr);
  assert.equal(remoteless.lastRun().reasonCode, 'sync_failed');
  assert.match(remoteless.lastRun().reason, /sync failed \(no remote named origin\)/);
  assert.deepEqual(r.steps.slice(-1), ['worktree']);
});

// Ruling R37: the vault's checkout, which the briefing reads, follows the tip where that is safe.
test('a worktree round fast-forwards the vault\'s clean checkout on the default branch, never in --check, and logs it', async () => {
  const w = worktreeWorld();
  w.publishNotes(1);
  const before = git(w.vault, ['rev-parse', 'HEAD']).trim();
  const checked = await round(w, {}, ['--check']);
  assert.equal(checked.status, EXIT.OK, checked.stderr);
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), before, '--check moves nothing of the person\'s');
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.deepEqual(r.steps, ROUND_STEPS, 'no step of its own');
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), w.remoteSha('refs/heads/main'));
  assert.equal(git(w.vault, ['branch', '--show-current']).trim(), 'main');
  assert.equal(existsSync(join(w.vault, 'published-1.md')), true);
  assert.match(w.logText(), /fast_forward \{"result":"fast_forwarded"/);
});

test('a worktree round leaves a checkout on another branch as it is, and says why in its log', async () => {
  const w = worktreeWorld();
  git(w.vault, ['checkout', '-q', '-b', 'mine']);
  w.publishNotes(1);
  const before = git(w.vault, ['rev-parse', 'HEAD']).trim();
  const r = await round(w);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), before);
  assert.equal(git(w.vault, ['branch', '--show-current']).trim(), 'mine');
  assert.match(w.logText(), /fast_forward \{"result":"skipped","reason":"other_branch"\}/);
});

// Final review F6: curate.worktree together with auto-merge, the brain's own configuration.
test('worktree and auto-merge together: the queue lands before the worktree, which starts at the merge; the round\'s own pull request lands at 15b; the checkout follows', async () => {
  const w = worktreeWorld(() => {}, { autoMerge: true });
  const MERGE = { status: 0, stderr: '' };
  const merged = (commit, extra = {}) => green(commit, { state: 'MERGED', mergeable: 'UNKNOWN', ...extra });
  // A merge on the server moves the remote's main to the merged commit.
  const moveMain = (sha) => ['git', '--git-dir', w.remote, 'update-ref', 'refs/heads/main', sha];
  const queued = w.queuePr('bot/queued', { 'notes/landed.md': note('Landed') });
  w.landSpec({ 'bot/queued': { views: [green(queued), merged(queued)], merge: { ...MERGE, run: moveMain(queued) } } });
  proposing(w);
  let workAtStart = null;
  let queuedAtLand = null;
  const r = await round(w, {
    onStep: (step) => {
      if (step === 'config') workAtStart = git(w.work, ['rev-parse', 'HEAD']).trim();
      if (step !== 'land') return;
      queuedAtLand = readQueue(w.vault, w.env).entries;
      for (const entry of queuedAtLand) {
        w.landSpec({ [entry.branch]: { views: [green(entry.commit, { number: 8 }), merged(entry.commit, { number: 8 })], merge: { ...MERGE, run: moveMain(entry.commit) } } });
      }
    },
  });
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.ok(r.steps.indexOf('landing') < r.steps.indexOf('worktree'), r.steps.join(', '));
  assert.equal(workAtStart, queued, 'the worktree starts at the merge the starting landing made');
  const last = w.lastRun();
  assert.equal(last.reasonCode, 'proposed');
  assert.deepEqual(last.landing.start.landed, [7]);
  assert.deepEqual(queuedAtLand.map((e) => e.branch), [last.proposed.branch], 'propose queued the round\'s branch from the worktree, in the common dir');
  assert.deepEqual(last.landing.end, { landed: [8], kept: [], dropped: [], problem: null });
  assert.deepEqual(readLanded(w.vault, { env: w.env }).records.map((rec) => rec.branch), ['bot/queued', last.proposed.branch]);
  assert.equal(readQueue(w.vault, w.env).entries.length, 0);
  const tip = w.remoteSha('refs/heads/main');
  assert.equal(tip, queuedAtLand[0].commit);
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), tip, 'the vault\'s checkout followed both merges');
  assert.equal(existsSync(join(w.vault, 'notes', 'landed.md')), true);
  assert.equal(existsSync(join(w.vault, 'notes', 'meeting.md')), true);
  assert.equal((w.logText().match(/fast_forward \{"result":"fast_forwarded"/g) ?? []).length, 2, 'after the worktree and after the closing landing');
});
