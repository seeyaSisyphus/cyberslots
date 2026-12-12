// @vitest-environment jsdom
/**
 * 侧栏可拖拽调宽的状态契约（契约 306 的镜像：宽度是用户偏好，允许持久化）：
 *   · 钳制区间 [224, min(420, 窗口宽 - 520)]，与拖拽/双击复位/持久化读取同源；
 *   · 拖拽逐帧只改内存（persist:false），松手才写 localStorage；
 *   · 存储里是脏值时回落默认 256。
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { SIDEBAR_WIDTH_DEFAULT, clampSidebarWidth, useSidebarLayoutStore } from './sidebarLayoutStore';
import { resetUiPreferenceStoreForTest } from './uiPreferenceStore';

const KEY = 'cs.sidebarWidth';

describe('侧栏宽度钳制与持久化', () => {
  beforeEach(() => {
    resetUiPreferenceStoreForTest();
    useSidebarLayoutStore.setState({ sidebarWidth: SIDEBAR_WIDTH_DEFAULT });
  });

  it('钳制区间 [224, min(420, 窗口宽-520)]', () => {
    const max = Math.min(420, window.innerWidth - 520);
    expect(clampSidebarWidth(1000)).toBe(max);
    expect(clampSidebarWidth(100)).toBe(224);
    expect(clampSidebarWidth(300)).toBe(300);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_WIDTH_DEFAULT);
  });

  it('setSidebarWidth 落库；persist:false 只改内存（拖拽逐帧不写盘）', () => {
    useSidebarLayoutStore.getState().setSidebarWidth(320);
    expect(useSidebarLayoutStore.getState().sidebarWidth).toBe(320);
    expect(localStorage.getItem(KEY)).toBe('320');

    localStorage.removeItem(KEY);
    useSidebarLayoutStore.getState().setSidebarWidth(360, { persist: false });
    expect(useSidebarLayoutStore.getState().sidebarWidth).toBe(360);
    expect(localStorage.getItem(KEY)).toBeNull();

    // 松手落盘（同一值也写，作为持久化收尾）。
    useSidebarLayoutStore.getState().setSidebarWidth(360);
    expect(localStorage.getItem(KEY)).toBe('360');
  });

  it('双击复位目标 = 默认 256', () => {
    useSidebarLayoutStore.getState().setSidebarWidth(400);
    useSidebarLayoutStore.getState().setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    expect(useSidebarLayoutStore.getState().sidebarWidth).toBe(256);
    expect(localStorage.getItem(KEY)).toBe('256');
  });
});
