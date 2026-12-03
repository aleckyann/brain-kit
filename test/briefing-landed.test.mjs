// The `landed` briefing block: what the kit merged since the previous
// briefing, what it still holds, and the cursor `prompt briefing` writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { landedFacts } from '../src/briefing/facts.mjs';
import { appendLanded, enqueue, landedLogPath } from '../src/landing/queue.mjs';
import { briefingBlocks, renderBlocks } from '../src/briefing/blocks.mjs';
import { createTranslator } from '../src/lang.mjs';
import { runPrompt } from '../src/commands/prompt.mjs';
import { loadConfig } from '../src/config.mjs';
import { KIT_ROOT } from '../src/version.mjs';

const NOW = new Date('2026-12-02T12:00:00Z');
const ENV = { ...process.env };

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bk-landed-')));
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).status, 0);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  const state = join(dir, 'state');
  mkdirSync(state);
  return { dir, state };
}

const rec = (number, at, extra = {}) => ({ at, number, title: `curation ${number}`, url: `https://example.invalid/pr/${number}`, branch: `curador/${number}`, commit: 'b'.repeat(40), ...extra });
const facts = ({ dir, state }) => landedFacts({ root: dir, stateDir: state, now: NOW, env: ENV });

test('landed lists the landed log since the cursor', () => {
  const r = repo();
  appendLanded(r.dir, rec(1, '2026-12-01T08:00:00.000Z'));
  appendLanded(r.dir, rec(2, '2026-12-02T08:00:00.000Z'));
  writeFileSync(join(r.state, 'briefing-cursor.json'), JSON.stringify({ landedUntil: '2026-12-01T20:00:00.000Z' }));
  const got = facts(r);
  assert.equal(got.since, '2026-12-01T20:00:00.000Z');
  assert.deepEqual(got.records.map((x) => x.number), [2]);
  assert.equal(got.problem, null);
});

test('landed with no cursor looks back 24 hours, and with nothing landed says none', () => {
  const r = repo();
  appendLanded(r.dir, rec(1, '2026-11-30T08:00:00.000Z'));
  const got = facts(r);
  assert.equal(got.since, '2026-12-01T12:00:00.000Z');
  assert.deepEqual(got.records, []);
  for (const lang of ['en', 'pt-BR']) {
    const config = JSON.parse(readFileSync(join(KIT_ROOT, 'lang', lang, 'config.defaults.json'), 'utf8'));
    config.lang = lang;
    const { blocks, problems } = briefingBlocks({ ...config, briefing: { ...config.briefing, blocks: ['landed'] } }, r.dir);
    const t = createTranslator(lang);
    const text = renderBlocks({ blocks, problems, facts: { landed: got, pending: { overdue: [], today: [], upcoming: [], undated: [], problems: [] } }, config, root: r.dir, t, kit: 'kit', log: 'log.md' });
    assert.ok(text.includes(t('briefing.landed_none')), lang);
  }
});

test('landed names the branches the queue still holds', () => {
  const r = repo();
  enqueue(r.dir, { branch: 'curador/held', commit: 'c'.repeat(40), at: '2026-12-02T10:00:00.000Z', opened: true });
  // Ruling R40: each with its reason, null when no record names one.
  assert.deepEqual(facts(r).pending, [{ branch: 'curador/held', reason: null }]);
});

test('a corrupt landed log is said, not hidden', () => {
  const r = repo();
  appendLanded(r.dir, rec(1, '2026-12-02T08:00:00.000Z'));
  appendFileSync(landedLogPath(r.dir, ENV), 'not json\n');
  const got = facts(r);
  assert.equal(got.records.length, 1);
  assert.equal(got.problem, 'corrupt_lines:1');
});

test('landed never throws on an unreadable log', () => {
  const r = repo();
  appendLanded(r.dir, rec(1, '2026-12-02T08:00:00.000Z'));
  chmodSync(landedLogPath(r.dir, ENV), 0o000);
  const got = facts(r);
  chmodSync(landedLogPath(r.dir, ENV), 0o600);
  if (process.getuid?.() !== 0) assert.match(got.problem, /^unreadable:/);
});

function promptWorld() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'bk-landed-vault-')));
  const vault = join(base, 'vault');
  const env = { ...process.env, BRAIN_KIT_STATE_DIR: join(base, 'state'), HOME: join(base, 'home'), TZ: 'UTC' };
  mkdirSync(join(base, 'home'));
  const init = spawnSync(process.execPath, [join(KIT_ROOT, 'bin', 'brain-kit.mjs'), 'init', vault, '--yes', '--lang', 'en'], { encoding: 'utf8', env, cwd: base });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const cursorFile = join(base, 'state', 'briefing-cursor.json');
  const run = async (now) => {
    let out = '';
    const io = { stdout: { write: (c) => { out += c; return true; } }, stderr: { write: () => true } };
    await runPrompt(['briefing', '--vault', vault], io, createTranslator('en'), { cwd: base, env, now, facts: { findExecutable: () => null } });
    return out;
  };
  return { base, vault, env, cursorFile, run };
}

