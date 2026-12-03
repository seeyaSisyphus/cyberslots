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

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronRight, GitCommitHorizontal, Info, RotateCcw, X } from 'lucide-react';

import type { DiffComment } from '@shared/types';
import type { SessionChangeEntry } from '@shared/ipc';
import { summarizeChanges } from '@shared/changesVisibility';
import { stripIpcError } from '@shared/ipcError';
import { isPathInsideAnyRoot } from '@shared/localLinks';
import { pathKeyEq, useChatStore } from '../../store/chatStore';
import { requestFilePreviewWithFeedback } from '../../linkActions';
import { showToast } from '../../store/toastStore';
import { planFsEvent } from './fsEventPlan';
import { useT } from '../../i18n';
import FileTree, { ownerRoot } from './FileTree';
import FilePreview from './FilePreview';
import DiffView from './DiffView';
import { BrandHero } from '../brand';
import {
  CHANGES_MINI_MAX,
  CHANGES_MINI_MIN,
  CHANGES_MINI_DEF,
  TREE_MINI_DEF,
  TREE_MINI_MAX,
  TREE_MINI_MIN,
  derivePaneLayout,
} from './panelPaneWidths';
import { FileLabel } from '../changedFilePath';
import { ChangeEntryChips, changeEntryTips } from '../ChangesBar';
import { Tip } from '../Tip';
import { changeStatCh, DiffStat } from '../changeStats';

const clampPane = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));

const CHANGES_MINI_LS_KEY = 'cs.changesWidthPreview';
/** 变更列表头切换到紧凑摘要与图标化批量按钮的宽度阈值（px）。 */
const CHANGES_HEADER_COMPACT_W = 400;


const readChangesMiniWidth = (): number => {
  const v = parseInt(localStorage.getItem(CHANGES_MINI_LS_KEY) ?? '', 10);
  return isNaN(v) ? CHANGES_MINI_DEF : clampPane(v, CHANGES_MINI_MIN, CHANGES_MINI_MAX);
};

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

