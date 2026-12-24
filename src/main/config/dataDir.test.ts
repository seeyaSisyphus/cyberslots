import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  base: '',
  appData: '',
  repo: '',
  userData: '',
  setPath: vi.fn((name: string, target: string) => {
    if (name === 'userData') state.userData = target;
  }),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'appData' ? state.appData : state.userData),
    getAppPath: () => state.repo,
    setPath: state.setPath,
    commandLine: { getSwitchValue: () => '' },
  },
  shell: { trashItem: vi.fn() },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { canonicalPathOrAncestorOf } from '../util/pathIdentity';
import { defaultDataDir, resolveUserDataDir } from './dataDir';

beforeEach(() => {
  state.base = mkdtempSync(join(tmpdir(), 'cs-strict-datadir-'));
  state.appData = join(state.base, 'production-app-data');
  state.repo = join(state.base, 'repo');
  mkdirSync(state.repo, { recursive: true });
  state.userData = '';
  state.setPath.mockClear();
  state.setPath.mockImplementation((name, target) => {
    if (name === 'userData') state.userData = target;
  });
  vi.stubEnv('CS_STRICT_ISOLATION', '1');
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(process, 'defaultApp');
  rmSync(state.base, { recursive: true, force: true });
});

describe('CS_STRICT_ISOLATION 启动前硬门禁', () => {
  it('合法仓外目录正常生效', () => {
    const target = join(state.base, 'isolated', 'userdata');
    const expected = canonicalPathOrAncestorOf(target);
    vi.stubEnv('CS_USER_DATA_DIR', target);
    expect(resolveUserDataDir()).toBe(expected);
    expect(state.userData).toBe(expected);
  });

  it('缺失或相对路径在 setPath 前失败', () => {
    vi.stubEnv('CS_USER_DATA_DIR', '');
    expect(() => resolveUserDataDir()).toThrow('requires an absolute');
    vi.stubEnv('CS_USER_DATA_DIR', 'relative/userdata');
    expect(() => resolveUserDataDir()).toThrow('requires an absolute');
    expect(state.setPath).not.toHaveBeenCalled();
  });

  it('目标等于、包含或被包含于默认生产目录均 fail-closed', () => {
    const production = defaultDataDir();
    for (const target of [production, join(production, 'child'), join(production, '..')]) {
      vi.stubEnv('CS_USER_DATA_DIR', target);
      expect(() => resolveUserDataDir()).toThrow('overlaps the production');
      state.setPath.mockClear();
    }
    expect(state.setPath).not.toHaveBeenCalled();
  });

  it('未受 override 影响的 pointer 目标也纳入生产集合', () => {
    const pointerTarget = join(state.base, 'pointer-production');
    writeFileSync(join(state.repo, '.data-path.json'), JSON.stringify({ dataDir: pointerTarget }));
    vi.stubEnv('CS_USER_DATA_DIR', join(pointerTarget, 'nested'));
    expect(() => resolveUserDataDir()).toThrow('overlaps the production');
    expect(state.setPath).not.toHaveBeenCalled();
  });

  it('setPath 失败不回退默认目录', () => {
    const target = join(state.base, 'isolated', 'userdata');
    vi.stubEnv('CS_USER_DATA_DIR', target);
    state.setPath.mockImplementation(() => {
      throw new Error('simulated setPath failure');
    });
    expect(() => resolveUserDataDir()).toThrow('simulated setPath failure');
    expect(state.userData).toBe('');
  });

  it('Harness 合成 HOME 下仍拒绝 launcher 记录的真实生产目录', () => {
    const production = join(state.base, 'real-production');
    vi.stubEnv('CS_TEST_HARNESS', '1');
    vi.stubEnv('CS_HARNESS_PRODUCTION_DATA_DIRS', JSON.stringify([production]));
    vi.stubEnv('CS_USER_DATA_DIR', join(production, 'nested'));
    expect(() => resolveUserDataDir()).toThrow('overlaps the production');
    expect(state.setPath).not.toHaveBeenCalled();
  });

  it('Harness 缺生产目录清单或严格开关非法值时 fail-closed', () => {
    vi.stubEnv('CS_TEST_HARNESS', '1');
    vi.stubEnv('CS_USER_DATA_DIR', join(state.base, 'isolated'));
    expect(() => resolveUserDataDir()).toThrow('production data directory list');
    vi.stubEnv('CS_HARNESS_PRODUCTION_DATA_DIRS', JSON.stringify([join(state.base, 'production')]));
    vi.stubEnv('CS_STRICT_ISOLATION', 'true');
    expect(() => resolveUserDataDir()).toThrow('Unknown strict isolation');
    expect(state.setPath).not.toHaveBeenCalled();
  });
});
