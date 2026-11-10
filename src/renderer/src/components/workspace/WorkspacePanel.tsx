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

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Info, RotateCcw, X } from 'lucide-react';

import type { DiffComment, UnifiedMessage } from '@shared/types';
import type { SessionChangeEntry } from '@shared/ipc';
import { isPathInsideAnyRoot } from '@shared/localLinks';
import { useChatStore } from '../../store/chatStore';
import { planFsEvent } from './fsEventPlan';
import { useRaceStore } from '../../store/raceStore';
import { useT } from '../../i18n';
import FileTree, { ownerRoot } from './FileTree';
import FilePreview from './FilePreview';
import DiffView from './DiffView';
import { BrandHero } from '../brand';
import { FileLabel } from '../changedFilePath';
import { ChangeEntryChips, changeEntryTips } from '../ChangesBar';
import { Tip } from '../Tip';
import { changeStatCh, DiffStat } from '../changeStats';

/** 预览打开时文件树的最小可见宽度（px）——与变更清单下限同口径：
 *  再窄扣除 padding/箭头/图标后文件名不可读。 */
const TREE_MINI_MIN = 180;
/** 预览打开时文件树的最大可接受宽度（px）。 */
const TREE_MINI_MAX = 320;
/** 预览打开时文件树宽度的兜底默认（px）——正常恒从 settings.treeMiniWidth 取。 */
const TREE_MINI_DEF = 240;

/** diff 打开时变更清单的最小宽度（px）——文件名 + 状态 + 统计不能挤在一起。 */
const CHANGES_MINI_MIN = 180;
/** diff 打开时变更清单的最大可接受宽度（px）。 */
const CHANGES_MINI_MAX = 360;
/** diff 打开时变更清单宽度的默认值（px）。 */
const CHANGES_MINI_DEF = 240;
const CHANGES_MINI_LS_KEY = 'cs.changesWidthPreview';

/** 详情与左侧栏之间拖拽把手的实际宽度（w-1 = 4px）。 */
const PANE_DIVIDER_W = 4;

/** 文件预览面板的期望最小宽度（px）。 */
const PREVIEW_MIN = 280;
/** diff 对照面板的期望最小宽度（px）。 */
const DIFF_MIN = 220;

const clampPane = (v: number, min: number, max: number): number => Math.max(min, Math.min(max, v));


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
  /** 接受/回退后触发变更清单重取（chatStore 刷新 nonce+1，useChangedFiles 全实例同步重取）。 */
  onRefreshChanges: () => void;
  /** 新开终端 tab（文件树右键「通过终端打开」）。 */
  onAddTerminal?: (cwd: string) => void;
  /** 非 files/changes tab 时隐藏但保持挂载（保留预览/编辑与 diff 状态）。 */
  hidden?: boolean;
}

export type PanelTab = 'files' | 'changes';

// 变更清单改由主进程台账（ChangeTracker）驱动，条目类型 = SessionChangeEntry。

