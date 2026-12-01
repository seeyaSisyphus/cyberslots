// @vitest-environment node
/**
 * 桌面开机自启门面 × 平台后端（Windows 品牌登录项 / Linux XDG / macOS LaunchAgent + 兼容薄后端）。
 *
 * 这组用例钉住拆分后最容易「静默坏掉」的五件事：
 *  1. Windows 启用状态按品牌值名从 `launchItems` 对账，历史 AUMID 项只作迁移前兜底；
 *  2. 开/关都先写品牌值名、再清历史 AUMID（关闭时「关就是关」，开启时不双重启动）；
 *  3. 启动迁移继承既有启停状态 —— 任务管理器里已停用的**不复活**；
 *  4. 未打包 / 未知平台一律 `supported:false`，门面**不调后端写系统**；
 *  5. Linux 仍走既有 `linuxAutostart` 真源（只写临时 appData，不碰用户真实目录），
 *     macOS 生产走 `autostart/darwin.ts`（LaunchAgent，见 `darwinAutostart.test.ts`），下方保留旧版 `openAtLogin` 薄适配器契约。
 *
 * 契约 448 的门面 parity 也在这里：`windowState` 的旧导出必须与门面同一函数引用，
 * 且 `fn.length` 保持 0 / 1 / 0。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dir: '',
  isPackaged: true,
  openAtLogin: false,
  launchItems: [] as Array<{ name: string; enabled?: boolean }>,
  setCalls: [] as Array<{ openAtLogin: boolean; name: string }>,
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.dir,
    get isPackaged() {
      return state.isPackaged;
    },
    getLoginItemSettings: () => ({ openAtLogin: state.openAtLogin, launchItems: state.launchItems }),
    setLoginItemSettings: (options: { openAtLogin: boolean; name: string }) => {
      state.setCalls.push(options);
      state.launchItems = state.launchItems.filter((item) => item.name !== options.name);
      if (options.openAtLogin) state.launchItems.push({ name: options.name, enabled: true });
      if (options.name === 'CyberSlots') state.openAtLogin = options.openAtLogin;
    },
  },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import * as legacyWindowState from '../windowState';
import * as autostart from './autostart';
import {
  createDarwinAutostartBackend,
  createWindowsAutostartBackend,
  type LoginItemHost,
} from './autostart/backends';
import { createAutostartFacade } from './autostart/core';
import { createLinuxAutostartBackend, type LinuxAutostartPorts } from './autostart/linux';
import { AUTOSTART_FILE_NAME, buildAutostartEntry } from './linuxAutostart';

const APPIMAGE = '/home/u/Apps/CyberSlots-0.1.0-linux-x86_64.AppImage';
const ORIGINAL_APPIMAGE = process.env.APPIMAGE;

function autostartFile(): string {
  return join(state.dir, 'autostart', AUTOSTART_FILE_NAME);
}

function writeLinuxEntry(execPath: string): void {
  mkdirSync(join(state.dir, 'autostart'), { recursive: true });
  writeFileSync(
    autostartFile(),
    buildAutostartEntry({ execPath, args: ['--no-sandbox'], kind: 'appimage' }),
    'utf8',
  );
}

/** 可注入的 Electron 登录项 host（不碰真实注册表）。 */
function loginItemHost(
  initial: Array<{ name: string; enabled?: boolean }>,
  packaged = true,
): LoginItemHost & { calls: Array<{ openAtLogin: boolean; name: string }>; items: () => Array<{ name: string; enabled?: boolean }> } {
  let items = initial.map((item) => ({ ...item }));
  const calls: Array<{ openAtLogin: boolean; name: string }> = [];
  return {
    calls,
    isPackaged: () => packaged,
    items: () => items,
    getLoginItemSettings: () => ({ launchItems: items }),
    setLoginItemSettings: (options) => {
      calls.push(options);
      items = items.filter((item) => item.name !== options.name);
      if (options.openAtLogin) items.push({ name: options.name, enabled: true });
    },
  };
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-autostart-facade-'));
  state.isPackaged = true;
  state.openAtLogin = false;
  state.launchItems = [];
  state.setCalls = [];
  process.env.APPIMAGE = APPIMAGE;
});

