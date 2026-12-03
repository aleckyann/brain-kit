// `brain-kit doctor`, the phase 1 checks.
//
// Every check is driven into each of its states with a PATH this file
// builds itself (a directory holding a link to the real git and small
// shell scripts standing in for gh and claude), a HOME and git
// configuration isolated from the machine running the suite, and a
// throwaway repository. Nothing here reads the real home state directory:
// every run carries XDG_STATE_HOME (and, where a test needs the override,
// BRAIN_KIT_STATE_DIR) pointing inside a temporary directory.
//
// Every vault this file builds lives under a directory whose name has a
// space, an accented letter and both quote characters in it, because a
// real vault lives in a localised desktop folder and nothing may split
// that path (Review Focus 1).
//
// The recurring shape of this project, held here as tests: a probe that
// exits 0 and prints nothing is never reported `ok`. A stand-in `git`,
// `gh` and `claude` that do exactly that are on PATH in one test each,
// and every check that asked them must come back as something other than
// `ok`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { makeTempDir } from './helpers/tmp.mjs';
import { LEGACY_KEYWORDS } from './helpers/privacy-keywords.mjs';
import { KIT_ROOT, kitVersion } from '../src/version.mjs';
import { createTranslator } from '../src/lang.mjs';
import { stateDirFor } from '../src/state.mjs';
import { renderMessage, runDoctor } from '../src/commands/doctor.mjs';
import { CHECK_IDS, MACHINE_CHECKS, MACHINE_CHECK_IDS, buildContext, exitCodeFor, roundFlags, runChecks } from '../src/doctor/checks.mjs';
import { briefingTask, briefingTaskFile, runScheduleSync } from '../src/commands/schedule.mjs';
import { kitCommand } from '../src/curate/tools.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { LOCAL_GIT_VARS, localGitVarNames } from '../src/git-env.mjs';
import { TEMPLATE_HOOK as SHIPPED_HOOK } from '../src/init/skeleton.mjs';
import { ROUND_TOOLS } from '../src/harness/claude-code.mjs';
import { claudeProjectName } from '../src/sources/transcripts-claude-code.mjs';
import { kitWorktreePath } from '../src/worktree.mjs';

const BIN = join(KIT_ROOT, 'bin', 'brain-kit.mjs');
// A clone address is not an e-mail address: the sign is joined at run time so the
// scan of tracked files (test/no-leak.test.mjs) does not read it as one.
const AT = '@';
// A list a person chose: three of the phrases the en pack shipped until
// 02/10/2026, when the packs' default became an empty list. The pack's whole
// list, unchanged, is not a choice, and privacy-keywords warns about it
// (test/privacy-policy-doctor.test.mjs); this fixture is a ready vault.
const PACK_KEYWORDS = LEGACY_KEYWORDS.en.slice(0, 3);
const TEMPLATE_HOOK = join(KIT_ROOT, 'templates', 'githooks', 'pre-push');
const A_ACUTE = String.fromCodePoint(0xc1);
// A localised desktop folder, and a vault name carrying both quotes.
const PARENT_NAME = `${A_ACUTE}rea de trabalho`;
const VAULT_NAME = `Ana's "brain"`;

function findOnPath(name) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  throw new Error(`the suite needs a real ${name} on PATH`);
}
const REAL_GIT = findOnPath('git');

function writeScript(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// A claude stand-in that is a real CLI to every check: `--version` answers
// in the Claude CLI's own shape, `--help` lists the flags `help` names (by
// default every flag a round passes, from buildArgv itself), and the file
// is padded past the 2 KB stub fingerprint.
function claudeScript({ help = roundFlags(), pad = 2400, helpExit = 0, version = 'echo "1.2.3 (Claude Code)"', before = '' } = {}) {
  const lines = help.map((flag) => `'  ${flag} <value>'`).join(' ');
  const body = `${before}case "$1" in\n  --help) printf '%s\\n' 'Usage: claude [options]' ${lines}; exit ${helpExit} ;;\n  *) ${version} ;;\nesac`;
  return `${body}\n# ${'x'.repeat(pad)}`;
}
const CLAUDE_OK = claudeScript();

// The stand-ins. `silent` is the recurring shape: status 0, no output.
const SCRIPTS = {
  gh: {
    ok: 'echo "gh version 2.40.1 (2026-01-01)"\necho "https://example.invalid/releases/v2.40.1"',
    silent: 'exit 0',
    broken: 'echo "gh: something went wrong" >&2\nexit 3',
    // A real gh that holds no login: it answers --version and refuses auth status.
    loggedOut: 'case "$1" in\n  auth) echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1 ;;\nesac\necho "gh version 2.40.1 (2026-01-01)"',
  },
  claude: {
    // Above the 2 KB stub threshold (src/guards/cli.mjs), and answering
    // --help with every flag a round passes, so the curator's checks pass.
    ok: CLAUDE_OK,
    silent: 'exit 0',
    broken: 'echo "stub: postinstall never ran" >&2\nexit 1',
  },
  git: {
    silent: 'exit 0',
  },
  node: {
    newer: 'echo v25.0.0',
    // The oldest Node the kit supports, exactly, and the one just under it.
    floor: 'echo v22.0.0',
    justBelow: 'echo v21.99.99',
    old: 'echo v20.11.1',
    silent: 'exit 0',
    broken: 'echo "node: cannot start" >&2\nexit 1',
  },
  brainKit: {
    other: 'echo 9.9.9',
    junk: 'echo "hello"',
    silent: 'exit 0',
    broken: 'echo "brain-kit: cannot start" >&2\nexit 1',
  },
};

// Builds a tools directory: `git` is a link to the real one unless told
// otherwise, `gh` and `claude` are stand-ins in the state asked for, and
// `absent` leaves a tool out altogether. `git: { script }` puts a scripted
// git on PATH, one that answers each subcommand the way a test needs, to
// reach the clauses the real git never exercises (a status and an output
// that disagree).
// `node` is a link to the Node running the suite and `brain-kit` a link to
// this checkout's own launcher, which finds that node through PATH exactly
// as the installed hook's brain-kit would.
function makeTools({ git = 'real', gh = 'ok', claude = 'ok', node = 'real', brainKit = 'real', systemctl = 'ok' } = {}) {
  const dir = join(makeTempDir('brain-kit-doctor-tools-'), 'bin');
  mkdirSync(dir);
  if (git === 'real') symlinkSync(REAL_GIT, join(dir, 'git'));
  else if (typeof git === 'object') writeScript(join(dir, 'git'), git.script);
  else if (git !== 'absent') writeScript(join(dir, 'git'), SCRIPTS.git[git]);
  if (gh !== 'absent') writeScript(join(dir, 'gh'), SCRIPTS.gh[gh]);
  if (claude !== 'absent') writeScript(join(dir, 'claude'), SCRIPTS.claude[claude]);
  if (node === 'real') symlinkSync(process.execPath, join(dir, 'node'));
  else if (node !== 'absent') writeScript(join(dir, 'node'), SCRIPTS.node[node]);
  if (brainKit === 'real') symlinkSync(BIN, join(dir, 'brain-kit'));
  else if (brainKit !== 'absent') writeScript(join(dir, 'brain-kit'), SCRIPTS.brainKit[brainKit]);
  // A user systemd that answers every question with success, logging what
  // it was asked; and the program machine.json's notify_command names.
  if (systemctl !== 'absent') writeScript(join(dir, 'systemctl'), `echo "$*" >> "${join(dir, 'systemctl.log')}"\n${systemctl === 'inactive' ? 'case "$2" in is-active) echo inactive; exit 3 ;; esac\n' : ''}exit 0`);
  writeScript(join(dir, 'notify'), 'exit 0');
  return dir;
}

// A git invocation for building fixtures, never for the thing under test:
// the real git, an identity on the command line (fixture commits only),
// and a configuration isolated from the machine's own.
function fixtureGit(cwd, args, home) {
  const r = spawnSync(REAL_GIT, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig') },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r;
}

// The fixture configuration, made ready for phase 3: the connector sources
// are off on purpose (the fixture's calendar lists a calendar with no
// `enabled`, the upgrade case a round reports as half configured), and the
// privacy keywords are a list the person chose (PACK_KEYWORDS above).
function baseConfig() {
  const config = JSON.parse(readFileSync(join(KIT_ROOT, 'test', 'fixtures', 'config', 'valid.json'), 'utf8'));
  config.kit_version = kitVersion();
  config.sources.calendar.enabled = false;
  config.sources.meeting_notes.enabled = false;
  config.privacy.third_party_keywords = [...PACK_KEYWORDS];
  return config;
}

// A ready vault: a git repository whose core.hooksPath points at its own
// .githooks holding the template hook, an origin/HEAD that resolves,
// node_modules/ ignored, a valid configuration, and a valid machine.json
// in the state directory derived from the vault's path, with the modes
// init gives them. Every option breaks exactly one of those.
function setup({
  gitRepo = true,
  nested = false,
  hooksPath = '.githooks',
  hook = 'template',
  hookMode = 0o755,
  originHead = 'main',
  gitignore = 'node_modules/\n',
  config = baseConfig(),
  configText = null,
  machine = {},
  writeMachine = true,
  machineText = null,
  dirMode = 0o700,
  fileMode = 0o600,
  tools = {},
  manifest = 'valid',
  curator = true,
} = {}) {
  const base = makeTempDir('brain-kit-doctor-');
  const home = join(base, 'home');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.gitconfig'), '');
  const root = join(base, PARENT_NAME, VAULT_NAME);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'brain-kit.config.json'), configText ?? JSON.stringify(config, null, 2));
  writeFileSync(join(root, 'index.md'), '# Index\n');
  if (gitignore !== null) writeFileSync(join(root, '.gitignore'), gitignore);
  // The manifest init or adopt writes: 'valid' records index.md in the
  // configuration's language, a string is written as the file's text, and
  // null writes nothing.
  if (manifest !== null) {
    mkdirSync(join(root, '.brain-kit'));
    const text = manifest === 'valid'
      ? JSON.stringify({ lang: config.lang, files: [{ path: 'index.md', class: 'seeded' }, { path: '.githooks/pre-push', sha256: 'a'.repeat(64), class: 'managed' }] }, null, 2)
      : manifest;
    writeFileSync(join(root, '.brain-kit', 'manifest.json'), text);
  }
  if (hook !== 'absent') {
    mkdirSync(join(root, '.githooks'));
    const hookFile = join(root, '.githooks', 'pre-push');
    if (hook === 'template') copyFileSync(TEMPLATE_HOOK, hookFile);
    else if (hook === 'empty') writeFileSync(hookFile, '');
    chmodSync(hookFile, hookMode);
  }
  // `nested`: the repository's top level is the vault's parent directory,
  // so the vault sits one level below it.
  const gitTop = nested ? join(root, '..') : root;
  if (gitRepo) {
    fixtureGit(gitTop, ['init', '-q', '-b', 'main', '.'], home);
    if (hooksPath !== null) fixtureGit(gitTop, ['config', 'core.hooksPath', hooksPath], home);
    fixtureGit(gitTop, ['commit', '-q', '--allow-empty', '-m', 'init'], home);
    if (originHead !== null) {
      fixtureGit(gitTop, ['update-ref', 'refs/remotes/origin/main', 'HEAD'], home);
      fixtureGit(gitTop, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${originHead}`], home);
    }
  }
  const toolsDir = makeTools(tools);
  // What a scheduled round's propose runs from PATH (brain-kit for the
  // gate, gh for the pull request), in a directory of machine.json's
  // path_extra: the unit PATH then reaches both whatever the shell's PATH
  // holds, so a tool left out of the shell's PATH below tests that check
  // alone, on any machine (a CI runner has a gh in /usr/bin, this one may not).
  const roundTools = join(base, 'round-tools');
  mkdirSync(roundTools);
  for (const name of ['brain-kit', 'gh']) writeScript(join(roundTools, name), 'exit 0');
  const env = {
    PATH: toolsDir,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(base, 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  };
  const stateDir = stateDirFor(root, env);
  const machineFile = join(stateDir, 'machine.json');
  if (writeMachine) {
    mkdirSync(stateDir, { recursive: true });
    chmodSync(stateDir, 0o700);
    const value = {
      vault_id: 'ana-brain',
      canonical_path: realpathSync(root),
      claude_bin: 'claude',
      state_dir: stateDir,
      paths: { watermark: 'watermark.json', last_run: 'last-run.json', log_dir: 'logs' },
      notify_command: ['notify', 'brain-kit'],
      path_extra: [roundTools],
      ...machine,
    };
    writeFileSync(machineFile, machineText ?? JSON.stringify(value, null, 2));
    chmodSync(machineFile, fileMode);
    if (curator) readyCurator({ root, home, env, stateDir });
    // Last, so a directory mode without the owner's write bit (0577) is
    // still reached with the file already in it.
    chmodSync(stateDir, dirMode);
  }
  return { base, home, root, gitTop, env, stateDir, machineFile, toolsDir, roundTools };
}

// Yesterday as a YYYY-MM-DD day in UTC, the fixture configuration's zone.
function utcDay(offsetDays, now = new Date()) {
  return new Date(now.getTime() + offsetDays * 86400000).toISOString().slice(0, 10);
}

// A scheduled curator in working order: the configured project under the
// default transcripts directory, a mark at yesterday, a last round that
// ran the model for two minutes, and the timer installed through the
// kit's own `schedule install` (against the systemctl stand-in).
function readyCurator({ root, home, env, stateDir }) {
  mkdirSync(join(home, '.claude', 'projects', '-home-ana-brain'), { recursive: true });
  writeFileSync(join(stateDir, 'watermark.json'), JSON.stringify({ sources: { transcripts: utcDay(-1) } }));
  writeFileSync(join(stateDir, 'last-run.json'), JSON.stringify(lastRun()));
  const sink = { write: () => {} };
  try {
    runScheduleSync(['install', root, '--platform', 'systemd'], { stdout: sink, stderr: sink }, createTranslator('en'), { env });
  } catch {
    // A fixture whose configuration or machine file is broken on purpose
    // has no schedule to install; the checks under test say why.
  }
  registerBriefingTask({ root, home, env });
}

// The briefing's desktop task as the application keeps it after the person
// created it from `schedule install --job briefing`: a frontmatter of the
// application's own, then the two-line prompt, under the fixture's HOME.
function registerBriefingTask({ root, home, env, prompt = null }) {
  let config;
  try {
    config = JSON.parse(readFileSync(join(root, 'brain-kit.config.json'), 'utf8'));
  } catch {
    return null;
  }
  const task = briefingTask({ root: realpathSync(root), config, vaultId: 'ana-brain', env });
  if (task.problem) return null;
  const file = briefingTaskFile({ HOME: home }, task.taskId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: ${task.taskId}\ndescription: ${task.description}\n---\n\n${prompt ?? task.prompt}\n`);
  return { file, task };
}

function lastRun(overrides = {}) {
  return {
    at: new Date().toISOString(), durationMs: 120000, exit: 0, reasonCode: 'proposed', reason: 'Proposed 2 file(s) on brain-kit/curate-x.', numTurns: 12, costUsd: 0.42, ...overrides,
  };
}

function fakeIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

const t = createTranslator('en');

async function doctor(fixture, argv = [], { nodeVersion = process.versions.node, env = fixture.env, cwd = fixture.root, now, probeTimeoutMs, ghTimeoutMs } = {}) {
  const f = fakeIo();
  const code = await runDoctor(['--json', ...argv, fixture.root], f.io, t, {
    env, cwd, nodeVersion, ...(now ? { now } : {}), ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    ...(ghTimeoutMs !== undefined ? { ghTimeoutMs } : {}),
  });
  let report = null;
  if (f.stdout()) report = JSON.parse(f.stdout());
  return { code, report, stdout: f.stdout(), stderr: f.stderr() };
}

function check(report, id) {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `no ${id} in ${report.checks.map((c) => c.id).join(', ')}`);
  return found;
}

function assertCheck(report, id, status, messageKey) {
  const c = check(report, id);
  assert.equal(c.status, status, `${id}: ${JSON.stringify(c)}`);
  if (messageKey) assert.equal(c.messageKey, messageKey, `${id}: ${JSON.stringify(c)}`);
  return c;
}

// --- the whole table, green, in the hard path --------------------------------

test('a ready vault under a path with a space, an accented letter and both quotes passes every check and exits 0', async () => {
  const fx = setup();
  assert.ok(fx.root.includes(A_ACUTE) && fx.root.includes(' ') && fx.root.includes('"') && fx.root.includes("'"));
  const { code, report } = await doctor(fx);
  // Every check in table order; connectors says one line per connector
  // source the configuration lists, both off here.
  assert.deepEqual(report.checks.map((c) => c.id), CHECK_IDS.flatMap((id) => (id === 'connectors' ? [id, id] : [id])));
  for (const c of report.checks) assert.equal(c.status, 'ok', JSON.stringify(c));
  assert.equal(code, EXIT.OK);
  assert.equal(report.vault, fx.root);
  assert.deepEqual(report.counts, { ok: CHECK_IDS.length + 1, warn: 0, fail: 0 });
});

test('the check table is exactly the phase 1, 2, 3, 4, 5a and 6 set, each named by what it prevents', () => {
  assert.deepEqual(CHECK_IDS, [
    'node-version', 'git-present', 'default-branch-known', 'hooks-path', 'brain-kit-on-path', 'config-valid', 'manifest-valid', 'machine-valid',
    'state-dir-resolves', 'state-dir-mode', 'digest-dir', 'legacy-lock', 'kit-version', 'gh-present', 'gh-auth', 'claude-present', 'gitignore-node-modules', 'privacy-policy', 'privacy-keywords',
    'claude-real', 'claude-isolation-flags', 'round-scope', 'cost-cap', 'turn-cap', 'time-cap', 'include-projects', 'connectors', 'watermark', 'last-run', 'schedule', 'notify',
    'briefing', 'intraday',
  ]);
});

// --- node-version ------------------------------------------------------------

// The oldest Node the kit supports is 22 (0.0.9, task G4): the whole suite ran on a
// real 22.22.1, and the guard in front of the launcher refuses the same versions
// (test/node-guard.test.mjs). test/node-minimum.test.mjs holds this number to the
// guard, package.json, the documents and CI.
const OK_KEYS = ['doctor.node_version.ok', 'doctor.node_version.ok_path_differs'];

test('node-version: fails below 22, passes at 22.0.0 exactly, and fails on a version it cannot read', async () => {
  const fx = setup();
  for (const version of ['21.99.99', '21.7.3', '20.11.1', '18.19.0']) {
    const r = await doctor(fx, ['--only', 'node-version'], { nodeVersion: version });
    const c = assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.too_old');
    assert.deepEqual(c.params, { version, minimum: 22 }, version);
    assert.equal(r.code, EXIT.FAILURE, version);
  }
  // The floor, the Node it was measured on, the one between and the one above: all
  // supported, and supported means ok, never a warning. The node on PATH is the same
  // binary but reports another version than the one injected here, so it is named
  // (or, when this very Node is the one injected, reported plainly).
  for (const version of ['22.0.0', '22.12.0', '22.22.1', '23.99.99', '24.0.0']) {
    const r = await doctor(fx, ['--only', 'node-version'], { nodeVersion: version });
    const c = assertCheck(r.report, 'node-version', 'ok');
    assert.ok(OK_KEYS.includes(c.messageKey), `${version}: ${c.messageKey}`);
    assert.equal(r.code, EXIT.OK, version);
    assert.deepEqual(r.report.counts, { ok: 1, warn: 0, fail: 0 }, `${version} is supported: no warning either`);
  }
  let r = await doctor(fx, ['--only', 'node-version'], { nodeVersion: '' });
  assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.unreadable');
  r = await doctor(fx, ['--only', 'node-version'], { nodeVersion: 'banana' });
  assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.unreadable');
  // A version is read from its start, never picked out of the middle of
  // something else.
  r = await doctor(fx, ['--only', 'node-version'], { nodeVersion: 'x24.0.0' });
  assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.unreadable');
  r = await doctor(fx, ['--only', 'node-version'], { nodeVersion: 'x20.11.1' });
  assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.unreadable');
});

// What a person reads. Each sentence is rendered from the parameters the check
// itself passed, so a number the check gets wrong shows here too.
test('node-version: a Node below the minimum is told the minimum, what it has and which Node to install, in both languages', async () => {
  const fx = setup();
  const pt = createTranslator('pt-BR');
  const fail = check((await doctor(fx, ['--only', 'node-version'], { nodeVersion: '20.11.1' })).report, 'node-version');
  assert.match(fail.message, /Node 20\.11\.1/);
  assert.match(fail.message, /Node 22 or newer/);
  assert.match(fail.message, /Install Node 24 \(LTS\) from https:\/\/nodejs\.org/);
  const failPt = renderMessage(pt, fail.messageKey, fail.params);
  assert.match(failPt, /Node 20\.11\.1/);
  assert.match(failPt, /Node 22 ou mais novo/);
  assert.match(failPt, /Instale o Node 24 \(LTS\) em https:\/\/nodejs\.org/);
  for (const text of [fail.message, failPt]) {
    assert.doesNotMatch(text, /\{[a-z_]+\}/, 'no placeholder left in the sentence');
    assert.doesNotMatch(text, /Node 24 (or newer|ou mais novo)/, 'Node 24 is advice, not the minimum');
    assert.doesNotMatch(text, /current|atual|latest|mais recente/i, 'and nothing about which release line is the LTS today');
  }
  // The node the push gate would run is judged by the same rule and says the same.
  const old = setup({ tools: { node: 'old' } });
  const path = check((await doctor(old, ['--only', 'node-version'])).report, 'node-version');
  assert.equal(path.messageKey, 'doctor.node_version.path_too_old');
  for (const [text, minimum, install] of [
    [path.message, /Node 22 or newer/, /Node 24 \(LTS\) from https:\/\/nodejs\.org/],
    [renderMessage(pt, path.messageKey, path.params), /Node 22 ou mais novo/, /Node 24 \(LTS\) em https:\/\/nodejs\.org/],
  ]) {
    assert.ok(text.includes(path.params.bin), 'it names the node it ran');
    assert.ok(text.includes('20.11.1'), 'and its version');
    assert.match(text, minimum);
    assert.match(text, install);
    assert.doesNotMatch(text, /\{[a-z_]+\}/);
    assert.doesNotMatch(text.split(path.params.bin).join(''), /current|atual|latest|mais recente/i, 'nothing about which release line is the LTS today (the path of the node apart)');
  }
});

test('node-version: a supported Node 22 or 23 says nothing alarming, only its version', async () => {
  const fx = setup();
  for (const version of ['22.0.0', '22.22.1', '23.99.99']) {
    const c = check((await doctor(fx, ['--only', 'node-version'], { nodeVersion: version })).report, 'node-version');
    assert.equal(c.status, 'ok', version);
    assert.ok(c.message.startsWith(`Node ${version}`), c.message);
    // The words, not the path of the node it names: a temporary directory can be called anything.
    const words = c.params.bin === undefined ? c.message : c.message.split(c.params.bin).join('');
    assert.doesNotMatch(words, /\b(old|older|below|recommend|upgrade|update|deprecated|unsupported|end of life|install)\b/i, `${version}: ${c.message}`);
  }
});

test('node-version: the node on PATH is the running one, reported plainly', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'node-version']);
  assertCheck(report, 'node-version', 'ok', 'doctor.node_version.ok');
});

test('node-version: names the node the hook would find on PATH when it is another Node', async () => {
  const fx = setup({ tools: { node: 'newer' } });
  const { report, code } = await doctor(fx, ['--only', 'node-version']);
  const c = assertCheck(report, 'node-version', 'ok', 'doctor.node_version.ok_path_differs');
  assert.equal(c.params.bin, join(fx.toolsDir, 'node'));
  assert.equal(c.params.pathVersion, '25.0.0');
  assert.equal(code, EXIT.OK);
});

test('node-version: the same version at another path is still named', async () => {
  const fx = setup({ tools: { node: 'absent' } });
  const elsewhere = join(fx.base, 'other node');
  mkdirSync(elsewhere);
  writeScript(join(elsewhere, 'node'), `echo v${process.versions.node}`);
  const env = { ...fx.env, PATH: `${elsewhere}${delimiter}${fx.toolsDir}` };
  const { report } = await doctor(fx, ['--only', 'node-version'], { env });
  const c = assertCheck(report, 'node-version', 'ok', 'doctor.node_version.ok_path_differs');
  assert.equal(c.params.bin, join(elsewhere, 'node'));
});

test('node-version: fails when the node on PATH is below 22, even if the running one is not', async () => {
  const fx = setup({ tools: { node: 'old' } });
  const { report, code } = await doctor(fx, ['--only', 'node-version']);
  const c = assertCheck(report, 'node-version', 'fail', 'doctor.node_version.path_too_old');
  assert.equal(c.params.pathVersion, '20.11.1');
  assert.equal(c.params.minimum, 22);
  assert.equal(code, EXIT.FAILURE);
  // One release under the floor is still under it.
  const near = await doctor(setup({ tools: { node: 'justBelow' } }), ['--only', 'node-version']);
  assert.equal(check(near.report, 'node-version').params.pathVersion, '21.99.99');
  assertCheck(near.report, 'node-version', 'fail', 'doctor.node_version.path_too_old');
});

test('node-version: a node on PATH at exactly the minimum is supported, named but not a warning', async () => {
  const fx = setup({ tools: { node: 'floor' } });
  const { report, code } = await doctor(fx, ['--only', 'node-version']);
  const c = assertCheck(report, 'node-version', 'ok');
  assert.ok(OK_KEYS.includes(c.messageKey), c.messageKey);
  assert.deepEqual(report.counts, { ok: 1, warn: 0, fail: 0 });
  assert.equal(code, EXIT.OK);
});

test('node-version: a node on PATH whose answer only contains a version somewhere is not proof', async () => {
  const fx = setup({ tools: { node: 'absent' } });
  writeScript(join(fx.toolsDir, 'node'), 'echo "Welcome to v25.0.0"');
  const { report } = await doctor(fx, ['--only', 'node-version']);
  assertCheck(report, 'node-version', 'fail', 'doctor.node_version.path_unrecognised');
});

test('node-version: fails when there is no node on PATH for the hook to run', async () => {
  const fx = setup({ tools: { node: 'absent' } });
  const { report } = await doctor(fx, ['--only', 'node-version']);
  assertCheck(report, 'node-version', 'fail', 'doctor.node_version.path_missing');
});

test('node-version: a node on PATH that prints nothing, or will not run, is not proof', async () => {
  let fx = setup({ tools: { node: 'silent' } });
  let r = await doctor(fx, ['--only', 'node-version']);
  assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.path_unrecognised');
  fx = setup({ tools: { node: 'broken' } });
  r = await doctor(fx, ['--only', 'node-version']);
  assertCheck(r.report, 'node-version', 'fail', 'doctor.node_version.path_failed');
});

test('node-version reads the running Node when nothing is injected', async () => {
  const fx = setup();
  const f = fakeIo();
  const code = await runDoctor(['--json', '--only', 'node-version', fx.root], f.io, t, { env: fx.env, cwd: fx.root });
  const report = JSON.parse(f.stdout());
  assert.equal(check(report, 'node-version').params.version, process.versions.node);
  assert.equal(code, EXIT.OK);
});

// --- git-present -------------------------------------------------------------

test('git-present: fails when git is absent from PATH', async () => {
  const fx = setup({ tools: { git: 'absent' } });
  const { report, code } = await doctor(fx, ['--only', 'git-present']);
  assertCheck(report, 'git-present', 'fail', 'doctor.git_present.missing');
  assert.equal(code, EXIT.FAILURE);
});

test('git-present: a git that exits 0 printing nothing is not proof, it fails', async () => {
  const fx = setup({ tools: { git: 'silent' } });
  const { report } = await doctor(fx, ['--only', 'git-present']);
  assertCheck(report, 'git-present', 'fail', 'doctor.git_present.unrecognised');
});

test('git-present: the real git passes and names its version', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'git-present']);
  const c = assertCheck(report, 'git-present', 'ok', 'doctor.git_present.ok');
  assert.match(c.params.version, /^\d+\.\d+/);
});

// --- default-branch-known ----------------------------------------------------

// Slice C: doctor asks the ONE resolver (src/git.mjs, defaultBranch), so
// "unknown" means what it means to sync and lint: no configured
// vault.default_branch, no <remote>/HEAD, main or master, and no local main
// or master. The remedy is the configuration, which works before the first
// push; `git remote set-head --auto` fails until a branch is published.
// The configuration as the remote's default branch carries it: committed
// and made origin/main, since the resolver reads vault.default_branch from
// there whenever the remote publishes a default branch.
function commitConfig(fx) {
  fixtureGit(fx.gitTop, ['add', 'brain-kit.config.json'], fx.home);
  fixtureGit(fx.gitTop, ['commit', '-q', '-m', 'configuration'], fx.home);
  fixtureGit(fx.gitTop, ['update-ref', 'refs/remotes/origin/main', 'HEAD'], fx.home);
}

test('default-branch-known: warns, naming vault.default_branch and set-head and never the branch checked out, when nothing names a default branch', async () => {
  const fx = setup({ originHead: null });
  fixtureGit(fx.root, ['branch', '-m', 'main', 'curator/today'], fx.home);
  const { report, code } = await doctor(fx, ['--only', 'default-branch-known']);
  const c = assertCheck(report, 'default-branch-known', 'warn', 'doctor.default_branch_known.unset');
  assert.deepEqual(c.params, { file: 'brain-kit.config.json', remote: 'origin', command: 'git remote set-head origin --auto' });
  assert.match(c.message, /vault\.default_branch/);
  assert.doesNotMatch(c.message, /curator/);
  assert.equal(code, EXIT.OK, 'a warning alone never fails the run');
});

