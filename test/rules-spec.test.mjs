// The Open Knowledge Format ruler: the rules fixed by the specification
// itself, as opposed to any single vault's house style (that ruler is
// src/rules/house.mjs, a later task). Every rule here is data, not a
// branch of a big if/else chain: an object with a stable id, the section
// of the format it comes from, and a check function, so the runner can
// iterate the array and a future suppression list can name one rule
// without touching the others.
//
// This module never calls walkVault: the validate command walks the
// vault exactly once and hands both rulers the same `files` and
// `context`, so the two rulers can never disagree about what the vault
// contains (see src/vault.mjs's own header for the defect this removes).
// These tests build that same shape by hand, from an in-memory map of
// path to content, so a test never depends on walkVault's own behaviour
// either: only makeVault (for the malformed-file tests, where real bytes
// on disk matter) reaches the filesystem at all.
//
// The reader contract this ruler leans on throughout: null means a key is
// ABSENT (most rules here simply skip, since the trust-signal fields are
// only checked "when present"; type-required is the one exception, since
// type is unconditionally required); undefined means the key is PRESENT
// but written in a shape src/frontmatter.mjs's regular-expression readers
// cannot see, and must never be reported as missing, since the field is
// plainly on a human's screen. Every rule below that reads a mapping,
// entries or a scalar (all but index-no-frontmatter and log-format, which
// work from raw text and headings instead) is tested for both.
//
// A finding is identified by the PAIR of ruler and id, never by id alone,
// so every filter below matches on `f.ruler === 'spec' && f.id === '...'`
// rather than id alone, and a dedicated test pins down that every finding
// this module produces carries `ruler: 'spec'` explicitly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { walkVault } from '../src/vault.mjs';
import { SPEC_RULES, runSpecRules } from '../src/rules/spec.mjs';
import { createTranslator } from '../src/lang.mjs';
import { makeVault } from './helpers/vault-fixture.mjs';

// A finding carries a message KEY and PARAMS, never a formed sentence
// (see src/rules/spec.mjs's own header): the pack is rendered here,
// once, for every test below that used to read finding.message
// directly, so this file keeps asserting on rendered English text
// without the rule module ever building that text itself. `en` is
// this file's own fixed rendering language, independent of whatever
// language a given test's vault happens to declare.
const englishFor = createTranslator('en');
function renderedMessage(finding) {
  return englishFor(finding.messageKey, finding.params ?? {});
}

// --- test scaffolding --------------------------------------------------------

// Builds the exact { files, context } pair the real validate command (a
// later task) will hand to a ruler, from an in-memory map of vault-relative
// path to file content: `files` is the sorted markdown subset, and
// `context.readFile` mimics the ruler contract's own normalisation
// (stripping a leading byte-order mark and any carriage return) so a rule
// never has to special-case Windows line endings itself. Nothing here
// calls walkVault; the walk is exactly what this helper stands in for.
function rulerArgsFor(fileContents) {
  const paths = Object.keys(fileContents).sort();
  const files = paths.filter((p) => p.endsWith('.md'));
  const cache = new Map();
  const context = {
    root: '/fake-vault',
    config: {},
    all: new Set(paths),
    readFile(relPath) {
      if (!cache.has(relPath)) {
        if (!(relPath in fileContents)) throw new Error(`test double: no fixture content for ${relPath}`);
        let text = fileContents[relPath];
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        text = text.replace(/\r\n?/g, '\n');
        cache.set(relPath, text);
      }
      return cache.get(relPath);
    },
  };
  return { files, context };
}

function findingsFor(fileContents) {
  const { files, context } = rulerArgsFor(fileContents);
  return runSpecRules(files, context);
}

// A second scaffold, used only by the malformed-input tests below: it
// writes real files to a real temporary directory through makeVault and
// walks them for real through walkVault, so "a rule must never throw" is
// proven against actual bytes on disk read through the actual walk, not
// only against a hand-built in-memory map.
function findingsForRealVault(fileContents) {
  const root = makeVault({ files: fileContents });
  const config = loadConfig(root);
  const all = walkVault(root, config, { all: true });
  const files = all.filter((p) => p.endsWith('.md'));
  const cache = new Map();
  const context = {
    root,
    config,
    all: new Set(all),
    readFile(relPath) {
      if (!cache.has(relPath)) {
        let text = readFileSync(join(root, relPath), 'utf8');
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        text = text.replace(/\r\n?/g, '\n');
        cache.set(relPath, text);
      }
      return cache.get(relPath);
    },
  };
  return runSpecRules(files, context);
}

// One clean note that satisfies every rule at once, including the
// case that matters most: stale_after as a datetime WITH AN OFFSET, which
// is exactly the shape the original validator failed under a [spec]
// label even though the canonical format accepts it. Every per-rule
// violation test below takes this exact text and changes only the one
// field its rule cares about, so the "almost identical shape that must
// not produce a finding" is never far from the shape that must.
const CLEAN_NOTE = [
  '---',
  'type: person',
  'generated: { by: human:ana, at: 2026-09-18T09:30:00Z }',
  'verified: { by: human:ana, at: 2026-09-18T10:00:00Z }',
  'status: stable # confirmed after the latest review',
  'stale_after: 2026-12-18T00:00:00-03:00',
  'sources:',
  '  - resource: https://example.com/ana',
  '---',
  '# Ana',
  '',
  'An example person.',
  '',
].join('\n');

// Broadened in fix round 1: this is the only test certifying the absence
// of a false positive across every rule AT ONCE, and a narrower one
// (a single field-free log) would not have caught any of the three
// review findings that live in this exact area (a fenced heading/date
// pair read as real, a comment in the root index read as a declaration,
// a trailing comment on a scalar read as an unreadable fold). The fence
// below sandwiches its decoy heading and its decoy, out-of-order date
// between two real, correctly ordered ones on purpose, so a regression
// back to reading it would surface as a finding right here, not only in
// the dedicated fence test.
const CLEAN_LOG = [
  '## 2026-09-18',
  '',
  'Second entry, most recent.',
  '',
  'Example of what a log entry looks like, shown for documentation,',
  'never read as a real heading or a real date:',
  '',
  '```',
  '## not a real heading, just an example',
  '## 2099-01-01',
  '```',
  '',
  '## 2026-09-17',
  '',
  'First entry.',
  '',
].join('\n');

function cleanVaultFiles() {
  return {
    // A comment annotating okf_version, not a declaration: index-no-frontmatter
    // must not confuse the two (fix round 1).
    'index.md': '---\n# a note for humans about this key, not a declaration\nokf_version: "0.2"\n---\n# Welcome\n',
    'memory/log.md': CLEAN_LOG,
    'people/ana.md': CLEAN_NOTE,
  };
}

function isSpec(id) {
  return (f) => f.ruler === 'spec' && f.id === id;
}

// --- the clean baseline -------------------------------------------------------

test('a vault where every note satisfies every rule, the root index carries no frontmatter, and the log is well formed produces no findings at all', () => {
  assert.deepEqual(findingsFor(cleanVaultFiles()), []);
});

// --- SPEC_RULES and runSpecRules: shape and the ruler+id identity -------------

test('SPEC_RULES is a plain array of eleven rule objects, each with a stable id and a section string, and a check function', () => {
  assert.ok(Array.isArray(SPEC_RULES));
  assert.deepEqual(
    SPEC_RULES.map((rule) => rule.id),
    [
      'type-required',
      'index-no-frontmatter',
      'log-format',
      'generated-actor',
      'verified-events',
      'status-enum',
      'stale-after-format',
      'sources-resource',
      'superseded-by',
      'unique-keys',
      'yaml-plain-colon',
    ],
  );
  for (const rule of SPEC_RULES) {
    assert.equal(typeof rule.id, 'string');
    assert.equal(typeof rule.section, 'string');
    assert.ok(rule.section.length > 0);
    assert.equal(typeof rule.check, 'function');
  }
});

// The level belongs to the CHECK, not to the rule (fix round 3): log-format
// emits both a 'must' and a 'should' finding, so it carries no level of its
// own. type-required is 'should' (section 3.2), and its one 'must' finding,
// a block that is never closed, sets its own.
test('index-no-frontmatter and yaml-plain-colon are must-level, log-format carries no single level, and every other rule is should-level', () => {
  const levelById = Object.fromEntries(SPEC_RULES.map((rule) => [rule.id, rule.level]));
  assert.deepEqual(levelById, {
    'type-required': 'should',
    'index-no-frontmatter': 'must',
    'log-format': undefined,
    'generated-actor': 'should',
    'verified-events': 'should',
    'status-enum': 'should',
    'stale-after-format': 'should',
    'sources-resource': 'should',
    'superseded-by': 'should',
    'unique-keys': 'should',
    'yaml-plain-colon': 'must',
  });
});

