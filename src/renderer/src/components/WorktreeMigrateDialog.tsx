/**
 * WorktreeMigrateDialog — 普通会话派生隔离 Worktree 确认框：
 * ChatView 头部 ⋯ 菜单「在隔离 Worktree 中继续…」打开。
 *
 * 接入双端共享状态机 @shared-ui/hooks/useWorktreeIsolateController：
 *   - 预检分支基线、源目录未提交改动数、引擎上下文精简提示；
 *   - 支持可选自定义任务分支名（实时校验 + 服务端冲突/非法行内透出）；
 *   - 创建成功后 adoptBranchedSession 切入新隔离会话并弹全局 Toast。
 * 有文本输入 —— 禁止 click-outside 关闭（DialogFrame 默认关闭，Esc/取消可关）。
 */

import { useId } from 'react';
import { GitBranch, Info } from 'lucide-react';

import {
  isWorktreeBranchNameErrorCode,
  isWorktreeIsolateCleanlinessBlocked,
  worktreeBranchNameErrorKey,
  worktreeIsolateIneligibleMessageSpec,
  worktreeIsolateSubmitErrorSpec,
  type WorktreeIsolatePrecheck,
} from '@shared/worktreeIsolate';
import {
  useWorktreeIsolateController,
  type WorktreeIsolateBranchFieldError,
} from '@shared-ui/hooks/useWorktreeIsolateController';
import { useT } from '../i18n';
import { rlog } from '../log/logger';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';

function formatBranchFieldError(
  err: WorktreeIsolateBranchFieldError,
  t: ReturnType<typeof useT>,
): string {
  if (err.kind === 'validation') {
    return t(worktreeBranchNameErrorKey(err.code));
  }
  if (err.kind === 'exists') {
    return t('worktreeIsolateBranchExists', { branch: err.branch });
  }
  if (isWorktreeBranchNameErrorCode(err.message)) {
    return t(worktreeBranchNameErrorKey(err.message));
  }
  return t('worktreeIsolateBranchInvalid');
}

