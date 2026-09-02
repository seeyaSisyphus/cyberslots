/**
 * RacePage — 手机端赛马页（P0 只读 + 中止/继续）。
 * 纵向阶段 stepper + 纵向角色 lane cards；点击 lane 打开直播内容 Sheet。
 * 数据源 = race.list/race.get 投影 + race.messages 按需拉取；
 * race.updated 推送到达后 remoteStore 自动 refreshRaces，页面另有 5s 轮询兜底。
 */

import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, OctagonX, Play } from 'lucide-react';

import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from '../components/EngineIcon';
import { Sheet } from '../components/Sheet';
import { mobileMemberStatus, mobileRaceRolesForStage } from '../components/RaceStatusPill';
import type { RemoteMessage, RemoteRaceRole, RemoteRaceStage } from '../rpc/protocol';

const STAGE_ORDER: RemoteRaceStage[] = [
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'done',
];

const ROLE_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};

const STAGE_KEYS: Record<RemoteRaceStage, MobileMsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

function stageRank(stage: RemoteRaceStage): number {
  if (stage === 'repairing') return STAGE_ORDER.indexOf('building');
  return Math.max(0, STAGE_ORDER.indexOf(stage));
}

function dotStyle(status: 'running' | 'finished' | 'stopped' | 'waiting'): React.CSSProperties {
  return {
    width: 7,
    height: 7,
    borderRadius: 99,
    background: status === 'running' || status === 'finished' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--line)',
    animation: status === 'running' ? 'race-pill-pulse 1.2s ease-in-out infinite' : undefined,
  };
}

function laneStatus(view: { finished: boolean; active: boolean; status?: string }, hasSession: boolean): 'running' | 'finished' | 'stopped' | 'waiting' {
  return mobileMemberStatus(view as never, hasSession);
}

function messageLine(m: RemoteMessage): { icon: string; text: string } {
  switch (m.kind) {
    case 'user':
      return { icon: '↑', text: m.text };
    case 'text':
      return { icon: '✎', text: m.text };
    case 'thinking':
      return { icon: '💭', text: m.text };
    case 'tool_call':
      return { icon: '⚙', text: `${m.toolName ?? m.title}${m.durationMs != null ? ` · ${m.durationMs}ms` : ''}` };
    case 'system':
      return { icon: '·', text: m.text };
    case 'turn_end':
      return { icon: '✓', text: `${m.stopReason}${m.usage?.inputTokens != null ? ` · ↑${m.usage.inputTokens} ↓${m.usage.outputTokens ?? 0}` : ''}` };
    default:
      return { icon: '·', text: '' };
  }
}

