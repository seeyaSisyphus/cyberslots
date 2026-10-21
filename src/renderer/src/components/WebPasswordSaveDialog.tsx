/**
 * WebPasswordSaveDialog — 密码管理器「保存密码？」确认气泡（V2）。
 * 挂载在 WebBrowserPanel 的页面视口容器内（非 App 根部），数据来自
 * webPasswordStore.pending（主进程捕获到页面登录、
 * 且非「同凭据静默更新/黑名单/开关关闭」时推送）。样式对齐 Chrome 的
 * 右上角保存密码气泡：不遮全屏、点外部 / Esc / X 均按取消兑现。
 * 「保存」加密落库、「永不保存此站」origin 进黑名单。
 */

import { KeyRound, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import { useAirspaceLayer } from '../store/airspaceStore';
import { useWebPasswordStore } from '../store/webPasswordStore';
import { IconButton } from './IconButton';

export default function WebPasswordSaveDialog({ anchor = 'viewport' }: { anchor?: 'viewport' | 'global' }): JSX.Element | null {
  const t = useT();
  const pending = useWebPasswordStore((s) => s.pending);
  const answer = useWebPasswordStore((s) => s.answer);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const close = (): void => answer('cancel');
  useEscClose(!!pending, close);
  // airspace：只有面板内（viewport 锚点）的气泡会盖住 dock 原生 view，需登记
  // overlay reason；App 根部的 global 挂载（弹出态）没有 dock，登记反而会误藏
  // 其它会话的网页。气泡是锚定浮层而非全屏模态，不渲染隐藏提示。
  useAirspaceLayer(anchor !== 'global' && !!pending, 'overlay', 'web.passwordAsk');

  // 气泡外点击 = 取消（不遮全屏，也不阻塞主界面其余区域）。
  useEffect(() => {
    if (!pending) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target;
      if (target instanceof Node && !boxRef.current?.contains(target)) {
        useWebPasswordStore.getState().answer('cancel');
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [pending]);

  if (!pending) return null;
  return (
    <div
      ref={boxRef}
      className={`${anchor === 'global'
        ? 'fixed right-4 top-14 z-50'
        : 'absolute right-3 top-3 z-20'} w-[380px] max-w-[calc(100%-24px)] animate-[pop-in_.16s_ease-out] overflow-hidden rounded-xl border border-line bg-bg-panel shadow-2xl`}
    >
      {/* 标题行：Chrome 气泡同款 KeyRound 图标 + 右上角关闭 */}
      <div className="flex items-center gap-2 border-b border-line/50 px-3 py-2">
        <KeyRound size={16} className="shrink-0 text-accent" />
        <span className="text-sm font-semibold text-ink">{t('webPwSaveTitle')}</span>
        <IconButton
          onClick={close}
          bare
          label={t('close')}
          className="ml-auto flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
        >
          <X size={14} />
        </IconButton>
      </div>

      {/* 站点 + 用户名 */}
      <div className="px-4 py-3 text-ui leading-6 text-ink-soft">
        <div>{t('webPwSaveBody', { origin: pending.origin })}</div>
        {pending.username && (
          <div className="mt-1 truncate rounded-lg border border-line bg-bg-input px-3 py-1.5 text-ink">
            {t('webPwSaveUser', { username: pending.username })}
          </div>
        )}
      </div>

      {/* 操作行：永不保存此站 / 保存 */}
      <div className="flex items-center justify-end gap-2 border-t border-line/50 px-3 py-2">
        <button
          onClick={() => answer('never')}
          className="mr-auto rounded-lg px-3 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {t('webPwNever')}
        </button>
        <button
          onClick={() => answer('save')}
          className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
        >
          {t('webPwSave')}
        </button>
      </div>
    </div>
  );
}
