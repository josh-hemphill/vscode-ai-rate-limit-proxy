import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { finalizeChangelog, isNewerVersion, releaseVersion } from './release-changelog.mjs';

try {
  const version = releaseVersion(process.argv[2]);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  if (!isNewerVersion(version, manifest.version)) {
    throw new Error(`Version ${version} must be newer than ${manifest.version}.`);
  }

  const lastTag = execFileSync('git', [
    'for-each-ref', '--merged=HEAD', '--count=1', '--sort=-version:refname', '--format=%(refname:short)', 'refs/tags/v*',
  ], { encoding: 'utf8' }).trim();
  const commits = execFileSync('git', ['log', '--format=%s', lastTag ? `${lastTag}..HEAD` : 'HEAD', '--'], { encoding: 'utf8' });
  const date = new Date().toISOString().slice(0, 10);
  const changelog = finalizeChangelog(readFileSync('CHANGELOG.md', 'utf8'), version, commits.split('\n'), date);
  manifest.version = version;

  writeFileSync('CHANGELOG.md', changelog);
  writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
  console.log(`Prepared v${version}. Review the changelog and version before tagging.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