export default function WorkspacePanel({ sessionId, roots, activeRoot, tab, treeWidth, hidden = false, changes, changesLoading, changesNonce, onRefreshChanges, onAddTerminal }: Props): JSX.Element {
  // 文件预览 / 变更 diff 的打开状态提升到 chatStore（按会话隔离）：
  // 切到其他 tab、折叠 dock、切到其他对话再回来时，视图与明细原样恢复。
  const workspaceView = useChatStore((s) => s.workspaceViews[sessionId]);
  const setWorkspaceView = useChatStore((s) => s.setWorkspaceView);
  // 已归档会话只读：变更面板仍可查看 diff，但不允许回退文件或撤销回退。
  const archived = useChatStore((s) => !!s.sessions.find((m) => m.id === sessionId)?.archived);
  const openFile = workspaceView?.file ?? null;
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

  // files / changes 各自只显示自己的详情视图；状态分别保留，切回时恢复。
  const filePreview = tab === 'files' ? openFile : null;
  const activeDiff = tab === 'changes' ? openDiff : null;
  const hasPreview = !!(filePreview || activeDiff);

  const paneMin = tab === 'files' ? TREE_MINI_MIN : CHANGES_MINI_MIN;
  const paneMax = tab === 'files' ? TREE_MINI_MAX : CHANGES_MINI_MAX;
  const panePreviewWidth = tab === 'files' ? treePreviewWidth : changesPreviewWidth;
  const previewTargetMin = tab === 'files' ? PREVIEW_MIN : DIFF_MIN;

  // 当预览/diff 打开时：左侧栏收窄为当前 tab 的偏好宽度，详情填满当前面板的剩余空间；
  // 总宽严格等于 treeWidth（= panelWidth），不向外撑宽 dock。
  // 面板过窄时优先保住左侧栏最小宽度，详情压缩占用余量。
  const effectiveTreeWidth = hasPreview
    ? Math.max(paneMin, Math.min(panePreviewWidth, Math.max(0, treeWidth - previewTargetMin - PANE_DIVIDER_W)))
    : treeWidth;
  const effectivePreviewWidth = hasPreview
    ? Math.max(0, treeWidth - effectiveTreeWidth - PANE_DIVIDER_W)
    : 0;

  // AI 正文文件 chip 点击信号：打开该文件预览并消费清除（ChatView 只负责
  // 开 files tab 不清除 — 保证点击时 dock 未挂载也能在挂载后落地）。
  const pendingPreview = useChatStore((s) => s.pendingFilePreview[sessionId]);
  useEffect(() => {
    if (!pendingPreview) return;
    setWorkspaceView(sessionId, { file: { path: pendingPreview.path, ...(pendingPreview.line ? { line: pendingPreview.line, lineNonce: pendingPreview.nonce } : {}) } });
    useChatStore.setState((s) => ({ pendingFilePreview: { ...s.pendingFilePreview, [sessionId]: undefined } }));
  }, [pendingPreview, sessionId, setWorkspaceView]);

  // 编辑工具卡点击信号：打开该文件的变更 diff 并消费清除（同上，ChatView
  // 只开 changes tab）；同时触发清单重取，让该文件尽快进列表/徽标。
  const pendingChange = useChatStore((s) => s.pendingChangePreview[sessionId]);
  useEffect(() => {
    if (!pendingChange) return;
    setWorkspaceView(sessionId, { diff: { path: pendingChange.path, external: true } });
    useChatStore.setState((s) => ({ pendingChangePreview: { ...s.pendingChangePreview, [sessionId]: undefined } }));
    onRefreshChanges();
  }, [pendingChange, sessionId, setWorkspaceView, onRefreshChanges]);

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

  // 文件被回退/接受后从清单消失 → 关掉其 diff 视图（仅清单内打开的）。
  useEffect(() => {
    // 刚重挂载时清单可能还在拉取中，等首包落地再判断，避免误关恢复出来的 diff。
    if (changesLoading) return;
    if (openDiff && !openDiff.external && !changes.some((c) => c.path === openDiff.path)) {
      setWorkspaceView(sessionId, { diff: null });
    }
  }, [changes, changesLoading, openDiff, sessionId, setWorkspaceView]);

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
    void window.cyberslots.sessionChangesRevert(sessionId, path, force).then((r) => {
      setRevertConflicts(r.conflicts);
      onRefreshChanges();
      after?.();
    });
  };

  return (
    <>
      {/* 详情面板：files tab → 文件预览；changes tab → diff 对照。
          两个视图在打开后都保持挂载，只随 tab 切换 hidden/显示，因此各自的
          编辑草稿、折叠、滚动状态都不会因为切换 files↔changes 而丢失。 */}
      {openFile && (
        <aside
          className={`${tab === 'files' ? 'flex' : 'hidden'} min-h-0 min-w-0 shrink-0 sheet-in flex-col border-r border-line bg-bg`}
          style={tab === 'files' ? { width: effectivePreviewWidth } : undefined}
        >
          <FilePreview path={openFile.path} root={ownerRoot(openFile.path, roots)} showRootName={roots.length > 1} sessionId={sessionId} reloadKey={`${previewReloadKey}|${changesNonce}|${fsProbeNonce}`} initialLine={openFile.line} initialLineNonce={openFile.lineNonce} hidden={hidden || tab !== 'files'} readOnly={!isPathInsideAnyRoot(openFile.path, roots)} onClose={() => setWorkspaceView(sessionId, { file: null })} />
        </aside>
      )}
      {openDiff && (
        <aside
          className={`${tab === 'changes' ? 'flex' : 'hidden'} min-h-0 min-w-0 shrink-0 sheet-in flex-col border-r border-line bg-bg`}
          style={tab === 'changes' ? { width: effectivePreviewWidth } : undefined}
        >
          <DiffView
            sessionId={sessionId}
            path={openDiff.path}
            nonce={changesNonce}
            canRevert={!archived && !openDiff.accepted}
            root={ownerRoot(openDiff.path, roots)}
            showRootName={roots.length > 1}
            onClose={() => setWorkspaceView(sessionId, { diff: null })}
            onRevert={() => doRevert(openDiff.path, false, () => setWorkspaceView(sessionId, { diff: null }))}
          />
        </aside>
      )}
      {hasPreview && (
        <>
          {/* 预览与树/变更清单之间的拖拽把手 — 调整当前 tab 的左侧栏收窄宽度 */}
          <div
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
        className="flex min-h-0 min-w-0 shrink-0 flex-col bg-bg"
        style={{ width: effectiveTreeWidth }}
      >
        {/* 文件↔变更切换：keyed wrapper 保证每次切换重播 panel-in 滑入动画
            （FileTree/ChangesList 本就随三元切换卸载重挂，动画不引入额外状态损失） */}
        <div key={tab} className="panel-in flex h-full min-h-0 flex-col">
          {tab === 'files' ? (
            <FileTree roots={roots} activeRoot={activeRoot ?? roots[0] ?? ''} activePath={activePath} onOpenFile={(p) => { setWorkspaceView(sessionId, { file: { path: p } }); }} sessionId={sessionId} onAddTerminal={onAddTerminal} />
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
                setWorkspaceView(sessionId, { diff: { path: p, external: false, accepted } });
              }}
              onRefresh={onRefreshChanges}
              detailOpen={hasPreview}
              readOnly={archived}
            />
          )}
        </div>
      </aside>
    </>
  );
}