test('every finding carries the same level its rule does', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/index.md': '---\ntitle: an index with frontmatter, a must-level problem\n---\n# People\n',
    'people/should-violation.md': CLEAN_NOTE.replace('status: stable # confirmed after the latest review', 'status: pending'),
  };
  const findings = findingsFor(files);
  const must = findings.filter((f) => isSpec('index-no-frontmatter')(f) && f.file === 'people/index.md');
  const should = findings.filter((f) => isSpec('status-enum')(f) && f.file === 'people/should-violation.md');
  assert.equal(must.length, 1);
  assert.equal(must[0].level, 'must');
  assert.equal(should.length, 1);
  assert.equal(should[0].level, 'should');
});

test('every finding carries ruler "spec" explicitly, a check naming its own assertion, and the full Finding shape, since a finding is identified by the (ruler, id, check) triple and never by id alone', () => {
  const files = { ...cleanVaultFiles(), 'people/bad.md': 'no frontmatter at all here\n' };
  const findings = findingsFor(files);
  assert.ok(findings.length > 0, 'the fixture must produce at least one real finding for this assertion to mean anything');
  for (const finding of findings) {
    assert.equal(finding.ruler, 'spec');
    assert.deepEqual(
      Object.keys(finding).sort(),
      ['absence', 'check', 'deviationEligible', 'file', 'id', 'level', 'line', 'messageKey', 'params', 'ruler', 'section', 'unreadable'],
    );
    // The three booleans are always present, never sometimes: a
    // consumer (and the house ruler's deviation step) must never have to
    // tell `false` apart from "this ruler forgot to set it".
    for (const flag of ['absence', 'deviationEligible', 'unreadable']) assert.equal(typeof finding[flag], 'boolean', flag);
    assert.equal(typeof finding.check, 'string');
    assert.ok(finding.check.length > 0);
  }
});

// The two self-describing flags, at EVERY site in this ruler that sets
// one, pinned as exact sets so that dropping the flag from any single
// findings.push changes the set and fails here. They are set where the
// finding is built, and that is the point: the invariant they serve ("a
// downgrade may never reach a finding about something being ABSENT",
// see src/rules/house.mjs) was guarded first by a check's name and then
// by matching the finding's own rendered message against a phrase, and
// task 8 then moved every message into a translation file. A tool must
// not infer its own semantics from its own prose.
test('every finding this ruler raises about something ABSENT carries absence, every finding it raises about a shape it could not read carries unreadable and the should tier, and no finding carries both', () => {
  const files = {
    'index.md': '# Welcome\n',
    'notes/no-frontmatter.md': 'Just a body, no frontmatter at all.\n',
    'notes/no-type-key.md': '---\nstatus: stable\n---\nBody.\n',
    'notes/empty-type.md': '---\ntype:\n---\nBody.\n',
    'notes/no-actor.md': '---\ntype: note\ngenerated: { by: , at: 2026-09-18T09:30:00Z }\n---\nBody.\n',
    'notes/no-events.md': '---\ntype: note\nverified:\n---\nBody.\n',
    'notes/blank-event.md': '---\ntype: note\nverified: { by: , at: }\n---\nBody.\n',
    'notes/no-resource.md': '---\ntype: note\nsources:\n  - resource:\n---\nBody.\n',
    // One note, seven block-scalar headers: every reader in
    // src/frontmatter.mjs declines this shape, so this single file
    // reaches every shape-readable push in this file.
    'notes/unreadable.md': '---\ntype: >\ngenerated: |\nverified: |\nstatus: >\nstale_after: |\nsources: >\nsuperseded_by: |\n---\nBody.\n',
  };
  const findings = findingsFor(files);
  const pairs = (predicate) => [...new Set(findings.filter(predicate).map((f) => `${f.id}/${f.check}`))].sort();

  assert.deepEqual(pairs((f) => f.absence), [
    'generated-actor/actor-present',
    'sources-resource/entry-resource',
    'type-required/type-non-empty',
    'type-required/type-present',
    'verified-events/event-actor',
    'verified-events/event-timestamp-present',
    'verified-events/has-events',
  ]);

  assert.deepEqual(pairs((f) => f.unreadable), [
    'generated-actor/shape-readable',
    'sources-resource/shape-readable',
    'stale-after-format/shape-readable',
    'status-enum/shape-readable',
    'superseded-by/shape-readable',
    'type-required/shape-readable',
    'verified-events/shape-readable',
  ]);

  // The paired negative, from the same run: a finding about something
  // present and merely malformed claims neither flag.
  const malformed = findings.filter((f) => f.id === 'generated-actor' && f.check === 'timestamp-form');
  for (const finding of malformed) {
    assert.equal(finding.absence, false);
    assert.equal(finding.unreadable, false);
  }

  for (const finding of findings) {
    assert.ok(!(finding.absence && finding.unreadable), `${finding.id}/${finding.check} claims both absence and unreadable`);
    if (finding.unreadable) assert.equal(finding.level, 'should', 'a could-not-read finding never claims the must tier');
    if (finding.absence) assert.equal(finding.deviationEligible, false, 'an absence is never eligible for the timestamp deviation');
  }
});

// One rule id carries several checks with different meanings
// (generated-actor's actor-present and timestamp-form), so `check` must
// distinguish them even though both share the same id: a filter that
// only matches `id === 'generated-actor'` would reach a missing-actor
// finding while meaning to touch only a timestamp-shaped one, which is
// the exact defect the house ruler's timestamp deviation step had before
// this field existed.
test('check is unique within a rule that emits more than one, so a downstream step can select one specific assertion without reaching the others', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/bad-generated.md': CLEAN_NOTE.replace('generated: { by: human:ana, at: 2026-09-18T09:30:00Z }', 'generated: { by: , at: not-a-datetime }'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('generated-actor')(f) && f.file === 'people/bad-generated.md');
  assert.deepEqual(findings.map((f) => f.check).sort(), ['actor-present', 'timestamp-form']);
});

test('a single note can collect findings from more than one rule at once, each correctly identified by its own id', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/many-problems.md': CLEAN_NOTE.replace('type: person', 'type:').replace('status: stable', 'status: pending'),
  };
  const findings = findingsFor(files).filter((f) => f.file === 'people/many-problems.md');
  assert.deepEqual(findings.map((f) => f.id).sort(), ['status-enum', 'type-required']);
  for (const finding of findings) assert.equal(finding.ruler, 'spec');
});

// --- type-required ------------------------------------------------------------

// Fix round 3: a well-formed frontmatter block that simply has no type
// key is the commonest way this rule fires, and it used to say the file
// "has no frontmatter at all", which is false when the block parses
// fine and just lacks the one key. Both messages checked against each
// other here, not just each against a shared /required/ regex, since
// that regex is exactly loose enough to have hidden this bug for two
// fix rounds.
test('type-required flags a note with no frontmatter at all and, separately, one whose frontmatter has no type key, with two different messages, but allows one with a non-empty type', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-frontmatter.md': 'Just prose, no frontmatter.\n',
    'people/no-type-key.md': '---\ndescription: has frontmatter but no type\n---\nBody.\n',
  };
  const findings = findingsFor(files);

  const noFrontmatter = findings.filter((f) => isSpec('type-required')(f) && f.file === 'people/no-frontmatter.md');
  assert.equal(noFrontmatter.length, 1);
  assert.equal(noFrontmatter[0].line, null);
  assert.equal(noFrontmatter[0].level, 'should'); // section 3.2: not a concept, so a warning, not a non-conformance
  assert.match(renderedMessage(noFrontmatter[0]), /no frontmatter at all/);

  const noTypeKey = findings.filter((f) => isSpec('type-required')(f) && f.file === 'people/no-type-key.md');
  assert.equal(noTypeKey.length, 1);
  assert.equal(noTypeKey[0].line, null);
  assert.equal(noTypeKey[0].level, 'should');
  assert.match(renderedMessage(noTypeKey[0]), /required/);
  assert.ok(!/no frontmatter at all/.test(renderedMessage(noTypeKey[0])), 'a well-formed block with no type key must not be told it has no frontmatter at all');

  assert.deepEqual(findings.filter((f) => f.file === 'people/ana.md'), []);
});

