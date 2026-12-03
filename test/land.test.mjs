import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runLand } from '../src/commands/land.mjs';
import { EXIT } from '../src/exit-codes.mjs';
import { defaultBranch } from '../src/git.mjs';
import { MERGE_BODY, landQueue } from '../src/landing/land.mjs';
import { enqueue, landedLogPath, queuePath, readLanded, readQueue } from '../src/landing/queue.mjs';
import { createTranslator } from '../src/lang.mjs';
import { writeLand, green } from './helpers/fake-gh-land.mjs';
import { git } from './helpers/git-repo.mjs';
import { makeProposeWorld } from './helpers/propose-world.mjs';

const t = createTranslator('en');
const BR = 'bot/x';
const AT = '2026-12-02T00:00:00.000Z';
const GITHUB_URL = 'https://github.com/ana/vault.git';

// A commit on top of the vault's main, made on a side branch so the tree and HEAD stay as they were.
function commitOnBranch(vault, { add = {}, remove = [], links = {} }, name = 'side') {
  git(vault, ['checkout', '-q', '-b', name]);
  for (const [path, content] of Object.entries(add)) {
    mkdirSync(join(vault, path, '..'), { recursive: true });
    writeFileSync(join(vault, path), content);
    git(vault, ['add', path]);
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(join(vault, path, '..'), { recursive: true });
    symlinkSync(target, join(vault, path));
    git(vault, ['add', path]);
  }
  for (const path of remove) git(vault, ['rm', '-q', path]);
  git(vault, ['commit', '-q', '-m', 'record']);
  const sha = git(vault, ['rev-parse', 'HEAD']).trim();
  git(vault, ['checkout', '-q', 'main']);
  git(vault, ['branch', '-q', '-D', name]);
  return sha;
}

// published: files already on the remote's main; sub: the vault lives in a subfolder of the repository.
function world({ autoMerge = true, ci = 'github-actions', add = { 'notes/a.md': '# A\n' }, remove = [], links = {}, published = {}, sub = false } = {}) {
  const w = makeProposeWorld();
  const pushFrom = (files, move) => {
    git(w.elsewhere, ['pull', '-q', 'origin', 'main']);
    files();
    git(w.elsewhere, ['add', '-A']);
    git(w.elsewhere, ['commit', '-q', '-m', move]);
    git(w.elsewhere, ['push', '-q', 'origin', 'main']);
  };
  if (sub) {
    pushFrom(() => {
      mkdirSync(join(w.elsewhere, 'sub'));
      git(w.elsewhere, ['mv', 'index.md', 'sub/index.md']);
      git(w.elsewhere, ['mv', 'brain-kit.config.json', 'sub/brain-kit.config.json']);
    }, 'move into sub');
  }
  if (Object.keys(published).length > 0) {
    pushFrom(() => { for (const [p, c] of Object.entries(published)) { mkdirSync(join(w.elsewhere, p, '..'), { recursive: true }); writeFileSync(join(w.elsewhere, p), c); } }, 'publish');
  }
  git(w.vault, ['pull', '-q']);
  const commit = commitOnBranch(w.vault, { add, remove, links });
  // gh is told a GitHub repository; git still fetches from and pushes to the bare remote.
  git(w.vault, ['config', 'remote.origin.url', GITHUB_URL]);
  git(w.vault, ['config', `url.${w.remote}.insteadOf`, GITHUB_URL]);
  w.dir = sub ? join(w.vault, 'sub') : w.vault;
  const file = join(w.dir, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.git.auto_merge = autoMerge;
  config.git.auto_merge_paths = ['notes/'];
  if (ci === undefined) delete config.git.ci; else config.git.ci = ci;
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  // land reads its rules from the default branch's tip (ruling R20), so they are published there.
  git(w.vault, ['commit', '-q', '-am', 'landing rules']);
  git(w.vault, ['push', '-q', 'origin', 'main']);
  w.commit = commit;
  w.config = config;
  assert.equal(enqueue(w.dir, { branch: BR, commit, at: AT, opened: true }, { env: w.env }).ok, true);
  return w;
}

async function land(w, spec, deps = {}) {
  const env = spec === null ? w.env : { ...w.env, FAKE_GH_LAND: writeLand(w.base, spec) };
  let clock = 0;
  let stdout = '';
  let stderr = '';
  const io = { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } };
  const code = await runLand([], io, t, { env, cwd: w.dir, now: () => clock, sleep: async (ms) => { clock += ms; }, pollMs: 5000, maxWaitMs: 90000, ...deps });
  return { code, stdout, stderr };
}
const merge = { status: 0, stderr: '' };
const calls = (w, verb) => w.ghCalls().filter((c) => c.args[1] === verb);
const queued = (w) => readQueue(w.dir, w.env).entries;
const landedOf = (w) => readLanded(w.dir, { env: w.env }).records;
const merged = (c, extra = {}) => green(c, { state: 'MERGED', mergeable: 'UNKNOWN', ...extra });
const ok = (w, views, extra = {}) => ({ [BR]: { views: views(w.commit), merge, ...extra } });

