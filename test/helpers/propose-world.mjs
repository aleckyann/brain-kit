// A throwaway vault, its bare remote and a fake `gh`, for the tests of
// `brain-kit propose`. Built on ./sync-world.mjs (a real clone of a bare
// remote on this machine, no network), plus:
//
//   - a directory first on PATH holding a fake `gh` that records every call
//     (its arguments, and for `pr create` the body file's text, read while
//     it still exists) as one JSON line, and a link to the real git. The
//     fake's behaviour is chosen per run through FAKE_GH_MODE: `ok`;
//     `fail` (`pr create` exits 1); `unauth` (`pr create` exits 4 with the
//     message an unauthenticated gh prints); `otherbase` (`pr view`
//     reports a base other than the one requested); `otherhead` (`pr view`
//     reports another head branch); `viewfail` (`pr view` exits 1);
//     `killparent` (`pr create` kills the process that called it). `pr view`
//     answers only for a head a successful `pr create` named. `auth status
//     --hostname <host>` (what the dry run asks) answers as logged in unless
//     FAKE_GH_AUTH is `out` (exit 1 with what gh prints for a gh with no
//     login) or `hang` (it does not finish in time); FAKE_GH_AUTH_OK_HOST
//     names the one host it answers for, and it exits 1 for any other, as a
//     gh holding a stale account does.
//     With FAKE_GH_LAND (a JSON file, see ./fake-gh-land.mjs) the landing
//     step's `pr view` (the one asking for statusCheckRollup) and `pr merge`
//     are answered from it, per branch; propose's own view is not.
//     Each call also
//     records its working directory and the git and prompt variables it saw. `absentPath()` is a PATH with the real git and no gh at
//     all, so a gh installed on this machine can never answer a test.
//   - `fingerprint(dir)`: HEAD, every reference in every namespace (but
//     refs/brain-kit/proposed/, which a proposal writes on purpose),
//     packed-refs, .git/config, the index's
//     bytes and every working-tree file's bytes, mode and modification
//     time, in one comparable value: what propose must never move.
//   - `afterPush(before, branch, commit)`: that value as it must read once
//     `branch` is published at `commit`, which from git 2.56 on includes
//     git's own record of the push (PUSH_BY_URL_TRACKS below).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git-repo.mjs';
import { gitProbe, makeWorld } from './sync-world.mjs';

export const NOW = new Date('2026-09-23T12:00:00.000Z');
export const BRANCH = 'bot/2026-09-23-12-00-00';
export const PR_URL = 'https://example.invalid/ana/vault/pull/7';

