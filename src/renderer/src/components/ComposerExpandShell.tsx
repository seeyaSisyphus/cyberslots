import { useRef, type DragEventHandler, type ReactNode, type RefObject } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';

import { DESKTOP_EXPANDED_CSS_HEIGHT, useComposerFloatMotion } from '../hooks/useComposerExpand';
import { useT } from '../i18n';
import { CHAT_CARD_FRAME, CHAT_OUTER_GUTTER, COMPOSER_INPUT_PX } from './chatColumnLayout';
import { Tip } from './Tip';

/**
 * ComposerExpandShell — 桌面端输入框「原地上浮」表现层外壳与收放控件族。
 *
 * 将展开/收缩双态的等高占位盒、列内覆盖定位、卡片布局及底栏工具区收放按钮收口于此，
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
  onDragEnter,
  onDragLeave,
  children,
}: {
  expanded: boolean;
  collapsedHeight: number;
  slotRef: RefObject<HTMLDivElement>;
  cardRef: RefObject<HTMLDivElement>;
  topRails: ReactNode;
  onDrop: DragEventHandler<HTMLDivElement>;
  onDragOver: DragEventHandler<HTMLDivElement>;
  onDragEnter?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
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
          onDragEnter={onDragEnter}
          onDragLeave={onDragLeave}
          className={
            floating
              ? // 顶缘零内缩：卡片上边线直接落在对话内容区上缘（标题栏下沿），顶部两角同步切平
                // （`rounded-b-modal`）—— 圆角缺口同样会漏出下层对话内容；底部仍留 20px。
                `group/composer absolute z-30 flex min-h-0 ${CHAT_CARD_FRAME} flex-col rounded-b-modal border border-line/70 bg-bg-input shadow-sm`
              : 'group/composer relative flex flex-col rounded-modal border border-line/70 bg-bg-input shadow-sm'
          }
          style={
            floating
              ? {
                  // 顶缘零内缩：卡片上边线直接落在对话内容区上缘（标题栏下沿），上方不留缝露出
                  // 下层对话内容；底部仍留 20px（遮罩 bg-bg/65 覆盖整列，缝隙即露底）。
                  left: 24,
                  right: 24,
                  bottom: 20,
                  maxHeight: DESKTOP_EXPANDED_CSS_HEIGHT,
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
  inputPx?: string;
}): { imagesRowClass: string; inputClass: string } {
  const imagesRowClass = 'flex flex-wrap gap-2 pb-1 pl-3 pt-3 pr-3';
  // 左右内边距默认走共享列几何单一真源（`COMPOSER_INPUT_PX` = 16px 视觉切点，契约 111）；
  // 总控台紧凑实况卡经 `resolveChatColumnLayout('mission-card').composerInputPx` 显式传入以对齐卡内消息流与 TopRails。
  // 彻底废除破坏排版的全局 pr-11 让位，收放按钮统一收敛至底栏工具区，正文右边缘全程垂直齐平。
  const inputHeight = opts.expanded ? 'min-h-0 flex-1' : 'max-h-32';
  const inputPx = opts.inputPx ?? COMPOSER_INPUT_PX;
  const inputClass = `no-scrollbar min-h-[3.25rem] overflow-y-auto pb-1 ${opts.hasImages ? 'pt-1.5' : 'pt-3'} text-body ${inputPx} ${inputHeight}`;
  return { imagesRowClass, inputClass };
}

/**
 * 桌面端底栏工具区快捷收放按钮（对齐移动端 MobileComposerBarExpandButton）：
 * 1. 卡片内部（含右上角）彻底不渲染任何浮动按钮或折角弧线，杜绝遮挡正文或窄框弧线方向错位；
 * 2. 短文收缩态（未达 4 行）：底栏不显露，保持零视觉噪音（仍可从 + 菜单按需展开）；
 * 3. 长文收缩态（>= 4 行）或已展开态：在输入框底栏工具条内联浮现收放按钮（Maximize2 / Minimize2），
 *    mousedown 阻止默认失焦以完整保留编辑框光标与选区。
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
    <Tip content={tipContent}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={expanded}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggle}
        className={`flex shrink-0 items-center rounded-full px-2.5 py-1 text-ui transition active:scale-[0.98] ${
          expanded
            ? 'bg-accent-soft font-medium text-accent hover:opacity-90'
            : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        {expanded ? (
          <Minimize2 size={13} className="shrink-0" />
        ) : (
          <Maximize2 size={13} className="shrink-0" />
        )}
      </button>
    </Tip>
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
      {expanded ? (
        <Minimize2 size={13} className="shrink-0 text-accent" />
      ) : (
        <Maximize2 size={13} className="shrink-0 text-ink-faint" />
      )}
      {expanded ? t('collapse') : t('expandInput')}
    </button>
  );
}
