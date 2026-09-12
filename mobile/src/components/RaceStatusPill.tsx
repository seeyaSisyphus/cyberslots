/**
 * MobileRaceStatusPill — 手机端输入卡上方的赛马状态横条（贴在输入框上方，比输入框小一点）。
 * 默认收起显示状态摘要，点击原地平滑展开成员态势网格，无需弹出抽屉。
 *
 * 数据源 = 桌面 race.list 投影（remoteStore.races）。手机端每 5s 静默
 * 轮询一次（P0，后续 race.updated 推送到达后改为事件驱动 + 兜底轮询）。
 */

import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight } from 'lucide-react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from './EngineIcon';
import RaceArtifactSheet from './RaceArtifactSheet';
import type { MobileMsgKey } from '../i18n/types';
import type {
  RemoteRaceGroup,
  RemoteRaceRole,
  RemoteRaceRoleView,
  RemoteRaceStage,
} from '../rpc/protocol';
export type MobileRaceTone = 'running' | 'attention' | 'error';

export function findSessionRole(race: RemoteRaceGroup | undefined, sessionId: string): RemoteRaceRole | undefined {
  if (!race) return undefined;
  for (const [role, sid] of Object.entries(race.sessions)) {
    if (sid === sessionId) return role as RemoteRaceRole;
  }
  return undefined;
}

export function activeMobileRace(races: readonly RemoteRaceGroup[] | undefined, sessionId: string): RemoteRaceGroup | undefined {
  const list = (races ?? []).filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId));
  if (!list.length) return undefined;

  // 1. 优先取未完成赛马（运行中/待决策/被打断等）
  const uncompleted = list.filter((r) => r.stage !== 'done' && r.stage !== 'config').sort((a, b) => b.updatedAt - a.updatedAt);
  if (uncompleted.length > 0) return uncompleted[0];

  // 2. 若当前会话本身是角色会话，即便已完成也返回（角色会话需要回跳赛马与宿主）
  const asRole = list.find((r) => Object.values(r.sessions).includes(sessionId));
  if (asRole) return asRole;

  // 3. 若最近一场赛马是意外终结（明确未交付 delivered === false），依然保留展示供回看排查
  const undelivered = list
    .filter((r) => r.stage === 'done' && r.delivered === false)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (undelivered.length > 0) return undelivered[0];

  // 4. 赛马完成后：宿主会话保留最近一场已产出最终方案的赛马，作为「最终方案」栏目展示供用户查看
  const doneWithPlan = list
    .filter((r) => r.stage === 'done' && (r.hasFinalPlan || (r.finalPlanVersion ?? 0) > 0))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (doneWithPlan.length > 0) return doneWithPlan[0];

  return undefined;
}

export function mobileRaceTone(race: RemoteRaceGroup): MobileRaceTone {
  if (race.error || Object.values(race.roleViews).some((v) => v?.status === 'error')) return 'error';
  if (race.stage === 'done' && !race.delivered) return 'error';
  if (race.interrupted || race.awaitingDecision || race.awaitingFinalize) return 'attention';
  if (race.stage === 'done') return 'attention';
  return 'running';
}

export type MobileRaceTitleKey =
  | 'racePillRunning'
  | 'racePillDecision'
  | 'racePillFinalize'
  | 'racePillInterrupted'
  | 'racePillError'
  | 'racePillUndelivered'
  | 'racePillDone';

export function mobileRaceTitleKey(race: RemoteRaceGroup): MobileRaceTitleKey {
  if (race.error || Object.values(race.roleViews).some((v) => v?.status === 'error')) return 'racePillError';
  if (race.stage === 'done' && !race.delivered) return 'racePillUndelivered';
  if (race.stage === 'done') return 'racePillDone';
  if (race.interrupted) return 'racePillInterrupted';
  if (race.awaitingDecision) return 'racePillDecision';
  if (race.awaitingFinalize) return 'racePillFinalize';
  return 'racePillRunning';
}

