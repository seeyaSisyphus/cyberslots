/**
 * SessionLinkLoopRail — 输入框上方「跨对话链路与保护」行条（TopRails 槽位 `sessionLink`）。
 *
 * 只在本对话有「等待回传的派发」或「未解除的防环路阻断」时出现；主行几何全部由
 * `../railRow` 的具名插槽承载，展开区用 `CollapsibleGroup` 做 0fr↔1fr 过渡。
 */

import { useMemo } from 'react';
import { Link2, ShieldAlert, X } from 'lucide-react';

import type { SessionLinkLoopAlert, SessionLinkRecordView } from '@shared/sessionLink';
import { ENGINE_LABELS } from '@shared/types';
import { useRailExpanded } from '../../hooks/useRailExpanded';
import { useT } from '../../i18n';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { showToast } from '../../store/toastStore';
import { CollapsibleGroup } from '../CollapsibleGroup';
import { RailHeaderRow, RailLeadIcon, RailMetrics, RailRow } from '../railRow';
import { Tip } from '../Tip';

/** 本对话仍在等待回传的派发记录（pending / running 且开了 Auto-Return）。 */
function pendingReturnsOf(records: readonly SessionLinkRecordView[], sessionId: string): SessionLinkRecordView[] {
  return records.filter(
    (r) =>
      r.sourceSessionId === sessionId &&
      r.awaitReturn &&
      (r.status === 'pending' || r.status === 'running'),
  );
}

/** 本对话尚未解除的防环路阻断提示。 */
function activeAlertsOf(alerts: readonly SessionLinkLoopAlert[], sessionId: string): SessionLinkLoopAlert[] {
  return alerts.filter((a) => a.sessionId === sessionId && !a.resolved);
}

/** 行条可见性（由 TopRails 调用，参与容器空壳守卫）：有待回传派发或未解除阻断。 */
export function useSessionLinkLoopRailVisible(sessionId: string): boolean {
  const records = useSessionLinkStore((s) => s.records);
  const alerts = useSessionLinkStore((s) => s.alerts);
  return useMemo(
    () =>
      pendingReturnsOf(records, sessionId).length > 0 || activeAlertsOf(alerts, sessionId).length > 0,
    [records, alerts, sessionId],
  );
}

export function SessionLinkLoopRail({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const records = useSessionLinkStore((s) => s.records);
  const alerts = useSessionLinkStore((s) => s.alerts);
  const { open, toggle } = useRailExpanded({ sessionId, railId: 'sessionLink' });

  const pendingReturns = useMemo(() => pendingReturnsOf(records, sessionId), [records, sessionId]);
  const activeAlerts = useMemo(() => activeAlertsOf(alerts, sessionId), [alerts, sessionId]);

  if (pendingReturns.length === 0 && activeAlerts.length === 0) return null;

  const hasAlerts = activeAlerts.length > 0;

  return (
    <div className="border-b border-line bg-bg-panel/60">
      <RailHeaderRow
        icon={hasAlerts ? <ShieldAlert size={14} /> : <Link2 size={14} />}
        iconTone={hasAlerts ? 'text-warn' : 'text-info'}
        title={
          hasAlerts
            ? t('sessionLinkRailAlertCount', { n: activeAlerts.length })
            : t('sessionLinkRailRunningCount', { n: pendingReturns.length })
        }
        onClick={toggle}
        expanded={open}
        dismiss={
          hasAlerts
            ? {
                label: t('sessionLinkRailClearAlerts'),
                onClick: () => {
                  void useSessionLinkStore
                    .getState()
                    .dismissAlerts(sessionId)
                    .then((ok) => {
                      if (!ok) showToast({ message: t('sessionLinkActionFailedToast'), kind: 'warn' });
                    });
                },
              }
            : undefined
        }
      />

      <CollapsibleGroup expanded={open}>
        <div className="pb-2">
          <ul className="space-y-0.5">
            {pendingReturns.map((r) => (
              <RailRow key={r.linkId} as="li">
                <RailLeadIcon>
                  <span className="h-1 w-1 rounded-full bg-ink-faint/50" />
                </RailLeadIcon>
                <span className="min-w-0 flex-1 truncate text-[12px] leading-[18px] text-ink">
                  {r.targetTitle}
                </span>
                {r.targetEngine && <RailMetrics>{ENGINE_LABELS[r.targetEngine]}</RailMetrics>}
                <Tip content={t('sessionLinkRailCancelPending')}>
                  <button
                    type="button"
                    aria-label={t('sessionLinkRailCancelPending')}
                    onClick={() => {
                      void useSessionLinkStore
                        .getState()
                        .cancelLink(r.linkId)
                        .then((ok) => {
                          if (!ok) showToast({ message: t('sessionLinkActionFailedToast'), kind: 'warn' });
                        });
                    }}
                    className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                  >
                    <X size={11} />
                  </button>
                </Tip>
              </RailRow>
            ))}
            {activeAlerts.map((a) => (
              <RailRow key={a.id} as="li">
                <RailLeadIcon>
                  <span className="h-1 w-1 rounded-full bg-warn" />
                </RailLeadIcon>
                <span className="min-w-0 flex-1 text-[12px] leading-[18px] text-ink">{a.message}</span>
              </RailRow>
            ))}
          </ul>
        </div>
      </CollapsibleGroup>
    </div>
  );
}

export default SessionLinkLoopRail;