export default function WorktreeMigrateDialog({
  sessionId,
  open,
  onClose,
  initialPrecheck,
}: {
  sessionId: string;
  open: boolean;
  onClose: () => void;
  initialPrecheck?: WorktreeIsolatePrecheck | null;
}): JSX.Element {
  const t = useT();
  const branchInputId = useId();
  const {
    precheck,
    loadingPrecheck,
    precheckError,
    branchName,
    setBranchName,
    branchFieldError,
    submitError,
    submitErrorKind,
    submitResidues,
    submitting,
    canSubmit,
    submit,
    reloadPrecheck,
  } = useWorktreeIsolateController({
    open,
    sessionId,
    initialPrecheck,
    loadPrecheck: (sid) => window.cyberslots.worktreeIsolatePrecheck({ sessionId: sid }),
    submitBranch: (req) => window.cyberslots.worktreeBranchToWorktree(req),
    onSuccess: (result) => {
      useChatStore.getState().adoptBranchedSession(result.meta);
      onClose();
      const branch = result.meta.worktree?.branch ?? '';
      const baseMsg = t('worktreeIsolateSuccess', { branch });
      const warningText = (result.warnings ?? []).filter(Boolean).join(t('punctSemicolon'));
      showToast(
        warningText
          ? {
              message: `${baseMsg}${t('punctParenOpen')}${warningText}${t('punctParenClose')}`,
              kind: 'warn',
              duration: 6000,
            }
          : {
              message: baseMsg,
              kind: 'success',
            },
      );
    },
    onError: (err) => {
      rlog.error('chat', 'worktreeBranchToWorktree ipc failed', { sessionId }, err);
    },
  });

  const close = (): void => {
    if (submitting) return;
    onClose();
  };

  const base = precheck?.baseBranches?.filter(Boolean).join(' / ');
  const checkingWithSeed = loadingPrecheck && Boolean(precheck);

  return (
    <DialogFrame
      open={open}
      onClose={close}
      z="z-50"
      ariaLabel={t('worktreeIsolateTitle')}
      onEnter={() => {
        if (canSubmit) void submit();
      }}
      className="w-[440px] rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="mb-3 flex items-center gap-2">
        <GitBranch size={16} className="shrink-0 text-accent" />
        <span className="text-sm font-semibold">{t('worktreeIsolateTitle')}</span>
      </div>

      <p className="text-ui leading-relaxed text-ink-soft">
        {base ? t('worktreeIsolateHintWithBase', { base }) : t('worktreeIsolateHint')}
      </p>

      {loadingPrecheck && !precheck && (
        <div className="mt-3 flex items-center gap-2 text-ui text-ink-soft">
          <BrandSpinner size={13} className="shrink-0" />
          <span>{t('worktreeIsolateChecking')}</span>
        </div>
      )}

      {!loadingPrecheck && precheckError && (
        <div role="alert" className="mt-3 flex items-center gap-2 rounded-lg bg-err/10 px-3 py-2 text-ui text-err">
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{precheckError}</span>
          <button
            type="button"
            onClick={reloadPrecheck}
            className="shrink-0 rounded-full border border-err/30 px-2.5 py-0.5 text-[11.5px] font-medium text-err transition hover:bg-err/10"
          >
            {t('retry')}
          </button>
        </div>
      )}

      {precheck && !precheck.eligible && (() => {
        const spec = worktreeIsolateIneligibleMessageSpec(precheck);
        const canRetry = isWorktreeIsolateCleanlinessBlocked(precheck) || precheck.reason === 'busy';
        return (
          <div className="mt-3 flex items-center gap-2 rounded-lg bg-warn/10 px-3 py-2 text-ui text-warn">
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              {t(spec.key, spec.params)}
            </span>
            {canRetry && (
              <button
                type="button"
                onClick={reloadPrecheck}
                disabled={loadingPrecheck}
                className="shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium text-warn transition hover:bg-warn/10 disabled:opacity-50"
              >
                {t('retry')}
              </button>
            )}
          </div>
        );
      })()}

      <div className="mt-3">
        <label htmlFor={branchInputId} className="block text-[12px] font-medium text-ink-soft">
          {t('worktreeIsolateBranchLabel')}
        </label>
        <input
          id={branchInputId}
          data-autofocus
          type="text"
          className="mt-1.5 w-full rounded-lg border border-line bg-bg-input px-3 py-1.5 font-mono text-ui text-ink outline-none transition placeholder:text-ink-faint focus:border-accent disabled:opacity-60"
          placeholder={t('worktreeIsolateBranchPlaceholder')}
          value={branchName}
          onChange={(e) => setBranchName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && canSubmit) {
              e.preventDefault();
              void submit();
            }
          }}
          disabled={submitting || Boolean(precheck && !precheck.eligible)}
        />
        {branchFieldError && (
          <div className="mt-1.5 text-[11.5px] text-err">
            {formatBranchFieldError(branchFieldError, t)}
          </div>
        )}
      </div>

      {precheck?.eligible && precheck.sourceDirtyCount > 0 && (
        <div className="mt-2.5 flex items-baseline gap-1.5 text-[12px] leading-relaxed text-ink-soft">
          <Info size={13} className="shrink-0 self-center text-ink-faint" />
          <span>{t('worktreeIsolateSourceDirtyNote', { n: precheck.sourceDirtyCount })}</span>
        </div>
      )}

      {precheck?.eligible && (precheck.externalChangedCount ?? 0) > 0 && (
        <div
          className={`${precheck.sourceDirtyCount > 0 ? 'mt-1.5' : 'mt-2.5'} flex items-baseline gap-1.5 text-[12px] leading-relaxed text-ink-soft`}
        >
          <Info size={13} className="shrink-0 self-center text-ink-faint" />
          <span>{t('worktreeIsolateExternalChangesNote', { n: precheck.externalChangedCount! })}</span>
        </div>
      )}

      {precheck?.eligible && precheck.rehomeTrimsContext && (
        <div className="mt-1.5 flex items-baseline gap-1.5 text-[12px] leading-relaxed text-ink-soft">
          <Info size={13} className="shrink-0 self-center text-ink-faint" />
          <span>{t('worktreeIsolateTrimsContextNote')}</span>
        </div>
      )}

      {(submitError || submitResidues.length > 0) && (() => {
        const errSpec = submitError ? worktreeIsolateSubmitErrorSpec(submitErrorKind, submitError) : null;
        const detail = submitError ? (errSpec ? t(errSpec.key, errSpec.params) : submitError) : null;
        return (
          <div role="alert" className="mt-3 break-words [overflow-wrap:anywhere] rounded-lg bg-err/10 px-3 py-2 text-ui text-err">
            {detail && <div>{t('worktreeIsolateFailed', { msg: detail })}</div>}
            {submitResidues.length > 0 && (
              <div className={`${detail ? 'mt-1.5 ' : ''}text-[11.5px] leading-relaxed text-err/90`}>
                {t('worktreeIsolateResidueHint', { items: submitResidues.join(t('punctSemicolon')) })}
              </div>
            )}
          </div>
        );
      })()}

      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          onClick={close}
          disabled={submitting}
          className="rounded-full border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-50"
        >
          {t('cancel')}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!canSubmit}
          className="flex items-center gap-1.5 rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-70"
        >
          {submitting || checkingWithSeed ? <BrandSpinner size={13} color="#fff" className="shrink-0" /> : null}
          {submitting
            ? t('worktreeIsolateBusy')
            : checkingWithSeed
              ? t('worktreeIsolateChecking')
              : t('worktreeIsolateRun')}
        </button>
      </div>
    </DialogFrame>
  );
}
