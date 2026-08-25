/**
 * DiffView — before/after 行级对照（见同类 StructuredDiff：
 * LCS 回溯出增/删/上下文行，红/绿着色的统一 diff）。数据来自主进程
 * ChangeTracker 的编辑前基线 vs 当前磁盘内容。超大文件降级为纯统计。
 *
 * 聚焦渲染（codex「N unmodified lines」样式）：foldRows 把行序列折成
 * hunk（改动块 + 上下 3 行）与 gap（未改动区），gap 默认折叠为可展开
 * 灰条，大文件不再整文件平铺；打开后滚动定位到第一个改动块。
 * 头部「查看完整文件」复用 chatStore.requestFilePreview 链路（切文件
 * tab + 打开预览，WorkspacePanel 消费信号后自动关掉本 diff）。
 */

import { Fragment, useEffect, useRef, useState } from 'react';
import { ChevronRight, FileCode, MessageSquarePlus, RotateCcw, Send, Trash2, X } from 'lucide-react';

import type { SessionChangeDiff } from '@shared/ipc';
import type { DiffComment } from '@shared/types';
import { buildDiffCommentsPrompt, unsentDiffComments } from '@shared/diffComments';
import { BrandHero } from '../brand';
import { FileLabel } from '../changedFilePath';
import { useChatStore } from '../../store/chatStore';
import { useT } from '../../i18n';
import { buildRows, foldRows, type Row } from './diffRows';
import { Tip } from '../Tip';


/** zustand selector 返回稳定空数组，避免每次渲染新引用触发订阅风暴。 */
const NO_DIFF_COMMENTS: DiffComment[] = [];