// Fix round 1: an unterminated frontmatter block used to report "type is
// required but missing" even though a type line sits in plain sight
// inside the never-closed block, which is the precise confident-wrong
// finding this whole module exists to avoid. Paired against a file whose
// frontmatter DOES close and genuinely has no type key, which must still
// say "missing", not the new unterminated-block message.
test('type-required never says a type is missing when its frontmatter is merely unterminated, but still says missing for a properly closed block with no type key', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/unterminated.md': '---\ntype: note\ndescription: this block never closes\n',
    'people/closed-no-type.md': '---\ndescription: this block closes but has no type\n---\nBody.\n',
  };
  const findings = findingsFor(files);

  const unterminated = findings.filter((f) => isSpec('type-required')(f) && f.file === 'people/unterminated.md');
  assert.equal(unterminated.length, 1);
  assert.ok(!/missing/.test(renderedMessage(unterminated[0])), 'must not claim the type is missing when it is plainly on screen');
  assert.match(renderedMessage(unterminated[0]), /never closed|not closed/);
  assert.equal(unterminated[0].level, 'must'); // section 11.1: this block does not parse

  const closed = findings.filter((f) => isSpec('type-required')(f) && f.file === 'people/closed-no-type.md');
  assert.equal(closed.length, 1);
  assert.match(renderedMessage(closed[0]), /missing/);
});

test('type-required treats a present but unreadable type (a block scalar header) as a distinct finding from an absent one, naming PARSER_LIMITS rather than calling the field missing', () => {
  const files = { ...cleanVaultFiles(), 'people/unreadable-type.md': CLEAN_NOTE.replace('type: person', 'type: |') };
  const findings = findingsFor(files).filter((f) => isSpec('type-required')(f) && f.file === 'people/unreadable-type.md');
  assert.equal(findings.length, 1);
  assert.match(renderedMessage(findings[0]), /PARSER_LIMITS/);
  assert.ok(!/required but missing/.test(renderedMessage(findings[0])), 'an unreadable shape must not be reported as missing');
  assert.equal(findings[0].line, 2); // line 1 is "---", line 2 is "type: |"
});

test('type-required flags a type key present but left empty, distinct from both the absent and the unreadable case', () => {
  const files = { ...cleanVaultFiles(), 'people/empty-type.md': CLEAN_NOTE.replace('type: person', 'type:') };
  const findings = findingsFor(files).filter((f) => isSpec('type-required')(f) && f.file === 'people/empty-type.md');
  assert.equal(findings.length, 1);
  assert.match(renderedMessage(findings[0]), /empty/);
  assert.equal(findings[0].level, 'should');
});

test('type-required exempts index.md and log.md at any depth, even though neither carries a type, but still flags an ordinary file beside them with the same problem', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/index.md': 'a folder index, no frontmatter, no type\n',
    'archive/log.md': '## 2026-01-01\n\nAn older, secondary log file.\n',
    'people/plain.md': 'an ordinary note, no frontmatter, no type, and not a reserved name\n',
  };
  const findings = findingsFor(files);
  assert.deepEqual(
    findings.filter((f) => isSpec('type-required')(f) && (f.file === 'people/index.md' || f.file === 'archive/log.md')),
    [],
  );
  assert.equal(
    findings.filter((f) => isSpec('type-required')(f) && f.file === 'people/plain.md').length,
    1,
    'an ordinary file with the exact same missing-type problem must still be flagged, or this exemption test would pass against a stub that flags nothing at all',
  );
});

// --- index-no-frontmatter -------------------------------------------------------

test('index-no-frontmatter allows the root index any frontmatter at all, the bundle metadata and extension keys of section 8.1 included, but not a non-root index carrying the same block', () => {
  const metadata = '---\n# the bundle\nokf_version: "0.3"\ntitle: My Vault\nlicense: CC-BY-4.0\nx-ana-owner:\n  name: Ana\n---\n# Welcome\n';
  for (const root of [metadata, '---\nokf_version: "0.2"\n---\n# Welcome\n', '# Welcome, no frontmatter at all\n']) {
    assert.deepEqual(findingsFor({ ...cleanVaultFiles(), 'index.md': root }), []);
  }
  const nested = findingsFor({ ...cleanVaultFiles(), 'people/index.md': metadata });
  assert.deepEqual(nested.map((f) => [f.id, f.file, f.level]), [['index-no-frontmatter', 'people/index.md', 'must']]);
  assert.match(renderedMessage(nested[0]), /only the root index/);
  assert.doesNotMatch(renderedMessage(nested[0]), /okf_version/);
});

test('index-no-frontmatter flags any non-root index.md that carries frontmatter at all, at line 1, but allows one with none', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/index.md': '---\ntype: index\n---\n# People\n',
    'projects/index.md': '# Projects, no frontmatter here\n',
  };
  const findings = findingsFor(files);
  const bad = findings.filter((f) => isSpec('index-no-frontmatter')(f) && f.file === 'people/index.md');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].line, 1);
  // Section 8 states this plainly, with no exception for a non-root index.
  assert.equal(bad[0].level, 'must');
  assert.deepEqual(findings.filter((f) => f.file === 'projects/index.md'), []);
});

// --- log-format ------------------------------------------------------------------

test('log-format flags a log.md that carries frontmatter, at line 1, but allows one with none', () => {
  const files = { ...cleanVaultFiles(), 'memory/log.md': '---\ntype: log\n---\n## 2026-09-18\n\nEntry.\n' };
  const bad = findingsFor(files).filter(isSpec('log-format'));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].file, 'memory/log.md');
  assert.equal(bad[0].line, 1);
  assert.match(renderedMessage(bad[0]), /frontmatter/);
  // Section 9: "`log.md` has no frontmatter.", and section 11.1 makes that conformance.
  assert.equal(bad[0].level, 'must');
});