test('default-branch-known: before the first push, a local main is the answer, read from refs/heads/main', async () => {
  const fx = setup({ originHead: null });
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  const c = assertCheck(report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
  assert.deepEqual(c.params, { branch: 'main', from: 'refs/heads/main' });
});

test('default-branch-known: vault.default_branch is read from the working tree before anything is published, and from the remote\'s default branch after', async () => {
  const config = baseConfig();
  config.vault.default_branch = 'trunk';
  const before = setup({ originHead: null, config });
  fixtureGit(before.root, ['branch', '-m', 'main', 'work'], before.home);
  const first = assertCheck((await doctor(before, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
  assert.deepEqual(first.params, { branch: 'trunk', from: 'brain-kit.config.json vault.default_branch in the working tree' });
  const after = setup({ config });
  commitConfig(after);
  const second = assertCheck((await doctor(after, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
  assert.deepEqual(second.params, { branch: 'trunk', from: 'brain-kit.config.json vault.default_branch at origin/main' });
  const uncommitted = setup({ config });
  assertCheck((await doctor(uncommitted, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
  assert.equal(check((await doctor(uncommitted, ['--only', 'default-branch-known'])).report, 'default-branch-known').params.branch, 'main',
    'a working-tree value the remote\'s default branch does not carry decides nothing');
});

test('default-branch-known: a vault.default_branch that is not a branch name warns and names it', async () => {
  const config = baseConfig();
  config.vault.default_branch = '--upload-pack=x';
  const fx = setup({ config });
  commitConfig(fx);
  const c = assertCheck((await doctor(fx, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'warn', 'doctor.default_branch_known.config_invalid');
  assert.deepEqual(c.params, { file: 'brain-kit.config.json', name: '--upload-pack=x' });
});

// A real remote on this machine, publishing `branches` (each at the
// vault's commit), added as origin. Built as a bare clone rather than by
// pushing, since the vault's own gate runs on a push.
function withRemote(fx, branches, head = branches[0]) {
  const bare = join(fx.base, 'remote.git');
  fixtureGit(fx.base, ['clone', '-q', '--bare', fx.gitTop, bare], fx.home);
  for (const branch of branches) fixtureGit(bare, ['branch', '-f', branch, 'main'], fx.home);
  fixtureGit(bare, ['symbolic-ref', 'HEAD', `refs/heads/${head}`], fx.home);
  if (!branches.includes('main')) fixtureGit(bare, ['branch', '-D', 'main'], fx.home);
  fixtureGit(fx.gitTop, ['remote', 'add', 'origin', bare], fx.home);
  return bare;
}

test('default-branch-known: a remote that publishes branches but not the default one warns, as sync refuses, never ok', async () => {
  const fx = setup();
  withRemote(fx, ['trunk']);
  const c = assertCheck((await doctor(fx, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'warn', 'doctor.default_branch_known.remote_lacks_branch');
  assert.deepEqual(c.params, {
    remote: 'origin', branch: 'main', published: ['trunk'], head: 'trunk', file: 'brain-kit.config.json', command: 'git remote set-head origin --auto',
  });
});

test('default-branch-known: a remote that publishes the default branch, or nothing yet, is ok', async () => {
  const fx = setup();
  withRemote(fx, ['main', 'trunk']);
  assertCheck((await doctor(fx, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
  const empty = setup();
  fixtureGit(empty.base, ['init', '-q', '--bare', '-b', 'main', join(empty.base, 'empty.git')], empty.home);
  fixtureGit(empty.gitTop, ['remote', 'add', 'origin', join(empty.base, 'empty.git')], empty.home);
  assertCheck((await doctor(empty, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
});

test('default-branch-known: a remote that cannot be asked warns, never ok', async () => {
  const fx = setup();
  fixtureGit(fx.gitTop, ['remote', 'add', 'origin', join(fx.base, 'gone.git')], fx.home);
  const c = assertCheck((await doctor(fx, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'warn', 'doctor.default_branch_known.remote_unverified');
  assert.equal(c.params.branch, 'main');
  assert.equal(c.params.remote, 'origin');
  assert.match(c.params.detail, /^fatal: /);
});

test('default-branch-known: a default branch tracking a branch of this repository warns, as sync refuses', async () => {
  const fx = setup();
  fixtureGit(fx.gitTop, ['config', 'branch.main.remote', '.'], fx.home);
  fixtureGit(fx.gitTop, ['config', 'branch.main.merge', 'refs/heads/trunk'], fx.home);
  const c = assertCheck((await doctor(fx, ['--only', 'default-branch-known'])).report, 'default-branch-known', 'warn', 'doctor.default_branch_known.local_upstream');
  assert.deepEqual(c.params, { branch: 'main', key: 'branch.main.remote' });
});

test('default-branch-known: an origin/HEAD pointing at a branch that does not exist is not known, it warns', async () => {
  const fx = setup({ originHead: 'gone' });
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  assertCheck(report, 'default-branch-known', 'warn', 'doctor.default_branch_known.dangling');
});

test('default-branch-known: passes and names the branch when origin/HEAD resolves', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  const c = assertCheck(report, 'default-branch-known', 'ok', 'doctor.default_branch_known.ok');
  assert.deepEqual(c.params, { branch: 'main', from: 'refs/remotes/origin/HEAD' });
});

// --- hooks-path --------------------------------------------------------------

test('hooks-path: fails when core.hooksPath is unset, a clone with no gate', async () => {
  const fx = setup({ hooksPath: null });
  const { report, code } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.unset');
  assert.equal(code, EXIT.FAILURE);
});

test('hooks-path: fails when core.hooksPath points somewhere other than the vault\'s hook directory', async () => {
  const fx = setup({ hooksPath: '.git/hooks' });
  // A pre-push sitting in the place it points at does not make it the vault's gate.
  copyFileSync(TEMPLATE_HOOK, join(fx.root, '.git', 'hooks', 'pre-push'));
  chmodSync(join(fx.root, '.git', 'hooks', 'pre-push'), 0o755);
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.elsewhere');
});

test('hooks-path: a core.hooksPath set only in the global configuration, pointing elsewhere, fails', async () => {
  const fx = setup({ hooksPath: null });
  const other = join(fx.base, 'other-hooks');
  mkdirSync(other);
  writeFileSync(fx.env.GIT_CONFIG_GLOBAL, `[core]\n\thooksPath = ${other}\n`);
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.elsewhere');
});

test('hooks-path: an empty core.hooksPath value fails', async () => {
  const fx = setup({ hooksPath: '' });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.unset');
});

test('hooks-path: an absolute core.hooksPath naming the vault\'s own hook directory passes', async () => {
  const fx = setup({ hooksPath: null });
  fixtureGit(fx.root, ['config', 'core.hooksPath', join(fx.root, '.githooks')], fx.home);
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'ok', 'doctor.hooks_path.ok');
});

test('hooks-path: fails when the hook itself is absent, and names the command that installs it', async () => {
  const fx = setup({ hook: 'absent' });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  const c = assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.hook_missing');
  assert.equal(c.params.command, 'brain-kit update --install-hook');
  assert.ok(c.message.endsWith('Run: brain-kit update --install-hook'), c.message);
});

// A directory above the vault that is a symbolic link gives the vault two
// spellings; git names the physical one, the person may reach the other.
// A hook directory that does not exist was compared as written, so the
// vault's own was called "elsewhere" and the remedy named was the wrong
// one. On macOS every temporary directory is reached this way (/var leads
// to /private/var); the link here makes the same case on any machine.
test('hooks-path: a vault reached through a link, with no hook directory at all, is missing its hook, never pointing elsewhere', async () => {
  const fx = setup({ hook: 'absent' });
  const link = join(fx.base, 'link to the vault');
  symlinkSync(fx.root, link);
  const { report } = await doctor({ ...fx, root: link }, ['--only', 'hooks-path']);
  const c = assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.hook_missing');
  assert.equal(c.params.command, 'brain-kit update --install-hook');
});

test('hooks-path: with neither core.hooksPath nor a hook, the remedy is the command that installs both, not a hooksPath that leads to the next failure', async () => {
  const fx = setup({ hook: 'absent', hooksPath: null });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  const c = assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.unset_no_hook');
  assert.equal(c.params.command, 'brain-kit update --install-hook');
});

// --- manifest-valid -----------------------------------------------------------

test('manifest-valid: fails when the manifest is missing, and when it cannot be read, the states update refuses', async () => {
  let fx = setup({ manifest: null });
  let r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'fail', 'doctor.manifest_valid.missing');
  assert.equal(r.code, EXIT.FAILURE);
  for (const text of ['', 'not json', '{"files": []}', '{"lang": "en", "files": [{"path": "../x", "sha256": "0", "class": "managed"}]}']) {
    fx = setup({ manifest: text });
    r = await doctor(fx, ['--only', 'manifest-valid']);
    assertCheck(r.report, 'manifest-valid', 'fail', 'doctor.manifest_valid.unreadable');
    assert.equal(r.code, EXIT.FAILURE, text);
  }
  fx = setup({ manifest: null });
  mkdirSync(join(fx.root, '.brain-kit', 'manifest.json'), { recursive: true });
  r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'fail', 'doctor.manifest_valid.unreadable');
});

test('manifest-valid: accepts the shape init and adopt write (no hash on a seeded entry) and an older one with seeded hashes, and fails a managed entry with none', async () => {
  let fx = setup();
  let r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'ok', 'doctor.manifest_valid.ok');
  fx = setup({ manifest: JSON.stringify({ lang: 'en', files: [{ path: 'index.md', sha256: 'b'.repeat(64), class: 'seeded' }] }) });
  r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'ok', 'doctor.manifest_valid.ok');
  fx = setup({ manifest: JSON.stringify({ lang: 'en', files: [{ path: '.githooks/pre-push', class: 'managed' }] }) });
  r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'fail', 'doctor.manifest_valid.unreadable');
});

test('manifest-valid: warns when the manifest language differs from the configuration\'s, or the engine is older than kit_version', async () => {
  const other = JSON.stringify({ lang: 'pt-BR', files: [{ path: 'index.md', class: 'seeded' }] });
  let fx = setup({ manifest: other });
  let r = await doctor(fx, ['--only', 'manifest-valid']);
  const c = assertCheck(r.report, 'manifest-valid', 'warn', 'doctor.manifest_valid.lang_differs');
  assert.deepEqual(c.params, { recorded: 'pt-BR', configured: 'en' });
  assert.equal(r.code, EXIT.OK);
  fx = setup({ config: { ...baseConfig(), kit_version: '999.0.0' } });
  r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'warn', 'doctor.manifest_valid.kit_older');
  fx = setup({ config: { ...baseConfig(), kit_version: 'not-a-version' } });
  r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'warn', 'doctor.manifest_valid.kit_older');
  // An engine NEWER than kit_version is what update fixes, not a refusal.
  fx = setup({ config: { ...baseConfig(), kit_version: '0.0.0' } });
  r = await doctor(fx, ['--only', 'manifest-valid']);
  assertCheck(r.report, 'manifest-valid', 'ok', 'doctor.manifest_valid.ok');
});

test('hooks-path: fails when the hook is not executable, because git skips it', async () => {
  const fx = setup({ hookMode: 0o644 });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.hook_not_executable');
});

test('hooks-path: fails when the hook is an empty file, which refuses nothing', async () => {
  const fx = setup({ hook: 'empty' });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.hook_empty');
});

test('hooks-path: fails when the hook path is a directory, not a file', async () => {
  const fx = setup({ hook: 'absent' });
  mkdirSync(join(fx.root, '.githooks', 'pre-push'), { recursive: true });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.hook_missing');
});

test('hooks-path: fails when the vault is not a git repository', async () => {
  const fx = setup({ gitRepo: false });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.not_a_repo');
});

test('hooks-path: passes with the relative .githooks init writes and the template hook in place', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'ok', 'doctor.hooks_path.ok');
});

// --- config-valid ------------------------------------------------------------

test('config-valid: fails on a configuration the schema rejects', async () => {
  const config = baseConfig();
  config.lang = 'xx';
  const fx = setup({ config });
  const { report, code } = await doctor(fx, ['--only', 'config-valid']);
  assertCheck(report, 'config-valid', 'fail', 'doctor.config_valid.invalid');
  assert.equal(code, EXIT.FAILURE);
});

test('config-valid: fails on a machine-only key, naming where it sits', async () => {
  const config = baseConfig();
  config.curate.notify_command = ['notify-send', 'x'];
  const fx = setup({ config });
  const { report } = await doctor(fx, ['--only', 'config-valid']);
  const c = assertCheck(report, 'config-valid', 'fail', 'doctor.config_valid.machine_key');
  assert.deepEqual(c.params.keys, ['$.curate.notify_command']);
});

test('config-valid: fails on a configuration that is not JSON', async () => {
  const fx = setup({ configText: '{ "kit_version": ' });
  const { report } = await doctor(fx, ['--only', 'config-valid']);
  assertCheck(report, 'config-valid', 'fail', 'doctor.config_valid.unreadable');
});

test('config-valid: passes on a valid configuration', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'config-valid']);
  assertCheck(report, 'config-valid', 'ok', 'doctor.config_valid.ok');
});

test('config-valid: fails on an allow rule that grants a scoped tool with no scope, naming the setting and each rule; an explicit scope passes', async () => {
  for (const [extra, rules] of [[['Read'], 'Read'], [['Bash(*)', 'Edit()'], 'Bash(*), Edit()'], [['Write(./**),Grep'], 'Grep']]) {
    const config = baseConfig();
    config.curate.allowed_tools_extra = extra;
    const fx = setup({ config });
    const { report, code } = await doctor(fx, ['--only', 'config-valid']);
    const c = assertCheck(report, 'config-valid', 'fail', 'doctor.config_valid.unscoped_tool');
    assert.deepEqual([c.params.setting, c.params.rules], ['curate.allowed_tools_extra', rules]);
    assert.match(c.message, /curate refuses to start/);
    assert.equal(code, EXIT.FAILURE);
  }
  const config = baseConfig();
  config.curate.allowed_tools_extra = ['Read(//**)', 'mcp__x__y'];
  const { report } = await doctor(setup({ config }), ['--only', 'config-valid']);
  assertCheck(report, 'config-valid', 'ok', 'doctor.config_valid.ok');
});

// --- machine-valid -----------------------------------------------------------

test('machine-valid: fails when machine.json is missing', async () => {
  const fx = setup({ writeMachine: false });
  const { report, code } = await doctor(fx, ['--only', 'machine-valid']);
  const c = assertCheck(report, 'machine-valid', 'fail', 'doctor.machine_valid.missing');
  assert.equal(c.params.file, fx.machineFile);
  assert.equal(code, EXIT.FAILURE);
});

test('machine-valid: fails when machine.json is invalid against its schema', async () => {
  const fx = setup({ machine: { vault_id: 'Not Valid' } });
  const { report } = await doctor(fx, ['--only', 'machine-valid']);
  assertCheck(report, 'machine-valid', 'fail', 'doctor.machine_valid.invalid');
});

test('machine-valid: fails on a transcripts_dir holding a character no read rule can carry, naming it', async () => {
  const fx = setup({ machine: { transcripts_dir: '~/Sessões (cópia)' } });
  const { report } = await doctor(fx, ['--only', 'machine-valid']);
  const c = assertCheck(report, 'machine-valid', 'fail', 'doctor.machine_valid.invalid');
  assert.match(JSON.stringify(c.params), /transcripts_dir: must not hold \( \)/);
});

test('machine-valid: fails when machine.json is not JSON', async () => {
  const fx = setup({ machineText: 'not json' });
  const { report } = await doctor(fx, ['--only', 'machine-valid']);
  assertCheck(report, 'machine-valid', 'fail', 'doctor.machine_valid.unreadable');
});

test('machine-valid: warns when canonical_path differs from the vault\'s real path', async () => {
  const fx = setup({ machine: { canonical_path: '/home/ana/somewhere-else' } });
  const { report, code } = await doctor(fx, ['--only', 'machine-valid']);
  const c = assertCheck(report, 'machine-valid', 'warn', 'doctor.machine_valid.canonical_differs');
  assert.equal(c.params.actual, realpathSync(fx.root));
  assert.equal(code, EXIT.OK);
});

test('machine-valid: a relative canonical_path is not the real path, it warns', async () => {
  const fx = setup({ machine: { canonical_path: VAULT_NAME } });
  const { report } = await doctor(fx, ['--only', 'machine-valid']);
  assertCheck(report, 'machine-valid', 'warn', 'doctor.machine_valid.canonical_differs');
});

test('machine-valid: passes on a valid machine.json recording the real path', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'machine-valid']);
  assertCheck(report, 'machine-valid', 'ok', 'doctor.machine_valid.ok');
});

// --- state-dir-resolves ------------------------------------------------------

// The vault reached through a symbolic link. `linkState` is where the
// state directory used to be derived from the linked path (the vault
// directory's name and a hash of the path as given); stateDirFor now
// derives it from the real path, whatever path reached the vault.
function setupThroughLink({ machineUnder }) {
  const fx = setup({ writeMachine: false });
  const link = join(fx.base, 'link to brain');
  symlinkSync(fx.root, link);
  const real = realpathSync(fx.root);
  const linkState = join(fx.env.XDG_STATE_HOME, 'brain-kit', `link to brain-${createHash('sha256').update(link).digest('hex').slice(0, 8)}`);
  const realState = stateDirFor(real, fx.env);
  assert.equal(stateDirFor(link, fx.env), realState, 'through the link, the state directory is the real path\'s');
  assert.notEqual(linkState, realState, 'the old derivation must differ for this test to mean anything');
  const target = machineUnder === 'real' ? realState : linkState;
  mkdirSync(target, { recursive: true });
  chmodSync(target, 0o700);
  const file = join(target, 'machine.json');
  writeFileSync(file, JSON.stringify({
    vault_id: 'ana-brain', canonical_path: real, claude_bin: 'claude',
    paths: { watermark: 'watermark.json', last_run: 'last-run.json', log_dir: 'logs' },
  }));
  chmodSync(file, 0o600);
  return { ...fx, root: link, real, linkState, realState };
}

test('state-dir-resolves: passes through a symlink, because the state directory is derived from the real path', async () => {
  const fx = setupThroughLink({ machineUnder: 'real' });
  const { report } = await doctor(fx, ['--only', 'state-dir-resolves,machine-valid']);
  const c = assertCheck(report, 'state-dir-resolves', 'ok', 'doctor.state_dir_resolves.ok');
  assert.equal(c.params.dir, fx.realState);
  assertCheck(report, 'machine-valid', 'ok');
});

test('state-dir-resolves: a machine.json under the directory the linked path alone would name is not where anything looks', async () => {
  const fx = setupThroughLink({ machineUnder: 'link' });
  const { report, code } = await doctor(fx, ['--only', 'state-dir-resolves']);
  const c = assertCheck(report, 'state-dir-resolves', 'fail', 'doctor.state_dir_resolves.none');
  assert.equal(c.params.dir, fx.realState);
  assert.equal(code, EXIT.FAILURE);
});

test('hooks-path: a vault reached through a symlink still finds its gate, since git reports the real top level', async () => {
  const fx = setupThroughLink({ machineUnder: 'link' });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'ok', 'doctor.hooks_path.ok');
});

test('state-dir-resolves: fails when neither derivation finds machine.json', async () => {
  const fx = setup({ writeMachine: false });
  const { report } = await doctor(fx, ['--only', 'state-dir-resolves']);
  assertCheck(report, 'state-dir-resolves', 'fail', 'doctor.state_dir_resolves.none');
});

test('state-dir-resolves: a directory named machine.json is not the machine file', async () => {
  const fx = setup({ writeMachine: false });
  mkdirSync(fx.machineFile, { recursive: true });
  const { report } = await doctor(fx, ['--only', 'state-dir-resolves']);
  assertCheck(report, 'state-dir-resolves', 'fail', 'doctor.state_dir_resolves.none');
});

test('state-dir-resolves and machine-valid honour BRAIN_KIT_STATE_DIR', async () => {
  const fx = setup({ writeMachine: false });
  const pinned = join(fx.base, 'pinned-state');
  mkdirSync(pinned, { mode: 0o700 });
  chmodSync(pinned, 0o700);
  writeFileSync(join(pinned, 'machine.json'), JSON.stringify({
    vault_id: 'ana-brain', canonical_path: realpathSync(fx.root), claude_bin: 'claude',
    paths: { watermark: 'watermark.json', last_run: 'last-run.json', log_dir: 'logs' },
  }));
  chmodSync(join(pinned, 'machine.json'), 0o600);
  const env = { ...fx.env, BRAIN_KIT_STATE_DIR: pinned };
  const { report } = await doctor(fx, ['--only', 'state-dir-resolves,machine-valid,state-dir-mode'], { env });
  for (const c of report.checks) assert.equal(c.status, 'ok', JSON.stringify(c));
  assert.equal(check(report, 'machine-valid').params.file, join(pinned, 'machine.json'));
});

// --- digest-dir (fix round 1 of 01/10/2026, Important 5) -------------------------

test('digest-dir: passes where a round can grant its digests by exact path, and fails, naming the remedy that reaches the scheduled round, where it cannot', async () => {
  const fx = setup();
  let { report, code } = await doctor(fx, ['--only', 'digest-dir']);
  let c = assertCheck(report, 'digest-dir', 'ok', 'doctor.digest_dir.ok');
  assert.equal(c.params.dir, join(fx.stateDir, 'digests'));
  assert.equal(code, EXIT.OK);
  // A state directory whose path holds ( ): as one derived from a vault
  // folder named that way.
  const unsafe = join(fx.base, 'state (copy)');
  mkdirSync(unsafe, { mode: 0o700 });
  chmodSync(unsafe, 0o700);
  writeFileSync(join(unsafe, 'machine.json'), readFileSync(fx.machineFile));
  chmodSync(join(unsafe, 'machine.json'), 0o600);
  ({ report, code } = await doctor(fx, ['--only', 'digest-dir'], { env: { ...fx.env, BRAIN_KIT_STATE_DIR: unsafe } }));
  c = assertCheck(report, 'digest-dir', 'fail', 'doctor.digest_dir.unsafe');
  assert.deepEqual(c.params, {
    dir: join(unsafe, 'digests'), characters: '( )', vault: fx.root, register: 'brain-kit machine register --from <old path>', install: 'brain-kit schedule install',
  });
  assert.equal(code, EXIT.FAILURE);
  for (const lang of ['en', 'pt-BR']) {
    const text = createTranslator(lang)(c.messageKey, c.params);
    assert.ok(text.includes('state_dir') && text.includes('BRAIN_KIT_STATE_DIR') && text.includes('brain-kit schedule install'), `${lang}: ${text}`);
  }
});

test('digest-dir: a vault whose curator is turned off has nothing to grant', async () => {
  const config = baseConfig();
  config.curate.enabled = false;
  const fx = setup({ config });
  const { report } = await doctor(fx, ['--only', 'digest-dir']);
  assertCheck(report, 'digest-dir', 'ok', 'doctor.curate.disabled');
});

// --- state-dir-mode ----------------------------------------------------------

test('state-dir-mode: fails when the state directory is not 0700', async () => {
  const fx = setup({ dirMode: 0o755 });
  const { report, code } = await doctor(fx, ['--only', 'state-dir-mode']);
  const c = assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.dir_mode');
  assert.equal(c.params.mode, '0755');
  assert.equal(code, EXIT.FAILURE);
});

test('state-dir-mode: fails when the state directory is 0750, open to its group', async () => {
  const fx = setup({ dirMode: 0o750 });
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.dir_mode');
});

test('state-dir-mode: fails when machine.json is not 0600', async () => {
  const fx = setup({ fileMode: 0o644 });
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  const c = assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.file_mode');
  assert.equal(c.params.mode, '0644');
});

test('state-dir-mode: fails when the state directory does not exist', async () => {
  const fx = setup({ writeMachine: false });
  assert.equal(existsSync(fx.stateDir), false);
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.dir_missing');
});

test('state-dir-mode: fails when the state directory exists but machine.json does not', async () => {
  const fx = setup({ writeMachine: false });
  mkdirSync(fx.stateDir, { recursive: true, mode: 0o700 });
  chmodSync(fx.stateDir, 0o700);
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.file_missing');
});

test('state-dir-mode: fails when machine.json is a directory, not a file', async () => {
  const fx = setup({ writeMachine: false });
  mkdirSync(fx.machineFile, { recursive: true });
  chmodSync(fx.stateDir, 0o700);
  chmodSync(fx.machineFile, 0o600);
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.file_missing');
});

test('state-dir-mode: fails when the state directory path is a file', async () => {
  const fx = setup({ writeMachine: false });
  mkdirSync(join(fx.stateDir, '..'), { recursive: true });
  writeFileSync(fx.stateDir, '');
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.dir_missing');
});

test('state-dir-mode: passes at 0700 and 0600', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'state-dir-mode']);
  assertCheck(report, 'state-dir-mode', 'ok', 'doctor.state_dir_mode.ok');
});

// --- kit-version -------------------------------------------------------------

test('kit-version: warns when the configuration\'s kit_version differs from the running engine', async () => {
  const config = baseConfig();
  config.kit_version = '0.0.0-older';
  const fx = setup({ config });
  const { report, code } = await doctor(fx, ['--only', 'kit-version']);
  const c = assertCheck(report, 'kit-version', 'warn', 'doctor.kit_version.differs');
  assert.equal(c.params.configured, '0.0.0-older');
  assert.equal(c.params.running, kitVersion());
  assert.equal(code, EXIT.OK);
});

test('kit-version: a configuration it cannot read is not a match, it warns', async () => {
  const fx = setup({ configText: 'nope' });
  const { report } = await doctor(fx, ['--only', 'kit-version']);
  assertCheck(report, 'kit-version', 'warn', 'doctor.kit_version.unknown');
});

test('kit-version: passes when the versions match', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'kit-version']);
  assertCheck(report, 'kit-version', 'ok', 'doctor.kit_version.ok');
});

// --- gh-present --------------------------------------------------------------

test('gh-present: warns when gh is absent, saying plainly that it is not installed, because propose will need it', async () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const { report, code } = await doctor(fx, ['--only', 'gh-present']);
  const c = assertCheck(report, 'gh-present', 'warn', 'doctor.gh_present.not_installed');
  assert.match(c.message, /gh is not installed/);
  assert.equal(code, EXIT.OK);
});

test('gh-present: a gh that exits 0 printing nothing is not proof, it warns', async () => {
  const fx = setup({ tools: { gh: 'silent' } });
  const { report } = await doctor(fx, ['--only', 'gh-present']);
  assertCheck(report, 'gh-present', 'warn', 'doctor.gh_present.unrecognised');
});

test('gh-present: a gh that exits non-zero warns', async () => {
  const fx = setup({ tools: { gh: 'broken' } });
  const { report } = await doctor(fx, ['--only', 'gh-present']);
  assertCheck(report, 'gh-present', 'warn', 'doctor.gh_present.missing');
});

test('gh-present: passes and names the version', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'gh-present']);
  const c = assertCheck(report, 'gh-present', 'ok', 'doctor.gh_present.ok');
  assert.equal(c.params.version, '2.40.1');
});

// --- gh-auth -----------------------------------------------------------------
//
// gh-present says a gh is there; only `gh auth status` says it can open a
// pull request. A logged-out gh answered "ok gh-present" and the first
// `propose` then ended exit 3 (the stranger's M5, 01/10/2026).

function recordingGh(fx, exitCode) {
  const log = join(fx.base, 'gh-calls.txt');
  writeScript(join(fx.toolsDir, 'gh'), `echo "$*" >> "${log}"\ncase "$1" in\n  auth) echo "github.com" ; echo "  Logged in to github.com account ana (keyring)"; exit ${exitCode} ;;\nesac\necho "gh version 2.40.1 (2026-01-01)"`);
  return log;
}

test('gh-auth: a gh that exits 0 for the vault\'s host is ok, and the question asked is exactly "auth status --hostname <host>"', async () => {
  const fx = setup();
  const log = recordingGh(fx, 0);
  const { report, code } = await doctor(fx, ['--only', 'gh-auth']);
  assertCheck(report, 'gh-auth', 'ok', 'doctor.gh_auth.ok');
  assert.equal(code, EXIT.OK);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['auth status --hostname github.com']);
});

test('gh-auth: a gh that exits non-zero for the host fails, quoting gh\'s own sentence and naming gh auth login for that host', async () => {
  const fx = setup({ tools: { gh: 'loggedOut' } });
  const { report, code } = await doctor(fx, ['--only', 'gh-present,gh-auth']);
  assertCheck(report, 'gh-present', 'ok', 'doctor.gh_present.ok');
  const c = assertCheck(report, 'gh-auth', 'fail', 'doctor.gh_auth.problem');
  assert.equal(c.params.status, 1);
  assert.equal(c.params.host, 'github.com');
  assert.equal(c.params.command, 'gh auth login --hostname github.com');
  assert.match(c.message, /gh auth login --hostname github\.com/);
  assert.match(c.message, /You are not logged into any GitHub hosts/);
  assert.doesNotMatch(c.message, /cannot open a pull request|is logged out/, 'it claims only what gh said');
  assert.equal(code, EXIT.FAILURE);
});

// A gh holding two accounts, one stale, exits 1 for `gh auth status` asked
// about everything, and the vault's own host may be perfectly fine. The
// question is asked about the host the vault uses, read from its origin.
function hostAwareGh(fx, okHost) {
  const log = join(fx.base, 'gh-calls.txt');
  writeScript(join(fx.toolsDir, 'gh'), `echo "$*" >> "${log}"\ncase "$*" in\n  "auth status --hostname ${okHost}") echo "${okHost}"; echo "  Logged in to ${okHost} account ana (keyring)"; exit 0 ;;\n  auth*) echo "github.com" >&2; echo "  X Failed to log in to github.com account old (keyring)" >&2; exit 1 ;;\nesac\necho "gh version 2.40.1 (2026-01-01)"`);
  return log;
}

function addOrigin(fx, url) {
  fixtureGit(fx.gitTop, ['remote', 'add', 'origin', url], fx.home);
}

test('gh-auth: a stale account elsewhere does not fail the vault\'s own host: only that host is asked about', async () => {
  const fx = setup();
  const log = hostAwareGh(fx, 'github.com');
  const { report, code } = await doctor(fx, ['--only', 'gh-auth']);
  assertCheck(report, 'gh-auth', 'ok', 'doctor.gh_auth.ok');
  assert.equal(code, EXIT.OK);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['auth status --hostname github.com']);
});

test('gh-auth: the host is read from the origin remote, in each form a url can have, and is github.com when there is no origin', async () => {
  for (const [url, host] of [
    ['https://ghe.example.com/ana/brain.git', 'ghe.example.com'],
    [`ssh://git${AT}ghe.example.com:2222/ana/brain.git`, 'ghe.example.com'],
    [`git${AT}ghe.example.com:ana/brain.git`, 'ghe.example.com'],
    [`git${AT}github.com:ana/brain.git`, 'github.com'],
    [null, 'github.com'],
  ]) {
    const fx = setup();
    if (url !== null) addOrigin(fx, url);
    const log = hostAwareGh(fx, host);
    const { report } = await doctor(fx, ['--only', 'gh-auth']);
    assertCheck(report, 'gh-auth', 'ok', 'doctor.gh_auth.ok');
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [`auth status --hostname ${host}`], String(url));
  }
});

test('gh-auth: a problem on the vault\'s own host fails, naming that host, quoting gh, and naming gh auth login for it', async () => {
  const fx = setup();
  addOrigin(fx, `git${AT}ghe.example.com:ana/brain.git`);
  hostAwareGh(fx, 'github.com');
  const { report, code } = await doctor(fx, ['--only', 'gh-auth']);
  const c = assertCheck(report, 'gh-auth', 'fail', 'doctor.gh_auth.problem');
  assert.equal(c.params.host, 'ghe.example.com');
  assert.equal(c.params.detail, 'X Failed to log in to github.com account old (keyring)');
  assert.match(c.message, /gh auth login --hostname ghe\.example\.com/);
  assert.equal(code, EXIT.FAILURE);
});

