import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finalizeChangelog, isNewerVersion, releaseNotes, releaseVersion } from './release-changelog.mjs';

const original = '# Changelog\n\n## [Unreleased]\n\n### Added\n\n- Preserve streams\n\n## [0.1.0] - 2026-12-05\n\n- Initial version\n';

test('release prep keeps curated notes and prior releases', () => {
  const updated = finalizeChangelog(original, '0.1.1', ['feat: Preserve streams', 'fix: Handle a cooldown', 'Merge branch', 'chore(release): prepare v0.1.0'], '2026-12-05');
  const notes = releaseNotes(updated, 'v0.1.1', '0.1.1');
  assert.equal(notes, '### Added\n\n- Preserve streams\n\n### Commits\n\n- Handle a cooldown');
  assert.equal(releaseNotes(updated, 'v0.1.0', '0.1.0'), '- Initial version');
});

test('release preparation rejects unsupported or non-increasing versions', () => {
  for (const version of ['0.2.0-beta', '01.0.0', '0.1.0\nbranch=x', '']) assert.throws(() => releaseVersion(version));
  assert.equal(releaseVersion('v1.0.0'), '1.0.0');
  assert.equal(isNewerVersion('0.10.0', '0.9.99'), true);
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
  assert.equal(isNewerVersion('0.1.0', '0.2.0'), false);
});

test('publication requires a matching tag and a populated release section', () => {
  assert.throws(() => releaseNotes(original, '0.1.0', '0.1.0'), /does not match/);
  assert.throws(() => releaseNotes(original, 'v0.2.0', '0.1.0'), /does not match/);
  assert.throws(() => releaseNotes(original, 'v0.2.0', '0.2.0'), /Missing changelog/);
});
