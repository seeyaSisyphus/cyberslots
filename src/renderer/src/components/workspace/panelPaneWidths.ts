import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { CHANGES_WIDTH_DEFAULT } from '@shared/uiPreferences';

/**
 * WorkspacePanel 分栏布局阈值与宽度分配的唯一真源。
 *
 * 分栏几何必须可被表驱动单测覆盖：真实 DOM 只验证挂载/显隐与交互，
 * 不依赖 jsdom 的伪像素布局。面板宽度未知（<= 0，首帧未测量）时始终
 * 兜底为双栏，避免在 jsdom / SSR 默认 0px 下改变既有布局语义。
 */

export const TREE_MINI_MIN = 180;
export const TREE_MINI_MAX = 320;
export const TREE_MINI_DEF = 240;

export const CHANGES_MINI_MIN = 180;
export const CHANGES_MINI_MAX = 360;
export const CHANGES_MINI_DEF = CHANGES_WIDTH_DEFAULT;

/** 详情与左侧栏之间拖拽把手的实际宽度（w-1 = 4px）。 */
export const PANE_DIVIDER_W = 4;

/** 文件预览面板的期望最小宽度（px）。 */
export const PREVIEW_MIN = 280;
/** 未知宽度兜底下，文件详情仍可用的最小内容宽度。 */
export const PREVIEW_AVAILABLE_MIN = 200;

/** diff 对照面板的期望最小宽度（px）。 */
export const DIFF_MIN = 220;
/** 文件页签进入单栏的阈值：左栏最小 + 分割线 + 预览可用最小。 */
export const FILES_SPLIT_MIN = TREE_MINI_MIN + PANE_DIVIDER_W + PREVIEW_AVAILABLE_MIN;
/** 变更页签进入单栏的阈值：左栏最小 + 分割线 + diff 最小。 */
export const CHANGES_SPLIT_MIN = CHANGES_MINI_MIN + PANE_DIVIDER_W + DIFF_MIN;

/** 顶栏从常规态切到紧凑收纳的实测宽度阈值。 */
export const COMPACT_HEADER_W = 280;

export type PanelTab = 'files' | 'changes';
export type PaneLayoutMode = 'split' | 'single' | 'collapsed-list';

export interface PaneLayoutInput {
  tab: PanelTab;
  panelWidth: number;
  hasPreview: boolean;
  preferPaneWidth: number;
  showListInSingle?: boolean;
  /** 用户主动收起左侧列表栏（仅在有详情打开且处于宽屏分栏条件时生效）。 */
  listCollapsed?: boolean;
}

export interface PaneLayout {
  mode: PaneLayoutMode;
  /** 左侧列表栏宽度（无详情态时即整个面板宽度）。 */
  listWidth: number;
  /** 详情栏宽度（无详情态时为 0）。 */
  previewWidth: number;
  /** 双栏时为把手宽度；单栏（含无详情态）为 0。 */
  dividerWidth: number;
  /** 当前页签进入单栏的阈值，便于消费方调试与测试。 */
  splitMin: number;
}

export function derivePaneLayout({
  tab,
  panelWidth,
  hasPreview,
  preferPaneWidth,
  showListInSingle = false,
  listCollapsed = false,
}: PaneLayoutInput): PaneLayout {
  const splitMin = tab === 'files' ? FILES_SPLIT_MIN : CHANGES_SPLIT_MIN;
  const paneMin = tab === 'files' ? TREE_MINI_MIN : CHANGES_MINI_MIN;
  const previewTargetMin = tab === 'files' ? PREVIEW_MIN : DIFF_MIN;

  if (!hasPreview) {
    return { mode: 'split', listWidth: panelWidth, previewWidth: 0, dividerWidth: 0, splitMin };
  }

  if (panelWidth <= 0 || panelWidth >= splitMin) {
    if (listCollapsed) {
      return {
        mode: 'collapsed-list',
        listWidth: 0,
        previewWidth: Math.max(0, panelWidth),
        dividerWidth: 0,
        splitMin,
      };
    }
    const listWidth = Math.max(
      paneMin,
      Math.min(preferPaneWidth, Math.max(0, panelWidth - previewTargetMin - PANE_DIVIDER_W)),
    );
    return {
      mode: 'split',
      listWidth,
      previewWidth: Math.max(0, panelWidth - listWidth - PANE_DIVIDER_W),
      dividerWidth: PANE_DIVIDER_W,
      splitMin,
    };
  }

  return showListInSingle
    ? { mode: 'single', listWidth: Math.max(0, panelWidth), previewWidth: 0, dividerWidth: 0, splitMin }
    : { mode: 'single', listWidth: 0, previewWidth: Math.max(0, panelWidth), dividerWidth: 0, splitMin };
}


export interface CompactHeaderController<T extends HTMLElement> {
  ref: RefObject<T>;
  compact: boolean;
}

/**
 * 顶栏实测宽度：useLayoutEffect 首帧同步读取 clientWidth（避免真实窗口
 * 首帧闪变），后续由 ResizeObserver 监听。宽度未知（<= 0）时始终视为
 * 常规态，保证 jsdom/首帧未测量环境不触发收纳。
 */
export function useCompactHeader<T extends HTMLElement>(): CompactHeaderController<T> {
  const ref = useRef<T | null>(null);
  const [compact, setCompact] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = (): void => {
      const width = el.clientWidth;
      setCompact(width > 0 && width < COMPACT_HEADER_W);
    };
    measure();

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  return { ref, compact };
}