afterEach(() => {
  if (ORIGINAL_APPIMAGE === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = ORIGINAL_APPIMAGE;
  rmSync(state.dir, { recursive: true, force: true });
});

describe('Windows 后端：品牌值名与 launchItems 对账', () => {
  it('品牌项存在：按品牌项 enabled 判定', () => {
    const host = loginItemHost([{ name: 'CyberSlots', enabled: true }]);
    expect(createWindowsAutostartBackend(host).readEnabled()).toBe(true);

    const disabled = loginItemHost([{ name: 'CyberSlots', enabled: false }]);
    expect(createWindowsAutostartBackend(disabled).readEnabled()).toBe(false);
  });

  it('只有历史 AUMID 项：迁移前仍认旧状态', () => {
    const enabled = loginItemHost([{ name: 'com.cyberslots.desktop', enabled: true }]);
    expect(createWindowsAutostartBackend(enabled).readEnabled()).toBe(true);

    const disabled = loginItemHost([{ name: 'com.cyberslots.desktop', enabled: false }]);
    expect(createWindowsAutostartBackend(disabled).readEnabled()).toBe(false);
  });

  it('品牌项优先：品牌已停用不会被历史项「复活」成开', () => {
    const host = loginItemHost([
      { name: 'CyberSlots', enabled: false },
      { name: 'com.cyberslots.desktop', enabled: true },
    ]);
    expect(createWindowsAutostartBackend(host).readEnabled()).toBe(false);
  });

  it('开启：先写品牌值名，再清历史 AUMID', () => {
    const host = loginItemHost([{ name: 'com.cyberslots.desktop', enabled: false }]);
    createWindowsAutostartBackend(host).setEnabled(true);
    expect(host.calls).toEqual([
      { openAtLogin: true, name: 'CyberSlots' },
      { openAtLogin: false, name: 'com.cyberslots.desktop' },
    ]);
    expect(host.items()).toEqual([{ name: 'CyberSlots', enabled: true }]);
  });

  it('关闭：同样先按品牌值名关，再清历史 AUMID（关就是关）', () => {
    const host = loginItemHost([{ name: 'CyberSlots', enabled: true }]);
    createWindowsAutostartBackend(host).setEnabled(false);
    expect(host.calls).toEqual([
      { openAtLogin: false, name: 'CyberSlots' },
      { openAtLogin: false, name: 'com.cyberslots.desktop' },
    ]);
    expect(host.items()).toEqual([]);
  });

  it('未打包：启停不写系统登录项', () => {
    const host = loginItemHost([], false);
    createWindowsAutostartBackend(host).setEnabled(true);
    expect(host.calls).toEqual([]);
  });

  it('迁移：历史项启用且无品牌项 → 清旧并写品牌', () => {
    const host = loginItemHost([{ name: 'com.cyberslots.desktop', enabled: true }]);
    createWindowsAutostartBackend(host).heal();
    expect(host.calls).toEqual([
      { openAtLogin: false, name: 'com.cyberslots.desktop' },
      { openAtLogin: true, name: 'CyberSlots' },
    ]);
    expect(host.items()).toEqual([{ name: 'CyberSlots', enabled: true }]);
  });

  it('迁移：历史项已停用 → 只清旧，不复活', () => {
    const host = loginItemHost([{ name: 'com.cyberslots.desktop', enabled: false }]);
    createWindowsAutostartBackend(host).heal();
    expect(host.calls).toEqual([{ openAtLogin: false, name: 'com.cyberslots.desktop' }]);
    expect(host.items()).toEqual([]);
  });

  it('迁移：品牌项已在位 → 只清旧，不改品牌开关', () => {
    const host = loginItemHost([
      { name: 'CyberSlots', enabled: false },
      { name: 'com.cyberslots.desktop', enabled: true },
    ]);
    createWindowsAutostartBackend(host).heal();
    expect(host.calls).toEqual([{ openAtLogin: false, name: 'com.cyberslots.desktop' }]);
    expect(host.items()).toEqual([{ name: 'CyberSlots', enabled: false }]);
  });

  it('迁移：没有历史项 → 不写任何键；未打包 → 不触碰', () => {
    const clean = loginItemHost([{ name: 'CyberSlots', enabled: true }]);
    createWindowsAutostartBackend(clean).heal();
    expect(clean.calls).toEqual([]);

    const dev = loginItemHost([{ name: 'com.cyberslots.desktop', enabled: true }], false);
    createWindowsAutostartBackend(dev).heal();
    expect(dev.calls).toEqual([]);
  });
});

describe('macOS 兼容薄后端：Electron openAtLogin 契约（生产已切 LaunchAgent）', () => {
  it('读取 openAtLogin', () => {
    const host = loginItemHost([]);
    host.getLoginItemSettings = () => ({ openAtLogin: true, launchItems: [] });
    expect(createDarwinAutostartBackend(host).readEnabled()).toBe(true);
  });

  it('写入沿用 Electron API（含品牌值名参数，与拆分前一致）', () => {
    const host = loginItemHost([]);
    createDarwinAutostartBackend(host).setEnabled(true);
    expect(host.calls).toEqual([{ openAtLogin: true, name: 'CyberSlots' }]);
  });

  it('未打包不写；heal 无操作', () => {
    const host = loginItemHost([], false);
    const backend = createDarwinAutostartBackend(host);
    backend.setEnabled(true);
    backend.heal();
    expect(host.calls).toEqual([]);
  });
});

describe('Linux 后端：复用 XDG 真源并守住开发态不写', () => {
  function ports(packaged: boolean): LinuxAutostartPorts & {
    calls: { enabled: number; heal: number; reads: number; writes: boolean[] };
  } {
    const calls = { enabled: 0, heal: 0, reads: 0, writes: [] as boolean[] };
    return {
      calls,
      isPackaged: () => packaged,
      readEnabled: () => {
        calls.reads += 1;
        return true;
      },
      setEnabled: (enabled) => {
        calls.enabled += 1;
        calls.writes.push(enabled);
      },
      heal: () => {
        calls.heal += 1;
      },
    };
  }

  it('已打包：读/写/自愈全部转发到既有实现', () => {
    const p = ports(true);
    const backend = createLinuxAutostartBackend(p);
    expect(backend.readEnabled()).toBe(true);
    backend.setEnabled(true);
    backend.heal();
    expect(p.calls).toEqual({ enabled: 1, heal: 1, reads: 1, writes: [true] });
  });

  it('未打包：写与自愈都不落到系统', () => {
    const p = ports(false);
    const backend = createLinuxAutostartBackend(p);
    backend.setEnabled(true);
    backend.heal();
    expect(p.calls).toEqual({ enabled: 0, heal: 0, reads: 0, writes: [] });
  });
});

describe('门面内核：投影与不写入纪律', () => {
  function backend(initial = false): {
    id: string;
    readEnabled: () => boolean;
    setEnabled: (enabled: boolean) => void;
    heal: () => void;
    writes: boolean[];
    heals: number;
  } {
    let enabled = initial;
    const writes: boolean[] = [];
    let heals = 0;
    return {
      id: 'test-backend',
      writes,
      get heals() {
        return heals;
      },
      readEnabled: () => enabled,
      setEnabled: (value) => {
        enabled = value;
        writes.push(value);
      },
      heal: () => {
        heals += 1;
      },
    };
  }

  it('受支持平台：状态由后端读取，开关写入后回读', () => {
    const b = backend(false);
    const facade = createAutostartFacade(() => ({ platform: 'win32', isPackaged: true, backend: b }));
    expect(facade.loginItemStatus()).toEqual({
      supported: true,
      enabled: false,
      isPackaged: true,
      platform: 'win32',
    });
    expect(facade.setLoginItemEnabled(true)).toEqual({
      supported: true,
      enabled: true,
      isPackaged: true,
      platform: 'win32',
    });
    expect(b.writes).toEqual([true]);
  });

  it('三态后端读取失败时透出 queryFailed，不把 unknown 当确定关闭', () => {
    const readEnabled = vi.fn(() => false);
    const facade = createAutostartFacade(() => ({
      platform: 'darwin',
      isPackaged: true,
      backend: {
        id: 'darwin-test',
        readEnabled,
        readState: () => 'unknown' as const,
        setEnabled: () => undefined,
        heal: () => undefined,
      },
    }));
    expect(facade.loginItemStatus()).toEqual({
      supported: true,
      enabled: false,
      isPackaged: true,
      platform: 'darwin',
      queryFailed: true,
    });
    expect(readEnabled).not.toHaveBeenCalled();
  });

  it('未知平台（无后端）：supported:false，开关不写', () => {
    const b = backend(false);
    const facade = createAutostartFacade(() => ({ platform: 'aix', isPackaged: true, backend: null }));
    expect(facade.loginItemStatus()).toEqual({
      supported: false,
      enabled: false,
      isPackaged: true,
      platform: 'aix',
    });
    expect(facade.setLoginItemEnabled(true).supported).toBe(false);
    expect(b.writes).toEqual([]);
  });

  it('未打包：即使有后端也 supported:false，开关与自愈都不调后端', () => {
    const b = backend(true);
    const facade = createAutostartFacade(() => ({ platform: 'win32', isPackaged: false, backend: b }));
    expect(facade.loginItemStatus()).toEqual({
      supported: false,
      enabled: false,
      isPackaged: false,
      platform: 'win32',
    });
    expect(facade.setLoginItemEnabled(false).supported).toBe(false);
    facade.healAutostart();
    expect(b.writes).toEqual([]);
    expect(b.heals).toBe(0);
  });

  it('已打包：heal 转发给后端；后端抛错不阻塞启动', () => {
    const b = backend(false);
    const ok = createAutostartFacade(() => ({ platform: 'linux', isPackaged: true, backend: b }));
    ok.healAutostart();
    expect(b.heals).toBe(1);

    const onHealError = vi.fn();
    const boom = createAutostartFacade(() => ({
      platform: 'linux',
      isPackaged: true,
      backend: { ...backend(false), id: 'boom-backend', heal: () => { throw new Error('boom'); } },
      onHealError,
    }));
    expect(() => boom.healAutostart()).not.toThrow();
    expect(onHealError).toHaveBeenCalledWith('boom-backend', 'linux', expect.any(Error));
  });
});

describe('生产装配与兼容入口', () => {
  it('按平台选择后端；未知平台没有后端', () => {
    expect(autostart.__autostartBackendForTest('win32')?.id).toBe('windows-login-item');
    expect(autostart.__autostartBackendForTest('linux')?.id).toBe('linux-xdg');
    expect(autostart.__autostartBackendForTest('darwin')?.id).toBe('darwin-launch-agent');
    expect(autostart.__autostartBackendForTest('aix')).toBeNull();
  });

  it('windowState 旧导出 = 门面同一函数（parity），fn.length 保持', () => {
    expect(legacyWindowState.loginItemStatus).toBe(autostart.loginItemStatus);
    expect(legacyWindowState.setLoginItemEnabled).toBe(autostart.setLoginItemEnabled);
    expect(legacyWindowState.migrateLoginItem).toBe(autostart.migrateLoginItem);
    expect(autostart.loginItemStatus.length).toBe(0);
    expect(autostart.setLoginItemEnabled.length).toBe(1);
    expect(autostart.healAutostart.length).toBe(0);
    expect(autostart.migrateLoginItem.length).toBe(0);
  });

  it('index.ts 启动只调用一次门面 heal，不再直连平台实现', () => {
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(source.match(/\bhealAutostart\(\)/g) ?? []).toHaveLength(1);
    expect(source).not.toContain('migrateLoginItem');
    expect(source).not.toContain('healLinuxAutostart');
  });
});

describe.skipIf(process.platform !== 'linux')('生产门面 × Linux XDG 真链路（临时 appData）', () => {
  it('状态与开关走既有 linuxAutostart：只写临时目录', () => {
    expect(autostart.loginItemStatus()).toEqual({
      supported: true,
      enabled: false,
      isPackaged: true,
      platform: 'linux',
    });

    expect(autostart.setLoginItemEnabled(true)).toEqual({
      supported: true,
      enabled: true,
      isPackaged: true,
      platform: 'linux',
    });
    expect(existsSync(autostartFile())).toBe(true);
    expect(readFileSync(autostartFile(), 'utf8')).toContain(`Exec=${APPIMAGE} --no-sandbox`);

    expect(autostart.setLoginItemEnabled(false)).toEqual({
      supported: true,
      enabled: false,
      isPackaged: true,
      platform: 'linux',
    });
    expect(existsSync(autostartFile())).toBe(false);
  });

  it('未打包：supported:false 且不写文件', () => {
    state.isPackaged = false;
    expect(autostart.loginItemStatus()).toEqual({
      supported: false,
      enabled: false,
      isPackaged: false,
      platform: 'linux',
    });
    expect(autostart.setLoginItemEnabled(true)).toEqual({
      supported: false,
      enabled: false,
      isPackaged: false,
      platform: 'linux',
    });
    expect(existsSync(autostartFile())).toBe(false);
  });

  it('heal 走 Linux 后端：路径漂移重写，已停用不复活', () => {
    writeLinuxEntry('/old/CyberSlots-0.0.9-linux-x86_64.AppImage');
    autostart.healAutostart();
    expect(readFileSync(autostartFile(), 'utf8')).toContain(`Exec=${APPIMAGE} --no-sandbox`);

    writeFileSync(
      autostartFile(),
      `${readFileSync(autostartFile(), 'utf8')}X-GNOME-Autostart-enabled=false\n`,
      'utf8',
    );
    const before = readFileSync(autostartFile(), 'utf8');
    autostart.healAutostart();
    expect(readFileSync(autostartFile(), 'utf8')).toBe(before);
  });

  it('兼容入口 migrateLoginItem 在非 Windows 保持旧语义：不触发 Linux heal', () => {
    writeLinuxEntry('/old/CyberSlots-0.0.9-linux-x86_64.AppImage');
    const before = readFileSync(autostartFile(), 'utf8');
    autostart.migrateLoginItem();
    expect(readFileSync(autostartFile(), 'utf8')).toBe(before);
  });
});
