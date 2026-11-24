/**
 * Toast — 全局轻量瞬态提示（Message / Toast）。
 *
 * 挂载在 App 根部，响应 showToast() 调用；顶部居中悬浮药丸形态，
 * 播 pop-in 进场与 pop-out 离场动画，自动倒计时收起，悬停时暂停计时。
 */

import { useEffect, useRef, useState, type JSX } from 'react';
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';

import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useToastStore, type ToastItem, type ToastKind } from '../store/toastStore';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { BrandSpinner } from './brand';

const DEFAULT_TOAST_DURATION = 3000;

function ToastIcon({ kind }: { kind: ToastKind | undefined }): JSX.Element {
  switch (kind) {
    case 'loading':
      return <BrandSpinner size={14} color="var(--accent)" className="shrink-0" />;
    case 'error':
      return <CircleAlert size={14} className="shrink-0 text-err" />;
    case 'warn':
      return <TriangleAlert size={14} className="shrink-0 text-warn" />;
    case 'success':
      return <CircleCheck size={14} className="shrink-0 text-ok" />;
    case 'info':
    default:
      return <Info size={14} className="shrink-0 text-accent" />;
  }
}

export default function Toast(): JSX.Element | null {
  const active = useToastStore((s) => s.active);
  const dismiss = useToastStore((s) => s.dismiss);
  const { menuOpen, leaving } = useMenuAnimation(active !== null);
  // 顶部通知位单槽仲裁：Toast 优先级最高，占位时其它顶部通知（网页通知等）排队。
  // 本组件无需读返回值（恒最高优先级、自己永远持有槽位），只做占位声明。
  useTopOverlaySlot('toast', menuOpen);
  const lastActiveRef = useRef<ToastItem | null>(active);
  const [isHovered, setIsHovered] = useState(false);

  useEffect(() => {
    if (active) lastActiveRef.current = active;
  }, [active]);

  const shown = active ?? lastActiveRef.current;

  // 自动倒计时与悬停暂停机制
  useEffect(() => {
    if (!active || isHovered) return;
    const duration = active.duration ?? DEFAULT_TOAST_DURATION;
    if (duration <= 0) return;
    const timer = setTimeout(() => {
      dismiss();
    }, duration);
    return () => clearTimeout(timer);
  }, [active, isHovered, dismiss]);

  if (!menuOpen || !shown) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-12 z-[70] flex justify-center px-4 select-none"
    >
      <div
        onClick={dismiss}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        className={`flex max-w-[560px] cursor-pointer items-center gap-2 rounded-full border border-line/75 bg-bg/95 px-4 py-2 text-ui font-medium text-ink shadow-2xl backdrop-blur-md transition-all hover:bg-bg-hover active:scale-[0.98] ${
          leaving ? 'pop-out pointer-events-none' : 'pointer-events-auto pop-in'
        }`}
      >
        <ToastIcon kind={shown.kind} />
        {shown.kind === 'loading' ? (
          <span className="min-w-0 truncate leading-snug activity-text" data-text={shown.message}>
            {shown.message}
          </span>
        ) : (
          <span className="min-w-0 truncate leading-snug">{shown.message}</span>
        )}
      </div>
    </div>
  );
}