const FAKE_GH = (log) => `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = process.env.FAKE_GH_MODE || 'ok';
const log = ${JSON.stringify(log)};
const env = {};
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_TERMINAL_PROMPT', 'GH_PROMPT_DISABLED']) env[name] = process.env[name] === undefined ? null : process.env[name];
const entry = { args, cwd: process.cwd(), env };
const isCreate = args[0] === 'pr' && args[1] === 'create';
const isView = args[0] === 'pr' && args[1] === 'view';
// The landing step's view is the one that asks for the checks; propose's own view does not.
const landView = (a) => a[0] === 'pr' && a[1] === 'view' && String(a[a.indexOf('--json') + 1]).includes('statusCheckRollup');
const isAuth = args[0] === 'auth' && args[1] === 'status';
if (isCreate) {
  const at = args.indexOf('--body-file');
  entry.body = at === -1 ? null : fs.readFileSync(args[at + 1], 'utf8');
  entry.ok = !['fail', 'unauth', 'killparent'].includes(mode);
}
const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
fs.appendFileSync(log, JSON.stringify(entry) + '\\n');
// FAKE_GH_LAND: JSON file, per branch { views: [payloads served in order, the last repeating], merge: { status, stderr, run } };
// run, an argv, is what the merge does on the server (a test moves the remote's branch with it).
if (process.env.FAKE_GH_LAND && (landView(args) || (args[0] === 'pr' && args[1] === 'merge'))) {
  const all = JSON.parse(fs.readFileSync(process.env.FAKE_GH_LAND, 'utf8'));
  // a merge names the pull request by number, a view by branch
  const spec = all[args[2]] || Object.values(all).find((s) => s.views.some((v) => String(v.number) === args[2]));
  if (!spec) { process.stderr.write('no pull requests found for branch "' + args[2] + '"\\n'); process.exit(1); }
  if (isView) {
    const served = before.filter((e) => landView(e.args) && e.args[2] === args[2]).length;
    process.stdout.write(JSON.stringify(spec.views[Math.min(served, spec.views.length - 1)]) + '\\n');
    process.exit(0);
  }
  if (spec.merge.run) require('node:child_process').spawnSync(spec.merge.run[0], spec.merge.run.slice(1), { stdio: 'ignore' });
  if (spec.merge.stderr) process.stderr.write(spec.merge.stderr);
  process.exit(spec.merge.status);
}
if (isAuth) {
  const at = args.indexOf('--hostname');
  const host = at === -1 ? null : args[at + 1];
  // A gh holding several accounts, one of them stale: asked about every host
  // it fails, asked about the one that works it does not.
  if (process.env.FAKE_GH_AUTH_OK_HOST && host !== process.env.FAKE_GH_AUTH_OK_HOST) { process.stderr.write('github.com\\n  X Failed to log in to github.com account old (keyring)\\n'); process.exit(1); }
  if (process.env.FAKE_GH_AUTH === 'hang') { setTimeout(() => process.exit(0), 5000); return; }
  if (process.env.FAKE_GH_AUTH === 'out') { process.stderr.write('You are not logged into any GitHub hosts. To log in, run: gh auth login\\n'); process.exit(1); }
  process.stdout.write('github.com\\n  Logged in to github.com account ana (keyring)\\n');
  process.exit(0);
}
if (isCreate) {
  if (mode === 'killparent') { process.kill(process.ppid, 'SIGKILL'); process.exit(1); }
  if (mode === 'fail') { process.stderr.write('HTTP 422: Validation Failed (createPullRequest)\\n'); process.exit(1); }
  if (mode === 'unauth') { process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n'); process.exit(4); }
  process.stdout.write('Creating pull request\\n${PR_URL}\\n');
  process.exit(0);
}
if (isView) {
  const created = before.filter((e) => e.args[0] === 'pr' && e.args[1] === 'create' && e.ok && e.args[e.args.indexOf('--head') + 1] === args[2]).at(-1);
  if (mode === 'viewfail' || !created) { process.stderr.write('no pull requests found for branch "' + args[2] + '"\\n'); process.exit(1); }
  const requested = created.args[created.args.indexOf('--base') + 1];
  const base = mode === 'otherbase' ? 'bot/2026-09-22-10-00-00' : requested;
  const head = mode === 'otherhead' ? 'someone-else/branch' : args[2];
  // FAKE_GH_PR_STATE: what the pull request's state reads (OPEN unless set).
  process.stdout.write(JSON.stringify({ baseRefName: base, headRefName: head, url: '${PR_URL}', state: process.env.FAKE_GH_PR_STATE || 'OPEN' }) + '\\n');
  process.exit(0);
}
process.stderr.write('fake gh: unexpected call\\n');
process.exit(2);
`;

export function note(title, extra = '') {
  return `---\ntype: note\ntitle: ${title}\ndescription: A note about ${title}.\ngenerated:\n  by: brain-kit-curator/claude-opus-5-5\n  at: 2026-09-22T00:00:00+00:00\n${extra}---\n\n# ${title}\n`;
}

