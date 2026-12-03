// `brain-kit schedule install|uninstall|status --job intraday`: the meeting
// routine's task in the Claude desktop application (spec part A,
// Registration), with the briefing's contract and the briefing's own code
// (one implementation for both jobs); and doctor's `intraday` check, which
// reads that task back and the routine's last run. HOME, the state directory
// and every task file live in scratch directories
// (test/helpers/schedule-world.mjs): nothing here reads or writes the real
// ~/.claude/scheduled-tasks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { KIT_ROOT } from '../src/version.mjs';
import { briefingTaskFile, desktopTask } from '../src/commands/schedule.mjs';
import { runDoctor } from '../src/commands/doctor.mjs';
import { recordIntradayRun } from '../src/intraday/run-record.mjs';
import { STATE_FILES } from '../src/state.mjs';
import { kitCommand } from '../src/curate/tools.mjs';
import { createTranslator, loadMessages, SUPPORTED_LANGS } from '../src/lang.mjs';
import { INSIDE, PROJECT, assistant, makeWorld as makeTranscriptsWorld, paths, user } from './helpers/transcripts-world.mjs';
import { ACCENTED, VAULT_ID, makeScheduleWorld, registration, setConfig } from './helpers/schedule-world.mjs';

const KIT_BIN = join(KIT_ROOT, 'bin', 'brain-kit.mjs');
const TASK_ID = `brain-kit-intraday-${VAULT_ID}`;
const SIGNATURE = 'Meeting routine of the second brain (example)';
// Neither the pack's default nor the briefing's: the cron is intraday.schedule's own.
const CRON = '*/20 8-18 * * 1-5';
const AGAIN = 'brain-kit schedule install --job intraday';
const CONFIG = 'brain-kit.config.json';

// The routine on, as validateConfig takes it: a start day and auto-merge.
function intradayOn(world) {
  return setConfig(world, (c) => {
    c.git.auto_merge = true;
    c.git.auto_merge_paths = ['memory/'];
    c.intraday = { enabled: true, schedule: CRON, signature: SIGNATURE, start_day: '2026-12-01' };
  });
}

