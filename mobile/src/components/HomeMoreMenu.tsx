/**
 * HomeMoreMenu — 首页底部「管理与工具」弹出小卡片。
 * 遵循 AGENTS.md 规范第 38 条：等高 36px、单层 space-y-0.5 容器、对称内边距。
 */
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Archive, CalendarClock, CircleGauge, Settings } from 'lucide-react';

import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { Ic } from './TurnParts';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';

interface Props {
  open: boolean;
  onClose: () => void;
  archivedCount: number;
  activeCronCount: number;
  onOpenCron: () => void;
  onOpenUsage: () => void;
}

export function HomeMoreMenu({
  open,
  onClose,
  archivedCount,
  activeCronCount,
  onOpenCron,
  onOpenUsage,
}: Props): JSX.Element | null {
  const t = useT();
  const { mounted, leaving } = useEnterLeave(open, 160);
  const cardRef = useRef<HTMLDivElement>(null);

  useBackIntercept(open, onClose, { modal: 'home-more-menu' });

  // 监听窗口尺寸变化或滚动时关闭浮层
  useEffect(() => {
    if (!open) return;
    const handleDismiss = (): void => onClose();
    window.addEventListener('resize', handleDismiss);
    return () => window.removeEventListener('resize', handleDismiss);
  }, [open, onClose]);

  if (!mounted) return null;

  return createPortal(
    <div
      className={`fixed inset-0 z-40 select-none ${leaving ? 'overlay-out pointer-events-none' : 'overlay-in'}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        ref={cardRef}
        onClick={(e) => e.stopPropagation()}
        className={`fixed bottom-[68px] left-4 w-60 rounded-[20px] p-2 shadow-2xl border ${
          leaving ? 'pop-out pointer-events-none' : 'pop-in'
        }`}
        style={{
          background: 'color-mix(in srgb, var(--bg) 94%, transparent)',
          backdropFilter: 'blur(24px)',
          WebkitBackdropFilter: 'blur(24px)',
          borderColor: 'color-mix(in srgb, var(--line) 55%, transparent)',
          boxShadow: '0 16px 40px rgba(0, 0, 0, 0.24), 0 2px 8px rgba(0, 0, 0, 0.1)',
        }}
      >
        <div className="space-y-0.5">
          {/* ⚙️ 系统设置 */}
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onClose();
              location.hash = '#settings';
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition active:scale-[0.98] active:bg-bg-hover"
            style={{ color: 'var(--ink)' }}
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
              <Settings size={15} />
            </span>
            <span className="min-w-0 flex-1 truncate">{t('navSettings')}</span>
            <span className="shrink-0 text-ink-faint opacity-50">
              <Ic name="chevR" size={11} />
            </span>
          </button>

          {/* 📦 已归档会话 */}
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onClose();
              location.hash = '#archive';
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition active:scale-[0.98] active:bg-bg-hover"
            style={{ color: 'var(--ink)' }}
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
              <Archive size={15} />
            </span>
            <span className="min-w-0 flex-1 truncate">{t('archivedTitle')}</span>
            {archivedCount > 0 && (
              <span
                className="shrink-0 rounded-full px-1.5 py-0.2 text-[10.5px] font-mono font-medium"
                style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}
              >
                {archivedCount}
              </span>
            )}
          </button>

          {/* ⏱️ 定时任务 */}
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onClose();
              onOpenCron();
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition active:scale-[0.98] active:bg-bg-hover"
            style={{ color: 'var(--ink)' }}
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
              <CalendarClock size={15} />
            </span>
            <span className="min-w-0 flex-1 truncate">{t('tabCrons')}</span>
            {activeCronCount > 0 ? (
              <span
                className="shrink-0 rounded-full px-1.5 py-0.2 text-[10.5px] font-mono font-medium"
                style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                {activeCronCount}
              </span>
            ) : (
              <span className="shrink-0 text-ink-faint opacity-50">
                <Ic name="chevR" size={11} />
              </span>
            )}
          </button>

          {/* 📊 用量与统计 */}
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onClose();
              onOpenUsage();
            }}
            className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition active:scale-[0.98] active:bg-bg-hover"
            style={{ color: 'var(--ink)' }}
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
              <CircleGauge size={15} />
            </span>
            <span className="min-w-0 flex-1 truncate">{t('tabUsage')}</span>
            <span className="shrink-0 text-ink-faint opacity-50">
              <Ic name="chevR" size={11} />
            </span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
