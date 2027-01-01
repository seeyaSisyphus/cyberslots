/**
 * Race store — 桌面渲染层赛马只读视图模型仓。
 *
 * 纪律（P2 单一权威状态架构）：
 *  - 主进程 `RaceViewModelProjector` 是唯一权威态势来源；
 *  - 本 store 仅维护 `(producerEpoch, seq)` 单调快照消费：乱序/旧代际帧直接丢弃，
 *    跳号按需 `raceGet(raceId)` 补拉，不再存在事件折叠（applyRaceEvent）、
 *    `race.error` 二次补拉或业务乐观改写；
 *  - 泳道正文流仍由 `RaceLane` 直订 `chatStore`，本仓只管赛马视图模型与纯 UI 交互态。
 */

import { create } from 'zustand';

import type {
  RaceArtifactRequest,
  RaceHandoffToHostRequest,
  RaceHandoffToHostResult,
  RaceResumeOptions,
} from '@shared/ipc';
import type {
  RaceAdoptStrategy,
  RaceContinuationRef,
  RaceEventEnvelope,
  RaceFinalizeOptions,
  RacePreJudgeMode,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceRoleConfigs,
  RaceSetPreJudgeModeOptions,
  RaceStage,
  RaceUpdateRoleOptions,
  RaceUpdateRoleResult,
  RaceWorkflowMode,
} from '@shared/race';
import { formatRaceAnnouncePrompt } from '@shared/raceAnnounce';
import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import { isRoleParticipatingInMode } from '@shared/raceFlow';
import type { AuditorRole, RaceAuditRoleBinding } from '@shared/raceAuditRoles';
import { resolveEffectiveHostRaceLock, type RaceCloneSource } from '@shared/raceM3Ui';
import type { RaceLaunchPrefill } from '@shared-ui/hooks/useRaceLaunchController';
import {
  classifyRaceSnapshotPull,
  classifyRaceSnapshotPush,
  type RaceSnapshotCursor,
} from '@shared/raceSnapshotSync';
import { RACE_OVERRIDE_BLOCKED_BY_REPAIR } from '@shared/raceMachine';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import { raceErrorDismissSignature, type RaceViewModel } from '@shared/raceViewModel';
import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { getChatRaceBridge } from './chatRaceBridge';
import { captureInteractionRequestTime } from './interactionStateStore';
import { useTrustStore } from './trustStore';

