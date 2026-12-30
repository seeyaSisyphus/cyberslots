/**
 * WorkspacePanel — right-hand collapsible panel (codex "Code changes"
 * style): 变更 tab aggregates per-file diffs from the tool stream with
 * +/- counts; 文件 tab is the lazy project tree. Clicking a file opens
 * a separate preview panel to the LEFT of the tree (item 9) so the
 * tree stays visible while reading code. Tab 栏已上移到 RightDock 的
 * 统一标签栏（与终端/sidechat 并列），本组件只渲染内容区。
 *
 * 当预览/diff 面板打开时，文件树 / 变更清单自动收窄（默认 160px / 240px，
 * 分别持久化），详情面板填满当前 panelWidth 的剩余空间，总 dock 宽不变，
 * 对话区不被挤压。关闭详情后左侧栏宽恢复到 panelWidth（= treeWidth prop）。
 *
 * files/changes 切到其他 tab 或会话时组件可能卸载；已打开的文件预览/编辑
 * （含未保存草稿）与 diff 状态保存在 chatStore 的会话级视图台账中，切回时恢复。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, GitCommitHorizontal, Info, PanelLeftClose, RotateCcw, X } from 'lucide-react';

import type { DiffComment } from '@shared/types';
import type { SessionChangeEntry } from '@shared/ipc';
import { pathBaseName } from '@shared/remote';
import { summarizeChanges } from '@shared/changesVisibility';
import { stripIpcError } from '@shared/ipcError';
import { useChatStore } from '../../store/chatStore';
import {
  ensureSessionMemory,
  findOwnerRoot,
  isPathSameOrUnder,
  isSessionMemoryDeleted,
  notifyWorkspaceSignalChanged,
  panelPathEq,
  panelPathKey,
  peekSessionMemory,
  useRightPanelMemoryStore,
  writeRevertConflictsMemory,
} from '../../store/rightPanelMemoryStore';
import { migrateRightPanelMemoryOnFsEvent } from '../../store/sessionMemoryLifecycle';
import { useScrollPositionRestore } from '../../hooks/useScrollPositionRestore';
import { readUiPreference, writeUiPreference } from '../../store/uiPreferenceStore';
import { requestFilePreviewWithFeedback } from '../../linkActions';
import { copyText } from '../../lib/clipboard';
import { formatShortcutText } from '../../shortcuts';
import { showToast } from '../../store/toastStore';
import { planFsEvent } from './fsEventPlan';
import { isTurnDiffView } from './workspaceDiffMode';
import { useT } from '../../i18n';
import { ChangesShipFooter } from '../git/ChangesShipFooter';
import FileTree, { ownerRoot } from './FileTree';
import FilePreview from './FilePreview';
import DiffView from './DiffView';
import EditorTabBar from './EditorTabBar';
import UnsavedTabsDialog from './UnsavedTabsDialog';
import { safeWriteDraftForClose } from './fileSaveCoordinator';
import {
  activateFileTab,
  closeFileTabs,
  collectDirtyPaths,
  findFilePreviewSnap,
  getActiveFile,
  getOpenFiles,
  isFilePreviewSnapDirty,
  openFileTab,
} from './workspaceTabs';
import { BrandHero } from '../brand';
import {
  CHANGES_MINI_DEF,
  CHANGES_MINI_MAX,
  CHANGES_MINI_MIN,
  CHANGES_SPLIT_MIN,
  FILES_SPLIT_MIN,
  TREE_MINI_DEF,
  TREE_MINI_MAX,
  TREE_MINI_MIN,
  derivePaneLayout,
} from './panelPaneWidths';
import { FileLabel } from '../changedFilePath';
import { ChangeEntryChips, changeEntryTips } from '../ChangesBar';
import { Tip } from '../Tip';
import { changeStatCh, DiffStat } from '../changeStats';
import { dockWidthTransitionClass } from '../rightDockWidth';

const clampPane = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));

const CHANGES_HEADER_COMPACT_W = 400;
const EMPTY_STRING_ARRAY: string[] = [];

interface Props {
  sessionId: string;
  /** 会话级根目录（slot 顺序）；普通项目为单元素。 */
  roots: string[];
  /** 当前 active cwd（相对路径基准 / 文件树高亮）。 */
  activeRoot?: string;
  /** Controlled tab — owned by RightDock's unified tab bar. */
  tab: PanelTab;
  /** 文件树列宽 / 整个 workspace 面板宽度 — 由 RightDock 统一管理。 */
  treeWidth: number;
  /** RightDock 拖拽调宽进行中 — 关闭 width 过渡以 1:1 跟手。 */
  resizing?: boolean;
  changes: SessionChangeEntry[];
  changesLoading: boolean;
  changesNonce: number;
  /** useChangedFiles 刷新就绪单调代次（用于外部编辑卡打开门禁判定刷新已回包）。 */
  changesSettledSeq?: number;
  /** 接受/回退后触发变更清单重取（chatStore 刷新 nonce+1，useChangedFiles 全实例同步重取）。 */
  onRefreshChanges: () => void;
  /** 新开终端 tab（文件树右键「通过终端打开」）。 */
  onAddTerminal?: (cwd: string) => void;
  /** 非 files/changes tab 时隐藏但保持挂载（保留预览/编辑与 diff 状态）。 */
  hidden?: boolean;
}

export type PanelTab = 'files' | 'changes';

// 变更清单改由主进程台账（ChangeTracker）驱动，条目类型 = SessionChangeEntry。

