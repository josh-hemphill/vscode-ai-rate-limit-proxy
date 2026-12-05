import { readFileSync } from 'node:fs';
import { releaseNotes } from './release-changelog.mjs';

try {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  console.log(releaseNotes(readFileSync('CHANGELOG.md', 'utf8'), process.argv[2], version));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
