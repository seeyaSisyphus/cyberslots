import { useRef, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';

import { useMobileComposerFloatMotion } from '../hooks/useComposerExpand';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';

/**
 * ComposerExpandShell — 移动端会话输入框「原地上浮」表现层外壳与收放控件族。
 *
 * 与 `useComposerExpand` 状态机成对配合，把等高占位盒、毛玻璃上浮层、卡片壳、
 * 右上角与底栏拇指区双收放钮、`＋` 菜单行及键盘 Enter/Esc 分流集中在独立模块。
 */
export function MobileComposerExpandShell({
  expanded,
  collapsedSlotHeight,
  slotRef,
  topRails,
  aboveCard,
  footerStatus,
  children,
}: {
  expanded: boolean;
  collapsedSlotHeight: number;
  slotRef: RefObject<HTMLDivElement>;
  topRails: ReactNode;
  aboveCard: ReactNode;
  footerStatus: ReactNode;
  children: ReactNode;
}): JSX.Element {
  const outerRef = useRef<HTMLDivElement>(null);
  const { phase, floating, backdropRef, placeholderRef } = useMobileComposerFloatMotion(
    expanded,
    slotRef,
    outerRef,
  );
  const settledExpanded = phase === 'expanded';
  return (
    <div ref={outerRef} className="shrink-0 px-3.5 pt-1">
      {topRails}
      {floating && (
        <div ref={placeholderRef} aria-hidden="true" style={{ height: collapsedSlotHeight }} />
      )}
      {floating && (
        <div
          ref={backdropRef}
          aria-hidden="true"
          data-composer-backdrop=""
          className={`absolute inset-0 z-20 opacity-0 ${expanded ? '' : 'pointer-events-none'}`}
          style={{
            background: 'color-mix(in srgb, var(--bg) 72%, transparent)',
            backdropFilter: 'blur(4px)',
            WebkitBackdropFilter: 'blur(4px)',
          }}
        />
      )}
      <div
        ref={slotRef}
        data-composer-expanded={expanded ? '1' : undefined}
        data-composer-floating={floating ? '1' : undefined}
        data-composer-phase={phase}
        className={
          settledExpanded
            ? 'absolute inset-0 z-20 flex flex-col px-3.5 pt-1.5'
            : floating
              ? 'absolute inset-x-0 bottom-0 z-20 flex max-h-full flex-col px-3.5 pt-1.5'
              : ''
        }
        style={{
          paddingBottom: 'max(6px, env(safe-area-inset-bottom, 0px))',
        }}
      >
        {aboveCard}
        <div
          data-composer-card=""
          className={`relative rounded-modal transition-shadow duration-200 ${
            floating ? 'flex min-h-0 flex-1 flex-col' : ''
          } ${expanded ? 'shadow-xl' : 'shadow-[0_2px_12px_rgba(0,0,0,0.04)]'}`}
          style={{
            border: '1px solid color-mix(in srgb, var(--line) 70%, transparent)',
            background: 'var(--bg-input)',
          }}
        >
          {children}
        </div>
        {footerStatus}
      </div>
    </div>
  );
}

/** 聚合移动端草稿行、编辑框类名与软键盘回车提示，避免宿主页面散落多处三元分支。 */
export function resolveMobileComposerViewProps(opts: {
  touch: boolean;
  expanded: boolean;
  hasAttachmentRows: boolean;
}): {
  draftRowClass: string;
  textareaClass: string;
  enterKeyHint: 'enter' | 'send';
} {
  const draftRowClass = opts.expanded ? 'shrink-0 pr-11' : '';
  const padRight = opts.expanded && !opts.hasAttachmentRows ? 'pr-11' : 'pr-4';
  const padTop = opts.hasAttachmentRows ? 'pt-1.5' : 'pt-2.5';
  const sizing = opts.expanded
    ? 'min-h-0 flex-1 text-[13.5px] leading-[20px]'
    : 'max-h-[82px] min-h-[52px] text-[13.5px] leading-[20px]';
  const textareaClass = `no-scrollbar w-full resize-none overflow-y-auto bg-transparent pl-[18px] ${padRight} ${padTop} pb-1 outline-none ${sizing}`;
  const enterKeyHint = opts.touch || opts.expanded ? 'enter' : 'send';
  return { draftRowClass, textareaClass, enterKeyHint };
}

export function handleMobileComposerKeyDown(
  e: KeyboardEvent<HTMLTextAreaElement>,
  opts: {
    touch: boolean;
    expanded: boolean;
    tailLoaded: boolean;
    onCollapse: () => void;
    onSend: () => void;
  },
): void {
  if (e.key === 'Escape' && opts.expanded) {
    e.preventDefault();
    opts.onCollapse();
    return;
  }
  if (e.key === 'Enter' && !opts.touch) {
    const shouldSend = opts.expanded ? e.ctrlKey || e.metaKey : !e.shiftKey;
    if (shouldSend) {
      e.preventDefault();
      if (!opts.tailLoaded) return;
      opts.onSend();
    }
  }
}

export function MobileComposerCornerCollapse({
  expanded,
  onCollapse,
}: {
  expanded: boolean;
  onCollapse: () => void;
}): JSX.Element | null {
  const t = useT();
  if (!expanded) return null;
  return (
    <button
      type="button"
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => {
        haptics.impact('light');
        onCollapse();
      }}
      aria-label={t('collapse')}
      className="absolute right-2 top-2 z-10 flex h-8 w-8 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
    >
      <Minimize2 size={15} />
    </button>
  );
}

export function MobileComposerBarExpandButton({
  isOverThreeLines,
  expanded,
  onToggle,
}: {
  isOverThreeLines: boolean;
  expanded: boolean;
  onToggle: () => void;
}): JSX.Element | null {
  const t = useT();
  if (!isOverThreeLines && !expanded) return null;
  return (
    <button
      type="button"
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => {
        haptics.impact('light');
        onToggle();
      }}
      aria-label={expanded ? t('collapse') : t('expandInput')}
      className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center self-center rounded-full text-ink-soft transition active:bg-bg-hover active:text-ink active:scale-90"
    >
      {expanded ? <Minimize2 size={13.5} /> : <Maximize2 size={13.5} />}
    </button>
  );
}

export function MobileMoreMenuExpandItem({
  expanded,
  onToggleFromMenu,
}: {
  expanded: boolean;
  onToggleFromMenu: () => void;
}): JSX.Element {
  const t = useT();
  return (
    <button
      onClick={() => {
        haptics.impact('light');
        onToggleFromMenu();
      }}
      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition active:bg-bg-hover active:scale-[0.98]"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
        {expanded ? (
          <Minimize2 size={14} className="text-ink-soft" />
        ) : (
          <Maximize2 size={14} className="text-ink-soft" />
        )}
      </span>
      <span className="min-w-0 flex-1 text-ink">{expanded ? t('collapse') : t('expandInput')}</span>
    </button>
  );
}
