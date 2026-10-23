/**
 * RacePage — 手机端赛马页（实况 + 中止/继续 + 裁判决策闭环）。
 * 纵向阶段 stepper + 纵向角色 lane cards；点击 lane 打开执行过程抽屉（RaceLaneSheet，与主对话同一条渲染管线）。
 * judging 阶段经 RaceDecisionCard 完成采纳/批注/定稿（与桌面 JudgePanel 同语义）；
 * 产物正文（方案/反驳/最终方案）走 race.artifact 按需拉取，RaceArtifactSheet 查看。
 * 数据源 = race.list/race.get 投影 + race.messages 按需拉取（tail 窗口）；
 * race.updated 推送到达后 remoteStore 自动 refreshRaces；页面打开期 2.5s 轮询投影、
 * 执行过程抽屉打开期 2s 轮询该角色消息（低延迟链路下的近实时，关闭即停）。
 */

import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowUpRight, CircleAlert, MessageSquare, Play, RotateCcw, Scissors, SlidersHorizontal, Square, Undo2, X } from 'lucide-react';

import { useI18nStore, useT } from '../i18n';
import { engineRoleModelLabel } from '@shared/claudeModelLabels';
import { useForeground } from '../hooks/useForeground';
import type { MobileMsgKey } from '../i18n/types';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { PlanetOrbit } from '../components/PlanetOrbit';
import RaceArtifactSheet from '../components/RaceArtifactSheet';
import RaceLaneSheet from '../components/RaceLaneSheet';
import RaceAuditCard from '../components/RaceAuditCard';
import RaceDecisionCard from '../components/RaceDecisionCard';
import RaceStatsCard from '../components/RaceStatsCard';
import RaceTuneSheet from '../components/RaceTuneSheet';
import { auditSummaryFallback, mobileMemberStatus, mobileRaceRolesForStage } from '../components/RaceStatusPill';
import { RACE_STAGE_ORDER, isTerminalStage, tuneableRolesForStage } from '@shared/race';
import { raceCircuitRank } from '@shared/raceRoleState';
import { fmtTokens } from '@shared/format';
import { formatRaceArtifactSnippet } from '@shared/selectionChips';
import type { RemoteRaceArtifactKind, RemoteRaceRole, RemoteRaceStage } from '../rpc/protocol';

/** 阶段轨道节点 = 共享阶段序去掉 `config`（未开跑的配置态不占赛道节点）。
 *  顺序唯一真源在 @shared/race 的 RACE_STAGE_ORDER，端内不再重定义。 */
const STAGE_ORDER: RemoteRaceStage[] = RACE_STAGE_ORDER.filter((stage) => stage !== 'config');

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

function laneStatus(
  view: { finished: boolean; active: boolean; status?: string },
  hasSession: boolean,
  interrupted?: boolean,
): 'running' | 'finished' | 'stopped' | 'waiting' {
  return mobileMemberStatus(view as never, hasSession, interrupted);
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
      {isRunning && <PlanetOrbit orbitRadius={14} starSizes={[3.2, 2.6, 2.0]} />}
      {status === 'stopped' && (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warn ring-1 ring-bg-panel" />
      )}
    </span>
  );
}

