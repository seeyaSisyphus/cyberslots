import { describe, expect, it } from 'vitest';

import {
  CHANGES_SPLIT_MIN,
  FILES_SPLIT_MIN,
  PANE_DIVIDER_W,
  derivePaneLayout,
  type PanelTab,
} from './panelPaneWidths';

const WIDTHS = [0, 200, 383, 384, 403, 404, 500, 800] as const;
const TABS: PanelTab[] = ['files', 'changes'];

describe('derivePaneLayout', () => {
  it('exposes the agreed split thresholds', () => {
    expect(FILES_SPLIT_MIN).toBe(384);
    expect(CHANGES_SPLIT_MIN).toBe(404);
    expect(PANE_DIVIDER_W).toBe(4);
  });

  it.each(TABS)('%s: no preview gives the full panel width to the list', (tab) => {
    for (const panelWidth of WIDTHS) {
      for (const showListInSingle of [false, true]) {
        const layout = derivePaneLayout({ tab, panelWidth, hasPreview: false, preferPaneWidth: 240, showListInSingle });
        expect(layout).toMatchObject({
          mode: 'split',
          listWidth: panelWidth,
          previewWidth: 0,
          dividerWidth: 0,
        });
      }
    }
  });

  it.each(TABS)('%s: unknown width (<= 0) falls back to split without negative widths', (tab) => {
    const layout = derivePaneLayout({ tab, panelWidth: 0, hasPreview: true, preferPaneWidth: 240 });
    expect(layout.mode).toBe('split');
    expect(layout.dividerWidth).toBe(PANE_DIVIDER_W);
    expect(layout.listWidth).toBeGreaterThanOrEqual(180);
    expect(layout.previewWidth).toBeGreaterThanOrEqual(0);
  });

  it.each(TABS)('%s: split layout conserves total width at/above the threshold', (tab) => {
    const splitMin = tab === 'files' ? FILES_SPLIT_MIN : CHANGES_SPLIT_MIN;
    for (const panelWidth of WIDTHS.filter((w) => w >= splitMin)) {
      for (const showListInSingle of [false, true]) {
        const layout = derivePaneLayout({ tab, panelWidth, hasPreview: true, preferPaneWidth: 240, showListInSingle });
        expect(layout.mode).toBe('split');
        expect(layout.dividerWidth).toBe(PANE_DIVIDER_W);
        expect(layout.listWidth + layout.previewWidth + layout.dividerWidth).toBe(panelWidth);
      }
    }
  });

  it.each(TABS)('%s: one pixel below threshold enters single-column and hides divider', (tab) => {
    const splitMin = tab === 'files' ? FILES_SPLIT_MIN : CHANGES_SPLIT_MIN;
    for (const panelWidth of WIDTHS.filter((w) => w > 0 && w < splitMin)) {
      const preview = derivePaneLayout({ tab, panelWidth, hasPreview: true, preferPaneWidth: 240, showListInSingle: false });
      expect(preview).toMatchObject({ mode: 'single', listWidth: 0, previewWidth: panelWidth, dividerWidth: 0 });

      const list = derivePaneLayout({ tab, panelWidth, hasPreview: true, preferPaneWidth: 240, showListInSingle: true });
      expect(list).toMatchObject({ mode: 'single', listWidth: panelWidth, previewWidth: 0, dividerWidth: 0 });
    }
  });

  it.each(TABS)('%s: exact threshold values are table-driven', (tab) => {
    const splitMin = tab === 'files' ? FILES_SPLIT_MIN : CHANGES_SPLIT_MIN;
    const below = derivePaneLayout({ tab, panelWidth: splitMin - 1, hasPreview: true, preferPaneWidth: 240 });
    const at = derivePaneLayout({ tab, panelWidth: splitMin, hasPreview: true, preferPaneWidth: 240 });
    expect(below.mode).toBe('single');
    expect(at.mode).toBe('split');
    expect(at.listWidth + at.previewWidth + at.dividerWidth).toBe(splitMin);
  });

  it('uses the preferred pane width when it fits and preserves split semantics at wide widths', () => {
    for (const tab of TABS) {
      const layout = derivePaneLayout({ tab, panelWidth: 800, hasPreview: true, preferPaneWidth: 240 });
      expect(layout.mode).toBe('split');
      expect(layout.listWidth).toBe(240);
      expect(layout.previewWidth).toBeGreaterThan(0);
      expect(layout.listWidth + layout.previewWidth + layout.dividerWidth).toBe(800);
    }
  });

  it.each(TABS)('%s: listCollapsed collapses the list pane to 0 and expands detail to full width when preview is open', (tab) => {
    const collapsed = derivePaneLayout({ tab, panelWidth: 800, hasPreview: true, preferPaneWidth: 240, listCollapsed: true });
    expect(collapsed).toMatchObject({
      mode: 'collapsed-list',
      listWidth: 0,
      previewWidth: 800,
      dividerWidth: 0,
    });

    // 无详情态即使传 listCollapsed=true 也绝不收起列表（否则面板全空）
    const noPreview = derivePaneLayout({ tab, panelWidth: 800, hasPreview: false, preferPaneWidth: 240, listCollapsed: true });
    expect(noPreview).toMatchObject({
      mode: 'split',
      listWidth: 800,
      previewWidth: 0,
      dividerWidth: 0,
    });
  });
});
