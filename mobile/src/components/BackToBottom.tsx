/**
 * BackToBottom - 「回到底部」悬浮钮（会话/赛马执行过程等长流共用）。
 *
 * 进离场状态机播 pop-in/out 后才卸载。外层 span 负责定位（-translate-x-1/2），
 * 内层按钮承担动画，pop 动画的 transform 会整体覆盖元素自身 transform，
 * 同元素叠用会横向跳位。
 */
import { useT } from '../i18n';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { haptics } from '../services/haptics';

export function BackToBottom({ show, onClick }: { show: boolean; onClick: () => void }): JSX.Element | null {
  const t = useT();
  const { mounted, leaving } = useEnterLeave(show, 150);
  if (!mounted) return null;
  return (
    <span className="absolute bottom-3.5 left-1/2 z-10 -translate-x-1/2">
      <button
        onClick={() => {
          haptics.impact('light');
          onClick();
        }}
        aria-label={t('backToBottom')}
        className={`flex h-8 w-8 items-center justify-center rounded-full text-[14px] shadow-md transition active:scale-95 ${leaving ? 'pop-out' : 'pop-in'}`}
        style={{
          border: '1px solid color-mix(in srgb, var(--line) 75%, transparent)',
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(12px)',
          WebkitBackdropFilter: 'blur(12px)',
          color: 'var(--ink-soft)',
        }}
      >↓</button>
    </span>
  );
}
