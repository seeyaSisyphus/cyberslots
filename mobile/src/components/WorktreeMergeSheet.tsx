/**
 * WorktreeMergeSheet — 手机端 worktree 合流抽屉（桌面 WorktreeMergePanel 的移动端同构）。
 *
 * git 是唯一状态机：打开即 worktree.mergePrecheck，之后每个动作（apply/abort/finalize）
 * 完成都重新 precheck，抽屉不持有自己的持久状态；AI 派发（提交/解冲突）成功即关抽屉，
 * 反馈移交会话页 rails 行条的 busy 态与回合自身通道。
 * 状态机按 precheck 数据驱动：
 *   loading → conflict（mergeInProgress）→ dirty → nothing（nothingToMerge / 全部已并入）
 *   → blocked（baseMissing/branchSwitched/checkoutMissing/baseDirtyFiles）→ merge。
 * dirty 态常显提交标题输入框（输入类弹层禁遮罩关闭 dismissable=false），双路径：
 *   「立即提交」= worktree.quickCommit 程序化纯 git 路径（标题必填，瞬时不经引擎）；
 *   「让 AI 提交」= mergeDispatch kind=commit（标题仅单脏仓注入，留空 AI 自拟）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, GitMerge, Info, Minus, X } from 'lucide-react';

import type {
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheckEntry,
  WorktreeMergePrecheckRpcResult,
  WorktreeQuickCommitResult,
} from '../rpc/protocol';
import { rpcErrorMessage } from '../rpc/errors';
import { client, useRemoteStore } from '../store/remoteStore';
import { useT, t as tg } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { baseName } from '@shared/format';
import { appendDraftText } from '@shared/text';
import { parseWorktreeErrorBody, stripCodePrefix } from '@shared/worktreeMergeError';
import { BrandHero } from './BrandHero';
import { useWorktreeMergeController, worktreeEntryKey } from '@shared-ui/hooks/useWorktreeMergeController';

const entryKey = worktreeEntryKey;

type TFn = ReturnType<typeof useT>;

/** 文件清单：容器内独立滚动 + 全量渲染（dirty/conflict/unresolved 动辄几十上百条，
 *  截断成样本会让「+N」之后的文件永远看不到；限高保证提交标题与动作钮常驻可见）。 */
function FileList({ files, tone, maxClass }: { files: string[]; tone?: string; maxClass?: string }): JSX.Element {
  return (
    <div
      data-testid="worktree-file-list"
      className={`mt-1 overflow-y-auto overscroll-contain ${maxClass ?? 'max-h-[38vh]'}`}
    >
      {files.map((f) => (
        <div
          key={f}
          className="break-all font-mono text-[11.5px] leading-5"
          style={{ color: tone ?? 'var(--ink-soft)' }}
        >
          {f}
        </div>
      ))}
    </div>
  );
}

/** 逐仓合流行：仓库名 + branch → baseBranch + 「N 个提交」+ 基线前进/预演冲突提示。 */
function MergeEntryRow({
  e,
  t,
  resultEntry,
}: {
  e: WorktreeMergePrecheckEntry;
  t: TFn;
  resultEntry?: { status: 'done' | 'error'; baseTip?: string };
}): JSX.Element {
  const isDone = resultEntry?.status === 'done';
  const baseTipShort = resultEntry?.baseTip?.slice(0, 8);
  return (
    <div className="px-3 py-2">
      <div className="flex items-center gap-2">
        {isDone && <Check size={13} className="shrink-0" style={{ color: 'var(--ok)' }} />}
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
          {baseName(e.sourceRepo)}
          <span className="ml-2 font-mono text-[11px] font-normal" style={{ color: 'var(--ink-faint)' }}>
            {e.branch}{e.baseBranch ? ` → ${e.baseBranch}` : ''}
          </span>
        </span>
        {baseTipShort ? (
          <span className="shrink-0 font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            → {baseTipShort}
          </span>
        ) : (
          <span className="shrink-0 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
            {t('worktreeMergeCommitsAhead', { n: e.commitsAhead })}
          </span>
        )}
      </div>
      {e.baseMoved && e.behind > 0 && !isDone && (
        <div className="mt-0.5 text-[11px] leading-4" style={{ color: 'var(--ink-faint)' }}>
          {t('worktreeMergeBaseMoved', { n: e.behind })}
        </div>
      )}
      {(e.conflictFiles?.length ?? 0) > 0 && !isDone && (
        <div className="mt-0.5 text-[11px] leading-4" style={{ color: 'var(--warn)' }}>
          {t('worktreeMergeConflictPreview', { n: e.conflictFiles!.length })}
        </div>
      )}
      {(e.baseAutoStashFiles?.length ?? 0) > 0 && !isDone && (
        <div className="mt-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
          {t('worktreeMergeAutoStash', { n: e.baseAutoStashFiles!.length })}
          <FileList files={e.baseAutoStashFiles!} />
        </div>
      )}
    </div>
  );
}