// Fix round 4: the heading check is three-way, and the two levels fix
// round 3 assigned were backwards. Section 9's one MUST is "Date
// headings MUST use the ISO 8601 `YYYY-MM-DD` form.", so a heading that is
// plainly an attempt at a date and is NOT in that form ("## 2026-5-22",
// "## 22/05/2026") is the most direct violation the section has, and was
// being reported at 'should' with a message saying it "is not a date".
// A well-formed date that fails the calendar ("## 2026-02-30") is 'must'
// too, since a day that cannot exist is not an ISO 8601 date. Only a
// heading that is not an attempt at a date at all ("## Notes") is
// 'should', because reading the MUST as a rule that every level-two
// heading in a log must be a date is the wider claim the text does not
// plainly support.
test('log-format grades a malformed date heading and an impossible date heading at must-level, and a prose heading at should-level, with three distinct messages', () => {
  const files = {
    ...cleanVaultFiles(),
    'memory/log.md': [
      '## 2026-09-18', // line 1: well formed and real, no finding
      '',
      'ok',
      '',
      '## Notes', // line 5: prose, not an attempt at a date
      '',
      '## 2026-02-30', // line 7: right form, impossible day
      '',
      '## 2026-5-22', // line 9: a date, wrong form
      '',
      '## 22/05/2026', // line 11: a date, wrong form again
      '',
    ].join('\n'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('log-format')(f) && f.file === 'memory/log.md');
  assert.equal(findings.length, 4);

  const prose = findings.find((f) => f.line === 5);
  assert.equal(prose.level, 'should');
  assert.match(renderedMessage(prose), /is not a date heading/);

  const impossible = findings.find((f) => f.line === 7);
  assert.equal(impossible.level, 'must');
  assert.match(renderedMessage(impossible), /names a day that does not exist/);

  for (const line of [9, 11]) {
    const wrongForm = findings.find((f) => f.line === line);
    assert.equal(wrongForm.level, 'must', `the heading on line ${line} violates section 9's only MUST`);
    assert.match(renderedMessage(wrongForm), /requires date headings in ISO 8601 YYYY-MM-DD form/);
  }

  // The three messages must not be interchangeable: telling someone
  // "section 9 requires the YYYY-MM-DD form" about "## 2026-02-30",
  // whose form is already fine, teaches them nothing about what is
  // wrong, which is the defect fix round 4 was called in to fix.
  assert.equal(new Set(findings.map((f) => renderedMessage(f).replace(/"## [^"]*"/, ''))).size, 3);
});

test('log-format flags dates that run oldest-first instead of most-recent-first, at must-level, at the line of the entry that breaks the order', () => {
  const files = {
    ...cleanVaultFiles(),
    'memory/log.md': ['## 2026-09-17', '', 'older, listed first', '', '## 2026-09-18', '', 'newer, listed second: wrong', ''].join('\n'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('log-format')(f) && f.file === 'memory/log.md');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 5);
  assert.match(renderedMessage(findings[0]), /most recent to oldest/);
  // Section 9 says "The format is a flat list of entries that are grouped
  // by date, with the newest date first:", so ordering is STATED, not
  // merely shown by the example, and section 11.1 makes agreeing with
  // section 9 a matter of conformance. Fix rounds 1 to 3 graded this 'should' on the false
  // claim that the section was silent about order.
  assert.equal(findings[0].level, 'must');
});

// Two consecutive headings dated the same day (more than one entry
// logged the same date) must NOT be flagged: the order check is "not
// more recent than the one before it" (a plain ">"), not "strictly
// older" (which an off-by-one mutant to ">=" would enforce instead).
// Pinned down directly, since the earlier order test alone cannot
// distinguish the two: neither an equal-dates run nor a genuinely
// descending one ever exercises the ">=" branch differently from ">".
test('log-format allows two consecutive headings dated the same day, not just strictly descending ones, but still flags a same-day run followed by a newer one', () => {
  const files = {
    ...cleanVaultFiles(),
    'memory/log.md': ['## 2026-09-18', '', 'second entry that day', '', '## 2026-09-18', '', 'first entry that day', ''].join('\n'),
    // Two entries share a day, correctly, and then a THIRD, newer date
    // follows them: the same-day pair must not by itself excuse what
    // comes after it from the ordering check.
    'archive/log.md': [
      '## 2026-09-17',
      '',
      'older, same day as the next one',
      '',
      '## 2026-09-17',
      '',
      'same day again',
      '',
      '## 2026-09-18',
      '',
      'newer, listed last: wrong',
      '',
    ].join('\n'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => f.file === 'memory/log.md'), []);
  const bad = findings.filter((f) => isSpec('log-format')(f) && f.file === 'archive/log.md');
  assert.equal(bad.length, 1);
  assert.match(renderedMessage(bad[0]), /most recent to oldest/);
});

test('log-format survives malformed and binary-ish content without throwing, and still finds the bad-format and out-of-order defects mixed in with garbage', () => {
  const messyLog = [
    String.fromCharCode(0, 1, 2) + 'binary preamble' + String.fromCharCode(255),
    '## not-a-real-date',
    String.fromCharCode(254) + 'more garbage',
    '## 2026-09-17',
    '## 2026-09-18',
  ].join('\n');

  const files = {
    ...cleanVaultFiles(),
    'a/log.md': '', // empty: must not throw, must report nothing
    'b/log.md': '---\n', // only the opening delimiter: must not throw, must report nothing
    'c/log.md': '---\ntype: note\n', // opened but never closed: must not throw, must report nothing
    'd/log.md': messyLog, // binary-ish garbage plus two real defects
  };

  let findings;
  assert.doesNotThrow(() => {
    findings = findingsFor(files);
  });

  for (const clean of ['a/log.md', 'b/log.md', 'c/log.md']) {
    assert.deepEqual(findings.filter((f) => f.file === clean), [], `${clean} has no headings and no frontmatter, so it must report nothing`);
  }

  const messy = findings.filter((f) => isSpec('log-format')(f) && f.file === 'd/log.md');
  assert.equal(messy.length, 2);
  assert.equal(messy[0].level, 'should'); // "## not-a-real-date" is prose, not an attempt at a date
  assert.match(renderedMessage(messy[0]), /is not a date heading/);
  assert.equal(messy[1].level, 'must'); // ordering: section 9 states "with the newest date first"
  assert.match(renderedMessage(messy[1]), /most recent to oldest/);
});

// Fix round 1, the critical finding: a "## " line or a quoted date inside
// a fenced code block was read as a real heading or a real entry. Both
// defects reproduced together here, inside a fence sandwiched between
// two real, correctly ordered headings, so a regression back to reading
// fences would reintroduce a "not a date heading" finding for the comment
// AND a bogus out-of-order finding for the quoted future date, pointing
// at lines that are only ever example text.
test('log-format never reads a heading or a date from inside a fenced code block, but still reads one right outside it', () => {
  const files = {
    ...cleanVaultFiles(),
    'memory/log.md': [
      '## 2026-09-18',
      '',
      'Example of what a log entry looks like, shown for documentation:',
      '',
      '```',
      '## not a real heading, just an example',
      '## 2099-01-01',
      '```',
      '',
      // Same shape as the two lines inside the fence, placed right after
      // it: if fence-skipping ever regressed to skipping too much (or
      // reading too little outside the fence), this line would either
      // disappear from the count below or be missed entirely.
      '## not a real heading either, but this one is OUTSIDE the fence',
      '',
      '## 2026-09-17',
      '',
      'A real, older entry.',
      '',
    ].join('\n'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('log-format')(f) && f.file === 'memory/log.md');
  assert.equal(findings.length, 1, 'only the heading outside the fence should be flagged, not the two decoys inside it');
  assert.equal(findings[0].level, 'should');
  assert.match(renderedMessage(findings[0]), /is not a date heading/);
  assert.match(renderedMessage(findings[0]), /OUTSIDE the fence/);
});

// Fix round 3: the fence rule handed down by the review, not a bare
// "```" prefix. Three cases in one test, each a gap the earlier version
// had: a tilde fence (missed entirely, since only backticks were
// recognised); a three-backtick fence nested inside a four-backtick one
// (closed early on the shorter marker, since length was never tracked);
// and, the false negative, a line of three backticks inside a real
// four-space-indented code block, which must NOT open a fence at all,
// or everything after it silently disappears, including a violation
// that must still be caught.
test('withoutFencedBlocks recognises a tilde fence, does not close a longer fence on a shorter nested marker, and never treats an indented code block as a fence', () => {
  const files = {
    ...cleanVaultFiles(),
    'a/log.md': ['## 2026-09-18', '', '~~~', '## not a real heading, inside a tilde fence', '## 2099-01-01', '~~~', '', '## 2026-09-17', ''].join(
      '\n',
    ),
    'b/log.md': [
      '## 2026-09-18',
      '',
      '````',
      'an outer four-backtick fence',
      '```',
      '## not a real heading, a three-backtick fence nested inside it',
      '```',
      'still inside the outer fence, since three backticks is shorter than four',
      '````',
      '',
      '## 2026-09-17',
      '',
    ].join('\n'),
    // The deliberately bad heading after the indented block is the
    // detector: if the indented "```" line wrongly opened a fence, this
    // line, and the finding it must produce, would silently disappear.
    'c/log.md': [
      '## 2026-09-18',
      '',
      '    a four-space indented code block',
      '    ```',
      '    three backticks, indented the same way: still just code, not a fence',
      '',
      '## not a real date, deliberately bad, must still be caught',
      '',
    ].join('\n'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => f.file === 'a/log.md'), []);
  assert.deepEqual(findings.filter((f) => f.file === 'b/log.md'), []);
  const cFindings = findings.filter((f) => isSpec('log-format')(f) && f.file === 'c/log.md');
  assert.equal(cFindings.length, 1, 'the heading after the indented code block must still be read and flagged');
  assert.match(renderedMessage(cFindings[0]), /is not a date heading/);
});

// The review's addition to the fence contract: a fence quoted inside a
// blockquote ("> ```") is still a fence, not prose, so a decoy heading
// inside one must be exactly as invisible as an unquoted one, while a
// real heading right after the blockquote closes must still be read.
test('a fenced block inside a blockquote is skipped the same as an unquoted one, but a real heading right after the quote survives', () => {
  const files = {
    ...cleanVaultFiles(),
    'memory/log.md': [
      '## 2026-09-18',
      '',
      '> ```',
      '> ## not a real heading, quoted and fenced',
      '> ```',
      '',
      '## not a real date, right after the quote, must still be caught',
      '',
    ].join('\n'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('log-format')(f) && f.file === 'memory/log.md');
  assert.equal(findings.length, 1, 'only the heading after the blockquote should be flagged, not the one quoted and fenced inside it');
  assert.match(renderedMessage(findings[0]), /is not a date heading/);
});

// log-format's own heading check shares the same calendar-valid date
// function as stale-after-format (fix round 1): a heading with the right
// shape but an impossible date is still a must-level violation of
// section 9, since a day that never happened is not an ISO 8601 date.
// Its message says the form is fine and the day is not, which is a
// different message from the one a wrongly-formed date gets (fix round
// 4): the two were interchangeable before, and the interchangeable one
// told a person their form was wrong when it was not.
test('log-format checks the calendar on its headings too, not just their shape', () => {
  const files = { ...cleanVaultFiles(), 'memory/log.md': ['## 2026-02-29', '', 'a leap day that never happened in 2026', ''].join('\n') };
  const findings = findingsFor(files).filter((f) => isSpec('log-format')(f) && f.file === 'memory/log.md');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].level, 'must');
  assert.match(renderedMessage(findings[0]), /names a day that does not exist/);
});

// --- generated-actor ---------------------------------------------------------

test('generated-actor does not fire when generated is absent, but does fire, against PARSER_LIMITS and not as "missing", when generated is present in a shape the reader cannot see', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-generated.md': CLEAN_NOTE.replace('generated: { by: human:ana, at: 2026-09-18T09:30:00Z }\n', ''),
    'people/unreadable-generated.md': CLEAN_NOTE.replace(
      'generated: { by: human:ana, at: 2026-09-18T09:30:00Z }',
      'generated: &g1 { by: human:ana, at: 2026-09-18T09:30:00Z }',
    ),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('generated-actor')(f) && f.file === 'people/no-generated.md'), []);

  const unreadable = findings.filter((f) => isSpec('generated-actor')(f) && f.file === 'people/unreadable-generated.md');
  assert.equal(unreadable.length, 1);
  assert.match(renderedMessage(unreadable[0]), /PARSER_LIMITS/);
  assert.ok(!/missing/.test(renderedMessage(unreadable[0])));
});

test('generated-actor requires a non-empty by, but leaves at alone when at is simply absent', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-by.md': CLEAN_NOTE.replace('generated: { by: human:ana, at: 2026-09-18T09:30:00Z }', 'generated: { at: 2026-09-18T09:30:00Z }'),
    'people/no-at.md': CLEAN_NOTE.replace('generated: { by: human:ana, at: 2026-09-18T09:30:00Z }', 'generated: { by: human:ana }'),
  };
  const findings = findingsFor(files);
  const noBy = findings.filter((f) => isSpec('generated-actor')(f) && f.file === 'people/no-by.md');
  assert.equal(noBy.length, 1);
  assert.match(renderedMessage(noBy[0]), /by/);
  assert.deepEqual(findings.filter((f) => isSpec('generated-actor')(f) && f.file === 'people/no-at.md'), []);
});

