/**
 * WebExternalOpenDialog — 「打开外部应用？」自绘确认模态（替代原系统原生确认框）。
 * 挂载在 App 根部，数据来自 webExternalStore.pending（主进程拦截 openExternal
 * 权限请求后推送）：展示要拉起的应用（注册表友好名 + 协议名）、来源页面与链接，
 * 四键分流「打开 / 本对话一律打开 / 拒绝 / 本对话一律拒绝」；「一律」按
 * 本对话×协议记忆在主进程 WebGroup（纯内存）。无输入框——点遮罩 / Esc / X
 * 均按「拒绝（仅本次）」安全兑现。弹出窗（popup.html）里是同款原生 TS 复刻。
 */

import { ExternalLink, X } from 'lucide-react';
import { useRef } from 'react';

import { useEscClose } from '../hooks/useEscClose';
import { MODAL_DURATION, useOverlayTransition } from '../hooks/useOverlayTransition';
import { useT } from '../i18n';
import { useWebExternalStore } from '../store/webExternalStore';
import { Tip } from './Tip';

export default function WebExternalOpenDialog(): JSX.Element | null {
  const t = useT();
  const pending = useWebExternalStore((s) => s.pending);
  const answer = useWebExternalStore((s) => s.answer);
  const { mounted, stage } = useOverlayTransition(!!pending, MODAL_DURATION);
  const close = (): void => answer('deny');
  useEscClose(!!pending, close);
  // 离场动画期间 pending 已置 null：保留最后一帧内容防止闪空。
  const lastRef = useRef(pending);
  if (pending) lastRef.current = pending;
  const ask = pending ?? lastRef.current;

  if (!mounted || !ask) return null;
  const schemeUrl = `${ask.scheme}://`;
  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={close}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[440px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        {/* 标题行：ExternalLink 图标 + 右上角关闭（=拒绝本次） */}
        <div className="flex items-center gap-2 border-b border-line/50 px-3.5 py-2.5">
          <ExternalLink size={16} className="shrink-0 text-accent" />
          <span className="text-sm font-semibold text-ink">{t('webExtTitle')}</span>
          <button
            onClick={close}
            title={t('close')}
            className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={14} />
          </button>
        </div>

        {/* 应用 / 来源 / 链接 */}
        <div className="flex flex-col gap-1.5 px-4 py-3 text-ui leading-6 text-ink-soft">
          <div className="flex items-baseline gap-2">
            <span className="w-14 shrink-0 text-ink-faint">{t('webExtApp')}</span>
            <span className="min-w-0 truncate font-medium text-ink">
              {ask.appName ?? ask.scheme}
              <span className="ml-1.5 text-ink-faint">（{schemeUrl}）</span>
            </span>
          </div>
          {ask.origin && (
            <div className="flex items-baseline gap-2">
              <span className="w-14 shrink-0 text-ink-faint">{t('webExtFrom')}</span>
              <span className="min-w-0 truncate">{ask.origin}</span>
            </div>
          )}
          <div className="flex items-baseline gap-2">
            <span className="w-14 shrink-0 text-ink-faint">{t('webExtLink')}</span>
            <Tip content={ask.url} maxWidth={420} onlyOverflow>
              <span className="min-w-0 truncate font-mono text-[12px]">{ask.url}</span>
            </Tip>
          </div>
          <div className="mt-1 text-[11.5px] leading-5 text-ink-faint">
            {t('webExtRemember', { scheme: schemeUrl })}
          </div>
        </div>

        {/* 操作行：本对话一律拒绝 / 拒绝 / 本对话一律打开 / 打开（主钮） */}
        <div className="flex items-center justify-end gap-2 border-t border-line/50 px-3.5 py-2.5">
          <button
            onClick={() => answer('always-deny')}
            className="mr-auto rounded-lg px-2.5 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {t('webExtAlwaysDeny')}
          </button>
          <button
            onClick={() => answer('deny')}
            className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink transition hover:bg-bg-hover"
          >
            {t('webExtDeny')}
          </button>
          <button
            onClick={() => answer('always-open')}
            className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink transition hover:bg-bg-hover"
          >
            {t('webExtAlwaysOpen')}
          </button>
          <button
            onClick={() => answer('open')}
            className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {t('webExtOpen')}
          </button>
        </div>
      </div>
    </div>
  );
}
