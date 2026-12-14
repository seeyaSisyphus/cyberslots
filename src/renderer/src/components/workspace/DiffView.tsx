/**
 * DiffView — before/after 行级对照（见同类 StructuredDiff：
 * LCS 回溯出增/删/上下文行，红/绿着色）。数据来自主进程
 * ChangeTracker 的编辑前基线 vs 当前磁盘内容。超大文件降级为纯统计。
 *
 * 三种视图布局（对标 VS Code 的 diff 视图切换，选择落 localStorage）：
 *   inline = 单栏统一 diff（默认，最省横向空间）
 *   side   = 左右两栏对照（旧 | 新）
 *   stack  = 上下两栏对照（面板窄、长行多时竖着放更好读）
 * 两栏模式用 alignRows 把统一行序折成两侧对齐行（ctx 两侧共享、del/add 按序
 * 配对、短侧补占位空行），因此两侧行高严格一致：纵向滚动同步（横向各自独立，
 * 便于同一行里对比两种缩进），行级批注只落在「改动后」一侧，改前一侧渲染同构
 * 的不可见副本占位，不让批注条把两栏行错开。
 *
 * 聚焦渲染（codex「N unmodified lines」样式）：foldRows 把行序列折成
 * hunk（改动块 + 上下 3 行）与 gap（未改动区），gap 默认折叠为可展开
 * 灰条，大文件不再整文件平铺；打开后滚动定位到第一个改动块。
 * 头部「查看完整文件」复用 chatStore.requestFilePreview 链路（切文件
 * tab + 打开预览，WorkspacePanel 消费信号后自动关掉本 diff）。
 */

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlignJustify, ChevronRight, Columns2, FileCode, MessageSquarePlus, MoreHorizontal, PanelLeftOpen, RotateCcw, Rows2, Send, Trash2, X } from 'lucide-react';

import type { SessionChangeDiff } from '@shared/ipc';
import type { ChangeGitState } from '@shared/changesVisibility';
import type { DiffComment } from '@shared/types';
import { buildDiffCommentsPrompt, unsentDiffComments } from '@shared/diffComments';
import { BrandHero, BrandSpinner } from '../brand';
import { FileLabel } from '../changedFilePath';
import { useChatStore } from '../../store/chatStore';
import {
  computeContentSignature,
  ensureSessionCoordination,
  getCachedDiffData,
  getOrCreateDiffViewMemory,
  isSessionMemoryDeleted,
  panelPathKey,
  peekDiffViewMemory,
  setCachedDiffData,
  useRightPanelMemoryStore,
  type DiffCommentDraftMemory,
} from '../../store/rightPanelMemoryStore';
import { useScrollPositionRestore } from '../../hooks/useScrollPositionRestore';
import { requestFilePreviewWithFeedback } from '../../linkActions';
import { useT } from '../../i18n';
import { alignRows, buildRows, foldRows, type AlignedRow, type Row } from '@shared/diffRows';
import type { DiffLayout } from '@shared/uiPreferences';
import { readUiPreference, writeUiPreference } from '../../store/uiPreferenceStore';
import { Tip } from '../Tip';
import PopoverSurface from '../PopoverSurface';
import { useEscClose } from '../../hooks/useEscClose';
import { useMenuAnimation } from '../../hooks/useMenuAnimation';
import { formatShortcutText } from '../../shortcuts';
import { useCompactHeader } from './panelPaneWidths';


/** zustand selector 返回稳定空数组，避免每次渲染新引用触发订阅风暴。 */
const NO_DIFF_COMMENTS: DiffComment[] = [];

/** 批注卡缩进 = 对应视图的 gutter 宽度，让批注左缘与代码列对齐。
 *  单栏 gutter = pl-2 + 旧行号 w-9 + 新行号 w-9 + 标记 w-3 = 92px；
 *  两栏单侧 gutter = pl-2 + 行号 w-9 + 标记 w-3 + 批注槽 w-4 = 72px。 */
const INLINE_GUTTER_CLASS = 'ml-[92px]';
const PANE_GUTTER_CLASS = 'ml-[72px]';

/** 两栏模式单侧滚动容器（纵向滚动器 + 横向独立滚动，gutter sticky 固定）。 */
const PANE_SCROLL_CLASS = 'min-h-0 min-w-0 flex-1 overflow-auto font-mono text-[11.5px] leading-5';

/** 当内容发生变化时，按锚点文本尝试重锚定未发送的行级批注草稿，找不到则温和退回文件级草稿（line=0）保不丢。 */
function reanchorCommentDraft(draft: DiffCommentDraftMemory, newRows: Row[]): DiffCommentDraftMemory {
  if (draft.line === undefined || draft.line === 0) return { ...draft, line: 0 };
  const exactSame = newRows.find(
    (r) => r.newN === draft.line && (!draft.anchorText || r.text === draft.anchorText),
  );
  if (exactSame) return { ...draft, line: exactSame.newN };
  if (draft.anchorText) {
    const candidates = newRows.filter((r) => r.newN !== undefined && r.text === draft.anchorText);
    if (candidates.length > 0) {
      let best = candidates[0]!;
      let bestDist = Math.abs((best.newN ?? 0) - draft.line);
      for (let i = 1; i < candidates.length; i++) {
        const cand = candidates[i]!;
        const dist = Math.abs((cand.newN ?? 0) - draft.line);
        if (dist < bestDist) {
          best = cand;
          bestDist = dist;
        }
      }
      return { ...draft, line: best.newN };
    }
  }
  if (newRows.some((r) => r.newN === draft.line)) return { ...draft };
  return {
    ...draft,
    staleLineFallback: draft.staleLineFallback ?? draft.line,
    line: 0,
  };
}