// Fix round 3: fix round 1 widened findKeyLine in src/frontmatter.mjs to
// recognise a quoted key, so a quoted "generated" key now reads
// correctly, but this module's OWN frontmatterKeyLine still matched only
// the bare form, so the resulting finding reported line: null, as if
// the key were absent, for a key that is right there on screen.
test('a quoted generated key is read correctly and its finding reports a real line, not null', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/quoted-key.md': CLEAN_NOTE.replace('generated: { by: human:ana, at: 2026-09-18T09:30:00Z }', '"generated": { at: 2026-09-18T09:30:00Z }'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('generated-actor')(f) && f.file === 'people/quoted-key.md');
  assert.equal(findings.length, 1);
  assert.match(renderedMessage(findings[0]), /by/);
  assert.equal(findings[0].line, 3); // line 1 "---", line 2 "type: person", line 3 "generated": {...}
});

test('generated-actor asks for a datetime with an offset in at, when present: a plain date is told it is a recommendation of section 5, not that it is invalid', () => {
  const files = { ...cleanVaultFiles(), 'people/bad-at.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', 'at: 18/09/2026 }'), 'people/date-at.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', 'at: 2026-09-18 }') };
  const findings = findingsFor(files).filter(isSpec('generated-actor'));
  assert.deepEqual(findings.map((f) => [f.file, f.check, f.level, f.deviationEligible]), [
    ['people/bad-at.md', 'timestamp-form', 'should', true],
    ['people/date-at.md', 'timestamp-form', 'should', true],
  ]);
  assert.match(renderedMessage(findings[0]), /neither a calendar date/);
  assert.match(renderedMessage(findings[1]), /section 5 recommends/);
  assert.match(renderedMessage(findings[1]), /a plain date is valid/);
  // people/ana.md, present in every fixture above via cleanVaultFiles(), keeps its
  // "at: 2026-09-18T09:30:00Z" (an offset of zero, spelled "Z") and reports nothing.
});

// --- verified-events ----------------------------------------------------------

test('verified-events does not fire when verified is absent, but does fire, against PARSER_LIMITS, when verified is present in an unreadable shape', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-verified.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }\n', ''),
    'people/unreadable-verified.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified: |'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('verified-events')(f) && f.file === 'people/no-verified.md'), []);

  const unreadable = findings.filter((f) => isSpec('verified-events')(f) && f.file === 'people/unreadable-verified.md');
  assert.equal(unreadable.length, 1);
  assert.match(renderedMessage(unreadable[0]), /PARSER_LIMITS/);
});

test('verified-events requires both by and at on a single inline event, but allows one that carries both', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/verified-missing-at.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified: { by: human:ana }'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-missing-at.md');
  assert.equal(findings.length, 1);
  assert.match(renderedMessage(findings[0]), /verified\[0\]/);
  // people/ana.md keeps its complete inline event and reports nothing (see the clean-baseline test).
});

// Fix round 5: verified[].at used to be checked only for presence, the
// same as by, even though section 5 names it beside generated.at. A
// non-blank at that is not a datetime with an offset is its own finding, distinct from a missing one,
// under the event-timestamp-form check.
test('verified-events requires at to be an ISO 8601 datetime with an explicit offset, not merely present, and reports it as event-timestamp-form', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/verified-bad-at-form.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified: { by: human:ana, at: 2026-09-18 }'),
  };
  const findings = findingsFor(files).filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-bad-at-form.md');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].check, 'event-timestamp-form');
  assert.match(renderedMessage(findings[0]), /UTC offset/);
});

// Fix round 2: a blank at and a malformed at used to share the same
// check name (event-timestamp-form), which is the exact defect the
// check field exists to prevent, one level down: a downgrade selecting
// by that name would reach a finding about at being ABSENT, not merely
// mis-shaped. Pinned directly, with both shapes in the same test, so a
// future rename of either check cannot silently reintroduce this: a
// blank at and a malformed at must never share a check name.
test('verified-events names a blank at and a malformed at with two different checks, never the same one', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/verified-blank-at.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified: { by: human:ana, at: }'),
    'people/verified-malformed-at.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified: { by: human:ana, at: 2026-09-18 }'),
  };
  const findings = findingsFor(files);
  const blank = findings.filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-blank-at.md');
  const malformed = findings.filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-malformed-at.md');
  assert.equal(blank.length, 1);
  assert.equal(malformed.length, 1);
  assert.notEqual(blank[0].check, malformed[0].check, 'a missing at and a malformed at must never be named by the same check');
  assert.match(renderedMessage(malformed[0]), /section 5 recommends/);
  const invalid = findingsFor({ ...cleanVaultFiles(), 'people/soon.md': CLEAN_NOTE.replace('at: 2026-09-18T10:00:00Z }', 'at: soon }') });
  assert.deepEqual(invalid.map((f) => [f.id, f.check]), [['verified-events', 'event-timestamp-form']]);
  assert.match(renderedMessage(invalid[0]), /neither a calendar date/);
});

test('verified-events reads a block list of multiple events and flags only the one missing a field, by index', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/verified-list.md': CLEAN_NOTE.replace(
      'verified: { by: human:ana, at: 2026-09-18T10:00:00Z }',
      ['verified:', '  - by: human:ana', '    at: 2026-09-18T10:00:00Z', '  - by: brain-kit-curator/claude-opus-5'].join('\n'),
    ),
  };
  const findings = findingsFor(files).filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-list.md');
  assert.equal(findings.length, 1);
  assert.match(renderedMessage(findings[0]), /verified\[1\]/);
});

// Fix round 1: a `verified` key present with nothing under it at all
// (zero events) used to pass silently. Restored, matching the original
// validator's own finding (reported in Portuguese as "verified empty"). Paired against an empty
// INLINE mapping ("verified: {}"), which is a different shape (one
// event with no fields) that already fails the by/at check on its own
// and must keep doing so, not be swept into this same "no events" path.
test('verified-events flags a key present with no events under it at all, but treats an empty inline mapping as one incomplete event instead', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/verified-empty-block.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified:'),
    'people/verified-empty-mapping.md': CLEAN_NOTE.replace('verified: { by: human:ana, at: 2026-09-18T10:00:00Z }', 'verified: {}'),
  };
  const findings = findingsFor(files);

  const emptyBlock = findings.filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-empty-block.md');
  assert.equal(emptyBlock.length, 1);
  assert.match(renderedMessage(emptyBlock[0]), /no events/);

  // An empty inline mapping is one event with BOTH fields blank, and
  // fix round 5 split the by check and the at check apart (the same
  // split generated-actor already had), so this now produces two
  // findings, one per field, rather than the one combined message it
  // used to. Fix round 2 split the at check again, into presence and
  // form, so a blank at is event-timestamp-present here, not
  // event-timestamp-form (see the invariant test below for why).
  const emptyMapping = findings.filter((f) => isSpec('verified-events')(f) && f.file === 'people/verified-empty-mapping.md');
  assert.equal(emptyMapping.length, 2);
  assert.deepEqual(emptyMapping.map((f) => f.check).sort(), ['event-actor', 'event-timestamp-present']);
  for (const finding of emptyMapping) assert.match(renderedMessage(finding), /verified\[0\]/);
});

// --- status-enum ---------------------------------------------------------------

