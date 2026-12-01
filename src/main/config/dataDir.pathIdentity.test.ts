/**
 * dataDir 临时目录判定的路径身份定向用例。
 *
 * 只走真实公开入口 `setDataDir`：打包态下它会尝试同步兜底指引，临时目录被
 * 拒绝时兜底文件不落盘。不能为了测试导出 private isTempDir。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ base: '', appData: '', userData: '', execDir: '' }));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: (name: string) => (name === 'appData' ? state.appData : state.userData),
    getAppPath: () => state.base,
    setPath: vi.fn(),
  },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { setDataDir } from './dataDir';

const originalExecPath = process.execPath;

function fallbackFile(): string {
  return join(state.appData, 'CyberSlots', 'data-path.json');
}

function fallbackDataDir(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(fallbackFile(), 'utf8')) as { dataDir?: unknown };
    return typeof raw.dataDir === 'string' ? raw.dataDir : undefined;
  } catch {
    return undefined;
  }
}

beforeEach(() => {
  state.base = mkdtempSync(join(homedir(), '.cs-data-path-'));
  state.appData = join(state.base, 'appData');
  state.userData = join(state.base, 'userData');
  state.execDir = join(state.base, 'exec');
  mkdirSync(state.appData, { recursive: true });
  mkdirSync(state.userData, { recursive: true });
  mkdirSync(state.execDir, { recursive: true });
  process.execPath = join(state.execDir, 'CyberSlots');
  rmSync(fallbackFile(), { force: true });
});

afterEach(() => {
  rmSync(state.base, { recursive: true, force: true });
});

afterAll(() => {
  process.execPath = originalExecPath;
});

describe('dataDir 临时目录判定', () => {
  it('tmpdir 自身与子目录都不写兜底指引', () => {
    setDataDir(tmpdir());
    expect(fallbackDataDir()).toBeUndefined();

    setDataDir(join(tmpdir(), 'cs-data-sub'));
    expect(fallbackDataDir()).toBeUndefined();
  });

  it('不同根（非 tmpdir）照常写兜底指引', () => {
    const target = join(state.base, 'real-data');
    setDataDir(target);
    expect(fallbackDataDir()).toBe(target);
  });

  it('tmpdir 的兄弟前缀目录不是临时目录（带分隔符边界）', () => {
    const sibling = `${tmpdir()}-sibling`;
    setDataDir(sibling);
    expect(fallbackDataDir()).toBe(sibling);
  });

  it.skipIf(process.platform === 'win32')('POSIX：大小写不同的路径不是 tmpdir（不无条件小写）', () => {
    const upper = tmpdir().toUpperCase();
    expect(upper).not.toBe(tmpdir());
    setDataDir(upper);
    expect(fallbackDataDir()).toBe(upper);
  });

  it('darwin 打包态把 data-path.json 写进 appData/CyberSlots，绝不写入 .app 内 execDir', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      const target = join(state.base, 'custom-mac-data');
      setDataDir(target);
      expect(fallbackDataDir()).toBe(target);
      expect(existsSync(join(dirname(process.execPath), 'data-path.json'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });
});