test('gh-auth: a gh that does not finish (a timeout) is a warning that the login was not verified, never a failure of the login', async () => {
  const fx = setup();
  writeScript(join(fx.toolsDir, 'gh'), 'case "$1" in\n  auth) exec node -e "setTimeout(() => {}, 5000)" ;;\nesac\necho "gh version 2.40.1 (2026-01-01)"');
  const { report, code } = await doctor(fx, ['--only', 'gh-auth'], { ghTimeoutMs: 300 });
  const c = assertCheck(report, 'gh-auth', 'warn', 'doctor.gh_auth.unverified');
  assert.equal(c.params.host, 'github.com');
  assert.equal(c.params.error, 'ETIMEDOUT');
  assert.match(c.message, /did not finish \(ETIMEDOUT\)/);
  assert.doesNotMatch(c.message, /log in|logged/i, 'no claim about the login');
  assert.equal(code, EXIT.OK);
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'gh-auth'], f.io, t, { env: fx.env, cwd: fx.root, ghTimeoutMs: 300 });
  assert.match(f.stdout(), /aviso\s+gh-auth\s+.*não terminou \(ETIMEDOUT\)/);
});

test('gh-auth: with the same gh, a full doctor run fails on gh-auth alone', async () => {
  const fx = setup({ tools: { gh: 'loggedOut' } });
  const { report, code } = await doctor(fx);
  assert.deepEqual(report.checks.filter((c) => c.status === 'fail').map((c) => c.id), ['gh-auth']);
  assert.equal(code, EXIT.FAILURE);
});

test('gh-auth: with no gh it is skipped, pointing to gh-present, and does not report the same absence twice', async () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const { report, code } = await doctor(fx, ['--only', 'gh-present,gh-auth']);
  assertCheck(report, 'gh-present', 'warn', 'doctor.gh_present.not_installed');
  const c = assertCheck(report, 'gh-auth', 'ok', 'doctor.gh_auth.skipped');
  assert.match(c.message, /gh-present/);
  assert.equal(code, EXIT.OK);
});

test('gh-auth: a gh that exits 0 for auth status is logged in; that it is a real gh is gh-present\'s question, not asked twice', async () => {
  const fx = setup({ tools: { gh: 'silent' } });
  const { report } = await doctor(fx, ['--only', 'gh-present,gh-auth']);
  assertCheck(report, 'gh-present', 'warn', 'doctor.gh_present.unrecognised');
  assertCheck(report, 'gh-auth', 'ok', 'doctor.gh_auth.ok');
});

test('gh-auth: the Portuguese pack names gh auth login too', async () => {
  const fx = setup({ tools: { gh: 'loggedOut' } });
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'gh-auth'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.match(f.stdout(), /falha\s+gh-auth\s+.*saiu com 1.*entre com: gh auth login --hostname github\.com/);
  assert.doesNotMatch(f.stdout(), /\{[a-z_]+\}/);
});

test('gh-auth is a known id for --only, listed where an unknown id is refused', async () => {
  const fx = setup();
  const r = await doctor(fx, ['--only', 'gh-auht']);
  assert.equal(r.code, EXIT.USAGE);
  assert.match(r.stderr, /gh-auth/);
});

// --- claude-present ----------------------------------------------------------

test('claude-present: warns when the configured claude_bin is on no path', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const { report, code } = await doctor(fx, ['--only', 'claude-present']);
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.not_found');
  assert.equal(code, EXIT.OK);
});

test('claude-present: a claude that exits 0 printing nothing is not proof, it warns', async () => {
  const fx = setup({ tools: { claude: 'silent' } });
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.unrecognised');
});

test('claude-present: a claude that resolves but will not run (a stub) warns', async () => {
  const fx = setup({ tools: { claude: 'broken' } });
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.failed');
});

test('claude-present: a file named like claude on PATH that is not executable does not resolve', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  writeFileSync(join(fx.toolsDir, 'claude'), '#!/bin/sh\necho "1.2.3 (Claude Code)"\n');
  chmodSync(join(fx.toolsDir, 'claude'), 0o644);
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.not_found');
});

test('claude-present: an absolute claude_bin that exists passes, and one that does not warns', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const elsewhere = join(fx.base, 'opt bin');
  mkdirSync(elsewhere);
  const good = writeScript(join(elsewhere, 'claude'), SCRIPTS.claude.ok);
  writeFileSync(fx.machineFile, JSON.stringify({ ...JSON.parse(readFileSync(fx.machineFile, 'utf8')), claude_bin: good }));
  let r = await doctor(fx, ['--only', 'claude-present']);
  const c = assertCheck(r.report, 'claude-present', 'ok', 'doctor.claude_present.ok');
  assert.equal(c.params.bin, good);
  writeFileSync(fx.machineFile, JSON.stringify({ ...JSON.parse(readFileSync(fx.machineFile, 'utf8')), claude_bin: join(elsewhere, 'nope') }));
  r = await doctor(fx, ['--only', 'claude-present']);
  assertCheck(r.report, 'claude-present', 'warn', 'doctor.claude_present.not_found');
});

test('claude-present: resolves through the machine\'s path_extra, with ~ read from HOME', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const extra = join(fx.home, '.npm-global', 'bin');
  mkdirSync(extra, { recursive: true });
  writeScript(join(extra, 'claude'), SCRIPTS.claude.ok);
  writeFileSync(fx.machineFile, JSON.stringify({ ...JSON.parse(readFileSync(fx.machineFile, 'utf8')), path_extra: ['~/.npm-global/bin'] }));
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  const c = assertCheck(report, 'claude-present', 'ok', 'doctor.claude_present.ok');
  assert.equal(c.params.bin, join(extra, 'claude'));
});

test('claude-present: with no readable machine.json there is no claude_bin to resolve, it warns', async () => {
  const fx = setup({ writeMachine: false });
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.unknown');
});

test('claude-present: passes with a claude on PATH that prints a version', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  const c = assertCheck(report, 'claude-present', 'ok', 'doctor.claude_present.ok');
  assert.equal(c.params.version, '1.2.3');
});

// --- gitignore-node-modules --------------------------------------------------

test('gitignore-node-modules: warns when node_modules/ is not ignored, naming the false refusal it causes', async () => {
  const fx = setup({ gitignore: '' });
  const { report, code } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  const c = assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.not_ignored');
  assert.match(c.message, /secrets/);
  assert.match(c.message, /do not exist/);
  assert.equal(code, EXIT.OK);
});

test('gitignore-node-modules: warns when there is no .gitignore at all', async () => {
  const fx = setup({ gitignore: null });
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.not_ignored');
});

test('gitignore-node-modules: outside a git repository the question has no answer, it warns', async () => {
  const fx = setup({ gitRepo: false });
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.unknown');
});

test('gitignore-node-modules: passes with node_modules/ ignored, and with the bare name ignored', async () => {
  let fx = setup();
  let r = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(r.report, 'gitignore-node-modules', 'ok', 'doctor.gitignore_node_modules.ok');
  fx = setup({ gitignore: 'node_modules\n' });
  r = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(r.report, 'gitignore-node-modules', 'ok', 'doctor.gitignore_node_modules.ok');
});

// --- a git whose status and output disagree ----------------------------------
//
// Each check that runs git reads the status AND the output. The real git
// never lets the two disagree, so a check could quietly lean on one alone
// and every test above would stay green. These scripted gits make them
// disagree, one clause at a time. The vault's real path reaches a script
// through the environment, never through the script's text, because it
// carries both quote characters.

// A case that git feeds on standard input reads it all first, as the real
// git does, with the shell's own `read` (PATH holds no `cat`): a script
// that exits without reading can make the writer see a broken pipe, and
// the answer would then depend on timing.
function scriptedGit(cases) {
  const lines = ['case "$1 $2" in'];
  for (const [match, body] of Object.entries(cases)) lines.push(`  "${match}") ${body};;`);
  lines.push('esac', 'exit 0');
  return { script: lines.join('\n') };
}

test('default-branch-known: a rev-parse that exits 0 printing no commit is not proof the branch exists', async () => {
  const fx = setup({
    tools: { git: scriptedGit({ 'symbolic-ref -q': 'echo refs/remotes/origin/main; exit 0', 'rev-parse --verify': 'exit 0' }) },
  });
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  assertCheck(report, 'default-branch-known', 'warn', 'doctor.default_branch_known.dangling');
});

test('default-branch-known: a rev-parse that prints a commit but exits non-zero is not proof either', async () => {
  const fx = setup({
    tools: { git: scriptedGit({ 'symbolic-ref -q': 'echo refs/remotes/origin/main; exit 0', 'rev-parse --verify': `echo ${'a'.repeat(40)}; exit 1` }) },
  });
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  assertCheck(report, 'default-branch-known', 'warn', 'doctor.default_branch_known.dangling');
});

test('hooks-path: a top level printed by a git that exits non-zero is not a repository', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'rev-parse --show-toplevel': 'printf "%s\\n" "$FAKE_TOP"; exit 128', 'config --type=path': 'echo .githooks; exit 0' }) } });
  const env = { ...fx.env, FAKE_TOP: realpathSync(fx.root) };
  const { report } = await doctor(fx, ['--only', 'hooks-path'], { env });
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.not_a_repo');
});

test('hooks-path: a top level that is not an absolute path is not a repository', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'rev-parse --show-toplevel': 'echo somewhere; exit 0', 'config --type=path': 'echo .githooks; exit 0' }) } });
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.not_a_repo');
});

test('hooks-path: a core.hooksPath git cannot read (status other than 0 or 1) is not a pass', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'rev-parse --show-toplevel': 'printf "%s\\n" "$FAKE_TOP"; exit 0', 'config --type=path': 'echo .githooks; exit 2' }) } });
  const env = { ...fx.env, FAKE_TOP: realpathSync(fx.root) };
  const { report } = await doctor(fx, ['--only', 'hooks-path'], { env });
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.unreadable');
});

test('hooks-path: the scripted git answering like the real one passes, so the tests above isolate one clause each', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'rev-parse --show-toplevel': 'printf "%s\\n" "$FAKE_TOP"; exit 0', 'config --type=path': 'echo .githooks; exit 0' }) } });
  const env = { ...fx.env, FAKE_TOP: realpathSync(fx.root) };
  const { report } = await doctor(fx, ['--only', 'hooks-path'], { env });
  assertCheck(report, 'hooks-path', 'ok', 'doctor.hooks_path.ok');
});

test('gitignore-node-modules: git printing the path back while exiting 1 is not ignored', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' .gitignore 1 node_modules/ node_modules/; exit 1" }) } });
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.not_ignored');
});

test('gitignore-node-modules: git printing the path back with exit 0 passes, so the test above isolates the status', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' .gitignore 1 node_modules/ node_modules/; exit 0" }) } });
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'ok');
});

// --- paths resolved against the working directory ---------------------------
//
// A relative path is resolved against wherever the process happens to be,
// which is how a wrong answer can look right on the one machine that
// tested it. Each test below stands in the one directory where the
// relative reading WOULD match, and requires the check to refuse it anyway.

async function inDirectory(dir, fn) {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(before);
  }
}

test('machine-valid: a relative canonical_path is refused even from the directory where it would resolve to the real path', async () => {
  const fx = setup({ machine: { canonical_path: VAULT_NAME } });
  const parent = join(realpathSync(fx.root), '..');
  const { report } = await inDirectory(parent, () => doctor(fx, ['--only', 'machine-valid']));
  assertCheck(report, 'machine-valid', 'warn', 'doctor.machine_valid.canonical_differs');
});

test('claude-present: a relative PATH entry does not resolve claude, even from the directory holding one', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const here = join(fx.base, 'here');
  mkdirSync(here);
  writeScript(join(here, 'claude'), SCRIPTS.claude.ok);
  const env = { ...fx.env, PATH: `.${delimiter}${delimiter}${fx.toolsDir}` };
  const { report } = await inDirectory(here, () => doctor(fx, ['--only', 'claude-present'], { env }));
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.not_found');
});

// --- fix round 1 ---------------------------------------------------------------

test('every git probe ignores GIT_DIR: a vault with no hooksPath is not reported gated by another repository\'s', async () => {
  const fx = setup({ hooksPath: null });
  // Another repository, configured the way every brain-kit vault is.
  const other = join(fx.base, 'other repo');
  mkdirSync(other);
  fixtureGit(other, ['init', '-q', '-b', 'main', '.'], fx.home);
  fixtureGit(other, ['config', 'core.hooksPath', '.githooks'], fx.home);
  const env = { ...fx.env, GIT_DIR: join(other, '.git') };
  const { report, code } = await doctor(fx, ['--only', 'hooks-path,default-branch-known'], { env });
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.unset');
  assertCheck(report, 'default-branch-known', 'ok');
  assert.equal(code, EXIT.FAILURE);
});

test('localGitVarNames adds what the installed git lists to the fixed list, and keeps the fixed list when git cannot answer', () => {
  const dir = join(makeTempDir('brain-kit-doctor-gitenv-'), 'bin');
  mkdirSync(dir);
  writeScript(join(dir, 'git'), 'printf "GIT_DIR\\nGIT_SOMETHING_NEWER\\nnot-a-variable\\n"');
  const names = localGitVarNames({ PATH: dir });
  assert.ok(names.includes('GIT_SOMETHING_NEWER'));
  assert.ok(!names.includes('not-a-variable'));
  for (const name of LOCAL_GIT_VARS) assert.ok(names.includes(name), name);
  const empty = join(makeTempDir('brain-kit-doctor-gitenv-'), 'bin');
  mkdirSync(empty);
  assert.deepEqual(localGitVarNames({ PATH: empty }), [...LOCAL_GIT_VARS]);
});

test('the template doctor compares against is the one init installs', () => {
  assert.equal(SHIPPED_HOOK, TEMPLATE_HOOK);
});

test('every git probe ignores GIT_WORK_TREE and GIT_CONFIG_PARAMETERS too', async () => {
  const fx = setup({ hooksPath: null });
  const env = { ...fx.env, GIT_CONFIG_PARAMETERS: "'core.hookspath'='.githooks'", GIT_WORK_TREE: fx.base };
  const { report } = await doctor(fx, ['--only', 'hooks-path'], { env });
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.unset');
});

test('hooks-path: a vault one level below the top level with core.hooksPath .githooks points elsewhere, and fails the run', async () => {
  const fx = setup({ nested: true });
  assert.notEqual(realpathSync(fx.gitTop), realpathSync(fx.root));
  const { report, code } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.elsewhere');
  assert.equal(code, EXIT.FAILURE);
});

test('hooks-path: a nested vault whose hooksPath points into the vault is not a working gate, and says why', async () => {
  const fx = setup({ nested: true, hooksPath: `${VAULT_NAME}/.githooks` });
  const { report, code } = await doctor(fx, ['--only', 'hooks-path']);
  const c = assertCheck(report, 'hooks-path', 'fail', 'doctor.hooks_path.not_top_level');
  assert.equal(c.params.top, realpathSync(fx.gitTop));
  assert.match(c.message, /refuses every push/);
  assert.equal(code, EXIT.FAILURE);
});

test('hooks-path: warns when the installed hook differs from the template this kit ships', async () => {
  const fx = setup();
  writeFileSync(join(fx.root, '.githooks', 'pre-push'), '#!/bin/sh\nexit 0\n');
  const { report, code } = await doctor(fx, ['--only', 'hooks-path']);
  const c = assertCheck(report, 'hooks-path', 'warn', 'doctor.hooks_path.differs');
  assert.equal(c.params.template, TEMPLATE_HOOK);
  assert.equal(code, EXIT.OK);
});

test('hooks-path: one byte of difference from the template is a difference', async () => {
  const fx = setup();
  writeFileSync(join(fx.root, '.githooks', 'pre-push'), `${readFileSync(TEMPLATE_HOOK, 'utf8')}\n`);
  const { report } = await doctor(fx, ['--only', 'hooks-path']);
  assertCheck(report, 'hooks-path', 'warn', 'doctor.hooks_path.differs');
});

test('brain-kit-on-path: fails when there is no brain-kit on PATH, since the hook then refuses every push', async () => {
  const fx = setup({ tools: { brainKit: 'absent' } });
  const { report, code } = await doctor(fx);
  assertCheck(report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.missing');
  assert.deepEqual(report.checks.filter((c) => c.status === 'fail').map((c) => c.id), ['brain-kit-on-path']);
  assert.equal(code, EXIT.FAILURE);
});

test('brain-kit-on-path: a brain-kit that will not run, or answers with no version, fails', async () => {
  let fx = setup({ tools: { brainKit: 'broken' } });
  let r = await doctor(fx, ['--only', 'brain-kit-on-path']);
  assertCheck(r.report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.failed');
  fx = setup({ tools: { brainKit: 'silent' } });
  r = await doctor(fx, ['--only', 'brain-kit-on-path']);
  assertCheck(r.report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.unrecognised');
  fx = setup({ tools: { brainKit: 'junk' } });
  r = await doctor(fx, ['--only', 'brain-kit-on-path']);
  assertCheck(r.report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.unrecognised');
});

test('brain-kit-on-path: the real launcher on PATH with no node on PATH cannot start, and fails', async () => {
  const fx = setup({ tools: { node: 'absent' } });
  const { report } = await doctor(fx, ['--only', 'brain-kit-on-path']);
  assertCheck(report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.failed');
});

test('brain-kit-on-path: warns when the brain-kit on PATH is another version than the one running', async () => {
  const fx = setup({ tools: { brainKit: 'other' } });
  const { report, code } = await doctor(fx, ['--only', 'brain-kit-on-path']);
  const c = assertCheck(report, 'brain-kit-on-path', 'warn', 'doctor.brain_kit_on_path.other_version');
  assert.equal(c.params.version, '9.9.9');
  assert.equal(code, EXIT.OK);
});

test('brain-kit-on-path: passes with this checkout\'s launcher on PATH, naming it', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'brain-kit-on-path']);
  const c = assertCheck(report, 'brain-kit-on-path', 'ok', 'doctor.brain_kit_on_path.ok');
  assert.equal(c.params.bin, join(fx.toolsDir, 'brain-kit'));
  assert.equal(c.params.version, kitVersion());
});

// Final review I1: the scheduled round runs with the unit's PATH, not the
// shell's, and its propose needs brain-kit and gh on it.
test('brain-kit-on-path: the installed round\'s PATH that reaches neither brain-kit nor gh fails, naming the unit file, its PATH and both commands', async () => {
  const fx = setup();
  const service = join(fx.home, '.config', 'systemd', 'user', 'brain-kit-curate-ana-brain.service');
  const text = readFileSync(service, 'utf8');
  assert.match(text, /^Environment="PATH=/m, 'the fixture installed the unit');
  writeFileSync(service, text.replace(/^Environment="PATH=.*"$/m, 'Environment="PATH=/nonexistent-dir:/another-nonexistent-dir"'));
  const { report } = await doctor(fx, ['--only', 'brain-kit-on-path']);
  const c = assertCheck(report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.unit_missing_installed');
  assert.equal(c.params.file, service);
  assert.equal(c.params.path, '/nonexistent-dir:/another-nonexistent-dir');
  assert.equal(c.params.commands, 'brain-kit, gh');
});

test('brain-kit-on-path: the installed round\'s PATH is read back as systemd wrote it, quoting undone, and passes when it reaches both', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'brain-kit-on-path']);
  assertCheck(report, 'brain-kit-on-path', 'ok', 'doctor.brain_kit_on_path.ok');
  // A directory with a percent sign (doubled by the renderer) still resolves.
  const odd = join(fx.base, 'odd 100% dir');
  mkdirSync(odd);
  for (const name of ['brain-kit', 'gh']) writeScript(join(odd, name), 'exit 0');
  const service = join(fx.home, '.config', 'systemd', 'user', 'brain-kit-curate-ana-brain.service');
  writeFileSync(service, readFileSync(service, 'utf8').replace(/^Environment="PATH=.*"$/m, `Environment="PATH=${odd.replace(/%/g, '%%')}"`));
  assertCheck((await doctor(fx, ['--only', 'brain-kit-on-path'])).report, 'brain-kit-on-path', 'ok', 'doctor.brain_kit_on_path.ok');
});

const SYSTEM_GH = [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].some((dir) => existsSync(join(dir, 'gh')));
test('brain-kit-on-path: with no round installed, a gh found neither on the PATH schedule install would write nor on the shell\'s fails, naming the PATH', { skip: SYSTEM_GH && 'this machine has a gh in node\'s or a system directory, which the unit PATH always holds' }, async () => {
  const fx = setup({ tools: { gh: 'absent' }, machine: { path_extra: [] } });
  const { report } = await doctor(fx, ['--only', 'brain-kit-on-path,schedule']);
  assertCheck(report, 'schedule', 'warn', 'doctor.schedule.not_installed');
  const c = assertCheck(report, 'brain-kit-on-path', 'fail', 'doctor.brain_kit_on_path.unit_missing_computed');
  assert.equal(c.params.commands, 'gh');
  assert.ok(c.params.path.split(':').includes(fx.toolsDir), c.params.path);
});

test('state-dir-mode: a state directory at 0577 is not 0700, even though it is numerically below it', async () => {
  const fx = setup({ dirMode: 0o577 });
  const { report, code } = await doctor(fx, ['--only', 'state-dir-mode']);
  const c = assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.dir_mode');
  assert.equal(c.params.mode, '0577');
  assert.equal(code, EXIT.FAILURE);
});

test('state-dir-mode: a machine.json at 0577 is not 0600, even though it is numerically below it', async () => {
  const fx = setup({ fileMode: 0o577 });
  const { report, code } = await doctor(fx, ['--only', 'state-dir-mode']);
  const c = assertCheck(report, 'state-dir-mode', 'fail', 'doctor.state_dir_mode.file_mode');
  assert.equal(c.params.mode, '0577');
  assert.equal(code, EXIT.FAILURE);
});

test('claude-present: claude_bin naming git or node answers with a version but is not claude', async () => {
  for (const name of ['git', 'node']) {
    const fx = setup({ machine: { claude_bin: name } });
    const { report } = await doctor(fx, ['--only', 'claude-present']);
    assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.unrecognised');
  }
});

// A claude stand-in that leaves a mark when it is executed, so a test can
// prove it was NOT.
function markingClaude(fx) {
  const mark = join(fx.base, 'claude-was-run');
  const bin = join(fx.base, 'marking bin');
  mkdirSync(bin);
  writeScript(join(bin, 'claude'), `: > "$CLAUDE_MARK"\necho "1.2.3 (Claude Code)"`);
  const env = { ...fx.env, CLAUDE_MARK: mark, PATH: `${bin}${delimiter}${fx.toolsDir}` };
  return { mark, env };
}

test('claude-present: the marking stand-in is run when machine.json is valid and private, so the tests below mean something', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const { mark, env } = markingClaude(fx);
  const { report } = await doctor(fx, ['--only', 'claude-present'], { env });
  assertCheck(report, 'claude-present', 'ok');
  assert.equal(existsSync(mark), true);
});

test('claude-present: never executes claude_bin from a machine.json the kit would refuse', async () => {
  const fx = setup({ tools: { claude: 'absent' }, machine: { vault_id: 'Not Valid' } });
  const { mark, env } = markingClaude(fx);
  const { report } = await doctor(fx, ['--only', 'claude-present'], { env });
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.machine_invalid');
  assert.equal(existsSync(mark), false);
});

test('claude-present: never executes claude_bin when machine.json can be written by group or others', async () => {
  for (const fileMode of [0o620, 0o602]) {
    const fx = setup({ tools: { claude: 'absent' }, fileMode });
    const { mark, env } = markingClaude(fx);
    const { report } = await doctor(fx, ['--only', 'claude-present'], { env });
    assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.machine_writable');
    assert.equal(existsSync(mark), false);
  }
});

test('claude-present: never executes claude_bin when the state directory can be written by group or others', async () => {
  const fx = setup({ tools: { claude: 'absent' }, dirMode: 0o770 });
  const { mark, env } = markingClaude(fx);
  const { report } = await doctor(fx, ['--only', 'claude-present'], { env });
  assertCheck(report, 'claude-present', 'warn', 'doctor.claude_present.machine_writable');
  assert.equal(existsSync(mark), false);
});

test('claude-present: a relative claude_bin with a slash is resolved from the vault, not from the working directory', async () => {
  const fx = setup({ tools: { claude: 'absent' }, machine: { claude_bin: 'tools/claude' } });
  mkdirSync(join(fx.root, 'tools'));
  writeScript(join(fx.root, 'tools', 'claude'), SCRIPTS.claude.ok);
  const { report } = await doctor(fx, ['--only', 'claude-present']);
  const c = assertCheck(report, 'claude-present', 'ok', 'doctor.claude_present.ok');
  assert.equal(c.params.bin, join(fx.root, 'tools', 'claude'));
});

