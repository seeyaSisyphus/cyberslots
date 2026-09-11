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
import { ArrowLeft, ArrowUpRight, CircleAlert, MessageSquare, OctagonX, Play, RotateCcw, Scissors, SlidersHorizontal, Undo2, X } from 'lucide-react';

import { useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { Sheet } from '../components/Sheet';
import RaceArtifactSheet from '../components/RaceArtifactSheet';
import RaceAuditCard from '../components/RaceAuditCard';
import RaceDecisionCard from '../components/RaceDecisionCard';
import RaceStatsCard from '../components/RaceStatsCard';
import RaceTuneSheet from '../components/RaceTuneSheet';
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

const STRATEGY_KEYS: Record<string, MobileMsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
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

/** race 尚未同步时的 roles 兜底（hook 需要无条件执行，缺省态退化为空数组）。 */
const EMPTY_ROLES: ReturnType<typeof mobileRaceRolesForStage> = [];

function stageRank(stage: RemoteRaceStage): number {
  if (stage === 'repairing') return STAGE_ORDER.indexOf('building');
  return Math.max(0, STAGE_ORDER.indexOf(stage));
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
/** 产物类别 → 产生该产物的角色映射 */
function artifactRoleOf(kind: RemoteRaceArtifactKind): RemoteRaceRole {
  switch (kind) {
    case 'planA':
    case 'rebuttalA':
      return 'racerA';
    case 'planB':
    case 'rebuttalB':
      return 'racerB';
    case 'planC':
    case 'rebuttalC':
      return 'racerC';
    case 'finalPlan':
      return 'judge';
    case 'audit':
      return 'auditor';
    case 'preJudgeDetail':
      return 'preJudge';
  }
}
/** 四角星芒路径：中心点 + 四个尖角（凹菱形）。 */
function starPath(cx: number, cy: number, r: number): string {
  const q = r * 0.22;
  return `M ${cx} ${cy - r} Q ${cx + q} ${cy - q} ${cx + r} ${cy} Q ${cx + q} ${cy + q} ${cx} ${cy + r} Q ${cx - q} ${cy + q} ${cx - r} ${cy} Q ${cx - q} ${cy - q} ${cx} ${cy - r} Z`;
}

/** 正在进行的环节：外侧金色引力星轨 + 三星芒环绕公转 Loading 动效（与首页同款） */
function PlanetOrbit(): JSX.Element {
  return (
    <div className="pointer-events-none absolute -inset-2 flex items-center justify-center overflow-visible">
      <svg width="38" height="38" viewBox="0 0 38 38" fill="none" className="overflow-visible">
        {/* 淡淡的金色引力星轨 */}
        <circle
          cx="19"
          cy="19"
          r="14"
          stroke="var(--accent)"
          strokeWidth="0.8"
          strokeDasharray="1.5 2.5"
          opacity="0.35"
        />
        {/* 顺时针公转星芒群 */}
        <g className="engine-orbit-ring" style={{ transformOrigin: '19px 19px' }}>
          {/* 主星芒 (12点) */}
          <path
            className="brand-sparkle"
            style={{ animationDelay: '0s' }}
            d={starPath(19, 5, 2.2)}
            fill="var(--brand-star, #cea54b)"
          />
          {/* 次星芒 (4点 120° 间距) */}
          <path
            className="brand-sparkle"
            style={{ animationDelay: '-0.8s' }}
            d={starPath(31.12, 26, 1.8)}
            fill="var(--brand-star, #cea54b)"
          />
          {/* 伴星芒 (8点 240° 间距) */}
          <path
            className="brand-sparkle"
            style={{ animationDelay: '-0.4s' }}
            d={starPath(6.88, 26, 1.4)}
            fill="var(--brand-star, #cea54b)"
          />
        </g>
      </svg>
    </div>
  );
}

/** 选手与实施角色引擎图标圆片（运行态挂载行星引力公转星轨 Loading 动效） */
function RacerEngineBadge({
  engine,
  status,
}: {
  engine?: string;
  status: 'running' | 'finished' | 'stopped' | 'waiting';
}): JSX.Element | null {
  if (!engine) return null;
  const isRunning = status === 'running';
  return (
    <span
      className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
        isRunning ? 'ring-1 ring-accent/35 shadow-sm' : ''
      }`}
      style={{
        background: isRunning
          ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-hover))'
          : 'var(--bg-hover)',
      }}
      aria-hidden
    >
      <EngineIcon engine={engine} size={14} className="shrink-0" />
      {isRunning ? (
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
      ) : status === 'stopped' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warn ring-1 ring-bg-panel" />
      ) : null}
    </span>
  );
}

export default function RacePage({ raceId }: { raceId: string }): JSX.Element {
  const t = useT();
  const races = useRemoteStore((s) => s.races ?? []);
  const racesLoaded = useRemoteStore((s) => s.racesLoaded);
  const raceMessages = useRemoteStore((s) => s.raceMessages);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const loadRace = useRemoteStore((s) => s.loadRace);
  const loadRaceMessages = useRemoteStore((s) => s.loadRaceMessages);
  const stopRace = useRemoteStore((s) => s.stopRace);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const eliminateRacer = useRemoteStore((s) => s.eliminateRacer);
  const retryRacer = useRemoteStore((s) => s.retryRacer);
  const revokeRaceAdopt = useRemoteStore((s) => s.revokeRaceAdopt);
  const showToast = useRemoteStore((s) => s.showToast);
  const sessions = useRemoteStore((s) => s.sessions);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);

  useEffect(() => {
    if (!sessionsLoaded) void refreshSessions();
  }, [sessionsLoaded, refreshSessions]);
  const [laneRole, setLaneRole] = useState<RemoteRaceRole | null>(null);
  const [artifactKind, setArtifactKind] = useState<RemoteRaceArtifactKind | null>(null);
  const [artifactTitle, setArtifactTitle] = useState('');
  const [tuneOpen, setTuneOpen] = useState(false);
  // 错误横幅手动关闭（仅隐藏提示；重试入口仍在横幅/泳道重试钮上），
  // 换一场赛马或错误内容变化时自动复位。
  const [errorDismissed, setErrorDismissed] = useState(false);

  const race = useMemo(() => races.find((r) => r.id === raceId), [races, raceId]);
  useEffect(() => {
    setErrorDismissed(false);
  }, [raceId, race?.error]);
  const parentSession = useMemo(
    () => (race?.parentSessionId ? sessions.find((s) => s.id === race.parentSessionId) : undefined),
    [sessions, race?.parentSessionId],
  );
  const adoptedRacer = useMemo<RemoteRaceRole | null>(() => {
    const strat = race?.adoptStrategy;
    if (!strat) return null;
    if (strat === 'adoptA' || strat === 'preferA') return 'racerA';
    if (strat === 'adoptB' || strat === 'preferB') return 'racerB';
    if (strat === 'adoptC' || strat === 'preferC') return 'racerC';
    return null;
  }, [race?.adoptStrategy]);


  // 产物 chips：存在性位图驱动（planA/B/C、rebuttalA/B/C）+ 最终方案，并携带产出它的引擎与模型。
  const artifactChips = useMemo(() => {
    const art: Record<string, boolean | undefined> = race?.artifacts ?? {};
    const chips: {
      kind: RemoteRaceArtifactKind;
      title: string;
      engine?: string;
      modelId?: string;
    }[] = [];
    for (const letter of ['A', 'B', 'C'] as const) {
      const kind = `plan${letter}` as RemoteRaceArtifactKind;
      const role = `racer${letter}` as const;
      const cfg = race?.roles[role];
      if (art[kind]) chips.push({ kind, title: t('raceArtifactPlan', { letter }), engine: cfg?.engine, modelId: cfg?.modelId });
    }
    for (const letter of ['A', 'B', 'C'] as const) {
      const kind = `rebuttal${letter}` as RemoteRaceArtifactKind;
      const role = `racer${letter}` as const;
      const cfg = race?.roles[role];
      if (art[kind]) chips.push({ kind, title: t('raceArtifactRebuttal', { letter }), engine: cfg?.engine, modelId: cfg?.modelId });
    }
    if (race?.hasFinalPlan) {
      const cfg = race.roles.judge;
      chips.push({ kind: 'finalPlan', title: t('raceFinalPlanTitle'), engine: cfg?.engine, modelId: cfg?.modelId });
    }
    if (race?.audit?.hasBody) {
      const cfg = race.roles.auditor;
      chips.push({ kind: 'audit', title: t('raceAuditReport'), engine: cfg?.engine, modelId: cfg?.modelId });
    }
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
  const [laneLoading, setLaneLoading] = useState(false);
  const [laneFailed, setLaneFailed] = useState(false);
  const [laneReloadNonce, setLaneReloadNonce] = useState(0);

  // 页面打开期间投影轮询 2.5s（低延迟链路下近实时；race.updated 推送仍是主通道）。
  // 锁屏/切后台回前台时立即补拉，避免 iOS 挂起定时器造成短暂「不存在」空态。
  useEffect(() => {
    const reload = (): void => {
      void loadRace(raceId);
      void refreshRaces();
    };
    reload();
    const timer = window.setInterval(() => void refreshRaces(), 2500);
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [raceId, loadRace, refreshRaces]);

  // lane 直播 Sheet 打开期间：该角色消息 tail 窗口 2s 轮询，关闭即停。
  // 首次加载失败显示可重试错误态，不再把「请求失败」误显示成「等待中」。
  useEffect(() => {
    if (!laneRole) return;
    let alive = true;
    let hasLoaded = false;
    setLaneLoading(true);
    setLaneFailed(false);
    const load = async (): Promise<void> => {
      const ok = await loadRaceMessages(raceId, laneRole);
      if (!alive) return;
      if (ok) {
        hasLoaded = true;
        setLaneLoading(false);
        setLaneFailed(false);
      } else if (!hasLoaded) {
        setLaneLoading(false);
        setLaneFailed(true);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [raceId, laneRole, loadRaceMessages, laneReloadNonce]);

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

  // race 派生值：相关 hook 必须在 early return 之前无条件执行（React Hook 规则，否则 race 从
  // 有到无会切换 hook 数量触发 React #310）；race 缺省时退化为空/空串，渲染分支里不会被用到。
  const roles = race ? mobileRaceRolesForStage(race, race.stage) : EMPTY_ROLES;
  const racerRoles = useMemo(
    () => roles.filter((r) => r === 'racerA' || r === 'racerB' || r === 'racerC'),
    [roles],
  );
  const executionRoles = useMemo(
    () => roles.filter((r) => r !== 'racerA' && r !== 'racerB' && r !== 'racerC'),
    [roles],
  );
  const hasRacerC = Boolean(race?.roles.racerC);

  if (!race) {
    // 尚未成功同步过 race.list：优先显示加载态并继续轮询，而不是直接
    // 抛「赛马不存在或尚未同步」（锁屏恢复/冷启动直达 race 路由时尤其明显）。
    if (!racesLoaded) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
          <BrandSpinner size={22} color="var(--accent)" />
          {t('racePageLoading')}
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[12.5px]" style={{ color: 'var(--ink-faint)' }}>
        <span className="text-[24px]">🏇</span>
        {t('racePageEmpty')}
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            onClick={() => {
              void loadRace(raceId);
              void refreshRaces();
            }}
            className="rounded-lg border px-3 py-1.5"
            style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
          >
            {t('raceRetry')}
          </button>
          <button
            type="button"
            onClick={() => history.back()}
            className="rounded-lg border px-3 py-1.5"
            style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
          >
            {t('racePageBack')}
          </button>
        </div>
      </div>
    );
  }
  const currentIdx = stageRank(race.stage);

  const stageShortLabel = (stage: RemoteRaceStage): string => {
    switch (stage) {
      case 'planning':
        return hasRacerC ? t('raceStageShortPlanningThree') : t('raceStageShortPlanning');
      case 'rebuttal':
        return t('raceStageShortRebuttal');
      case 'judging':
        return t('raceStageShortJudging');
      case 'building':
        return t('raceStageShortBuilding');
      case 'auditing':
        return t('raceStageShortAuditing');
      case 'done':
        return t('raceStageShortDone');
      default:
        return t(STAGE_KEYS[stage]);
    }
  };
  // 在场选手数（剔除按钮的「剩余 ≥2」铁规门槛，服务端另有硬校验）。
  const activeRacers = (['racerA', 'racerB', 'racerC'] as const).filter((r) => race.roles[r] && !race.eliminated?.includes(r)).length;
  const goBack = (): void => {
    if (parentSession) {
      location.hash = `#session/${parentSession.id}`;
    } else {
      location.hash = '#home';
    }
  };

  return (
    <div className="flex h-full flex-col" style={{ background: 'var(--bg)' }}>
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={goBack}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
          aria-label={parentSession ? t('racePageBackToChat') : t('racePageBack')}
          title={parentSession ? t('racePageBackToChat') : t('racePageBack')}
        >
          <ArrowLeft size={16} />
        </button>
        <h1 className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">
          <span className="mr-1 inline-block select-none">🏇</span>
          <span>{race.prompt}</span>
        </h1>
        {race.stage !== 'done' && (
          <button
            type="button"
            onClick={() => {
              if (race.interrupted) void resumeRace(race.id).then(() => showToast(t('racePageResume')));
              else void stopRace(race.id).then(() => showToast(t('racePageStop')));
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition active:scale-90"
            style={{
              background: race.interrupted
                ? 'color-mix(in srgb, var(--accent) 15%, transparent)'
                : 'color-mix(in srgb, var(--err) 12%, transparent)',
              color: race.interrupted ? 'var(--accent)' : 'var(--err)',
            }}
            aria-label={race.interrupted ? t('racePageResume') : t('racePageStop')}
            title={race.interrupted ? t('racePageResume') : t('racePageStop')}
          >
            {race.interrupted ? <Play size={15} className="translate-x-[0.5px]" /> : <OctagonX size={15} />}
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {/* 所属对话轻量溯源面包屑（从顶栏移出，不挤压主标题） */}
        {parentSession ? (
          <div className="mb-2.5 flex items-center px-0.5">
            <button
              type="button"
              onClick={() => {
                location.hash = `#session/${parentSession.id}`;
              }}
              className="inline-flex max-w-full items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition active:opacity-70"
              style={{
                background: 'color-mix(in srgb, var(--bg-hover) 80%, transparent)',
                color: 'var(--ink-soft)',
              }}
            >
              <MessageSquare size={11} className="shrink-0 text-ink-faint" />
              <span className="truncate">{t('raceParentSessionLabel', { title: parentSession.title })}</span>
              <ArrowUpRight size={11} className="shrink-0 text-ink-faint" />
            </button>
          </div>
        ) : race.parentSessionId && sessionsLoaded ? (
          <div className="mb-2 px-1 text-[10.5px] text-ink-faint">
            {t('raceParentSessionDeleted')}
          </div>
        ) : null}
        {/* 现代赛道阶段仪表板（Horizontal Circuit Stage Board） */}
        <div
          className="mb-3 rounded-2xl border px-3.5 py-3 shadow-sm"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
        >

          {/* 阶段轨道时间轴：6 节点水平分布 */}
          <div className="relative pt-1.5 pb-0.5">
            {/* 贯穿底线：居中在圆点中心高度 (6px padding-top + 11px 半径 = 17px) */}
            <div
              className="absolute top-[17px] h-[2px] -translate-y-1/2 rounded-full"
              style={{
                left: 'calc(100% / 12)',
                right: 'calc(100% / 12)',
                background: 'var(--line)',
              }}
            />
            {/* 已完成部分高亮线 */}
            <div
              className="absolute top-[17px] h-[2px] -translate-y-1/2 rounded-full transition-all duration-300"
              style={{
                left: 'calc(100% / 12)',
                width: `calc((100% - 100% / 6) * ${Math.min(1, Math.max(0, currentIdx / (STAGE_ORDER.length - 1)))})`,
                background: 'var(--accent)',
              }}
            />
            {/* 6 节点网格 */}
            <div className="relative grid grid-cols-6 items-start gap-0.5">
              {STAGE_ORDER.map((stage, i) => {
                const rank = stageRank(stage);
                const isPassed = rank < currentIdx;
                const isCurrent = race.stage === stage || (race.stage === 'repairing' && stage === 'building');
                const isReached = rank <= currentIdx;
                const isRunning = isCurrent && race.stage !== 'done' && !race.interrupted;

                return (
                  <div key={stage} className="flex flex-col items-center text-center">
                    {/* 节点微徽标 */}
                    <div
                      className={`relative z-10 flex h-[22px] w-[22px] items-center justify-center rounded-full text-[10px] font-semibold transition-all ${
                        isCurrent ? 'scale-110' : ''
                      }`}
                      style={{
                        background: isCurrent
                          ? 'var(--accent)'
                          : isPassed
                            ? 'var(--accent-soft)'
                            : 'var(--bg-input)',
                        color: isCurrent
                          ? '#fff'
                          : isPassed
                            ? 'var(--accent)'
                            : 'var(--ink-faint)',
                        border: isCurrent
                          ? '2px solid color-mix(in srgb, var(--accent) 35%, transparent)'
                          : '1px solid var(--line)',
                        boxShadow: isCurrent ? '0 0 10px color-mix(in srgb, var(--accent) 45%, transparent)' : 'none',
                      }}
                    >
                      {isPassed ? '✓' : i + 1}
                      {isRunning && <PlanetOrbit />}
                    </div>

                    {/* 节点文案：mt-2.5 预留充足垂直呼吸空间，彻底杜绝星芒与文字重叠 */}
                    <span
                      className={`mt-2.5 truncate text-[10.5px] leading-tight ${
                        isCurrent
                          ? 'font-bold text-accent'
                          : isReached
                            ? 'font-medium text-ink'
                            : 'text-ink-faint'
                      }`}
                      style={{ maxWidth: '100%' }}
                    >
                      {stageShortLabel(stage)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* 错误横幅（与桌面 RaceView 同语义）：错误正文 + 按窗口给「重选策略 /
            调整选手 / 重试当前阶段」；✕ 仅隐藏提示，恢复运行后投影自动清场。 */}
        {race.error && !errorDismissed && (
          <div
            className="mb-3 rounded-2xl px-3 py-2.5"
            style={{
              border: '1px solid color-mix(in srgb, var(--err) 40%, transparent)',
              background: 'color-mix(in srgb, var(--err) 6%, var(--bg-panel))',
            }}
          >
            <div className="flex items-start gap-1.5">
              <CircleAlert size={13} className="mt-[3px] shrink-0" style={{ color: 'var(--err)' }} />
              <span className="min-w-0 flex-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--err)' }}>
                {race.error}
              </span>
              <button
                type="button"
                onClick={() => setErrorDismissed(true)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition active:scale-90"
                style={{ color: 'var(--ink-faint)' }}
                aria-label={t('close')}
              >
                <X size={12} />
              </button>
            </div>
            {race.stage !== 'done' && (
              <div className="mt-2 flex gap-1.5">
                {/* 裁判出方案前被中止/报错 → 可反悔回选策略关口（而非按原策略重跑） */}
                {race.stage === 'judging' && race.adoptStrategy && !race.hasFinalPlan && (
                  <button
                    type="button"
                    onClick={() =>
                      void revokeRaceAdopt(race.id).then((ok) => {
                        if (!ok) showToast(t('raceDecisionError'));
                      })
                    }
                    className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98]"
                    style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                  >
                    <Undo2 size={12} /> {t('raceRevokeAdopt')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setTuneOpen(true)}
                  className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98]"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                >
                  <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
                </button>
                <button
                  type="button"
                  onClick={() => void resumeRace(race.id).then(() => showToast(t('racePageResume')))}
                  className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] font-semibold text-white transition active:scale-[0.98]"
                  style={{ background: 'var(--accent)' }}
                >
                  <RotateCcw size={12} /> {t('raceRetryStage')}
                </button>
              </div>
            )}
          </div>
        )}

        {/* 裁判决策闭环（采纳/批注/定稿；非 judging 阶段内部返回 null） */}
        <RaceDecisionCard key={race.id} race={race} onViewArtifact={openArtifact} onTune={() => setTuneOpen(true)} />

        {/* 审计卡（审计中/修复回环/未通过人工放行/通过；无审计相关态内部返回 null） */}
        <RaceAuditCard race={race} onViewArtifact={openArtifact} />

        {race.stage === 'done' ? (
          <div
            className="mb-3 rounded-2xl border px-3.5 py-2.5 text-[12px]"
            style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-ink">
                <span>{race.delivered ? '✓' : '—'}</span>
                <span>
                  {race.delivered
                    ? race.auditOverridden
                      ? t('raceSummaryDoneOverridden')
                      : t('raceSummaryDoneTitle')
                    : t('raceSummaryUndelivered')}
                </span>
              </span>
              {race.adoptStrategy && (
                <span className="text-[11px] text-ink-faint">
                  {t('raceStrategyLabel', { strategy: t(STRATEGY_KEYS[race.adoptStrategy] ?? race.adoptStrategy) })}
                </span>
              )}
            </div>
          </div>
        ) : null}

        {/* 产物 chips（方案/反驳/最终方案，点击看正文） */}
        {artifactChips.length > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">{t('raceArtifacts')}</div>
            <div className="flex flex-wrap gap-1.5">
              {artifactChips.map((c) => {
                const isFinal = c.kind === 'finalPlan';
                return (
                  <button
                    key={c.kind}
                    type="button"
                    onClick={() => openArtifact(c.kind, c.title)}
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition active:scale-95"
                    style={{
                      border: isFinal ? '1px solid color-mix(in srgb, var(--accent) 35%, transparent)' : '1px solid var(--line)',
                      background: isFinal ? 'var(--accent-soft)' : 'var(--bg-panel)',
                      color: isFinal ? 'var(--accent)' : 'var(--ink-soft)',
                    }}
                  >
                    {c.engine && <EngineIcon engine={c.engine} size={12} className="shrink-0 text-ink-faint" />}
                    <span>{c.title}</span>
                    {c.modelId && (
                      <span className="max-w-[80px] truncate font-mono text-[9.5px] opacity-60">
                        {c.modelId}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 参赛选手对决区 */}
        {racerRoles.length > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 flex items-center justify-between px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
              <span>{t('raceSectionRacers')}</span>
              {adoptedRacer && <span className="text-[10px] text-ink-faint">已采纳方案</span>}
            </div>
            <div className="space-y-2">
              {racerRoles.map((role) => {
                const view = race.roleViews[role];
                const cfg = race.roles[role];
                const hasSession = !!race.sessions[role];
                const status = race.stage === 'done' && hasSession ? 'finished' : laneStatus(view ?? { finished: false, active: false }, hasSession);
                const statusText =
                  status === 'finished' ? `${t('racePillFinished')} 🏁` : status === 'running' ? t('racePillRunningShort') : status === 'stopped' ? t('racePillStopped') : t('racePillWaiting');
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
                const isWinner = adoptedRacer === role;

                return (
                  <div
                    key={role}
                    onClick={() => {
                      setLaneLoading(true);
                      setLaneFailed(false);
                      setLaneRole(role);
                    }}
                    className="w-full cursor-pointer rounded-2xl border p-3 text-left transition active:scale-[0.99]"
                    style={{
                      borderColor: isWinner ? 'color-mix(in srgb, var(--accent) 30%, var(--line))' : 'var(--line)',
                      background: 'var(--bg-panel)',
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <RacerEngineBadge engine={cfg?.engine} status={status} />
                      <span className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
                        {t(ROLE_KEYS[role])}
                      </span>
                      {cfg?.modelId && (
                        <span className="truncate text-[10.5px] font-mono text-ink-faint max-w-[120px]">
                          {cfg.modelId}
                        </span>
                      )}
                      {isWinner && (
                        <span className="rounded px-1.5 py-0.5 text-[9.5px] font-medium text-accent" style={{ background: 'var(--accent-soft)' }}>
                          {t('raceWinnerBadge')}
                        </span>
                      )}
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
                      <div className="mt-1.5 truncate text-[11px] font-sans" style={{ color: 'var(--ink-soft)' }}>
                        {view.activity}
                      </div>
                    )}
                    {(view?.inputTokens != null || view?.outputTokens != null) && (
                      <div className="mt-1.5 inline-grid grid-cols-2 gap-x-4 font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↑</span>
                          <span>{(view.inputTokens ?? 0).toLocaleString()}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↓</span>
                          <span>{(view.outputTokens ?? 0).toLocaleString()}</span>
                        </span>
                      </div>
                    )}
                    <div className="mt-2 flex items-center justify-between border-t pt-1.5" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
                      <span className="text-[10.5px] text-ink-faint">
                        {status === 'running' ? t('raceLaneRunningAction') : t('raceLaneViewAction')}
                      </span>
                      <ArrowUpRight size={11} className="text-ink-faint shrink-0" />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 裁决与实施阶段区 */}
        {executionRoles.length > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
              <span>{t('raceSectionExecution')}</span>
            </div>
            <div className="space-y-2">
              {executionRoles.map((role) => {
                const view = race.roleViews[role];
                const cfg = race.roles[role];
                const hasSession = !!race.sessions[role];
                const status = race.stage === 'done' && hasSession ? 'finished' : laneStatus(view ?? { finished: false, active: false }, hasSession);
                const statusText =
                  status === 'finished' ? `${t('racePillFinished')} 🏁` : status === 'running' ? t('racePillRunningShort') : status === 'stopped' ? t('racePillStopped') : t('racePillWaiting');
                return (
                  <div
                    key={role}
                    onClick={() => {
                      setLaneLoading(true);
                      setLaneFailed(false);
                      setLaneRole(role);
                    }}
                    className="w-full cursor-pointer rounded-2xl border p-3 text-left transition active:scale-[0.99]"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
                  >
                    <div className="flex items-center gap-2">
                      <RacerEngineBadge engine={cfg?.engine} status={status} />
                      <span className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
                        {t(ROLE_KEYS[role])}
                      </span>
                      {cfg?.modelId && (
                        <span className="truncate text-[10.5px] font-mono text-ink-faint max-w-[120px]">
                          {cfg.modelId}
                        </span>
                      )}
                      <span className="ml-auto text-[10.5px]" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
                        {statusText}
                      </span>
                    </div>
                    {view?.activity && (
                      <div className="mt-1.5 truncate text-[11px] font-sans" style={{ color: 'var(--ink-soft)' }}>
                        {view.activity}
                      </div>
                    )}
                    {(view?.inputTokens != null || view?.outputTokens != null) && (
                      <div className="mt-1.5 inline-grid grid-cols-2 gap-x-4 font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↑</span>
                          <span>{(view.inputTokens ?? 0).toLocaleString()}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↓</span>
                          <span>{(view.outputTokens ?? 0).toLocaleString()}</span>
                        </span>
                      </div>
                    )}
                    <div className="mt-2 flex items-center justify-between border-t pt-1.5" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
                      <span className="text-[10.5px] text-ink-faint">
                        {status === 'running' ? t('raceLaneRunningAction') : t('raceLaneViewAction')}
                      </span>
                      <ArrowUpRight size={11} className="text-ink-faint shrink-0" />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 赛马统计卡（有数据才渲染） */}
        <RaceStatsCard race={race} />
      </div>

      {/* 单角色执行过程 Sheet */}
      <Sheet open={!!laneRole} onClose={() => setLaneRole(null)} dock>
        <div className="flex items-center justify-between px-4 pb-2 pt-3">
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
          {laneMessages.length > 0 ? (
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
          ) : laneLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
              <BrandSpinner size={14} color="var(--accent)" /> {t('racePageLaneMessages')}…
            </div>
          ) : laneFailed ? (
            <div className="flex flex-col items-center gap-2 py-10 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
              <span>{t('raceLaneLoadFailed')}</span>
              <button
                type="button"
                onClick={() => setLaneReloadNonce((n) => n + 1)}
                className="rounded-lg border px-3 py-1"
                style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
              >
                {t('raceRetry')}
              </button>
            </div>
          ) : (
            <div className="py-10 text-center text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('raceArtifactEmpty')}</div>
          )}
        </div>
      </Sheet>

      {/* 产物正文查看器（方案/反驳/最终方案） */}
      <RaceArtifactSheet
        raceId={raceId}
        kind={artifactKind}
        title={artifactTitle}
        roleConfig={artifactKind && race ? race.roles[artifactRoleOf(artifactKind)] : undefined}
        onClose={() => setArtifactKind(null)}
      />

      {/* 调整选手/裁判抽屉（改引擎/模型/思考深度，保存即生效） */}
      <RaceTuneSheet race={race} open={tuneOpen} onClose={() => setTuneOpen(false)} />
    </div>
  );
}
