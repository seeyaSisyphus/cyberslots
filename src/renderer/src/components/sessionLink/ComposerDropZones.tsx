/**
 * ComposerDropZones — 对话拖入 Composer 时显式的「双落区」浮层：
 * 左/主区 `📖 给当前对话读取` vs 右区 `⚡ 直接派给目标执行`（已归档目标禁用派发区）。
 *
 * 物理直觉统一「拖放到哪个目标、哪个目标就执行」，零 Alt 键切换成本，零原生 HTML `title=`。
 */

import type { DragEvent as ReactDragEvent } from 'react';
import { useT } from '../../i18n';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';

export type ComposerSessionDropZone = 'read' | 'dispatch';

export function resolveComposerDropZone(
  e: Pick<ReactDragEvent<HTMLElement>, 'clientX'>,
  container: HTMLElement | null,
): ComposerSessionDropZone {
  if (!container) return 'read';
  const rect = container.getBoundingClientRect();
  if (rect.width <= 0) return 'read';
  const ratio = (e.clientX - rect.left) / rect.width;
  return ratio >= 0.56 ? 'dispatch' : 'read';
}

export interface ComposerDropZonesProps {
  visible: boolean;
  activeZone: ComposerSessionDropZone;
  dispatchDisabled?: boolean;
  compact?: boolean;
  onZoneHover?: (zone: ComposerSessionDropZone) => void;
  onDropZone?: (zone: ComposerSessionDropZone, e: ReactDragEvent<HTMLDivElement>) => void;
  onCancelDrop?: () => void;
}

export function ComposerDropZones({
  visible,
  activeZone,
  dispatchDisabled = false,
  compact = false,
  onZoneHover,
  onDropZone,
  onCancelDrop,
}: ComposerDropZonesProps): JSX.Element | null {
  const t = useT();
  if (!visible) return null;

  return (
    <div
      data-sessionlink-dropzones=""
      className={`pointer-events-auto absolute inset-0 z-20 flex items-stretch gap-2 rounded-xl bg-bg/90 p-2 backdrop-blur-sm transition-opacity duration-150 ${compact ? 'p-1.5 gap-1.5' : ''}`}
    >
      {/* 左/主落区：给当前对话读取 */}
      <div
        data-drop-zone="read"
        onDragEnter={(e) => {
          e.preventDefault();
          onZoneHover?.('read');
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
          onZoneHover?.('read');
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onDropZone?.('read', e);
        }}
        className={`flex min-w-0 flex-[1.35] flex-col items-center justify-center rounded-lg border-2 border-dashed px-3 py-2 text-center transition-colors ${
          activeZone === 'read'
            ? 'border-info bg-info/12 text-ink'
            : 'border-line bg-bg-panel/70 text-ink-soft hover:border-info/60'
        }`}
      >
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
          <SessionLinkModeIcon mode="read" size={14} />
          <span className="truncate">{t('sessionLinkDropReadTitle')}</span>
        </div>
        {!compact && (
          <p className="mt-0.5 line-clamp-2 text-[11px] leading-normal text-ink-faint">
            {t('sessionLinkDropReadHint')}
          </p>
        )}
      </div>

      {/* 右落区：直接派给目标执行 */}
      <div
        data-drop-zone="dispatch"
        aria-disabled={dispatchDisabled || undefined}
        onDragEnter={(e) => {
          e.preventDefault();
          if (!dispatchDisabled) onZoneHover?.('dispatch');
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = dispatchDisabled ? 'none' : 'link';
          if (!dispatchDisabled) onZoneHover?.('dispatch');
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (dispatchDisabled) {
            onCancelDrop?.();
            return;
          }
          onDropZone?.('dispatch', e);
        }}
        className={`flex min-w-0 flex-1 flex-col items-center justify-center rounded-lg border-2 border-dashed px-3 py-2 text-center transition-colors ${
          dispatchDisabled
            ? 'cursor-not-allowed border-line/60 bg-bg-panel/40 opacity-50'
            : activeZone === 'dispatch'
              ? 'border-accent bg-accent/14 text-ink'
              : 'border-line bg-bg-panel/70 text-ink-soft hover:border-accent/60'
        }`}
      >
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
          <SessionLinkModeIcon
            mode="dispatch"
            size={14}
            className={dispatchDisabled ? 'text-ink-faint' : 'text-accent'}
          />
          <span className="truncate">{t('sessionLinkDropDispatchTitle')}</span>
        </div>
        {!compact && (
          <p className="mt-0.5 line-clamp-2 text-[11px] leading-normal text-ink-faint">
            {dispatchDisabled ? t('sessionLinkDropDispatchArchivedHint') : t('sessionLinkDropDispatchHint')}
          </p>
        )}
      </div>
    </div>
  );
}
