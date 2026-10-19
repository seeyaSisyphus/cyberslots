/**
 * windowState — 主窗口尺寸/位置记忆 + 全局界面缩放。
 *
 * 设计见桌面客户端常见能力，完全按 cyberslots 现有 SettingsStore 落盘：
 *  - normal bounds 300ms 防抖持久化（最大化/最小化/全屏不覆盖）；
 *  - 启动时校验 saved bounds 是否与任一显示器工作区相交，避免拔掉外接屏后窗口丢失；
 *  - Ctrl/Cmd + / - / 0 缩放，所有 BrowserWindow 统一生效并持久化。
 */

import { app, BrowserWindow, screen, type Input } from 'electron';

import type { WindowBounds } from '@shared/types';
import type { SettingsStore } from './config/settings';
import { log } from './log/logger';
import { linuxAutostartEnabled, setLinuxAutostartEnabled } from './platform/linuxAutostart';
import { TITLEBAR_HEIGHT } from './windowTheme';
import { ensureTopStripVisible } from './windowPlacement';

export const MIN_WINDOW_WIDTH = 400;
export const MIN_WINDOW_HEIGHT = 300;
export const ZOOM_MIN = 0.75;
export const ZOOM_MAX = 1.5;
export const ZOOM_STEP = 0.1;

const PERSIST_DEBOUNCE_MS = 300;

/** 默认窗口填充主显示器工作区 80% 宽、90% 高（首启无记忆）。 */
export function resolveInitialWindowBounds(saved: WindowBounds | undefined): WindowBounds {
  const primary = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = primary.workAreaSize;
  const fallback: WindowBounds = {
    width: Math.max(MIN_WINDOW_WIDTH, Math.floor(sw * 0.8)),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.floor(sh * 0.9)),
  };
  if (!saved || saved.width < MIN_WINDOW_WIDTH || saved.height < MIN_WINDOW_HEIGHT) return fallback;
  if (saved.x === undefined || saved.y === undefined) return saved;
  // 判据 = 顶部自绘标题条（`.drag`，TITLEBAR_HEIGHT，titleBarStyle:'hidden' 下唯一手柄）
  // 可抓，而非「窗口矩形与任一屏有任意交集」—— 后者在 y 为负时仍判「可见」原样复用，
  // 顶部整条手柄悬空，窗口再也挪不动（2026-09-17 用户实测；弹出窗同病同治）。
  const fixed = ensureTopStripVisible(
    { x: saved.x, y: saved.y, width: saved.width, height: saved.height },
    screen.getAllDisplays().map((d) => ({ workArea: d.workArea, primary: d.id === primary.id })),
    { stripHeight: TITLEBAR_HEIGHT, minWidth: MIN_WINDOW_WIDTH, minHeight: MIN_WINDOW_HEIGHT },
  );
  return { x: Math.round(fixed.x), y: Math.round(fixed.y), width: Math.round(fixed.width), height: Math.round(fixed.height) };
}

/** 把 bounds 附加到 BrowserWindow 配置（位置由 Electron 自行决定时省略 x/y）。 */
export function boundsForBrowserWindow(bounds: WindowBounds): { width: number; height: number; x?: number; y?: number } {
  return { width: bounds.width, height: bounds.height, ...(bounds.x !== undefined ? { x: bounds.x } : {}), ...(bounds.y !== undefined ? { y: bounds.y } : {}) };
}

export function clampZoom(factor: number | undefined): number {
  if (typeof factor !== 'number' || !Number.isFinite(factor)) return 1;
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(factor * 100) / 100));
}

/** 应用缩放到单个窗口；did-finish-load 后也可重复调用（幂等）。 */
export function applyZoom(win: BrowserWindow, settings: SettingsStore): void {
  try {
    win.webContents.setZoomFactor(clampZoom(settings.get().zoomFactor));
  } catch (err) {
    log.warn('window', 'apply zoom failed', undefined, err);
  }
}

/**
 * 全局设置缩放并广播到所有窗口。
 *
 * 落地后统一调用 `zoomAppliedHook`：内置浏览器需要它把弹出窗 chrome 让位、dock 内嵌
 * view 按新 zoom 重算（zoom 变化**不发任何事件**，只能由写入方主动通知）。
 * 走模块级 holder 而非调用方传参 —— 缩放的写入路径不止一条（设置页 IPC、
 * settings.set 补丁、Ctrl +/-/0 快捷键），散着接必然漏一条。
 */
export function setZoomFactor(factor: number, settings: SettingsStore): number {
  const next = clampZoom(factor);
  settings.set({ zoomFactor: next === 1 ? undefined : next });
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.setZoomFactor(next);
    } catch (err) {
      log.warn('window', 'broadcast zoom failed', undefined, err);
    }
  }
  try { zoomAppliedHook?.(); } catch (err) {
    log.warn('window', 'zoom applied hook failed', undefined, err);
  }
  return next;
}

/**
 * 缩放变更的落地回调（由 index.ts 注入 WebBrowserService 的重算入口）。
 *
 * 用模块级 holder 而非给每个调用点传参：`attachZoomShortcuts` 的快捷键处理器在建窗时
 * 闭包捕获，拿不到之后才创建的 WebBrowserService —— 而快捷键恰是用户最常用的缩放
 * 路径，漏掉它就等于「用快捷键改缩放时网页仍被压住」。
 */
let zoomAppliedHook: (() => void) | null = null;

/** 注册缩放落地回调（幂等覆盖；传 null 注销）。 */
export function setZoomAppliedHook(hook: (() => void) | null): void {
  zoomAppliedHook = hook;
}

