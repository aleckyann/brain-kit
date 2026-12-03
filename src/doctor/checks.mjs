// The checks of `brain-kit doctor`: is this machine, and this vault, ready
// for the kit to run here, and is the scheduled curator really running?
//
// Each check is named by what it prevents, and returns one result:
// { id, status, messageKey, params }, where status is 'ok', 'warn' or
// 'fail'. A result carries a message key and its parameters, never a
// formed sentence; the command renders it through the language pack. A
// check that reports on each of several sources (`connectors`, `round-scope`)
// may return a list of results instead, one per finding, every one under its
// id. A parameter may itself be a message, { messageKey, params }, or a
// list of them: the command renders it in place (src/commands/doctor.mjs,
// renderMessage), so a check quotes the kit's own sentence for a connector
// state or a user rule instead of forming a second one.
//
// THE RULE THIS FILE IS BUILT ON. A check reported `ok` tells a person
// their gate is running, their machine file is where the kit will look,
// their tools answer. Wrongly `ok` is the one answer this command must
// never give, so `ok` is only ever the LAST line of a check, reached after
// every way of being wrong has been ruled out, and never a default. Every
// check that runs a program reads its status AND checks that its output
// means what the check claims: the recurring shape of this project is a
// probe that exits 0 printing nothing, and a git, a gh or a claude that
// does exactly that is not a git, a gh or a claude. Where a probe's
// answer cannot be read, the check says so (warn or fail by its own
// severity), never `ok`.
//
// Every external program runs through src/exec.mjs's run(), with an
// argument array and the environment the command was handed (so PATH,
// HOME and git's own configuration are the caller's, and a test can
// control all three), with LC_ALL=C so the output parsed below is never a
// translation of it, and with the variables that move git to another
// repository removed (src/git-env.mjs): with GIT_DIR in the environment,
// every git question below would otherwise be answered about THAT
// repository, and a vault whose push runs no hook would read as gated.
import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { run } from '../exec.mjs';
import { DEFAULT_HOST, authArgs, authVerdict, hostOfRemote, loginCommand } from '../gh.mjs';
import { EXIT } from '../exit-codes.mjs';
import { decodeBytes } from '../io.mjs';
import { CONFIG_FILENAME, ConfigError, MACHINE_FILENAME, canonicalPathMatches, findMachineOnlyKeys, loadConfig, validateConfig, validateMachine } from '../config.mjs';
import { STATE_FILES, physicalPathOf, stateDirFor, vaultIdFor } from '../state.mjs';
import { KIT_ROOT, kitVersion } from '../version.mjs';
// The oldest Node the kit supports is decided once, in the guard that stands in
// front of the launcher (src/node-guard.mjs), and this check judges the Node
// running it, and the node on PATH, by that same number.
import { MINIMUM_NODE_MAJOR } from '../node-guard.mjs';
import { localGitVarNames, withoutLocalGitVars } from '../git-env.mjs';
import { aclVerdict, findProgram, isBatchFile, isDrivePath, isWindows, npmShimTarget, pathEntries, startsWithoutShell, withPathPrefix } from '../platform.mjs';
import { loadPatterns } from '../leak.mjs';
import { SUPPORTED_LANGS } from '../lang.mjs';
import { TEMPLATE_HOOK } from '../init/skeleton.mjs';
import { INSTALL_HOOK_COMMAND } from '../init/gate.mjs';
import { MANIFEST_PATH, readManifest } from '../manifest.mjs';
import { compareVersions } from '../commands/update.mjs';
import { defaultBranch, defaultBranchUpstream, remoteBranches, trackedRemote } from '../git.mjs';
import { checkCli } from '../guards/cli.mjs';
import { legacyLockSetting, probeLegacyLock } from '../guards/legacy-lock.mjs';
import { buildArgv, rulesIn, runModel, unscopedRules } from '../harness/claude-code.mjs';
import { checkIsolation } from '../guards/isolation.mjs';
import { CONNECTOR_STATES, connectorStateMessage, connectorStates } from '../guards/connectors.mjs';
import { blockingMessage, pathSpace, userSettingsFiles } from '../curate/user-rules.mjs';
import { unsafeRuleCharacters } from '../curate/rule-path.mjs';
import { LEGACY_PACK_KEYWORDS, keywordMatchers, legacyPackList } from '../rules/privacy-keywords.mjs';
import { SOURCES } from '../sources/index.mjs';
import { addDays, daysBetween, localDay, readWatermark, WatermarkError } from '../guards/watermark.mjs';
// A cycle on purpose: schedule.mjs imports resolveClaude and expandHome
// from this file, and this file asks schedule's own `status`. Neither
// module uses the other's exports while it loads, only inside functions,
// so either may be imported first (test/doctor.test.mjs loads each
// on its own in a fresh process to hold that).
import { installedRoundPath, pathSeparator, readDesktopTask, roundCommands, roundPath, runScheduleSync } from '../commands/schedule.mjs';
// The briefing's own modules, asked the same questions `prompt briefing`
// asks: its reading of briefing.blocks and of the question queue.
import { blockProblemLine, briefingSetting, validateBriefingBlocks } from '../briefing/blocks.mjs';
import { queueFile, readQueue } from '../briefing/questions.mjs';
import { ALL_PROJECTS, VAULT_PROJECT, allProjects, exclusionPatterns, projectEntryKind, resolveIncludeProjects, signatureProblem, signatureProblems, vaultProjectName, waitingProjectName } from '../sources/transcripts-claude-code.mjs';
import { authorizationWhy, calendarsListedTwice } from '../sources/calendar-google.mjs';
// The meeting routine's run record, read the way `prompt intraday` reads it.
import { readIntradayRun } from '../intraday/run-record.mjs';
import { kitWorktreePath } from '../worktree.mjs';
// The same kind of cycle with curate.mjs, which imports expandHome from
// here: the connectors check asks the round's own choice of launch mode
// (chooseMode) and its own reading of a source that is off, so doctor and
// the round cannot disagree.
import { BLOCKED_BY_USER_RULES, chooseMode, MAX_TIMEOUT_MINUTES, offOnPurpose, offProblems, problemText, roundBudget, roundTimeoutMinutes, roundTurns, SECOND_DOOR, WAITING_FOR_CALENDAR } from '../commands/curate.mjs';
// The prompt a round runs, found the way the round finds it, for the
// privacy-policy check (02/10/2026).
import { overlayPrivacyFindings, overlayPrivacyMessage, promptOutsideVault } from '../commands/prompt.mjs';
import {
  PRIVACY_AUDIENCES, PRIVACY_LEVELS, privacyLevels, privacyLineMessage, privacyProblems,
} from '../privacy-policy.mjs';

export const HOOKS_DIR = '.githooks';
export const HOOK_FILE = 'pre-push';
export const SET_HOOKS_PATH_COMMAND = `git config core.hooksPath ${HOOKS_DIR}`;
export const NODE_MODULES_PATTERN = 'node_modules/';
export const STATE_DIR_MODE = 0o700;
export const MACHINE_FILE_MODE = 0o600;

// A probe that hangs (a claude waiting on a network, say) must not hang
// doctor with it; a killed probe comes back non-zero from run(), which
// every check below already reads as "no answer".
const PROBE_TIMEOUT_MS = 15000;

