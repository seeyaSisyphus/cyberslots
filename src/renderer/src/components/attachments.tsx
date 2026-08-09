/**
 * 附件缩略图/灯箱 —— Composer 与 RaceSetup 共用的图片附件展示件：
 * ImageThumb 输入框内小图（点击放大、悬停 × 移除），Lightbox 全屏预览。
 */

import { useEffect } from 'react';
import { Image as ImageIcon, X } from 'lucide-react';

import { useT } from '../i18n';
import { useChatStore, type DraftAttachment } from '../store/chatStore';

/** 可作图片附件（缩略图预览）的扩展名。 */
export const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** Escape 关闭（同 Composer 内的 useEscClose，独立副本避免互相拉扯）。 */
function useEscClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
}

/** 输入框内图片缩略图：点击放大预览，悬停右上角 × 移除。 */
export function ImageThumb({ att, onOpen, onRemove }: { att: DraftAttachment; onOpen: () => void; onRemove: () => void }): JSX.Element {
  const t = useT();
  // 冗余防护（防干扰守卫被设置关闭或 suspend 期间本窗仍可点）：桌面控制占用期
  // 禁用点击放大，防 agent 的 click 触发 Lightbox 弹层打断会话。消息历史截图
  // 若复用本组件亦一并生效。
  const controlActive = useChatStore((s) => !!s.computer.ownerSessionId);
  return (
    <div className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-line bg-bg-panel">
      <button onClick={controlActive ? undefined : onOpen} title={att.name} className="h-full w-full">
        {att.preview ? (
          <img src={att.preview} alt={att.name} className="h-full w-full object-cover" />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-ink-faint">
            <ImageIcon size={18} />
          </span>
        )}
      </button>
      <button
        title={t('removeAttachment')}
        onClick={onRemove}
        className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition hover:bg-black/80 group-hover:opacity-100"
      >
        <X size={10} />
      </button>
    </div>
  );
}

/** 图片放大预览灯箱：遮罩点击 / Esc / 右上角 × 关闭。 */
export function Lightbox({ src, onClose }: { src: string; onClose: () => void }): JSX.Element {
  const t = useT();
  useEscClose(onClose);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-8" onClick={onClose}>
      <button
        title={t('close')}
        onClick={onClose}
        className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
      >
        <X size={18} />
      </button>
      <img
        src={src}
        alt={t('fpPreview')}
        onClick={(e) => e.stopPropagation()}
        className="max-h-full max-w-full rounded-lg object-contain shadow-2xl"
      />
    </div>
  );
}