test('config-valid: a secret pattern that does not compile fails, naming it', async () => {
  const config = baseConfig();
  config.privacy.secret_patterns = ['acme-[0-9]{8}', '(unclosed'];
  const fx = setup({ config });
  const { report, code } = await doctor(fx, ['--only', 'config-valid']);
  const c = assertCheck(report, 'config-valid', 'fail', 'doctor.config_valid.pattern');
  assert.deepEqual(c.params.patterns, ['(unclosed']);
  assert.match(c.message, /\(unclosed/);
  assert.equal(code, EXIT.FAILURE);
});

test('config-valid: secret patterns that all compile pass', async () => {
  const config = baseConfig();
  config.privacy.secret_patterns = ['acme-[0-9]{8}'];
  const fx = setup({ config });
  const { report } = await doctor(fx, ['--only', 'config-valid']);
  assertCheck(report, 'config-valid', 'ok');
});

test('default-branch-known: an origin/HEAD pointing at another remote\'s branch is not origin\'s default', async () => {
  const fx = setup({ originHead: null });
  fixtureGit(fx.root, ['update-ref', 'refs/remotes/upstream/main', 'HEAD'], fx.home);
  fixtureGit(fx.root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/upstream/main'], fx.home);
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  assertCheck(report, 'default-branch-known', 'warn', 'doctor.default_branch_known.unrecognised');
});

test('default-branch-known: an origin/HEAD whose branch names a blob, not a commit, is dangling', async () => {
  const fx = setup({ originHead: null });
  writeFileSync(join(fx.base, 'blob.txt'), 'not a commit\n');
  const blob = fixtureGit(fx.root, ['hash-object', '-w', join(fx.base, 'blob.txt')], fx.home).stdout.trim();
  fixtureGit(fx.root, ['update-ref', 'refs/remotes/origin/main', blob], fx.home);
  fixtureGit(fx.root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], fx.home);
  const { report } = await doctor(fx, ['--only', 'default-branch-known']);
  assertCheck(report, 'default-branch-known', 'warn', 'doctor.default_branch_known.dangling');
});

test('gitignore-node-modules: ignored only in .git/info/exclude warns that the protection does not travel', async () => {
  const fx = setup({ gitignore: '' });
  writeFileSync(join(fx.root, '.git', 'info', 'exclude'), 'node_modules/\n');
  const { report, code } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  const c = assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.local_only');
  assert.equal(c.params.source, '.git/info/exclude');
  assert.equal(code, EXIT.OK);
});

test('gitignore-node-modules: a global excludes file named .gitignore, outside the vault, does not travel either', async () => {
  const fx = setup({ gitignore: '' });
  const global = join(fx.home, '.gitignore');
  writeFileSync(global, 'node_modules/\n');
  writeFileSync(fx.env.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = ${global}\n`);
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.local_only');
});

test('gitignore-node-modules: a valid-looking answer from a git that exits 2 is not proof', async () => {
  const fx = setup({ tools: { git: scriptedGit({ 'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' .gitignore 1 node_modules/ node_modules/; exit 2" }) } });
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.unknown');
});

test('gitignore-node-modules: node_modules/ in .gitignore with files under it already committed still warns, since ignoring does not untrack', async () => {
  const fx = setup({ gitignore: '' });
  mkdirSync(join(fx.root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(fx.root, 'node_modules', 'pkg', 'index.js'), 'x\n');
  fixtureGit(fx.root, ['add', 'node_modules'], fx.home);
  fixtureGit(fx.root, ['commit', '-q', '-m', 'deps'], fx.home);
  writeFileSync(join(fx.root, '.gitignore'), 'node_modules/\n');
  const { report, code } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  const c = assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.tracked');
  assert.equal(c.params.count, 1);
  assert.equal(code, EXIT.OK);
});

test('gitignore-node-modules: a git that cannot list the index is not proof nothing is tracked', async () => {
  const fx = setup({ tools: { git: scriptedGit({
    'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' .gitignore 1 node_modules/ node_modules/; exit 0",
    '--literal-pathspecs ls-files': 'exit 128',
  }) } });
  const { report } = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.unknown');
});

test('gitignore-node-modules: an answer naming another path, or no source, is not proof', async () => {
  let fx = setup({ tools: { git: scriptedGit({ 'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' .gitignore 1 node_modules/ elsewhere/; exit 0" }) } });
  let r = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(r.report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.unknown');
  fx = setup({ tools: { git: scriptedGit({ 'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' '' 1 node_modules/ node_modules/; exit 0" }) } });
  r = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(r.report, 'gitignore-node-modules', 'warn', 'doctor.gitignore_node_modules.unknown');
  fx = setup({ tools: { git: scriptedGit({ 'check-ignore -v': "while IFS= read -r _; do :; done; printf '%s\\000%s\\000%s\\000%s\\000' .gitignore 1 node_modules/ node_modules/; exit 0" }) } });
  r = await doctor(fx, ['--only', 'gitignore-node-modules']);
  assertCheck(r.report, 'gitignore-node-modules', 'ok', 'doctor.gitignore_node_modules.ok');
});

// --- the recurring shape -----------------------------------------------------

test('a git that exits 0 printing nothing makes no git-based check ok', async () => {
  const fx = setup({ tools: { git: 'silent' } });
  const { report, code } = await doctor(fx);
  assertCheck(report, 'git-present', 'fail');
  assertCheck(report, 'default-branch-known', 'warn');
  assertCheck(report, 'hooks-path', 'fail');
  assertCheck(report, 'gitignore-node-modules', 'warn');
  assert.equal(code, EXIT.FAILURE);
});

test('a gh and a claude that exit 0 printing nothing are never ok', async () => {
  const fx = setup({ tools: { gh: 'silent', claude: 'silent' } });
  const { report } = await doctor(fx, ['--only', 'gh-present,claude-present']);
  for (const c of report.checks) assert.notEqual(c.status, 'ok', JSON.stringify(c));
});

// --- exit code, --only, --json, usage ---------------------------------------

test('the exit code is 1 when any check fails, and 0 when every check is ok or warn', async () => {
  const warnOnly = setup({ tools: { gh: 'absent' }, originHead: null });
  let r = await doctor(warnOnly);
  assert.ok(r.report.checks.some((c) => c.status === 'warn'));
  assert.ok(r.report.checks.every((c) => c.status !== 'fail'), JSON.stringify(r.report.checks));
  assert.equal(r.code, EXIT.OK);
  const oneFail = setup({ dirMode: 0o755 });
  r = await doctor(oneFail);
  assert.deepEqual(r.report.checks.filter((c) => c.status === 'fail').map((c) => c.id), ['state-dir-mode']);
  assert.equal(r.code, EXIT.FAILURE);
});

test('exitCodeFor: a status it does not know is a failure, and so is an empty list of results', () => {
  assert.equal(exitCodeFor([{ status: 'ok' }, { status: 'warn' }]), EXIT.OK);
  assert.equal(exitCodeFor([{ status: 'ok' }, { status: 'fail' }]), EXIT.FAILURE);
  assert.equal(exitCodeFor([{ status: 'ok' }, { status: 'skipped' }]), EXIT.FAILURE);
  assert.equal(exitCodeFor([{ status: 'ok' }, {}]), EXIT.FAILURE);
  assert.equal(exitCodeFor([]), EXIT.FAILURE);
});

test('a check that throws is reported as a failure of that check, and the others still run', () => {
  const checks = new Map([
    ['first', () => { throw new Error('boom'); }],
    ['second', () => ({ id: 'second', status: 'ok', messageKey: 'doctor.node_version.ok', params: { version: '24.0.0' } })],
  ]);
  const results = runChecks({}, ['first', 'second'], checks);
  assert.equal(results[0].id, 'first');
  assert.equal(results[0].status, 'fail');
  assert.equal(results[0].messageKey, 'doctor.check_crashed');
  assert.match(results[0].params.error, /boom/);
  assert.equal(results[1].status, 'ok');
  assert.equal(exitCodeFor(results), EXIT.FAILURE);
});

test('--only runs exactly the named checks, in table order, accepting a list and a repeated flag', async () => {
  const fx = setup();
  let r = await doctor(fx, ['--only', 'gh-present,node-version']);
  assert.deepEqual(r.report.checks.map((c) => c.id), ['node-version', 'gh-present']);
  r = await doctor(fx, ['--only', 'kit-version', '--only=config-valid']);
  assert.deepEqual(r.report.checks.map((c) => c.id), ['config-valid', 'kit-version']);
});

test('--only with an id no check has is a usage error, never a run of nothing that exits 0', async () => {
  const fx = setup();
  const r = await doctor(fx, ['--only', 'node-version,hooks-pth']);
  assert.equal(r.code, EXIT.USAGE);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /hooks-pth/);
});

test('--only with no value, or an empty one, is a usage error', async () => {
  const fx = setup();
  let f = fakeIo();
  assert.equal(await runDoctor([fx.root, '--only'], f.io, t, { env: fx.env, cwd: fx.root }), EXIT.USAGE);
  assert.match(f.stderr(), /--only needs a comma-separated list/);
  f = fakeIo();
  assert.equal(await runDoctor([fx.root, '--only', ''], f.io, t, { env: fx.env, cwd: fx.root }), EXIT.USAGE);
  f = fakeIo();
  assert.equal(await runDoctor([fx.root, '--only=,'], f.io, t, { env: fx.env, cwd: fx.root }), EXIT.USAGE);
  assert.equal(f.stdout(), '');
});

test('an unknown flag, a missing path and a file are usage errors; a directory with no vault is not one (it is the machine check, below)', async () => {
  const fx = setup();
  let f = fakeIo();
  assert.equal(await runDoctor(['--frobnicate'], f.io, t, { env: fx.env, cwd: fx.root }), EXIT.USAGE);
  f = fakeIo();
  assert.equal(await runDoctor([join(fx.base, 'nowhere')], f.io, t, { env: fx.env, cwd: fx.root }), EXIT.USAGE);
  f = fakeIo();
  assert.equal(await runDoctor([join(fx.root, 'index.md')], f.io, t, { env: fx.env, cwd: fx.root }), EXIT.USAGE);
  assert.equal(f.stdout(), '');
});

test('with no directory argument the vault is found from the working directory', async () => {
  const fx = setup();
  mkdirSync(join(fx.root, 'notes'));
  const f = fakeIo();
  const code = await runDoctor(['--json', '--only', 'config-valid'], f.io, t, { env: fx.env, cwd: join(fx.root, 'notes') });
  assert.equal(code, EXIT.OK);
  assert.equal(JSON.parse(f.stdout()).vault, fx.root);
});

test('--json prints one parseable object on one line, carrying each check\'s messageKey, params and rendered message', async () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const f = fakeIo();
  const code = await runDoctor([fx.root, '--json'], f.io, t, { env: fx.env, cwd: fx.root, nodeVersion: '24.1.0' });
  const out = f.stdout();
  assert.equal(out.endsWith('\n'), true);
  assert.equal(out.trimEnd().includes('\n'), false, 'exactly one line');
  const report = JSON.parse(out);
  assert.equal(report.version, 'brain-kit.doctor/1');
  assert.deepEqual([...new Set(report.checks.map((c) => c.id))], CHECK_IDS);
  for (const c of report.checks) {
    assert.deepEqual(Object.keys(c).sort(), ['id', 'message', 'messageKey', 'params', 'status']);
    assert.equal(c.message, renderMessage(t, c.messageKey, c.params));
  }
  assert.deepEqual(report.counts, { ok: report.checks.length - 1, warn: 1, fail: 0 });
  assert.equal(report.exitCode, code);
});

test('the full human report (--verbose) names every check, its status and message, and a summary line', async () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const f = fakeIo();
  const code = await runDoctor([fx.root, '--verbose'], f.io, t, { env: fx.env, cwd: fx.root, nodeVersion: '24.1.0' });
  assert.equal(code, EXIT.OK);
  const out = f.stdout();
  assert.ok(out.includes(fx.root));
  for (const id of CHECK_IDS) assert.match(out, new RegExp(`\\b${id}\\b`));
  assert.match(out, /warn\s+gh-present/);
  // connectors says one line per connector source listed, two here.
  assert.match(out, new RegExp(`${CHECK_IDS.length} ok, 1 warn, 0 fail`));
});

// --- the compact report (the first stranger's m9, the second's F12) ----------------
//
// A healthy run used to print 32 lines of jargon (core.hooksPath, 0700,
// paths.legacy_lock, --max-turns) when the one thing a person needs is the
// last line. The default now lists only what is not ok, then says how many
// ok lines it left out and how to see them; --verbose (-v) is the full list;
// --json is untouched.

const lines = (out) => out.trimEnd().split('\n');
const OK_LINE = /^ {2}ok +[a-z][a-z-]* {2}/;

async function textReport(fx, argv = [], translator = t, extra = {}) {
  const f = fakeIo();
  const code = await runDoctor([fx.root, ...argv], f.io, translator, { env: fx.env, cwd: fx.root, ...extra });
  return { code, out: f.stdout(), err: f.stderr(), lines: lines(f.stdout()) };
}

test('compact (the default): a ready vault prints the heading, one hint line with the count left out, and the summary', async () => {
  const fx = setup();
  const total = (await doctor(fx)).report.counts.ok;
  assert.equal(total, CHECK_IDS.length + 1, 'every check ok in the fixture');
  const r = await textReport(fx);
  assert.equal(r.code, EXIT.OK);
  assert.deepEqual(r.lines, [
    `brain-kit doctor: ${fx.root}`,
    `${total} checks ok not listed; use --verbose to list them`,
    `doctor: ${total} ok, 0 warn, 0 fail`,
  ]);
  assert.equal(r.err, '');
});

test('compact: every warning and every failure is listed, exactly as the full report prints it and in the same order, and nothing else is', async () => {
  const fx = setup({ tools: { gh: 'loggedOut', claude: 'absent' }, hook: 'absent' });
  const json = (await doctor(fx)).report;
  const bad = json.checks.filter((c) => c.status !== 'ok');
  assert.ok(bad.some((c) => c.status === 'fail') && bad.some((c) => c.status === 'warn'), `the fixture must have both: ${bad.map((c) => `${c.status} ${c.id}`)}`);
  const compact = await textReport(fx);
  const full = await textReport(fx, ['--verbose']);
  assert.equal(compact.code, EXIT.FAILURE);
  assert.equal(full.code, EXIT.FAILURE);
  const body = full.lines.slice(1, -1).filter((line) => !OK_LINE.test(line));
  assert.equal(body.length, bad.length, 'one line per warning or failure');
  assert.deepEqual(compact.lines, [
    full.lines[0],
    ...body,
    `${json.counts.ok} checks ok not listed; use --verbose to list them`,
    full.lines.at(-1),
  ]);
  // None of the hidden lines is anything but ok, and each id that is not ok is on screen.
  for (const c of bad) assert.match(compact.out, new RegExp(`${c.status}\\s+${c.id}\\s`), `${c.status} ${c.id}`);
  for (const c of json.checks.filter((entry) => entry.status === 'ok')) assert.doesNotMatch(compact.out, new RegExp(`\\bok\\s+${c.id}\\s`), c.id);
});

test('compact: a failure alone is shown, with the hint counting only what it left out', async () => {
  const fx = setup({ hook: 'absent' });
  const json = (await doctor(fx)).report;
  assert.deepEqual(json.checks.filter((c) => c.status !== 'ok').map((c) => `${c.status} ${c.id}`), ['fail hooks-path'], 'the fixture has this one failure and nothing else');
  const r = await textReport(fx);
  assert.equal(r.code, EXIT.FAILURE);
  assert.equal(r.lines.length, 4, r.out);
  assert.match(r.lines[1], /^ {2}fail +hooks-path {2}/);
  assert.equal(r.lines[2], `${json.counts.ok} checks ok not listed; use --verbose to list them`);
  assert.equal(r.lines[3], `doctor: ${json.counts.ok} ok, 0 warn, 1 fail`);
});

// --- --only names the checks, so the text report lists them (the final review of 0.0.9, M1) ---
//
// The compact report leaves the ok lines out, and it left out the line of a check the
// person had asked for by name: `brain-kit doctor --only time-cap` on a healthy vault
// printed "1 check ok not listed; use --verbose to list it" and nothing of the line
// asked for. A run that names its checks lists every one of them, ok or not, as
// --verbose does. The compact report is for a run that asks for no check in particular,
// and --json always lists everything.

test('--only lists every check it names, ok or not: time-cap on a ready vault prints its line, the same report as with --verbose, and no "not listed"', async () => {
  const fx = setup();
  const named = await textReport(fx, ['--only', 'time-cap']);
  const full = await textReport(fx, ['--only', 'time-cap', '--verbose']);
  assert.equal(named.code, EXIT.OK);
  assert.equal(named.err, '');
  assert.equal(named.lines.length, 3, named.out);
  assert.equal(named.lines[0], `brain-kit doctor: ${fx.root}`);
  assert.match(named.lines[1], /^ {2}ok +time-cap +no time limit: /);
  assert.equal(named.lines[2], 'doctor: 1 ok, 0 warn, 0 fail');
  assert.doesNotMatch(named.out, /not listed|--verbose/);
  assert.equal(named.out, full.out);
});

test('--only connectors lists one line per connector source, both ok here, and says nothing about lines left out', async () => {
  const fx = setup();
  const r = await textReport(fx, ['--only', 'connectors']);
  assert.equal(r.code, EXIT.OK);
  assert.equal(r.lines.length, 4, r.out);
  assert.match(r.lines[1], /^ {2}ok +connectors +calendar is off /);
  assert.match(r.lines[2], /^ {2}ok +connectors +meeting_notes is off /);
  assert.equal(r.lines[3], 'doctor: 2 ok, 0 warn, 0 fail');
  assert.doesNotMatch(r.out, /not listed|--verbose/);
});

test('--only lists the checks it names in table order, a failure among the ok ones where the table puts it, and no hint', async () => {
  const fx = setup({ hook: 'absent' });
  const r = await textReport(fx, ['--only', 'hooks-path,git-present,node-version']);
  assert.equal(r.code, EXIT.FAILURE);
  assert.equal(r.lines.length, 5, r.out);
  assert.match(r.lines[1], /^ {2}ok +node-version +Node /);
  assert.match(r.lines[2], /^ {2}ok +git-present +git /);
  assert.match(r.lines[3], /^ {2}fail +hooks-path +/);
  assert.equal(r.lines[4], 'doctor: 2 ok, 0 warn, 1 fail');
  assert.doesNotMatch(r.out, /not listed|--verbose/);
});

test('--only lists the same way in its other spellings: --only=ids, a repeated --only, and the option before the directory', async () => {
  const fx = setup();
  const expected = (await textReport(fx, ['--only', 'git-present,time-cap'])).out;
  assert.match(expected, /ok +git-present +git [\s\S]*ok +time-cap +no time limit/);
  assert.doesNotMatch(expected, /not listed/);
  for (const argv of [['--only=git-present,time-cap'], ['--only', 'time-cap', '--only', 'git-present'], ['--only=time-cap', '--only=git-present']]) {
    assert.equal((await textReport(fx, argv)).out, expected, argv.join(' '));
  }
  const f = fakeIo();
  await runDoctor(['--only', 'git-present,time-cap', fx.root], f.io, t, { env: fx.env, cwd: fx.base });
  assert.equal(f.stdout(), expected);
});

test('without --only the same vault is still compact: the ok line --only listed is the one the default report leaves out', async () => {
  const fx = setup();
  const total = (await doctor(fx)).report.counts.ok;
  const plain = await textReport(fx);
  assert.deepEqual(plain.lines, [`brain-kit doctor: ${fx.root}`, `${total} checks ok not listed; use --verbose to list them`, `doctor: ${total} ok, 0 warn, 0 fail`]);
  assert.doesNotMatch(plain.out, /time-cap/);
  assert.match((await textReport(fx, ['--only', 'time-cap'])).out, /time-cap/);
});

test('--json is the same with and without --only naming a check: always the full list of what ran', async () => {
  const fx = setup();
  const named = await doctor(fx, ['--only', 'time-cap']);
  assert.deepEqual(named.report.checks.map((c) => c.id), ['time-cap']);
  assert.deepEqual(named.report.counts, { ok: 1, warn: 0, fail: 0 });
  assert.doesNotMatch(named.stdout, /not listed/);
});

test('--only in Portuguese lists the line too, in the vault\'s language, with no hint', async () => {
  const fx = setup({ config: { ...baseConfig(), lang: 'pt-BR' } });
  const r = await textReport(fx, ['--only', 'time-cap'], t);
  assert.equal(r.lines.length, 3, r.out);
  assert.match(r.lines[1], /^ {2}ok +time-cap +sem limite de tempo: /);
  assert.equal(r.lines[2], 'doctor: 1 ok, 0 aviso(s), 0 falha(s)');
  assert.doesNotMatch(r.out, /listad/);
});

test('the real binary lists the check --only names, in a vault, and prints the hint only for a run that names none', () => {
  const fx = setup();
  const run = (...argv) => spawnSync(process.execPath, [BIN, 'doctor', fx.root, ...argv], { cwd: fx.base, encoding: 'utf8', env: { ...fx.env, BRAIN_KIT_LANG: 'en' } });
  const named = run('--only', 'time-cap');
  assert.equal(named.status, EXIT.OK, named.stdout + named.stderr);
  assert.match(named.stdout, /\n {2}ok +time-cap +no time limit: /);
  assert.doesNotMatch(named.stdout, /not listed/);
  assert.match(run().stdout, /\d+ checks ok not listed; use --verbose to list them\n/);
});

test('--verbose and -v print the full list exactly as before: every check, in table order, with no hint line', async () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const verbose = await textReport(fx, ['--verbose']);
  const short = await textReport(fx, ['-v']);
  assert.equal(short.out, verbose.out);
  assert.equal(verbose.code, EXIT.OK);
  const json = (await doctor(fx)).report;
  assert.equal(verbose.lines.length, json.checks.length + 2, 'the heading, one line per result, the summary');
  assert.doesNotMatch(verbose.out, /not listed/);
  const ids = verbose.lines.slice(1, -1).map((line) => /^ {2}\S+ +(\S+) {2}/.exec(line)[1]);
  assert.deepEqual(ids, json.checks.map((c) => c.id));
  // The order of the options does not matter, and --only works with it.
  assert.equal((await textReport(fx, ['--only', 'git-present', '--verbose'])).lines.length, 3);
  assert.match((await textReport(fx, ['-v', '--only', 'git-present'])).lines[1], /^ {2}ok +git-present {2}git \d/);
});

test('--json is the full list whatever the text report shows, and --verbose does not change it', async () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const plain = await doctor(fx);
  const verbose = await doctor(fx, ['--verbose']);
  assert.deepEqual(verbose.report, plain.report);
  assert.equal(plain.report.checks.length, CHECK_IDS.length + 1);
  assert.equal(plain.report.checks.filter((c) => c.status === 'ok').length, plain.report.counts.ok);
  assert.ok(plain.report.counts.ok > 25);
  assert.doesNotMatch(plain.stdout, /not listed/);
});

test('compact in Portuguese: the hint is in the report\'s language (the singular is held outside a vault, where one check can be the only one left out)', async () => {
  const fx = setup({ config: { ...baseConfig(), lang: 'pt-BR' } });
  const many = await textReport(fx, [], t);
  const total = (await doctor(fx)).report.counts.ok;
  assert.equal(many.lines[1], `${total} verifica${String.fromCharCode(0xe7, 0xf5)}es ok n${String.fromCharCode(0xe3)}o listadas; use --verbose para list${String.fromCharCode(0xe1)}-las`);
  assert.doesNotMatch(many.out, /\{[a-z_]+\}/);
});

test('the usage line names --verbose, in both languages', async () => {
  for (const lang of ['en', 'pt-BR']) {
    const f = fakeIo();
    const code = await runDoctor(['--help'], f.io, createTranslator(lang), {});
    assert.equal(code, EXIT.OK);
    assert.match(f.stdout(), /\[--verbose \| -v\]/, lang);
    assert.match(f.stdout(), /\[--only <id,\.\.\.>\] \[--probe\]/, `${lang}: the options it had are still there`);
  }
});

test('the Portuguese pack renders the report', async () => {
  const fx = setup();
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'gitignore-node-modules', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.match(f.stdout(), /node_modules\//);
  assert.match(f.stdout(), /0 aviso\(s\), 0 falha\(s\)/);
  assert.doesNotMatch(f.stdout(), /\{[a-z_]+\}/);
});

// The report follows the language of the vault it is about, as init,
// validate, lint, the hooks and prompt do, and the language of the locale
// only when there is no vault to ask or the vault names none it can read
// (the stranger's m5, 01/10/2026).
function setVaultLang(fx, lang) {
  const file = join(fx.root, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.lang = lang;
  writeFileSync(file, JSON.stringify(config, null, 2));
  return fx;
}

async function humanReport(fx, translator, argv = ['--only', 'gitignore-node-modules']) {
  const f = fakeIo();
  const code = await runDoctor([fx.root, ...argv], f.io, translator, { env: fx.env, cwd: fx.root });
  return { code, out: f.stdout(), err: f.stderr() };
}

test('the report follows the vault\'s language, not the locale\'s: a Portuguese vault read from an English locale', async () => {
  const fx = setVaultLang(setup(), 'pt-BR');
  const { out } = await humanReport(fx, createTranslator('en'));
  assert.match(out, /doctor: 1 ok, 0 aviso\(s\), 0 falha\(s\)/);
  assert.doesNotMatch(out, /\bwarn\b|\bfail\b/);
  const json = await doctor(fx, ['--only', 'gh-auth']);
  assert.equal(json.report.checks[0].messageKey, 'doctor.gh_auth.ok');
  assert.equal(json.report.checks[0].message, '"gh auth status --hostname github.com" saiu com 0');
});

test('the report follows the vault\'s language, not the locale\'s: an English vault read from a Portuguese locale', async () => {
  const fx = setup();
  const { out } = await humanReport(fx, createTranslator('pt-BR'));
  assert.match(out, /doctor: 1 ok, 0 warn, 0 fail/);
  assert.doesNotMatch(out, /aviso|falha/);
});

test('a vault whose configuration cannot be read, or names a language the kit has no pack for, is reported in the locale\'s language', async () => {
  const broken = setup({ configText: '{ this is not json' });
  let r = await humanReport(broken, createTranslator('pt-BR'), ['--only', 'config-valid']);
  assert.match(r.out, /falha\s+config-valid/);
  r = await humanReport(broken, createTranslator('en'), ['--only', 'config-valid']);
  assert.match(r.out, /fail\s+config-valid/);
  const odd = setVaultLang(setup(), 'fr');
  r = await humanReport(odd, createTranslator('pt-BR'));
  assert.match(r.out, /aviso\(s\)/);
  r = await humanReport(odd, createTranslator('en'));
  assert.match(r.out, /0 warn, 0 fail/);
  const none = setup({ config: (() => { const c = baseConfig(); delete c.lang; return c; })() });
  r = await humanReport(none, createTranslator('pt-BR'));
  assert.match(r.out, /aviso\(s\)/);
});

// --- outside any vault: the machine check (both strangers' step 0) -----------------
//
// `brain-kit doctor` before `init` only said no vault was found and exited 2,
// checking nothing, while the README promises it tells whether "this machine
// and this vault are ready" (the first stranger's m2, the second's F24). Outside
// any vault it now runs the checks that need none (MACHINE_CHECK_IDS: Node, git,
// brain-kit on PATH, gh and its login, the claude on PATH), says so in its
// heading, ends with the way to create a vault, and exits 0 unless one of them
// fails, 1 if one does.

// A machine with no vault: a PATH built as setup() builds it, a HOME and git
// configuration isolated from the machine running the suite, and an empty
// directory to run from that no vault encloses.
function bareMachine({ tools = {} } = {}) {
  const base = makeTempDir('brain-kit-doctor-bare-');
  const home = join(base, 'home');
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.gitconfig'), '');
  const dir = join(base, 'somewhere');
  mkdirSync(dir);
  const toolsDir = makeTools(tools);
  const env = {
    PATH: toolsDir,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(base, 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  };
  return { base, home, dir, env, toolsDir };
}

async function bareReport(m, argv = [], translator = t, extra = {}) {
  const f = fakeIo();
  const code = await runDoctor(argv, f.io, translator, { env: m.env, cwd: m.dir, ...extra });
  return { code, out: f.stdout(), err: f.stderr(), lines: lines(f.stdout()) };
}

async function bareJson(m, argv = [], extra = {}) {
  const r = await bareReport(m, ['--json', ...argv], t, extra);
  return { ...r, report: r.out === '' ? null : JSON.parse(r.out) };
}

const MACHINE_IDS = ['node-version', 'git-present', 'brain-kit-on-path', 'gh-present', 'gh-auth', 'claude-present', 'claude-real'];
const NO_VAULT_HEADING = 'brain-kit doctor: no vault found, so only this machine is checked:';
// The sentence every command gives when it finds no vault (doctor.no_vault,
// which this report ends with, unchanged), in the language asked for.
const noVaultSentence = (dir, translator = t) => translator('doctor.no_vault', { dir, config: 'brain-kit.config.json', index: 'index.md' });

test('outside any vault the checks that need none are the machine checks, in table order, and are a subset of the table', () => {
  assert.deepEqual(MACHINE_CHECK_IDS, MACHINE_IDS);
  assert.deepEqual(MACHINE_CHECK_IDS, CHECK_IDS.filter((id) => MACHINE_CHECK_IDS.includes(id)), 'table order');
  assert.deepEqual([...MACHINE_CHECKS.keys()], MACHINE_IDS);
});

test('outside any vault the machine checks run on a context that holds no vault at all, and none of them reaches for one', () => {
  const m = bareMachine();
  const ctx = buildContext({ root: m.dir, hasVault: false, env: m.env });
  for (const name of ['config', 'machine', 'lastRun', 'connectors', 'realRoot', 'stateDir', 'machineFile', 'configFile']) {
    assert.equal(ctx[name], undefined, `a context without a vault has no ${name}`);
  }
  const results = runChecks(ctx, MACHINE_CHECK_IDS, MACHINE_CHECKS);
  assert.deepEqual(results.map((r) => r.id), MACHINE_IDS);
  assert.deepEqual(results.filter((r) => r.messageKey === 'doctor.check_crashed'), [], 'a check that read a vault would have crashed here');
  for (const r of results) assert.equal(r.status, 'ok', JSON.stringify(r));
});

test('outside any vault, doctor --verbose lists the machine checks under a heading that says so, and ends with how to create a vault', async () => {
  const m = bareMachine();
  const r = await bareReport(m, ['--verbose']);
  assert.equal(r.code, EXIT.OK, r.out + r.err);
  assert.equal(r.err, '');
  assert.equal(r.lines[0], NO_VAULT_HEADING);
  const ids = r.lines.slice(1, -2).map((line) => /^ {2}\S+ +(\S+) {2}/.exec(line)[1]);
  assert.deepEqual(ids, MACHINE_IDS);
  for (const line of r.lines.slice(1, -2)) assert.match(line, /^ {2}ok /);
  assert.equal(r.lines.at(-2), 'doctor: 7 ok, 0 warn, 0 fail');
  assert.equal(r.lines.at(-1), noVaultSentence(m.dir));
  assert.equal(r.lines.length, 1 + 7 + 1 + 1);
});

test('outside any vault the report is compact by default, as inside one: the heading, the hint, the summary, then how to create a vault', async () => {
  const m = bareMachine();
  const r = await bareReport(m);
  assert.equal(r.code, EXIT.OK);
  assert.deepEqual(r.lines, [NO_VAULT_HEADING, '7 checks ok not listed; use --verbose to list them', 'doctor: 7 ok, 0 warn, 0 fail', noVaultSentence(m.dir)]);
  // A failure is listed, and the hint counts only what was left out.
  const broken = bareMachine({ tools: { gh: 'loggedOut' } });
  const b = await bareReport(broken);
  assert.equal(b.code, EXIT.FAILURE);
  assert.equal(b.lines.length, 5, b.out);
  assert.match(b.lines[1], /^ {2}fail +gh-auth {2}.*gh auth login --hostname github\.com/);
  assert.equal(b.lines[2], '6 checks ok not listed; use --verbose to list them');
  assert.equal(b.lines[3], 'doctor: 6 ok, 0 warn, 1 fail');
  assert.equal(b.lines[4], noVaultSentence(broken.dir));
});

// A machine where six of the seven checks are not ok (no git, no brain-kit on PATH, a gh and a
// claude that run but fail) and the seventh is the Node running the suite. It is the one way
// left to have exactly one check left out of the compact report: a run that names its checks
// with --only lists them all, so it no longer leaves one out.
const SIX_NOT_OK = { git: 'absent', brainKit: 'absent', gh: 'broken', claude: 'broken' };

test('outside any vault, compact: one check left out is said in the singular, and with nothing left out there is no hint at all', async () => {
  const m = bareMachine({ tools: SIX_NOT_OK });
  const one = await bareReport(m);
  assert.equal(one.code, EXIT.FAILURE);
  assert.equal(one.lines.length, 1 + 6 + 1 + 1 + 1, one.out);
  assert.equal(one.lines[7], '1 check ok not listed; use --verbose to list it');
  assert.equal(one.lines[8], 'doctor: 1 ok, 2 warn, 4 fail');
  // With the Node too old as well, all seven are listed and nothing is left out.
  const none = await bareReport(m, [], t, { nodeVersion: '20.11.1' });
  assert.equal(none.lines.length, 1 + 7 + 1 + 1, none.out);
  assert.match(none.lines[1], /^ {2}fail +node-version {2}/);
  assert.doesNotMatch(none.out, /not listed|--verbose/);
  assert.equal(none.lines[8], 'doctor: 0 ok, 2 warn, 5 fail');
});

test('outside any vault, compact in Portuguese: the one check left out is said in the singular', async () => {
  const pt = await bareReport(bareMachine({ tools: SIX_NOT_OK }), [], createTranslator('pt-BR'));
  assert.equal(pt.lines[7], '1 verificação ok não listada; use --verbose para listá-la');
  assert.equal(pt.lines[8], 'doctor: 1 ok, 2 aviso(s), 4 falha(s)');
  assert.doesNotMatch(pt.out, /\{[a-z_]+\}/);
});

test('outside any vault, --only lists every machine check it names, ok or not, and the way to create a vault is still last (the final review of 0.0.9, M1)', async () => {
  const m = bareMachine();
  const one = await bareReport(m, ['--only', 'node-version']);
  assert.equal(one.code, EXIT.OK, one.out + one.err);
  assert.equal(one.err, '');
  assert.equal(one.lines.length, 4, one.out);
  assert.equal(one.lines[0], NO_VAULT_HEADING);
  assert.match(one.lines[1], /^ {2}ok +node-version +Node \d/);
  assert.equal(one.lines[2], 'doctor: 1 ok, 0 warn, 0 fail');
  assert.equal(one.lines[3], noVaultSentence(m.dir));
  assert.doesNotMatch(one.out, /not listed|--verbose/);
  // Two ids, in table order whatever the order asked for, each its own line.
  const two = await bareReport(m, ['--only', 'gh-auth,node-version']);
  assert.equal(two.lines.length, 5, two.out);
  assert.match(two.lines[1], /^ {2}ok +node-version +Node \d/);
  assert.match(two.lines[2], /^ {2}ok +gh-auth +"gh auth status --hostname github\.com" exited 0$/);
  assert.equal(two.lines[3], 'doctor: 2 ok, 0 warn, 0 fail');
  assert.equal(two.lines[4], noVaultSentence(m.dir));
  assert.doesNotMatch(two.out, /not listed|--verbose/);
  // The same report as with --verbose, which is what naming the checks now means.
  assert.equal(two.out, (await bareReport(m, ['--only', 'gh-auth,node-version', '--verbose'])).out);
  // A failure among the ok ones is listed where the table puts it.
  const broken = await bareReport(bareMachine({ tools: { gh: 'loggedOut' } }), ['--only', 'gh-auth,git-present']);
  assert.equal(broken.code, EXIT.FAILURE);
  assert.match(broken.lines[1], /^ {2}ok +git-present +git \d/);
  assert.match(broken.lines[2], /^ {2}fail +gh-auth +/);
  assert.equal(broken.lines[3], 'doctor: 1 ok, 0 warn, 1 fail');
  assert.doesNotMatch(broken.out, /not listed|--verbose/);
});

test('outside any vault, without --only the report is still compact, and --json is the same with --only as ever', async () => {
  const m = bareMachine();
  const plain = await bareReport(m);
  assert.deepEqual(plain.lines, [NO_VAULT_HEADING, '7 checks ok not listed; use --verbose to list them', 'doctor: 7 ok, 0 warn, 0 fail', noVaultSentence(m.dir)]);
  assert.doesNotMatch(plain.out, /node-version/);
  const named = await bareJson(m, ['--only', 'node-version']);
  assert.deepEqual(named.report.checks.map((c) => c.id), ['node-version']);
  assert.doesNotMatch(named.out, /not listed/);
});

test('the real binary, outside any vault, lists the machine check --only names', () => {
  const m = bareMachine();
  const r = spawnSync(process.execPath, [BIN, 'doctor', '--only', 'node-version'], { cwd: m.dir, encoding: 'utf8', env: { ...m.env, BRAIN_KIT_LANG: 'en' } });
  assert.equal(r.status, EXIT.OK, r.stdout + r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /\n {2}ok +node-version +Node \d/);
  assert.doesNotMatch(r.stdout, /not listed/);
  assert.ok(r.stdout.trimEnd().split('\n').at(-1).endsWith('brain-kit init <dir>.'), r.stdout);
});

test('outside any vault, --json keeps the shape of the vault report with vault: null, and lists every machine check', async () => {
  const m = bareMachine({ tools: { gh: 'absent' } });
  const inside = await doctor(setup({ tools: { gh: 'absent' } }), ['--only', 'node-version']);
  const r = await bareJson(m);
  assert.equal(r.out.endsWith('\n') && !r.out.trimEnd().includes('\n'), true, 'one line');
  assert.deepEqual(Object.keys(r.report).sort(), Object.keys(inside.report).sort());
  assert.equal(r.report.version, 'brain-kit.doctor/1');
  assert.equal(r.report.vault, null);
  assert.deepEqual(r.report.checks.map((c) => c.id), MACHINE_IDS);
  for (const c of r.report.checks) {
    assert.deepEqual(Object.keys(c).sort(), ['id', 'message', 'messageKey', 'params', 'status']);
    assert.equal(c.message, renderMessage(t, c.messageKey, c.params));
  }
  assertCheck(r.report, 'gh-present', 'warn', 'doctor.gh_present.not_installed');
  assertCheck(r.report, 'gh-auth', 'ok', 'doctor.gh_auth.skipped');
  assert.deepEqual(r.report.counts, { ok: 6, warn: 1, fail: 0 });
  assert.equal(r.report.exitCode, EXIT.OK);
  assert.equal(r.code, EXIT.OK);
  assert.equal(r.err, '');
  // With --verbose, the text report is not what --json prints, and --json does not change.
  assert.deepEqual((await bareJson(m, ['--verbose'])).report, r.report);
});

test('outside any vault the exit code is 0 unless a machine check fails, then 1; a warning never changes it', async () => {
  const cases = [
    [{}, EXIT.OK, null],
    [{ gh: 'absent' }, EXIT.OK, ['warn', 'gh-present']],
    [{ gh: 'loggedOut' }, EXIT.FAILURE, ['fail', 'gh-auth']],
    [{ git: 'absent' }, EXIT.FAILURE, ['fail', 'git-present']],
    [{ git: 'silent' }, EXIT.FAILURE, ['fail', 'git-present']],
    [{ node: 'old' }, EXIT.FAILURE, ['fail', 'node-version']],
    [{ node: 'absent' }, EXIT.FAILURE, ['fail', 'node-version']],
    [{ brainKit: 'absent' }, EXIT.FAILURE, ['fail', 'brain-kit-on-path']],
    [{ brainKit: 'other' }, EXIT.OK, ['warn', 'brain-kit-on-path']],
    [{ claude: 'absent' }, EXIT.OK, ['warn', 'claude-present']],
    [{ claude: 'broken' }, EXIT.FAILURE, ['fail', 'claude-real']],
    [{ claude: 'silent' }, EXIT.FAILURE, ['fail', 'claude-real']],
  ];
  for (const [tools, code, expected] of cases) {
    const m = bareMachine({ tools });
    const r = await bareJson(m);
    assert.equal(r.code, code, `${JSON.stringify(tools)}: ${r.out}`);
    assert.equal(r.report.exitCode, code);
    if (expected !== null) assertCheck(r.report, expected[1], expected[0]);
    assert.equal(exitCodeFor(r.report.checks), code, 'the same rule as inside a vault');
  }
});

test('outside any vault, claude is the one on PATH: found and real, absent (claude-real says it is not counting the absence twice), or a stub', async () => {
  const ready = bareMachine();
  let r = await bareJson(ready);
  const present = assertCheck(r.report, 'claude-present', 'ok', 'doctor.claude_present.ok');
  assert.equal(present.params.bin, join(ready.toolsDir, 'claude'));
  assertCheck(r.report, 'claude-real', 'ok', 'doctor.claude_real.ok');
  r = await bareJson(bareMachine({ tools: { claude: 'absent' } }));
  assertCheck(r.report, 'claude-present', 'warn', 'doctor.claude_present.not_on_path');
  assert.match(check(r.report, 'claude-present').message, /no claude on PATH/);
  const skipped = assertCheck(r.report, 'claude-real', 'ok', 'doctor.claude_real.skipped');
  assert.match(skipped.message, /claude-present/);
  r = await bareJson(bareMachine({ tools: { claude: 'broken' } }));
  assertCheck(r.report, 'claude-present', 'warn', 'doctor.claude_present.failed');
  assertCheck(r.report, 'claude-real', 'fail', 'doctor.claude_real.stub');
});

test('outside any vault, gh-auth asks about github.com, even from inside a repository whose origin is another host', async () => {
  const m = bareMachine();
  fixtureGit(m.dir, ['init', '-q', '.'], m.home);
  fixtureGit(m.dir, ['remote', 'add', 'origin', `git${AT}ghe.example.com:ana/other.git`], m.home);
  const log = recordingGh(m, 0);
  const r = await bareJson(m, ['--only', 'gh-auth']);
  assertCheck(r.report, 'gh-auth', 'ok', 'doctor.gh_auth.ok');
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['auth status --hostname github.com']);
});

test('outside any vault, an injected Node version and gh timeout reach the checks, as they do inside one', async () => {
  const m = bareMachine();
  const old = await bareJson(m, ['--only', 'node-version'], { nodeVersion: '21.7.3' });
  assertCheck(old.report, 'node-version', 'fail', 'doctor.node_version.too_old');
  assert.equal(old.code, EXIT.FAILURE);
  writeScript(join(m.toolsDir, 'gh'), 'case "$1" in\n  auth) exec node -e "setTimeout(() => {}, 5000)" ;;\nesac\necho "gh version 2.40.1 (2026-01-01)"');
  const slow = await bareJson(m, ['--only', 'gh-auth'], { ghTimeoutMs: 300 });
  assertCheck(slow.report, 'gh-auth', 'warn', 'doctor.gh_auth.unverified');
});

test('outside any vault a directory argument is where the search starts, and a configuration there that is not a vault is never read', async () => {
  const m = bareMachine();
  // brain-kit.config.json without a root index.md is not a vault; if the machine
  // checks read it, the broken text would show.
  writeFileSync(join(m.dir, 'brain-kit.config.json'), '{ this is not json');
  const r = await bareReport(m, [m.dir, '--verbose'], t, { cwd: m.base });
  assert.equal(r.code, EXIT.OK, r.out);
  assert.equal(r.lines[0], NO_VAULT_HEADING);
  assert.equal(r.lines.at(-1), noVaultSentence(m.dir));
  assert.doesNotMatch(r.out, /not json|config-valid|config_unknown|brain-kit\.config\.json:/);
  // The heading for a path given is the path resolved from the working directory.
  const relative = await bareReport(m, ['somewhere'], t, { cwd: m.base });
  assert.equal(relative.lines.at(-1), noVaultSentence(m.dir));
});

test('outside any vault, --only takes the machine checks, and refuses a check that reads a vault (and --probe, which asks one) as a usage error that runs nothing', async () => {
  const m = bareMachine();
  const some = await bareJson(m, ['--only', 'gh-auth,node-version']);
  assert.deepEqual(some.report.checks.map((c) => c.id), ['node-version', 'gh-auth'], 'table order, not the order asked for');
  for (const argv of [['--only', 'hooks-path'], ['--only', 'node-version,hooks-path,config-valid'], ['--only', 'connectors', '--probe']]) {
    const r = await bareReport(m, argv);
    assert.equal(r.code, EXIT.USAGE, argv.join(' '));
    assert.equal(r.out, '', 'nothing ran');
  }
  const named = await bareReport(m, ['--only', 'node-version,hooks-path,config-valid']);
  assert.match(named.err, /hooks-path, config-valid/);
  assert.match(named.err, /node-version, git-present, brain-kit-on-path, gh-present, gh-auth, claude-present, claude-real/);
  assert.match(named.err, new RegExp(m.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const probe = await bareReport(m, ['--probe']);
  assert.equal(probe.code, EXIT.USAGE);
  assert.match(probe.err, /--probe/);
  assert.equal(probe.out, '');
  // An id no check has is still the same usage error as ever.
  const typo = await bareReport(m, ['--only', 'gh-auht']);
  assert.equal(typo.code, EXIT.USAGE);
  assert.match(typo.err, /gh-auht/);
});

test('outside any vault the locale decides the language of the whole report, heading and last line included', async () => {
  const m = bareMachine();
  const pt = await bareReport(m, ['--verbose'], createTranslator('pt-BR'));
  assert.equal(pt.code, EXIT.OK);
  assert.equal(pt.err, '');
  assert.equal(pt.lines[0], `brain-kit doctor: nenhum vault encontrado, ent${String.fromCharCode(0xe3)}o s${String.fromCharCode(0xf3)} esta m${String.fromCharCode(0xe1)}quina ${String.fromCharCode(0xe9)} conferida:`);
  assert.equal(pt.lines.at(-2), 'doctor: 7 ok, 0 aviso(s), 0 falha(s)');
  assert.equal(pt.lines.at(-1), noVaultSentence(m.dir, createTranslator('pt-BR')));
  assert.ok(pt.lines.at(-1).endsWith('brain-kit init <dir>.'), pt.lines.at(-1));
  assert.match(pt.lines.at(-1), /nenhum vault brain-kit encontrado/);
  assert.doesNotMatch(pt.out, /\{[a-z_]+\}/);
  const en = await bareReport(m, [], createTranslator('en'));
  assert.equal(en.lines[0], NO_VAULT_HEADING);
  const failing = await bareReport(bareMachine({ tools: { gh: 'loggedOut' } }), [], createTranslator('pt-BR'));
  assert.match(failing.lines[1], /^ {2}falha +gh-auth {2}/);
});

test('the real binary, outside any vault, checks the machine: exit 0 on a ready one, 1 on a failing one, the way to create a vault last', () => {
  for (const [tools, status, lang] of [[{}, EXIT.OK, 'en'], [{ gh: 'loggedOut' }, EXIT.FAILURE, 'pt-BR']]) {
    const m = bareMachine({ tools });
    const r = spawnSync(process.execPath, [BIN, 'doctor'], { cwd: m.dir, encoding: 'utf8', env: { ...m.env, BRAIN_KIT_LANG: lang } });
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.equal(r.stderr, '');
    assert.ok(r.stdout.trimEnd().split('\n').at(-1).endsWith('brain-kit init <dir>.'), r.stdout);
    assert.match(r.stdout, lang === 'en' ? /^brain-kit doctor: no vault found, so only this machine is checked:\n/ : /^brain-kit doctor: nenhum vault encontrado/);
    const json = spawnSync(process.execPath, [BIN, 'doctor', '--json'], { cwd: m.dir, encoding: 'utf8', env: { ...m.env, BRAIN_KIT_LANG: lang } });
    assert.equal(json.status, status);
    assert.equal(JSON.parse(json.stdout).vault, null);
  }
});


test('the real binary runs doctor --json against a vault in the hard path and exits with the report\'s code', () => {
  const fx = setup({ tools: { gh: 'absent' } });
  const r = spawnSync(process.execPath, [BIN, 'doctor', fx.root, '--json'], { cwd: fx.base, encoding: 'utf8', env: fx.env });
  const report = JSON.parse(r.stdout);
  assert.equal(r.status, EXIT.OK, r.stderr);
  assert.equal(report.vault, fx.root);
  assert.equal(report.exitCode, 0);
  assertCheck(report, 'gh-present', 'warn');
  assertCheck(report, 'hooks-path', 'ok');
  const broken = setup({ hook: 'absent' });
  const r2 = spawnSync(process.execPath, [BIN, 'doctor', broken.root], { cwd: broken.base, encoding: 'utf8', env: broken.env });
  assert.equal(r2.status, EXIT.FAILURE, r2.stdout + r2.stderr);
});

test('doctor is listed in the CLI usage, with --verbose and with what it does outside a vault, in both languages', () => {
  for (const [lang, outside, verbose] of [['en', /or only this machine outside a vault/, /every check with --verbose or when --only names it/], ['pt-BR', /ou s\u00f3 esta m\u00e1quina fora de um vault/, /cada verifica\u00e7\u00e3o com --verbose ou quando o --only a nomeia/]]) {
    const r = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8', env: { ...process.env, BRAIN_KIT_LANG: lang } });
    assert.match(r.stdout, /doctor \[dir\] \[--json\] \[--only <id,\.\.\.>\] \[--probe\] \[--verbose\]/, lang);
    assert.match(r.stdout, outside, lang);
    assert.match(r.stdout, verbose, lang);
  }
});

// --- the scheduled curator (phase 2) -----------------------------------------

const CURATOR_IDS = ['claude-real', 'claude-isolation-flags', 'include-projects', 'watermark', 'last-run', 'schedule', 'notify'];

// A fixture whose claude stand-in is replaced by `script`.
function withClaude(fx, script) {
  writeScript(join(fx.toolsDir, 'claude'), script);
  return fx;
}

function editJson(file, edit) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  edit(value);
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function configWith(edit) {
  const config = baseConfig();
  edit(config);
  return config;
}

test('curator: roundFlags is every option buildArgv puts on a round, the isolation flags, --disable-slash-commands and --tools among them', () => {
  assert.deepEqual(roundFlags(), [
    '-p', '--verbose', '--output-format', '--permission-mode', '--permission-prompts', '--setting-sources', '--strict-mcp-config',
    '--disable-slash-commands', '--tools',
    '--no-session-persistence', '--model', '--max-turns', '--max-budget-usd', '--allowedTools', '--disallowedTools',
    // connector mode (phase 3) adds one: the JSON after it is a value.
    '--settings',
  ]);
});

test('curator: with curate.enabled false every curator check says so and passes, and an installed timer is still named', async () => {
  const fx = setup({ config: configWith((c) => { c.curate.enabled = false; }), tools: { claude: 'absent' } });
  let r = await doctor(fx, ['--only', CURATOR_IDS.join(',')]);
  for (const id of CURATOR_IDS) assertCheck(r.report, id, 'ok', 'doctor.curate.disabled');
  assert.equal(r.code, EXIT.OK);
  // Enabled long enough to install, then disabled again: the timer still
  // starts rounds, and doctor says so.
  const ready = setup();
  editJson(join(ready.root, 'brain-kit.config.json'), (c) => { c.curate.enabled = false; });
  r = await doctor(ready, ['--only', 'schedule']);
  const c = assertCheck(r.report, 'schedule', 'warn', 'doctor.schedule.disabled_installed');
  assert.equal(c.params.command, 'brain-kit schedule uninstall');
});

test('curator: a configuration doctor cannot read leaves every curator check unable to ask, a warning each', async () => {
  const fx = setup({ configText: '{ not json' });
  const { report } = await doctor(fx, ['--only', CURATOR_IDS.join(',')]);
  for (const id of CURATOR_IDS) assertCheck(report, id, 'warn', 'doctor.curate.config_unknown');
});

// --- claude-real -------------------------------------------------------------

test('claude-real: passes for a CLI above the stub size that answers its version', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'claude-real']);
  const c = assertCheck(report, 'claude-real', 'ok', 'doctor.claude_real.ok');
  assert.equal(c.params.version, '1.2.3');
  assert.equal(c.params.bin, join(fx.toolsDir, 'claude'));
});

test('claude-real: a launcher under 2 KB is the 14/09/2026 stub, and fails even when it answers a version', async () => {
  const fx = withClaude(setup(), claudeScript({ pad: 0 }));
  const { report, code } = await doctor(fx, ['--only', 'claude-real']);
  const c = assertCheck(report, 'claude-real', 'fail', 'doctor.claude_real.stub');
  assert.ok(c.params.bytes < 2048, JSON.stringify(c.params));
  assert.equal(code, EXIT.FAILURE);
});

test('claude-real: a CLI whose --version prints error text, or fails, is not usable', async () => {
  let fx = withClaude(setup(), claudeScript({ version: 'echo "Error: native binary not installed"' }));
  let r = await doctor(fx, ['--only', 'claude-real']);
  const c = assertCheck(r.report, 'claude-real', 'fail', 'doctor.claude_real.version');
  assert.match(c.params.output, /native binary not installed/);
  fx = withClaude(setup(), claudeScript({ version: 'echo "1.2.3 (Claude Code)"; exit 1' }));
  r = await doctor(fx, ['--only', 'claude-real']);
  assertCheck(r.report, 'claude-real', 'fail', 'doctor.claude_real.version');
});

test('claude-real: no claude to run fails and names the machine set command', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const { report } = await doctor(fx, ['--only', 'claude-real']);
  const c = assertCheck(report, 'claude-real', 'fail', 'doctor.claude_real.not_found');
  assert.equal(c.params.command, 'brain-kit machine set claude_bin <path>');
});

test('claude-real and claude-isolation-flags never execute claude_bin from a machine file others can write, or the kit would refuse', async () => {
  for (const options of [{ fileMode: 0o666 }, { machine: { vault_id: 'Not Valid' } }]) {
    const fx = setup({ tools: { claude: 'absent' }, ...options });
    const mark = join(fx.base, 'claude-was-run');
    writeScript(join(fx.toolsDir, 'claude'), claudeScript({ before: `: > "${mark}"\n` }));
    const { report } = await doctor(fx, ['--only', 'claude-real,claude-isolation-flags']);
    for (const id of ['claude-real', 'claude-isolation-flags']) assert.equal(check(report, id).status, 'warn', JSON.stringify(check(report, id)));
    assert.equal(existsSync(mark), false, JSON.stringify(options));
  }
});

// --- claude-isolation-flags --------------------------------------------------

test('claude-isolation-flags: a CLI whose --help lacks one flag a round passes fails, naming it and the update command', async () => {
  const fx = withClaude(setup(), claudeScript({ help: roundFlags().filter((f) => f !== '--setting-sources') }));
  const { report, code } = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing');
  assert.deepEqual(c.params.missing, ['--setting-sources']);
  assert.equal(c.params.command, 'claude update');
  assert.equal(code, EXIT.FAILURE);
});

test('claude-isolation-flags: a longer flag that starts like one a round passes does not count as it', async () => {
  const help = [...roundFlags().filter((f) => f !== '--setting-sources' && f !== '-p'), '--setting-sources-extra', '-print'];
  const fx = withClaude(setup(), claudeScript({ help }));
  const { report } = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing');
  assert.deepEqual(c.params.missing, ['-p', '--setting-sources']);
});

test('claude-isolation-flags: a flag glued to other text is not listed', async () => {
  const help = [...roundFlags().filter((f) => f !== '-p'), '(implies-p)'];
  const fx = withClaude(setup(), claudeScript({ help }));
  const { report } = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing');
  assert.deepEqual(c.params.missing, ['-p']);
});

test('claude-isolation-flags: flags written the way the CLI prints them, short form first or with a value, are found', async () => {
  const lines = ['-p, --print', '--allowedTools, --allowed-tools <tools...>', '--model=<model>', ...roundFlags().filter((f) => !['-p', '--allowedTools', '--model'].includes(f))];
  const fx = withClaude(setup(), claudeScript({ help: lines }));
  const { report } = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(report, 'claude-isolation-flags', 'ok', 'doctor.claude_isolation_flags.ok');
  assert.equal(c.params.count, roundFlags().length - 1);
});

test('claude-isolation-flags: --max-turns, hidden from the help of 2.1.281 and measured to work, is not required; --setting-sources is', async () => {
  let fx = withClaude(setup(), claudeScript({ help: roundFlags().filter((f) => f !== '--max-turns') }));
  let r = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(r.report, 'claude-isolation-flags', 'ok', 'doctor.claude_isolation_flags.ok');
  assert.deepEqual(c.params.hidden, ['--max-turns']);
  assert.match(c.message, /--max-turns/);
  fx = withClaude(setup(), claudeScript({ help: roundFlags().filter((f) => f !== '--max-turns' && f !== '--setting-sources') }));
  r = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const failed = assertCheck(r.report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing');
  assert.deepEqual(failed.params.missing, ['--setting-sources']);
});

// The second stranger's F18 (01/10/2026): the message said --max-turns is not in
// the help of "Claude Code 2.1.281" on a machine that had 2.1.286, a version
// written into a sentence that is about whatever is installed. It names no
// version now, in either language.
test('claude-isolation-flags: the ok message says "the installed version", never a Claude Code version number, in both languages', async () => {
  const fx = withClaude(setup(), claudeScript({ help: roundFlags().filter((f) => f !== '--max-turns') }));
  const { report } = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(report, 'claude-isolation-flags', 'ok', 'doctor.claude_isolation_flags.ok');
  assert.doesNotMatch(c.message, /\d+\.\d+\.\d+/);
  assert.match(c.message, /not in the help of the installed version/);
  for (const lang of ['en', 'pt-BR']) {
    const rendered = renderMessage(createTranslator(lang), c.messageKey, c.params);
    assert.doesNotMatch(rendered, /\d+\.\d+\.\d+/, lang);
    assert.match(rendered, /--max-turns/, lang);
  }
  assert.match(renderMessage(createTranslator('pt-BR'), c.messageKey, c.params), /na ajuda da versão instalada/);
});

test('claude-isolation-flags: a CLI whose --help lacks --disable-slash-commands or --tools fails naming it; --max-turns stays exempt', async () => {
  for (const flag of ['--disable-slash-commands', '--tools']) {
    const fx = withClaude(setup(), claudeScript({ help: roundFlags().filter((f) => f !== flag && f !== '--max-turns') }));
    const { report, code } = await doctor(fx, ['--only', 'claude-isolation-flags']);
    const c = assertCheck(report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing');
    assert.deepEqual(c.params.missing, [flag]);
    assert.equal(code, EXIT.FAILURE);
  }
  // --allowed-tools, printed by the CLI beside --allowedTools, is not --tools.
  const help = [...roundFlags().filter((f) => f !== '--tools'), '--allowed-tools', '--disallowed-tools'];
  const fx = withClaude(setup(), claudeScript({ help }));
  const { report } = await doctor(fx, ['--only', 'claude-isolation-flags']);
  assert.deepEqual(assertCheck(report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing').params.missing, ['--tools']);
});

test('claude-isolation-flags: a --help that fails, or exits 0 printing nothing, is never ok', async () => {
  let fx = withClaude(setup(), claudeScript({ helpExit: 2 }));
  let r = await doctor(fx, ['--only', 'claude-isolation-flags']);
  assertCheck(r.report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.failed');
  fx = withClaude(setup(), claudeScript({ help: [], before: 'if [ "$1" = --help ]; then exit 0; fi\n' }));
  r = await doctor(fx, ['--only', 'claude-isolation-flags']);
  const c = assertCheck(r.report, 'claude-isolation-flags', 'fail', 'doctor.claude_isolation_flags.missing');
  assert.deepEqual(c.params.missing, roundFlags().filter((f) => f !== '--max-turns'));
});

// --- include-projects --------------------------------------------------------

test('include-projects: passes when every listed project is under the default transcripts directory', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'ok', 'doctor.include_projects.ok');
  assert.equal(c.params.root, join(fx.home, '.claude', 'projects'));
  assert.equal(c.params.count, 1);
});

test('include-projects: an empty list fails, since a round then reads nothing and refuses', async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = []; }) });
  const { report, code } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'fail', 'doctor.include_projects.empty');
  assert.equal(c.params.key, 'sources.transcripts.include_projects');
  assert.equal(code, EXIT.FAILURE);
});

test('include-projects: a transcripts directory that does not exist fails and names machine set transcripts_dir', async () => {
  const fx = setup({ machine: { transcripts_dir: '~/nowhere' } });
  const { report } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
  assert.equal(c.params.root, join(fx.home, 'nowhere'));
  assert.equal(c.params.command, 'brain-kit machine set transcripts_dir <dir>');
});

test('include-projects: transcripts_dir with ~ is read from HOME', async () => {
  const fx = setup({ machine: { transcripts_dir: '~/sessions' } });
  mkdirSync(join(fx.home, 'sessions', '-home-ana-brain'), { recursive: true });
  const { report } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'ok', 'doctor.include_projects.ok');
  assert.equal(c.params.root, join(fx.home, 'sessions'));
});

test('include-projects: every listed project missing fails; some missing warns, naming only those', async () => {
  let fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = ['-home-ana-other']; }) });
  let r = await doctor(fx, ['--only', 'include-projects']);
  assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.all_missing');
  fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = ['-home-ana-brain', '-home-ana-other']; }) });
  r = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(r.report, 'include-projects', 'warn', 'doctor.include_projects.some_missing');
  assert.deepEqual(c.params.projects, ['-home-ana-other']);
  assert.equal(r.code, EXIT.OK);
});

test('include-projects: a listed project that cannot be read fails, since the round exits 4 on it', { skip: process.getuid?.() === 0 ? 'root reads any directory' : false }, async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = ['-home-ana-brain', '-home-ana-locked']; }) });
  const locked = join(fx.home, '.claude', 'projects', '-home-ana-locked');
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    const { report } = await doctor(fx, ['--only', 'include-projects']);
    const c = assertCheck(report, 'include-projects', 'fail', 'doctor.include_projects.unreadable');
    assert.deepEqual(c.params.projects, ['-home-ana-locked']);
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('include-projects: with transcripts in no curate source there is nothing to check', async () => {
  const fx = setup({
    config: configWith((c) => {
      c.curate.sources.required = [];
      c.curate.sources.best_effort = ['calendar'];
      c.sources.transcripts.include_projects = [];
    }),
  });
  const { report } = await doctor(fx, ['--only', 'include-projects']);
  assertCheck(report, 'include-projects', 'ok', 'doctor.include_projects.not_used');
});

// A new vault's list names its own project, and Claude Code makes that
// project's folder only when a session first runs in the vault. Until then
// the folder is not there, which is no failure; any other missing name still
// is one (the stranger's M4, 01/10/2026).
function ownProject(fx) {
  return claudeProjectName(realpathSync(fx.root));
}

// Rewrites the vault's list once its own project name is known (the vault's
// path only exists after setup); `names` receives that name.
function listProjects(fx, names) {
  const file = join(fx.root, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.sources.transcripts.include_projects = names(ownProject(fx));
  writeFileSync(file, JSON.stringify(config, null, 2));
  return fx;
}

const PROJECTS_DIR = (fx) => join(fx.home, '.claude', 'projects');

test('include-projects: the empty list names the exact edit, the form of an entry, what "all" means, and the doc that explains it', async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = []; }) });
  const { report, code } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'fail', 'doctor.include_projects.empty');
  assert.equal(code, EXIT.FAILURE);
  assert.equal(c.params.project, ownProject(fx), 'what the entry is on this machine');
  assert.equal(c.params.doc, 'docs/scheduling.md');
  assert.match(c.message, /sources\.transcripts\.include_projects/);
  // The entry that makes this vault read its own sessions on any machine, not the name of this clone's project.
  assert.ok(c.message.includes('["{vault}"]'), c.message);
  assert.ok(!c.message.includes(`["${ownProject(fx)}"]`), c.message);
  assert.match(c.message, /name of a directory under /);
  assert.match(c.message, /"all" is accepted .* every project on this machine/);
  assert.match(c.message, /docs\/scheduling\.md/);
  assert.match(c.message, /Before the first round/);
  // The doc is there, and has the section the message cites.
  const doc = readFileSync(join(KIT_ROOT, 'docs', 'scheduling.md'), 'utf8');
  assert.match(doc, /^## Before the first round$/m);
  assert.match(doc, /every character that is not a letter or a digit/, 'the doc says how a project directory is named');
});

test('include-projects: the empty list in Portuguese carries the same edit, "all" and doc', async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = []; }) });
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'include-projects', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.ok(f.stdout().includes('["{vault}"]'), f.stdout());
  assert.match(f.stdout(), /"all"/);
  assert.match(f.stdout(), /docs\/scheduling\.md/);
  assert.match(f.stdout(), /Before the first round/);
  // No placeholder is left over; {vault} is the entry the message offers.
  assert.doesNotMatch(f.stdout(), /\{(?!vault\})[a-z_]+\}/);
});

test('include-projects: the vault\'s own project, with no session run in the vault yet, is ok with a note that it has no sessions yet', async () => {
  const fx = listProjects(setup(), (own) => [own]);
  assert.ok(!existsSync(join(PROJECTS_DIR(fx), ownProject(fx))));
  const { report, code } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'ok', 'doctor.include_projects.no_sessions_yet');
  assert.deepEqual(c.params.projects, [ownProject(fx)]);
  assert.match(c.message, /no sessions yet/);
  assert.equal(code, EXIT.OK);
});

test('include-projects: on a machine where Claude Code never wrote a session, the default projects folder is not there either, and the vault\'s own project is still only waiting', async () => {
  const fx = listProjects(setup({ curator: false }), (own) => [own]);
  assert.ok(!existsSync(PROJECTS_DIR(fx)));
  const { report } = await doctor(fx, ['--only', 'include-projects']);
  assertCheck(report, 'include-projects', 'ok', 'doctor.include_projects.no_sessions_yet');
});

test('include-projects: a projects folder that was named on purpose (machine transcripts_dir), or moved by CLAUDE_CONFIG_DIR, and is not there still fails', async () => {
  const named = listProjects(setup({ curator: false, machine: { transcripts_dir: '~/nowhere' } }), (own) => [own]);
  assertCheck((await doctor(named, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
  const moved = listProjects(setup({ curator: false }), (own) => [own]);
  const { report } = await doctor(moved, ['--only', 'include-projects'], { env: { ...moved.env, CLAUDE_CONFIG_DIR: join(moved.home, 'elsewhere') } });
  assertCheck(report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
});

// Claude Code keeps its projects under CLAUDE_CONFIG_DIR when that is set, so
// an old ~/.claude/projects that is still there says nothing about where this
// vault's sessions are: the vault's own project missing from it is not
// "waiting", it is wherever the sessions are not. The same list failed before
// the vault's own project was excused (all_missing), and still does.
test('include-projects: with CLAUDE_CONFIG_DIR set and the default folder present, the vault\'s own project missing from it still fails, as it did; naming the folder in machine.json says where to look', async () => {
  const fx = listProjects(setup(), (own) => [own]);
  assert.ok(existsSync(PROJECTS_DIR(fx)));
  const moved = { ...fx.env, CLAUDE_CONFIG_DIR: join(fx.home, 'elsewhere') };
  const r = await doctor(fx, ['--only', 'include-projects'], { env: moved });
  const c = assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.all_missing');
  assert.deepEqual(c.params.projects, [ownProject(fx)]);
  // The same machine, the folder named on purpose: the person has said where it is, and the project is waiting there.
  const named = listProjects(setup({ machine: { transcripts_dir: '~/sessions' } }), (own) => [own]);
  mkdirSync(join(named.home, 'sessions'), { recursive: true });
  const n = await doctor(named, ['--only', 'include-projects'], { env: { ...named.env, CLAUDE_CONFIG_DIR: join(named.home, 'elsewhere') } });
  assertCheck(n.report, 'include-projects', 'ok', 'doctor.include_projects.no_sessions_yet');
  // An empty CLAUDE_CONFIG_DIR is no setting.
  const blank = await doctor(fx, ['--only', 'include-projects'], { env: { ...fx.env, CLAUDE_CONFIG_DIR: '' } });
  assertCheck(blank.report, 'include-projects', 'ok', 'doctor.include_projects.no_sessions_yet');
});

test('include-projects: a projects folder that is a broken link, or a file, is not "never used": the vault\'s own project is not excused under it', async () => {
  const link = listProjects(setup({ curator: false }), (own) => [own]);
  mkdirSync(join(link.home, '.claude'), { recursive: true });
  symlinkSync(join(link.base, 'unmounted', 'volume'), PROJECTS_DIR(link));
  assertCheck((await doctor(link, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
  const file = listProjects(setup({ curator: false }), (own) => [own]);
  mkdirSync(join(file.home, '.claude'), { recursive: true });
  writeFileSync(PROJECTS_DIR(file), 'not a folder');
  assertCheck((await doctor(file, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
});

test('include-projects: with the default projects folder absent, the vault\'s own project is excused only when it is ALL that is listed: beside a typo it fails', async () => {
  const fx = listProjects(setup({ curator: false }), (own) => [own, '-home-ana-typo']);
  assert.ok(!existsSync(PROJECTS_DIR(fx)));
  assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
});

test('include-projects: only the vault\'s own project is excused; a missing name that is not it fails as before, alone or beside the vault\'s own', async () => {
  let fx = listProjects(setup(), () => ['-home-ana-typo']);
  assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.all_missing');
  fx = listProjects(setup(), (own) => [own, '-home-ana-typo']);
  const c = assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.all_missing');
  assert.deepEqual(c.params.projects, [ownProject(fx), '-home-ana-typo'], 'none of the listed names exists, the vault\'s own one included, in the order listed');
  const bare = listProjects(setup({ curator: false }), () => ['-home-ana-typo']);
  assertCheck((await doctor(bare, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
});

test('include-projects: the vault\'s own project waiting beside a project that is there is ok and names the one waiting; a typo beside them only warns, naming the typo alone', async () => {
  let fx = listProjects(setup(), (own) => [own, '-home-ana-brain']);
  let c = assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'ok', 'doctor.include_projects.some_waiting');
  assert.deepEqual(c.params.projects, [ownProject(fx)]);
  assert.equal(c.params.count, 1);
  fx = listProjects(setup(), (own) => [own, '-home-ana-brain', '-home-ana-typo']);
  c = assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'warn', 'doctor.include_projects.some_missing');
  assert.deepEqual(c.params.projects, ['-home-ana-typo']);
});

test('include-projects: once a session has run in the vault its folder is found like any project, and one that cannot be read still fails', { skip: process.getuid?.() === 0 ? 'root reads any directory' : false }, async () => {
  const fx = listProjects(setup(), (own) => [own]);
  const own = join(PROJECTS_DIR(fx), ownProject(fx));
  mkdirSync(own);
  assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'ok', 'doctor.include_projects.ok');
  chmodSync(own, 0o000);
  try {
    assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'fail', 'doctor.include_projects.unreadable');
  } finally {
    chmodSync(own, 0o700);
  }
});

test('include-projects: the note is in Portuguese too, and says a round has nothing to read until a session has run', async () => {
  const fx = listProjects(setup(), (own) => [own]);
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'include-projects', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.match(f.stdout(), /ok\s+include-projects\s+.*ainda sem sessões/);
  assert.doesNotMatch(f.stdout(), /\{[a-z_]+\}/);
});

// Phase 5a, task 4: "all" is counted as the round resolves it, today: every
// directory under the transcripts directory, minus those a pattern of
// exclude_path_patterns leaves out whole; a plain file is no project.
test('include-projects: "all" passes saying how many projects it reads today, the excluded directories left out of the count', async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = 'all'; c.sources.transcripts.exclude_path_patterns = ['/-tmp-', '--claude-worktrees-']; }) });
  const projects = join(fx.home, '.claude', 'projects');
  for (const dir of ['-home-ana-code', '-tmp-scratch', '-home-ana-brain--claude-worktrees-agent-1']) mkdirSync(join(projects, dir));
  writeFileSync(join(projects, 'stray.jsonl'), '{}\n');
  const { report, code } = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(report, 'include-projects', 'ok', 'doctor.include_projects.all');
  assert.deepEqual(c.params, { count: 2, root: projects });
  assert.equal(c.message, `all (2 project(s) today) under ${projects}`);
  assert.equal(code, EXIT.OK);
  // A directory made after the configuration was written counts the next time.
  mkdirSync(join(projects, '-home-ana-new'));
  assert.equal(assertCheck((await doctor(fx, ['--only', 'include-projects'])).report, 'include-projects', 'ok', 'doctor.include_projects.all').params.count, 3);
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'include-projects', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.match(f.stdout(), /all \(3 projeto\(s\) hoje\) em /);
});

test('include-projects: "all" over a transcripts directory with no project left fails naming the key; a missing directory fails as for a list', async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = 'all'; c.sources.transcripts.exclude_path_patterns = ['-home-ana-']; }) });
  let r = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.all_empty');
  assert.deepEqual(c.params, { key: 'sources.transcripts.include_projects', file: join(fx.root, 'brain-kit.config.json'), root: join(fx.home, '.claude', 'projects'), token: '{vault}' });
  assert.match(c.message, /is "all", but .* holds no project directory today/);
  assert.equal(r.code, EXIT.FAILURE);
  const bare = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = 'all'; }), machine: { transcripts_dir: '~/empty' } });
  mkdirSync(join(bare.home, 'empty'));
  r = await doctor(bare, ['--only', 'include-projects']);
  assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.all_empty');
  const gone = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = 'all'; }), machine: { transcripts_dir: '~/nowhere' } });
  r = await doctor(gone, ['--only', 'include-projects']);
  assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.root_missing');
});

test('include-projects: a list holding "all" names a directory called all, and an empty list still fails', async () => {
  let fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = ['all']; }) });
  let r = await doctor(fx, ['--only', 'include-projects']);
  assert.deepEqual(assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.all_missing').params.projects, ['all']);
  fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = []; }) });
  r = await doctor(fx, ['--only', 'include-projects']);
  assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.empty');
});

// Ruling R-A7: a project reached through a link is the round's own reading
// of it (projectEntryKind): one it can follow is a project, counted by
// "all"; one it cannot follow is unread, a failure naming it, never
// "missing" and never left out of the count.
test('include-projects: a symlinked project is counted when it can be followed, and fails as unread when it cannot, under "all" and a list', async () => {
  const fx = setup({ config: configWith((c) => { c.sources.transcripts.include_projects = 'all'; }) });
  const projects = join(fx.home, '.claude', 'projects');
  const elsewhere = join(fx.base, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(projects, '-home-ana-linked'));
  let r = await doctor(fx, ['--only', 'include-projects']);
  assert.deepEqual(assertCheck(r.report, 'include-projects', 'ok', 'doctor.include_projects.all').params.count, 2);
  symlinkSync(join(fx.base, 'unmounted', 'volume'), join(projects, '-home-ana-gone'));
  r = await doctor(fx, ['--only', 'include-projects']);
  const c = assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.unreadable');
  assert.deepEqual(c.params.projects, ['-home-ana-gone']);
  assert.match(c.message, /Fix the directory's permissions, or the link that leads to it\./);
  const listed = setup({ config: configWith((cfg) => { cfg.sources.transcripts.include_projects = ['-home-ana-brain', '-home-ana-gone', '-home-ana-absent']; }) });
  symlinkSync(join(listed.base, 'unmounted', 'volume'), join(listed.home, '.claude', 'projects', '-home-ana-gone'));
  r = await doctor(listed, ['--only', 'include-projects']);
  assert.deepEqual(assertCheck(r.report, 'include-projects', 'fail', 'doctor.include_projects.unreadable').params.projects, ['-home-ana-gone'], 'a dangling link is unread; the absent name alone would only warn');
});

// --- watermark ---------------------------------------------------------------

function markAt(fx, day) {
  writeFileSync(join(fx.stateDir, 'watermark.json'), JSON.stringify({ sources: { transcripts: day } }));
}

test('watermark: a mark at yesterday passes and shows the day as DD/MM/YYYY with 0 days behind', async () => {
  const fx = setup();
  const now = new Date('2026-09-24T15:00:00Z');
  markAt(fx, '2026-09-23');
  const { report } = await doctor(fx, ['--only', 'watermark'], { now });
  const c = assertCheck(report, 'watermark', 'ok', 'doctor.watermark.ok');
  assert.deepEqual(c.params.marks, ['transcripts 23/09/2026 (0)']);
});

test('watermark: three days behind still passes; four days behind warns and names curate', async () => {
  const fx = setup();
  const now = new Date('2026-09-24T15:00:00Z');
  markAt(fx, '2026-09-20');
  let r = await doctor(fx, ['--only', 'watermark'], { now });
  assertCheck(r.report, 'watermark', 'ok', 'doctor.watermark.ok');
  markAt(fx, '2026-09-19');
  r = await doctor(fx, ['--only', 'watermark'], { now });
  const c = assertCheck(r.report, 'watermark', 'warn', 'doctor.watermark.behind');
  assert.deepEqual(c.params.sources, ['transcripts']);
  assert.deepEqual(c.params.marks, ['transcripts 19/09/2026 (4)']);
  assert.equal(c.params.command, 'brain-kit curate');
});

test('watermark: yesterday is counted in the vault time zone, not in UTC', async () => {
  const fx = setup({ config: configWith((c) => { c.vault.timezone = 'America/Argentina/Buenos_Aires'; }) });
  // 02:00 UTC on 24/09 is still 23/09 at UTC-3, so yesterday there is 22/09.
  const now = new Date('2026-09-24T02:00:00Z');
  markAt(fx, '2026-09-22');
  const { report } = await doctor(fx, ['--only', 'watermark'], { now });
  const c = assertCheck(report, 'watermark', 'ok', 'doctor.watermark.ok');
  assert.deepEqual(c.params.marks, ['transcripts 22/09/2026 (0)']);
});

test('watermark: a mark on a day that has not ended fails and names the reopen command', async () => {
  const fx = setup();
  const now = new Date('2026-09-24T15:00:00Z');
  markAt(fx, '2026-09-24');
  const { report, code } = await doctor(fx, ['--only', 'watermark'], { now });
  const c = assertCheck(report, 'watermark', 'fail', 'doctor.watermark.future');
  assert.equal(c.params.command, 'brain-kit watermark reopen transcripts 2026-09-23');
  assert.equal(code, EXIT.FAILURE);
});

test('watermark: no mark yet warns; a mark file that cannot be read fails', async () => {
  const fx = setup();
  rmSync(join(fx.stateDir, 'watermark.json'));
  let r = await doctor(fx, ['--only', 'watermark']);
  const c = assertCheck(r.report, 'watermark', 'warn', 'doctor.watermark.unset');
  assert.deepEqual(c.params.sources, ['transcripts']);
  writeFileSync(join(fx.stateDir, 'watermark.json'), '{ nope');
  r = await doctor(fx, ['--only', 'watermark']);
  assertCheck(r.report, 'watermark', 'fail', 'doctor.watermark.unreadable');
});

test('watermark: a source the mark holds but the configuration no longer requires is still reported', async () => {
  const fx = setup();
  const now = new Date('2026-09-24T15:00:00Z');
  writeFileSync(join(fx.stateDir, 'watermark.json'), JSON.stringify({ sources: { transcripts: '2026-09-23', calendar: '2026-09-10' } }));
  const { report } = await doctor(fx, ['--only', 'watermark'], { now });
  const c = assertCheck(report, 'watermark', 'warn', 'doctor.watermark.behind');
  assert.deepEqual(c.params.sources, ['calendar']);
});

// --- last-run ----------------------------------------------------------------

function writeLastRun(fx, value) {
  writeFileSync(join(fx.stateDir, 'last-run.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

test('last-run: a round that ran the model passes, with its time as DD/MM/YYYY HH:MM, duration, turns and cost', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'last-run']);
  const c = assertCheck(report, 'last-run', 'ok', 'doctor.last_run.ok');
  assert.match(c.params.at, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
  assert.equal(c.params.seconds, 120);
  assert.equal(c.params.turns, 12);
  assert.equal(c.params.cost, 0.42);
});

test('last-run: exit 0 in under 20 seconds with no model turn is the dead round of 21/08/2026, and fails', async () => {
  const fx = setup();
  for (const run of [
    lastRun({ durationMs: 6000, numTurns: 0, reasonCode: 'nothing_proposed' }),
    lastRun({ durationMs: 19999, numTurns: null, costUsd: null, reasonCode: 'proposed' }),
    lastRun({ durationMs: 6000, numTurns: 0, reasonCode: undefined }),
  ]) {
    writeLastRun(fx, run);
    const { report, code } = await doctor(fx, ['--only', 'last-run']);
    const c = assertCheck(report, 'last-run', 'fail', 'doctor.last_run.dead');
    assert.equal(c.params.command, 'brain-kit curate --keep-stream');
    assert.equal(code, EXIT.FAILURE);
  }
});

test('last-run: at 20 seconds, with a model turn, or ended before the model on purpose, a fast round is not dead', async () => {
  const fx = setup();
  for (const run of [
    lastRun({ durationMs: 20000, numTurns: 0 }),
    lastRun({ durationMs: 6000, numTurns: 1 }),
    lastRun({ durationMs: 300, numTurns: null, reasonCode: 'up_to_date' }),
    lastRun({ durationMs: 900, numTurns: null, reasonCode: 'nothing_to_curate' }),
  ]) {
    writeLastRun(fx, run);
    const { report } = await doctor(fx, ['--only', 'last-run']);
    assertCheck(report, 'last-run', 'ok', 'doctor.last_run.ok');
  }
});

test('last-run: a postponed, degraded or unavailable round warns; any other non-zero exit fails, with its reason', async () => {
  const fx = setup();
  for (const exit of [EXIT.DEGRADED, EXIT.UNAVAILABLE, EXIT.TEMPFAIL]) {
    writeLastRun(fx, lastRun({ exit, reason: 'the reason' }));
    const { report } = await doctor(fx, ['--only', 'last-run']);
    const c = assertCheck(report, 'last-run', 'warn', 'doctor.last_run.soft');
    assert.equal(c.params.exit, exit);
  }
  for (const exit of [EXIT.FAILURE, EXIT.USAGE, EXIT.SOURCE_UNREAD]) {
    writeLastRun(fx, lastRun({ exit, reason: 'transcripts (0/1) was not read.' }));
    const { report, code } = await doctor(fx, ['--only', 'last-run']);
    const c = assertCheck(report, 'last-run', 'fail', 'doctor.last_run.failed');
    assert.equal(c.params.reason, 'transcripts (0/1) was not read.');
    assert.equal(c.params.logs, join(fx.stateDir, 'logs'));
    assert.equal(code, EXIT.FAILURE);
  }
});

// docs/incidents.md, 30/09/2026: an expired login exits 69, but no later
// window passes it on its own, so doctor never says "the next window
// retries" for it.
test('last-run: an expired login (69, auth_expired) fails with its reason, never reads as a soft exit', async () => {
  const fx = setup();
  const reason = 'brain-kit curate: the round stopped because the Claude Code login has expired or is not valid (the CLI said: Failed to authenticate). Run claude in a terminal and log in again with /login.';
  writeLastRun(fx, lastRun({ exit: EXIT.UNAVAILABLE, reasonCode: 'auth_expired', reason }));
  const { report, code } = await doctor(fx, ['--only', 'last-run']);
  const c = assertCheck(report, 'last-run', 'fail', 'doctor.last_run.failed');
  assert.equal(c.params.exit, EXIT.UNAVAILABLE);
  assert.equal(c.params.reason, reason);
  assert.equal(code, EXIT.FAILURE);
  writeLastRun(fx, lastRun({ exit: EXIT.UNAVAILABLE, reasonCode: 'no_network', reason: 'no network' }));
  assertCheck((await doctor(fx, ['--only', 'last-run'])).report, 'last-run', 'warn', 'doctor.last_run.soft');
});

// 30/09/2026: a spent usage limit exits 75 and lifts on its own, so it warns.
test('last-run: a spent usage limit (75, usage_limited) warns with its reason, the next window retries', async () => {
  const fx = setup();
  const reason = 'brain-kit curate: the model\'s usage limit is spent (resets 11am). Nothing was curated.';
  writeLastRun(fx, lastRun({ exit: EXIT.TEMPFAIL, reasonCode: 'usage_limited', reason }));
  const { report, code } = await doctor(fx, ['--only', 'last-run']);
  const c = assertCheck(report, 'last-run', 'warn', 'doctor.last_run.soft');
  assert.equal(c.params.reason, reason);
  assert.notEqual(code, EXIT.FAILURE);
});

test('last-run: no record yet warns and names curate; a record that cannot be read, or holds no exit, fails', async () => {
  const fx = setup();
  rmSync(join(fx.stateDir, 'last-run.json'));
  let r = await doctor(fx, ['--only', 'last-run']);
  const c = assertCheck(r.report, 'last-run', 'warn', 'doctor.last_run.none');
  assert.equal(c.params.command, 'brain-kit curate');
  writeLastRun(fx, '{ nope');
  r = await doctor(fx, ['--only', 'last-run']);
  assertCheck(r.report, 'last-run', 'fail', 'doctor.last_run.unreadable');
  writeLastRun(fx, { at: new Date().toISOString(), exit: '0' });
  r = await doctor(fx, ['--only', 'last-run']);
  assertCheck(r.report, 'last-run', 'fail', 'doctor.last_run.no_exit');
});

// --- schedule ----------------------------------------------------------------

function unitDir(fx) {
  return join(fx.home, '.config', 'systemd', 'user');
}

test('schedule: an installed, current and enabled timer passes with its next three fire times', async () => {
  const fx = setup();
  const now = new Date(2026, 8, 24, 15, 0);
  const { report } = await doctor(fx, ['--only', 'schedule'], { now });
  const c = assertCheck(report, 'schedule', 'ok', 'doctor.schedule.ok');
  assert.equal(c.params.platform, 'systemd');
  assert.equal(c.params.name, 'brain-kit-curate-ana-brain');
  assert.deepEqual(c.params.times, ['24/09/2026 20:00', '25/09/2026 09:30', '25/09/2026 14:00']);
});

test('schedule: nothing installed warns and names schedule install', async () => {
  const fx = setup();
  rmSync(unitDir(fx), { recursive: true });
  const { report, code } = await doctor(fx, ['--only', 'schedule']);
  const c = assertCheck(report, 'schedule', 'warn', 'doctor.schedule.not_installed');
  assert.equal(c.params.command, 'brain-kit schedule install');
  assert.equal(code, EXIT.OK);
});

test('schedule: installed but not active fails, since no round starts', async () => {
  const fx = setup({ tools: { systemctl: 'inactive' } });
  const { report, code } = await doctor(fx, ['--only', 'schedule']);
  const c = assertCheck(report, 'schedule', 'fail', 'doctor.schedule.inactive');
  assert.match(c.params.detail, /inactive/);
  assert.equal(code, EXIT.FAILURE);
});

test('schedule: a timer that differs from what install would write now warns', async () => {
  const fx = setup();
  const timer = join(unitDir(fx), 'brain-kit-curate-ana-brain.timer');
  writeFileSync(timer, readFileSync(timer, 'utf8').replace('OnCalendar=*-*-* 14:00:00', 'OnCalendar=*-*-* 15:00:00'));
  const { report } = await doctor(fx, ['--only', 'schedule']);
  assertCheck(report, 'schedule', 'warn', 'doctor.schedule.outdated');
});

test('schedule: when status itself refuses, the check fails with status\'s own message', async () => {
  const fx = setup({ tools: { claude: 'absent' } });
  const { report } = await doctor(fx, ['--only', 'schedule']);
  const c = assertCheck(report, 'schedule', 'fail', 'schedule.claude_not_found');
  assert.equal(c.params.bin, 'claude');
});

// --- notify ------------------------------------------------------------------

test('notify: a notify_command that resolves passes, and doctor never runs it', async () => {
  const fx = setup();
  const mark = join(fx.base, 'notified');
  writeScript(join(fx.toolsDir, 'notify'), `: > "${mark}"`);
  const { report } = await doctor(fx, ['--only', 'notify']);
  const c = assertCheck(report, 'notify', 'ok', 'doctor.notify.ok');
  assert.equal(c.params.program, join(fx.toolsDir, 'notify'));
  assert.equal(existsSync(mark), false);
});

test('notify: none configured warns that failures are only in the log; one that does not resolve warns too', async () => {
  let fx = setup({ machine: { notify_command: undefined } });
  let r = await doctor(fx, ['--only', 'notify']);
  let c = assertCheck(r.report, 'notify', 'warn', 'doctor.notify.unset');
  assert.equal(c.params.logs, join(fx.stateDir, 'logs'));
  assert.match(c.params.command, /^brain-kit machine set notify_command /);
  fx = setup({ machine: { notify_command: [] } });
  r = await doctor(fx, ['--only', 'notify']);
  assertCheck(r.report, 'notify', 'warn', 'doctor.notify.unset');
  fx = setup({ machine: { notify_command: ['no-such-notifier', 'x'] } });
  r = await doctor(fx, ['--only', 'notify']);
  c = assertCheck(r.report, 'notify', 'warn', 'doctor.notify.not_found');
  assert.equal(c.params.program, 'no-such-notifier');
});

// --- phase 3: privacy-keywords, round-scope, connectors and --probe ----------

const CAL_PREFIX = 'mcp__claude_ai_Google_Calendar__';
const DRIVE_PREFIX = 'mcp__claude_ai_Google_Drive__';
const CAL_TOOLS = ['list_events', 'get_event', 'list_calendars'].map((tool) => CAL_PREFIX + tool);
const DRIVE_TOOLS = ['search_files', 'read_file_content', 'get_file_metadata'].map((tool) => DRIVE_PREFIX + tool);
const CAL_SERVER = 'claude.ai Google Calendar';
const DRIVE_SERVER = 'claude.ai Google Drive';
const REAL_CAT = findOnPath('cat');
const REAL_SLEEP = findOnPath('sleep');

// Both connector sources on, as a person turns them on (docs/connectors.md):
// the calendar with the owner's main calendar, the meeting notes with the en
// pack's literal and the three tools the source needs.
function connectorConfig(edit = () => {}) {
  return configWith((c) => {
    c.sources.calendar.enabled = true;
    c.sources.calendar.calendars = ['primary'];
    c.sources.calendar.tool_suffixes = ['list_events', 'get_event', 'list_calendars'];
    c.sources.meeting_notes.enabled = true;
    c.sources.meeting_notes.search_title_contains = 'Notes by Gemini';
    c.sources.meeting_notes.tool_suffixes = ['search_files', 'read_file_content', 'get_file_metadata'];
    edit(c);
  });
}

// A scratch CLAUDE_CONFIG_DIR holding the user settings a round in
// connector mode would load; never the machine's own.
function userSettings(fx, settings) {
  const dir = join(fx.base, 'claude-config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  return { ...fx.env, CLAUDE_CONFIG_DIR: dir };
}

// A last round with these fields laid over a healthy one.
function writeRoundWith(fx, fields) {
  writeLastRun(fx, lastRun(fields));
}

function connectorLines(report) {
  return report.checks.filter((c) => c.id === 'connectors');
}

function byKey(report, messageKey) {
  const found = connectorLines(report).filter((c) => c.messageKey === messageKey);
  assert.equal(found.length, 1, `${messageKey}: ${JSON.stringify(connectorLines(report))}`);
  return found[0];
}

function lineFor(report, source, messageKey) {
  const found = connectorLines(report).filter((c) => c.params.source === source && (messageKey === undefined || c.messageKey === messageKey));
  assert.equal(found.length, 1, `${source} ${messageKey}: ${JSON.stringify(connectorLines(report))}`);
  return found[0];
}

test('privacy-keywords: the fixture\'s list passes, naming how many keywords lint refuses on added lines', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'privacy-keywords']);
  const c = assertCheck(report, 'privacy-keywords', 'ok', 'doctor.privacy_keywords.ok');
  assert.deepEqual(c.params, { count: PACK_KEYWORDS.length, setting: 'privacy.third_party_keywords' });
});

// Since 02/10/2026 the packs ship no keyword: the curator records everything
// by default, and the list is a backstop a person turns on. No list, an empty
// one or only blank entries is that default, said as such, never a warning.
test('privacy-keywords: no list, an empty one, or only blank entries is ok, saying the backstop is off', async () => {
  for (const keywords of [undefined, [], ['   ', '']]) {
    const config = configWith((c) => {
      if (keywords === undefined) delete c.privacy.third_party_keywords;
      else c.privacy.third_party_keywords = keywords;
    });
    const fx = setup({ config });
    const { report, code } = await doctor(fx, ['--only', 'privacy-keywords']);
    const c = assertCheck(report, 'privacy-keywords', 'ok', 'doctor.privacy_keywords.off');
    assert.deepEqual(c.params, { setting: 'privacy.third_party_keywords' });
    assert.match(c.message, /^no keywords set in privacy\.third_party_keywords; the backstop is off/);
    assert.equal(code, EXIT.OK);
  }
  const pt = setup({ config: configWith((c) => { c.lang = 'pt-BR'; c.privacy.third_party_keywords = []; }) });
  const c = check((await doctor(pt, ['--only', 'privacy-keywords'])).report, 'privacy-keywords');
  assert.equal(c.status, 'ok');
  assert.match(c.message, /^nenhuma palavra-chave em privacy\.third_party_keywords; a rede de proteção do lint está desligada/);
  const broken = setup({ configText: '{ not json' });
  assertCheck((await doctor(broken, ['--only', 'privacy-keywords'])).report, 'privacy-keywords', 'warn', 'doctor.curate.config_unknown');
});

test('round-scope: with nothing added, a round reaches nothing beyond the vault and its plan', async () => {
  const fx = setup();
  const { report } = await doctor(fx, ['--only', 'round-scope']);
  assertCheck(report, 'round-scope', 'ok', 'doctor.round_scope.ok');
});

test('round-scope: every allow rule the vault adds that reads or writes outside the vault, or runs a command, is named', async () => {
  const fx = setup();
  const inside = ['Read(./**)', 'Read(notes/**)', 'Glob(**)', 'Grep(*.md)', 'Edit(./drafts/**)', `Read(//${fx.root.slice(1)}/notes/**)`, 'ToolSearch', 'WebSearch', 'WebFetch(//example.com/**)'];
  const beyond = ['Read(//**)', 'Read(~/notes/**)', 'Grep(/etc/**)', 'Read(../other/**)', 'Read(notes/*/../../../etc/**)', 'Glob({a,b}/**)', 'Edit(//tmp/elsewhere/**)', 'Write(~/x.md)', 'Bash(cat:*)', `Read(//${fx.root.slice(1)}*)`];
  editJson(join(fx.root, 'brain-kit.config.json'), (c) => {
    c.curate.allowed_tools_extra = [...inside, ...beyond.slice(0, -2), `${beyond.at(-2)} ${beyond.at(-1)}`];
  });
  const { report, code } = await doctor(fx, ['--only', 'round-scope']);
  const c = assertCheck(report, 'round-scope', 'warn', 'doctor.round_scope.extra');
  assert.deepEqual(c.params, { setting: 'curate.allowed_tools_extra', file: 'brain-kit.config.json', rules: beyond });
  assert.equal(code, EXIT.OK);
});

test('round-scope: in connector mode a user read rule the round records instead of denying is named, with the settings file', async () => {
  const fx = setup({ config: connectorConfig() });
  // A read rule over the vault, and one over the folder a round's digests go in (ruling R-F2), are named; one
  // disjoint from both is mirrored as a deny and not named, and since 01/10/2026 that includes one over the
  // transcripts folder, which a round no longer reads (it reads the digests).
  const digests = `Grep(//${fx.stateDir.slice(1)}/digests/**)`;
  const env = userSettings(fx, { permissions: { allow: ['Read(//etc/**)', 'Read(//**)', digests, 'Glob(~/.claude/projects/**)', 'Bash(rtk curl *)'] } });
  let { report } = await doctor(fx, ['--only', 'round-scope'], { env });
  const c = assertCheck(report, 'round-scope', 'warn', 'doctor.round_scope.user_reads');
  assert.deepEqual(c.params, { rules: ['Read(//**)', digests], files: [join(env.CLAUDE_CONFIG_DIR, 'settings.json')] });
  // So is one over the log folder, where a round that keeps its stream keeps its digests.
  const logs = `Read(//${fx.stateDir.slice(1)}/logs/**)`;
  ({ report } = await doctor(fx, ['--only', 'round-scope'], { env: userSettings(fx, { permissions: { allow: [logs] } }) }));
  assert.deepEqual(assertCheck(report, 'round-scope', 'warn', 'doctor.round_scope.user_reads').params.rules, [logs]);
  // Connector mode refused (a bare Bash): the round runs isolated, and the
  // read rule reaches nothing.
  const refused = userSettings(fx, { permissions: { allow: ['Read(//etc/**)', 'Bash'] } });
  ({ report } = await doctor(fx, ['--only', 'round-scope'], { env: refused }));
  assertCheck(report, 'round-scope', 'ok', 'doctor.round_scope.ok');
  // No connector source on: the user settings are never read.
  const off = setup();
  ({ report } = await doctor(off, ['--only', 'round-scope'], { env: userSettings(off, { permissions: { allow: ['Read(//etc/**)'] } }) }));
  assertCheck(report, 'round-scope', 'ok', 'doctor.round_scope.ok');
});

// --- cost-cap (phase 5a) -------------------------------------------------------

const BUDGET_PARAMS = Object.freeze({ setting: 'curate.budget_usd', file: 'brain-kit.config.json' });

test('cost-cap: a number is the cap, a key left out is the default said as such, and null is no cap; each passes', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  let c = assertCheck((await doctor(fx, ['--only', 'cost-cap'])).report, 'cost-cap', 'ok', 'doctor.cost_cap.set');
  assert.deepEqual(c.params, { usd: 5, ...BUDGET_PARAMS });
  assert.equal(c.message, 'each round is capped at 5 USD (curate.budget_usd in brain-kit.config.json)');
  editJson(file, (config) => { delete config.curate.budget_usd; });
  c = assertCheck((await doctor(fx, ['--only', 'cost-cap'])).report, 'cost-cap', 'ok', 'doctor.cost_cap.default');
  assert.deepEqual(c.params, { usd: 5, ...BUDGET_PARAMS });
  assert.equal(c.message, 'each round is capped at 5 USD, the default: curate.budget_usd is not set in brain-kit.config.json (null would run rounds with no cap)');
  editJson(file, (config) => { config.curate.budget_usd = null; });
  const r = await doctor(fx, ['--only', 'cost-cap']);
  c = assertCheck(r.report, 'cost-cap', 'ok', 'doctor.cost_cap.none');
  assert.deepEqual(c.params, { ...BUDGET_PARAMS });
  assert.equal(c.message, 'no cost cap: curate.budget_usd is null in brain-kit.config.json, so a round passes no --max-budget-usd');
  assert.equal(r.code, EXIT.OK);
});

test('cost-cap: a cap no round can run with fails, naming the value: 0 and anything else the schema refuses', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  for (const [value, shown] of [[0, '0'], [-1, '-1'], ['5', '"5"'], [true, 'true']]) {
    editJson(file, (config) => { config.curate.budget_usd = value; });
    const { report, code } = await doctor(fx, ['--only', 'cost-cap']);
    const c = assertCheck(report, 'cost-cap', 'fail', 'doctor.cost_cap.unusable');
    assert.deepEqual(c.params, { ...BUDGET_PARAMS, value: shown });
    assert.equal(c.message, `curate.budget_usd in brain-kit.config.json is ${shown}, and no round runs with that cap: set a positive number of USD, or null for no cap.`);
    assert.equal(code, EXIT.FAILURE);
  }
});

// Ruling R-A1: config-valid refuses a cap of 0 the way curate and validate
// do, through the schema's exclusiveMinimum, naming the key in either pack.
test('config-valid: a cost cap of 0 or below fails naming curate.budget_usd, in either pack; 0.01 and null pass', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  for (const value of [0, -1]) {
    editJson(file, (config) => { config.curate.budget_usd = value; });
    const { report, code } = await doctor(fx, ['--only', 'config-valid']);
    const c = assertCheck(report, 'config-valid', 'fail', 'doctor.config_valid.invalid');
    assert.deepEqual(c.params.errors, ['$.curate.budget_usd: must be > 0'], String(value));
    assert.equal(code, EXIT.FAILURE);
    for (const lang of ['en', 'pt-BR']) {
      const f = fakeIo();
      setVaultLang(fx, lang);
      await runDoctor([fx.root, '--only', 'config-valid'], f.io, createTranslator(lang), { env: fx.env, cwd: fx.root });
      assert.ok(f.stdout().includes('$.curate.budget_usd: must be > 0'), `${lang}: ${f.stdout()}`);
      assert.ok(f.stdout().includes(lang === 'en' ? 'is invalid' : 'é inválido'), `${lang}: ${f.stdout()}`);
    }
  }
  for (const value of [0.01, null]) {
    editJson(file, (config) => { config.curate.budget_usd = value; });
    const { report } = await doctor(fx, ['--only', 'config-valid,cost-cap']);
    assertCheck(report, 'config-valid', 'ok', 'doctor.config_valid.ok');
    assertCheck(report, 'cost-cap', 'ok', value === null ? 'doctor.cost_cap.none' : 'doctor.cost_cap.set');
  }
});