function probe(ctx, command, args, cwd, input, timeout = PROBE_TIMEOUT_MS) {
  return run(command, args, {
    cwd: cwd ?? ctx.root,
    input: input ?? '',
    env: { ...withoutLocalGitVars(ctx.env, ctx.localGitVars()), LC_ALL: 'C' },
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function git(ctx, args, input) {
  return probe(ctx, 'git', args, ctx.root, input);
}

function octal(mode) {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

function firstLine(text) {
  return String(text ?? '').trim().split(/\r?\n/)[0] ?? '';
}

function isRegularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(path) {
  if (!isRegularFile(path)) return false;
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// `~\` is the home directory too on Windows, where a path may be spelt
// with either separator.
export function expandHome(path, env, platform = process.platform) {
  if (path === '~') return env.HOME || homedir();
  if (path.startsWith('~/') || (isWindows(platform) && path.startsWith('~\\'))) return join(env.HOME || homedir(), path.slice(2));
  return path;
}

// The first executable regular file named `name` in `dirs`. An empty PATH
// entry means "the current directory" to a shell, and a relative entry
// means "from wherever you are"; both are skipped, since a program that
// resolves only from wherever doctor happened to be started is not one a
// hook or a scheduled run can be relied on to find.
// On Windows the name is looked up with PATHEXT's extensions, as a shell
// does (src/platform.mjs): `node` is node.exe there, and the name alone was
// never found (the report of 05/10/2026).
export function findExecutable(name, dirs, { platform = process.platform, env = process.env } = {}) {
  return findProgram(name, dirs, { platform, env, executable: isExecutableFile });
}

function pathDirs(env, platform = process.platform) {
  return pathEntries(env, platform);
}

// What a check passes to findExecutable: the machine's own platform and
// environment (PATHEXT on Windows).
function lookup(ctx) {
  return { platform: ctx.platform, env: ctx.env };
}

function realOrSelf(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// Two paths name the same place when their physical paths match: the real
// path, or for a path that does not exist, the real path of the part of it
// that does followed by the rest as spelt. Comparing a missing path as
// written instead called a vault's own hook directory, absent, "elsewhere"
// whenever a directory above the vault was a symbolic link, which on
// macOS is every temporary directory; the lexical comparison is left only
// for a path that cannot be resolved at all.
function samePlace(a, b) {
  const physical = (p) => {
    try {
      return physicalPathOf(resolve(p));
    } catch {
      return resolve(p);
    }
  };
  return physical(a) === physical(b);
}

// { ok: true, value } | { ok: false, missing, error }
function readJsonFile(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    return { ok: false, missing: error.code === 'ENOENT', error: error.message };
  }
  try {
    return { ok: true, value: JSON.parse(decodeBytes(bytes)) };
  } catch (error) {
    return { ok: false, missing: false, error: error.message };
  }
}

// The facts several checks share, each computed once and only when a
// check asks for it, so `--only node-version` reads no file at all.
//
// `root` is the vault's path AS THE PERSON REACHED IT, possibly through a
// symbolic link: the kit derives a vault's state directory from that
// path, so that is the derivation every check that reads the state
// directory uses. The real path is a separate fact, used where the
// question is about the real path.
//
// `probe` is what `doctor --probe` saw (probeConnectors, below), set by the
// command before the checks run; null when it was not asked for.
//
// `hasVault` false is the context of `doctor` outside any vault, where `root`
// is only the directory it was started in (the working directory of the
// programs it runs). It carries what the machine checks below use and
// nothing that is read from a vault: no configuration, no machine file, no
// state directory. A check that reached for one would find no function there
// and be reported as crashed, never read a path that cannot exist.
export function buildContext({
  root, hasVault = true, env = process.env, nodeVersion = process.versions.node, execPath = process.execPath, engineVersion = kitVersion(), now = new Date(),
  probeTimeoutMs = PROBE_INIT_TIMEOUT_MS, ghTimeoutMs = PROBE_TIMEOUT_MS, platform = process.platform, acl = aclVerdict,
}) {
  const memo = new Map();
  const once = (key, compute) => () => {
    if (!memo.has(key)) memo.set(key, compute());
    return memo.get(key);
  };
  // Each path's ACL is read once (a PowerShell start per read, on Windows).
  const acls = new Map();
  const aclOnce = (path, deps) => {
    if (!acls.has(path)) acls.set(path, acl(path, deps));
    return acls.get(path);
  };
  const ctx = { root, hasVault, env, nodeVersion, execPath, engineVersion, now, probeTimeoutMs, ghTimeoutMs, platform, acl: aclOnce, probe: null };
  ctx.localGitVars = once('localGitVars', () => localGitVarNames(env));
  if (!hasVault) return ctx;
  ctx.realRoot = once('realRoot', () => realpathSync(root));
  ctx.configFile = join(root, CONFIG_FILENAME);
  ctx.config = once('config', () => readJsonFile(ctx.configFile));
  ctx.stateDir = stateDirFor(root, env);
  ctx.machineFile = join(ctx.stateDir, MACHINE_FILENAME);
  ctx.machine = once('machine', () => readJsonFile(ctx.machineFile));
  ctx.lastRun = once('lastRun', () => readJsonFile(join(ctx.stateDir, STATE_FILES.LAST_RUN)));
  ctx.connectors = once('connectors', () => connectorsPlan(ctx));
  return ctx;
}

// --- the checks, in table order ---------------------------------------------

function nodeVersion(ctx) {
  const id = 'node-version';
  const version = String(ctx.nodeVersion ?? '');
  const match = /^v?(\d+)\.\d+\.\d+/.exec(version);
  if (!match) {
    return { id, status: 'fail', messageKey: 'doctor.node_version.unreadable', params: { version } };
  }
  if (Number(match[1]) < MINIMUM_NODE_MAJOR) {
    return { id, status: 'fail', messageKey: 'doctor.node_version.too_old', params: { version, minimum: MINIMUM_NODE_MAJOR } };
  }
  // The Node running doctor is not necessarily the one the gate runs: the
  // pre-push hook calls `node` and `brain-kit` from PATH, and brain-kit's
  // own launcher finds its node through PATH too. Run as
  // `node /path/to/brain-kit.mjs doctor`, the answer above is about a Node
  // no push ever uses, so the one on PATH is asked as well.
  const bin = findExecutable('node', pathDirs(ctx.env, ctx.platform), lookup(ctx));
  if (!bin) {
    return { id, status: 'fail', messageKey: 'doctor.node_version.path_missing', params: { version } };
  }
  const r = probe(ctx, bin, ['--version']);
  if (r.status !== 0) {
    return { id, status: 'fail', messageKey: 'doctor.node_version.path_failed', params: { bin, status: r.status } };
  }
  const onPath = /^v((\d+)\.\d+\.\d+)$/.exec(firstLine(r.stdout));
  if (!onPath) {
    return { id, status: 'fail', messageKey: 'doctor.node_version.path_unrecognised', params: { bin, output: firstLine(r.stdout) } };
  }
  const pathVersion = onPath[1];
  if (Number(onPath[2]) < MINIMUM_NODE_MAJOR) {
    return { id, status: 'fail', messageKey: 'doctor.node_version.path_too_old', params: { bin, pathVersion, minimum: MINIMUM_NODE_MAJOR } };
  }
  if (pathVersion !== version.replace(/^v/, '') || realOrSelf(bin) !== realOrSelf(ctx.execPath)) {
    return { id, status: 'ok', messageKey: 'doctor.node_version.ok_path_differs', params: { version, bin, pathVersion } };
  }
  return { id, status: 'ok', messageKey: 'doctor.node_version.ok', params: { version } };
}

function gitPresent(ctx) {
  const id = 'git-present';
  const r = probe(ctx, 'git', ['--version']);
  if (r.status !== 0) {
    return { id, status: 'fail', messageKey: 'doctor.git_present.missing', params: { status: r.status } };
  }
  const match = /^git version (\d+\.\d+\S*)/.exec(firstLine(r.stdout));
  if (!match) {
    return { id, status: 'fail', messageKey: 'doctor.git_present.unrecognised', params: { output: firstLine(r.stdout) } };
  }
  return { id, status: 'ok', messageKey: 'doctor.git_present.ok', params: { version: match[1] } };
}

// Which branch is the default, answered by the ONE resolver (src/git.mjs,
// defaultBranch) that sync and lint's scope use, and that the push gate
// uses for each remote's rung (in its published-only form: the gate never
// takes a local main, and adds every configured remote's answer on a push
// by url, so on a vault whose remote knows nothing yet doctor can answer a
// local main where the gate reads no default branch at all). Reported
// besides its answer, because each makes that answer weaker than it looks:
// a configured vault.default_branch that is no branch name; a <remote>/HEAD
// that exists but was skipped (naming another remote's branch, or a branch
// this repository does not hold); a default branch that tracks a branch of
// this repository; and, asked live when the remote is configured, a remote
// that publishes branches but not this one (a default renamed on the forge,
// a typo, a local master against a remote main), which is what sync refuses
// with exit 1. A remote that cannot be asked is a warning, never an ok.
//
// The remedy for "no default branch known" is the configuration's
// vault.default_branch, which works before the first push, or `git remote
// set-head <remote> --auto` once the remote publishes a branch. It never
// proposes the branch checked out, which on an agent's branch would be the
// agent's branch.
export function setHeadCommand(remote) {
  return `git remote set-head ${remote} --auto`;
}

function defaultBranchKnown(ctx) {
  const id = 'default-branch-known';
  const options = { env: ctx.env };
  const found = defaultBranch(ctx.root, options);
  if (found !== null && found.bare === null) {
    return { id, status: 'warn', messageKey: 'doctor.default_branch_known.config_invalid', params: { file: CONFIG_FILENAME, name: found.name } };
  }
  const remote = found?.remote ?? trackedRemote(ctx.root, options);
  const command = setHeadCommand(remote);
  const prefix = `refs/remotes/${remote}/`;
  const sym = git(ctx, ['symbolic-ref', '-q', `${prefix}HEAD`]);
  if (sym.status === 0) {
    const target = firstLine(sym.stdout);
    if (!target.startsWith(prefix) || target.length === prefix.length) {
      return { id, status: 'warn', messageKey: 'doctor.default_branch_known.unrecognised', params: { remote, output: target, command } };
    }
    // A symbolic ref names its target whether or not the target exists:
    // one left pointing at a deleted branch still reads back fine.
    const branch = target.slice(prefix.length);
    const verify = git(ctx, ['rev-parse', '--verify', '-q', `${target}^{commit}`]);
    if (verify.status !== 0 || !/^[0-9a-f]{40,64}$/.test(firstLine(verify.stdout))) {
      return { id, status: 'warn', messageKey: 'doctor.default_branch_known.dangling', params: { remote, branch, command } };
    }
  }
  if (found === null) {
    return { id, status: 'warn', messageKey: 'doctor.default_branch_known.unset', params: { file: CONFIG_FILENAME, remote, command } };
  }
  const upstream = defaultBranchUpstream(ctx.root, found, options);
  if (upstream.local) {
    const key = `branch.${found.bare}.remote`;
    return { id, status: 'warn', messageKey: 'doctor.default_branch_known.local_upstream', params: { branch: found.bare, key } };
  }
  const remotes = git(ctx, ['remote']);
  const configured = remotes.status === 0 && remotes.stdout.split('\n').includes(upstream.remote);
  if (configured) {
    const listed = remoteBranches(ctx.root, upstream.remote, { env: ctx.env, timeout: PROBE_TIMEOUT_MS });
    if (listed.status !== 'listed') {
      return { id, status: 'warn', messageKey: 'doctor.default_branch_known.remote_unverified', params: { branch: found.bare, remote: upstream.remote, detail: listed.detail } };
    }
    if (listed.heads.size > 0 && !listed.heads.has(upstream.branch)) {
      const published = [...listed.heads.keys()].sort();
      return {
        id, status: 'warn', messageKey: 'doctor.default_branch_known.remote_lacks_branch',
        params: { remote: upstream.remote, branch: upstream.branch, published, head: listed.head ?? '-', file: CONFIG_FILENAME, command: setHeadCommand(upstream.remote) },
      };
    }
  }
  return { id, status: 'ok', messageKey: 'doctor.default_branch_known.ok', params: { branch: found.bare, from: found.from } };
}

// What this proves, and what it does not: that git will run an executable,
// non-empty file at the vault's own .githooks/pre-push on every push. It
// does not read that file's content, so a hook edited down to "exit 0"
// passes; the ok message says the file runs, never that it is the gate.
function hooksPath(ctx) {
  const id = 'hooks-path';
  const expected = join(ctx.root, HOOKS_DIR);
  const hook = join(expected, HOOK_FILE);
  const top = git(ctx, ['rev-parse', '--show-toplevel']);
  const topLevel = firstLine(top.stdout);
  if (top.status !== 0 || !isAbsolute(topLevel)) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.not_a_repo', params: { dir: ctx.root } };
  }
  // The EFFECTIVE value, the one git will use: a core.hooksPath set only
  // in a person's global configuration moves every repository's hooks,
  // this one's included. `--type=path` expands a leading "~/" the way git
  // itself does when it reads the value.
  const cfg = git(ctx, ['config', '--type=path', '--get', 'core.hooksPath']);
  const value = cfg.status === 0 ? cfg.stdout.replace(/\r?\n$/, '') : '';
  if (cfg.status === 1 || (cfg.status === 0 && value === '')) {
    // With no hook to point at, pointing core.hooksPath at the directory
    // only leads to the next failure: the command that installs both is
    // the one named.
    if (!isRegularFile(hook)) {
      return { id, status: 'fail', messageKey: 'doctor.hooks_path.unset_no_hook', params: { hook, command: INSTALL_HOOK_COMMAND } };
    }
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.unset', params: { expected, command: SET_HOOKS_PATH_COMMAND } };
  }
  if (cfg.status !== 0) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.unreadable', params: { status: cfg.status } };
  }
  // A relative core.hooksPath is resolved from the top of the working
  // tree, which is where git runs hooks from.
  const configured = resolve(topLevel, value);
  if (!samePlace(configured, expected)) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.elsewhere', params: { value, expected } };
  }
  // A vault below its repository's top level: git runs the hook, but the
  // hook runs brain-kit from the top level, finds no vault there, and
  // refuses every push. Asked only after the directory matched, so a
  // relative value resolved from the wrong place is still reported as
  // pointing elsewhere.
  if (!samePlace(topLevel, ctx.root)) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.not_top_level', params: { dir: ctx.root, top: topLevel } };
  }
  let stats;
  try {
    stats = statSync(hook);
  } catch {
    stats = null;
  }
  if (!stats || !stats.isFile()) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.hook_missing', params: { hook, command: INSTALL_HOOK_COMMAND } };
  }
  if (stats.size === 0) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.hook_empty', params: { hook } };
  }
  if (!isExecutableFile(hook)) {
    return { id, status: 'fail', messageKey: 'doctor.hooks_path.hook_not_executable', params: { hook } };
  }
  // The file runs; whether it is the gate is a question of its bytes. A
  // hook that differs from the template this engine ships may be a
  // deliberate edit, an older kit's template, or a gate cut down to
  // nothing, and doctor cannot tell which: it warns, and names both files.
  if (!readFileSync(hook).equals(readFileSync(TEMPLATE_HOOK))) {
    return { id, status: 'warn', messageKey: 'doctor.hooks_path.differs', params: { hook, template: TEMPLATE_HOOK } };
  }
  return { id, status: 'ok', messageKey: 'doctor.hooks_path.ok', params: { hook } };
}

// The pre-push hook runs `command -v brain-kit` and refuses the push when
// there is none: every push is refused, and nothing else here would say
// why. The brain-kit found is also asked for its version, because a
// launcher that cannot start (no node on PATH, a half-installed package)
// is found by `command -v` and still refuses every push.
//
// On Windows the launchers are npm's (src/platform.mjs, npmShimTarget):
// `brain-kit`, a sh script for Git Bash, which is what runs the hook, and
// `brain-kit.cmd`; neither starts without a shell. Each runs `node <the
// package's brain-kit.mjs>`, so that is what is asked, with the node on
// PATH, the one the launcher would start (the report of 05/10/2026: run
// as it was, the sh launcher answered status 1 and the check said every
// push was refused, while every push went through).
function brainKitOnPath(ctx) {
  const id = 'brain-kit-on-path';
  const running = ctx.engineVersion;
  const bin = findExecutable('brain-kit', pathDirs(ctx.env, ctx.platform), lookup(ctx));
  if (!bin) {
    return { id, status: 'fail', messageKey: 'doctor.brain_kit_on_path.missing', params: {} };
  }
  const r = askKitVersion(ctx, bin);
  if (r === null) {
    return { id, status: 'warn', messageKey: 'doctor.brain_kit_on_path.launcher_unread', params: { bin } };
  }
  if (r.status !== 0) {
    return { id, status: 'fail', messageKey: 'doctor.brain_kit_on_path.failed', params: { bin, status: r.status } };
  }
  const match = /^(\d+\.\d+\.\d+\S*)$/.exec(firstLine(r.stdout));
  if (!match) {
    return { id, status: 'fail', messageKey: 'doctor.brain_kit_on_path.unrecognised', params: { bin, output: firstLine(r.stdout) } };
  }
  const unit = ctx.hasVault ? roundPathProblem(ctx) : null;
  if (unit !== null) {
    return { id, status: 'fail', messageKey: `doctor.brain_kit_on_path.${unit.kind}`, params: { bin, version: match[1], ...unit.params } };
  }
  if (match[1] !== running) {
    return { id, status: 'warn', messageKey: 'doctor.brain_kit_on_path.other_version', params: { bin, version: match[1], running } };
  }
  return { id, status: 'ok', messageKey: 'doctor.brain_kit_on_path.ok', params: { bin, version: match[1] } };
}

// `<bin> --version`, or on Windows `node <script> --version` for the script
// npm's launcher at `bin` starts; null when that launcher cannot be read
// (not one npm wrote) or there is no node on PATH to start its script with.
function askKitVersion(ctx, bin) {
  if (startsWithoutShell(bin, ctx.platform)) return probe(ctx, bin, ['--version']);
  const script = npmShimTarget(bin) ?? npmShimTarget(bin.replace(/\.(cmd|bat|ps1)$/i, ''));
  const node = findExecutable('node', pathDirs(ctx.env, ctx.platform), lookup(ctx));
  if (script === null || node === null || !isRegularFile(script)) return null;
  return probe(ctx, node, [script, '--version']);
}

// The scheduled round runs with its own PATH, not the shell's, and its
// `propose` needs brain-kit (the gate) and gh (the pull request) on it
// (final review I1, 24/09/2026). The installed entry's PATH is read back
// from its file; with none installed, the PATH `schedule install` would
// write is computed the same way it does. null when both commands resolve,
// or when there is no scheduled curator to ask about (disabled, or a
// configuration or machine file other checks already report).
function roundPathProblem(ctx) {
  const read = ctx.config();
  if (!read.ok || !isObject(read.value) || read.value.curate?.enabled === false) return null;
  const machine = machineObject(ctx);
  if (machine === null || validateMachine(machine).length > 0) return null;
  const installed = installedRoundPath({ machine, env: ctx.env, os: ctx.platform });
  const commands = roundCommands(isWindows(ctx.platform) ? 'taskscheduler' : null);
  if (installed !== null) {
    const missing = commands.filter((command) => findExecutable(command, installed.path.split(installed.separator), lookup(ctx)) === null);
    if (missing.length === 0) return null;
    return { kind: 'unit_missing_installed', params: { file: installed.file, path: installed.path, commands: missing.join(', ') } };
  }
  const extra = Array.isArray(machine.path_extra) ? machine.path_extra : [];
  const claude = typeof machine.claude_bin === 'string' ? resolveClaude(machine.claude_bin, extra, ctx.env, ctx.root, ctx.platform) : null;
  const platform = isWindows(ctx.platform) ? 'taskscheduler' : null;
  const computed = roundPath({ extra, claude, node: process.execPath, env: ctx.env, platform, os: ctx.platform });
  if (computed.missing.length === 0) return null;
  return { kind: 'unit_missing_computed', params: { path: computed.dirs.join(pathSeparator(platform)), commands: computed.missing.join(', ') } };
}

function configValid(ctx) {
  const id = 'config-valid';
  const file = ctx.configFile;
  const read = ctx.config();
  if (!read.ok) {
    return { id, status: 'fail', messageKey: 'doctor.config_valid.unreadable', params: { file, error: read.error } };
  }
  const keys = findMachineOnlyKeys(read.value);
  if (keys.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.config_valid.machine_key', params: { file, keys } };
  }
  const errors = validateConfig(read.value);
  if (errors.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.config_valid.invalid', params: { file, errors } };
  }
  // The schema accepts any non-empty string as a secret pattern; the
  // scanner compiles each one, and one that does not compile crashes the
  // secrets rule, so lint fails and the gate refuses every push. Each is
  // compiled here exactly the way the scanner does, through loadPatterns.
  const configured = read.value.privacy?.secret_patterns ?? [];
  const patterns = configured.filter((raw) => {
    try {
      loadPatterns({ configPatterns: [raw] });
      return false;
    } catch {
      return true;
    }
  });
  if (patterns.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.config_valid.pattern', params: { file, patterns } };
  }
  // An allow rule that grants a scoped tool with no scope: every round
  // would stop on it (src/harness/claude-code.mjs, unscopedRules), so it
  // is said here, before one does.
  const unscoped = unscopedRules(read.value.curate?.allowed_tools_extra ?? []);
  if (unscoped.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.config_valid.unscoped_tool', params: { file, setting: 'curate.allowed_tools_extra', rules: unscoped.join(', ') } };
  }
  return { id, status: 'ok', messageKey: 'doctor.config_valid.ok', params: { file } };
}

