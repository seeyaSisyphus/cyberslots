/**
 * WebPermissionDialog — 网页权限统一自绘确认模态（替代原系统原生确认框）。
 * 挂载在 App 根部，数据来自 webPermissionStore.pending（主进程拦截权限请求后推送）。
 * 覆盖 geolocation / notifications / media / pointerLock / fullscreen / openExternal
 * 及未来未知权限类型（未知类型按原始权限名兜底展示，不再错挂「打开外部应用」文案）；
 * openExternal 额外展示应用（注册表友好名 + 协议名）与链接。四键分流
 * 「允许 / 本对话一律允许 / 拒绝 / 本对话一律拒绝」；「一律」按 本对话×权限类型
 * （openExternal 为 本对话×协议）记忆在主进程 WebGroup（纯内存）。无输入框——
 * 点遮罩 / Esc / X 均按「拒绝（仅本次）」安全兑现。弹出窗（popup.html）里是同款原生 TS 复刻。
 */

import { Bell, ExternalLink, MapPin, Maximize, Mic, MousePointer2, ShieldQuestion, Video, X } from 'lucide-react';
import { useRef } from 'react';
import type { ComponentType } from 'react';

import { useEscClose } from '../hooks/useEscClose';
import { MODAL_DURATION, useOverlayTransition } from '../hooks/useOverlayTransition';
import { useT } from '../i18n';
import { useWebPermissionStore } from '../store/webPermissionStore';
import { Tip } from './Tip';
import { IconButton } from './IconButton';
import OverlaySurface from './OverlaySurface';

type PermIcon = ComponentType<{ size?: number | string; className?: string }>;

export default function WebPermissionDialog(): JSX.Element | null {
  const t = useT();
  const pending = useWebPermissionStore((s) => s.pending);
  const answer = useWebPermissionStore((s) => s.answer);
  const { mounted, stage } = useOverlayTransition(!!pending, MODAL_DURATION);
  const close = (): void => answer('deny');
  useEscClose(!!pending, close);
  // 离场动画期间 pending 已置 null：保留最后一帧内容防止闪空。
  const lastRef = useRef(pending);
  if (pending) lastRef.current = pending;
  const ask = pending ?? lastRef.current;

  if (!mounted || !ask) return null;

  const isExternal = ask.permission === 'openExternal';
  const hasVideo = ask.mediaTypes?.includes('video') === true;
  const hasAudio = ask.mediaTypes?.includes('audio') === true;
  let Icon: PermIcon = ShieldQuestion;
  let title = t('webPermTitleUnknown');
  if (isExternal) { Icon = ExternalLink; title = t('webExtTitle'); }
  else if (ask.permission === 'geolocation') { Icon = MapPin; title = t('webPermTitleGeolocation'); }
  else if (ask.permission === 'notifications') { Icon = Bell; title = t('webPermTitleNotifications'); }
  else if (ask.permission === 'media') {
    if (hasVideo) { Icon = Video; title = hasAudio ? t('webPermTitleMediaBoth') : t('webPermTitleMediaVideo'); }
    else { Icon = Mic; title = t('webPermTitleMediaAudio'); }
  }
  else if (ask.permission === 'pointerLock') { Icon = MousePointer2; title = t('webPermTitlePointerLock'); }
  else if (ask.permission === 'fullscreen') { Icon = Maximize; title = t('webPermTitleFullscreen'); }

  const schemeUrl = ask.scheme ? `${ask.scheme}://` : '';
  const knownTitles = ['openExternal', 'geolocation', 'notifications', 'media', 'pointerLock', 'fullscreen'];

  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      source="web.permission"
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={close}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[440px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        {/* 标题行：权限类型图标 + 类型化标题 + 右上角关闭（=拒绝本次） */}
        <div className="flex items-center gap-2 border-b border-line/50 px-3.5 py-2.5">
          <Icon size={16} className="shrink-0 text-accent" />
          <span className="text-sm font-semibold text-ink">{title}</span>
          <IconButton
            onClick={close}
            bare
            label={t('close')}
            className="ml-auto flex h-6 w-6 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={14} />
          </IconButton>
        </div>

        {/* 主体：external 展示应用/链接；全类型展示来源页面；未知类型附权限原始名 */}
        <div className="flex flex-col gap-1.5 px-4 py-3 text-ui leading-6 text-ink-soft">
          {isExternal && (
            <div className="flex items-baseline gap-2">
              <span className="w-14 shrink-0 text-ink-faint">{t('webExtApp')}</span>
              <span className="min-w-0 truncate font-medium text-ink">
                {ask.appName ?? ask.scheme ?? ask.url}
                {schemeUrl && <span className="ml-1.5 text-ink-faint">{t('punctParenOpen')}{schemeUrl}{t('punctParenClose')}</span>}
              </span>
            </div>
          )}
          {ask.origin && (
            <div className="flex items-baseline gap-2">
              <span className="w-14 shrink-0 text-ink-faint">{t('webExtFrom')}</span>
              <span className="min-w-0 truncate">{ask.origin}</span>
            </div>
          )}
          {isExternal && ask.url && (
            <div className="flex items-baseline gap-2">
              <span className="w-14 shrink-0 text-ink-faint">{t('webExtLink')}</span>
              <Tip content={ask.url} maxWidth={420} onlyOverflow>
                <span className="min-w-0 truncate font-mono text-[12px]">{ask.url}</span>
              </Tip>
            </div>
          )}
          {!knownTitles.includes(ask.permission) && (
            <div className="flex items-baseline gap-2">
              <span className="w-14 shrink-0 text-ink-faint">{t('webPermPerm')}</span>
              <span className="min-w-0 truncate font-mono text-[12px]">{ask.permission}</span>
            </div>
          )}
          <div className="mt-1 text-[11.5px] leading-5 text-ink-faint">
            {isExternal && schemeUrl ? t('webExtRemember', { scheme: schemeUrl }) : t('webPermRememberType')}
          </div>
        </div>

        {/* 操作行：本对话一律拒绝 / 拒绝 / 本对话一律允许 / 允许（主钮；external 为「打开」） */}
        <div className="flex items-center justify-end gap-2 border-t border-line/50 px-3.5 py-2.5">
          <button
            onClick={() => answer('always-deny')}
            className="mr-auto rounded-lg px-2.5 py-1.5 text-ui text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            {t('webPermAlwaysDeny')}
          </button>
          <button
            onClick={() => answer('deny')}
            className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink transition hover:bg-bg-hover"
          >
            {t('webPermDeny')}
          </button>
          <button
            onClick={() => answer('always-allow')}
            className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink transition hover:bg-bg-hover"
          >
            {t('webPermAlwaysAllow')}
          </button>
          <button
            onClick={() => answer('allow')}
            className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {isExternal ? t('webExtOpen') : t('webPermAllow')}
          </button>
        </div>
      </div>
    </OverlaySurface>
  );
}
