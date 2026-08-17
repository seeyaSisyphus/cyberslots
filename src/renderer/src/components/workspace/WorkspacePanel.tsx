/**
 * WorkspacePanel — right-hand collapsible panel (codex "Code changes"
 * style): 变更 tab aggregates per-file diffs from the tool stream with
 * +/- counts; 文件 tab is the lazy project tree. Clicking a file opens
 * a separate preview panel to the LEFT of the tree (item 9) so the
 * tree stays visible while reading code. Tab 栏已上移到 RightDock 的
 * 统一标签栏（与终端/sidechat 并列），本组件只渲染内容区。
 *
 * 当预览/diff 面板打开时，文件树自动收窄到 treePreviewWidth（默认 200px，
 * 持久化），预览面板填满剩余空间，总 dock 宽不变，对话区不被挤压。
 * 关闭预览后树宽恢复到 panelWidth（= treeWidth prop）。
 */

import { useEffect, useRef, useState } from 'react';
import { Check, Info, RotateCcw } from 'lucide-react';

import type { DiffComment, UnifiedMessage } from '@shared/types';
import type { SessionChangeEntry } from '@shared/ipc';
import { useChatStore } from '../../store/chatStore';
import { useT } from '../../i18n';
import FileTree, { ownerRoot } from './FileTree';
import FilePreview from './FilePreview';
import DiffView from './DiffView';
import { BrandHero } from '../brand';
import { FileLabel } from '../changedFilePath';
import { changeStatCh, DiffStat } from '../changeStats';

/** 预览打开时文件树的最小可见宽度（px）。 */
const TREE_MINI_MIN = 120;
/** 预览打开时文件树的最大可接受宽度（px）。 */
const TREE_MINI_MAX = 320;
/** 预览打开时文件树宽度的默认值（px）。 */
const TREE_MINI_DEF = 200;
const TREE_MINI_LS_KEY = 'cs.treeWidthPreview';
/** 预览面板最小宽度（与 RightDock PREVIEW_MIN 保持一致）。 */
const PREVIEW_MIN = 280;

const readTreeMiniWidth = (): number => {
  const v = parseInt(localStorage.getItem(TREE_MINI_LS_KEY) ?? '', 10);
  return isNaN(v) ? TREE_MINI_DEF : Math.max(TREE_MINI_MIN, Math.min(TREE_MINI_MAX, v));
};

interface Props {
  sessionId: string;
  /** workspace 全部根目录（首个为 primary）；普通项目为单元素。 */
  roots: string[];
  /** Controlled tab — owned by RightDock's unified tab bar. */
  tab: PanelTab;
  /** 文件树列宽 / 整个 workspace 面板宽度 — 由 RightDock 统一管理。 */
  treeWidth: number;
  changes: SessionChangeEntry[];
  changesLoading: boolean;
  changesNonce: number;
  /** 接受/回退后触发变更清单重取（nonce+1，由 RightDock 持有）。 */
  onRefreshChanges: () => void;
  /** 新开终端 tab（文件树右键「通过终端打开」）。 */
  onAddTerminal?: (cwd: string) => void;
  /** 通知 RightDock 当前是否有预览面板打开（控制 dock 额外加宽）。 */
  onPreviewOpen: (open: boolean) => void;
}

export type PanelTab = 'files' | 'changes';

// 变更清单改由主进程台账（ChangeTracker）驱动，条目类型 = SessionChangeEntry。

