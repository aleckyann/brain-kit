// 23/12/2026: frontmatter no YAML reader accepts, passed by validate.
// Seven files the kit installs in each language wrote `description` as
// plain text with a colon and a space in it ("<One sentence: what was
// decided and why.>"). YAML reads that colon as a second key separator and
// refuses the whole block, so other tools saw no frontmatter at all, while
// the kit's own readers, which take everything after the first colon, read
// it and `validate` passed. The rule: an unquoted value holding ": " is a
// conformance failure, and it fails the run under every fail_on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { KIT_ROOT } from '../../src/version.mjs';
import { EXIT } from '../../src/exit-codes.mjs';
import { makeVault } from '../helpers/vault-fixture.mjs';

const BIN = join(KIT_ROOT, 'bin', 'brain-kit.mjs');

function validate(description) {
  const decision = ['---', 'type: decision', `description: ${description}`, '---', '# A decision', ''].join('\n');
  const root = makeVault({
    files: { 'index.md': '# Welcome\n', 'memory/log.md': '## 2026-12-23\n\nOne entry.\n', 'templates/template-decision.md': decision },
    config: { lang: 'en', validate: { fail_on: 'must' } },
  });
  return spawnSync(process.execPath, [BIN, 'validate', root, '--json'], { encoding: 'utf8', env: { ...process.env, BRAIN_KIT_LANG: 'en' } });
}

test('a description with an unquoted colon fails validate as not conformant, even in a template, and the same text in quotes passes', () => {
  const broken = validate('<One sentence: what was decided and why.>');
  assert.equal(broken.status, EXIT.FAILURE);
  const { findings } = JSON.parse(broken.stdout);
  assert.deepEqual(findings.filter((f) => f.level === 'must').map((f) => [f.id, f.file, f.line, f.params.key]), [['yaml-plain-colon', 'templates/template-decision.md', 3, 'description']]);

  assert.equal(validate('"<One sentence: what was decided and why.>"').status, EXIT.OK);
});
