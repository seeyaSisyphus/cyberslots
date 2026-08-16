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
  const x2 = saved.x + saved.width;
  const y2 = saved.y + saved.height;
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return saved.x! < a.x + a.width && x2 > a.x && saved.y! < a.y + a.height && y2 > a.y;
  });
  return visible ? saved : fallback;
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

/** 全局设置缩放并广播到所有窗口。 */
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
  return next;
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

export function loginItemStatus(): LoginItemStatus {
  const supported = app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin');
  const settings = app.getLoginItemSettings();
  return {
    supported,
    enabled: supported ? settings.openAtLogin : false,
    isPackaged: app.isPackaged,
    platform: process.platform,
  };
}


export function setLoginItemEnabled(enabled: boolean): LoginItemStatus {
  const status = loginItemStatus();
  if (!status.supported) return status;
  app.setLoginItemSettings({ openAtLogin: enabled });
  return loginItemStatus();
}
