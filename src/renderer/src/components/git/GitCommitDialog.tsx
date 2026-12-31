/**
 * GitCommitDialog — App 根单挂载的轻量 Git 收口弹窗（mode: 'commit' | 'push'）。
 *
 * - 全程走常规 Git 钩子，无 --no-verify 或跳过钩子按钮；
 * - 单一无边框 textarea（3 行自适应至 6 行，Ctrl/Cmd+Enter 提交并守卫 IME）；
 * - 提交执行中（busy === 'commit'）吞掉关闭/Esc（P1 无 git:cancel IPC）；
 * - D3：Toast 无交互按钮；D4：mode="window", closeOnBackdrop={false}。
 */

import { useEffect, useMemo, useRef } from 'react';
import { GitCommitHorizontal, RefreshCw, Upload, X } from 'lucide-react';

import { baseName } from '@shared/format';
import { appendDraftText } from '@shared/text';
import {
  getCommitAndPushDisableReason,
  usableChatTitleForCommit,
  type GitCommitResult,
  type GitPushResult,
} from '@shared/gitShip';
import {
  useGitShipController,
  validatePushDraft,
  type GitShipClient,
} from '@shared-ui/hooks/useGitShipController';
import { invalidateSessionGitStatus } from '../../hooks/useSessionGitStatus';
import { invalidateWorktreeMergePrecheck } from '../../hooks/useWorktreeMergePrecheck';
import { useT } from '../../i18n';
import { rlog } from '../../log/logger';
import { useChatStore } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { BrandSpinner } from '../brand';
import DialogFrame, { COLUMN_DIALOG_WIDTH, DialogFooter, DialogHeader } from '../DialogFrame';
import { Tip } from '../Tip';
import { GitCommitRepoCard, GitPushRepoCard } from './GitRepoCard';

const gitShipClient: GitShipClient = {
  fetchStatus: (sessionId, opts) => window.cyberslots.gitSessionStatus(sessionId, opts),
  fetchPlan: (sessionId) => window.cyberslots.gitCommitPlan(sessionId),
  commit: (req) => window.cyberslots.gitCommit(req),
  push: (req) => window.cyberslots.gitPush(req),
};