export default function WorkspacePanel({ sessionId, roots, activeRoot, tab, treeWidth, resizing = false, hidden = false, changes, changesLoading, changesNonce, changesSettledSeq, onRefreshChanges, onAddTerminal }: Props): JSX.Element {
  // 文件预览 / 变更 diff 的打开状态提升到 chatStore（按会话隔离）：
  // 切到其他 tab、折叠 dock、切到其他对话再回来时，视图与明细原样恢复。
  const t = useT();
  const workspaceView = useChatStore((s) => s.workspaceViews[sessionId]);
  const setWorkspaceView = useChatStore((s) => s.setWorkspaceView);
  const toggleWorkspaceListCollapsed = useChatStore((s) => s.toggleWorkspaceListCollapsed);
  const filePreviewViews = useChatStore((s) => s.filePreviewViews[sessionId]);
  // 已归档会话只读：变更面板仍可查看 diff，但不允许回退文件或撤销回退。
  const archived = useChatStore((s) => !!s.sessions.find((m) => m.id === sessionId)?.archived);
  const sessionPathOpts = useMemo(() => ({ sessionId }), [sessionId]);
  const openFiles = useMemo(() => getOpenFiles(workspaceView), [workspaceView]);
  const openFile = useMemo(() => getActiveFile(workspaceView, sessionPathOpts), [workspaceView, sessionPathOpts]);
  const dirtyPaths = useMemo<ReadonlySet<string>>(() => {
    const out = new Set<string>();
    if (!filePreviewViews) return out;
    for (const [p, snap] of Object.entries(filePreviewViews)) {
      if (isFilePreviewSnapDirty(snap)) out.add(p);
    }
    return out;
  }, [filePreviewViews]);
  const [pendingClose, setPendingClose] = useState<{ all: string[]; dirty: string[] } | null>(null);
  const [savingBatch, setSavingBatch] = useState(false);
  const [revealRequest, setRevealRequest] = useState<{ path: string; nonce: number } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const lastPanelSessionRef = useRef(sessionId);
  if (lastPanelSessionRef.current !== sessionId) {
    lastPanelSessionRef.current = sessionId;
    if (pendingClose) setPendingClose(null);
    if (savingBatch) setSavingBatch(false);
    if (revealRequest) setRevealRequest(null);
  }
  const liveSourceSessionId = useChatStore((s) =>
    openFile?.sourceSessionId && s.sessions.some((m) => m.id === openFile.sourceSessionId)
      ? openFile.sourceSessionId
      : undefined,
  );
  // external = 编辑工具卡点击打开的 diff：文件可能尚未进变更清单（拉取延迟），
  // 不参与「从清单消失即自动关闭」——其关闭走 DiffView 自身的回退/关闭按钮。
  const openDiff = workspaceView?.diff ?? null;

  // 预览打开时文件树收窄宽度 = settings.treeMiniWidth（设置页与中间把手同一真值源）；
  // 变更清单收窄宽度走 UI 偏好中心（真实 key cs.changesWidthPreview）。
  const [treePreviewWidth, setTreePreviewWidth] = useState<number>(() => {
    const v = useChatStore.getState().settings?.treeMiniWidth;
    return clampPane(v ?? TREE_MINI_DEF, TREE_MINI_MIN, TREE_MINI_MAX);
  });
  const [changesPreviewWidth, setChangesPreviewWidth] = useState<number>(() =>
    clampPane(readUiPreference('changesWidthPreview'), CHANGES_MINI_MIN, CHANGES_MINI_MAX),
  );
  const treePreviewWidthRef = useRef(treePreviewWidth);
  treePreviewWidthRef.current = treePreviewWidth;
  const changesPreviewWidthRef = useRef(changesPreviewWidth);
  changesPreviewWidthRef.current = changesPreviewWidth;
  // 拖拽状态：中间把手控制当前 tab 的左侧栏宽。
  const treeDrag = useRef<{ pointerId: number; startX: number; startW: number; moved: boolean } | null>(null);
  const [draggingPane, setDraggingPane] = useState(false);
  const listAsideRef = useRef<HTMLElement | null>(null);
  const previewAsideRef = useRef<HTMLElement | null>(null);
  const diffAsideRef = useRef<HTMLElement | null>(null);

  // 设置页改 treeMiniWidth → 收窄宽度实时跟随（拖拽写穿后回流同值即 no-op）。
  const settingsTreeMiniWidth = useChatStore((s) => s.settings?.treeMiniWidth);
  useEffect(() => {
    if (settingsTreeMiniWidth !== undefined) setTreePreviewWidth(clampPane(settingsTreeMiniWidth, TREE_MINI_MIN, TREE_MINI_MAX));
  }, [settingsTreeMiniWidth]);
  // 懒挂载 FileTree：直开「变更」Tab 不提前拉树；首次进入「文件」Tab 后常驻保持滚动/展开态。
  const [filesEverShown, setFilesEverShown] = useState(tab === 'files');
  useEffect(() => {
    if (tab === 'files') setFilesEverShown(true);
  }, [tab]);

  // workspace 非持久核心态（revertConflicts / fsProbeNonce / narrowShowList / externalDiffGate）
  // 统一存 rightPanelMemoryStore Tier A，并经 workspaceSignalRev 在跨异步/切换时即时刷新。
  const workspaceSignalRev = useRightPanelMemoryStore((s) => s.workspaceSignalRev[sessionId] ?? 0);
  void workspaceSignalRev;
  const wsMem = peekSessionMemory(sessionId)?.workspace;

  // files / changes 各自只显示自己的详情视图；状态分别保留，切回时恢复。
  // 无影子基线条目（tracked === false）或未命中的外部/首载 diff 在任何入口与在途刷新下都绝不挂载 DiffView。
  const openDiffIsTurn = isTurnDiffView(openDiff);
  const openDiffEntry =
    openDiff && !openDiffIsTurn
      ? changes.find((c) => panelPathEq(c.path, openDiff.path, { root: findOwnerRoot(openDiff.path, roots, sessionId), sessionId }))
      : undefined;
  const openDiffUntracked = !openDiffIsTurn && openDiffEntry?.tracked === false;
  const openDiffDeferred = !openDiffIsTurn && Boolean(openDiff && !openDiffEntry && (openDiff.external || changesLoading));
  const filePreview = tab === 'files' ? openFile : null;
  const activeDiff = tab === 'changes' && !openDiffUntracked && !openDiffDeferred ? openDiff : null;
  const hasPreview = !!(filePreview || activeDiff);
  // 规则 A（零新状态）：从非列表入口经 pendingFilePreview / pendingChangePreview 首次打开详情时，
  // - 首帧视觉隐藏（pendingHideList）不区分宽窄屏，防止窄屏新鲜挂载闪树并触发多余 FileTree.refresh()；
  // - 写入 fileTreeCollapsed / changesListCollapsed 仍仅在宽屏分栏（isFiles/ChangesSplitCapable）生效，避免窄屏污染折叠态；
  // - 累计 diff 处于 openDiffDeferred 裁决挂起期且已标记折叠时保持列表收起，消除「瞬隐 → 滑入 → 瞬收」跳变。
  const pendingPreview = useChatStore((s) => s.pendingFilePreview[sessionId]);
  const pendingChange = useChatStore((s) => s.pendingChangePreview[sessionId]);
  const isFilesSplitCapable = treeWidth <= 0 || treeWidth >= FILES_SPLIT_MIN;
  const isChangesSplitCapable = treeWidth <= 0 || treeWidth >= CHANGES_SPLIT_MIN;
  const pendingHideList =
    (tab === 'files' && openFiles.length === 0 && Boolean(pendingPreview)) ||
    (tab === 'changes' && !openDiff && Boolean(pendingChange));
  const deferredHideList =
    tab === 'changes' && openDiffDeferred && Boolean(workspaceView?.changesListCollapsed);

  // hasPreview 在 false↔true 或切换 tab/会话时，仅左栏需要跨「挂载/卸载」过渡：
  // 若让 listAside 从 full width 慢慢过渡到 240px 而 previewAside 已按 556px 挂载，
  // 会把 RightDock 撑胖一倍；双 rAF 保证该结构切换帧直接落位、随后立即恢复 dockFocus 平滑过渡。
  const structuralKey = `${sessionId}\0${tab}\0${hasPreview ? 1 : 0}`;
  const [prevStructuralKey, setPrevStructuralKey] = useState(structuralKey);
  const [snapListWidth, setSnapListWidth] = useState(false);
  if (prevStructuralKey !== structuralKey) {
    setPrevStructuralKey(structuralKey);
    if (!snapListWidth) setSnapListWidth(true);
  }
  useEffect(() => {
    if (!snapListWidth) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setSnapListWidth(false));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [snapListWidth, structuralKey]);

  const listWidthTransition = dockWidthTransitionClass(
    resizing || draggingPane || snapListWidth || pendingHideList || deferredHideList,
  );
  const detailWidthTransition = dockWidthTransitionClass(resizing || draggingPane);

  const paneMin = tab === 'files' ? TREE_MINI_MIN : CHANGES_MINI_MIN;
  const paneMax = tab === 'files' ? TREE_MINI_MAX : CHANGES_MINI_MAX;
  const panePreviewWidth = tab === 'files' ? treePreviewWidth : changesPreviewWidth;

  // 窄态单栏仅在当前 WorkspacePanel 内生效，绝不写回 settings / rightDockLayoutStore。
  // 列表页与详情页始终挂载，用 width: 0 + overflow-clip 保活目录、搜索词、滚动位置与草稿。
  const narrowShowList = wsMem?.narrowShowList ?? false;
  const setNarrowShowList = useCallback(
    (next: boolean) => {
      const mem = ensureSessionMemory(sessionId);
      if (!mem || mem.workspace.narrowShowList === next) return;
      mem.workspace.narrowShowList = next;
      notifyWorkspaceSignalChanged(sessionId);
    },
    [sessionId],
  );
  const listCollapsed = tab === 'files'
    ? Boolean(workspaceView?.fileTreeCollapsed)
    : Boolean(workspaceView?.changesListCollapsed);
  const paneLayout = derivePaneLayout({
    tab,
    panelWidth: treeWidth,
    hasPreview,
    preferPaneWidth: panePreviewWidth,
    showListInSingle: narrowShowList,
    listCollapsed,
  });
  const mode = paneLayout.mode;
  const effectiveTreeWidth = paneLayout.listWidth;
  const effectivePreviewWidth = paneLayout.previewWidth;
  // 展开/收起过渡期间维持列表内胆的既定宽度，由 listAside overflow-clip 平滑裁出/滑入，
  // 避免 FileTree/ChangesList 在 width→0 过程被逐帧挤压重排。
  const expandedListWidth = useMemo(() => {
    if (!hasPreview) return 0;
    if (mode === 'single') return Math.max(0, treeWidth);
    return derivePaneLayout({
      tab,
      panelWidth: treeWidth,
      hasPreview: true,
      preferPaneWidth: panePreviewWidth,
      listCollapsed: false,
    }).listWidth;
  }, [hasPreview, mode, tab, treeWidth, panePreviewWidth]);

  // 非单栏或无详情时清理窄态回切位；加载挂起期间（openDiffDeferred）保留 narrowShowList，不提前抹掉。
  const tabMayHavePreview = tab === 'files' ? Boolean(openFile) : Boolean(openDiff && (openDiffIsTurn || !openDiffUntracked));
  useEffect(() => {
    if ((!tabMayHavePreview || mode !== 'single') && narrowShowList) {
      setNarrowShowList(false);
    }
  }, [tabMayHavePreview, mode, narrowShowList, setNarrowShowList]);

  // AI 正文文件 chip / 工作区搜索点击信号：在多标签中打开或聚焦目标文件并消费清除（ChatView 只负责
  // 开 files tab 不清除 — 保证点击时 dock 未挂载也能在挂载后落地）。
  // useLayoutEffect 在 paint 前落地，消除首帧空白；消费时按最新 openFiles 判定规则 A（零新状态）：
  // 首次打开且宽屏分栏 → 默认折起文件树（窄屏只切 narrowShowList）；已有打开标签 → 保持当前展开/折叠态。
  useLayoutEffect(() => {
    if (!pendingPreview) return;
    setNarrowShowList(false);
    const curView = useChatStore.getState().workspaceViews[sessionId];
    const shouldAutoCollapse = getOpenFiles(curView).length === 0 && isFilesSplitCapable;
    const nextView = openFileTab(
      curView,
      {
        path: pendingPreview.path,
        ...(pendingPreview.line ? { line: pendingPreview.line, lineNonce: pendingPreview.nonce } : {}),
        ...(pendingPreview.sourceSessionId ? { sourceSessionId: pendingPreview.sourceSessionId } : {}),
      },
      { root: findOwnerRoot(pendingPreview.path, roots, sessionId), sessionId },
    );
    setWorkspaceView(
      sessionId,
      shouldAutoCollapse ? { ...nextView, fileTreeCollapsed: true } : nextView,
    );
    useChatStore.setState((s) => ({ pendingFilePreview: { ...s.pendingFilePreview, [sessionId]: undefined } }));
  }, [pendingPreview, sessionId, roots, isFilesSplitCapable, setWorkspaceView, setNarrowShowList]);

  // 编辑工具卡 / 单轮变更浮层点击信号：打开该文件的变更 diff 并消费清除（同上，ChatView
  // 只开 changes tab）。useLayoutEffect 在 paint 前落地，消除首帧空白；消费时按最新 diff 判定规则 A（零新状态）：
  // 无已开 diff 且宽屏分栏 → 默认收起变更列表（窄屏只切 narrowShowList）；已有打开 diff → 保持当前展开/折叠态。
  // 累计 diff 若已确认无影子基线（tracked:false），直达文件预览绝不打开伪 diff；
  // 若当前清单尚未命中，登记独立刷新代次门禁并延迟挂载 DiffView，直到刷新就绪后再裁决。
  useLayoutEffect(() => {
    if (!pendingChange) return;
    useChatStore.setState((s) => ({ pendingChangePreview: { ...s.pendingChangePreview, [sessionId]: undefined } }));
    const mem = ensureSessionMemory(sessionId);
    const curView = useChatStore.getState().workspaceViews[sessionId];
    const shouldAutoCollapse = !curView?.diff && isChangesSplitCapable;
    if (pendingChange.turn) {
      if (mem) mem.workspace.externalDiffGate = null;
      setNarrowShowList(false);
      setWorkspaceView(sessionId, {
        diff: { path: pendingChange.path, turn: pendingChange.turn, external: false, accepted: false },
        ...(shouldAutoCollapse ? { changesListCollapsed: true } : {}),
      });
      return;
    }
    const owner = findOwnerRoot(pendingChange.path, roots, sessionId);
    const matched = changes.find((c) => panelPathEq(c.path, pendingChange.path, { root: owner, sessionId }));
    if (matched?.tracked === false) {
      if (mem) mem.workspace.externalDiffGate = null;
      setWorkspaceView(sessionId, { diff: null });
      void requestFilePreviewWithFeedback(sessionId, pendingChange.path, pendingChange.line);
    } else {
      if (mem) {
        mem.workspace.externalDiffGate = matched
          ? null
          : {
              at: Date.now(),
              path: pendingChange.path,
              baselineSettledGen: changesSettledSeq,
              baselineChanges: changes,
              sawLoading: changesLoading,
            };
      }
      setNarrowShowList(false);
      setWorkspaceView(sessionId, {
        diff: {
          path: pendingChange.path,
          external: true,
          ...(pendingChange.line ? { line: pendingChange.line } : {}),
        },
        ...(shouldAutoCollapse ? { changesListCollapsed: true } : {}),
      });
    }
    onRefreshChanges();
  }, [pendingChange, changes, changesLoading, changesSettledSeq, sessionId, roots, isChangesSplitCapable, setNarrowShowList, setWorkspaceView, onRefreshChanges]);

  const prevOpenDiffExternalRef = useRef(false);
  useEffect(() => {
    // 同 commit 尚有待消费 pendingChange 时暂缓按旧 openDiff 清理，避免覆盖刚写入的单轮/新 diff。
    if (pendingChange) return;
    const wasExternal = prevOpenDiffExternalRef.current;
    prevOpenDiffExternalRef.current = Boolean(openDiff?.external && !openDiffIsTurn);
    const mem = peekSessionMemory(sessionId);
    if (openDiffIsTurn) {
      if (mem) mem.workspace.externalDiffGate = null;
      return;
    }
    if (!openDiff?.external) {
      // 仅在「外部 diff 从开变关」或切到普通 diff 时清理 gate；避免同帧 pendingChange 刚写入 gate、
      // 当前 effect 闭包仍为 openDiff=null 时把刚登记的 gate 提前抹掉。
      if ((wasExternal || openDiff) && mem) mem.workspace.externalDiffGate = null;
      return;
    }
    if (openDiffEntry) {
      if (mem) mem.workspace.externalDiffGate = null;
      return;
    }
    const gate = mem?.workspace.externalDiffGate ?? null;
    const gateMatches =
      gate !== null &&
      panelPathEq(gate.path, openDiff.path, { root: findOwnerRoot(openDiff.path, roots, sessionId), sessionId });
    if (gateMatches && changesLoading && !gate.sawLoading) {
      gate.sawLoading = true;
    }
    const settled = gateMatches
      ? changesSettledSeq !== undefined && gate.baselineSettledGen !== undefined
        ? changesSettledSeq > gate.baselineSettledGen && !changesLoading
        : !changesLoading && (gate.sawLoading || changes !== gate.baselineChanges)
      : !changesLoading;
    if (!settled) return;
    if (mem) mem.workspace.externalDiffGate = null;
    setWorkspaceView(sessionId, { diff: null });
    void requestFilePreviewWithFeedback(sessionId, openDiff.path, openDiff.line);
  }, [pendingChange, openDiff, openDiffIsTurn, openDiffEntry, changesSettledSeq, changesLoading, changes, sessionId, roots, setWorkspaceView]);

  // FileTree 应用内删改信号：命中已打开的预览/diff 时——
  //  改名/移动 → 迁移路径 + 迁移快照键（保住未保存草稿，不误判成「已删除」）；
  //  删除     → 干净预览直接关闭并清快照（VS Code「应用内删除永远关闭」）；
  //             有未保存改动则不关，借 reloadKey 把该事件带进 FilePreview，
  //             由其重读失败 → 存在性探针 → 进 orphan 态（内容保留）。
  const fsEvents = useChatStore((s) => s.fsEvents[sessionId]);
  const fsProbeNonce = wsMem?.fsProbeNonce ?? 0;
  useEffect(() => {
    if (!fsEvents?.length) return;
    const events = useChatStore.getState().consumeFsEvents(sessionId);
    for (const ev of events) {
      const st = useChatStore.getState();
      const view = st.workspaceViews[sessionId];
      const previews = st.filePreviewViews[sessionId];
      const evOpts = { root: findOwnerRoot(ev.path, roots, sessionId), sessionId };
      const plan = planFsEvent(ev, view, previews, evOpts);
      const dirtyPreviewKeys = new Set<string>();
      if (previews) {
        for (const [rawPath, snap] of Object.entries(previews)) {
          if (snap && snap.draft !== undefined && snap.draft !== snap.baseline) {
            dirtyPreviewKeys.add(panelPathKey(rawPath, { root: findOwnerRoot(rawPath, roots, sessionId), sessionId }));
          }
        }
      }
      // 同步迁移右侧面板 Tier A/B 记忆键（含未打开预览的折叠/滚动、Diff 滚动及 Search/Tree 缓存；
      // 保留 orphan 脏文件的 Tier A 预览记忆）。
      migrateRightPanelMemoryOnFsEvent(sessionId, ev, { roots, dirtyPreviewKeys });
      // 快照键按事件自身 old→new 整棵子树迁移（含未打开文件的脏草稿）；无命中时
      // store 侧不写入，零副作用。
      if (plan.moveSnapshots) {
        const { oldPath, newPath, dir } = plan.moveSnapshots;
        st.moveFilePreviewView(sessionId, oldPath, newPath, dir, evOpts);
      }
      if (plan.movedFiles.length > 0 && view) {
        const currentFiles = getOpenFiles(view);
        const nextFiles = currentFiles.map((item) => {
          const hit = plan.movedFiles.find((m) => panelPathEq(m.oldPath, item.path, evOpts));
          return hit ? { ...item, path: hit.newPath } : item;
        });
        const curActivePath = getActiveFile(view, evOpts)?.path ?? null;
        const activeHit = curActivePath
          ? plan.movedFiles.find((m) => panelPathEq(m.oldPath, curActivePath, evOpts))
          : undefined;
        const nextActivePath = activeHit?.newPath ?? plan.filePath ?? curActivePath;
        setWorkspaceView(sessionId, {
          openFiles: nextFiles,
          activeFilePath: nextActivePath,
        });
      }
      if (plan.diffPath && view?.diff && !isTurnDiffView(view.diff)) {
        setWorkspaceView(sessionId, { diff: { ...view.diff, path: plan.diffPath } });
      }
      if (plan.closeCleanFiles.length > 0) {
        for (const p of plan.closeCleanFiles) {
          const found = findFilePreviewSnap(st.filePreviewViews[sessionId], p, evOpts);
          st.setFilePreviewView(sessionId, found?.key ?? p, undefined);
        }
        const latestView = useChatStore.getState().workspaceViews[sessionId];
        setWorkspaceView(sessionId, closeFileTabs(latestView, plan.closeCleanFiles, evOpts));
      }
      // 脏文件不关：把事件带进 reloadKey，由 FilePreview 探针确认后进 orphan 态保留内容。
      if (plan.probeFile) {
        const m = ensureSessionMemory(sessionId);
        if (m) {
          m.workspace.fsProbeNonce += 1;
          notifyWorkspaceSignalChanged(sessionId);
        }
      }
      if (plan.closeDiff && !isTurnDiffView(view?.diff)) setWorkspaceView(sessionId, { diff: null });
    }
  }, [fsEvents, sessionId, roots, setWorkspaceView]);

  // 无影子基线条目（外部编辑卡直达或 Diff 打开后在途翻转为 tracked:false）：立即关闭 diff 并切到现盘文件预览。
  useEffect(() => {
    if (pendingChange || !openDiff || openDiffIsTurn || !openDiffUntracked) return;
    setWorkspaceView(sessionId, { diff: null });
    void requestFilePreviewWithFeedback(sessionId, openDiff.path, openDiff.line);
  }, [pendingChange, openDiff, openDiffIsTurn, openDiffUntracked, sessionId, setWorkspaceView]);

  // 文件被回退/接受后从清单消失 → 关掉其 diff 视图（仅清单内打开的）。
  useEffect(() => {
    // 同 commit 尚有待消费 pendingChange 时暂缓按旧 openDiff 清理，避免误关刚写入的单轮 diff。
    if (pendingChange) return;
    // 刚重挂载时清单可能还在拉取中，等首包落地再判断，避免误关恢复出来的 diff。
    if (changesLoading || openDiffIsTurn) return;
    if (openDiff && !openDiff.external && !openDiffEntry) {
      setWorkspaceView(sessionId, { diff: null });
    }
  }, [pendingChange, openDiffEntry, openDiffIsTurn, changesLoading, openDiff, sessionId, setWorkspaceView]);

  // 预览刷新信号：工具调用数（AI 流式编辑）+ 会话状态（回合边界，捕获
  // shell 改动）+ 回退 nonce（磁盘被写回）任一变化 → FilePreview 重读盘。
  const previewReloadKey = useChatStore((s) => {
    const msgs = s.ui[sessionId]?.messages ?? [];
    let n = 0;
    for (const m of msgs) if (m.kind === 'tool_call') n++;
    const st = s.sessions.find((x) => x.id === sessionId)?.status ?? '';
    return `${n}|${st}`;
  });
  // 树中只高亮 files tab 自己打开的文件；changes tab 的 diff 不污染文件树高亮。
  const activePath = tab === 'files' ? (openFile?.path ?? null) : (openDiff && !openDiffIsTurn ? openDiff.path : null);

  // 会话级精准回退：conflicts = 与其他会话改动交织、无法只撤销本会话部分的
  // 文件（主进程已跳过、未动盘），ChangesList 横幅只作说明，可关闭。
  // 异步回退写穿 rightPanelMemoryStore + workspaceSignalRev，切换对话不丢横幅。
  const revertConflicts = wsMem?.revertConflicts ?? EMPTY_STRING_ARRAY;
  const doRevert = (path: string | undefined, force = false, after?: () => void): void => {
    if (archived) return;
    void window.cyberslots
      .sessionChangesRevert(sessionId, path, force)
      .then((r) => {
        writeRevertConflictsMemory(sessionId, r.conflicts);
        onRefreshChanges();
        after?.();
      })
      .catch((err) => {
        showToast({ message: stripIpcError(err), kind: 'warn' });
        onRefreshChanges();
      });
  };

  const closeTabsImmediately = useCallback(
    (paths: readonly string[], targetSessionId = sessionId): void => {
      if (paths.length === 0 || isSessionMemoryDeleted(targetSessionId)) return;
      const st = useChatStore.getState();
      const byPath = st.filePreviewViews[targetSessionId];
      for (const p of paths) {
        const opts = { root: findOwnerRoot(p, roots, targetSessionId), sessionId: targetSessionId };
        const found = findFilePreviewSnap(byPath, p, opts);
        st.setFilePreviewView(targetSessionId, found?.key ?? p, undefined);
      }
      setWorkspaceView(
        targetSessionId,
        closeFileTabs(st.workspaceViews[targetSessionId], paths, { sessionId: targetSessionId }),
      );
    },
    [sessionId, roots, setWorkspaceView],
  );

  const requestCloseTabs = useCallback(
    (paths: string[]): void => {
      if (paths.length === 0) return;
      const dirty = collectDirtyPaths(paths, useChatStore.getState().filePreviewViews[sessionId], sessionPathOpts);
      if (dirty.length === 0) {
        closeTabsImmediately(paths);
        return;
      }
      setPendingClose({ all: paths, dirty });
    },
    [sessionId, sessionPathOpts, closeTabsImmediately],
  );

  const closeSavedTabs = useCallback((): void => {
    const byPath = useChatStore.getState().filePreviewViews[sessionId];
    const clean = openFiles
      .filter((f) => {
        const opts = { root: findOwnerRoot(f.path, roots, sessionId), sessionId };
        return !isFilePreviewSnapDirty(findFilePreviewSnap(byPath, f.path, opts)?.snap);
      })
      .map((f) => f.path);
    if (clean.length === 0) {
      showToast({ message: t('wsNoSavedTabsToClose'), kind: 'info' });
      return;
    }
    closeTabsImmediately(clean);
  }, [openFiles, sessionId, roots, closeTabsImmediately, t]);

  const saveAndClosePending = useCallback(async (): Promise<void> => {
    const req = pendingClose;
    if (!req || savingBatch) return;
    const startSessionId = sessionId;
    setSavingBatch(true);
    const keepOpen = new Set<string>();
    let firstConflictPath: string | null = null;
    try {
      for (const p of req.dirty) {
        if (isSessionMemoryDeleted(startSessionId)) return;
        const root = ownerRoot(p, roots, startSessionId);
        const readOnly = !isPathSameOrUnder(p, root, { root, sessionId: startSessionId });
        const outcome = await safeWriteDraftForClose({
          sessionId: startSessionId,
          path: p,
          root,
          readOnly,
        });
        if (isSessionMemoryDeleted(startSessionId)) return;
        if (!outcome.ok) {
          if (outcome.reason === 'session-deleted') return;
          keepOpen.add(p);
          if (outcome.reason === 'conflict') {
            if (!firstConflictPath) firstConflictPath = p;
            showToast({
              message: t('fpSaveConflictSkipped', { name: pathBaseName(p) || p }),
              kind: 'warn',
            });
          } else {
            showToast({
              message: t('fpSaveFailed', {
                name: pathBaseName(p) || p,
                msg: outcome.message ? stripIpcError(outcome.message) : outcome.reason,
              }),
              kind: 'error',
            });
          }
        } else if (outcome.stillDirty) {
          // 写盘期间又产生新编辑：保留标签，不丢失新增内容。
          keepOpen.add(p);
        }
      }
      if (isSessionMemoryDeleted(startSessionId)) return;
      const closable = req.all.filter((p) => !keepOpen.has(p));
      if (closable.length > 0) closeTabsImmediately(closable, startSessionId);
      if (firstConflictPath) {
        const latestView = useChatStore.getState().workspaceViews[startSessionId];
        setWorkspaceView(
          startSessionId,
          activateFileTab(latestView, firstConflictPath, { sessionId: startSessionId }),
        );
        // 冲突项本就激活时 FilePreview 不会重挂载：递增 fsProbeNonce 立即驱动重读盘拉出冲突横幅。
        const m = ensureSessionMemory(startSessionId);
        if (m) {
          m.workspace.fsProbeNonce += 1;
          notifyWorkspaceSignalChanged(startSessionId);
        }
      }
    } finally {
      if (mountedRef.current && lastPanelSessionRef.current === startSessionId) {
        setSavingBatch(false);
        setPendingClose(null);
      }
    }
  }, [pendingClose, savingBatch, sessionId, roots, closeTabsImmediately, setWorkspaceView, t]);

  const revealInTree = useCallback(
    (p: string): void => {
      if (mode === 'single') {
        setNarrowShowList(true);
      }
      setWorkspaceView(sessionId, { fileTreeCollapsed: false });
      setRevealRequest((prev) => ({ path: p, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [mode, sessionId, setNarrowShowList, setWorkspaceView],
  );

  const copyRelPath = useCallback(
    (p: string): void => {
      const r = findOwnerRoot(p, roots, sessionId).replace(/[\\/]+$/, '');
      const cleaned = p.replace(/[\\/]+$/, '');
      const rel =
        isPathSameOrUnder(cleaned, r, { root: r, sessionId }) && !panelPathEq(cleaned, r, { root: r, sessionId })
          ? cleaned.slice(r.length + 1)
          : p;
      void copyText(rel).then((ok) => {
        showToast(
          ok
            ? { message: t('wsCopiedRelPath', { path: rel }), kind: 'info' }
            : { message: t('wsCopyRelPathFailed'), kind: 'error' },
        );
      });
    },
    [roots, sessionId, t],
  );

  const expandList = useCallback((): void => {
    if (mode === 'single') {
      setNarrowShowList(true);
      if (tab === 'files' && workspaceView?.fileTreeCollapsed) {
        setWorkspaceView(sessionId, { fileTreeCollapsed: false });
      } else if (tab === 'changes' && workspaceView?.changesListCollapsed) {
        setWorkspaceView(sessionId, { changesListCollapsed: false });
      }
      return;
    }
    if (tab === 'files') setWorkspaceView(sessionId, { fileTreeCollapsed: false });
    else setWorkspaceView(sessionId, { changesListCollapsed: false });
  }, [mode, tab, sessionId, workspaceView?.fileTreeCollapsed, workspaceView?.changesListCollapsed, setNarrowShowList, setWorkspaceView]);

  const toggleListByShortcut = useCallback((): void => {
    if (!hasPreview) return;
    if (mode === 'single') {
      setNarrowShowList(!narrowShowList);
      return;
    }
    toggleWorkspaceListCollapsed(sessionId, tab);
  }, [hasPreview, mode, narrowShowList, setNarrowShowList, toggleWorkspaceListCollapsed, sessionId, tab]);

  // 统一接收 Ctrl/Cmd+B：窄态单栏切 narrowShowList（立即见效、不污染 listCollapsed），宽屏翻 listCollapsed。
  useEffect(() => {
    if (hidden) return;
    const onToggle = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ sessionId: string; tab: PanelTab; handled: boolean }>).detail;
      if (!detail || detail.sessionId !== sessionId || detail.tab !== tab) return;
      detail.handled = true;
      toggleListByShortcut();
    };
    window.addEventListener('cs:toggle-workspace-list', onToggle);
    return () => window.removeEventListener('cs:toggle-workspace-list', onToggle);
  }, [hidden, sessionId, tab, toggleListByShortcut]);

  const previewPaneHidden = mode === 'single' && narrowShowList;
  const listPaneHidden = (mode === 'single' && !narrowShowList) || mode === 'collapsed-list';
  const hideListPane = listPaneHidden || pendingHideList || deferredHideList;
  const previewPaneInert = tab !== 'files' || previewPaneHidden || pendingClose !== null || savingBatch;
  const diffPaneInert = tab !== 'changes' || previewPaneHidden;

  // 同步 inert 属性并在收起瞬间移出滞留焦点，避免 aria-hidden 告警与 0px 不可见按钮被 Enter/Tab 误触发。
  useEffect(() => {
    const syncInert = (el: HTMLElement | null, flag: boolean): void => {
      if (!el) return;
      (el as HTMLElement & { inert: boolean }).inert = flag;
      if (flag) {
        el.setAttribute('inert', '');
        const active = document.activeElement;
        if (active instanceof HTMLElement && el.contains(active)) active.blur();
      } else {
        el.removeAttribute('inert');
      }
    };
    syncInert(listAsideRef.current, hideListPane);
    syncInert(previewAsideRef.current, previewPaneInert);
    syncInert(diffAsideRef.current, diffPaneInert);
  }, [hideListPane, previewPaneInert, diffPaneInert, openFile, openDiff, openDiffUntracked, openDiffDeferred]);

  const cancelTreeDrag = useCallback(
    (pointerId?: number): void => {
      const d = treeDrag.current;
      if (!d || (pointerId !== undefined && d.pointerId !== pointerId)) return;
      treeDrag.current = null;
      if (mountedRef.current) setDraggingPane(false);
      if (!d.moved) return;
      if (tab === 'files') {
        treePreviewWidthRef.current = d.startW;
        setTreePreviewWidth(d.startW);
      } else {
        changesPreviewWidthRef.current = d.startW;
        setChangesPreviewWidth(d.startW);
      }
    },
    [tab],
  );

  useEffect(() => () => cancelTreeDrag(), [cancelTreeDrag]);

  const activeFileOwnerRoot = openFile ? ownerRoot(openFile.path, roots, sessionId) : '';
  const activeFileReadOnly = openFile
    ? !isPathSameOrUnder(openFile.path, activeFileOwnerRoot, { root: activeFileOwnerRoot, sessionId })
    : false;
  // 可见详情栏使用 flex-auto 吸收分栏分割条显隐（±4px）与双栏过渡期间的亚像素舍入误差，
  // 锁死右侧贴边操作按钮零水平抖动；窄态让位隐藏（width: 0）时保持 shrink-0。
  const detailPaneClass = (active: boolean): string =>
    `${active ? 'flex' : 'hidden'} min-h-0 min-w-0 ${
      previewPaneHidden ? 'shrink-0 pointer-events-none' : 'flex-auto'
    } overflow-clip sheet-in flex-col bg-bg${detailWidthTransition ? ` ${detailWidthTransition}` : ''}`;

  return (
    <>
      {/* 左侧列表栏（VS Code 左树/变更列表 + 右多标签编辑/Diff 布局）：
          无详情时占满 treeWidth；有详情时收窄到 effectiveTreeWidth；
          主动收起（collapsed-list）或窄态单栏看详情时 width: 0 + overflow-clip 保活目录展开、过滤词与滚动位置，
          内胆定宽在 expandedListWidth 使收起/展开平滑滑移而非挤压文字与图标。 */}
      <aside
        ref={listAsideRef}
        data-workspace-pane="list"
        data-pane-mode={mode}
        aria-hidden={hideListPane || undefined}
        className={`flex min-h-0 min-w-0 shrink-0 flex-col overflow-clip bg-bg${
          hideListPane ? ' pointer-events-none' : ''
        }${listWidthTransition ? ` ${listWidthTransition}` : ''}`}
        style={{ width: hideListPane ? 0 : effectiveTreeWidth }}
      >
        {/* 文件↔变更切换：FileTree 常驻挂载并以 hidden 切显隐，避免切 Tab 反复卸载重挂重拉 fs:git-status */}
        <div
          data-workspace-list-inner=""
          className={`flex h-full min-h-0 shrink-0 flex-col${
            hasPreview && mode !== 'single' ? ' border-r border-line/45' : ''
          }`}
          style={hasPreview && expandedListWidth > 0 ? { width: expandedListWidth } : undefined}
        >
          {filesEverShown && (
            <div className={tab === 'files' ? 'panel-in flex h-full min-h-0 flex-col' : 'hidden'}>
              <FileTree
                roots={roots}
                activeRoot={activeRoot ?? roots[0] ?? ''}
                activePath={activePath}
                dirtyPaths={dirtyPaths}
                revealRequest={revealRequest}
                hidden={hidden || tab !== 'files' || hideListPane}
                onOpenFile={(p) => {
                  setNarrowShowList(false);
                  const curView = useChatStore.getState().workspaceViews[sessionId];
                  setWorkspaceView(
                    sessionId,
                    openFileTab(curView, { path: p }, { root: findOwnerRoot(p, roots, sessionId), sessionId }),
                  );
                }}
                sessionId={sessionId}
                onAddTerminal={onAddTerminal}
                canCollapseList={hasPreview && mode !== 'single'}
                onCollapseList={() => toggleWorkspaceListCollapsed(sessionId, 'files')}
                showPreviewToggle={hasPreview && mode === 'single' && narrowShowList}
                onBackToPreview={() => setNarrowShowList(false)}
              />
            </div>
          )}
          {tab !== 'files' && (
            <div key={tab} className="panel-in flex h-full min-h-0 flex-col">
              <ChangesList
                changes={changes}
                loading={changesLoading}
                sessionId={sessionId}
                roots={roots}
                activePath={openDiff && !openDiffIsTurn ? openDiff.path : null}
                conflicts={revertConflicts}
                hidden={hidden || tab !== 'changes' || hideListPane}
                onRevert={(path) => doRevert(path)}
                onDismissConflicts={() => writeRevertConflictsMemory(sessionId, [])}
                onOpen={(p, accepted) => {
                  setNarrowShowList(false);
                  setWorkspaceView(sessionId, { diff: { path: p, external: false, accepted } });
                }}
                onRefresh={onRefreshChanges}
                detailOpen={hasPreview}
                panelWidth={effectiveTreeWidth}
                readOnly={archived}
                canCollapseList={hasPreview && mode !== 'single'}
                onCollapseList={() => toggleWorkspaceListCollapsed(sessionId, 'changes')}
                showPreviewToggle={hasPreview && mode === 'single' && narrowShowList}
                onBackToPreview={() => setNarrowShowList(false)}
              />
              <ChangesShipFooter sessionId={sessionId} changes={changes} archived={archived} />
            </div>
          )}
        </div>
      </aside>

      {hasPreview && mode === 'split' && (
        <div
          data-workspace-divider=""
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            treeDrag.current = {
              pointerId: e.pointerId,
              startX: e.clientX,
              startW: effectiveTreeWidth,
              moved: false,
            };
            setDraggingPane(true);
            try {
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
            } catch {
              /* jsdom 或合成事件无 pointer capture 时静默降级 */
            }
          }}
          onPointerMove={(e) => {
            const d = treeDrag.current;
            if (!d || d.pointerId !== e.pointerId) return;
            const delta = e.clientX - d.startX;
            if (!d.moved && Math.abs(delta) < 3) return;
            d.moved = true;
            // 列表在左：向右拖 → 左侧栏变宽；向左拖 → 左侧栏变窄
            const next = Math.max(paneMin, Math.min(paneMax, d.startW + delta));
            if (tab === 'files') {
              treePreviewWidthRef.current = next;
              setTreePreviewWidth(next);
            } else {
              changesPreviewWidthRef.current = next;
              setChangesPreviewWidth(next);
            }
          }}
          onPointerUp={(e) => {
            const d = treeDrag.current;
            if (!d || d.pointerId !== e.pointerId) return;
            treeDrag.current = null;
            setDraggingPane(false);
            if (!d.moved) return;
            if (tab === 'files') void useChatStore.getState().saveSettings({ treeMiniWidth: treePreviewWidthRef.current });
            else writeUiPreference('changesWidthPreview', changesPreviewWidthRef.current);
          }}
          onPointerCancel={(e) => cancelTreeDrag(e.pointerId)}
          onLostPointerCapture={(e) => cancelTreeDrag(e.pointerId)}
          onDoubleClick={() => {
            treeDrag.current = null;
            setDraggingPane(false);
            if (tab === 'files') {
              treePreviewWidthRef.current = TREE_MINI_DEF;
              setTreePreviewWidth(TREE_MINI_DEF);
              void useChatStore.getState().saveSettings({ treeMiniWidth: TREE_MINI_DEF });
            } else {
              changesPreviewWidthRef.current = CHANGES_MINI_DEF;
              setChangesPreviewWidth(CHANGES_MINI_DEF);
              writeUiPreference('changesWidthPreview', CHANGES_MINI_DEF);
            }
          }}
          className="relative w-1 shrink-0 cursor-col-resize touch-none bg-bg transition-colors duration-150 before:absolute before:inset-y-0 before:-left-0.5 before:right-0 before:content-[''] hover:bg-accent/40 active:bg-accent/60"
        />
      )}

      {/* 右侧详情面板：files tab → 多开标签栏 + FilePreview；changes tab → DiffView。
          两个视图在打开后都保持挂载，只随 tab 切换 hidden/显示，因此各自的
          编辑草稿、折叠、滚动状态都不会因为切换 files↔changes 而丢失。
          窄态让位用 width: 0 + overflow-clip，绝不用 display:none/卸载。 */}
      {openFile && (
        <aside
          ref={previewAsideRef}
          data-workspace-pane="preview"
          data-pane-mode={mode}
          aria-hidden={tab !== 'files' || previewPaneHidden || undefined}
          className={detailPaneClass(tab === 'files')}
          style={tab === 'files' ? { width: previewPaneHidden ? 0 : effectivePreviewWidth } : undefined}
        >
          <div
            className="flex h-full min-h-0 min-w-0 flex-col"
            style={mode === 'single' && treeWidth > 0 ? { width: treeWidth } : undefined}
          >
            <EditorTabBar
              sessionId={sessionId}
              tabs={openFiles}
              activePath={openFile.path}
              roots={roots}
              dirtyPaths={dirtyPaths}
              hidden={hidden || tab !== 'files' || previewPaneHidden}
              showExpandTree={mode === 'collapsed-list' || mode === 'single'}
              treeCollapsed={mode === 'collapsed-list'}
              onExpandTree={expandList}
              onSelectTab={(p) => {
                setNarrowShowList(false);
                const curView = useChatStore.getState().workspaceViews[sessionId];
                setWorkspaceView(
                  sessionId,
                  activateFileTab(curView, p, { root: findOwnerRoot(p, roots, sessionId), sessionId }),
                );
              }}
              onRequestClose={requestCloseTabs}
              onCloseSaved={closeSavedTabs}
              onRevealInTree={revealInTree}
              onCopyRelPath={copyRelPath}
            />
            <FilePreview
              key={`${sessionId}:${openFile.path}`}
              path={openFile.path}
              root={activeFileOwnerRoot}
              showRootName={roots.length > 1}
              sessionId={sessionId}
              linkSessionId={liveSourceSessionId}
              reloadKey={`${previewReloadKey}|${changesNonce}|${fsProbeNonce}`}
              initialLine={openFile.line}
              initialLineNonce={openFile.lineNonce}
              hidden={hidden || tab !== 'files' || previewPaneHidden}
              readOnly={activeFileReadOnly}
              showListToggle={false}
              hideClose
              onClose={() => closeTabsImmediately([openFile.path])}
            />
          </div>
        </aside>
      )}
      {openDiff && !openDiffUntracked && !openDiffDeferred && (() => {
        const openDiffCommitted = openDiffEntry?.gitState === 'committed';
        const openDiffAccepted = openDiffEntry ? openDiffEntry.status === 'accepted' : Boolean(openDiff.accepted);
        return (
          <aside
            ref={diffAsideRef}
            data-workspace-pane="diff"
            data-pane-mode={mode}
            aria-hidden={tab !== 'changes' || previewPaneHidden || undefined}
            className={detailPaneClass(tab === 'changes')}
            style={tab === 'changes' ? { width: previewPaneHidden ? 0 : effectivePreviewWidth } : undefined}
          >
            <div
              className="flex h-full min-h-0 min-w-0 flex-col"
              style={mode === 'single' && treeWidth > 0 ? { width: treeWidth } : undefined}
            >
              <DiffView
                sessionId={sessionId}
                path={openDiff.path}
                turnMessageId={openDiff.turn?.messageId}
                nonce={changesNonce}
                hidden={hidden || tab !== 'changes' || previewPaneHidden}
                canRevert={!openDiffIsTurn && !archived && !openDiffAccepted && !openDiffCommitted && openDiffEntry?.tracked !== false}
                gitState={openDiffIsTurn ? undefined : openDiffEntry?.gitState}
                root={findOwnerRoot(openDiff.path, roots, sessionId)}
                showRootName={roots.length > 1}
                showListToggle={mode === 'collapsed-list' || mode === 'single'}
                listCollapsed={mode === 'collapsed-list'}
                onShowList={expandList}
                onClose={() => setWorkspaceView(sessionId, { diff: null })}
                onRevert={() => doRevert(openDiff.path, false, () => setWorkspaceView(sessionId, { diff: null }))}
              />
            </div>
          </aside>
        );
      })()}

      <UnsavedTabsDialog
        open={pendingClose !== null}
        dirtyPaths={pendingClose?.dirty ?? EMPTY_STRING_ARRAY}
        saving={savingBatch}
        onCancel={() => setPendingClose(null)}
        onDiscard={() => {
          const req = pendingClose;
          setPendingClose(null);
          if (req) closeTabsImmediately(req.all);
        }}
        onSaveAndClose={() => void saveAndClosePending()}
      />
    </>
  );
}

