/**
 * topOverlayStore 单测 —— 顶部通知位单槽仲裁（纯函数 slotHolder + store 行为）。
 * 覆盖：优先级择一、低优先级排队、高优先级退场后递补、同值幂等。
 */

import { describe, expect, it } from 'vitest';

import { slotHolder, TOP_OVERLAY_PRIORITY, useTopOverlayStore, type TopOverlayId } from './topOverlayStore';

const none: Record<TopOverlayId, boolean> = {
  toast: false, undo: false, settingEffect: false, banner: false, webNotify: false, appUpdate: false,
};

describe('slotHolder', () => {
  it('无活跃者 → null', () => {
    expect(slotHolder(none)).toBeNull();
  });

  it('单活跃者 → 它自己', () => {
    expect(slotHolder({ ...none, banner: true })).toBe('banner');
  });

  it('多活跃者 → 优先级最高（数值最小）', () => {
    expect(slotHolder({ ...none, banner: true, toast: true, webNotify: true })).toBe('toast');
    expect(slotHolder({ ...none, webNotify: true, undo: true })).toBe('undo');
    expect(slotHolder({ ...none, banner: true, settingEffect: true })).toBe('settingEffect');
  });

  it('应用更新公告卡优先级最低：任何其它顶部通知活跃时它都排队', () => {
    expect(slotHolder({ ...none, appUpdate: true })).toBe('appUpdate');
    expect(slotHolder({ ...none, appUpdate: true, webNotify: true })).toBe('webNotify');
    expect(slotHolder({ ...none, appUpdate: true, banner: true })).toBe('banner');
    expect(slotHolder({ ...none, appUpdate: true, toast: true })).toBe('toast');
  });

  it('优先级表覆盖全部 id 且两两不同（防新增 id 漏登记导致并列）', () => {
    const ids = Object.keys(TOP_OVERLAY_PRIORITY) as TopOverlayId[];
    const vals = ids.map((id) => TOP_OVERLAY_PRIORITY[id]);
    expect(new Set(vals).size).toBe(ids.length);
    expect(new Set(ids)).toEqual(new Set(['toast', 'undo', 'settingEffect', 'banner', 'webNotify', 'appUpdate']));
  });
});

describe('useTopOverlayStore.setActive', () => {
  it('翻转活跃态；同值幂等（不产生新对象）', () => {
    const s = useTopOverlayStore.getState();
    s.setActive('banner', true);
    expect(useTopOverlayStore.getState().active.banner).toBe(true);
    const before = useTopOverlayStore.getState().active;
    useTopOverlayStore.getState().setActive('banner', true); // 同值
    expect(useTopOverlayStore.getState().active).toBe(before); // 引用不变（幂等）
    useTopOverlayStore.getState().setActive('banner', false);
    expect(useTopOverlayStore.getState().active.banner).toBe(false);
  });
});
