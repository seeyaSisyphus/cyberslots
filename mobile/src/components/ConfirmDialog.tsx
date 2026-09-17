/**
 * ConfirmDialog — 应用内统一确认弹层。
 *
 * 替代移动端浏览器原生确认弹层 / 系统 AlertDialog，
 * 统一使用 CyberSlots 的毛玻璃遮罩 + 圆角卡片 + 主题变量样式。
 */
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
export interface ConfirmDialogProps {
  open: boolean;
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  /** 附加内容（如勾选项），渲染在说明文案与按钮组之间。 */
  children?: React.ReactNode;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy = false,
  children,
  onConfirm,
  onClose,
}: ConfirmDialogProps): JSX.Element | null {
  const t = useT();
  const { mounted, leaving } = useEnterLeave(open, 160);

  useBackIntercept(open, () => { if (!busy) onClose(); }, { modal: 'confirm-dialog' });

  if (!mounted) return null;

  const handleConfirm = (): void => {
    if (busy) return;
    haptics.impact('heavy');
    onConfirm();
  };

  const handleClose = (): void => {
    if (busy) return;
    haptics.impact('light');
    onClose();
  };

  return (
    <div
      className={`fixed inset-0 z-[60] flex items-center justify-center bg-black/45 px-8 backdrop-blur-sm ${
        leaving ? 'overlay-out' : 'overlay-in'
      }`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      role="dialog"
      aria-modal="true"
    >
      <div
        className={`w-full max-w-xs rounded-[22px] p-5 shadow-2xl ${leaving ? 'pop-out' : 'pop-in'}`}
        style={{ background: 'var(--bg)', border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <div className="text-[15px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
            {title}
          </div>
        )}
        <div className="mt-2 text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
          {message}
        </div>
        {children}
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            className="rounded-full px-4 py-2 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
            style={{ background: 'var(--bg-panel)', color: 'var(--ink)' }}
          >
            {cancelLabel || t('cancel')}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={busy}
            className="rounded-full px-4 py-2 text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
            style={{ background: danger ? 'var(--err)' : 'var(--accent)' }}
          >
            {confirmLabel || t('confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
