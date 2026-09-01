/**
 * DialogFrame — 模态弹窗统一契约（MusePi DialogFrame 语义）。
 *
 * 契约：
 * 1. 常挂载 + `open` 驱动：关闭时保留 DOM 播放 modal-scale-out /
 *    overlay-fade-out 离场动画，动画结束才卸载，不会硬切。
 * 2. 键盘所有权：Escape 在 document capture 阶段截获（先于任何底层
 *    keydown），打开时焦点移入对话框，关闭时归还到打开前的元素；
 *    Tab 在对话框内循环；提供 onEnter 时，非输入区/非按钮焦点下
 *    Enter 触发确认（按钮本身仍走原生 click）。
 * 3. 编辑类弹窗不传 closeOnBackdrop（项目规则：有输入内容的弹窗禁止
 *    click-outside 关闭）；纯确认框按需显式打开。
 *
 * 渲染经 ColumnOverlay，自动避让 dock 的 WebContentsView airspace。
 */

import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { MOTION_MODAL } from '../lib/motionTokens';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import ColumnOverlay from './ColumnOverlay';

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isEditableTarget(el: EventTarget | null): boolean {
  return (
    el instanceof HTMLElement &&
    (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
  );
}

export default function DialogFrame({
  open,
  onClose,
  z = 'z-40',
  className = '',
  backdropClassName = 'bg-black/30',
  closeOnBackdrop = false,
  onEnter,
  ariaLabel,
  ariaLabelledBy,
  children,
}: {
  open: boolean;
  onClose: () => void;
  z?: string;
  className?: string;
  backdropClassName?: string;
  /** 点击遮罩关闭。编辑/输入类弹窗保持 false（项目红线）。 */
  closeOnBackdrop?: boolean;
  onEnter?: () => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  children: ReactNode;
}): JSX.Element | null {
  const { mounted, stage } = useOverlayTransition(open, MOTION_MODAL);
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onEnterRef = useRef(onEnter);
  onEnterRef.current = onEnter;

  // Escape：document capture 阶段截获，赢得与底层 handler 的优先级；
  // 阻止传播防止底层 useEscClose / 全局快捷键二次响应。
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]);

  // 焦点所有权：打开时把焦点移入对话框，卸载/关闭时归还给打开前的元素。
  useEffect(() => {
    if (!open) return;
    const previous =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const target = dialog?.querySelector<HTMLElement>(
      '[data-autofocus], [autofocus], button, input, select, textarea',
    );
    (target ?? dialog)?.focus({ preventScroll: true });
    return () => previous?.focus({ preventScroll: true });
  }, [open]);

  if (!mounted) return null;
  const leaving = stage === 'leaving';

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Tab') {
      const dialog = dialogRef.current;
      if (!dialog) return;
      // 不按 offsetParent 过滤可见性：弹窗挂在 fixed/portal 容器里时
      // offsetParent 恒为 null，会把所有可聚焦元素误滤掉。
      const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    if (e.key === 'Enter' && onEnterRef.current) {
      const target = e.target;
      if (!isEditableTarget(target) && !(target instanceof HTMLButtonElement)) {
        e.preventDefault();
        onEnterRef.current();
      }
    }
  };

  return (
    <ColumnOverlay
      z={z}
      className={`flex items-center justify-center ${backdropClassName} ${
        leaving ? 'overlay-fade-out' : 'overlay-fade-in'
      }`}
      onClick={closeOnBackdrop ? onCloseRef.current : undefined}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
        className={`max-w-full ${leaving ? 'modal-scale-out' : 'modal-scale-in'} ${className}`}
      >
        {children}
      </div>
    </ColumnOverlay>
  );
}
