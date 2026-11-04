import { useRef, type DragEventHandler, type ReactNode, type RefObject } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';

import { useComposerFloatMotion } from '../hooks/useComposerExpand';
import { useT } from '../i18n';
import { CHAT_CARD_FRAME, CHAT_OUTER_GUTTER, COMPOSER_INPUT_PX } from './chatColumnLayout';
import { Tip } from './Tip';

/**
 * ComposerExpandShell — 桌面端输入框「原地上浮」表现层外壳与收放控件族。
 *
 * 将展开/收缩双态的等高占位盒、列内覆盖定位、卡片布局及右上角渐进披露圆钮收口于此，
 * 保持 Composer 主组件职责聚焦于草稿与控制条编排。
 */
export function ComposerExpandShell({
  expanded,
  collapsedHeight,
  slotRef,
  cardRef,
  topRails,
  onDrop,
  onDragOver,
  children,
}: {
  expanded: boolean;
  collapsedHeight: number;
  slotRef: RefObject<HTMLDivElement>;
  cardRef: RefObject<HTMLDivElement>;
  topRails: ReactNode;
  onDrop: DragEventHandler<HTMLDivElement>;
  onDragOver: DragEventHandler<HTMLDivElement>;
  children: ReactNode;
}): JSX.Element {
  const outerRef = useRef<HTMLDivElement>(null);
  const { phase, floating, backdropRef, placeholderRef } = useComposerFloatMotion(
    expanded,
    slotRef,
    outerRef,
  );
  return (
    <div ref={outerRef} className={`shrink-0 ${CHAT_OUTER_GUTTER} pb-5 pt-1`}>
      <div ref={cardRef} data-composer-frame="" className={CHAT_CARD_FRAME}>
        {topRails}
        {floating && (
          <div ref={placeholderRef} aria-hidden="true" style={{ height: collapsedHeight }} />
        )}
        {floating && (
          <div
            ref={backdropRef}
            aria-hidden="true"
            data-composer-backdrop=""
            className={`absolute inset-0 z-20 bg-bg/65 backdrop-blur-[2px] opacity-0 ${
              expanded ? '' : 'pointer-events-none'
            }`}
          />
        )}
        <div
          ref={slotRef}
          data-composer-card=""
          data-composer-expanded={expanded ? '1' : undefined}
          data-composer-floating={floating ? '1' : undefined}
          data-composer-phase={phase}
          onDrop={onDrop}
          onDragOver={onDragOver}
          className={
            floating
              ? 'group/composer absolute z-30 mx-auto flex min-h-0 max-w-3xl flex-col rounded-modal border border-line/70 bg-bg-input shadow-sm'
              : 'group/composer relative rounded-modal border border-line/70 bg-bg-input shadow-sm'
          }
          style={
            floating
              ? {
                  left: 24,
                  right: 24,
                  bottom: 20,
                  maxHeight: 'calc(100% - 28px)',
                }
              : undefined
          }
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/** 根据上浮态、缩略图存在性与角落按钮可见性计算图片行与编辑框样式（消除宿主分支散落）。 */
export function resolveDesktopComposerClasses(opts: {
  expanded: boolean;
  showCornerToggle: boolean;
  archived: boolean;
  hasImages: boolean;
}): { imagesRowClass: string; inputClass: string } {
  const imagesRowClass = 'flex flex-wrap gap-2 pb-1 pl-3 pt-3 pr-3';
  // 左右内边距走共享列几何单一真源（`COMPOSER_INPUT_PX` = 16px 视觉切点，契约 111）；
  // 彻底废除破坏排版的全局 pr-11 让位，正文右边缘全程垂直齐平，右上角按钮悬浮在顶部呼吸留白区。
  const inputHeight = opts.expanded ? 'min-h-0 flex-1' : 'max-h-32';
  const inputClass = `no-scrollbar min-h-[3.25rem] overflow-y-auto pb-1 pt-3 text-body ${COMPOSER_INPUT_PX} ${inputHeight}`;
  return { imagesRowClass, inputClass };
}

/** 与 24px 外圆角严格同心贴合的极淡微折角线（Corner Affordance 指示线索）。 */
function CornerAffordanceArc({ className }: { className?: string }): JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M 2 12 A 10 10 0 0 1 12 2"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
      />
      <path
        d="M 7.5 2 H 12 V 6.5"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 桌面端卡片右上角同心微折角与弹性舒展按钮：
 * 1. 短文态（未达 3 行）：完全不渲染（零视觉噪音，避免 Cherry Studio 短文常驻污渍的硬伤）；
 * 2. 长文收缩态：平时贴附于内圆角上方呈现一段极淡的 24px 同心微弧（Corner Affordance）；
 *    鼠标悬停时从微弧弹性萌发/展开为 1:1 正圆毛玻璃圆钮（Maximize2）；移开自动缩回；
 * 3. 展开大框态：正文绝对铺满，默认全隐形，鼠标移向右上角才浮现收起圆钮（Minimize2 / Esc），右侧零空列；
 * 4. 浮于绝对留白安全区，正文零避让、零犬牙交错、右侧垂直线绝对对齐。
 */
export function ComposerCornerExpandButton({
  visible,
  expanded,
  archived,
  onToggle,
}: {
  visible: boolean;
  expanded: boolean;
  archived: boolean;
  onToggle: () => void;
}): JSX.Element | null {
  const t = useT();
  if (!visible || archived) return null;
  const label = expanded ? t('collapse') : t('expandInput');
  const tipContent = expanded ? `${t('collapse')} (Esc)` : t('expandInput');
  return (
    <div
      className={`group/corner absolute right-2 top-2 z-10 flex h-7 w-7 items-center justify-center ${
        expanded
          ? 'opacity-0 transition-opacity duration-150 group-hover/composer:opacity-100 group-focus-within/composer:opacity-100 hover:!opacity-100'
          : ''
      }`}
    >
      <Tip content={tipContent}>
        <button
          aria-label={label}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onToggle}
          className="relative flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:text-ink focus-visible:outline-none"
        >
          {!expanded && (
            <span
              className="pointer-events-none absolute inset-0 flex items-center justify-center transition-all duration-200 ease-out group-hover/corner:scale-75 group-hover/corner:opacity-0"
            >
              <CornerAffordanceArc className="text-ink-faint/60" />
            </span>
          )}
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full transition-all duration-200 ease-spring ${
              expanded
                ? 'border border-line/60 bg-bg-panel/90 shadow-xs backdrop-blur-xs'
                : 'border border-transparent group-hover/corner:border-line/60 group-hover/corner:bg-bg-panel/90 group-hover/corner:shadow-xs group-hover/corner:backdrop-blur-xs'
            }`}
          >
            {expanded ? (
              <Minimize2 size={13.5} />
            ) : (
              <Maximize2
                size={13}
                className="opacity-0 transition-all duration-200 ease-spring group-hover/corner:scale-100 group-hover/corner:opacity-100 scale-75"
              />
            )}
          </span>
        </button>
      </Tip>
    </div>
  );
}

export function AddMenuExpandItem({
  expanded,
  className,
  onClick,
}: {
  expanded: boolean;
  className: string;
  onClick: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <button onClick={onClick} className={className}>
      {expanded ? <Minimize2 size={13} className="text-ink-faint" /> : <Maximize2 size={13} className="text-ink-faint" />}
      {expanded ? t('collapse') : t('expandInput')}
    </button>
  );
}
