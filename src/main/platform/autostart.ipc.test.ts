// @vitest-environment node
/**
 * 开机自启 IPC 真实消费路径：`registerIpc` → `platform/autostart` 门面 → Linux XDG 后端
 * → `linuxAutostart` 真源（只写临时 appData）。
 *
 * 结构测试只能证明 import 位置；这里真注册一次 IPC 并调用两个 handler，钉住：
 *  ① `app:login-item-get` 返回的 IPC 形状与拆分前完全一致；
 *  ② `app:login-item-set` 真的经过同一个门面并回读系统真源；
 *  ③ 未打包时 handler 仍回 `supported:false` 且不写文件。
 *
 * 只 mock 掉与本链路无关的窗口/监视器初始化（与 `src/main/ipc.application.test.ts`
 * 同一套最小替身），不 mock `platform/autostart` / `linuxAutostart` 本身。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  dir: '',
  isPackaged: true,
  openAtLogin: false,
  launchItems: [] as Array<{ name: string; enabled?: boolean }>,
}));

const captured = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  factory: vi.fn(),
}));

vi.mock('electron', () => {
  class BrowserWindowMock {
    static getAllWindows(): unknown[] {
      return [];
    }
    static fromWebContents(): undefined {
      return undefined;
    }
    webContents = { send: vi.fn(), once: vi.fn(), isLoading: () => false };
    isDestroyed(): boolean {
      return false;
    }
  }
  return {
    app: {
      getName: () => 'CyberSlots',
      getVersion: () => '0.1.0',
      getPath: () => state.dir,
      get isPackaged() {
        return state.isPackaged;
      },
      getLoginItemSettings: () => ({ openAtLogin: state.openAtLogin, launchItems: state.launchItems }),
      setLoginItemSettings: vi.fn(),
      on: vi.fn(),
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow: BrowserWindowMock,
    dialog: {},
    ipcMain: {
      handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) =>
        captured.handlers.set(channel, fn),
      on: vi.fn(),
    },
    nativeImage: { createFromPath: () => ({}) },
    shell: { openPath: async () => '' },
    powerMonitor: { on: vi.fn(), off: vi.fn() },
    safeStorage: { isEncryptionAvailable: () => false },
    desktopCapturer: { getSources: async () => [] },
    screen: { getPrimaryDisplay: () => ({}) },
  };
});
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => join(state.dir, 'logs'),
  writeRendererLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: () => 0,
}));
vi.mock('../webbrowser/externalCapture', () => ({ registerExternalCaptureIpc: vi.fn() }));
vi.mock('../fs/fileWatcher', () => ({ initFileWatcher: vi.fn(), setWatchedFiles: vi.fn(), clearWatcher: vi.fn() }));
vi.mock('../notify/NotificationCenter', () => ({
  notificationCenter: () => ({
    markReadForRequest: vi.fn(),
    markReadForSession: vi.fn(),
    markReadForKind: vi.fn(),
  }),
}));
vi.mock('../engine/engineCliUpdate', () => ({
  computeAllEngineCliPlans: vi.fn(async () => []),
  cancelEngineCliUpdate: vi.fn(),
  engineCliUpdateQueued: vi.fn(() => []),
  engineCliUpdateRunning: vi.fn(() => false),
  flushQueuedEngineCliUpdate: vi.fn(async () => undefined),
  runEngineCliUpdate: vi.fn(async () => ({ ok: false })),
  setEngineCliUpdateOutcomeListener: vi.fn(),
  setEngineCliUpdateProgressListener: vi.fn(),
}));
vi.mock('../composition/application', () => ({ createApplicationServices: captured.factory }));

import { IPC } from '@shared/ipc';
import type { SettingsStore } from '../config/settings';
import { registerIpc } from '../ipc';
import { AUTOSTART_FILE_NAME } from './linuxAutostart';

const APPIMAGE = '/home/u/Apps/CyberSlots-0.1.0-linux-x86_64.AppImage';
const ORIGINAL_APPIMAGE = process.env.APPIMAGE;

function autostartFile(): string {
  return join(state.dir, 'autostart', AUTOSTART_FILE_NAME);
}

function register(): void {
  captured.handlers.clear();
  const settings = {
    get: () => ({ userPricing: [], pricingExcluded: [], language: 'zh', contextMenuEnabled: false }),
  } as unknown as SettingsStore;
  registerIpc(
    {} as never, // sessions
    {} as never, // directUsage
    settings,
    {} as never, // cron
    {} as never, // opencodeHost
    {} as never, // dshCatalog
    {} as never, // terminal
    {} as never, // race
    {} as never, // browser
    {} as never, // computer
    {} as never, // vision
    {} as never, // skillService
    undefined, // pet
    undefined, // webBrowser
    undefined, // broadcastSettings
    undefined, // onEngineCliUpdateOutcome
    undefined, // onEngineCliUpdateProgress
    undefined, // application
  );
}

function invoke(channel: string, ...args: unknown[]): unknown {
  const fn = captured.handlers.get(channel);
  if (!fn) throw new Error(`handler not registered: ${channel}`);
  return fn({}, ...args);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cs-autostart-ipc-'));
  state.isPackaged = true;
  state.openAtLogin = false;
  state.launchItems = [];
  process.env.APPIMAGE = APPIMAGE;
  register();
});

afterEach(() => {
  if (ORIGINAL_APPIMAGE === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = ORIGINAL_APPIMAGE;
  rmSync(state.dir, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('app:login-item IPC × 自启门面', () => {
  it('get/set 走同一门面，返回 IPC 形状与拆分前一致', async () => {
    const initial = await invoke(IPC.appLoginItemGet);
    expect(initial).toEqual({
      supported: true,
      enabled: false,
      isPackaged: true,
      platform: 'linux',
    });
    expect(Object.keys(initial as object).sort()).toEqual(['enabled', 'isPackaged', 'platform', 'supported']);

    const enabled = await invoke(IPC.appLoginItemSet, true);
    expect(enabled).toEqual({
      supported: true,
      enabled: true,
      isPackaged: true,
      platform: 'linux',
    });
    expect(existsSync(autostartFile())).toBe(true);

    const disabled = await invoke(IPC.appLoginItemSet, false);
    expect(disabled).toEqual({
      supported: true,
      enabled: false,
      isPackaged: true,
      platform: 'linux',
    });
    expect(existsSync(autostartFile())).toBe(false);
  });

  it('未打包：handler 回 supported:false，且不写系统自启动', async () => {
    state.isPackaged = false;
    expect(await invoke(IPC.appLoginItemGet)).toEqual({
      supported: false,
      enabled: false,
      isPackaged: false,
      platform: 'linux',
    });
    expect(await invoke(IPC.appLoginItemSet, true)).toEqual({
      supported: false,
      enabled: false,
      isPackaged: false,
      platform: 'linux',
    });
    expect(existsSync(autostartFile())).toBe(false);
  });
});