interface RaceState {
  /** raceId → 主进程权威只读视图模型（严格按 `(producerEpoch, seq)` 单调更新）。 */
  races: Record<string, RaceViewModel>;
  /** 全部赛马角色会话 id 的稳定引用集合（随 races 变化重建，供消息流/审批卡 O(1) 查询）。 */
  raceRoleSessionIds: ReadonlySet<string>;
  /** raceId → 最近消费版本游标（供丢帧检测与慢拉回落防回归）。 */
  raceCursors: Record<string, RaceSnapshotCursor>;
  /** 当前全屏打开的赛马视图；null = 不在赛马视图。 */
  activeRaceId: string | null;
  /** 全局战报导出弹窗聚焦的赛马 id（支持在主对话里程碑卡片直接打开，无需离开当前对话）。 */
  battleReportRaceId: string | null;
  /** 会话 → 该会话最近打开的赛马（切回该会话时恢复；纯内存，不落盘）。 */
  raceViews: Record<string, string | undefined>;
  /** 发起面板（Composer 🏇 入口打开的配置对话框）。 */
  setupOpen: boolean;
  /** 发令请求在途（含 trustCheck 审批后 resume() 绕过发令窗本地 starting 态的路径）。 */
  creating: boolean;
  /** §4.4 从已有赛马复用配置克隆开新场。 */
  setupCloneSource: RaceCloneSource | null;
  /** 4 模式发令预填（PlanDoc「多模型审辩」/ Exit ③「转执行并审修」等）。 */
  setupPrefill: RaceLaunchPrefill | null;
  /** 显式指定的发令宿主会话 id（如总控台 Quick Zoom 中 activeSessionId 为空时由入口传入）。 */
  setupHostSessionId: string | null;
  /** 桌面按需拉取的赛马产物正文缓存（`raceArtifactCacheKey` 索引，与手机端同键）。 */
  artifactCache: Record<string, string>;
  /** 角色配置调整弹窗（按当前环节 / 整场总控两档，可选聚焦单角色）。 */
  tuneOpen: boolean;
  /** §4.1b 从未交付点「换执行者续修」进入调参时预填的追加轮数。 */
  tuneReopenRounds: number | null;
  /** 总控档：列全部角色，允许提前配置后续环节（环节内快捷入口为 false）。 */
  tuneOverall: boolean;
  /** 可选：从泳道头/角色卡直接打开时聚焦单个角色；null 表示展示本环节可调全集。 */
  tuneFocusRole: RaceRole | null;
  /** §4.3A 宿主 Composer 临时解锁记录（key = `${raceId}:${stage}`，仅内存）。 */
  hostLockUnlockedKeys: Record<string, true>;
  /** 纯 UI 展示关闭记录：raceId → 已关闭那一刻的错误签名（错误变化/清除时自动重武装）。 */
  errorDismissed: Record<string, string | undefined>;
  /** raceId → 整场赛马中止请求在途（顶栏中止按钮纯 UI 进行中态）。 */
  cancelling: Record<string, boolean>;
  /** 单角色停止请求在途状态（`${raceId}:${role}` -> true）。 */
  stoppingRoles: Record<string, boolean>;
  /** 阶段切换飘字：进入新环节时短暂提示，自动消失（RaceView 渲染）。 */
  stageFlash: { raceId: string; stage: RaceStage; seq: number } | null;
  /** 人工放行被拒绝的瞬态提示（含 workspace busy / 常规失败，由 AuditCard 展示）。 */
  overrideRejectNotice: { raceId: string; kind: 'blocked' | 'error'; seq: number } | null;
  init(): Promise<void>;
  openSetup(cloneFrom?: RaceCloneSource, prefill?: RaceLaunchPrefill, hostSessionId?: string): void;
  openSetupWithPrefill(prefill: RaceLaunchPrefill, hostSessionId?: string): void;
  closeSetup(): void;
  startRace(
    prompt: string,
    cwd: string,
    roles: RaceRoleConfigs,
    parentSessionId?: string,
    contextSeed?: string,
    preJudgeMode?: RacePreJudgeMode,
    designateStrategy?: RaceAdoptStrategy,
    designateComment?: string,
    attachments?: string[],
    contextRecipe?: import('@shared/raceContext').RaceContextRecipe,
    maxRepairRounds?: number,
    auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>,
    launchExtras?: {
      mode?: RaceWorkflowMode;
      sourcePlan?: string;
      inputRoute?: import('@shared/race').RaceInputRoute;
      critiqueSourceMessageId?: string;
      cloneFromBundleRef?: string;
      inheritedAttachmentTurnIds?: string[];
      inheritedImageLimit?: number;
      promptDerived?: boolean;
      continuation?: RaceContinuationRef;
      continuationRequestId?: string;
      auditGenericDefectOnly?: boolean;
    },
  ): Promise<void>;
  openRace(raceId: string, hostSessionId?: string): void;
  closeRace(): void;
  openBattleReport(raceId: string): void;
  closeBattleReport(): void;
  setRaceView(sessionId: string, raceId: string | undefined): void;
  unlockHostLockOnce(lockKey: string): void;
  adopt(strategy: RaceAdoptStrategy, comment?: string): Promise<void>;
  revokeAdopt(): Promise<void>;
  rerunJudge(): Promise<void>;
  revise(annotation: string): Promise<void>;
  finalize(opts?: RaceFinalizeOptions): Promise<void>;
  reopen(raceId: string, opts?: RaceReopenOptions): Promise<void>;
  setPreJudgeMode(raceId: string, opts: RaceSetPreJudgeModeOptions): Promise<void>;
  resumeRace(opts?: RaceResumeOptions): Promise<void>;
  resumeRaceById(raceId: string, opts?: RaceResumeOptions): Promise<void>;
  handoffToHost(req: RaceHandoffToHostRequest): Promise<RaceHandoffToHostResult>;
  fetchRaceArtifact(req: RaceArtifactRequest): Promise<string>;
  overrideAudit(): Promise<boolean>;
  clearOverrideRejectNotice(raceId?: string): void;
  openTune(focusRole?: RaceRole, opts?: { reopenRounds?: number }): void;
  openTuneOverall(): void;
  closeTune(): void;
  dismissError(): void;
  updateRole(role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions, targetRaceId?: string): Promise<RaceUpdateRoleResult>;
  retryRacer(role: RaceRole): Promise<void>;
  eliminateRacer(role: RaceRole): Promise<void>;
  setAuditorRoster(
    auditors: Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }>,
    targetRaceId?: string,
  ): Promise<void>;
  retryAuditor(role: AuditorRole): Promise<void>;
  eliminateAuditor(role: AuditorRole): Promise<void>;
  restartPlanning(): Promise<void>;
  cancelRace(): Promise<void>;
  stopRole(role: RaceRole): Promise<boolean>;
  acceptPreJudge(): Promise<void>;
  dismissPreJudge(): Promise<void>;
}