/** 模块级缓存：同 sessionId 切换 tab / 面板重挂载时直接命中，不闪空。 */
export const changesCache = new Map<string, SessionChangeEntry[]>();

export interface ChangedFilesResult {
  entries: SessionChangeEntry[];
  loading: boolean;
}

/** 变更清单来自主进程台账（ChangeTracker）：真实基线 diff + 可回退。
 *  编辑/写文件类工具「新增」与「终态」都会触发重取——AI 自己改完又回退时，
 *  工具卡先出现（in_progress）再完成（completed），仅按数量计算会漏掉后者，
 *  面板可能停留在回退前的旧清单。接受/回退后由 chatStore 刷新 nonce 触发重取，
 *  所有实例（右侧面板 / Composer 变更栏）同步刷新。
 *  由 RightDock 调用（tab 栏徽标 + 本面板共用一份数据）。
 *  返回 { entries, loading }：首次拉取完成前 loading=true，面板可
 *  据此展示加载指示器而非误导性的"无文件变更"。 */
export function useChangedFiles(sessionId: string): ChangedFilesResult {
  const editTick = useChatStore((s) => {
    let n = 0;
    for (const m of s.ui[sessionId]?.messages ?? []) {
      if (m.kind === 'tool_call' && isEditish(m.toolKind, m.title)) n++;
    }
    return n;
  });
  // 终态文件类工具数：工具从 in_progress → completed 时数量不变、状态变，
  // 单独计数才能在编辑真正落盘后立即刷新（AI 自改自回的常见时序）。
  const settledFileToolTick = useChatStore((s) => {
    let n = 0;
    for (const m of s.ui[sessionId]?.messages ?? []) {
      if (m.kind !== 'tool_call' || !isFileCapableTool(m.toolKind, m.toolName, m.title)) continue;
      if (m.status === 'completed' || m.status === 'failed' || m.status === 'canceled') n++;
    }
    return n;
  });
  // 初始值优先用缓存，避免面板切换 / 重挂载闪空。
  const [entries, setEntries] = useState<SessionChangeEntry[]>(() => changesCache.get(sessionId) ?? []);
  const [loading, setLoading] = useState(() => !changesCache.has(sessionId));
  // 回合结束（status 变化）也要重取：shell 命令改动由主进程在 turn.ended
  // 后异步 git 扫尾登记，大仓库可能超过 900ms，故延迟两拍兜底。
  const status = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.status);
  // 赛马 Builder 的台账已由主进程挂接到主对话：观察本会话名下赛马的阶段
  // 快照与 Builder 会话状态，用户停在主对话时赛马后台改完文件也会刷新。
  const raceTick = useRaceStore((s) => {
    let sig = '';
    for (const [raceId, g] of Object.entries(s.races)) {
      if (g.parentSessionId !== sessionId) continue;
      sig += `${raceId}:${g.stage}:${g.updatedAt}:${g.sessions.builder ?? ''};`;
    }
    return sig;
  });
  const raceBuilderIds = useMemo(() => {
    const ids: string[] = [];
    for (const g of Object.values(useRaceStore.getState().races)) {
      if (g.parentSessionId === sessionId && g.sessions.builder) ids.push(g.sessions.builder);
    }
    return ids;
  }, [raceTick, sessionId]);
  const raceBuilderStatus = useChatStore((s) =>
    raceBuilderIds.map((id) => s.sessions.find((x) => x.id === id)?.status ?? '').join('|'),
  );
  // 手动刷新 nonce（接受/回退由右侧面板触发）：提升到 chatStore，
  // 本 hook 所有挂载实例（RightDock / Composer 变更栏）同步重取。
  const refreshTick = useChatStore((s) => s.changesRefreshTick[sessionId] ?? 0);
  useEffect(() => {
    let alive = true;
    // 依赖变化时仅在无缓存时标记 loading（有缓存则静默刷新，不闪屏）。
    if (!changesCache.has(sessionId)) setLoading(true);
    const fetchNow = (): void =>
      void window.cyberslots.sessionChangesList(sessionId).then((e) => {
        if (alive) {
          changesCache.set(sessionId, e);
          setEntries(e);
          setLoading(false);
        }
      });
    fetchNow();
    const timer = setTimeout(fetchNow, 900);
    const settleTimer = setTimeout(fetchNow, 1800);
    return () => {
      alive = false;
      clearTimeout(timer);
      clearTimeout(settleTimer);
    };
  }, [sessionId, editTick, settledFileToolTick, status, raceTick, raceBuilderStatus, refreshTick]);
  return { entries, loading };
}