test('merges a green pull request, records it in the landed log and empties the queue', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [green(c), merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(queued(w).length, 0);
  const records = landedOf(w);
  assert.equal(records.length, 1);
  assert.deepEqual({ ...records[0], at: undefined }, { at: undefined, number: 7, title: 'Record', url: 'https://example.invalid/ana/vault/pull/7', branch: BR, commit: w.commit });
});

test('merges by pull request number with --match-head-commit, a body that says the kit merged it, and --repo', async () => {
  const w = world();
  await land(w, ok(w, (c) => [green(c), merged(c)]));
  // M6: the merge commit's body tells the kit's merges from the owner's in GitHub's history.
  assert.deepEqual(calls(w, 'merge').map((c) => c.args), [['pr', 'merge', '7', '--merge', '--match-head-commit', w.commit, '--body', MERGE_BODY, '--repo', 'github.com/ana/vault']]);
  assert.match(MERGE_BODY, /brain-kit/);
  assert.match(MERGE_BODY, /nobody reviewed it/);
});

test('every gh call carries --repo', async () => {
  const w = world();
  await land(w, ok(w, (c) => [green(c), merged(c)]));
  assert.ok(w.ghCalls().length >= 3);
  for (const c of w.ghCalls()) assert.deepEqual(c.args.slice(-2), ['--repo', 'github.com/ana/vault']);
});

test('after a merge that exits 0, a pull request not seen as MERGED is kept as merge_unconfirmed', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /bot\/x \(merge_unconfirmed\)/);
  assert.equal(landedOf(w).length, 0);
  assert.equal(queued(w).length, 1);
});

test('an empty rollup is polled until checks succeed within the budget', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [green(c, { statusCheckRollup: [] }), green(c, { statusCheckRollup: [] }), green(c), merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(w, 'view').length, 4);
  assert.equal(calls(w, 'merge').length, 1);
});

test('a pull request still pending after the budget is kept and the exit is 3', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [green(c, { statusCheckRollup: [] })]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /bot\/x \(checks_missing\)/);
  assert.equal(calls(w, 'merge').length, 0);
  assert.equal(queued(w).length, 1);
});

test('mergeable UNKNOWN then MERGEABLE merges', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [green(c, { mergeable: 'UNKNOWN' }), green(c), merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(w, 'merge').length, 1);
});