type SetFn = (fn: (s: RaceState) => Partial<RaceState>) => void;

let unsubscribe: (() => void) | undefined;

const STAGE_FLASH_MS = 2600;
const OVERRIDE_REJECT_MS = 4500;
const EMPTY_RACE_ROLE_SESSION_IDS: ReadonlySet<string> = new Set();
let flashSeq = 0;
let overrideRejectSeq = 0;

function deriveRaceRoleSessionIds(races: Record<string, RaceViewModel>): ReadonlySet<string> {
  const next = new Set<string>();
  for (const g of Object.values(races)) {
    for (const sid of Object.values(g.sessions)) {
      if (sid) next.add(sid);
    }
  }
  return next.size === 0 ? EMPTY_RACE_ROLE_SESSION_IDS : next;
}

function flashStage(set: SetFn, raceId: string, stage: RaceStage): void {
  const seq = ++flashSeq;
  set(() => ({ stageFlash: { raceId, stage, seq } }));
  window.setTimeout(() => {
    set((s) => (s.stageFlash?.seq === seq ? { stageFlash: null } : {}));
  }, STAGE_FLASH_MS);
}

function applyPulledViewModel(set: SetFn, vm: RaceViewModel): void {
  set((s) => {
    const existing = s.races[vm.id];
    const cur = existing ? s.raceCursors[vm.id] : undefined;
    const verdict = classifyRaceSnapshotPull(cur, vm.head);
    if (!verdict.apply) return {};
    const nextCursors = { ...s.raceCursors };
    if (verdict.nextCursor) {
      nextCursors[vm.id] = verdict.nextCursor;
    } else {
      delete nextCursors[vm.id];
    }
    const nextRaces = { ...s.races, [vm.id]: vm };
    return {
      races: nextRaces,
      raceRoleSessionIds: deriveRaceRoleSessionIds(nextRaces),
      raceCursors: nextCursors,
    };
  });
}

function clearRaceTransientError(set: SetFn, raceId: string): void {
  set((s) => {
    const cur = s.races[raceId];
    if (!cur?.error && s.errorDismissed[raceId] === undefined) return {};
    const nextRaces = cur?.error
      ? {
          ...s.races,
          [raceId]: {
            ...cur,
            error: undefined,
            banner:
              cur.banner.kind === 'error'
                ? { ...cur.banner, kind: (cur.interrupted ? 'halted' : 'none') as 'halted' | 'none', message: undefined }
                : cur.banner,
          },
        }
      : undefined;
    return {
      ...(nextRaces
        ? {
            races: nextRaces,
            raceRoleSessionIds: deriveRaceRoleSessionIds(nextRaces),
          }
        : {}),
      errorDismissed: { ...s.errorDismissed, [raceId]: undefined },
    };
  });
}

function refreshRace(set: SetFn, raceId: string): void {
  void window.cyberslots.raceGet(raceId).then((vm) => {
    if (vm) applyPulledViewModel(set, vm);
  });
}

