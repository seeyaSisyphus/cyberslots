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
    if (process.platform !== 'win32') {
      expect(statSync(xdgConfig).mode & 0o777).toBe(0o700);
      expect(statSync(join(geminiDir, appDataDir)).mode & 0o777).toBe(0o700);
    }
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

  it('备用隔离槽仅白名单透传安全运行变量，彻底剥离宿主 GCP / API / Antigravity / Keyring / XDG 与未知密钥并隔离目录', () => {
    const { root, cliPath } = fakeRoot();
    const blockedKeys = [
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_QUOTA_PROJECT',
      'GCLOUD_PROJECT',
      'CLOUDSDK_CORE_PROJECT',
      'CLOUDSDK_CONFIG',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'GOOGLE_VERTEX_LOCATION',
      'ANTIGRAVITY_PROJECT_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_TRAJECTORY_ID',
      'ANTIGRAVITY_CSRF_TOKEN',
      'ANTIGRAVITY_LS_ADDRESS',
      'ANTIGRAVITY_SOURCE_METADATA',
      'ANTIGRAVITY_APP_DATA_DIR',
      'VERTEX_RAG_EXP',
      'CLOUD_CODE_URL',
      'GCP_PROJECT',
      'GNOME_KEYRING_CONTROL',
      'XDG_RUNTIME_DIR',
      'XDG_DATA_DIRS',
      'XDG_CONFIG_DIRS',
      'APPDATA',
      'LOCALAPPDATA',
      'HOMEDRIVE',
      'HOMEPATH',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'CUSTOM_HOST_SECRET',
      'google_cloud_project',
      'Google_Application_Credentials',
      'xdg_cache_home',
      'appdata',
    ] as const;
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      NODE_EXTRA_CA_CERTS: '/tmp/corp-ca.pem',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      TZ: 'Asia/Shanghai',
      TERM: 'xterm-256color',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      HOME: '/host/home/alice',
      USERPROFILE: '/host/home/alice',
      GEMINI_HOME: '/host/home/alice/.gemini',
      XDG_CONFIG_HOME: '/host/xdg/config',
      XDG_CACHE_HOME: '/host/xdg/cache',
      XDG_DATA_HOME: '/host/xdg/data',
      XDG_STATE_HOME: '/host/xdg/state',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      BROWSER: '/usr/bin/firefox',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/host-service-account.json',
      GOOGLE_CLOUD_PROJECT: 'host-project-123',
      GOOGLE_CLOUD_QUOTA_PROJECT: 'host-quota-project',
      GCLOUD_PROJECT: 'host-gcloud-project',
      CLOUDSDK_CORE_PROJECT: 'host-cloudsdk-project',
      CLOUDSDK_CONFIG: '/host/.config/gcloud',
      GEMINI_API_KEY: 'host-gemini-key',
      GOOGLE_API_KEY: 'host-google-key',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_VERTEX_LOCATION: 'us-central1',
      ANTIGRAVITY_PROJECT_ID: 'host-agy-project',
      ANTIGRAVITY_CONVERSATION_ID: 'host-conv-id',
      ANTIGRAVITY_TRAJECTORY_ID: 'host-traj-id',
      ANTIGRAVITY_CSRF_TOKEN: 'host-csrf-token',
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321',
      ANTIGRAVITY_SOURCE_METADATA: 'host-meta',
      ANTIGRAVITY_APP_DATA_DIR: '/host/agy-appdata',
      VERTEX_RAG_EXP: '1',
      CLOUD_CODE_URL: 'https://internal.example',
      GCP_PROJECT: 'host-gcp-project',
      GNOME_KEYRING_CONTROL: '/run/user/1000/keyring',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_DATA_DIRS: '/host/share',
      XDG_CONFIG_DIRS: '/host/etc/xdg',
      APPDATA: '/host/AppData/Roaming',
      LOCALAPPDATA: '/host/AppData/Local',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\alice',
      OPENAI_API_KEY: 'sk-host-openai',
      ANTHROPIC_API_KEY: 'sk-ant-host',
      AWS_SECRET_ACCESS_KEY: 'aws-host-secret',
      CUSTOM_HOST_SECRET: 'host-only-secret',
      google_cloud_project: 'host-project-lowercase',
      Google_Application_Credentials: '/tmp/mixed-case.json',
      xdg_cache_home: '/host/mixed-cache',
      appdata: '/host/mixed-appdata',
    };

    const account = antigravityAccountEnvironment(2, {
      rootDir: root,
      cliPath,
      isolatedCredentialsSupported: true,
      env: hostEnv,
      platform: 'linux',
    });
    const home = join(root, 'accounts', 'slot-2', 'home');
    for (const k of blockedKeys) {
      expect(account.env?.[k]).toBeUndefined();
    }
    expect(account.env).toMatchObject({
      PATH: '/usr/local/bin:/usr/bin',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      NODE_EXTRA_CA_CERTS: '/tmp/corp-ca.pem',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      TZ: 'Asia/Shanghai',
      TERM: 'xterm-256color',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: join(home, '.gemini'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null',
      BROWSER: '/bin/true',
    });
    if (process.platform !== 'win32') {
      expect(statSync(join(home, '.cache')).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, '.local', 'share')).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, '.local', 'state')).mode & 0o777).toBe(0o700);
    }
  });

  it('Windows 隔离槽保留必要系统变量、规范化 Path 并隔离 APPDATA / LOCALAPPDATA / HOMEDRIVE', () => {
    const { root, cliPath } = fakeRoot();
    const account = antigravityAccountEnvironment(3, {
      rootDir: root,
      cliPath,
      isolatedCredentialsSupported: true,
      platform: 'win32',
      env: {
        Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        HOMEDRIVE: 'C:',
        HOMEPATH: '\\Users\\alice',
        GOOGLE_CLOUD_PROJECT: 'host-win-project',
        SECRET_TOKEN: 'host-win-secret',
      },
    });
    const home = join(root, 'accounts', 'slot-3', 'home');
    expect(account.env).toMatchObject({
      PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
    });
    const driveMatch = /^([A-Za-z]:)([\\/].*)$/.exec(home);
    if (driveMatch) {
      expect(account.env?.HOMEDRIVE).toBe(driveMatch[1]);
      expect(account.env?.HOMEPATH).toBe(driveMatch[2]);
    } else {
      expect(account.env?.HOMEDRIVE).toBeUndefined();
      expect(account.env?.HOMEPATH).toBeUndefined();
    }
    expect(account.env?.GOOGLE_CLOUD_PROJECT).toBeUndefined();
    expect(account.env?.SECRET_TOKEN).toBeUndefined();
    expect(existsSync(join(home, 'AppData', 'Roaming'))).toBe(true);
    expect(existsSync(join(home, 'AppData', 'Local'))).toBe(true);
  });

  it('不同隔离槽（slot2 vs slot3）之间缓存与配置目录互不共享', () => {
    const { root, cliPath } = fakeRoot();
    const slot2 = antigravityAccountEnvironment(2, { rootDir: root, cliPath, isolatedCredentialsSupported: true }).env!;
    const slot3 = antigravityAccountEnvironment(3, { rootDir: root, cliPath, isolatedCredentialsSupported: true }).env!;
    for (const key of ['HOME', 'USERPROFILE', 'GEMINI_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'] as const) {
      expect(slot2[key]).toBeTruthy();
      expect(slot3[key]).toBeTruthy();
      expect(slot2[key]).not.toBe(slot3[key]);
    }
  });
});
