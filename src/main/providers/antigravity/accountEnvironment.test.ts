import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { antigravityAccountEnvironment } from './accountEnvironment';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeRoot(): { root: string; cliPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'agy-account-env-'));
  roots.push(root);
  const cliPath = join(root, 'fake-agy.cjs');
  writeFileSync(cliPath, '#!/usr/bin/env node\n');
  chmodSync(cliPath, 0o755);
  return { root, cliPath };
}

function inside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

describe('accountEnvironment', () => {
  it('slot1 使用默认登录：不隔离、不注入 env、ACP 参数保持裸 acp', () => {
    const { root, cliPath } = fakeRoot();
    const account = antigravityAccountEnvironment(1, { rootDir: root, cliPath });
    expect(account).toEqual({
      slot: 1,
      isolated: false,
      credentialIsolated: true,
      acpArgs: ['acp'],
      catalogKey: `${cliPath}#account-1`,
    });
    expect(existsSync(join(root, 'accounts', 'slot-1'))).toBe(false);
  });

  it.each([2, 3, 4] as const)('slot%i 隔离 HOME / GEMINI_HOME / XDG_CONFIG_HOME 并注入 ACP 目录', (slot) => {
    const { root, cliPath } = fakeRoot();
    const account = antigravityAccountEnvironment(slot, { rootDir: root, cliPath, isolatedCredentialsSupported: true });
    const home = join(root, 'accounts', `slot-${slot}`, 'home');
    const geminiDir = join(home, '.gemini');
    const xdgConfig = join(home, '.config');
    const appDataDir = 'antigravity-cli';

    expect(account).toMatchObject({
      slot,
      isolated: true,
      credentialIsolated: true,
      acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', appDataDir],
      catalogKey: `${cliPath}#account-${slot}`,
    });
    expect(account.env).toMatchObject({
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: geminiDir,
      XDG_CONFIG_HOME: xdgConfig,
    });
    expect(existsSync(xdgConfig)).toBe(true);
    expect(existsSync(join(geminiDir, appDataDir))).toBe(true);
    expect(statSync(xdgConfig).mode & 0o777).toBe(0o700);
    expect(statSync(join(geminiDir, appDataDir)).mode & 0o777).toBe(0o700);
  });

  it('隔离路径互不包含默认 HOME，各槽之间也不互相嵌套', () => {
    const { root, cliPath } = fakeRoot();
    const defaultHome = process.env.HOME ?? homedir();
    const homes = ([2, 3, 4] as const).map((slot) => antigravityAccountEnvironment(slot, { rootDir: root, cliPath }).env!.HOME!);
    for (const home of homes) {
      expect(inside(defaultHome, home)).toBe(false);
      expect(inside(home, defaultHome)).toBe(false);
    }
    for (let index = 0; index < homes.length; index += 1) {
      for (let other = index + 1; other < homes.length; other += 1) {
        expect(inside(homes[index]!, homes[other]!)).toBe(false);
        expect(inside(homes[other]!, homes[index]!)).toBe(false);
      }
    }
  });

  it('slot1 / slot2 的 catalogKey 按槽位和 CLI 身份分键，不会串目录', () => {
    const { root, cliPath } = fakeRoot();
    const keys = ([1, 2, 3, 4] as const).map((slot) => antigravityAccountEnvironment(slot, { rootDir: root, cliPath }).catalogKey);
    expect(new Set(keys).size).toBe(4);
    for (const [index, key] of keys.entries()) expect(key).toBe(`${cliPath}#account-${index + 1}`);
  });
});


describe('accountEnvironment · 凭据隔离事实', () => {
  it('显式关闭隔离能力时备用槽仍保持安全阻断', () => {
    const { root, cliPath } = fakeRoot();
    expect(antigravityAccountEnvironment(2, { rootDir: root, cliPath, isolatedCredentialsSupported: false }).credentialIsolated).toBe(false);
    expect(antigravityAccountEnvironment(2, { rootDir: root, cliPath, isolatedCredentialsSupported: true }).credentialIsolated).toBe(true);
    expect(antigravityAccountEnvironment(1, { rootDir: root, cliPath }).credentialIsolated).toBe(true);
  });

  it('Linux 默认使用文件凭据隔离，其他平台未验证前保持阻断', () => {
    const { root, cliPath } = fakeRoot();
    const account = antigravityAccountEnvironment(2, { rootDir: root, cliPath });
    expect(account.credentialIsolated).toBe(process.platform === 'linux');
    if (process.platform === 'linux') {
      expect(account.env).toMatchObject({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', BROWSER: '/bin/true' });
    }
  });

  it('备用隔离槽剥离宿主环境残留的 GCP / Gemini 凭据变量并隔离 XDG 缓存与状态目录', () => {
    const { root, cliPath } = fakeRoot();
    const keys = [
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'ANTIGRAVITY_SOURCE_METADATA',
    ] as const;
    const saved = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]));
    try {
      process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/host-service-account.json';
      process.env.GOOGLE_CLOUD_PROJECT = 'host-project-123';
      process.env.GEMINI_API_KEY = 'host-gemini-key';
      process.env.GOOGLE_API_KEY = 'host-google-key';
      process.env.ANTIGRAVITY_SOURCE_METADATA = 'host-meta';

      const account = antigravityAccountEnvironment(2, { rootDir: root, cliPath, isolatedCredentialsSupported: true });
      const home = join(root, 'accounts', 'slot-2', 'home');
      for (const k of keys) {
        expect(account.env?.[k]).toBeUndefined();
      }
      expect(account.env).toMatchObject({
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
      });
      expect(statSync(join(home, '.cache')).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, '.local', 'state')).mode & 0o777).toBe(0o700);
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