async function registeredPrompt(world) {
  const r = await world.run(['install', '--job', 'intraday']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  return registration(r.stdout).prompt;
}

// The task file as the desktop application keeps it, a frontmatter of its own above the prompt.
function writeTask(world, prompt) {
  const file = briefingTaskFile(world.env, TASK_ID);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${TASK_ID}\ndescription: the meeting routine\n---\n\n${prompt}\n`);
  return file;
}

test('install --job intraday prints the values and exits 3', async () => {
  const expected = {
    en: { title: "brain-kit meeting routine: Ana's Second Brain", run: /^Run exactly this command with Bash and follow everything it prints/ },
    'pt-BR': { title: "Rotina de reuniões do brain-kit: Ana's Second Brain", run: /^Rode exatamente este comando com o Bash e siga tudo o que ele imprimir/ },
  };
  for (const [lang, want] of Object.entries(expected)) {
    const world = makeScheduleWorld({ vaultName: 'meu cérebro' });
    intradayOn(world);
    setConfig(world, (c) => { c.lang = lang; });
    assert.ok(world.vault.includes(' ') && world.vault.includes(ACCENTED), world.vault);
    const r = await world.run(['install', '--job', 'intraday']);
    assert.deepEqual([r.status, r.stderr], [3, ''], `${lang}: ${r.stdout}`);
    const got = registration(r.stdout);
    // The explanation is in the caller's language (the world's is English); the task's texts in the vault's.
    assert.equal(got.explanation, world.t('schedule.briefing_register', { taskId: TASK_ID }), lang);
    assert.equal(got.follows, world.t('schedule.briefing_prompt_follows'), lang);
    assert.equal(got.taskId, TASK_ID, lang);
    assert.equal(got.title, want.title, lang);
    assert.equal(got.cronExpression, CRON, lang);
    assert.equal(got.description, createTranslator(lang)('schedule.intraday_description', { vault: world.vault }), lang);
    // Two lines: the routine's signature, which the curator drops its sessions by, then the one instruction.
    assert.equal(got.promptLines.length, 2, lang);
    assert.equal(got.promptLines[0], SIGNATURE, lang);
    assert.match(got.promptLines[1], want.run, lang);
    assert.ok(got.promptLines[1].endsWith(`node ${kitCommand()} prompt intraday --vault "${world.vault}"`), `${lang}: ${got.promptLines[1]}`);
    // Nothing is written and no scheduler is asked anything: the task exists once the application creates it.
    assert.equal(existsSync(join(world.home, '.claude')), false, lang);
    assert.deepEqual(world.commands(), [], lang);
  }
  // The second line's command, through bash, runs the kit's prompt intraday for exactly this vault.
  const world = makeScheduleWorld({ vaultName: `Ana's "brain" $HOME \`x\` \\ 100%` });
  intradayOn(world);
  const line = (await registeredPrompt(world)).split('\n')[1];
  const bin = join(world.base, 'argv-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'node'), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  const ran = spawnSync('bash', ['-c', line.slice(line.indexOf('node "'))], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.stdout.replace(/\n$/, '').split('\n'), [KIT_BIN, 'prompt', 'intraday', '--vault', world.vault]);
});

test('install --job intraday refuses with exit 2 while the routine is off, or without a signature or schedule of its own', async () => {
  const cases = [
    [(c) => { delete c.intraday; }, (w) => w.t('schedule.intraday_disabled', { file: CONFIG })],
    // intraday.signature is read as the transcripts source reads it: the configuration's own, no pack default.
    [(c) => { delete c.intraday.signature; }, (w) => w.t('schedule.bad_signature', { key: 'intraday.signature', value: 'null', file: CONFIG })],
    [(c) => { c.intraday.signature = ' Meeting routine'; }, (w) => w.t('schedule.bad_signature', { key: 'intraday.signature', value: '" Meeting routine"', file: CONFIG })],
    [(c) => { delete c.intraday.schedule; }, (w) => w.t('schedule.intraday_bad_cron', { value: 'null', file: CONFIG })],
  ];
  for (const [mutate, message] of cases) {
    const world = makeScheduleWorld();
    intradayOn(world);
    setConfig(world, mutate);
    const r = await world.run(['install', '--job', 'intraday']);
    assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', `${message(world)}\n`]);
  }
});

test('status --job intraday is ok for the task install printed', async () => {
  const world = makeScheduleWorld();
  intradayOn(world);
  const file = briefingTaskFile(world.env, TASK_ID);
  assert.ok(file.startsWith(world.home), file);
  let r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [1, `${world.t('schedule.intraday_status_absent', { taskId: TASK_ID, file, command: AGAIN })}\n`]);
  const prompt = await registeredPrompt(world);
  writeTask(world, prompt);
  r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [0, `${world.t('schedule.intraday_status_ok', { taskId: TASK_ID, file, kit: KIT_BIN })}\n`]);
  // Signed by the routine but running the briefing's prompt: no meeting routine at all.
  writeTask(world, prompt.replace(' prompt intraday ', ' prompt briefing '));
  r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [1, `${world.t('schedule.intraday_status_no_command', { taskId: TASK_ID, file, command: AGAIN })}\n`]);
  // The briefing's task is another file, still not registered.
  r = await world.run(['status', '--job', 'briefing']);
  assert.equal(r.status, 1, r.stdout);
});

test('status --job intraday says kit_other when the task points at another kit: a warning, exit 0', async () => {
  const world = makeScheduleWorld();
  intradayOn(world);
  const prompt = await registeredPrompt(world);
  const oldKit = join(world.base, 'plugins', 'cache', 'brain-kit', '0.0.1', 'bin', 'brain-kit.mjs');
  mkdirSync(dirname(oldKit), { recursive: true });
  writeFileSync(oldKit, '');
  writeFileSync(join(dirname(dirname(oldKit)), 'package.json'), JSON.stringify({ name: 'brain-kit', version: '0.0.1' }));
  writeTask(world, prompt.replace(kitCommand(), `"${oldKit}"`));
  const currentVersion = JSON.parse(readFileSync(join(KIT_ROOT, 'package.json'), 'utf8')).version;
  const r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [0, `${world.t('schedule.intraday_status_kit_other', {
    taskId: TASK_ID, kit: oldKit, version: '0.0.1', current: KIT_BIN, currentVersion, command: AGAIN,
  })}\n`]);
});

test('status --job intraday says disabled when intraday is off: fine with no task, a failure while the task exists', async () => {
  const world = makeScheduleWorld();
  intradayOn(world);
  const prompt = await registeredPrompt(world);
  // Absent means off.
  setConfig(world, (c) => { delete c.intraday; });
  let r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [0, `${world.t('schedule.intraday_status_disabled', { file: CONFIG })}\n`]);
  const file = writeTask(world, prompt);
  const registered = `${world.t('schedule.intraday_status_disabled_registered', { taskId: TASK_ID, file, config: CONFIG })}\n`;
  r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [1, registered]);
  setConfig(world, (c) => { c.intraday = { enabled: false }; });
  r = await world.run(['status', '--job', 'intraday']);
  assert.deepEqual([r.status, r.stdout], [1, registered]);
});

