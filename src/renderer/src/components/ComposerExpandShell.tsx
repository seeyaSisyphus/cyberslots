import type { DragEventHandler, ReactNode, RefObject } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';

import { useT } from '../i18n';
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
  return (
    <>
      {expanded && <div aria-hidden="true" className="shrink-0" style={{ height: collapsedHeight }} />}
      <div
        ref={slotRef}
        data-composer-expanded={expanded ? '1' : undefined}
        className={
          expanded
            ? 'absolute inset-0 z-30 flex flex-col bg-bg/85 px-6 pb-5 pt-2 backdrop-blur-xs'
            : 'shrink-0 px-6 pb-5 pt-1'
        }
      >
        <div ref={cardRef} className={`mx-auto w-full max-w-3xl ${expanded ? 'flex min-h-0 flex-1 flex-col' : ''}`}>
          {!expanded && topRails}
          <div
            onDrop={onDrop}
            onDragOver={onDragOver}
            className={`group/composer relative rounded-modal border border-line/70 bg-bg-input ${
              expanded ? 'flex min-h-0 flex-1 flex-col shadow-xl' : 'shadow-sm'
            }`}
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
  const inputPadRight = reserveCorner && !opts.hasImages ? 'pr-11' : 'pr-4';
  const inputHeight = opts.expanded ? 'min-h-0 flex-1' : 'max-h-32';
  const inputClass = `no-scrollbar min-h-[3.25rem] overflow-y-auto pb-1 pl-4 pt-3 text-body ${inputPadRight} ${inputHeight}`;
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
