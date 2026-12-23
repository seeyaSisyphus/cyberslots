/**
 * WorktreeMigrateSheet — 手机端「在隔离 Worktree 中继续」抽屉。
 *
 * 消费双端共享无头状态机 `@shared-ui/hooks/useWorktreeIsolateController`：
 *  - 打开时拉取 `worktree.isolatePrecheck`（可选接收标题菜单预检结果作首帧种子）；
 *  - 可选任务分支名输入 + 实时合法性校验 + 服务端错误码映射；
 *  - 严格遵循契约 1（去硬线）、契约 2（去嵌套框）、契约 42（禁遮罩点击关闭 + 返回键拦截）、
 *    契约 57（同心圆角）、契约 83 / 180（Hug Content + `shrink-0` 钉底双按钮）。
 */

import { useCallback, useId } from 'react';
import { GitBranch, X } from 'lucide-react';

import {
  useWorktreeIsolateController,
  type WorktreeIsolateBranchFieldError,
} from '@shared-ui/hooks/useWorktreeIsolateController';
import {
  isWorktreeBranchNameErrorCode,
  isWorktreeIsolateCleanlinessBlocked,
  worktreeBranchNameErrorKey,
  worktreeIsolateIneligibleMessageSpec,
  worktreeIsolateSubmitErrorSpec,
  type WorktreeIsolatePrecheck,
} from '@shared/worktreeIsolate';
import type { RemoteWorktreeBranchResult } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { BrandSpinner } from './BrandSpinner';
import { Sheet } from './Sheet';

export interface WorktreeMigrateSheetProps {
  open: boolean;
  sessionId: string;
  initialPrecheck?: WorktreeIsolatePrecheck | null;
  onClose: () => void;
  onSuccess: (res: RemoteWorktreeBranchResult) => void;
}

function formatBranchFieldError(
  err: WorktreeIsolateBranchFieldError | null,
  t: ReturnType<typeof useT>,
): string | null {
  if (!err) return null;
  if (err.kind === 'validation') return t(worktreeBranchNameErrorKey(err.code));
  if (err.kind === 'exists') return t('worktreeIsolateBranchExists', { branch: err.branch });
  if (isWorktreeBranchNameErrorCode(err.message)) {
    return t(worktreeBranchNameErrorKey(err.message));
  }
  return t('worktreeIsolateBranchInvalid');
}

