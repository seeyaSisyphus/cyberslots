#!/usr/bin/env node
/**
 * Generate formatted GitHub Release notes (Features / Fixes + download badge + OS download table + ChangeLog link).
 *
 * Usage:
 *   node scripts/release-notes.mjs --repo owner/name --tag v1.0.2 --assets a.exe,b.dmg [--prev v1.0.1] [--out notes.md]
 *   node scripts/release-notes.mjs --selftest
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const CONV_RE = /^(feat|fix)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;

/** Parse conventional commit subjects into grouped Features and Fixes lists. */
export function parseConventionalCommits(subjects) {
  const features = [];
  const fixes = [];
  for (const raw of subjects) {
    const line = raw.trim();
    if (!line) continue;
    const m = CONV_RE.exec(line);
    if (!m) continue;
    const [, kind, scope, , desc] = m;
    const entry = scope ? `- **${scope}** ${desc}` : `- ${desc}`;
    if (kind === 'feat') features.push(entry);
    else if (kind === 'fix') fixes.push(entry);
  }
  return { features, fixes };
}

function badgeLink(label, msg, color, logo, url) {
  const enc = (s) => encodeURIComponent(s).replaceAll('-', '--').replaceAll('_', '__');
  const img = `https://img.shields.io/badge/${enc(label)}-${enc(msg)}-${color}?style=for-the-badge&logo=${logo}&logoColor=white`;
  return `[![${label} ${msg}](${img})](${url})`;
}

/** Build OS download rows from actual uploaded asset filenames. */
export function buildOsDownloadRows(repo, tag, assetNames) {
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const find = (re) => assetNames.find((n) => re.test(n));

  const specs = [
    {
      os: 'Windows',
      items: [
        [/-win-x64-setup\.exe$/i, 'Setup', 'x64', '0078D6', 'windows'],
        [/-win-x64-portable\.zip$/i, 'Portable', 'x64', '2B88D8', 'windows'],
        [/-win-arm64-setup\.exe$/i, 'Setup', 'ARM64', '0078D6', 'windows'],
        [/-win-arm64-portable\.zip$/i, 'Portable', 'ARM64', '2B88D8', 'windows'],
      ],
    },
    {
      os: 'macOS',
      items: [
        [/-mac-arm64\.dmg$/i, 'DMG', 'Apple Silicon', '111111', 'apple'],
        [/-mac-arm64\.zip$/i, 'ZIP', 'Apple Silicon', '555555', 'apple'],
        [/-mac-x64\.dmg$/i, 'DMG', 'Intel x64', '0071C5', 'apple'],
        [/-mac-x64\.zip$/i, 'ZIP', 'Intel x64', '555555', 'apple'],
      ],
    },
    {
      os: 'Linux',
      items: [
        [/-linux-.*\.AppImage$/i, 'AppImage', 'x64', 'E95420', 'linux'],
        [/-linux-amd64\.deb$/i, 'DebPackage', 'x64', 'A81D33', 'debian'],
        [/-linux-x64\.tar\.gz$/i, 'Tarball', 'x64', '333333', 'linux'],
        [/-linux-arm64\.deb$/i, 'DebPackage', 'ARM64', 'A81D33', 'debian'],
        [/-linux-arm64\.tar\.gz$/i, 'Tarball', 'ARM64', '333333', 'linux'],
      ],
    },
  ];

  const rows = [];
  for (const group of specs) {
    const badges = [];
    for (const [re, label, msg, color, logo] of group.items) {
      const file = find(re);
      if (file) badges.push(badgeLink(label, msg, color, logo, `${base}/${encodeURIComponent(file)}`));
    }
    if (badges.length > 0) {
      rows.push(`| ${group.os} | ${badges.join('<br>')} |`);
    }
  }
  return rows;
}

