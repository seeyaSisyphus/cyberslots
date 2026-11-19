import { describe, expect, it } from "vitest";

import {
  PANEL_MAX,
  PANEL_MIN,
  clampFocusPanelWidth,
  clampNormalPanelWidth,
  focusMaxPanelWidth,
  resolveDraggedPanelWidth,
  resolvePersistedPanelWidthOnDragEnd,
  resolveRestoredPanelWidthOnFocusExit,
} from "./rightDockWidth";

describe("rightDockWidth", () => {
  it("normal mode keeps PANEL_MAX (1140) and window reserve bounds", () => {
    expect(clampNormalPanelWidth(1500, 1920)).toBe(PANEL_MAX);
    expect(clampNormalPanelWidth(900, 1024)).toBe(604);
    expect(clampNormalPanelWidth(100, 1920)).toBe(PANEL_MIN);
  });

  it("focus mode exceeds 1140px on wide screens while reserving chat and sidebar widths", () => {
    expect(focusMaxPanelWidth(1920, 0)).toBe(1500);
    expect(focusMaxPanelWidth(1920, 260)).toBe(1240);
    expect(clampFocusPanelWidth(1400, 1920, 0)).toBe(1400);
    expect(clampFocusPanelWidth(1800, 1920, 0)).toBe(1500);
    expect(clampFocusPanelWidth(50, 500, 0)).toBe(PANEL_MIN);
  });

  it("focus drag never persists to settings.panelDefaultWidth, and focus exit restores & re-clamps normal width", () => {
    // 1. Entering focus remembers 760px normal width and drags up to 1400px (>1140px) in focus mode
    const restoreWidth = 760;
    const draggedInFocus = resolveDraggedPanelWidth(1400, true, 1920, 0);
    expect(draggedInFocus).toBe(1400);
    // Drag end in focus mode must return undefined (never overwrites settings.panelDefaultWidth)
    expect(resolvePersistedPanelWidthOnDragEnd(draggedInFocus, true, 1920)).toBeUndefined();

    // 2. Exiting focus restores 760px on a wide window, or re-clamps if window shrank to 1000px
    expect(resolveRestoredPanelWidthOnFocusExit(restoreWidth, 1920)).toBe(760);
    expect(resolveRestoredPanelWidthOnFocusExit(restoreWidth, 1000)).toBe(580);
    expect(resolveRestoredPanelWidthOnFocusExit(null, 1920)).toBeUndefined();

    // 3. Normal mode drag clamps to PANEL_MAX and persists on drag end
    const draggedNormal = resolveDraggedPanelWidth(1400, false, 1920, 0);
    expect(draggedNormal).toBe(PANEL_MAX);
    expect(resolvePersistedPanelWidthOnDragEnd(draggedNormal, false, 1920)).toBe(PANEL_MAX);
  });
});
