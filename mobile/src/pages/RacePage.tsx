/**
 * RacePage — 手机端赛马页（实况 + 中止/继续 + 裁判决策闭环）。
 * 纵向阶段 stepper + 纵向角色 lane cards；点击 lane 打开执行过程抽屉（RaceLaneSheet，与主对话同一条渲染管线）。
 * judging 阶段经 RaceDecisionCard 完成采纳/批注/定稿（与桌面 JudgePanel 同语义）；
 * 产物正文（方案/反驳/最终方案）走 race.artifact 按需拉取，RaceArtifactSheet 查看。
 * 数据源 = race.list/race.get 投影 + race.messages 按需拉取（tail 窗口）；
 * race.updated 推送到达后 remoteStore 自动 refreshRaces；页面打开期 2.5s 轮询投影、
 * 执行过程抽屉打开期 2s 轮询该角色消息（低延迟链路下的近实时，关闭即停）。
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowLeft, CircleAlert, Maximize2, Play, RotateCcw, Scissors, SlidersHorizontal, Square, Undo2, X } from 'lucide-react';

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
import { RaceRoleElapsed } from '../components/RaceRoleElapsed';
import RaceStatsCard from '../components/RaceStatsCard';
import RaceTuneSheet from '../components/RaceTuneSheet';
import { artifactRoleOf, auditSummaryFallback, buildMobileRaceArtifactSelection, mobileRoleDisplayText } from '../components/RaceStatusPill';
import { RACE_STAGE_ORDER, isTerminalStage, type RaceRole, type RaceStage } from '@shared/race';
import type { RaceMemberStatus } from '@shared/raceMemberStatus';
import { raceCircuitRank, resolveRaceRoleDisplayStatus } from '@shared/raceRoleState';
import {
  pitRolesForStageView,
  resolveRaceAdoptRacer,
  resolveRaceSurfaceActions,
  summarizeRaceSteerBadges,
} from '@shared/raceViewModel';
import { fmtCost, fmtTokens } from '@shared/format';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';

/** 阶段轨道节点 = 共享阶段序去掉 `config`（未开跑的配置态不占赛道节点）。
 *  顺序唯一真源在 @shared/race 的 RACE_STAGE_ORDER，端内不再重定义。 */
const STAGE_ORDER: RaceStage[] = RACE_STAGE_ORDER.filter((stage) => stage !== 'config');

