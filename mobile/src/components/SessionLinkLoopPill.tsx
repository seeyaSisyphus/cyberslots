/**
 * SessionLinkLoopPill — 移动端 TopRails 的 SessionLink 自动回传 / 防环路状态行条。
 *
 * 严格遵循 `RailRow.tsx` 几何与 `rails.conformance` 纯净度红线：
 * `RailShell` 单向顶线 + `RailHeaderRow` + `RAIL_PRESS`（无 `active:bg-*`/`hover:bg-*`）。
 */

import { Link2, ShieldAlert, X } from 'lucide-react';

import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';
import { useRailExpanded } from '../hooks/useRailExpanded';
import { useMobileSessionLinkStore } from '../store/sessionLinkStore';
import { RAIL_PRESS, RailHeaderRow, RailRow, RailShell } from './RailRow';

export function useMobileSessionLinkLoopVisible(sessionId: string): boolean {
  const pendingCount = useMobileSessionLinkStore(
    (s) =>
      s.records.filter(
        (r) => r.sourceSessionId === sessionId && r.awaitReturn && (r.status === 'pending' || r.status === 'running'),
      ).length,
  );
  const alertCount = useMobileSessionLinkStore(
    (s) => s.alerts.filter((a) => a.sessionId === sessionId && !a.resolved).length,
  );
  return pendingCount > 0 || alertCount > 0;
}

export function SessionLinkLoopPill({
  sessionId,
  separator = false,
}: {
  sessionId: string;
  separator?: boolean;
}): JSX.Element | null {
  const t = useT();
  // 展开态是用户交互偏好（默认收起），按 session 持久化。
  const { open: expanded, toggle } = useRailExpanded({ sessionId, railId: 'sessionLink' });

  const records = useMobileSessionLinkStore((s) => s.records);
  const alerts = useMobileSessionLinkStore((s) => s.alerts);

  const pendingReturns = records.filter(
    (r) => r.sourceSessionId === sessionId && r.awaitReturn && (r.status === 'pending' || r.status === 'running'),
  );
  const activeAlerts = alerts.filter((a) => a.sessionId === sessionId && !a.resolved);

  if (pendingReturns.length === 0 && activeAlerts.length === 0) return null;

  const hasAlerts = activeAlerts.length > 0;
  const title = hasAlerts
    ? t('sessionLinkRailAlertCount', { n: activeAlerts.length })
    : t('sessionLinkRailRunningCount', { n: pendingReturns.length });

  return (
    <RailShell separator={separator}>
      <RailHeaderRow
        icon={
          hasAlerts ? (
            <ShieldAlert size={14} className="shrink-0 text-warn" />
          ) : (
            <Link2 size={14} className="shrink-0 text-info" />
          )
        }
        title={title}
        expanded={expanded}
        onClick={() => {
          haptics.impact('light');
          toggle();
        }}
        actions={
          hasAlerts ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                haptics.impact('light');
                void useMobileSessionLinkStore
                  .getState()
                  .dismissAlerts(sessionId)
                  .then((ok) => {
                    if (!ok) useRemoteStore.getState().showToast(t('sessionLinkActionFailedToast'));
                  });
              }}
              aria-label={t('sessionLinkRailClearAlerts')}
              className={`rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-soft ${RAIL_PRESS}`}
            >
              {t('sessionLinkRailClearAlerts')}
            </button>
          ) : undefined
        }
      />

      {expanded && (
        <div className="pb-1.5">
          {pendingReturns.map((rec) => (
            <RailRow key={rec.linkId} className="justify-between">
              <span className="min-w-0 flex-1 truncate pl-6 text-ink-soft">
                {rec.targetTitle}
              </span>
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  void useMobileSessionLinkStore
                    .getState()
                    .cancelLink(rec.linkId)
                    .then((ok) => {
                      if (!ok) useRemoteStore.getState().showToast(t('sessionLinkActionFailedToast'));
                    });
                }}
                aria-label={t('sessionLinkRailCancelPending')}
                className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-warn ${RAIL_PRESS}`}
              >
                <X size={11} />
                <span>{t('sessionLinkRailCancelPending')}</span>
              </button>
            </RailRow>
          ))}
          {activeAlerts.map((alert) => (
            <RailRow key={alert.id}>
              <span className="min-w-0 flex-1 pl-6 break-words text-warn">{alert.message}</span>
            </RailRow>
          ))}
        </div>
      )}
    </RailShell>
  );
}