/** 编辑类工具（按 ACP kind 或标题动词）。主进程工具卡标题已双语，
 *  正则同时覆盖中英文动词（Edit/Write/Create/Delete/Move 含进行时）。 */
function isEditish(toolKind: string, title: string): boolean {
  if (['edit', 'write', 'delete', 'move'].includes(toolKind)) return true;
  return /^(writ(e|ing)|edit(ing)?|creat(e|ing)|delet(e|ing)|mov(e|ing)|修改|创建|删除|写入)/i.test(title);
}

/** 可能改工作区文件的工具（与主进程 fileMutationRisk 同口径的宽松子集）。
 *  终态刷新用：宁可多刷新一次，不能漏掉 shell 写文件后的自回退。 */
function isFileCapableTool(toolKind: string, toolName: string | undefined, title: string): boolean {
  if (['edit', 'write', 'delete', 'move', 'execute', 'shell', 'bash', 'command', 'task'].includes(toolKind)) return true;
  const name = (toolName ?? '').toLowerCase();
  if (/(?:^|[^\w])(?:bash|shell|sh|cmd|command|terminal|powershell|pwsh|exec|execute|python|node)(?:$|[^\w])/i.test(name)) return true;
  if (/(?:^|[^\w])(?:edit_file|write_file|write|create_file|delete_file|move_file|remove_file|apply_patch|patch)(?:$|[^\w])/i.test(name)) return true;
  return isEditish(toolKind, title);
}

/** zustand selector 稳定空数组。 */
const NO_WORKSPACE_COMMENTS: DiffComment[] = [];