// The states in which `brain-kit update` refuses the vault, said before a
// person runs it: no manifest, or one it cannot read, fails (update has
// nothing to go on, and a vault whose manifest is gone cannot be kept
// current at all); a manifest language that differs from the
// configuration's, or an engine older than the configuration's
// kit_version, warns (update refuses, but every other command works).
function manifestValid(ctx) {
  const id = 'manifest-valid';
  const file = join(ctx.root, MANIFEST_PATH);
  try {
    lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { id, status: 'fail', messageKey: 'doctor.manifest_valid.missing', params: { file } };
  }
  let manifest;
  try {
    manifest = readManifest(ctx.root);
  } catch (error) {
    return { id, status: 'fail', messageKey: 'doctor.manifest_valid.unreadable', params: { file, error: error.message } };
  }
  const read = ctx.config();
  const config = read.ok && read.value !== null && typeof read.value === 'object' ? read.value : null;
  if (config !== null && manifest.lang !== undefined && typeof config.lang === 'string' && manifest.lang !== config.lang) {
    return { id, status: 'warn', messageKey: 'doctor.manifest_valid.lang_differs', params: { recorded: manifest.lang, configured: config.lang } };
  }
  const configured = config?.kit_version;
  if (typeof configured === 'string') {
    const order = compareVersions(ctx.engineVersion, configured);
    if (order === null || order < 0) {
      return { id, status: 'warn', messageKey: 'doctor.manifest_valid.kit_older', params: { configured, running: ctx.engineVersion } };
    }
  }
  return { id, status: 'ok', messageKey: 'doctor.manifest_valid.ok', params: { file } };
}

function machineValid(ctx) {
  const id = 'machine-valid';
  const file = ctx.machineFile;
  const read = ctx.machine();
  if (!read.ok && read.missing) {
    return { id, status: 'fail', messageKey: 'doctor.machine_valid.missing', params: { file } };
  }
  if (!read.ok) {
    return { id, status: 'fail', messageKey: 'doctor.machine_valid.unreadable', params: { file, error: read.error } };
  }
  const errors = validateMachine(read.value);
  if (errors.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.machine_valid.invalid', params: { file, errors } };
  }
  const recorded = read.value.canonical_path;
  const actual = ctx.realRoot();
  if (!canonicalPathMatches(recorded, actual)) {
    return { id, status: 'warn', messageKey: 'doctor.machine_valid.canonical_differs', params: { recorded, actual } };
  }
  return { id, status: 'ok', messageKey: 'doctor.machine_valid.ok', params: { file } };
}

// Carried from the init review. The state directory used to be derived
// from the path a vault was reached by, so through a symbolic link it was
// not the directory init wrote machine.json into. stateDirFor now derives
// it from the vault's real path, whatever path reached it; this check says
// whether that directory holds the machine file.
function stateDirResolves(ctx) {
  const id = 'state-dir-resolves';
  const used = ctx.stateDir;
  if (isRegularFile(join(used, MACHINE_FILENAME))) {
    return { id, status: 'ok', messageKey: 'doctor.state_dir_resolves.ok', params: { dir: used } };
  }
  return { id, status: 'fail', messageKey: 'doctor.state_dir_resolves.none', params: { dir: used } };
}

function stateDirMode(ctx) {
  const id = 'state-dir-mode';
  const dir = ctx.stateDir;
  const file = ctx.machineFile;
  let dirStats;
  try {
    dirStats = statSync(dir);
  } catch {
    dirStats = null;
  }
  if (!dirStats || !dirStats.isDirectory()) {
    return { id, status: 'fail', messageKey: 'doctor.state_dir_mode.dir_missing', params: { dir } };
  }
  if (isWindows(ctx.platform)) return stateDirAcl(ctx, id, dir, file);
  if ((dirStats.mode & 0o777) !== STATE_DIR_MODE) {
    return { id, status: 'fail', messageKey: 'doctor.state_dir_mode.dir_mode', params: { dir, mode: octal(dirStats.mode), expected: octal(STATE_DIR_MODE) } };
  }
  let fileStats;
  try {
    fileStats = statSync(file);
  } catch {
    fileStats = null;
  }
  if (!fileStats || !fileStats.isFile()) {
    return { id, status: 'fail', messageKey: 'doctor.state_dir_mode.file_missing', params: { file } };
  }
  if ((fileStats.mode & 0o777) !== MACHINE_FILE_MODE) {
    return { id, status: 'fail', messageKey: 'doctor.state_dir_mode.file_mode', params: { file, mode: octal(fileStats.mode), expected: octal(MACHINE_FILE_MODE) } };
  }
  return { id, status: 'ok', messageKey: 'doctor.state_dir_mode.ok', params: { dir } };
}

// The same question on Windows, where Node reports 0666 for every directory
// and file and the answer is the ACL (src/platform.mjs, the report of
// 05/10/2026): the directory and machine.json must be open to the person,
// the system and the administrators only. An ACL that cannot be read (no
// PowerShell, a policy that stops it) is a warning: not found wanting,
// only not verified.
const TIGHTEN_COMMAND = 'brain-kit machine register';

function stateDirAcl(ctx, id, dir, file) {
  if (!isRegularFile(file)) {
    return { id, status: 'fail', messageKey: 'doctor.state_dir_mode.file_missing', params: { file } };
  }
  for (const path of [dir, file]) {
    const verdict = ctx.acl(path, { env: ctx.env });
    if (verdict.state === 'unverified') {
      return { id, status: 'warn', messageKey: 'doctor.state_dir_mode.acl_unverified', params: { path, error: verdict.error } };
    }
    if (verdict.state === 'open') {
      return { id, status: 'fail', messageKey: 'doctor.state_dir_mode.acl_open', params: { path, sids: verdict.sids, command: TIGHTEN_COMMAND } };
    }
  }
  return { id, status: 'ok', messageKey: 'doctor.state_dir_mode.ok_acl', params: { dir } };
}

// Fix round 1 of 01/10/2026 (Important 5): a round grants the model each
// digest of its transcripts by its exact path, under the state directory
// (STATE_FILES.DIGEST_DIR, and LOG_DIR with the stream kept), and a path
// holding a character a read rule cannot carry (src/curate/rule-path.mjs)
// cannot be granted: every round with a transcript to read stops before
// the model, exit 1 (`digest_dir_unsafe`). It is said here, before the
// first scheduled round fails on it. The state directory is derived from
// the vault folder's own path (src/state.mjs); machine.json's `state_dir`
// only records it, and a BRAIN_KIT_STATE_DIR set in a shell never reaches
// the scheduled unit, so the remedy named is the one that does: rename the
// vault's folder, carry its state with `machine register --from`, and
// install the schedule again.
function digestDirCheck(ctx) {
  const id = 'digest-dir';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const dir = join(ctx.stateDir, STATE_FILES.DIGEST_DIR);
  const characters = unsafeRuleCharacters(dir);
  if (characters.length === 0) return { id, status: 'ok', messageKey: 'doctor.digest_dir.ok', params: { dir } };
  return {
    id,
    status: 'fail',
    messageKey: 'doctor.digest_dir.unsafe',
    params: { dir, characters: characters.join(' '), vault: ctx.root, register: 'brain-kit machine register --from <old path>', install: 'brain-kit schedule install' },
  };
}

// The bridge to a legacy lock (src/guards/legacy-lock.mjs), read and probed
// exactly as a writer and the Stop hook read and probe it: off (no
// paths.legacy_lock, or no machine.json, which machine-valid reports), on
// and working (free, or held right now by another process), or on and
// unusable, which fails, because every writer refuses while it is. A
// machine.json that cannot say whether the bridge is on fails for the same
// reason. The probe never waits and never creates the file.
function legacyLockCheck(ctx) {
  const id = 'legacy-lock';
  const setting = legacyLockSetting(ctx.stateDir);
  if (setting.state === 'off') return { id, status: 'ok', messageKey: 'doctor.legacy_lock.off', params: {} };
  if (setting.state === 'invalid') return { id, status: 'fail', messageKey: setting.messageKey, params: setting.params };
  const probed = probeLegacyLock(setting.file, { env: ctx.env });
  if (probed.state === 'unusable') return { id, status: 'fail', messageKey: probed.messageKey, params: probed.params };
  if (probed.state === 'held') return { id, status: 'ok', messageKey: 'doctor.legacy_lock.on_held', params: { lock: setting.file } };
  return { id, status: 'ok', messageKey: 'doctor.legacy_lock.on', params: { lock: setting.file } };
}

function kitVersionCheck(ctx) {
  const id = 'kit-version';
  const running = ctx.engineVersion;
  const read = ctx.config();
  const configured = read.ok && read.value !== null && typeof read.value === 'object' ? read.value.kit_version : undefined;
  if (typeof configured !== 'string' || configured === '') {
    return { id, status: 'warn', messageKey: 'doctor.kit_version.unknown', params: { file: ctx.configFile, running } };
  }
  if (configured !== running) {
    return { id, status: 'warn', messageKey: 'doctor.kit_version.differs', params: { configured, running } };
  }
  return { id, status: 'ok', messageKey: 'doctor.kit_version.ok', params: { version: running } };
}

function ghPresent(ctx) {
  const id = 'gh-present';
  // Absent from PATH is said as absent: "did not answer" reads like a
  // broken gh. The one found is the one asked.
  const bin = findExecutable('gh', pathDirs(ctx.env, ctx.platform), lookup(ctx));
  if (!bin) {
    return { id, status: 'warn', messageKey: 'doctor.gh_present.not_installed', params: {} };
  }
  const r = probe(ctx, bin, ['--version']);
  if (r.status !== 0) {
    return { id, status: 'warn', messageKey: 'doctor.gh_present.missing', params: { status: r.status } };
  }
  const match = /^gh version (\d+\.\d+\.\d+\S*)/.exec(firstLine(r.stdout));
  if (!match) {
    return { id, status: 'warn', messageKey: 'doctor.gh_present.unrecognised', params: { output: firstLine(r.stdout) } };
  }
  return { id, status: 'ok', messageKey: 'doctor.gh_present.ok', params: { version: match[1] } };
}

// gh-present says a gh is there; `gh auth status` says what gh holds for the
// host the vault uses (the host of its origin, github.com while there is no
// origin), which is all propose uses it for. A gh with no login used to read
// `ok` here and then end the first propose with exit 3. The question is about
// that one host (src/gh.mjs says why), and the answer is reported as what it
// was: exit 0 is `ok`; a non-zero exit is `fail`, in gh's own sentence, with
// the command that starts a login for the host; a run that did not finish (a
// timeout, a gh that cannot be started) is `warn`, since the login was not
// found wanting, only not verified. A gh that exits 0 is trusted: that it is
// a real gh is gh-present's question (it reads the shape of `gh --version`),
// and this one is not asked twice. With no gh at all the check is skipped
// (`ok`, saying so), because gh-present already reports that absence and a
// second finding for one cause would count it twice.
function ghAuth(ctx) {
  const id = 'gh-auth';
  const skipped = { id, status: 'ok', messageKey: 'doctor.gh_auth.skipped', params: {} };
  const bin = findExecutable('gh', pathDirs(ctx.env, ctx.platform), lookup(ctx));
  if (!bin) return skipped;
  // With no vault there is no origin to read: the question is about the host a
  // first `gh repo create` would use.
  const host = ctx.hasVault ? hostOfRemote((args) => git(ctx, args), 'origin') : DEFAULT_HOST;
  const verdict = authVerdict(probe(ctx, bin, authArgs(host), undefined, undefined, ctx.ghTimeoutMs));
  if (verdict.state === 'logged_in') return { id, status: 'ok', messageKey: 'doctor.gh_auth.ok', params: { host } };
  // 'absent' here means the file found on PATH could not be started (a
  // script whose interpreter is gone): not verified, like any other.
  if (verdict.state === 'absent' || verdict.state === 'unverified') {
    return { id, status: 'warn', messageKey: 'doctor.gh_auth.unverified', params: { host, error: verdict.error ?? 'ENOENT' } };
  }
  return { id, status: 'fail', messageKey: 'doctor.gh_auth.problem', params: { host, status: verdict.status, detail: verdict.detail, command: loginCommand('gh', host) } };
}

// The machine's path_extra comes first, because that is what it is for:
// the directories a scheduled run adds to PATH so it finds what a login
// shell would. A value with a slash in it is a path, resolved from the
// vault, never from wherever doctor was started.
export function resolveClaude(bin, extra, env, root, platform = process.platform) {
  const expanded = expandHome(bin, env);
  if (expanded.includes('/') || (isWindows(platform) && (expanded.includes('\\') || isDrivePath(expanded)))) {
    const candidate = resolve(root, expanded);
    return isExecutableFile(candidate) ? candidate : null;
  }
  return findExecutable(expanded, [...extra.map((dir) => expandHome(String(dir), env)), ...pathDirs(env, platform)], { platform, env });
}

// True when the file, or the directory holding it, can be written by
// anyone but its owner: then what it names is not the person's choice
// alone. On Windows, when its ACL opens it to anyone else, or cannot be
// read (src/platform.mjs): what cannot be shown private is not trusted.
function writableByOthers(path, ctx) {
  if (isWindows(ctx.platform)) return ctx.acl(path, { env: ctx.env }).state !== 'private';
  try {
    return (statSync(path).mode & 0o022) !== 0;
  } catch {
    return true;
  }
}

function claudePresent(ctx) {
  const id = 'claude-present';
  const file = ctx.machineFile;
  const read = ctx.machine();
  const machine = read.ok && read.value !== null && typeof read.value === 'object' ? read.value : null;
  const bin = machine?.claude_bin;
  if (typeof bin !== 'string' || bin === '') {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.unknown', params: { file } };
  }
  // This check EXECUTES the file machine.json names. It never does so for
  // a machine.json the kit itself would refuse, or one another local user
  // could have written: that would be running a path someone else chose.
  if (validateMachine(machine).length > 0) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.machine_invalid', params: { file } };
  }
  if (writableByOthers(file, ctx) || writableByOthers(ctx.stateDir, ctx)) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.machine_writable', params: { file } };
  }
  const extra = Array.isArray(machine.path_extra) ? machine.path_extra : [];
  const resolved = resolveClaude(bin, extra, ctx.env, ctx.root, ctx.platform);
  if (!resolved) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.not_found', params: { bin } };
  }
  return claudeAnswersVersion(ctx, id, resolved);
}