test('status-enum accepts every value in the enum, but flags one outside it', () => {
  for (const value of ['draft', 'stable', 'deprecated']) {
    const files = { ...cleanVaultFiles(), 'people/status-ok.md': CLEAN_NOTE.replace('status: stable', `status: ${value}`) };
    assert.deepEqual(
      findingsFor(files).filter((f) => isSpec('status-enum')(f) && f.file === 'people/status-ok.md'),
      [],
      `status: ${value} must be accepted`,
    );
  }

  const files = { ...cleanVaultFiles(), 'people/status-bad.md': CLEAN_NOTE.replace('status: stable', 'status: pending') };
  const bad = findingsFor(files).filter((f) => isSpec('status-enum')(f) && f.file === 'people/status-bad.md');
  assert.equal(bad.length, 1);
  assert.match(renderedMessage(bad[0]), /draft, stable, deprecated/);
});

test('status-enum does not fire when status is absent, but does fire, against PARSER_LIMITS, when it is present in an unreadable shape', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-status.md': CLEAN_NOTE.replace('status: stable # confirmed after the latest review\n', ''),
    'people/unreadable-status.md': CLEAN_NOTE.replace('status: stable', 'status:\n  folded on the next line'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('status-enum')(f) && f.file === 'people/no-status.md'), []);

  const unreadable = findings.filter((f) => isSpec('status-enum')(f) && f.file === 'people/unreadable-status.md');
  assert.equal(unreadable.length, 1);
  assert.match(renderedMessage(unreadable[0]), /PARSER_LIMITS/);
});

// --- stale-after-format ----------------------------------------------------------

// Section 5 gives a timestamp two forms: a date-time with an offset, and a
// date only (the start of that day in UTC). A date-time without an offset
// is neither.
test('stale-after-format accepts both forms of section 5, a datetime with an offset and a plain date, and flags a datetime with no offset', () => {
  // people/ana.md, in cleanVaultFiles(), already carries the offset form
  // (2026-12-18T00:00:00-03:00) and is asserted clean by the baseline test.
  const files = {
    ...cleanVaultFiles(),
    'people/date-only.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-12-18'),
    'people/quoted-date.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: "2026-12-18"'),
    'people/no-offset.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-12-18T00:00:00'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.map((f) => [f.id, f.file, f.level, f.deviationEligible]), [['stale-after-format', 'people/no-offset.md', 'should', true]]);
  assert.match(renderedMessage(findings[0]), /YYYY-MM-DD/);
  assert.match(renderedMessage(findings[0]), /UTC offset/);
  assert.match(renderedMessage(findings[0]), /section 5/);
});

test('stale-after-format flags any value in neither form of section 5, including a placeholder-looking value, since the spec ruler has no notion of templates', () => {
  // Placeholder exemption is a house-only concept (a documented defect of
  // the original validator this port deliberately does not reproduce): it
  // applies only under the configured templates directory, in the house
  // ruler. The spec ruler here has no such exemption at all, anywhere.
  const cases = {
    'bad format': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 18/12/2026'),
    'datetime with no offset': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-12-18T00:00:00'),
    'placeholder-looking value': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: <fill-in>'),
  };
  for (const [label, content] of Object.entries(cases)) {
    const files = { ...cleanVaultFiles(), 'people/bad.md': content };
    const bad = findingsFor(files).filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/bad.md');
    assert.equal(bad.length, 1, `${label} should be flagged`);
  }
});

// Fix round 1: the date and datetime patterns accepted a calendar-
// impossible value as long as it had the right count of digits in the
// right places. Every one of these has the correct SHAPE and an
// impossible MEANING; each must still be flagged. Paired against the
// calendar-valid neighbour that differs by the smallest possible margin
// (a leap year for the 29th of February, a 30-day month for the 30th),
// so this is checking the calendar, not merely rejecting big numbers.
// Both accepted forms go through the calendar.
test('stale-after-format checks the calendar, not just the shape: a real datetime with impossible components is flagged, and its calendar-valid neighbour is not', () => {
  const impossible = {
    '29 February in a non-leap year': 'stale_after: 2026-02-29T00:00:00Z',
    '31st of April': 'stale_after: 2026-04-31T00:00:00Z',
    '13th month': 'stale_after: 2026-13-01T00:00:00Z',
    '99th day': 'stale_after: 2026-01-99T00:00:00Z',
    'a plain date that never happened': 'stale_after: 2026-02-29',
  };
  for (const [label, replacement] of Object.entries(impossible)) {
    const files = { ...cleanVaultFiles(), 'people/bad.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', replacement) };
    const bad = findingsFor(files).filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/bad.md');
    assert.equal(bad.length, 1, `${label} should be flagged`);
  }

  // 2028 is a leap year: the 29th of February is a real, calendar-valid date.
  const leapYear = { ...cleanVaultFiles(), 'people/leap.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2028-02-29T00:00:00Z') };
  assert.deepEqual(findingsFor(leapYear).filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/leap.md'), []);

  // April has 30 days: the 30th is real, only the 31st is impossible.
  const thirtyApril = { ...cleanVaultFiles(), 'people/april30.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-04-30T00:00:00Z') };
  assert.deepEqual(findingsFor(thirtyApril).filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/april30.md'), []);
});

// Fix round 1, the time-of-day and offset side of the same defect:
// generated.at accepted an hour or minute of 99 and an offset of 99
// hours, both matching "\d\d" perfectly while describing a time that
// cannot exist.
test('generated-actor checks the calendar and the clock on at, not just the shape', () => {
  const impossible = {
    'hour of 99': 'at: 2026-09-18T99:30:00Z }',
    'minute of 99': 'at: 2026-09-18T09:99:00Z }',
    'offset of 99 hours': 'at: 2026-09-18T09:30:00+99:00 }',
  };
  for (const [label, replacement] of Object.entries(impossible)) {
    const files = { ...cleanVaultFiles(), 'people/bad.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', replacement) };
    const bad = findingsFor(files).filter((f) => isSpec('generated-actor')(f) && f.file === 'people/bad.md');
    assert.equal(bad.length, 1, `${label} should be flagged`);
  }
});

// The UTC offset range, fix round 4. Fix round 3 wrote the real range
// (-12:00 to +14:00) into the module's comment and then implemented a
// single unsigned ceiling of fourteen hours with a separate minute bound
// of 59, which is not that range: it accepted +14:59, because 14 and 59
// each sit inside their own bound while the offset they compose does
// not, and it accepted -13:00 and -14:00, because their digits are no
// larger than fourteen. The range is ASYMMETRIC, and the four cases the
// old check let through are pinned down here beside the two that must
// pass, since a test that only tried +15:00 was satisfied by the
// unsigned ceiling and could never have caught any of them.
test('generated-actor accepts the real UTC offset range, plus fourteen hours to minus twelve, rejecting plus fourteen fifty-nine, plus fifteen, minus thirteen and minus fourteen', () => {
  const accepted = { 'plus 14:00, the eastern extreme': '+14:00', 'minus 12:00, the western extreme': '-12:00' };
  const rejected = {
    'plus 15:00, beyond the eastern extreme': '+15:00',
    'plus 14:59, inside the hour ceiling but beyond the offset it composes': '+14:59',
    'minus 13:00, beyond the western extreme though inside an unsigned ceiling of 14': '-13:00',
    'minus 14:00, the mirror of the eastern extreme, which the west does not reach': '-14:00',
  };

  for (const [label, offset] of Object.entries(accepted)) {
    const files = { ...cleanVaultFiles(), 'people/offset.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', `at: 2026-09-18T09:30:00${offset} }`) };
    const findings = findingsFor(files).filter((f) => isSpec('generated-actor')(f) && f.file === 'people/offset.md');
    assert.deepEqual(findings, [], `${label} is a real offset and must pass`);
  }

  for (const [label, offset] of Object.entries(rejected)) {
    const files = { ...cleanVaultFiles(), 'people/offset.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', `at: 2026-09-18T09:30:00${offset} }`) };
    const findings = findingsFor(files).filter((f) => isSpec('generated-actor')(f) && f.file === 'people/offset.md');
    assert.equal(findings.length, 1, `${label} is not a real offset and must be flagged`);
  }
});

// The same range, checked on stale_after rather than generated.at: both
// read the one isValidIsoDatetimeWithOffset, and nothing else pins that
// down, so a future rule reading timestamps through a second path would
// go unnoticed here.
test('stale-after-format applies the same UTC offset range as generated.at does', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/east-extreme.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-12-18T00:00:00+14:00'),
    'people/west-extreme.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-12-18T00:00:00-12:00'),
    'people/too-far-west.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: 2026-12-18T00:00:00-13:00'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/east-extreme.md'), []);
  assert.deepEqual(findings.filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/west-extreme.md'), []);
  assert.equal(findings.filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/too-far-west.md').length, 1);
});

