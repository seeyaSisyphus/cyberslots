/**
 * RacePage — 手机端赛马页（实况 + 中止/继续 + 裁判决策闭环）。
 * 纵向阶段 stepper + 纵向角色 lane cards；点击 lane 打开直播内容 Sheet。
 * judging 阶段经 RaceDecisionCard 完成采纳/批注/定稿（与桌面 JudgePanel 同语义）；
 * 产物正文（方案/反驳/最终方案）走 race.artifact 按需拉取，RaceArtifactSheet 查看。
 * 数据源 = race.list/race.get 投影 + race.messages 按需拉取（tail 窗口）；
 * race.updated 推送到达后 remoteStore 自动 refreshRaces；页面打开期 2.5s 轮询投影、
 * lane Sheet 打开期 2s 轮询该角色消息（低延迟链路下的近实时，关闭即停）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, OctagonX, Play, RotateCcw, Scissors } from 'lucide-react';

import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from '../components/EngineIcon';
import { Sheet } from '../components/Sheet';
import RaceArtifactSheet from '../components/RaceArtifactSheet';
import RaceAuditCard from '../components/RaceAuditCard';
import RaceDecisionCard from '../components/RaceDecisionCard';
import RaceStatsCard from '../components/RaceStatsCard';
import { mobileMemberStatus, mobileRaceRolesForStage } from '../components/RaceStatusPill';
import type { RemoteMessage, RemoteRaceArtifactKind, RemoteRaceRole, RemoteRaceStage } from '../rpc/protocol';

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

const RACER_LETTER: Partial<Record<RemoteRaceRole, 'A' | 'B' | 'C'>> = { racerA: 'A', racerB: 'B', racerC: 'C' };

/** ✂ 剔除选手：二段确认（武装 3s 自动复位，同桌面 EliminateButton 交互）。
 *  剔除不可逆，由父级保证仅在允许窗口内渲染。 */
function EliminateLaneButton({ onConfirm }: { onConfirm: () => void }): JSX.Element {
  const t = useT();
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
      }}
      className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px]"
      style={armed ? { background: 'var(--err)', color: '#fff' } : { border: '1px solid var(--line)', color: 'var(--ink-faint)' }}
    >
      <Scissors size={10} /> {armed ? t('raceEliminateArmed') : t('raceEliminate')}
    </button>
  );
}