// Resolving is not running: a package manager can leave a stub where
// the binary should be, executable and on PATH, that does nothing but
// fail. Asking it for its version is the proof it runs, and the answer
// must be shaped like the Claude CLI's own version line: any program
// prints a version, and `git` or `node` named as claude_bin is not claude.
// The same reading whether the file was named by machine.json or found on PATH.
function claudeAnswersVersion(ctx, id, resolved) {
  // A batch launcher cannot be started without a shell (src/platform.mjs):
  // asked, it would fail, and read as a broken install it is not.
  if (!startsWithoutShell(resolved, ctx.platform)) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.batch', params: { bin: resolved } };
  }
  const r = probe(ctx, resolved, ['--version']);
  if (r.status !== 0) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.failed', params: { bin: resolved, status: r.status } };
  }
  const match = /^(\d+\.\d+\.\d+\S*) \(Claude Code\)$/.exec(firstLine(r.stdout));
  if (!match) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.unrecognised', params: { bin: resolved, output: firstLine(r.stdout) } };
  }
  return { id, status: 'ok', messageKey: 'doctor.claude_present.ok', params: { bin: resolved, version: match[1] } };
}

// The claude `init` would record in a new vault's machine.json (src/init/
// answers.mjs, resolveClaudeBin): the program called claude, found on PATH.
// With no vault there is no machine.json to name another, so this is the one
// `doctor` outside a vault asks about, with the readings claude-present makes.
const DEFAULT_CLAUDE_BIN = 'claude';

function claudePresentOnMachine(ctx) {
  const id = 'claude-present';
  const resolved = resolveClaude(DEFAULT_CLAUDE_BIN, [], ctx.env, ctx.root, ctx.platform);
  if (!resolved) {
    return { id, status: 'warn', messageKey: 'doctor.claude_present.not_on_path', params: {} };
  }
  return claudeAnswersVersion(ctx, id, resolved);
}

// Without the quiet flag on purpose: `check-ignore -q` answers only by
// its status, which is exactly the probe-that-prints-nothing this file
// refuses to trust. Asked with `-v`, git prints back the file and the
// line that ignore the path, and that is the proof (`-z`, which git
// accepts only with `--stdin`, keeps a file name with a colon in it
// parseable); `--no-index` asks the ignore rules alone, whatever the
// index happens to hold.
//
// Where the rule lives matters as much as whether it exists. Only a
// .gitignore inside the vault travels with it; `.git/info/exclude` and a
// global excludes file protect this clone alone, and a second clone or a
// CI checkout meets the false refusal the warning describes.
function gitignoreNodeModules(ctx) {
  const id = 'gitignore-node-modules';
  const pattern = NODE_MODULES_PATTERN;
  const r = git(ctx, ['check-ignore', '-v', '-z', '--stdin', '--no-index'], `${pattern}\0`);
  if (r.status === 1) {
    return { id, status: 'warn', messageKey: 'doctor.gitignore_node_modules.not_ignored', params: { pattern } };
  }
  // source NUL line NUL rule NUL path NUL
  const [source, , , path] = r.stdout.split('\0');
  if (r.status !== 0 || path !== pattern || !source) {
    return { id, status: 'warn', messageKey: 'doctor.gitignore_node_modules.unknown', params: { pattern, status: r.status } };
  }
  const where = relative(ctx.realRoot(), resolve(ctx.realRoot(), source));
  if (where.startsWith(`..${sep}`) || basename(where) !== '.gitignore') {
    return { id, status: 'warn', messageKey: 'doctor.gitignore_node_modules.local_only', params: { pattern, source } };
  }
  // Ignoring never untracks: files under node_modules/ that were already
  // committed are still read by the secrets rule, rule or no rule.
  const tracked = git(ctx, ['--literal-pathspecs', 'ls-files', '-z', '--', 'node_modules']);
  if (tracked.status !== 0) {
    return { id, status: 'warn', messageKey: 'doctor.gitignore_node_modules.unknown', params: { pattern, status: tracked.status } };
  }
  const count = tracked.stdout.split('\0').filter((name) => name !== '').length;
  if (count > 0) {
    return { id, status: 'warn', messageKey: 'doctor.gitignore_node_modules.tracked', params: { pattern, count } };
  }
  return { id, status: 'ok', messageKey: 'doctor.gitignore_node_modules.ok', params: { pattern, source } };
}

// --- the scheduled curator's checks (phase 2) --------------------------------
//
// Each one answers a question an unattended round would otherwise answer
// by dying, or worse, by exiting 0 having done nothing (docs/incidents.md,
// 13/09/2026 and 21/08/2026). Each names the command that fixes what it
// finds. With curate.enabled false they have nothing to prove and say so;
// with a configuration doctor cannot read (config-valid says why) they
// cannot ask, and warn.

export const WATERMARK_BEHIND_WARN_DAYS = 3;
// A round that exits 0 in less than this, with no model turn, is dead: the
// 21/08/2026 round died on an expired token in six seconds and its service
// read green.
export const DEAD_ROUND_MS = 20000;
// Exits that say "not now" rather than "broken": degraded (3), network or
// model unavailable (69, but not an expired login), postponed (75).
const SOFT_EXITS = Object.freeze([EXIT.DEGRADED, EXIT.UNAVAILABLE, EXIT.TEMPFAIL]);
// A round that ended before the model, legitimately fast.
const NO_MODEL_REASONS = Object.freeze(['up_to_date', 'nothing_to_curate']);
const DEFAULT_TRANSCRIPTS_DIR = '~/.claude/projects';
const INCLUDE_PROJECTS_KEY = 'sources.transcripts.include_projects';
// Where the documentation of that key is, and the section that explains it.
const INCLUDE_PROJECTS_DOC = 'docs/scheduling.md';
const TEAM_AUTHORIZATION_KEY = 'sources.calendar.team_authorization';
// The calendar setting team_authorization replaced (ruling R-A5); no round
// reads it any more.
const CONSENT_FLAG = 'team_calendars_consent_noted';
const CURATE_COMMAND = 'brain-kit curate';
const SCHEDULE_INSTALL_COMMAND = 'brain-kit schedule install';
const SCHEDULE_UNINSTALL_COMMAND = 'brain-kit schedule uninstall';
const SET_CLAUDE_COMMAND = 'brain-kit machine set claude_bin <path>';
const SET_TRANSCRIPTS_COMMAND = 'brain-kit machine set transcripts_dir <dir>';
const SET_NOTIFY_COMMAND = 'brain-kit machine set notify_command \'["<program>", "<argument>"]\'';
const UPDATE_CLAUDE_COMMAND = 'claude update';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// DD/MM/YYYY HH:MM on the machine's clock, for a person; '-' when the
// value is not an instant. `schedule status` shows last-run's times the
// same way.
export function shownInstant(iso) {
  const at = typeof iso === 'string' ? new Date(iso) : null;
  if (at === null || Number.isNaN(at.getTime())) return '-';
  return `${pad2(at.getDate())}/${pad2(at.getMonth() + 1)}/${at.getFullYear()} ${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

function shownDay(day) {
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

// { config } | { disabled: true, config } | { result } when the
// configuration cannot be read.
function curateInputs(ctx, id) {
  const read = ctx.config();
  if (!read.ok || !isObject(read.value)) {
    return { result: { id, status: 'warn', messageKey: 'doctor.curate.config_unknown', params: { file: ctx.configFile } } };
  }
  const config = read.value;
  if (config.curate?.enabled === false) return { disabled: true, config };
  return { config };
}

function curateDisabled(ctx, id) {
  return { id, status: 'ok', messageKey: 'doctor.curate.disabled', params: { file: ctx.configFile } };
}

function machineObject(ctx) {
  const read = ctx.machine();
  return read.ok && isObject(read.value) ? read.value : null;
}

// The claude this machine's rounds would run, when doctor may run it:
// the same refusals as claude-present (never a path from a machine file
// the kit would refuse, or one another user could have written), then the
// same resolution the schedule and the round use.
function claudeToRun(ctx, id) {
  const file = ctx.machineFile;
  const machine = machineObject(ctx);
  const bin = machine?.claude_bin;
  if (typeof bin !== 'string' || bin === '') {
    return { result: { id, status: 'warn', messageKey: 'doctor.claude_present.unknown', params: { file } } };
  }
  if (validateMachine(machine).length > 0) {
    return { result: { id, status: 'warn', messageKey: 'doctor.claude_present.machine_invalid', params: { file } } };
  }
  if (writableByOthers(file, ctx) || writableByOthers(ctx.stateDir, ctx)) {
    return { result: { id, status: 'warn', messageKey: 'doctor.claude_present.machine_writable', params: { file } } };
  }
  const extra = Array.isArray(machine.path_extra) ? machine.path_extra : [];
  const resolved = resolveClaude(bin, extra, ctx.env, ctx.root, ctx.platform);
  if (!resolved) {
    return { result: { id, status: 'fail', messageKey: 'doctor.claude_real.not_found', params: { bin, command: SET_CLAUDE_COMMAND } } };
  }
  return { bin: resolved };
}

// docs/incidents.md, 14/09/2026: a reinstall left a launcher of about 500
// bytes where the CLI should be, and --version printed error text. The
// round's own guard (src/guards/cli.mjs) is what is asked here, so doctor
// and the round cannot disagree on what a real CLI is.
function claudeReal(ctx) {
  const id = 'claude-real';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const target = claudeToRun(ctx, id);
  if (target.result) return target.result;
  return claudeIsRealCli(ctx, id, target.bin);
}

// The round's own guard (src/guards/cli.mjs) asked about the file at `bin`,
// whichever way it was named.
function claudeIsRealCli(ctx, id, bin) {
  const cli = checkCli(bin, { env: { ...withoutLocalGitVars(ctx.env, ctx.localGitVars()), LC_ALL: 'C' }, timeoutMs: PROBE_TIMEOUT_MS, platform: ctx.platform });
  if (cli.problem === 'missing') {
    return { id, status: 'fail', messageKey: 'doctor.claude_real.not_found', params: { bin, command: SET_CLAUDE_COMMAND } };
  }
  if (cli.problem === 'batch') {
    return { id, status: 'fail', messageKey: 'doctor.claude_real.batch', params: { bin, command: SET_CLAUDE_COMMAND } };
  }
  if (cli.problem === 'stub') {
    return { id, status: 'fail', messageKey: 'doctor.claude_real.stub', params: { bin, bytes: cli.params.bytes } };
  }
  if (!cli.ok) {
    return { id, status: 'fail', messageKey: 'doctor.claude_real.version', params: { bin, output: cli.params.output } };
  }
  return { id, status: 'ok', messageKey: 'doctor.claude_real.ok', params: { bin, version: cli.version } };
}

// Outside a vault, whether the claude on PATH is the real CLI. No claude at
// all is claude-present's finding, and is not counted twice (the way gh-auth
// leaves the absence of gh to gh-present).
function claudeRealOnMachine(ctx) {
  const id = 'claude-real';
  const bin = resolveClaude(DEFAULT_CLAUDE_BIN, [], ctx.env, ctx.root, ctx.platform);
  if (!bin) return { id, status: 'ok', messageKey: 'doctor.claude_real.skipped', params: {} };
  return claudeIsRealCli(ctx, id, bin);
}

// Every option buildArgv can put on a round's command line, in either
// launch mode, derived from buildArgv itself so this list cannot fall
// behind it: since phase 3 that includes --disable-slash-commands and
// --tools, which pin the round's built-in tools and keep every skill out,
// and connector mode's --settings, which switches the person's hooks off.
// A value is not an option: the empty string or `user` after
// --setting-sources, the JSON after --settings and the tool list after
// --tools are left out by the filter.
export function roundFlags() {
  const flags = ['isolated', 'connectors'].flatMap((mode) => buildArgv({ mode, model: 'm', maxTurns: 1, budgetUsd: 1, allowed: ['Read(./**)'], disallowed: ['WebFetch'] }))
    .filter((arg) => /^--?[A-Za-z]/.test(arg));
  return [...new Set(flags)];
}

// Flags a round passes that the CLI's own --help does not list, measured
// to work anyway: Claude Code 2.1.281 hides --max-turns from its help, and
// every spike run of 24/09/2026 used it. `--version` cannot stand in as a
// probe: the CLI prints its version and exits 0 whatever other flag it is
// given, an unknown one included.
export const HIDDEN_FLAGS = Object.freeze(['--max-turns']);

function listsFlag(help, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[\\s,\\[(])${escaped}(?=$|[\\s,=<\\[\\])])`, 'm').test(help);
}

// The isolation of a round is a set of flags (src/harness/claude-code.mjs);
// a CLI that does not know one of them either refuses the whole command
// line or, worse, a later version drops a flag and the round runs with the
// person's own settings. The installed CLI's own --help is asked for every
// flag the round uses.
function claudeIsolationFlags(ctx) {
  const id = 'claude-isolation-flags';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const target = claudeToRun(ctx, id);
  if (target.result) return target.result;
  const bin = target.bin;
  const r = probe(ctx, bin, ['--help']);
  if (r.status !== 0) {
    return { id, status: 'fail', messageKey: 'doctor.claude_isolation_flags.failed', params: { bin, status: r.status } };
  }
  const flags = roundFlags().filter((flag) => !HIDDEN_FLAGS.includes(flag));
  const missing = flags.filter((flag) => !listsFlag(r.stdout, flag));
  if (missing.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.claude_isolation_flags.missing', params: { bin, missing, command: UPDATE_CLAUDE_COMMAND } };
  }
  return { id, status: 'ok', messageKey: 'doctor.claude_isolation_flags.ok', params: { bin, count: flags.length, hidden: HIDDEN_FLAGS } };
}