export default function RacePage({ raceId }: { raceId: string }): JSX.Element {
  const t = useT();
  const races = useRemoteStore((s) => s.races ?? []);
  const raceMessages = useRemoteStore((s) => s.raceMessages);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const loadRace = useRemoteStore((s) => s.loadRace);
  const loadRaceMessages = useRemoteStore((s) => s.loadRaceMessages);
  const stopRace = useRemoteStore((s) => s.stopRace);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const [laneRole, setLaneRole] = useState<RemoteRaceRole | null>(null);

  const race = useMemo(() => races.find((r) => r.id === raceId), [races, raceId]);

  useEffect(() => {
    void loadRace(raceId);
    void refreshRaces();
    const timer = window.setInterval(() => void refreshRaces(), 5000);
    return () => window.clearInterval(timer);
  }, [raceId, loadRace, refreshRaces]);

  useEffect(() => {
    if (laneRole) void loadRaceMessages(raceId, laneRole);
  }, [raceId, laneRole, loadRaceMessages]);

  useBackIntercept(!!laneRole, () => setLaneRole(null), { modal: 'race-lane' });

  if (!race) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
        <span className="text-[24px]">🏇</span>
        {t('racePageEmpty')}
        <button
          type="button"
          onClick={() => history.back()}
          className="mt-2 rounded-lg border px-3 py-1.5"
          style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
        >
          {t('racePageBack')}
        </button>
      </div>
    );
  }

  const roles = mobileRaceRolesForStage(race, race.stage);
  const currentIdx = stageRank(race.stage);
  const laneKey = laneRole ? `${raceId}:${laneRole}` : '';
  const laneMessages = laneRole ? raceMessages[laneKey] ?? [] : [];
  const goBack = (): void => {
    location.hash = race.parentSessionId ? `#session/${race.parentSessionId}` : '#home';
  };

  return (
    <div className="flex h-full flex-col" style={{ background: 'var(--bg)' }}>
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5" style={{ borderColor: 'var(--line)' }}>
        <button type="button" onClick={goBack} className="flex items-center gap-1 rounded-lg px-2 py-1 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
          <ArrowLeft size={14} /> {t('racePageBack')}
        </button>
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>🏇 {race.prompt}</span>
        {race.stage !== 'done' && (
          <button
            type="button"
            onClick={() => {
              if (race.interrupted) void resumeRace(race.id).then(() => showToast(t('racePageResume')));
              else void stopRace(race.id).then(() => showToast(t('racePageStop')));
            }}
            className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px]"
            style={{ color: race.interrupted ? 'var(--accent)' : 'var(--err)' }}
          >
            {race.interrupted ? <Play size={13} /> : <OctagonX size={13} />}
            {race.interrupted ? t('racePageResume') : t('racePageStop')}
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {/* 纵向阶段 stepper */}
        <div className="mb-3 rounded-2xl border px-3 py-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
          {STAGE_ORDER.map((stage, i) => {
            const rank = stageRank(stage);
            const reached = rank <= currentIdx;
            const current = race.stage === stage || (race.stage === 'repairing' && stage === 'building');
            return (
              <div key={stage} className="flex items-stretch gap-2.5">
                <div className="flex w-4 flex-col items-center">
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px]" style={{ background: current ? 'var(--accent-soft)' : reached ? 'var(--bg-active)' : 'var(--bg-input)', color: reached ? 'var(--accent)' : 'var(--ink-faint)', border: '1px solid var(--line)' }}>
                    {reached ? '✓' : i + 1}
                  </span>
                  {i < STAGE_ORDER.length - 1 && <span className="w-px flex-1" style={{ background: rank < currentIdx ? 'var(--accent)' : 'var(--line)' }} />}
                </div>
                <span className="pb-4 pt-1 text-[12px]" style={{ color: current ? 'var(--accent)' : reached ? 'var(--ink)' : 'var(--ink-faint)' }}>
                  {t(STAGE_KEYS[stage])}
                </span>
              </div>
            );
          })}
        </div>

        {/* 待决策提示 */}
        {(race.awaitingDecision || race.awaitingFinalize) && race.stage !== 'done' && (
          <div className="mb-3 rounded-xl border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--warn)', color: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 8%, transparent)' }}>
            {t('racePageDecisionDesktop')}
          </div>
        )}

        {race.stage === 'done' ? (
          <div className="mb-3 rounded-2xl border px-3 py-3 text-center text-[13px] font-semibold" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', color: 'var(--accent)' }}>
            🏁 {race.delivered ? t('racePageDoneDelivered') : t('racePageDoneEnded')}
          </div>
        ) : null}

        {/* 纵向 lane cards */}
        <div className="space-y-2">
          {roles.map((role) => {
            const view = race.roleViews[role];
            const cfg = race.roles[role];
            const hasSession = !!race.sessions[role];
            const status = laneStatus(view ?? { finished: false, active: false }, hasSession);
            const statusText =
              status === 'finished' ? t('racePillFinished') : status === 'running' ? t('racePillRunningShort') : status === 'stopped' ? t('racePillStopped') : t('racePillWaiting');
            return (
              <button
                key={role}
                type="button"
                onClick={() => setLaneRole(role)}
                className="w-full rounded-2xl border px-3 py-2.5 text-left"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
              >
                <div className="flex items-center gap-2">
                  <span style={dotStyle(status)} />
                  {cfg && <EngineIcon engine={cfg.engine} size={14} />}
                  <span className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{t(ROLE_KEYS[role])}</span>
                  <span className="ml-auto text-[10.5px]" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
                    {statusText}
                  </span>
                </div>
                {view?.activity && (
                  <div className="mt-1 truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>{view.activity}</div>
                )}
                {(view?.inputTokens != null || view?.outputTokens != null) && (
                  <div className="mt-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                    ↑ {view.inputTokens ?? 0} · ↓ {view.outputTokens ?? 0}
                  </div>
                )}
                <div className="mt-1 text-[10px]" style={{ color: 'var(--accent)' }}>{t('racePageLaneMessages')} →</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 单角色直播内容 Sheet */}
      <Sheet open={!!laneRole} onClose={() => setLaneRole(null)} dock>
        <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: 'var(--line)' }}>
          <span className="text-[14px] font-semibold" style={{ color: 'var(--ink)' }}>
            {laneRole ? t(ROLE_KEYS[laneRole]) : ''} · {t('racePageLaneMessages')}
          </span>
          <button type="button" onClick={() => setLaneRole(null)} className="rounded-lg p-1" style={{ color: 'var(--ink-faint)' }}>
            ✕
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-3 py-2">
          {laneMessages.length === 0 ? (
            <div className="py-10 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('racePillWaiting')}</div>
          ) : (
            laneMessages.map((m, idx) => {
              const line = messageLine(m);
              if (!line.text) return null;
              return (
                <div key={`${m.id}-${idx}`} className="flex gap-2 border-b py-2 text-[12px]" style={{ borderColor: 'var(--line)' }}>
                  <span className="w-5 shrink-0 text-center">{line.icon}</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words" style={{ color: m.kind === 'tool_call' ? 'var(--ink-soft)' : 'var(--ink)' }}>
                    {line.text}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </Sheet>
    </div>
  );
}
