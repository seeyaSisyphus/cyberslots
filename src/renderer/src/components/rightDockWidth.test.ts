import { describe, expect, it } from 'vitest';

import {
  PANEL_DEF,
  PANEL_MAX,
  PANEL_MIN,
  clampFocusPanelWidth,
  clampNormalPanelWidth,
  clampPersistedPanelWidth,
  focusMaxPanelWidth,
  resolveDraggedPanelWidth,
  resolvePersistedPanelWidthOnDragEnd,
} from './rightDockWidth';

describe('rightDockWidth', () => {
  it('normal mode keeps PANEL_MAX (1140) and window reserve bounds', () => {
    expect(clampNormalPanelWidth(1500, 1920, 0)).toBe(PANEL_MAX);
    expect(clampNormalPanelWidth(900, 1024, 0)).toBe(604);
    expect(clampNormalPanelWidth(100, 1920, 0)).toBe(PANEL_MIN);
  });

  it('normal mode reserves the expanded sidebar for initial layout and dragging (issue #48)', () => {
    expect(clampNormalPanelWidth(800, 1056, 256)).toBe(380);
    expect(clampNormalPanelWidth(800, 1056, 356)).toBe(280);
    expect(clampNormalPanelWidth(800, 1056, 0)).toBe(636);
    expect(resolveDraggedPanelWidth(800, false, 1056, 256)).toBe(380);
  });

  it('focus mode exceeds 1140px on wide screens while reserving chat and sidebar widths', () => {
    expect(focusMaxPanelWidth(1920, 0)).toBe(1500);
    expect(focusMaxPanelWidth(1920, 260)).toBe(1240);
    expect(clampFocusPanelWidth(1400, 1920, 0)).toBe(1400);
    expect(clampFocusPanelWidth(1800, 1920, 0)).toBe(1500);
    expect(clampFocusPanelWidth(50, 500, 0)).toBe(PANEL_MIN);
  });

  it('focus drag never persists to session width store; normal drag persists within [PANEL_MIN, PANEL_MAX]', () => {
    const draggedInFocus = resolveDraggedPanelWidth(1400, true, 1920, 0);
    expect(draggedInFocus).toBe(1400);
    expect(resolvePersistedPanelWidthOnDragEnd(draggedInFocus, true, 1920, 0, 760)).toBeUndefined();

    const draggedNormal = resolveDraggedPanelWidth(1400, false, 1920, 0);
    expect(draggedNormal).toBe(PANEL_MAX);
    expect(resolvePersistedPanelWidthOnDragEnd(draggedNormal, false, 1920, 0, 800)).toBe(PANEL_MAX);
  });

  it('narrow-window drag preserves wider stored/default width when capped at window reserve', () => {
    // 侧栏收起时，1000px 窗口下可用上限为 580px；既有宽屏设定为 1020px 时，顶在 580px 松手不覆盖原设定
    expect(resolvePersistedPanelWidthOnDragEnd(580, false, 1000, 0, 1020)).toBeUndefined();
    expect(resolvePersistedPanelWidthOnDragEnd(700, false, 1000, 0, 1020)).toBeUndefined();

    // 主动往窄拖到 460px（低于窗口上限 580px）时，如实持久化 460px
    expect(resolvePersistedPanelWidthOnDragEnd(460, false, 1000, 0, 1020)).toBe(460);

    // 原先只有 400px、在小窗里拖宽到 580px 时，如实持久化 580px
    expect(resolvePersistedPanelWidthOnDragEnd(580, false, 1000, 0, 400)).toBe(580);
  });

  it('drag-end persistence uses the cap after reserving the expanded sidebar', () => {
    expect(resolvePersistedPanelWidthOnDragEnd(380, false, 1056, 256, 800)).toBeUndefined();
    expect(resolvePersistedPanelWidthOnDragEnd(700, false, 1056, 256, 800)).toBeUndefined();
    expect(resolvePersistedPanelWidthOnDragEnd(320, false, 1056, 256, 800)).toBe(320);
    expect(resolvePersistedPanelWidthOnDragEnd(380, false, 1056, 256, 300)).toBe(380);
  });

  it('clampPersistedPanelWidth rounds finite values into [PANEL_MIN, PANEL_MAX] and falls back on non-finite', () => {
    expect(clampPersistedPanelWidth(100)).toBe(PANEL_MIN);
    expect(clampPersistedPanelWidth(1600)).toBe(PANEL_MAX);
    expect(clampPersistedPanelWidth(912.6)).toBe(913);
    expect(clampPersistedPanelWidth(Number.NaN)).toBe(PANEL_DEF);
    expect(clampPersistedPanelWidth(Number.POSITIVE_INFINITY)).toBe(PANEL_DEF);
  });
});
