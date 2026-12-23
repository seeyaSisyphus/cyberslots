/**
 * RightDock — 右侧统一辅助面板（按 tab 化设计）：
 * 文件/变更/Agents（work 会话固定 tab）与多个终端、多个 sidechat、
 * plan 预览并列为同级 tab；"+" 菜单可选工作区任一文件夹新开终端
 * （多根 workspace 每个 root 一项，默认 primary），或新开 sidechat。
 * sidechat 的只读说明不常驻，悬浮其 tab 时以 tooltip 展示。
 *
 * tab 数量不设上限：tab 栏用 w-0 min-w-full 避免撑宽 dock（dock 宽度
 * 始终由内容面板决定），装不下时栏内横向滚动 + 「全部标签页」下拉兜底；
 * dock 左缘拖拽把手调整当前对话内所有 tab 统一的面板宽度（单对话内切换
 * tab 不跳宽；不同对话按 sessionId 隔离并持久化，未单独调整的对话沿用
 * 全局 settings.panelDefaultWidth，双击把手恢复默认）。
 */

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, CircleAlert, CircleHelp, Expand, FileDiff, FolderTree, Globe, MessagesSquare, NotebookText, Plus, Search, Shrink, SquareTerminal, X } from 'lucide-react';

import type { SessionMeta } from '@shared/types';
import { summarizeChanges } from '@shared/changesVisibility';
import { isSessionUnreadVisible, resolveSessionActivity } from '@shared/sessionActivity';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import { useChatStore, type ChatState, type TerminalTab } from '../store/chatStore';
import { useRightDockLayoutStore } from '../store/rightDockLayoutStore';
import { ensureSessionMemory, peekSessionMemory } from '../store/rightPanelMemoryStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useWebAcceptStore } from '../store/webAcceptStore';
import { useXAgentStore } from '../store/xagentStore';
import { useT } from '../i18n';
import { activeFirstRoots, sessionWorkspaceRoots } from '../workspaceContext';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useEdgeFade } from '../hooks/useEdgeFade';
import PopoverSurface from './PopoverSurface';
import WorkspacePanel, { type PanelTab } from './workspace/WorkspacePanel';
import { useChangedFiles } from './workspace/useChangedFiles';
import SearchPanel from './workspace/SearchPanel';
import SideChatPanel from './SideChatPanel';
import TerminalPanel from './TerminalPanel';
import PlanDocPanel from './PlanDocPanel';
import WebBrowserPanel from './WebBrowserPanel';
import { BrandHero, BrandSpinner } from './brand';
import { Tip } from './Tip';
import { EdgeFade } from './FadeScroll';
import {
  PANEL_DEF,
  PANEL_MAX,
  PANEL_MIN,
  clampFocusPanelWidth,
  clampNormalPanelWidth,
  dockWidthTransitionClass,
  focusMaxPanelWidth,
  resolveDraggedPanelWidth,
  resolvePersistedPanelWidthOnDragEnd,
} from './rightDockWidth';

/** tab id 约定：固定 tab 用字面量；动态 tab 用 `term:<id>` / `side:<会话id>`。 */
export const TERM_PREFIX = 'term:';
export const SIDE_PREFIX = 'side:';
/** sidechat fork 进行中的占位 tab id（乐观先开面板，fork 完成后替换）。 */
export const SIDE_PENDING = `${SIDE_PREFIX}pending`;


interface Props {
  sessionId: string;
  meta: SessionMeta;
  activeTab: string;
  terms: TerminalTab[];
  sidechatIds: string[];
  /** sidechat fork 进行中 — 展示占位 tab + loading 面板。 */
  pendingSidechat?: boolean;
  /** plan 预览文本；有值时展示 plan tab。 */
  planText?: string;
  /** 分支 fork 进行中 — 禁用"+"里的新建 sidechat。 */
  creating: boolean;
  onSelectTab: (tab: string) => void;
  onCloseTab: (tab: string) => void;
  onAddTerminal: (cwd: string) => void;
  onAddSidechat: () => void;
}

/** tab 元数据 — 滚动条里的 tab 与「全部标签页」下拉共用一份。 */
interface TabDesc {
  id: string;
  icon: React.ReactNode;
  label: string;
  title?: React.ReactNode;
  closable?: boolean;
  dotClass?: string;
}

type SidechatTabPhase = 'awaiting' | 'running' | 'error' | 'unread' | 'idle';

