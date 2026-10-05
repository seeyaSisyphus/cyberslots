/**
 * NotificationCenterButton — 标题栏铃铛 + 通知中心下拉面板。
 * 铃铛显示未读红点角标；面板列全身为推送的通知中心条目，hover/点击已读
 * 淡出，未读加粗 + 圆点强调；顶栏提供「全部已读 / 清空已读」。
 * 点击带 sessionId 的条目会把该通知置已读并定位会话（复用系统通知同款路由）。
 */

import { useRef, useState } from 'react';
import { Bell, CheckCheck, Trash2 } from 'lucide-react';

import type { NotificationCenterItem, NotificationKind } from '@shared/types';
import { timeAgoHuman } from '@shared/format';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { useNotificationStore } from '../store/notificationStore';
import { useEscClose } from '../hooks/useEscClose';
import { IconButton } from './IconButton';

type TFunc = ReturnType<typeof useT>;

const KIND_KEY: Record<NotificationKind, Parameters<TFunc>[0]> = {
  taskComplete: 'notifKindTaskComplete',
  question: 'notifKindQuestion',
  error: 'notifKindError',
  goal: 'notifKindGoal',
  cron: 'notifKindCron',
};

export default function NotificationCenterButton(): JSX.Element {
  const t = useT();
  const items = useNotificationStore((s) => s.items);
  const unread = useNotificationStore((s) => s.unread);
  const markAllRead = useNotificationStore((s) => s.markAllRead);
  const clearRead = useNotificationStore((s) => s.clearRead);
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEscClose(open, () => setOpen(false));

  const onToggle = (): void => setOpen((v) => !v);

  const dropStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    return { position: 'fixed', top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right + 4) };
  };

  const onPick = (item: NotificationCenterItem): void => {
    if (!item.read) void useNotificationStore.getState().markRead(item.id);
    if (item.sessionId) void useChatStore.getState().activateSessionFromNotification(item.sessionId);
    setOpen(false);
  };

  return (
    <div className="relative">
      <button
        ref={btnRef}
        title={t('notifCenterTitle')}
        onClick={onToggle}
        className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink ${
          open ? 'bg-bg-hover text-ink' : ''
        }`}
      >
        <Bell size={14} />
        {unread > 0 && (
          <span className="absolute right-[3px] top-[2px] flex h-[7px] w-[7px] items-center justify-center rounded-full bg-red-500" />
        )}
      </button>

        {open && (
        <>
          {/* no-drag 必需：Chromium 152（Electron 44）起 -webkit-app-region 变为**可继承**
              属性，而本面板是标题条 .drag 子树内**内联渲染**的 position:fixed 浮层（不是
              createPortal 到 body 的那种，故 styles/index.css 的 `body > :not(#root)` 豁免
              规则覆盖不到它）。不显式声明 no-drag 就会继承 drag，拖拽命中区从 40px 标题条
              膨胀成整个窗口（2026-10-02 实测：Electron 44 命中区 = 0,0 900x600），正文区
              指针事件被拖窗口吃掉。详见 scripts/probe-app-region-inherit.mjs。 */}
          <div className="no-drag fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div
            style={dropStyle()}
            className="no-drag z-20 flex max-h-[70vh] w-80 flex-col overflow-hidden rounded-lg border border-line bg-bg-input shadow-lg"
          >
            <div className="flex items-center justify-between border-b border-line px-3 py-2">
              <span className="text-[12px] font-semibold text-ink">{t('notifCenterTitle')}</span>
              <span className="flex items-center gap-1">
                {unread > 0 && (
                  <IconButton
                    onClick={() => void markAllRead()}
                    bare
                    label={t('notifMarkAllRead')}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    <CheckCheck size={13} />
                  </IconButton>
                )}
                <IconButton
                  onClick={() => void clearRead()}
                  bare
                  label={t('notifClearRead')}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Trash2 size={13} />
                </IconButton>
              </span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {items.length === 0 ? (
                <div className="flex h-24 items-center justify-center text-[12px] text-ink-faint">
                  {t('notifCenterEmpty')}
                </div>
              ) : (
                items.map((item) => (
                  <button
                    key={item.id}
                    onClick={() => onPick(item)}
                    className={`flex w-full flex-col items-start gap-1 border-b border-line/60 px-3 py-2 text-left transition ${
                      item.read ? 'opacity-60 hover:opacity-100' : ''
                    } hover:bg-bg-hover`}
                  >
                    <span className="flex w-full items-baseline justify-between gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded bg-accent-soft px-1.5 py-px text-[10.5px] font-semibold text-accent ${
                          item.kind === 'error' ? 'bg-red-500/10 text-red-500' : ''
                        }`}
                      >
                        {!item.read && <span className="h-[5px] w-[5px] rounded-full bg-current" />}
                        {t(KIND_KEY[item.kind])}
                      </span>
                      <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">
                        {timeAgoHuman(item.createdAt, t)}
                      </span>
                    </span>
                    <span className="w-full text-[12px] font-medium leading-[16px] text-ink">{item.title}</span>
                    {item.body && (
                      <span className="w-full truncate text-[11px] leading-[15px] text-ink-soft">{item.body}</span>
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
