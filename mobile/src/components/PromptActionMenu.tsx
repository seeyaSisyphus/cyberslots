import { useEffect, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, RotateCcw } from 'lucide-react';

import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
interface Props {
  open: boolean;
  targetRect: DOMRect | null;
  onClose: () => void;
  onCopy: () => void;
  onUndo: () => void;
  canUndo: boolean;
  /** 场景没有回退能力时直接隐藏「回退到此处」，不要渲染一个禁用按钮。 */
  hideUndo?: boolean;
  onBusyClick?: () => void;
}

const MENU_WIDTH = 210;
const MENU_HEIGHT = 40;
const ARROW_SIZE = 6;

export function PromptActionMenu({
  open,
  targetRect,
  onClose,
  onCopy,
  onUndo,
  canUndo,
  hideUndo = false,
  onBusyClick,
}: Props): JSX.Element | null {
  const t = useT();
  // 只剩「复制提问」单按钮时收窄胶囊，避免固定双按钮宽度留下大块空白。
  const menuWidth = hideUndo ? 116 : MENU_WIDTH;
  const [pos, setPos] = useState<{ top: number; left: number; placement: 'top' | 'bottom'; arrowLeft: number } | null>(null);

  useBackIntercept(open, onClose, { modal: 'prompt-menu' });
  useLayoutEffect(() => {
    if (!open || !targetRect) {
      setPos(null);
      return;
    }
    const winW = window.innerWidth;
    const spaceAbove = targetRect.top - 60; // 留出顶部 Header 安全距离
    const placement: 'top' | 'bottom' = spaceAbove >= MENU_HEIGHT + ARROW_SIZE + 4 ? 'top' : 'bottom';

    const top =
      placement === 'top'
        ? targetRect.top - MENU_HEIGHT - ARROW_SIZE - 2
        : targetRect.bottom + ARROW_SIZE + 2;

    // 默认与气泡右侧对齐，并限制在屏幕安全区内
    const idealLeft = targetRect.right - menuWidth;
    const left = Math.max(12, Math.min(winW - menuWidth - 12, idealLeft));

    // 计算小三角箭头的水平偏移（指向气泡中心或右侧三分之二处）
    const targetCenterX = targetRect.left + targetRect.width * 0.75;
    const arrowLeft = Math.max(16, Math.min(menuWidth - 16, targetCenterX - left));

    setPos({ top, left, placement, arrowLeft });
  }, [open, targetRect, menuWidth]);

  // 页面滚动或窗口尺寸变化时立即关闭浮层
  useEffect(() => {
    if (!open) return;
    const handleScroll = (): void => onClose();
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    window.addEventListener('resize', handleScroll);
    return () => {
      window.removeEventListener('scroll', handleScroll, { capture: true });
      window.removeEventListener('resize', handleScroll);
    };
  }, [open, onClose]);

  if (!open || !pos) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 select-none"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onTouchStart={(e) => {
        // 点击遮罩阻止事件穿透
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className="absolute z-50 flex items-center gap-0.5 rounded-full border border-line/70 px-2 py-1 text-[13px] shadow-2xl backdrop-blur-md transition-transform"
        style={{
          top: `${pos.top}px`,
          left: `${pos.left}px`,
          width: `${menuWidth}px`,
          height: `${MENU_HEIGHT}px`,
          background: 'color-mix(in srgb, var(--bg-panel) 92%, var(--bg) 8%)',
          borderColor: 'color-mix(in srgb, var(--line) 70%, transparent)',
          animation: 'pop-in 140ms cubic-bezier(0.16, 1, 0.3, 1) forwards',
          transformOrigin: pos.placement === 'top' ? `${pos.arrowLeft}px bottom` : `${pos.arrowLeft}px top`,
        }}
        onClick={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
      >
        {/* 复制提问 */}
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onCopy();
            onClose();
          }}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-[12.5px] font-medium text-ink active:bg-bg-hover"
        >
          <Copy size={13} className="shrink-0 text-ink-soft" />
          {/* 胶囊高 40px 且宽度写死：文案只许单行，折行会顶破胶囊（真机事故）。 */}
          <span className="whitespace-nowrap">{t('copyQuestion')}</span>
        </button>

        {!hideUndo && (
          <>
            {/* 分隔线 */}
            <div className="h-4 w-px bg-line/70" />

            {/* 回退到此处 */}
            <button
              type="button"
              disabled={!canUndo && !onBusyClick}
              onClick={() => {
                if (!canUndo) {
                  haptics.notification('warning');
                  onBusyClick?.();
                  onClose();
                  return;
                }
                haptics.impact('medium');
                onUndo();
                onClose();
              }}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-[12.5px] font-medium transition-opacity ${
                canUndo
                  ? 'text-ink active:bg-bg-hover'
                  : 'opacity-40 active:opacity-60'
              }`}
            >
              <RotateCcw size={13} className={`shrink-0 ${canUndo ? 'text-warn' : 'text-ink-faint'}`} />
              <span className="whitespace-nowrap">{t('undoToHere')}</span>
            </button>
          </>
        )}

        {/* 顶部/底部小箭头 */}
        <div
          className="absolute h-0 w-0 border-x-[6px] border-x-transparent"
          style={
            pos.placement === 'top'
              ? {
                  bottom: '-6px',
                  left: `${pos.arrowLeft - 6}px`,
                  borderTop: '6px solid color-mix(in srgb, var(--line) 70%, transparent)',
                }
              : {
                  top: '-6px',
                  left: `${pos.arrowLeft - 6}px`,
                  borderBottom: '6px solid color-mix(in srgb, var(--line) 70%, transparent)',
                }
          }
        />
      </div>
    </div>,
    document.body,
  );
}
