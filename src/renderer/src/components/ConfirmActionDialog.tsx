/**
 * ConfirmActionDialog — 应用内通用确认框（替代 `window.confirm`）。
 *
 * 挂载在 App 根部，数据来自 confirmStore.pending（各调用点经 confirmAction /
 * chooseAction 挂请求）。样式沿用 WebSendConfirmDialog / UndoConfirmDialog 的
 * 全局浮层模式：毛玻璃遮罩 + 圆角卡片 + 主题变量，暗色下不再露出系统白底方框。
 *
 * 键盘与关闭语义对齐 `window.confirm`：
 *   · Enter → 确定（走 DialogFrame 的 onEnter）
 *   · Esc / 点遮罩 → 取消（**所有关闭途径一律按取消兑现**，破坏性操作绝不误放行）
 *   · 焦点默认落在取消键上：与系统确认框的「默认安全项」一致，误按回车不会删数据
 */

import { useRef } from 'react';
import { CircleAlert } from 'lucide-react';

import { useT } from '../i18n';
import { useConfirmStore } from '../store/confirmStore';
import DialogFrame from './DialogFrame';

export default function ConfirmActionDialog(): JSX.Element | null {
  const t = useT();
  const pending = useConfirmStore((s) => s.pending);
  const answer = useConfirmStore((s) => s.answer);
  const cancelRef = useRef<HTMLButtonElement>(null);

  // 常挂载 + open 驱动（DialogFrame 契约 1）：关闭时播离场动画而非硬切。
  const open = pending !== null;
  const close = (): void => answer('cancel');
  const confirm = (): void => answer('confirm');
  const secondary = (): void => answer('secondary');

  // 离场期间 pending 已置 null：把最后一份内容留在 ref 里，避免离场帧闪空。
  const last = useRef(pending);
  if (pending) last.current = pending;
  const view = pending ?? last.current;

  return (
    <DialogFrame
      open={open}
      onClose={close}
      closeOnBackdrop
      onEnter={confirm}
      ariaLabel={view?.title ?? view?.message ?? t('confirmTitle')}
      className="w-[420px] rounded-2xl border border-line bg-bg p-5 shadow-2xl"
    >
      {view && (
        <>
          <div className="mb-3 flex items-center gap-2">
            {view.danger && <CircleAlert size={17} className="shrink-0 text-err" />}
            <span className="text-sm font-semibold">
              {view.title ?? t(view.danger ? 'confirmTitleDanger' : 'confirmTitle')}
            </span>
          </div>
          <div className="text-ui leading-6 text-ink-soft">{view.message}</div>

          <div className="mt-4 flex flex-col gap-2">
            {view.secondaryLabel ? (
              /* 两出路场景：两条路是**并列**的正当选择，做成同权按钮；
                 取消退为安静的文字键（它只表示「什么都不做」）。
                 注意 DOM 顺序 = 主键在前：DialogFrame 的焦点查询按**文档顺序**
                 取首个可聚焦项（`[data-autofocus], …, button, …` 的选择器列表
                 不表达优先级），主键排在后会被次键抢走焦点。视觉顺序仍保持
                 本应用惯例（主键靠右），用 flex-row-reverse 解耦两者。 */
              <>
                <div className="flex flex-row-reverse gap-2">
                  <button
                    onClick={confirm}
                    data-autofocus
                    className="flex-1 rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
                  >
                    {view.confirmLabel ?? t('confirmOk')}
                  </button>
                  <button
                    onClick={secondary}
                    className="flex-1 rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                  >
                    {view.secondaryLabel}
                  </button>
                </div>
                <button onClick={close} className="mx-auto text-[12px] text-ink-faint transition hover:text-ink">
                  {view.cancelLabel ?? t('cancel')}
                </button>
              </>
            ) : (
              <div className="flex justify-end gap-2">
                {/* alert 变体只有「知道了」一键：无选择可言，不给取消键。 */}
                {view.variant !== 'alert' && (
                  <button
                    ref={cancelRef}
                    data-autofocus
                    onClick={close}
                    className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
                  >
                    {view.cancelLabel ?? t('cancel')}
                  </button>
                )}
                <button
                  onClick={confirm}
                  {...(view.variant === 'alert' ? { 'data-autofocus': true } : {})}
                  className={`rounded-lg px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 ${
                    view.danger ? 'bg-err' : 'bg-accent'
                  }`}
                >
                  {view.confirmLabel ?? t(view.variant === 'alert' ? 'confirmGotIt' : 'confirmOk')}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </DialogFrame>
  );
}