/** 模块级缓存：同 sessionId 切换 tab / 面板重挂载时直接命中，不闪空。 */
// 变更取数 hook 已平移到 ./useChangedFiles（唯一真源）；re-export 仅作公开面
// 兜底（当前全仓消费点已直连新路径，RightDock 只导入组件本体与 PanelTab）。
export { changesCache, useChangedFiles } from './useChangedFiles';
export type { ChangedFilesResult } from './useChangedFiles';

/** zustand selector 稳定空数组。 */
const NO_WORKSPACE_COMMENTS: DiffComment[] = [];

const STATUS_BADGE: Record<SessionChangeEntry['status'], { label: string; cls: string }> = {
  modified: { label: 'M', cls: 'text-warn' },
  added: { label: 'A', cls: 'text-ok' },
  deleted: { label: 'D', cls: 'text-err' },
  accepted: { label: '✓', cls: 'text-ok' },
};

interface HeaderSegment {
  text: string;
  cls?: string;
}

interface ChangesHeaderSummary {
  segments: HeaderSegment[];
  compactText: string;
  toneClass: string;
  showCommitIcon: boolean;
}

/** 根据变更汇总生成顶栏完整分段与窄宽紧凑文案（单一真源，同时驱动显示与 Tip）。 */
function buildChangesHeaderSummary(
  summary: ReturnType<typeof summarizeChanges>,
  t: ReturnType<typeof useT>,
): ChangesHeaderSummary {
  const {
    pendingCount,
    acceptedOnlyCount,
    committedCount,
    uncommittedCount,
    ignoredCount,
    hasIgnored,
    allCommitted,
    allIgnored,
    partialCommitted,
  } = summary;

  if (allIgnored) {
    return {
      segments: [{ text: t('wsChangesAllIgnored', { n: ignoredCount }) }],
      compactText: t('wsChangesIgnoredCount', { n: ignoredCount }),
      toneClass: 'text-ink-soft',
      showCommitIcon: false,
    };
  }
  if (allCommitted) {
    return {
      segments: [
        { text: t('wsChangesAllCommitted', { n: committedCount }) },
        ...(hasIgnored ? [{ text: t('wsChangesIgnoredCount', { n: ignoredCount }), cls: 'font-normal text-ink-faint' }] : []),
      ],
      compactText: t('wsChangesCommittedCount', { n: committedCount }),
      toneClass: 'text-ok',
      showCommitIcon: true,
    };
  }
  if (partialCommitted) {
    return {
      segments: [
        { text: t('wsChangesPendingCount', { n: uncommittedCount }) },
        { text: t('wsChangesCommittedCount', { n: committedCount }), cls: 'text-ok' },
        ...(hasIgnored ? [{ text: t('wsChangesIgnoredCount', { n: ignoredCount }), cls: 'font-normal text-ink-faint' }] : []),
        ...(acceptedOnlyCount > 0 ? [{ text: t('wsAcceptedCount', { n: acceptedOnlyCount }), cls: 'text-ok' }] : []),
      ],
      compactText: t('wsChangesPendingCount', { n: uncommittedCount }),
      toneClass: '',
      showCommitIcon: false,
    };
  }
  if (pendingCount === 0) {
    return {
      segments: [
        { text: t('wsAllAccepted', { n: uncommittedCount }) },
        ...(hasIgnored ? [{ text: t('wsChangesIgnoredCount', { n: ignoredCount }), cls: 'font-normal text-ink-faint' }] : []),
      ],
      compactText: t('wsAcceptedCount', { n: uncommittedCount }),
      toneClass: '',
      showCommitIcon: false,
    };
  }
  return {
    segments: [
      { text: t('wsChangesCount', { n: uncommittedCount }) },
      ...(hasIgnored ? [{ text: t('wsChangesIgnoredCount', { n: ignoredCount }), cls: 'font-normal text-ink-faint' }] : []),
      ...(acceptedOnlyCount > 0 ? [{ text: t('wsAcceptedCount', { n: acceptedOnlyCount }), cls: 'text-ok' }] : []),
    ],
    compactText: t('wsChangesCompactCount', { n: uncommittedCount }),
    toneClass: '',
    showCommitIcon: false,
  };
}