test('cost-cap: curate.enabled false passes saying so; a configuration doctor cannot read warns', async () => {
  let fx = setup({ config: configWith((c) => { c.curate.enabled = false; c.curate.budget_usd = 0; }) });
  assertCheck((await doctor(fx, ['--only', 'cost-cap'])).report, 'cost-cap', 'ok', 'doctor.curate.disabled');
  fx = setup({ configText: '{ not json' });
  assertCheck((await doctor(fx, ['--only', 'cost-cap'])).report, 'cost-cap', 'warn', 'doctor.curate.config_unknown');
});

test('cost-cap: the Portuguese pack says each case, no cap for null, with nothing left unfilled', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  const said = async () => {
    const f = fakeIo();
    setVaultLang(fx, 'pt-BR');
    await runDoctor([fx.root, '--only', 'cost-cap', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
    assert.doesNotMatch(f.stdout(), /\{[a-z_]+\}|\[object Object\]/);
    return f.stdout();
  };
  assert.ok((await said()).includes('cada rodada tem teto de 5 USD (curate.budget_usd em brain-kit.config.json)'));
  editJson(file, (config) => { delete config.curate.budget_usd; });
  assert.ok((await said()).includes('cada rodada tem teto de 5 USD, o padrão: curate.budget_usd não está definido em brain-kit.config.json (null faria as rodadas rodarem sem teto)'));
  editJson(file, (config) => { config.curate.budget_usd = null; });
  assert.ok((await said()).includes('sem teto de custo: curate.budget_usd é null em brain-kit.config.json, então uma rodada não passa --max-budget-usd'));
  editJson(file, (config) => { config.curate.budget_usd = 0; });
  assert.ok((await said()).includes('curate.budget_usd em brain-kit.config.json é 0, e nenhuma rodada roda com esse teto: ponha um número positivo de USD, ou null para rodar sem teto.'));
});

// --- turn-cap and time-cap (phase 5a, ruling R-A3) ------------------------------

const TURNS_PARAMS = Object.freeze({ setting: 'curate.max_turns', file: 'brain-kit.config.json' });
const TIME_PARAMS = Object.freeze({ setting: 'curate.timeout_minutes', file: 'brain-kit.config.json' });

test('turn-cap: a whole number is the limit, a key left out is the default said as such, and null is no limit; each passes', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  let c = assertCheck((await doctor(fx, ['--only', 'turn-cap'])).report, 'turn-cap', 'ok', 'doctor.turn_cap.set');
  assert.deepEqual(c.params, { turns: 100, ...TURNS_PARAMS });
  assert.equal(c.message, 'each round stops after 100 turns (curate.max_turns in brain-kit.config.json)');
  editJson(file, (config) => { delete config.curate.max_turns; });
  c = assertCheck((await doctor(fx, ['--only', 'turn-cap'])).report, 'turn-cap', 'ok', 'doctor.turn_cap.default');
  assert.deepEqual(c.params, { turns: 100, ...TURNS_PARAMS });
  assert.equal(c.message, 'each round stops after 100 turns, the default: curate.max_turns is not set in brain-kit.config.json (null would run rounds with no turn limit)');
  editJson(file, (config) => { config.curate.max_turns = null; });
  const r = await doctor(fx, ['--only', 'turn-cap']);
  c = assertCheck(r.report, 'turn-cap', 'ok', 'doctor.turn_cap.none');
  assert.deepEqual(c.params, { ...TURNS_PARAMS });
  assert.equal(c.message, 'no turn limit: curate.max_turns is null in brain-kit.config.json, so a round passes no --max-turns');
  assert.equal(r.code, EXIT.OK);
});