export default function GitCommitDialog(): JSX.Element {
  const t = useT();
  const dialog = useChatStore((s) => s.gitCommitDialog);
  const sessionId = dialog?.sessionId ?? null;
  const mode = dialog?.mode ?? 'commit';
  const returnToMerge = dialog?.returnToMerge;
  const meta = useChatStore((s) =>
    sessionId ? s.sessions.find((m) => m.id === sessionId) : undefined,
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const refreshAllFor = (sid: string): void => {
    invalidateWorktreeMergePrecheck(sid);
    invalidateSessionGitStatus(sid);
    void useChatStore.getState().refreshWorktreePending();
    useChatStore.getState().bumpWorktreeDirty();
    useChatStore.getState().refreshSessionChanges(sid);
  };

  const ctrl = useGitShipController({
    open: Boolean(dialog && sessionId),
    sessionId,
    mode,
    returnToMerge,
    client: gitShipClient,
    isCurrentSession: (sid) => useChatStore.getState().gitCommitDialog?.sessionId === sid,
    onBusyChange: (busy) => useChatStore.getState().setGitCommitBusy(busy),
    onAfterCommit: (sid, res: GitCommitResult) => {
      refreshAllFor(sid);
      const done = res.results.filter((r) => r.status === 'done');
      const allOk = res.results.every((r) => r.status !== 'error');
      const warnResult = res.results.find((r) => r.indexSyncFailed || r.postCommitTimeout);
      const hasStale = res.results.some((r) => r.code === 'PLAN_STALE' || r.code === 'BRANCH_CHANGED');
      if (warnResult) {
        const parts: string[] = [
          t('gitShipCommitSuccessToast', {
            hash: warnResult.hash ?? '',
            branch: warnResult.branch,
          }),
        ];
        if (warnResult.indexSyncFailed) {
          parts.push(warnResult.indexSyncError || t('gitShipErrProbeFailed'));
        }
        if (warnResult.postCommitTimeout) {
          parts.push(t('gitShipErrTimeout'));
        }
        if (hasStale) parts.push(t('gitShipPlanStale'));
        showToast({ message: parts.join(' · '), kind: 'warn' });
      } else if (allOk && done.length > 0) {
        const first = done[0]!;
        showToast({
          message: t('gitShipCommitSuccessToast', {
            hash: first.hash ?? '',
            branch: first.branch,
          }),
          kind: 'success',
        });
      } else if (hasStale) {
        showToast({ message: t('gitShipPlanStale'), kind: 'warn' });
      }
    },
    onPushSkipped: (_sid, skipped) => {
      const reason = skipped[0]?.reason;
      const msg =
        reason === 'behind'
          ? t('gitShipDisableBehind')
          : reason === 'no-remote'
            ? t('gitShipDisableNoRemote')
            : reason === 'detached'
              ? t('gitShipDisableDetached')
              : reason === 'unborn'
                ? t('gitShipDisableUnborn')
                : reason === 'mismatch'
                  ? t('gitShipDisableMismatch')
                  : t('gitShipPushSkippedLabel');
      showToast({ message: msg, kind: 'warn' });
    },
    onAfterPush: (sid, res: GitPushResult) => {
      refreshAllFor(sid);
      const failed = res.results.filter((r) => r.status === 'error');
      if (failed.length > 0) {
        useChatStore.getState().setGitPushError(sid, failed);
        return;
      }
      useChatStore.getState().clearGitPushError(sid);
      const done = res.results.find((r) => r.status === 'done');
      if (done) {
        const target = `${done.remote ?? ''}/${done.remoteBranch ?? done.branch}`;
        if (done.upstreamSet === false) {
          showToast({ message: t('gitShipPushUpstreamUnbound', { target }), kind: 'warn' });
        } else {
          showToast({ message: t('gitShipPushSuccessToast', { target }), kind: 'success' });
        }
      }
    },
    onAutoClose: (sid, m) => {
      if (m.returnToMerge) {
        useChatStore.getState().returnFromCommitToMerge(sid);
      } else {
        useChatStore.getState().closeGitCommitDialog();
      }
    },
    onActionError: (action, sid, err) => {
      rlog.error('chat', `gitShip ${action} failed`, { sessionId: sid }, err);
    },
  });

  const handleClose = (): void => {
    if (ctrl.busy === 'commit' || ctrl.busy === 'push') return;
    ctrl.cancelAutoClose();
    if (sessionId && returnToMerge) {
      useChatStore.getState().returnFromCommitToMerge(sessionId);
    } else {
      useChatStore.getState().closeGitCommitDialog();
    }
  };

  const chatTitleFill = useMemo(
    () => usableChatTitleForCommit(meta?.title),
    [meta?.title],
  );

  const commitPushDisableReason = useMemo(() => {
    if (!ctrl.selectedReposForCommit.length) return null;
    for (const item of ctrl.selectedReposForCommit) {
      const reason = getCommitAndPushDisableReason(item.repo.status, false);
      if (reason) return reason;
    }
    return null;
  }, [ctrl.selectedReposForCommit]);

  const disableTip = (() => {
    switch (commitPushDisableReason) {
      case 'detached': return t('gitShipDisableDetached');
      case 'unborn': return t('gitShipDisableUnborn');
      case 'op-in-progress': return t('gitBranchOpInProgress', { op: ctrl.selectedReposForCommit.find((x) => x.repo.status.opInProgress)?.repo.status.opInProgress ?? 'git' });
      case 'no-remote': return t('gitShipDisableNoRemote');
      case 'behind': return t('gitShipDisableBehind');
      case 'mismatch': return t('gitShipDisableMismatch');
      default: return '';
    }
  })();

  const autoGrowTextarea = (el: HTMLTextAreaElement): void => {
    el.style.height = 'auto';
    const maxPx = 6 * 20;
    el.style.height = `${Math.min(el.scrollHeight, maxPx)}px`;
  };

  useEffect(() => {
    if (ctrl.messageMode === 'unified' && textareaRef.current) {
      autoGrowTextarea(textareaRef.current);
    }
  }, [ctrl.messageMode]);

  const onMessageKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (ctrl.canSubmitCommit) void ctrl.runCommit(false);
    }
  };

  const repos = ctrl.plan?.repos ?? [];
  const multiRepo = repos.length > 1;
  const nonGitEntries = Object.entries(ctrl.plan?.nonGitFileCounts ?? {});
  const isBusy = ctrl.busy === 'commit' || ctrl.busy === 'push';
  const isLocked = isBusy || ctrl.busy === 'done';
  const pushDraftInvalid =
    mode === 'push' &&
    ctrl.pushTargetRepos.some((r) => !validatePushDraft(r, ctrl.remoteDraftByRepo[r.checkoutKey]));

  const commitAndPushBtn = (
    <button
      type="button"
      disabled={!ctrl.canSubmitCommit || commitPushDisableReason !== null}
      onClick={() => void ctrl.runCommit(true)}
      className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-50"
    >
      {ctrl.busy === 'push' ? <BrandSpinner size={12} color="#fff" /> : <Upload size={13} />}
      <span>{t('gitShipCommitAndPush')}</span>
    </button>
  );

  return (
    <DialogFrame
      open={Boolean(dialog && sessionId)}
      mode="window"
      tier="confirm"
      closeOnBackdrop={false}
      onClose={handleClose}
      ariaLabel={mode === 'push' ? t('gitShipDialogPushTitle') : t('gitShipDialogCommitTitle')}
      className={`${COLUMN_DIALOG_WIDTH} flex max-h-[84vh] flex-col rounded-modal border border-line bg-bg shadow-2xl`}
    >
      <DialogHeader scrollDivider className="gap-2 px-5 py-3.5">
        {mode === 'push' ? (
          <Upload size={15} className="shrink-0 text-accent" />
        ) : (
          <GitCommitHorizontal size={15} className="shrink-0 text-accent" />
        )}
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">
          {mode === 'push' ? t('gitShipDialogPushTitle') : t('gitShipDialogCommitTitle')}
        </span>
        <button
          type="button"
          disabled={isBusy}
          onClick={ctrl.reload}
          aria-label={t('gitShipRefreshList')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
        >
          <RefreshCw size={13} className={ctrl.loading ? 'animate-spin' : ''} />
        </button>
        <button
          type="button"
          disabled={isBusy}
          onClick={handleClose}
          aria-label={t('gitShipDialogClose')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
        >
          <X size={15} />
        </button>
      </DialogHeader>

      <div
        data-testid="git-commit-scroll-body"
        className="scroll-quiet min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain px-5 py-3"
      >
        {ctrl.loading && !ctrl.plan && !ctrl.pushStatus && (
          <div className="flex items-center justify-center gap-2 py-8 text-ui text-ink-faint">
            <BrandSpinner size={14} color="var(--accent)" />
          </div>
        )}

        {(ctrl.loadError || ctrl.actionError) && (
          <div className="rounded-lg bg-err/10 px-3 py-2 text-[11.5px] text-err">
            {ctrl.loadError ||
              (ctrl.actionError === 'PUSH_TARGET_MISMATCH'
                ? t('gitShipErrPushMismatch')
                : ctrl.actionError)}
          </div>
        )}

        {mode === 'commit' && ctrl.plan && (
          <>
            <div className="space-y-2">
              {repos.map((repo) => (
                <GitCommitRepoCard
                  key={repo.status.checkoutKey}
                  repo={repo}
                  isWorktree={ctrl.plan!.isWorktree}
                  selectedPaths={ctrl.selectedByRepo[repo.status.checkoutKey] ?? new Set()}
                  disabled={isLocked}
                  messageMode={ctrl.messageMode}
                  repoMessage={ctrl.perCheckoutMessage[repo.status.checkoutKey] ?? ''}
                  outcome={ctrl.outcomes[repo.status.checkoutKey]}
                  onToggleFile={(relPath) => ctrl.toggleFile(repo.status.checkoutKey, relPath)}
                  onSetRepoSelection={(paths) => ctrl.setRepoSelection(repo.status.checkoutKey, paths)}
                  onChangeRepoMessage={(msg) => ctrl.setRepoMessage(repo.status.checkoutKey, msg)}
                />
              ))}
            </div>

            {nonGitEntries.length > 0 && (
              <div className="px-1 text-[11px] text-ink-faint">
                {nonGitEntries.map(([ngRoot, count]) => (
                  <div key={ngRoot}>
                    {t('gitShipNonGitNote', { names: baseName(ngRoot), n: count })}
                  </div>
                ))}
              </div>
            )}

            {ctrl.plan.shadowUnseenCount > 0 && (
              <div className="px-1 text-[11px] text-ink-faint">
                {t('gitShipShadowUnseenNote', { n: ctrl.plan.shadowUnseenCount })}
              </div>
            )}
          </>
        )}

        {mode === 'push' && ctrl.pushStatus && (
          <div className="space-y-2">
            {ctrl.pushStatus.repos.map((r) => (
              <GitPushRepoCard
                key={r.checkoutKey}
                repo={r}
                selected={ctrl.pushSelectedKeys.has(r.checkoutKey)}
                disabled={isLocked}
                draft={
                  ctrl.remoteDraftByRepo[r.checkoutKey] ?? {
                    remote: r.pushRemote ?? r.remotes[0] ?? '',
                    remoteBranch: r.pushBranch ?? r.branch,
                  }
                }
                setUpstream={ctrl.setUpstreamByRepo[r.checkoutKey] ?? true}
                outcome={ctrl.outcomes[r.checkoutKey]}
                onToggle={() => ctrl.togglePushRepo(r.checkoutKey)}
                onChangeDraft={(patch) => ctrl.setRepoRemoteDraft(r.checkoutKey, patch)}
                onChangeSetUpstream={(v) => ctrl.setRepoSetUpstream(r.checkoutKey, v)}
              />
            ))}
            <div className="px-1 text-[10.5px] text-ink-faint">{t('gitShipDialogNoPushRules')}</div>
          </div>
        )}
      </div>

      {mode === 'commit' && ctrl.plan && (
        <div
          data-testid="git-commit-message-pinned"
          data-scroll-divider=""
          className="shrink-0 border-t border-line/60 px-5 pt-3"
        >
          <div className="rounded-xl bg-bg-panel/60 px-3 py-2.5">
            <div className="mb-1.5 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-ink-soft">
                {t('gitShipMessageLabel')}
              </span>
              {multiRepo && (
                <div className="flex shrink-0 items-center gap-1 rounded-md bg-bg-active/60 p-0.5 text-[10.5px]">
                  <button
                    type="button"
                    disabled={isLocked}
                    onClick={() => ctrl.setMessageMode('unified')}
                    className={`whitespace-nowrap rounded px-2 py-0.5 transition ${
                      ctrl.messageMode === 'unified' ? 'bg-bg text-ink shadow-sm' : 'text-ink-faint'
                    }`}
                  >
                    {t('gitShipMessageUnified')}
                  </button>
                  <button
                    type="button"
                    disabled={isLocked}
                    onClick={() => ctrl.setMessageMode('per-repo')}
                    className={`whitespace-nowrap rounded px-2 py-0.5 transition ${
                      ctrl.messageMode === 'per-repo' ? 'bg-bg text-ink shadow-sm' : 'text-ink-faint'
                    }`}
                  >
                    {t('gitShipMessagePerRepo')}
                  </button>
                </div>
              )}
              {ctrl.messageMode === 'unified' && chatTitleFill && (
                <button
                  type="button"
                  disabled={isLocked}
                  onClick={() => {
                    const nextMessage = appendDraftText(ctrl.unifiedMessage, chatTitleFill, ' ', { dedupe: true });
                    ctrl.setUnifiedMessage(nextMessage);
                    if (textareaRef.current) {
                      textareaRef.current.value = nextMessage;
                      autoGrowTextarea(textareaRef.current);
                    }
                  }}
                  className="shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('gitShipFillChatTitle')}
                </button>
              )}
            </div>
            {ctrl.messageMode === 'unified' && (
              <textarea
                ref={textareaRef}
                rows={3}
                disabled={isLocked}
                value={ctrl.unifiedMessage}
                onKeyDown={onMessageKeyDown}
                onChange={(e) => {
                  ctrl.setUnifiedMessage(e.target.value);
                  autoGrowTextarea(e.target);
                }}
                placeholder={t('gitShipMessagePh')}
                className="w-full resize-none bg-transparent text-[12.5px] leading-5 text-ink outline-none placeholder:text-ink-faint"
              />
            )}
            <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-ink-faint">
              <span>{t('gitShipMessageHint')}</span>
              <span className="shrink-0 whitespace-nowrap tabular-nums">
                {ctrl.totalSelectedFiles > 0
                  ? multiRepo
                    ? t('gitShipDialogCommitRepoSummary', {
                        repos: ctrl.selectedReposForCommit.length,
                        files: ctrl.totalSelectedFiles,
                      })
                    : t('gitShipDialogCommitCountSummary', { n: ctrl.totalSelectedFiles })
                  : t('gitShipDialogNoFilesSelected')}
              </span>
            </div>
          </div>
        </div>
      )}

      <DialogFooter
        scrollDivider={!(mode === 'commit' && ctrl.plan)}
        className="items-center justify-between gap-2 px-5 py-3"
      >
        <span className="min-w-0 truncate text-[11px] text-ink-faint">
          {ctrl.busy === 'commit'
            ? t('gitShipCommittingHooks')
            : ctrl.busy === 'push'
              ? t('gitShipPushing')
              : ''}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={isBusy}
            onClick={handleClose}
            className="shrink-0 whitespace-nowrap rounded-full bg-bg-panel px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
          >
            {t('gitShipDialogCancel')}
          </button>
          {mode === 'commit' ? (
            <>
              <button
                type="button"
                disabled={!ctrl.canSubmitCommit}
                onClick={() => void ctrl.runCommit(false)}
                className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-bg-active px-4 py-1.5 text-ui font-medium text-ink transition hover:bg-bg-hover disabled:opacity-50"
              >
                {ctrl.busy === 'commit' && <BrandSpinner size={12} color="var(--accent)" />}
                <span>{t('gitShipCommitSelected')}</span>
              </button>
              <Tip content={disableTip} disabled={!disableTip}>
                <span className="inline-flex shrink-0">{commitAndPushBtn}</span>
              </Tip>
            </>
          ) : (
            <button
              type="button"
              disabled={isLocked || ctrl.pushTargetRepos.length === 0 || pushDraftInvalid}
              onClick={() => void ctrl.runPushOnly()}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {ctrl.busy === 'push' ? <BrandSpinner size={12} color="#fff" /> : <Upload size={13} />}
              <span>{t('gitShipPushConfirm')}</span>
            </button>
          )}
        </div>
      </DialogFooter>
    </DialogFrame>
  );
}