function ChangesList({
  changes,
  loading,
  sessionId,
  roots,
  activePath = null,
  conflicts,
  onRevert,
  onDismissConflicts,
  onOpen,
  onRefresh,
  detailOpen = false,
  panelWidth = 520,
  readOnly = false,
  canCollapseList = false,
  onCollapseList,
  showPreviewToggle = false,
  onBackToPreview,
  hidden = false,
}: {
  changes: SessionChangeEntry[];
  loading: boolean;
  sessionId: string;
  /** workspace 全部根目录（行内目录前缀按归属根取相对路径）。 */
  roots: string[];
  /** 当前正在对照的变更文件路径（高亮对应列表行）。 */
  activePath?: string | null;
  /** 上次回退被跳过的文件（与其他会话改动交织，主进程未动盘）。 */
  conflicts: string[];
  /** 会话级精准回退（只撤销本会话的改动）；path 省略 = 全部。 */
  onRevert: (path?: string) => void;
  onDismissConflicts: () => void;
  onOpen: (path: string, accepted: boolean) => void;
  onRefresh: () => void;
  /** diff 明细已打开：列表收窄，隐藏行尾接受/回退与头部批量接受/回退以省宽度。 */
  detailOpen?: boolean;
  /** 当前变更列表可用宽度（px），用于决定顶栏摘要与批量按钮是否切入紧凑模式。 */
  panelWidth?: number;
  /** 已归档会话：保留查看与接受，隐藏一切回退/撤销回退操作。 */
  readOnly?: boolean;
  /** 宽屏分栏有 diff 打开时，提供主动收起变更列表的入口。 */
  canCollapseList?: boolean;
  onCollapseList?: () => void;
  /** 窄态单栏显示变更列表时，提供一键返回原 diff 的入口。 */
  showPreviewToggle?: boolean;
  onBackToPreview?: () => void;
  hidden?: boolean;
}): JSX.Element {
  const t = useT();
  // 全部回退是不可逆写盘，用两次点击确认（3s 自动撤销，纯瞬态不入记忆）。
  const [confirmAll, setConfirmAll] = useState(false);
  // 撤销回退是整文件覆盖式恢复（回退后的新编辑会被顶替），同样两次点击确认（纯瞬态）。
  const [confirmUndo, setConfirmUndo] = useState(false);
  const lastChangesSessionRef = useRef(sessionId);
  if (lastChangesSessionRef.current !== sessionId) {
    lastChangesSessionRef.current = sessionId;
    if (confirmAll) setConfirmAll(false);
    if (confirmUndo) setConfirmUndo(false);
  }
  const wsSignalRev = useRightPanelMemoryStore((s) => s.workspaceSignalRev[sessionId] ?? 0);
  void wsSignalRev;
  const listMem = peekSessionMemory(sessionId)?.workspace.changesList;
  const committedOpen = listMem?.committedOpen ?? true;
  const ignoredOpen = listMem?.ignoredOpen ?? false;
  const safetyDismissedTs = listMem?.safetyDismissedTs ?? 0;

  const setCommittedOpen = (updater: boolean | ((prev: boolean) => boolean)): void => {
    const mem = ensureSessionMemory(sessionId);
    if (!mem) return;
    mem.workspace.changesList.committedOpen =
      typeof updater === 'function' ? updater(mem.workspace.changesList.committedOpen) : updater;
    notifyWorkspaceSignalChanged(sessionId);
  };
  const setIgnoredOpen = (updater: boolean | ((prev: boolean) => boolean)): void => {
    const mem = ensureSessionMemory(sessionId);
    if (!mem) return;
    mem.workspace.changesList.ignoredOpen =
      typeof updater === 'function' ? updater(mem.workspace.changesList.ignoredOpen) : updater;
    notifyWorkspaceSignalChanged(sessionId);
  };
  const setSafetyDismissedTs = (ts: number): void => {
    const mem = ensureSessionMemory(sessionId);
    if (!mem) return;
    mem.workspace.changesList.safetyDismissedTs = ts;
    notifyWorkspaceSignalChanged(sessionId);
  };

  // 批注只做计数徽标（行内批注在 DiffView 内查看/编辑）。
  const diffComments = useChatStore((s) => s.diffComments[sessionId] ?? NO_WORKSPACE_COMMENTS);
  // 撤销回退：上次回退的反悔快照（主进程台账）。清单每次重取后顺带重查——
  // 回退/撤销后清单变化即驱动这里刷新，横幅自动出现/消失。
  const [revertSafety, setRevertSafety] = useState<{ files: string[]; ts: number } | null>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const listScroll = useScrollPositionRestore({
    enabled: !hidden && !loading && changes.length > 0,
    restoreKey: sessionId,
    scrollRef: listScrollRef,
    savedPosition: listMem ? { top: listMem.scrollTop } : null,
    defaultPosition: { top: 0 },
    onSave: (pos) => {
      const mem = ensureSessionMemory(sessionId);
      if (mem) mem.workspace.changesList.scrollTop = pos.top;
    },
  });
  useEffect(() => {
    let alive = true;
    void window.cyberslots
      .sessionChangesRevertSafety(sessionId)
      .then((v) => {
        if (alive) setRevertSafety(v);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [sessionId, changes]);
  useEffect(() => {
    if (!confirmAll && !confirmUndo) return;
    const timer = setTimeout(() => {
      setConfirmAll(false);
      setConfirmUndo(false);
    }, 3000);
    return () => clearTimeout(timer);
  }, [confirmAll, confirmUndo]);
  const undoRevert = (): void => {
    if (readOnly) return;
    if (!confirmUndo) {
      setConfirmUndo(true);
      return;
    }
    setConfirmUndo(false);
    void window.cyberslots.sessionChangesUndoRevert(sessionId).then(onRefresh);
  };

  if (changes.length === 0) {
    if (loading) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 py-8 text-ink-faint">
          <BrandHero size={48} />
          <span className="text-ui">{t('wsLoadingChanges')}</span>
        </div>
      );
    }
    return <div className="min-h-0 flex-1 px-3 py-8 text-center text-ui text-ink-faint">{t('wsNoChanges')}</div>;
  }
  const summary = summarizeChanges(changes);
  const {
    pendingCount,
    committedCount,
    uncommittedCount,
    ignoredCount,
    hasIgnored,
    allCommitted,
    allIgnored,
    partialCommitted,
    hasActiveTracked,
  } = summary;
  // 统计列宽：合计 + 全部 tracked 行一起取最长「+N」「−N」（与 ChangesBar 同口径；
  // tracked:false 行无统计，不参与）。
  const statCh = changeStatCh([
    ...changes.filter((c) => c.tracked !== false),
    { adds: summary.activeAdds, dels: summary.activeDels },
  ]);
  const accept = (path?: string): void =>
    void window.cyberslots
      .sessionChangesAccept(sessionId, path)
      .then(onRefresh)
      .catch((err) => {
        showToast({ message: stripIpcError(err), kind: 'warn' });
        onRefresh();
      });

  const acceptAllTip =
    partialCommitted && hasIgnored
      ? t('wsAcceptUncommittedSkipAllTitle', { n: pendingCount })
      : partialCommitted
        ? t('wsAcceptUncommittedTitle', { n: pendingCount })
        : hasIgnored
          ? t('wsAcceptSkipIgnoredTitle', { n: pendingCount })
          : t('wsAcceptAllTitle');
  const revertAllTip =
    partialCommitted && hasIgnored
      ? t('wsRevertUncommittedSkipAllTitle', { n: pendingCount })
      : partialCommitted
        ? t('wsRevertUncommittedTitle', { n: pendingCount })
        : hasIgnored
          ? t('wsRevertSkipIgnoredTitle', { n: pendingCount })
          : t('wsRevertAllTitle');

  const renderRow = (c: SessionChangeEntry, mode: 'uncommitted' | 'committed' | 'ignored'): JSX.Element => {
    const committedRow = mode === 'committed';
    const ignoredRow = mode === 'ignored';
    const mutedRow = committedRow || ignoredRow;
    // 影子 git 不可见（嵌套 git 仓库/会话目录之外/基线前已忽略 E2 文件）：无行数统计与影子回退。
    const untracked = c.tracked === false;
    const tips = committedRow
      ? [c.path, t('wsCommittedTip'), ...changeEntryTips(c, t)]
      : untracked && ignoredRow
        ? [c.path, t('wsIgnoredPreviewTip')]
        : [c.path, ...changeEntryTips(c, t)];
    const activeRow =
      activePath !== null &&
      panelPathEq(c.path, activePath, { root: findOwnerRoot(c.path, roots, sessionId), sessionId });
    return (
      <div
        key={c.path}
        data-change-active={activeRow ? 'true' : undefined}
        className={`group flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-[12.5px] ${
          activeRow ? 'bg-bg-active font-medium' : 'hover:bg-bg-hover'
        } ${mutedRow ? 'opacity-75 transition-opacity hover:opacity-100' : ''}`}
      >
        {untracked ? (
          // 无影子基线文件（方案 1A .gitignore E2 文件 / git add -f 强跟文件 / 嵌套仓等）：
          // 无伪行数与影子 diff，与移动端同构点击直接打开文件预览看现盘内容。
          <Tip
            content={
              ignoredRow
                ? tips.join(' · ')
                : [...tips, t('wsUntrackedFileTitle')].join(' · ')
            }
          >
            <button
              onClick={() => void requestFilePreviewWithFeedback(sessionId, c.path)}
              className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left"
            >
              {committedRow ? (
                <span className="flex w-3 shrink-0 self-center items-center justify-center text-ok">
                  <GitCommitHorizontal size={12} />
                </span>
              ) : ignoredRow ? (
                <span className="w-3 shrink-0 self-center text-center font-mono text-[10px] text-ink-faint">·</span>
              ) : (
                <span className={`w-3 shrink-0 self-center text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>
                  {STATUS_BADGE[c.status].label}
                </span>
              )}
              <span className="min-w-0 flex-1 overflow-hidden">
                <FileLabel path={c.path} name={c.name} root={ownerRoot(c.path, roots)} faint showRootName={roots.length > 1} tip={false} />
              </span>
              <ChangeEntryChips entry={c} hideIgnoredChip={ignoredRow} />
              {!mutedRow && c.status === 'accepted' && (
                <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
              )}
              {!ignoredRow && (
                <span className="shrink-0 self-center text-ink-faint">
                  <Info size={12} />
                </span>
              )}
            </button>
          </Tip>
        ) : (
          <Tip content={tips.join(' · ')}>
            <button
              onClick={() => onOpen(c.path, c.status === 'accepted')}
              className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left"
            >
              {committedRow ? (
                <span className="flex w-3 shrink-0 self-center items-center justify-center text-ok">
                  <GitCommitHorizontal size={12} />
                </span>
              ) : ignoredRow ? (
                <span className="w-3 shrink-0 self-center text-center font-mono text-[10px] text-ink-faint">
                  {STATUS_BADGE[c.status].label}
                </span>
              ) : (
                <span className={`w-3 shrink-0 self-center text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>
                  {STATUS_BADGE[c.status].label}
                </span>
              )}
              <span className="min-w-0 flex-1 overflow-hidden">
                <FileLabel path={c.path} name={c.name} root={ownerRoot(c.path, roots)} faint={mutedRow} showRootName={roots.length > 1} tip={false} />
              </span>
              <ChangeEntryChips entry={c} hideIgnoredChip={ignoredRow} />
              {diffComments.some((cm) => cm.path === c.path) && (
                <Tip content={t('diffCommentCount', { n: diffComments.filter((cm) => cm.path === c.path).length })}>
                  <span className="shrink-0 self-center rounded bg-accent/10 px-1 text-[10px] text-accent">
                    💬{diffComments.filter((cm) => cm.path === c.path).length}
                  </span>
                </Tip>
              )}
              {!mutedRow && c.status === 'accepted' && (
                <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
              )}
              {c.sessions > 1 && (
                <Tip content={t('wsMultiSessionTitle', { n: c.sessions })}>
                  <span className="shrink-0 self-center rounded bg-warn/15 px-1 text-[10px] text-warn">
                    {t('wsSessionsBadge', { n: c.sessions })}
                  </span>
                </Tip>
              )}
              <DiffStat adds={c.adds} dels={c.dels} ch={statCh} />
            </button>
          </Tip>
        )}
        {!detailOpen && !committedRow && (ignoredRow ? (
          !readOnly && !untracked && (
            <Tip content={c.sessions > 1 ? t('wsRevertFileMultiTitle') : t('wsRevertFileTitle')}>
              <button
                onClick={() => onRevert(c.path)}
                className="shrink-0 self-center rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-err group-hover:opacity-100"
              >
                <RotateCcw size={13} />
              </button>
            </Tip>
          )
        ) : c.status === 'accepted' ? (
          <Tip content={t('wsAcceptedFile')}>
            <span className="shrink-0 self-center text-ok">
              <Check size={13} />
            </span>
          </Tip>
        ) : (
          <>
            <Tip content={t('wsAcceptFile')}>
              <button
                onClick={() => accept(c.path)}
                className="shrink-0 self-center rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ok group-hover:opacity-100"
              >
                <Check size={13} />
              </button>
            </Tip>
            {!readOnly && !untracked && (
              <Tip content={c.sessions > 1 ? t('wsRevertFileMultiTitle') : t('wsRevertFileTitle')}>
                <button
                  onClick={() => onRevert(c.path)}
                  className="shrink-0 self-center rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-err group-hover:opacity-100"
                >
                  <RotateCcw size={13} />
                </button>
              </Tip>
            )}
          </>
        ))}
      </div>
    );
  };

  const compactHeader = detailOpen || panelWidth < CHANGES_HEADER_COMPACT_W;
  const compactActions = !detailOpen && panelWidth < CHANGES_HEADER_COMPACT_W;
  const headerSummary = buildChangesHeaderSummary(summary, t);
  const fullSummaryText = headerSummary.segments.map((s) => s.text).join(' · ');
  const summaryCondensed = compactHeader && headerSummary.compactText !== fullSummaryText;
  const summaryLabel = (
    <Tip content={fullSummaryText} onlyOverflow={!summaryCondensed}>
      <span
        data-changes-summary=""
        className={`min-w-0 truncate font-medium ${headerSummary.showCommitIcon ? '' : headerSummary.toneClass}`}
      >
        {compactHeader
          ? headerSummary.compactText
          : headerSummary.segments.map((seg, i) => (
              <span key={i} className={i === 0 ? undefined : `ml-1.5 ${seg.cls ?? ''}`}>
                {i === 0 ? seg.text : `· ${seg.text}`}
              </span>
            ))}
      </span>
    </Tip>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        data-changes-header=""
        className="flex min-h-[39px] min-w-0 shrink-0 items-center gap-2 overflow-clip border-b border-line/45 px-3 py-2 text-ui"
      >
        {canCollapseList && onCollapseList && (
          <Tip content={formatShortcutText(t('wsCollapseChangesList'))}>
            <button
              type="button"
              data-action="collapse-list"
              aria-label={formatShortcutText(t('wsCollapseChangesList'))}
              onClick={onCollapseList}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <PanelLeftClose size={14} />
            </button>
          </Tip>
        )}
        {showPreviewToggle && onBackToPreview && (
          <Tip content={t('wsBackToDiff')}>
            <button
              type="button"
              aria-label={t('wsBackToDiff')}
              onClick={onBackToPreview}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <PanelLeftClose size={14} />
            </button>
          </Tip>
        )}
        {headerSummary.showCommitIcon ? (
          <span className={`flex min-w-0 items-center gap-1.5 font-medium ${headerSummary.toneClass}`}>
            <GitCommitHorizontal size={13} className="shrink-0" />
            {summaryLabel}
          </span>
        ) : (
          summaryLabel
        )}
        {hasActiveTracked && (
          <span className={`shrink-0 ${allCommitted || allIgnored ? 'opacity-60' : ''}`}>
            <DiffStat adds={summary.activeAdds} dels={summary.activeDels} ch={statCh} />
          </span>
        )}
        {pendingCount > 0 && !detailOpen && (
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Tip content={acceptAllTip}>
              <button
                type="button"
                aria-label={t('wsAcceptAll')}
                onClick={() => accept()}
                className={
                  compactActions
                    ? 'flex h-[22px] w-[22px] items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ok'
                    : 'whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover'
                }
              >
                {compactActions ? <Check size={13} /> : t('wsAcceptAll')}
              </button>
            </Tip>
            {!readOnly && (
              <Tip content={confirmAll ? t('wsConfirmRevertAll') : revertAllTip}>
                <button
                  type="button"
                  aria-label={confirmAll ? t('wsConfirmRevertAll') : t('wsRevertAll')}
                  onClick={() => {
                    if (confirmAll) {
                      setConfirmAll(false);
                      onRevert();
                    } else {
                      setConfirmAll(true);
                    }
                  }}
                  className={
                    compactActions
                      ? `flex h-[22px] w-[22px] items-center justify-center rounded-md transition ${
                          confirmAll ? 'bg-err/15 text-err' : 'text-ink-soft hover:bg-bg-hover hover:text-err'
                        }`
                      : `whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] transition ${
                          confirmAll ? 'bg-err/10 font-medium text-err' : 'text-ink-soft hover:bg-bg-hover'
                        }`
                  }
                >
                  {compactActions
                    ? confirmAll
                      ? <Check size={13} />
                      : <RotateCcw size={13} />
                    : confirmAll
                      ? t('wsConfirmRevertAll')
                      : t('wsRevertAll')}
                </button>
              </Tip>
            )}
          </div>
        )}
      </div>
      {conflicts.length > 0 && (
        <div className="flex shrink-0 items-baseline gap-2 border-b border-line/45 bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
          <Tip content={conflicts.join('\n')}>
            <span className="min-w-0 flex-1">
              {t('wsRevertConflicts', { n: conflicts.length })}
            </span>
          </Tip>
          <button onClick={onDismissConflicts} className="shrink-0 self-center rounded-md px-2 py-0.5 text-ink-soft transition hover:bg-bg-hover">
            {t('wsRevertConflictsDismiss')}
          </button>
        </div>
      )}
      {/* 撤销回退横幅：纵向叠放不占头部操作组宽度——diff 明细展开、清单被压缩
          时依然可用（头部批量按钮此时是隐藏的）。 */}
      {!readOnly && revertSafety && safetyDismissedTs !== revertSafety.ts && (
        <div className="flex shrink-0 items-baseline gap-2 border-b border-line/45 bg-accent/10 px-3 py-2 text-[11.5px] text-ink-soft">
          <Tip content={revertSafety.files.join('\n')}>
            <span className="min-w-0 flex-1">{t('wsUndoRevertHint', { n: revertSafety.files.length })}</span>
          </Tip>
          <button
            onClick={undoRevert}
            className={`shrink-0 self-center rounded-md px-2 py-0.5 transition ${
              confirmUndo ? 'bg-accent/15 font-medium text-accent' : 'text-ink-soft hover:bg-bg-hover'
            }`}
          >
            {confirmUndo ? t('wsUndoRevertConfirm') : t('wsUndoRevert')}
          </button>
          <button
            onClick={() => setSafetyDismissedTs(revertSafety.ts)}
            aria-label={t('wsUndoRevertDismiss')}
            className="shrink-0 self-center rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={12} />
          </button>
        </div>
      )}
      <div
        ref={listScrollRef}
        onScroll={(e) => listScroll.onScroll(e.currentTarget)}
        className="min-h-0 flex-1 overflow-y-auto py-1"
      >
        {allIgnored ? (
          summary.ignored.map((c) => renderRow(c, 'ignored'))
        ) : (
          <>
            {partialCommitted ? (
              <>
                <div className="px-3 pb-1 pt-1 text-[11px] font-medium text-ink-faint">
                  {t('wsChangesPendingSection', { n: uncommittedCount })}
                </div>
                {summary.uncommitted.map((c) => renderRow(c, 'uncommitted'))}
                <button
                  type="button"
                  onClick={() => setCommittedOpen((v) => !v)}
                  aria-expanded={committedOpen}
                  className="mt-1.5 flex w-full items-center gap-1 px-3 py-1 text-left text-[11px] font-medium text-ok/85 transition hover:text-ok"
                >
                  <ChevronRight size={11} className={`shrink-0 transition-transform ${committedOpen ? 'rotate-90' : ''}`} />
                  <span>{t('wsChangesCommittedSection', { n: committedCount })}</span>
                </button>
                {committedOpen && summary.committed.map((c) => renderRow(c, 'committed'))}
              </>
            ) : allCommitted ? (
              summary.committed.map((c) => renderRow(c, 'committed'))
            ) : (
              summary.uncommitted.map((c) => renderRow(c, 'uncommitted'))
            )}
            {hasIgnored && (
              <>
                <button
                  type="button"
                  onClick={() => setIgnoredOpen((v) => !v)}
                  aria-expanded={ignoredOpen}
                  className="mt-1.5 flex w-full items-center gap-1 px-3 py-1 text-left text-[11px] font-medium text-ink-faint transition hover:text-ink-soft"
                >
                  <ChevronRight size={11} className={`shrink-0 transition-transform ${ignoredOpen ? 'rotate-90' : ''}`} />
                  <span>{t('wsChangesIgnoredSection', { n: ignoredCount })}</span>
                </button>
                {ignoredOpen && summary.ignored.map((c) => renderRow(c, 'ignored'))}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