export default function DiffView({
  sessionId,
  path,
  nonce,
  canRevert = true,
  root,
  showRootName,
  onClose,
  onRevert,
}: {
  sessionId: string;
  path: string;
  nonce: number;
  /** 已接受文件只读查看 diff，隐藏回退按钮。 */
  canRevert?: boolean;
  /** 归属 workspace 根 — header 目录前缀口径与 ChangesList 一致。 */
  root: string;
  /** 多根 workspace：目录前缀补 root 名。 */
  showRootName?: boolean;
  onClose: () => void;
  onRevert: () => void;
}): JSX.Element {
  const t = useT();
  const [data, setData] = useState<SessionChangeDiff | null>(null);
  // 展开的 gap 段（按段下标记）；数据重取后重置回折叠态。
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // diff 行批注：当前文件 + 当前会话；行内 composer 一次只开一行。
  const allComments = useChatStore((s) => s.diffComments[sessionId] ?? NO_DIFF_COMMENTS);
  const fileComments = allComments.filter((c) => c.path === path);
  const unsent = unsentDiffComments(fileComments).sort((a, b) => a.line - b.line || a.createdAt - b.createdAt);
  const [commentLine, setCommentLine] = useState<number | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [sendingComments, setSendingComments] = useState(false);

  // 切文件/重新打开后复位行内 composer。
  useEffect(() => {
    setCommentLine(null);
    setCommentDraft('');
  }, [path]);

  useEffect(() => {
    let alive = true;
    void window.cyberslots.sessionChangesDiff(sessionId, path).then((d) => {
      if (alive) {
        setData(d);
        setExpanded(new Set());
      }
    });
    return () => {
      alive = false;
    };
  }, [sessionId, path, nonce]);

  const name = path.split(/[\\/]/).pop() ?? path;
  const rows = data ? buildRows(data.before, data.after) : null;
  const segments = rows ? foldRows(rows) : null;
  const adds = rows?.reduce((n, r) => n + (r.t === 'add' ? 1 : 0), 0) ?? 0;
  const dels = rows?.reduce((n, r) => n + (r.t === 'del' ? 1 : 0), 0) ?? 0;
  const firstHunkIdx = segments?.findIndex((s) => s.t === 'hunk') ?? -1;

  // 批注锚定的新文件行号集合；行号在当前 diff 中不存在（或 line=0）的批注
  // 不隐藏，统一放文件头，避免用户评完丢失。
  const presentLines = new Set<number>();
  for (const r of rows ?? []) if (r.newN !== undefined) presentLines.add(r.newN);
  const orphanComments = fileComments.filter((c) => c.line === 0 || !presentLines.has(c.line));
  const sentCount = fileComments.length - unsent.length;

  const submitComment = (line: number): void => {
    const body = commentDraft.trim();
    if (!body) return;
    useChatStore.getState().addDiffComment(sessionId, path, line, body);
    setCommentDraft('');
    setCommentLine(null);
  };

  /** 一键发回 agent：空闲直接发送，忙碌进现有 FIFO 队列（重启不丢）。 */
  const sendComments = async (): Promise<void> => {
    if (!unsent.length || sendingComments) return;
    setSendingComments(true);
    try {
      const prompt = buildDiffCommentsPrompt(path, unsent);
      const meta = useChatStore.getState().sessions.find((m) => m.id === sessionId);
      const busy =
        (!!meta &&
          (meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting')) ||
        !!useChatStore.getState().sending[sessionId] ||
        !!useChatStore.getState().dispatching[sessionId];
      if (busy) {
        useChatStore.getState().enqueueTo(sessionId, prompt);
      } else {
        try {
          await useChatStore.getState().sendPromptTo(sessionId, prompt);
        } catch {
          // 发送失败不标 sentAt，用户可直接重试。
          return;
        }
      }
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
        <DiffRow row={r} hasComments={lineComments.length > 0} addCommentTitle={t('diffCommentAdd')} onAddComment={anchor === undefined ? undefined : () => { setCommentLine(anchor); setCommentDraft(''); }} />
        {lineComments.map((c) => (
          <CommentCard key={c.id} comment={c} onDelete={() => useChatStore.getState().deleteDiffComment(sessionId, c.id)} />
        ))}
        {commentLine === anchor && (
          <CommentComposer
            value={commentDraft}
            onChange={setCommentDraft}
            onCancel={() => setCommentLine(null)}
            onSubmit={() => submitComment(anchor!)}
          />
        )}
      </Fragment>
    );
  });

  // 打开（或重取）后滚动定位到第一个改动块；展开/收起 gap 不触发（data 未变）。
  useEffect(() => {
    if (!data) return;
    bodyRef.current?.querySelector('[data-first-hunk]')?.scrollIntoView({ block: 'nearest' });
  }, [data]);

  const toggleGap = (idx: number): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        {/* 文件名恒完整从左起：截断只发生在弱化目录前缀（与 ChangesList 同组件同口径） */}
        <span className="min-w-0 flex-1 text-ui font-medium">
          <FileLabel path={path} name={name} root={root} showRootName={showRootName} />
        </span>
        <span className="font-mono text-[11px] text-ok">+{adds}</span>
        <span className="relative top-[0.2px] font-mono text-[11px] text-err">-{dels}</span>
        {/* 文件级批注（line=0）：对整份改动写总评 */}
        <Tip content={t('diffCommentAddFile')}>
          <button
            onClick={() => { setCommentLine(0); setCommentDraft(''); }}
            className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
          >
            <MessageSquarePlus size={13} />
          </button>
        </Tip>
        {unsent.length > 0 && (
          <Tip content={t('diffCommentsSend')}>
            <button
              onClick={() => void sendComments()}
              disabled={sendingComments}
              className="flex items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[11px] font-medium text-accent transition hover:bg-accent/25 disabled:opacity-40"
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
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
            >
              <Trash2 size={12} />
            </button>
          </Tip>
        )}
        {/* 查看完整文件：切文件 tab 预览（deleted 文件磁盘上不存在，无此入口） */}
        {data !== null && data.after !== null && (
          <Tip content={t('diffOpenFullFile')}>
            <button
              onClick={() => useChatStore.getState().requestFilePreview(sessionId, path)}
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink"
            >
              <FileCode size={13} />
            </button>
          </Tip>
        )}
        {canRevert && (
          <Tip content={t('wsRevertFileTitle')}>
            <button
              onClick={onRevert}
              className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-err"
            >
              <RotateCcw size={13} />
            </button>
          </Tip>
        )}
        <Tip content={t('close')}><button onClick={onClose} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-active hover:text-ink">
          <X size={14} />
        </button></Tip>
      </div>
      <div ref={bodyRef} className="min-h-0 flex-1 overflow-auto font-mono text-[11.5px] leading-5">
        {segments === null ? (
          <div className="flex flex-col items-center justify-center gap-2 px-3 py-8 text-ink-faint">
            {/* 面板内容区级等待按规范用 BrandHero */}
            <BrandHero size={48} />
            {t('loading')}
          </div>
        ) : (
          <>
            {/* 文件级批注 + 锚定行已消失的批注（不丢数据） */}
            {(orphanComments.length > 0 || commentLine === 0) && (
              <div className="border-b border-line/60 px-2 py-1.5">
                {orphanComments.map((c) => (
                  <CommentCard
                    key={c.id}
                    comment={c}
                    stale={c.line !== 0}
                    onDelete={() => useChatStore.getState().deleteDiffComment(sessionId, c.id)}
                  />
                ))}
                {commentLine === 0 && (
                  <CommentComposer
                    value={commentDraft}
                    onChange={setCommentDraft}
                    onCancel={() => setCommentLine(null)}
                    onSubmit={() => submitComment(0)}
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
    </div>
  );
}

function DiffRow({ row: r, hasComments, onAddComment, addCommentTitle }: { row: Row; hasComments: boolean; onAddComment?: () => void; addCommentTitle: string }): JSX.Element {
  // 行号/标记 gutter 在横向滚动时固定：先垫不透明 bg-bg-panel 挡住穿过的代码，
  // 再叠一层与行色一致的半透明淡染（bg-ok/10 等）保持视觉连续——直接把淡染当
  // gutter 背景是半透明的，代码会透出来与行号重叠。
  const tint = r.t === 'add' ? 'bg-ok/10' : r.t === 'del' ? 'bg-err/10' : '';
  return (
    <div className={`group flex w-max min-w-full whitespace-pre ${r.t === 'add' ? 'bg-ok/10' : r.t === 'del' ? 'bg-err/10' : ''}`}>
      <span className="sticky left-0 z-10 flex shrink-0 bg-bg-panel pl-2">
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

/** 行批注卡：左缘品牌金竖线，已发送标 sentAt，可单独删除。 */
function CommentCard({ comment, onDelete, stale = false }: { comment: DiffComment; onDelete: () => void; stale?: boolean }): JSX.Element {
  const t = useT();
  return (
    <div className="mb-1 ml-[92px] rounded-r-md border-l-2 border-accent/60 bg-bg-panel px-2 py-1 font-sans">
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
}: {
  value: string;
  onChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <div className="mb-1 ml-[92px] rounded-md border border-line bg-bg-panel p-1.5 font-sans">
      <textarea
        autoFocus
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
