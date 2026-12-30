/**
 * AuditLanes — 桌面端多角色独立审计（2~3 路）并列实时泳道（对齐 DualLanes）。
 *
 * 契约：
 *  - 仅在 `auditing` 且活跃审计槽位数 > 1 时使用；单路审计仍沿用 `AuditCard`；
 *  - 泳道头部动作顺序（契约 687 / 664）：`💬 → 故障移除纯图标(3s 武装) → SlidersHorizontal → ■/↻ → ⤢`；
 *  - 方案 A 移除约束：仅对「当前轮次无有效裁决的故障槽位」且在场槽位数 > 1 开放移除，有效 FAIL 严禁移除；
 *  - 修复后复审（`repairRound > 0`）若存在上一份未通过报告，顶部附一行精简横条用于回看上轮报告或 3s 武装人工放行（契约 825）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Trash2 } from 'lucide-react';

import {
  activeAuditorRoles,
  resolveAuditRoleLabels,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import { resolveRaceSurfaceActions, type RaceViewModel } from '@shared/raceViewModel';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useRaceAuditOverrideController } from '@shared-ui/hooks/useRaceAuditOverrideController';
import type { EngineId } from '@shared/types';
import { raceRoleShortKey, useT, type MsgKey, type TParams } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { useEngineModelLabel } from '../../hooks/useEngineCatalogs';
import { useRaceStore } from '../../store/raceStore';
import { ENGINE_LABELS } from '../EngineIcon';
import { IconButton } from '../IconButton';
import ArtifactZoom from './ArtifactZoom';
import { LaneZoom } from './LaneZoom';
import RaceLane from './RaceLane';

function faultMessageKey(kind: string | undefined): MsgKey {
  switch (kind) {
    case 'stopped':
      return 'raceAuditSlotFaultStopped';
    case 'stalled':
      return 'raceAuditSlotFaultStalled';
    case 'no-verdict':
      return 'raceAuditSlotFaultNoVerdict';
    default:
      return 'raceAuditSlotFaultFailed';
  }
}

function auditorSubtitle(
  t: (key: MsgKey, params?: TParams) => string,
  race: RaceViewModel,
  role: AuditorRole,
  modelLabel: (engine: EngineId | undefined, modelId: string | undefined, projectedLabel?: string) => string,
): string {
  const cfg = race.roles[role];
  if (!cfg) return '';
  const model = modelLabel(cfg.engine, cfg.modelId, race.roleViews[role]?.displayModelLabel) || t('raceDefaultModel');
  return `${ENGINE_LABELS[cfg.engine]} · ${model}${cfg.effort ? ` · ${cfg.effort}` : ''}`;
}

function FaultRemoveIconButton({
  confirmMode,
  resetKey,
  onConfirm,
}: {
  confirmMode?: import('@shared/raceSpec').RaceConfirmMode;
  resetKey: string;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const { armed, trigger } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode,
    resetKey,
    onConfirm,
  });
  return (
    <IconButton
      bare
      label={armed ? t('raceAuditEliminateArmedTitle') : t('raceAuditEliminateTitle')}
      onClick={(e) => {
        e.stopPropagation();
        trigger();
      }}
      data-audit-eliminate-btn=""
      className={`flex items-center justify-center rounded-md border p-1 transition ${
        armed
          ? 'border-err bg-err/10 text-err'
          : 'border-transparent text-ink-faint hover:bg-bg-hover hover:text-err'
      }`}
    >
      <Trash2 size={12} />
    </IconButton>
  );
}

function AuditSlotLaneItem({
  race,
  role,
  label,
  subtitle,
  showEliminate,
  eliminateConfirmMode,
}: {
  race: RaceViewModel;
  role: AuditorRole;
  label: string;
  subtitle: string;
  showEliminate: boolean;
  eliminateConfirmMode?: import('@shared/raceSpec').RaceConfirmMode;
}): JSX.Element {
  const t = useT();
  const retryAuditor = useRaceStore((s) => s.retryAuditor);
  const eliminateAuditor = useRaceStore((s) => s.eliminateAuditor);
  const stopRole = useRaceStore((s) => s.stopRole);
  const stopping = useRaceStore((s) => Boolean(s.stoppingRoles[`${race.id}:${role}`]));
  const openTune = useRaceStore((s) => s.openTune);
  const [steeringOpen, setSteeringOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const actions = surface.laneHeader[role];
  const rv = race.roleViews[role];
  const sessionId = race.sessions[role];
  const fault = race.auditSlotFaults?.[role];
  const settled = Boolean(rv?.auditSubResult && !rv.auditSubResult.fault);
  const finished = settled;

  const sendSteering = useCallback(
    (text: string, attachments?: string[], opts?: import('@shared/race').RaceSendSteeringOptions) =>
      window.cyberslots.raceSendSteering(race.id, sessionId!, text, attachments, opts),
    [race.id, sessionId],
  );
  const cancelSteering = useCallback(
    (steerId: string) => window.cyberslots.raceCancelSteering(race.id, role, steerId),
    [race.id, role],
  );
  const dismissSteering = useCallback(
    (steerId: string) => window.cyberslots.raceDismissSteering(race.id, role, steerId),
    [race.id, role],
  );

  const headerExtra =
    showEliminate && !settled ? (
      <FaultRemoveIconButton
        confirmMode={eliminateConfirmMode}
        resetKey={`${race.id}:${role}:${fault?.at ?? 0}`}
        onConfirm={() => void eliminateAuditor(role)}
      />
    ) : undefined;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5" data-audit-lane={role}>
      <RaceLane
        title={label}
        badge={t(raceRoleShortKey(role))}
        subtitle={subtitle}
        sessionId={sessionId}
        tone={role === 'auditor' ? 'a' : role === 'auditor2' ? 'b' : 'c'}
        running={!settled && !fault}
        finished={finished}
        finishedLabel={t('raceRoleAuditSettled')}
        fill
        headerExtra={headerExtra}
        stopBusy={stopping}
        onStop={actions?.showStop && sessionId && !settled && !fault ? () => void stopRole(role) : undefined}
        stopTitle={t('raceStopAuditorTitle')}
        onRetry={actions?.showRetry && !settled ? () => void retryAuditor(role) : undefined}
        retryTitle={t('raceAuditSlotRetryTitle')}
        onTune={actions?.showTune ? () => openTune(role) : undefined}
        onZoom={sessionId ? () => setZoomed(true) : undefined}
        sendSteering={actions?.showSteer && !settled && sessionId ? sendSteering : undefined}
        steeringOpen={steeringOpen}
        onSteeringOpenChange={setSteeringOpen}
        steerNative={rv?.steerNative}
        pendingSteers={rv?.pendingSteers}
        onCancelSteering={cancelSteering}
        onDismissSteering={dismissSteering}
      />
      {fault && !settled && (
        <div
          data-audit-slot-fault={role}
          className="flex shrink-0 items-center justify-between gap-2 rounded-xl bg-warn/10 px-3 py-1.5 text-[11.5px] text-warn"
        >
          <span className="min-w-0 truncate">{fault.message || t(faultMessageKey(fault.kind))}</span>
          <button
            type="button"
            onClick={() => void retryAuditor(role)}
            className="shrink-0 font-semibold underline-offset-2 hover:underline"
          >
            {t('raceRetry')}
          </button>
        </div>
      )}
      {settled && !fault && (
        <div className="shrink-0 px-1 text-[11px] text-ink-faint">{t('raceAuditSettledWait')}</div>
      )}
      <LaneZoom
        open={zoomed}
        title={label}
        badge={t(raceRoleShortKey(role))}
        subtitle={subtitle}
        sessionId={sessionId}
        tone={role === 'auditor' ? 'a' : role === 'auditor2' ? 'b' : 'c'}
        running={!settled && !fault}
        finished={finished}
        finishedLabel={t('raceRoleAuditSettled')}
        onClose={() => setZoomed(false)}
      />
    </div>
  );
}

export default function AuditLanes({ race }: { race: RaceViewModel }): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const presets = useChatStore((s) => s.settings?.race?.auditRolePresets);
  const modelLabel = useEngineModelLabel();
  const overrideAudit = useRaceStore((s) => s.overrideAudit);
  const clearOverrideRejectNotice = useRaceStore((s) => s.clearOverrideRejectNotice);
  const [priorOpen, setPriorOpen] = useState(false);

  const auditors = useMemo(() => activeAuditorRoles(race), [race]);
  const labels = useMemo(
    () => resolveAuditRoleLabels(auditors, race.auditRoleBindings, lang, presets),
    [auditors, race.auditRoleBindings, lang, presets],
  );
  const surface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
  const priorAudit = race.repairRound > 0 && race.audit && !race.audit.passed && !race.delivered ? race.audit : undefined;
  const overrideCtrl = useRaceAuditOverrideController({
    raceId: race.id,
    stage: race.stage,
    audit: priorAudit,
    delivered: race.delivered,
    review: false,
    interrupted: race.interrupted,
    canOverrideAudit: surface.stageBody.canOverrideAudit,
    overrideBlockedReason: surface.stageBody.overrideBlockedReason,
    overrideConfirmMode: surface.stageBody.overrideConfirmMode,
    resetKeyExtra: race.repairRound,
    onConfirm: async () => {
      const targetRaceId = race.id;
      const ok = await overrideAudit();
      if (!ok) {
        const latest = useRaceStore.getState().races[targetRaceId];
        if (latest && resolveRaceSurfaceActions(latest, { platform: 'desktop' }).stageBody.overrideBlockedReason) {
          clearOverrideRejectNotice(targetRaceId);
          return 'blocked';
        }
        return 'error';
      }
      return 'ok';
    },
  });

  const lastCountRef = useRef(auditors.length);
  useEffect(() => {
    lastCountRef.current = auditors.length;
  }, [auditors.length]);

  const priorTabs = useMemo(() => {
    if (!priorAudit) return undefined;
    const subs = race.bodies?.auditSubAudits;
    if (!subs?.length) return undefined;
    return [
      {
        id: 'summary',
        label: t('raceAuditTabSummary'),
        text: race.bodies?.auditBody || priorAudit.issues.map((i) => `- ${i}`).join('\n\n') || t('raceAuditNoBody'),
      },
      ...subs.map((sub) => ({
        id: sub.role,
        label: sub.label || labels[sub.role],
        tone: (sub.fault ? 'fault' : sub.passed ? 'pass' : 'fail') as 'pass' | 'fail' | 'fault',
        text: sub.body || sub.fault?.message || sub.issues.map((i) => `- ${i}`).join('\n\n') || t('raceAuditNoBody'),
      })),
    ];
  }, [labels, priorAudit, race.bodies?.auditBody, race.bodies?.auditSubAudits, t]);

  return (
    <div
      className={`mx-auto flex min-h-0 w-full flex-1 flex-col gap-2.5 ${
        auditors.length > 2 ? 'max-w-[1720px]' : 'max-w-[1320px]'
      }`}
    >
      {priorAudit && (
        <div
          data-audit-reaudit-bar=""
          className="flex shrink-0 items-center justify-between gap-3 rounded-xl border border-line bg-bg-panel/70 px-3 py-1.5 text-[12px]"
        >
          <span className="min-w-0 truncate text-ink-soft">
            {t('raceAuditReauditBanner', { n: race.repairRound })}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setPriorOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <FileText size={12} />
              <span>{t('raceAuditViewPriorReport')}</span>
            </button>
            <button
              type="button"
              disabled={!surface.stageBody.canOverrideAudit}
              onClick={() => overrideCtrl.triggerOverride()}
              className={`rounded-lg px-2.5 py-1 text-[11.5px] font-semibold transition disabled:opacity-40 ${
                overrideCtrl.armed
                  ? 'border border-err bg-err/10 text-err'
                  : 'bg-accent text-white hover:opacity-90'
              }`}
            >
              {overrideCtrl.armed ? t('raceOverrideAuditArmed') : t('raceOverrideAudit')}
            </button>
          </div>
        </div>
      )}

      <div className={`flex min-h-0 min-w-0 flex-1 ${auditors.length > 2 ? 'gap-5' : 'gap-6'}`}>
        {auditors.map((role) => {
          const rv = race.roleViews[role];
          const canEliminate = Boolean(
            auditors.length > 1 && surface.laneHeader[role]?.showEliminate && !rv?.auditSubResult,
          );
          return (
            <AuditSlotLaneItem
              key={role}
              race={race}
              role={role}
              label={labels[role]}
              subtitle={auditorSubtitle(t, race, role, modelLabel)}
              showEliminate={canEliminate}
              eliminateConfirmMode={surface.stageBody.eliminateAuditorConfirmMode}
            />
          );
        })}
      </div>

      {priorOpen && priorAudit && (
        <ArtifactZoom
          title={t('raceAuditViewPriorReport')}
          text={race.bodies?.auditBody || priorAudit.issues.map((i) => `- ${i}`).join('\n\n')}
          tabs={priorTabs}
          onClose={() => setPriorOpen(false)}
        />
      )}
    </div>
  );
}
