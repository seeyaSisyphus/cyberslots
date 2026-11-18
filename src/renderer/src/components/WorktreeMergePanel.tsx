/**
 * WorktreeMergePanel — worktree 合流面板（挂 App 根部，chatStore.worktreeMergeSessionId 驱动）。
 *
 * git 是唯一状态机：打开即 worktreeMergePrecheck，之后每个动作（apply/abort/finalize/
 * 回合收尾）完成都重新 precheck，面板不持有自己的持久状态。
 * AI 派发（提交/解冲突）例外：dispatch 发出即关面板，反馈移交对话内 MergeBar
 * 的 busy 态与回合自身通道。
 * 状态机按 precheck 数据驱动（逐仓条目行 + 汇总按钮区）：
 *   loading → 冲突解决中（mergeInProgress）→ 脏阻断（dirty）→ 无新增提交（nothingToMerge）
 *   → 硬阻断（baseMissing/branchSwitched/checkoutMissing）→ 可合流（mergeable）。
 * 合流成功（finalize ok）→ 成功态定格 600ms 后自动关闭，结果文案移交全局 Toast
 * （与移动端 WorktreeMergeSheet 同口径，不需要用户二次点击「完成」）。
 * dirty 态带提交标题输入框 → 编辑类弹窗：主面板禁 click-outside（Esc/关闭钮仍可关）；
 * 嵌套的中止确认框是纯按钮选择，保留 click-outside 关闭。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, GitBranch, GitMerge, Info, TriangleAlert, X } from 'lucide-react';

import type {
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
} from '@shared/ipc';
import { baseName } from '@shared/format';
import { buildCommitPrompt, buildConflictResolutionPrompt } from '@shared/worktreeMergePrompt';
import { parseWorktreeErrorBody, stripCodePrefix } from '@shared/worktreeMergeError';
import { useChatStore } from '../store/chatStore';
import { isLastWorktreeRef } from '../workspaceContext';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { showToast } from '../store/toastStore';
import { BrandHero, BrandSpinner } from './brand';
import DialogFrame, { COLUMN_DIALOG_WIDTH } from './DialogFrame';
import { Tip } from './Tip';

const entryKey = (e: { sourceRepo: string; branch: string }): string => `${e.sourceRepo}|${e.branch}`;
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

type TFn = ReturnType<typeof useT>;
type BusyKind = 'apply' | 'ai' | 'finalize' | 'abort' | 'commit';

/** 文件清单：容器内独立滚动 + 全量渲染（截断成样本会让「+N」之后的文件永远看不到）。 */
function FileList({ files, tone = 'text-ink-soft', maxClass }: { files: string[]; tone?: string; maxClass?: string }): JSX.Element {
  return (
    <div
      data-testid="worktree-file-list"
      className={`scroll-quiet mt-1 overflow-y-auto overscroll-contain ${maxClass ?? 'max-h-56'}`}
    >
      {files.map((f) => (
        <div key={f} className={`break-all font-mono text-[11.5px] leading-5 ${tone}`}>
          {f}
        </div>
      ))}
    </div>
  );
}

/** 逐仓条目卡：sourceRepo 名 + branch → baseBranch + 状态徽标 + 阻断原因/文件清单。
 *  showPath 在冲突解决态开启 —— 手动解决时需要检出路径去自己的编辑器/终端操作。 */