export function makeProposeWorld(options = {}) {
  const world = makeWorld({ prefix: 'brain-kit-propose-', ...options });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: world.env }).stdout.trim();
  const bin = join(world.base, 'fakebin');
  mkdirSync(bin);
  const log = join(world.base, 'gh-calls.jsonl');
  writeFileSync(join(bin, 'gh'), FAKE_GH(log));
  chmodSync(join(bin, 'gh'), 0o755);
  const gitOnly = join(world.base, 'gitonly');
  mkdirSync(gitOnly);
  symlinkSync(realGit, join(gitOnly, 'git'));
  const env = { ...world.env, PATH: `${bin}:${world.env.PATH}`, FAKE_GH_MODE: 'ok', FAKE_GH_AUTH: 'in' };
  // The temporary directory propose is handed, so a test can see exactly
  // what it leaves behind.
  const tmp = join(world.base, 'tmp');
  mkdirSync(tmp);
  let published = 0;
  return {
    ...world,
    env,
    tmp,
    ghLog: log,
    // A PATH holding the real git and nothing else: no gh anywhere.
    absentPath: () => gitOnly,
    ghCalls() {
      try {
        return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    write(rel, content) {
      const full = join(world.vault, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    },
    remoteRefs() {
      return git(world.remote, ['for-each-ref', '--format=%(refname) %(objectname)']);
    },
    remoteSha(ref) {
      const result = gitProbe(world.remote, ['rev-parse', '-q', '--verify', ref]);
      return result.status === 0 ? result.stdout.trim() : null;
    },
    // n valid notes published to the remote's main from the other clone.
    publishNotes(n) {
      git(world.elsewhere, ['pull', '-q', 'origin', 'main']);
      for (let i = 0; i < n; i += 1) {
        published += 1;
        writeFileSync(join(world.elsewhere, `published-${published}.md`), note(`Published ${published}`));
      }
      git(world.elsewhere, ['add', '-A']);
      git(world.elsewhere, ['commit', '-q', '-m', `published ${n}`]);
      git(world.elsewhere, ['push', '-q', 'origin', 'main']);
    },
    // What the pushed commit changes against its parent, as "STATUS\tpath" lines.
    changedIn(commit) {
      return git(world.remote, ['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-status', `${commit}^`, commit]).trim().split('\n').filter(Boolean);
    },
  };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function files(root, rel = '', out = {}) {
  for (const entry of readdirSync(rel === '' ? root : join(root, rel), { withFileTypes: true })) {
    const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (path === '.git') continue;
    const full = join(root, path);
    const st = lstatSync(full);
    if (entry.isDirectory()) {
      out[`${path}/`] = { mode: st.mode, mtime: st.mtimeMs };
      files(root, path, out);
    } else {
      out[path] = { mode: st.mode, mtime: st.mtimeMs, sha: entry.isSymbolicLink() ? null : sha256(readFileSync(full)) };
    }
  }
  return out;
}

function readOrNull(file) {
  try {
    return sha256(readFileSync(file));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function fingerprint(dir) {
  const head = gitProbe(dir, ['symbolic-ref', '-q', 'HEAD']);
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    headSha: gitProbe(dir, ['rev-parse', '-q', '--verify', 'HEAD']).stdout.trim(),
    // Every reference but the one a non-joined propose writes on purpose,
    // under refs/brain-kit/proposed/ (ruling R-F2), which its own tests pin.
    refs: git(dir, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)']).split('\n').filter((line) => !line.startsWith('refs/brain-kit/proposed/')).join('\n'),
    packedRefs: readOrNull(join(dir, '.git', 'packed-refs')),
    config: readOrNull(join(dir, '.git', 'config')),
    index: sha256(readFileSync(join(dir, '.git', 'index'))),
    files: files(dir),
  };
}

// git 2.56 and later record a push to a url that exactly one configured
// remote names under that remote's tracking refs, as a push by remote name
// always did ("Fixes since v2.55" in git's release notes); 2.55 and earlier
// recorded nothing. propose pushes by url, so from 2.56 a published branch
// leaves refs/remotes/origin/<branch> at the published commit.
const [gitMajor, gitMinor] = /(\d+)\.(\d+)/.exec(spawnSync('git', ['version'], { encoding: 'utf8' }).stdout).slice(1).map(Number);
export const PUSH_BY_URL_TRACKS = gitMajor > 2 || (gitMajor === 2 && gitMinor >= 56);

// `before` (a fingerprint) as it must read once `branch` is published at
// `commit`: the tracking ref above is the only reference allowed to differ.
// A null commit (nothing was published) changes nothing.
export function afterPush(before, branch, commit) {
  if (!PUSH_BY_URL_TRACKS || commit === null) return before;
  const ref = `refs/remotes/origin/${branch}`;
  const kept = before.refs.split('\n').filter((entry) => entry !== '' && !entry.startsWith(`${ref} `));
  return { ...before, refs: `${[...kept, `${ref} ${commit} `].sort().join('\n')}\n` };
}