test('prompt briefing writes the cursor and the next briefing starts after it', async () => {
  const w = promptWorld();
  appendLanded(w.vault, rec(5, '2026-12-02T09:00:00.000Z'));
  const first = await w.run(NOW);
  assert.ok(first.includes('curation 5'));
  assert.equal(JSON.parse(readFileSync(w.cursorFile, 'utf8')).landedUntil, NOW.toISOString());
  // Inside 24 hours of the record: only the cursor can exclude it.
  const second = await w.run(new Date('2026-12-02T20:00:00Z'));
  assert.ok(!second.includes('curation 5'));
  assert.ok(loadConfig(w.vault).briefing.blocks.includes('landed'));
});

test('a corrupt line does not freeze the cursor', async () => {
  const w = promptWorld();
  appendLanded(w.vault, rec(5, '2026-12-02T09:00:00.000Z'));
  appendFileSync(landedLogPath(w.vault, ENV), 'not json\n');
  assert.ok((await w.run(NOW)).includes('curation 5'));
  assert.ok(existsSync(w.cursorFile));
  assert.ok(!(await w.run(new Date('2026-12-02T20:00:00Z'))).includes('curation 5'));
});

test('an unreadable log holds the cursor', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads anything');
  const w = promptWorld();
  appendLanded(w.vault, rec(5, '2026-12-02T09:00:00.000Z'));
  const file = landedLogPath(w.vault, ENV);
  chmodSync(file, 0o000);
  try {
    await w.run(NOW);
  } finally {
    chmodSync(file, 0o600);
  }
  assert.ok(!existsSync(w.cursorFile));
});

