/**
 * NotificationBanner — 窗口聚焦期新通知的轻量浮出气泡（**顶部居中**）。
 * 聚焦时主进程不弹 OS toast，改由这里浮出 4.5s 自动消失；点击定位会话
 * 并消失。仅在 store.banner 非空时渲染，同一时间最多一条。
 *
 * 位置与 Toast 同区（`fixed inset-x-0 top-12`）：程序内的瞬态提示一律顶部居中，
 * 经 `topOverlayStore` 单槽仲裁，同刻只显示一条。失焦时那个**屏幕右下角**的
 * 品牌化小窗是主进程独立窗口，与本组件无关。
 *
 * 形态是**紧凑卡片**（语义图标 + 标题 + 正文两行），无品牌头 —— 用户在程序里，
 * 不需要「谁发的」那层信息（那是给程序外小窗用的）。
 */

import { useEffect, useRef } from 'react';
import { CircleAlert, CircleCheck, CircleHelp, Clock, Target, X } from 'lucide-react';

import type { NotificationCenterItem, NotificationKind } from '@shared/types';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { useNotificationStore } from '../store/notificationStore';
import { IconButton } from './IconButton';

const BANNER_MS = 4_500;

/** 左侧语义图标 — 按 kind 区分（对齐程序内 Toast 的图标语言）。 */
const KIND_ICON: Record<NotificationKind, { Icon: typeof CircleCheck; cls: string }> = {
  taskComplete: { Icon: CircleCheck, cls: 'text-ok' },
  question: { Icon: CircleHelp, cls: 'text-accent' },
  error: { Icon: CircleAlert, cls: 'text-err' },
  goal: { Icon: Target, cls: 'text-accent' },
  cron: { Icon: Clock, cls: 'text-ink-faint' },
};

export default function NotificationBanner(): JSX.Element | null {
  const t = useT();
  const banner = useNotificationStore((s) => s.banner);
  const dismiss = useNotificationStore((s) => s.dismissBanner);
  // 顶部通知位单槽仲裁（与 Toast / 进度卡 / 设置提示 / 网页通知共享一条通道）。
  const granted = useTopOverlaySlot('banner', banner != null);
  const timer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    // 只在真正拿到顶部槽位时才起倒计时：被更高优先级通知压住期间若照常计时，
    // 会在用户看到之前就被 dismiss（瞬态气泡静默丢失）。
    if (banner && granted) {
      timer.current = setTimeout(dismiss, BANNER_MS);
      return () => clearTimeout(timer.current);
    }
  }, [banner, granted, dismiss]);

  if (!banner || !granted) return null;

  const onPick = (item: NotificationCenterItem): void => {
    if (!item.read) void useNotificationStore.getState().markRead(item.id);
    if (item.sessionId) void useChatStore.getState().activateSessionFromNotification(item.sessionId);
    dismiss();
  };

  const { Icon: KindIcon, cls: kindCls } = KIND_ICON[banner.kind];

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-12 z-[70] flex justify-center px-4 select-none"
    >
      <div className="pointer-events-auto flex w-full max-w-[560px] animate-[banner-in_.3s_ease-out] flex-col overflow-hidden rounded-xl border border-line bg-bg-panel shadow-2xl">
        {/* 内容行：语义图标 + 标题/正文 + 关闭（无品牌头，紧凑卡片） */}
        <div className="flex min-w-0 items-start gap-2 px-3 py-2">
          <KindIcon size={14} className={`mt-0.5 shrink-0 ${kindCls}`} />

          {/* 主体：可点击跳转 */}
          <button onClick={() => onPick(banner)} className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
            <span className="w-full truncate text-[12.5px] font-semibold leading-[18px] text-ink">{banner.title}</span>
            {/* line-clamp 自带 overflow: hidden（-webkit-box），CSS 轴向解耦管不到 →
                必须安全行高（11.5px × 1.5 = 17.25px）＋ pb-0.5 底部缓冲，否则 g/j/p/q/y 被切平（契约 270）。 */}
            {banner.body && (
              <span className="line-clamp-2 w-full pb-0.5 text-[11.5px] leading-normal text-ink-soft">{banner.body}</span>
            )}
          </button>

          <IconButton
            onClick={dismiss}
            bare
            label={t('close')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={12} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}
