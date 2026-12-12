import { ChevronDown } from 'lucide-react';
import type { DragEventHandler, ReactNode, RefObject } from 'react';

import { useT } from '../../i18n';
import { Tip } from '../Tip';
import type { ComposerHostMode } from './composerHostPolicy';

/**
 * ComposerEmbeddedShell — 总控台实况网格卡与 Quick Zoom 弹窗共用的嵌入式输入外壳。
 *
 * 保持与 ChatView 同源的圆角输入盒、TopRails 与拖拽投递体验，去掉占满全列的
 * backdrop 与外层大边距，在网格卡内可选展示右上收起按钮以便一键缩回悬浮角标。
 */
export function ComposerEmbeddedShell({
  hostMode,
  cardRef,
  slotRef,
  topRails,
  onDrop,
  onDragOver,
  onDragEnter,
  onDragLeave,
  onCollapse,
  children,
}: {
  hostMode: Exclude<ComposerHostMode, 'chat'>;
  cardRef: RefObject<HTMLDivElement>;
  slotRef: RefObject<HTMLDivElement>;
  topRails: ReactNode;
  onDrop: DragEventHandler<HTMLDivElement>;
  onDragOver: DragEventHandler<HTMLDivElement>;
  onDragEnter?: DragEventHandler<HTMLDivElement>;
  onDragLeave?: DragEventHandler<HTMLDivElement>;
  onCollapse?: () => void;
  children: ReactNode;
}): JSX.Element {
  const t = useT();
  const isCard = hostMode === 'mission-card';

  return (
    <div
      className={
        isCard
          ? 'flex min-h-0 shrink flex-col bg-bg-panel/80 px-1.5 pb-1.5 pt-1'
          : 'shrink-0 bg-bg px-3 pb-3 pt-2'
      }
      data-composer-embedded={hostMode}
    >
      <div
        ref={cardRef}
        data-composer-frame=""
        className={isCard ? 'relative mx-auto flex min-h-0 w-full flex-1 flex-col' : 'relative mx-auto w-full'}
      >
        {topRails}
        <div
          ref={slotRef}
          data-composer-card=""
          onDrop={onDrop}
          onDragOver={onDragOver}
          onDragEnter={onDragEnter}
          onDragLeave={onDragLeave}
          className={`group/composer relative flex flex-col border border-line/70 bg-bg-input shadow-sm ${
            isCard ? 'min-h-0 shrink-0 rounded-md' : 'rounded-xl'
          }`}
        >
          {isCard && onCollapse && (
            <div className="absolute right-2 top-1.5 z-10">
              <Tip content={t('mcCollapseComposer')}>
                <button
                  type="button"
                  aria-label={t('mcCollapseComposer')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={onCollapse}
                  className="flex h-5 w-5 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <ChevronDown size={13} />
                </button>
              </Tip>
            </div>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}
