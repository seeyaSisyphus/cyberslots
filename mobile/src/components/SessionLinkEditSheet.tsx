/**
 * SessionLinkEditSheet — 移动端跨对话胶囊详情编辑弹窗（useBackIntercept 支持返回键关闭）。
 *
 * 按移动端规范：居中模态/抽屉不使用小横条抓手或下拉拖拽关闭手势，零 `<select>` 与 `title=`。
 */

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Trash2, X } from 'lucide-react';

import {
  SESSION_LINK_PROTOCOL_VERSION,
  type SessionLinkDraftItem,
  type SessionLinkOutlineResponse,
  type SessionLinkReadScope,
  type SessionLinkTurnOutlineItem,
} from '@shared/sessionLink';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { client, useRemoteStore } from '../store/remoteStore';
import { useMobileSessionLinkStore } from '../store/sessionLinkStore';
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
  const liveArchived = useRemoteStore((s) => {
    if (!targetSessionId) return undefined;
    const live = s.sessions.find((m) => m.id === targetSessionId);
    if (live) return Boolean(live.archivedAt);
    if (Array.isArray(s.archivedSessions) && s.archivedSessions.some((m) => m.id === targetSessionId)) {
      return true;
    }
    return undefined;
  });
  const effectiveArchived = liveArchived !== undefined ? liveArchived : Boolean(item?.archived);
  const mode = item?.mode;
  const readScope = item?.readScope;
  const includeSourceContext = Boolean(item?.includeSourceContext);
  const protoVersion = useRemoteStore((s) => s.settings?.sessionLinkProtocolVersion);
  const storeProtoVersion = useMobileSessionLinkStore((s) => s.protocolVersion);
  const storeHostSupported = useMobileSessionLinkStore((s) => s.hostSupported);
  const sourceContextSupported =
    typeof protoVersion === 'number'
      ? protoVersion >= SESSION_LINK_PROTOCOL_VERSION
      : storeHostSupported
        ? storeProtoVersion >= SESSION_LINK_PROTOCOL_VERSION
        : true;
  const isReadTurnsMode = mode === 'read' && readScope === 'turns';
  const isSourceTurnsMode =
    mode === 'dispatch' && includeSourceContext && sourceContextSupported && readScope === 'turns';

  useEffect(() => {
    if (!open || (!isReadTurnsMode && !isSourceTurnsMode)) return;
    if (isReadTurnsMode && !targetSessionId) return;
    let active = true;
    setOutline(null);
    setOutlineError(null);
    setLoading(true);
    const call = isSourceTurnsMode
      ? client.call<SessionLinkOutlineResponse>('sessionLink.sourceOutline', { hostSessionId }, 15_000)
      : client.call<SessionLinkOutlineResponse>(
          'sessionLink.outline',
          { hostSessionId, targetSessionId },
          15_000,
        );
    void call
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
  }, [open, isReadTurnsMode, isSourceTurnsMode, hostSessionId, targetSessionId]);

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
    haptics.impact('light');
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

  const renderScopePicker = (emptyHintText: string): JSX.Element => (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {scopeOptions.map((opt) => (
          <button
            key={opt.id}
            type="button"
            aria-pressed={item.readScope === opt.id}
            onClick={() => {
              haptics.impact('light');
              onUpdate(item.id, { readScope: opt.id });
            }}
            className={`rounded-xl px-2.5 py-1.5 text-[12px] transition active:opacity-70 ${
              item.readScope === opt.id
                ? 'bg-accent/15 font-medium text-accent'
                : 'bg-bg/70 text-ink-soft'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>
      {item.readScope === 'turns' && (
        <div className="mt-3 pt-2">
          <div className="mb-1.5 text-[11px] text-ink-faint">{t('sessionLinkSelectTurns')}</div>
          {loading ? (
            <div className="flex items-center gap-2 py-3 text-[12px] text-ink-faint">
              <BrandSpinner size={12} />
              <span>{t('sessionLinkTurnsLoading')}</span>
            </div>
          ) : outlineError ? (
            <div className="py-2 text-[12px] text-err">{outlineError}</div>
          ) : !outline || outline.turns.length === 0 ? (
            <div className="py-2 text-[12px] text-ink-faint">{emptyHintText}</div>
          ) : (
            <div className="max-h-48 overflow-y-auto overscroll-contain rounded-2xl bg-bg/75 divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)]">
              {outline.turns.map((turn) => (
                <label
                  key={turn.id}
                  className="flex items-center gap-2.5 px-3 py-2 text-[12px] text-ink-soft active:bg-bg-hover/60"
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
  );

  const sheetNode = (
    <div
      data-sessionlink-edit-sheet=""
      role="dialog"
      aria-modal="true"
      aria-label={targetTitle}
      className="fixed inset-0 z-50 flex items-center justify-center px-4 overlay-in"
      style={{ background: 'rgba(0, 0, 0, 0.45)', backdropFilter: 'blur(3px)' }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[80dvh] overflow-y-auto overscroll-contain rounded-2xl bg-bg-panel p-4 shadow-2xl modal-in"
      >
        <div className="flex items-start gap-2">
          {item.targetEngine && (
            <span className="mt-0.5 shrink-0 text-ink-soft">
              <EngineIcon engine={item.targetEngine} size={15} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] font-semibold text-ink">{targetTitle}</div>
            {(item.crossWorkspace || effectiveArchived) && (
              <div className="mt-1 flex flex-wrap gap-1">
                {item.crossWorkspace && (
                  <span className="rounded bg-info/10 px-1.5 py-0.5 text-[10px] text-info">
                    {t('sessionLinkCrossWorkspaceBadge')}
                  </span>
                )}
                {effectiveArchived && (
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
                  haptics.impact('light');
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
                haptics.impact('light');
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
              onClick={() => {
                haptics.impact('light');
                onClose();
              }}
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
                label: effectiveArchived
                  ? `${t('sessionLinkModeDispatch')} (${t('sessionLinkArchivedBadge')})`
                  : t('sessionLinkModeDispatchLabel'),
              },
            ]}
            onChange={(nextMode) => {
              if (nextMode !== 'read' && nextMode !== 'dispatch') return;
              if (nextMode === 'dispatch' && effectiveArchived) return;
              if (nextMode !== item.mode) onUpdate(item.id, { mode: nextMode, archived: effectiveArchived });
            }}
          />
        </div>

        {effectiveArchived && (
          <div className="mt-1.5 text-[11px] text-ink-faint">
            {t('sessionLinkDropDispatchArchivedHint')}
          </div>
        )}

        {item.mode === 'read' ? (
          <div className="mt-3">{renderScopePicker(t('sessionLinkTurnsEmpty'))}</div>
        ) : (
          <div className="mt-3 space-y-2.5">
            <div className="flex items-center justify-between gap-3 rounded-xl bg-bg/75 p-3">
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium text-ink">{t('sessionLinkAwaitReturnToggle')}</div>
                <div className="mt-0.5 text-[11px] leading-snug text-ink-faint">{t('sessionLinkAwaitReturnHint')}</div>
              </div>
              <Toggle
                checked={Boolean(item.awaitReturn)}
                ariaLabel={t('sessionLinkAwaitReturnToggle')}
                onChange={(checked) => {
                  haptics.impact('light');
                  onUpdate(item.id, { awaitReturn: checked });
                }}
              />
            </div>

            {sourceContextSupported ? (
              <div className="rounded-xl bg-bg/75 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-ink">{t('sessionLinkIncludeSourceToggle')}</div>
                    <div className="mt-0.5 text-[11px] leading-snug text-ink-faint">{t('sessionLinkIncludeSourceHint')}</div>
                  </div>
                  <Toggle
                    checked={Boolean(item.includeSourceContext)}
                    ariaLabel={t('sessionLinkIncludeSourceToggle')}
                    onChange={(checked) => {
                      haptics.impact('light');
                      onUpdate(item.id, { includeSourceContext: checked });
                    }}
                  />
                </div>
                {item.includeSourceContext ? (
                  <div className="mt-3 pt-2" style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}>
                    {renderScopePicker(t('sessionLinkIncludeSourceEmptyHint'))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="rounded-xl bg-bg/75 p-3 text-[11.5px] text-ink-faint">
                {t('sessionLinkIncludeSourceUpgradeHint')}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(sheetNode, document.body) : sheetNode;
}
