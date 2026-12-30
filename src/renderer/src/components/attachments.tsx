/**
 * 附件缩略图/灯箱 —— Composer 与 RaceSetup 共用的图片附件展示件：
 * ImageThumb 输入框内小图（点击放大、悬停 × 移除），Lightbox 区域弹窗预览
 * （非全屏，滚轮缩放 + 拖拽平移 + 同组多图左右切换）。
 */

import { useEffect, useRef, useState } from 'react';
import ColumnOverlay from './ColumnOverlay';
import { ChevronLeft, ChevronRight, CircleHelp, Image as ImageIcon, X } from 'lucide-react';
import { BrandHero } from './brand';
import { Tip } from './Tip';

import { useT, type MsgKey } from '../i18n';
import { useChatStore, type DraftAttachment } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { useLayerTransition } from '../layers/useLayerTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { IconButton } from './IconButton';

/**
 * 灯箱槽位特殊值：该图读盘失败（文件已删除/不可读）。区别于 null（=读盘中），
 * 用来避免「永远转圈」的占位，并让箭头切换自动跳过它。
 */
export const LIGHTBOX_FAILED = '__cyberslots_lightbox_failed__';

/** 灯箱同组槽位：URL / null（读盘中）/ LIGHTBOX_FAILED（不可用）。 */
export type LightboxSlot = string | null | typeof LIGHTBOX_FAILED;

/** 附件三态（已就绪 / 读盘中 / 读盘失败）→ 灯箱槽位。 */
export function draftLightboxSlots(
  items: ReadonlyArray<Pick<DraftAttachment, 'preview' | 'previewFailed'>>,
): LightboxSlot[] {
  return items.map((a) => (a.previewFailed ? LIGHTBOX_FAILED : a.preview ?? null));
}

/** 可作图片附件（缩略图预览）的扩展名。 */
export const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;


/**
 * 桌面控制冗余防护：仅在 `computer.acting === true`（真实执行桌面动作/远程注入）期间
 * 拦截缩略图点击放大，避免 agent 的点击误触弹出 Lightbox 遮挡桌面；平时（含仅持有
 * `ownerSessionId` 写占用但未在动作的时段）不拦用户看图。
 */
export function useComputerLightboxBlocked(): boolean {
  return useChatStore((s) => s.computer.acting === true);
}

/** 拦截期以实时 store 状态复核（防边沿闭包陈旧）并弹瞬态轻提示，避免静默无反应。 */
export function guardComputerLightboxOpen(
  t: (key: MsgKey) => string,
  onOpen: () => void,
): void {
  if (useChatStore.getState().computer.acting === true) {
    showToast({ message: t('lightboxBlockedByComputer'), kind: 'info' });
    return;
  }
  onOpen();
}

