/**
 * windowTheme — keeps the native window chrome (title-bar overlay,
 * window background) in sync with the renderer theme so the header
 * blends into the app instead of staying OS-default.
 */

import { app, nativeTheme } from 'electron';
import type { BrowserWindow } from 'electron';
import { join } from 'node:path';

import { IPC } from '@shared/ipc';
import type { WindowChromeState } from '@shared/ipc';
import type { ResolvedMode, ThemeMode, WindowAppearance } from '@shared/types';

interface ChromeColors {
  bg: string;
  symbol: string;
}

// 顶栏/侧栏 = 画布色（--bg-canvas），原生右上角窗口控制按钮区同色 →
// 整条顶栏无缝；主内容浮层（--bg）带左上大圆角浮在画布上。
// 浅色有两肤：light = 米色护眼（奶油暖调），white = 纯白中性；深色单一。
export const THEME_CHROME: Record<ResolvedMode, ChromeColors> = {
  light: { bg: '#F2F0EE', symbol: '#37352F' },
  white: { bg: '#F8F9FA', symbol: '#1F2328' },
  dark: { bg: '#0F0E0E', symbol: '#CECDC3' },
};

export const TITLEBAR_HEIGHT = 40;
/** 品牌图标路径（任务栏/Alt+Tab/托盘）：打包后随 extraResources 落在
 *  resources/icon.png，dev 直接读仓库 resources 目录。 */
export function appIconPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'icon.png')
    : join(app.getAppPath(), 'resources', 'icon.png');
}


/** 'system' 按操作系统当前明暗解析（建窗与 nativeTheme updated 时主进程侧解析）。 */
export function resolveMode(mode: ThemeMode): ResolvedMode {
  if (mode === 'system') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  return mode;
}

/** 同步 Electron nativeTheme.themeSource，确保 macOS 原生菜单/对话框/红绿灯外观与系统跟随状态一致。 */
export function syncNativeThemeSource(mode: ThemeMode): void {
  const next: 'system' | 'light' | 'dark' = mode === 'system' ? 'system' : mode === 'dark' ? 'dark' : 'light';
  try {
    if (nativeTheme.themeSource !== next) nativeTheme.themeSource = next;
  } catch {
    /* ignore in minimal test mocks */
  }
}

/** 监听操作系统明暗切换（nativeTheme 'updated'），返回取消监听函数。 */
export function watchSystemTheme(onUpdated: (dark: boolean) => void): () => void {
  if (typeof nativeTheme.on !== 'function') return () => undefined;
  const handler = (): void => {
    onUpdated(Boolean(nativeTheme.shouldUseDarkColors));
  };
  nativeTheme.on('updated', handler);
  return () => {
    nativeTheme.off?.('updated', handler);
  };
}

export function chromeFor(appearance: WindowAppearance): ChromeColors {
  return THEME_CHROME[appearance.mode] ?? THEME_CHROME.light;
}

/** WCO（系统窗口控制三键区）背景色 —— 恒定全透明。
 *  三键由系统绘制在网页之上的独立层（titleBarOverlay），不参与页面布局；若填不透明
 *  底色，渲染层自绘的顶栏底色与「控制光晕」会被整块盖住：电脑/浏览器控制期间四周泛起
 *  品牌金脉冲时，右上角留下一块与边缘光线不匹配的方角（用户实测反馈）。透明后该区域
 *  颜色完全交给页面 —— 主窗 40px 标题条与内置浏览器弹窗 36px 页签条都已按
 *  env(titlebar-area-x/width) 双侧让出三键区（Linux 无 WCO，改由渲染层自绘三键，
 *  见 usesNativeWindowControls）并自绘同色底，静止态像素与原先一致。 */
export const WCO_OVERLAY_COLOR = 'rgba(0, 0, 0, 0)';

/** 原生 WCO 三键（win32/darwin）平台判据。
 *
 *  Linux 不用 WCO：Electron 在 Linux 的 WCO 三键是**固定单色形态**（半透明黑圆盘 +
 *  单色符号，`color`/`symbolColor` 之外无任何旋钮），2026-10-11 实测：聚焦/失焦
 *  完全同色（无 macOS 语义）、`height: 0` 与透明 `symbolColor` 也去不掉圆盘 ——
 *  在苹果风桌面（WhiteSur 等）上呈现为突兀的灰圆盘。故 Linux 关掉 WCO，由渲染层
 *  自绘 macOS 风红绿灯三键（`WindowControls`，契约 144）。 */
export function usesNativeWindowControls(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

/** 是否启用 Electron WCO titleBarOverlay API（仅 win32；macOS 走系统原生红绿灯，不用 WCO 叠加层）。 */
export function usesWcoOverlay(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

/** 挂自绘三键所需的状态推送（仅 Linux）：聚焦 / 最大化变化 → 该窗口渲染层。
 *  win32/darwin 由原生三键承担，不挂（既有行为零变化）。初值由渲染层经
 *  `IPC.windowChromeState` 主动查询，这里只负责变化推送。 */
export function attachWindowChromeState(win: BrowserWindow, platform: NodeJS.Platform = process.platform): void {
  if (usesNativeWindowControls(platform)) return;
  const push = (): void => {
    if (win.isDestroyed()) return;
    const state: WindowChromeState = { focused: win.isFocused(), maximized: win.isMaximized() };
    win.webContents.send(IPC.windowChromeStateChanged, state);
  };
  win.on('focus', push);
  win.on('blur', push);
  win.on('maximize', push);
  win.on('unmaximize', push);
}

export function applyWindowTheme(
  win: BrowserWindow,
  appearance: WindowAppearance,
  overlayHeight = TITLEBAR_HEIGHT,
  platform: NodeJS.Platform = process.platform,
): void {
  const colors = chromeFor(appearance);
  win.setBackgroundColor(colors.bg);
  // 只有 Windows 使用 titleBarOverlay（macOS 为原生红绿灯，Linux 为渲染层自绘）。
  if (!usesWcoOverlay(platform)) return;
  try {
    win.setTitleBarOverlay({ color: WCO_OVERLAY_COLOR, symbolColor: colors.symbol, height: overlayHeight });
  } catch {
    /* overlay not enabled on this window (e.g. legacy frame) */
  }
}
