/**
 * popupOverlay 单测：
 * 1. 纯几何：正常让位 / 权限浮层隐藏（0×0）/ 夹取负高度；
 * 2. WebBrowserService 接线（源码形状锚点）：弹出窗权限浮层期间隐藏页面 view、
 *    settle 后恢复、popIn 先了结挂起请求、popOut/popIn 重置隐藏态、
 *    fitPopup 恢复时重放 viewport 预设。
 *
 * 接线用源码切片断言而不是启动 Electron：这些顺序（先隐藏再 send、先 settle
 * 再摘 view）正是「模态被页面盖住 / 请求挂 60s」的回归点，必须能红。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { POPUP_VIEW_HIDDEN, popupViewBounds } from './popupOverlay';

describe('popupViewBounds', () => {
  it('权限浮层关闭：铺满 chrome 以下区域', () => {
    expect(popupViewBounds({ width: 900, height: 640 }, 74, false)).toEqual({
      x: 0,
      y: 74,
      width: 900,
      height: 566,
    });
  });

  it('权限浮层打开：view 归零隐藏（不绘制、不拦点击）', () => {
    expect(popupViewBounds({ width: 900, height: 640 }, 74, true)).toEqual(POPUP_VIEW_HIDDEN);
    expect(POPUP_VIEW_HIDDEN).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('内容区小于 chrome 高度时高度夹到 0（不产生负高度）', () => {
    expect(popupViewBounds({ width: 500, height: 40 }, 74, false)).toEqual({
      x: 0,
      y: 74,
      width: 500,
      height: 0,
    });
  });
});

const SERVICE_SRC = readFileSync(
  join(fileURLToPath(new URL('.', import.meta.url)), 'WebBrowserService.ts'),
  'utf8',
);

/** 取一个方法/分支的源码切片，避免跨函数误匹配。 */
function slice(startMarker: string, endMarker: string): string {
  const start = SERVICE_SRC.indexOf(startMarker);
  expect(start, `missing marker: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = SERVICE_SRC.indexOf(endMarker, start);
  expect(end, `missing end marker: ${endMarker}`).toBeGreaterThan(start);
  return SERVICE_SRC.slice(start, end);
}

describe('WebBrowserService 弹出窗权限浮层接线', () => {
  it('fitPopup 使用 popupViewBounds 并在 setBounds 后重放 applyViewport', () => {
    const body = slice('private fitPopup(g: WebGroup): void {', 'private setPopupOverlay');
    const setBounds = body.indexOf('view.setBounds(popupViewBounds(b, chrome, g.popupOverlayOpen))');
    const apply = body.indexOf('this.applyViewport(g)');
    expect(setBounds).toBeGreaterThanOrEqual(0);
    expect(apply).toBeGreaterThan(setBounds);
  });

  it('gatePermission 在 popup 分支先 setPopupOverlay(true) 再 send', () => {
    const body = slice('if (g.popped && g.popup && !g.popup.isDestroyed()) {', 'log.info(\'web.perm\', \'permission asked\'');
    const hide = body.indexOf('this.setPopupOverlay(g, true)');
    const send = body.indexOf('g.popup.webContents.send(IPC.webPermissionAsk, ask)');
    expect(hide).toBeGreaterThanOrEqual(0);
    expect(send).toBeGreaterThan(hide);
  });

  it('settlePermPending 向 popup 送 clear 后恢复页面 view', () => {
    const body = slice('private settlePermPending(', '// ---------- 状态推送 ----------');
    const clear = body.indexOf('p.g.popup.webContents.send(IPC.webPermissionAsk, null)');
    const restore = body.indexOf('this.setPopupOverlay(p.g, false)');
    expect(clear).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(clear);
  });

  it('popIn 先了结挂起权限请求再摘 view，并重置隐藏态', () => {
    const body = slice('private popIn(g: WebGroup, closing = false): void {', 'private savePopupBounds');
    const settle = body.indexOf('if (this.permPending?.g === g) this.settlePermPending(null, \'deny\')');
    const detach = body.indexOf('g.popped = false;');
    expect(settle).toBeGreaterThanOrEqual(0);
    expect(detach).toBeGreaterThan(settle);
    expect(body).toContain('g.popupOverlayOpen = false;');
  });

  it('popOut 重置隐藏态，避免新弹窗继承', () => {
    const body = slice('private popOut(g: WebGroup, title?: string): void {', 'private popIn(');
    expect(body).toContain('g.popupOverlayOpen = false;');
  });
});
