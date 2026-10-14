// @vitest-environment node
/**
 * 窗口控制平台分流守卫（契约 144）。
 *
 * 背景：Linux 上 Electron 的 WCO 三键是**固定单色形态**（2026-10-11 实测：聚焦/失焦
 * 完全同色、`height: 0` 与透明 `symbolColor` 都去不掉半透明黑圆盘），无法呈现主题
 * 红绿灯 —— 故 Linux 关掉 `titleBarOverlay`，由渲染层自绘（`WindowControls`）。
 * 本守卫钉住两件事：① 平台集合（win32/darwin = 原生 WCO；linux/未知 = 自绘）；
 * ② 状态推送只挂在自绘平台（win32/darwin 不得多挂监听，保持既有行为零变化）。
 *
 * 变异自检：把 'linux' 加进原生集合（或在 win32 上也挂推送）必须转红。
 */
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import { attachWindowChromeState, usesNativeWindowControls } from './windowTheme';

// windowTheme 顶层 import { app, nativeTheme } from 'electron'；本用例只用纯函数，
// 给最小替身满足模块加载（不在模块级调用它们）。
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/tmp', getPath: () => '/tmp', on: () => undefined },
  nativeTheme: { shouldUseDarkColors: false },
}));

interface FakeWin {
  handlers: Record<string, () => void>;
  send: ReturnType<typeof vi.fn>;
  win: BrowserWindow;
}

function fakeWindow(opts: { focused: boolean; maximized: boolean }): FakeWin {
  const handlers: Record<string, () => void> = {};
  const send = vi.fn();
  const win = {
    on: (event: string, cb: () => void) => {
      handlers[event] = cb;
    },
    isDestroyed: () => false,
    isFocused: () => opts.focused,
    isMaximized: () => opts.maximized,
    webContents: { send },
  } as unknown as BrowserWindow;
  return { handlers, send, win };
}

describe('窗口控制平台分流（契约 144）', () => {
  it('win32/darwin 走原生 WCO（Linux 专属的自绘路径不介入）', () => {
    expect(usesNativeWindowControls('win32')).toBe(true);
    expect(usesNativeWindowControls('darwin')).toBe(true);
  });

  it('linux 不走原生 WCO —— 三键由渲染层自绘', () => {
    expect(usesNativeWindowControls('linux')).toBe(false);
  });

  it('未知平台保守走自绘（不假设其有 WCO 三键）', () => {
    expect(usesNativeWindowControls('freebsd')).toBe(false);
  });

  it('自绘平台：focus/blur/maximize/unmaximize 四个事件都推 chrome 状态', () => {
    const f = fakeWindow({ focused: false, maximized: true });
    attachWindowChromeState(f.win, 'linux');
    expect(Object.keys(f.handlers).sort()).toEqual(['blur', 'focus', 'maximize', 'unmaximize']);
    f.handlers.blur?.();
    expect(f.send).toHaveBeenCalledWith(IPC.windowChromeStateChanged, { focused: false, maximized: true });
    f.handlers.focus?.();
    expect(f.send).toHaveBeenLastCalledWith(IPC.windowChromeStateChanged, { focused: false, maximized: true });
  });

  it('原生 WCO 平台：不挂任何推送（既有行为零变化）', () => {
    const f = fakeWindow({ focused: true, maximized: false });
    attachWindowChromeState(f.win, 'win32');
    expect(Object.keys(f.handlers)).toEqual([]);
    expect(f.send).not.toHaveBeenCalled();
  });
});
