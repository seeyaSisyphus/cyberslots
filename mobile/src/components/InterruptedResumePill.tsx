/**
 * InterruptedResumePill — 会话详情页输入框上方的「恢复中断任务」行条。
 *
 * 用户在首页点进中断会话查看上下文后，`session.markRead({ keepInterrupted: true })`
 * 会保留 `interrupted` 标记，让用户在看清中断点后随时一键点击 `[▷ 继续处理]` 接续执行，
 * 也可点右侧 `×` 永久取消中断提醒或左滑暂退本行条。
 *
 * 严格遵循 rails 契约（契约 49 / 443）：经 RailRow / RailRowButton / RailIconSlot 渲染，
 * 左侧类别图标槽保持静态琥珀圆点，spinner 仅落在右侧行动按钮内部。
 */
import { useState } from 'react';
import { Play, X } from 'lucide-react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import {
  dismissInterruptedSession,
  resumeInterruptedSession,
  usePillDismissedSig,
  writePillDismissedSig,
} from '../store/interruptedTasks';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { RailIconSlot, RailRow, RailRowButton } from './RailRow';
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
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);

  const signature = String(interruptedAt);
  if (dismissedSig === signature) return null;

  const dismissing = dismissingSig !== null && dismissingSig === signature;

  const handleSnooze = (): void => {
    if (dismissing) return;
    setDismissingSig(signature);
    setTimeout(() => {
      writePillDismissedSig(sessionId, signature);
      setDismissingSig(null);
    }, 210);
  };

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
      onUndoDismiss={() => {
        writePillDismissedSig(sessionId, '');
        setDismissingSig(null);
      }}
      dismissToastText={t('interruptedPillDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <RailRow>
        <RailRowButton variant="bare" disabled={resuming} onClick={handleResume}>
          <RailIconSlot>
            <span className="h-[7px] w-[7px] rounded-full" style={{ background: 'var(--warn)' }} />
          </RailIconSlot>
          <span className="min-w-0 flex-1 truncate font-medium" style={{ color: 'var(--ink)' }}>
            {t('interruptedPillLabel')}
          </span>
          <span
            className="flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
            style={{ background: 'color-mix(in srgb, var(--warn) 14%, transparent)', color: 'var(--warn)' }}
          >
            {resuming ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={10} fill="currentColor" />}
            <span>{resuming ? t('interruptedResuming') : t('interruptedResumeTask')}</span>
          </span>
        </RailRowButton>
        <button
          type="button"
          aria-label={t('interruptedDismiss')}
          onClick={() => {
            haptics.impact('light');
            void dismissInterruptedSession(sessionId);
          }}
          className="flex h-7 w-7 shrink-0 items-center justify-center self-center rounded-md active:opacity-60"
          style={{ color: 'var(--ink-faint)' }}
        >
          <X size={12} />
        </button>
      </RailRow>
    </SwipeRail>
  );
}

export default InterruptedResumePill;