test('uninstall --job intraday removes nothing, says the task is deleted in the application, and exits 3', async () => {
  const world = makeScheduleWorld();
  intradayOn(world);
  const file = writeTask(world, await registeredPrompt(world));
  const r = await world.run(['uninstall', '--job', 'intraday', '--dry']);
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, `${world.t('schedule.briefing_uninstall', { taskId: TASK_ID, file })}\n`, `${world.t('schedule.intraday_dry_note')}\n`]);
  assert.ok(existsSync(file));
  assert.deepEqual(world.commands(), []);
});

test('the task\'s prompt, as a session\'s first user message, is dropped by the transcripts source as the routine\'s own run', () => {
  for (const lang of ['en', 'pt-BR']) {
    const transcripts = makeTranscriptsWorld({ lang, extraSignatures: [] });
    const task = desktopTask('intraday', { root: '/home/ana/vault', config: transcripts.config, vaultId: VAULT_ID, env: {} });
    assert.equal(task.problem, undefined, lang);
    assert.equal(task.taskId, TASK_ID, lang);
    transcripts.write(PROJECT, 'routine.jsonl', [user(task.prompt, INSIDE), assistant('Nothing new.', INSIDE)]);
    const human = transcripts.write(PROJECT, 'ana.jsonl', [user(`Ana pastes the task: ${task.prompt}`, INSIDE)]);
    const plan = transcripts.collect();
    assert.deepEqual(paths(plan), [human], lang);
    assert.equal(plan.dropped.selfTrace, 1, lang);
  }
});

// Characterization, written before the two desktop jobs shared one
// implementation and green on the code before it: the briefing's output
// spelled out here, not rendered from the packs, so a changed key or a
// changed sentence fails as much as a changed line.
test('the briefing job\'s output is byte for byte what it was', async () => {
  const world = makeScheduleWorld();
  const id = `brain-kit-briefing-${VAULT_ID}`;
  const file = briefingTaskFile(world.env, id);
  const install = await world.run(['install', '--job', 'briefing']);
  assert.deepEqual([install.status, install.stderr], [3, '']);
  assert.equal(install.stdout, [
    `brain-kit schedule: a scheduled task of the Claude desktop application can be created only from inside the application. Create ${id} there with its scheduled-task tool (create_scheduled_task), passing taskId, title, cronExpression, description and prompt exactly as printed below; the prompt is the last two lines of this output, unchanged. The task runs while the application is open, and on its next launch when it was closed at that hour.`,
    `taskId: ${id}`,
    "title: brain-kit morning briefing: Ana's Second Brain",
    'cronExpression: 0 9 * * 1-5',
    `description: The morning briefing of the brain-kit vault at ${world.vault}: facts from the kit, the vault's own blocks and the open questions, in a session of its own.`,
    'prompt (the next two lines):',
    'Second brain morning briefing (example)',
    `Run exactly this command with Bash and follow everything it prints as this session's instructions, reading the whole output (when the tool saved a long output to a file, read that file in full first): node ${kitCommand()} prompt briefing --vault "${world.vault}"`,
    '',
  ].join('\n'));
  let r = await world.run(['status', '--job', 'briefing']);
  assert.deepEqual([r.status, r.stdout], [1, `brain-kit schedule: the briefing task ${id} is not registered (${file} does not exist). Run brain-kit schedule install --job briefing and create the task it prints in the desktop application.\n`]);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${registration(install.stdout).prompt}\n`);
  r = await world.run(['status', '--job', 'briefing']);
  assert.deepEqual([r.status, r.stdout], [0, `brain-kit schedule: the briefing task ${id} is registered (${file}), signed, and runs the kit at ${KIT_BIN}.\n`]);
  r = await world.run(['uninstall', '--job', 'briefing', '--dry']);
  assert.deepEqual([r.status, r.stdout, r.stderr], [
    3,
    `brain-kit schedule: the task ${id} lives in the Claude desktop application and can be removed only from inside it: delete it there (with its scheduled-task tool, or from its list of scheduled tasks). This command removes nothing; the task's file is ${file}.\n`,
    '--dry changes nothing for --job briefing: this job never writes anything, it only prints the task to register in the Claude desktop application, as it does without --dry.\n',
  ]);
  setConfig(world, (c) => { c.briefing.enabled = false; });
  r = await world.run(['install', '--job', 'briefing']);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'brain-kit schedule: briefing.enabled is false in brain-kit.config.json, so there is no briefing to schedule. Set it to true and run install --job briefing again.\n']);
  r = await world.run(['status', '--job', 'briefing']);
  assert.deepEqual([r.status, r.stdout], [1, `brain-kit schedule: the task ${id} (${file}) is registered while briefing.enabled is false in brain-kit.config.json, so it still starts a briefing every time it runs. Delete it in the desktop application, or set briefing.enabled to true.\n`]);
});