function selectSidechatTabSignature(
  chat: ChatState,
  sidechatIds: readonly string[],
  xagentActiveCsv: string,
): string {
  if (sidechatIds.length === 0) return '';
  const xagentActive = xagentActiveCsv ? new Set(xagentActiveCsv.split(',')) : null;
  const rows = sidechatIds.map((sid) => {
    const m = chat.sessions.find((x) => x.id === sid);
    const ui = chat.ui[sid];
    const bgActive =
      hasActiveBackgroundWork(ui?.bgPending, ui?.backgroundTasks?.tasks) ||
      Boolean(xagentActive?.has(sid));
    const act = m
      ? resolveSessionActivity({
          status: m.status,
          sending: Boolean(chat.sending[sid]),
          dispatching: Boolean(chat.dispatching[sid]),
          undoing: Boolean(chat.undoing[sid]),
          bgActive,
          interrupted: Boolean(m.interrupted),
        })
      : undefined;
    const unread = m && act ? isSessionUnreadVisible(m, act) : false;
    const phase: SidechatTabPhase = act?.isAwaiting
      ? 'awaiting'
      : act?.isRunning
        ? 'running'
        : act?.isError
          ? 'error'
          : unread
            ? 'unread'
            : 'idle';
    return [sid, phase, m?.forkAnchorText ?? ''];
  });
  return JSON.stringify(rows);
}

function parseSidechatTabStates(
  sig: string,
): ReadonlyMap<string, { phase: SidechatTabPhase; anchor: string }> {
  const map = new Map<string, { phase: SidechatTabPhase; anchor: string }>();
  if (!sig) return map;
  try {
    const rows = JSON.parse(sig) as unknown;
    if (!Array.isArray(rows)) return map;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 3) continue;
      const [sid, phase, anchor] = row;
      if (typeof sid === 'string' && typeof phase === 'string' && typeof anchor === 'string') {
        map.set(sid, { phase: phase as SidechatTabPhase, anchor });
      }
    }
  } catch {
    return map;
  }
  return map;
}

const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** tab 条两端渐隐宽度（px）— 与 FadeScroll x 轴遮罩 w-4 保持一致。 */
const STRIP_FADE = 16;
/** 触发拖拽调宽的最小横向位移（px），防止轻触/双击微颤误建会话宽度覆盖。 */
const DRAG_THRESHOLD_PX = 3;