// Leap-day handling itself is untouched by this round; re-confirmed here
// across a century year (not divisible by 400, so NOT a leap year) and a
// four-century year (divisible by 400, so a leap year after all), since
// the review verified exactly these cases and asked that this logic not
// be disturbed while fixing the offset ceiling right beside it.
test('generated-actor still gets the century and four-century leap-year cases right, unchanged by this round', () => {
  const files = {
    ...cleanVaultFiles(),
    // 1900 is divisible by 100 but not by 400: not a leap year, so its 29th of February does not exist.
    'people/century.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', 'at: 1900-02-29T09:30:00Z }'),
    // 2000 is divisible by 400: a leap year, so its 29th of February is real.
    'people/four-century.md': CLEAN_NOTE.replace('at: 2026-09-18T09:30:00Z }', 'at: 2000-02-29T09:30:00Z }'),
  };
  const findings = findingsFor(files);
  assert.equal(findings.filter((f) => isSpec('generated-actor')(f) && f.file === 'people/century.md').length, 1);
  assert.deepEqual(findings.filter((f) => isSpec('generated-actor')(f) && f.file === 'people/four-century.md'), []);
});

test('stale-after-format does not fire when stale_after is absent, but does fire, against PARSER_LIMITS, when present in an unreadable shape', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-stale-after.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00\n', ''),
    'people/unreadable-stale-after.md': CLEAN_NOTE.replace('stale_after: 2026-12-18T00:00:00-03:00', 'stale_after: |'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/no-stale-after.md'), []);

  const unreadable = findings.filter((f) => isSpec('stale-after-format')(f) && f.file === 'people/unreadable-stale-after.md');
  assert.equal(unreadable.length, 1);
  assert.match(renderedMessage(unreadable[0]), /PARSER_LIMITS/);
});

// --- sources-resource --------------------------------------------------------------

test('sources-resource requires every entry to carry a non-empty resource, flagging only the entries that do not, by index', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/sources-list.md': CLEAN_NOTE.replace(
      'sources:\n  - resource: https://example.com/ana',
      ['sources:', '  - resource: https://example.com/ana', '  - title: no resource here', '  - resource:'].join('\n'),
    ),
  };
  const findings = findingsFor(files).filter((f) => isSpec('sources-resource')(f) && f.file === 'people/sources-list.md');
  assert.deepEqual(
    findings.map((f) => renderedMessage(f).match(/sources\[\d+\]/)[0]),
    ['sources[1]', 'sources[2]'],
  );
});

// Fix round 5: sources[].last_modified is one of the timestamp keys
// section 5 lists, and this rule used to never check it at all. Absence is not itself a finding (last_modified is not named
// as required anywhere); a malformed one, when present, is, and it is
// the entry-timestamp-form check that reports it, distinct from
// entry-resource.
test('sources-resource checks last_modified\x27s form when present, but leaves it alone when absent, and names the check entry-timestamp-form', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/sources-good-last-modified.md': CLEAN_NOTE.replace(
      'sources:\n  - resource: https://example.com/ana',
      'sources:\n  - resource: https://example.com/ana\n    last_modified: 2026-09-01T00:00:00Z\n  - resource: https://example.com/bruno\n    last_modified: 2026-09-01',
    ),
    'people/sources-bad-last-modified.md': CLEAN_NOTE.replace(
      'sources:\n  - resource: https://example.com/ana',
      'sources:\n  - resource: https://example.com/ana\n    last_modified: 2026-09-01T00:00:00',
    ),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('sources-resource')(f) && f.file === 'people/sources-good-last-modified.md'), []);

  const bad = findings.filter((f) => isSpec('sources-resource')(f) && f.file === 'people/sources-bad-last-modified.md');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].check, 'entry-timestamp-form');
  assert.equal(bad[0].deviationEligible, true);
  assert.match(renderedMessage(bad[0]), /last_modified/);
});

test('sources-resource does not fire when sources is absent, but does fire, against PARSER_LIMITS, when present in an unreadable shape', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/no-sources.md': CLEAN_NOTE.replace('sources:\n  - resource: https://example.com/ana\n', ''),
    'people/unreadable-sources.md': CLEAN_NOTE.replace('sources:\n  - resource: https://example.com/ana', 'sources: nothing-useful'),
  };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter((f) => isSpec('sources-resource')(f) && f.file === 'people/no-sources.md'), []);

  const unreadable = findings.filter((f) => isSpec('sources-resource')(f) && f.file === 'people/unreadable-sources.md');
  assert.equal(unreadable.length, 1);
  assert.match(renderedMessage(unreadable[0]), /PARSER_LIMITS/);
});

// --- superseded-by ----------------------------------------------------------------

test('superseded-by flags a replacement on a note that is not deprecated, and leaves a deprecated one, an empty value and an absent key alone', () => {
  const withStatus = (status, supersededBy) => CLEAN_NOTE.replace('status: stable # confirmed after the latest review\n', `${status}${supersededBy}`);
  const files = {
    ...cleanVaultFiles(),
    'people/deprecated.md': withStatus('status: deprecated\n', 'superseded_by: /people/ana.md\n'),
    'people/empty.md': withStatus('status: stable\n', 'superseded_by:\n'),
    'people/no-status.md': withStatus('', 'superseded_by: ana.md\n'),
    'people/stable.md': withStatus('status: stable\n', 'superseded_by: ana.md\n'),
    'people/unreadable.md': withStatus('status: deprecated\n', 'superseded_by:\n  - ana.md\n'),
    // A status nobody could read is status-enum's finding, not a claim that it is not deprecated.
    'people/unreadable-status.md': withStatus('status: |\n', 'superseded_by: ana.md\n'),
  };
  const findings = findingsFor(files).filter(isSpec('superseded-by'));
  assert.deepEqual(findings.map((f) => [f.file, f.check, f.line, f.level]), [
    ['people/no-status.md', 'status-deprecated', 5, 'should'],
    ['people/stable.md', 'status-deprecated', 6, 'should'],
    ['people/unreadable.md', 'shape-readable', 6, 'should'],
  ]);
  assert.match(renderedMessage(findings[0]), /status: deprecated/);
});

// --- unique-keys ------------------------------------------------------------------

test('unique-keys flags a top-level key written three times, bare and quoted alike, once, at the line of its second copy', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/three-generated.md': CLEAN_NOTE.replace(
      'generated: { by: human:ana, at: 2026-09-18T09:30:00Z }',
      'generated: { by: human:ana, at: 2026-09-20T09:30:00Z }\n"generated": { by: human:ana, at: 2026-09-19T09:30:00Z }\ngenerated: { by: human:ana, at: 2026-09-18T09:30:00Z }',
    ),
  };
  const findings = findingsFor(files).filter(isSpec('unique-keys'));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, 'people/three-generated.md');
  assert.equal(findings[0].line, 4);
  assert.equal(findings[0].level, 'should');
  assert.equal(findings[0].check, 'top-level-key-once');
  assert.deepEqual(findings[0].params, { key: 'generated', count: 3, first: 3 });
  assert.match(renderedMessage(findings[0]), /^generated is written 3 times in the frontmatter, the first on line 3;/);
});

test('unique-keys counts only top-level keys: not a field repeated inside list entries, not a comment, not the body', () => {
  const note = [
    '---',
    'type: note',
    '# type: a comment, not a key',
    'generated: { by: human:ana, at: 2026-09-18T09:30:00Z }',
    'title: "a value with type: inside"',
    'sources:',
    '  - id: one',
    '    resource: https://example.com/a',
    '  - id: one',
    '    resource: https://example.com/b',
    '---',
    'type: prose in the body that looks like a key',
    '',
    '```yaml',
    'generated: inside a fence',
    '```',
    '',
  ].join('\n');
  assert.deepEqual(findingsFor({ ...cleanVaultFiles(), 'notes/nested.md': note }).filter(isSpec('unique-keys')), []);
});

test('unique-keys checks the root index too: okf_version declared twice passes index-no-frontmatter and is still a repeated key', () => {
  const files = { ...cleanVaultFiles(), 'index.md': '---\nokf_version: "0.2"\nokf_version: "0.2"\n---\n# Welcome\n' };
  const findings = findingsFor(files);
  assert.deepEqual(findings.filter(isSpec('index-no-frontmatter')), []);
  assert.deepEqual(findings.filter(isSpec('unique-keys')).map((f) => [f.file, f.line, f.params.key]), [['index.md', 3, 'okf_version']]);
});

// --- yaml-plain-colon --------------------------------------------------------------

function plainColonIn(...frontmatter) {
  const files = { ...cleanVaultFiles(), 'notes/colon.md': ['---', ...frontmatter, '---', 'title: body: text', ''].join('\n') };
  return findingsFor(files).filter(isSpec('yaml-plain-colon')).map((f) => [f.params.key, f.line]);
}

