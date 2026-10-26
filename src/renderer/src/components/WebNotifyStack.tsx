/**
 * WebNotifyStack — 网页通知的顶部居中自绘卡片（页面 `new Notification()` 的落点）。
 *
 * 位置与 `Toast` 同区（`fixed inset-x-0 top-12`）：这是唯一同时避开右侧
 * WebContentsView（原生视图恒在 HTML 之上）与底部 Composer（底部居中、几乎
 * 横跨会话列）的安全区。与 Toast 同刻只显示一条 —— 由 `topOverlayStore` 单槽仲裁。
 *
 * **不可信数据红线**：title/body 来自页面（站点及其上游可控）—— 一律当 React
 * 纯文本节点渲染（自动转义），**严禁** `dangerouslySetInnerHTML`；正文限两行
 * （顶部可用高度有限，长正文会撞进网页区）。
 *
 * 点击：激活对应会话 → 打开内置浏览器面板 → 切到产生该通知的 tab → 收起。
 */

import { useEffect, useRef } from 'react';
import { Globe, X } from 'lucide-react';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { useTopOverlaySlot } from '../store/topOverlayStore';
import { useWebNotifyStore, type WebNotifyItem } from '../store/webNotifyStore';
import { IconButton } from './IconButton';

/** 单条展示时长（悬停暂停）。 */
const SHOW_MS = 5_000;

export default function WebNotifyStack(): JSX.Element | null {
  const t = useT();
  const items = useWebNotifyStore((s) => s.items);
  const dismiss = useWebNotifyStore((s) => s.dismiss);
  const head = items[0];
  const active = !!head;
  // 单槽仲裁：同刻只让优先级最高者渲染（Toast 优先于网页通知）。
  const granted = useTopOverlaySlot('webNotify', active);

  const timer = useRef<ReturnType<typeof setTimeout>>();
  const hovered = useRef(false);
  const id = head?.id;

  useEffect(() => {
    if (!granted || id === undefined) return;
    const arm = (): void => {
      timer.current = setTimeout(() => {
        if (hovered.current) { arm(); return; } // 悬停暂停：重新计时
        dismiss(id);
      }, SHOW_MS);
    };
    arm();
    return () => clearTimeout(timer.current);
  }, [granted, id, dismiss]);

  if (!granted || !head) return null;

  const onPick = (item: WebNotifyItem): void => {
    dismiss(item.id);
    void (async () => {
      const st = useChatStore.getState();
      // 会话已归档/被删时不跳（否则会在当前会话上开一个属于别的 sessionId 的
      // 内置浏览器组，面板归属错位）。归档会话不入列表 → 命中「查无」即放弃。
      const meta = st.sessions.find((m) => m.id === item.sessionId);
      if (!meta || meta.archived) return;
      await st.activateSessionFromNotification(item.sessionId);
      await st.webOpenInPanel(item.sessionId);
      await window.cyberslots.webTabActivate(item.sessionId, item.tabId).catch(() => undefined);
    })();
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-12 z-[70] flex justify-center px-4 select-none"
    >
      <div
        onMouseEnter={() => { hovered.current = true; }}
        onMouseLeave={() => { hovered.current = false; }}
        className="pointer-events-auto flex w-full max-w-[560px] flex-col overflow-hidden rounded-2xl border border-line bg-bg-panel shadow-2xl pop-in"
      >
        <div className="flex items-start gap-2 px-3.5 py-2.5">
          <Globe size={14} className="mt-0.5 shrink-0 text-accent" />
          <button
            onClick={() => onPick(head)}
            className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
          >
            {/* 页面可控文本：React 文本节点自动转义；正文限两行（顶部高度有限）。 */}
            <span className="w-full truncate text-[13px] font-semibold leading-[19px] text-ink">
              {head.title || t('webNotifyUntitled')}
            </span>
            {/* line-clamp 自带 overflow: hidden → 安全行高 + 底部缓冲（契约 270，见 ui-guard U4）。 */}
            {head.body && (
              <span className="line-clamp-2 w-full pb-0.5 text-[12px] leading-normal text-ink-soft">{head.body}</span>
            )}
          </button>
          <IconButton
            onClick={() => dismiss(head.id)}
            bare
            label={t('close')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={13} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}