test('turn-cap: a limit no round can run with fails, naming the value', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  for (const [value, shown] of [[0, '0'], [-3, '-3'], [2.5, '2.5'], ['100', '"100"']]) {
    editJson(file, (config) => { config.curate.max_turns = value; });
    const { report, code } = await doctor(fx, ['--only', 'turn-cap']);
    const c = assertCheck(report, 'turn-cap', 'fail', 'doctor.turn_cap.unusable');
    assert.deepEqual(c.params, { ...TURNS_PARAMS, value: shown });
    assert.equal(code, EXIT.FAILURE);
  }
});

test('time-cap: a number of minutes is the limit, and null or a key left out is no limit, the packs\' default; each passes', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  let c = assertCheck((await doctor(fx, ['--only', 'time-cap'])).report, 'time-cap', 'ok', 'doctor.time_cap.none');
  assert.deepEqual(c.params, { ...TIME_PARAMS });
  assert.equal(c.message, 'no time limit: curate.timeout_minutes is null or not set in brain-kit.config.json, so a round\'s model runs until it ends; one that hangs holds the vault lock until you stop it');
  editJson(file, (config) => { delete config.curate.timeout_minutes; });
  assertCheck((await doctor(fx, ['--only', 'time-cap'])).report, 'time-cap', 'ok', 'doctor.time_cap.none');
  editJson(file, (config) => { config.curate.timeout_minutes = 45; });
  const r = await doctor(fx, ['--only', 'time-cap']);
  c = assertCheck(r.report, 'time-cap', 'ok', 'doctor.time_cap.set');
  assert.deepEqual(c.params, { minutes: 45, ...TIME_PARAMS });
  assert.equal(c.message, 'a round\'s model is killed after 45 minute(s) (curate.timeout_minutes in brain-kit.config.json)');
  assert.equal(r.code, EXIT.OK);
});