export default function WorktreeMergeSheet(props: {
  open: boolean;
  sessionId: string;
  /** 会话执行中（turnBusy 口径）—— 全部动作钮置灰（服务端也会 4009）。 */
  busy: boolean;
  onClose: () => void;
  /** 动作完成后让父级重拉 precheck 的回调（dispatch/apply/abort/finalize 完成后都调）。 */
  onChanged: () => void;
  /** finalize 成功且 ok 后调（父级据此 invalidateMessages 重拉消息看系统公告）。 */
  onFinalized: () => void;
}): JSX.Element {
  const { open, sessionId, busy, onClose, onChanged, onFinalized } = props;
  const t = useT();
  /** 当前会话标题（「带入对话标题」数据源；未命名态隐藏该钮，同桌面面板口径）。 */
  const chatTitle = useRemoteStore((s) => s.sessions.find((m) => m.id === sessionId)?.title);
  /** 动作执行失败常驻卡（store 按 sessionId 键控）：面板重开保留，precheck 成功不清。
   *  本地 error 只剩 precheck 拉取失败一类（轻量、可被重试成功自动清除）。 */
  const actionError = useRemoteStore((s) => s.worktreeMergeActionError[sessionId] ?? null);
  const clearActionError = useCallback(
    () => useRemoteStore.getState().clearWorktreeMergeActionError(sessionId),
    [sessionId],
  );
  const [titleFocused, setTitleFocused] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      clearTimeout(closeTimerRef.current ?? undefined);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, [open, sessionId]);

  const {
    data,
    lastRef,
    checking,
    busy: acting,
    error,
    entryErrors,
    result,
    cleanup,
    setCleanup,
    confirmAbort,
    setConfirmAbort,
    commitTitle,
    setCommitTitle,
    commitOutcome,
    actionDisabled: disabled,
    blockedEntries,
    mergeBases,
    unresolvedFiles: unresolved,
    dirtyEntries,
    mergeEntries,
    anyMerged,
    canUseChatTitle,
    view,
    refresh,
    doFinalize,
    doApply,
    doAbort,
    doQuickCommit,
    doDispatch,
  } = useWorktreeMergeController({
    open,
    sessionId,
    hostBusy: busy,
    chatTitle,
    actionFailedText: t('worktreeMergeFailed'),
    formatError: (err) => rpcErrorMessage(err, tg('worktreeMergeFailed')),
    holdDoneOnFinalize: true,
    fetchPrecheck: async (sid) =>
      (await client.call('worktree.mergePrecheck', { sessionId: sid })) as WorktreeMergePrecheckRpcResult,
    applyMerge: (sid) =>
      client.call('worktree.mergeApply', { sessionId: sid }) as Promise<WorktreeMergeApplyResult>,
    finalizeMerge: (sid, cl) =>
      client.call('worktree.mergeFinalize', { sessionId: sid, cleanup: cl }) as Promise<WorktreeMergeFinalizeResult>,
    abortMerge: (sid) => client.call('worktree.mergeAbort', { sessionId: sid }),
    quickCommit: (sid, title) =>
      client.call('worktree.quickCommit', { sessionId: sid, title }) as Promise<WorktreeQuickCommitResult>,
    dispatchMerge: (sid, kind, title) =>
      client.call('worktree.mergeDispatch', { sessionId: sid, kind, title: title || undefined }),
    setActionError: (sid, msg) => useRemoteStore.getState().setWorktreeMergeActionError(sid, msg),
    clearActionError: (sid) => useRemoteStore.getState().clearWorktreeMergeActionError(sid),
    onAfterMutate: () => onChanged(),
    onQuickCommitDone: (sid, r, title, hashes) => {
      if (r.entries.some((e) => e.status === 'done')) {
        useRemoteStore.getState().invalidateMessages(sid);
      }
      if (r.ok) {
        const timedOut = r.entries.some((e) => e.postCommitTimeout);
        const msg = hashes
          ? timedOut
            ? `${tg('worktreeMergeCommitted', { title })} · ${tg('gitShipErrTimeout')}`
            : tg('worktreeMergeCommitted', { title })
          : tg('worktreeMergeCommitNoop');
        useRemoteStore.getState().showToast(msg);
      }
    },
    onFinalizeSuccess: (_sid, r) => {
      haptics.notification('success');
      onFinalized();
      closeTimerRef.current = window.setTimeout(() => {
        useRemoteStore.getState().showToast(
          r.returned ? tg('worktreeMergeSuccessReturned') : tg('worktreeMergeSuccessKept'),
        );
        onClose();
      }, 600);
    },
    onDispatchSuccess: () => {
      onChanged();
      onClose();
    },
    onImpactLight: () => haptics.impact('light'),
  });

  const handleClose = useCallback((): void => {
    if (acting && acting !== 'done') return; // 动作在途禁关（防误触丢失执行语义），完成态允许关闭
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    onClose();
  }, [acting, onClose]);
  useBackIntercept(open, handleClose, { modal: 'worktree-merge' });

  /** 输入类弹层（标题输入框展示中）禁遮罩点击关闭。 */
  const showTitleInput = view === 'dirty';

  const isSuccess = acting === 'done';
  const primaryBtn =
    'flex w-full items-center justify-center gap-1.5 rounded-full py-2.5 text-[13.5px] font-semibold text-white shadow-sm transition-all duration-200 active:scale-[0.98] disabled:opacity-50';
  const ghostBtn =
    'flex w-full items-center justify-center gap-1.5 rounded-full py-2.5 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-50';

  return (
    <Sheet open={open} onClose={handleClose} dock dismissable={!showTitleInput}>
      {/* 顶部标题栏：去硬线，自然留白分层 */}
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
          <GitMerge size={14} className="shrink-0 self-center" style={{ color: 'var(--accent)' }} />
          <span className="truncate">{t('worktreeMergeTitle')}</span>
        </span>
        <button
          type="button"
          onClick={handleClose}
          aria-label={t('close')}
          className="flex h-7 w-7 items-center justify-center rounded-full transition active:scale-90 active:bg-bg-hover"
          style={{ color: 'var(--ink-faint)' }}
        >
          <X size={15} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 pt-1">
        {/* 动作执行失败常驻卡：store 按 sessionId 键控——面板重开保留，precheck 成功
            绝不清（闪失根治）。仅「知道了」/「重试」（清卡+重新预检）/ 合流成功可清。
            机器码前缀剥成小字徽标，人类正文上卡。 */}
        {actionError && (() => {
          const { code, text } = stripCodePrefix(actionError.msg);
          const { text: desc, files } = parseWorktreeErrorBody(text);
          const lines = desc.split('\n');
          const hasLongDetail = lines.length > 4 || desc.length > 320;
          const summaryDesc = hasLongDetail
            ? (() => {
                const tail = lines.slice(-4).join('\n');
                return tail.length > 320 ? `…${tail.slice(-319)}` : tail;
              })()
            : desc;
          return (
            <div
              className="mb-3 rounded-2xl px-3 py-2.5"
              style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)' }}
            >
              <div className="flex items-center gap-1.5">
                <AlertTriangle size={13} className="shrink-0" style={{ color: 'var(--err)' }} />
                <span className="min-w-0 flex-1 truncate text-[12px] font-semibold" style={{ color: 'var(--err)' }}>
                  {t('worktreeMergeActionFailedTitle')}
                </span>
                <span className="shrink-0 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {new Date(actionError.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-snug" style={{ color: 'var(--ink)' }}>
                {summaryDesc}
              </p>
              {hasLongDetail && (
                <details className="mt-1.5">
                  <summary className="cursor-pointer select-none text-[11px] font-medium" style={{ color: 'var(--err)' }}>
                    {t('gitShipExpandDetail')}
                  </summary>
                  <pre
                    className="mt-1 max-h-[30vh] overflow-auto whitespace-pre-wrap break-words rounded-xl px-2.5 py-2 font-mono text-[10.5px] leading-4"
                    style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                  >
                    {desc}
                  </pre>
                </details>
              )}
              {files.length > 0 && <FileList files={files} maxClass="max-h-[22vh]" />}
              {code && (
                <div className="mt-1 font-mono text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                  {code}
                </div>
              )}
              <div className="mt-2 flex items-center justify-end gap-1">
                <button
                  type="button"
                  onClick={clearActionError}
                  className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium active:scale-95"
                  style={{ color: 'var(--ink-faint)' }}
                >
                  {t('worktreeMergeActionDismiss')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clearActionError();
                    void refresh(sessionId);
                  }}
                  className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium active:scale-95"
                  style={{ color: 'var(--err)' }}
                >
                  {checking ? <BrandSpinner size={11} color="var(--err)" /> : t('retry')}
                </button>
              </div>
            </div>
          );
        })()}
        {/* 程序化提交结果横幅：done = 完成反馈（横幅 + Toast），blocked 视图也保留；
            noop = 中性提示（视图不流转时的唯一反馈）。再次变脏自动撤下 done 横幅 */}
        {commitOutcome?.kind === 'done' && (view === 'merge' || view === 'conflict' || view === 'nothing' || view === 'blocked') && (
          <div
            className="mb-3 flex items-center gap-2 rounded-2xl px-3 py-2"
            style={{
              background: commitOutcome.postCommitTimeout
                ? 'color-mix(in srgb, var(--warn) 12%, transparent)'
                : 'color-mix(in srgb, var(--ok) 12%, transparent)',
            }}
          >
            {commitOutcome.postCommitTimeout ? (
              <AlertTriangle size={13} className="shrink-0" style={{ color: 'var(--warn)' }} />
            ) : (
              <Check size={13} className="shrink-0" style={{ color: 'var(--ok)' }} />
            )}
            <span className="min-w-0 flex-1 break-words text-[12px]" style={{ color: 'var(--ink)' }}>
              {t('worktreeMergeCommitted', { title: commitOutcome.title })}
              <span style={{ color: 'var(--ink-faint)' }}>{t('punctParenOpen')}{commitOutcome.hashes}{t('punctParenClose')}</span>
              {commitOutcome.postCommitTimeout && (
                <span className="ml-1.5" style={{ color: 'var(--warn)' }}>{t('gitShipErrTimeout')}</span>
              )}
            </span>
          </div>
        )}
        {commitOutcome?.kind === 'noop' && view !== 'loading' && view !== 'success' && (
          <div className="mb-3 flex items-center gap-2 rounded-2xl px-3 py-2" style={{ background: 'var(--bg-panel)' }}>
            <Info size={13} className="shrink-0" style={{ color: 'var(--ink-faint)' }} />
            <span className="min-w-0 flex-1 text-[12px]" style={{ color: 'var(--ink-soft)' }}>
              {t('worktreeMergeCommitNoop')}
            </span>
          </div>
        )}
        {/* 动作/预查失败：行内错误 + 重试 */}
        {error && (
          <div
            className="mb-3 flex items-center gap-2 rounded-2xl px-3 py-2"
            style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)' }}
          >
            <span className="min-w-0 flex-1 whitespace-pre-line break-words text-[12px] leading-snug" style={{ color: 'var(--err)' }}>
              {error}
            </span>
            <button
              type="button"
              onClick={() => void refresh(sessionId)}
              className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium active:scale-95"
              style={{ color: 'var(--err)' }}
            >
              {checking ? <BrandSpinner size={11} color="var(--err)" /> : t('retry')}
            </button>
          </div>
        )}

        {view === 'loading' && !error && (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
            <BrandHero size={44} />
            {t('worktreeMergeLoading')}
          </div>
        )}

        {view === 'success' && result && (
          <div>
            <div className="space-y-1.5">
              {result.entries.map((r) => (
                <div
                  key={entryKey(r)}
                  className="flex items-center gap-2 rounded-2xl px-3 py-2"
                  style={{ background: 'var(--bg-panel)' }}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center" style={{ color: 'var(--ok)' }}>
                    <Check size={13} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12.5px]" style={{ color: 'var(--ink)' }}>
                    {baseName(r.sourceRepo)}
                    <span className="ml-2 font-mono text-[11px]" style={{ color: 'var(--ink-faint)' }}>{r.branch}</span>
                  </span>
                  {r.baseTip && (
                    <span className="shrink-0 font-mono text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                      → {r.baseTip.slice(0, 8)}
                    </span>
                  )}
                </div>
              ))}
            </div>
            <p className="mt-3 text-[12.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              {result.returned ? t('worktreeMergeSuccessReturned') : t('worktreeMergeSuccessKept')}
            </p>
            <div className="mt-4">
              <button type="button" onClick={onClose} className={primaryBtn} style={{ background: 'var(--accent)' }}>
                {t('worktreeMergeDone')}
              </button>
            </div>
          </div>
        )}

        {view === 'dirty' && data && (
          <div>
            <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              {t('worktreeMergeDirty')}
            </p>
            <div className="mt-2 rounded-2xl px-3 py-2" style={{ background: 'var(--bg-panel)' }}>
              {dirtyEntries.map((e) => (
                <div key={entryKey(e)}>
                  {dirtyEntries.length > 1 && (
                    <div className="mt-1 truncate text-[11.5px] font-medium" style={{ color: 'var(--ink)' }}>
                      {baseName(e.sourceRepo)}
                      <span className="ml-2 font-mono text-[10.5px] font-normal" style={{ color: 'var(--ink-faint)' }}>{e.branch}</span>
                    </div>
                  )}
                  <FileList files={e.dirtyFiles} />
                  {entryErrors[entryKey(e)] && (
                    <div className="mt-1 whitespace-pre-line break-words text-[11.5px] leading-4" style={{ color: 'var(--err)' }}>
                      {entryErrors[entryKey(e)]}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {view === 'conflict' && data && (
          <div>
            <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--warn)' }}>
              {t('worktreeMergeConflictHint')}
            </p>
            {unresolved.length > 0 && (
              <div className="mt-2 rounded-2xl px-3 py-2" style={{ background: 'var(--bg-panel)' }}>
                <FileList files={unresolved} tone="var(--warn)" />
              </div>
            )}
            <div className="mt-4 space-y-2">
              <button
                type="button"
                disabled={disabled}
                onClick={() => void doDispatch('conflict')}
                className={primaryBtn}
                style={{ background: 'var(--accent)' }}
              >
                {acting === 'ai' && <BrandSpinner size={13} color="rgba(255,255,255,0.95)" />}
                {t('worktreeMergeAiResolve')}
              </button>
              {/* 放弃合并（破坏性）：行内两段确认，第二次点才真的 abort */}
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (!confirmAbort) {
                    haptics.impact('light');
                    setConfirmAbort(true);
                    return;
                  }
                  void doAbort();
                }}
                className={ghostBtn}
                style={
                  confirmAbort
                    ? { background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }
                    : { background: 'var(--bg-panel)', color: 'var(--ink)' }
                }
              >
                {acting === 'abort' && <BrandSpinner size={13} color="var(--warn)" />}
                {confirmAbort ? t('worktreeMergeAbortConfirm') : t('worktreeMergeAbort')}
              </button>
            </div>
          </div>
        )}

        {view === 'blocked' && data && (
          <div>
            {blockedEntries.map((e) => (
              <div key={entryKey(e)} className="mb-2 rounded-2xl px-3 py-2" style={{ background: 'var(--bg-panel)' }}>
                <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                  {baseName(e.sourceRepo)}
                  <span className="ml-2 font-mono text-[11px] font-normal" style={{ color: 'var(--ink-faint)' }}>{e.branch}</span>
                </div>
                {e.baseMissing && (
                  <div className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--err)' }}>
                    {t('worktreeMergeBlockedBase', { base: e.baseBranch || '?' })}
                  </div>
                )}
                {e.branchSwitched && (
                  <div className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--err)' }}>
                    {t('worktreeMergeBlockedSwitched', { branch: e.branch })}
                  </div>
                )}
                {e.checkoutMissing && (
                  <div className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--err)' }}>
                    {t('worktreeMergeBlockedMissing')}
                  </div>
                )}
                {(e.baseDirtyFiles?.length ?? 0) > 0 && (
                  <div className="mt-1 text-[12px] leading-relaxed" style={{ color: 'var(--err)' }}>
                    {t('worktreeMergeBaseDirty')}
                    <FileList files={e.baseDirtyFiles!} />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {view === 'nothing' && data && (
          <div>
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
              style={
                anyMerged
                  ? { background: 'color-mix(in srgb, var(--ok) 12%, transparent)', color: 'var(--ok)' }
                  : { background: 'var(--bg-active)', color: 'var(--ink-faint)' }
              }
            >
              {anyMerged ? <Check size={11} /> : <Minus size={11} />}
              {anyMerged ? t('worktreeMergeAlreadyMerged') : t('worktreeMergeNoCommits')}
            </span>
            <p className="mt-2 text-[12.5px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
              {anyMerged ? t('worktreeMergeNothing') : t('worktreeMergeNothingEmpty')}
            </p>
            {result?.entries?.some((r) => r.baseTip) && (
              <div className="mt-2 text-[11px] font-mono" style={{ color: 'var(--ink-faint)' }}>
                {result.entries.map((r) => r.baseTip?.slice(0, 8)).filter(Boolean).join(', ')}
              </div>
            )}
            {!lastRef && (
              <p className="mt-2 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t('worktreeMergeCleanupBlocked')}
              </p>
            )}
            {data.returnTrimsContext && (
              <p className="mt-2 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t('worktreeMergeCleanupTrimsContext')}
              </p>
            )}
            <div className="mt-4">
              <button
                type="button"
                disabled={disabled || !lastRef}
                onClick={() => void doFinalize(true)}
                className={primaryBtn}
                style={{
                  background: isSuccess ? 'var(--ok)' : 'var(--accent)',
                  opacity: isSuccess ? 1 : undefined,
                }}
              >
                {isSuccess ? (
                  <>
                    <Check size={14} className="stroke-[2.5]" />
                    <span>{t('worktreeMergeCleanupDoneBtn')}</span>
                  </>
                ) : (
                  <>
                    {acting === 'finalize' && <BrandSpinner size={13} color="rgba(255,255,255,0.95)" />}
                    <span>{t('worktreeMergeCleanupOnly')}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {view === 'merge' && data && (
          <div>
            <div className="rounded-2xl py-1" style={{ background: 'var(--bg-panel)' }}>
              {mergeEntries.map((e) => (
                <MergeEntryRow
                  key={entryKey(e)}
                  e={e}
                  t={t}
                  resultEntry={result?.entries.find((r) => r.sourceRepo === e.sourceRepo && r.branch === e.branch)}
                />
              ))}
            </div>
            {/* cleanup 勾选行（默认勾；非末引用置灰 + 说明） */}
            <button
              type="button"
              role="checkbox"
              aria-checked={cleanup && lastRef}
              disabled={!lastRef || disabled}
              onClick={() => setCleanup(!cleanup)}
              className="mt-3 flex items-center gap-2 text-[12.5px] active:opacity-70 disabled:opacity-50"
              style={{ color: lastRef ? 'var(--ink-soft)' : 'var(--ink-faint)' }}
            >
              <span
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-md text-white"
                style={{
                  background: cleanup && lastRef ? 'var(--accent)' : 'var(--bg-panel)',
                  border: cleanup && lastRef ? 'none' : '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
                }}
              >
                {cleanup && lastRef && <Check size={11} />}
              </span>
              {t('worktreeMergeCleanupOption')}
            </button>
            {!lastRef && (
              <p className="mt-1.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t('worktreeMergeCleanupBlocked')}
              </p>
            )}
            {cleanup && lastRef && data.returnTrimsContext && (
              <p className="mt-1.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t('worktreeMergeCleanupTrimsContext')}
              </p>
            )}
            <div className="mt-4">
              <button
                type="button"
                disabled={disabled}
                onClick={() => void doApply()}
                className={primaryBtn}
                style={{
                  background: isSuccess ? 'var(--ok)' : 'var(--accent)',
                  opacity: isSuccess ? 1 : undefined,
                }}
              >
                {isSuccess ? (
                  <>
                    <Check size={14} className="stroke-[2.5]" />
                    <span>{t('worktreeMergeSuccessBtn')}</span>
                  </>
                ) : (
                  <>
                    {(acting === 'apply' || acting === 'finalize') && (
                      <BrandSpinner size={13} color="rgba(255,255,255,0.95)" />
                    )}
                    <span>{t('worktreeMergeApply', { base: mergeBases.join(' / ') || '…' })}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
      {/* dirty 态钉底操作区（键盘避让，契约 180）：标题输入与动作钮必须在滚动区之外
          常驻 —— 键盘抬起时 Sheet 把卡片扣成 82vh-inset，若把它们留在滚动区内，
          max-h-[38vh] 的文件清单会把输入框与按钮顶出卡片下沿（正好压在键盘后面）。
          钉底后卡片高度压缩只作用于滚动区，输入框与两枚按钮始终留在键盘上方。 */}
      {view === 'dirty' && data && (
        <div className="shrink-0 px-4 pb-4">
          {/* 提交标题常显 + 「带入对话标题」一键填入（未命名会话隐藏） */}
          <div className="flex items-center gap-1.5">
            <div className="relative min-w-0 flex-1">
              <input
                ref={titleInputRef}
                value={commitTitle}
                onFocus={() => setTitleFocused(true)}
                onBlur={() => setTitleFocused(false)}
                onChange={(e) => setCommitTitle(e.target.value)}
                placeholder={t('worktreeMergeCommitTitlePh')}
                className="w-full rounded-xl py-2 pl-3 pr-8 text-[13px] outline-none placeholder:text-ink-faint transition focus:ring-1 focus:ring-accent/40"
                style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
              />
              {commitTitle.length > 0 && titleFocused && (
                <button
                  type="button"
                  aria-label={t('worktreeMergeClearTitle')}
                  onPointerDown={(e) => {
                    // 阻止失焦，防止键盘收起或 click 事件丢失
                    e.preventDefault();
                  }}
                  onClick={() => {
                    haptics.impact('light');
                    setCommitTitle('');
                    titleInputRef.current?.focus();
                  }}
                  className="absolute right-1 top-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center text-ink-faint active:scale-90 active:text-ink"
                >
                  <span className="flex h-4 w-4 items-center justify-center rounded-full bg-ink/10">
                    <X size={10} />
                  </span>
                </button>
              )}
            </div>
            {canUseChatTitle && (
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  setCommitTitle((current) => appendDraftText(current, chatTitle!, ' ', { dedupe: true }));
                }}
                className="shrink-0 self-stretch rounded-full px-2.5 text-[11.5px] font-medium transition active:scale-95 active:bg-bg-hover"
                style={{ color: 'var(--ink-soft)' }}
              >
                {t('worktreeMergeTitleFromChat')}
              </button>
            )}
          </div>
          <div className="mt-4 space-y-2">
            <button
              type="button"
              disabled={disabled || !commitTitle.trim()}
              onClick={() => void doQuickCommit()}
              className={primaryBtn}
              style={{ background: 'var(--accent)' }}
            >
              {acting === 'commit' && <BrandSpinner size={13} color="rgba(255,255,255,0.95)" />}
              {t('worktreeMergeQuickCommit')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => void doDispatch('commit', dirtyEntries.length === 1 ? commitTitle.trim() : '')}
              className={ghostBtn}
              style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
            >
              {acting === 'ai' && <BrandSpinner size={13} color="var(--accent)" />}
              {t('worktreeMergeAiCommit')}
            </button>
          </div>
        </div>
      )}
    </Sheet>
  );
}
