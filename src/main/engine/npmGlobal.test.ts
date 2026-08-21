import { describe, expect, it } from 'vitest';

import { compareVersions } from './npmGlobal';

describe('compareVersions', () => {
  it('按 major/minor/patch 数值比较，不是字符串比较', () => {
    expect(compareVersions('0.38.0', '0.36.1')).toBeGreaterThan(0);
    expect(compareVersions('1.18.18', '1.18.9')).toBeGreaterThan(0);
    expect(compareVersions('2.1.238', '2.1.234')).toBeGreaterThan(0);
    expect(compareVersions('0.149.0', '0.146.0')).toBeGreaterThan(0);
  });

  it('相同版本返回 0，prerelease 低于同版本正式版', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.2.3', '1.2.3-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3-beta.2', '1.2.3-beta.1')).toBeGreaterThan(0);
  });
});