test('time-cap: a limit no round can run with fails, naming the value; config-valid refuses 0 through the schema', async () => {
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  for (const [value, shown] of [[0, '0'], [-1, '-1'], ['60', '"60"'], [true, 'true'], [35792, '35792']]) {
    editJson(file, (config) => { config.curate.timeout_minutes = value; });
    const { report, code } = await doctor(fx, ['--only', 'time-cap']);
    const c = assertCheck(report, 'time-cap', 'fail', 'doctor.time_cap.unusable');
    assert.deepEqual(c.params, { ...TIME_PARAMS, value: shown, max: 35791 });
    assert.equal(code, EXIT.FAILURE);
  }
  // The largest whole number of minutes Node's timer holds passes.
  editJson(file, (config) => { config.curate.timeout_minutes = 35791; });
  const top = assertCheck((await doctor(fx, ['--only', 'time-cap'])).report, 'time-cap', 'ok', 'doctor.time_cap.set');
  assert.deepEqual(top.params, { minutes: 35791, ...TIME_PARAMS });
  editJson(file, (config) => { config.curate.timeout_minutes = 0; });
  let c = assertCheck((await doctor(fx, ['--only', 'config-valid'])).report, 'config-valid', 'fail', 'doctor.config_valid.invalid');
  assert.deepEqual(c.params.errors, ['$.curate.timeout_minutes: must be > 0']);
  editJson(file, (config) => { config.curate.timeout_minutes = null; config.curate.max_turns = 0; });
  c = assertCheck((await doctor(fx, ['--only', 'config-valid'])).report, 'config-valid', 'fail', 'doctor.config_valid.invalid');
  assert.deepEqual(c.params.errors, ['$.curate.max_turns: must be >= 1']);
});

