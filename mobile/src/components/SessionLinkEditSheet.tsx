/**
 * SessionLinkEditSheet — 移动端跨对话胶囊详情编辑弹窗（useBackIntercept 支持返回键关闭）。
 *
 * 按移动端规范：居中模态/抽屉不使用小横条抓手或下拉拖拽关闭手势，零 `<select>` 与 `title=`。
 */

import { useEffect, useState } from 'react';
import { ArrowUpRight, Trash2, X } from 'lucide-react';

import type {
  SessionLinkDraftItem,
  SessionLinkOutlineResponse,
  SessionLinkReadScope,
  SessionLinkTurnOutlineItem,
} from '@shared/sessionLink';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { client } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { Segmented } from './Segmented';
import { Toggle } from './SettingRow';

export interface SessionLinkEditSheetProps {
  hostSessionId: string;
  item: SessionLinkDraftItem | null;
  onClose: () => void;
  onUpdate: (linkId: string, patch: Partial<SessionLinkDraftItem>) => void;
  onRemove: (linkId: string) => void;
  onNavigateTarget?: (targetSessionId: string) => void;
}

export function SessionLinkEditSheet({
  hostSessionId,
  item,
  onClose,
  onUpdate,
  onRemove,
  onNavigateTarget,
}: SessionLinkEditSheetProps): JSX.Element | null {
  const t = useT();
  const [outline, setOutline] = useState<SessionLinkOutlineResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);

  const open = item !== null;
  useBackIntercept(open, onClose, { modal: 'session-link-edit' });

  const targetSessionId = item?.targetSessionId;
  const mode = item?.mode;
  const readScope = item?.readScope;

  useEffect(() => {
    if (!open || mode !== 'read' || readScope !== 'turns' || !targetSessionId) return;
    let active = true;
    setOutline(null);
    setOutlineError(null);
    setLoading(true);
    void client
      .call<SessionLinkOutlineResponse>('sessionLink.outline', { hostSessionId, targetSessionId }, 15_000)
      .then((res) => {
        if (active) setOutline(res);
      })
      .catch((err: unknown) => {
        if (active) setOutlineError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, mode, readScope, hostSessionId, targetSessionId]);

  if (!item) return null;

  const targetTitle = item.targetTitle || item.targetSessionId;
  const scopeOptions: Array<{ id: SessionLinkReadScope; label: string }> = [
    { id: 'last_turn', label: t('sessionLinkScopeLastTurn') },
    { id: 'recent_3', label: t('sessionLinkScopeRecent3') },
    { id: 'recent_6', label: t('sessionLinkScopeRecent6') },
    { id: 'full_summary', label: t('sessionLinkScopeFullSummary') },
    { id: 'turns', label: t('sessionLinkScopeTurns') },
  ];

  const toggleTurn = (turn: SessionLinkTurnOutlineItem): void => {
    const selected = new Set(item.turnIds ?? []);
    if (selected.has(turn.id)) selected.delete(turn.id);
    else selected.add(turn.id);
    const ordered = (outline?.turns ?? []).filter((entry) => selected.has(entry.id));
    onUpdate(item.id, {
      readScope: 'turns',
      turnIds: ordered.map((e) => e.id),
      turnIndices: ordered.map((e) => e.turnIndex),
    });
  };

  return (
    <div
      data-sessionlink-edit-sheet=""
      role="dialog"
      aria-modal="true"
      aria-label={targetTitle}
      className="fixed inset-0 z-50 flex items-center justify-center px-4 overlay-in"
      style={{ background: 'rgba(0, 0, 0, 0.45)', backdropFilter: 'blur(3px)' }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[80dvh] overflow-y-auto overscroll-contain rounded-2xl border border-line bg-bg-panel p-4 shadow-2xl modal-in"
      >
        <div className="flex items-start gap-2">
          {item.targetEngine && (
            <span className="mt-0.5 shrink-0 text-ink-soft">
              <EngineIcon engine={item.targetEngine} size={15} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] font-semibold text-ink">{targetTitle}</div>
            {(item.crossWorkspace || item.archived) && (
              <div className="mt-1 flex flex-wrap gap-1">
                {item.crossWorkspace && (
                  <span className="rounded bg-info/10 px-1.5 py-0.5 text-[10px] text-info">
                    {t('sessionLinkCrossWorkspaceBadge')}
                  </span>
                )}
                {item.archived && (
                  <span className="rounded bg-bg-hover px-1.5 py-0.5 text-[10px] text-ink-faint">
                    {t('sessionLinkArchivedBadge')}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {onNavigateTarget && (
              <button
                type="button"
                aria-label={t('sessionLinkOpenTarget')}
                onClick={() => {
                  onNavigateTarget(item.targetSessionId);
                  onClose();
                }}
                className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink"
              >
                <ArrowUpRight size={15} />
              </button>
            )}
            <button
              type="button"
              aria-label={t('sessionLinkRemoveChip')}
              onClick={() => {
                onRemove(item.id);
                onClose();
              }}
              className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-err"
            >
              <Trash2 size={15} />
            </button>
            <button
              type="button"
              aria-label={t('close')}
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint active:bg-bg-hover active:text-ink"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="mt-3">
          <Segmented
            value={item.mode}
            options={[
              { id: 'read', label: t('sessionLinkModeReadLabel') },
              {
                id: 'dispatch',
                label: item.archived
                  ? `${t('sessionLinkModeDispatch')} (${t('sessionLinkArchivedBadge')})`
                  : t('sessionLinkModeDispatchLabel'),
              },
            ]}
            onChange={(nextMode) => {
              if (nextMode !== 'read' && nextMode !== 'dispatch') return;
              if (nextMode === 'dispatch' && item.archived) return;
              if (nextMode !== item.mode) onUpdate(item.id, { mode: nextMode });
            }}
          />
        </div>

        {item.archived && (
          <div className="mt-1.5 text-[11px] text-ink-faint">
            {t('sessionLinkDropDispatchArchivedHint')}
          </div>
        )}

        {item.mode === 'read' ? (
          <div className="mt-3">
            <div className="flex flex-wrap gap-1.5">
              {scopeOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={item.readScope === opt.id}
                  onClick={() => onUpdate(item.id, { readScope: opt.id })}
                  className={`rounded-xl px-2.5 py-1.5 text-[12px] transition active:opacity-70 ${
                    item.readScope === opt.id
                      ? 'bg-accent/15 font-medium text-accent'
                      : 'border border-line bg-bg text-ink-soft'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {item.readScope === 'turns' && (
              <div className="mt-3 border-t border-line/60 pt-2.5">
                <div className="mb-1.5 text-[11px] text-ink-faint">{t('sessionLinkSelectTurns')}</div>
                {loading ? (
                  <div className="flex items-center gap-2 py-3 text-[12px] text-ink-faint">
                    <BrandSpinner size={12} />
                    <span>{t('sessionLinkTurnsLoading')}</span>
                  </div>
                ) : outlineError ? (
                  <div className="py-2 text-[12px] text-err">{outlineError}</div>
                ) : !outline || outline.turns.length === 0 ? (
                  <div className="py-2 text-[12px] text-ink-faint">{t('sessionLinkTurnsEmpty')}</div>
                ) : (
                  <div className="max-h-48 space-y-1 overflow-y-auto overscroll-contain">
                    {outline.turns.map((turn) => (
                      <label
                        key={turn.id}
                        className="flex items-center gap-2.5 rounded-xl bg-bg px-2.5 py-2 text-[12px] text-ink-soft"
                      >
                        <input
                          type="checkbox"
                          checked={item.turnIds?.includes(turn.id) ?? false}
                          onChange={() => toggleTurn(turn)}
                          className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          #{turn.turnIndex + 1} · {turn.question || turn.heading || '...'}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-bg p-3">
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium text-ink">{t('sessionLinkAwaitReturnToggle')}</div>
              <div className="mt-0.5 text-[11px] leading-snug text-ink-faint">{t('sessionLinkAwaitReturnHint')}</div>
            </div>
            <Toggle
              checked={Boolean(item.awaitReturn)}
              ariaLabel={t('sessionLinkAwaitReturnToggle')}
              onChange={(checked) => onUpdate(item.id, { awaitReturn: checked })}
            />
          </div>
        )}
      </div>
    </div>
  );
}
