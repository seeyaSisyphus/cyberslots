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
  RaceAdoptStrategy,
  RaceEventEnvelope,
  RaceFinalizeOptions,
  RacePreJudgeMode,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceRoleConfigs,
  RaceSetPreJudgeModeOptions,
  RaceStage,
  RaceSteerableRole,
  RaceUpdateRoleOptions,
} from '@shared/race';
import type { RaceCloneSource } from '@shared/raceM3Ui';
import {
  classifyRaceSnapshotPull,
  classifyRaceSnapshotPush,
  type RaceSnapshotCursor,
} from '@shared/raceSnapshotSync';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import { raceErrorDismissSignature, type RaceViewModel } from '@shared/raceViewModel';
import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { getChatRaceBridge } from './chatRaceBridge';
import { useTrustStore } from './trustStore';

interface RaceState {
  /** raceId → 主进程权威只读视图模型（严格按 `(producerEpoch, seq)` 单调更新）。 */
  races: Record<string, RaceViewModel>;
  /** raceId → 最近消费版本游标（供丢帧检测与慢拉回落防回归）。 */
  raceCursors: Record<string, RaceSnapshotCursor>;
  /** 当前全屏打开的赛马视图；null = 不在赛马视图。 */
  activeRaceId: string | null;
  /** 会话 → 该会话最近打开的赛马（切回该会话时恢复；纯内存，不落盘）。 */
  raceViews: Record<string, string | undefined>;
  /** 发起面板（Composer 🏇 入口打开的配置对话框）。 */
  setupOpen: boolean;
  /** §4.4 从已有赛马复用配置克隆开新场。 */
  setupCloneSource: RaceCloneSource | null;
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
  /** §4.3A 从宿主锁定条跳转赛马并自动展开对应角色介入区。 */
  interventionFocus: { raceId: string; role: RaceSteerableRole; nonce: number } | null;
  /** 纯 UI 展示关闭记录：raceId → 已关闭那一刻的错误签名（错误变化/清除时自动重武装）。 */
  errorDismissed: Record<string, string | undefined>;
  /** raceId → 整场赛马中止请求在途（顶栏中止按钮纯 UI 进行中态）。 */
  cancelling: Record<string, boolean>;
  /** 单角色停止请求在途状态（`${raceId}:${role}` -> true）。 */
  stoppingRoles: Record<string, boolean>;
  /** 阶段切换飘字：进入新环节时短暂提示，自动消失（RaceView 渲染）。 */
  stageFlash: { raceId: string; stage: RaceStage; seq: number } | null;
  init(): Promise<void>;
  openSetup(cloneFrom?: RaceCloneSource): void;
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
  ): Promise<void>;
  openRace(raceId: string): void;
  openRaceIntervention(raceId: string, role: RaceSteerableRole): void;
  closeRace(): void;
  setRaceView(sessionId: string, raceId: string | undefined): void;
  unlockHostLockOnce(lockKey: string): void;
  adopt(strategy: RaceAdoptStrategy, comment?: string): Promise<void>;
  revokeAdopt(): Promise<void>;
  rerunJudge(): Promise<void>;
  revise(annotation: string): Promise<void>;
  finalize(opts?: RaceFinalizeOptions): Promise<void>;
  reopen(raceId: string, opts?: RaceReopenOptions): Promise<void>;
  setPreJudgeMode(raceId: string, opts: RaceSetPreJudgeModeOptions): Promise<void>;
  resumeRace(): Promise<void>;
  resumeRaceById(raceId: string): Promise<void>;
  overrideAudit(): Promise<void>;
  openTune(focusRole?: RaceRole, opts?: { reopenRounds?: number }): void;
  openTuneOverall(): void;
  closeTune(): void;
  dismissError(): void;
  updateRole(role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions): Promise<void>;
  retryRacer(role: RaceRole): Promise<void>;
  eliminateRacer(role: RaceRole): Promise<void>;
  restartPlanning(): Promise<void>;
  cancelRace(): Promise<void>;
  stopRole(role: RaceRole): Promise<boolean>;
  acceptPreJudge(): Promise<void>;
  dismissPreJudge(): Promise<void>;
}

type SetFn = (fn: (s: RaceState) => Partial<RaceState>) => void;

let unsubscribe: (() => void) | undefined;

const STAGE_FLASH_MS = 2600;
let flashSeq = 0;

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
    return {
      races: { ...s.races, [vm.id]: vm },
      raceCursors: nextCursors,
    };
  });
}

