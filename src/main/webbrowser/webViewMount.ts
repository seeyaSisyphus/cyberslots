/**
 * webViewMount —— 浏览器 WebContentsView 跨窗迁移与同窗零销毁保活辅助。
 *
 * 根因（Electron 44 Linux/X11 Aura）：
 *  1. 对同一宿主窗口先 removeChildView 再 addChildView，会破坏该 WebContentsView 的
 *     合成器子树挂载；同窗切页/隐藏只改 bounds 为 0×0（OFF）保活，不摘离也不重排；
 *  2. 跨窗迁移（popOut / popIn）必须从旧窗 removeChildView；当曾被摘离过的 view 首次
 *     addChildView 挂进宿主窗口时，Electron 44 Linux Aura 的 AddChildView 不会完整重建
 *     其 ui::Layer / DelegatedFrameHost 挂接，表现为宿主底色黑屏，且即使对窗口做透明度
 *     轻推，后续在单页签窗口内 reload / loadURL 仍会再次黑屏甚至 capturePage 报
 *     UnknownVizError；
 *  3. 实证根治：在 Linux 上对曾被摘离过的 view 完成 addChildView 后，立即插入一个轻量
 *     瞬态 View 哨兵、再次 addChildView(view) 触发 Views 的 ReorderChildView 路径并随即
 *     摘除哨兵。一次修复后，reload / loadURL / 0×0↔非空恢复 / 最小化还原均与全新 view 无异。
 */

import { createRequire } from 'node:module';
import type { BrowserWindow, Rectangle, View, WebContentsView } from 'electron';

export interface MountOptions {
  platform?: NodeJS.Platform;
  createSentinel?: () => View | null;
}

export interface PopInTabLike {
  view: WebContentsView | null;
  zeroMounted?: boolean;
}

const detachedViews = new WeakSet<WebContentsView>();
let cachedViewCtor: (new () => View) | null | undefined;

function readChildren(win: BrowserWindow): unknown[] | undefined {
  const children = (win.contentView as { children?: unknown[] } | undefined)?.children;
  return Array.isArray(children) ? children : undefined;
}

function resolveViewCtor(): (new () => View) | null {
  if (cachedViewCtor !== undefined) return cachedViewCtor;
  if (!process.versions.electron) {
    cachedViewCtor = null;
    return null;
  }
  try {
    const mod = createRequire(import.meta.url)('electron') as { View?: new () => View };
    cachedViewCtor = typeof mod?.View === 'function' ? mod.View : null;
  } catch {
    cachedViewCtor = null;
  }
  return cachedViewCtor;
}

function defaultCreateSentinel(): View | null {
  const ViewCtor = resolveViewCtor();
  if (!ViewCtor) return null;
  try {
    return new ViewCtor();
  } catch {
    return null;
  }
}

function attachOrHeal(
  win: BrowserWindow,
  view: WebContentsView,
  bringToTop: boolean,
  opts?: MountOptions,
): void {
  const children = readChildren(win);
  const alreadyAttached = Boolean(children?.includes(view));
  const isTop = Boolean(children && children[children.length - 1] === view);

  if (!detachedViews.has(view)) {
    if (alreadyAttached && (!bringToTop || isTop)) return;
    win.contentView.addChildView(view);
    return;
  }

  if (!alreadyAttached || !isTop) {
    win.contentView.addChildView(view);
  }

  const platform = opts?.platform ?? process.platform;
  if (platform === 'linux') {
    const sentinel = (opts?.createSentinel ?? defaultCreateSentinel)();
    if (sentinel) {
      try {
        win.contentView.addChildView(sentinel);
        win.contentView.addChildView(view);
        detachedViews.delete(view);
      } finally {
        try { win.contentView.removeChildView(sentinel); } catch { /* 窗口销毁竞态 */ }
      }
      return;
    }
  }

  detachedViews.delete(view);
}

/** 从宿主窗口摘下 view（若提供 children 且不在其中则跳过），并标记其需要重挂修复。 */
export function detachChildView(win: BrowserWindow | null | undefined, view: WebContentsView): boolean {
  if (!win || win.isDestroyed()) return false;
  const children = readChildren(win);
  if (children && !children.includes(view)) return false;
  try {
    win.contentView.removeChildView(view);
    detachedViews.add(view);
    return true;
  } catch {
    /* 窗口销毁竞态 */
    return false;
  }
}

/** 仅当 view 尚未挂在宿主窗口或仍待修复时挂入（同窗 0×0 保活时不摘离也不无谓重排层级）。 */
export function ensureChildViewAttached(
  win: BrowserWindow,
  view: WebContentsView,
  opts?: MountOptions,
): void {
  attachOrHeal(win, view, false, opts);
}

/** 将 view 挂入宿主窗口并置顶：已在最顶层且无需修复时跳过；同窗禁止先 removeChildView 再 add。 */
export function attachChildView(
  win: BrowserWindow,
  view: WebContentsView,
  opts?: MountOptions,
): void {
  attachOrHeal(win, view, true, opts);
}

/** 从除 keepHost 之外的旧宿主窗口摘下 view（同窗零销毁切换时不触发 removeChildView）。 */
export function detachExceptHost(
  keepHost: BrowserWindow | null,
  mainWin: BrowserWindow | null,
  popup: BrowserWindow | null,
  view: WebContentsView,
): void {
  if (mainWin && mainWin !== keepHost) detachChildView(mainWin, view);
  if (popup && popup !== keepHost) detachChildView(popup, view);
}

function detachOrMark(popup: BrowserWindow | null, view: WebContentsView): boolean {
  if (!popup) return false;
  if (!popup.isDestroyed()) return detachChildView(popup, view);
  detachedViews.add(view);
  return true;
}

/**
 * popIn 迁移：从 popup 清理全部弹窗内页签视图（避免 popup 销毁带走后台页签引用），
 * 把弹出窗内的零挂载保活/agent 后台页签与活动页签一并迁回主窗并归零待命。
 */
export function popInViews(
  popup: BrowserWindow | null,
  mainWin: BrowserWindow | null,
  tabs: readonly PopInTabLike[],
  activeView: WebContentsView | null,
  offRect: Rectangle,
  opts?: MountOptions,
): void {
  const mainAlive = Boolean(mainWin && !mainWin.isDestroyed());
  for (const t of tabs) {
    if (!t.view || t.view === activeView) continue;
    if (!detachOrMark(popup, t.view)) continue;
    if (t.zeroMounted && mainAlive && mainWin) {
      ensureChildViewAttached(mainWin, t.view, opts);
      t.view.setBounds(offRect);
    } else if ('zeroMounted' in t) {
      t.zeroMounted = false;
    }
  }
  if (!activeView) return;
  detachOrMark(popup, activeView);
  if (mainAlive && mainWin) attachChildView(mainWin, activeView, opts);
  activeView.setBounds(offRect);
}

/** 查询某个 view 当前是否仍处于待修复的已摘离状态（单测观察用）。 */
export function isDetachedView(view: WebContentsView): boolean {
  return detachedViews.has(view);
}