export default function DiffView({
  sessionId,
  path,
  nonce,
  hidden = false,
  canRevert = true,
  gitState,
  root,
  showRootName,
  showListToggle = false,
  listCollapsed = false,
  onShowList,
  onClose,
  onRevert,
}: {
  sessionId: string;
  path: string;
  nonce: number;
  /** 所在面板隐藏（切 tab 或折叠预览）时冻结滚动监听并关闭弹层。 */
  hidden?: boolean;
  /** 已接受或已提交文件只读查看 diff，隐藏回退按钮。 */
  canRevert?: boolean;
  /** 相对真实 Git HEAD 的提交态（头部展示状态徽标与语义提示）。 */
  gitState?: ChangeGitState;
  /** 归属 workspace 根 — header 目录前缀口径与 ChangesList 一致。 */
  root: string;
  /** 多根 workspace：目录前缀补 root 名。 */
  showRootName?: boolean;
  /** 主动收起变更列表或窄态单栏模式下展示「展开/显示变更列表」入口。 */
  showListToggle?: boolean;
  /** true = 宽屏主动收起态（Tooltip 带 Ctrl+B）；false = 窄态单栏。 */
  listCollapsed?: boolean;
  onShowList?: () => void;
  onClose: () => void;
  onRevert: () => void;
}): JSX.Element {
  const t = useT();
  const wsSignalRev = useRightPanelMemoryStore((s) => s.workspaceSignalRev[sessionId] ?? 0);
  void wsSignalRev;
  const { ref: headerRef, compact } = useCompactHeader<HTMLDivElement>();
  const pathOpts = useMemo(() => ({ root, sessionId }), [root, sessionId]);
  const diffKey = panelPathKey(path, pathOpts);
  const [data, setData] = useState<SessionChangeDiff | null>(
    () => getCachedDiffData<SessionChangeDiff>(sessionId, path, { root, sessionId }) ?? null,
  );
  // 展开的 gap 段（按段下标记）；同内容重启/切回从内存恢复，内容真正变化时重置回折叠态。
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(
    () => new Set(peekDiffViewMemory(sessionId, path, { root, sessionId })?.expandedGaps ?? []),
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 视图布局（单栏 / 左右两栏 / 上下两栏）：纯前端展示偏好，跨会话、跨文件记忆。
  const [layout, setLayout] = useState<DiffLayout>(() => readUiPreference('diffLayout'));
  // 两栏模式的两个滚动容器：纵向滚动互相同步，横向各自独立。
  const paneBeforeRef = useRef<HTMLDivElement | null>(null);
  const paneAfterRef = useRef<HTMLDivElement | null>(null);
  // diff 行批注：当前文件 + 当前会话；行内 composer 一次只开一行。
  const allComments = useChatStore((s) => s.diffComments[sessionId] ?? NO_DIFF_COMMENTS);
  const fileComments = allComments.filter((c) => c.path === path);
  const unsent = unsentDiffComments(fileComments).sort((a, b) => a.line - b.line || a.createdAt - b.createdAt);
  const [commentLine, setCommentLine] = useState<number | null>(
    () => peekDiffViewMemory(sessionId, path, { root, sessionId })?.commentDraft?.line ?? null,
  );
  const [commentDraft, setCommentDraft] = useState<string>(
    () => peekDiffViewMemory(sessionId, path, { root, sessionId })?.commentDraft?.draft ?? '',
  );
  const [commentFocusNonce, setCommentFocusNonce] = useState(0);
  const [sendingComments, setSendingComments] = useState(false);

  // 切换会话/文件时立即从 Tier A/B 回填保活状态（不因重挂而闪烁或清掉未发批注草稿）。
  const mountedDiffIdRef = useRef<string>(`${sessionId}\0${diffKey}`);
  useLayoutEffect(() => {
    const nextId = `${sessionId}\0${diffKey}`;
    if (mountedDiffIdRef.current === nextId) return;
    mountedDiffIdRef.current = nextId;
    const mem = peekDiffViewMemory(sessionId, path, pathOpts);
    const cached = getCachedDiffData<SessionChangeDiff>(sessionId, path, pathOpts) ?? null;
    setData(cached);
    setExpanded(new Set(mem?.expandedGaps ?? []));
    setCommentLine(mem?.commentDraft?.line ?? null);
    setCommentDraft(mem?.commentDraft?.draft ?? '');
    setCommentFocusNonce(0);
  }, [sessionId, diffKey, path, pathOpts]);

  useEffect(() => {
    let alive = true;
    const coord = ensureSessionCoordination(sessionId);
    const gen = coord ? ++coord.diffFetchGen : 0;
    void window.cyberslots.sessionChangesDiff(sessionId, path).then((d) => {
      if (isSessionMemoryDeleted(sessionId)) return;
      if (coord && coord.diffFetchGen !== gen) return;
      setCachedDiffData(sessionId, path, d, pathOpts);
      const nextSig = d ? computeContentSignature(`${d.before ?? ''}\n\0${d.after ?? ''}`) : null;
      const mem = getOrCreateDiffViewMemory(sessionId, path, pathOpts);
      let nextExpanded: ReadonlySet<number> = new Set();
      let nextDraft: DiffCommentDraftMemory | null = mem?.commentDraft ?? null;
      if (mem) {
        const prevSig = mem.contentSignature;
        const contentChanged = prevSig !== null && prevSig !== nextSig;
        mem.contentSignature = nextSig;
        if (contentChanged) {
          mem.expandedGaps = [];
          mem.expanded = false;
          mem.scrollByLayout = {};
          if (mem.commentDraft && d) {
            nextDraft = reanchorCommentDraft(mem.commentDraft, buildRows(d.before, d.after));
            mem.commentDraft = nextDraft;
          }
        } else {
          nextExpanded = new Set(mem.expandedGaps ?? []);
        }
      }
      if (!alive) return;
      setData(d);
      setExpanded(nextExpanded);
      if (nextDraft) {
        setCommentLine(nextDraft.line ?? null);
        setCommentDraft(nextDraft.draft);
      }
    });
    return () => {
      alive = false;
    };
  }, [sessionId, path, nonce, pathOpts]);

  const name = path.split(/[\\/]/).pop() ?? path;
  // LCS 与折叠分别是 O(n·m) / O(n)：memo 掉，避免写批注等高频重渲染时重算。
  const rows = useMemo(() => (data ? buildRows(data.before, data.after) : null), [data]);
  const segments = useMemo(() => (rows ? foldRows(rows) : null), [rows]);
  // 两栏模式的对齐行（与 segments 同构：hunk / gap 分段各自对齐）。
  const paneSegments = useMemo(
    () => (segments ? segments.map((s) => ({ t: s.t, rows: alignRows(s.rows) })) : null),
    [segments],
  );
  const adds = rows?.reduce((n, r) => n + (r.t === 'add' ? 1 : 0), 0) ?? 0;
  const dels = rows?.reduce((n, r) => n + (r.t === 'del' ? 1 : 0), 0) ?? 0;
  const firstHunkIdx = segments?.findIndex((s) => s.t === 'hunk') ?? -1;

  // 批注锚定的新文件行号集合；行号在当前 diff 中不存在（或 line=0）的批注
  // 不隐藏，统一放文件头，避免用户评完丢失。
  const presentLines = new Set<number>();
  for (const r of rows ?? []) if (r.newN !== undefined) presentLines.add(r.newN);
  const orphanComments = fileComments.filter((c) => c.line === 0 || !presentLines.has(c.line));
  const sentCount = fileComments.length - unsent.length;

  const openCommentComposer = (line: number, anchorText?: string): void => {
    setCommentLine(line);
    setCommentDraft('');
    setCommentFocusNonce((n) => n + 1);
    const mem = getOrCreateDiffViewMemory(sessionId, path, pathOpts);
    if (mem) {
      mem.commentDraft = {
        line,
        draft: '',
        ...(anchorText !== undefined ? { anchorText } : {}),
      };
    }
  };

  const updateCommentDraft = (next: string): void => {
    setCommentDraft(next);
    const mem = getOrCreateDiffViewMemory(sessionId, path, pathOpts);
    if (!mem || commentLine === null) return;
    mem.commentDraft = {
      ...(mem.commentDraft ?? {}),
      line: commentLine,
      draft: next,
    };
  };

  const cancelCommentComposer = (): void => {
    setCommentLine(null);
    setCommentDraft('');
    setCommentFocusNonce(0);
    const mem = peekDiffViewMemory(sessionId, path, pathOpts);
    if (mem) mem.commentDraft = null;
  };

  const submitComment = (line: number): void => {
    const body = commentDraft.trim();
    if (!body) return;
    useChatStore.getState().addDiffComment(sessionId, path, line, body);
    setCommentDraft('');
    setCommentLine(null);
    setCommentFocusNonce(0);
    const mem = peekDiffViewMemory(sessionId, path, pathOpts);
    if (mem) mem.commentDraft = null;
  };

  /** 一键发回 agent：统一走异步 deliverOrQueuePrompt，等待权威受理后才标 sent（失败保留 unsent 供重试）。 */
  const sendComments = async (): Promise<void> => {
    if (!unsent.length || sendingComments) return;
    setSendingComments(true);
    try {
      const prompt = buildDiffCommentsPrompt(path, unsent);
      const outcome = await useChatStore.getState().deliverOrQueuePrompt(sessionId, { text: prompt });
      if (outcome !== 'sent' && outcome !== 'queued') return;
      useChatStore.getState().markDiffCommentsSent(sessionId, unsent.map((c) => c.id));
    } finally {
      setSendingComments(false);
    }
  };

  const commentsForLine = (line: number): DiffComment[] => fileComments.filter((c) => c.line === line);

  /** 渲染一段行 + 锚定批注 + 行内 composer（hunk 与展开后的 gap 共用）。 */
  const renderRows = (list: Row[]): JSX.Element[] => list.map((r, ri) => {
    const anchor = r.newN;
    const lineComments = anchor === undefined ? [] : commentsForLine(anchor);
    return (
      <Fragment key={`${anchor ?? 'd'}-${ri}`}>
        <DiffRow row={r} hasComments={lineComments.length > 0} addCommentTitle={t('diffCommentAdd')} onAddComment={anchor === undefined ? undefined : () => openCommentComposer(anchor, r.text)} />
        {lineComments.map((c) => (
          <CommentCard key={c.id} comment={c} onDelete={() => useChatStore.getState().deleteDiffComment(sessionId, c.id)} />
        ))}
        {commentLine === anchor && (
          <CommentComposer
            value={commentDraft}
            onChange={updateCommentDraft}
            onCancel={cancelCommentComposer}
            onSubmit={() => submitComment(anchor!)}
            focusNonce={commentFocusNonce}
          />
        )}
      </Fragment>
    );
  });

  /** 两栏模式的批注渲染：改后侧渲染真实批注与输入框；改前侧渲染同构的不可见副本，
   *  只为占住同等高度——两栏纵向滚动同步要求两侧每一行严格等高。 */
  const paneCommentNodes = (list: DiffComment[], anchor: number, decorative: boolean, stale: boolean): JSX.Element => (
    <>
      {list.map((c) => (
        <CommentCard
          key={c.id}
          comment={c}
          stale={stale && c.line !== 0}
          indentClass={PANE_GUTTER_CLASS}
          onDelete={() => useChatStore.getState().deleteDiffComment(sessionId, c.id)}
        />
      ))}
      {commentLine === anchor && (
        <CommentComposer
          value={commentDraft}
          onChange={updateCommentDraft}
          onCancel={cancelCommentComposer}
          onSubmit={() => submitComment(anchor)}
          indentClass={PANE_GUTTER_CLASS}
          decorative={decorative}
          focusNonce={decorative ? 0 : commentFocusNonce}
        />
      )}
    </>
  );

  /** 两栏模式：渲染某一侧的一串对齐行；本侧没有内容的对齐行渲染斜纹占位行。
   *  批注锚定新文件行号，因此只会出现在改后侧。 */
  const renderPaneRows = (list: AlignedRow[], side: 'before' | 'after'): JSX.Element[] =>
    list.map((aligned, ri) => {
      const r = side === 'before' ? aligned.before : aligned.after;
      if (!r) return <FillerRow key={`filler-${ri}`} />;
      const anchor = side === 'after' ? r.newN : undefined;
      const lineComments = anchor === undefined ? [] : commentsForLine(anchor);
      const decorative = side === 'before';
      return (
        <Fragment key={`${side}-${anchor ?? 'd'}-${ri}`}>
          <DiffPaneRow
            row={r}
            side={side}
            hasComments={lineComments.length > 0}
            addCommentTitle={t('diffCommentAdd')}
            onAddComment={anchor === undefined ? undefined : () => openCommentComposer(anchor, r.text)}
          />
          {anchor !== undefined && (lineComments.length > 0 || commentLine === anchor) && (
            <div className={decorative ? 'invisible' : undefined} aria-hidden={decorative || undefined}>
              {paneCommentNodes(lineComments, anchor, decorative, false)}
            </div>
          )}
        </Fragment>
      );
    });

  /** 两栏模式：单侧 pane 正文（文件级批注 + hunk / 可展开 gap 段）。 */
  const renderPaneBody = (side: 'before' | 'after'): JSX.Element => {
    const decorative = side === 'before';
    return (
      <>
        {(orphanComments.length > 0 || commentLine === 0) && (
          <div
            className={`border-b border-line/60 px-2 py-1.5 ${decorative ? 'invisible' : ''}`}
            aria-hidden={decorative || undefined}
          >
            {paneCommentNodes(orphanComments, 0, decorative, true)}
          </div>
        )}
        {paneSegments !== null && paneSegments.length === 0 && (
          <div className={`px-3 py-8 text-center text-ink-faint ${decorative ? 'invisible' : ''}`} aria-hidden={decorative || undefined}>
            {t('diffNoChange')}
          </div>
        )}
        {paneSegments?.map((seg, si) =>
          seg.t === 'hunk' ? (
            <div key={si} {...(si === firstHunkIdx ? { 'data-first-hunk': true } : {})}>
              {renderPaneRows(seg.rows, side)}
            </div>
          ) : (
            <div key={si}>
              <button
                onClick={() => toggleGap(si)}
                className="flex w-full items-center gap-1 bg-bg-hover/50 px-2 py-0.5 text-left text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
              >
                <ChevronRight size={11} className={`shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`} />
                {t('diffUnmodifiedLines', { n: seg.rows.length })}
              </button>
              {expanded.has(si) && renderPaneRows(seg.rows, side)}
            </div>
          ),
        )}
      </>
    );
  };

  /** 面板内容区级等待按规范用 BrandHero；两栏模式下两栏共享同一个等待块。 */
  const loadingBlock = (
    <div className="flex min-h-0 w-full flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-ink-faint">
      <BrandHero size={48} />
      {t('loading')}
    </div>
  );

  const dataSig = data ? computeContentSignature(`${data.before ?? ''}\n\0${data.after ?? ''}`) : '';
  const scrollMem = peekDiffViewMemory(sessionId, path, pathOpts)?.scrollByLayout[layout];
  const scrollRestoreKey = `${sessionId}\0${diffKey}\0${layout}\0${dataSig}`;

  const savePaneScroll = useCallback(
    (targetLayout: DiffLayout, pane: 'body' | 'before' | 'after', pos: { top: number; left: number }) => {
      const mem = getOrCreateDiffViewMemory(sessionId, path, pathOpts);
      if (!mem) return;
      mem.scrollByLayout[targetLayout] = {
        ...mem.scrollByLayout[targetLayout],
        [pane]: { top: pos.top, left: pos.left },
      };
    },
    [sessionId, path, pathOpts],
  );

  const inlineScroll = useScrollPositionRestore({
    enabled: !hidden && !!data && layout === 'inline',
    restoreKey: scrollRestoreKey,
    scrollRef: bodyRef,
    savedPosition: scrollMem?.body ?? null,
    defaultPosition: null,
    onSave: (pos) => savePaneScroll('inline', 'body', pos),
  });

  const beforeScroll = useScrollPositionRestore({
    enabled: !hidden && !!data && layout !== 'inline',
    restoreKey: scrollRestoreKey,
    scrollRef: paneBeforeRef,
    savedPosition:
      scrollMem?.before ?? (scrollMem?.after ? { top: scrollMem.after.top, left: 0 } : null),
    defaultPosition: null,
    onSave: (pos) => savePaneScroll(layout, 'before', pos),
  });

  const afterScroll = useScrollPositionRestore({
    enabled: !hidden && !!data && layout !== 'inline',
    restoreKey: scrollRestoreKey,
    scrollRef: paneAfterRef,
    savedPosition:
      scrollMem?.after ?? (scrollMem?.before ? { top: scrollMem.before.top, left: 0 } : null),
    defaultPosition: null,
    onSave: (pos) => savePaneScroll(layout, 'after', pos),
  });

  // 打开（或重取、切换布局）后仅在当前布局无已保存滚动记忆时定位到第一个改动块；展开/收起 gap 不触发。
  useEffect(() => {
    if (!data || hidden) return;
    const saved = peekDiffViewMemory(sessionId, path, pathOpts)?.scrollByLayout[layout];
    const hasSaved = layout === 'inline' ? !!saved?.body : !!(saved?.before || saved?.after);
    if (hasSaved) return;
    const panes = layout === 'inline' ? [bodyRef.current] : [paneBeforeRef.current, paneAfterRef.current];
    for (const pane of panes) pane?.querySelector('[data-first-hunk]')?.scrollIntoView({ block: 'nearest' });
  }, [data, layout, hidden, sessionId, path, pathOpts]);

  // 两栏模式：两侧纵向滚动同步（VS Code 同款；横向滚动各自独立，方便同一行里
  // 对比两种缩进）。对齐行模型保证两侧等高，scrollTop 直接对拷即可；值相等就
  // 跳过，于是对拷触发的 scroll 事件不会来回反弹。
  useEffect(() => {
    if (layout === 'inline' || hidden) return;
    const before = paneBeforeRef.current;
    const after = paneAfterRef.current;
    if (!before || !after) return;
    const link = (
      src: HTMLDivElement,
      dst: HTMLDivElement,
      srcApi: typeof beforeScroll,
      dstApi: typeof afterScroll,
    ) => (): void => {
      if (dst.scrollTop !== src.scrollTop) {
        if (!srcApi.controller.isActive()) dstApi.preempt();
        dst.scrollTop = src.scrollTop;
      }
    };
    const onBefore = link(before, after, beforeScroll, afterScroll);
    const onAfter = link(after, before, afterScroll, beforeScroll);
    before.addEventListener('scroll', onBefore, { passive: true });
    after.addEventListener('scroll', onAfter, { passive: true });
    return () => {
      before.removeEventListener('scroll', onBefore);
      after.removeEventListener('scroll', onAfter);
    };
  }, [layout, data, hidden, beforeScroll, afterScroll]);

  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      const mem = getOrCreateDiffViewMemory(sessionId, path, pathOpts);
      if (mem) {
        mem.expandedGaps = [...next];
        mem.expanded = next.size > 0;
      }
      return next;
    });

  const chooseLayout = (next: DiffLayout): void => {
    setLayout(next);
    writeUiPreference('diffLayout', next);
  };

  const layoutButtonClass = (id: DiffLayout): string =>
    `rounded p-0.5 transition ${layout === id ? 'bg-bg-active text-ink' : 'text-ink-faint hover:bg-bg-active hover:text-ink'}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={headerRef} data-diff-header="" className="flex min-w-0 shrink-0 items-center gap-2 overflow-clip border-b border-line px-3 py-2">
        {showListToggle && onShowList && (
          <Tip content={listCollapsed ? formatShortcutText(t('wsExpandChangesList')) : t('wsShowChangesList')}>
            <button
              type="button"
              data-action="diff-show-list"
              aria-label={t('wsShowChangesList')}
              onClick={onShowList}
              className="shrink-0 rounded-md p-1 text-ink-soft transition hover:bg-bg-active hover:text-ink"
            >
              <PanelLeftOpen size={14} />
            </button>
          </Tip>
        )}
        {/* 截断只发生在弱化目录前缀，文件名不足时再省略（与 ChangesList 同组件同口径） */}
        <span className="min-w-0 flex-1 text-ui font-medium">
          <FileLabel path={path} name={name} root={root} showRootName={showRootName} />
        </span>
        {compact ? (
          <>
            <DiffMoreMenu
              hidden={hidden}
              gitState={gitState}
              adds={adds}
              dels={dels}
              layout={layout}
              canRevert={canRevert}
              hasAfterFile={data !== null && data.after !== null}
              unsentCount={unsent.length}
              sentCount={sentCount}
              sendingComments={sendingComments}
              onChooseLayout={chooseLayout}
              onAddFileComment={() => openCommentComposer(0)}
              onSendComments={() => void sendComments()}
              onClearSent={() => useChatStore.getState().clearSentDiffComments(sessionId, path)}
              onOpenFullFile={() => void requestFilePreviewWithFeedback(sessionId, path)}
              onRevert={onRevert}
            />
            <Tip content={t('close')}>
              <button
                type="button"
                data-action="diff-close"
                aria-label={t('close')}
                onClick={onClose}
                className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
              >
                <X size={14} />
              </button>
            </Tip>
          </>
        ) : (
          <>
            {gitState === 'committed' && (
              <Tip content={t('wsCommittedTip')}>
                <span className="shrink-0 rounded bg-ok/10 px-1.5 py-0.5 text-[10px] font-medium text-ok">
                  {t('wsCommittedFile')}
                </span>
              </Tip>
            )}
            {gitState === 'partial' && (
              <Tip content={t('changesPartialTip')}>
                <span className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1.5 py-0.5 text-[10px] text-ink-faint">
                  {t('changesPartialChip')}
                </span>
              </Tip>
            )}
            {gitState === 'staged' && (
              <Tip content={t('changesStagedTip')}>
                <span className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1.5 py-0.5 text-[10px] text-ink-faint">
                  {t('changesStagedChip')}
                </span>
              </Tip>
            )}
            {gitState === 'ignored' && (
              <Tip content={t('changesIgnoredTip')}>
                <span className="shrink-0 rounded border border-line/60 bg-bg-input/40 px-1.5 py-0.5 text-[10px] text-ink-faint">
                  {t('changesIgnoredChip')}
                </span>
              </Tip>
            )}
            <span className="shrink-0 font-mono text-[11px] text-ok">+{adds}</span>
            <span className="shrink-0 font-mono text-[11px] text-err">−{dels}</span>
            {/* 布局切换（对标 VS Code diff 的 Inline / Side by Side）：选择跨会话记忆 */}
            <div className="flex shrink-0 items-center gap-0.5 rounded-md border border-line p-0.5">
              <Tip content={t('diffLayoutInline')}>
                <button data-diff-layout="inline" aria-pressed={layout === 'inline'} onClick={() => chooseLayout('inline')} className={layoutButtonClass('inline')}>
                  <AlignJustify size={12} />
                </button>
              </Tip>
              <Tip content={t('diffLayoutSide')}>
                <button data-diff-layout="side" aria-pressed={layout === 'side'} onClick={() => chooseLayout('side')} className={layoutButtonClass('side')}>
                  <Columns2 size={12} />
                </button>
              </Tip>
              <Tip content={t('diffLayoutStack')}>
                <button data-diff-layout="stack" aria-pressed={layout === 'stack'} onClick={() => chooseLayout('stack')} className={layoutButtonClass('stack')}>
                  <Rows2 size={12} />
                </button>
              </Tip>
            </div>
            {/* 文件级批注（line=0）：对整份改动写总评 */}
            <Tip content={t('diffCommentAddFile')}>
              <button
                onClick={() => openCommentComposer(0)}
                className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
              >
                <MessageSquarePlus size={13} />
              </button>
            </Tip>
            {unsent.length > 0 && (
              <Tip content={t('diffCommentsSend')}>
                <button
                  onClick={() => void sendComments()}
                  disabled={sendingComments}
                  className="flex shrink-0 items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent/25 disabled:opacity-40"
                >
                  <Send size={11} />
                  {unsent.length}
                </button>
              </Tip>
            )}
            {sentCount > 0 && (
              <Tip content={t('diffCommentsClearSent')}>
                <button
                  onClick={() => useChatStore.getState().clearSentDiffComments(sessionId, path)}
                  className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
                >
                  <Trash2 size={12} />
                </button>
              </Tip>
            )}
            {/* 查看完整文件：切文件 tab 预览（deleted 文件磁盘上不存在，无此入口） */}
            {data !== null && data.after !== null && (
              <Tip content={t('diffOpenFullFile')}>
                <button
                  onClick={() => void requestFilePreviewWithFeedback(sessionId, path)}
                  className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
                >
                  <FileCode size={13} />
                </button>
              </Tip>
            )}
            {canRevert && (
              <Tip content={t('wsRevertFileTitle')}>
                <button
                  onClick={onRevert}
                  className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-err"
                >
                  <RotateCcw size={13} />
                </button>
              </Tip>
            )}
            <Tip content={t('close')}><button data-action="diff-close" onClick={onClose} className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink">
              <X size={14} />
            </button></Tip>
          </>
        )}
      </div>
      {gitState === 'partial' && (
        <div className="shrink-0 border-b border-line/60 bg-bg-panel/60 px-3 py-1.5 text-[11px] text-ink-soft">
          {t('changesPartialTip')}
        </div>
      )}
      {gitState === 'ignored' && (
        <div className="shrink-0 border-b border-line/60 bg-bg-panel/60 px-3 py-1.5 text-[11px] text-ink-soft">
          {t('changesIgnoredTip')}
        </div>
      )}
      {layout === 'inline' ? (
        <div ref={bodyRef} onScroll={() => inlineScroll.onScroll()} className="min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-5">
          {segments === null ? loadingBlock : (
            <>
              {/* 文件级批注 + 锚定行已消失的批注（不丢数据） */}
              {(orphanComments.length > 0 || commentLine === 0) && (
                <div className="border-b border-line/60 px-2 py-1.5">
                  {orphanComments.map((c) => (
                    <CommentCard
                      key={c.id}
                      comment={c}
                      stale={c.line !== 0}
                      indentClass={INLINE_GUTTER_CLASS}
                      onDelete={() => useChatStore.getState().deleteDiffComment(sessionId, c.id)}
                    />
                  ))}
                  {commentLine === 0 && (
                    <CommentComposer
                      value={commentDraft}
                      onChange={updateCommentDraft}
                      onCancel={cancelCommentComposer}
                      onSubmit={() => submitComment(0)}
                      indentClass={INLINE_GUTTER_CLASS}
                      focusNonce={commentFocusNonce}
                    />
                  )}
                </div>
              )}
              {segments.length === 0 ? (
                <div className="px-3 py-8 text-center text-ink-faint">{t('diffNoChange')}</div>
              ) : (
                segments.map((seg, si) =>
                  seg.t === 'hunk' ? (
                    <div key={si} {...(si === firstHunkIdx ? { 'data-first-hunk': true } : {})}>
                      {renderRows(seg.rows)}
                    </div>
                  ) : (
                    <div key={si}>
                      <button
                        onClick={() => toggleGap(si)}
                        className="flex w-full items-center gap-1 bg-bg-hover/50 px-2 py-0.5 text-left text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
                      >
                        <ChevronRight size={11} className={`shrink-0 transition-transform ${expanded.has(si) ? 'rotate-90' : ''}`} />
                        {t('diffUnmodifiedLines', { n: seg.rows.length })}
                      </button>
                      {expanded.has(si) && renderRows(seg.rows)}
                    </div>
                  ),
                )
              )}
            </>
          )}
        </div>
      ) : (
        <div className={`flex min-h-0 flex-1 ${layout === 'side' ? 'flex-row' : 'flex-col'}`}>
          {paneSegments === null ? loadingBlock : (
            <>
              <div ref={paneBeforeRef} onScroll={() => beforeScroll.onScroll()} className={PANE_SCROLL_CLASS} data-diff-pane="before">{renderPaneBody('before')}</div>
              {/* 中缝：左右模式竖线 / 上下模式横线 */}
              <div className={layout === 'side' ? 'w-px shrink-0 bg-line' : 'h-px shrink-0 bg-line'} />
              <div ref={paneAfterRef} onScroll={() => afterScroll.onScroll()} className={PANE_SCROLL_CLASS} data-diff-pane="after">{renderPaneBody('after')}</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function DiffMoreMenu({
  hidden,
  gitState,
  adds,
  dels,
  layout,
  canRevert,
  hasAfterFile,
  unsentCount,
  sentCount,
  sendingComments,
  onChooseLayout,
  onAddFileComment,
  onSendComments,
  onClearSent,
  onOpenFullFile,
  onRevert,
}: {
  hidden: boolean;
  gitState?: ChangeGitState;
  adds: number;
  dels: number;
  layout: DiffLayout;
  canRevert: boolean;
  hasAfterFile: boolean;
  unsentCount: number;
  sentCount: number;
  sendingComments: boolean;
  onChooseLayout: (layout: DiffLayout) => void;
  onAddFileComment: () => void;
  onSendComments: () => void;
  onClearSent: () => void;
  onOpenFullFile: () => void;
  onRevert: () => void;
}): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);
  const close = (): void => setOpen(false);
  const run = (fn: () => void) => () => {
    close();
    fn();
  };
  const item = (
    action: string,
    label: string,
    icon: JSX.Element,
    onClick: () => void,
    disabled = false,
  ): JSX.Element => (
    <button
      type="button"
      role="menuitem"
      data-action={action}
      disabled={disabled}
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-ink transition hover:bg-bg-hover disabled:cursor-default disabled:opacity-40"
    >
      <span className="flex w-4 shrink-0 items-center justify-center text-ink-soft">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );

  return (
    <>
      <Tip content={t('moreActions')}>
        <button
          ref={triggerRef}
          type="button"
          data-action="diff-more-menu"
          aria-label={t('moreActions')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={`shrink-0 rounded-md p-1 transition hover:bg-bg-active hover:text-ink ${open ? 'text-ink' : 'text-ink-faint'}`}
        >
          <MoreHorizontal size={14} />
        </button>
      </Tip>
      <PopoverSurface
        open={menuOpen}
        leaving={leaving}
        anchorRef={triggerRef}
        align="bottom-end"
        gap={4}
        fitViewport
        z="z-20"
        backdropZ="z-10"
        onDismiss={close}
        source="diffMore"
        className="max-h-[min(70vh,var(--popover-avail-h,70vh))] w-max min-w-44 max-w-[min(18rem,calc(100vw-16px))] overflow-y-auto overscroll-contain scroll-quiet rounded-[14px] border border-line/70 bg-bg-input p-1.5 shadow-xl"
      >
        <div data-menu="diff-more" role="menu" aria-label={t('moreActions')}>
          {gitState && (
            <div className="px-2 py-1 text-[11px] text-ink-faint">
              {gitState === 'committed'
                ? t('wsCommittedFile')
                : gitState === 'partial'
                  ? t('changesPartialChip')
                  : gitState === 'staged'
                    ? t('changesStagedChip')
                    : t('changesIgnoredChip')}
            </div>
          )}
          <div className="flex items-center gap-2 px-2 py-1 font-mono text-[11px]">
            <span className="text-ok">+{adds}</span>
            <span className="text-err">−{dels}</span>
          </div>
          <div className="my-1 border-t border-line/50" />
          <button
            type="button"
            role="menuitemradio"
            aria-checked={layout === 'inline'}
            data-action="diff-more-layout-inline"
            data-diff-layout="inline"
            onClick={run(() => onChooseLayout('inline'))}
            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition hover:bg-bg-hover ${layout === 'inline' ? 'bg-bg-active text-ink' : 'text-ink-soft'}`}
          >
            <AlignJustify size={12} />
            <span>{t('diffLayoutInline')}</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={layout === 'side'}
            data-action="diff-more-layout-side"
            data-diff-layout="side"
            onClick={run(() => onChooseLayout('side'))}
            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition hover:bg-bg-hover ${layout === 'side' ? 'bg-bg-active text-ink' : 'text-ink-soft'}`}
          >
            <Columns2 size={12} />
            <span>{t('diffLayoutSide')}</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={layout === 'stack'}
            data-action="diff-more-layout-stack"
            data-diff-layout="stack"
            onClick={run(() => onChooseLayout('stack'))}
            className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition hover:bg-bg-hover ${layout === 'stack' ? 'bg-bg-active text-ink' : 'text-ink-soft'}`}
          >
            <Rows2 size={12} />
            <span>{t('diffLayoutStack')}</span>
          </button>
          <div className="my-1 border-t border-line/50" />
          {item('diff-more-comment-file', t('diffCommentAddFile'), <MessageSquarePlus size={13} />, run(onAddFileComment))}
          {unsentCount > 0 && item(
            'diff-more-send-comments',
            t('diffCommentsSend'),
            sendingComments ? <BrandSpinner size={13} color="var(--accent)" /> : <Send size={12} />,
            run(onSendComments),
            sendingComments,
          )}
          {sentCount > 0 && item('diff-more-clear-sent', t('diffCommentsClearSent'), <Trash2 size={12} />, run(onClearSent))}
          {hasAfterFile && item('diff-more-full-file', t('diffOpenFullFile'), <FileCode size={13} />, run(onOpenFullFile))}
          {canRevert && item('diff-more-revert', t('wsRevertFileTitle'), <RotateCcw size={13} />, run(onRevert))}
        </div>
      </PopoverSurface>
    </>
  );
}