// The seven values the shipped English templates and core note carried
// unquoted; the Portuguese pack has the same seven shapes.
const SHIPPED_PLAIN_COLONS = [
  '<One sentence: what the book argues and what the owner took from it.>',
  '<One sentence: who this person is and why they matter to the owner.>',
  '<One sentence: what this organization is and how it relates to the owner.>',
  '<One sentence: the question this reflection is working through.>',
  '<One sentence: what was decided and why.>',
  '<One sentence: what this project delivers and for whom.>',
  'How the agent answers the owner: tone, length, and what it must never do.',
];

test('yaml-plain-colon flags an unquoted value holding a colon and a space, or ending in a colon, at must-level, and passes the same value in quotes', () => {
  for (const value of SHIPPED_PLAIN_COLONS) {
    assert.deepEqual(plainColonIn('type: note', `description: ${value}`), [['description', 3]], value);
    assert.deepEqual(plainColonIn('type: note', `description: "${value}"`), [], value);
  }
  assert.deepEqual(plainColonIn('type: note', 'title: Things to do:', 'x-note: a:\tb', 'also: ends here: # a comment'), [['title', 3], ['x-note', 4], ['also', 5]]);

  const [finding] = findingsFor({ ...cleanVaultFiles(), 'notes/a.md': '---\ntype: note\ntitle: Plan: the first\n---\n' });
  assert.deepEqual([finding.id, finding.level, finding.check, finding.unreadable], ['yaml-plain-colon', 'must', 'value-quoted', false]);
  assert.match(renderedMessage(finding), /^title /);
  assert.match(renderedMessage(finding), /in quotes/);
});

test('yaml-plain-colon reads the root index too', () => {
  const findings = findingsFor({ ...cleanVaultFiles(), 'index.md': '---\nokf_version: "0.3"\ntitle: Ana: a vault\n---\n# Welcome\n' });
  assert.deepEqual(findings.map((f) => [f.id, f.file, f.line]), [['yaml-plain-colon', 'index.md', 3]]);
});

test('yaml-plain-colon judges the fields of a block mapping and of list entries, at any indentation of the markers', () => {
  assert.deepEqual(plainColonIn(
    'type: note',
    'sources: # two of them',
    '  - id: one',
    '    title: Minutes: the first',
    '',
    '  - title: Minutes: the second',
    '    resource: https://example.com/a',
    'generated:',
    '  by: human:ana',
    '  note: seen: twice',
    'verified:',
    '- by: process:x',
    '  note: seen: again',
    '- note: seen: at the marker',
  ), [['title', 5], ['title', 7], ['note', 11], ['note', 14], ['note', 15]]);
});

test('yaml-plain-colon says nothing about a valid value: a colon with no space after it, and every value it never judges', () => {
  for (const value of [
    'https://example.com/a?b=c:d', '10:30', 'human:ana', 'process:x', '2026-09-18T09:30:00Z', '', 'a value # note: a comment', '# note: a comment',
    '"a: b"', "'it''s: b'", '"a: b" # c: d', '{ by: human:ana, at: 2026-09-18T09:30:00Z }', '[{ a: b }, "c: d"]', '&x { a: b }', '*x', '!!str "a: b"',
  ]) {
    assert.deepEqual(plainColonIn('type: note', `key: ${value}`), [], value);
    assert.deepEqual(plainColonIn('type: note', 'x-list:', `  - key: ${value}`, '    other: fine'), [], `nested ${value}`);
  }
  for (const item of ['- { title: a, note: b }', '- "say \\": a: b"', '- word # note: a: b', '- https://example.com', '# note: a: b']) {
    assert.deepEqual(plainColonIn('type: note', 'x-list:', `  ${item}`), [], item);
  }
});

test('yaml-plain-colon skips the content of a block scalar, and judges the field after it', () => {
  assert.deepEqual(plainColonIn('description: |', '  text: with: colons', '', '  - more: of: it', 'title: a: b'), [['title', 6]]);
  assert.deepEqual(plainColonIn('description: >-', '  text: with: colons', 'type: note'), []);
  assert.deepEqual(plainColonIn('sources:', '  - note: |2-', '      text: with: colons', '    title: a: b', '  - |', '    text: with: colons', '  - title: c: d'), [['title', 5], ['title', 8]]);
  assert.deepEqual(plainColonIn('x-list:', '  key:', '    |', '    text: with: colons', 'title: a: b'), [['title', 6]]);
});

test('yaml-plain-colon judges nothing after a value left open on its line, until the next top-level key', () => {
  assert.deepEqual(plainColonIn('description: "open here', '  text: with: colons"', 'title: a: b'), [['title', 4]]);
  for (const open of ["title: 'open here", 'title: "escaped \\" quote', '"open item', 'title: { a: b,', '{ a: b,', 'title: !!str "open']) {
    assert.deepEqual(plainColonIn('sources:', `  - ${open}`, '    text: with: colons', '  - text: with: colons', 'title: a: b'), [['title', 6]], open);
  }
  assert.deepEqual(plainColonIn('{', 'type: note, title: x', '}'), [], 'a block that is one inline mapping');
  assert.deepEqual(plainColonIn('{ type: note, title: x }'), []);
});

// Every block here is valid YAML: the last line of each is the inside of
// another value, or a value that only looks like it ends in a colon.
test('yaml-plain-colon stops at a line it cannot follow, and says nothing until the next top-level key', () => {
  for (const block of [
    ['x-agenda:', '  10:30: |', '    Pauta: decidir: preco'],
    ['x:', '  human:ana: "first line', '    second: line: x"'],
    ['x:', '  - http://x.com: >-', '      a: b: c'],
    ['x:', "  - 'it''s': |", '      a: b: c'],
    ['x:', '  - [a]: |', '      a: b: c'],
    ['x:', '  - { id: a, # first }', '      title: b, note: c }'],
    ['x:', '  - [ "a\\"]",', '      a: b, c: d ]'],
    ["x:", "  - [ it's, \"b', ]", '      a: b: c" ]'],
    ['x:', '  ? |', '    a: b: c', '  : d'],
    ['x:', '  - ? |', '      a: b: c', '    : d'],
  ]) {
    assert.deepEqual(plainColonIn(...block), [], block.join('\n'));
    assert.deepEqual(plainColonIn(...block, 'title: a: b'), [['title', block.length + 2]], block.join('\n'));
  }
  assert.deepEqual(plainColonIn('title: ends here:\u00a0', 'x:', '  note: ends here:\u00a0'), []);
});

// --- a value that is the same as an absent key (section 11.2) -----------------------

test('a null, an empty string, an empty list and a lone comment in status, stale_after and superseded_by are an absent key, and a null type is an empty one', () => {
  for (const value of ['', ' null', ' Null', ' NULL', ' ~', ' ""', ' []', ' # not decided yet', ' ~ # none']) {
    const note = `---\ntype: note\nstatus:${value}\nstale_after:${value}\nsuperseded_by:${value}\n---\nBody.\n`;
    assert.deepEqual(findingsFor({ ...cleanVaultFiles(), 'notes/empty.md': note }), [], value);
    const untyped = findingsFor({ ...cleanVaultFiles(), 'notes/untyped.md': `---\ntype:${value}\n---\nBody.\n` });
    assert.deepEqual(untyped.map((f) => [f.id, f.check]), [['type-required', 'type-non-empty']], value);
  }
});

// --- a rule must never throw: malformed, truncated, empty and binary-ish files ----

test('a rule never throws on malformed input, empty, only the opening delimiter, or a frontmatter block that is never closed, and reports each as a type-required finding rather than as an exception or as silence', () => {
  const files = {
    ...cleanVaultFiles(),
    'people/empty.md': '',
    'people/only-open.md': '---\n',
    'people/unterminated.md': '---\ntype: note\ndescription: this frontmatter block is never closed\n',
  };
  let findings;
  assert.doesNotThrow(() => {
    findings = findingsForRealVault(files);
  });
  for (const file of ['people/empty.md', 'people/only-open.md', 'people/unterminated.md']) {
    const fileFindings = findings.filter((f) => f.file === file);
    assert.deepEqual(fileFindings.map((f) => f.id), ['type-required'], `${file} should produce exactly one type-required finding`);
    assert.equal(fileFindings[0].ruler, 'spec');
  }
});

test('a rule never throws on binary-ish content either, and still reports the missing type rather than silently passing', () => {
  const binaryish = String.fromCharCode(0, 1, 2, 255, 254) + 'not really frontmatter' + String.fromCharCode(7);
  const files = { ...cleanVaultFiles(), 'people/binary.md': binaryish };
  let findings;
  assert.doesNotThrow(() => {
    findings = findingsForRealVault(files);
  });
  const fileFindings = findings.filter((f) => f.file === 'people/binary.md');
  assert.deepEqual(fileFindings.map((f) => f.id), ['type-required']);
});