function RightDock({
  sessionId,
  meta,
  activeTab,
  terms,
  sidechatIds,
  pendingSidechat,
  planText,
  creating,
  onSelectTab,
  onCloseTab,
  onAddTerminal,
  onAddSidechat,
}: Props): JSX.Element {
  const t = useT();
  const isWork = meta.chatMode === 'work';
  // "+"菜单的终端目录候选 / 文件树多根：优先会话级 workspaceRoots 快照
  // （旧数据回退工作区实体定义）；active cwd 在终端候选里置首。
  const workspace = useChatStore((s) => s.settings?.workspaces.find((w) => w.id === meta.workspaceId));
  const planPreviewMsgId = useChatStore((s) => s.planPreview[sessionId]);
  const sessionRoots = useMemo(
    () => (isWork ? sessionWorkspaceRoots(meta, workspace) : []),
    [isWork, meta, workspace],
  );
  const effectiveWorkRoots = useMemo(
    () => (sessionRoots.length ? sessionRoots : [meta.cwd]),
    [sessionRoots, meta.cwd],
  );
  const termFolders = isWork ? activeFirstRoots(meta, workspace) : [];
  // 两个下拉（「+」新终端菜单 / 全部标签页）从 tab 条向下展开，可能伸进
  // 「网页」tab 的原生 WebContentsView 区域 —— PopoverSurface 只在自身矩形
  // 与 dock 占位真实相交时才登记 airspace reason（airspace 统一契约）。
  const [menuOpen, setMenuOpen] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const { menuOpen: menuShown, leaving: menuLeaving } = useMenuAnimation(menuOpen);
  const { menuOpen: listShown, leaving: listLeaving } = useMenuAnimation(listOpen);
  // 关闭中的 tab id 集合：先播 tab-out 离场动画（160ms），动画结束后才真正
  // 从父状态移除 —— 与 CSS tab-out 时长同步（MENU_SWAP_MS 同款延迟卸载）。
  const [closingTabs, setClosingTabs] = useState<Set<string>>(new Set());
  const closingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const requestCloseTab = (id: string): void => {
    if (closingTabs.has(id)) return;
    setClosingTabs((prev) => new Set(prev).add(id));
    closingTimers.current.set(
      id,
      setTimeout(() => {
        closingTimers.current.delete(id);
        setClosingTabs((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        onCloseTab(id);
      }, 160),
    );
  };
  useEffect(() => () => {
    for (const timer of closingTimers.current.values()) clearTimeout(timer);
    closingTimers.current.clear();
  }, []);
  // 下拉锚点：按钮 ref + fixed 定位 + portal 到 body ——
  // ① absolute 会被 DockReveal 的 overflow 裁剪链切掉（窄窗口下 dock 盒子
  //    比菜单窄，菜单只剩右半截，实测踩坑）；fixed 的包含块本是视口，不受
  //    祖先 overflow 影响；
  // ② 但 ChatView 根常驻 view-enter 类（will-change: transform），fixed
  //    包含块退化为该视图根而非视口，按视口坐标定位的菜单会整体偏移
  //    （实测：菜单飘到按钮左下方，偏移量 = 侧栏宽 + 标题栏高）——portal
  //    到 body 后祖先链干净，fixed 重新以视口为包含块（同 DotMenu 模式）。
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const listBtnRef = useRef<HTMLButtonElement>(null);

  // 变更数据提升到此处：tab 徽标与内容面板共用一份（避免双拉取）。
  // 刷新 nonce 存 chatStore（changesRefreshTick）：接受/回退触发后
  // 本实例与 Composer 变更栏的 useChangedFiles 同步重取；同时经 props
  // 透传给 DiffView/FilePreview 作磁盘重读信号。
  const changesNonce = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  const { entries: changes, loading: changesLoading, settledSeq: changesSettledSeq } = useChangedFiles(sessionId);
  // tab 徽标只统计待处理文件（既未接受也未提交）；已接受/已提交文件保留在面板内展示，不再增加待办角标。
  const pendingChanges = summarizeChanges(changes).pendingCount;
  // 验收闭环引导标记（§5.6：批注批次转待验收时 changes tab 出计数，不强制自动切 tab）。
  const acceptPending = useWebAcceptStore((s) => (s.batches[sessionId] ?? []).filter((b) => b.pending).length);
  const sidechatXAgentCsv = useXAgentStore((s) => {
    if (sidechatIds.length === 0) return '';
    return sidechatIds.filter((sid) => s.parentSignals[sid]?.active).join(',');
  });
  const sidechatTabSig = useChatStore((s) => selectSidechatTabSignature(s, sidechatIds, sidechatXAgentCsv));
  const sidechatStates = useMemo(() => parseSidechatTabStates(sidechatTabSig), [sidechatTabSig]);

  const isPanelTab = activeTab === 'files' || activeTab === 'changes';

  // 会话级面板宽度（所有 tab 统一）：优先取本对话持久化宽度，未单独调整则沿用全局 settings.panelDefaultWidth。
  // WorkspacePanel 的树宽就是面板宽度：打开文件预览/diff 时只在其内部收窄
  // 文件树/变更清单，面板总宽始终不变；宽度不够时详情变小，由用户自行拖宽面板。
  //
  // 会话级放大聚焦模式（chatStore.dockFocusBySession[sessionId]）：进入时临时拉宽到「窗口宽 - 420 - 侧栏」，
  // 期间仅内存生效（不写回会话宽度或全局设置）；退出或切到其他会话时自动回落目标会话自己的正常宽度，
  // 且绝不把当前会话的放大态串到其他会话或新建会话。
  const dockFocus = useChatStore((s) => Boolean(s.dockFocusBySession[sessionId]));
  const toggleDockFocus = useChatStore((s) => s.toggleDockFocus);
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useSidebarLayoutStore((s) => s.sidebarWidth);
  const settingsPanelWidth = useChatStore((s) => s.settings?.panelDefaultWidth);
  const storedSessionWidth = useRightDockLayoutStore((s) => s.sessionWidths[sessionId]);
  const setSessionWidth = useRightDockLayoutStore((s) => s.setSessionWidth);
  const clearSessionWidth = useRightDockLayoutStore((s) => s.clearSessionWidth);

  const [windowWidth, setWindowWidth] = useState<number>(() => window.innerWidth);
  useEffect(() => {
    const onResize = (): void => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const sidebarReserve = sidebarCollapsed ? 0 : sidebarWidth;
  const baseNormalWidth = storedSessionWidth ?? settingsPanelWidth ?? PANEL_DEF;
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const normalPanelWidth = clampNormalPanelWidth(dragWidth ?? baseNormalWidth, windowWidth, sidebarReserve);
  const [focusWidth, setFocusWidth] = useState<number | null>(() => {
    const saved = peekSessionMemory(sessionId)?.dock.focusWidth ?? null;
    if (saved === null) return null;
    return clampFocusPanelWidth(saved, window.innerWidth, sidebarReserve);
  });

  const focusWidthSessionRef = useRef(sessionId);
  // dockFocus 期间记住本会话拖拽出的放大宽度；退出时不抹掉记忆，双击或重置才清。
  useEffect(() => {
    const sessionChanged = focusWidthSessionRef.current !== sessionId;
    focusWidthSessionRef.current = sessionId;
    const saved = peekSessionMemory(sessionId)?.dock.focusWidth ?? null;
    if (!dockFocus) {
      if (sessionChanged) setFocusWidth(saved === null ? null : clampFocusPanelWidth(saved, windowWidth, sidebarReserve));
      return;
    }
    setFocusWidth((prev) => {
      const base = sessionChanged ? saved : (prev ?? saved);
      if (base === null) return null;
      const clamped = clampFocusPanelWidth(base, windowWidth, sidebarReserve);
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.dock.focusWidth = clamped;
      return clamped;
    });
  }, [sessionId, dockFocus, windowWidth, sidebarReserve]);

  const panelWidth = dockFocus
    ? (focusWidth ?? focusMaxPanelWidth(windowWidth, sidebarReserve))
    : normalPanelWidth;
  const resizerMax = dockFocus
    ? focusMaxPanelWidth(windowWidth, sidebarReserve)
    : clampNormalPanelWidth(PANEL_MAX, windowWidth, sidebarReserve);
  const widthTransition = dockWidthTransitionClass(resizing);

  const drag = useRef<{
    pointerId: number;
    startX: number;
    startW: number;
    moved: boolean;
    focus: boolean;
    baseW: number;
    hadButtons: boolean;
  } | null>(null);

  useEffect(() => {
    drag.current = null;
    setDragWidth(null);
    setResizing(false);
  }, [sessionId, dockFocus]);

  const releaseCapture = (el: HTMLDivElement, pointerId: number): void => {
    try {
      if (el.hasPointerCapture?.(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch {
      /* 测试环境或合成事件无 pointer capture 时静默降级 */
    }
  };

  const cancelResizeDrag = (e?: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d) return;
    if (e && d.pointerId !== (e.pointerId ?? 0)) return;
    drag.current = null;
    if (e) releaseCapture(e.currentTarget, e.pointerId);
    setResizing(false);
    if (d.focus) {
      const restored = dockFocus ? d.startW : null;
      setFocusWidth(restored);
      const mem = ensureSessionMemory(sessionId);
      if (mem && dockFocus) mem.dock.focusWidth = restored;
    } else setDragWidth(null);
  };

  const finishResizeDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== (e.pointerId ?? 0)) return;
    drag.current = null;
    releaseCapture(e.currentTarget, e.pointerId);
    setResizing(false);
    if (!d.focus) setDragWidth(null);
    if (d.focus !== dockFocus) {
      if (d.focus) setFocusWidth(null);
      return;
    }
    const moved = d.moved || Math.abs(e.clientX - d.startX) >= DRAG_THRESHOLD_PX;
    if (!moved) return;
    const liveInnerWidth = window.innerWidth;
    const finalW = resolveDraggedPanelWidth(
      d.startW + (d.startX - e.clientX),
      d.focus,
      liveInnerWidth,
      sidebarReserve,
    );
    if (d.focus) {
      setFocusWidth(finalW);
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.dock.focusWidth = finalW;
      return;
    }
    if (!useChatStore.getState().sessions.some((m) => m.id === sessionId)) return;
    const persisted = resolvePersistedPanelWidthOnDragEnd(
      finalW,
      false,
      liveInnerWidth,
      sidebarReserve,
      d.baseW,
    );
    if (persisted === undefined) return;
    setSessionWidth(sessionId, persisted);
  };

  // tab 描述集中生成（顺序 = 展示顺序）。
  const tabs: TabDesc[] = [];
  if (isWork) {
    tabs.push(
      { id: 'files', icon: <FolderTree size={13} />, label: t('tabFiles') },
      { id: 'changes', icon: <FileDiff size={13} />, label: `${t('tabChanges')}${pendingChanges > 0 ? ` ${pendingChanges}` : ''}${acceptPending > 0 ? ` · ${t('webAcceptBadge', { n: acceptPending })}` : ''}` },
      // 顺序与 ChatView allTabs 一致（files / changes / search → 终端…）：关 tab
      // 邻居回退与「全部标签页」下拉共用这份顺序。
      { id: 'search', icon: <Search size={13} />, label: t('tabSearch') },
    );
  }
  for (const tm of terms) {
    tabs.push({ id: `${TERM_PREFIX}${tm.id}`, icon: <SquareTerminal size={13} />, label: basename(tm.cwd), title: tm.cwd, closable: true });
  }
  sidechatIds.forEach((sid, i) => {
    const tabState = sidechatStates.get(sid);
    const phase = tabState?.phase ?? 'idle';
    const anchor = tabState?.anchor;
    const hint = t('sidechatHint');
    const tip: React.ReactNode = anchor
      ? <><div>{hint}</div><div className="mt-1">⑂ {anchor.length > 40 ? anchor.slice(0, 40) + '…' : anchor}</div></>
      : hint;
    const tabId = `${SIDE_PREFIX}${sid}`;
    const icon =
      phase === 'running' ? (
        <BrandSpinner size={13} className="text-[var(--brand-star)]" />
      ) : phase === 'awaiting' ? (
        <CircleHelp size={13} className="animate-pulse text-warn" />
      ) : phase === 'error' ? (
        <CircleAlert size={13} className="text-err" />
      ) : (
        <MessagesSquare size={13} />
      );
    const dotClass = phase === 'unread' && activeTab !== tabId ? 'bg-accent' : undefined;
    tabs.push({
      id: tabId,
      icon,
      label: sidechatIds.length > 1 ? `${t('sidechatTab')} ${i + 1}` : t('sidechatTab'),
      title: tip,
      closable: true,
      ...(dotClass ? { dotClass } : {}),
    });
  });
  if (pendingSidechat) {
    tabs.push({ id: SIDE_PENDING, icon: <BrandSpinner size={13} className="text-accent" />, label: t('sidechatTab'), title: t('sidechatHint') });
  }
  if (planText !== undefined) {
    tabs.push({ id: 'plan', icon: <NotebookText size={13} />, label: t('planDocTitle'), closable: true });
  }
  // 内置浏览器（网页）固定入口；与 ChatView 的 allTabs 顺序一致。
  tabs.push({ id: 'web', icon: <Globe size={13} />, label: t('tabWeb') });

  // tab 溢出检测与两端渐隐统一走 useEdgeFade：装不下时露出「全部标签页」
  // 下拉兜底，哪侧还有被截断的 tab 就在哪侧淡出，消硬切残影。
  const stripFade = useEdgeFade<HTMLDivElement>('x');
  const stripRef = stripFade.ref;
  const overflowing = stripFade.overflowing;
  // 恢复已记忆 tab 条滚动位：与 DOM 挂载同帧写入，并在首次恢复期间抑制 DockTab
  // 的激活自动对齐抢走横向位置（用户切/点 tab 或新增 tab 后立即解除抑制）。
  const restoredTabAnchorRef = useRef<{ sessionId: string; activeTab: string } | null>(
    (peekSessionMemory(sessionId)?.dock.tabStripScrollLeft ?? 0) > 0 ? { sessionId, activeTab } : null,
  );
  const writingStripRestoreRef = useRef(false);
  if (
    restoredTabAnchorRef.current &&
    (restoredTabAnchorRef.current.sessionId !== sessionId || restoredTabAnchorRef.current.activeTab !== activeTab)
  ) {
    restoredTabAnchorRef.current = null;
  }
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const saved = peekSessionMemory(sessionId)?.dock.tabStripScrollLeft ?? 0;
    if (saved > 0) {
      restoredTabAnchorRef.current = { sessionId, activeTab };
      writingStripRestoreRef.current = true;
      el.scrollLeft = saved;
      writingStripRestoreRef.current = false;
    }
    // 仅在会话变化或初次挂载时回贴；activeTab 在挂载内变化由 DockTab 自行对齐
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const suppressInitialTabAlign =
    restoredTabAnchorRef.current?.sessionId === sessionId && restoredTabAnchorRef.current?.activeTab === activeTab;

  // 鼠标悬浮 tab 条滚轮 → 纵向滚轮转横向滚动（VS Code 同款交互）。
  // 原生监听 passive:false 才能 preventDefault —— 不拦截的话纵向滚动会
  // 穿透到下层内容（终端缓冲区等）；纯横向 deltaY=0 的触摸板滚动放行原生。
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY === 0) return;
      if (el.scrollWidth <= el.clientWidth + 1) return; // 未溢出不拦，放行默认
      e.preventDefault();
      el.scrollLeft += e.deltaY;
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.dock.tabStripScrollLeft = el.scrollLeft;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [sessionId]);

  return (
    <div className="relative flex min-h-0 shrink-0 flex-col border-x border-line bg-bg">
      {/* 左缘拖拽把手 — 按当前对话控制并持久化右侧面板宽度（双击恢复全局默认） */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('resizeRightPanel')}
        aria-valuemin={PANEL_MIN}
        aria-valuemax={resizerMax}
        aria-valuenow={panelWidth}
        data-right-dock-resizer="true"
        onPointerDown={(e) => {
          if (e.button !== 0 || drag.current) return;
          e.preventDefault();
          drag.current = {
            pointerId: e.pointerId ?? 0,
            startX: e.clientX,
            startW: panelWidth,
            moved: false,
            focus: dockFocus,
            baseW: baseNormalWidth,
            hadButtons: e.buttons > 0,
          };
          setResizing(true);
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            /* 测试环境或合成事件无 pointer capture 时静默降级 */
          }
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || d.pointerId !== (e.pointerId ?? 0)) return;
          if (d.hadButtons && e.buttons === 0) {
            cancelResizeDrag(e);
            return;
          }
          if (d.focus !== dockFocus) {
            cancelResizeDrag(e);
            return;
          }
          if (!d.moved && Math.abs(e.clientX - d.startX) < DRAG_THRESHOLD_PX) return;
          d.moved = true;
          const raw = d.startW + (d.startX - e.clientX);
          const next = resolveDraggedPanelWidth(
            raw,
            d.focus,
            window.innerWidth,
            sidebarReserve,
          );
          if (d.focus) setFocusWidth(next);
          else setDragWidth(next);
        }}
        onPointerUp={finishResizeDrag}
        onPointerCancel={cancelResizeDrag}
        onLostPointerCapture={cancelResizeDrag}
        onDoubleClick={() => {
          if (dockFocus) {
            setFocusWidth(null);
            const mem = ensureSessionMemory(sessionId);
            if (mem) mem.dock.focusWidth = null;
            return;
          }
          clearSessionWidth(sessionId);
        }}
        className="absolute inset-y-0 left-0 z-30 w-1 cursor-col-resize touch-none transition-colors duration-150 hover:bg-accent/40 active:bg-accent/60"
      />

      {/* 统一 tab 栏 — w-0 min-w-full：不参与撑宽 dock，超宽时栏内横向滚动；
          「全部标签页」与 "+" 固定右侧不随滚动走。
          h-12 与左侧会话头部（ChatView header）同高：tab 文字/按钮中线
          与对话标题、执行中指示同落 y=24，栏内不再自设 py（父级 items-center 居中） */}
      <div className="flex h-12 w-0 min-w-full shrink-0 items-center border-b border-line">
        <div className="relative flex min-w-0 flex-1 items-center">
          <div
            ref={stripRef}
            onScroll={(e) => {
              if (writingStripRestoreRef.current) return;
              const mem = ensureSessionMemory(sessionId);
              if (mem) mem.dock.tabStripScrollLeft = e.currentTarget.scrollLeft;
            }}
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2"
          >
            {tabs.map((tb) => (
            <DockTab
              key={tb.id}
              active={activeTab === tb.id}
              suppressAlign={suppressInitialTabAlign}
              closing={closingTabs.has(tb.id)}
              icon={tb.icon}
              label={tb.label}
              dotClass={tb.dotClass}
              title={tb.title}
              onClick={() => {
                restoredTabAnchorRef.current = null;
                onSelectTab(tb.id);
              }}
              onClose={tb.closable ? () => requestCloseTab(tb.id) : undefined}
            />
            ))}
          </div>
          {/* tab 溢出渐隐：覆盖式渐变，不再 mask 整个 tab 条（mask 会让
              tab 小字失去 ClearType，表现为右侧顶部文字发虚）。 */}
          <EdgeFade axis="x" from="main" start={stripFade.start} end={stripFade.end} />
        </div>

        <div className="flex shrink-0 items-center gap-0.5 pr-2">
          {/* 溢出兜底：列出全部 tab（含滚出视野的），一眼定位并跳转 */}
          {overflowing && (
            <div className="relative">
              <Tip content={t('dockAllTabs')}>
              <button
                ref={listBtnRef}
                onClick={() => setListOpen(!listOpen)}
                className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                <ChevronDown size={14} />
              </button>
              </Tip>
              <PopoverSurface
                open={listShown}
                leaving={listLeaving}
                anchorRef={listBtnRef}
                align="bottom-end"
                z="z-20"
                backdropZ="z-10"
                onDismiss={() => setListOpen(false)}
                source="dock.allTabs"
                className="max-h-80 min-w-44 overflow-y-auto rounded-lg border border-line bg-bg-input py-1 shadow-lg"
              >
                    {tabs.map((tb) => (
                      <div
                        key={tb.id}
                        className={`group flex items-center gap-1 pr-1.5 transition hover:bg-bg-hover ${activeTab === tb.id ? 'text-accent' : 'text-ink'}`}
                      >
                        <Tip content={tb.title}>
                        <button
                          onClick={() => {
                            setListOpen(false);
                            onSelectTab(tb.id);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pl-2.5 text-left text-[12px]"
                        >
                          <span className="shrink-0">{tb.icon}</span>
                          <span className={`min-w-0 truncate ${activeTab === tb.id ? 'font-medium' : ''}`}>{tb.label}</span>
                          {tb.dotClass && <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${tb.dotClass}`} />}
                        </button>
                        </Tip>
                        {tb.closable && (
                          <Tip content={t('closeTab')}>
                          <button
                            onClick={() => requestCloseTab(tb.id)}
                            className="shrink-0 rounded p-0.5 text-transparent transition hover:bg-bg-active hover:text-ink group-hover:text-ink-faint"
                          >
                            <X size={11} />
                          </button>
                          </Tip>
                        )}
                      </div>
                    ))}
              </PopoverSurface>
            </div>
          )}

          {/* "+"：按文件夹新开终端 / 新开 sidechat（codex 的 New tab 菜单） */}
          <div className="relative">
            <Tip content={t('dockAddTab')}>
            <button
              ref={menuBtnRef}
              onClick={() => setMenuOpen(!menuOpen)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <Plus size={15} strokeWidth={2.25} />
            </button>
            </Tip>
            <PopoverSurface
              open={menuShown}
              leaving={menuLeaving}
              anchorRef={menuBtnRef}
              align="bottom-end"
              z="z-20"
              backdropZ="z-10"
              onDismiss={() => setMenuOpen(false)}
              source="dock.addTab"
              className="min-w-52 rounded-lg border border-line bg-bg-input py-1 shadow-lg"
            >
                  {termFolders.map((f, i) => (
                    <Tip key={f} content={f}>
                    <button
                      onClick={() => {
                        setMenuOpen(false);
                        onAddTerminal(f);
                      }}
                      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover"
                    >
                      <SquareTerminal size={13} className="shrink-0 text-ink-soft" />
                      <span className="min-w-0 flex-1 truncate">
                        {t('dockNewTerminal')} · {basename(f)}
                      </span>
                      {i === 0 && termFolders.length > 1 && (
                        <span className="shrink-0 rounded border border-line px-1 text-[9.5px] text-ink-faint">{t('primaryFolder')}</span>
                      )}
                    </button>
                    </Tip>
                  ))}
                  {termFolders.length > 0 && <div className="mx-2 my-1 h-px bg-line" />}
                  <Tip content={t('sidechatHint')}>
                  <button
                    disabled={creating}
                    onClick={() => {
                      setMenuOpen(false);
                      onAddSidechat();
                    }}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:opacity-40"
                  >
                    <MessagesSquare size={13} className="shrink-0 text-ink-soft" />
                    {t('dockNewSidechat')}
                  </button>
                  </Tip>
            </PopoverSurface>
          </div>

          {/* 一键放大/还原右侧面板：所有 Tab（文件/变更/搜索/终端/网页等）共享同一顶栏入口 */}
          <Tip content={dockFocus ? t('dockFocusOffHint') : t('dockFocusOnHint')}>
            <button
              type="button"
              data-action="dock-focus"
              aria-label={dockFocus ? t('dockFocusOff') : t('dockFocusOn')}
              aria-pressed={dockFocus}
              onClick={() => toggleDockFocus(sessionId)}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition ${
                dockFocus
                  ? 'bg-accent/15 text-accent'
                  : 'text-ink-soft hover:bg-bg-hover hover:text-ink'
              }`}
            >
              {dockFocus ? <Shrink size={13} /> : <Expand size={13} />}
            </button>
          </Tip>
        </div>
      </div>

      {/* 内容区：定宽锁定为 panelWidth，避免 Workspace 内部分栏分割条显隐瞬间的 ±4px 抖动 */}
      <div
        className={`flex min-h-0 flex-1 overflow-clip${widthTransition ? ` ${widthTransition}` : ''}`}
        style={{ width: panelWidth }}
      >
        {isPanelTab && isWork && (
          <WorkspacePanel
            sessionId={sessionId}
            roots={effectiveWorkRoots}
            activeRoot={meta.cwd}
            tab={activeTab as PanelTab}
            treeWidth={panelWidth}
            resizing={resizing}
            changes={changes}
            changesLoading={changesLoading}
            changesNonce={changesNonce}
            changesSettledSeq={changesSettledSeq}
            onRefreshChanges={() => useChatStore.getState().refreshSessionChanges(sessionId)}
            onAddTerminal={onAddTerminal}
          />
        )}
        {isWork && (
          <SearchPanel
            sessionId={sessionId}
            roots={effectiveWorkRoots}
            width={panelWidth}
            resizing={resizing}
            hidden={activeTab !== 'search'}
          />
        )}
        {terms.map((tm) => (
          <TerminalPanel
            key={tm.id}
            termId={tm.id}
            cwd={tm.cwd}
            width={panelWidth}
            resizing={resizing}
            hidden={activeTab !== `${TERM_PREFIX}${tm.id}`}
            sessionId={sessionId}
          />
        ))}
        {activeTab.startsWith(SIDE_PREFIX) && sidechatIds.includes(activeTab.slice(SIDE_PREFIX.length)) && (
          <SideChatPanel
            key={activeTab}
            sessionId={activeTab.slice(SIDE_PREFIX.length)}
            width={panelWidth}
            resizing={resizing}
          />
        )}
        {activeTab === SIDE_PENDING && pendingSidechat && (
          // 宽度对齐真实 sidechat 面板，fork 完成替换时不跳动；面板级等待按规范用 BrandHero
          <div
            className={`panel-in flex shrink-0 flex-col items-center justify-center gap-2.5 text-ink-faint${widthTransition ? ` ${widthTransition}` : ''}`}
            style={{ width: panelWidth }}
          >
            <BrandHero size={48} />
            <span className="text-[12.5px]">{t('sidechatPending')}</span>
          </div>
        )}
        {activeTab === 'plan' && planText !== undefined && (
          <PlanDocPanel
            key={`${sessionId}:${planPreviewMsgId ?? 'plan'}`}
            sessionId={sessionId}
            text={planText}
            width={panelWidth}
            resizing={resizing}
            onClose={() => onCloseTab('plan')}
          />
        )}
        {activeTab === 'web' && <WebBrowserPanel sessionId={sessionId} meta={meta} width={panelWidth} resizing={resizing} />}
      </div>
    </div>
  );
}

export default memo(RightDock);

function DockTab({
  active,
  suppressAlign = false,
  closing = false,
  icon,
  label,
  dotClass,
  title,
  onClick,
  onClose,
}: {
  active: boolean;
  suppressAlign?: boolean;
  closing?: boolean;
  icon: React.ReactNode;
  label: string;
  dotClass?: string;
  title?: React.ReactNode;
  onClick: () => void;
  onClose?: () => void;
}): JSX.Element {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  // 激活时滚入视野 — tab 多时切换/新建不至于"失踪"在滚动区外。
  // 恢复挂载且已有 tabStripScrollLeft 时跳过首次对齐，防止覆盖用户手滚的横向视口。
  useEffect(() => {
    const el = ref.current;
    const strip = el?.parentElement; // tabs 是 stripRef 容器的直接子元素
    if (!active || suppressAlign || !el || !strip) return;
    const align = (): void => {
      // 按内容盒对齐并避开两端渐隐区（STRIP_FADE），不让激活 tab 被淡出
      const cs = getComputedStyle(strip);
      const sr = strip.getBoundingClientRect();
      const tr = el.getBoundingClientRect();
      const left = sr.left + parseFloat(cs.paddingLeft) + STRIP_FADE;
      const right = sr.right - parseFloat(cs.paddingRight) - STRIP_FADE;
      if (tr.left < left) strip.scrollLeft += tr.left - left;
      else if (tr.right > right) strip.scrollLeft += tr.right - right;
    };
    align();
    // 「全部标签页」钮随溢出态迟一帧才出现，会挤窄 tab 条把刚对齐的
    // 激活 tab 右缘截掉一角 —— 激活期间监听条宽变化持续复位对齐。
    const ro = new ResizeObserver(align);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [active, suppressAlign]);
  return (
    <Tip content={title}>
    <button
      ref={ref}
      onClick={onClick}
      // 新增 tab 滑入（tab-in，挂载即播）；关闭中播 tab-out 反向滑出
      // （RightDock 延迟 160ms 卸载，与动画时长同步）。
      className={`group flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-ui ${closing ? 'tab-out' : 'tab-in'} ${active ? 'bg-bg-active font-medium text-ink' : 'text-ink-soft hover:bg-bg-hover'
        }`}
    >
      {icon}
      <span className="max-w-28 truncate">{label}</span>
      {dotClass && <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />}
      {onClose && (
        <Tip content={t('closeTab')}>
        <span
          role="button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className={`-mr-1 rounded p-0.5 transition hover:bg-bg-hover hover:text-ink ${active ? 'text-ink-faint' : 'text-transparent group-hover:text-ink-faint'
            }`}
        >
          <X size={11} />
        </span>
        </Tip>
      )}
    </button>
    </Tip>
  );
}
