import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  extractSemver,
  parseSemver,
  parseSemverTriplet,
  satisfiesVersionRange,
} from './semver';

describe('shared semver utilities', () => {
  it('parses v-prefix, 2-part, and prerelease semver strings', () => {
    expect(parseSemver('v2.6')).toMatchObject({ major: 2, minor: 6, patch: 0, prerelease: null });
    expect(parseSemver('0.1.3-alpha.1')).toMatchObject({
      major: 0,
      minor: 1,
      patch: 3,
      prerelease: ['alpha', '1'],
    });
    expect(parseSemver('not-a-version')).toBeUndefined();
    expect(extractSemver('2.1.322 (Claude Code)')).toMatchObject({ major: 2, minor: 1, patch: 322 });
    expect(parseSemverTriplet('codex-cli 0.169.0')).toEqual([0, 169, 0]);
  });

  it('orders numeric prereleases, stable > prerelease, and falls back deterministically', () => {
    expect(compareSemver('0.1.3-alpha.10', '0.1.3-alpha.2')).toBeGreaterThan(0);
    expect(compareSemver('1.2.3', '1.2.3-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('2.1.238', '2.1.234')).toBeGreaterThan(0);
    expect(compareSemver('0.1.5-alpha.1', '0.1.3-alpha.1')).toBeGreaterThan(0);
  });

  it('evaluates version range clauses across >=, <, ^, ~, and ||', () => {
    expect(satisfiesVersionRange('2.1.220', '>=2.1.0 <2.1.251')).toBe(true);
    expect(satisfiesVersionRange('2.1.251', '>=2.1.0 <2.1.251')).toBe(false);
    expect(satisfiesVersionRange('0.1.4', '>=0.1.3-alpha.1 <0.1.5-alpha.1')).toBe(true);
    expect(satisfiesVersionRange('0.1.5-alpha.1', '>=0.1.3-alpha.1 <0.1.5-alpha.1')).toBe(false);
    expect(satisfiesVersionRange(undefined, '>=2.1.0')).toBe(false);
    expect(satisfiesVersionRange(undefined, '*')).toBe(true);
    expect(satisfiesVersionRange('2.6.2-canary.1', '^2.6.0')).toBe(true);
    expect(satisfiesVersionRange('2.5.2', '>=2.6.0 || =2.5.2')).toBe(true);
  });
});
