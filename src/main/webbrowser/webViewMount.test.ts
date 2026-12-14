import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, View, WebContentsView } from 'electron';

import { OFF } from './webBrowserTypes';
import {
  attachChildView,
  detachChildView,
  detachExceptHost,
  ensureChildViewAttached,
  isDetachedView,
  popInViews,
} from './webViewMount';

function makeFakeWin(opts: {
  children?: unknown[];
  destroyed?: boolean;
} = {}) {
  const children = opts.children;
  const ops: Array<{ op: 'add' | 'remove'; target: unknown }> = [];
  const addChildView = vi.fn((v: unknown) => {
    ops.push({ op: 'add', target: v });
    if (!children) return;
    const idx = children.indexOf(v);
    if (idx >= 0) children.splice(idx, 1);
    children.push(v);
  });
  const removeChildView = vi.fn((v: unknown) => {
    ops.push({ op: 'remove', target: v });
    if (!children) return;
    const idx = children.indexOf(v);
    if (idx >= 0) children.splice(idx, 1);
  });
  const win = {
    isDestroyed: () => Boolean(opts.destroyed),
    contentView: children ? { children, addChildView, removeChildView } : { addChildView, removeChildView },
  } as unknown as BrowserWindow;
  return { win, children, addChildView, removeChildView, ops };
}

function makeFakeView() {
  const setBounds = vi.fn();
  const view = { setBounds } as unknown as WebContentsView;
  return { view, setBounds };
}