export function mobileRaceRolesForStage(race: RemoteRaceGroup, stage: RemoteRaceStage): RemoteRaceRole[] {
  const has = (r: RemoteRaceRole): boolean => !!race.roles[r];
  if (stage === 'planning' || stage === 'rebuttal') {
    return (['racerA', 'racerB', 'racerC'] as RemoteRaceRole[]).filter(
      (r) => has(r) && !race.eliminated?.includes(r),
    );
  }
    if (stage === 'judging') return (['preJudge', 'judge'] as RemoteRaceRole[]).filter(has);
  if (stage === 'building') return ['builder'];
  if (stage === 'auditing' || stage === 'repairing') return ['builder', 'auditor'];
  if (stage === 'done') return (['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'] as RemoteRaceRole[]).filter(has);
  return [];
}

/** 成员状态圆点：running 呼吸脉冲 / finished 品牌金 / stopped 琥珀 / waiting 线色。
 *  lane 卡与执行过程抽屉头部共用同一视觉口径。 */
export function mobileMemberDotStyle(status: 'running' | 'finished' | 'stopped' | 'waiting'): CSSProperties {
  return {
    width: 7,
    height: 7,
    borderRadius: 99,
    flexShrink: 0,
    background:
      status === 'running' || status === 'finished' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--line)',
    animation: status === 'running' ? 'race-pill-pulse 1.2s ease-in-out infinite' : undefined,
  };
}

export function mobileMemberStatus(
  view: RemoteRaceRoleView | undefined,
  hasSession: boolean,
): 'running' | 'finished' | 'stopped' | 'waiting' {
  if (view?.finished) return 'finished';
  if (!view?.active) return 'waiting';
  if (!hasSession) return 'waiting';
  if (view.status === undefined || view.status === 'starting' || view.status === 'running' || view.status === 'awaiting') {
    return 'running';
  }
  return 'stopped';
}

/** 首页会话卡的赛马状态提示（与桌面侧栏 RowIndicator 同口径）：
 *  宿主会话有赛马在进行 → 'running'；等待采纳决策/定稿 → 'awaiting'（优先于 running）；
 *  被打断 / 已完成 / 配置中 → null（不占状态位）。 */
export function mobileRaceHintForSession(
  races: readonly RemoteRaceGroup[] | undefined,
  sessionId: string,
): 'awaiting' | 'running' | null {
  let running = false;
  for (const r of races ?? []) {
    if (r.parentSessionId !== sessionId) continue;
    if (r.stage === 'done' || r.stage === 'config') continue;
    if (r.awaitingDecision || r.awaitingFinalize) return 'awaiting';
    if (!r.interrupted) running = true;
  }
  return running ? 'running' : null;
}

const STAGE_KEY: Record<RemoteRaceStage, MobileMsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

/** 角色名 i18n key（RacePage / RaceLaneSheet 共用出口）。 */
export const MOBILE_ROLE_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

const EMPTY_RACES: RemoteRaceGroup[] = [];

/** 四角星芒路径：中心点 + 四个尖角（凹菱形，供星轨行星绕转）。 */
function starPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22;
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}