async function doctorIntraday(world) {
  let stdout = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: () => {} } };
  const code = await runDoctor(['--json', '--only', 'intraday', world.vault], io, createTranslator('en'), { env: world.env, cwd: world.vault });
  return { code, checks: JSON.parse(stdout).checks };
}

test('doctor shows the last intraday run, beside the task read back as status reads it', async () => {
  const world = makeScheduleWorld();
  intradayOn(world);
  const runs = join(world.stateDir, STATE_FILES.LAST_RUN_INTRADAY);
  let r = await doctorIntraday(world);
  assert.deepEqual(r.checks.map((c) => [c.status, c.messageKey]), [['warn', 'doctor.intraday.task_absent'], ['warn', 'doctor.intraday.run_none']]);
  assert.deepEqual(r.checks[0].params, { taskId: TASK_ID, command: AGAIN });
  assert.deepEqual(r.checks[1].params, { file: runs });
  writeTask(world, await registeredPrompt(world));
  // A good run, then a failed one: the failed one is the last run, the good one stays the last good.
  const good = new Date(2026, 11, 2, 9, 5);
  recordIntradayRun({ stateDir: world.stateDir, machine: world.machine, env: world.env, now: good, outcome: 'captured', t: world.t });
  r = await doctorIntraday(world);
  assert.deepEqual(r.checks.map((c) => [c.status, c.messageKey, c.params]), [
    ['ok', 'doctor.intraday.ok', { taskId: TASK_ID, kit: KIT_BIN }],
    ['ok', 'doctor.intraday.run', { at: '02/12/2026 09:05', outcome: 'captured', reason: '-', good: '02/12/2026 09:05' }],
  ]);
  recordIntradayRun({ stateDir: world.stateDir, machine: world.machine, env: world.env, now: new Date(2026, 11, 2, 9, 20), outcome: 'stopped', reason: 'landing_pending', t: world.t });
  r = await doctorIntraday(world);
  const run = r.checks[1];
  assert.deepEqual([run.status, run.messageKey, run.params], ['warn', 'doctor.intraday.run', { at: '02/12/2026 09:20', outcome: 'stopped', reason: 'landing_pending', good: '02/12/2026 09:05' }]);
  assert.match(run.message, /02\/12\/2026 09:20.*stopped.*landing_pending.*02\/12\/2026 09:05/);
  assert.equal(r.code, 0, 'a warning, not a failure');
  // Off: one line, and nothing about runs.
  setConfig(world, (c) => { c.intraday.enabled = false; });
  r = await doctorIntraday(world);
  assert.deepEqual(r.checks.map((c) => [c.status, c.messageKey]), [['warn', 'doctor.intraday.disabled_registered']]);
});

// The sentences a desktop job names by its job are template keys
// (`schedule.${job}_...`, `doctor.${job}....`), which
// test/message-keys.test.mjs cannot read: each exists for both jobs, in both
// packs, with the same placeholders, since one call passes them for both.
test('every sentence the desktop jobs name by job exists for both jobs, in both packs, with the same placeholders', () => {
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  const sites = [
    ['src/commands/schedule.mjs', /`schedule\.\$\{job\}_(\w+)`/g, (job, name) => `schedule.${job}_${name}`, 16],
    ['src/doctor/checks.mjs', /`doctor\.\$\{job\}\.(\w+)`/g, (job, name) => `doctor.${job}.${name}`, 8],
  ];
  for (const [file, pattern, keyOf, count] of sites) {
    const names = [...new Set([...readFileSync(join(KIT_ROOT, file), 'utf8').matchAll(pattern)].map((m) => m[1]))];
    assert.equal(names.length, count, `${file}: ${names.join(', ')}`);
    for (const lang of SUPPORTED_LANGS) {
      const pack = loadMessages(lang);
      for (const name of names) {
        const [briefing, intraday] = ['briefing', 'intraday'].map((job) => pack[keyOf(job, name)]);
        assert.equal(typeof briefing, 'string', `${lang}: ${keyOf('briefing', name)}`);
        assert.equal(typeof intraday, 'string', `${lang}: ${keyOf('intraday', name)}`);
        assert.deepEqual(placeholders(intraday), placeholders(briefing), `${lang}: ${name}`);
      }
    }
  }
});