export default function WorkspacePanel({ sessionId, roots, activeRoot, tab, treeWidth, hidden = false, changes, changesLoading, changesNonce, changesSettledSeq, onRefreshChanges, onAddTerminal }: Props): JSX.Element {
  // 文件预览 / 变更 diff 的打开状态提升到 chatStore（按会话隔离）：
  // 切到其他 tab、折叠 dock、切到其他对话再回来时，视图与明细原样恢复。
  const workspaceView = useChatStore((s) => s.workspaceViews[sessionId]);
  const setWorkspaceView = useChatStore((s) => s.setWorkspaceView);
  // 已归档会话只读：变更面板仍可查看 diff，但不允许回退文件或撤销回退。
  const archived = useChatStore((s) => !!s.sessions.find((m) => m.id === sessionId)?.archived);
  const openFile = workspaceView?.file ?? null;
  const liveSourceSessionId = useChatStore((s) =>
    openFile?.sourceSessionId && s.sessions.some((m) => m.id === openFile.sourceSessionId)
      ? openFile.sourceSessionId
      : undefined,
  );
  // external = 编辑工具卡点击打开的 diff：文件可能尚未进变更清单（拉取延迟），
  // 不参与「从清单消失即自动关闭」——其关闭走 DiffView 自身的回退/关闭按钮。
  const openDiff = workspaceView?.diff ?? null;

  // 预览打开时文件树收窄宽度 = settings.treeMiniWidth（设置页与中间把手同一真值源）；
  // 变更清单收窄宽度仍走 localStorage（cs.changesWidthPreview）。
  const [treePreviewWidth, setTreePreviewWidth] = useState<number>(() => {
    const v = useChatStore.getState().settings?.treeMiniWidth;
    return clampPane(v ?? TREE_MINI_DEF, TREE_MINI_MIN, TREE_MINI_MAX);
  });
  const [changesPreviewWidth, setChangesPreviewWidth] = useState<number>(readChangesMiniWidth);
  const treePreviewWidthRef = useRef(treePreviewWidth);
  treePreviewWidthRef.current = treePreviewWidth;
  const changesPreviewWidthRef = useRef(changesPreviewWidth);
  changesPreviewWidthRef.current = changesPreviewWidth;
  // 拖拽状态：中间把手控制当前 tab 的左侧栏宽。
  const treeDrag = useRef<{ startX: number; startW: number } | null>(null);

  // 设置页改 treeMiniWidth → 收窄宽度实时跟随（拖拽写穿后回流同值即 no-op）。
  const settingsTreeMiniWidth = useChatStore((s) => s.settings?.treeMiniWidth);
  useEffect(() => {
    if (settingsTreeMiniWidth !== undefined) setTreePreviewWidth(clampPane(settingsTreeMiniWidth, TREE_MINI_MIN, TREE_MINI_MAX));
  }, [settingsTreeMiniWidth]);

  // 外部编辑卡打开门禁（用 ref 与 Zustand 同步写入保持同拍，避免 useSyncExternalStore sync-lane 抢跑于 useState）：
  // 当点击时清单未命中对应条目（即使 changesLoading === false），必须等待本次触发的刷新就绪后再裁决，
  // 期间绝不挂载 DiffView（杜绝短暂 sessionChangesDiff 伪全文 diff）。
  const externalDiffGateRef = useRef<{
    sessionId: string;
    path: string;
    baselineSettledSeq: number | undefined;
    baselineChanges: SessionChangeEntry[];
    sawLoading: boolean;
  } | null>(null);

  // files / changes 各自只显示自己的详情视图；状态分别保留，切回时恢复。
  // 无影子基线条目（tracked === false）或未命中的外部/首载 diff 在任何入口与在途刷新下都绝不挂载 DiffView。
  const openDiffEntry = openDiff ? changes.find((c) => pathKeyEq(c.path, openDiff.path)) : undefined;
  const openDiffUntracked = openDiffEntry?.tracked === false;
  const openDiffDeferred = Boolean(openDiff && !openDiffEntry && (openDiff.external || changesLoading));
  const filePreview = tab === 'files' ? openFile : null;
  const activeDiff = tab === 'changes' && !openDiffUntracked && !openDiffDeferred ? openDiff : null;
  const hasPreview = !!(filePreview || activeDiff);

  const paneMin = tab === 'files' ? TREE_MINI_MIN : CHANGES_MINI_MIN;
  const paneMax = tab === 'files' ? TREE_MINI_MAX : CHANGES_MINI_MAX;
  const panePreviewWidth = tab === 'files' ? treePreviewWidth : changesPreviewWidth;

  // 窄态单栏仅在当前 WorkspacePanel 内生效，绝不写回 settings / rightDockLayoutStore。
  // 列表页与详情页始终挂载，用 width: 0 + overflow-clip 保活目录、搜索词、滚动位置与草稿。
  const [narrowShowList, setNarrowShowList] = useState(false);
  const paneLayout = derivePaneLayout({
    tab,
    panelWidth: treeWidth,
    hasPreview,
    preferPaneWidth: panePreviewWidth,
    showListInSingle: narrowShowList,
  });
  const mode = paneLayout.mode;
  const effectiveTreeWidth = paneLayout.listWidth;
  const effectivePreviewWidth = paneLayout.previewWidth;

  // 双栏或无详情时列表必须可见；恢复到宽屏/关闭详情后自动回到详情优先态。
  useEffect(() => {
    if (!hasPreview || mode === 'split') setNarrowShowList(false);
  }, [hasPreview, mode]);

  // AI 正文文件 chip 点击信号：打开该文件预览并消费清除（ChatView 只负责
  // 开 files tab 不清除 — 保证点击时 dock 未挂载也能在挂载后落地）。
  const pendingPreview = useChatStore((s) => s.pendingFilePreview[sessionId]);
  useEffect(() => {
    if (!pendingPreview) return;
    setWorkspaceView(sessionId, {
      file: {
        path: pendingPreview.path,
        ...(pendingPreview.line ? { line: pendingPreview.line, lineNonce: pendingPreview.nonce } : {}),
        ...(pendingPreview.sourceSessionId ? { sourceSessionId: pendingPreview.sourceSessionId } : {}),
      },
    });
    useChatStore.setState((s) => ({ pendingFilePreview: { ...s.pendingFilePreview, [sessionId]: undefined } }));
  }, [pendingPreview, sessionId, setWorkspaceView]);

  // 编辑工具卡点击信号：打开该文件的变更 diff 并消费清除（同上，ChatView
  // 只开 changes tab）；若当前清单已确认其无影子基线（tracked:false），直达文件预览绝不打开伪 diff；
  // 若当前清单尚未命中，登记独立刷新代次门禁并延迟挂载 DiffView，直到刷新就绪后再裁决。
  const pendingChange = useChatStore((s) => s.pendingChangePreview[sessionId]);
  useEffect(() => {
    if (!pendingChange) return;
    useChatStore.setState((s) => ({ pendingChangePreview: { ...s.pendingChangePreview, [sessionId]: undefined } }));
    const matched = changes.find((c) => pathKeyEq(c.path, pendingChange.path));
    if (matched?.tracked === false) {
      externalDiffGateRef.current = null;
      setWorkspaceView(sessionId, { diff: null });
      void requestFilePreviewWithFeedback(sessionId, pendingChange.path, pendingChange.line);
    } else {
      externalDiffGateRef.current = matched
        ? null
        : {
            sessionId,
            path: pendingChange.path,
            baselineSettledSeq: changesSettledSeq,
            baselineChanges: changes,
            sawLoading: changesLoading,
          };
      setWorkspaceView(sessionId, {
        diff: {
          path: pendingChange.path,
          external: true,
          ...(pendingChange.line ? { line: pendingChange.line } : {}),
        },
      });
    }
    onRefreshChanges();
  }, [pendingChange, changes, changesLoading, changesSettledSeq, sessionId, setWorkspaceView, onRefreshChanges]);

  const prevOpenDiffExternalRef = useRef(false);
  useEffect(() => {
    const wasExternal = prevOpenDiffExternalRef.current;
    prevOpenDiffExternalRef.current = Boolean(openDiff?.external);
    if (!openDiff?.external) {
      // 仅在「外部 diff 从开变关」或切到普通 diff 时清理 gate；避免同帧 pendingChange 刚写入 gate、
      // 当前 effect 闭包仍为 openDiff=null 时把刚登记的 gate 提前抹掉。
      if (wasExternal || openDiff) externalDiffGateRef.current = null;
      return;
    }
    if (openDiffEntry) {
      externalDiffGateRef.current = null;
      return;
    }
    const gate = externalDiffGateRef.current;
    const gateMatches =
      gate !== null &&
      gate.sessionId === sessionId &&
      pathKeyEq(gate.path, openDiff.path);
    if (gateMatches && changesLoading && !gate.sawLoading) {
      gate.sawLoading = true;
    }
    const settled = gateMatches
      ? changesSettledSeq !== undefined && gate.baselineSettledSeq !== undefined
        ? changesSettledSeq > gate.baselineSettledSeq && !changesLoading
        : !changesLoading && (gate.sawLoading || changes !== gate.baselineChanges)
      : !changesLoading;
    if (!settled) return;
    externalDiffGateRef.current = null;
    setWorkspaceView(sessionId, { diff: null });
    void requestFilePreviewWithFeedback(sessionId, openDiff.path, openDiff.line);
  }, [openDiff, openDiffEntry, changesSettledSeq, changesLoading, changes, sessionId, setWorkspaceView]);

  // FileTree 应用内删改信号：命中已打开的预览/diff 时——
  //  改名/移动 → 迁移路径 + 迁移快照键（保住未保存草稿，不误判成「已删除」）；
  //  删除     → 干净预览直接关闭并清快照（VS Code「应用内删除永远关闭」）；
  //             有未保存改动则不关，借 reloadKey 把该事件带进 FilePreview，
  //             由其重读失败 → 存在性探针 → 进 orphan 态（内容保留）。
  const fsEvents = useChatStore((s) => s.fsEvents[sessionId]);
  const [fsProbeNonce, setFsProbeNonce] = useState(0);
  useEffect(() => {
    if (!fsEvents?.length) return;
    const events = useChatStore.getState().consumeFsEvents(sessionId);
    for (const ev of events) {
      const st = useChatStore.getState();
      const view = st.workspaceViews[sessionId];
      const plan = planFsEvent(ev, view, st.filePreviewViews[sessionId]);
      // 快照键按事件自身 old→new 整棵子树迁移（含未打开文件的脏草稿）；无命中时
      // store 侧不写入，零副作用。
      if (plan.moveSnapshots) {
        const { oldPath, newPath, dir } = plan.moveSnapshots;
        st.moveFilePreviewView(sessionId, oldPath, newPath, dir);
      }
      // 展开原对象（保留 line 等字段）：setWorkspaceView 是浅合并，只传 {path} 会丢行号。
      if (plan.filePath && view?.file) setWorkspaceView(sessionId, { file: { ...view.file, path: plan.filePath } });
      if (plan.diffPath && view?.diff) setWorkspaceView(sessionId, { diff: { ...view.diff, path: plan.diffPath } });
      if (plan.closeCleanFile) {
        st.setFilePreviewView(sessionId, plan.closeCleanFile, undefined);
        setWorkspaceView(sessionId, { file: null });
      }
      // 脏文件不关：把事件带进 reloadKey，由 FilePreview 探针确认后进 orphan 态保留内容。
      if (plan.probeFile) setFsProbeNonce((n) => n + 1);
      if (plan.closeDiff) setWorkspaceView(sessionId, { diff: null });
    }
  }, [fsEvents, sessionId, setWorkspaceView]);

  // 无影子基线条目（外部编辑卡直达或 Diff 打开后在途翻转为 tracked:false）：立即关闭 diff 并切到现盘文件预览。
  useEffect(() => {
    if (!openDiff || !openDiffUntracked) return;
    setWorkspaceView(sessionId, { diff: null });
    void requestFilePreviewWithFeedback(sessionId, openDiff.path, openDiff.line);
  }, [openDiff, openDiffUntracked, sessionId, setWorkspaceView]);

  // 文件被回退/接受后从清单消失 → 关掉其 diff 视图（仅清单内打开的）。
  useEffect(() => {
    // 刚重挂载时清单可能还在拉取中，等首包落地再判断，避免误关恢复出来的 diff。
    if (changesLoading) return;
    if (openDiff && !openDiff.external && !openDiffEntry) {
      setWorkspaceView(sessionId, { diff: null });
    }
  }, [openDiffEntry, changesLoading, openDiff, sessionId, setWorkspaceView]);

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
  const activePath = tab === 'files' ? (openFile?.path ?? null) : (openDiff?.path ?? null);

  // 会话级精准回退：conflicts = 与其他会话改动交织、无法只撤销本会话部分的
  // 文件（主进程已跳过、未动盘），ChangesList 横幅只作说明，可关闭。
  const [revertConflicts, setRevertConflicts] = useState<string[]>([]);
  const doRevert = (path: string | undefined, force = false, after?: () => void): void => {
    if (archived) return;
    void window.cyberslots
      .sessionChangesRevert(sessionId, path, force)
      .then((r) => {
        setRevertConflicts(r.conflicts);
        onRefreshChanges();
        after?.();
      })
      .catch((err) => {
        showToast({ message: stripIpcError(err), kind: 'warn' });
        onRefreshChanges();
      });
  };

  const previewPaneHidden = mode === 'single' && narrowShowList;
  const listPaneHidden = mode === 'single' && !narrowShowList;

  return (
    <>
      {/* 详情面板：files tab → 文件预览；changes tab → diff 对照。
          两个视图在打开后都保持挂载，只随 tab 切换 hidden/显示，因此各自的
          编辑草稿、折叠、滚动状态都不会因为切换 files↔changes 而丢失。
          窄态让位用 width: 0 + overflow-clip，绝不用 display:none/卸载。 */}
      {openFile && (
        <aside
          data-workspace-pane="preview"
          data-pane-mode={mode}
          aria-hidden={tab !== 'files' || previewPaneHidden || undefined}
          className={`${tab === 'files' ? 'flex' : 'hidden'} min-h-0 min-w-0 shrink-0 overflow-clip sheet-in flex-col border-r border-line bg-bg${previewPaneHidden ? ' pointer-events-none' : ''}`}
          style={tab === 'files' ? { width: previewPaneHidden ? 0 : effectivePreviewWidth } : undefined}
        >
          <FilePreview
            key={`${sessionId}:${openFile.path}`}
            path={openFile.path}
            root={ownerRoot(openFile.path, roots)}
            showRootName={roots.length > 1}
            sessionId={sessionId}
            linkSessionId={liveSourceSessionId}
            reloadKey={`${previewReloadKey}|${changesNonce}|${fsProbeNonce}`}
            initialLine={openFile.line}
            initialLineNonce={openFile.lineNonce}
            hidden={hidden || tab !== 'files' || previewPaneHidden}
            readOnly={!isPathInsideAnyRoot(openFile.path, roots)}
            showListToggle={mode === 'single'}
            onShowList={() => setNarrowShowList(true)}
            onClose={() => setWorkspaceView(sessionId, { file: null })}
          />
        </aside>
      )}
      {openDiff && !openDiffUntracked && !openDiffDeferred && (() => {
        const openDiffCommitted = openDiffEntry?.gitState === 'committed';
        const openDiffAccepted = openDiffEntry ? openDiffEntry.status === 'accepted' : Boolean(openDiff.accepted);
        return (
          <aside
            data-workspace-pane="diff"
            data-pane-mode={mode}
            aria-hidden={tab !== 'changes' || previewPaneHidden || undefined}
            className={`${tab === 'changes' ? 'flex' : 'hidden'} min-h-0 min-w-0 shrink-0 overflow-clip sheet-in flex-col border-r border-line bg-bg${previewPaneHidden ? ' pointer-events-none' : ''}`}
            style={tab === 'changes' ? { width: previewPaneHidden ? 0 : effectivePreviewWidth } : undefined}
          >
            <DiffView
              sessionId={sessionId}
              path={openDiff.path}
              nonce={changesNonce}
              canRevert={!archived && !openDiffAccepted && !openDiffCommitted && openDiffEntry?.tracked !== false}
              gitState={openDiffEntry?.gitState}
              root={ownerRoot(openDiff.path, roots)}
              showRootName={roots.length > 1}
              showListToggle={mode === 'single'}
              onShowList={() => setNarrowShowList(true)}
              onClose={() => setWorkspaceView(sessionId, { diff: null })}
              onRevert={() => doRevert(openDiff.path, false, () => setWorkspaceView(sessionId, { diff: null }))}
            />
          </aside>
        );
      })()}
      {hasPreview && mode === 'split' && (
        <>
          {/* 预览与树/变更清单之间的拖拽把手 — 调整当前 tab 的左侧栏收窄宽度 */}
          <div
            data-workspace-divider=""
            onPointerDown={(e) => {
              treeDrag.current = { startX: e.clientX, startW: panePreviewWidth };
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              const d = treeDrag.current;
              if (!d) return;
              // 向右拖 → 左侧栏变窄；向左拖 → 左侧栏变宽
              const next = Math.max(paneMin, Math.min(paneMax, d.startW + (d.startX - e.clientX)));
              if (tab === 'files') setTreePreviewWidth(next);
              else setChangesPreviewWidth(next);
            }}
            onPointerUp={() => {
              treeDrag.current = null;
              if (tab === 'files') void useChatStore.getState().saveSettings({ treeMiniWidth: treePreviewWidthRef.current });
              else localStorage.setItem(CHANGES_MINI_LS_KEY, String(changesPreviewWidthRef.current));
            }}
            className="w-1 shrink-0 cursor-col-resize touch-none transition-colors duration-150 hover:bg-accent/40 active:bg-accent/60"
          />
        </>
      )}

      {/* 文件树/变更清单：无详情时占满 treeWidth；有详情时收窄到 effectiveTreeWidth。
          这里不设 width transition：详情挂载瞬间若左栏仍在过渡，总宽会短暂超过
          panelWidth，把中间对话区挤动一下再弹回（用户可见跳变）。 */}
      <aside
        data-workspace-pane="list"
        data-pane-mode={mode}
        aria-hidden={listPaneHidden || undefined}
        className={`flex min-h-0 min-w-0 shrink-0 flex-col overflow-clip bg-bg${listPaneHidden ? ' pointer-events-none' : ''}`}
        style={{ width: listPaneHidden ? 0 : effectiveTreeWidth }}
      >
        {/* 文件↔变更切换：keyed wrapper 保证每次切换重播 panel-in 滑入动画
            （FileTree/ChangesList 本就随三元切换卸载重挂，动画不引入额外状态损失） */}
        <div key={tab} className="panel-in flex h-full min-h-0 flex-col">
          {tab === 'files' ? (
            <FileTree
              roots={roots}
              activeRoot={activeRoot ?? roots[0] ?? ''}
              activePath={activePath}
              onOpenFile={(p) => {
                setNarrowShowList(false);
                setWorkspaceView(sessionId, { file: { path: p } });
              }}
              sessionId={sessionId}
              onAddTerminal={onAddTerminal}
              showPreviewToggle={hasPreview && mode === 'single' && narrowShowList}
              onBackToPreview={() => setNarrowShowList(false)}
            />
          ) : (
            <ChangesList
              changes={changes}
              loading={changesLoading}
              sessionId={sessionId}
              roots={roots}
              conflicts={revertConflicts}
              onRevert={(path) => doRevert(path)}
              onDismissConflicts={() => setRevertConflicts([])}
              onOpen={(p, accepted) => {
                setNarrowShowList(false);
                setWorkspaceView(sessionId, { diff: { path: p, external: false, accepted } });
              }}
              onRefresh={onRefreshChanges}
              detailOpen={hasPreview}
              panelWidth={effectiveTreeWidth}
              readOnly={archived}
              showPreviewToggle={hasPreview && mode === 'single' && narrowShowList}
              onBackToPreview={() => setNarrowShowList(false)}
            />
          )}
        </div>
      </aside>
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
  conflicts,
  onRevert,
  onDismissConflicts,
  onOpen,
  onRefresh,
  detailOpen = false,
  panelWidth = 520,
  readOnly = false,
  showPreviewToggle = false,
  onBackToPreview,
}: {
  changes: SessionChangeEntry[];
  loading: boolean;
  sessionId: string;
  /** workspace 全部根目录（行内目录前缀按归属根取相对路径）。 */
  roots: string[];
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
  /** 窄态单栏显示变更列表时，提供一键返回原 diff 的入口。 */
  showPreviewToggle?: boolean;
  onBackToPreview?: () => void;
}): JSX.Element {
  const t = useT();
  // 全部回退是不可逆写盘，用两次点击确认（3s 自动撤销）。
  const [confirmAll, setConfirmAll] = useState(false);
  // 部分提交时，「已提交」分组在变更 Tab 中默认展开且可折叠。
  const [committedOpen, setCommittedOpen] = useState(true);
  // 方案 3A：「已忽略」分组与待提交/已提交并存时默认折叠，点击展开。
  const [ignoredOpen, setIgnoredOpen] = useState(false);
  // 批注只做计数徽标（行内批注在 DiffView 内查看/编辑）。
  const diffComments = useChatStore((s) => s.diffComments[sessionId] ?? NO_WORKSPACE_COMMENTS);
  // 撤销回退：上次回退的反悔快照（主进程台账）。清单每次重取后顺带重查——
  // 回退/撤销后清单变化即驱动这里刷新，横幅自动出现/消失。
  const [revertSafety, setRevertSafety] = useState<{ files: string[]; ts: number } | null>(null);
  // 横幅关闭只按快照 ts 本地隐藏（不清主进程快照，下次新回退带来新 ts 会再出现）。
  const [safetyDismissedTs, setSafetyDismissedTs] = useState(0);
  // 撤销回退是整文件覆盖式恢复（回退后的新编辑会被顶替），同样两次点击确认。
  const [confirmUndo, setConfirmUndo] = useState(false);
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
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 py-8 text-ink-faint">
          <BrandHero size={48} />
          <span className="text-ui">{t('wsLoadingChanges')}</span>
        </div>
      );
    }
    return <div className="px-3 py-8 text-center text-ui text-ink-faint">{t('wsNoChanges')}</div>;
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
    return (
      <div
        key={c.path}
        className={`group flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-[12.5px] hover:bg-bg-hover ${
          mutedRow ? 'opacity-75 transition-opacity hover:opacity-100' : ''
        }`}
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
    <div className="flex h-full flex-col">
      <div
        data-changes-header=""
        className="flex min-h-[39px] min-w-0 shrink-0 items-center gap-2 overflow-clip border-b border-line px-3 py-2 text-ui"
      >
        {showPreviewToggle && onBackToPreview && (
          <Tip content={t('wsBackToDiff')}>
            <button
              type="button"
              aria-label={t('wsBackToDiff')}
              onClick={onBackToPreview}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <ArrowLeft size={14} />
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
        <div className="flex shrink-0 items-baseline gap-2 border-b border-line bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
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
        <div className="flex shrink-0 items-baseline gap-2 border-b border-line bg-accent/10 px-3 py-2 text-[11.5px] text-ink-soft">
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
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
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
