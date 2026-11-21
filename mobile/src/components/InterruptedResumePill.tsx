/**
 * InterruptedResumePill — 会话详情页输入框上方的「恢复中断任务」行条。
 *
 * 用户在首页点进中断会话查看上下文后，`session.markRead({ keepInterrupted: true })`
 * 会保留 `interrupted` 标记，让用户在看清中断点后随时一键点击主行 `[▷ 继续处理]` 接续执行；
 * 右侧 `×` 与左滑统一走可撤销的暂退状态机。
 *
 * 严格遵循 rails 契约（契约 49 / 443）：主行经 RailHeaderRow 的 icon/title/actions 插槽渲染，
 * 左侧类别图标槽保持静态琥珀圆点，spinner 仅落在右侧行动按钮内部。
 */
import { useState } from 'react';
import { Play, X } from 'lucide-react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import {
  resumeInterruptedSession,
  usePillDismissedSig,
  writePillDismissedSig,
} from '../store/interruptedTasks';
import { useAsyncRailDismiss } from '../hooks/useRailDismiss';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { RailHeaderRow } from './RailRow';
import { SwipeRail } from './SwipeRail';

export function useInterruptedResumeView(
  sessionId: string,
  interrupted: { at: number } | undefined,
  busy: boolean,
): { at: number } | null {
  const dismissedSig = usePillDismissedSig(sessionId);
  if (busy || !interrupted) return null;
  if (dismissedSig === String(interrupted.at)) return null;
  return interrupted;
}

export function InterruptedResumePill({
  sessionId,
  interruptedAt,
  separator = false,
}: {
  sessionId: string;
  interruptedAt: number;
  separator?: boolean;
}): JSX.Element | null {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const dismissedSig = usePillDismissedSig(sessionId);
  const [resuming, setResuming] = useState(false);

  const signature = String(interruptedAt);
  // 离场态 / 落库复核 / 撤销 / 卸载与切会话清理全部收口到共享状态机。
  const { dismissing, handleDismiss: handleSnooze, handleUndoDismiss } = useAsyncRailDismiss({
    signature,
    resetKey: sessionId,
    onCommit: (committedKey) => writePillDismissedSig(sessionId, committedKey),
    onUndo: () => writePillDismissedSig(sessionId, ''),
  });
  if (dismissedSig === signature) return null;

  const handleResume = (): void => {
    if (resuming) return;
    haptics.impact('light');
    setResuming(true);
    void resumeInterruptedSession(sessionId)
      .then((outcome) => {
        if (outcome === 'resumed') {
          haptics.notification('success');
        } else if (outcome === 'busy') {
          showToast(t('interruptedBusy'));
        } else {
          haptics.notification('error');
          showToast(t('interruptedResumeFailed'));
        }
      })
      .finally(() => setResuming(false));
  };

  return (
    <SwipeRail
      onDismiss={handleSnooze}
      onUndoDismiss={handleUndoDismiss}
      dismissToastText={t('interruptedPillDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <RailHeaderRow
        icon={<span className="h-[7px] w-[7px] rounded-full" style={{ background: 'var(--warn)' }} />}
        title={t('interruptedPillLabel')}
        titleClassName="min-w-0 flex-1 truncate"
        trailing={
          <span
            className="flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
            style={{ background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }}
          >
            {resuming ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={10} fill="currentColor" />}
            <span>{resuming ? t('interruptedResuming') : t('interruptedResumeTask')}</span>
          </span>
        }
        onClick={handleResume}
        ariaLabel={t('interruptedResumeTask')}
        disabled={resuming}
        actions={
          <button
            type="button"
            aria-label={t('interruptedDismiss')}
            onClick={() => {
              haptics.impact('light');
              void handleSnooze().then((committed) => {
                if (!committed) return;
                showToast(t('interruptedPillDismissToast'), {
                  actionLabel: t('railUndo'),
                  onAction: handleUndoDismiss,
                });
              });
            }}
            className="flex h-5 w-5 shrink-0 items-center justify-center self-center rounded-md active:opacity-60"
            style={{ color: 'var(--ink-faint)' }}
          >
            <X size={12} />
          </button>
        }
        chevron="none"
      />
    </SwipeRail>
  );
}

export default InterruptedResumePill;
