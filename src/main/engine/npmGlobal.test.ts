import { describe, expect, it } from 'vitest';

import { pathKeyOf } from '../util/pathFlavor';
import { compareVersions, npmNodeModulesRoots } from './npmGlobal';

const ENV_KEYS = ['Path', 'PATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'NVM_SYMLINK', 'NVM_HOME', 'HOME'] as const;

function withPathEnv(pathValue: string, extra: Record<string, string> = {}): string[] {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.PATH = pathValue;
  Object.assign(process.env, extra);
  try {
    return npmNodeModulesRoots();
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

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

describe('npmNodeModulesRoots 路径身份', () => {
  it('Windows PATH 末段大小写不敏感；同一根的两种写法按大小写不敏感去重', () => {
    const entry = 'C:/Program Files/NODEJS';
    const roots = withPathEnv(entry, { NVM_SYMLINK: 'C:/program files/nodejs' });
    const key = pathKeyOf(`${entry}/node_modules`);
    expect(roots.filter((r) => pathKeyOf(r) === key)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('POSIX PATH 末段大小写敏感（不把 NODEJS 当 nodejs）', () => {
    const roots = withPathEnv('/opt/NODEJS');
    expect(roots.map((r) => pathKeyOf(r))).not.toContain(pathKeyOf('/opt/NODEJS/node_modules'));
  });
});