/** ↻ 单选手重试当前阶段回合（服务端校验阶段/产物缺失窗口）。 */
function RetryLaneButton({ onRetry }: { onRetry: () => void }): JSX.Element {
  const t = useT();
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onRetry();
      }}
      className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px]"
      style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}
    >
      <RotateCcw size={10} /> {t('raceRetry')}
    </button>
  );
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
  const eliminateRacer = useRemoteStore((s) => s.eliminateRacer);
  const retryRacer = useRemoteStore((s) => s.retryRacer);
  const showToast = useRemoteStore((s) => s.showToast);
  const [laneRole, setLaneRole] = useState<RemoteRaceRole | null>(null);
  const [artifactKind, setArtifactKind] = useState<RemoteRaceArtifactKind | null>(null);
  const [artifactTitle, setArtifactTitle] = useState('');

  const race = useMemo(() => races.find((r) => r.id === raceId), [races, raceId]);

  // 产物 chips：存在性位图驱动（planA/B/C、rebuttalA/B/C）+ 最终方案。
  const artifactChips = useMemo(() => {
    const art: Record<string, boolean | undefined> = race?.artifacts ?? {};
    const chips: { kind: RemoteRaceArtifactKind; title: string }[] = [];
    for (const letter of ['A', 'B', 'C'] as const) {
      const kind = `plan${letter}` as RemoteRaceArtifactKind;
      if (art[kind]) chips.push({ kind, title: t('raceArtifactPlan', { letter }) });
    }
    for (const letter of ['A', 'B', 'C'] as const) {
      const kind = `rebuttal${letter}` as RemoteRaceArtifactKind;
      if (art[kind]) chips.push({ kind, title: t('raceArtifactRebuttal', { letter }) });
    }
    if (race?.hasFinalPlan) chips.push({ kind: 'finalPlan', title: t('raceFinalPlanTitle') });
    if (race?.audit?.hasBody) chips.push({ kind: 'audit', title: t('raceAuditReport') });
    return chips;
  }, [race, t]);

  const openArtifact = (kind: RemoteRaceArtifactKind, title: string): void => {
    setArtifactTitle(title);
    setArtifactKind(kind);
  };

  const laneKey = laneRole ? `${raceId}:${laneRole}` : '';
  const laneMessages = laneRole ? raceMessages[laneKey] ?? [] : [];
  const laneBodyRef = useRef<HTMLDivElement>(null);
  const lanePinRef = useRef(true);

  // 页面打开期间投影轮询 2.5s（低延迟链路下近实时；race.updated 推送仍是主通道）。
  useEffect(() => {
    void loadRace(raceId);
    void refreshRaces();
    const timer = window.setInterval(() => void refreshRaces(), 2500);
    return () => window.clearInterval(timer);
  }, [raceId, loadRace, refreshRaces]);

  // lane 直播 Sheet 打开期间：该角色消息 tail 窗口 2s 轮询，关闭即停。
  useEffect(() => {
    if (!laneRole) return;
    void loadRaceMessages(raceId, laneRole);
    const timer = window.setInterval(() => void loadRaceMessages(raceId, laneRole), 2000);
    return () => window.clearInterval(timer);
  }, [raceId, laneRole, loadRaceMessages]);

  // 换 lane 时重置贴底跟随。
  useEffect(() => {
    lanePinRef.current = true;
  }, [laneKey]);

  // 直播贴底守卫：新消息到达且用户未上划时自动贴底；用户上划（距底 >40px）即解除。
  useEffect(() => {
    const el = laneBodyRef.current;
    if (el && lanePinRef.current) el.scrollTop = el.scrollHeight;
  }, [laneMessages]);

  useBackIntercept(!!laneRole, () => setLaneRole(null), { modal: 'race-lane' });
  useBackIntercept(!!artifactKind, () => setArtifactKind(null), { modal: 'race-artifact' });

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
  // 在场选手数（剔除按钮的「剩余 ≥2」铁规门槛，服务端另有硬校验）。
  const activeRacers = (['racerA', 'racerB', 'racerC'] as const).filter((r) => race.roles[r] && !race.eliminated?.includes(r)).length;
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

        {/* 裁判决策闭环（采纳/批注/定稿；非 judging 阶段内部返回 null） */}
        <RaceDecisionCard key={race.id} race={race} onViewArtifact={openArtifact} />

        {/* 审计卡（审计中/修复回环/未通过人工放行/通过；无审计相关态内部返回 null） */}
        <RaceAuditCard race={race} onViewArtifact={openArtifact} />

        {race.stage === 'done' ? (
          <div className="mb-3 rounded-2xl border px-3 py-3 text-center text-[13px] font-semibold" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', color: 'var(--accent)' }}>
            🏁 {race.delivered ? (race.auditOverridden ? t('racePageDoneOverridden') : t('racePageDoneDelivered')) : t('racePageDoneEnded')}
          </div>
        ) : null}

        {/* 产物 chips（方案/反驳/最终方案，点击看正文） */}
        {artifactChips.length > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>{t('raceArtifacts')}</div>
            <div className="flex flex-wrap gap-1.5">
              {artifactChips.map((c) => (
                <button
                  key={c.kind}
                  type="button"
                  onClick={() => openArtifact(c.kind, c.title)}
                  className="rounded-full px-2.5 py-1 text-[11px]"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                >
                  {c.title}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 纵向 lane cards */}
        <div className="space-y-2">
          {roles.map((role) => {
            const view = race.roleViews[role];
            const cfg = race.roles[role];
            const hasSession = !!race.sessions[role];
            const status = laneStatus(view ?? { finished: false, active: false }, hasSession);
            const statusText =
              status === 'finished' ? t('racePillFinished') : status === 'running' ? t('racePillRunningShort') : status === 'stopped' ? t('racePillStopped') : t('racePillWaiting');
            // 选手操作（与桌面同窗口）：剔除 = 规划/反驳/裁判未采纳且剩余 >2；
            // 重试 = 当前阶段产物缺失且回合停摆（停止/出错）。
            const letter = RACER_LETTER[role];
            const eliminateWindow = race.stage === 'planning' || race.stage === 'rebuttal' || (race.stage === 'judging' && !race.adoptStrategy);
            const canEliminate = !!letter && eliminateWindow && activeRacers > 2;
            const stageArtifactKey =
              race.stage === 'planning' && letter
                ? (`plan${letter}` as const)
                : race.stage === 'rebuttal' && letter
                  ? (`rebuttal${letter}` as const)
                  : null;
            const canRetry =
              !!letter && stageArtifactKey !== null && !race.artifacts?.[stageArtifactKey] && (status === 'stopped' || view?.status === 'error');
            return (
              <div
                key={role}
                onClick={() => setLaneRole(role)}
                className="w-full cursor-pointer rounded-2xl border px-3 py-2.5 text-left"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
              >
                <div className="flex items-center gap-2">
                  <span style={dotStyle(status)} />
                  {cfg && <EngineIcon engine={cfg.engine} size={14} />}
                  <span className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{t(ROLE_KEYS[role])}</span>
                  {canRetry && (
                    <RetryLaneButton
                      onRetry={() =>
                        void retryRacer(race.id, role).then((ok) => {
                          if (!ok) showToast(t('raceDecisionError'));
                        })
                      }
                    />
                  )}
                  {canEliminate && (
                    <EliminateLaneButton
                      onConfirm={() =>
                        void eliminateRacer(race.id, role).then((ok) => {
                          if (!ok) showToast(t('raceDecisionError'));
                        })
                      }
                    />
                  )}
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
              </div>
            );
          })}
        </div>

        {/* 赛马统计卡（有数据才渲染） */}
        <RaceStatsCard race={race} />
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
        <div
          ref={laneBodyRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            lanePinRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
          className="max-h-[70vh] overflow-y-auto px-3 py-2"
        >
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

      {/* 产物正文查看器（方案/反驳/最终方案） */}
      <RaceArtifactSheet raceId={raceId} kind={artifactKind} title={artifactTitle} onClose={() => setArtifactKind(null)} />
    </div>
  );
}
