/**
 * OnboardingTipBanner — 渐进式功能微提示共享原语：
 *  - `useDismissibleFlag(key)`: localStorage 记忆「已关闭 / 不再提示」（容错无痕/配额异常）
 *  - `<OnboardingTipBanner />`: 轻量单行提示条（用于 RaceSetup / WebBrowserPanel / Composer），
 *    带一键「知道了」关闭按钮，避免重型引导遮罩打断工作流。
 */

import { useCallback, useState } from 'react';
import { Lightbulb, X } from 'lucide-react';

import { useT } from '../../i18n';

export function useDismissibleFlag(storageKey: string): [boolean, () => void] {
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(storageKey) === 'true';
    } catch {
      return false;
    }
  });
  const dismiss = useCallback((): void => {
    setDismissed(true);
    try {
      localStorage.setItem(storageKey, 'true');
    } catch {
      // 隐私/配额受限时仍在本轮会话内生效。
    }
  }, [storageKey]);
  return [dismissed, dismiss];
}

export interface OnboardingTipBannerProps {
  storageKey: string;
  text: string;
  visible?: boolean;
  className?: string;
  testId?: string;
}

export default function OnboardingTipBanner({
  storageKey,
  text,
  visible = true,
  className = '',
  testId,
}: OnboardingTipBannerProps): JSX.Element | null {
  const t = useT();
  const [dismissed, dismiss] = useDismissibleFlag(storageKey);

  if (!visible || dismissed) return null;

  return (
    <div
      data-testid={testId}
      className={`flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/5 px-3 py-1.5 text-[11.5px] leading-4 text-ink-soft ${className}`}
    >
      <Lightbulb size={13} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1">{text}</span>
      <button
        type="button"
        onClick={dismiss}
        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        <span>{t('onboardingTipDismiss')}</span>
        <X size={11} />
      </button>
    </div>
  );
}