export default function WorkspacePanel({ sessionId, roots, tab, treeWidth, changes, changesLoading, changesNonce, onRefreshChanges, onAddTerminal, onPreviewOpen }: Props): JSX.Element {
  const [openFile, setOpenFile] = useState<string | null>(null);
  const [openFileLine, setOpenFileLine] = useState<number | undefined>(undefined);
  // external = 编辑工具卡点击打开的 diff：文件可能尚未进变更清单（拉取延迟），
  // 不参与「从清单消失即自动关闭」——其关闭走 DiffView 自身的回退/关闭按钮。
  const [openDiff, setOpenDiff] = useState<{ path: string; external: boolean; accepted?: boolean } | null>(null);

  // 预览打开时文件树的收窄宽度（持久化，可通过中间把手拖拽调整）。
  const [treePreviewWidth, setTreePreviewWidth] = useState<number>(readTreeMiniWidth);
  // 拖拽状态：中间把手控制 treePreviewWidth。
  const treeDrag = useRef<{ startX: number; startW: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const hasPreview = !!(openDiff || openFile);
  useEffect(() => { onPreviewOpen(hasPreview); }, [hasPreview, onPreviewOpen]);

  // 当预览打开时：树宽收窄为 treePreviewWidth，预览填满剩余空间。
  // 当预览关闭时：树宽恢复为 treeWidth（= panelWidth）。
  const effectiveTreeWidth = hasPreview
    ? Math.min(treePreviewWidth, Math.max(0, treeWidth - PREVIEW_MIN - 1))
    : treeWidth;
  const effectivePreviewWidth = hasPreview
    ? Math.max(PREVIEW_MIN, treeWidth - effectiveTreeWidth - 1)
    : 0;

  // AI 正文文件 chip 点击信号：打开该文件预览并消费清除（ChatView 只负责
  // 开 files tab 不清除 — 保证点击时 dock 未挂载也能在挂载后落地）。
  const pendingPreview = useChatStore((s) => s.pendingFilePreview[sessionId]);
  useEffect(() => {
    if (!pendingPreview) return;
    setOpenDiff(null);
    setOpenFile(pendingPreview.path);
    setOpenFileLine(pendingPreview.line);
    useChatStore.setState((s) => ({ pendingFilePreview: { ...s.pendingFilePreview, [sessionId]: undefined } }));
  }, [pendingPreview, sessionId]);

  // 编辑工具卡点击信号：打开该文件的变更 diff 并消费清除（同上，ChatView
  // 只开 changes tab）；同时触发清单重取，让该文件尽快进列表/徽标。
  const pendingChange = useChatStore((s) => s.pendingChangePreview[sessionId]);
  useEffect(() => {
    if (!pendingChange) return;
    setOpenFile(null);
    setOpenDiff({ path: pendingChange.path, external: true });
    useChatStore.setState((s) => ({ pendingChangePreview: { ...s.pendingChangePreview, [sessionId]: undefined } }));
    onRefreshChanges();
  }, [pendingChange, sessionId, onRefreshChanges]);

  // 文件被回退/接受后从清单消失 → 关掉其 diff 视图（仅清单内打开的）。
  useEffect(() => {
    if (openDiff && !openDiff.external && !changes.some((c) => c.path === openDiff.path)) setOpenDiff(null);
  }, [changes, openDiff]);

  // 预览刷新信号：工具调用数（AI 流式编辑）+ 会话状态（回合边界，捕获
  // shell 改动）+ 回退 nonce（磁盘被写回）任一变化 → FilePreview 重读盘。
  const previewReloadKey = useChatStore((s) => {
    const msgs = s.ui[sessionId]?.messages ?? [];
    let n = 0;
    for (const m of msgs) if (m.kind === 'tool_call') n++;
    const st = s.sessions.find((x) => x.id === sessionId)?.status ?? '';
    return `${n}|${st}`;
  });
  // 树中常驻高亮当前打开的文件（预览 / diff 对照均算）。
  const activePath = openFile ?? openDiff?.path ?? null;

  // 会话级精准回退：conflicts = 与其他会话改动交织、无法只撤销本会话部分的
  // 文件（主进程已跳过、未动盘），ChangesList 横幅只作说明，可关闭。
  const [revertConflicts, setRevertConflicts] = useState<string[]>([]);
  const doRevert = (path: string | undefined, force = false, after?: () => void): void =>
    void window.cyberslots.sessionChangesRevert(sessionId, path, force).then((r) => {
      setRevertConflicts(r.conflicts);
      onRefreshChanges();
      after?.();
    });

  return (
    <>
      {/* 左侧详情面板：变更行 → diff 对照；文件树 → 只读预览（树保持可见但收窄） */}
      {hasPreview && (
        <>
          <aside className="flex min-h-0 shrink-0 animate-[sheet-in_.15s_ease-out] flex-col border-r border-line bg-bg-panel/30" style={{ width: effectivePreviewWidth }}>
            {openDiff ? (
              <DiffView
                sessionId={sessionId}
                path={openDiff.path}
                nonce={changesNonce}
                canRevert={!openDiff.accepted}
                root={ownerRoot(openDiff.path, roots)}
                showRootName={roots.length > 1}
                onClose={() => setOpenDiff(null)}
                onRevert={() => doRevert(openDiff.path, false, () => setOpenDiff(null))}
              />
            ) : (
              <FilePreview path={openFile!} root={ownerRoot(openFile!, roots)} showRootName={roots.length > 1} sessionId={sessionId} reloadKey={`${previewReloadKey}|${changesNonce}`} initialLine={openFileLine} onClose={() => setOpenFile(null)} />
            )}
          </aside>
          {/* 预览与树之间的拖拽把手 — 调整树收窄宽度 */}
          <div
            onPointerDown={(e) => {
              treeDrag.current = { startX: e.clientX, startW: treePreviewWidth };
              setDragging(true);
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              const d = treeDrag.current;
              if (!d) return;
              // 向右拖 → 树变窄；向左拖 → 树变宽
              const next = Math.max(TREE_MINI_MIN, Math.min(TREE_MINI_MAX, d.startW + (d.startX - e.clientX)));
              setTreePreviewWidth(next);
            }}
            onPointerUp={() => {
              treeDrag.current = null;
              setDragging(false);
              localStorage.setItem(TREE_MINI_LS_KEY, String(treePreviewWidth));
            }}
            className="w-1 shrink-0 cursor-col-resize touch-none transition-colors duration-150 hover:bg-accent/40 active:bg-accent/60"
          />
        </>
      )}

      {/* 文件树：无预览时占满 treeWidth；有预览时收窄到 effectiveTreeWidth，平滑过渡 */}
      <aside
        className="flex min-h-0 shrink-0 flex-col bg-bg-panel/60"
        style={{
          width: effectiveTreeWidth,
          transition: dragging ? 'none' : 'width 0.15s ease-out',
        }}
      >
        {/* 文件↔变更切换：keyed wrapper 保证每次切换重播 panel-in 滑入动画
            （FileTree/ChangesList 本就随三元切换卸载重挂，动画不引入额外状态损失） */}
        <div key={tab} className="panel-in h-full min-h-0">
          {tab === 'files' ? (
            <FileTree roots={roots} activePath={activePath} onOpenFile={(p) => { setOpenDiff(null); setOpenFile(p); }} sessionId={sessionId} onAddTerminal={onAddTerminal} />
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
                setOpenFile(null);
                setOpenDiff({ path: p, external: false, accepted });
              }}
              onRefresh={onRefreshChanges}
            />
          )}
        </div>
      </aside>
    </>
  );
}

