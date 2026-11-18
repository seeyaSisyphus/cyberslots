/**
 * Race store — renderer-side state slice for the 赛马 (model racing)
 * feature. Folds RaceEvent pushes into RaceGroup snapshots and fronts the
 * race IPC actions.
 *
 * Deliberately decoupled from chatStore: race lanes subscribe to their role
 * session's message ui via chatStore themselves (engine events for role
 * sessions flow through the normal engine:event pipeline).
 */

import { create } from 'zustand';

import type { RaceAdoptStrategy, RaceEventEnvelope, RaceGroup, RacePreJudgeMode, RaceRole, RaceRoleConfig, RaceRoleConfigs, RaceStage } from '@shared/race';
import { raceOutcome } from '@shared/race';
import { raceRoleKey, translate } from '../i18n';
import { rlog } from '../log/logger';
import { useTrustStore } from './trustStore';
import { getChatRaceBridge } from './chatRaceBridge';

interface RaceState {
  /** raceId → 最新快照（编排事件就地合并；缺失时整体拉取）。 */
  races: Record<string, RaceGroup>;
  /** 当前全屏打开的赛马视图；null = 不在赛马视图。 */
  activeRaceId: string | null;
  /** 会话 → 该会话最近打开的赛马（切回该会话时恢复；纯内存，不落盘）。 */
  raceViews: Record<string, string | undefined>;
  /** 发起面板（Composer 🏇 入口打开的配置对话框）。 */
  setupOpen: boolean;
  /** 角色配置调整弹窗（按当前环节 / 整场总控两档）。 */
  tuneOpen: boolean;
  /** 总控档：列全部角色，允许提前配置后续环节（环节内快捷入口为 false）。 */
  tuneOverall: boolean;
  /** raceId → 最近一次编排错误（视图顶部横幅展示）。 */
  errors: Record<string, string | undefined>;
  /** raceId → 整场赛马中止请求在途（顶栏中止按钮进行中态）。 */
  cancelling: Record<string, boolean>;
  /** raceId → AI 初审是否正在评审中（内存态，事件驱动；UI 据此显示"AI 评审中"等待态）。 */
  preJudging: Record<string, boolean>;
  /** 阶段切换飘字：进入新环节时短暂提示，自动消失（RaceView 渲染）。 */
  stageFlash: { raceId: string; stage: RaceStage; seq: number } | null;
  init(): Promise<void>;
  openSetup(): void;
  closeSetup(): void;
  /** 发令：创建并立即开跑，同时进入赛马视图（寄生于宿主对话）。
   *  attachments 为任务附件绝对路径（图片等），随双选手规划回合发给引擎。 */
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
  ): Promise<void>;
  openRace(raceId: string): void;
  closeRace(): void;
  /** 记录某会话当前关联的赛马视图（传 undefined 表示清除）。 */
  setRaceView(sessionId: string, raceId: string | undefined): void;
  /** ④a 采纳决策（4 选 1 + 可选评语）。 */
  adopt(strategy: RaceAdoptStrategy, comment?: string): Promise<void>;
  /** ④a 反悔：撤回采纳决策（裁判尚未出方案时），回到选策略关口。 */
  revokeAdopt(): Promise<void>;
  /** 让裁判按既定策略重新出方案（换裁判引擎后手动重跑，v+1 覆盖）。 */
  rerunJudge(): Promise<void>;
  /** ④c 批注 → 裁判修订。 */
  revise(annotation: string): Promise<void>;
  /** 定稿 → Builder。 */
  finalize(): Promise<void>;
  /** 重启后继续被打断的赛马（重跑当前阶段）。 */
  resumeRace(): Promise<void>;
  /** 同上，但显式指定 raceId（对话页横条不在赛马视图内，无 activeRaceId）。 */
  resumeRaceById(raceId: string): Promise<void>;
  /** 审计未通过时由用户人工放行：接受当前实现并交付。 */
  overrideAudit(): Promise<void>;
  openTune(): void;
  /** 顶栏总控：列全部角色（可提前配置后续环节角色）。 */
  openTuneOverall(): void;
  closeTune(): void;
  /** 手动关闭错误横幅（仅清本地展示态，不影响主进程编排；阶段重试
   *  入口仍在各泳道的「重试」按钮上）。 */
  dismissError(): void;
  /** 重试前调整选手配置（仅 racerA/racerB）。 */
  updateRole(role: RaceRole, cfg: RaceRoleConfig): Promise<void>;
  /** 单选手重试：只补跑该选手当前阶段回合。 */
  retryRacer(role: RaceRole): Promise<void>;
  /** ✂ 剔除选手（三人以上在场且裁判选策略前；不可逆）。 */
  eliminateRacer(role: RaceRole): Promise<void>;
  /** 裁判选策略前回退：清空产物重跑双规划。 */
  restartPlanning(): Promise<void>;
  cancelRace(): Promise<void>;
  /** 采纳 AI 初审的推荐策略。 */
  acceptPreJudge(): Promise<void>;
  /** 忽略 AI 初审推荐，回到纯人工 4 选 1。 */
  dismissPreJudge(): Promise<void>;
}