const STATUS_BADGE: Record<SessionChangeEntry['status'], { label: string; cls: string }> = {
  modified: { label: 'M', cls: 'text-warn' },
  added: { label: 'A', cls: 'text-ok' },
  deleted: { label: 'D', cls: 'text-err' },
  accepted: { label: '✓', cls: 'text-ok' },
};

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
  readOnly = false,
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
  /** 已归档会话：保留查看与接受，隐藏一切回退/撤销回退操作。 */
  readOnly?: boolean;
}): JSX.Element {
  const t = useT();
  // 全部回退是不可逆写盘，用两次点击确认（3s 自动撤销）。
  const [confirmAll, setConfirmAll] = useState(false);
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
  const pendingCount = changes.filter((c) => c.status !== 'accepted').length;
  const acceptedCount = changes.length - pendingCount;
  const totalAdds = changes.reduce((n, c) => n + c.adds, 0);
  const totalDels = changes.reduce((n, c) => n + c.dels, 0);
  // 统计列宽：合计 + 全部 tracked 行一起取最长「+N」「−N」（与 ChangesBar 同口径；
  // tracked:false 行无统计，不参与）。
  const statCh = changeStatCh([...changes.filter((c) => c.tracked !== false), { adds: totalAdds, dels: totalDels }]);
  const accept = (path?: string): void => void window.cyberslots.sessionChangesAccept(sessionId, path).then(onRefresh);

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2 text-ui">
        <span className="font-medium">
          {pendingCount === 0
            ? t('wsAllAccepted', { n: changes.length })
            : t('wsChangesCount', { n: changes.length })}
          {pendingCount > 0 && acceptedCount > 0 && (
            <span className="ml-1.5 text-ok">· {t('wsAcceptedCount', { n: acceptedCount })}</span>
          )}
        </span>
        <DiffStat adds={totalAdds} dels={totalDels} ch={statCh} />
        {pendingCount > 0 && !detailOpen && (
          <div className="ml-auto flex items-center gap-1">
            <Tip content={t('wsAcceptAllTitle')}>
              <button
                onClick={() => accept()}
                className="rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover"
              >
                {t('wsAcceptAll')}
              </button>
            </Tip>
            {!readOnly && (
              <Tip content={t('wsRevertAllTitle')}>
                <button
                  onClick={() => (confirmAll ? onRevert() : setConfirmAll(true))}
                  className={`rounded-md px-2 py-0.5 text-[11px] transition ${confirmAll ? 'bg-err/10 font-medium text-err' : 'text-ink-soft hover:bg-bg-hover'
                    }`}
                >
                  {confirmAll ? t('wsConfirmRevertAll') : t('wsRevertAll')}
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
        {changes.map((c) => {
          // 影子 git 不可见（嵌套 git 仓库/会话目录之外）：无行数统计、不提供
          // diff 与回退 —— 行点击禁用，只留接受与说明图标。
          const untracked = c.tracked === false;
          return (
            <div key={c.path} className="group flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-[12.5px] hover:bg-bg-hover">
              {untracked ? (
                <Tip content={c.path}>
                  <span className="flex min-w-0 flex-1 items-baseline gap-2 text-left text-ink-faint">
                    <span className={`w-3 shrink-0 self-center text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>{STATUS_BADGE[c.status].label}</span>
                    <span className="min-w-0 flex-1 overflow-hidden">
                      <FileLabel path={c.path} name={c.name} root={ownerRoot(c.path, roots)} faint showRootName={roots.length > 1} tip={false} />
                    </span>
                    {c.status === 'accepted' && (
                      <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                    )}
                    <Tip content={t('wsUntrackedFileTitle')}>
                      <span className="shrink-0 self-center text-ink-faint">
                        <Info size={12} />
                      </span>
                    </Tip>
                  </span>
                </Tip>
              ) : (
                <Tip content={[c.path, ...changeEntryTips(c, t)].join(' · ')}>
                  <button onClick={() => onOpen(c.path, c.status === 'accepted')} className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-left">
                    <span className={`w-3 shrink-0 self-center text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>{STATUS_BADGE[c.status].label}</span>
                    <span className="min-w-0 flex-1 overflow-hidden">
                      <FileLabel path={c.path} name={c.name} root={ownerRoot(c.path, roots)} showRootName={roots.length > 1} tip={false} />
                    </span>
                    <ChangeEntryChips entry={c} />
                    {diffComments.some((cm) => cm.path === c.path) && (
                      <Tip content={t('diffCommentCount', { n: diffComments.filter((cm) => cm.path === c.path).length })}>
                        <span className="shrink-0 self-center rounded bg-accent/10 px-1 text-[10px] text-accent">
                          💬{diffComments.filter((cm) => cm.path === c.path).length}
                        </span>
                      </Tip>
                    )}
                    {c.status === 'accepted' && (
                      <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                    )}
                    {c.sessions > 1 && (
                      <Tip content={t('wsMultiSessionTitle', { n: c.sessions })}>
                        <span
                          className="shrink-0 self-center rounded bg-warn/15 px-1 text-[10px] text-warn"
                        >
                          {t('wsSessionsBadge', { n: c.sessions })}
                        </span>
                      </Tip>
                    )}
                    <DiffStat adds={c.adds} dels={c.dels} ch={statCh} />
                  </button>
                </Tip>
              )}
              {!detailOpen && (c.status === 'accepted' ? (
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
        })}
      </div>
    </div>
  );
}
