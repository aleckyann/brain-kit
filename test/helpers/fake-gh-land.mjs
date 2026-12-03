// Writes the JSON file FAKE_GH_LAND points at (see propose-world.mjs): per branch,
// the `pr view` payloads in the order they are served and the `pr merge` result.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeLand(dir, spec) {
  const file = join(dir, 'fake-gh-land.json');
  writeFileSync(file, JSON.stringify(spec));
  return file;
}

export const green = (commit, extra = {}) => ({
  state: 'OPEN', mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: commit, number: 7, title: 'Record', url: 'https://example.invalid/ana/vault/pull/7',
  files: [{ path: 'notes/a.md' }],
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  ...extra,
});
