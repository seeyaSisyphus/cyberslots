/**
 * UsageSheet — 移动端用量统计抽屉。
 * 复用 UsageStatsTab 内容，以贴底通栏抽屉（dock Sheet）展示。
 */
import { X } from 'lucide-react';
import { Sheet } from './Sheet';
import UsageStatsTab from './UsageStatsTab';
import { useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';

export function UsageSheet({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  useBackIntercept(open, onClose, { modal: 'usage-sheet' });

  return (
    <Sheet open={open} onClose={onClose} dock fullHeight cardClassName="h-[100dvh] flex flex-col">
      {/* 顶部吸顶 Header（高通透毛玻璃 + 品牌用量大标题 + 优雅关闭按钮，与状态栏一体化衔接） */}
      <div
        className="flex shrink-0 items-center justify-between px-4 py-3 select-none z-10"
        style={{
          background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <span className="text-[16px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
          {t('tabUsage')}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
        >
          <X size={17} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 pb-8">
        <UsageStatsTab />
      </div>
    </Sheet>
  );
}