/** 赛马图标圆片（运行态挂载行星引力星轨公转绕转动效，无独立状态圆点） */
function RaceHorseOrbitIcon({
  running,
  tone,
  interrupted,
}: {
  running: boolean;
  tone: MobileRaceTone;
  interrupted?: boolean;
}): JSX.Element {
  return (
    <span
      className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
        running ? 'ring-1 ring-accent/35 shadow-sm' : ''
      }`}
      style={{
        background: running
          ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-hover))'
          : 'var(--bg-hover)',
      }}
      aria-hidden
    >
      <span className="text-[12px] leading-none select-none">🏇</span>
      {running ? (
        <div className="pointer-events-none absolute -inset-1 flex items-center justify-center">
          <svg width="32" height="32" viewBox="0 0 32 32" fill="none" className="overflow-visible">
            {/* 淡淡的金色引力星轨 */}
            <circle
              cx="16"
              cy="16"
              r="14"
              stroke="var(--accent)"
              strokeWidth="0.75"
              strokeDasharray="1.5 2.5"
              opacity="0.35"
            />
            {/* 顺时针公转星芒群 */}
            <g className="engine-orbit-ring" style={{ transformOrigin: '16px 16px' }}>
              {/* 主星芒 (12点) */}
              <path
                className="brand-sparkle"
                style={{ animationDelay: '0s' }}
                d={starPath(16, 2, 2.6)}
                fill="var(--brand-star, #cea54b)"
              />
              {/* 次星芒 (4点) */}
              <path
                className="brand-sparkle"
                style={{ animationDelay: '-0.8s' }}
                d={starPath(28.12, 23, 2.0)}
                fill="var(--brand-star, #cea54b)"
              />
              {/* 伴星芒 (8点) */}
              <path
                className="brand-sparkle"
                style={{ animationDelay: '-0.4s' }}
                d={starPath(3.88, 23, 1.6)}
                fill="var(--brand-star, #cea54b)"
              />
            </g>
          </svg>
        </div>
      ) : tone === 'error' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-err ring-1 ring-bg-panel" />
      ) : interrupted || tone === 'attention' ? (
        <span
          className={`absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full ${
            tone === 'attention' ? 'bg-accent animate-pulse' : 'bg-warn'
          } ring-1 ring-bg-panel`}
        />
      ) : null}
    </span>
  );
}

export default function MobileRaceStatusPill({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const races = useRemoteStore((s) => s.races ?? EMPTY_RACES);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const [open, setOpen] = useState(false);
  const [viewPlan, setViewPlan] = useState(false);

  const race = useMemo(() => activeMobileRace(races, sessionId), [races, sessionId]);

  // P0 轮询：5s 一次。race.updated 推送接入后改为事件驱动，轮询降为 30s 兜底。
  useEffect(() => {
    void refreshRaces(sessionId);
    const timer = window.setInterval(() => void refreshRaces(sessionId), 5000);
    return () => window.clearInterval(timer);
  }, [sessionId, refreshRaces]);

  useEffect(() => {
    if (!race) setOpen(false);
  }, [race?.id]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!race || race.interrupted) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [race, race?.interrupted]);

  // 当前会话在赛马里的角色槽位：hook 必须在 early return 之前无条件执行（React Hook 规则）。
  const currentRole = useMemo(() => (race ? findSessionRole(race, sessionId) : null), [race, sessionId]);

  if (!race) return null;

  const tone = mobileRaceTone(race);
  const stageLabel = currentRole
    ? t('raceRoleSessionBanner', { role: t(MOBILE_ROLE_KEYS[currentRole]) })
    : tone === 'error'
      ? t('racePillError')
      : race.interrupted
        ? t('racePillStopped')
        : race.awaitingDecision || race.awaitingFinalize
          ? t('raceStageJudging')
          : race.stage === 'planning'
            ? race.roles?.racerC
              ? t('raceStagePlanningThree')
              : t('raceStagePlanning')
            : race.stage === 'building' && race.repairRound
              ? t('raceStageRepairing')
              : race.stage === 'done'
                ? race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0
                  ? `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`
                  : t('raceStageDone')
                : t(STAGE_KEY[race.stage] ?? 'raceStagePlanning');
  const elapsed = race.stageAt != null ? fmtElapsed(now - race.stageAt) : null;
  const roles = mobileRaceRolesForStage(race, race.stage);
  const isDonePlan = race.stage === 'done' && (race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0);

  const handleOpenRace = (): void => {
    location.hash = `race/${race.id}`;
  };

  const handleRowClick = (): void => {
    if (isDonePlan) {
      setViewPlan(true);
    } else {
      setOpen((v) => !v);
    }
  };

  const handleBackToHost = (): void => {
    if (race.parentSessionId) location.hash = `session/${race.parentSessionId}`;
  };

  return (
    <div className="bg-bg-panel">
      <div className="flex items-center gap-1.5 px-3 py-1.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <button
          type="button"
          onClick={handleRowClick}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            size={12}
            className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <RaceHorseOrbitIcon
            running={tone === 'running' && !race.interrupted}
            tone={tone}
            interrupted={!!race.interrupted}
          />

          {/* 任务标题优先展示：独占横向主要视口 */}
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
            {race.prompt}
          </span>

          {/* 右侧展示当前环节名或角色身份 */}
          <span
            className="shrink-0 text-[11px] font-medium"
            style={{
              color:
                tone === 'error'
                  ? 'var(--err)'
                  : race.interrupted
                    ? 'var(--warn)'
                    : tone === 'attention'
                      ? 'var(--accent)'
                      : 'var(--accent)',
            }}
          >
            {stageLabel}
          </span>

          {elapsed != null && (
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-faint">
              {elapsed}
            </span>
          )}
        </button>
        {/* 角色会话支持一键返回发起该赛马的宿主对话 */}
        {currentRole && race.parentSessionId && (
          <button
            type="button"
            aria-label={t('racePillBackToHost')}
            onClick={handleBackToHost}
            className="flex h-5 items-center gap-0.5 shrink-0 px-1 rounded text-[10px] active:bg-bg-hover"
            style={{ color: 'var(--ink-faint)', border: '1px solid var(--line)' }}
          >
            <ArrowLeft size={11} />
            <span>{t('racePillBackToHost')}</span>
          </button>
        )}
        <button
          type="button"
          aria-label={t('racePillOpen')}
          onClick={handleOpenRace}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded active:bg-bg-hover"
          style={{ color: 'var(--ink-faint)' }}
        >
          <ArrowUpRight size={13} />
        </button>
      </div>

      {/* 原地展开：使用 collapsible 机制 */}
      <div className={`collapsible ${open ? 'open' : ''}`}>
        <div>
          <div className="space-y-1 px-3 pb-2 pt-1 border-t" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
            {roles.map((role) => {
              const view = race.roleViews[role];
              const cfg = race.roles[role];
              const hasSession = !!race.sessions[role];
              const status = mobileMemberStatus(view, hasSession);
              const statusText =
                status === 'finished'
                  ? `${t('racePillFinished')} 🏁`
                  : status === 'running'
                    ? t('racePillRunningShort')
                    : status === 'stopped'
                      ? t('racePillStopped')
                      : t('racePillWaiting');
              return (
                <div
                  key={role}
                  onClick={handleOpenRace}
                  className="flex items-center gap-2 rounded-lg px-2 py-1 text-[11px] active:bg-bg-hover cursor-pointer"
                >
                  <span
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold"
                    style={{
                      border: '1px solid var(--line)',
                      background: 'var(--bg-input)',
                      color: status === 'finished' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-soft)',
                    }}
                  >
                    {t(MOBILE_ROLE_KEYS[role]).slice(-1)}
                  </span>
                  {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
                  <span className="shrink-0 font-semibold" style={{ color: 'var(--ink)' }}>
                    {t(MOBILE_ROLE_KEYS[role])}
                  </span>
                  <span
                    className="shrink-0 text-[10px]"
                    style={{
                      color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)',
                      fontWeight: status === 'running' ? 500 : 400,
                    }}
                  >
                    {statusText}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                    {view?.activity ?? ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 最终方案查看器抽屉 */}
      {isDonePlan && (
        <RaceArtifactSheet
          raceId={race.id}
          kind={viewPlan ? 'finalPlan' : null}
          title={`${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`}
          roleConfig={race.roles.judge}
          onClose={() => setViewPlan(false)}
        />
      )}
    </div>
  );
}