describe('webViewMount', () => {
  it('同窗保活不调用 removeChildView；仅不在 children 或未处于顶层时调用 addChildView', () => {
    const v1 = makeFakeView().view;
    const v2 = makeFakeView().view;
    const { win, children, addChildView, removeChildView } = makeFakeWin({ children: [v1, v2] });

    ensureChildViewAttached(win, v1);
    expect(addChildView).not.toHaveBeenCalled();
    expect(removeChildView).not.toHaveBeenCalled();

    // v1 处于非顶层：attachChildView 只触发一次 addChildView（置顶），不 removeChildView
    attachChildView(win, v1);
    expect(addChildView).toHaveBeenCalledTimes(1);
    expect(removeChildView).not.toHaveBeenCalled();
    expect(children).toEqual([v2, v1]);

    // v1 已在最顶层：再调 attachChildView 不再重复 addChildView
    attachChildView(win, v1);
    expect(addChildView).toHaveBeenCalledTimes(1);
  });

  it('contentView 不含 children 列表的轻量 mock 下仍调用 addChildView 保持兼容', () => {
    const v1 = makeFakeView().view;
    const { win, addChildView } = makeFakeWin();

    ensureChildViewAttached(win, v1);
    expect(addChildView).toHaveBeenCalledWith(v1);
  });

  it('detachExceptHost 只从非目标宿主摘离，不误摘 keepHost', () => {
    const v1 = makeFakeView().view;
    const main = makeFakeWin({ children: [v1] });
    const popup = makeFakeWin({ children: [] });

    // 目标就是 mainWin：不应从 mainWin 摘离
    detachExceptHost(main.win, main.win, popup.win, v1);
    expect(main.removeChildView).not.toHaveBeenCalled();
    expect(popup.removeChildView).not.toHaveBeenCalled();
    expect(isDetachedView(v1)).toBe(false);

    // 跨窗迁入 popup：仅从 mainWin 摘离并标记为待修复
    detachExceptHost(popup.win, main.win, popup.win, v1);
    expect(main.removeChildView).toHaveBeenCalledWith(v1);
    expect(popup.removeChildView).not.toHaveBeenCalled();
    expect(isDetachedView(v1)).toBe(true);
  });

  it('Linux 上曾摘离的 view 重挂时经瞬态 View 哨兵触发 ReorderChildView 修复并清除待修复标记', () => {
    const fresh = makeFakeView().view;
    const tainted = makeFakeView().view;
    const sentinel = { kind: 'sentinel' } as unknown as View;
    const createSentinel = vi.fn(() => sentinel);
    const oldWin = makeFakeWin({ children: [tainted] });
    const hostWin = makeFakeWin({ children: [] });

    // 1) 从未摘离的新鲜 view：不构造哨兵，只普通挂入
    attachChildView(hostWin.win, fresh, { platform: 'linux', createSentinel });
    expect(createSentinel).not.toHaveBeenCalled();
    expect(hostWin.ops).toEqual([{ op: 'add', target: fresh }]);

    // 2) 曾被摘离过的 view：挂入 → 插入哨兵 → 再次 addChildView 触发 ReorderChildView → 摘除哨兵
    detachChildView(oldWin.win, tainted);
    expect(isDetachedView(tainted)).toBe(true);
    hostWin.ops.length = 0;

    attachChildView(hostWin.win, tainted, { platform: 'linux', createSentinel });
    expect(createSentinel).toHaveBeenCalledTimes(1);
    expect(hostWin.ops).toEqual([
      { op: 'add', target: tainted },
      { op: 'add', target: sentinel },
      { op: 'add', target: tainted },
      { op: 'remove', target: sentinel },
    ]);
    expect(hostWin.children).toEqual([fresh, tainted]);
    expect(isDetachedView(tainted)).toBe(false);

    // 3) 修复后同窗再切页：不再重复构造哨兵
    hostWin.ops.length = 0;
    attachChildView(hostWin.win, fresh, { platform: 'linux', createSentinel });
    attachChildView(hostWin.win, tainted, { platform: 'linux', createSentinel });
    expect(createSentinel).toHaveBeenCalledTimes(1);
    expect(hostWin.ops).toEqual([
      { op: 'add', target: fresh },
      { op: 'add', target: tainted },
    ]);
  });

  it('非 Linux 平台或无哨兵工厂时退化为直接挂入且不抛错', () => {
    const v1 = makeFakeView().view;
    const v2 = makeFakeView().view;
    const oldWin = makeFakeWin({ children: [v1, v2] });
    const winWin = makeFakeWin({ children: [] });
    const createSentinel = vi.fn(() => ({ kind: 'sentinel' }) as unknown as View);

    detachChildView(oldWin.win, v1);
    attachChildView(winWin.win, v1, { platform: 'win32', createSentinel });
    expect(createSentinel).not.toHaveBeenCalled();
    expect(winWin.children).toEqual([v1]);
    expect(isDetachedView(v1)).toBe(false);

    detachChildView(oldWin.win, v2);
    attachChildView(winWin.win, v2, { platform: 'linux', createSentinel: () => null });
    expect(winWin.children).toEqual([v1, v2]);
    expect(isDetachedView(v2)).toBe(false);
  });

  it('已滞留宿主 children 顶层的 view 若被标为待修复，ensureChildViewAttached 仍能补做哨兵重排修复', () => {
    const v1 = makeFakeView().view;
    const sentinel = { kind: 'sentinel' } as unknown as View;
    const createSentinel = vi.fn(() => sentinel);
    const deadPopup = makeFakeWin({ destroyed: true });
    const mainWin = makeFakeWin({ children: [v1] });

    // 模拟 popup 已提前销毁导致 popInViews 保底标记了滞留主窗的 v1
    popInViews(
      deadPopup.win,
      mainWin.win,
      [{ view: v1, zeroMounted: true }],
      null,
      OFF,
      { platform: 'linux', createSentinel },
    );

    expect(createSentinel).toHaveBeenCalledTimes(1);
    expect(mainWin.ops).toEqual([
      { op: 'add', target: sentinel },
      { op: 'add', target: v1 },
      { op: 'remove', target: sentinel },
    ]);
    expect(mainWin.children).toEqual([v1]);
    expect(isDetachedView(v1)).toBe(false);
  });

  it('popInViews 从 popup 摘除全部弹窗内页签，后台零挂载页签同步修复回主窗归零，且主窗销毁时清 zeroMounted', () => {
    const active = makeFakeView();
    const bgInPopup = makeFakeView();
    const bgNonZeroInPopup = makeFakeView();
    const bgStillInMain = makeFakeView();
    const sentinel = { kind: 'sentinel' } as unknown as View;
    const createSentinel = vi.fn(() => sentinel);

    const popup = makeFakeWin({ children: [bgInPopup.view, bgNonZeroInPopup.view, active.view] });
    const main = makeFakeWin({ children: [bgStillInMain.view] });

    const bgInPopupEntry = { view: bgInPopup.view, zeroMounted: true };
    const bgNonZeroEntry = { view: bgNonZeroInPopup.view, zeroMounted: false };
    const bgStillInMainEntry = { view: bgStillInMain.view, zeroMounted: true };

    popInViews(
      popup.win,
      main.win,
      [bgStillInMainEntry, bgInPopupEntry, bgNonZeroEntry, { view: active.view, zeroMounted: false }],
      active.view,
      OFF,
      { platform: 'linux', createSentinel },
    );

    expect(popup.children).toEqual([]);
    // 活动页签与零挂载后台页签都已迁回主窗归零（活动页签在顶层），非保活页签不再挂载
    expect(main.children).toEqual([bgStillInMain.view, bgInPopup.view, active.view]);
    expect(bgInPopup.setBounds).toHaveBeenCalledWith(OFF);
    expect(active.setBounds).toHaveBeenCalledWith(OFF);
    expect(bgStillInMain.setBounds).not.toHaveBeenCalled();
    expect(bgInPopupEntry.zeroMounted).toBe(true);
    expect(bgNonZeroEntry.zeroMounted).toBe(false);
    expect(bgStillInMainEntry.zeroMounted).toBe(true);
    // popup 内两个迁回视图各修复 1 次；原本留在 main 的未动过
    expect(createSentinel).toHaveBeenCalledTimes(2);
    expect(isDetachedView(active.view)).toBe(false);
    expect(isDetachedView(bgInPopup.view)).toBe(false);
    expect(isDetachedView(bgStillInMain.view)).toBe(false);

    // 若 popup 已销毁且主窗不可用：标记待修复，并把已脱离的后台 zeroMounted 复原为 false 防状态撒谎
    const deadPopup = makeFakeWin({ destroyed: true });
    const deadMain = makeFakeWin({ destroyed: true });
    const crashedBg = { view: makeFakeView().view, zeroMounted: true };
    const crashedActive = makeFakeView();
    popInViews(deadPopup.win, deadMain.win, [crashedBg, { view: crashedActive.view, zeroMounted: false }], crashedActive.view, OFF);
    expect(crashedBg.zeroMounted).toBe(false);
    expect(isDetachedView(crashedBg.view)).toBe(true);
    expect(isDetachedView(crashedActive.view)).toBe(true);
  });
});