function applyRaceEnvelope(set: SetFn, envelope: RaceEventEnvelope): void {
  const { raceId, event, viewModel } = envelope;

  // 新角色会话创建时同步会话目录（仅服务 RaceLane 对消息流的直接订阅与会话查找）。
  if (event.type === 'race.role') {
    const requestedAt = captureInteractionRequestTime();
    void window.cyberslots.sessionList().then((sessions) => getChatRaceBridge().setSessions(sessions, requestedAt));
  }

  let entered: RaceStage | undefined;
  let needRefetch = false;

  set((s) => {
    const existing = s.races[raceId];
    const cur = existing ? s.raceCursors[raceId] : undefined;
    const head = {
      producerEpoch: envelope.producerEpoch ?? viewModel?.head?.producerEpoch,
      seq: envelope.seq ?? viewModel?.head?.seq,
      revision: envelope.revision ?? viewModel?.head?.revision,
      hasSnapshot: Boolean(viewModel),
    };
    const decision = classifyRaceSnapshotPush(cur, head);

    if (decision.kind === 'discard') {
      return {};
    }
    if (decision.kind === 'gap' || decision.kind === 'refetchAll' || !viewModel) {
      needRefetch = true;
      return {};
    }

    if ((event.type === 'race.stage' || event.type === 'race.done') && existing?.stage !== viewModel.stage) {
      entered = viewModel.stage;
    }

    const nextCursors = { ...s.raceCursors };
    if (decision.nextCursor) {
      nextCursors[raceId] = decision.nextCursor;
    } else {
      delete nextCursors[raceId];
    }

    const resolvedVm =
      event.type === 'race.error' && event.message && !viewModel.error
        ? {
            ...viewModel,
            error: event.message,
            banner: { ...viewModel.banner, kind: 'error' as const, message: event.message },
          }
        : viewModel;
    const clearDismiss = event.type === 'race.error' || !resolvedVm.error;
    const nextRaces = { ...s.races, [raceId]: resolvedVm };
    return {
      races: nextRaces,
      raceRoleSessionIds: deriveRaceRoleSessionIds(nextRaces),
      raceCursors: nextCursors,
      ...(clearDismiss ? { errorDismissed: { ...s.errorDismissed, [raceId]: undefined } } : {}),
    };
  });

  if (needRefetch) refreshRace(set, raceId);
  if (entered) flashStage(set, raceId, entered);
}

