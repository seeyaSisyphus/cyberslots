/**
 * 附件缩略图/灯箱 —— Composer 与 RaceSetup 共用的图片附件展示件：
 * ImageThumb 输入框内小图（点击放大、悬停 × 移除），Lightbox 区域弹窗预览
 * （非全屏，滚轮缩放 + 拖拽平移）。
 */

import { useEffect, useRef, useState } from 'react';
import ColumnOverlay from './ColumnOverlay';
import { Image as ImageIcon, X } from 'lucide-react';

import { useT } from '../i18n';
import { useChatStore, type DraftAttachment } from '../store/chatStore';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';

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
      <button
        type="button"
        onClick={controlActive ? undefined : onOpen}
        onDragStart={(e) => e.preventDefault()}
        title={att.name}
        className="h-full w-full cursor-pointer"
      >
        {att.preview ? (
          <img src={att.preview} alt={att.name} draggable={false} className="h-full w-full object-cover" />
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

/** 缩放范围（相对「适配窗口」初始尺寸的倍数）。 */
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 8;

interface ZoomView {
  scale: number;
  x: number;
  y: number;
}
const FIT_VIEW: ZoomView = { scale: 1, x: 0, y: 0 };

/**
 * 图片放大预览灯箱：非全屏——居中一块区域（76vw×72vh 上限）展示，
 * 滚轮以光标为锚点缩放，放大后可拖拽平移，双击/「重置」复位；
 * 遮罩点击 / Esc / 右上角 × 关闭。
 */
export function Lightbox({ src, onClose }: { src: string | null; onClose: () => void }): JSX.Element | null {
  const t = useT();
  const { mounted, stage } = useOverlayTransition(!!src, MOTION_MODAL);
  // 离场动画期间父级已把 src 置 null，缓存最后一张图避免动画中闪空。
  const lastSrc = useRef<string | null>(null);
  if (src) lastSrc.current = src;

  const [view, setView] = useState<ZoomView>(FIT_VIEW);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ px: number; py: number } | null>(null);

  useEscClose(onClose);
  // 换图/重开时复位缩放与平移。
  useEffect(() => setView(FIT_VIEW), [src]);

  // 滚轮缩放：React 的 onWheel 是 passive 监听无法 preventDefault（页面会跟着滚），
  // 改挂原生非 passive 监听。以光标位置为锚点缩放——光标下的图像点缩放前后不动。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !mounted) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left - rect.width / 2;
      const cy = e.clientY - rect.top - rect.height / 2;
      const factor = Math.exp(-e.deltaY * 0.0015);
      setView((prev) => {
        const scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, prev.scale * factor));
        const k = scale / prev.scale;
        return { scale, x: cx - (cx - prev.x) * k, y: cy - (cy - prev.y) * k };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [mounted]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    dragRef.current = { px: e.clientX, py: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    d.px = e.clientX;
    d.py = e.clientY;
    setView((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
  };
  const endDrag = (): void => {
    dragRef.current = null;
  };

  if (!mounted || !lastSrc.current) return null;
  const leaving = stage === 'leaving';
  return (
    <ColumnOverlay
      z="z-50"
      className={`flex items-center justify-center bg-black/60 ${leaving ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={onClose}
    >
      <div
        className={`flex h-[72vh] w-[76vw] max-w-full flex-col overflow-hidden rounded-[24px] border border-line bg-bg-panel shadow-2xl ${leaving ? 'modal-scale-out' : 'modal-scale-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 工具条：缩放百分比 / 重置 / 关闭 */}
        <div className="flex items-center gap-2 border-b border-line px-3 py-1.5 text-ui text-ink-faint">
          <span className="w-12 tabular-nums">{Math.round(view.scale * 100)}%</span>
          <button
            onClick={() => setView(FIT_VIEW)}
            className="rounded px-1.5 py-0.5 transition hover:bg-bg-hover hover:text-ink"
          >
            {t('reset')}
          </button>
          <span className="flex-1 truncate text-center text-[11px] text-ink-faint">{t('lightboxHint')}</span>
          <button
            title={t('close')}
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
        <div
          ref={viewportRef}
          className="flex flex-1 cursor-grab items-center justify-center overflow-hidden active:cursor-grabbing"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={() => setView(FIT_VIEW)}
        >
          <img
            src={lastSrc.current}
            alt={t('fpPreview')}
            draggable={false}
            className="max-h-full max-w-full select-none object-contain"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          />
        </div>
      </div>
    </ColumnOverlay>
  );
}