type SetFn = (fn: (s: RaceState) => Partial<RaceState>) => void;

let unsubscribe: (() => void) | undefined;

/** 事件先于快照到达（如刚创建）时，整体拉一次该 race。 */
function refreshRace(set: SetFn, raceId: string): void {
  void window.cyberslots.raceGet(raceId).then((g) => {
    if (g) set((s) => ({ races: { ...s.races, [raceId]: g } }));
  });
}

// 阶段飘字自动消失：时长与 index.css 的 race-stage-toast 动画同步，
// 动画淡出结束后 store 才清掉，避免元素在淡出中途被突然卸载。
const STAGE_FLASH_MS = 2600;
let flashSeq = 0;

function flashStage(set: SetFn, raceId: string, stage: RaceStage): void {
  const seq = ++flashSeq;
  set(() => ({ stageFlash: { raceId, stage, seq } }));
  window.setTimeout(() => {
    // 只清自己那条：期间又来了新飘字（seq 更大）则由新定时器负责。
    set((s) => (s.stageFlash?.seq === seq ? { stageFlash: null } : {}));
  }, STAGE_FLASH_MS);
}

function applyRaceEvent(set: SetFn, envelope: RaceEventEnvelope): void {
  const { raceId, event } = envelope;
  // 阶段确实发生变化时记下新阶段，set 完成后触发飘字（避免在
  // set 回调内嵌套 set 副作用）。
  let entered: RaceStage | undefined;
  set((s) => {
    const g = s.races[raceId];
    if (!g) {
      refreshRace(set, raceId);
      return {};
    }
    const next: RaceGroup = { ...g, updatedAt: envelope.ts };
    switch (event.type) {
      case 'race.stage':
        // 阶段推进 = 上一个错误已翻篇，顺手清掉错误横幅。
        if (g.stage !== event.stage) entered = event.stage;
        next.stage = event.stage;
        next.stageAt = event.stageAt;
        next.roleAt = undefined;
        next.preparingRoles = undefined;
        return { races: { ...s.races, [raceId]: next }, errors: { ...s.errors, [raceId]: undefined } };
      case 'race.timer':
        // 计时窗起停（AI 开始/结束跑）：只动 stageAt，不带阶段飘字与错误横幅
        // 副作用 —— 等人工期间 stageAt 为空即停表。
        next.stageAt = event.stageAt;
        break;
      case 'race.roleTimer':
        next.roleAt = event.roleAt;
        break;
      case 'race.preparing':
        next.preparingRoles = event.preparingRoles;
        break;
      case 'race.role': {
        next.sessions = { ...next.sessions, [event.role]: event.sessionId };
        // 角色会话由主进程创建，renderer 会话表未收录 → 拉一次，
        // 使泳道能读到该会话真实运行状态（后续 session.status 实时更新）。
        void window.cyberslots.sessionList().then((sessions) => getChatRaceBridge().setSessions(sessions));
        break;
      }
      case 'race.artifacts':
        next.artifacts = event.artifacts;
        break;
      case 'race.eliminated': {
        next.eliminated = [...(g.eliminated ?? []), event.role];
        // 剔除痕迹回流宿主对话；若错误横幅正是被剔者贡献的，一并清掉。
        if (g.parentSessionId) {
          getChatRaceBridge().announceSystem(
            g.parentSessionId,
            translate('raceAnnounceEliminated', { role: translate(raceRoleKey(event.role)) }),
          );
        }
        return { races: { ...s.races, [raceId]: next }, errors: { ...s.errors, [raceId]: undefined } };
      }
      case 'race.finalPlan':
        next.finalPlan = event.text;
        next.finalPlanVersion = event.version;
        break;
      case 'race.audit':
        next.audit = { passed: event.passed, issues: event.issues, body: event.body };
        next.repairRound = event.repairRound;
        break;
      case 'race.repair':
        next.repairHistory = event.repairHistory;
        break;
      case 'race.stats':
        next.stats = event.stats;
        if ('roleAt' in event) next.roleAt = event.roleAt;
        break;
      case 'race.bgDrain': {
        const cur = g.bgDrainSessions ?? [];
        const updated = event.awaiting
          ? (cur.includes(event.sessionId) ? cur : [...cur, event.sessionId])
          : cur.filter((id) => id !== event.sessionId);
        next.bgDrainSessions = updated.length ? updated : undefined;
        break;
      }
      case 'race.done': {
        const parentSessionId = g.parentSessionId;
        if (g.stage !== 'done') entered = 'done';
        next.stage = 'done';
        next.bgDrainSessions = undefined;
        next.roleAt = undefined;
        next.preparingRoles = undefined;
        next.delivered = event.delivered;
        next.auditOverridden = event.overridden;
        // 产出回流宿主对话：把最终方案 + 执行结果发给宿主对话的引擎，
        // 使 AI 上下文包含赛马产物 —— 用户可直接就方案提问。
        // UI 上渲染为赛马结果卡片（MessageItem 识别 raceResult 标记）。
        if (parentSessionId && g.finalPlan) {
          const sid = parentSessionId;
          const plan = g.finalPlan;
          void getChatRaceBridge().sendRaceResult(sid, {
            raceId: g.id,
            prompt: g.prompt,
            finalPlan: plan,
            version: g.finalPlanVersion,
            delivered: event.delivered,
            overridden: event.overridden,
            auditPassed: !!g.audit?.passed,
            repairRound: g.repairRound,
          }).catch((err) => {
            rlog.error('race', 'sendRaceResult failed, fallback to announce', { raceId: g.id }, err);
            // 降级：发不出去至少留一条公告，用户知道赛马完成了。
            getChatRaceBridge().announceSystem(
              sid,
              event.overridden
                ? translate('raceAnnounceDoneDeliveredOverride', { prompt: g.prompt.slice(0, 40), v: g.finalPlanVersion })
                : event.delivered
                ? translate('raceAnnounceDoneDelivered', { prompt: g.prompt.slice(0, 40), v: g.finalPlanVersion })
                : raceOutcome(g) === 'undelivered'
                ? translate('raceAnnounceDoneUndelivered', { prompt: g.prompt.slice(0, 40) })
                : translate('raceAnnounceDoneAborted', { prompt: g.prompt.slice(0, 40) }),
            );
          });
        } else if (parentSessionId) {
          // 无最终方案（中止/修复耗尽）→ 仍发公告告知用户。
          getChatRaceBridge().announceSystem(
            parentSessionId,
            event.overridden
              ? translate('raceAnnounceDoneDeliveredOverride', { prompt: g.prompt.slice(0, 40), v: g.finalPlanVersion })
              : event.delivered
              ? translate('raceAnnounceDoneDelivered', { prompt: g.prompt.slice(0, 40), v: g.finalPlanVersion })
              : raceOutcome(g) === 'undelivered'
                ? translate('raceAnnounceDoneUndelivered', { prompt: g.prompt.slice(0, 40) })
                : translate('raceAnnounceDoneAborted', { prompt: g.prompt.slice(0, 40) }),
          );
        }
        break;
      }
      case 'race.error':
        return {
          races: { ...s.races, [raceId]: next },
          errors: { ...s.errors, [raceId]: event.message },
        };
      // ---- AI 初审（pre-judge）事件 ----
      case 'race.preJudgeReviewing':
        return { preJudging: { ...s.preJudging, [raceId]: true } };
      case 'race.preJudgeRecommendation':
        next.preJudgeRecommendation = event.recommendation;
        return { races: { ...s.races, [raceId]: next }, preJudging: { ...s.preJudging, [raceId]: false } };
      case 'race.preJudgeAutoAdopted':
        // auto 模式：AI 已自动采纳，乐观设置 adopt（权威快照随 finalPlan 事件到达）。
        next.adopt = { strategy: event.strategy };
        return { races: { ...s.races, [raceId]: next }, preJudging: { ...s.preJudging, [raceId]: false } };
      case 'race.preJudgeUnavailable':
        // 降级：清除推荐（若有），UI 回到纯人工 4 选 1。
        next.preJudgeRecommendation = undefined;
        return { races: { ...s.races, [raceId]: next }, preJudging: { ...s.preJudging, [raceId]: false } };
      case 'race.autoFinalized':
        // 全自动模式：裁判出方案后自动定稿。finalPlan 已在 race.finalPlan 中设置，
        // stage 会在后续 race.stage 事件中变为 building。无需额外操作，事件仅供 UI 提示。
        break;
    }
    return { races: { ...s.races, [raceId]: next } };
  });
  if (entered) flashStage(set, raceId, entered);
  // race.error 事件只带文案，不带「是否已打断」：主进程 safe() 在发事件的同时把
  // `interrupted`/`error` 落进权威库，渲染层若只记 errors 映射，races[id].interrupted
  // 会一直停在旧值 —— 总控台赛马条（读 races[].interrupted）就会把一场已停摆的赛马
  // 继续画成「审计中」且没有「继续」入口。视图侧只许同步（契约 278）：拉一次快照盖回。
  if (event.type === 'race.error') refreshRace(set, raceId);
}

