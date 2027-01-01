/**
 * RacePage — 手机端赛马页（实况 + 中止/继续 + 裁判决策闭环）。
 * 纵向阶段 stepper + 纵向角色 lane cards；点击 lane 打开执行过程抽屉（RaceLaneSheet，与主对话同一条渲染管线）。
 * judging 阶段经 RaceDecisionCard 完成采纳/批注/定稿（与桌面 JudgePanel 同语义）；
 * 产物正文（方案/反驳/最终方案）走 race.artifact 按需拉取，RaceArtifactSheet 查看。
 * 数据源 = race.list/race.get 投影 + race.messages 按需拉取（tail 窗口）；
 * race.updated 推送到达后 remoteStore 自动 refreshRaces；页面打开期 2.5s 轮询投影、
 * 执行过程抽屉打开期 2s 轮询该角色消息（低延迟链路下的近实时，关闭即停）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, CircleAlert, CopyPlus, Play, RotateCcw, SlidersHorizontal, Square, Undo2, X } from 'lucide-react';

import { useI18nStore, useT } from '../i18n';
import { raceModelDisplayLabelForPair } from '@shared/claudeModelLabels';
import { applyRaceModelLabelResolver } from '@shared/raceSnapshotSync';
import { labelFromRemoteCatalog } from '@shared/engineModelCatalog';
import { useForeground } from '../hooks/useForeground';
import { useEngineSettingsCatalogState } from '../hooks/useEngineSettingsCatalog';
import type { MobileMsgKey } from '../i18n/types';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { client, useRemoteStore } from '../store/remoteStore';
import { useRaceBattleReportStore } from '../store/raceBattleReportStore';
import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { PlanetOrbit } from '../components/PlanetOrbit';
import MobileBattleReportThumbnail from '../components/MobileBattleReportThumbnail';
import MobilePlanOnlyDoneCard from '../components/MobilePlanOnlyDoneCard';
import RaceArtifactSheet from '../components/RaceArtifactSheet';
import RaceLaneSheet from '../components/RaceLaneSheet';
import RaceAuditCard from '../components/RaceAuditCard';
import RaceDecisionCard from '../components/RaceDecisionCard';
import RaceStageReview, { MobileRaceRoleCard } from '../components/RaceStageReview';
import RaceStatsCard from '../components/RaceStatsCard';
import RaceTuneSheet from '../components/RaceTuneSheet';
import { StopRoleButton } from '../components/RaceStopRoleButton';
import { artifactRoleOf, auditSummaryFallback, buildMobileRaceArtifactSelection } from '../components/RaceStatusPill';
import { isTerminalStage, resolveRaceWorkflowMode, type RaceRole, type RaceStage } from '@shared/race';
import { RACE_FLOW_SPECS } from '@shared/raceFlow';
import {
  activeAuditorRoles,
  currentAuditReportRound,
  isAuditorRole,
  resolveAuditRoleLabels,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import { buildRaceCloneSource, hasActiveHostRace } from '@shared/raceM3Ui';
import { resolveRaceCircuitProgress } from '@shared/raceRoleState';
import { preJudgeModeHasRole, RACE_CONFIRM_ARMED_TIMEOUT_MS } from '@shared/raceSpec';
import {
  pitRolesForStageView,
  resolveRaceAdoptRacer,
  resolveRaceCircuitAwaitingKind,
  resolveRaceCircuitNodeAction,
  resolveRaceCircuitNodeStatus,
  resolveRaceSurfaceActions,
  summarizeRaceSteerBadges,
  type RaceCircuitAwaitingKind,
} from '@shared/raceViewModel';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useRaceAuditOverrideController } from '@shared-ui/hooks/useRaceAuditOverrideController';
import type { RemoteRaceArtifact, RemoteRaceArtifactKind } from '../rpc/protocol';

const STRATEGY_KEYS: Record<string, MobileMsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  adoptSource: 'raceAdoptAdoptSource',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
  preferSource: 'raceAdoptPreferSource',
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

type StepperViewTarget = { stage: RaceStage; repairRound?: number };

const MOBILE_AWAITING_TIP_KEYS: Record<RaceCircuitAwaitingKind, MobileMsgKey> = {
  decision: 'raceCircuitAwaitingDecisionTip',
  finalize: 'raceCircuitAwaitingFinalizeTip',
  undelivered: 'raceCircuitAwaitingUndeliveredTip',
};

export default function RacePage({ raceId }: { raceId: string }): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const catalogState = useEngineSettingsCatalogState(true);
  const storedRace = useRemoteStore((s) => s.raceViewModels?.[raceId]);
  const race = useMemo(() => {
    if (!storedRace || catalogState.loading) return storedRace;
    return applyRaceModelLabelResolver(storedRace, (engine, modelId) =>
      labelFromRemoteCatalog(catalogState.catalog, engine as import('@shared/types').EngineId, modelId),
    );
  }, [storedRace, catalogState.catalog, catalogState.loading]);
  const racesLoaded = useRemoteStore((s) => s.racesLoaded);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const loadRace = useRemoteStore((s) => s.loadRace);
  const stopRace = useRemoteStore((s) => s.stopRace);
  const stopRaceRole = useRemoteStore((s) => s.stopRaceRole);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const eliminateRacer = useRemoteStore((s) => s.eliminateRacer);
  const retryRacer = useRemoteStore((s) => s.retryRacer);
  const retryRaceAuditor = useRemoteStore((s) => s.retryRaceAuditor);
  const eliminateRaceAuditor = useRemoteStore((s) => s.eliminateRaceAuditor);
  const overrideRaceAudit = useRemoteStore((s) => s.overrideRaceAudit);
  const revokeRaceAdopt = useRemoteStore((s) => s.revokeRaceAdopt);
  const showToast = useRemoteStore((s) => s.showToast);
  const sessions = useRemoteStore((s) => s.sessions);
  const approvals = useRemoteStore((s) => s.approvals);
  const approvalSessionIds = useMemo(() => new Set(approvals.map((a) => a.sessionId)), [approvals]);
  const sessionsLoaded = useRemoteStore((s) => s.sessionsLoaded);
  const refreshSessions = useRemoteStore((s) => s.refreshSessions);
  // 角色卡费用展示币种：与用量页 / 赛马统计卡同口径（主进程按费率表算 USD，
  // 展示层只做币种折算，费率表恒不外发 —— 契约 376）。
  const raceSettings = useRemoteStore((s) => s.settings);
  const currency = (raceSettings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = raceSettings?.cnyRate ?? 7.2;
  const roleAwaitingApproval = (role: RaceRole): boolean => {
    const sessionId = race?.sessions[role];
    return !!sessionId && approvalSessionIds.has(sessionId);
  };

  useEffect(() => {
    if (!sessionsLoaded) void refreshSessions();
  }, [sessionsLoaded, refreshSessions]);
  useEffect(() => {
    if (catalogState.loading) return;
    void refreshRaces();
  }, [catalogState.catalog, catalogState.loading, refreshRaces]);
  const [laneRole, setLaneRole] = useState<RaceRole | null>(null);
  const [laneAnchorId, setLaneAnchorId] = useState<string | undefined>(undefined);
  const [view, setView] = useState<StepperViewTarget | null>(null);
  const [artifactKind, setArtifactKind] = useState<RemoteRaceArtifactKind | null>(null);
  const [artifactSubRole, setArtifactSubRole] = useState<AuditorRole | undefined>(undefined);
  const [artifactRound, setArtifactRound] = useState<number | undefined>(undefined);
  const [artifactTitle, setArtifactTitle] = useState('');
  const [tuneOpen, setTuneOpen] = useState(false);
  // 从角色卡/执行过程抽屉进入时预聚焦该角色（RaceTuneSheet focusRole）；
  // 顶栏总控为全角色（可提前配置后续环节）。
  const [tuneRole, setTuneRole] = useState<RaceRole | null>(null);
  const [tuneOverall, setTuneOverall] = useState(false);
  const [reopenTuneRounds, setReopenTuneRounds] = useState<number | null>(null);
  const openTuneFor = (role?: RaceRole, reopenRounds?: number): void => {
    setTuneRole(role ?? null);
    setTuneOverall(false);
    setReopenTuneRounds(reopenRounds ?? null);
    setTuneOpen(true);
  };
  const openTuneOverall = (): void => {
    setTuneRole(null);
    setTuneOverall(true);
    setReopenTuneRounds(null);
    setTuneOpen(true);
  };
  const closeTune = (): void => {
    setTuneOpen(false);
    setTuneRole(null);
    setTuneOverall(false);
    setReopenTuneRounds(null);
  };
  const allRaces = useRemoteStore((s) => s.races);
  const setRaceFireClone = useRemoteStore((s) => s.setRaceFireClone);
  const raceViewModels = useRemoteStore((s) => s.raceViewModels);
  const [resuming, setResuming] = useState(false);
  const handleResumeRace = async (): Promise<void> => {
    if (resuming) return;
    setResuming(true);
    try {
      await resumeRace(raceId);
      const latest = useRemoteStore.getState().raceViewModels?.[raceId];
      if (!latest || !latest.interrupted) showToast(t('racePageResume'));
    } catch {
      showToast(t('raceDecisionError'));
    } finally {
      setResuming(false);
    }
  };

  // 错误横幅手动关闭（仅隐藏提示；重试入口仍在横幅/泳道重试钮上），
  // 换一场赛马或错误内容变化时自动复位。
  const [errorDismissed, setErrorDismissed] = useState(false);

  useEffect(() => {
    setErrorDismissed(false);
  }, [raceId, race?.error, race?.updatedAt]);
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
    if (race?.hasSourcePlan) {
      deliveryChips.push({ kind: 'sourcePlan', title: t('raceArtifactSourcePlan') });
    }
    // AI 初审意见也是本场产出物（采纳后依然可回看全文，2026-09-30 报障）：
    // 正文走 race.artifact kind='preJudgeDetail'，与桌面「详情」弹窗同源。
    if (race?.preJudgeRecommendation) {
      const cfg = race.roles.preJudge ?? race.roles.judge;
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
    if (race?.hasContextSeed) {
      deliveryChips.push({
        kind: 'contextSeed',
        title: race.contextSeedCount ? t('raceSeedReadback', { n: race.contextSeedCount }) : t('raceContextSeedTab'),
      });
    }

    const totalCount = racerRows.reduce((sum, r) => sum + r.chips.length, 0) + deliveryChips.length;
    return { racerRows, deliveryChips, totalCount };
  }, [race, t, locale]);

  const openArtifact = (
    kind: RemoteRaceArtifactKind,
    title: string,
    opts?: { subRole?: AuditorRole; round?: number },
  ): void => {
    setArtifactTitle(title);
    setArtifactSubRole(opts?.subRole);
    setArtifactRound(opts?.round);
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
            {raceModelDisplayLabelForPair(race, c.engine, c.modelId, locale, { short: true })}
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

  useEffect(() => {
    setView(null);
    setLaneAnchorId(undefined);
  }, [raceId]);

  // 实际阶段推进到恰好等于正在回看的阶段时自动退出只读回看（修复回环额外比对轮次）。
  useEffect(() => {
    if (!race || !view) return;
    if (view.stage !== race.stage) return;
    if (view.stage !== 'repairing') {
      setView(null);
      setLaneAnchorId(undefined);
      return;
    }
    if ((view.repairRound ?? race.repairRound) === race.repairRound) {
      setView(null);
      setLaneAnchorId(undefined);
    }
  }, [race, view]);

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
        // 初审产出推荐后（含 auto 自动采纳）或 designate 预置策略跳过初审时，初审角色卡不出现（契约 73/676）。
        // 初审**失败**（无推荐、preJudgeSettled）必须保留，停止态要如实可见。
        .filter((r) => {
          if (r !== 'preJudge') return true;
          if (!preJudgeModeHasRole(race?.preJudgeMode)) return false;
          return !(race?.stage === 'judging' && Boolean(race?.preJudgeRecommendation));
        }),
    [roles, race?.stage, race?.preJudgeRecommendation, race?.preJudgeMode],
  );
  const hasRacerC = Boolean(race?.roles.racerC);
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'mobile', errorDismissed }) : null;
  const steerBadges = useMemo(() => (race ? summarizeRaceSteerBadges(race) : {}), [race]);
  const activeAuditors = useMemo(() => (race ? activeAuditorRoles(race) : []), [race]);
  const auditRoleLabels = useMemo(
    () =>
      race && activeAuditors.length > 0
        ? resolveAuditRoleLabels(
            activeAuditors,
            race.auditRoleBindings,
            locale,
            raceSettings?.race?.auditRolePresets,
          )
        : undefined,
    [activeAuditors, locale, race, raceSettings?.race?.auditRolePresets],
  );
  const reauditPriorAudit =
    race && race.stage === 'auditing' && race.repairRound > 0 && race.audit && !race.audit.passed && !race.delivered
      ? race.audit
      : undefined;
  const [reauditOverriding, setReauditOverriding] = useState(false);
  const [stoppingBuilderInBanner, setStoppingBuilderInBanner] = useState(false);
  const inlineOverrideAudit =
    reauditPriorAudit ?? (surface?.banner.showOverride && race?.audit ? race.audit : undefined);
  const reauditOverrideCtrl = useRaceAuditOverrideController({
    raceId: race?.id ?? raceId,
    stage: race?.stage ?? 'config',
    audit: inlineOverrideAudit,
    delivered: race?.delivered ?? false,
    review: false,
    interrupted: race?.interrupted ?? false,
    canOverrideAudit: Boolean(surface?.stageBody.canOverrideAudit),
    overrideBlockedReason: surface?.stageBody.overrideBlockedReason,
    overrideConfirmMode: surface?.stageBody.overrideConfirmMode ?? 'two-step-3s',
    busy: reauditOverriding,
    resetKeyExtra: `${race?.repairRound ?? 0}:${surface?.banner.showOverride ? 1 : 0}`,
    onConfirm: async () => {
      if (!race || reauditOverriding) return 'error';
      const targetRaceId = race.id;
      const beforeSeq = useRemoteStore.getState().raceOverrideLastReject?.seq;
      setReauditOverriding(true);
      const ok = await overrideRaceAudit(targetRaceId);
      setReauditOverriding(false);
      if (!ok) {
        const state = useRemoteStore.getState();
        const latest = state.raceViewModels?.[targetRaceId];
        const latestBlocked = latest
          ? resolveRaceSurfaceActions(latest, { platform: 'mobile' }).stageBody.overrideBlockedReason
          : surface?.stageBody.overrideBlockedReason;
        if (latestBlocked) {
          showToast(t('raceOverrideBlockedRejectToast'));
          return 'blocked';
        }
        const reject = state.raceOverrideLastReject;
        const isWorkspaceBlocked =
          reject?.raceId === targetRaceId && reject.seq !== beforeSeq && reject.kind === 'blocked';
        showToast(t(isWorkspaceBlocked ? 'raceOverrideBlockedWorkspaceHint' : 'raceDecisionError'));
        return 'error';
      }
      return 'ok';
    },
  });

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const awaitingKind = race ? resolveRaceCircuitAwaitingKind(race) : undefined;
  const [awaitingFocus, setAwaitingFocus] = useState<{ kind: RaceCircuitAwaitingKind; seq: number } | null>(null);
  const focusAwaiting = useCallback((kind: RaceCircuitAwaitingKind) => {
    setView(null);
    setLaneAnchorId(undefined);
    setAwaitingFocus((prev) => ({ kind, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  useEffect(() => {
    setAwaitingFocus(null);
  }, [raceId, awaitingKind]);
  useEffect(() => {
    if (!awaitingFocus) return;
    const target = scrollContainerRef.current?.querySelector<HTMLElement>(
      `[data-race-awaiting-target="${awaitingFocus.kind}"]`,
    );
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    const timer = window.setTimeout(() => setAwaitingFocus(null), 950);
    return () => window.clearTimeout(timer);
  }, [awaitingFocus]);

  const submitTopbarStop = (): void => {
    if (!race) return;
    void stopRace(race.id).then(() => showToast(t('racePageStop')));
  };
  const { armed: stopArmed, trigger: triggerStop, reset: resetStopArmed } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode: surface?.stageBody.abortConfirmMode ?? 'two-step-3s',
    resetKey: `${raceId}:${race?.interrupted ? 1 : 0}`,
    disabled: !race || race.interrupted || !surface?.topbar.canStopRace,
    onConfirm: submitTopbarStop,
  });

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
  // 参数化 N 节点电路 + 双值进度秩（按 RACE_FLOW_SPECS[mode] 单一真源派生）。
  const raceMode = resolveRaceWorkflowMode(race.mode);
  const flowSpec = RACE_FLOW_SPECS[raceMode];
  const circuitStages = flowSpec.circuitStages;
  const N = circuitStages.length;
  const { activeIdx, reachedIdx } = resolveRaceCircuitProgress(raceMode, race.stage, race.repairRound);
  const fillIdx = Math.min(N - 1, Math.max(0, activeIdx));
  const loopEdge = flowSpec.loopEdge;
  const loopMinIdx = loopEdge ? Math.min(loopEdge.from, loopEdge.to) : -1;
  const loopMaxIdx = loopEdge ? Math.max(loopEdge.from, loopEdge.to) : -1;
  const hasLoopGeometry = Boolean(loopEdge && loopMinIdx >= 0 && loopMaxIdx > loopMinIdx && N > 1);
  const shown = view?.stage ?? race.stage;
  const reviewRepair = view?.stage === 'repairing';
  const viewRepairRound = reviewRepair ? (view?.repairRound ?? race.repairRound) : 0;
  const reviewing =
    view !== null &&
    (view.stage !== race.stage || (reviewRepair && viewRepairRound !== race.repairRound));
  const repairReviewTarget = race.repairReviewRound;
  const repairLoopAction:
    | { clickable: true; nextView: StepperViewTarget | null }
    | { clickable: false } =
    repairReviewTarget !== undefined
      ? reviewing && reviewRepair
        ? { clickable: true, nextView: null }
        : { clickable: true, nextView: { stage: 'repairing', repairRound: repairReviewTarget } }
      : { clickable: false };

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
    if (isAuditorRole(role) && activeAuditors.length > 1) {
      void retryRaceAuditor(race.id, role).then((ok) => {
        if (!ok) showToast(t('raceDecisionError'));
      });
      return;
    }
    // 非选手单路角色没有单角色补跑通道：重试 = 重跑当前阶段（resume 阶段调度）。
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
                resetStopArmed();
                setErrorDismissed(false);
                void resumeRace(race.id).then(() => {
                  const latest = useRemoteStore.getState().raceViewModels?.[race.id];
                  if (!latest || !latest.interrupted) showToast(t('racePageResume'));
                });
              } else {
                triggerStop();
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

      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {/* 所属对话面包屑已移除（2026-10-27 用户裁决）：左上角返回键本身就是
            「返回对话」，第二行再挂一条同义入口属重复占位。 */}
        {/* 现代赛道阶段仪表板（Horizontal Circuit Stage Board） */}
        <div
          className="mb-3 rounded-2xl border px-3.5 py-3 shadow-sm"
          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
        >

          {/* 阶段轨道时间轴：按模式参数化 N 节点真等分分布（零 gap-0.5，每格内 px-0.5 保 0.0px 圆心几何对齐） */}
          <div className="relative isolate pt-1.5 pb-0.5">
            {/* 贯穿底线：居中在圆点中心高度 (6px padding-top + 11px 半径 = 17px) */}
            <div
              className="absolute top-[17px] z-0 h-[2px] -translate-y-1/2 rounded-full"
              style={{
                left: `calc(100% / ${2 * N})`,
                right: `calc(100% / ${2 * N})`,
                background: 'var(--line)',
              }}
            />
            {/* 已完成部分高亮线 */}
            <div
              className="absolute top-[17px] z-0 h-[2px] -translate-y-1/2 rounded-full transition-all duration-300"
              style={{
                left: `calc(100% / ${2 * N})`,
                width: `calc((100% - 100% / ${N}) * ${Math.min(1, Math.max(0, fillIdx / Math.max(1, N - 1)))})`,
                background: 'var(--accent)',
              }}
            />
            {/* N 节点真等分网格（无 grid gap，单元用 px-0.5 保首尾圆心与轨道精确重合） */}
            <div
              data-testid="mobile-race-stepper"
              className={`relative z-10 grid items-start ${N === 6 ? 'grid-cols-6' : ''}`}
              style={{ gridTemplateColumns: `repeat(${N}, minmax(0, 1fr))` }}
            >
              {circuitStages.map((stage, i) => {
                const nodeStatus = resolveRaceCircuitNodeStatus({
                  mode: raceMode,
                  stage: race.stage,
                  repairRound: race.repairRound,
                  nodeStage: stage,
                  awaitingKind,
                  hasError: Boolean(race.error),
                  interrupted: race.interrupted,
                });
                const isPassed = nodeStatus === 'done';
                const isRunning = nodeStatus === 'running';
                const isAwaiting = nodeStatus === 'awaiting';
                const isErrored = nodeStatus === 'error';
                const isInterrupted = nodeStatus === 'interrupted';
                const isLooping = nodeStatus === 'looping';
                const isReached = i <= reachedIdx;
                const isCurrentStyle = isRunning || isAwaiting || isErrored || isInterrupted || isLooping;
                const isViewingNode = reviewing && !reviewRepair && shown === stage;
                const nodeAction = resolveRaceCircuitNodeAction({
                  mode: raceMode,
                  stage: race.stage,
                  repairRound: race.repairRound,
                  nodeStage: stage,
                  nodeStatus,
                  awaitingKind,
                  reviewing,
                  isViewingNode,
                });
                const nodeLabel = stageShortLabel(stage);
                const nodeAriaLabel = nodeAction.clickable
                  ? nodeAction.kind === 'focus-awaiting'
                    ? t(MOBILE_AWAITING_TIP_KEYS[nodeAction.awaitingKind])
                    : nodeAction.kind === 'review'
                      ? t('raceCircuitViewTitle', { label: nodeLabel })
                      : t('raceBackToCurrent', { stage: nodeLabel })
                  : undefined;
                const stageBadge =
                  stage === 'building' || stage === 'repairing'
                    ? steerBadges.building
                    : stage === 'auditing'
                      ? steerBadges.auditing
                      : undefined;

                return (
                  <button
                    key={stage}
                    type="button"
                    data-race-circuit-node={stage}
                    data-race-circuit-status={nodeStatus}
                    disabled={!nodeAction.clickable}
                    onClick={
                      nodeAction.clickable
                        ? () => {
                            if (nodeAction.kind === 'focus-awaiting') {
                              focusAwaiting(nodeAction.awaitingKind);
                              return;
                            }
                            setView(nodeAction.nextView);
                            if (nodeAction.nextView === null) setLaneAnchorId(undefined);
                          }
                        : undefined
                    }
                    aria-label={nodeAriaLabel}
                    title={nodeAriaLabel}
                    className={`flex flex-col items-center border-0 bg-transparent px-0.5 py-0 text-center ${
                      nodeAction.clickable ? 'cursor-pointer' : 'cursor-default'
                    }`}
                  >
                    {/* 节点微徽标：将星轨拆为非缩放兄弟节点，避免 scale-110/阴影与动态 SVG 合成层冲突导致圆片丢失 */}
                    <div className="relative z-10 flex h-[22px] w-[22px] items-center justify-center">
                      <div
                        className={`relative z-10 flex h-[22px] w-[22px] items-center justify-center rounded-full text-[10px] font-semibold transition-colors ${
                          isCurrentStyle ? 'scale-110' : ''
                        }`}
                        style={{
                          background: isLooping || isErrored
                            ? 'color-mix(in srgb, var(--err) 12%, var(--bg-panel))'
                            : isAwaiting || isInterrupted
                              ? 'color-mix(in srgb, var(--warn) 14%, var(--bg-panel))'
                              : isRunning
                                ? 'var(--accent)'
                                : isPassed
                                  ? 'var(--accent-soft)'
                                  : 'var(--bg-input)',
                          color: isLooping || isErrored
                            ? 'var(--err)'
                            : isAwaiting || isInterrupted
                              ? 'var(--warn)'
                              : isRunning
                                ? '#fff'
                                : isPassed
                                  ? 'var(--accent)'
                                  : 'var(--ink-faint)',
                          border: isLooping || isErrored
                            ? '1px solid var(--err)'
                            : isAwaiting
                              ? '1.5px solid var(--warn)'
                              : isInterrupted
                                ? '1px solid var(--warn)'
                                : isRunning
                                  ? '2px solid color-mix(in srgb, var(--accent) 35%, transparent)'
                                  : '1px solid var(--line)',
                          boxShadow: isViewingNode
                            ? '0 0 0 2px var(--bg-panel), 0 0 0 4px var(--accent)'
                            : isRunning
                              ? '0 0 10px color-mix(in srgb, var(--accent) 45%, transparent)'
                              : isAwaiting
                                ? '0 0 8px color-mix(in srgb, var(--warn) 35%, transparent)'
                                : 'none',
                        }}
                      >
                        {isPassed ? (
                          '✓'
                        ) : isAwaiting ? (
                          <svg
                            width="11"
                            height="11"
                            viewBox="0 0 24 24"
                            className="breathe shrink-0"
                            fill="none"
                            stroke="var(--warn)"
                            strokeWidth="2.6"
                            strokeLinecap="round"
                            aria-hidden
                          >
                            <path d="M9.2 8.8a2.8 2.8 0 0 1 5.6.8c0 1.8-2.8 2.3-2.8 3.7" />
                            <circle cx="12" cy="17.5" r="0.8" fill="var(--warn)" />
                          </svg>
                        ) : (
                          i + 1
                        )}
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
                        isViewingNode
                          ? 'font-bold text-accent'
                          : isLooping || isErrored
                            ? 'font-bold'
                            : isAwaiting
                              ? 'font-bold'
                              : isInterrupted
                                ? 'font-medium'
                                : isRunning
                                  ? 'font-bold text-accent'
                                  : isReached
                                    ? 'font-medium text-ink'
                                    : 'text-ink-faint'
                      }`}
                      style={{
                        maxWidth: '100%',
                        color:
                          !isViewingNode && (isLooping || isErrored)
                            ? 'var(--err)'
                            : !isViewingNode && (isAwaiting || isInterrupted)
                              ? 'var(--warn)'
                              : undefined,
                      }}
                    >
                      {nodeLabel}
                    </span>
                  </button>
                );
              })}
            </div>
            {/* 修复回环支线：按 spec.loopEdge 与节点数 N 参数化落位两节点圆心 */}
            {hasLoopGeometry && (race.repairRound > 0 || race.stage === 'repairing') && (() => {
              const isViewingLoop = reviewing && reviewRepair;
              const loopColor = isViewingLoop
                ? 'var(--accent)'
                : race.stage === 'repairing'
                  ? 'var(--err)'
                  : 'var(--line)';
              const loopTextColor = isViewingLoop
                ? 'var(--accent)'
                : race.stage === 'repairing'
                  ? 'var(--err)'
                  : repairLoopAction.clickable
                    ? 'var(--ink-soft)'
                    : 'var(--ink-faint)';
              const loopLabel = repairLoopAction.clickable
                ? repairLoopAction.nextView
                  ? t('raceRepairLoopTitle')
                  : t('raceBackToCurrent', { stage: t('raceRepairLoopStage') })
                : undefined;
              return (
                <div className="relative mt-0.5 h-8">
                  <button
                    type="button"
                    disabled={!repairLoopAction.clickable}
                    onClick={
                      repairLoopAction.clickable
                        ? () => {
                            setView(repairLoopAction.nextView);
                            if (repairLoopAction.nextView === null) setLaneAnchorId(undefined);
                          }
                        : undefined
                    }
                    aria-label={loopLabel}
                    title={loopLabel}
                    className={`absolute flex flex-col items-center border-0 bg-transparent p-0 ${
                      race.stage === 'repairing' ? 'race-repair-loop--live' : ''
                    } ${repairLoopAction.clickable ? 'cursor-pointer' : 'cursor-default'}`}
                    style={{
                      left: `calc(100% * ${(loopMinIdx + 0.5) / N})`,
                      width: `calc(100% * ${(loopMaxIdx - loopMinIdx) / N})`,
                    }}
                  >
                    <div
                      className="h-2.5 w-full rounded-b-[10px]"
                      style={{
                        borderLeft: `1px dashed ${loopColor}`,
                        borderRight: `1px dashed ${loopColor}`,
                        borderBottom: `1px dashed ${loopColor}`,
                      }}
                    />
                    <span
                      className={`mt-0.5 whitespace-nowrap text-[9.5px] ${isViewingLoop ? 'font-semibold' : ''}`}
                      style={{ color: loopTextColor }}
                    >
                      {t('raceRepairLoopShort', { n: race.repairRound })}
                    </span>
                  </button>
                </div>
              );
            })()}
          </div>
        </div>

        {reviewing ? (
          <RaceStageReview
            race={race}
            viewStage={shown}
            repairRound={reviewRepair ? viewRepairRound : undefined}
            onPickRepairRound={(round) => setView({ stage: 'repairing', repairRound: round })}
            onBackToCurrent={() => {
              setView(null);
              setLaneAnchorId(undefined);
            }}
            onOpenLane={(role, anchorId) => {
              setLaneAnchorId(anchorId);
              setLaneRole(role);
            }}
            onViewArtifact={openArtifact}
          />
        ) : (
          <>
            {/* 错误横幅（动作裁决由 resolveRaceSurfaceActions 统一收口）：
                `builder_rejected_all` 提升为暖色人工裁决卡，收齐理由摘要与三大决策；✕ 仅隐藏提示并让下方审计卡回显人工放行。 */}
            {surface?.banner.showError && race.error && (
              surface.banner.errorKind === 'builder_rejected_all' ? (
                <div
                  data-testid="mobile-builder-rejected-banner"
                  className="mb-3 rounded-2xl px-3 py-2.5"
                  style={{
                    border: '1px solid color-mix(in srgb, var(--warn) 42%, transparent)',
                    background: 'color-mix(in srgb, var(--warn) 7%, var(--bg-panel))',
                  }}
                >
                  <div className="flex items-start gap-1.5">
                    <CircleAlert size={13} className="mt-[3px] shrink-0" style={{ color: 'var(--warn)' }} />
                    <span className="min-w-0 flex-1 text-[12px] font-medium leading-relaxed" style={{ color: 'var(--warn)' }}>
                      {t('raceBuilderRejectedTitle')}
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
                  <div
                    className="mt-2 rounded-xl px-2.5 py-2 text-[11.5px] leading-relaxed"
                    style={{
                      background: 'color-mix(in srgb, var(--bg-panel) 72%, transparent)',
                      color: 'var(--ink-soft)',
                    }}
                  >
                    <p className="line-clamp-2">
                      {race.roleViews.builder?.activity?.trim() || t('raceBuilderRejectedHint')}
                    </p>
                    {race.sessions.builder && (
                      <button
                        type="button"
                        onClick={() => {
                          setLaneAnchorId(undefined);
                          setLaneRole('builder');
                        }}
                        className="mt-1 text-[11px] font-medium text-accent transition active:opacity-75"
                      >
                        {t('raceViewBuilderProcess')} →
                      </button>
                    )}
                  </div>
                  <div className="mt-2 flex gap-1.5">
                    {surface.banner.showTuneStage && (
                      <button
                        type="button"
                        onClick={() => openTuneFor()}
                        className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] font-medium transition active:scale-[0.98]"
                        style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                      >
                        <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
                      </button>
                    )}
                    {surface.banner.showOverride && (
                      reauditOverrideCtrl.isBlocked ? (
                        <button
                          type="button"
                          aria-disabled="true"
                          onClick={() => reauditOverrideCtrl.triggerOverride()}
                          className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] font-semibold opacity-55 transition active:scale-[0.98]"
                          style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                        >
                          {t('raceAuditOverride')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={reauditOverriding}
                          onClick={() => reauditOverrideCtrl.triggerOverride()}
                          className="flex h-8 flex-1 items-center justify-center gap-1 rounded-xl text-[11.5px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-40"
                          style={{ background: reauditOverrideCtrl.armed ? 'var(--err)' : 'var(--accent)' }}
                        >
                          {reauditOverriding && <BrandSpinner size={12} color="#fff" />}
                          {reauditOverrideCtrl.armed ? t('raceAuditOverrideArmed') : t('raceAuditOverride')}
                        </button>
                      )
                    )}
                  </div>
                  <div className="mt-1 flex justify-center">
                    <button
                      type="button"
                      onClick={() => {
                        setErrorDismissed(false);
                        void resumeRace(race.id).then(() => {
                          const latest = useRemoteStore.getState().raceViewModels?.[race.id];
                          if (!latest || !latest.interrupted) showToast(t('racePageResume'));
                        });
                      }}
                      className="flex h-7 items-center justify-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium transition active:scale-[0.98]"
                      style={{ color: 'var(--ink-soft)' }}
                    >
                      <RotateCcw size={11} /> {t('raceRetryStage')}
                    </button>
                  </div>
                  {reauditOverrideCtrl.guardOpen && (
                    <div
                      data-testid="race-override-repair-guard"
                      className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl px-2.5 py-2"
                      style={{ background: 'color-mix(in srgb, var(--warn) 10%, transparent)' }}
                    >
                      <span className="min-w-0 flex-1 text-[11.5px] leading-snug" style={{ color: 'var(--warn)' }}>
                        {t(
                          surface.stageBody.overrideBlockedReason === 'builder_preparing'
                            ? 'raceOverrideBlockedPreparingHint'
                            : 'raceOverrideBlockedRunningHint',
                        )}
                      </span>
                      {surface.stageBody.overrideBlockedReason === 'builder_running' &&
                        surface.laneHeader.builder?.showStop && (
                          <StopRoleButton
                            idleLabel={t('raceOverrideStopRepair')}
                            busy={stoppingBuilderInBanner}
                            resetKey={race.sessions.builder ?? race.id}
                            onConfirm={() => {
                              if (stoppingBuilderInBanner) return;
                              setStoppingBuilderInBanner(true);
                              void stopRaceRole(race.id, 'builder').then((ok) => {
                                setStoppingBuilderInBanner(false);
                                if (!ok) showToast(t('raceDecisionError'));
                              });
                            }}
                          />
                        )}
                    </div>
                  )}
                </div>
              ) : (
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
              )
            )}

            {/* 打断横幅（错误横幅关闭或无错误时由 resolveRaceSurfaceActions 裁决展示）。
                解耦 showHalted 与 showTuneStage：即使无可调角色，停摆时仍提供主恢复按钮。 */}
            {surface?.banner.showHalted && (
              <div
                className="mb-3 flex flex-wrap items-center gap-2 rounded-2xl px-3 py-2"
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
                {surface.banner.showTuneStage && (
                  <button
                    type="button"
                    onClick={() => openTuneFor()}
                    className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl px-3 text-[11.5px] font-medium transition active:scale-[0.98]"
                    style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                  >
                    <SlidersHorizontal size={12} /> {t('raceTuneAdjust')}
                  </button>
                )}
                {surface.banner.showResume && (
                  <button
                    type="button"
                    disabled={resuming}
                    onClick={() => {
                      setErrorDismissed(false);
                      void handleResumeRace();
                    }}
                    className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-xl px-3 text-[11.5px] font-semibold text-white transition active:scale-[0.98] disabled:opacity-40"
                    style={{ background: 'var(--accent)' }}
                  >
                    <Play size={12} /> {t('racePageResume')}
                  </button>
                )}
              </div>
            )}

            {/* 裁判决策闭环（采纳/批注/定稿；非 judging 阶段内部返回 null） */}
            <RaceDecisionCard
              key={race.id}
              race={race}
              awaitingHighlight={awaitingFocus?.kind === 'decision' || awaitingFocus?.kind === 'finalize'}
              onViewArtifact={openArtifact}
              onTune={() => openTuneFor()}
            />

            {/* 审计卡（审计中/修复回环/未通过人工放行/通过；无审计相关态内部返回 null） */}
            <RaceAuditCard
              race={race}
              awaitingHighlight={awaitingFocus?.kind === 'undelivered'}
              hideOverride={Boolean(surface?.banner.showOverride)}
              onViewArtifact={openArtifact}
              onSwapBuilder={(rounds) => openTuneFor('builder', rounds)}
            />

            {/* 复审期精简人工放行 / 回看上轮报告横条（审计中 RaceAuditCard 遵循契约 271 隐藏） */}
            {reauditPriorAudit && (
              <div
                data-mobile-audit-reaudit-bar=""
                className="mb-3 flex items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-[11.5px]"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
              >
                <span className="min-w-0 truncate text-ink-soft">
                  {t('raceAuditReauditBanner', { n: race.repairRound })}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      openArtifact('audit', t('raceAuditViewPriorReport'), {
                        round: currentAuditReportRound(race),
                      })
                    }
                    className="rounded-lg px-2 py-1 text-[11px] text-ink-soft active:bg-bg-hover"
                    style={{ border: '1px solid var(--line)' }}
                  >
                    {t('raceAuditViewPriorReport')}
                  </button>
                  <button
                    type="button"
                    disabled={!surface?.stageBody.canOverrideAudit || reauditOverriding}
                    onClick={() => reauditOverrideCtrl.triggerOverride()}
                    className="rounded-lg px-2.5 py-1 text-[11px] font-semibold transition active:scale-95 disabled:opacity-40"
                    style={
                      reauditOverrideCtrl.armed
                        ? { background: 'var(--err)', color: '#fff' }
                        : { background: 'var(--accent)', color: '#fff' }
                    }
                  >
                    {reauditOverrideCtrl.armed ? t('raceAuditOverrideArmed') : t('raceAuditOverride')}
                  </button>
                </div>
              </div>
            )}

            {race.auditWorkspaceMoved && (
              <div
                className="mb-3 rounded-2xl px-3 py-2 text-[11.5px]"
                style={{
                  background: 'color-mix(in srgb, var(--warn) 10%, var(--bg-panel))',
                  color: 'var(--warn)',
                }}
              >
                {t('raceAuditWorkspaceMovedNotice')}
              </div>
            )}

            {isTerminalStage(race.stage) && flowSpec.finalizeAs === 'done_plan' && (
              <MobilePlanOnlyDoneCard
                race={race}
                hostAvailable={Boolean(parentSession && !parentSession.archivedAt)}
                onQuoteFinalPlan={handleQuoteArtifact}
              />
            )}

            {isTerminalStage(race.stage) && flowSpec.finalizeAs !== 'done_plan' ? (
              <div
                className="mb-3 rounded-2xl border px-3.5 py-2.5 text-[12px]"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 font-medium text-ink">
                      <span>
                        {race.unaudited
                          ? '—'
                          : race.outcomeKind === 'delivered' || race.outcomeKind === 'overridden' || race.delivered
                            ? '✓'
                            : '—'}
                      </span>
                      <span>
                        {race.outcomeKind === 'overridden' || race.auditOverridden
                          ? t('raceSummaryDoneOverridden')
                          : race.outcomeKind === 'delivered' || race.delivered
                            ? race.unaudited
                              ? t('raceSummaryDoneUnaudited')
                              : t('raceSummaryDoneTitle')
                            : race.outcomeKind === 'undelivered'
                              ? race.decisionReason === 'auditors_exhausted'
                                ? t('raceSummaryUndeliveredAuditorsExhausted')
                                : race.decisionReason === 'external_target_unverified'
                                  ? t('raceSummaryUndeliveredExternalTarget')
                                  : t('raceSummaryUndelivered')
                              : t('racePageDoneEnded')}
                      </span>
                    </div>
                    {race.adoptStrategy && (
                      <div className="mt-0.5 text-[11px] text-ink-faint">
                        {t('raceStrategyLabel', { strategy: t(STRATEGY_KEYS[race.adoptStrategy] ?? race.adoptStrategy) })}
                      </div>
                    )}
                  </div>
                  <MobileBattleReportThumbnail
                    race={race}
                    onOpen={() => useRaceBattleReportStore.getState().open(race.id)}
                  />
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
                    const laneActions = surface?.laneHeader[role];
                    const roleView = race.roleViews[role];
                    return (
                      <MobileRaceRoleCard
                        key={role}
                        race={race}
                        role={role}
                        awaitingApproval={roleAwaitingApproval(role)}
                        isWinner={adoptedRacer === role}
                        isDesignatedTarget={roleView?.isDesignatedTarget}
                        eliminateConfirmMode={surface?.stageBody.eliminateConfirmMode}
                        canStop={laneActions?.showStop ?? false}
                        canRetry={laneActions?.showRetry ?? false}
                        canTune={laneActions?.showTune ?? false}
                        canEliminate={laneActions?.showEliminate ?? false}
                        onStop={() => stopRoleTurn(role)}
                        onRetry={() => retryRoleTurn(role)}
                        onTune={() => openTuneFor(role)}
                        onEliminate={() =>
                          void eliminateRacer(race.id, role).then((ok) => {
                            if (!ok) showToast(t('raceDecisionError'));
                          })
                        }
                        currency={currency}
                        cnyRate={cnyRate}
                        onOpen={() => {
                          if (roleView?.terminalRoleState === 'skipped') return;
                          setLaneAnchorId(undefined);
                          setLaneRole(role);
                        }}
                      />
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
                    const laneActions = surface?.laneHeader[role];
                    const roleView = race.roleViews[role];
                    const isAudit = isAuditorRole(role);
                    const slotFault = isAudit ? race.auditSlotFaults?.[role] : undefined;
                    const faultKey: MobileMsgKey =
                      slotFault?.kind === 'stopped'
                        ? 'raceAuditSlotFaultStopped'
                        : slotFault?.kind === 'stalled'
                          ? 'raceAuditSlotFaultStalled'
                          : slotFault?.kind === 'no-verdict'
                            ? 'raceAuditSlotFaultNoVerdict'
                            : 'raceAuditSlotFaultFailed';
                    const canEliminateFault = Boolean(
                      isAudit &&
                        activeAuditors.length > 1 &&
                        laneActions?.showEliminate &&
                        !roleView?.auditSubResult,
                    );
                    const auditLabel =
                      isAudit && (activeAuditors.length > 1 || race.auditRoleBindings?.[role])
                        ? auditRoleLabels?.[role]
                        : undefined;
                    return (
                      <MobileRaceRoleCard
                        key={role}
                        race={race}
                        role={role}
                        awaitingApproval={roleAwaitingApproval(role)}
                        roleLabelOverride={auditLabel}
                        faultBannerText={
                          slotFault && !roleView?.auditSubResult
                            ? slotFault.message || t(faultKey)
                            : undefined
                        }
                        canEliminateFaultAuditor={canEliminateFault}
                        eliminateFaultConfirmMode={surface?.stageBody.eliminateAuditorConfirmMode}
                        onEliminateFaultAuditor={
                          isAudit
                            ? () =>
                                void eliminateRaceAuditor(race.id, role).then((ok) => {
                                  if (!ok) showToast(t('raceDecisionError'));
                                })
                            : undefined
                        }
                        canStop={laneActions?.showStop ?? false}
                        canRetry={laneActions?.showRetry ?? false}
                        canTune={laneActions?.showTune ?? false}
                        onStop={() => stopRoleTurn(role)}
                        onRetry={() => retryRoleTurn(role)}
                        onTune={() => openTuneFor(role)}
                        currency={currency}
                        cnyRate={cnyRate}
                        onOpen={() => {
                          if (roleView?.terminalRoleState === 'skipped') return;
                          setLaneAnchorId(undefined);
                          setLaneRole(role);
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            )}

            {/* 执行期产物芯片下沉到角色区之后（角色区已上提）。 */}
            {rolesFirst && artifactsSection}

            {/* 赛马统计卡（有数据才渲染）；完赛卡/横幅已露出迷你海报入口时隐藏统计卡重复按钮 */}
            <RaceStatsCard
              race={race}
              hideBattleReport={
                isTerminalStage(race.stage) &&
                (flowSpec.finalizeAs !== 'done_plan' || Boolean(race.hasFinalPlan && race.delivered))
              }
            />
            {isTerminalStage(race.stage) && race.parentSessionId && (() => {
              const hostActive = hasActiveHostRace(
                Object.values(raceViewModels ?? {}).length > 0
                  ? Object.values(raceViewModels ?? {})
                  : Array.isArray(allRaces)
                    ? allRaces
                    : [],
                race.parentSessionId,
                race.id,
              );
              return (
                <button
                  type="button"
                  disabled={hostActive}
                  title={hostActive ? t('raceHostActiveNoNewTip') : t('raceCloneConfigTip')}
                  onClick={() => {
                    if (hostActive || !race.parentSessionId) return;
                    const baseClone = buildRaceCloneSource(race);
                    const hostId = race.parentSessionId;
                    if (!flowSpec.participatesInPlanning && flowSpec.entryStage === 'building' && !baseClone.sourcePlan && race.hasFinalPlan) {
                      void client
                        .call<RemoteRaceArtifact>('race.artifact', { raceId: race.id, kind: 'finalPlan' }, 15_000)
                        .then(
                          (art) => {
                            setRaceFireClone({ ...baseClone, ...(art.text ? { sourcePlan: art.text } : {}) });
                            location.hash = `session/${hostId}`;
                          },
                          () => {
                            setRaceFireClone(baseClone);
                            location.hash = `session/${hostId}`;
                          },
                        );
                      return;
                    }
                    setRaceFireClone(baseClone);
                    location.hash = `session/${hostId}`;
                  }}
                  className="mt-2.5 flex h-9 w-full items-center justify-center gap-1.5 rounded-xl text-[12.5px] font-medium transition active:scale-[0.99] disabled:opacity-40"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                >
                  <CopyPlus size={13} />
                  <span>{t('raceCloneReuseAction')}</span>
                </button>
              );
            })()}
          </>
        )}
      </div>

      {/* 单角色执行过程抽屉：与主对话同一条渲染管线（StreamItems），
          角色消息轮询 / 贴底跟随 / 审批应答都收在 RaceLaneSheet 内。 */}
      <RaceLaneSheet
        raceId={raceId}
        race={race}
        role={laneRole}
        readOnly={reviewing}
        reviewStage={reviewing ? shown : undefined}
        anchorMessageId={laneAnchorId}
        onClose={() => {
          setLaneRole(null);
          setLaneAnchorId(undefined);
        }}
        onTune={(role) => openTuneFor(role)}
      />

      {/* 产物正文查看器（方案/反驳/最终方案） */}
      <RaceArtifactSheet
        raceId={raceId}
        race={race}
        kind={artifactKind}
        initialSubRole={artifactSubRole}
        round={artifactRound}
        title={artifactTitle}
        roleConfig={(() => {
          const artRole = artifactKind && race ? artifactRoleOf(artifactKind) : undefined;
          return artRole && race ? race.roles[artRole] : undefined;
        })()}
        modelLabels={race?.modelLabels}
        fallbackText={artifactFallbackText}
        onQuote={parentSession ? handleQuoteArtifact : undefined}
        onClose={() => {
          setArtifactKind(null);
          setArtifactSubRole(undefined);
          setArtifactRound(undefined);
        }}
      />

      {/* 调整角色抽屉（改引擎/模型/思考深度，保存即生效）；总控档列全角色 */}
      <RaceTuneSheet
        race={race}
        open={tuneOpen}
        onClose={closeTune}
        focusRole={tuneRole ?? undefined}
        overall={tuneOverall}
        reopenRounds={reopenTuneRounds}
      />
    </div>
  );
}