export const useRaceStore = create<RaceState>((set, get) => ({
  races: {},
  raceRoleSessionIds: EMPTY_RACE_ROLE_SESSION_IDS,
  raceCursors: {},
  activeRaceId: null,
  battleReportRaceId: null,
  raceViews: {},
  setupOpen: false,
  creating: false,
  setupCloneSource: null,
  setupPrefill: null,
  setupHostSessionId: null,
  artifactCache: {},
  tuneOpen: false,
  tuneReopenRounds: null,
  tuneOverall: false,
  tuneFocusRole: null,
  hostLockUnlockedKeys: {},
  errorDismissed: {},
  cancelling: {},
  stoppingRoles: {},
  stageFlash: null,
  overrideRejectNotice: null,

  async init() {
    const list = await window.cyberslots.raceList();
    const races: Record<string, RaceViewModel> = {};
    const cursors: Record<string, RaceSnapshotCursor> = {};
    for (const vm of list) {
      const existing = get().races[vm.id];
      const cur = existing ? get().raceCursors[vm.id] : undefined;
      const verdict = classifyRaceSnapshotPull(cur, vm.head);
      if (!verdict.apply && existing) {
        races[vm.id] = existing;
        if (cur) cursors[vm.id] = cur;
      } else {
        races[vm.id] = vm;
        if (verdict.nextCursor) cursors[vm.id] = verdict.nextCursor;
      }
    }
    set({ races, raceRoleSessionIds: deriveRaceRoleSessionIds(races), raceCursors: cursors });
    unsubscribe?.();
    unsubscribe = window.cyberslots.onRaceEvent((envelope) => applyRaceEnvelope(set, envelope));
  },

  openSetup(cloneFrom, prefill, hostSessionId) {
    getChatRaceBridge().closeMissionZoom();
    set({
      setupOpen: true,
      setupCloneSource: cloneFrom ?? null,
      setupPrefill: prefill ?? null,
      setupHostSessionId: hostSessionId ?? null,
    });
  },

  openSetupWithPrefill(prefill, hostSessionId) {
    getChatRaceBridge().closeMissionZoom();
    set({
      setupOpen: true,
      setupCloneSource: null,
      setupPrefill: prefill,
      setupHostSessionId: hostSessionId ?? null,
    });
  },

  closeSetup() {
    set({ setupOpen: false, setupCloneSource: null, setupPrefill: null, setupHostSessionId: null });
  },

  async startRace(prompt, cwd, roles, parentSessionId, contextSeed, preJudgeMode, designateStrategy, designateComment, attachments, contextRecipe, maxRepairRounds, auditRoleBindings, launchExtras) {
    const mode = launchExtras?.mode ?? 'full';
    const trustEngines = [
      ...new Set(
        (Object.entries(roles) as Array<[RaceRole, RaceRoleConfig | undefined]>)
          .filter(([role, cfg]) => Boolean(cfg?.engine) && isRoleParticipatingInMode(role, mode))
          .map(([, cfg]) => cfg!.engine),
      ),
    ];
    const autoTrust = getChatRaceBridge().getWorkspaceAutoTrust();
    for (const engine of autoTrust ? [] : trustEngines) {
      const chk = await window.cyberslots.trustCheck({ engine, cwd }).catch(() => undefined);
      if (chk && !chk.trusted) {
        useTrustStore.getState().requestTrust({
          engine,
          cwd,
          resume: () => get().startRace(prompt, cwd, roles, parentSessionId, contextSeed, preJudgeMode, designateStrategy, designateComment, attachments, contextRecipe, maxRepairRounds, auditRoleBindings, launchExtras),
        });
        return;
      }
    }
    rlog.info('race', 'race start requested', { cwd, mode, promptChars: prompt.length, attachments: attachments?.length ?? 0, parentSessionId, preJudgeMode, maxRepairRounds });
    set({ creating: true });
    let vm: RaceViewModel;
    try {
      vm = await window.cyberslots.raceCreate({
        prompt,
        attachments,
        cwd,
        roles,
        parentSessionId,
        contextSeed,
        contextRecipe,
        maxRepairRounds,
        preJudgeMode,
        designateStrategy,
        designateComment,
        ...(auditRoleBindings && Object.keys(auditRoleBindings).length > 0 ? { auditRoleBindings } : {}),
        ...(launchExtras?.mode ? { mode: launchExtras.mode } : {}),
        ...(launchExtras?.sourcePlan ? { sourcePlan: launchExtras.sourcePlan } : {}),
        ...(launchExtras?.inputRoute ? { inputRoute: launchExtras.inputRoute } : {}),
        ...(launchExtras?.critiqueSourceMessageId ? { critiqueSourceMessageId: launchExtras.critiqueSourceMessageId } : {}),
        ...(launchExtras?.cloneFromBundleRef ? { cloneFromBundleRef: launchExtras.cloneFromBundleRef } : {}),
        ...(launchExtras?.inheritedAttachmentTurnIds !== undefined ? { inheritedAttachmentTurnIds: launchExtras.inheritedAttachmentTurnIds } : {}),
        ...(launchExtras?.inheritedImageLimit !== undefined ? { inheritedImageLimit: launchExtras.inheritedImageLimit } : {}),
        ...(launchExtras?.promptDerived ? { promptDerived: true } : {}),
        ...(launchExtras?.continuation ? { continuation: launchExtras.continuation } : {}),
        ...(launchExtras?.continuationRequestId ? { continuationRequestId: launchExtras.continuationRequestId } : {}),
        ...(launchExtras?.auditGenericDefectOnly ? { auditGenericDefectOnly: true } : {}),
      }).catch((err) => {
        rlog.error('race', 'raceCreate ipc failed', { cwd }, err);
        throw err;
      });
    } catch (err) {
      set({ creating: false });
      throw err;
    }
    if (parentSessionId) {
      const displayPrompt = vm.prompt || prompt;
      const announceTitle = displayPrompt ? formatRaceAnnouncePrompt(displayPrompt) : '';
      if (announceTitle) {
        getChatRaceBridge().announceSystem(
          parentSessionId,
          translate('raceAnnounceStarted', { prompt: announceTitle }),
        );
      } else if (displayPrompt.trim()) {
        getChatRaceBridge().announceSystem(parentSessionId, translate('raceAnnounceStartedBare'));
      }
      if (!vm.promptDerived && prompt) {
        getChatRaceBridge().autoTitleIfDefault(parentSessionId, prompt);
      }
    }
    applyPulledViewModel(set, vm);
    set((s) => ({
      activeRaceId: vm.id,
      creating: false,
      setupOpen: false,
      setupCloneSource: null,
      setupPrefill: null,
      setupHostSessionId: null,
      errorDismissed: { ...s.errorDismissed, [vm.id]: undefined },
      ...(parentSessionId ? { raceViews: { ...s.raceViews, [parentSessionId]: vm.id } } : {}),
    }));
  },

  openRace(raceId, hostSessionId) {
    getChatRaceBridge().closeMissionZoom();
    const rememberedSessionId = hostSessionId ?? getChatRaceBridge().getActiveSessionId();
    set((s) => ({
      activeRaceId: raceId,
      ...(rememberedSessionId ? { raceViews: { ...s.raceViews, [rememberedSessionId]: raceId } } : {}),
    }));
    refreshRace(set, raceId);
  },

  closeRace() {
    set({ activeRaceId: null });
  },

  openBattleReport(raceId) {
    if (!raceId) return;
    set({ battleReportRaceId: raceId });
    refreshRace(set, raceId);
  },

  closeBattleReport() {
    set({ battleReportRaceId: null });
  },

  setRaceView(sessionId, raceId) {
    if (!sessionId) return;
    set((s) => ({ raceViews: { ...s.raceViews, [sessionId]: raceId } }));
  },

  async adopt(strategy, comment) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    clearRaceTransientError(set, raceId);
    await window.cyberslots.raceAdopt(raceId, strategy, comment).catch((err) => {
      rlog.error('race', 'raceAdopt ipc failed', { raceId, strategy }, err);
      throw err;
    });
  },

  async revise(annotation) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    clearRaceTransientError(set, raceId);
    await window.cyberslots.raceRevise(raceId, annotation);
  },

  unlockHostLockOnce(lockKey) {
    set((s) => ({ hostLockUnlockedKeys: { ...s.hostLockUnlockedKeys, [lockKey]: true } }));
  },

  async finalize(opts) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceFinalize(raceId, opts).catch((err) => {
      rlog.error('race', 'raceFinalize ipc failed', { raceId }, err);
      throw err;
    });
  },

  async reopen(raceId, opts) {
    await window.cyberslots.raceReopen(raceId, opts).catch((err) => {
      rlog.error('race', 'raceReopen ipc failed', { raceId }, err);
      throw err;
    });
  },

  async setPreJudgeMode(raceId, opts) {
    const hasRole = preJudgeModeHasRole(opts.mode);
    const payload: RaceSetPreJudgeModeOptions = {
      mode: opts.mode,
      ...(opts.mode === 'designate'
        ? {
            ...(opts.designateStrategy ? { designateStrategy: opts.designateStrategy } : {}),
            ...(opts.designateComment !== undefined ? { designateComment: opts.designateComment } : {}),
          }
        : {}),
      ...(hasRole && opts.preJudgeConfig
        ? {
            preJudgeConfig: {
              engine: opts.preJudgeConfig.engine,
              modelId: opts.preJudgeConfig.modelId.trim(),
              ...(opts.preJudgeConfig.effort ? { effort: opts.preJudgeConfig.effort } : {}),
            },
          }
        : {}),
    };
    await window.cyberslots.raceSetPreJudgeMode(raceId, payload).catch((err) => {
      rlog.error('race', 'raceSetPreJudgeMode ipc failed', { raceId }, err);
      throw err;
    });
  },

  async resumeRaceById(raceId, opts) {
    if (!raceId) return;
    try {
      if (opts) {
        await window.cyberslots.raceResume(raceId, opts);
      } else {
        await window.cyberslots.raceResume(raceId);
      }
    } catch (err) {
      rlog.error('race', 'raceResume ipc failed', { raceId }, err);
      refreshRace(set, raceId);
      throw err;
    }
  },

  async resumeRace(opts) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await get().resumeRaceById(raceId, opts);
  },

  async handoffToHost(req) {
    return window.cyberslots.raceHandoffToHost(req);
  },

  async fetchRaceArtifact(req) {
    const key = raceArtifactCacheKey(req.raceId, req.kind, {
      subRole: req.subRole,
      round: req.round,
    });
    const res = await window.cyberslots.raceArtifact(req);
    set((s) => ({ artifactCache: { ...s.artifactCache, [key]: res.text } }));
    return res.text;
  },

  async overrideAudit() {
    const raceId = get().activeRaceId;
    if (!raceId) return false;
    set((s) => (s.overrideRejectNotice?.raceId === raceId ? { overrideRejectNotice: null } : {}));
    try {
      await window.cyberslots.raceOverrideAudit(raceId);
      set((s) => (s.overrideRejectNotice?.raceId === raceId ? { overrideRejectNotice: null } : {}));
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isBlocked = msg.includes(RACE_OVERRIDE_BLOCKED_BY_REPAIR);
      if (isBlocked) {
        rlog.info('race', 'raceOverrideAudit blocked by active repair', { raceId });
      } else {
        rlog.error('race', 'raceOverrideAudit ipc failed', { raceId }, err);
      }
      const seq = ++overrideRejectSeq;
      set(() => ({ overrideRejectNotice: { raceId, kind: isBlocked ? 'blocked' : 'error', seq } }));
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          set((s) => (s.overrideRejectNotice?.seq === seq ? { overrideRejectNotice: null } : {}));
        }, OVERRIDE_REJECT_MS);
      }
      const vm = await window.cyberslots.raceGet(raceId).catch(() => null);
      if (vm) applyPulledViewModel(set, vm);
      return false;
    }
  },

  clearOverrideRejectNotice(raceId) {
    set((s) => {
      if (!s.overrideRejectNotice) return {};
      if (raceId && s.overrideRejectNotice.raceId !== raceId) return {};
      return { overrideRejectNotice: null };
    });
  },

  openTune(focusRole, opts) {
    set({
      tuneOpen: true,
      tuneOverall: false,
      tuneFocusRole: typeof focusRole === 'string' ? focusRole : null,
      tuneReopenRounds: opts?.reopenRounds ?? null,
    });
  },

  openTuneOverall() {
    set({ tuneOpen: true, tuneOverall: true, tuneFocusRole: null, tuneReopenRounds: null });
  },

  closeTune() {
    set({ tuneOpen: false, tuneOverall: false, tuneFocusRole: null, tuneReopenRounds: null });
  },

  dismissError() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    set((s) => ({
      errorDismissed: {
        ...s.errorDismissed,
        [raceId]: raceErrorDismissSignature(s.races[raceId]),
      },
    }));
  },

  async updateRole(role, cfg, opts, targetRaceId) {
    const raceId = targetRaceId ?? get().activeRaceId;
    if (!raceId) return {};
    return (await window.cyberslots.raceUpdateRole(raceId, role, cfg, opts)) ?? {};
  },

  async revokeAdopt() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceRevokeAdopt(raceId);
  },

  async rerunJudge() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceRerunJudge(raceId);
  },

  async retryRacer(role) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceRetryRacer(raceId, role);
  },

  async eliminateRacer(role) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceEliminate(raceId, role);
  },

  async setAuditorRoster(auditors, targetRaceId) {
    const raceId = targetRaceId ?? get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceSetAuditorRoster(raceId, auditors);
  },

  async retryAuditor(role) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceRetryAuditor(raceId, role);
  },

  async eliminateAuditor(role) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceEliminateAuditor(raceId, role);
  },

  async restartPlanning() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceRestartPlanning(raceId);
  },

  async cancelRace() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    if (get().cancelling[raceId]) return;
    set((s) => ({ cancelling: { ...s.cancelling, [raceId]: true } }));
    try {
      await window.cyberslots.raceCancel(raceId).catch((err) => {
        rlog.error('race', 'raceCancel ipc failed', { raceId }, err);
        throw err;
      });
    } finally {
      set((s) => ({ cancelling: { ...s.cancelling, [raceId]: false } }));
    }
  },

  async stopRole(role) {
    const raceId = get().activeRaceId;
    if (!raceId) return false;
    const key = `${raceId}:${role}`;
    if (get().stoppingRoles[key]) return false;
    set((s) => ({ stoppingRoles: { ...s.stoppingRoles, [key]: true } }));
    try {
      return await window.cyberslots.raceStopRole(raceId, role).catch((err) => {
        rlog.error('race', 'raceStopRole ipc failed', { raceId, role }, err);
        throw err;
      });
    } finally {
      set((s) => {
        const next = { ...s.stoppingRoles };
        delete next[key];
        return { stoppingRoles: next };
      });
    }
  },

  async acceptPreJudge() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    clearRaceTransientError(set, raceId);
    await window.cyberslots.raceAcceptPreJudge(raceId).catch((err) => {
      rlog.error('race', 'raceAcceptPreJudge ipc failed', { raceId }, err);
      throw err;
    });
  },

  async dismissPreJudge() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceDismissPreJudge(raceId);
  },
}));

/** 若宿主当前处于赛马写锁阶段且用户已点「本阶段放行」，返回精确的写锁放行键（`id:mode:stage:repairRound`）。 */
export function activeBypassRaceHostLockKey(sessionId: string): string | undefined {
  const { races, hostLockUnlockedKeys } = useRaceStore.getState();
  const lock = resolveEffectiveHostRaceLock(Object.values(races), sessionId, hostLockUnlockedKeys);
  if (!lock || lock.locked) return undefined;
  return hostLockUnlockedKeys[lock.lockKey] ? lock.lockKey : undefined;
}
