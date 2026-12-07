/**
 * dataDir 临时目录判定的路径身份定向用例。
 *
 * 只走真实公开入口 `setDataDir`：打包态下它会尝试同步兜底指引，临时目录被
 * 拒绝时兜底文件不落盘。不能为了测试导出 private isTempDir。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  shell: {
    trashItem: vi.fn(async (target: string) => {
      rmSync(target, { recursive: true, force: true });
    }),
  },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  defaultDataDir,
  getDataDirStatus,
  inspectDataDir,
  logDataDirResolution,
  migrateDataDir,
  processPendingOldDataDir,
  readPointerWithSource,
  resolveUserDataDir,
  scheduleOldDataDirRemoval,
  setDataDir,
} from './dataDir';

const originalExecPath = process.execPath;

function fallbackFile(): string {
  return join(state.appData, 'CyberSlots', 'data-path.json');
}

function fallbackDataDir(): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(fallbackFile(), 'utf8')) as { dataDir?: string };
    return typeof raw.dataDir === 'string' ? raw.dataDir : undefined;
  } catch {
    return undefined;
  }
}

/** 目标可能因别的原因失败（不可写 / 父目录不存在）；这里只取「拒绝原因」用于断言不是临时目录。 */
function tempRejectionOf(target: string): string {
  try {
    setDataDir(target);
    return '';
  } catch (err) {
    return String((err as Error | undefined)?.message ?? err);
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
  it('双指针平台（Win/Linux）：tmpdir 自身与子目录都不写兜底指引，非临时目录正常写', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: savedPlatform === 'win32' ? 'win32' : 'linux', configurable: true });
    try {
      setDataDir(tmpdir());
      expect(fallbackDataDir()).toBeUndefined();

      setDataDir(join(tmpdir(), 'cs-data-sub'));
      expect(fallbackDataDir()).toBeUndefined();

      const target = join(state.base, 'real-data');
      setDataDir(target);
      expect(fallbackDataDir()).toBe(target);

      const sibling = `${tmpdir()}-sibling`;
      setDataDir(sibling);
      expect(fallbackDataDir()).toBe(sibling);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('Win/Linux 双指针允许 exe 旁临时目录指针，过滤仅限 macOS 单一全局指针', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: savedPlatform === 'win32' ? 'win32' : 'linux', configurable: true });
    try {
      const target = join(tmpdir(), 'cs-beside-temp');
      setDataDir(target);
      expect(readPointerWithSource()).toEqual({ dir: target, source: 'beside' });
      expect(fallbackDataDir()).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('darwin 打包态拒绝把主指针设为 tmpdir 或 /tmp 及其子目录，避免跨 $TMPDIR 环境首次生效重启回落', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      expect(() => setDataDir(tmpdir())).toThrow(/临时目录/u);
      expect(() => setDataDir(join(tmpdir(), 'cs-mac-sub'))).toThrow(/临时目录/u);
      expect(() => setDataDir('/tmp/cs-mac-tmp')).toThrow(/临时目录/u);
      expect(() => setDataDir('/private/tmp/cs-mac-tmp')).toThrow(/临时目录/u);
      expect(() => setDataDir('/var/tmp/cs-mac-vartmp')).toThrow(/临时目录/u);
      expect(() => setDataDir('/private/var/tmp/cs-mac-vartmp')).toThrow(/临时目录/u);
      expect(() => setDataDir('/var/folders/ab/cdef1234/T/cs-mac-tmp')).toThrow(/临时目录/u);
      expect(() => setDataDir('/private/var/folders/ab/cdef1234/T/cs-mac-tmp')).toThrow(/临时目录/u);
      expect(fallbackDataDir()).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('darwin 打包态 inspectDataDir 与 migrateDataDir 在复制/修改仓库前先拒绝临时目录', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      const tempTarget = join(tmpdir(), `cs-mac-preflight-${Date.now()}`);
      const inspected = await inspectDataDir(tempTarget);
      expect(inspected.writable).toBe(false);
      expect(inspected.writeError).toMatch(/临时目录/u);
      expect(existsSync(tempTarget)).toBe(false);

      writeFileSync(join(state.userData, 'settings.json'), '{"themeMode":"dark"}', 'utf8');
      await expect(migrateDataDir(tempTarget)).rejects.toThrow(/临时目录/u);
      expect(existsSync(tempTarget)).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it.skipIf(process.platform === 'win32')('POSIX：大小写不同的路径不是 tmpdir（不无条件小写）', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const upper = tmpdir().toUpperCase();
      expect(upper).not.toBe(tmpdir());
      setDataDir(upper);
      expect(fallbackDataDir()).toBe(upper);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it.skipIf(process.platform === 'win32')('darwin 词法兜底不误拒合法目录（.. 折叠 / 反斜杠是普通字符）', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      // ① 词法上落在 tmpdir 下、归一后离开临时根：不得判成临时目录（旧实现未折叠 .. 会误拒）
      const escape = `${tmpdir()}/../${state.base.replace(/^\/+/u, '')}/lexical-escape`;
      expect(tempRejectionOf(escape)).not.toMatch(/临时目录/u);
      // ② POSIX 下反斜杠是普通文件名字符：`/tmp\cs-x` 不在 `/tmp` 下（旧实现 `\`→`/` 会误拒）
      expect(tempRejectionOf('/tmp\\cs-lexical-backslash')).not.toMatch(/临时目录/u);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('darwin 词法兜底保留大小写：大小写不同的临时根不是临时目录', () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      // 只能在大写敏感宿主上断言：macOS 默认 APFS 大小写不敏感，`/TMP` 物理上就是 `/tmp`，
      // 由物理分支正确判为临时目录（这是对的，不是词法误拒）。
      expect(tempRejectionOf('/TMP/cs-lexical-case')).not.toMatch(/临时目录/u);
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('darwin 启动时忽略旧版本遗留的临时目录指针及其符号链接别名', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      mkdirSync(dirname(fallbackFile()), { recursive: true });
      writeFileSync(fallbackFile(), JSON.stringify({ dataDir: tmpdir() }), 'utf8');
      expect(readPointerWithSource()).toEqual({ source: 'default' });
      const alias = join(state.base, 'tmp-alias');
      symlinkSync(tmpdir(), alias, 'dir');
      writeFileSync(fallbackFile(), JSON.stringify({ dataDir: join(alias, 'stale-data') }), 'utf8');
      expect(readPointerWithSource()).toEqual({ source: 'default' });
      // resolveUserDataDir 在 initLogger 前不直打 warn，记账后由 logDataDirResolution 统一吐出 ignoredTempDir。
      resolveUserDataDir();
      const { log } = await import('../log/logger');
      vi.mocked(log.warn).mockClear();
      vi.mocked(log.info).mockClear();
      logDataDirResolution();
      expect(log.warn).toHaveBeenCalledWith(
        'app.startup',
        'temp dir pointer ignored as stale global anchor',
        expect.objectContaining({ dir: join(alias, 'stale-data') }),
      );
      expect(log.info).toHaveBeenCalledWith(
        'app.startup',
        'data dir resolved',
        expect.objectContaining({ source: 'default', ignoredTempDir: join(alias, 'stale-data') }),
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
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

  it('darwin 打包态删掉原默认目录后仍原位写回 data-path.json，下次启动不回退空默认目录', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.execPath = join(state.execDir, 'CyberSlots.app', 'Contents', 'MacOS', 'CyberSlots');
    try {
      const defDir = defaultDataDir();
      mkdirSync(defDir, { recursive: true });
      writeFileSync(join(defDir, 'settings.json'), '{}', 'utf8');
      const target = join(state.base, 'migrated-mac-data');
      mkdirSync(target, { recursive: true });
      setDataDir(target);

      // 当回收站清理某项失败时，必须保留 pending-remove.json 供下次启动重试，且主指针不受影响。
      const { shell } = await import('electron');
      vi.mocked(shell.trashItem).mockRejectedValueOnce(new Error('EACCES mock trash failure'));
      scheduleOldDataDirRemoval(defDir);
      // 模拟重启后从新目录 target 启动。
      state.userData = target;
      await processPendingOldDataDir();
      expect(existsSync(join(target, 'pending-remove.json'))).toBe(true);
      expect(fallbackDataDir()).toBe(target);

      // 重试成功：仅清掉默认目录内的其它旧数据，data-path.json 始终留在原位且清掉待删标记。
      await processPendingOldDataDir();
      expect(existsSync(join(defDir, 'settings.json'))).toBe(false);
      expect(existsSync(join(target, 'pending-remove.json'))).toBe(false);
      expect(fallbackDataDir()).toBe(target);
      expect(readPointerWithSource()).toEqual({ dir: target, source: 'beside' });
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('损坏或纯文本 data-path.json：记录诊断告警、Win/Linux 穿透兜底，显式置空不穿透；getDataDirStatus 正确识别自定义目录', async () => {
    const savedPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const fallbackTarget = join(state.base, 'fallback-data');
      mkdirSync(fallbackTarget, { recursive: true });
      mkdirSync(dirname(fallbackFile()), { recursive: true });
      writeFileSync(fallbackFile(), JSON.stringify({ dataDir: fallbackTarget }), 'utf8');

      const besideFile = join(state.execDir, 'data-path.json');
      // 损坏/纯文本 exe 旁指针应穿透读兜底并记录 pointerError
      writeFileSync(besideFile, '/plain/text/not-json', 'utf8');
      expect(readPointerWithSource()).toEqual({ dir: fallbackTarget, source: 'fallback' });
      resolveUserDataDir();
      const { log } = await import('../log/logger');
      vi.mocked(log.warn).mockClear();
      logDataDirResolution();
      expect(log.warn).toHaveBeenCalledWith(
        'app.startup',
        'invalid data path pointer ignored',
        expect.objectContaining({ error: expect.stringContaining('invalid JSON') }),
      );

      // 显式置空 {"dataDir": ""} 视为用户恢复默认，不穿透兜底
      writeFileSync(besideFile, JSON.stringify({ dataDir: '' }), 'utf8');
      expect(readPointerWithSource()).toEqual({ source: 'default' });

      // 重启进入自定义目录后，getDataDirStatus 必须报告 isCustom=true（不锁死「恢复默认」按钮）
      state.userData = fallbackTarget;
      writeFileSync(besideFile, JSON.stringify({ dataDir: fallbackTarget }), 'utf8');
      expect(getDataDirStatus()).toMatchObject({
        current: fallbackTarget,
        pointer: fallbackTarget,
        isCustom: true,
        needsRestart: false,
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    }
  });

  it('processPendingOldDataDir：隔离模式直接跳过，且绝不删除当前运行中的 userData', async () => {
    const defDir = defaultDataDir();
    mkdirSync(defDir, { recursive: true });
    writeFileSync(join(defDir, 'settings.json'), '{}', 'utf8');
    const customDir = join(state.base, 'custom-active');
    mkdirSync(customDir, { recursive: true });
    setDataDir(customDir);
    scheduleOldDataDirRemoval(defDir);
    state.userData = customDir;

    // 1) CS_USER_DATA_DIR 隔离运行必须跳过清理
    const prevEnv = process.env.CS_USER_DATA_DIR;
    process.env.CS_USER_DATA_DIR = join(state.base, 'isolated-smoke');
    try {
      await processPendingOldDataDir();
      expect(existsSync(join(defDir, 'settings.json'))).toBe(true);
      expect(existsSync(join(customDir, 'pending-remove.json'))).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.CS_USER_DATA_DIR;
      else process.env.CS_USER_DATA_DIR = prevEnv;
    }

    // 2) 若当前活跃 userData 恰好等于待删路径（如回落默认目录），必须拒绝删除并清掉陈旧标记
    state.userData = defDir;
    writeFileSync(join(defDir, 'pending-remove.json'), JSON.stringify({ removeOld: defDir }), 'utf8');
    await processPendingOldDataDir();
    expect(existsSync(join(defDir, 'settings.json'))).toBe(true);
    expect(existsSync(join(defDir, 'pending-remove.json'))).toBe(false);
  });

  it('符号链接别名与其尚未落盘的子目录会被识别为当前/嵌套目录并被迁移拒绝', async () => {
    const linkToCurrent = join(state.base, 'alias-current');
    symlinkSync(state.userData, linkToCurrent, process.platform === 'win32' ? 'junction' : 'dir');
    const nestedViaLink = join(linkToCurrent, 'not-yet-created', 'sub');

    expect((await inspectDataDir(linkToCurrent)).isCurrent).toBe(true);
    await expect(migrateDataDir(linkToCurrent)).rejects.toThrow(/当前数据目录/u);
    await expect(migrateDataDir(nestedViaLink)).rejects.toThrow(/位于当前数据目录内部/u);

    // 将 userData 挪进外层目录，通过外层符号链接反向包含当前目录也必须被拒绝
    const realOuter = join(state.base, 'real-outer');
    const innerUserData = join(realOuter, 'inner-user-data');
    mkdirSync(innerUserData, { recursive: true });
    const prevUserData = state.userData;
    state.userData = innerUserData;
    const linkOuter = join(state.base, 'alias-outer');
    symlinkSync(realOuter, linkOuter, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      await expect(migrateDataDir(linkOuter)).rejects.toThrow(/不能包含当前数据目录/u);
    } finally {
      state.userData = prevUserData;
    }
  });
});