// The transcripts source reads only the projects the configuration lists
// (src/sources/transcripts-claude-code.mjs), or, with "all", every project
// directory under the transcripts root that exclude_path_patterns leaves: an
// empty list, one naming directories that are not there, or "all" over a
// folder that holds none makes every round refuse or read less than the
// person thinks. A listed project that cannot be read makes the round exit
// 4; one that is missing is a warning in the round, and here. "all" is
// counted as the source resolves it (allProjects), now: the next round
// resolves it again, so the count is today's.
//
// The list is read as THIS machine reads it (resolveIncludeProjects): the
// entry {vault} is the project Claude Code names for this vault's folder
// here, so one configuration is right on every clone and machine. The check
// must never send a person to the shared configuration to correct a name that
// only differs by machine: the project the entry stands for is never listed
// among the names to fix, and where it is missing and nothing may wait for it
// the place to look is the folder Claude Code keeps its projects in
// (machine.json). A name written out has no such answer (it may be another
// machine's project, and there is no way to know), so its messages keep their
// diagnosis and add the way out (useVaultEntry).
//
// One missing project is not a fault: the vault's own (the one `init` lists
// for a new vault). Claude Code makes a project's folder when a session first
// runs there, so until a session has run in the vault the folder is not
// there, and the check says so and is `ok` (a round has nothing to read until
// then). Nothing else is excused: a missing name that is not the vault's own
// is a typo as far as anyone can tell and fails or warns as ever, and so does
// a projects folder that was named on purpose (machine.json's
// transcripts_dir) or moved (CLAUDE_CONFIG_DIR) and is not there. Only when
// the default folder itself is absent, which on a machine where Claude Code
// never ran a session it is, and the vault's own project is all that is
// listed, is that absence excused too.
function includeProjects(ctx) {
  const id = 'include-projects';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const { config } = inputs;
  const file = ctx.configFile;
  const key = INCLUDE_PROJECTS_KEY;
  const sources = [...(config.curate?.sources?.required ?? []), ...(config.curate?.sources?.best_effort ?? [])];
  if (!sources.includes('transcripts')) {
    return { id, status: 'ok', messageKey: 'doctor.include_projects.not_used', params: { file } };
  }
  const listed = config.sources?.transcripts?.include_projects;
  const all = listed === ALL_PROJECTS;
  // The list as this machine reads it: {vault} is the project of this vault's folder here.
  let projects = resolveIncludeProjects(listed, ctx.root).filter((p) => typeof p === 'string' && p !== '');
  const configured = machineObject(ctx)?.transcripts_dir;
  const named = typeof configured === 'string' && configured !== '';
  const root = expandHome(named ? configured : DEFAULT_TRANSCRIPTS_DIR, ctx.env);
  const own = vaultsOwnProject(ctx);
  // The entry is listed: it stands for `own`, or for nothing when this vault's
  // project cannot be named from its path.
  const entry = Array.isArray(listed) && listed.includes(VAULT_PROJECT);
  const unnamed = entry && own === null;
  // The one listed project that may have no folder yet, from the function the
  // round reads too: null when Claude Code keeps its projects elsewhere.
  const waitable = waitingProjectName({ vaultRoot: ctx.root, machine: machineObject(ctx), env: ctx.env });
  if (!all && projects.length === 0) {
    // No project to name for this vault: the entry is no way out, and the list says it.
    if (own === null) {
      return { id, status: 'fail', messageKey: 'doctor.include_projects.vault_unnamed', params: { file, key, root, token: VAULT_PROJECT, dir: ctx.root, doc: INCLUDE_PROJECTS_DOC } };
    }
    return { id, status: 'fail', messageKey: 'doctor.include_projects.empty', params: { file, key, root, token: VAULT_PROJECT, project: own, doc: INCLUDE_PROJECTS_DOC } };
  }
  const waitingOnly = !all && waitable !== null && projects.every((project) => project === waitable);
  if (!isDirectory(root)) {
    // Nothing has ever run under the default folder, and the only project
    // listed is the one that is waiting for its first session.
    if (waitingOnly && !named && !somethingAt(root)) {
      return { id, status: 'ok', messageKey: 'doctor.include_projects.no_sessions_yet', params: { projects, root } };
    }
    // The default folder is not there and a name is written out: on a machine
    // where Claude Code never ran, that name may be another machine's project,
    // and the usual advice does not help. The message is today's, with the way
    // out after its command.
    const command = !named && projects.some((project) => project !== own)
      ? { messageKey: 'doctor.include_projects.command_with_way_out', params: { command: SET_TRANSCRIPTS_COMMAND, hint: useVaultEntry() } }
      : SET_TRANSCRIPTS_COMMAND;
    return { id, status: 'fail', messageKey: 'doctor.include_projects.root_missing', params: { root, command } };
  }
  let names;
  try {
    names = new Set(readdirSync(root));
  } catch (error) {
    return { id, status: 'fail', messageKey: 'doctor.include_projects.root_unreadable', params: { root, error: error.code ?? error.message } };
  }
  if (all) {
    projects = allProjects(root, [...names], exclusionPatterns(config));
    if (projects.length === 0) {
      return { id, status: 'fail', messageKey: 'doctor.include_projects.all_empty', params: { key, file, root, token: VAULT_PROJECT } };
    }
  }
  const missing = [];
  const unreadable = [];
  for (const project of projects) {
    const dir = join(root, project);
    // The round's own reading of the name (ruling R-A7): a link it cannot
    // follow is unread, as a directory it cannot list is.
    const kind = names.has(project) ? projectEntryKind(dir) : 'gone';
    if (kind === 'unreachable') {
      unreadable.push(project);
      continue;
    }
    if (kind !== 'directory') {
      missing.push(project);
      continue;
    }
    try {
      readdirSync(dir);
    } catch {
      unreadable.push(project);
    }
  }
  if (unreadable.length > 0) {
    return { id, status: 'fail', messageKey: 'doctor.include_projects.unreadable', params: { projects: unreadable, root } };
  }
  // The vault's own project, absent, waits for its first session; it is not
  // lost. Only a name that is not it is.
  const waiting = missing.filter((project) => project === waitable && !all);
  const lost = missing.filter((project) => !waiting.includes(project));
  const found = projects.length - missing.length;
  // The project the entry stands for, missing where nothing may wait for it
  // (Claude Code keeps its projects somewhere this kit was not told about), is
  // not a name in the file to correct: it is told apart, and said with where to look.
  const ownLost = entry && own !== null && lost.includes(own);
  const fixable = ownLost ? lost.filter((project) => project !== own) : lost;
  const shown = entry && own !== null ? missing.filter((project) => project !== own) : missing;
  if (fixable.length > 0 && found === 0) {
    return { id, status: 'fail', messageKey: 'doctor.include_projects.all_missing', params: { projects: shown, root, file, key, doc: INCLUDE_PROJECTS_DOC, hint: useVaultEntry() } };
  }
  if (fixable.length > 0) {
    return { id, status: 'warn', messageKey: 'doctor.include_projects.some_missing', params: { projects: fixable, root, file, key, hint: useVaultEntry() } };
  }
  if (ownLost) {
    return { id, status: found === 0 ? 'fail' : 'warn', messageKey: 'doctor.include_projects.own_missing', params: { project: own, root, token: VAULT_PROJECT, command: SET_TRANSCRIPTS_COMMAND } };
  }
  if (unnamed) {
    return { id, status: 'warn', messageKey: 'doctor.include_projects.some_unnamed', params: { key, file, token: VAULT_PROJECT, dir: ctx.root } };
  }
  if (waiting.length > 0 && found === 0) {
    return { id, status: 'ok', messageKey: 'doctor.include_projects.no_sessions_yet', params: { projects: waiting, root } };
  }
  if (waiting.length > 0) {
    return { id, status: 'ok', messageKey: 'doctor.include_projects.some_waiting', params: { count: found, projects: waiting, root } };
  }
  if (all) return { id, status: 'ok', messageKey: 'doctor.include_projects.all', params: { count: projects.length, root } };
  return { id, status: 'ok', messageKey: 'doctor.include_projects.ok', params: { count: projects.length, root } };
}

// The name Claude Code gives the vault's own project on this machine, or null
// when it cannot be told (the vault's real path is unreadable, or too long to
// be named as the path spells it).
function vaultsOwnProject(ctx) {
  return vaultProjectName(ctx.root);
}

// The sentence that says how one configuration serves every machine, added to
// the messages about a name that is not there: a name written out may be the
// project of the vault on another machine, and the entry {vault} is right on
// both (src/sources/transcripts-claude-code.mjs, VAULT_PROJECT).
function useVaultEntry() {
  return { messageKey: 'sources.transcripts.use_vault_token', params: { token: VAULT_PROJECT } };
}

// True when anything at all is at `path`, a link that leads nowhere included.
function somethingAt(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

// Per source: the last day a round swept, and how far behind yesterday it
// is. Rounds catch up oldest first, a few days at a time, so a mark more
// than WATERMARK_BEHIND_WARN_DAYS behind says rounds are not closing days.
function watermarkCheck(ctx) {
  const id = 'watermark';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const { config } = inputs;
  const timezone = config.vault?.timezone;
  let yesterday;
  try {
    yesterday = addDays(localDay(ctx.now, timezone), -1);
  } catch {
    return { id, status: 'warn', messageKey: 'doctor.watermark.bad_timezone', params: { timezone: String(timezone), file: ctx.configFile } };
  }
  let mark;
  try {
    mark = readWatermark(ctx.stateDir);
  } catch (error) {
    if (!(error instanceof WatermarkError)) throw error;
    return { id, status: 'fail', messageKey: 'doctor.watermark.unreadable', params: { file: error.file, detail: error.detail } };
  }
  const required = Array.isArray(config.curate?.sources?.required) ? config.curate.sources.required : [];
  const ids = [...new Set([...required, ...Object.keys(mark.sources)])].sort();
  const future = ids.filter((source) => mark.sources[source] !== undefined && mark.sources[source] > yesterday);
  if (future.length > 0) {
    const source = future[0];
    const command = `brain-kit watermark reopen ${source} ${yesterday}`;
    return { id, status: 'fail', messageKey: 'doctor.watermark.future', params: { source, day: shownDay(mark.sources[source]), command } };
  }
  const unset = ids.filter((source) => mark.sources[source] === undefined);
  const marks = ids.filter((source) => mark.sources[source] !== undefined)
    .map((source) => `${source} ${shownDay(mark.sources[source])} (${daysBetween(mark.sources[source], yesterday)})`);
  const behind = ids.filter((source) => mark.sources[source] !== undefined && daysBetween(mark.sources[source], yesterday) > WATERMARK_BEHIND_WARN_DAYS);
  if (behind.length > 0) {
    return { id, status: 'warn', messageKey: 'doctor.watermark.behind', params: { sources: behind, marks, limit: WATERMARK_BEHIND_WARN_DAYS, command: CURATE_COMMAND } };
  }
  if (ids.length === 0 || unset.length > 0) {
    return { id, status: 'warn', messageKey: 'doctor.watermark.unset', params: { sources: unset.length > 0 ? unset : ['-'], command: CURATE_COMMAND } };
  }
  return { id, status: 'ok', messageKey: 'doctor.watermark.ok', params: { marks } };
}

// The last round, as last-run.json records it (src/commands/curate.mjs,
// step 18). A green round that took seconds and never gave the model a
// turn is dead, whatever its exit code says (docs/incidents.md, 21/08/2026).
function lastRunCheck(ctx) {
  const id = 'last-run';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const file = join(ctx.stateDir, STATE_FILES.LAST_RUN);
  const logs = join(ctx.stateDir, STATE_FILES.LOG_DIR);
  const read = readJsonFile(file);
  if (!read.ok && read.missing) {
    return { id, status: 'warn', messageKey: 'doctor.last_run.none', params: { file, command: CURATE_COMMAND } };
  }
  if (!read.ok) {
    return { id, status: 'fail', messageKey: 'doctor.last_run.unreadable', params: { file, error: read.error } };
  }
  const run = read.value;
  if (!isObject(run) || !Number.isInteger(run.exit)) {
    return { id, status: 'fail', messageKey: 'doctor.last_run.no_exit', params: { file } };
  }
  const at = shownInstant(run.at);
  const exit = run.exit;
  const seconds = Number.isFinite(run.durationMs) ? Math.round(run.durationMs / 1000) : '-';
  const reason = typeof run.reason === 'string' && run.reason !== '' ? run.reason : '-';
  const turns = Number.isInteger(run.numTurns) ? run.numTurns : 0;
  const cost = typeof run.costUsd === 'number' && Number.isFinite(run.costUsd) ? run.costUsd : '-';
  if (exit === EXIT.OK) {
    const modelRound = !NO_MODEL_REASONS.includes(run.reasonCode);
    if (modelRound && Number.isFinite(run.durationMs) && run.durationMs < DEAD_ROUND_MS && turns === 0) {
      return { id, status: 'fail', messageKey: 'doctor.last_run.dead', params: { at, seconds, logs, command: `${CURATE_COMMAND} --keep-stream` } };
    }
    return { id, status: 'ok', messageKey: 'doctor.last_run.ok', params: { at, seconds, turns, cost, reason } };
  }
  // An expired login exits 69 too, but no later window passes it on its
  // own: it fails, and its reason says to log in again.
  if (SOFT_EXITS.includes(exit) && run.reasonCode !== 'auth_expired') {
    return { id, status: 'warn', messageKey: 'doctor.last_run.soft', params: { at, exit, seconds, reason, logs } };
  }
  return { id, status: 'fail', messageKey: 'doctor.last_run.failed', params: { at, exit, seconds, reason, logs } };
}

// `brain-kit schedule status`, asked in process with a translator that
// records what status said instead of saying it: the check answers from
// the same code, never from a second reading of the scheduler.
function scheduleCheck(ctx) {
  const id = 'schedule';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  const said = [];
  const record = (key, params = {}) => {
    said.push({ key, params });
    return key;
  };
  const quiet = { write: () => {} };
  let code;
  try {
    code = runScheduleSync(['status', ctx.root], { stdout: quiet, stderr: quiet }, record, { env: ctx.env, cwd: ctx.root, now: ctx.now, platform: ctx.platform });
  } catch (error) {
    return { id, status: 'warn', messageKey: 'doctor.schedule.unknown', params: { error: error.message } };
  }
  const saidKey = (key) => said.find((entry) => entry.key === key) ?? null;
  const active = saidKey('schedule.status_active');
  const outdated = saidKey('schedule.status_outdated');
  const inactive = saidKey('schedule.status_inactive');
  const installed = active ?? outdated ?? inactive;
  if (inputs.disabled) {
    if (installed === null) return curateDisabled(ctx, id);
    const { name, platform } = installed.params;
    return { id, status: 'warn', messageKey: 'doctor.schedule.disabled_installed', params: { name, platform, file: ctx.configFile, command: SCHEDULE_UNINSTALL_COMMAND } };
  }
  if (active !== null && code === EXIT.OK) {
    const { name, platform } = active.params;
    const times = saidKey('schedule.status_next')?.params.times ?? [];
    return { id, status: 'ok', messageKey: 'doctor.schedule.ok', params: { name, platform, times } };
  }
  if (inactive !== null) {
    const { name, platform, detail } = inactive.params;
    return { id, status: 'fail', messageKey: 'doctor.schedule.inactive', params: { name, platform, detail, command: SCHEDULE_INSTALL_COMMAND } };
  }
  if (outdated !== null) {
    const { name, platform } = outdated.params;
    return { id, status: 'warn', messageKey: 'doctor.schedule.outdated', params: { name, platform, command: SCHEDULE_INSTALL_COMMAND } };
  }
  const elsewhere = saidKey('schedule.found_elsewhere');
  if (elsewhere !== null) {
    const { name, platform, platforms } = elsewhere.params;
    return { id, status: 'warn', messageKey: 'doctor.schedule.elsewhere', params: { name, platform, platforms } };
  }
  const absent = saidKey('schedule.status_not_installed');
  if (absent !== null) {
    const { name, platform } = absent.params;
    return { id, status: 'warn', messageKey: 'doctor.schedule.not_installed', params: { name, platform, command: SCHEDULE_INSTALL_COMMAND } };
  }
  // Status refused before it could look (claude not found, an overnight
  // window, a vault that moved...): its own first complaint, in its own
  // words, which already name what to change.
  const first = said[0];
  if (first !== undefined) return { id, status: 'fail', messageKey: first.key, params: first.params };
  return { id, status: 'fail', messageKey: 'doctor.schedule.unknown', params: { error: String(code) } };
}

// Where a failed round is announced. Without a notify command a failure
// is only in the log and last-run.json, which nobody reads until the
// vault has gone quiet for days (docs/incidents.md, 13/09/2026). The
// command is found, never run: running it would send a notification.
function notifyCheck(ctx) {
  const id = 'notify';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const machine = machineObject(ctx);
  const logs = join(ctx.stateDir, STATE_FILES.LOG_DIR);
  const argv = machine?.notify_command;
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string' || argv[0] === '') {
    return { id, status: 'warn', messageKey: 'doctor.notify.unset', params: { logs, command: SET_NOTIFY_COMMAND } };
  }
  const program = argv[0];
  const extra = Array.isArray(machine.path_extra) ? machine.path_extra : [];
  const resolved = resolveClaude(program, extra, ctx.env, ctx.root, ctx.platform);
  if (!resolved) {
    return { id, status: 'warn', messageKey: 'doctor.notify.not_found', params: { program, logs, command: SET_NOTIFY_COMMAND } };
  }
  return { id, status: 'ok', messageKey: 'doctor.notify.ok', params: { program: resolved } };
}