test('turn-cap and time-cap: curate.enabled false passes saying so; the Portuguese pack says each case with nothing left unfilled', async () => {
  const off = setup({ config: configWith((c) => { c.curate.enabled = false; c.curate.max_turns = 0; c.curate.timeout_minutes = 0; }) });
  assertCheck((await doctor(off, ['--only', 'turn-cap'])).report, 'turn-cap', 'ok', 'doctor.curate.disabled');
  assertCheck((await doctor(off, ['--only', 'time-cap'])).report, 'time-cap', 'ok', 'doctor.curate.disabled');
  const fx = setup();
  const file = join(fx.root, 'brain-kit.config.json');
  const said = async () => {
    const f = fakeIo();
    setVaultLang(fx, 'pt-BR');
    await runDoctor([fx.root, '--only', 'turn-cap,time-cap', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
    assert.doesNotMatch(f.stdout(), /\{[a-z_]+\}|\[object Object\]/);
    return f.stdout();
  };
  let text = await said();
  assert.ok(text.includes('cada rodada para depois de 100 turnos (curate.max_turns em brain-kit.config.json)'), text);
  assert.ok(text.includes('sem limite de tempo: curate.timeout_minutes é null ou não está definido em brain-kit.config.json'), text);
  editJson(file, (config) => { config.curate.max_turns = null; config.curate.timeout_minutes = 30; });
  text = await said();
  assert.ok(text.includes('sem limite de turnos: curate.max_turns é null em brain-kit.config.json, então uma rodada não passa --max-turns'), text);
  assert.ok(text.includes('o modelo de uma rodada é encerrado depois de 30 minuto(s) (curate.timeout_minutes em brain-kit.config.json)'), text);
});

test('connectors: no connector source listed in curate.sources is one ok line', async () => {
  const fx = setup({ config: configWith((c) => { c.curate.sources.best_effort = []; }) });
  const { report } = await doctor(fx, ['--only', 'connectors']);
  assert.equal(connectorLines(report).length, 1);
  assertCheck(report, 'connectors', 'ok', 'doctor.connectors.none');
});

test('connectors: a source off on purpose passes; one half configured warns naming its problems and the setting; a required one that is off fails', async () => {
  let fx = setup();
  let r = await doctor(fx, ['--only', 'connectors']);
  assert.deepEqual(connectorLines(r.report).map((c) => [c.params.source, c.status, c.messageKey]), [
    ['calendar', 'ok', 'doctor.connectors.off'], ['meeting_notes', 'ok', 'doctor.connectors.off'],
  ]);
  // The fixture's own calendar: a calendar listed, no `enabled` (a vault
  // made before phase 3).
  fx = setup({ config: configWith((c) => { delete c.sources.calendar.enabled; }) });
  r = await doctor(fx, ['--only', 'connectors']);
  const half = lineFor(r.report, 'calendar', 'doctor.connectors.half');
  assert.equal(half.status, 'warn');
  assert.deepEqual(half.params, { source: 'calendar', problems: 'not_enabled (1)', setting: 'sources.calendar' });
  assert.equal(r.code, EXIT.OK);
  fx = setup({ config: configWith((c) => { c.curate.sources.required = ['transcripts', 'calendar']; }) });
  r = await doctor(fx, ['--only', 'connectors']);
  const required = lineFor(r.report, 'calendar', 'doctor.connectors.required_off');
  assert.equal(required.status, 'fail');
  assert.equal(required.params.problems, 'not_enabled (1)');
  assert.equal(r.code, EXIT.FAILURE);
});

test('connectors: a source on that no round has seen yet warns and names --probe', async () => {
  const fx = setup({ config: connectorConfig() });
  const { report } = await doctor(fx, ['--only', 'connectors']);
  for (const source of ['calendar', 'meeting_notes']) {
    const c = lineFor(report, source, 'doctor.connectors.unseen');
    assert.equal(c.status, 'warn');
    assert.equal(c.params.file, join(fx.stateDir, 'last-run.json'));
    assert.match(c.message, /doctor --only connectors --probe/);
  }
});

// The default report leaves out the lines that are fine, and a probe that finds the connectors
// connected is such a line: the advice to probe names the check, so the answer is on the screen
// (the re-review of the fix round of 0.0.9, 01/10/2026).
test('connectors: every place that tells a person to probe names the check, so a connected answer is not left out', () => {
  for (const lang of ['en', 'pt-BR']) {
    const pack = JSON.parse(readFileSync(join(KIT_ROOT, 'lang', lang, 'messages.json'), 'utf8'));
    for (const key of ['doctor.connectors.unseen', 'doctor.connectors.state']) {
      assert.match(pack[key], /doctor --only connectors --probe/, `${lang} ${key}`);
      assert.doesNotMatch(pack[key], /doctor --probe/, `${lang} ${key} still names the bare command`);
    }
  }
  const doc = readFileSync(join(KIT_ROOT, 'docs', 'connectors.md'), 'utf8');
  const advice = doc.split('\n').filter((line) => /run `brain-kit doctor|asks the CLI directly/.test(line));
  assert.ok(advice.length >= 4, `only ${advice.length} lines of advice found`);
  for (const line of advice) assert.doesNotMatch(line, /`brain-kit doctor --probe`/, line);
});

test('connectors: the last round\'s state per source, with the round\'s day as DD/MM/YYYY in the vault\'s zone', async () => {
  const fx = setup({ config: connectorConfig((c) => { c.vault.timezone = 'America/Argentina/Buenos_Aires'; }) });
  const at = '2026-09-24T02:30:00.000Z';
  writeRoundWith(fx, { at, connectorStates: { calendar: { state: 'connected', at }, meeting_notes: { state: 'needs_auth', at } } });
  const { report, code } = await doctor(fx, ['--only', 'connectors']);
  const calendar = lineFor(report, 'calendar', 'doctor.connectors.connected');
  assert.equal(calendar.status, 'ok');
  assert.equal(calendar.message, `calendar: ${CAL_SERVER} connected in the round of 23/09/2026, with the tools the source needs under ${CAL_PREFIX}`);
  const notes = lineFor(report, 'meeting_notes', 'doctor.connectors.state');
  assert.equal(notes.status, 'warn');
  assert.equal(notes.params.state, 'needs_auth');
  assert.match(notes.message, /^meeting_notes: needs_auth in the round of 23\/09\/2026\. claude\.ai Google Drive needs authentication/);
  assert.match(notes.message, /docs\/connectors\.md/);
  assert.equal(code, EXIT.OK, 'a best-effort source that is not connected is a warning');
});

test('connectors: a state other than connected fails only for a source in curate.sources.required', async () => {
  const fx = setup({ config: connectorConfig((c) => { c.curate.sources.required = ['transcripts', 'meeting_notes']; }) });
  const at = new Date().toISOString();
  writeRoundWith(fx, { at, connectorStates: { calendar: { state: 'absent', at }, meeting_notes: { state: 'failed', at } } });
  const { report, code } = await doctor(fx, ['--only', 'connectors']);
  assert.equal(lineFor(report, 'calendar').status, 'warn');
  assert.match(lineFor(report, 'calendar').message, /disabled for Claude Code/);
  assert.equal(lineFor(report, 'meeting_notes', 'doctor.connectors.state').status, 'fail');
  assert.equal(code, EXIT.FAILURE);
});

test('connectors: tools seen under another prefix name both prefixes and the setting; a prefix from an older round is not taken for this state', async () => {
  const fx = setup({ config: connectorConfig() });
  const at = new Date().toISOString();
  writeRoundWith(fx, {
    at,
    connectorStates: { calendar: { state: 'tools_missing', at }, meeting_notes: { state: 'tools_missing', at: '2026-09-20T12:00:00.000Z' } },
    sources: { calendar: { state: 'tools_missing', observedPrefix: 'mcp__claude_ai_Calendar__' }, meeting_notes: { state: 'pending', observedPrefix: 'mcp__other__' } },
  });
  const { report } = await doctor(fx, ['--only', 'connectors']);
  const calendar = lineFor(report, 'calendar', 'doctor.connectors.prefix');
  assert.equal(calendar.status, 'warn');
  assert.deepEqual({ observed: calendar.params.observed, prefix: calendar.params.prefix, setting: calendar.params.setting }, { observed: 'mcp__claude_ai_Calendar__', prefix: CAL_PREFIX, setting: 'sources.calendar.tool_prefix' });
  assert.match(calendar.message, /set sources\.calendar\.tool_prefix to that prefix/);
  const notes = lineFor(report, 'meeting_notes', 'doctor.connectors.state');
  assert.equal(notes.params.state, 'tools_missing');
  assert.match(notes.message, /20\/09\/2026/);
});

test('connectors: a carried blocked_by_user_rules, and a state this version does not know, are said as such', async () => {
  const fx = setup({ config: connectorConfig() });
  const at = new Date().toISOString();
  writeRoundWith(fx, { at, connectorStates: { calendar: { state: 'blocked_by_user_rules', at }, meeting_notes: { state: 'sleeping', at } } });
  const { report } = await doctor(fx, ['--only', 'connectors']);
  assert.match(lineFor(report, 'calendar').message, /refused connector mode in that round/);
  assert.match(lineFor(report, 'meeting_notes', 'doctor.connectors.state').message, /does not know that state/);
  assert.equal(lineFor(report, 'meeting_notes', 'doctor.connectors.state').status, 'warn');
  // The calendar was not read in that round, so the meeting notes wait for it.
  assert.equal(lineFor(report, 'meeting_notes', 'doctor.connectors.waiting').params.state, 'blocked_by_user_rules');
});

test('connectors: the meeting notes wait for a calendar whose last state, or the probe\'s, is not connected, or that a user rule blocks; a pending or connected calendar, or none configured, holds nothing (final review I2)', async () => {
  const at = new Date().toISOString();
  for (const [state, waits] of [['needs_auth', true], ['absent', true], ['tools_missing', true], ['failed', true], ['connected', false], ['pending', false]]) {
    const fx = setup({ config: connectorConfig() });
    writeRoundWith(fx, { at, connectorStates: { calendar: { state, at }, meeting_notes: { state: 'connected', at } } });
    const { report, code } = await doctor(fx, ['--only', 'connectors']);
    const lines = connectorLines(report).filter((line) => line.messageKey === 'doctor.connectors.waiting');
    assert.equal(lines.length, waits ? 1 : 0, state);
    if (!waits) continue;
    assert.equal(lines[0].status, 'warn', state);
    assert.deepEqual(lines[0].params, { source: 'meeting_notes', calendar: 'calendar', state, reason: 'waiting_for_calendar' });
    assert.match(lines[0].message, new RegExp(`meeting_notes waits for calendar: .*the calendar is ${state}, so no round reads it \\(waiting_for_calendar\\)`));
    assert.equal(code, EXIT.OK, 'best effort: a warning');
  }
  // A rule that denies the calendar its own tools blocks it before any round: the notes wait, a required one fails.
  const fx = setup({ config: connectorConfig((c) => { c.curate.sources.required = ['transcripts', 'meeting_notes']; }) });
  const env = userSettings(fx, { permissions: { allow: ['mcp__claude_ai_Google_Calendar__*'] } });
  const { report } = await doctor(fx, ['--only', 'connectors'], { env });
  assert.equal(lineFor(report, 'meeting_notes', 'doctor.connectors.waiting').status, 'fail');
  // No calendar on: nothing to wait for.
  const alone = setup({ config: connectorConfig((c) => { c.sources.calendar.enabled = false; }) });
  writeRoundWith(alone, { at, connectorStates: { meeting_notes: { state: 'connected', at } } });
  const r = await doctor(alone, ['--only', 'connectors']);
  assert.equal(connectorLines(r.report).some((line) => line.messageKey === 'doctor.connectors.waiting'), false);
});

test('connectors: a user rule that refuses connector mode is named with its file, once for every source, and no state is shown for them', async () => {
  const fx = setup({ config: connectorConfig() });
  const env = userSettings(fx, { permissions: { allow: ['Bash'] } });
  const at = new Date().toISOString();
  writeRoundWith(fx, { at, connectorStates: { calendar: { state: 'connected', at }, meeting_notes: { state: 'connected', at } } });
  let r = await doctor(fx, ['--only', 'connectors'], { env });
  const lines = connectorLines(r.report);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  const [blocked] = lines;
  assert.equal(blocked.messageKey, 'doctor.connectors.blocked');
  assert.equal(blocked.status, 'warn');
  assert.deepEqual(blocked.params.sources, ['calendar', 'meeting_notes']);
  assert.deepEqual(blocked.params.detail, { messageKey: 'curate.user_rules.covers_kit', params: { rule: 'Bash', file: join(env.CLAUDE_CONFIG_DIR, 'settings.json') } });
  assert.match(blocked.message, /refused for calendar, meeting_notes .*The rule Bash in .*settings\.json lets the model run every command/);
  assert.equal(r.code, EXIT.OK);
  const required = setup({ config: connectorConfig((c) => { c.curate.sources.required = ['transcripts', 'calendar']; }) });
  r = await doctor(required, ['--only', 'connectors'], { env: userSettings(required, { permissions: { allow: ['Bash'] } }) });
  assertCheck(r.report, 'connectors', 'fail', 'doctor.connectors.blocked');
});

test('connectors: a user rule for a source\'s whole server is named for that source only', async () => {
  const fx = setup({ config: connectorConfig() });
  const env = userSettings(fx, { permissions: { allow: ['mcp__claude_ai_Google_Calendar'] } });
  const { report } = await doctor(fx, ['--only', 'connectors'], { env });
  const denied = lineFor(report, 'calendar', 'doctor.connectors.denied');
  assert.equal(denied.status, 'warn');
  assert.equal(denied.params.detail.messageKey, 'curate.user_rules.denies_source');
  assert.equal(denied.params.detail.params.rules, 'mcp__claude_ai_Google_Calendar');
  assert.match(denied.message, /^calendar is not read by any round \(blocked_by_user_rules\)\. The user allow rule mcp__claude_ai_Google_Calendar covers the tools of claude\.ai Google Calendar/);
  lineFor(report, 'meeting_notes', 'doctor.connectors.unseen');
});

// Ruling R24: with curate.worktree the round's model runs in the kit's own
// worktree and the user rules are mirrored against that folder, so doctor
// asks chooseMode with the same root (its path only: doctor prepares nothing).
test('connectors: with curate.worktree the user rules are judged against the kit worktree the round runs in, not the vault', async () => {
  const over = (folder) => ({ permissions: { allow: [`Edit(/${folder}/**)`] } });
  const blocked = (report) => connectorLines(report).filter((c) => c.messageKey === 'doctor.connectors.blocked').map((c) => c.params.detail.messageKey);
  // Off: a rule over the whole vault refuses connector mode.
  let fx = setup({ config: connectorConfig() });
  let r = await doctor(fx, ['--only', 'connectors'], { env: userSettings(fx, over(realpathSync(fx.root))) });
  assert.deepEqual(blocked(r.report), ['curate.user_rules.covers_vault']);
  // On: that rule names a folder the round never writes in, and one over the kit worktree refuses it instead.
  fx = setup({ config: connectorConfig((c) => { c.curate.worktree = true; }) });
  r = await doctor(fx, ['--only', 'connectors'], { env: userSettings(fx, over(realpathSync(fx.root))) });
  assert.deepEqual(blocked(r.report), []);
  r = await doctor(fx, ['--only', 'connectors'], { env: userSettings(fx, over(kitWorktreePath(fx.root, 'curate', fx.env))) });
  assert.deepEqual(blocked(r.report), ['curate.user_rules.covers_vault']);
});

// Phase 5a, task 4, ruling R-A5: team_authorization replaced
// team_calendars_consent_noted, which no round reads any more; while the old
// key is in the configuration, whatever its value and whether or not the
// calendar is on, doctor warns, naming both keys, and it gates nothing.
test('connectors: the old consent flag is superseded by team_authorization: a warning naming both keys, whatever its value, and it gates nothing', async () => {
  for (const noted of [true, false]) {
    for (const enabled of [true, false]) {
      const fx = setup({ config: connectorConfig((c) => { c.sources.calendar.team_calendars_consent_noted = noted; c.sources.calendar.enabled = enabled; }) });
      const { report, code } = await doctor(fx, ['--only', 'connectors']);
      const label = `${noted}, enabled ${enabled}`;
      const c = lineFor(report, 'calendar', 'doctor.connectors.consent_superseded');
      assert.equal(c.status, 'warn', label);
      assert.deepEqual(c.params, { source: 'calendar', old: 'sources.calendar.team_calendars_consent_noted', key: 'sources.calendar.team_authorization', file: 'brain-kit.config.json' }, label);
      assert.equal(c.message, "calendar: sources.calendar.team_calendars_consent_noted is no longer read: sources.calendar.team_authorization replaced it, recording who authorised reading the team's calendars and on which day. Remove the old key from brain-kit.config.json.", label);
      assert.equal(code, EXIT.OK, `${label}: a warning`);
    }
  }
  // Without the key, nothing is said; with it true and team calendars but no authorization, they still fail.
  const clean = setup({ config: connectorConfig() });
  assert.equal(connectorLines((await doctor(clean, ['--only', 'connectors'])).report).some((line) => line.messageKey === 'doctor.connectors.consent_superseded'), false);
  const trusting = setup({ config: connectorConfig((c) => { c.sources.calendar.team_calendars = ['team@example.com']; c.sources.calendar.team_calendars_consent_noted = true; }) });
  const r = await doctor(trusting, ['--only', 'connectors']);
  assert.equal(lineFor(r.report, 'calendar', 'doctor.connectors.team_authorization').status, 'fail', 'the old flag authorises nothing');
  const f = fakeIo();
  setVaultLang(trusting, 'pt-BR');
  await runDoctor([trusting.root, '--only', 'connectors', '--verbose'], f.io, createTranslator('pt-BR'), { env: trusting.env, cwd: trusting.root });
  assert.match(f.stdout(), /sources\.calendar\.team_calendars_consent_noted não é mais lido: sources\.calendar\.team_authorization o substituiu/);
});

// Phase 5a, task 4, rulings R-A5 and R-A6: team calendars with no record of
// who authorised reading them, or a record that records nothing (not a
// person, not a day, a day that does not exist, not an object), fail
// doctor, naming the key and why; the configuration itself stays valid, and
// the round leaves them out and reads the owner's calendar.
test('connectors: team calendars without a recorded authorization fail, naming sources.calendar.team_authorization and why; recorded, nothing is said', async () => {
  const team = (edit) => connectorConfig((c) => { c.sources.calendar.team_calendars = ['team@example.com', 'ana@example.com']; edit(c); });
  const fx = setup({ config: team(() => {}) });
  const { report, code } = await doctor(fx, ['--only', 'connectors']);
  const c = lineFor(report, 'calendar', 'doctor.connectors.team_authorization');
  assert.equal(c.status, 'fail');
  assert.equal(c.params.key, 'sources.calendar.team_authorization');
  assert.equal(c.params.file, 'brain-kit.config.json');
  assert.deepEqual(c.params.detail, {
    messageKey: 'sources.calendar.team_calendars_without_authorization',
    params: { count: '2', why: { messageKey: 'sources.calendar.team_authorization_absent', params: {} } },
  });
  assert.match(c.message, /^calendar: Calendars ignored in sources\.calendar\.team_calendars: 2\. .*sources\.calendar\.team_authorization records who authorised reading the team's calendars and on which day, as by \(a person, human:<handle>\) and at \(the day, YYYY-MM-DD\)\. It is not set\. /);
  assert.match(c.message, /Until sources\.calendar\.team_authorization in brain-kit\.config\.json records it, every round leaves those calendars out and still reads the owner's own\./);
  assert.equal(code, EXIT.FAILURE, 'a failure, whatever the calendar\'s best effort');
  for (const [authorization, why, said] of [
    [{ by: 'human:ana', at: '2026-02-31' }, 'sources.calendar.team_authorization_no_such_day', /its at names a day that does not exist/],
    [{ by: 'ana', at: '2026-09-01' }, 'sources.calendar.team_authorization_bad_by', /its by is not a person written human:<handle>/],
    [{ by: 'human:ana extra', at: '2026-09-01' }, 'sources.calendar.team_authorization_bad_by', /its by is not a person written human:<handle>/],
    [{ by: 'human:ana\n', at: '2026-09-01' }, 'sources.calendar.team_authorization_bad_by', /its by is not a person written human:<handle>/],
    [{ by: 'human:ana', at: '01/09/2026' }, 'sources.calendar.team_authorization_bad_at', /its at is not a day written YYYY-MM-DD/],
    [{ by: 'human:ana' }, 'sources.calendar.team_authorization_bad_at', /its at is not a day written YYYY-MM-DD/],
    ['human:ana', 'sources.calendar.team_authorization_not_object', /not as an object with by and at/],
  ]) {
    const odd = setup({ config: team((config) => { config.sources.calendar.team_authorization = authorization; }) });
    const r = await doctor(odd, ['--only', 'config-valid,connectors']);
    assertCheck(r.report, 'config-valid', 'ok', 'doctor.config_valid.ok');
    const line = lineFor(r.report, 'calendar', 'doctor.connectors.team_authorization');
    assert.equal(line.status, 'fail', JSON.stringify(authorization));
    assert.equal(line.params.detail.params.why.messageKey, why, JSON.stringify(authorization));
    assert.match(line.message, said, JSON.stringify(authorization));
  }
  const authorised = setup({ config: team((config) => { config.sources.calendar.team_authorization = { by: 'human:ana', at: '2026-09-01' }; }) });
  const ok = await doctor(authorised, ['--only', 'connectors']);
  assert.equal(connectorLines(ok.report).some((line) => line.messageKey === 'doctor.connectors.team_authorization'), false);
  assert.equal(ok.code, EXIT.OK);
  // No team calendar: nothing to authorise.
  const alone = setup({ config: connectorConfig() });
  assert.equal(connectorLines((await doctor(alone, ['--only', 'connectors'])).report).some((line) => line.messageKey === 'doctor.connectors.team_authorization'), false);
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'connectors', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.match(f.stdout(), /Ele não está definido\. Enquanto sources\.calendar\.team_authorization em brain-kit\.config\.json não registrar isso, toda rodada deixa essas agendas de fora e continua lendo as do dono\./);
});

// Ruling R-A8: a calendar listed both in calendars and in team_calendars is
// read as someone else's, only with the authorization, unless it is the
// owner's own (primary, owner.email, briefing.calendar_id); doctor warns on
// each one, naming it, whether or not the calendar is on.
test('connectors: every calendar listed in both lists is named: someone else\'s unless it is the owner\'s own', async () => {
  for (const enabled of [true, false]) {
    const fx = setup({ config: connectorConfig((c) => {
      c.sources.calendar.enabled = enabled;
      c.sources.calendar.calendars = ['primary', 'bruno@example.com'];
      c.sources.calendar.team_calendars = ['bruno@example.com', 'primary', 'carla@example.com'];
    }) });
    const { report, code } = await doctor(fx, ['--only', 'connectors']);
    const team = lineFor(report, 'calendar', 'doctor.connectors.listed_twice');
    assert.equal(team.status, 'warn');
    assert.deepEqual(team.params, { source: 'calendar', calendar: 'bruno@example.com' });
    assert.equal(team.message, "calendar: bruno@example.com is in both sources.calendar.calendars and sources.calendar.team_calendars, so a round reads it as someone else's calendar, and only with sources.calendar.team_authorization. Keep it in one of the two lists.");
    const own = lineFor(report, 'calendar', 'doctor.connectors.listed_twice_owner');
    assert.deepEqual(own.params, { source: 'calendar', calendar: 'primary' });
    assert.equal(own.message, "calendar: primary is in both sources.calendar.calendars and sources.calendar.team_calendars; it is the owner's own calendar, so a round always reads it as the owner's. Take it out of sources.calendar.team_calendars.");
    if (enabled) {
      // bruno is now a team calendar: with carla, two left out for want of an authorization.
      assert.deepEqual(lineFor(report, 'calendar', 'doctor.connectors.team_authorization').params.detail.params.count, '2');
      assert.equal(code, EXIT.FAILURE);
    }
  }
  // The owner's e-mail (the fixture's owner.email and briefing.calendar_id) is the owner's own.
  const mine = setup({ config: connectorConfig((c) => { c.sources.calendar.calendars = ['ana@example.com']; c.sources.calendar.team_calendars = ['ana@example.com']; }) });
  const r = await doctor(mine, ['--only', 'connectors']);
  assert.equal(lineFor(r.report, 'calendar', 'doctor.connectors.listed_twice_owner').params.calendar, 'ana@example.com');
  assert.equal(connectorLines(r.report).some((line) => line.messageKey === 'doctor.connectors.team_authorization'), false, 'the owner\'s own calendar needs no authorization');
  const clean = setup({ config: connectorConfig() });
  assert.equal(connectorLines((await doctor(clean, ['--only', 'connectors'])).report).some((line) => line.messageKey.startsWith('doctor.connectors.listed_twice')), false);
  const f = fakeIo();
  setVaultLang(mine, 'pt-BR');
  await runDoctor([mine.root, '--only', 'connectors', '--verbose'], f.io, createTranslator('pt-BR'), { env: mine.env, cwd: mine.root });
  assert.match(f.stdout(), /ana@example\.com está em sources\.calendar\.calendars e em sources\.calendar\.team_calendars; é a agenda do próprio dono/);
});

test('connectors: curate.enabled false passes; a configuration doctor cannot read warns', async () => {
  let fx = setup({ config: connectorConfig((c) => { c.curate.enabled = false; }) });
  const disabled = (await doctor(fx, ['--only', 'connectors,round-scope'])).report;
  assertCheck(disabled, 'connectors', 'ok', 'doctor.curate.disabled');
  assertCheck(disabled, 'round-scope', 'ok', 'doctor.curate.disabled');
  fx = setup({ configText: '{ not json' });
  const { report } = await doctor(fx, ['--only', 'connectors,round-scope']);
  assertCheck(report, 'connectors', 'warn', 'doctor.curate.config_unknown');
  assertCheck(report, 'round-scope', 'warn', 'doctor.curate.config_unknown');
});

test('connectors: the Portuguese pack renders every connector line with nothing left unfilled', async () => {
  const fx = setup({ config: connectorConfig((c) => { c.sources.calendar.team_calendars = ['team@example.com']; }) });
  const at = new Date().toISOString();
  writeRoundWith(fx, { at, connectorStates: { calendar: { state: 'connected', at }, meeting_notes: { state: 'needs_auth', at } } });
  const f = fakeIo();
  setVaultLang(fx, 'pt-BR');
  await runDoctor([fx.root, '--only', 'connectors', '--verbose'], f.io, createTranslator('pt-BR'), { env: fx.env, cwd: fx.root });
  assert.match(f.stdout(), /conectado na rodada de/);
  assert.match(f.stdout(), /needs_auth na rodada de/);
  assert.doesNotMatch(f.stdout(), /\{[a-z_]+\}|\[object Object\]/);
});

// --- --probe ------------------------------------------------------------------

// An init event as Claude Code 2.1.281 printed one in connector mode on
// 24/09/2026, reduced to the fields the kit reads, with neutral servers.
function initLine({ calendar = 'connected', drive = 'connected', tools = [...ROUND_TOOLS, ...CAL_TOOLS, ...DRIVE_TOOLS], extra = {} } = {}) {
  const servers = [{ name: 'plugin:example:tasks', status: 'connected' }];
  if (calendar !== null) servers.push({ name: CAL_SERVER, status: calendar });
  if (drive !== null) servers.push({ name: DRIVE_SERVER, status: drive });
  return JSON.stringify({ type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000000', permissionMode: 'dontAsk', tools, mcp_servers: servers, ...extra });
}

const HOOK_LINE = JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', session_id: '00000000-0000-4000-8000-000000000000' });

// A claude stand-in for the probe: a real CLI to claude-real and
// claude-isolation-flags, and, launched with -p, it records its pid, its
// arguments one per line, the two memory switches of its environment and
// its standard input, prints `lines`, then waits 60 s to be killed (or
// exits with `exitCode`).
function probeClaude(fx, { lines = [initLine()], exitCode = null } = {}) {
  const dir = join(fx.base, 'probe');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stream.jsonl'), lines.map((line) => `${line}\n`).join(''));
  const flags = roundFlags().map((flag) => `'  ${flag} <value>'`).join(' ');
  const body = [
    'case "$1" in',
    `  --help) printf '%s\\n' 'Usage: claude [options]' ${flags}; exit 0 ;;`,
    '  --version) echo "1.2.3 (Claude Code)"; exit 0 ;;',
    'esac',
    `echo $ > "${join(dir, 'pid')}"`,
    `for a in "$@"; do printf '%s\\n' "$a"; done > "${join(dir, 'argv')}"`,
    `printf '%s|%s\\n' "$CLAUDE_CODE_DISABLE_AUTO_MEMORY" "$CLAUDE_CODE_DISABLE_CLAUDE_MDS" > "${join(dir, 'env')}"`,
    `printf '%s\\n%s\\n' "$PATH" "$GIT_DIR" > "${join(dir, 'paths')}"`,
    `pwd -P > "${join(dir, 'cwd')}"`,
    `"${REAL_CAT}" > "${join(dir, 'stdin')}"`,
    `"${REAL_CAT}" "${join(dir, 'stream.jsonl')}"`,
    exitCode === null ? `exec "${REAL_SLEEP}" 60` : `exit ${exitCode}`,
  ].join('\n');
  writeScript(join(fx.toolsDir, 'claude'), `${body}\n# ${'x'.repeat(2400)}`);
  return {
    dir,
    launched: () => existsSync(join(dir, 'pid')),
    pid: () => Number(readFileSync(join(dir, 'pid'), 'utf8').trim()),
    argv: () => readFileSync(join(dir, 'argv'), 'utf8').split('\n').slice(0, -1),
    env: () => readFileSync(join(dir, 'env'), 'utf8').trim(),
    paths: () => readFileSync(join(dir, 'paths'), 'utf8').split('\n'),
    cwd: () => readFileSync(join(dir, 'cwd'), 'utf8').trim(),
    stdin: () => readFileSync(join(dir, 'stdin'), 'utf8'),
  };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stateSnapshot(fx) {
  return Object.fromEntries(readdirSync(fx.stateDir).sort().map((name) => {
    const path = join(fx.stateDir, name);
    return [name, statSync(path).isFile() ? readFileSync(path, 'utf8') : 'dir'];
  }));
}

// The values after each occurrence of a flag.
function valuesAfter(argv, flag) {
  const out = [];
  argv.forEach((arg, i) => {
    if (arg !== flag) return;
    for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) out.push(argv[j]);
  });
  return out;
}

test('--probe: launches the round\'s own connector mode, kills it at the init event, and reports each source\'s state from that event, writing nothing', async () => {
  const fx = setup({ config: connectorConfig() });
  const probe = probeClaude(fx, { lines: [initLine({ drive: 'needs-auth' }), JSON.stringify({ type: 'assistant', message: { content: [] } })] });
  const before = stateSnapshot(fx);
  const started = Date.now();
  const { report, code } = await doctor(fx, ['--only', 'connectors', '--probe'], { env: { ...fx.env, GIT_DIR: join(fx.base, 'elsewhere.git') } });
  assert.ok(Date.now() - started < 15000, 'killed at init, not waited out');
  assert.equal(isAlive(probe.pid()), false, 'the stand-in is dead once doctor returns');
  const calendar = lineFor(report, 'calendar', 'doctor.connectors.connected');
  assert.equal(calendar.params.when.messageKey, 'doctor.connectors.when_probe');
  assert.match(calendar.message, /connected now \(brain-kit doctor --probe\)/);
  const notes = lineFor(report, 'meeting_notes', 'doctor.connectors.state');
  assert.equal(notes.params.state, 'needs_auth');
  assert.equal(notes.status, 'warn');
  assert.equal(code, EXIT.OK);
  // The argv is connector mode's, with the round's lists and no cap of its
  // own: the launch is killed at its init event, before any model call.
  const argv = probe.argv();
  assert.deepEqual(argv.slice(0, 16), ['-p', '--verbose', '--output-format', 'stream-json', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--disable-slash-commands', '--tools', ROUND_TOOLS.join(','), '--no-session-persistence']);
  assert.ok(!argv.includes('--strict-mcp-config'));
  assert.deepEqual(valuesAfter(argv, '--max-turns'), []);
  assert.deepEqual(valuesAfter(argv, '--max-budget-usd'), []);
  const allowed = valuesAfter(argv, '--allowedTools');
  for (const tool of [...CAL_TOOLS, ...DRIVE_TOOLS]) assert.ok(allowed.includes(tool), tool);
  const denied = valuesAfter(argv, '--disallowedTools');
  for (const tool of [`${CAL_PREFIX}create_event`, `${CAL_PREFIX}delete_event`, `${DRIVE_PREFIX}share_file`, `${DRIVE_PREFIX}download_file_content`]) assert.ok(denied.includes(tool), tool);
  assert.equal(argv.at(-1), '--');
  assert.equal(probe.env(), '1|1', 'the memory switches every round runs with');
  const [path, movedTo] = probe.paths();
  assert.ok(path.startsWith(`${fx.roundTools}:`), `machine.path_extra comes first, as for a round: ${path}`);
  assert.equal(movedTo, '', 'no variable that moves git elsewhere reaches the CLI');
  assert.equal(probe.cwd(), realpathSync(fx.root), 'launched in the vault, as a round is');
  assert.equal(probe.stdin(), t('doctor.connectors.probe_prompt'));
  assert.deepEqual(stateSnapshot(fx), before, 'no last-run.json, no log, no mark');
});

test('--probe: the tools of a connected server under another prefix name the prefix to set', async () => {
  const fx = setup({ config: connectorConfig() });
  probeClaude(fx, { lines: [initLine({ tools: [...ROUND_TOOLS, ...CAL_TOOLS.map((tool) => tool.replace(CAL_PREFIX, 'mcp__claude_ai_Calendar__')), ...DRIVE_TOOLS] })] });
  const { report } = await doctor(fx, ['--only', 'connectors', '--probe']);
  const c = lineFor(report, 'calendar', 'doctor.connectors.prefix');
  assert.equal(c.params.observed, 'mcp__claude_ai_Calendar__');
  assert.match(c.message, /now \(brain-kit doctor --probe\)/);
  lineFor(report, 'meeting_notes', 'doctor.connectors.connected');
});

test('--probe: a hook event before the init event, or a built-in tool beyond the pinned set, would stop every round in connector mode, and fails', async () => {
  let fx = setup({ config: connectorConfig() });
  const hooked = probeClaude(fx, { lines: [HOOK_LINE] });
  const started = Date.now();
  let r = await doctor(fx, ['--only', 'connectors', '--probe']);
  assert.ok(Date.now() - started < 15000, 'killed at the hook event, not waited out');
  assert.equal(isAlive(hooked.pid()), false);
  const hooks = byKey(r.report, 'doctor.connectors.probe_isolation');
  assert.equal(hooks.status, 'fail');
  assert.deepEqual(hooks.params.problems.map((p) => p.code), ['hooks']);
  assert.equal(byKey(r.report, 'doctor.connectors.probe_no_init').status, 'warn');
  assert.equal(r.code, EXIT.FAILURE);
  fx = setup({ config: connectorConfig() });
  probeClaude(fx, { lines: [initLine({ tools: [...ROUND_TOOLS, 'Task', ...CAL_TOOLS, ...DRIVE_TOOLS] })] });
  r = await doctor(fx, ['--only', 'connectors', '--probe']);
  const tools = byKey(r.report, 'doctor.connectors.probe_isolation');
  assert.deepEqual(tools.params.problems.map((p) => p.code), ['builtin_tools']);
  assert.match(tools.message, /Task/);
  lineFor(r.report, 'calendar', 'doctor.connectors.connected');
  assert.equal(r.code, EXIT.FAILURE);
});

test('--probe: a CLI that prints no init event, exits or hangs, is a warning (a failure for a required source), and the last round\'s states are still said', async () => {
  let fx = setup({ config: connectorConfig() });
  const at = new Date().toISOString();
  writeRoundWith(fx, { at, connectorStates: { calendar: { state: 'connected', at } } });
  probeClaude(fx, { lines: [], exitCode: 1 });
  let r = await doctor(fx, ['--only', 'connectors', '--probe']);
  const none = byKey(r.report, 'doctor.connectors.probe_no_init');
  assert.equal(none.status, 'warn');
  assert.equal(none.params.code, '1');
  assert.equal(none.params.bin, join(fx.toolsDir, 'claude'));
  lineFor(r.report, 'calendar', 'doctor.connectors.connected');
  lineFor(r.report, 'meeting_notes', 'doctor.connectors.unseen');
  assert.equal(r.code, EXIT.OK);
  fx = setup({ config: connectorConfig((c) => { c.curate.sources.required = ['transcripts', 'calendar']; }) });
  const hung = probeClaude(fx, { lines: [] });
  const started = Date.now();
  r = await doctor(fx, ['--only', 'connectors', '--probe'], { probeTimeoutMs: 800 });
  assert.ok(Date.now() - started < 15000);
  assert.equal(isAlive(hung.pid()), false);
  assert.equal(byKey(r.report, 'doctor.connectors.probe_no_init').status, 'fail');
});

test('--probe: nothing is launched when no connector source is on, or when a user rule refuses connector mode, as a round would launch nothing', async () => {
  let fx = setup();
  let probe = probeClaude(fx);
  let r = await doctor(fx, ['--only', 'connectors', '--probe']);
  assert.equal(probe.launched(), false);
  assert.equal(byKey(r.report, 'doctor.connectors.probe_nothing').status, 'ok');
  fx = setup({ config: connectorConfig() });
  probe = probeClaude(fx);
  r = await doctor(fx, ['--only', 'connectors', '--probe'], { env: userSettings(fx, { permissions: { allow: ['Edit(//**)'] } }) });
  assert.equal(probe.launched(), false);
  assert.equal(byKey(r.report, 'doctor.connectors.probe_blocked').status, 'ok');
  assert.equal(byKey(r.report, 'doctor.connectors.blocked').status, 'warn');
  assert.equal(byKey(r.report, 'doctor.connectors.blocked').params.detail.messageKey, 'curate.user_rules.covers_vault');
  fx = setup({ config: configWith((c) => { c.curate.sources.best_effort = []; }) });
  probe = probeClaude(fx);
  r = await doctor(fx, ['--only', 'connectors', '--probe']);
  assert.equal(probe.launched(), false);
  assert.deepEqual(connectorLines(r.report).map((c) => c.messageKey), ['doctor.connectors.none', 'doctor.connectors.probe_nothing']);
});

test('--probe: a claude doctor may not run is never launched, and says why', async () => {
  const fx = setup({ config: connectorConfig(), tools: { claude: 'absent' } });
  const { report, code } = await doctor(fx, ['--only', 'connectors', '--probe']);
  assertCheck(report, 'connectors', 'fail', 'doctor.claude_real.not_found');
  assert.equal(code, EXIT.FAILURE);
});

test('--probe with --only that leaves connectors out is a usage error, and nothing is launched', async () => {
  const fx = setup({ config: connectorConfig() });
  const probe = probeClaude(fx);
  const r = await doctor(fx, ['--only', 'node-version', '--probe']);
  assert.equal(r.code, EXIT.USAGE);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /--probe feeds the connectors check/);
  assert.equal(probe.launched(), false);
});

test('--only connectors --probe, in the text report, lists what the probe found for each source, healthy or not (the final review of 0.0.9, M1)', async () => {
  const fx = setup({ config: connectorConfig() });
  probeClaude(fx);
  const f = fakeIo();
  const code = await runDoctor([fx.root, '--only', 'connectors', '--probe'], f.io, t, { env: fx.env, cwd: fx.root });
  assert.equal(code, EXIT.OK, f.stdout() + f.stderr());
  const out = lines(f.stdout());
  assert.equal(out.length, 4, f.stdout());
  assert.match(out[1], /^ {2}ok +connectors +calendar: claude\.ai Google Calendar connected now \(brain-kit doctor --probe\)/);
  assert.match(out[2], /^ {2}ok +connectors +meeting_notes: claude\.ai Google Drive connected now \(brain-kit doctor --probe\)/);
  assert.equal(out[3], 'doctor: 2 ok, 0 warn, 0 fail');
  assert.doesNotMatch(f.stdout(), /not listed/);
});

test('the real binary runs doctor --probe, and the usage names --probe', () => {
  const fx = setup({ config: connectorConfig() });
  probeClaude(fx);
  const r = spawnSync(process.execPath, [BIN, 'doctor', fx.root, '--only', 'connectors', '--probe', '--json'], { cwd: fx.base, encoding: 'utf8', env: fx.env, timeout: 30000 });
  assert.equal(r.status, EXIT.OK, r.stderr);
  const report = JSON.parse(r.stdout);
  lineFor(report, 'calendar', 'doctor.connectors.connected');
  lineFor(report, 'meeting_notes', 'doctor.connectors.connected');
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8', env: { ...process.env, BRAIN_KIT_LANG: 'en' } });
  assert.match(help.stdout, /doctor \[dir\] \[--json\] \[--only <id,\.\.\.>\] \[--probe\]/);
});

test('renderMessage renders a message given as a parameter, and a list of them, in place', () => {
  const nested = { messageKey: 'doctor.connectors.when_round', params: { date: '24/09/2026' } };
  assert.equal(renderMessage(t, 'doctor.connectors.connected', { source: 'calendar', connector: CAL_SERVER, when: nested, prefix: CAL_PREFIX }), `calendar: ${CAL_SERVER} connected in the round of 24/09/2026, with the tools the source needs under ${CAL_PREFIX}`);
  const problems = [{ messageKey: 'harness.isolation.hooks', params: { count: 1 } }, { messageKey: 'harness.isolation.memory', params: { paths: '/x' } }];
  const text = renderMessage(t, 'doctor.connectors.probe_isolation', { bin: 'claude', problems });
  assert.ok(text.includes(`${t('harness.isolation.hooks', { count: 1 })} ${t('harness.isolation.memory', { paths: '/x' })}`), text);
  assert.equal(renderMessage(t, 'doctor.node_version.ok', { version: ['24', '1'] }), 'Node 24, 1');
});

test('runChecks reports a check that returns an empty list as that check\'s failure, and flattens a list in order', () => {
  const checks = new Map([
    ['empty', () => []],
    ['many', () => [{ id: 'many', status: 'ok', messageKey: 'doctor.node_version.ok', params: { version: '1' } }, { id: 'many', status: 'warn', messageKey: 'doctor.node_version.ok', params: { version: '2' } }]],
  ]);
  const results = runChecks({}, ['empty', 'many'], checks);
  assert.deepEqual(results.map((r) => [r.id, r.status]), [['empty', 'fail'], ['many', 'ok'], ['many', 'warn']]);
  assert.equal(results[0].messageKey, 'doctor.check_crashed');
});

// --- load order --------------------------------------------------------------

test('checks.mjs, schedule.mjs and curate.mjs import each other in a cycle and load whichever comes first', () => {
  for (const file of ['src/doctor/checks.mjs', 'src/commands/schedule.mjs', 'src/commands/curate.mjs', 'src/commands/doctor.mjs', 'src/briefing/questions.mjs', 'src/briefing/blocks.mjs', 'src/intraday/run-record.mjs', 'src/notify.mjs']) {
    const url = new URL(`../${file}`, import.meta.url).href;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)});`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
  }
});

// --- briefing (phase 4, task 4) -------------------------------------------------

const BRIEFING_TASK = 'brain-kit-briefing-ana-brain';
const BRIEFING_INSTALL = 'brain-kit schedule install --job briefing';

function briefingResults(report) {
  return report.checks.filter((c) => c.id === 'briefing');
}

function editConfig(fx, mutate) {
  const file = join(fx.root, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  mutate(config);
  writeFileSync(file, JSON.stringify(config, null, 2));
  return config;
}

function taskFileOf(fx) {
  return briefingTaskFile({ HOME: fx.home }, BRIEFING_TASK);
}

test('briefing: blocks in order, a readable queue and a task registered, signed and pointing at this kit pass as one ok line', async () => {
  const fx = setup();
  const { report, code } = await doctor(fx, ['--only', 'briefing']);
  assert.equal(briefingResults(report).length, 1, JSON.stringify(report.checks));
  const c = assertCheck(report, 'briefing', 'ok', 'doctor.briefing.ok');
  assert.deepEqual(c.params, { taskId: BRIEFING_TASK, kit: kitCommand().slice(1, -1) });
  assert.equal(code, EXIT.OK);
});

test('briefing: no task registered is a warning, never a failure, naming the command that prints it', async () => {
  const fx = setup();
  rmSync(join(fx.home, '.claude', 'scheduled-tasks'), { recursive: true });
  const { report, code } = await doctor(fx, ['--only', 'briefing']);
  const c = assertCheck(report, 'briefing', 'warn', 'doctor.briefing.task_absent');
  assert.deepEqual(c.params, { taskId: BRIEFING_TASK, command: BRIEFING_INSTALL });
  assert.equal(code, EXIT.OK);
});

test('briefing: a task whose prompt does not start with the signature fails, since its sessions would reach the curator', async () => {
  const fx = setup();
  const signature = JSON.parse(readFileSync(join(fx.root, 'brain-kit.config.json'), 'utf8')).briefing.signature;
  const { task } = registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env });
  registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env, prompt: `Good morning.\n${task.prompt}` });
  const { report, code } = await doctor(fx, ['--only', 'briefing']);
  const c = assertCheck(report, 'briefing', 'fail', 'doctor.briefing.task_unsigned');
  assert.deepEqual(c.params, { taskId: BRIEFING_TASK, file: taskFileOf(fx), signature, command: BRIEFING_INSTALL });
  assert.equal(code, EXIT.FAILURE);
});

test('briefing: a task pointing at a kit path that is gone, at another vault, or at no kit command fails, saying to install again', async () => {
  const fx = setup();
  const { task } = registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env });
  const gone = join(fx.base, 'plugins', 'cache', 'brain-kit', '0.0.1', 'bin', 'brain-kit.mjs');
  registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env, prompt: task.prompt.replace(kitCommand(), `"${gone}"`) });
  let r = await doctor(fx, ['--only', 'briefing']);
  let c = assertCheck(r.report, 'briefing', 'fail', 'doctor.briefing.task_kit_missing');
  assert.deepEqual(c.params, { taskId: BRIEFING_TASK, kit: gone, command: BRIEFING_INSTALL });

  const other = join(fx.base, 'other');
  mkdirSync(other);
  const vaultWord = task.command.slice(task.command.indexOf('--vault ') + '--vault '.length);
  registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env, prompt: task.prompt.replace(vaultWord, `"${other}"`) });
  r = await doctor(fx, ['--only', 'briefing']);
  c = assertCheck(r.report, 'briefing', 'fail', 'doctor.briefing.task_vault_differs');
  assert.deepEqual(c.params, { taskId: BRIEFING_TASK, vault: other, root: realpathSync(fx.root), command: BRIEFING_INSTALL });

  registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env, prompt: `${task.signature}\nRun the briefing.` });
  r = await doctor(fx, ['--only', 'briefing']);
  assertCheck(r.report, 'briefing', 'fail', 'doctor.briefing.task_no_command');
  assert.equal(r.code, EXIT.FAILURE);
});

test('briefing: each problem of briefing.blocks is its own warning, in the briefing\'s own words, before the task\'s line', async () => {
  const fx = setup();
  editConfig(fx, (c) => { c.briefing.blocks = ['sources', 'weather', 'sources']; });
  const { report, code } = await doctor(fx, ['--only', 'briefing']);
  const results = briefingResults(report);
  assert.deepEqual(results.map((r) => [r.status, r.messageKey]), [
    ['warn', 'doctor.briefing.block_problem'], ['warn', 'doctor.briefing.block_problem'], ['ok', 'doctor.briefing.ok'],
  ]);
  assert.equal(results[0].params.problem.messageKey, 'briefing.problem_unknown');
  assert.equal(results[0].params.problem.params.id, 'weather');
  assert.equal(results[1].params.problem.messageKey, 'briefing.problem_duplicate');
  assert.match(results[0].message, /^briefing\.blocks: entry 2, "weather": no block of the kit has this id/);
  assert.equal(code, EXIT.OK);
  // Rendered in the report's language, from the same message.
  assert.match(renderMessage(createTranslator('pt-BR'), results[1].messageKey, results[1].params), /^briefing\.blocks: item 3, "sources"/);
});

test('briefing: a custom block naming a never-read note is reported by name', async () => {
  const fx = setup();
  editConfig(fx, (c) => { c.briefing.blocks = ['sources', { id: 'team', title: 'Team', read: ['people/ana.md'], instruction: 'Say how the team is.' }]; });
  const { report } = await doctor(fx, ['--only', 'briefing']);
  const problem = briefingResults(report).find((r) => r.messageKey === 'doctor.briefing.block_problem');
  assert.ok(problem, JSON.stringify(report.checks));
  assert.equal(problem.params.problem.messageKey, 'briefing.problem_read_never_read');
  assert.equal(problem.params.problem.params.path, 'people/ana.md');
});

test('briefing: unreadable lines of the question queue are a warning naming them; a queue that cannot be read at all is a failure', { skip: process.getuid?.() === 0 && 'root reads every file' }, async () => {
  const fx = setup();
  const queue = join(fx.stateDir, 'questions.log');
  const good = { id: 'q-0123abcd', text: 'Which budget?', normalized: 'which budget', createdOn: '2026-09-20', askedOn: [], status: 'open' };
  writeFileSync(queue, `${JSON.stringify(good)}\nnot json\n{"id":"q-1"}\n`, { mode: 0o600 });
  let r = await doctor(fx, ['--only', 'briefing']);
  let c = assertCheck(r.report, 'briefing', 'warn', 'doctor.briefing.queue_corrupt');
  assert.deepEqual(c.params, { count: 2, file: queue, lines: [2, 3] });
  assert.equal(r.code, EXIT.OK);

  chmodSync(queue, 0o000);
  try {
    r = await doctor(fx, ['--only', 'briefing']);
    c = assertCheck(r.report, 'briefing', 'fail', 'doctor.briefing.queue_unreadable');
    assert.deepEqual(c.params, { file: queue, detail: 'EACCES' });
    assert.equal(r.code, EXIT.FAILURE);
  } finally {
    chmodSync(queue, 0o600);
  }
});

test('briefing: briefing.enabled false with no task is ok and says the briefing is off; with a task still registered, a warning', async () => {
  const fx = setup();
  editConfig(fx, (c) => { c.briefing.enabled = false; });
  let r = await doctor(fx, ['--only', 'briefing']);
  const c = assertCheck(r.report, 'briefing', 'warn', 'doctor.briefing.disabled_registered');
  assert.deepEqual(c.params, { taskId: BRIEFING_TASK, file: taskFileOf(fx), config: join(fx.root, 'brain-kit.config.json') });
  rmSync(join(fx.home, '.claude', 'scheduled-tasks'), { recursive: true });
  r = await doctor(fx, ['--only', 'briefing']);
  assertCheck(r.report, 'briefing', 'ok', 'doctor.briefing.disabled');
  assert.equal(briefingResults(r.report).length, 1);
});

test('briefing: a configuration doctor cannot load is a warning, config-valid says why', async () => {
  const fx = setup({ configText: '{ not json' });
  const { report } = await doctor(fx, ['--only', 'briefing']);
  assertCheck(report, 'briefing', 'warn', 'doctor.briefing.config_unknown');
});

// --- briefing, fix round 1 (rulings R-T12 and Minor b) -------------------------

test('briefing: a signature with space at either end fails naming its key, the briefing\'s and the curator\'s alike', async () => {
  const fx = setup();
  editConfig(fx, (c) => { c.briefing.signature = ` ${c.briefing.signature}`; c.curate.extra_signatures = ["Ana's old curator "]; });
  const { report, code } = await doctor(fx, ['--only', 'briefing']);
  const bad = briefingResults(report).filter((r) => r.messageKey === 'doctor.briefing.bad_signature');
  assert.deepEqual(bad.map((r) => [r.status, r.params.key]), [['fail', 'briefing.signature'], ['fail', 'curate.extra_signatures[0]']]);
  assert.equal(bad[0].params.value, JSON.stringify(` ${JSON.parse(readFileSync(join(KIT_ROOT, 'test', 'fixtures', 'config', 'valid.json'), 'utf8')).briefing.signature}`));
  // The registered task is never called working under such a signature.
  assert.equal(briefingResults(report).some((r) => r.messageKey === 'doctor.briefing.ok'), false);
  assert.equal(code, EXIT.FAILURE);
});

test('briefing: a task running an existing kit that is not this one is a warning naming both', async () => {
  const fx = setup();
  const { task } = registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env });
  const oldKit = join(fx.base, 'old kit', 'bin', 'brain-kit.mjs');
  mkdirSync(dirname(oldKit), { recursive: true });
  writeFileSync(oldKit, '');
  registerBriefingTask({ root: fx.root, home: fx.home, env: fx.env, prompt: task.prompt.replace(kitCommand(), `"${oldKit}"`) });
  const { report, code } = await doctor(fx, ['--only', 'briefing']);
  const c = assertCheck(report, 'briefing', 'warn', 'doctor.briefing.task_kit_other');
  assert.equal(c.params.kit, oldKit);
  assert.equal(c.params.version, '-');
  assert.equal(c.params.current, kitCommand().slice(1, -1));
  assert.equal(c.params.currentVersion, kitVersion());
  assert.equal(code, EXIT.OK);
});
