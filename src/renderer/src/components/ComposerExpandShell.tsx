import type { DragEventHandler, ReactNode, RefObject } from 'react';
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
  const { phase, floating, backdropRef } = useComposerFloatMotion(expanded, slotRef);
  const settledExpanded = phase === 'expanded';
  return (
    <>
      {floating && <div aria-hidden="true" className="shrink-0" style={{ height: collapsedHeight }} />}
      {floating && (
        <div
          ref={backdropRef}
          aria-hidden="true"
          data-composer-backdrop=""
          className="pointer-events-none absolute inset-0 z-30 bg-bg/85 backdrop-blur-xs"
        />
      )}
      <div
        ref={slotRef}
        data-composer-expanded={expanded ? '1' : undefined}
        data-composer-floating={floating ? '1' : undefined}
        data-composer-phase={phase}
        className={
          settledExpanded
            ? `absolute inset-0 z-30 flex flex-col ${CHAT_OUTER_GUTTER} pb-5 pt-2`
            : floating
              ? `absolute inset-x-0 bottom-0 z-30 flex max-h-full flex-col ${CHAT_OUTER_GUTTER} pb-5 pt-2`
              : `shrink-0 ${CHAT_OUTER_GUTTER} pb-5 pt-1`
        }
      >
        <div
          ref={cardRef}
          data-composer-frame=""
          className={`${CHAT_CARD_FRAME} ${floating ? 'flex min-h-0 w-full flex-1 flex-col' : ''}`}
        >
          {!floating && topRails}
          <div
            data-composer-card=""
            onDrop={onDrop}
            onDragOver={onDragOver}
            className={`group/composer relative rounded-modal border border-line/70 bg-bg-input transition-shadow duration-200 ${
              floating ? 'flex min-h-0 flex-1 flex-col' : ''
            } ${expanded ? 'shadow-xl' : 'shadow-sm'}`}
          >
            {children}
          </div>
        </div>
      </div>
    </>
  );
}

/** 根据上浮态、缩略图存在性与角落按钮可见性计算图片行与编辑框样式（消除宿主分支散落）。 */
export function resolveDesktopComposerClasses(opts: {
  expanded: boolean;
  showCornerToggle: boolean;
  archived: boolean;
  hasImages: boolean;
}): { imagesRowClass: string; inputClass: string } {
  const reserveCorner = opts.showCornerToggle && !opts.archived;
  const imagesRowClass = `flex flex-wrap gap-2 pb-1 pl-3 pt-3 ${reserveCorner ? 'pr-11' : 'pr-3'}`;
  // 左右内边距走共享列几何单一真源（`COMPOSER_INPUT_PX` = 23px + 1px 边框 = 24px 直线端点）；
  // 右上角收放钮压住首行右端时必须让位，而 `px-[…]` 是左右对称写法无法单边扩展，故拆成
  // `pl-[23px] pr-11`（左侧重复同值字面量，保住 Tailwind JIT 静态可见）。
  const reserveRightForCorner = reserveCorner && !opts.hasImages;
  const inputPadding = reserveRightForCorner ? 'pl-[23px] pr-11' : COMPOSER_INPUT_PX;
  const inputHeight = opts.expanded ? 'min-h-0 flex-1' : 'max-h-32';
  const inputClass = `no-scrollbar min-h-[3.25rem] overflow-y-auto pb-1 pt-3 text-body ${inputPadding} ${inputHeight}`;
  return { imagesRowClass, inputClass };
}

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
  return (
    <div
      className={`absolute right-2.5 top-2.5 z-10 ${
        expanded
          ? ''
          : 'opacity-0 transition-opacity group-hover/composer:opacity-100 group-focus-within/composer:opacity-100'
      }`}
    >
      <Tip content={label}>
        <button
          type="button"
          aria-label={label}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onToggle}
          className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
        >
          {expanded ? <Minimize2 size={14} /> : <Maximize2 size={13.5} />}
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