/** 模块级缓存：同 sessionId 切换 tab / 面板重挂载时直接命中，不闪空。 */
const changesCache = new Map<string, SessionChangeEntry[]>();

export interface ChangedFilesResult {
  entries: SessionChangeEntry[];
  loading: boolean;
}

/** 变更清单来自主进程台账（ChangeTracker）：真实基线 diff + 可回退。
 *  编辑类工具调用数变化时自动刷新；接受/回退后由 onRefresh 触发重取。
 *  由 RightDock 调用（tab 栏徽标 + 本面板共用一份数据）。
 *  返回 { entries, loading }：首次拉取完成前 loading=true，面板可
 *  据此展示加载指示器而非误导性的"无文件变更"。 */
export function useChangedFiles(sessionId: string, nonce: number): ChangedFilesResult {
  const editTick = useChatStore((s) => {
    let n = 0;
    for (const m of s.ui[sessionId]?.messages ?? []) {
      if (m.kind === 'tool_call' && isEditish(m.toolKind, m.title)) n++;
    }
    return n;
  });
  // 初始值优先用缓存，避免面板切换 / 重挂载闪空。
  const [entries, setEntries] = useState<SessionChangeEntry[]>(() => changesCache.get(sessionId) ?? []);
  const [loading, setLoading] = useState(() => !changesCache.has(sessionId));
  // 回合结束（status 变化）也要重取：shell 命令改动由主进程在 turn.ended
  // 后异步 git 扫尾登记（~百毫秒），故延迟再取一次兜底。
  const status = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.status);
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
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [sessionId, editTick, status, nonce]);
  return { entries, loading };
}

/** 编辑类工具（按 ACP kind 或标题动词）。主进程工具卡标题已双语，
 *  正则同时覆盖中英文动词（Edit/Write/Create/Delete/Move 含进行时）。 */