function EntryCard({
  e,
  t,
  errorText,
  showPath = false,
}: {
  e: WorktreeMergePrecheckEntry;
  t: TFn;
  errorText?: string;
  showPath?: boolean;
}): JSX.Element {
  let badge: { cls: string; text: string } | null = null;
  if (!e.baseMissing && !e.branchSwitched && !e.checkoutMissing) {
    if (e.mergeInProgress)
      badge = { cls: 'bg-warn/10 text-warn', text: e.unresolvedFiles.length > 0 ? t('worktreeMergeInProgress') : t('worktreeMergeAllResolved') };
    else if (e.dirtyFiles.length > 0) badge = { cls: 'bg-warn/10 text-warn', text: t('worktreeMergeDirtyBadge') };
    else if (e.commitsAhead === 0) badge = { cls: 'bg-bg-active text-ink-faint', text: t('worktreeMergeNoCommits') };
    else if (e.alreadyMerged) badge = { cls: 'bg-ok/10 text-ok', text: t('worktreeMergeAlreadyMerged') };
    else if ((e.conflictFiles?.length ?? 0) > 0) badge = { cls: 'bg-err/10 text-err', text: t('worktreeMergeConflictPreview', { n: e.conflictFiles!.length }) };
    else badge = { cls: 'bg-ok/10 text-ok', text: t('worktreeMergeReadyBadge') };
  }
  return (
    <div className="rounded-lg bg-bg-panel px-3 py-2">
      <div className="flex items-baseline gap-2">
        <GitBranch size={12} className="shrink-0 self-center text-ink-faint" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
          {baseName(e.sourceRepo)}
          <span className="ml-2 font-mono text-[11px] font-normal text-ink-faint">
            {e.branch}{e.baseBranch ? ` → ${e.baseBranch}` : ''}
          </span>
        </span>
        {e.baseBranchFallback && (
          <Tip content={t('worktreeMergeBaseFallback')}>
            <TriangleAlert size={12} className="shrink-0 self-center text-warn" />
          </Tip>
        )}
        {badge && (
          <span className={`shrink-0 self-center rounded px-1.5 py-0.5 text-[10px] leading-none ${badge.cls}`}>
            {badge.text}
          </span>
        )}
      </div>
      {e.baseMissing && <div className="mt-1 text-[11.5px] leading-4 text-err">{t('worktreeMergeBlockedBase', { base: e.baseBranch || '?' })}</div>}
      {e.branchSwitched && <div className="mt-1 text-[11.5px] leading-4 text-err">{t('worktreeMergeBlockedSwitched', { branch: e.branch })}</div>}
      {e.checkoutMissing && <div className="mt-1 text-[11.5px] leading-4 text-err">{t('worktreeMergeBlockedMissing')}</div>}
      {(e.baseDirtyFiles?.length ?? 0) > 0 && (
        <div className="mt-1 text-[11.5px] leading-4 text-err">
          {t('worktreeMergeBaseDirty')}
          <FileList files={e.baseDirtyFiles!} />
        </div>
      )}
      {(e.baseAutoStashFiles?.length ?? 0) > 0 && (
        <div className="mt-1 text-[11.5px] leading-4 text-ink-soft">
          {t('worktreeMergeAutoStash', { n: e.baseAutoStashFiles!.length })}
          <FileList files={e.baseAutoStashFiles!} />
        </div>
      )}
      {errorText && <div className="mt-1 break-all text-[11.5px] leading-4 text-err">{errorText}</div>}
      {e.baseMoved && e.behind > 0 && !e.mergeInProgress && (
        <div className="mt-1 text-[11px] leading-4 text-ink-faint">{t('worktreeMergeBaseMoved', { n: e.behind })}</div>
      )}
      {e.mergeInProgress && e.unresolvedFiles.length > 0 && <FileList files={e.unresolvedFiles} tone="text-warn" />}
      {!e.mergeInProgress && e.dirtyFiles.length > 0 && <FileList files={e.dirtyFiles} />}
      {!e.mergeInProgress && e.dirtyFiles.length === 0 && (e.conflictFiles?.length ?? 0) > 0 && (
        <FileList files={e.conflictFiles!} tone="text-err" />
      )}
      {showPath && <div className="mt-1 break-all font-mono text-[10.5px] leading-4 text-ink-faint">{e.path}</div>}
    </div>
  );
}