export default function WorktreeMigrateSheet({
  open,
  sessionId,
  initialPrecheck,
  onClose,
  onSuccess,
}: WorktreeMigrateSheetProps): JSX.Element {
  const t = useT();
  const branchInputId = useId();

  const loadPrecheck = useCallback(
    (sid: string) =>
      client.call('worktree.isolatePrecheck', { sessionId: sid }) as Promise<WorktreeIsolatePrecheck>,
    [],
  );

  const submitBranch = useCallback(
    (req: { sessionId: string; branchName?: string }) =>
      client.call('worktree.branchToWorktree', req, 60_000) as Promise<RemoteWorktreeBranchResult>,
    [],
  );

  const handleError = useCallback(() => {
    haptics.notification('error');
  }, []);

  const ctrl = useWorktreeIsolateController<RemoteWorktreeBranchResult>({
    open,
    sessionId,
    initialPrecheck,
    loadPrecheck,
    submitBranch,
    onSuccess,
    onError: handleError,
  });

  const handleClose = useCallback((): void => {
    if (ctrl.submitting) return;
    onClose();
  }, [ctrl.submitting, onClose]);

  useBackIntercept(open, handleClose, { modal: 'worktree-isolate' });

  const baseLabel = ctrl.precheck?.baseBranches?.filter(Boolean).join(' / ') ?? '';
  const branchErrText = formatBranchFieldError(ctrl.branchFieldError, t);
  const ineligible = !ctrl.loadingPrecheck && ctrl.precheck !== null && !ctrl.precheck.eligible;
  const inputDisabled = ctrl.submitting || ineligible;

  return (
    <Sheet open={open} onClose={handleClose} dock dismissable={false}>
      {/* 顶部标题行：去硬线（契约 1） */}
      <div className="flex shrink-0 items-center justify-between px-4 pb-2 pt-3">
        <span className="flex min-w-0 items-center gap-2 text-[14px] font-semibold text-ink">
          <GitBranch size={16} className="shrink-0 text-accent" />
          <span className="truncate">{t('worktreeIsolateTitle')}</span>
        </span>
        <button
          type="button"
          disabled={ctrl.submitting}
          onClick={handleClose}
          aria-label={t('close')}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-90 disabled:opacity-40"
        >
          <X size={15} />
        </button>
      </div>

      {/* 内容滚动区：Hug Content，去嵌套框（契约 2 / 83） */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 pb-3 pt-1">
        <p className="text-[12.5px] leading-relaxed text-ink-soft">
          {baseLabel ? t('worktreeIsolateHintWithBase', { base: baseLabel }) : t('worktreeIsolateHint')}
        </p>

        {ctrl.loadingPrecheck && !ctrl.precheck && (
          <div className="flex items-center gap-2 rounded-2xl bg-bg-panel px-3 py-2.5 text-[12px] text-ink-soft">
            <BrandSpinner size={14} />
            <span>{t('worktreeIsolateChecking')}</span>
          </div>
        )}

        {!ctrl.loadingPrecheck && ctrl.precheckError && (
          <div role="alert" className="flex items-center gap-2 rounded-2xl bg-err/10 px-3 py-2 text-[12px] text-err">
            <span className="min-w-0 flex-1 break-words">{ctrl.precheckError}</span>
            <button
              type="button"
              onClick={ctrl.reloadPrecheck}
              className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-err active:scale-95"
            >
              {t('retry')}
            </button>
          </div>
        )}

        {ineligible && ctrl.precheck && (() => {
          const spec = worktreeIsolateIneligibleMessageSpec(ctrl.precheck);
          const canRetry = isWorktreeIsolateCleanlinessBlocked(ctrl.precheck) || ctrl.precheck.reason === 'busy';
          return (
            <div role="status" className="flex items-center gap-2 rounded-2xl bg-bg-panel px-3 py-2.5 text-[12px] leading-relaxed text-warn">
              <span className="min-w-0 flex-1 break-words">{t(spec.key, spec.params)}</span>
              {canRetry && (
                <button
                  type="button"
                  onClick={ctrl.reloadPrecheck}
                  disabled={ctrl.loadingPrecheck}
                  className="shrink-0 rounded-full px-2.5 py-1 text-[11.5px] font-medium text-warn active:scale-95 disabled:opacity-50"
                >
                  {t('retry')}
                </button>
              )}
            </div>
          );
        })()}

        <div>
          <label htmlFor={branchInputId} className="mb-1.5 block text-[12px] font-medium text-ink-soft">
            {t('worktreeIsolateBranchLabel')}
          </label>
          <input
            id={branchInputId}
            type="text"
            value={ctrl.branchName}
            disabled={inputDisabled}
            onChange={(e) => ctrl.setBranchName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && ctrl.canSubmit) {
                e.preventDefault();
                haptics.impact('light');
                void ctrl.submit();
              }
            }}
            placeholder={t('worktreeIsolateBranchPlaceholder')}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className="w-full rounded-xl bg-bg-panel/80 px-3 py-2.5 font-mono text-[13px] text-ink outline-none placeholder:text-ink-faint focus:ring-1 focus:ring-accent/40 disabled:opacity-50"
          />
          {branchErrText && (
            <p role="alert" className="mt-1.5 text-[11.5px] leading-snug text-err">
              {branchErrText}
            </p>
          )}
        </div>

        {ctrl.precheck?.eligible && ctrl.precheck.sourceDirtyCount > 0 && (
          <p className="text-[11.5px] leading-relaxed text-ink-faint">
            {t('worktreeIsolateSourceDirtyNote', { n: ctrl.precheck.sourceDirtyCount })}
          </p>
        )}

        {ctrl.precheck?.eligible && (ctrl.precheck.externalChangedCount ?? 0) > 0 && (
          <p className="text-[11.5px] leading-relaxed text-ink-faint">
            {t('worktreeIsolateExternalChangesNote', { n: ctrl.precheck.externalChangedCount! })}
          </p>
        )}

        {ctrl.precheck?.eligible && ctrl.precheck.rehomeTrimsContext && (
          <p className="text-[11.5px] leading-relaxed text-ink-faint">
            {t('worktreeIsolateTrimsContextNote')}
          </p>
        )}

        {(ctrl.submitError || ctrl.submitResidues.length > 0) && (() => {
          const errSpec = ctrl.submitError
            ? worktreeIsolateSubmitErrorSpec(ctrl.submitErrorKind, ctrl.submitError)
            : null;
          const detail = ctrl.submitError
            ? (errSpec ? t(errSpec.key, errSpec.params) : ctrl.submitError)
            : null;
          return (
            <div role="alert" className="rounded-2xl bg-err/10 px-3 py-2 text-[12px] leading-snug text-err">
              {detail && <div>{t('worktreeIsolateFailed', { msg: detail })}</div>}
              {ctrl.submitResidues.length > 0 && (
                <div className={`${detail ? 'mt-1.5 ' : ''}text-[11.5px] leading-relaxed text-err/90`}>
                  {t('worktreeIsolateResidueHint', { items: ctrl.submitResidues.join(t('punctSemicolon')) })}
                </div>
              )}
            </div>
          );
        })()}
      </div>

      {/* 钉底双按钮区（卡片直接子节点 + shrink-0，软键盘抬起不压按钮，契约 180） */}
      <div className="flex shrink-0 gap-2.5 px-4 pb-4 pt-2">
        <button
          type="button"
          disabled={ctrl.submitting}
          onClick={handleClose}
          className="flex-1 rounded-full border border-line bg-bg-panel py-2.5 text-[13px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.98] disabled:opacity-40"
        >
          {t('cancel')}
        </button>
        <button
          type="button"
          disabled={!ctrl.canSubmit}
          onClick={() => {
            haptics.impact('light');
            void ctrl.submit();
          }}
          className="flex flex-[1.4] items-center justify-center gap-1.5 rounded-full py-2.5 text-[13px] font-semibold text-white shadow-sm transition active:scale-[0.98] disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
        >
          {ctrl.submitting ? (
            <>
              <BrandSpinner size={14} color="#fff" />
              <span>{t('worktreeIsolateBusy')}</span>
            </>
          ) : (
            <span>{t('worktreeIsolateRun')}</span>
          )}
        </button>
      </div>
    </Sheet>
  );
}