function DiffRow({ row: r, hasComments, onAddComment, addCommentTitle }: { row: Row; hasComments: boolean; onAddComment?: () => void; addCommentTitle: string }): JSX.Element {
  // 行号/标记 gutter 在横向滚动时固定：先垫不透明 bg-bg-panel 挡住穿过的代码，
  // 再叠一层与行色一致的半透明淡染（bg-ok/10 等）保持视觉连续——直接把淡染当
  // gutter 背景是半透明的，代码会透出来与行号重叠。
  const tint = r.t === 'add' ? 'bg-ok/10' : r.t === 'del' ? 'bg-err/10' : '';
  return (
    <div className={`group flex w-max min-w-full whitespace-pre ${r.t === 'add' ? 'bg-ok/10' : r.t === 'del' ? 'bg-err/10' : ''}`}>
      <span className="sticky left-0 z-10 flex shrink-0 bg-bg pl-2">
        {tint && <span aria-hidden className={`pointer-events-none absolute inset-0 ${tint}`} />}
        <span className="relative w-9 shrink-0 select-none pr-2 text-right text-ink-faint/70">{r.oldN ?? ''}</span>
        <span className="relative flex w-9 shrink-0 select-none items-center justify-end gap-0.5 pr-1 text-right text-ink-faint/70">
          <span>{r.newN ?? ''}</span>
          {onAddComment && (
            <Tip content={addCommentTitle}>
              <button
                onClick={onAddComment}
                className={`shrink-0 rounded transition ${
                  hasComments
                    ? 'text-accent opacity-100'
                    : 'text-ink-faint opacity-0 hover:bg-bg-active hover:text-ink group-hover:opacity-100'
                }`}
              >
                <MessageSquarePlus size={10} />
              </button>
            </Tip>
          )}
        </span>
        <span className={`relative w-3 shrink-0 select-none ${r.t === 'add' ? 'text-ok' : r.t === 'del' ? 'text-err' : 'text-transparent'}`}>
          {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
        </span>
      </span>
      <span className="shrink-0 pr-2">{r.text || ' '}</span>
    </div>
  );
}

/** 两栏模式：本侧没有对应行的占位行（对角斜纹填充），维持两栏逐行等高。 */
function FillerRow(): JSX.Element {
  return <div className="diff-filler h-5 w-max min-w-full" />;
}

/** 两栏模式的单侧行：只显示本侧行号（改前 = 旧行号，改后 = 新行号）。
 *  gutter = pl-2 + 行号 w-9 + 标记 w-3 + 批注槽 w-4 = 72px，两侧同宽保证代码列对齐。 */
function DiffPaneRow({
  row: r,
  side,
  hasComments,
  onAddComment,
  addCommentTitle,
}: {
  row: Row;
  side: 'before' | 'after';
  hasComments: boolean;
  onAddComment?: () => void;
  addCommentTitle: string;
}): JSX.Element {
  const tint = r.t === 'add' ? 'bg-ok/10' : r.t === 'del' ? 'bg-err/10' : '';
  const n = side === 'before' ? r.oldN : r.newN;
  return (
    <div className={`group flex h-5 w-max min-w-full whitespace-pre ${tint}`}>
      <span className="sticky left-0 z-10 flex shrink-0 items-center bg-bg pl-2">
        {tint && <span aria-hidden className={`pointer-events-none absolute inset-0 ${tint}`} />}
        <span className="relative w-9 shrink-0 select-none pr-2 text-right text-ink-faint/70">{n ?? ''}</span>
        <span className={`relative w-3 shrink-0 select-none ${r.t === 'add' ? 'text-ok' : r.t === 'del' ? 'text-err' : 'text-transparent'}`}>
          {r.t === 'add' ? '+' : r.t === 'del' ? '-' : ' '}
        </span>
        <span className="relative flex w-4 shrink-0 items-center justify-center">
          {onAddComment && (
            <Tip content={addCommentTitle}>
              <button
                onClick={onAddComment}
                className={`shrink-0 rounded transition ${
                  hasComments
                    ? 'text-accent opacity-100'
                    : 'text-ink-faint opacity-0 hover:bg-bg-active hover:text-ink group-hover:opacity-100'
                }`}
              >
                <MessageSquarePlus size={10} />
              </button>
            </Tip>
          )}
        </span>
      </span>
      <span className="shrink-0 pr-2">{r.text || ' '}</span>
    </div>
  );
}

/** 行批注卡：左缘品牌金竖线，已发送标 sentAt，可单独删除。 */
function CommentCard({
  comment,
  onDelete,
  stale = false,
  indentClass = INLINE_GUTTER_CLASS,
}: {
  comment: DiffComment;
  onDelete: () => void;
  stale?: boolean;
  indentClass?: string;
}): JSX.Element {
  const t = useT();
  return (
    <div className={`mb-1 ${indentClass} rounded-r-md border-l-2 border-accent/60 bg-bg-panel px-2 py-1 font-sans`}>
      <div className="flex items-center gap-1.5 text-[10.5px] text-ink-faint">
        <span className="font-mono">{comment.line > 0 ? `L${comment.line}` : t('diffCommentFileScope')}</span>
        {comment.sentAt ? (
          <span className="rounded bg-ok/10 px-1 text-ok">{t('diffCommentSent')}</span>
        ) : (
          <span className="rounded bg-warn/10 px-1 text-warn">{t('diffCommentUnsent')}</span>
        )}
        {stale && <span className="text-ink-faint/70">{t('diffCommentStale')}</span>}
        <Tip content={t('diffCommentDelete')}>
          <button
            onClick={onDelete}
            className="ml-auto rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-err"
          >
            <Trash2 size={11} />
          </button>
        </Tip>
      </div>
      <div className="mt-0.5 whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-ink-soft">{comment.body}</div>
    </div>
  );
}

/** 行内批注输入框：Enter 提交、Shift+Enter 换行、Esc 取消。 */
function CommentComposer({
  value,
  onChange,
  onCancel,
  onSubmit,
  indentClass = INLINE_GUTTER_CLASS,
  decorative = false,
  focusNonce = 0,
}: {
  value: string;
  onChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  indentClass?: string;
  /** 改前侧的等高占位副本：不可见、不抢焦点（真实输入框只在改后侧）。 */
  decorative?: boolean;
  /** 仅用户主动打开输入框时递增聚焦；恢复草稿保持 0 不抢焦点。 */
  focusNonce?: number;
}): JSX.Element {
  const t = useT();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!decorative && focusNonce > 0) {
      textareaRef.current?.focus();
    }
  }, [decorative, focusNonce]);
  return (
    <div className={`mb-1 ${indentClass} rounded-md border border-line bg-bg-panel p-1.5 font-sans`}>
      <textarea
        ref={textareaRef}
        tabIndex={decorative ? -1 : undefined}
        value={value}
        placeholder={t('diffCommentPlaceholder')}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            onSubmit();
          }
        }}
        className="min-h-12 w-full resize-y rounded-md border border-line bg-bg-input px-2 py-1 text-[11.5px] leading-relaxed text-ink outline-none focus:border-accent"
      />
      <div className="mt-1 flex justify-end gap-1.5">
        <button
          onClick={onCancel}
          className="rounded-md px-2 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {t('cancel')}
        </button>
        <button
          onClick={onSubmit}
          disabled={!value.trim()}
          className="rounded-md bg-accent px-2.5 py-0.5 text-[11px] font-medium text-white transition hover:opacity-90 disabled:opacity-40"
        >
          {t('diffCommentSubmit')}
        </button>
      </div>
    </div>
  );
}