// --- 02/10/2026: what the curator records -------------------------------------

// What the curator records about personal and sensitive subjects is the
// vault's privacy.sensitive and privacy.never_topics (src/privacy-policy.mjs;
// docs/incidents.md, 02/10/2026). ok names the policy in effect, in one line,
// whatever the levels: a limit the person set is a choice, not a problem. A
// value the setting cannot use fails, one line each, in the report's
// language, naming the values it takes: the schema refuses it too
// (config-valid), but in a diagnostic of its own. And a vault's own prompt
// that the setting does not reach as it should warns, one line each, naming
// the file and the fix (src/commands/prompt.mjs, overlayPrivacyFindings): a
// curate prompt holding the rule's marker without {{privacy_policy}} (a copy of
// the template of before the setting, whose privacy rule is fixed text), one
// holding the placeholder and still that old sentence, one holding no privacy
// rule of the kit at all, and a briefing prompt without the placeholder (fix
// round 1). An overlay is the person's file: update never rewrites it, so the
// fix is to put the pack's paragraphs in it, or to delete it. A curate.prompt
// outside the vault is never read here: the round refuses to run it.
function privacyPolicy(ctx) {
  const id = 'privacy-policy';
  const read = ctx.config();
  if (!read.ok || !isObject(read.value)) {
    return { id, status: 'warn', messageKey: 'doctor.curate.config_unknown', params: { file: ctx.configFile } };
  }
  const config = read.value;
  const problems = privacyProblems(config);
  if (problems.length > 0) return problems.map((problem) => privacyProblemResult(id, problem));
  const outside = promptOutsideVault(ctx.root, config);
  if (outside !== null) {
    return { id, status: 'warn', messageKey: 'doctor.privacy_policy.prompt_outside', params: { path: outside, file: ctx.configFile } };
  }
  const findings = overlayPrivacyFindings(ctx.root, config);
  if (findings.length > 0) return findings.map((finding) => ({ id, status: 'warn', ...overlayPrivacyMessage(finding, config) }));
  return { id, status: 'ok', messageKey: 'doctor.privacy_policy.ok', params: { policy: privacyLineMessage(config) } };
}

// One value privacyProblems names, as a failure in the report's language:
// the key, the value as written, and what the key takes.
function privacyProblemResult(id, problem) {
  const file = CONFIG_FILENAME;
  const { setting } = problem;
  switch (problem.kind) {
    case 'level': return { id, status: 'fail', messageKey: 'doctor.privacy_policy.bad_level', params: { setting, file, value: JSON.stringify(problem.value), levels: [...PRIVACY_LEVELS] } };
    case 'audience': return { id, status: 'fail', messageKey: 'doctor.privacy_policy.bad_audience', params: { setting, file, audiences: [...PRIVACY_AUDIENCES], levels: [...PRIVACY_LEVELS] } };
    case 'sensitive': return { id, status: 'fail', messageKey: 'doctor.privacy_policy.bad_sensitive', params: { setting, file, audiences: [...PRIVACY_AUDIENCES], levels: [...PRIVACY_LEVELS] } };
    default: return { id, status: 'fail', messageKey: 'doctor.privacy_policy.bad_topics', params: { setting, file } };
  }
}

// --- phase 3: privacy keywords, what a round reaches, connectors --------------

// docs/incidents.md, "Undated: a colleague's medical appointment was in the
// calendar window": lint refuses a line a change adds when it holds one of
// privacy.third_party_keywords (src/rules/privacy-keywords.mjs). Until
// 02/10/2026 each language pack shipped eight health words there, and a
// vault without them was warned about (review M5 of task 6, 25/09/2026).
// Since then the packs ship none: the curator records everything by default
// (privacy.sensitive, the check privacy-policy), and a list that refused a
// line naming someone's health would fight that default. So the list is a
// backstop a person turns on, and none listed is ok, said as such; a list
// set is ok too, with how many phrases lint refuses. One list is not a
// choice (fix round 1, M1): the very list a pack shipped, which init and adopt
// wrote into every vault they made until then. While it is there and any
// audience is at save, a round told to record a health subject normally
// cannot propose the line, so it warns, naming the phrases; a list the person
// changed in any way is theirs, and says nothing.
function privacyKeywords(ctx) {
  const id = 'privacy-keywords';
  const read = ctx.config();
  if (!read.ok || !isObject(read.value)) {
    return { id, status: 'warn', messageKey: 'doctor.curate.config_unknown', params: { file: ctx.configFile } };
  }
  const setting = 'privacy.third_party_keywords';
  const count = keywordMatchers(read.value).length;
  if (count === 0) return { id, status: 'ok', messageKey: 'doctor.privacy_keywords.off', params: { setting } };
  const shipped = legacyPackList(read.value);
  if (shipped !== null && Object.values(privacyLevels(read.value)).includes('save')) {
    const phrases = LEGACY_PACK_KEYWORDS[shipped].map((phrase) => JSON.stringify(phrase));
    return { id, status: 'warn', messageKey: 'doctor.privacy_keywords.legacy', params: { setting, file: CONFIG_FILENAME, count: phrases.length, phrases } };
  }
  return { id, status: 'ok', messageKey: 'doctor.privacy_keywords.ok', params: { count, setting } };
}

// What a round may reach beyond the vault and the transcripts its plan
// lists (phase 3, task 1: every round's reads are scoped to those, measured
// on 24/09/2026 with Claude Code 2.1.281). Two things widen it, each
// possibly on purpose and each worth a line, never a failure: a rule the
// vault's own curate.allowed_tools_extra adds that reads or writes outside
// the vault, or that runs a command (any command can read any file your
// user can); and, in connector mode, a read rule of the person's Claude
// Code user settings, which the round records instead of mirroring it as a
// deny (src/curate/user-rules.mjs: a mirrored bare Read would deny the
// round's own reads), while a user allow rule stays active in that mode.
const PATH_RULE_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'Edit', 'Write']);
const GLOB_CHARACTERS = Object.freeze(['*', '?', '[', '{']);

// A path as written and, when it exists, with every link followed: a scope
// inside either spelling of the vault is inside it.
// On Windows both in the POSIX form a rule's path is read in
// (src/curate/user-rules.mjs, pathSpace).
function spellingsOf(path, P = pathSpace()) {
  const written = P.resolve(P.of(path));
  try {
    const real = P.real(written);
    return real === written ? [written] : [written, real];
  } catch {
    return [written];
  }
}

// Whether a path rule's scope, given to the CLI on its command line, stays
// inside the vault. `//x` is /x, `~/x` is under the home directory, and
// `./x` or `x` is under the round's working directory, the vault root. A
// scope with a single leading slash is anchored somewhere the kit has not
// measured for a rule on the command line, and a `..` segment or `{`
// alternatives could climb out of the literal prefix (the text before the
// first glob character), so none of those is shown to stay inside. A prefix
// that stops inside a name (`brain*`) reaches every name starting with it.
function staysInVault(scope, vaults, homes, P = pathSpace()) {
  const sep = P.sep;
  let bases = vaults;
  let rest = scope;
  if (scope.startsWith('//')) {
    bases = [sep];
    rest = scope.slice(2);
  } else if (scope === '~' || scope.startsWith('~/')) {
    bases = homes;
    rest = scope.slice(2);
  } else if (scope.startsWith('/')) {
    return false;
  }
  if (/(^|\/)\.\.(\/|$)/.test(rest) || rest.includes('{')) return false;
  let end = rest.length;
  for (const ch of GLOB_CHARACTERS) {
    const at = rest.indexOf(ch);
    if (at !== -1 && at < end) end = at;
  }
  const literal = rest.slice(0, end);
  const partial = end < rest.length && literal !== '' && !literal.endsWith('/');
  return bases.some((base) => {
    const path = P.resolve(base, literal);
    return vaults.some((vault) => (path === vault && !partial) || path.startsWith(vault + sep));
  });
}

function reachesBeyondVault(rule, vaults, homes, P) {
  const m = /^([A-Za-z]+)(?:\((.*)\))?$/s.exec(rule);
  if (m === null) return false;
  if (m[1] === 'Bash') return true;
  // A path tool with no scope at all is config-valid's failure, not this.
  if (!PATH_RULE_TOOLS.includes(m[1]) || m[2] === undefined) return false;
  return !staysInVault(m[2].trim(), vaults, homes, P);
}

function roundScope(ctx) {
  const id = 'round-scope';
  const plan = ctx.connectors();
  if (plan.unknown) return { id, status: 'warn', messageKey: 'doctor.curate.config_unknown', params: { file: ctx.configFile } };
  if (plan.disabled) return curateDisabled(ctx, id);
  const P = pathSpace(ctx.platform);
  const vaults = spellingsOf(ctx.root, P);
  const homes = spellingsOf(ctx.env.HOME || homedir(), P);
  const extra = plan.config.curate?.allowed_tools_extra;
  const rules = (Array.isArray(extra) ? extra : []).filter((arg) => typeof arg === 'string').flatMap((arg) => rulesIn(arg));
  const beyond = rules.filter((rule) => reachesBeyondVault(rule, vaults, homes, P));
  const results = [];
  if (beyond.length > 0) {
    results.push({ id, status: 'warn', messageKey: 'doctor.round_scope.extra', params: { setting: 'curate.allowed_tools_extra', file: CONFIG_FILENAME, rules: beyond } });
  }
  const widened = plan.choice?.mode === 'connectors' ? plan.choice.userRules.widenedReads : [];
  if (widened.length > 0) {
    results.push({ id, status: 'warn', messageKey: 'doctor.round_scope.user_reads', params: { rules: widened, files: userSettingsFiles(ctx.env) } });
  }
  if (results.length > 0) return results;
  return { id, status: 'ok', messageKey: 'doctor.round_scope.ok', params: {} };
}

// The cost cap every round runs under, read the way the round reads it
// (roundBudget, src/commands/curate.mjs): the number curate.budget_usd
// sets, the default when the key is absent, or no cap at all when it is
// null (phase 5a). The three are said apart, so an owner who removed the
// key to lift the cap learns that the default still applies. A value the
// schema refuses (0 among them, by exclusiveMinimum) fails here too, as it
// does config-valid: this check reads the file as it is, and every round
// stops on such a value before it starts.
function costCap(ctx) {
  const id = 'cost-cap';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const setting = 'curate.budget_usd';
  const usd = roundBudget(inputs.config);
  if (usd !== null && !(typeof usd === 'number' && Number.isFinite(usd) && usd > 0)) {
    return { id, status: 'fail', messageKey: 'doctor.cost_cap.unusable', params: { setting, file: CONFIG_FILENAME, value: JSON.stringify(usd) } };
  }
  if (usd === null) return { id, status: 'ok', messageKey: 'doctor.cost_cap.none', params: { setting, file: CONFIG_FILENAME } };
  if (inputs.config.curate?.budget_usd === undefined) return { id, status: 'ok', messageKey: 'doctor.cost_cap.default', params: { usd, setting, file: CONFIG_FILENAME } };
  return { id, status: 'ok', messageKey: 'doctor.cost_cap.set', params: { usd, setting, file: CONFIG_FILENAME } };
}

// The turn limit every round runs under, read the way the round reads it
// (roundTurns): the whole number curate.max_turns sets, the default when the
// key is absent, or none when it is null (phase 5a, ruling R-A3). A value no
// round can run with (0, a fraction, anything the schema refuses) fails.
function turnCap(ctx) {
  const id = 'turn-cap';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const setting = 'curate.max_turns';
  const turns = roundTurns(inputs.config);
  if (turns !== null && !(Number.isInteger(turns) && turns >= 1)) {
    return { id, status: 'fail', messageKey: 'doctor.turn_cap.unusable', params: { setting, file: CONFIG_FILENAME, value: JSON.stringify(turns) } };
  }
  if (turns === null) return { id, status: 'ok', messageKey: 'doctor.turn_cap.none', params: { setting, file: CONFIG_FILENAME } };
  if (inputs.config.curate?.max_turns === undefined) return { id, status: 'ok', messageKey: 'doctor.turn_cap.default', params: { turns, setting, file: CONFIG_FILENAME } };
  return { id, status: 'ok', messageKey: 'doctor.turn_cap.set', params: { turns, setting, file: CONFIG_FILENAME } };
}

