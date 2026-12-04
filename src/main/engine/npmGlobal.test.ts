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

describe('npmNodeModulesRoots 平台/env 注入', () => {
  it('注入 win32：PATH 末段 nodejs / APPDATA / ProgramFiles 都按 Windows 语义展开', () => {
    const roots = npmNodeModulesRoots({
      platform: 'win32',
      env: {
        Path: 'C:/Program Files/nodejs',
        APPDATA: 'C:/Users/me/AppData/Roaming',
        LOCALAPPDATA: 'C:/Users/me/AppData/Local',
        ProgramFiles: 'C:/Program Files',
        'ProgramFiles(x86)': 'C:/Program Files (x86)',
        NVM_HOME: 'C:/nvm',
        HOME: 'C:/Users/me',
      },
    });
    const keys = roots.map(pathKeyOf);

    expect(keys).toContain(pathKeyOf('C:/Program Files/nodejs/node_modules'));
    expect(keys).toContain(pathKeyOf('C:/Users/me/AppData/Roaming/npm/node_modules'));
    expect(keys).toContain(pathKeyOf('C:/Users/me/AppData/Local/nodejs/node_modules'));
    // POSIX 标准根不得混入 win32 列表（注入平台时它们会被 win32.normalize 改写形态，
    // 故不能只按 pathKeyOf 比较，需按末段结构断言）。
    expect(roots.some((r) => /^[\\/]*usr[\\/](local[\\/])?lib[\\/]node_modules$/.test(r))).toBe(false);
  });

  it('注入 linux：POSIX 标准根与 <prefix>/bin → <prefix>/lib/node_modules', () => {
    const roots = npmNodeModulesRoots({
      platform: 'linux',
      env: {
        PATH: '/opt/npm/bin:/usr/bin',
        HOME: '/home/me',
      },
    });
    const keys = roots.map(pathKeyOf);

    expect(keys).toContain(pathKeyOf('/usr/local/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/usr/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/home/me/.npm-global/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/opt/npm/lib/node_modules'));
  });

  it('注入 win32 时路径去重按大小写不敏感（NODEJS 与 nodejs 同一根）', () => {
    const roots = npmNodeModulesRoots({
      platform: 'win32',
      env: {
        Path: 'C:/Program Files/NODEJS',
        NVM_SYMLINK: 'c:/program files/nodejs',
      },
    });
    const key = pathKeyOf('C:/Program Files/nodejs/node_modules');
    expect(roots.filter((r) => pathKeyOf(r) === key)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('注入 linux 时路径去重保留大小写（/opt/NODEJS ≠ /opt/nodejs）', () => {
    const roots = npmNodeModulesRoots({ platform: 'linux', env: { Path: '/opt/NODEJS' } });
    expect(roots.map(pathKeyOf)).not.toContain(pathKeyOf('/opt/NODEJS/node_modules'));
  });

  it('注入 darwin：包含 Homebrew / MacPorts / Bun / NPM_CONFIG_PREFIX global roots', () => {
    const roots = npmNodeModulesRoots({
      platform: 'darwin',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin',
        HOME: '/Users/alice',
        NPM_CONFIG_PREFIX: '/Users/alice/.npm-custom',
      },
    });
    const keys = roots.map(pathKeyOf);
    expect(keys).toContain(pathKeyOf('/opt/homebrew/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/opt/local/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/Users/alice/.npm-custom/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/Users/alice/.bun/install/global/node_modules'));
    expect(keys).toContain(pathKeyOf('/Users/alice/.npm-global/lib/node_modules'));
    expect(keys).toContain(pathKeyOf('/Users/alice/.local/node/lib/node_modules'));

    const lowerRoots = npmNodeModulesRoots({
      platform: 'darwin',
      env: {
        PATH: '/usr/bin',
        HOME: '/Users/alice',
        npm_config_prefix: '/Users/alice/.lower-prefix',
      },
    });
    expect(lowerRoots.map(pathKeyOf)).toContain(pathKeyOf('/Users/alice/.lower-prefix/lib/node_modules'));
  });
});