function isEditish(toolKind: string, title: string): boolean {
  if (['edit', 'write', 'delete', 'move'].includes(toolKind)) return true;
  return /^(writ(e|ing)|edit(ing)?|creat(e|ing)|delet(e|ing)|mov(e|ing)|修改|创建|删除|写入)/i.test(title);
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
}): JSX.Element {
  const t = useT();
  // 全部回退是不可逆写盘，用两次点击确认（3s 自动撤销）。
  const [confirmAll, setConfirmAll] = useState(false);
  // 批注只做计数徽标（行内批注在 DiffView 内查看/编辑）。
  const diffComments = useChatStore((s) => s.diffComments[sessionId] ?? NO_WORKSPACE_COMMENTS);
  useEffect(() => {
    if (!confirmAll) return;
    const timer = setTimeout(() => setConfirmAll(false), 3000);
    return () => clearTimeout(timer);
  }, [confirmAll]);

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
        {pendingCount > 0 && (
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => accept()}
              title={t('wsAcceptAllTitle')}
              className="rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover"
            >
              {t('wsAcceptAll')}
            </button>
            <button
              onClick={() => (confirmAll ? onRevert() : setConfirmAll(true))}
              title={t('wsRevertAllTitle')}
              className={`rounded-md px-2 py-0.5 text-[11px] transition ${confirmAll ? 'bg-err/10 font-medium text-err' : 'text-ink-soft hover:bg-bg-hover'
                }`}
            >
              {confirmAll ? t('wsConfirmRevertAll') : t('wsRevertAll')}
            </button>
          </div>
        )}
      </div>
      {conflicts.length > 0 && (
        <div className="flex shrink-0 items-baseline gap-2 border-b border-line bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
          <span className="min-w-0 flex-1" title={conflicts.join('\n')}>
            {t('wsRevertConflicts', { n: conflicts.length })}
          </span>
          <button onClick={onDismissConflicts} className="shrink-0 self-center rounded-md px-2 py-0.5 text-ink-soft transition hover:bg-bg-hover">
            {t('wsRevertConflictsDismiss')}
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {changes.map((c) => {
          // 影子 git 不可见（嵌套 git 仓库/会话目录之外）：无行数统计、不提供
          // diff 与回退 —— 行点击禁用，只留接受与说明图标。
          const untracked = c.tracked === false;
          return (
            <div key={c.path} className="group flex items-baseline gap-2 px-3 py-1.5 text-[12.5px] hover:bg-bg-hover">
              {untracked ? (
                <span title={c.path} className="flex min-w-0 flex-1 items-baseline gap-2 text-left text-ink-faint">
                  <span className={`w-3 shrink-0 self-center text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>{STATUS_BADGE[c.status].label}</span>
                  <FileLabel path={c.path} name={c.name} root={ownerRoot(c.path, roots)} faint showRootName={roots.length > 1} />
                  {c.status === 'accepted' && (
                    <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                  )}
                  <span title={t('wsUntrackedFileTitle')} className="shrink-0 self-center text-ink-faint">
                    <Info size={12} />
                  </span>
                </span>
              ) : (
                <button onClick={() => onOpen(c.path, c.status === 'accepted')} title={c.path} className="flex min-w-0 flex-1 items-baseline gap-2 text-left">
                  <span className={`w-3 shrink-0 self-center text-center font-mono text-[10px] ${STATUS_BADGE[c.status].cls}`}>{STATUS_BADGE[c.status].label}</span>
                  <FileLabel path={c.path} name={c.name} root={ownerRoot(c.path, roots)} showRootName={roots.length > 1} />
                  {diffComments.some((cm) => cm.path === c.path) && (
                    <span title={t('diffCommentCount', { n: diffComments.filter((cm) => cm.path === c.path).length })} className="shrink-0 self-center rounded bg-accent/10 px-1 text-[10px] text-accent">
                      💬{diffComments.filter((cm) => cm.path === c.path).length}
                    </span>
                  )}
                  {c.status === 'accepted' && (
                    <span className="shrink-0 self-center rounded bg-ok/10 px-1 text-[10px] text-ok">{t('wsAcceptedFile')}</span>
                  )}
                  {c.sessions > 1 && (
                    <span
                      title={t('wsMultiSessionTitle', { n: c.sessions })}
                      className="shrink-0 self-center rounded bg-warn/15 px-1 text-[10px] text-warn"
                    >
                      {t('wsSessionsBadge', { n: c.sessions })}
                    </span>
                  )}
                  <DiffStat adds={c.adds} dels={c.dels} ch={statCh} />
                </button>
              )}
              {c.status === 'accepted' ? (
                <span title={t('wsAcceptedFile')} className="shrink-0 self-center text-ok">
                  <Check size={13} />
                </span>
              ) : (
                <>
                  <button
                    title={t('wsAcceptFile')}
                    onClick={() => accept(c.path)}
                    className="shrink-0 self-center rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-ok group-hover:opacity-100"
                  >
                    <Check size={13} />
                  </button>
                  {!untracked && (
                    <button
                      title={c.sessions > 1 ? t('wsRevertFileMultiTitle') : t('wsRevertFileTitle')}
                      onClick={() => onRevert(c.path)}
                      className="shrink-0 self-center rounded-md p-1 text-ink-faint opacity-0 transition hover:bg-bg-active hover:text-err group-hover:opacity-100"
                    >
                      <RotateCcw size={13} />
                    </button>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