test('a vault whose block list lacks landed writes no cursor', async () => {
  const w = promptWorld();
  const file = join(w.vault, 'brain-kit.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.briefing.blocks = config.briefing.blocks.filter((id) => id !== 'landed');
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  await w.run(NOW);
  assert.ok(!existsSync(w.cursorFile));
});

// Ruling R39: the landed block says when the meeting routine has read nothing for a day.
const intradayRun = (state, fields) => writeFileSync(join(state, 'last-run-intraday.json'), JSON.stringify({ at: '2026-12-02T11:00:00.000Z', outcome: 'failed', reason: null, landed: [], queued: [], needsPerson: [], ...fields }));
const ROUTINE_ON = { intraday: { enabled: true }, vault: { timezone: 'UTC' } };

test('landed says when the meeting routine has read nothing for more than 24 hours, in both packs', () => {
  const r = repo();
  intradayRun(r.state, { lastGoodAt: '2026-12-01T10:00:00.000Z' });
  const got = landedFacts({ root: r.dir, stateDir: r.state, now: NOW, env: ENV, config: ROUTINE_ON });
  assert.deepEqual(got.silent, { since: '2026-12-01T10:00:00.000Z', outcome: 'failed' });
  for (const lang of ['en', 'pt-BR']) {
    const config = JSON.parse(readFileSync(join(KIT_ROOT, 'lang', lang, 'config.defaults.json'), 'utf8'));
    config.lang = lang;
    config.vault.timezone = 'UTC';
    const { blocks, problems } = briefingBlocks({ ...config, briefing: { ...config.briefing, blocks: ['landed'] } }, r.dir);
    const t = createTranslator(lang);
    const text = renderBlocks({ blocks, problems, facts: { landed: got, pending: { overdue: [], today: [], upcoming: [], undated: [], problems: [] } }, config, root: r.dir, t, kit: 'kit', log: 'log.md' });
    assert.ok(text.includes(t('briefing.landed_silent', { since: '01/12/2026 10:00', outcome: 'failed' })), `${lang}: ${text}`);
  }
});

test('landed says nothing of the routine within 24 hours or with it off; with no good run ever, since its first record', () => {
  const r = repo();
  intradayRun(r.state, { lastGoodAt: '2026-12-01T13:00:00.000Z' });
  assert.equal(landedFacts({ root: r.dir, stateDir: r.state, now: NOW, env: ENV, config: ROUTINE_ON }).silent, null);
  intradayRun(r.state, { lastGoodAt: '2026-11-01T13:00:00.000Z' });
  assert.equal(landedFacts({ root: r.dir, stateDir: r.state, now: NOW, env: ENV, config: { intraday: { enabled: false } } }).silent, null);
  assert.equal(facts(r).silent, null, 'no configuration handed in: the routine is not on');
  intradayRun(r.state, { lastGoodAt: null, firstAt: '2026-11-30T09:00:00.000Z', outcome: 'connector_missing' });
  assert.deepEqual(landedFacts({ root: r.dir, stateDir: r.state, now: NOW, env: ENV, config: ROUTINE_ON }).silent, { since: '2026-11-30T09:00:00.000Z', outcome: 'connector_missing' });
  const none = repo();
  assert.equal(landedFacts({ root: none.dir, stateDir: none.state, now: NOW, env: ENV, config: ROUTINE_ON }).silent, null, 'no record yet: nothing to say');
});

// Ruling R40: a held pull request shows the reason the most recent record gives it.
function renderLanded(landed, lang) {
  const config = JSON.parse(readFileSync(join(KIT_ROOT, 'lang', lang, 'config.defaults.json'), 'utf8'));
  config.lang = lang;
  config.vault.timezone = 'UTC';
  const { blocks, problems } = briefingBlocks({ ...config, briefing: { ...config.briefing, blocks: ['landed'] } }, '/nowhere');
  return renderBlocks({ blocks, problems, facts: { landed, pending: { overdue: [], today: [], upcoming: [], undated: [], problems: [] } }, config, root: '/nowhere', t: createTranslator(lang), kit: 'kit', log: 'log.md' });
}

test('landed gives each held branch the reason of the most recent record that names it', () => {
  const r = repo();
  for (const branch of ['curador/held', 'curador/routine', 'curador/quiet']) {
    enqueue(r.dir, { branch, commit: 'c'.repeat(40), at: '2026-12-02T08:00:00.000Z', opened: true });
  }
  // The daily round started at 09:30 and closed its landing 30 minutes later.
  writeFileSync(join(r.state, 'last-run.json'), JSON.stringify({
    at: '2026-12-02T09:30:00.000Z', durationMs: 1800000, landing: {
      start: { landed: [], kept: [{ branch: 'curador/held', reason: 'checks_pending' }], dropped: [], problem: null },
      end: { landed: [], kept: [{ branch: 'curador/held', reason: 'checks_failed' }], dropped: [], problem: null },
    },
  }));
  // The meeting routine's last close, at 09:45 and so before the round's closing landing.
  writeFileSync(join(r.state, 'last-run-intraday.json'), JSON.stringify({
    at: '2026-12-02T09:45:00.000Z', outcome: 'captured', reason: null, landed: [], queued: ['curador/held', 'curador/routine'], needsPerson: [],
    kept: [{ branch: 'curador/held', reason: 'view_failed' }, { branch: 'curador/routine', reason: 'conflicting' }],
  }));
  const got = facts(r);
  assert.deepEqual(got.pending, [
    { branch: 'curador/held', reason: 'checks_failed' },
    { branch: 'curador/routine', reason: 'conflicting' },
    { branch: 'curador/quiet', reason: null },
  ]);
  for (const lang of ['en', 'pt-BR']) {
    const t = createTranslator(lang);
    const text = renderLanded(got, lang);
    assert.ok(text.includes(t('briefing.landed_pending_reason', { branch: 'curador/held', reason: 'checks_failed' })), `${lang}: ${text}`);
    assert.ok(text.includes(t('briefing.landed_pending', { branch: 'curador/quiet' })), lang);
  }
});

test('a record of the meeting routine without kept entries still gives its reasons through needsPerson', () => {
  const r = repo();
  enqueue(r.dir, { branch: 'curador/red', commit: 'c'.repeat(40), at: '2026-12-02T08:00:00.000Z', opened: true });
  writeFileSync(join(r.state, 'last-run-intraday.json'), JSON.stringify({ at: '2026-12-02T09:45:00.000Z', outcome: 'captured', reason: null, landed: [], queued: ['curador/red'], needsPerson: ['curador/red:checks_failed'] }));
  assert.deepEqual(facts(r).pending, [{ branch: 'curador/red', reason: 'checks_failed' }]);
});

// M3: a pull request found already merged (by a person, or a merge whose answer was lost) is never "merged by the kit".
test('landed says a pull request found merged as found merged, never as merged by the kit', () => {
  const r = repo();
  appendLanded(r.dir, rec(6, '2026-12-02T08:00:00.000Z', { found_merged: true }));
  appendLanded(r.dir, rec(7, '2026-12-02T09:00:00.000Z'));
  const got = facts(r);
  for (const lang of ['en', 'pt-BR']) {
    const t = createTranslator(lang);
    const text = renderLanded(got, lang);
    assert.ok(text.includes(t('briefing.landed_found_merged', { number: 6, title: 'curation 6', url: 'https://example.invalid/pr/6' })), `${lang}: ${text}`);
    assert.ok(!text.includes(t('briefing.landed_item', { number: 6, title: 'curation 6', url: 'https://example.invalid/pr/6' })), lang);
    assert.ok(text.includes(t('briefing.landed_item', { number: 7, title: 'curation 7', url: 'https://example.invalid/pr/7' })), lang);
  }
});