/** 输入框内图片缩略图：点击放大预览，悬停右上角 × 移除。 */
export function ImageThumb({ att, onOpen, onRemove }: { att: DraftAttachment; onOpen: () => void; onRemove: () => void }): JSX.Element {
  const t = useT();
  // 冗余防护（防干扰守卫被设置关闭或 suspend 期间本窗仍可点）：仅桌面控制真实执行期
  // 拦截点击放大并提示，避免仅挂 ownerSessionId（含过期残留）时跨会话误锁用户看图。
  const controlActing = useComputerLightboxBlocked();
  return (
    <div className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-line bg-bg-panel">
      <button
        type="button"
        onClick={() => guardComputerLightboxOpen(t, onOpen)}
        aria-disabled={controlActing || undefined}
        onDragStart={(e) => e.preventDefault()}
        title={att.name}
        className={`h-full w-full ${controlActing ? 'cursor-not-allowed' : 'cursor-pointer'}`}
      >
        {att.preview ? (
          <img src={att.preview} alt={att.name} draggable={false} className="h-full w-full object-cover" />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-ink-faint">
            <ImageIcon size={18} />
          </span>
        )}
      </button>
      <IconButton
        bare
        label={t('removeAttachment')}
        onClick={onRemove}
        className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition hover:bg-black/80 group-hover:opacity-100"
      >
        <X size={10} />
      </IconButton>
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

/** 方向键守卫：焦点在可编辑区时让位（判定同 shortcuts.isEditableTarget，内联避免引入全局快捷键模块）。 */
function inEditableTarget(el: EventTarget | null): boolean {
  return el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

/**
 * 图片放大预览灯箱（受控画廊）：非全屏——居中一块区域（76vw×72vh 上限）展示，
 * 滚轮以光标为锚点缩放，放大后可拖拽平移，双击/「重置」复位；
 * 同组多图（输入框附件 / 消息附件 / 工具产物图）时左右两侧箭头与 ←→ 键切换、
 * 工具条给「n / m」计数，未就绪的槽位显加载占位；
 * 遮罩点击 / Esc / 右上角 × 关闭。父级持有 index（null = 关闭），组件不自持索引。
 */
export function Lightbox({
  srcs,
  index,
  onIndexChange,
  onClose,
}: {
  /** 同组图片槽位（含未就绪 null 与失败 LIGHTBOX_FAILED，长度即总数）。 */
  srcs: ReadonlyArray<LightboxSlot>;
  /** 当前索引；null = 关闭（受控）。 */
  index: number | null;
  /** 切换图片（箭头 / ←→ 触发，不越界）。 */
  onIndexChange: (next: number) => void;
  onClose: () => void;
}): JSX.Element | null {
  const t = useT();
  const count = srcs.length;
  const curIdx = index != null && index >= 0 && index < count ? index : null;
  const curSlot = curIdx != null ? srcs[curIdx] ?? null : null;
  const curSrc = typeof curSlot === 'string' && curSlot !== LIGHTBOX_FAILED ? curSlot : null;
  const curFailed = curSlot === LIGHTBOX_FAILED;
  const open = curIdx != null;
  // 箭头/方向键按「跳过失败槽位」寻址：null（读盘中）仍可进入并显加载占位。
  const stepTo = (from: number, dir: 1 | -1): number | null => {
    for (let i = from + dir; i >= 0 && i < count; i += dir) {
      if ((srcs[i] ?? null) !== LIGHTBOX_FAILED) return i;
    }
    return null;
  };
  const prevIdx = curIdx != null ? stepTo(curIdx, -1) : null;
  const nextIdx = curIdx != null ? stepTo(curIdx, 1) : null;
  const { mounted, stage } = useLayerTransition(open, MOTION_MODAL);
  // 离场动画期间父级已把 index 置 null，缓存最后一张图/失败态避免动画中闪空或错显。
  const lastSrc = useRef<string | null>(null);
  const lastFailed = useRef(false);
  if (curFailed) lastFailed.current = true;
  else if (curSrc) {
    lastFailed.current = false;
    lastSrc.current = curSrc;
  }
  // 同步缓存最后序号/总数：离场期计数不回跳 1/N、箭头不闪灰。
  const lastIdx = useRef(0);
  const lastCount = useRef(0);
  if (curIdx != null) {
    lastIdx.current = curIdx;
    lastCount.current = count;
  }

  const [view, setView] = useState<ZoomView>(FIT_VIEW);
  const [dragging, setDragging] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ px: number; py: number } | null>(null);

  // 换图/重开时复位缩放与平移。
  useEffect(() => setView(FIT_VIEW), [curSrc]);

  // 受控索引失效（打开期父级清空/移除图片，如 SideChatPanel 的发送清空）时回写关闭：
  // 否则残留 index 会在图片重新变有效时让灯箱「自己弹开」。同一失效索引只通知一次。
  const staleIdx = useRef<number | null>(null);
  useEffect(() => {
    if (index == null) {
      staleIdx.current = null;
      return;
    }
    if (index < 0 || index >= srcs.length) {
      if (staleIdx.current !== index) {
        staleIdx.current = index;
        onClose();
      }
    } else {
      staleIdx.current = null;
    }
  }, [index, srcs.length, onClose]);

  // ←→ 键切换同组图片（不越界；焦点在输入框等可编辑区时让位，避免抢走光标移动）。
  useEffect(() => {
    if (curIdx == null) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (inEditableTarget(e.target)) return;
      const next = e.key === 'ArrowLeft' ? prevIdx : nextIdx;
      if (next == null) return;
      e.preventDefault();
      onIndexChange(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [curIdx, prevIdx, nextIdx, onIndexChange]);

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
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging(true);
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
    setDragging(false);
  };

  if (!mounted) return null;
  // 从未显示过任何图（例如点到的槽位 data URL 仍在读盘）时：打开态保留渲染走占位分支，关闭态不渲染。
  if (!open && !lastSrc.current && !lastFailed.current) return null;
  const leaving = stage === 'leaving';
  // 打开态按当前槽位三态渲染（图 / 读盘占位 / 不可用）；离场态沿用最后一次的图或失败态。
  const shownFailed = open ? curFailed : lastFailed.current;
  const shown = open ? curSrc : lastFailed.current ? null : lastSrc.current;
  // 离场期用缓存值续显，进出场观感一致。
  const dispIdx = curIdx ?? lastIdx.current;
  const dispCount = curIdx != null ? count : lastCount.current;
  const canPrev = open && prevIdx != null;
  const canNext = open && nextIdx != null;
  return (
    <ColumnOverlay
      z="z-50"
      source="media.lightbox"
      active={open}
      mounted={mounted}
      leaving={leaving}
      onEscape={onClose}
      className={`flex items-center justify-center ${leaving ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={onClose}
    >
      <div
        className={`relative flex h-[72vh] w-[76vw] max-w-full flex-col overflow-hidden rounded-modal border border-line bg-bg-panel shadow-2xl ${leaving ? 'modal-scale-out' : 'modal-scale-in'}`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 画布视口：铺满整窗，图片直通顶层并与外框大圆角自然贴合 */}
        <div className="relative flex min-h-0 flex-1 w-full">
          <div
            ref={viewportRef}
            className="flex flex-1 cursor-grab items-center justify-center overflow-hidden active:cursor-grabbing"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onDoubleClick={() => setView(FIT_VIEW)}
          >
            {shown ? (
              <img
                src={shown}
                alt={t('fpPreview')}
                draggable={false}
                className="max-h-full max-w-full select-none object-contain"
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
              />
            ) : shownFailed ? (
              // 读盘失败：显「不可用」而不是永久 loading（缩略图侧已退化为文件 chip）。
              <div className="flex flex-col items-center gap-2 text-ink-faint">
                <ImageIcon size={26} />
                <span className="text-ui">{t('lightboxUnavailable')}</span>
              </div>
            ) : (
              // 同组图片按需读盘，切到未就绪槽位时给品牌级占位（面板级等待用 BrandHero）。
              <BrandHero size={48} />
            )}
          </div>
          {/* 左右切换箭头：贴图片区两侧（视口外，避免被拖拽 pointer capture 吞掉点击）。 */}
          {dispCount > 1 && (
            <>
              <button
                type="button"
                aria-label={t('lightboxPrev')}
                disabled={open && !canPrev}
                onClick={() => { if (prevIdx != null) onIndexChange(prevIdx); }}
                className="absolute left-3 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition hover:bg-black/65 disabled:cursor-default disabled:opacity-25"
              >
                <ChevronLeft size={18} />
              </button>
              <button
                type="button"
                aria-label={t('lightboxNext')}
                disabled={open && !canNext}
                onClick={() => { if (nextIdx != null) onIndexChange(nextIdx); }}
                className="absolute right-3 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-sm transition hover:bg-black/65 disabled:cursor-default disabled:opacity-25"
              >
                <ChevronRight size={18} />
              </button>
            </>
          )}
        </div>

        {/* 底部中央悬浮控制岛（HUD）：去通栏硬线，极简轻量化胶囊，避让顶部正文，拖拽平移时智能淡出 */}
        <div
          data-testid="lightbox-hud"
          className={`pointer-events-none absolute inset-x-12 bottom-3 z-10 flex justify-center transition-opacity duration-200 ${
            dragging ? 'opacity-0' : 'opacity-100'
          }`}
        >
          <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full border border-line/60 bg-bg/85 px-3 py-1 shadow-lg backdrop-blur-md text-ui text-ink-faint">
            <span className="w-11 tabular-nums font-mono text-xs text-ink">{Math.round(view.scale * 100)}%</span>
            <span className="h-3 w-px bg-line/60" />
            <button
              type="button"
              onClick={() => setView(FIT_VIEW)}
              className="rounded-full px-1.5 py-0.5 text-xs text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95"
            >
              {t('reset')}
            </button>
            {dispCount > 1 && (
              <>
                <span className="h-3 w-px bg-line/60" />
                <span className="shrink-0 tabular-nums font-mono text-xs text-ink-soft">{`${dispIdx + 1} / ${dispCount}`}</span>
              </>
            )}
            <span className="h-3 w-px bg-line/60" />
            <Tip content={t('lightboxHint')} side="top">
              <button
                type="button"
                aria-label={t('lightboxHint')}
                className="flex items-center text-ink-faint transition hover:text-ink"
              >
                <CircleHelp size={13} />
              </button>
            </Tip>
          </div>
        </div>

        {/* 右上角同心圆角关闭按钮：与外框 24px 圆角严格同心（R_outer - R_btn = 24 - 16 = 8px） */}
        <IconButton
          bare
          label={t('close')}
          tipSide="bottom"
          onClick={onClose}
          className="absolute right-2 top-2 z-10 flex h-8 w-8 items-center justify-center rounded-full border border-line/60 bg-bg/85 text-ink-faint shadow-md backdrop-blur-md transition hover:bg-bg hover:text-ink active:scale-95"
        >
          <X size={15} />
        </IconButton>
      </div>
    </ColumnOverlay>
  );
}