function clearRaceTransientError(set: SetFn, raceId: string): void {
  set((s) => {
    const cur = s.races[raceId];
    if (!cur?.error && s.errorDismissed[raceId] === undefined) return {};
    return {
      ...(cur?.error
        ? {
            races: {
              ...s.races,
              [raceId]: {
                ...cur,
                error: undefined,
                banner:
                  cur.banner.kind === 'error'
                    ? { ...cur.banner, kind: cur.interrupted ? 'halted' : 'none', message: undefined }
                    : cur.banner,
              },
            },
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
    void window.cyberslots.sessionList().then((sessions) => getChatRaceBridge().setSessions(sessions));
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
    return {
      races: { ...s.races, [raceId]: resolvedVm },
      raceCursors: nextCursors,
      ...(clearDismiss ? { errorDismissed: { ...s.errorDismissed, [raceId]: undefined } } : {}),
    };
  });

  if (needRefetch) refreshRace(set, raceId);
  if (entered) flashStage(set, raceId, entered);
}

export const useRaceStore = create<RaceState>((set, get) => ({
  races: {},
  raceCursors: {},
  activeRaceId: null,
  raceViews: {},
  setupOpen: false,
  setupCloneSource: null,
  tuneOpen: false,
  tuneReopenRounds: null,
  tuneOverall: false,
  tuneFocusRole: null,
  hostLockUnlockedKeys: {},
  interventionFocus: null,
  errorDismissed: {},
  cancelling: {},
  stoppingRoles: {},
  stageFlash: null,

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
    set({ races, raceCursors: cursors });
    unsubscribe?.();
    unsubscribe = window.cyberslots.onRaceEvent((envelope) => applyRaceEnvelope(set, envelope));
  },

  openSetup(cloneFrom) {
    set({ setupOpen: true, setupCloneSource: cloneFrom ?? null });
  },

  closeSetup() {
    set({ setupOpen: false, setupCloneSource: null });
  },

  async startRace(prompt, cwd, roles, parentSessionId, contextSeed, preJudgeMode, designateStrategy, designateComment, attachments, contextRecipe, maxRepairRounds) {
    const trustEngines = [...new Set(Object.values(roles).map((r) => r?.engine).filter((e): e is NonNullable<typeof e> => !!e))];
    const autoTrust = getChatRaceBridge().getWorkspaceAutoTrust();
    for (const engine of autoTrust ? [] : trustEngines) {
      const chk = await window.cyberslots.trustCheck({ engine, cwd }).catch(() => undefined);
      if (chk && !chk.trusted) {
        useTrustStore.getState().requestTrust({
          engine,
          cwd,
          resume: () => get().startRace(prompt, cwd, roles, parentSessionId, contextSeed, preJudgeMode, designateStrategy, designateComment, attachments, contextRecipe, maxRepairRounds),
        });
        return;
      }
    }
    rlog.info('race', 'race start requested', { cwd, promptChars: prompt.length, attachments: attachments?.length ?? 0, parentSessionId, preJudgeMode, maxRepairRounds });
    const vm = await window.cyberslots.raceCreate({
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
    }).catch((err) => {
      rlog.error('race', 'raceCreate ipc failed', { cwd }, err);
      throw err;
    });
    if (parentSessionId) {
      const announceKey = roles?.racerC ? 'raceAnnounceStartedThree' : 'raceAnnounceStarted';
      getChatRaceBridge().announceSystem(parentSessionId, translate(announceKey, { prompt: prompt.slice(0, 40) }));
      getChatRaceBridge().autoTitleIfDefault(parentSessionId, prompt);
    }
    applyPulledViewModel(set, vm);
    set((s) => ({
      activeRaceId: vm.id,
      setupOpen: false,
      setupCloneSource: null,
      errorDismissed: { ...s.errorDismissed, [vm.id]: undefined },
      ...(parentSessionId ? { raceViews: { ...s.raceViews, [parentSessionId]: vm.id } } : {}),
    }));
  },

  openRace(raceId) {
    const activeSessionId = getChatRaceBridge().getActiveSessionId();
    set((s) => ({
      activeRaceId: raceId,
      ...(activeSessionId ? { raceViews: { ...s.raceViews, [activeSessionId]: raceId } } : {}),
    }));
    refreshRace(set, raceId);
  },

  closeRace() {
    set({ activeRaceId: null });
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

  openRaceIntervention(raceId, role) {
    const activeSessionId = getChatRaceBridge().getActiveSessionId();
    set((s) => ({
      activeRaceId: raceId,
      interventionFocus: { raceId, role, nonce: (s.interventionFocus?.nonce ?? 0) + 1 },
      ...(activeSessionId ? { raceViews: { ...s.raceViews, [activeSessionId]: raceId } } : {}),
    }));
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

  async resumeRaceById(raceId) {
    if (!raceId) return;
    try {
      await window.cyberslots.raceResume(raceId);
    } catch (err) {
      rlog.error('race', 'raceResume ipc failed', { raceId }, err);
      refreshRace(set, raceId);
      throw err;
    }
  },

  async resumeRace() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await get().resumeRaceById(raceId);
  },

  async overrideAudit() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceOverrideAudit(raceId);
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

  async updateRole(role, cfg, opts) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceUpdateRole(raceId, role, cfg, opts);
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
