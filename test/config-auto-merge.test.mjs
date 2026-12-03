import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KIT_ROOT } from '../src/version.mjs';
import { validateConfig, autoMergePathProblems } from '../src/config.mjs';

const base = () => JSON.parse(readFileSync(join(KIT_ROOT, 'test', 'fixtures', 'config', 'valid.json'), 'utf8'));
const intraday = (extra = {}) => ({
  enabled: true, schedule: '*/15 7-21 * * *', prompt: '.brain-kit/prompts/intraday.md', signature: 'Meeting routine',
  start_day: '2026-12-02', scope: 'all', read_transcript: 'ambiguity', max_meetings: 6, ...extra,
});

test('the new keys validate when well formed', () => {
  const config = base();
  config.git.auto_merge = true;
  // The fixture's log, memory/log.md, sits inside the list (R43).
  config.git.auto_merge_paths = ['memory/', 'index.md'];
  config.curate.worktree = true;
  config.intraday = intraday();
  assert.deepEqual(validateConfig(config), []);
});

test('auto_merge_paths refuses protected paths, absolute paths, .. and non-markdown files', () => {
  const bad = ['scripts/', '.github/', '.brain-kit/', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '/etc/x.md', '../x.md', 'memoria/a/../../x.md', 'notes.txt'];
  for (const [i, entry] of bad.entries()) {
    const problems = autoMergePathProblems(['memoria/', entry]);
    assert.equal(problems.length, 1, entry);
    assert.match(problems[0], /^\$\.git\.auto_merge_paths\[1\]: /, entry);
    const config = base();
    config.git.auto_merge_paths = [entry];
    assert.equal(validateConfig(config).filter((e) => e.includes('auto_merge_paths[0]')).length, 1, `${i} ${entry}`);
  }
});

test('auto_merge_paths accepts memoria/, index.md and nucleo/ritmo-semanal.md', () => {
  assert.deepEqual(autoMergePathProblems(['memoria/', 'index.md', 'nucleo/ritmo-semanal.md']), []);
});

test('intraday enabled without start_day is refused', () => {
  const config = base();
  config.intraday = intraday({ start_day: null });
  assert.ok(validateConfig(config).some((e) => e.startsWith('$.intraday.start_day')));
  config.intraday = intraday({ start_day: '02/12/2026' });
  assert.ok(validateConfig(config).some((e) => e.startsWith('$.intraday.start_day')));
});

// R43: auto-merge off is the brake, never an invalid configuration (prompt intraday
// stops with auto_merge_off at run time); the routine with auto-merge on must be able
// to land its own captures, so the log sits inside auto_merge_paths.
test('intraday enabled with git.auto_merge absent or false is valid: the brake is a run-time stop', () => {
  for (const autoMerge of [undefined, false]) {
    const config = base();
    if (autoMerge === undefined) delete config.git.auto_merge;
    else config.git.auto_merge = autoMerge;
    config.intraday = intraday();
    assert.deepEqual(validateConfig(config), [], String(autoMerge));
  }
});

test('intraday and auto-merge on need the log inside auto_merge_paths, and the message names both', () => {
  for (const paths of [undefined, [], ['notes/'], ['memory'], ['memory/log.md.bak.md'], ['memoria/']]) {
    const config = base();
    config.git.auto_merge = true;
    if (paths !== undefined) config.git.auto_merge_paths = paths;
    config.intraday = intraday();
    const problems = validateConfig(config).filter((e) => e.startsWith('$.intraday.enabled'));
    assert.equal(problems.length, 1, JSON.stringify(paths));
    assert.match(problems[0], /taxonomy\.log \(memory\/log\.md\)/);
    assert.match(problems[0], /git\.auto_merge_paths/);
  }
  for (const paths of [['memory/'], ['memory/log.md'], ['index.md', 'memory/']]) {
    const config = base();
    config.git.auto_merge = true;
    config.git.auto_merge_paths = paths;
    config.intraday = intraday();
    assert.deepEqual(validateConfig(config), [], JSON.stringify(paths));
  }
  const off = base();
  off.git.auto_merge = true;
  off.git.auto_merge_paths = ['notes/'];
  off.intraday = intraday({ enabled: false });
  assert.deepEqual(validateConfig(off), [], 'a routine turned off puts no rule on the list');
});

test('a schedule that is not five cron fields is refused', () => {
  const config = base();
  config.intraday = intraday({ schedule: '*/15 7-21 * *' });
  assert.ok(validateConfig(config).some((e) => e.startsWith('$.intraday.schedule')));
});