export default function WorktreeMergePanel(): JSX.Element | null {
  const t = useT();
  const sessionId = useChatStore((s) => s.worktreeMergeSessionId);
  const meta = useChatStore((s) => (sessionId ? s.sessions.find((m) => m.id === sessionId) : undefined));
  const sessions = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [data, setData] = useState<WorktreeMergePrecheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState<BusyKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 动作执行失败常驻卡（store 按 sessionId 键控）：面板重开保留，precheck 成功不清。
   *  本地 error 只剩 precheck 拉取失败一类（轻量、可被重试成功自动清除）。 */
  const actionError = useChatStore((s) => (sessionId ? (s.worktreeMergeActionError[sessionId] ?? null) : null));
  const setActionError = useCallback(
    (msg: string) => sessionId && useChatStore.getState().setWorktreeMergeActionError(sessionId, msg),
    [sessionId],
  );
  const clearActionError = useCallback(
    () => sessionId && useChatStore.getState().clearWorktreeMergeActionError(sessionId),
    [sessionId],
  );
  const [entryErrors, setEntryErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<WorktreeMergeFinalizeResult | null>(null);
  const [cleanup, setCleanup] = useState(true);
  const [confirmAbort, setConfirmAbort] = useState(false);
  /** dirty 态自定义提交标题（留空 = AI 自拟）；仅单仓脏时展示输入框。 */
  const [commitTitle, setCommitTitle] = useState('');
  const [titleFocused, setTitleFocused] = useState(false);
  const [titleHovered, setTitleHovered] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  /** 程序化提交结果横幅：done = 有真实提交（标题+hash）；noop = ok 但零提交（点击前
   *  脏态已消失，如改动已被提交/还原）——视图不流转时它是用户唯一能看到的反馈。
   *  后续动作开始或再次变脏（新改动）时撤下。 */
  const [commitOutcome, setCommitOutcome] = useState<{ kind: 'done'; title: string; hashes: string } | { kind: 'noop' } | null>(null);
  // 嵌套中止确认框打开期间，外层面板的 Esc/关闭要让位（两个 DialogFrame 的 Esc
  // 监听都挂在 document capture，同节点 stopPropagation 挡不住彼此，靠 ref 守卫）。
  const confirmAbortRef = useRef(false);
  confirmAbortRef.current = confirmAbort;
  const prevStatus = useRef(meta?.status);
  /** 合流成功的自动离场定时器（600ms 定格，与移动端 WorktreeMergeSheet 同口径）。 */
  const autoCloseTimer = useRef<number | null>(null);

  const refresh = useCallback(async (sid: string) => {
    setChecking(true);
    try {
      const r = await window.cyberslots.worktreeMergePrecheck(sid);
      if (useChatStore.getState().worktreeMergeSessionId !== sid) return;
      setData(r);
      setError(null);
    } catch (err) {
      if (useChatStore.getState().worktreeMergeSessionId !== sid) return;
      rlog.error('chat', 'worktreeMergePrecheck ipc failed', { sessionId: sid }, err);
      setError(errMsg(err));
    } finally {
      setChecking(false);
    }
  }, []);

  /** 手动重试：重新 precheck 并清掉上次动作的行内错误。 */
  const retry = useCallback((): void => {
    setEntryErrors({});
    setError(null);
    if (sessionId) void refresh(sessionId);
  }, [sessionId, refresh]);

  /** 取消尚未触发的成功自动离场：关面板/换会话/重开时旧的定时器不得关掉新目标。 */
  const clearAutoClose = useCallback((): void => {
    if (autoCloseTimer.current !== null) {
      window.clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = null;
    }
  }, []);

  // 卸载时清理定时器（组件常挂载，测试或热重载下会真正卸载）。
  useEffect(() => () => clearAutoClose(), [clearAutoClose]);

  // 打开/换目标会话：重置全部面板态并拉首次 precheck。
  useEffect(() => {
    clearAutoClose();
    if (!sessionId) return;
    setData(null);
    setResult(null);
    setError(null);
    setEntryErrors({});
    setBusy(null);
    setConfirmAbort(false);
    setCleanup(true);
    void refresh(sessionId);
  }, [sessionId, refresh, clearAutoClose]);

  // 会话回合收尾（running/awaiting/starting → 其它）自动重拉 precheck：
  // AI 解决冲突/提交完成后面板无需手动刷新即呈现最新 git 状态。
  const status = meta?.status;
  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = status;
    if (!sessionId || result) return;
    const wasBusy = prev === 'running' || prev === 'awaiting' || prev === 'starting';
    const nowBusy = status === 'running' || status === 'awaiting' || status === 'starting';
    if (wasBusy && !nowBusy) void refresh(sessionId);
  }, [status, sessionId, result, refresh]);

  // 目标会话已从列表消失（删除等）→ 关面板（deleteSession 也会清，双保险）。
  useEffect(() => {
    if (sessionId && !meta) useChatStore.getState().closeWorktreeMerge();
  }, [sessionId, meta]);

  // 换会话重开面板时清掉上一次输入的提交标题。
  useEffect(() => {
    setCommitTitle('');
  }, [sessionId]);

  // 面板是会话 scoped：侧栏切换到别的会话时自动收起（边沿检测——打开面板的
  // 那一刻 active 会话可能与目标不同：删除框链路对非当前会话打开是合法的，
  // 仅当用户随后真的切换了会话才收）。
  const prevActive = useRef(activeSessionId);
  useEffect(() => {
    const prev = prevActive.current;
    prevActive.current = activeSessionId;
    if (sessionId && prev !== activeSessionId && activeSessionId !== sessionId) {
      useChatStore.getState().closeWorktreeMerge();
    }
  }, [activeSessionId, sessionId]);

  const wt = meta?.worktree;
  // 末引用才允许 cleanup（主进程同口径硬卡口）。新版 fork/换引擎/sidechat 都是
  // 独立检出不再共享，这里只为旧版共享分支的存量数据兜底。
  const lastRef = !!(wt && sessionId && isLastWorktreeRef(sessions, sessionId, wt));
  const effectiveCleanup = cleanup && lastRef;

  /** 把 prompt 作为普通用户消息发到本会话（从侧栏对非当前会话打开时先切过去）。
   *  不 await 回合结束 —— sendPromptTo 的 Promise 要等回合收尾才 resolve。
   *  closeOnDispatch（AI 提交/解冲突入口）：dispatch 发出即关面板——用户回对话流
   *  看 AI 工作，MergeBar busy 态接管反馈；仅同步段即失败（promise 立即 rejected，
   *  如会话已归档）时留在面板内显示错误。回合期错误由会话自身错误通道呈现。
   *  返回值 = 失败错误文案（null = 已成功 dispatch，含已关面板；调用方自行置错，
   *  避免被 refresh 的清 error 动作盖掉）。 */
  const dispatchPrompt = async (sid: string, text: string, closeOnDispatch = false): Promise<string | null> => {
    const store = useChatStore.getState();
    if (store.activeSessionId !== sid) store.selectSession(sid);
    let failed: unknown = null;
    void store.sendPromptTo(sid, text).catch((err) => {
      failed = err;
      rlog.error('chat', 'worktree ai prompt dispatch failed', { sessionId: sid }, err);
    });
    if (!closeOnDispatch) return null;
    // 让一拍微任务：同步段抛错（promise 创建时已 rejected）先落进上面的 catch。
    await Promise.resolve();
    if (failed) return errMsg(failed);
    useChatStore.getState().closeWorktreeMerge();
    return null;
  };

  const doFinalize = async (forceCleanup?: boolean): Promise<void> => {
    if (!sessionId || busy) return;
    // nothingToMerge 态的「清理并回主目录」按规格固定 cleanup+return 同真，
    // 不受选项行勾选影响；其余路径跟随选项行（非末引用时强制 false）。
    const cl = forceCleanup ?? effectiveCleanup;
    setBusy('finalize');
    setEntryErrors({});
    clearActionError();
    setCommitOutcome(null);
    try {
      const r = await window.cyberslots.worktreeMergeFinalize({ sessionId, cleanup: cl, returnToSource: cl });
      // 合流后待合流汇总表必变（提交并入基线/身份清除）——筛选开启时重拉（自 gate）。
      void useChatStore.getState().refreshWorktreePending();
      if (useChatStore.getState().worktreeMergeSessionId !== sessionId) return;
      if (r.ok) {
        clearActionError();
        setResult(r);
        // 合流完成即动作闭环：成功态定格 600ms 让用户看到逐仓结果，随后自动离场，
        // 由全局 Toast 承接结果文案（与移动端 WorktreeMergeSheet 同口径），不再
        // 强迫用户二次点击「完成」。定格期内面板被关闭/切走则不弹 Toast。
        clearAutoClose();
        const message = r.returned ? t('worktreeMergeSuccessReturned') : t('worktreeMergeSuccessKept');
        autoCloseTimer.current = window.setTimeout(() => {
          autoCloseTimer.current = null;
          if (useChatStore.getState().worktreeMergeSessionId !== sessionId) return;
          showToast({ message, kind: 'success' });
          useChatStore.getState().closeWorktreeMerge();
        }, 600);
      } else {
        const errs: Record<string, string> = {};
        for (const e of r.entries) if (e.status === 'error' && e.error) errs[entryKey(e)] = e.error;
        setEntryErrors(errs);
        // 失败上常驻卡（store）：merge/blocked 视图下逐仓行内错误无处展示，且随后
        // refresh 成功只清 precheck 错误——闪失根治。
        const firstMsg = r.entries.find((e) => e.status === 'error' && e.error)?.error;
        setActionError(firstMsg ?? t('worktreeMergeFailed'));
        await refresh(sessionId);
      }
    } catch (err) {
      rlog.error('chat', 'worktreeMergeFinalize ipc failed', { sessionId }, err);
      setActionError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  /** 合流第一步：mergeApply → 全部就绪直接 finalize；conflicted 转冲突态
   *  （mode='ai' 时派发冲突解决 prompt，成功即关面板不再刷新）。 */
  const doApply = async (mode: 'plain' | 'ai' | 'manual'): Promise<void> => {
    if (!sessionId || busy || !data) return;
    setBusy(mode === 'ai' ? 'ai' : 'apply');
    setEntryErrors({});
    setError(null);
    clearActionError();
    setCommitOutcome(null);
    try {
      const r = await window.cyberslots.worktreeMergeApply(sessionId);
      if (useChatStore.getState().worktreeMergeSessionId !== sessionId) return;
      // 非冲突执行失败（如行级冲突整体回滚）：消息是全局的——上常驻卡，行内不重复
      // 展示（去复读）；冲突态/逐仓各异错误才走 entryErrors 行内。
      const firstApplyMsg = r.entries.find((e) => e.status === 'error' && e.error)?.error;
      if (!r.conflicted && firstApplyMsg) {
        setEntryErrors({});
        setActionError(firstApplyMsg);
      } else {
        const errs: Record<string, string> = {};
        for (const e of r.entries) if (e.status === 'error' && e.error) errs[entryKey(e)] = e.error;
        setEntryErrors(errs);
      }
      if (r.readyToFinalize) {
        await doFinalize();
        return;
      }
      if (mode === 'ai' && r.conflicted) {
        const template = useChatStore.getState().settings?.worktreePrompts?.conflictResolve;
        const prompts = r.entries
          .filter((e) => e.status === 'conflicted')
          .map((e) => {
            const pre = data.entries.find((x) => x.sourceRepo === e.sourceRepo && x.branch === e.branch);
            return buildConflictResolutionPrompt(
              { branch: e.branch, baseBranch: pre?.baseBranch ?? '', path: pre?.path ?? e.sourceRepo, conflictFiles: e.conflictFiles ?? [] },
              lang,
              template,
            );
          });
        // dispatch 成功即关面板（回对话流看 AI 工作，MergeBar busy 态接管）；
        // 失败上常驻卡（store）——随后 refresh 只清 precheck 错误，闪失根治。
        if (prompts.length > 0) {
          const dispatchErr = await dispatchPrompt(sessionId, prompts.join('\n\n'), true);
          if (dispatchErr === null) return;
          setActionError(dispatchErr);
          await refresh(sessionId);
          return;
        }
      }
      // 执行失败（非冲突态、未就绪）：已在上方上卡，这里不再重复。
      await refresh(sessionId);
    } catch (err) {
      rlog.error('chat', 'worktreeMergeApply ipc failed', { sessionId }, err);
      setActionError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  const doAbort = async (): Promise<void> => {
    if (!sessionId || busy) return;
    setBusy('abort');
    clearActionError();
    setCommitOutcome(null);
    try {
      await window.cyberslots.worktreeMergeAbort(sessionId);
      setConfirmAbort(false);
      await refresh(sessionId);
    } catch (err) {
      rlog.error('chat', 'worktreeMergeAbort ipc failed', { sessionId }, err);
      setActionError(errMsg(err));
      setConfirmAbort(false);
    } finally {
      setBusy(null);
    }
  };

  /** 脏阻断「让 AI 提交」：逐脏条目组 commit prompt 发到本会话；dispatch 成功
   *  即关面板（回对话流看 AI 工作），失败留在面板显示错误。 */
  const doAiCommit = (): void => {
    if (!sessionId || !data) return;
    const dirtyEntries = data.entries.filter((e) => e.dirtyFiles.length > 0);
    if (dirtyEntries.length === 0) return;
    const template = useChatStore.getState().settings?.worktreePrompts?.commit;
    // 自定义提交标题仅在单仓脏时生效（多仓各自语义不同，标题无法共用 → AI 自拟）。
    const title = dirtyEntries.length === 1 ? commitTitle : '';
    void dispatchPrompt(sessionId, dirtyEntries.map((e) => buildCommitPrompt({ path: e.path }, lang, template, title)).join('\n\n'), true)
      .then((dispatchErr) => {
        // 面板已关时不置错（dispatch 成功）；失败上常驻卡（store），面板重开仍在。
        if (dispatchErr && useChatStore.getState().worktreeMergeSessionId) setActionError(dispatchErr);
      });
  };

  /** 脏阻断「立即提交」：程序直接 add -A + commit（固定纯 git 路径，不经引擎），
   *  瞬时免费；用户指定的标题原样作为提交信息首行。 */
  const doQuickCommit = async (): Promise<void> => {
    if (!sessionId || !data) return;
    const title = commitTitle.trim();
    if (!title) return;
    setBusy('commit');
    setError(null);
    clearActionError();
    setEntryErrors({});
    setCommitOutcome(null);
    try {
      const r = await window.cyberslots.worktreeQuickCommit({ sessionId, title });
      // 提交改变 ahead/脏状态 —— 筛选汇总表与对话内合流条跟进刷新（均自 gate）。
      void useChatStore.getState().refreshWorktreePending();
      useChatStore.getState().bumpWorktreeDirty();
      if (!r.ok) {
        const errs: Record<string, string> = {};
        for (const e of r.entries) if (e.status === 'error' && e.error) errs[entryKey(e)] = e.error;
        setEntryErrors(errs);
      } else {
        const done = r.entries.filter((e) => e.status === 'done');
        // noop（ok 但零提交）：脏态在点击前已消失（改动已被提交/还原）——必须显式
        // 告知，否则视图不流转时用户只能看到按钮置灰，完全无法判断成败。
        if (done.length > 0) setCommitOutcome({ kind: 'done', title, hashes: done.map((e) => `${e.branch}@${e.hash}`).join(', ') });
        else setCommitOutcome({ kind: 'noop' });
        setCommitTitle(''); // 全部成功才清输入框；部分失败保留标题便于修正重试
      }
      await refresh(sessionId);
    } catch (err) {
      rlog.error('chat', 'worktreeQuickCommit ipc failed', { sessionId }, err);
      setActionError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  const close = (): void => {
    if (confirmAbortRef.current) return; // 嵌套确认框的 Esc/backdrop 已由它自己消费
    clearAutoClose();
    useChatStore.getState().closeWorktreeMerge();
  };

  // ---- 状态机推导（git 数据驱动） ----
  const entries = data?.entries ?? [];
  const isBlockedEntry = (e: WorktreeMergePrecheckEntry): boolean => e.baseMissing || e.branchSwitched || e.checkoutMissing || (e.baseDirtyFiles?.length ?? 0) > 0;
  const mergeInProgress = entries.some((e) => e.mergeInProgress);
  const blockedAny = entries.some(isBlockedEntry);
  const conflictPreview = entries.filter((e) => (e.conflictFiles?.length ?? 0) > 0);
  const totalAhead = entries.reduce((n, e) => n + e.commitsAhead, 0);
  const bases = [...new Set(entries.map((e) => e.baseBranch).filter(Boolean))];
  const sessionBusy = status === 'running' || status === 'awaiting' || status === 'starting';

  type View = 'loading' | 'success' | 'conflict' | 'dirty' | 'nothing' | 'blocked' | 'merge';
  const view: View = result
    ? 'success'
    : !data
      ? 'loading'
      : mergeInProgress
        ? 'conflict'
        : data.dirty
          ? 'dirty'
          : data.nothingToMerge && !blockedAny
            ? 'nothing'
            : blockedAny || !data.mergeable
              ? 'blocked'
              : 'merge';

  const actionDisabled = !!busy || checking;
  const primaryBtn = 'flex items-center gap-1.5 rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-70';
  const ghostBtn = 'flex items-center gap-1.5 rounded-full border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-50';
  const dangerBtn = 'flex items-center gap-1.5 rounded-full border border-err/50 px-4 py-1.5 text-ui text-err transition hover:bg-err/10 disabled:opacity-50';

  /** 选项行：[x] 合并后删除隔离区并回到主目录（非末引用禁用 + Tip；busy 期间行内 spinner）。 */
  const cleanupRow = (
    <div className="mt-3">
      <div className="flex items-center">
        <Tip content={!lastRef ? t('worktreeMergeCleanupBlocked') : undefined} disabled={lastRef}>
          <button
            role="checkbox"
            aria-checked={effectiveCleanup}
            disabled={!lastRef || actionDisabled}
            onClick={() => setCleanup(!cleanup)}
            className={`flex items-center gap-2 text-ui ${!lastRef ? 'cursor-not-allowed text-ink-faint' : 'text-ink-soft'}`}
          >
            <span
              className={`flex h-3.5 w-3.5 shrink-0 self-center items-center justify-center rounded border transition ${
                effectiveCleanup ? 'border-accent bg-accent text-white' : 'border-line bg-bg-input'
              }`}
            >
              {effectiveCleanup && <Check size={11} />}
            </span>
            <span className="self-center">{t('worktreeMergeCleanupOption')}</span>
            {busy === 'finalize' && <BrandSpinner size={12} color="var(--accent)" className="self-center" />}
          </button>
        </Tip>
      </div>
      {effectiveCleanup && data?.returnTrimsContext && (
        <p className="mt-1.5 text-[11px] leading-relaxed text-ink-faint">
          {t('worktreeMergeCleanupTrimsContext')}
        </p>
      )}
    </div>
  );

  const buttons = (): JSX.Element | null => {
    switch (view) {
      case 'merge':
        return conflictPreview.length > 0 ? (
          <>
            <button onClick={close} disabled={!!busy} className={ghostBtn}>{t('cancel')}</button>
            <button onClick={() => void doApply('manual')} disabled={actionDisabled} className={ghostBtn}>
              {busy === 'apply' && <BrandSpinner size={13} color="var(--accent)" />}
              {t('worktreeMergeManualResolve')}
            </button>
            <button data-autofocus onClick={() => void doApply('ai')} disabled={actionDisabled} className={primaryBtn}>
              {busy === 'ai' && <BrandSpinner size={13} color="#fff" />}
              {t('worktreeMergeAiResolve')}
            </button>
          </>
        ) : (
          <>
            <button onClick={close} disabled={!!busy} className={ghostBtn}>{t('cancel')}</button>
            <button data-autofocus onClick={() => void doApply('plain')} disabled={actionDisabled} className={primaryBtn}>
              {busy === 'apply' && <BrandSpinner size={13} color="#fff" />}
              {t('worktreeMergeApply', { base: bases.join(' / ') || '…' })}
            </button>
          </>
        );
      case 'conflict':
        return (
          <>
            <button onClick={() => setConfirmAbort(true)} disabled={actionDisabled} className={dangerBtn}>
              {t('worktreeMergeAbort')}
            </button>
            <button data-autofocus onClick={() => void doFinalize()} disabled={actionDisabled} className={primaryBtn}>
              {busy === 'finalize' && <BrandSpinner size={13} color="#fff" />}
              {t('worktreeMergeFinalize')}
            </button>
          </>
        );
      case 'dirty': {
        const quickBtn = (
          <button data-autofocus onClick={() => void doQuickCommit()} disabled={actionDisabled || !commitTitle.trim()} className={primaryBtn}>
            {busy === 'commit' && <BrandSpinner size={13} color="#fff" />}
            {t('worktreeMergeQuickCommit')}
          </button>
        );
        return (
          <>
            <button onClick={retry} disabled={actionDisabled} className={ghostBtn}>
              {checking && <BrandSpinner size={13} color="var(--accent)" />}
              {t('worktreeMergeRefresh')}
            </button>
            <button onClick={doAiCommit} disabled={actionDisabled} className={ghostBtn}>
              {t('worktreeMergeAiCommit')}
            </button>
            {commitTitle.trim() ? quickBtn : <Tip content={t('worktreeMergeNeedTitle')}>{quickBtn}</Tip>}
          </>
        );
      }
      case 'nothing': {
        const btn = (
          <button data-autofocus onClick={() => void doFinalize(true)} disabled={actionDisabled || !lastRef} className={primaryBtn}>
            {busy === 'finalize' && <BrandSpinner size={13} color="#fff" />}
            {t('worktreeMergeCleanupOnly')}
          </button>
        );
        return (
          <>
            <button onClick={close} disabled={!!busy} className={ghostBtn}>{t('worktreeMergeClose')}</button>
            {lastRef ? btn : <Tip content={t('worktreeMergeCleanupBlocked')}>{btn}</Tip>}
          </>
        );
      }
      case 'blocked':
        return (
          <>
            <button onClick={close} disabled={!!busy} className={ghostBtn}>{t('worktreeMergeClose')}</button>
            <button data-autofocus onClick={retry} disabled={actionDisabled} className={ghostBtn}>
              {checking && <BrandSpinner size={13} color="var(--accent)" />}
              {t('worktreeMergeRetry')}
            </button>
          </>
        );
      case 'success':
        return (
          <button data-autofocus onClick={close} className={primaryBtn}>
            {t('worktreeMergeDone')}
          </button>
        );
      default:
        return null;
    }
  };

  return (
    <>
      <DialogFrame
        open={!!sessionId}
        onClose={close}
        ariaLabel={t('worktreeMergeTitle')}
        className={`${COLUMN_DIALOG_WIDTH} rounded-modal border border-line bg-bg p-5 shadow-2xl`}
      >
        <div className="mb-3 flex items-center gap-2">
          <GitMerge size={16} className="shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">
            {t('worktreeMergeTitle')}
            {wt ? <span className="ml-1.5 font-mono text-[12px] font-normal text-ink-faint">{wt.branch}</span> : null}
          </span>
          <button
            onClick={close}
            aria-label={t('worktreeMergeClose')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={15} />
          </button>
        </div>

        {/* 动作执行失败常驻卡：store 按 sessionId 键控——面板重开保留，precheck 成功
            绝不清（闪失根治）。仅「知道了」/「重试」（清卡+重新预检）/ 合流成功可清。
            机器码前缀剥成小字徽标，人类正文上卡。 */}
        {actionError && (() => {
          const { code, text } = stripCodePrefix(actionError.msg);
          const { text: desc, files } = parseWorktreeErrorBody(text);
          return (
            <div className="mb-3 rounded-lg bg-err/10 px-3 py-2.5">
              <div className="flex items-center gap-1.5">
                <TriangleAlert size={13} className="shrink-0 text-err" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-err">
                  {t('worktreeMergeActionFailedTitle')}
                </span>
                <span className="shrink-0 text-[10.5px] text-ink-faint">
                  {new Date(actionError.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </span>
              </div>
              <p className="mt-1 whitespace-pre-line break-words text-ui leading-[20px] text-ink">{desc}</p>
              {files.length > 0 && <FileList files={files} maxClass="max-h-40" />}
              {code && <div className="mt-1 font-mono text-[10px] text-ink-faint">{code}</div>}
              <div className="mt-1.5 flex items-center justify-end gap-1">
                <button
                  onClick={clearActionError}
                  className="shrink-0 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-ink-faint transition hover:bg-bg-hover"
                >
                  {t('worktreeMergeActionDismiss')}
                </button>
                <button
                  onClick={() => {
                    clearActionError();
                    if (sessionId) void refresh(sessionId);
                  }}
                  className="shrink-0 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-err transition hover:bg-err/10"
                >
                  {checking ? <BrandSpinner size={11} /> : t('worktreeMergeRetry')}
                </button>
              </div>
            </div>
          );
        })()}

        {/* 预检拉取失败（轻量）：行内 error 文本 + 重试；动作失败走上方常驻卡 */}
        {error && (
          <div className="mb-3 flex items-baseline gap-2 rounded-lg bg-err/10 px-3 py-2">
            <span className="min-w-0 flex-1 break-all text-ui leading-[20px] text-err">{error}</span>
            <button onClick={retry} className="shrink-0 self-center rounded-md px-2 py-0.5 text-[11.5px] font-medium text-err transition hover:bg-err/10">
              {t('worktreeMergeRetry')}
            </button>
          </div>
        )}

        {view === 'loading' && (
          <div className="flex flex-col items-center gap-2 py-6">
            <BrandHero size={48} />
            <span className="text-ui text-ink-soft">{t('worktreeMergeLoading')}</span>
          </div>
        )}

        {view === 'success' && result && (
          <>
            <div className="space-y-2">
              {result.entries.map((r) => (
                <div key={entryKey(r)} className="flex items-baseline gap-2 rounded-lg bg-bg-panel px-3 py-2">
                  <Check size={13} className="shrink-0 self-center text-ok" />
                  <span className="min-w-0 flex-1 truncate text-ui leading-[20px]">
                    {baseName(r.sourceRepo)}
                    <span className="ml-2 font-mono text-[11px] text-ink-faint">{r.branch}</span>
                  </span>
                  {r.baseTip && (
                    <span className="shrink-0 self-center font-mono text-[10.5px] text-ink-faint">→ {r.baseTip.slice(0, 8)}</span>
                  )}
                </div>
              ))}
            </div>
            <p className="mt-3 text-ui text-ink-soft">
              {result.returned ? t('worktreeMergeSuccessReturned') : t('worktreeMergeSuccessKept')}
            </p>
          </>
        )}

        {(view === 'merge' || view === 'conflict' || view === 'dirty' || view === 'nothing' || view === 'blocked') && data && (
          <>
            {/* 程序化提交结果横幅：done = 完成反馈 + 明确的「已落盘」语义（blocked
                视图也保留——提交已成事实，阻断是合流环节的事）；noop 全数据视图展示
                （视图不流转时的唯一反馈）。再次变脏（新改动）自动撤下 */}
            {commitOutcome?.kind === 'done' && view !== 'dirty' && (
              <div className="mb-3 flex items-baseline gap-2 rounded-lg bg-ok/10 px-3 py-2">
                <Check size={13} className="shrink-0 self-center text-ok" />
                <span className="min-w-0 flex-1 truncate text-ui leading-[20px] text-ink">
                  {t('worktreeMergeCommitted', { title: commitOutcome.title })}
                  <span className="text-ink-faint">{t('punctParenOpen')}{commitOutcome.hashes}{t('punctParenClose')}</span>
                </span>
              </div>
            )}
            {commitOutcome?.kind === 'noop' && (
              <div className="mb-3 flex items-baseline gap-2 rounded-lg bg-bg-panel px-3 py-2">
                <Info size={13} className="shrink-0 self-center text-ink-faint" />
                <span className="min-w-0 flex-1 text-ui leading-[20px] text-ink-soft">{t('worktreeMergeCommitNoop')}</span>
              </div>
            )}
            {/* 冲突解决态顶部中性提示：AI 在跑 → 进行中；空闲 → 完成后点完成合流 */}
            {view === 'conflict' && (
              <div className="mb-3 flex items-baseline gap-2 rounded-lg bg-warn/10 px-3 py-2">
                {sessionBusy && <BrandSpinner size={12} color="var(--accent)" className="shrink-0 self-center" />}
                <span className="min-w-0 flex-1 text-ui leading-[20px] text-ink-soft">
                  {sessionBusy ? t('worktreeMergeAiWorking') : t('worktreeMergeResolveDoneHint')}
                </span>
              </div>
            )}
            {view === 'dirty' && <p className="mb-2 text-ui text-ink-soft">{t('worktreeMergeDirty')}</p>}
            {/* 提交标题：默认空（AI 自拟）；「带入对话标题」一键填入会话标题。
                「立即提交」走程序直接提交（必填标题），「让 AI 提交」填了就用用户的。 */}
            {view === 'dirty' && (
              <div className="mb-3 flex items-center gap-1.5">
                <div
                  className="group relative min-w-0 flex-1"
                  onMouseEnter={() => setTitleHovered(true)}
                  onMouseLeave={() => setTitleHovered(false)}
                >
                  <input
                    ref={titleInputRef}
                    value={commitTitle}
                    onFocus={() => setTitleFocused(true)}
                    onBlur={() => setTitleFocused(false)}
                    onChange={(e) => setCommitTitle(e.target.value)}
                    placeholder={t('worktreeMergeCommitTitlePh')}
                    className="w-full rounded-lg border border-line bg-bg-panel pl-3 pr-7 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
                  />
                  {commitTitle.length > 0 && (titleHovered || titleFocused) && (
                    <Tip content={t('worktreeMergeClearTitle')}>
                      <button
                        type="button"
                        aria-label={t('worktreeMergeClearTitle')}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setCommitTitle('');
                          titleInputRef.current?.focus();
                        }}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 flex h-5 w-5 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <X size={12} />
                      </button>
                    </Tip>
                  )}
                </div>
                {!!meta?.title && meta.title !== '新会话' && meta.title !== 'New chat' && (
                  <Tip content={t('worktreeMergeTitleFromChatTip')}>
                    <button
                      onClick={() => setCommitTitle(meta.title)}
                      className="shrink-0 rounded-lg px-2 py-1.5 text-[11.5px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                    >
                      {t('worktreeMergeTitleFromChat')}
                    </button>
                  </Tip>
                )}
              </div>
            )}
            {view === 'nothing' && (
              <>
                <p className="mb-2 text-ui text-ink-soft">{t('worktreeMergeNothing')}</p>
                {data.returnTrimsContext && (
                  <p className="mb-2 text-[11px] leading-relaxed text-ink-faint">{t('worktreeMergeCleanupTrimsContext')}</p>
                )}
              </>
            )}
            {view === 'merge' && (
              <div className="mb-2 flex items-baseline gap-1.5 text-ui text-ink">
                <GitMerge size={13} className="shrink-0 self-center text-accent" />
                <span className="leading-[20px]">
                  {t('worktreeMergeSummary', { n: totalAhead, base: bases.join(' / ') })}
                </span>
              </div>
            )}
            <div className="scroll-quiet max-h-64 space-y-2 overflow-y-auto overscroll-contain">
              {entries.map((e) => (
                <EntryCard key={entryKey(e)} e={e} t={t} errorText={entryErrors[entryKey(e)]} showPath={view === 'conflict'} />
              ))}
            </div>
            {(view === 'merge' || view === 'conflict') && cleanupRow}
          </>
        )}

        {view !== 'loading' && (
          <div className="mt-5 flex justify-end gap-2">
            {buttons()}
          </div>
        )}
      </DialogFrame>

      {/* 中止合并（破坏性）：嵌套二次确认框。 */}
      <DialogFrame
        open={confirmAbort}
        onClose={() => setConfirmAbort(false)}
        z="z-50"
        closeOnBackdrop
        ariaLabel={t('worktreeMergeAbortTitle')}
        onEnter={() => void doAbort()}
        className="w-[380px] rounded-modal border border-line bg-bg p-5 shadow-2xl"
      >
        <div className="mb-3 flex items-center gap-2">
          <TriangleAlert size={16} className="shrink-0 text-warn" />
          <span className="text-sm font-semibold">{t('worktreeMergeAbortTitle')}</span>
        </div>
        <p className="text-ui leading-relaxed text-ink-soft">{t('worktreeMergeAbortHint')}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={() => setConfirmAbort(false)} disabled={busy === 'abort'} className={ghostBtn}>
            {t('cancel')}
          </button>
          <button data-autofocus onClick={() => void doAbort()} disabled={busy === 'abort'} className={dangerBtn}>
            {busy === 'abort' && <BrandSpinner size={13} color="var(--err)" />}
            {t('worktreeMergeAbort')}
          </button>
        </div>
      </DialogFrame>
    </>
  );
}
