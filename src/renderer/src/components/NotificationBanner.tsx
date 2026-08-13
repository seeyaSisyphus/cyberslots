/**
 * NotificationBanner — 窗口聚焦期新通知的轻量浮出气泡（右下角）。
 * 聚焦时主进程不弹 OS toast，改由这里浮出 4.5s 自动消失；点击定位会话
 * 并消失。仅在 store.banner 非空时渲染，同一时间最多一条。
 */

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { BrandMark } from './brand';

import type { NotificationCenterItem, NotificationKind } from '@shared/types';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { useNotificationStore } from '../store/notificationStore';

const BANNER_MS = 4_500;


/** 左侧色条 — 按 kind 区分语义色。 */
const KIND_COLOR: Record<NotificationKind, string> = {
  taskComplete: 'bg-ok',
  question: 'bg-accent',
  error: 'bg-err',
  goal: 'bg-accent',
  cron: 'bg-ink-faint',
};

export default function NotificationBanner(): JSX.Element | null {
  const t = useT();
  const banner = useNotificationStore((s) => s.banner);
  const dismiss = useNotificationStore((s) => s.dismissBanner);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    if (banner) {
      timer.current = setTimeout(dismiss, BANNER_MS);
      return () => clearTimeout(timer.current);
    }
  }, [banner, dismiss]);

  if (!banner) return null;

  const onPick = (item: NotificationCenterItem): void => {
    if (!item.read) void useNotificationStore.getState().markRead(item.id);
    if (item.sessionId) void useChatStore.getState().activateSessionFromNotification(item.sessionId);
    dismiss();
  };

  return (
    <div className="pointer-events-auto fixed bottom-5 right-5 z-50 flex w-[360px] animate-[banner-in_.3s_ease-out] flex-col overflow-hidden rounded-xl border border-line bg-bg-panel shadow-xl">
      {/* 应用标识头 */}
      <div className="flex items-baseline gap-1.5 border-b border-line/50 px-3 py-2">
        <BrandMark size={16} className="shrink-0 self-center text-accent" />
        <span className="text-[11px] font-semibold leading-[27px] tracking-wide text-ink-faint">CyberSlots</span>
      </div>

      {/* 内容行：色条 + 文字 */}
      <div className="flex min-w-0 flex-1">
        {/* 左侧语义色条 */}
        <div className={`w-1 shrink-0 ${KIND_COLOR[banner.kind]}`} />

        {/* 主体：可点击跳转 */}
        <button onClick={() => onPick(banner)} className="flex min-w-0 flex-1 flex-col gap-1 px-4 py-3.5 text-left">
          <span className="w-full text-[14px] font-semibold leading-[20px] text-ink">{banner.title}</span>
          {banner.body && (
            <span className="w-full text-ui text-ink-soft">{banner.body}</span>
          )}
        </button>
      </div>

      {/* 关闭按钮 */}
      <button
        onClick={dismiss}
        title={t('close')}
        className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        <X size={14} />
      </button>
    </div>
  );
}