export function attachZoomShortcuts(win: BrowserWindow, settings: SettingsStore): void {
  win.webContents.on('before-input-event', (_event, input: Input) => {
    if (input.type !== 'keyDown' || input.isComposing || input.alt) return;
    const primary = process.platform === 'darwin' ? input.meta : input.control;
    if (!primary) return;
    const key = input.key.toLowerCase();
    const current = clampZoom(settings.get().zoomFactor);
    if (key === '=' || key === '+') {
      _event.preventDefault();
      setZoomFactor(current + ZOOM_STEP, settings);
    } else if (key === '-' || key === '_') {
      _event.preventDefault();
      setZoomFactor(current - ZOOM_STEP, settings);
    } else if (key === '0') {
      _event.preventDefault();
      setZoomFactor(1, settings);
    }
  });
}

/** 把窗口 resize/move 持久化到 settings；瞬态（最大化/全屏/最小化）不覆盖。 */
export function attachWindowBoundsPersistence(win: BrowserWindow, settings: SettingsStore): void {
  let timer: ReturnType<typeof setTimeout> | null = null;

  const save = (): void => {
    if (win.isDestroyed()) return;
    if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) return;
    const b = win.getNormalBounds();
    settings.set({
      windowBounds: {
        x: b.x,
        y: b.y,
        width: Math.max(MIN_WINDOW_WIDTH, b.width),
        height: Math.max(MIN_WINDOW_HEIGHT, b.height),
      },
    });
  };

  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, PERSIST_DEBOUNCE_MS);
  };

  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('close', () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    save();
  });
}

/** 供 SettingsView 读取/设置开机自启状态（返回值可序列化）。 */
export interface LoginItemStatus {
  supported: boolean;
  enabled: boolean;
  isPackaged: boolean;
  platform: string;
}

/**
 * Windows 登录项在注册表 Run 下的「值名」。Electron 的缺省值是 app 的
 * AppUserModelId()（com.cyberslots.desktop），任务管理器「启动」页会原样显示
 * 这串 AUMID —— 显式指定品牌名，启动项才显示为 CyberSlots。
 */
const LOGIN_ITEM_NAME = 'CyberSlots';
/** 历史版本以 AUMID 当值名写入的登录项：迁移时清理，避免开机双重启动。 */
const LEGACY_LOGIN_ITEM_NAMES = ['com.cyberslots.desktop'];

/**
 * Windows 上 Electron 的 openAtLogin 只认「AUMID 命名」那个注册表值
 * （见 browser_win.cc 的 GetLoginItemSettings），改用品牌值名后它会恒为 false，
 * 因此启用状态统一从 launchItems（按 exe 路径匹配的 Run 条目清单）按值名判定。
 */
function windowsLoginItemEnabled(): boolean {
  const items = app.getLoginItemSettings().launchItems ?? [];
  const branded = items.find((item) => item.name === LOGIN_ITEM_NAME);
  if (branded) return branded.enabled !== false;
  return items.some((item) => LEGACY_LOGIN_ITEM_NAMES.includes(item.name) && item.enabled !== false);
}

/** 删除历史 AUMID 值名登录项（含其在 StartupApproved 下的启停记录）。 */
function clearLegacyLoginItems(): void {
  for (const name of LEGACY_LOGIN_ITEM_NAMES) {
    app.setLoginItemSettings({ openAtLogin: false, name });
  }
}

export function loginItemStatus(): LoginItemStatus {
  const isPackaged = app.isPackaged;
  if (!isPackaged) return { supported: false, enabled: false, isPackaged, platform: process.platform };
  // Linux 走 XDG Autostart（Electron 的 setLoginItemSettings 在 Linux 是 no-op，
  // 恒返回 openAtLogin:false）—— 真源是 ~/.config/autostart/cyberslots.desktop。
  if (process.platform === 'linux') {
    return { supported: true, enabled: linuxAutostartEnabled(), isPackaged, platform: process.platform };
  }
  const supported = process.platform === 'win32' || process.platform === 'darwin';
  const enabled = !supported
    ? false
    : process.platform === 'win32'
      ? windowsLoginItemEnabled()
      : app.getLoginItemSettings().openAtLogin;
  return { supported, enabled, isPackaged, platform: process.platform };
}

export function setLoginItemEnabled(enabled: boolean): LoginItemStatus {
  if (process.platform === 'linux') {
    // 开发模式不写系统自启动：条目会指向 electron-vite/electron 本体而非产品可执行文件。
    if (app.isPackaged) setLinuxAutostartEnabled(enabled);
    return loginItemStatus();
  }
  const status = loginItemStatus();
  if (!status.supported) return status;
  app.setLoginItemSettings({ openAtLogin: enabled, name: LOGIN_ITEM_NAME });
  // 清掉历史 AUMID 登录项：开启时杜绝登录双重启动，关闭时确保「关就是关」。
  if (process.platform === 'win32') clearLegacyLoginItems();
  return loginItemStatus();
}

/**
 * 登录项改名迁移（幂等）：把历史「AUMID 值名」启动项换成品牌值名并保留启用状态；
 * 已在任务管理器里停用的（enabled=false）不复活。失败只记日志，不阻塞启动。
 */
export function migrateLoginItem(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    const items = app.getLoginItemSettings().launchItems ?? [];
    const legacy = items.filter((item) => LEGACY_LOGIN_ITEM_NAMES.includes(item.name));
    if (legacy.length === 0) return;
    const branded = items.some((item) => item.name === LOGIN_ITEM_NAME);
    const wasEnabled = !branded && legacy.some((item) => item.enabled !== false);
    clearLegacyLoginItems();
    if (wasEnabled) app.setLoginItemSettings({ openAtLogin: true, name: LOGIN_ITEM_NAME });
    log.info('app.startup', 'login item renamed to branded value name', { wasEnabled });
  } catch (err) {
    log.warn('app.startup', 'login item migration failed', undefined, err);
  }
}
