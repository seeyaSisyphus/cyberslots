/**
 * ConfirmDialog — 应用内统一确认弹层。
 *
 * 替代移动端浏览器原生确认弹层 / 系统 AlertDialog，
 * 统一使用 CyberSlots 的毛玻璃遮罩 + 圆角卡片 + 主题变量样式。
 */
import { createPortal } from 'react-dom';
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
  /** 次级动作（可选）：与确认**并列的第二条出路**（如切引擎超窗时的「正文全留」档）。
   *  渲染为说明文案下方的整宽按钮（推荐项在上、其余动作在下），语义与 onConfirm
   *  完全对等 —— 同款触觉、同款 busy 禁用；缺省不渲染，存量调用方零影响。 */
  secondaryLabel?: string;
  onSecondary?: () => void;
  /** 确认动作。**缺省 = 本框没有确认出路**（如切引擎超窗决策框：除「取消」外唯一
   *  出路是次级键「正文全留」，2026-09-27 起「仅带最近 N 轮」已下线）→ 确认键
   *  整颗不渲染。摆一个点了没反应、或语义与取消重复的键比没有键更糟。 */
  onConfirm?: () => void;
  onClose: () => void;
  /** 是否通过 createPortal 挂载到 document.body 顶层（契约 55 规范：防父级 transform / mask-image / overflow 裁剪导致遮罩断层或不铺满全屏）。默认 false（保持存量内联组件单测向后兼容）；内嵌于滚动列表/卡片内必须显式设为 true。 */
  portal?: boolean;
  /** 是否启用背景毛玻璃模糊。默认 true（带 backdrop-blur-sm）；设为 false 仅保留半透明遮罩，不模糊底层内容（如纯只读目标明细查看）。 */
  backdropBlur?: boolean;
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
  secondaryLabel,
  onSecondary,
  onConfirm,
  onClose,
  portal = false,
  backdropBlur = true,
}: ConfirmDialogProps): JSX.Element | null {
  const t = useT();
  const { mounted, leaving } = useEnterLeave(open, 160);

  useBackIntercept(open, () => { if (!busy) onClose(); }, { modal: 'confirm-dialog' });

  if (!mounted) return null;

  const handleConfirm = (): void => {
    if (busy || !onConfirm) return;
    haptics.impact('heavy');
    onConfirm();
  };

  const handleClose = (): void => {
    if (busy) return;
    haptics.impact('light');
    onClose();
  };

  const handleSecondary = (): void => {
    if (busy || !onSecondary) return;
    haptics.impact('heavy');
    onSecondary();
  };

  const node = (
    <div
      className={`fixed inset-0 z-[60] flex items-center justify-center bg-black/45 px-8 ${
        backdropBlur ? 'backdrop-blur-sm' : ''
      } ${leaving ? 'overlay-out' : 'overlay-in'}`}
      style={leaving ? { pointerEvents: 'none' } : undefined}
      role="dialog"
      aria-modal="true"
    >
      <div
        className={`flex w-full max-w-xs max-h-[80vh] flex-col rounded-[22px] p-5 shadow-2xl ${leaving ? 'pop-out' : 'pop-in'}`}
        style={{ background: 'var(--bg)', border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {title && (
          <div className="shrink-0 text-[15px] font-semibold leading-tight" style={{ color: 'var(--ink)' }}>
            {title}
          </div>
        )}
        {/* whitespace-pre-line：多段说明（如切引擎超窗决策框的「该档真实取舍」）按 \n 分段，
            单段文案的渲染不受影响；min-h-0 flex-1 overflow-y-auto 保证长文本（如目标全文）自适应内部滚动不顶破视口。 */}
        <div className="mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain whitespace-pre-line text-[13px] leading-relaxed" style={{ color: 'var(--ink-soft)' }}>
          {message}
        </div>
        {children}
        {secondaryLabel && onSecondary && (
          <button
            type="button"
            onClick={handleSecondary}
            disabled={busy}
            className="mt-3 w-full rounded-xl px-4 py-2.5 text-[13px] font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
            style={{ background: 'var(--accent)' }}
          >
            {secondaryLabel}
          </button>
        )}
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
          {/* 没给确认动作就没有确认键（见 props 注释）：此时本框只剩「取消」一条出路，
              与桌面端超窗决策框（窗口未知时仅「取消」）逐字对齐。 */}
          {onConfirm && (
            <button
              type="button"
              onClick={handleConfirm}
              disabled={busy}
              className="rounded-full px-4 py-2 text-[13px] font-medium transition active:scale-[0.98] disabled:opacity-40"
              // 有次级动作时确认键**降级为普通键**：推荐项（正文全留）占强调色，
              // 两个同色实心键并列会让人分不清哪个是推荐出路。判据与次级键的渲染条件
              // 逐字一致（label + 回调缺一不可），否则「只传 label」会得到「没有次级键、
              // 确认键却失了强调色」的半截状态。
              style={
                secondaryLabel && onSecondary
                  ? { background: 'var(--bg-panel)', color: 'var(--ink)' }
                  : { background: danger ? 'var(--err)' : 'var(--accent)', color: '#fff' }
              }
            >
              {confirmLabel || t('confirm')}
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return portal && typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}