/** Format full GitHub Release Markdown body. */
export function formatReleaseNotes({ repo, tag, prevTag, subjects, assetNames }) {
  const { features, fixes } = parseConventionalCommits(subjects);
  const parts = [];

  if (features.length > 0) {
    parts.push('## Features\n\n' + features.join('\n'));
  }
  if (fixes.length > 0) {
    parts.push('## Fixes\n\n' + fixes.join('\n'));
  }
  if (features.length === 0 && fixes.length === 0) {
    parts.push(`## What's Changed\n\nRelease ${tag}.`);
  }

  const dlBadge = `[![downloads@${tag}](https://img.shields.io/github/downloads/${repo}/${tag}/total?style=flat-square&logo=github)](https://github.com/${repo}/releases/tag/${tag})`;
  parts.push(`<div align="center">\n\n${dlBadge}\n\n</div>`);

  const rows = buildOsDownloadRows(repo, tag, assetNames);
  if (rows.length > 0) {
    parts.push(
      '### Download based on your OS:\n\n| OS | Download |\n| --- | --- |\n' + rows.join('\n'),
    );
  }

  if (prevTag) {
    parts.push(`**List of all changes**: [ChangeLog](https://github.com/${repo}/compare/${prevTag}...${tag})`);
  }

  return parts.join('\n\n') + '\n';
}

function readGitSubjects(prevTag, tag) {
  const range = prevTag ? `${prevTag}..${tag}` : tag;
  const out = execFileSync('git', ['log', '--no-merges', '--format=%s', range], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter(Boolean);
}

function detectPrevTag(tag) {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0', `${tag}^`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function runSelftest() {
  const md = formatReleaseNotes({
    repo: 'seeyaSisyphus/cyberslots',
    tag: 'v1.0.2',
    prevTag: 'v1.0.1',
    subjects: [
      'feat(session): add archive delete flow',
      'fix(ui): clear skill proposal recheck timer on unmount',
      'chore(release): 升级版本至 1.0.2',
    ],
    assetNames: [
      'CyberSlots-1.0.2-win-x64-setup.exe',
      'CyberSlots-1.0.2-win-x64-portable.zip',
      'CyberSlots-1.0.2-mac-arm64.dmg',
      'CyberSlots-1.0.2-mac-arm64.zip',
      'CyberSlots-1.0.2-mac-x64.dmg',
      'CyberSlots-1.0.2-mac-x64.zip',
      'CyberSlots-1.0.2-linux-x86_64.AppImage',
      'CyberSlots-1.0.2-linux-amd64.deb',
      'CyberSlots-1.0.2-linux-x64.tar.gz',
    ],
  });
  assert.match(md, /## Features/);
  assert.match(md, /- \*\*session\*\* add archive delete flow/);
  assert.match(md, /## Fixes/);
  assert.match(md, /- \*\*ui\*\* clear skill proposal recheck timer on unmount/);
  assert.doesNotMatch(md, /升级版本至/);
  assert.match(md, /### Download based on your OS:/);
  assert.match(md, /\| Windows \| /);
  assert.match(md, /\| macOS \| /);
  assert.match(md, /\| Linux \| /);
  assert.match(md, /\[ChangeLog\]\(https:\/\/github\.com\/seeyaSisyphus\/cyberslots\/compare\/v1\.0\.1\.\.\.v1\.0\.2\)/);
  console.log('[release-notes] selftest OK');
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) {
    runSelftest();
    return;
  }
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] ?? '' : '';
  };
  const repo = get('--repo');
  const tag = get('--tag');
  if (!repo || !tag) {
    console.error('Usage: release-notes.mjs --repo owner/name --tag vX.Y.Z [--assets a,b] [--prev vX.Y.W] [--out file]');
    process.exit(2);
  }
  const prevTag = get('--prev') || detectPrevTag(tag);
  const assetsArg = get('--assets');
  const assetNames = assetsArg ? assetsArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const subjects = readGitSubjects(prevTag, tag);
  const md = formatReleaseNotes({ repo, tag, prevTag, subjects, assetNames });
  const out = get('--out');
  if (out) writeFileSync(out, md, 'utf8');
  else process.stdout.write(md);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