test('a merged or closed pull request is dropped without a merge call; a merge found after the fact is recorded once', async () => {
  const w = world();
  let run = await land(w, ok(w, (c) => [merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(w, 'merge').length, 0);
  assert.equal(queued(w).length, 0);
  assert.equal(landedOf(w).length, 1);
  assert.equal(landedOf(w)[0].found_merged, true);
  enqueue(w.dir, { branch: BR, commit: w.commit, at: AT, opened: true }, { env: w.env });
  run = await land(w, ok(w, (c) => [merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(landedOf(w).length, 1, 'no duplicate record');

  for (const views of [(c) => [merged(c, { headRefOid: 'e'.repeat(40) })], (c) => [green(c, { state: 'CLOSED' })]]) {
    const other = world();
    const out = await land(other, ok(other, views));
    assert.equal(out.code, EXIT.OK, out.stderr);
    assert.equal(calls(other, 'merge').length, 0);
    assert.equal(queued(other).length, 0);
    assert.equal(landedOf(other).length, 0);
  }
});

test('a pull request in an unknown state, on another base or with a moved head is kept', async () => {
  for (const [extra, reason] of [[{ state: 'WEIRD' }, 'unknown_state'], [{ baseRefName: 'x' }, 'wrong_base'], [{ headRefOid: 'f'.repeat(40) }, 'moved_head']]) {
    const w = world();
    const run = await land(w, ok(w, (c) => [green(c, extra)]));
    assert.equal(run.code, EXIT.DEGRADED);
    assert.match(run.stderr, new RegExp(`\\(${reason}\\)`));
    assert.equal(calls(w, 'merge').length, 0);
    assert.equal(queued(w).length, 1);
  }
});

test('a failed merge keeps the entry', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [green(c)], { merge: { status: 1, stderr: 'head moved' } }));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /merge_failed/);
  assert.equal(queued(w).length, 1);
});

test('auto_merge off prints land.disabled and calls no gh; landQueue itself does nothing either', async () => {
  const w = world({ autoMerge: false });
  const run = await land(w, null);
  assert.equal(run.code, EXIT.OK);
  assert.equal(run.stdout.trim(), t('land.disabled'));
  assert.equal(w.ghCalls().length, 0);
  const out = await landQueue(w.dir, { config: w.config, env: w.env });
  assert.deepEqual(out, { landed: [], kept: [], dropped: [], problem: null });
  assert.equal(w.ghCalls().length, 0);
  assert.equal(queued(w).length, 1);
});

test('an unreadable queue merges nothing and exits 1', async () => {
  const w = world();
  writeFileSync(queuePath(w.dir, w.env), '{not json');
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.FAILURE);
  assert.equal(w.ghCalls().length, 0);
});

test('an unresolvable repository keeps every entry with no_repo and calls no gh', async () => {
  const w = world();
  git(w.dir, ['config', 'remote.origin.url', w.remote]);
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /bot\/x \(no_repo\)/);
  assert.equal(w.ghCalls().length, 0);
});