const ROLE_KEYS: Record<RaceRole, MobileMsgKey> = {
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

const STAGE_KEYS: Record<RaceStage, MobileMsgKey> = {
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
const EMPTY_ROLES: RaceRole[] = [];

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

/** 角色卡动作钮（停止/重试/换角色）：触屏无 hover 必须常驻（契约 346），
 *  28px 热区；stopPropagation 防触发整卡的「打开执行过程」。 */
function RoleActionButton({
  label,
  onClick,
  danger = false,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition active:scale-90 ${
        danger ? 'text-ink-faint active:bg-err/10 active:text-err' : 'text-ink-faint active:bg-bg-hover active:text-ink'
      }`}
    >
      {children}
    </button>
  );
}
/** 角色卡预估费用：紧随 token 数量。
 *  - `≈` = 估算值；`≥` = 有模型未匹配费率，仅报下限；金额恒由主进程下发 USD，
 *    端内按设置币种折算（与用量页 / 赛马统计卡同口径，契约 376）。
 *  - `fmtCost` 已用 `<¥0.07` / `<$0.01` 表达极小额时**不再叠前缀**，否则会拼成
 *    `≈<¥0.07` 这种双重比较符。 */
function RoleCost({
  costUsd,
  costPartial,
  currency,
  cnyRate,
}: {
  costUsd?: number;
  costPartial?: boolean;
  currency: 'usd' | 'cny';
  cnyRate: number;
}): JSX.Element | null {
  if (!((costUsd ?? 0) > 0)) return null;
  const text = fmtCost(costUsd ?? 0, currency, cnyRate);
  const mark = costPartial ? '≥' : text.startsWith('<') ? '' : '≈';
  return (
    <span data-testid="race-role-cost" className="inline-flex items-center gap-1 whitespace-nowrap">
      {mark && <span className="font-semibold text-ink-soft">{mark}</span>}
      <span>{text}</span>
    </span>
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
  const race = useRemoteStore((s) => s.raceViewModels?.[raceId]);
  const racesLoaded = useRemoteStore((s) => s.racesLoaded);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const loadRace = useRemoteStore((s) => s.loadRace);
  const stopRace = useRemoteStore((s) => s.stopRace);
  const stopRaceRole = useRemoteStore((s) => s.stopRaceRole);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const eliminateRacer = useRemoteStore((s) => s.eliminateRacer);
  const retryRacer = useRemoteStore((s) => s.retryRacer);
  const revokeRaceAdopt = useRemoteStore((s) => s.revokeRaceAdopt);
  const showToast = useRemoteStore((s) => s.showToast);
  const sessions = useRemoteStore((s) => s.sessions);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  // 角色卡费用展示币种：与用量页 / 赛马统计卡同口径（主进程按费率表算 USD，
  // 展示层只做币种折算，费率表恒不外发 —— 契约 376）。
  const raceSettings = useRemoteStore((s) => s.settings);
  const currency = (raceSettings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = raceSettings?.cnyRate ?? 7.2;

  useEffect(() => {
    if (!sessionsLoaded) void refreshSessions();
  }, [sessionsLoaded, refreshSessions]);
  const [laneRole, setLaneRole] = useState<RaceRole | null>(null);
  const [artifactKind, setArtifactKind] = useState<RemoteRaceArtifactKind | null>(null);
  const [artifactTitle, setArtifactTitle] = useState('');
  const [tuneOpen, setTuneOpen] = useState(false);
  // 从角色卡/执行过程抽屉进入时预聚焦该角色（RaceTuneSheet focusRole）；
  // 顶栏总控为全角色（可提前配置后续环节）。
  const [tuneRole, setTuneRole] = useState<RaceRole | null>(null);
  const [tuneOverall, setTuneOverall] = useState(false);
  const openTuneFor = (role?: RaceRole): void => {
    setTuneRole(role ?? null);
    setTuneOverall(false);
    setTuneOpen(true);
  };
  const openTuneOverall = (): void => {
    setTuneRole(null);
    setTuneOverall(true);
    setTuneOpen(true);
  };
  const closeTune = (): void => {
    setTuneOpen(false);
    setTuneRole(null);
    setTuneOverall(false);
  };
  // 错误横幅手动关闭（仅隐藏提示；重试入口仍在横幅/泳道重试钮上），
  // 换一场赛马或错误内容变化时自动复位。
  const [errorDismissed, setErrorDismissed] = useState(false);

  useEffect(() => {
    setErrorDismissed(false);
  }, [raceId, race?.error, race?.updatedAt]);
  // 顶栏中止二段确认：点击进入 3s 武装态，再次点击执行中止；3s 未确认自动复位。
  const [stopArmed, setStopArmed] = useState(false);
  useEffect(() => {
    if (!stopArmed) return;
    const timer = window.setTimeout(() => setStopArmed(false), 3000);
    return () => window.clearTimeout(timer);
  }, [stopArmed]);
  useEffect(() => {
    setStopArmed(false);
  }, [raceId, race?.interrupted]);
  const parentSession = useMemo(
    () => (race?.parentSessionId ? sessions.find((s) => s.id === race.parentSessionId) : undefined),
    [sessions, race?.parentSessionId],
  );
  const adoptedRacer = useMemo(() => resolveRaceAdoptRacer(race), [race]);


  // 产物分组：每个选手独占一行（包含该选手的方案和反驳），交付产物（最终方案/审计）独立一行。
  const artifactGroups = useMemo(() => {
    const art: Record<string, boolean | undefined> = race?.artifacts ?? {};
    type ChipItem = {
      kind: RemoteRaceArtifactKind;
      title: string;
      engine?: string;
      modelId?: string;
    };
    const racerRows: { role: RaceRole; letter: 'A' | 'B' | 'C'; chips: ChipItem[] }[] = [];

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
  const roles = race ? pitRolesForStageView(race, race.stage) : EMPTY_ROLES;
  const racerRoles = useMemo(
    () => roles.filter((r) => r === 'racerA' || r === 'racerB' || r === 'racerC'),
    [roles],
  );
  const executionRoles = useMemo(
    () =>
      roles
        .filter((r) => r !== 'racerA' && r !== 'racerB' && r !== 'racerC')
        // 初审产出推荐后（含 auto 自动采纳）角色卡退场：结论已固定在决策卡横幅与
        // 产物区「初审详情」芯片，再留一张同源卡只是重复（2026-10-27 用户裁决）。
        // 初审**失败**（无推荐、preJudgeSettled）必须保留，停止态要如实可见。
        .filter((r) => !(race?.stage === 'judging' && r === 'preJudge' && !!race?.preJudgeRecommendation)),
    [roles, race?.stage, race?.preJudgeRecommendation],
  );
  const hasRacerC = Boolean(race?.roles.racerC);
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'mobile', errorDismissed }) : null;
  const steerBadges = useMemo(() => (race ? summarizeRaceSteerBadges(race) : {}), [race]);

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
  // 进度秩（已到达语义）：circuitRank 在 repairing 阶段等于 auditing（4），而进度条
  // 画到「当前节点」building（3）而非越过到审计（与桌面 RaceCircuit 连线同口径）。
  const currentIdx = race.circuitRank;
  const fillIdx = race.stage === 'repairing' ? raceCircuitRank('building') : currentIdx;

  const stageShortLabel = (stage: RaceStage): string => {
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
  const goBack = (): void => {
    if (parentSession) {
      location.hash = `#session/${parentSession.id}`;
    } else {
      location.hash = '#home';
    }
  };

  // 单角色停止 / 重试（与顶栏「中止」= 整场 aborted 严格解耦）：
  // 角色卡与执行过程抽屉共用同一对动作，避免两处各写一套判定。
  const stopRoleTurn = (role: RaceRole): void => {
    void stopRaceRole(race.id, role).then((ok) => {
      if (!ok) showToast(t('raceDecisionError'));
    });
  };
  const retryRoleTurn = (role: RaceRole): void => {
    const isRacer = role === 'racerA' || role === 'racerB' || role === 'racerC';
    if (isRacer) {
      void retryRacer(race.id, role).then((ok) => {
        if (!ok) showToast(t('raceDecisionError'));
      });
      return;
    }
    // 非选手角色没有单角色补跑通道：重试 = 重跑当前阶段（resume 阶段调度，
    // 与桌面 AuditCard / JudgePanel 的 ↻ 同语义）。
    void resumeRace(race.id).catch(() => showToast(t('raceDecisionError')));
  };

  // 引用产物到宿主对话：构造 race_artifact 魔法贴注入草稿并跳回该会话（与桌面同构）。
  const handleQuoteArtifact = (text: string, artifactTitle: string, quotedKind?: RemoteRaceArtifactKind): void => {
    if (!parentSession || !race) return;
    const k = quotedKind ?? artifactKind ?? 'finalPlan';
    const sel = buildMobileRaceArtifactSelection(race, k, text, t, artifactTitle);
    useRemoteStore.getState().addDraftSelection(parentSession.id, sel);
    showToast(t('raceQuotedToChat'));
    location.hash = `#session/${parentSession.id}`;
  };

  // 产物区（顺序由 rolesFirst 决定：执行期在角色区之后，完赛期在最前）。
  const rolesFirst = !isTerminalStage(race.stage);
  const artifactsSection = artifactGroups.totalCount > 0 && (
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
  );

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
        {/* 整场总控（契约 350 全局档）：全角色一次可调，允许提前配置后续环节。
            与桌面顶栏同位——中止/继续左侧，两者都是顶栏操作区。 */}
        {surface?.topbar.canTuneOverall && (
          <button
            type="button"
            onClick={openTuneOverall}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink"
            aria-label={t('raceTuneAdjustGlobal')}
            title={t('raceTuneAdjustGlobal')}
          >
            <SlidersHorizontal size={15} />
          </button>
        )}
        {surface?.topbar.canStopRace && (
          <button
            type="button"
            onClick={() => {
              if (race.interrupted) {
                setStopArmed(false);
                setErrorDismissed(false);
                void resumeRace(race.id).then(() => {
                  const latest = useRemoteStore.getState().raceViewModels?.[race.id];
                  if (!latest || !latest.interrupted) showToast(t('racePageResume'));
                });
              } else if (stopArmed) {
                setStopArmed(false);
                void stopRace(race.id).then(() => showToast(t('racePageStop')));
              } else {
                setStopArmed(true);
              }
            }}
            className={`flex h-8 shrink-0 items-center justify-center transition active:scale-90 ${
              race.interrupted
                ? 'w-8 rounded-full text-accent active:bg-accent/10'
                : stopArmed
                  ? 'gap-1 rounded-full px-2.5 text-[11px] font-medium'
                  : 'w-8 rounded-full text-ink-faint active:text-err active:bg-err/10 hover:text-ink-soft'
            }`}
            style={
              !race.interrupted && stopArmed
                ? { background: 'var(--err)', color: '#fff' }
                : undefined
            }
            aria-label={race.interrupted ? t('racePageResume') : stopArmed ? t('racePageStopArmed') : t('racePageStop')}
            title={race.interrupted ? t('racePageResume') : stopArmed ? t('racePageStopArmed') : t('racePageStop')}
          >
            {race.interrupted ? (
              <Play size={14} className="translate-x-[0.5px]" />
            ) : stopArmed ? (
              <>
                <Square size={10} fill="currentColor" />
                <span>{t('racePageStopArmed')}</span>
              </>
            ) : (
              <Square size={12} fill="currentColor" />
            )}
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {/* 所属对话面包屑已移除（2026-10-27 用户裁决）：左上角返回键本身就是
            「返回对话」，第二行再挂一条同义入口属重复占位。 */}
        {/* 现代赛道阶段仪表板（Horizontal Circuit Stage Board） */}
        <div
          className="mb-3 rounded-2xl border px-3.5 py-3 shadow-sm"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
        >

          {/* 阶段轨道时间轴：6 节点水平分布 */}
          <div className="relative isolate pt-1.5 pb-0.5">
            {/* 贯穿底线：居中在圆点中心高度 (6px padding-top + 11px 半径 = 17px) */}
            <div
              className="absolute top-[17px] z-0 h-[2px] -translate-y-1/2 rounded-full"
              style={{
                left: 'calc(100% / 12)',
                right: 'calc(100% / 12)',
                background: 'var(--line)',
              }}
            />
            {/* 已完成部分高亮线 */}
            <div
              className="absolute top-[17px] z-0 h-[2px] -translate-y-1/2 rounded-full transition-all duration-300"
              style={{
                left: 'calc(100% / 12)',
                width: `calc((100% - 100% / 6) * ${Math.min(1, Math.max(0, fillIdx / (STAGE_ORDER.length - 1)))})`,
                background: 'var(--accent)',
              }}
            />
            {/* 6 节点网格 */}
            <div className="relative z-10 grid grid-cols-6 items-start gap-0.5">
              {STAGE_ORDER.map((stage, i) => {
                const rank = raceCircuitRank(stage);
                const isPassed = rank < currentIdx;
                const isCurrent = race.stage === stage || (race.stage === 'repairing' && stage === 'building');
                // 回环进行中：审计节点已跑过且判了 FAIL —— 既不是「未达」（灰），
                // 也不是「已完成」（✓），用回环色如实表达（与桌面 RaceCircuit 同口径）。
                const isLooping = race.stage === 'repairing' && stage === 'auditing';
                const isReached = rank <= currentIdx;
                const isRunning = isCurrent && !isTerminalStage(race.stage) && !race.interrupted;
                const stageBadge =
                  stage === 'building'
                    ? steerBadges.building
                    : stage === 'auditing'
                      ? steerBadges.auditing
                      : undefined;

                return (
                  <div key={stage} className="flex flex-col items-center text-center">
                    {/* 节点微徽标：将星轨拆为非缩放兄弟节点，避免 scale-110/阴影与动态 SVG 合成层冲突导致圆片丢失 */}
                    <div className="relative z-10 flex h-[22px] w-[22px] items-center justify-center">
                      <div
                        className={`relative z-10 flex h-[22px] w-[22px] items-center justify-center rounded-full text-[10px] font-semibold transition-colors ${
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
                      </div>
                      {isRunning && <PlanetOrbit orbitRadius={15} className="z-20" />}
                      {stageBadge && stageBadge.count > 0 && (
                        <span
                          data-race-circuit-steer-badge={stage}
                          className="absolute -right-2 -top-1.5 z-30 flex h-3.5 min-w-[14px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none text-white shadow-sm"
                          style={{ background: stageBadge.returned ? 'var(--warn)' : 'var(--accent)' }}
                        >
                          {stageBadge.count}
                        </span>
                      )}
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

        {/* 错误横幅（动作裁决由 resolveRaceSurfaceActions 统一收口）：✕ 仅隐藏提示。 */}
        {surface?.banner.showError && race.error && (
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
                {surface.banner.showRevokeAdopt && (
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
                {surface.banner.showTuneStage && (
                  <button
                    type="button"
                    onClick={() => openTuneFor()}
                    className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] transition active:scale-[0.98]"
                    style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                  >
                    <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setErrorDismissed(false);
                    void resumeRace(race.id).then(() => {
                      const latest = useRemoteStore.getState().raceViewModels?.[race.id];
                      if (!latest || !latest.interrupted) showToast(t('racePageResume'));
                    });
                  }}
                  className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] font-semibold text-white transition active:scale-[0.98]"
                  style={{ background: 'var(--accent)' }}
                >
                  <RotateCcw size={12} /> {t('raceRetryStage')}
                </button>
              </div>
            )}
          </div>
        )}

        {/* 打断横幅（错误横幅关闭或无错误时由 resolveRaceSurfaceActions 裁决展示）。 */}
        {surface?.banner.showHalted && surface.banner.showTuneStage && (
          <div
            className="mb-3 flex items-center gap-2 rounded-2xl px-3 py-2"
            style={{
              border: '1px solid color-mix(in srgb, var(--warn) 40%, transparent)',
              background: 'color-mix(in srgb, var(--warn) 6%, var(--bg-panel))',
            }}
          >
            <span className="min-w-0 flex-1 text-[11.5px]" style={{ color: 'var(--warn)' }}>
              {/* 真·应用重启才说重启；用户手动停止/阶段失败收尾（race.error 存在）
                  用中性「已停下」文案（2026-10-27 用户报障：停选手却提示被重启打断）。 */}
              {t(race.error ? 'raceTuneHaltedHint' : 'raceTuneInterruptedHint')}
            </span>
            <button
              type="button"
              onClick={() => openTuneFor()}
              className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl px-3 text-[11.5px] font-medium transition active:scale-[0.98]"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
            >
              <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
            </button>
          </div>
        )}

        {/* 裁判决策闭环（采纳/批注/定稿；非 judging 阶段内部返回 null） */}
        <RaceDecisionCard key={race.id} race={race} onViewArtifact={openArtifact} onTune={() => openTuneFor()} />

        {/* 审计卡（审计中/修复回环/未通过人工放行/通过；无审计相关态内部返回 null） */}
        <RaceAuditCard race={race} onViewArtifact={openArtifact} />

        {isTerminalStage(race.stage) ? (
          <div
            className="mb-3 rounded-2xl border px-3.5 py-2.5 text-[12px]"
            style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-ink">
                <span>{race.outcomeKind === 'delivered' || race.outcomeKind === 'overridden' || race.delivered ? '✓' : '—'}</span>
                <span>
                  {race.outcomeKind === 'overridden' || race.auditOverridden
                    ? t('raceSummaryDoneOverridden')
                    : race.outcomeKind === 'delivered' || race.delivered
                      ? t('raceSummaryDoneTitle')
                      : race.outcomeKind === 'undelivered'
                        ? t('raceSummaryUndelivered')
                        : t('racePageDoneEnded')}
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
        {/* 完赛（done）以交付物优先；执行期把角色区上提，产物芯片下沉到角色区之后
            （2026-10-27 用户裁决：执行期先看谁在跑）。 */}
        {!rolesFirst && artifactsSection}

        {/* 参赛选手对决区 */}
        {racerRoles.length > 0 && (
          <div className="mb-3">
            <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
              <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
                {t('raceSectionRacers')}
              </span>
            </div>
            <div className="space-y-2">
              {racerRoles.map((role) => {
                const view = race.roleViews[role];
                const cfg = race.roles[role];
                const hasSession = view?.hasSession ?? Boolean(race.sessions[role]);
                const status: RaceMemberStatus = view?.memberStatus ?? (hasSession ? 'stopped' : 'waiting');
                const displayStatus = resolveRaceRoleDisplayStatus({
                  role,
                  stage: race.stage,
                  repairRound: race.repairRound,
                  status,
                });
                const statusText = mobileRoleDisplayText(t, displayStatus);
                const laneActions = surface?.laneHeader[role];
                const canEliminate = laneActions?.showEliminate ?? false;
                const canRetry = laneActions?.showRetry ?? false;
                const canStop = laneActions?.showStop ?? false;
                const canTune = laneActions?.showTune ?? false;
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
                    <div className="flex items-center gap-2">
                      <RacerEngineBadge engine={cfg?.engine} status={status} />
                      <span className="shrink-0 text-[13px] font-semibold leading-none" style={{ color: 'var(--ink)' }}>
                        {t(ROLE_KEYS[role])}
                      </span>
                      {/* 型号名吸收全部剩余宽度、只在真正放不下时才省略：
                          同排其余项一律 shrink-0（旧版硬封顶 120px，右侧还有
                          余量也照样打省略号）。 */}
                      {cfg?.modelId && (
                        <span className="min-w-0 truncate text-[10.5px] font-mono leading-[1.2] text-ink-faint">
                          {engineRoleModelLabel(cfg.engine, cfg.modelId, race.modelLabels, locale, { short: true })}
                        </span>
                      )}
                      {isWinner && (
                        <span className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-accent" style={{ background: 'var(--accent-soft)' }}>
                          {t('raceWinnerBadge')}
                        </span>
                      )}
                      <div className="ml-auto flex shrink-0 items-center gap-1.5">
                        {canEliminate && (
                          <EliminateLaneButton
                            onConfirm={() =>
                              void eliminateRacer(race.id, role).then((ok) => {
                                if (!ok) showToast(t('raceDecisionError'));
                              })
                            }
                          />
                        )}
                        <span className="whitespace-nowrap text-[10.5px] leading-none" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
                          {statusText}
                        </span>
                        <RaceRoleElapsed
                          raceId={race.id}
                          stage={race.stage}
                          role={role}
                          view={view}
                          running={status === 'running'}
                        />
                      </div>
                    </div>
                    {view?.activity && (
                      <div
                        className={`mt-1.5 text-[11px] font-sans ${status === 'running' ? 'line-clamp-2 min-h-8 leading-4 pb-[2px]' : 'truncate'}`}
                        style={{ color: 'var(--ink-soft)' }}
                      >
                        {view.activity}
                      </div>
                    )}
                    {view && (view.inputTokens != null || view.outputTokens != null || (view.costUsd ?? 0) > 0) && (
                      <div className="mt-1.5 inline-flex items-center gap-x-4 font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↑</span>
                          <span>{fmtTokens(view.inputTokens)}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↓</span>
                          <span>{fmtTokens(view.outputTokens)}</span>
                        </span>
                        <RoleCost
                          costUsd={view.costUsd}
                          costPartial={view.costPartial}
                          currency={currency}
                          cnyRate={cnyRate}
                        />
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-0.5 border-t pt-1.5" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
                      <span className="min-w-0 flex-1 truncate text-[10.5px] text-ink-faint">
                        {status === 'running' ? t('raceLaneRunningAction') : t('raceLaneViewAction')}
                      </span>
                      {canStop && (
                        <RoleActionButton label={t('raceStopRole')} danger onClick={() => stopRoleTurn(role)}>
                          <Square size={11} fill="currentColor" />
                        </RoleActionButton>
                      )}
                      {canRetry && (
                        <RoleActionButton label={t('raceRetry')} onClick={() => retryRoleTurn(role)}>
                          <RotateCcw size={14} />
                        </RoleActionButton>
                      )}
                      {canTune && (
                        <RoleActionButton label={t('raceTuneAdjust')} onClick={() => openTuneFor(role)}>
                          <SlidersHorizontal size={14} />
                        </RoleActionButton>
                      )}
                      <Maximize2 size={13} className="text-ink-faint shrink-0" />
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
            <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
              <span className="text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
                {t('raceSectionExecution')}
              </span>
            </div>
            <div className="space-y-2">
              {executionRoles.map((role) => {
                const view = race.roleViews[role];
                const cfg = race.roles[role];
                const hasSession = view?.hasSession ?? Boolean(race.sessions[role]);
                const status: RaceMemberStatus = view?.memberStatus ?? (hasSession ? 'stopped' : 'waiting');
                const displayStatus = resolveRaceRoleDisplayStatus({
                  role,
                  stage: race.stage,
                  repairRound: race.repairRound,
                  status,
                });
                const statusText = mobileRoleDisplayText(t, displayStatus);
                const laneActions = surface?.laneHeader[role];
                const canStop = laneActions?.showStop ?? false;
                const canRetry = laneActions?.showRetry ?? false;
                const canTune = laneActions?.showTune ?? false;
                return (
                  <div
                    key={role}
                    onClick={() => setLaneRole(role)}
                    className="w-full cursor-pointer rounded-2xl border p-3 text-left transition active:scale-[0.99]"
                    style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
                  >
                    <div className="flex items-center gap-2">
                      <RacerEngineBadge engine={cfg?.engine} status={status} />
                      <span className="shrink-0 text-[13px] font-semibold leading-none" style={{ color: 'var(--ink)' }}>
                        {t(ROLE_KEYS[role])}
                      </span>
                      {/* 型号名吸收全部剩余宽度、只在真正放不下时才省略：
                          同排其余项一律 shrink-0（旧版硬封顶 120px，右侧还有
                          余量也照样打省略号）。 */}
                      {cfg?.modelId && (
                        <span className="min-w-0 truncate text-[10.5px] font-mono leading-[1.2] text-ink-faint">
                          {engineRoleModelLabel(cfg.engine, cfg.modelId, race.modelLabels, locale, { short: true })}
                        </span>
                      )}
                      <div className="ml-auto flex shrink-0 items-center gap-1.5">
                        <span className="whitespace-nowrap text-[10.5px] leading-none" style={{ color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)' }}>
                          {statusText}
                        </span>
                        <RaceRoleElapsed
                          raceId={race.id}
                          stage={race.stage}
                          role={role}
                          view={view}
                          running={status === 'running'}
                        />
                      </div>
                    </div>
                    {view?.activity && (
                      <div
                        className={`mt-1.5 text-[11px] font-sans ${status === 'running' ? 'line-clamp-2 min-h-8 leading-4 pb-[2px]' : 'truncate'}`}
                        style={{ color: 'var(--ink-soft)' }}
                      >
                        {view.activity}
                      </div>
                    )}
                    {(() => {
                      const steers = view?.pendingSteers;
                      if (!steers?.length) return null;
                      const waitN = steers.filter((s) => s.status === 'accepted').length;
                      const retN = steers.filter((s) => s.status === 'returned').length;
                      return (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {waitN > 0 && (
                            <span
                              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                            >
                              {t('raceRoleSteerWaiting', { n: waitN })}
                            </span>
                          )}
                          {retN > 0 && (
                            <span
                              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                              style={{
                                background: 'color-mix(in srgb, var(--warn) 16%, transparent)',
                                color: 'var(--warn)',
                              }}
                            >
                              {t('raceRoleSteerReturned', { n: retN })}
                            </span>
                          )}
                        </div>
                      );
                    })()}
                    {view && (view.inputTokens != null || view.outputTokens != null || (view.costUsd ?? 0) > 0) && (
                      <div className="mt-1.5 inline-flex items-center gap-x-4 font-mono text-[10.5px] tabular-nums" style={{ color: 'var(--ink-faint)' }}>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↑</span>
                          <span>{fmtTokens(view.inputTokens)}</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <span className="font-semibold text-ink-soft">↓</span>
                          <span>{fmtTokens(view.outputTokens)}</span>
                        </span>
                        <RoleCost
                          costUsd={view.costUsd}
                          costPartial={view.costPartial}
                          currency={currency}
                          cnyRate={cnyRate}
                        />
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-0.5 border-t pt-1.5" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
                      <span className="min-w-0 flex-1 truncate text-[10.5px] text-ink-faint">
                        {status === 'running' ? t('raceLaneRunningAction') : t('raceLaneViewAction')}
                      </span>
                      {canStop && (
                        <RoleActionButton label={t('raceStopRole')} danger onClick={() => stopRoleTurn(role)}>
                          <Square size={11} fill="currentColor" />
                        </RoleActionButton>
                      )}
                      {canRetry && (
                        <RoleActionButton label={t('raceRetry')} onClick={() => retryRoleTurn(role)}>
                          <RotateCcw size={14} />
                        </RoleActionButton>
                      )}
                      {canTune && (
                        <RoleActionButton label={t('raceTuneAdjust')} onClick={() => openTuneFor(role)}>
                          <SlidersHorizontal size={14} />
                        </RoleActionButton>
                      )}
                      <Maximize2 size={13} className="text-ink-faint shrink-0" />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 执行期产物芯片下沉到角色区之后（角色区已上提）。 */}
        {rolesFirst && artifactsSection}

        {/* 赛马统计卡（有数据才渲染） */}
        <RaceStatsCard race={race} />
      </div>

      {/* 单角色执行过程抽屉：与主对话同一条渲染管线（StreamItems），
          角色消息轮询 / 贴底跟随 / 审批应答都收在 RaceLaneSheet 内。 */}
      <RaceLaneSheet
        raceId={raceId}
        race={race}
        role={laneRole}
        onClose={() => setLaneRole(null)}
        onTune={(role) => openTuneFor(role)}
      />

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

      {/* 调整角色抽屉（改引擎/模型/思考深度，保存即生效）；总控档列全角色 */}
      <RaceTuneSheet
        race={race}
        open={tuneOpen}
        onClose={closeTune}
        focusRole={tuneRole ?? undefined}
        overall={tuneOverall}
      />
    </div>
  );
}
