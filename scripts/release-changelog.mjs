export function releaseVersion(input = '') {
  const version = input.replace(/^v/, '');
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error('Use a numeric version such as 0.1.1. Pre-release status is part of the package metadata.');
  }
  return version;
}

export function isNewerVersion(version, previous) {
  const left = releaseVersion(version).split('.').map(BigInt);
  const right = releaseVersion(previous).split('.').map(BigInt);
  const difference = left.findIndex((value, index) => value !== right[index]);
  return difference !== -1 && left[difference] > right[difference];
}

function sections(changelog) {
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\][^\n]*$/gm)];
  return headings.map((heading, index) => ({
    name: heading[1],
    start: heading.index,
    end: headings[index + 1]?.index ?? changelog.length,
    body: changelog.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim(),
  }));
}

export function releaseNotes(changelog, tag, currentVersion) {
  const version = releaseVersion(tag);
  if (tag !== 'v' + currentVersion) throw new Error(`Tag ${tag} does not match package version ${currentVersion}.`);
  const section = sections(changelog).find((entry) => entry.name === version);
  if (!section?.body) throw new Error(`Missing changelog notes for ${version}.`);
  return section.body;
}

export function finalizeChangelog(changelog, version, subjects, date) {
  const entries = sections(changelog);
  const unreleased = entries[0];
  if (!unreleased || unreleased.name !== 'Unreleased') throw new Error('Put the Unreleased section first in CHANGELOG.md.');
  if (entries.some((entry) => entry.name === version)) throw new Error(`CHANGELOG.md already contains ${version}.`);
  const manual = unreleased.body;
  const notes = new Set(manual.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)));
  const bullets = [];
  for (const subject of subjects) {
    if (!subject || /^Merge |^chore(?:\(release\)|: release\b)/i.test(subject)) continue;
    const text = subject.replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '');
    if (notes.has(text)) continue;
    notes.add(text);
    bullets.push('- ' + text);
  }
  const body = [manual, bullets.length ? '### Commits\n\n' + bullets.join('\n') : ''].filter(Boolean).join('\n\n');
  if (!body) throw new Error('Add release notes or include a commit before preparing a release.');
  return [
    changelog.slice(0, unreleased.start).trimEnd(),
    '## [Unreleased]',
    `## [${version}] - ${date}\n\n${body}`,
    changelog.slice(unreleased.end).trim(),
  ].filter(Boolean).join('\n\n') + '\n';
}