export default function RacePage({ raceId }: { raceId: string }): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const races = useRemoteStore((s) => s.races ?? []);
  const racesLoaded = useRemoteStore((s) => s.racesLoaded);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const loadRace = useRemoteStore((s) => s.loadRace);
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


  // 产物分组：每个选手独占一行（包含该选手的方案和反驳），交付产物（最终方案/审计）独立一行。
  const artifactGroups = useMemo(() => {
    const art: Record<string, boolean | undefined> = race?.artifacts ?? {};
    type ChipItem = {
      kind: RemoteRaceArtifactKind;
      title: string;
      engine?: string;
      modelId?: string;
    };
    const racerRows: { role: RemoteRaceRole; letter: 'A' | 'B' | 'C'; chips: ChipItem[] }[] = [];

    for (const letter of ['A', 'B', 'C'] as const) {
      const role = `racer${letter}` as const;
      const cfg = race?.roles[role];
      if (!cfg) continue;

      const chips: ChipItem[] = [];
      const planKind = `plan${letter}` as RemoteRaceArtifactKind;
      const rebuttalKind = `rebuttal${letter}` as RemoteRaceArtifactKind;

      if (art[planKind]) {
        chips.push({
          kind: planKind,
          title: t('raceArtifactPlan', { letter }),
          engine: cfg.engine,
          modelId: cfg.modelId,
        });
      }
      if (art[rebuttalKind]) {
        chips.push({
          kind: rebuttalKind,
          title: t('raceArtifactRebuttal', { letter }),
          engine: cfg.engine,
          modelId: cfg.modelId,
        });
      }

      if (chips.length > 0) {
        racerRows.push({ role, letter, chips });
      }
    }

    const deliveryChips: ChipItem[] = [];
    // AI 初审意见也是本场产出物（采纳后依然可回看全文，2026-09-30 报障）：
    // 正文走 race.artifact kind='preJudgeDetail'，与桌面「详情」弹窗同源。
    if (race?.preJudgeRecommendation) {
      const cfg = race.roles.preJudge;
      deliveryChips.push({
        kind: 'preJudgeDetail',
        title: t('racePreJudgeDetail'),
        engine: cfg?.engine,
        modelId: cfg?.modelId,
      });
    }
    if (race?.hasFinalPlan) {
      const cfg = race.roles.judge;
      deliveryChips.push({ kind: 'finalPlan', title: t('raceFinalPlanTitle'), engine: cfg?.engine, modelId: cfg?.modelId });
    }
    if (race?.audit?.hasBody) {
      const cfg = race.roles.auditor;
      deliveryChips.push({ kind: 'audit', title: t('raceAuditReport'), engine: cfg?.engine, modelId: cfg?.modelId });
    }

    const totalCount = racerRows.reduce((sum, r) => sum + r.chips.length, 0) + deliveryChips.length;
    return { racerRows, deliveryChips, totalCount };
  }, [race, t, locale]);

  const openArtifact = (kind: RemoteRaceArtifactKind, title: string): void => {
    setArtifactTitle(title);
    setArtifactKind(kind);
  };
  const renderArtifactChip = (c: {
    kind: RemoteRaceArtifactKind;
    title: string;
    engine?: string;
    modelId?: string;
  }): JSX.Element => {
    const isFinal = c.kind === 'finalPlan';
    return (
      <button
        key={c.kind}
        type="button"
        onClick={() => openArtifact(c.kind, c.title)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition active:scale-95 text-left box-border"
        style={{
          border: isFinal ? '1px solid color-mix(in srgb, var(--accent) 35%, transparent)' : '1px solid var(--line)',
          background: isFinal ? 'var(--accent-soft)' : 'var(--bg-panel)',
          color: isFinal ? 'var(--accent)' : 'var(--ink-soft)',
        }}
      >
        {c.engine && <EngineIcon engine={c.engine} size={12} className="shrink-0 text-ink-faint" />}
        <span className="shrink-0">{c.title}</span>
        {c.modelId && (
          <span className="min-w-0 flex-1 truncate font-mono text-[9.5px] opacity-60">
            {engineRoleModelLabel(c.engine, c.modelId, race?.modelLabels, locale, { short: true })}
          </span>
        )}
      </button>
    );
  };


  /** 审计正文的本地摘要兜底（网络在途/失败时首帧即有内容可用）。
   *  正文经 race.artifact 拉取；摘要在客户端按自身语言生成 —— 主进程只回正文，
   *  不合成用户可见文案（手机端 locale 由设备决定，服务端无从得知）。 */
  const artifactFallbackText = useMemo(
    () => (artifactKind === 'audit' ? auditSummaryFallback(race?.audit, t) : undefined),
    [artifactKind, race, t],
  );
  // 页面打开期间投影轮询 2.5s（低延迟链路下近实时；race.updated 推送仍是主通道）。
  useEffect(() => {
    void loadRace(raceId);
    void refreshRaces();
    // 隐藏期不轮询（同 HomePage：不可见时的 2.5s 轮询没有消费者）。
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void refreshRaces();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [raceId, loadRace, refreshRaces]);

  // 锁屏/切后台回前台时立即补拉（三通道，含飞行模式恢复的 online），
  // 避免 iOS 挂起定时器造成短暂「不存在」空态。
  useForeground(() => {
    void loadRace(raceId);
    void refreshRaces();
  });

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
  // 进度秩（已到达语义）：repairing 视作已到审计段 —— 修复意味着审计跑过并判了 FAIL。
  const currentIdx = raceCircuitRank(race.stage);
  // 进度线画到「当前节点」而非「已达秩」：修复回环中审计节点已到达（秩 4），
  // 但当前节点回到执行（秩 3），线不该越过执行（与桌面 RaceCircuit 连线同口径）。
  const fillIdx = race.stage === 'repairing' ? raceCircuitRank('building') : currentIdx;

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

  // 引用产物到宿主对话：snippet 追加进草稿并跳回该会话（与输入框 pill 的引用同语义）。
  const handleQuoteArtifact = (text: string, artifactTitle: string): void => {
    if (!parentSession) return;
    const snippet = formatRaceArtifactSnippet(artifactTitle, text);
    const cur = useRemoteStore.getState().drafts[parentSession.id] ?? '';
    useRemoteStore.getState().setDraft(parentSession.id, cur ? `${cur}\n\n${snippet}\n` : `${snippet}\n`);
    showToast(t('raceQuotedToChat'));
    location.hash = `#session/${parentSession.id}`;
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
        {!isTerminalStage(race.stage) && (
          <button
            type="button"
            onClick={() => {
              if (race.interrupted) void resumeRace(race.id).then(() => showToast(t('racePageResume')));
              else void stopRace(race.id).then(() => showToast(t('racePageStop')));
            }}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition active:scale-90 ${
              race.interrupted
                ? 'text-accent active:bg-accent/10'
                : 'text-ink-faint active:text-err active:bg-err/10 hover:text-ink-soft'
            }`}
            aria-label={race.interrupted ? t('racePageResume') : t('racePageStop')}
            title={race.interrupted ? t('racePageResume') : t('racePageStop')}
          >
            {race.interrupted ? <Play size={14} className="translate-x-[0.5px]" /> : <Square size={12} fill="currentColor" />}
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
                width: `calc((100% - 100% / 6) * ${Math.min(1, Math.max(0, fillIdx / (STAGE_ORDER.length - 1)))})`,
                background: 'var(--accent)',
              }}
            />
            {/* 6 节点网格 */}
            <div className="relative grid grid-cols-6 items-start gap-0.5">
              {STAGE_ORDER.map((stage, i) => {
                const rank = raceCircuitRank(stage);
                const isPassed = rank < currentIdx;
                const isCurrent = race.stage === stage || (race.stage === 'repairing' && stage === 'building');
                // 回环进行中：审计节点已跑过且判了 FAIL —— 既不是「未达」（灰），
                // 也不是「已完成」（✓），用回环色如实表达（与桌面 RaceCircuit 同口径）。
                const isLooping = race.stage === 'repairing' && stage === 'auditing';
                const isReached = rank <= currentIdx;
                const isRunning = isCurrent && !isTerminalStage(race.stage) && !race.interrupted;

                return (
                  <div key={stage} className="flex flex-col items-center text-center">
                    {/* 节点微徽标 */}
                    <div
                      className={`relative z-10 flex h-[22px] w-[22px] items-center justify-center rounded-full text-[10px] font-semibold transition-all ${
                        isCurrent || isLooping ? 'scale-110' : ''
                      }`}
                      style={{
                        background: isLooping
                          ? 'color-mix(in srgb, var(--err) 12%, transparent)'
                          : isCurrent
                            ? 'var(--accent)'
                            : isPassed
                              ? 'var(--accent-soft)'
                              : 'var(--bg-input)',
                        color: isLooping
                          ? 'var(--err)'
                          : isCurrent
                            ? '#fff'
                            : isPassed
                              ? 'var(--accent)'
                              : 'var(--ink-faint)',
                        border: isLooping
                          ? '1px solid var(--err)'
                          : isCurrent
                            ? '2px solid color-mix(in srgb, var(--accent) 35%, transparent)'
                            : '1px solid var(--line)',
                        boxShadow: isCurrent ? '0 0 10px color-mix(in srgb, var(--accent) 45%, transparent)' : 'none',
                      }}
                    >
                      {isPassed && !isCurrent ? '✓' : i + 1}
                      {isRunning && <PlanetOrbit />}
                    </div>

                    {/* 节点文案：mt-2.5 预留充足垂直呼吸空间，彻底杜绝星芒与文字重叠 */}
                    <span
                      className={`mt-2.5 truncate text-[10.5px] leading-tight ${
                        isLooping
                          ? 'font-bold'
                          : isCurrent
                            ? 'font-bold text-accent'
                            : isReached
                              ? 'font-medium text-ink'
                              : 'text-ink-faint'
                      }`}
                      style={{ maxWidth: '100%', color: isLooping ? 'var(--err)' : undefined }}
                    >
                      {stageShortLabel(stage)}
                    </span>
                  </div>
                );
              })}
            </div>
            {/* 修复回环支线（审计 → 执行 的折返）：与桌面 RaceCircuit 同构、
                同几何（执行=第 4 格中心 58.33%、审计=第 5 格中心 75%）。
                手机端无回看，故仅作展示：虚线弧 + 轮次标注。 */}
            {(race.repairRound > 0 || race.stage === 'repairing') && (
              <div className="relative mt-0.5 h-8">
                <div
                  className={`absolute flex flex-col items-center ${race.stage === 'repairing' ? 'race-repair-loop--live' : ''}`}
                  style={{ left: 'calc(100% / 12 * 7)', width: 'calc(100% / 6)' }}
                >
                  <div
                    className="h-2.5 w-full rounded-b-[10px]"
                    style={{
                      borderLeft: `1px dashed ${race.stage === 'repairing' ? 'var(--err)' : 'var(--line)'}`,
                      borderRight: `1px dashed ${race.stage === 'repairing' ? 'var(--err)' : 'var(--line)'}`,
                      borderBottom: `1px dashed ${race.stage === 'repairing' ? 'var(--err)' : 'var(--line)'}`,
                    }}
                  />
                  <span
                    className="mt-0.5 whitespace-nowrap text-[9.5px]"
                    style={{ color: race.stage === 'repairing' ? 'var(--err)' : 'var(--ink-faint)' }}
                  >
                    {t('raceRepairLoopShort', { n: race.repairRound })}
                  </span>
                </div>
              </div>
            )}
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
            {!isTerminalStage(race.stage) && (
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

        {/* 干净重启打断态（interrupted 且无 error）的「调整角色」入口：错误横幅的
            入口门在 `race.error` 上，重启后 error 为空 → 够不着，只能沿用原角色
            重跑（2026-10-05 用户报障：审计阶段被打断后换不了审计员）。门 =
            `有可调角色 && interrupted && (!error || errorDismissed)`，单一真源
            tuneableRolesForStage（与 RaceTuneSheet 可调集合、编排器 updateRole 同
            口径）覆盖全部环节；与桌面 RaceView 打断横幅同门。错误横幅可见时本横幅
            让位（`!error`），被用户 ✕ 关掉后由本横幅接管（`errorDismissed`）—— 否则
            dismiss 后错误横幅与本横幅同时隐藏，换角色入口全灭（与桌面 dismiss 后
            打断横幅接管的行为对齐）。健康运行中（未打断）不显示，避免误杀在飞回合。 */}
        {tuneableRolesForStage(race.stage, race.eliminated).length > 0 &&
          race.interrupted &&
          (!race.error || errorDismissed) && (
          <div
            className="mb-3 flex items-center gap-2 rounded-2xl px-3 py-2"
            style={{
              border: '1px solid color-mix(in srgb, var(--warn) 40%, transparent)',
              background: 'color-mix(in srgb, var(--warn) 6%, var(--bg-panel))',
            }}
          >
            <span className="min-w-0 flex-1 text-[11.5px]" style={{ color: 'var(--warn)' }}>
              {t('raceTuneInterruptedHint')}
            </span>
            <button
              type="button"
              onClick={() => setTuneOpen(true)}
              className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl px-3 text-[11.5px] font-medium transition active:scale-[0.98]"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
            >
              <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
            </button>
          </div>
        )}

        {/* 裁判决策闭环（采纳/批注/定稿；非 judging 阶段内部返回 null） */}
        <RaceDecisionCard key={race.id} race={race} onViewArtifact={openArtifact} onTune={() => setTuneOpen(true)} />

        {/* 审计卡（审计中/修复回环/未通过人工放行/通过；无审计相关态内部返回 null） */}
        <RaceAuditCard race={race} onViewArtifact={openArtifact} onOpenLane={setLaneRole} />

        {isTerminalStage(race.stage) ? (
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

        {/* 产物区：每选手占一行（方案 + 反驳），交付产物独立一行 */}
        {artifactGroups.totalCount > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
              {t('raceArtifacts')}
            </div>
            <div className="space-y-1.5">
              {artifactGroups.racerRows.map((row) => (
                <div key={row.role} data-racer-row={row.letter} className="grid grid-cols-2 gap-1.5">
                  {row.chips.map((c) => renderArtifactChip(c))}
                </div>
              ))}
              {artifactGroups.deliveryChips.length > 0 && (
                <div className="grid grid-cols-2 gap-1.5">
                  {artifactGroups.deliveryChips.map((c) => renderArtifactChip(c))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 参赛选手对决区 */}
        {racerRoles.length > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
              <span>{t('raceSectionRacers')}</span>
            </div>
            <div className="space-y-2">
              {racerRoles.map((role) => {
                const view = race.roleViews[role];
                const cfg = race.roles[role];
                const hasSession = !!race.sessions[role];
                const status = isTerminalStage(race.stage) && hasSession && !view?.failed ? 'finished' : laneStatus(view ?? { finished: false, active: false }, hasSession, race.interrupted);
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
                    onClick={() => setLaneRole(role)}
                    className="w-full cursor-pointer rounded-2xl border p-3 text-left transition active:scale-[0.99]"
                    style={{
                      borderColor: isWinner ? 'color-mix(in srgb, var(--accent) 30%, var(--line))' : 'var(--line)',
                      background: 'var(--bg-panel)',
                    }}
                  >
                    <div className="flex items-baseline gap-2">
                      <span className="self-center shrink-0">
                        <RacerEngineBadge engine={cfg?.engine} status={status} />
                      </span>
                      <span className="shrink-0 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
                        {t(ROLE_KEYS[role])}
                      </span>
                      {/* 型号名吸收全部剩余宽度、只在真正放不下时才省略：
                          同排其余项一律 shrink-0（旧版硬封顶 120px，右侧还有
                          余量也照样打省略号）。 */}
                      {cfg?.modelId && (
                        <span className="min-w-0 truncate text-[10.5px] font-mono text-ink-faint">
                          {engineRoleModelLabel(cfg.engine, cfg.modelId, race.modelLabels, locale, { short: true })}
                        </span>
                      )}
                      {isWinner && (
                        <span className="shrink-0 self-center rounded px-1.5 py-0.5 text-[9.5px] font-medium text-accent" style={{ background: 'var(--accent-soft)' }}>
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
                      <span className="ml-auto shrink-0 self-center whitespace-nowrap text-[10.5px]" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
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
                          <span>{fmtTokens(view.inputTokens)}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↓</span>
                          <span>{fmtTokens(view.outputTokens)}</span>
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
                const status = isTerminalStage(race.stage) && hasSession && !view?.failed ? 'finished' : laneStatus(view ?? { finished: false, active: false }, hasSession, race.interrupted);
                const statusText =
                  status === 'finished' ? `${t('racePillFinished')} 🏁` : status === 'running' ? t('racePillRunningShort') : status === 'stopped' ? t('racePillStopped') : t('racePillWaiting');
                return (
                  <div
                    key={role}
                    onClick={() => setLaneRole(role)}
                    className="w-full cursor-pointer rounded-2xl border p-3 text-left transition active:scale-[0.99]"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
                  >
                    <div className="flex items-baseline gap-2">
                      <span className="self-center shrink-0">
                        <RacerEngineBadge engine={cfg?.engine} status={status} />
                      </span>
                      <span className="shrink-0 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
                        {t(ROLE_KEYS[role])}
                      </span>
                      {/* 型号名吸收全部剩余宽度、只在真正放不下时才省略：
                          同排其余项一律 shrink-0（旧版硬封顶 120px，右侧还有
                          余量也照样打省略号）。 */}
                      {cfg?.modelId && (
                        <span className="min-w-0 truncate text-[10.5px] font-mono text-ink-faint">
                          {engineRoleModelLabel(cfg.engine, cfg.modelId, race.modelLabels, locale, { short: true })}
                        </span>
                      )}
                      <span className="ml-auto shrink-0 self-center whitespace-nowrap text-[10.5px]" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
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
                          <span>{fmtTokens(view.inputTokens)}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↓</span>
                          <span>{fmtTokens(view.outputTokens)}</span>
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

      {/* 单角色执行过程抽屉：与主对话同一条渲染管线（StreamItems），
          角色消息轮询 / 贴底跟随 / 审批应答都收在 RaceLaneSheet 内。 */}
      <RaceLaneSheet raceId={raceId} race={race} role={laneRole} onClose={() => setLaneRole(null)} />

      {/* 产物正文查看器（方案/反驳/最终方案） */}
      <RaceArtifactSheet
        raceId={raceId}
        kind={artifactKind}
        title={artifactTitle}
        roleConfig={artifactKind && race ? race.roles[artifactRoleOf(artifactKind)] : undefined}
        modelLabels={race?.modelLabels}
        fallbackText={artifactFallbackText}
        onQuote={parentSession ? handleQuoteArtifact : undefined}
        onClose={() => setArtifactKind(null)}
      />

      {/* 调整选手/裁判抽屉（改引擎/模型/思考深度，保存即生效） */}
      <RaceTuneSheet race={race} open={tuneOpen} onClose={() => setTuneOpen(false)} />
    </div>
  );
}
