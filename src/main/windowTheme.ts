/**
 * windowTheme — keeps the native window chrome (title-bar overlay,
 * window background) in sync with the renderer theme so the header
 * blends into the app instead of staying OS-default.
 */

import { app, nativeTheme } from 'electron';
import type { BrowserWindow } from 'electron';
import { join } from 'node:path';

import type { ResolvedMode, ThemeMode, WindowAppearance } from '@shared/types';

interface ChromeColors {
  bg: string;
  symbol: string;
}

// 顶栏/侧栏 = 画布色（--bg-canvas），原生右上角窗口控制按钮区同色 →
// 整条顶栏无缝；主内容浮层（--bg）带左上大圆角浮在画布上。
// 浅色有两肤：light = 米色护眼（奶油暖调），white = 纯白中性；深色单一。
export const THEME_CHROME: Record<ResolvedMode, ChromeColors> = {
  light: { bg: '#F0ECDF', symbol: '#37352F' },
  white: { bg: '#ECECEC', symbol: '#2B2C30' },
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


/** 'system' 按操作系统当前明暗解析（建窗时主进程侧的一次性解析）。 */
export function resolveMode(mode: ThemeMode): ResolvedMode {
  if (mode === 'system') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  return mode;
}

export function chromeFor(appearance: WindowAppearance): ChromeColors {
  return THEME_CHROME[appearance.mode] ?? THEME_CHROME.light;
}

/** WCO（系统窗口控制三键区）背景色 —— 恒定全透明。
 *  三键由系统绘制在网页之上的独立层（titleBarOverlay），不参与页面布局；若填不透明
 *  底色，渲染层自绘的顶栏底色与「控制光晕」会被整块盖住：电脑/浏览器控制期间四周泛起
 *  品牌金脉冲时，右上角留下一块与边缘光线不匹配的方角（用户实测反馈）。透明后该区域
 *  颜色完全交给页面 —— 主窗 40px 标题条与内置浏览器弹窗 36px 页签条都已按
 *  env(titlebar-area-width) 让出三键区并自绘同色底，静止态像素与原先一致。 */
export const WCO_OVERLAY_COLOR = 'rgba(0, 0, 0, 0)';

export function applyWindowTheme(win: BrowserWindow, appearance: WindowAppearance, overlayHeight = TITLEBAR_HEIGHT): void {
  const colors = chromeFor(appearance);
  win.setBackgroundColor(colors.bg);
  try {
    win.setTitleBarOverlay({ color: WCO_OVERLAY_COLOR, symbolColor: colors.symbol, height: overlayHeight });
  } catch {
    /* overlay not enabled on this window (e.g. legacy frame) */
  }
}