// The time limit, read the way the round reads it (roundTimeoutMinutes): a
// number of minutes after which a round's model is killed, or none when
// curate.timeout_minutes is null or left out (the packs' default). A value
// no round can run with (0 or less, more than MAX_TIMEOUT_MINUTES, whose
// kill Node's timer would fire at once, anything that is not a number)
// fails.
function timeCap(ctx) {
  const id = 'time-cap';
  const inputs = curateInputs(ctx, id);
  if (inputs.result) return inputs.result;
  if (inputs.disabled) return curateDisabled(ctx, id);
  const setting = 'curate.timeout_minutes';
  const minutes = roundTimeoutMinutes(inputs.config);
  if (minutes !== null && !(typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 && minutes <= MAX_TIMEOUT_MINUTES)) {
    return { id, status: 'fail', messageKey: 'doctor.time_cap.unusable', params: { setting, file: CONFIG_FILENAME, value: JSON.stringify(minutes), max: MAX_TIMEOUT_MINUTES } };
  }
  if (minutes === null) return { id, status: 'ok', messageKey: 'doctor.time_cap.none', params: { setting, file: CONFIG_FILENAME } };
  return { id, status: 'ok', messageKey: 'doctor.time_cap.set', params: { minutes, setting, file: CONFIG_FILENAME } };
}

// --- connectors ------------------------------------------------------------------
//
// The two connector sources, calendar and meeting notes, are best effort
// (docs/connectors.md): a round that cannot read one keeps that source's
// day open and goes on without it. Nobody reads a round's log, so this is
// where a connector that needs authentication, is disabled for Claude Code
// or has its tools under another prefix is said (docs/incidents.md,
// 14/09/2026, "disabled is a state, and nobody reports it", and 05/09/2026,
// "connected, online, and the tools were not there"). Every state but
// `connected` is a warning, and a failure only for a source the vault lists
// in curate.sources.required, whose day a round would leave unread (exit 4).
// Without --probe the states are the last round's, as last-run.json carries
// them; with it, they are asked of the CLI now.

// How long the probe waits for the CLI's init event. Measured on 24/09/2026
// with Claude Code 2.1.281 (Part A3 of the phase 3 plan): connector mode
// printed its init event about 2.8 s after it started, and a launch killed
// there made no model call, since no assistant or result event came before.
export const PROBE_INIT_TIMEOUT_MS = 30000;

// A round's instant as the day a person reads, DD/MM/YYYY, in the vault's
// zone (the instant's own UTC day when the zone cannot be used): the same
// day the session's status line shows (src/hooks/session-start.mjs).
function roundDay(at, timezone) {
  let day;
  try {
    day = localDay(new Date(at), timezone);
  } catch {
    day = String(at).slice(0, 10);
  }
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
}

function whenRound(date) {
  return { messageKey: 'doctor.connectors.when_round', params: { date } };
}

function whenProbe() {
  return { messageKey: 'doctor.connectors.when_probe', params: {} };
}

function configuredSafe(source, config) {
  try {
    return source.isConfigured(config) === true;
  } catch {
    return false;
  }
}

// What the connector checks read, computed once: the configuration, the
// connector sources curate.sources lists (the required ones first), those
// that are on, and the round's own choice of launch mode for them
// (chooseMode, in src/commands/curate.mjs: the person's user settings read
// and mirrored exactly as a round does). Doctor writes no digest: it hands
// the folders a round's digests go in instead as the round's read roots
// (the state directory's digests/ and, for a round that keeps its stream,
// logs/), so a user read rule overlapping any digest a round could write
// counts as widening reads here, where a round would mirror one disjoint
// from the files it writes that day (ruling R-F2): doctor may warn where a
// round mirrors, never the reverse. Since 01/10/2026 a round reads the
// digests, never the transcripts, so a rule over the transcripts folder
// alone is mirrored by the round and here alike.
function digestRoots(ctx) {
  const roots = [STATE_FILES.DIGEST_DIR, STATE_FILES.LOG_DIR].map((name) => join(ctx.stateDir, name));
  return roots.filter((root) => isAbsolute(root) && unsafeRuleCharacters(root).length === 0);
}

function connectorsPlan(ctx) {
  const read = ctx.config();
  if (!read.ok || !isObject(read.value)) return { unknown: true };
  const config = read.value;
  if (config.curate?.enabled === false) return { disabled: true };
  const lists = isObject(config.curate?.sources) ? config.curate.sources : {};
  const idsOf = (list) => (Array.isArray(list) ? [...new Set(list.filter((item) => typeof item === 'string'))] : []);
  const required = idsOf(lists.required);
  const listed = [...required, ...idsOf(lists.best_effort).filter((item) => !required.includes(item))]
    .filter((item) => Object.hasOwn(SOURCES, item) && SOURCES[item].kind === 'connector')
    .map((item) => SOURCES[item]);
  const on = listed.filter((source) => configuredSafe(source, config));
  const connectorDenies = [...new Set(on.flatMap((source) => source.toolRules(config).deny))];
  // Ruling R24: the user rules are mirrored against the folder the round's
  // model runs in, which with curate.worktree is the kit's worktree (its path
  // only: doctor prepares nothing).
  const root = config.curate?.worktree === true ? kitWorktreePath(ctx.root, 'curate', ctx.env) : ctx.root;
  const choice = on.length === 0 ? null : chooseMode({ config, root, env: ctx.env, readFiles: digestRoots(ctx), candidates: on, connectorDenies });
  return { config, required, listed, on, choice };
}

// What a state means, in the kit's own sentence for it.
function stateDetail(spec, entry) {
  if (entry.state === BLOCKED_BY_USER_RULES) return { messageKey: 'doctor.connectors.blocked_before', params: {} };
  if (CONNECTOR_STATES.includes(entry.state)) return connectorStateMessage(spec, entry);
  return { messageKey: 'doctor.connectors.state_unknown', params: {} };
}

// One source's state line. A source whose tools were in the session under
// another prefix names both prefixes and the setting that fixes it, rather
// than reading as an outage (docs/incidents.md, 10/08/2026, "three
// debugging iterations on the wrong thing").
function stateLine(id, source, spec, entry, when, severity) {
  if (entry.state === 'connected') {
    return { id, status: 'ok', messageKey: 'doctor.connectors.connected', params: { source: source.id, connector: spec.serverDisplayName, when, prefix: spec.toolPrefix } };
  }
  if (entry.state === 'tools_missing' && typeof entry.observedPrefix === 'string' && entry.observedPrefix !== spec.toolPrefix) {
    return {
      id, status: severity, messageKey: 'doctor.connectors.prefix',
      params: { source: source.id, when, connector: spec.serverDisplayName, observed: entry.observedPrefix, prefix: spec.toolPrefix, setting: `sources.${source.id}.tool_prefix` },
    };
  }
  return { id, status: severity, messageKey: 'doctor.connectors.state', params: { source: source.id, state: String(entry.state), when, detail: stateDetail(spec, entry) } };
}

// A user allow rule whose mirrored deny would take a source's own read
// tools (chooseMode blocks that source), in the round's own sentence.
function deniedMessage(source, config, rules) {
  return { messageKey: 'curate.user_rules.denies_source', params: { rules: rules.join(', '), connector: source.serverSpec(config).serverDisplayName, tools: source.toolRules(config).allow.join(', ') } };
}

// The calendar block's own sentence for team calendars left out, why
// included, as a message the report renders in its own language.
function authorizationMessage(problem) {
  return { messageKey: 'sources.calendar.team_calendars_without_authorization', params: { count: problem.detail, why: authorizationWhy(asMessage, problem.reason) } };
}

// The lines the probe itself adds: that it launched nothing, and why; that
// the CLI cannot be run; that it printed no init event; or that its init
// event shows what would stop a round in connector mode (exit 1, whatever
// the sources' own best effort).
function probeLines(id, probe, plan) {
  if (probe.skipped === 'nothing') return [{ id, status: 'ok', messageKey: 'doctor.connectors.probe_nothing', params: {} }];
  if (probe.skipped === 'blocked') return [{ id, status: 'ok', messageKey: 'doctor.connectors.probe_blocked', params: {} }];
  if (probe.skipped !== undefined) return [];
  if (probe.result !== undefined) return [{ ...probe.result, id }];
  const lines = [];
  if (probe.states === null) {
    const status = plan.choice.available.some((source) => plan.required.includes(source.id)) ? 'fail' : 'warn';
    lines.push({ id, status, messageKey: 'doctor.connectors.probe_no_init', params: { bin: probe.bin, seconds: probe.seconds, code: probe.code } });
  }
  // With no init event, only a hook that ran before it is a finding here.
  const problems = probe.isolation.details.filter((detail) => detail.code !== 'no_init');
  if (problems.length > 0) lines.push({ id, status: 'fail', messageKey: 'doctor.connectors.probe_isolation', params: { bin: probe.bin, problems } });
  return lines;
}

function connectorsCheck(ctx) {
  const id = 'connectors';
  const plan = ctx.connectors();
  if (plan.unknown) return { id, status: 'warn', messageKey: 'doctor.curate.config_unknown', params: { file: ctx.configFile } };
  if (plan.disabled) return curateDisabled(ctx, id);
  const { config, required, listed, on, choice } = plan;
  const probe = ctx.probe;
  if (listed.length === 0) {
    const none = { id, status: 'ok', messageKey: 'doctor.connectors.none', params: { file: CONFIG_FILENAME } };
    return probe === null ? none : [none, ...probeLines(id, probe, plan)];
  }
  const tz = config.vault?.timezone;
  const severity = (source) => (required.includes(source.id) ? 'fail' : 'warn');
  const results = [];
  // A rule that refuses connector mode refuses it for every source at once.
  for (const entry of choice?.userRules?.blocking ?? []) {
    const status = on.some((source) => required.includes(source.id)) ? 'fail' : 'warn';
    results.push({ id, status, messageKey: 'doctor.connectors.blocked', params: { sources: on.map((source) => source.id), detail: blockingMessage(entry) } });
  }
  if (probe !== null) results.push(...probeLines(id, probe, plan));
  const read = ctx.lastRun();
  const lastRun = read.ok && isObject(read.value) ? read.value : null;
  const carried = lastRun !== null && isObject(lastRun.connectorStates) ? lastRun.connectorStates : {};
  // The state each source that is on was last seen in, or was blocked in,
  // for the meeting notes' wait on the calendar below.
  const known = {};
  for (const source of listed) {
    const setting = `sources.${source.id}`;
    // Ruling R-A5: a key no round reads any more, said while it is there,
    // whatever its value and whether or not the source is on.
    if (source.id === 'calendar' && isObject(config.sources?.calendar) && Object.hasOwn(config.sources.calendar, CONSENT_FLAG)) {
      results.push({ id, status: 'warn', messageKey: 'doctor.connectors.consent_superseded', params: { source: source.id, old: `sources.calendar.${CONSENT_FLAG}`, key: TEAM_AUTHORIZATION_KEY, file: CONFIG_FILENAME } });
    }
    // Ruling R-A8: a calendar in both lists is read as someone else's, with
    // the authorization, unless it is the owner's own; each one is named.
    if (source.id === 'calendar') {
      for (const twice of calendarsListedTwice(config)) {
        if (twice.owner) results.push({ id, status: 'warn', messageKey: 'doctor.connectors.listed_twice_owner', params: { source: source.id, calendar: twice.calendar } });
        else results.push({ id, status: 'warn', messageKey: 'doctor.connectors.listed_twice', params: { source: source.id, calendar: twice.calendar } });
      }
    }
    if (!on.includes(source)) {
      const problems = offProblems(source, config, ctx.now, tz);
      const text = problemText(problems) || '-';
      if (required.includes(source.id)) {
        results.push({ id, status: 'fail', messageKey: 'doctor.connectors.required_off', params: { source: source.id, problems: text, setting } });
      } else if (offOnPurpose(source, config, problems)) {
        results.push({ id, status: 'ok', messageKey: 'doctor.connectors.off', params: { source: source.id, setting } });
      } else {
        results.push({ id, status: 'warn', messageKey: 'doctor.connectors.half', params: { source: source.id, problems: text, setting } });
      }
      continue;
    }
    const spec = source.serverSpec(config);
    const blocked = choice.blocked.get(source.id);
    // A rule refusing connector mode for every source is said once, above.
    if (blocked?.rules) known[source.id] = BLOCKED_BY_USER_RULES;
    if (blocked?.rules) {
      results.push({ id, status: severity(source), messageKey: 'doctor.connectors.denied', params: { source: source.id, detail: deniedMessage(source, config, blocked.rules) } });
    } else if (blocked === undefined) {
      const asked = probe?.states?.[source.id] ?? null;
      const entry = isObject(carried[source.id]) && typeof carried[source.id].state === 'string' ? carried[source.id] : null;
      known[source.id] = asked?.state ?? entry?.state ?? null;
      if (asked !== null) {
        results.push(stateLine(id, source, spec, asked, whenProbe(), severity(source)));
      } else if (entry === null) {
        results.push({ id, status: 'warn', messageKey: 'doctor.connectors.unseen', params: { source: source.id, file: join(ctx.stateDir, STATE_FILES.LAST_RUN) } });
      } else {
        // The prefix the tools were seen under belongs to the round that
        // saw the state: the last one, when the state is its own.
        const observed = lastRun.at === entry.at ? lastRun.sources?.[source.id]?.observedPrefix : null;
        const seen = { state: entry.state, rawStatus: null, observedPrefix: typeof observed === 'string' ? observed : null };
        results.push(stateLine(id, source, spec, seen, whenRound(roundDay(entry.at, tz)), severity(source)));
      }
    }
    // Other people's calendars a round leaves out (phase 5a task 4, rulings
    // R-A5 and R-A6): with no authorization recorded, or one that records
    // nothing, this fails, naming the key and why, though the round still
    // reads the owner's own calendars and never exits 4 for it.
    const authorization = offProblems(source, config, ctx.now, tz).find((problem) => problem.code === 'team_calendars_without_authorization');
    if (authorization !== undefined) {
      results.push({
        id, status: 'fail', messageKey: 'doctor.connectors.team_authorization',
        params: { source: source.id, detail: authorizationMessage(authorization), key: TEAM_AUTHORIZATION_KEY, file: CONFIG_FILENAME },
      });
    }
  }
  // The meeting notes close a day only with the calendar read over it, and
  // a round whose calendar is not read offers them no work at all
  // (WAITING_FOR_CALENDAR, final review I2): said here, with the state that
  // holds them.
  const notes = on.find((source) => source.id === SECOND_DOOR.source);
  const calendarState = known[SECOND_DOOR.through];
  if (notes !== undefined && on.some((source) => source.id === SECOND_DOOR.through) && typeof calendarState === 'string' && !['connected', 'pending'].includes(calendarState)) {
    results.push({ id, status: severity(notes), messageKey: 'doctor.connectors.waiting', params: { source: notes.id, calendar: SECOND_DOOR.through, state: calendarState, reason: WAITING_FOR_CALENDAR } });
  }
  return results;
}