export const useRaceStore = create<RaceState>((set, get) => ({
  races: {},
  activeRaceId: null,
  raceViews: {},
  setupOpen: false,
  tuneOpen: false,
  tuneOverall: false,
  errors: {},
  cancelling: {},
  preJudging: {},
  stageFlash: null,

  async init() {
    const list = await window.cyberslots.raceList();
    set({ races: Object.fromEntries(list.map((g) => [g.id, g])) });
    unsubscribe?.();
    unsubscribe = window.cyberslots.onRaceEvent((envelope) => applyRaceEvent(set, envelope));
  },

  openSetup() {
    set({ setupOpen: true });
  },

  closeSetup() {
    set({ setupOpen: false });
  },

  async startRace(prompt, cwd, roles, parentSessionId, contextSeed, preJudgeMode, designateStrategy, designateComment, attachments, contextRecipe) {
    // workspaceTrust 预查：任一参赛引擎未信任该目录 → 弹信任框，确认后重试整场。
    const trustEngines = [...new Set(Object.values(roles).map((r) => r?.engine).filter((e): e is NonNullable<typeof e> => !!e))];
    // 自动信任开启时跳过预查 — 主进程 create 卡口会逐会话静默落信任。
    const autoTrust = getChatRaceBridge().getWorkspaceAutoTrust();
    for (const engine of autoTrust ? [] : trustEngines) {
      const chk = await window.cyberslots.trustCheck({ engine, cwd }).catch(() => undefined);
      if (chk && !chk.trusted) {
        useTrustStore.getState().requestTrust({
          engine,
          cwd,
          resume: () => get().startRace(prompt, cwd, roles, parentSessionId, contextSeed, preJudgeMode, designateStrategy, designateComment, attachments, contextRecipe),
        });
        return;
      }
    }
    rlog.info('race', 'race start requested', { cwd, promptChars: prompt.length, attachments: attachments?.length ?? 0, parentSessionId, preJudgeMode });
    const g = await window.cyberslots.raceCreate({ prompt, attachments, cwd, roles, parentSessionId, contextSeed, contextRecipe, preJudgeMode, designateStrategy, designateComment }).catch((err) => {
      rlog.error('race', 'raceCreate ipc failed', { cwd }, err);
      throw err;
    });
    // 发起痕迹回流宿主对话 —— 历史里能翻到"这里跑过一场赛马"。
    if (parentSessionId) {
      const announceKey = roles?.racerC ? 'raceAnnounceStartedThree' : 'raceAnnounceStarted';
      getChatRaceBridge().announceSystem(parentSessionId, translate(announceKey, { prompt: prompt.slice(0, 40) }));
      // 无提问直发赛马：宿主对话仍是默认标题时，用赛马任务当首条消息命名。
      getChatRaceBridge().autoTitleIfDefault(parentSessionId, prompt);
    }
    set((s) => ({
      races: { ...s.races, [g.id]: g },
      activeRaceId: g.id,
      setupOpen: false,
      errors: { ...s.errors, [g.id]: undefined },
      ...(parentSessionId ? { raceViews: { ...s.raceViews, [parentSessionId]: g.id } } : {}),
    }));
  },

  openRace(raceId) {
    const activeSessionId = getChatRaceBridge().getActiveSessionId();
    set((s) => ({
      activeRaceId: raceId,
      ...(activeSessionId ? { raceViews: { ...s.raceViews, [activeSessionId]: raceId } } : {}),
    }));
    refreshRace(set, raceId); // 后台跑的赛马重新打开时同步最新快照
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
    // 乐观标记 adopt，UI 立即切到「裁判出方案中」并清掉上一轮裁判瞬态错误。
    set((s) => {
      const g = s.races[raceId];
      return {
        ...(g ? { races: { ...s.races, [raceId]: { ...g, adopt: { strategy, comment } } } } : {}),
        errors: { ...s.errors, [raceId]: undefined },
      };
    });
    await window.cyberslots.raceAdopt(raceId, strategy, comment).catch((err) => {
      rlog.error('race', 'raceAdopt ipc failed', { raceId, strategy }, err);
      throw err;
    });
  },

  async revise(annotation) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    set((s) => {
      const g = s.races[raceId];
      return {
        ...(g ? { races: { ...s.races, [raceId]: { ...g, annotations: [...g.annotations, annotation] } } } : {}),
        errors: { ...s.errors, [raceId]: undefined },
      };
    });
    await window.cyberslots.raceRevise(raceId, annotation);
  },

  async finalize() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceFinalize(raceId).catch((err) => {
      rlog.error('race', 'raceFinalize ipc failed', { raceId }, err);
      throw err;
    });
  },

  /** 按 raceId 继续被打断的赛马（赛马视图横幅与对话页横条一键继续共用）。
   *  **必须显式吃 raceId**：对话页输入框上方的赛马横条不在赛马视图内，
   *  此时 `activeRaceId` 为 null —— 无参版本在那里会静默 return（点了没反应）。
   *
   *  失败反馈走既有通道，不另起一套：编排器 `safe()` 会 emit `race.error`，
   *  横条读 `errors[raceId]` 自动降级为「需要处理」档。
   *
   *  权威快照在 `finally` 里拉，**成功失败都拉**：上面的 `interrupted: false` 是
   *  乐观值，若 IPC 失败就 return 会把「已不再打断」的假象留在渲染层（横条不再
   *  显示「继续」，用户失去唯一入口）。快照永远盖回来即自愈。 */
  async resumeRaceById(raceId) {
    if (!raceId) return;
    // 乐观清除打断标记与错误，后续阶段事件会把权威状态推回来。
    set((s) => {
      const g = s.races[raceId];
      return {
        ...(g ? { races: { ...s.races, [raceId]: { ...g, interrupted: false } } } : {}),
        errors: { ...s.errors, [raceId]: undefined },
      };
    });
    try {
      await window.cyberslots.raceResume(raceId);
    } catch (err) {
      rlog.error('race', 'raceResume ipc failed', { raceId }, err);
      throw err;
    } finally {
      refreshRace(set, raceId);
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
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
    await window.cyberslots.raceOverrideAudit(raceId);
    refreshRace(set, raceId);
  },

  openTune() {
    set({ tuneOpen: true, tuneOverall: false });
  },

  openTuneOverall() {
    set({ tuneOpen: true, tuneOverall: true });
  },

  closeTune() {
    set({ tuneOpen: false, tuneOverall: false });
  },

  dismissError() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
  },

  async updateRole(role, cfg) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceUpdateRole(raceId, role, cfg);
    // 调参后若阶段已停摆，主进程会自动重跑该选手 —— 旧错误横幅随之作废。
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
    refreshRace(set, raceId);
  },

  async revokeAdopt() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    await window.cyberslots.raceRevokeAdopt(raceId);
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
    refreshRace(set, raceId); // adopt 已清，拉权威快照回到选策略关口
  },

  async rerunJudge() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
    await window.cyberslots.raceRerunJudge(raceId);
    // 旧方案已在主进程作废（finalPlan 清空）：拉权威快照让裁判台回到
    // 「裁判出方案」工作窗口、态势条裁判卡回到运行态 —— 不依赖
    // ReviewStep 本地 pending 标记（导航/重开后本地态会丢）。
    refreshRace(set, raceId);
  },

  async retryRacer(role) {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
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
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
    await window.cyberslots.raceRestartPlanning(raceId);
    refreshRace(set, raceId);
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

  async acceptPreJudge() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    set((s) => ({ errors: { ...s.errors, [raceId]: undefined } }));
    await window.cyberslots.raceAcceptPreJudge(raceId).catch((err) => {
      rlog.error('race', 'raceAcceptPreJudge ipc failed', { raceId }, err);
      throw err;
    });
  },

  async dismissPreJudge() {
    const raceId = get().activeRaceId;
    if (!raceId) return;
    // 乐观清除推荐，UI 立即回到纯人工 4 选 1
    set((s) => {
      const g = s.races[raceId];
      return g ? { races: { ...s.races, [raceId]: { ...g, preJudgeRecommendation: undefined } } } : {};
    });
    await window.cyberslots.raceDismissPreJudge(raceId);
  },
}));