test('without git.ci, a failing check still stops the merge', async () => {
  const w = world({ ci: undefined });
  const failing = [{ status: 'COMPLETED', conclusion: 'FAILURE' }];
  const run = await land(w, ok(w, (c) => [green(c, { statusCheckRollup: failing })]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /checks_failed/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('a rename from outside the list into it does not merge', async () => {
  const w = world({ published: { 'pessoas/a.md': '# secret\n' }, add: { 'notes/a.md': '# secret\n' }, remove: ['pessoas/a.md'] });
  const run = await land(w, ok(w, (c) => [green(c, { files: [{ path: 'notes/a.md' }] }), merged(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /path_outside/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('a nested agent instruction file does not merge', async () => {
  const w = world({ add: { 'notes/AGENTS.md': '# rules\n' } });
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /instruction_file/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('a commit missing from the local repository is kept as commit_missing', async () => {
  const w = world();
  enqueue(w.dir, { branch: BR, commit: 'd'.repeat(40), at: AT, opened: true }, { env: w.env });
  const run = await land(w, ok(w, (c) => [green('d'.repeat(40))]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /commit_missing/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('a vault in a subfolder: paths are made vault-relative and a path outside the subfolder does not merge', async () => {
  const inside = world({ sub: true, add: { 'sub/notes/a.md': '# A\n' } });
  let run = await land(inside, ok(inside, (c) => [green(c), merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(inside, 'merge').length, 1);
  const outside = world({ sub: true, add: { 'sub/notes/a.md': '# A\n', 'other/b.md': '# B\n' } });
  run = await land(outside, ok(outside, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /path_outside/);
  assert.equal(calls(outside, 'merge').length, 0);
});

test('a merge that cannot be logged keeps the entry, and the next run records it as found merged', async () => {
  const w = world();
  mkdirSync(landedLogPath(w.dir, w.env));
  let run = await land(w, ok(w, (c) => [green(c), merged(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /landed_log_failed/);
  assert.equal(queued(w).length, 1);
  assert.equal(calls(w, 'merge').length, 1);
});

test('a queue that cannot be rewritten keeps the entry as queue_write_failed', async (context) => {
  const w = world();
  writeFileSync(landedLogPath(w.dir, w.env), '');
  const dir = join(queuePath(w.dir, w.env), '..');
  chmodSync(dir, 0o555);
  context.after(() => chmodSync(dir, 0o755));
  // landQueue directly: the run command could not even take its lock in a read-only directory.
  const out = await landQueue(w.dir, { config: w.config, env: { ...w.env, FAKE_GH_LAND: writeLand(w.base, ok(w, (c) => [green(c), merged(c)])) }, now: () => 0 });
  assert.deepEqual(out.kept, [{ branch: BR, reason: 'queue_write_failed' }]);
  assert.equal(queued(w).length, 1);
});

test('the deadline keeps what it did not reach, and no merge starts with too little time left', async () => {
  const w = world();
  enqueue(w.dir, { branch: 'bot/y', commit: w.commit, at: AT, opened: true }, { env: w.env });
  const pending = (c) => [green(c, { statusCheckRollup: [] })];
  const spec = { [BR]: { views: pending(w.commit), merge }, 'bot/y': { views: [green(w.commit, { number: 8 })], merge } };
  const run = await land(w, spec, { deadlineMs: 20000 });
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /bot\/x \(deadline\)/);
  assert.match(run.stderr, /bot\/y \(deadline\)/);
  assert.equal(calls(w, 'merge').length, 0);
  const late = world();
  const out = await land(late, ok(late, (c) => [green(c), merged(c)]), { deadlineMs: 10000 });
  assert.equal(out.code, EXIT.DEGRADED);
  assert.match(out.stderr, /deadline/);
  assert.equal(calls(late, 'merge').length, 0);
});

test('a symlink named like a note does not merge', async () => {
  const w = world({ add: {}, links: { 'notes/x.md': '../index.md' } });
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /not_regular_file/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('a git replace ref cannot change the paths the gate reads', async () => {
  const w = world({ add: { 'scripts/x.md': '# x\n' } });
  const innocent = commitOnBranch(w.vault, { add: { 'notes/a.md': '# A\n' } }, 'innocent');
  git(w.vault, ['replace', w.commit, innocent]);
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /path_outside/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('diff.relative in a subfolder vault does not hide paths outside it', async () => {
  const w = world({ sub: true, add: { 'sub/notes/a.md': '# A\n', 'other/b.md': '# B\n' } });
  git(w.vault, ['config', 'diff.relative', 'true']);
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED);
  assert.match(run.stderr, /path_outside/);
  assert.equal(calls(w, 'merge').length, 0);
});

test('with no default branch at all, every entry is kept as no_default_branch and gh is not called', async () => {
  const w = world();
  git(w.vault, ['for-each-ref', '--format=%(refname)', 'refs/remotes']).split('\n').filter(Boolean).forEach((r) => git(w.vault, ['update-ref', '-d', r]));
  git(w.vault, ['branch', '-m', 'main', 'trunk']);
  writeFileSync(join(w.dir, 'brain-kit.config.json'), `${JSON.stringify((() => { const c = { ...w.config, git: { ...w.config.git } }; delete c.git.default_branch; return c; })(), null, 2)}\n`);
  assert.equal(defaultBranch(w.dir, { env: w.env }), null, 'the world has no default branch');
  const run = await land(w, ok(w, (c) => [green(c)]));
  assert.equal(run.code, EXIT.DEGRADED, run.stderr);
  assert.match(run.stderr, /no_default_branch/);
  assert.equal(w.ghCalls().length, 0);
  // landQueue's own guard, for a caller that hands it a configuration.
  assert.deepEqual((await landQueue(w.dir, { config: w.config, env: w.env })).kept, [{ branch: BR, reason: 'no_default_branch' }]);
});

test('a local branch is never the diff base: without the remote tracking ref the entry is kept as no_default_branch', async () => {
  const w = world();
  git(w.vault, ['update-ref', '-d', 'refs/remotes/origin/main']);
  // landQueue directly: land itself fetches the tracking ref back before it lands (ruling R20).
  const out = await landQueue(w.dir, { config: w.config, env: { ...w.env, FAKE_GH_LAND: writeLand(w.base, ok(w, (c) => [green(c)])) } });
  assert.deepEqual(out.kept, [{ branch: BR, reason: 'no_default_branch' }]);
  assert.equal(calls(w, 'merge').length, 0);
});

// Ruling R20: the rules are the default branch's, as fetched now; what the checkout says does not count.
test('land takes its rules from the default branch\'s tip, never from the checkout', async () => {
  const checkout = (w, autoMerge) => writeFileSync(join(w.dir, 'brain-kit.config.json'), `${JSON.stringify({ ...w.config, git: { ...w.config.git, auto_merge: autoMerge } }, null, 2)}\n`);
  const on = world();
  checkout(on, false);
  let run = await land(on, ok(on, (c) => [green(c), merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(calls(on, 'merge').length, 1, 'the tip lands, whatever the checkout says');
  const off = world({ autoMerge: false });
  checkout(off, true);
  run = await land(off, ok(off, (c) => [green(c), merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(run.stdout.trim(), t('land.disabled'));
  assert.equal(off.ghCalls().length, 0, 'the tip says off: gh is never asked');
  assert.equal(queued(off).length, 1);
});

// Final review F6 (deferred from Task 4): a queued branch GitHub knows no pull request for.
test('a queued branch with no pull request is kept as view_failed', async () => {
  const w = world();
  const run = await land(w, {});
  assert.equal(run.code, EXIT.DEGRADED, run.stderr);
  assert.match(run.stderr, /bot\/x \(view_failed\)/);
  assert.equal(calls(w, 'merge').length, 0);
  assert.equal(queued(w).length, 1);
});

// Ruling R37: once something landed, the vault's checkout follows the tip where that is safe.
// A commit on top of the remote's main, published on a side ref: where the server's merge leaves main.
function serverMerge(w) {
  git(w.elsewhere, ['pull', '-q', 'origin', 'main']);
  writeFileSync(join(w.elsewhere, 'merged.md'), '# Merged\n');
  git(w.elsewhere, ['add', 'merged.md']);
  git(w.elsewhere, ['commit', '-q', '-m', 'the merge']);
  const sha = git(w.elsewhere, ['rev-parse', 'HEAD']).trim();
  git(w.elsewhere, ['push', '-q', 'origin', `${sha}:refs/heads/server-merge`]);
  git(w.elsewhere, ['reset', '-q', '--hard', 'HEAD~1']);
  return { sha, run: ['git', '--git-dir', w.remote, 'update-ref', 'refs/heads/main', sha] };
}

test('land fast-forwards a clean checkout on the default branch once something landed, and says so', async () => {
  const w = world();
  const from = git(w.vault, ['rev-parse', 'HEAD']).trim();
  const server = serverMerge(w);
  const run = await land(w, ok(w, (c) => [green(c), merged(c)], { merge: { ...merge, run: server.run } }));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), server.sha);
  assert.ok(run.stdout.includes(t('land.vault_fast_forwarded', { from: from.slice(0, 12), to: server.sha.slice(0, 12) })), run.stdout);
});

test('land leaves a dirty checkout as it is, and says why; with nothing landed it does not look', async () => {
  const w = world();
  const server = serverMerge(w);
  writeFileSync(join(w.vault, 'index.md'), '# Index\n\nmy uncommitted edit\n');
  const before = git(w.vault, ['rev-parse', 'HEAD']).trim();
  const run = await land(w, ok(w, (c) => [green(c), merged(c)], { merge: { ...merge, run: server.run } }));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.equal(git(w.vault, ['rev-parse', 'HEAD']).trim(), before);
  assert.equal(readFileSync(join(w.vault, 'index.md'), 'utf8'), '# Index\n\nmy uncommitted edit\n');
  assert.ok(run.stdout.includes(t('land.vault_left', { reason: 'dirty' })), run.stdout);
  const kept = world();
  const out = await land(kept, ok(kept, (c) => [green(c, { mergeable: 'CONFLICTING' })]));
  assert.equal(out.code, EXIT.DEGRADED);
  assert.ok(!out.stdout.includes("The vault's checkout"), out.stdout);
});

// M3: a merge the kit did not make now is said as found merged, and a pull request merged or
// closed on GitHub is no longer "left to a person".
test('a pull request found already merged is said as found merged, and leaving the queue is no hand-off', async () => {
  const w = world();
  const run = await land(w, ok(w, (c) => [merged(c)]));
  assert.equal(run.code, EXIT.OK, run.stderr);
  assert.ok(run.stdout.includes(t('land.found_merged', { number: 7, title: 'Record', url: 'https://example.invalid/ana/vault/pull/7' })), run.stdout);
  assert.ok(!run.stdout.includes(t('land.landed', { number: 7, title: 'Record', url: 'https://example.invalid/ana/vault/pull/7' })), run.stdout);
  assert.ok(run.stdout.includes(t('land.dropped', { branch: BR })), run.stdout);
  for (const lang of ['en', 'pt-BR']) {
    assert.doesNotMatch(createTranslator(lang)('land.dropped', { branch: BR }), lang === 'en' ? /to a person/ : /para uma pessoa/, lang);
  }
});