// The probe's environment: the caller's, without the variables that move
// git elsewhere, and machine.path_extra in front of PATH, as a round's
// model gets it (src/commands/curate.mjs, modelEnv), with no round token:
// the probe holds no lock and proposes nothing.
function probeEnv(ctx, machine) {
  const base = withoutLocalGitVars(ctx.env, ctx.localGitVars());
  const extra = (Array.isArray(machine.path_extra) ? machine.path_extra : []).map((dir) => expandHome(String(dir), ctx.env));
  return withPathPrefix(base, extra, ctx.platform);
}

// `brain-kit doctor --probe`: the round's own connector-mode launch (its
// flags, its allow and deny lists, the person's user rules mirrored), with
// a one-line prompt and no turn limit or cost cap of its own, killed at its
// init event before any model call (measured, Part A3), and each available
// source's connector state read from that event exactly as a round reads it
// (src/guards/connectors.mjs). A hook event, which a round treats as a
// breach, stops it too. Nothing is written: no last-run.json, no log, no
// mark. When the person's rules refuse connector mode, nothing is launched,
// as a round would launch nothing in that mode.
export async function probeConnectors(ctx, { prompt }) {
  const plan = ctx.connectors();
  if (plan.unknown || plan.disabled) return { skipped: 'curate' };
  if (plan.choice === null) return { skipped: 'nothing' };
  if (plan.choice.mode !== 'connectors') return { skipped: 'blocked' };
  const target = claudeToRun(ctx, 'connectors');
  if (target.result) return { result: target.result };
  const { config, choice } = plan;
  const machine = machineObject(ctx);
  const specs = choice.available.map((source) => source.serverSpec(config));
  const argv = buildArgv({
    mode: 'connectors', model: machine.model ?? undefined, allowed: choice.tools.allowed, disallowed: choice.tools.disallowed,
  });
  const control = new AbortController();
  const onLine = (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (isObject(event) && event.type === 'system' && typeof event.subtype === 'string' && (event.subtype === 'init' || event.subtype.startsWith('hook_'))) {
      control.abort('probe');
    }
  };
  const out = await runModel({
    claudeBin: target.bin, argv, prompt, cwd: ctx.root, env: probeEnv(ctx, machine), timeoutMs: ctx.probeTimeoutMs, onLine, abortSignal: control.signal,
  });
  const { record } = out;
  return {
    bin: target.bin,
    states: record.init ? connectorStates(record.init, specs) : null,
    isolation: checkIsolation(record, { mode: 'connectors', disallowed: choice.tools.disallowed }),
    code: String(out.exitCode ?? out.signal ?? out.spawnError ?? '-'),
    seconds: Math.round(out.durationMs / 100) / 10,
  };
}

// --- the morning briefing (phase 4, task 4) ----------------------------------
//
// What would make tomorrow's briefing wrong or absent, each finding under
// the one id: the configuration's own briefing.blocks, each problem the
// briefing itself would report (a warning: the briefing still runs, without
// that block, and says why); the question queue, which a briefing cannot be
// prepared without (unreadable: a failure) and whose unreadable lines it
// leaves out (a warning); and the desktop task, read back as `schedule
// status --job briefing` reads it. A task not registered is a warning,
// never a failure: registering it is the person's step, in the desktop
// application, and a briefing asked for by hand still works. A task that is
// there but unsigned, pointing at a kit that is gone, or at another vault
// is a failure: it runs every morning and either fails or leaves the curator
// to tell the briefing's own sessions apart without the signature (by the
// task's name in the application's envelope, which may change). The meeting
// routine's task (check `intraday`, below) is judged the same way.

// A translator that makes a message instead of a sentence, so a problem
// the briefing's own module phrases (blockProblemLine) reaches the report
// as { messageKey, params } and is rendered in the report's language.
function asMessage(messageKey, params = {}) {
  return { messageKey, params };
}

// The vault id a desktop task is named by: machine.json's, else the one its path gives.
function taskVaultId(ctx, root) {
  const machineId = machineObject(ctx)?.vault_id;
  return typeof machineId === 'string' && machineId !== '' ? machineId : vaultIdFor(root);
}

// The task of desktop `job` (briefing or intraday), as read back, in one
// result of check `id`.
function desktopTaskResult(job, id, found, root) {
  const { taskId, file } = found;
  const command = `brain-kit schedule install --job ${job}`;
  switch (found.state) {
    case 'absent': return { id, status: 'warn', messageKey: `doctor.${job}.task_absent`, params: { taskId, command } };
    case 'unreadable': return { id, status: 'fail', messageKey: `doctor.${job}.task_unreadable`, params: { taskId, file, detail: found.detail } };
    case 'unsigned': return { id, status: 'fail', messageKey: `doctor.${job}.task_unsigned`, params: { taskId, file, signature: found.signature, command } };
    case 'no_command': return { id, status: 'fail', messageKey: `doctor.${job}.task_no_command`, params: { taskId, file, command } };
    case 'kit_missing': return { id, status: 'fail', messageKey: `doctor.${job}.task_kit_missing`, params: { taskId, kit: found.kit, command } };
    case 'vault_differs': return { id, status: 'fail', messageKey: `doctor.${job}.task_vault_differs`, params: { taskId, vault: found.vault, root, command } };
    case 'kit_other': return {
      id, status: 'warn', messageKey: `doctor.${job}.task_kit_other`,
      params: { taskId, kit: found.kit, version: found.version, current: found.current, currentVersion: found.currentVersion, command },
    };
    // The configured signature itself is refused, which the check has
    // already reported as a failure naming its key.
    case 'bad_signature': return null;
    case 'ok': return { id, status: 'ok', messageKey: `doctor.${job}.ok`, params: { taskId, kit: found.kit } };
    default: throw new Error(`unknown ${job} task state ${found.state}`);
  }
}

function briefingCheck(ctx) {
  const id = 'briefing';
  let config;
  try {
    config = loadConfig(ctx.root);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { id, status: 'warn', messageKey: 'doctor.briefing.config_unknown', params: { file: ctx.configFile } };
  }
  const root = ctx.realRoot();
  const task = readDesktopTask('briefing', { root, config, vaultId: taskVaultId(ctx, root), env: ctx.env });
  // Ruling R-T12: a signature the transcripts source cannot match reliably
  // lets the kit's own sessions reach the curator, whatever else is right.
  const results = signatureProblems(config).map((entry) => ({
    id, status: 'fail', messageKey: 'doctor.briefing.bad_signature', params: { key: entry.key, value: JSON.stringify(entry.value), file: ctx.configFile },
  }));
  if (briefingSetting(config, 'enabled') !== true) {
    if (task.state === 'absent') results.push({ id, status: 'ok', messageKey: 'doctor.briefing.disabled', params: { file: ctx.configFile } });
    else results.push({ id, status: 'warn', messageKey: 'doctor.briefing.disabled_registered', params: { taskId: task.taskId, file: task.file, config: ctx.configFile } });
    return results;
  }
  for (const problem of validateBriefingBlocks(config, ctx.root)) {
    results.push({ id, status: 'warn', messageKey: 'doctor.briefing.block_problem', params: { problem: blockProblemLine(asMessage, problem) } });
  }
  let file = join(ctx.stateDir, STATE_FILES.QUESTIONS_LOG);
  try {
    file = queueFile(ctx.stateDir, { env: ctx.env });
    const corrupt = readQueue(ctx.stateDir, { env: ctx.env }).filter((item) => item.corrupt === true);
    if (corrupt.length > 0) {
      results.push({ id, status: 'warn', messageKey: 'doctor.briefing.queue_corrupt', params: { count: corrupt.length, file, lines: corrupt.map((item) => item.line) } });
    }
  } catch (error) {
    results.push({ id, status: 'fail', messageKey: 'doctor.briefing.queue_unreadable', params: { file, detail: error.code ?? firstLine(error.message) } });
  }
  const taskResult = desktopTaskResult('briefing', id, task, root);
  if (taskResult !== null) results.push(taskResult);
  return results;
}

// --- the meeting routine (spec part A) ---------------------------------------
//
// Its desktop task, judged as the briefing's is, and its last run as
// last-run-intraday.json records it (src/intraday/run-record.mjs). A run that
// read through its window (captured, nothing_new) or was cut short by
// max_meetings with the rest left for the next (partial, ruling R31) is ok;
// any other outcome is a warning that names it and its reason, beside the
// last good run, where the next window starts.
const INTRADAY_RUN_OK = Object.freeze(['captured', 'nothing_new', 'partial']);

function intradayCheck(ctx) {
  const id = 'intraday';
  let config;
  try {
    config = loadConfig(ctx.root);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { id, status: 'warn', messageKey: 'doctor.briefing.config_unknown', params: { file: ctx.configFile } };
  }
  const root = ctx.realRoot();
  const task = readDesktopTask('intraday', { root, config, vaultId: taskVaultId(ctx, root), env: ctx.env });
  if (config.intraday?.enabled !== true) {
    if (task.state === 'absent') return { id, status: 'ok', messageKey: 'doctor.intraday.disabled', params: { file: ctx.configFile } };
    return { id, status: 'warn', messageKey: 'doctor.intraday.disabled_registered', params: { taskId: task.taskId, file: task.file, config: ctx.configFile } };
  }
  // Read as the transcripts source reads it: the configuration's own value.
  const signature = config.intraday.signature ?? null;
  const results = signatureProblem(signature) === null ? [] : [{
    id, status: 'fail', messageKey: 'doctor.briefing.bad_signature', params: { key: 'intraday.signature', value: JSON.stringify(signature), file: ctx.configFile },
  }];
  const taskResult = desktopTaskResult('intraday', id, task, root);
  if (taskResult !== null) results.push(taskResult);
  const run = readIntradayRun(ctx.stateDir);
  if (run === null) {
    results.push({ id, status: 'warn', messageKey: 'doctor.intraday.run_none', params: { file: join(ctx.stateDir, STATE_FILES.LAST_RUN_INTRADAY) } });
  } else {
    results.push({
      id, status: INTRADAY_RUN_OK.includes(run.outcome) ? 'ok' : 'warn', messageKey: 'doctor.intraday.run',
      params: { at: shownInstant(run.at), outcome: run.outcome ?? '-', reason: run.reason ?? '-', good: shownInstant(run.lastGoodAt) },
    });
  }
  return results;
}

// id -> check, in the order the report prints them.
export const CHECKS = new Map([
  ['node-version', nodeVersion],
  ['git-present', gitPresent],
  ['default-branch-known', defaultBranchKnown],
  ['hooks-path', hooksPath],
  ['brain-kit-on-path', brainKitOnPath],
  ['config-valid', configValid],
  ['manifest-valid', manifestValid],
  ['machine-valid', machineValid],
  ['state-dir-resolves', stateDirResolves],
  ['state-dir-mode', stateDirMode],
  ['digest-dir', digestDirCheck],
  ['legacy-lock', legacyLockCheck],
  ['kit-version', kitVersionCheck],
  ['gh-present', ghPresent],
  ['gh-auth', ghAuth],
  ['claude-present', claudePresent],
  ['gitignore-node-modules', gitignoreNodeModules],
  ['privacy-policy', privacyPolicy],
  ['privacy-keywords', privacyKeywords],
  ['claude-real', claudeReal],
  ['claude-isolation-flags', claudeIsolationFlags],
  ['round-scope', roundScope],
  ['cost-cap', costCap],
  ['turn-cap', turnCap],
  ['time-cap', timeCap],
  ['include-projects', includeProjects],
  ['connectors', connectorsCheck],
  ['watermark', watermarkCheck],
  ['last-run', lastRunCheck],
  ['schedule', scheduleCheck],
  ['notify', notifyCheck],
  ['briefing', briefingCheck],
  ['intraday', intradayCheck],
]);

export const CHECK_IDS = Object.freeze([...CHECKS.keys()]);

// The checks that need no vault, for `doctor` outside any: whether this
// machine is ready for the kit before `init` has made one (step 0 of both
// walkthroughs). Each is decided by what it
// reads. Node, git, brain-kit on PATH, gh and its login read programs and
// PATH only. claude-present and claude-real read a claude too, here the one
// on PATH, since the claude_bin a vault records is in its machine.json
// (claudePresentOnMachine, claudeRealOnMachine). Every other check reads the
// vault's repository, configuration, machine file, state directory or
// rounds, and claude-isolation-flags is left with them: what it proves is
// that a scheduled round can run, which only a configured curator needs.
// id -> check, in the order the report prints them.
export const MACHINE_CHECKS = new Map([
  ['node-version', nodeVersion],
  ['git-present', gitPresent],
  ['brain-kit-on-path', brainKitOnPath],
  ['gh-present', ghPresent],
  ['gh-auth', ghAuth],
  ['claude-present', claudePresentOnMachine],
  ['claude-real', claudeRealOnMachine],
]);

export const MACHINE_CHECK_IDS = Object.freeze(CHECK_IDS.filter((id) => MACHINE_CHECKS.has(id)));

// Runs the named checks in the order given, a check's list of results in
// its own order. A check that throws is a defect in the check, not a pass:
// it is reported as that check's failure, with the error, and the checks
// after it still run. So is one that returns an empty list, which would
// otherwise vanish from the report as if it had nothing to say.
export function runChecks(ctx, ids = CHECK_IDS, checks = CHECKS) {
  return ids.flatMap((id) => {
    try {
      const result = checks.get(id)(ctx);
      if (!Array.isArray(result)) return [result];
      if (result.length === 0) throw new Error('the check returned no result');
      return result;
    } catch (error) {
      return [{ id, status: 'fail', messageKey: 'doctor.check_crashed', params: { error: error.message } }];
    }
  });
}

// 0 when every check is ok or warn, 1 when any fails. A status this file
// does not know is a failure (the tool cannot vouch for what it cannot
// read), and so is a run that produced no results at all: zero checks
// proves nothing, and an exit 0 would say it proved everything.
export function exitCodeFor(results) {
  if (results.length === 0) return EXIT.FAILURE;
  const clean = results.every((result) => result.status === 'ok' || result.status === 'warn');
  return clean ? EXIT.OK : EXIT.FAILURE;
}
