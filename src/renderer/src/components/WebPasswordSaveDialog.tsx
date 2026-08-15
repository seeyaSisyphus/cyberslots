/**
 * WebPasswordSaveDialog — 密码管理器「保存密码？」确认框（V2）。
 * 挂载在 App 根部，数据来自 webPasswordStore.pending（主进程捕获到页面登录、
 * 且非「同凭据静默更新/黑名单/开关关闭」时推送）。「保存」加密落库、
 * 「永不保存此站」origin 进黑名单、其余关闭途径均按取消兑现。
 * 样式沿用 WebSendConfirmDialog 的全局浮层模式。
 */

import { KeyRound } from 'lucide-react';

import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import { useWebPasswordStore } from '../store/webPasswordStore';

export default function WebPasswordSaveDialog(): JSX.Element | null {
  const t = useT();
  const pending = useWebPasswordStore((s) => s.pending);
  const answer = useWebPasswordStore((s) => s.answer);
  const close = (): void => answer('cancel');
  useEscClose(!!pending, close);
  if (!pending) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={close}>
      <div onClick={(e) => e.stopPropagation()} className="flex w-[400px] flex-col rounded-2xl border border-line bg-bg p-5 shadow-2xl">
        <div className="mb-3 flex items-center gap-2">
          <KeyRound size={17} className="shrink-0 text-accent" />
          <span className="text-sm font-semibold">{t('webPwSaveTitle')}</span>
        </div>
        <div className="text-ui leading-6 text-ink-soft">
          {t('webPwSaveBody', { origin: pending.origin })}
        </div>
        {pending.username && (
          <div className="mt-2 rounded-lg border border-line bg-bg-input px-3 py-2 text-ui">
            {t('webPwSaveUser', { username: pending.username })}
          </div>
        )}
        <div className="mt-4 flex items-center justify-end gap-2">
          <button onClick={() => answer('never')} className="mr-auto rounded-lg px-3 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink">
            {t('webPwNever')}
          </button>
          <button onClick={close} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button
            onClick={() => answer('save')}
            className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {t('webPwSave')}
          </button>
        </div>
      </div>
    </div>
  );
}
