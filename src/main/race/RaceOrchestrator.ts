/**
 * RaceOrchestrator — drives a RaceGroup through its stage machine:
 *
 *   planning(A∥B) → rebuttal(A⇄B, plans frozen) → judging(fuse→annotate/revise)
 *     → building → auditing → (repair↺auditing, bounded) → done
 *
 * It owns race state and control flow only. All session side effects go
 * through the injected `RaceSessionHost` seam, so the orchestrator is
 * decoupled from SessionManager and unit-testable in isolation.
 *
 * Invariant: only the Builder role writes to disk; every other role runs
 * read-only (plan mode / kimi read-only guard), so concurrent role sessions
 * in the same cwd never collide.
 */

import { randomUUID } from 'node:crypto';

import { AUTOMATED_PROMPT_BLOCKED, ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import type { EngineId, PermissionMode, UsageInfo } from '@shared/types';
import type {
  RaceAdoptStrategy,
  RaceArtifacts,
  RaceAuditResult,
  RaceCreateRequest,
  RaceEvent,
  RaceGroup,
  RaceOutcome,
  RaceRepairDecision,
  RaceRepairRound,
  RaceRole,
  RaceRoleConfig,
  RaceRoleConfigs,
  RaceStage,
  RaceWorkStage,
  RacerRole,
} from '@shared/race';
import { RACE_ROLES, RACER_ROLES, isWorkStage, raceOutcome, readOnlyMode, resolveRoleMode } from '@shared/race';
import { raceCommandAllowed, raceTerminalPatch } from '@shared/raceMachine';
import { updatePreparingRoles } from '@shared/raceRoleState';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { log } from '../log/logger';
import { automatedPromptBlockedDisplayText } from '../infra/automatedPromptGuard';
import {
  AUDIT_STALL_FLAG,
  QUOTA_FLAG,
  REJECT_ALL_FLAG,
  USER_STOP_FLAG,
  classifyChainFailure,
  isNotDeliveredError,
  shouldRetryTurnError,
} from './raceChainError';
import {
  auditPrompt,
  builderPrompt,
  continuePrompt,
  continueBuildPrompt,
  finalPlanProblems,
  judgeFusePrompt,
  judgePlanFixPrompt,
  judgeRevisePrompt,
  parseAuditVerdict,
  parsePreJudgeRecommendation,
  parseRepairDecision,
  planPrompt,
  preJudgePrompt,
  rebuttalPrompt,
  repairPrompt,
  roleSessionTitle,
  taskWithRaceContext,
  withGuard,
} from './racePrompts';
import { RaceStatsTracker } from './raceStatsTracker';
import { L } from '../i18n';

/** Session spawn spec handed to the host. */
export interface RaceSpawnSpec {
  role: RaceRole;
  engine: EngineId;
  cwd: string;
  modelId: string;
  permissionMode: PermissionMode;
  /** 计划模式独立开关（与 permissionMode 正交；只读角色 = plan:true+default）。 */
  planMode: boolean;
  /** dsh agent preset（由 resolveRoleMode 解析：选手/裁判/审计恒 'standard'，
   *  builder 由用户选）。非 dsh 引擎为 undefined。 */
  agentPreset?: string;
  title: string;
  /** 所属赛马 id —— 角色会话的侧栏隐藏标记（寄生于宿主对话）。 */
  raceId: string;
  /** 宿主对话会话 id（总控台直发无宿主 = undefined）。角色会话数据上仍是
   *  独立会话，但它是宿主对话的**家族成员**：宿主行靠家族时间戳冒泡被
   *  顶到「最近更新」前列（@shared/sessionFamily）。缺这一环，赛马跑得再
   *  热闹也顶不起宿主行 —— 用户按更新时间排序时找不到自己的对话。 */
  parentSessionId?: string;
}

/**
 * The seam between the orchestrator and the session/engine layer.
 * Implemented by a thin adapter over SessionManager (see main wiring).
 */
export interface RaceSessionHost {
  /** Create a role session; resolves to its app-level session id. */
  spawn(spec: RaceSpawnSpec): Promise<string>;
  /** Dispatch a prompt to a session (awaits engine readiness internally).
   *  attachments 为绝对路径附件（图片为主），仅规划回合首发携带。
   *  `echoMessageId` = 回显气泡的消息 id（调用方预生成）：修复回环据此把
   *  每轮修复钉在 builder 会话的具体区间上（回看逐轮切分），拿不到就退化为
   *  整条泳道。 */
  prompt(sessionId: string, text: string, effort?: string, attachments?: string[], echoMessageId?: string, commandId?: string): Promise<void>;
  /** 取消会话当前回合（剔除选手时就地叫停其运行中回合）。 */
  cancelTurn(sessionId: string): void;
  /** Inject into a role's active turn. False means the adapter did not accept the steer. */
  steer?(sessionId: string, text: string, attachments?: string[]): Promise<boolean>;
  /** 会话是否仍存活（未被删除/归档）。ensureRole 用它避免复用死 id：
   *  角色会话被外部删除后（桌面归档页/未来入口），缓存的 g.sessions[role]
   *  会指向一个不存在的会话，prompt 抛 unknown session → 阶段永久报错循环。 */
  isSessionAlive?(sessionId: string): boolean;
  /** 会话当前是否仍在引擎侧忙碌（含在飞回合与后台挂起等 drain）：用于兜底
   *  识别已与编排器 pendingTurns 解耦的在飞回合，防止 stopRole/cancel 漏停。 */
  isSessionBusy?(sessionId: string): boolean;
  /** Fold a session's assistant output into plain text (for hand-off). */
  transcript(sessionId: string): string;
  /** A textual digest of the builder's file changes (for the auditor). */
  changesDigest(sessionId: string): Promise<string>;
  /** Subscribe to one turn completion on a session; returns unsubscribe.
   *  usage 为本次交卷所含全部内部回合的 token 用量累计（可缺省，cachedInputTokens
   *  为其中命中 provider 缓存的上行子集）；quotaExhausted 标记本次失败是否
   *  坐实为额度耗尽（引擎在 turn.ended 前完成核实）。costUsd 为本次交卷的
   *  估算费用合计（USD，官方名义价；未匹配费率的回合不计，undefined = 无数据）。 */
  onTurnEnded(sessionId: string, cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number, costPartial?: boolean) => void, expectedCommandId?: string): () => void;
  /** Push a race-level event to the renderer. */
  emit(raceId: string, event: RaceEvent): void;
  /** Persist the current set of race groups. */
  persist(groups: RaceGroup[]): void;
}

/** Transient per-race artifacts — superseded: 产物现在直接落在
 *  RaceGroup.artifacts（持久化 + race.artifacts 事件推送裁判预览）。 */

const DEFAULT_MAX_REPAIR = 3;

/** 单轮审计的尝试上限（含首次）：审计员未产出可执行裁决时整体重审一次，
 *  仍不可执行才停等人工。重审不消耗 repairRound —— 空转的应该是审计员
 *  而不是修复配额。 */
const MAX_AUDIT_ATTEMPTS = 2;

export class RaceOrchestrator {
  private readonly groups = new Map<string, RaceGroup>();
  /** 选手阶段链（规划/反驳）存活标记：链活着时单选手重试不代为推进阶段。 */
  private readonly chainActive = new Set<string>();
  /** 恢复链在途标记（raceId）：`resume` 重入早退。双端各有入口（对话页
   *  横条 / 赛马页横幅），同一窗口期各点一次会让第二条链撞 busy-guard 并
   *  把「已打断 + 错误」写回正常运行的场次。链 settle 时删除。 */
  private readonly resuming = new Set<string>();
  /** 进行中的泳道级重试（`raceId:role`）：链收尾时若缺产物的选手正被
   *  重试接管，链让位退出而非抛旧错（防"重试在跑却弹异常横幅"）。 */
  private readonly retrying = new Set<string>();
  /** 进行中回合等待的唤醒句柄（sessionId → abort）：剔除僵死选手时
   *  主动 reject 其等待，防止阶段链永久挂起。 */
  private readonly pendingTurns = new Map<string, () => void>();
  /** 自动重试退避等待：停止角色/整场中止时可立即唤醒，绝不延迟重发。 */
  private readonly retryWaits = new Map<string, (userStopped?: boolean) => void>();
  /** 代际计数：重跑规划（restartPlanning）会 bump，旧阶段链收尾时
   *  发现代际不符 → 静默退出，不报错不推进（防旧链尸变干扰新链）。 */
  private readonly gen = new Map<string, number>();
  /** 赛马计时/用量记账叶子（契约 448：状态所有权唯一）：`g.stageAt` 与
   *  `g.stats` 的写权只在 tracker，本类不得再直接赋值。 */
  private readonly tracker: RaceStatsTracker;

  constructor(private readonly host: RaceSessionHost, persisted?: RaceGroup[]) {
    for (const g of persisted ?? []) {
      delete g.preparingRoles;
      this.groups.set(g.id, g);
    }
    this.tracker = new RaceStatsTracker({
      emit: (raceId, event) => this.host.emit(raceId, event),
      touch: (g) => this.touch(g),
    });
    // 持久化的 stageAt 属于上一进程的计时窗，重启后本进程没有在飞回合 → 一律清空
    // （口径：只算 AI 跑的时间，停机与人工处理时段都不计）。理由详见 tracker.resetAll。
    this.tracker.resetAll(this.groups.values());
  }

  list(): RaceGroup[] {
    return [...this.groups.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(raceId: string): RaceGroup | undefined {
    return this.groups.get(raceId);
  }

  /** 新赛马角色引擎闸口：退役 id `omp-rpc` 归一为 `omp`（存量客户端/手编载荷），
   *  其余未知引擎在建场前显式拒绝 —— 否则要等到 spawnRole →
   *  SessionManager.buildAdapter 才抛错，此时赛马记录已落库、阶段链已开跑。 */
  private normalizeCreateRoles(roles: RaceRoleConfigs): RaceRoleConfigs {
    const out = { ...roles };
    const index = out as unknown as Record<string, RaceRoleConfig | undefined>;
    for (const role of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
      const cfg = index[role];
      if (!cfg) continue;
      index[role] = this.normalizeRoleConfig(role, cfg);
    }
    return out;
  }

  /** 单角色引擎归一/校验 —— 建场 / 载入 / 更新三条入口的**单一真源**：
   *  退役 id `omp-rpc` 归一为 `omp`；其余未知引擎显式拒绝（绝不猜、不静默跑错引擎）。 */
  private normalizeRoleConfig(role: RaceRole, cfg: RaceRoleConfig): RaceRoleConfig {
    const engine = (cfg as { engine?: unknown }).engine;
    if (engine === LEGACY_ENGINE_ID_OMP_RPC) {
      log.warn('race', 'legacy omp-rpc engine normalized to omp', { role });
      return { ...cfg, engine: 'omp' };
    }
    if (typeof engine !== 'string' || !Object.hasOwn(ENGINE_LABELS, engine)) {
      throw new Error(
        L(`未知引擎: ${String(engine)}（角色 ${role}）`, `Unknown engine: ${String(engine)} (role ${role})`),
      );
    }
    return cfg;
  }

  /** Start a new race: create the record and kick off planning. */
  create(req: RaceCreateRequest): RaceGroup {
    const now = Date.now();
    const g: RaceGroup = {
      id: req.id ?? randomUUID(),
      prompt: req.prompt,
      attachments: req.attachments?.length ? req.attachments : undefined,
      cwd: req.cwd,
      roles: this.normalizeCreateRoles(req.roles),
      stage: 'planning',
      sessions: {},
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: req.maxRepairRounds ?? DEFAULT_MAX_REPAIR,
      parentSessionId: req.parentSessionId,
      contextSeed: req.contextSeed,
      contextSnapshotId: req.contextSnapshotId,
      preJudgeMode: req.preJudgeMode ?? 'off',
      designateStrategy: req.designateStrategy,
      designateComment: req.designateComment,
      createdAt: now,
      updatedAt: now,
    };
    this.groups.set(g.id, g);
    this.touch(g);
    log.info('race', 'race created', {
      raceId: g.id,
      cwd: g.cwd,
      promptChars: g.prompt.length,
      attachments: g.attachments?.length ?? 0,
      roles: Object.fromEntries(Object.entries(g.roles).map(([r, c]) => [r, `${c.engine}${c.modelId ? ':' + c.modelId : ''}`])),
      maxRepairRounds: g.maxRepairRounds,
      parentSessionId: g.parentSessionId,
    });
    this.setStage(g, 'planning');
    void this.safe(g.id, () => this.runPlanning(g));
    return g;
  }

  /** 用户选定采纳策略（4 选 1 + 可选评语）→ 裁判据此产出最终方案 v1。 */
  adoptStrategy(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'adopt' }).ok) return;
    g.adopt = { strategy, comment };
    this.clearInterrupted(g, true, false);
    this.touch(g);
    void this.safe(raceId, () => this.runFuse(g));
  }

  /** 裁判按已定策略出方案（adoptStrategy 与重启恢复共用）。 */
  private async runFuse(g: RaceGroup): Promise<void> {
    const adopt = g.adopt;
    if (!adopt) return;
    const judgeId = await this.ensureRole(g, 'judge');
    const cfg = g.roles.judge;
    const art = g.artifacts ?? {};
    let plan = await this.runTurnWithRetry(
      g,
      judgeId,
      withGuard(
        judgeFusePrompt(
          taskWithRaceContext(g),
          this.racersOf(g).map((r) => ({
            label: this.racerLetter(r),
            plan: art[this.planKeyOf(r)] ?? '',
            rebuttal: art[this.rebutKeyOf(r)] ?? '',
          })),
          adopt.strategy,
          adopt.comment,
          (g.eliminated ?? []).map((r) => this.racerLetter(r)),
        ),
        this.needsGuard('judge', cfg),
      ),
      cfg,
      continuePrompt(),
    );
    // 完整性门槛：裁判把方案写成「状态声明/占位符」（如只写"已完成"或
    // 指向外部审批）时，自动重出一次；仍不合格则停等人工，不进 building。
    const problems = finalPlanProblems(plan);
    if (problems.length) {
      const retried = await this.runTurnWithRetry(
        g,
        judgeId,
        withGuard(judgePlanFixPrompt(plan, problems), this.needsGuard('judge', cfg)),
        cfg,
        continuePrompt(),
      );
      const stillProblems = finalPlanProblems(retried);
      if (stillProblems.length) {
        log.warn('race', 'judge produced non-auditable final plan', { raceId: g.id, problems: stillProblems });
        this.host.emit(g.id, {
          type: 'race.error',
          role: 'judge',
          message: L(
            `裁判产出的最终方案不可审计：${stillProblems.join('；')}。已停在裁判环节，请重跑裁判或提供方案原文。`,
            `Judge final plan is not auditable: ${stillProblems.join('; ')}. Stopped at judging; rerun the judge or provide the plan text.`,
          ),
        });
        return;
      }
      plan = retried;
    }
    // 首次出方案为 v1；手动重新出方案（rerunJudge）在作废旧方案时已把
    // 版本号进位（见 rerunJudge），这里落盘即为 v+1（旧方案文本在弃用的
    // 旧裁判会话历史中仍可回看）。
    const version = g.finalPlan ? g.finalPlanVersion + 1 : g.finalPlanVersion;
    g.finalPlan = plan;
    g.finalPlanVersion = version;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.finalPlan', version, text: plan });
    // 全自动 / 指定选手模式：跳过批注定稿，直接进 builder（审计兜底）。
    if (g.preJudgeMode === 'auto' || g.preJudgeMode === 'designate') {
      this.host.emit(g.id, { type: 'race.autoFinalized', version });
      this.finalize(g.id);
    }
  }

  /** 让裁判按既定采纳策略重新出方案（换裁判引擎后手动重跑）：叫停
   *  进行中的裁判回合，弃用旧会话后重跑 fuse；新方案以 v+1 覆盖
   *  展示。仅裁判环节且已选策略时可用。 */
  rerunJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'rerunJudge' }).ok) return;
    const judgeId = g.sessions.judge;
    if (judgeId) {
      this.host.cancelTurn(judgeId);
      this.pendingTurns.get(judgeId)?.();
      this.pendingTurns.delete(judgeId);
      // 自动重试退避同样要唤醒：不叫醒的话旧链会在退避结束后对已弃用的
      // 旧会话重发 prompt，把锚定了旧方案的上个产物写回 finalPlan（与
      // updateJudge 换引擎同一条纪律）。
      this.retryWaits.get(judgeId)?.();
      this.retryWaits.delete(judgeId);
      // 白纸重来：弃用旧裁判会话（只断引用不删数据，旧会话及历史
      // 照常持久化可回看），runFuse 里 ensureRole 以原配置重建全新
      // 会话 —— 避免上一版方案留在上文锚定新输出（与重跑规划、换
      // 引擎重建同义；fuse 提示词自包含全部输入，换会话不丢上下文）。
      delete g.sessions.judge;
    }
    // 旧方案即时作废（版本号进位，新方案到达即 v+1）：重出期间双端回到
    // 「裁判出方案」等待窗口（桌面 JudgePanel Working / 手机决策卡收起、
    // 裁判卡按 raceRoleActive 回到运行态），而不是「旧方案常驻 + 裁判卡
    // 已冲线」的自相矛盾；等待信号落在主进程权威库（契约 280），重新进入
    // 赛马视图仍是同一状态，不再依赖视图本地 pending 标记。
    if (g.finalPlan) {
      g.finalPlan = undefined;
      g.finalPlanVersion += 1;
    }
    this.clearInterrupted(g, true, false);
    this.touch(g);
    void this.safe(g.id, () => this.runFuse(g));
  }

  /** Judge revision loop: apply a user annotation and re-fuse. */
  reviseJudge(raceId: string, annotation: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'revise' }).ok) return;
    g.annotations.push(annotation);
    this.clearInterrupted(g, true, false);
    this.touch(g);
    void this.safe(raceId, () => this.runRevise(g, annotation));
  }

  /** 按批注修订方案（reviseJudge 与重启恢复共用）。 */
  private async runRevise(g: RaceGroup, annotation: string): Promise<void> {
    const judgeId = await this.ensureRole(g, 'judge');
    const cfg = g.roles.judge;
    const plan = await this.runTurnWithRetry(
      g,
      judgeId,
      withGuard(judgeRevisePrompt(g.finalPlan ?? '', annotation), this.needsGuard('judge', cfg)),
      cfg,
      continuePrompt(),
    );
    // 修订后仍须可审计；不合格时保留上一版，不让坏方案覆盖好方案。
    const problems = finalPlanProblems(plan);
    if (problems.length) {
      log.warn('race', 'judge revision not auditable, keeping previous plan', { raceId: g.id, problems });
      this.host.emit(g.id, {
        type: 'race.error',
        role: 'judge',
        message: L(
          `裁判修订后的最终方案不可审计：${problems.join('；')}。已保留上一版，请重跑裁判或再次批注。`,
          `Revised final plan is not auditable: ${problems.join('; ')}. Previous version kept; rerun the judge or annotate again.`,
        ),
      });
      return;
    }
    g.finalPlan = plan;
    g.finalPlanVersion += 1;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.finalPlan', version: g.finalPlanVersion, text: plan });
  }

  /** ④a 反悔：撤回采纳决策（仅裁判尚未出方案时）—— 叫停裁判进行中
   *  的回合，回到「选择采纳策略」关口重选；已出方案后不提供
   *  （那时用批注修订道义更顺）。 */
  revokeAdopt(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'revokeAdopt' }).ok) return;
    const judgeId = g.sessions.judge;
    if (judgeId) {
      this.host.cancelTurn(judgeId);
      // 先同步唤醒（superseded 静默路径），后到的 cancelled 事件无人
      // 监听 → 不会误弹错误横幅。
      this.pendingTurns.get(judgeId)?.();
      this.pendingTurns.delete(judgeId);
    }
    g.adopt = undefined;
    this.clearInterrupted(g, false, false);
    this.touch(g);
    // 复播阶段事件：前端顺带清错误横幅；快照由 store 动作 refresh。
    this.host.emit(g.id, { type: 'race.stage', stage: 'judging', stageAt: g.stageAt });
  }

  /** User approved the final plan → hand off to the Builder. */
  finalize(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'finalize' }).ok) return;
    // 入口再拦一次：防旧数据/被篡改的 race 携带占位方案直接进实施。
    const problems = finalPlanProblems(g.finalPlan);
    if (problems.length) {
      this.host.emit(g.id, {
        type: 'race.error',
        role: 'judge',
        message: L(
          `最终方案不可审计，无法进入实施：${problems.join('；')}。请重跑裁判或先补充方案内容。`,
          `Final plan is not auditable, cannot proceed to implementation: ${problems.join('; ')}. Rerun the judge or complete the plan first.`,
        ),
      });
      return;
    }
    // 同步先切阶段：堵住双击/重复 IPC 导致的 Builder 双发 prompt。
    this.setStage(g, 'building');
    void this.safe(raceId, () => this.runBuilding(g));
  }

  /** 重试前调整角色配置（选手 A/B/C、裁判、执行者、审计）；引擎/模型变更时
   *  弃用旧会话（保留为普通会话），重跑阶段时以新配置重建。 */
  updateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'updateRole', role }).ok) return;
    // 与建场（normalizeCreateRoles）/载入（normalizePersistedRoles）同一口径：
    // 旧手机包缓存里仍有退役的 omp-rpc 引擎名，或手编载荷可能提交未知 id。
    // 不在这里归一/拒绝，要等到 spawnRole → buildAdapter 才炸 —— 此时赛马已落库、
    // 阶段链已开跑，用户只能看着一次注定失败的赛马跑完。
    cfg = this.normalizeRoleConfig(role, cfg);
    // agentPreset 是 **建会话时的参数**（`createRaceRole` 逐字段透传）：调用方没提供
    // （或提供的组合在当前引擎上无效）时必须**原样保留旧值** —— 下面各 update* 都是
    // 整份替换角色配置，不保留就会在「只改思考档」时静默抹掉执行者的 dsh 极简模式；
    // 也不能拿**新引擎**去归一旧值：dsh→codex→dsh 的两次保存会把 minimal 清成 standard。
    // 真正的引擎适配留给 spawn 时的 `resolveRoleAgentPreset`（非 dsh 引擎一律忽略）。
    // 非 builder 恒由主进程固定 standard，不接受外部改写（契约 261）。
    const prevCfg = g.roles[role];
    if (prevCfg) {
      // 会话已创建 = preset 已随会话固化：主进程侧也只认旧值（UI 的门禁不能当唯一防线，
      // 旧手机包/未来入口仍可能外发），且这样 preset 不会单独触发 updateBuilder 的 resume。
      const locked = role === 'builder' && !!g.sessions.builder;
      const engineSwitched = cfg.engine !== prevCfg.engine;
      const mergedPreset =
        role === 'builder'
          ? locked
            ? prevCfg.agentPreset
            : // 未锁定（会话未建）：未换引擎且调用方没带 preset → 沿用旧值（防「只改思考档」
              // 抹掉模式）；换了引擎则与发令面同口径 —— 换到不支持 preset 的引擎即清空。
              sanitizeRaceRoleAgentPreset(
                role,
                cfg.engine,
                cfg.agentPreset ?? (engineSwitched ? undefined : prevCfg.agentPreset),
              )
          : undefined;
      cfg = { ...cfg, agentPreset: mergedPreset };
    }
    if (role === 'judge') return this.updateJudge(g, cfg);
    if (role === 'builder') return this.updateBuilder(g, cfg);
    if (role === 'auditor') return this.updateAuditor(g, cfg);
    if (!(RACER_ROLES as readonly string[]).includes(role)) return;
    const racer = role as RacerRole;
    const prev = g.roles[racer];
    if (!prev || g.eliminated?.includes(racer)) return; // 未参赛/已剔除不接受调整
    if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
    const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
    const prevSession = g.sessions[racer];
    this.retryWaits.get(prevSession ?? '')?.();
    const wasRunning = prevSession ? this.isRoleSessionBusy(prevSession) : false;
    const racerStage = g.stage === 'planning' || g.stage === 'rebuttal';
    g.roles = { ...g.roles, [racer]: cfg };
    // 引擎/模型变更要弃用旧会话，但选手阶段的**在飞回合必须先叫停再弃用**：
    // 先删 id 会让 retryRacer 失去叫停入口，旧回合以旧配置跑完后照样落盘，
    // 与新配置的重跑产物互相覆盖（下面对 racerStage 一律交给 retryRacer 收口）。
    if (respawn && !racerStage) delete g.sessions[racer]; // effort 只影响下次 prompt，不必重建
    // 调整了谁，谁当前阶段的产物作废 → 重试时只重跑该选手（其余产物保留跳过）。
    const art = { ...g.artifacts };
    if (g.stage === 'planning') {
      delete art[this.planKeyOf(racer)];
      delete art[this.rebutKeyOf(racer)];
    } else if (g.stage === 'rebuttal') {
      delete art[this.rebutKeyOf(racer)];
    }
    g.artifacts = art;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.artifacts', artifacts: art });
    // 符合直觉：改完配置就是为了让它跑。选手阶段一律就地重跑该选手当前回合
    // （retryRacer 负责叫停旧回合 → 弃用旧会话 → 按新配置重建白纸会话）：
    //  - 链已停摆（错误态）→ 直接补跑；
    //  - 主链还活着（另一选手仍在跑）→ 旧回合以 superseded 静默退场，主链按
    //    `pendingRetry` 交接推进权（runPlanning/runRebuttal 既有机制），不再出现
    //    「改完配置却什么也没发生」；
    //  - 仅思考档变更且该选手回合在飞 → 不打断，新档位下一回合生效。
    // judging 阶段选手无在飞回合，仍需配合「↩ 重跑规划」。
    if (!respawn && wasRunning) return;
    if (racerStage) this.retryRacer(raceId, racer);
  }

  /** 裁判同样支持改引擎/模型/思考档后重新执行：出方案（fuse）/按批注
   *  修订（revise）进行中或已报错时，保存即叫停旧回合并按新配置自动
   *  重跑该步（fuse/revise 提示词自包含全部输入，换会话不丢上下文）；
   *  纯等待态（等选策略/等批注）只落配置，下一步自然生效。 */
  private updateJudge(g: RaceGroup, cfg: RaceRoleConfig): void {
    const prev = g.roles.judge;
    if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
    const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
    g.roles = { ...g.roles, judge: cfg };
    const judgeId = g.sessions.judge;
    const running = judgeId ? this.isRoleSessionBusy(judgeId) : false;
    if (respawn && judgeId) {
      // 换引擎/模型：叫停旧回合（superseded 静默退场，不弹错误横幅），
      // 弃用旧会话（仅断引用，会话及历史照常保留可查）。
      this.host.cancelTurn(judgeId);
      this.pendingTurns.get(judgeId)?.();
      this.pendingTurns.delete(judgeId);
      this.retryWaits.get(judgeId)?.();
      delete g.sessions.judge;
    }
    this.touch(g);
    if (g.stage !== 'judging') return; // 裁判环节之外只落配置
    // 仅思考档变更且旧回合还在跑 → 不打断，新档位下一回合生效。
    if (!respawn && running) return;
    if (g.adopt && !g.finalPlan) {
      this.clearInterrupted(g, true);
      void this.safe(g.id, () => this.runFuse(g));
    } else if (g.finalPlan && g.annotations.length >= g.finalPlanVersion) {
      this.clearInterrupted(g, true);
      void this.safe(g.id, () => this.runRevise(g, g.annotations[g.annotations.length - 1]!));
    }
  }

  /** 执行者改引擎/模型/思考档：与裁判同语义 —— 执行（building）或修复回环
   *  （repairing）进行中或已停摆时，保存即叫停旧回合、弃用旧会话并按新配置
   *  自动重跑该步；纯等待态只落配置，下一步自然生效。
   *  重跑统一走 `resume()`（building/repairing 分支已自包含「续跑 vs 重跑」
   *  与在途守卫），避免在此另写一份阶段调度。
   *
   *  **顺序铁律：先落配置 → 过守卫 → 才叫停旧会话 → resume**。先杀后查会让旧链
   *  以 superseded 静默死亡、新链不起、`g.error` 又已被清 → 双端两条横幅都不出，
   *  赛马永久静默卡死（无恢复入口、重启不自愈）。 */
  private updateBuilder(g: RaceGroup, cfg: RaceRoleConfig): void {
    const prev = g.roles.builder;
    if (
      prev.engine === cfg.engine &&
      prev.modelId === cfg.modelId &&
      prev.effort === cfg.effort &&
      (prev.agentPreset ?? undefined) === (cfg.agentPreset ?? undefined)
    ) {
      return;
    }
    const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
    // 先落配置：即便因守卫不动回合，配置也已生效（ensureRole 现读 g.roles）。
    g.roles = { ...g.roles, builder: cfg };
    this.touch(g);
    if (g.stage !== 'building' && g.stage !== 'repairing') return; // 执行/修复环节之外只落配置
    const builderId = g.sessions.builder;
    const running = this.isRoleSessionBusy(builderId);
    // 仅思考档变更且旧回合还在跑 → 不打断，新档位下一回合生效。
    if (!respawn && running) return;
    // 仅在「本链能立刻接管舞台」时才动旧回合：并发 resume 在跑，或**别的**角色
    // 回合在飞（修复回环里 builder 正在修、此刻改 auditor）→ 只落配置，等它收尾。
    // 排除 builder 自己的在飞回合 —— 那正是本次要叫停并替换的目标。
    if (this.resuming.has(g.id)) return;
    if (Object.entries(g.sessions).some(([r, sid]) => r !== 'builder' && this.isRoleSessionBusy(sid))) return;
    if (respawn && builderId) {
      // 换引擎/模型：叫停旧回合（superseded 静默退场，不弹错误横幅），
      // 弃用旧会话（仅断引用，会话及历史照常保留可查）。
      this.host.cancelTurn(builderId);
      this.pendingTurns.get(builderId)?.();
      this.pendingTurns.delete(builderId);
      this.retryWaits.get(builderId)?.();
      delete g.sessions.builder;
    }
    this.resume(g.id);
  }

  /** 审计员改引擎/模型/思考档：审计（auditing）或修复回环（repairing）进行中
   *  或已停摆时，保存即叫停旧回合、弃用旧会话并按新配置自动重跑审计 —— 本闸的
   *  核心用途：审计员连续未交卷停摆后，换审计角色即可解卡（文案承诺的兑现）。
   *  顺序铁律同 {@link updateBuilder}。 */
  private updateAuditor(g: RaceGroup, cfg: RaceRoleConfig): void {
    const prev = g.roles.auditor;
    if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
    const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
    g.roles = { ...g.roles, auditor: cfg };
    this.touch(g);
    if (g.stage !== 'auditing' && g.stage !== 'repairing') return; // 审计/修复环节之外只落配置
    const auditorId = g.sessions.auditor;
    const preparing = Boolean(g.preparingRoles?.includes('auditor'));
    const running = this.isRoleSessionBusy(auditorId) || preparing;
    if (!respawn && running) return;
    // 并发 resume 在跑，或**别的**角色回合在飞 → 不重跑本回合（避免对在飞会话
    // 双发）。但换引擎/模型且目标会话**空闲**时仍弃用它 —— 否则下一轮
    // ensureRole 复用旧引擎会话，更换本场静默不生效，与 `raceTuneHintRespawn`
    // 文案「改引擎或模型会重建会话」矛盾。**绝不动在飞的目标会话**。
    if (this.resuming.has(g.id)) return;
    if (Object.entries(g.sessions).some(([r, sid]) => r !== 'auditor' && this.isRoleSessionBusy(sid))) {
      if (respawn && !running && auditorId) {
        delete g.sessions.auditor;
        this.touch(g);
      }
      return;
    }
    if (respawn && auditorId) {
      this.host.cancelTurn(auditorId);
      this.pendingTurns.get(auditorId)?.();
      this.pendingTurns.delete(auditorId);
      this.retryWaits.get(auditorId)?.();
      delete g.sessions.auditor;
    }
    if (preparing) {
      this.gen.set(g.id, (this.gen.get(g.id) ?? 0) + 1);
      this.setRolePreparing(g, 'auditor', false);
    }
    this.resume(g.id);
  }

  /** 单选手重试：只补跑该选手当前阶段回合（另一侧产物/进行中回合不受
   *  影响）；若补齐后双产物齐且阶段链已死，由此处代为推进下一阶段。
   *  重试 = 清历史重做：先弃用旧会话（只断引用不删数据，侧栏可回看），
   *  ensureRole 以原配置重建全新会话白纸重跑，避免旧失败尝试锚定新回合。 */
  retryRacer(raceId: string, role: RaceRole): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'retryRacer', role }).ok) return;
    if (!(RACER_ROLES as readonly string[]).includes(role)) return;
    const racer = role as RacerRole;
    if (!g.roles[racer] || g.eliminated?.includes(racer)) return;
    const key = g.stage === 'planning' ? this.planKeyOf(racer) : this.rebutKeyOf(racer);
    if (g.artifacts?.[key]) return;
    const tag = `${raceId}:${racer}`;
    if (this.retrying.has(tag)) return; // 防重复点击双发
    this.retrying.add(tag);
    // 弃用旧会话清历史：stage prompt 自包含任务+对手产物，不依赖旧对话记忆。
    const old = g.sessions[racer];
    if (old) {
      this.host.cancelTurn(old);
      this.pendingTurns.get(old)?.();
      this.pendingTurns.delete(old);
      this.retryWaits.get(old)?.();
      delete g.sessions[racer];
    }
    this.clearInterrupted(g);
    void this.safe(raceId, async () => {
      const sessionId = await this.ensureRole(g, racer);
      // 白纸重跑 = 全新会话：规划阶段的任务附件（图片）需随指令重发。
      await this.runRacerTurn(g, racer, sessionId, key, this.racerStagePrompt(g, racer), g.stage === 'planning' ? g.attachments : undefined);
      this.advanceIfChainDead(g);
    }, racer).finally(() => this.retrying.delete(tag));
  }

  /** 摘掉打断标记与残留错误（重试/续跑/重跑裁判 = 恢复运行），免得链被此路径拉活后
   *  双端仍保留旧横幅；`emitStage` 用于不经 `setStage()` 的路径同步清掉渲染层 `errors`。 */
  private clearInterrupted(g: RaceGroup, emitStage = false, persist = true): boolean {
    if (!g.interrupted && !g.error) return false;
    g.interrupted = false;
    g.error = undefined;
    if (persist) this.touch(g);
    if (emitStage) this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    return true;
  }

  /** 阶段链已死且当前阶段产物已齐 → 代为推进下一阶段（链活着则由它推进）。 */
  private advanceIfChainDead(g: RaceGroup): void {
    if (this.chainActive.has(g.id)) return;
    if (g.stage === 'planning' && this.stageComplete(g, 'plan')) {
      void this.runRebuttal(g);
    } else if (g.stage === 'rebuttal' && this.stageComplete(g, 'rebuttal')) {
      void this.runJudging(g);
    }
  }

  /** 对双方方案不满意 → 清空产物回炉重赛（仅裁判选策略前允许；
   *  出方案/执行之后不提供回退）。重赛 = 重新参赛：弃用各选手旧
   *  会话（保留可回看，不删数据），以原配置重建全新会话白纸重来，
   *  不带上一轮记忆（避免旧思路锚定，与调整引擎后的重跑行为对齐）。 */
  restartPlanning(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    if (!raceCommandAllowed(g, { type: 'restartPlanning' }).ok) return;
    // 开新代：旧阶段链（若还活着）收尾时会因代际不符静默退出；
    // 同时叫停各在场选手的运行中回合并唤醒僵死等待，避免旧回合
    // 的产出污染新一轮（产物已清空，旧回合落盘也无害，但白烧 token）。
    this.gen.set(g.id, (this.gen.get(g.id) ?? 0) + 1);
    for (const r of this.racersOf(g)) {
      const sid = g.sessions[r];
      if (!sid) continue;
      this.host.cancelTurn(sid);
      this.pendingTurns.get(sid)?.();
      this.pendingTurns.delete(sid);
      this.retryWaits.get(sid)?.();
      // 只断引用不删会话 —— 旧会话及其全部历史照常持久化，
      // ensureRole 重跑时会以原引擎/模型 spawn 全新会话。
      delete g.sessions[r];
    }
    this.chainActive.delete(g.id);
    g.artifacts = {};
    g.interrupted = false;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.artifacts', artifacts: g.artifacts });
    this.setStage(g, 'planning');
    void this.safe(g.id, () => this.runPlanning(g));
  }

  /** 角色会话是否仍在飞（含编排器在途追踪与宿主真实忙态兜底）。 */
  private isRoleSessionBusy(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    return (
      this.pendingTurns.has(sessionId) ||
      this.retryWaits.has(sessionId) ||
      Boolean(this.host.isSessionBusy?.(sessionId))
    );
  }

  /** 单角色停止：只中止该角色当前回合，**不终止整场赛马**（与 {@link cancel} 严格区分）。
   *
   *  语义取舍：不在这里唤醒 `pendingTurns` —— 让回合以 `cancelled` 如实收束，阶段链
   *  走既有失败路径落 `race.error`（横幅带「重试当前阶段」），泳道/角色卡落到
   *  「已停止」并给单角色重试。改成 superseded 静默唤醒会把「被用户停掉」洗成
   *  「只是缺产物」，错误文案反而失真。
   *  返回是否真的停掉了一个在飞回合（无会话/已收笔 → false，RPC 据此回 4009，
   *  绝不假成功）。 */
  stopRole(raceId: string, role: RaceRole): boolean {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'stopRole', role }).ok) return false;
    const sessionId = g.sessions[role];
    if (!sessionId || !this.isRoleSessionBusy(sessionId)) return false;
    const tracked = this.pendingTurns.has(sessionId) || this.retryWaits.has(sessionId);
    this.host.cancelTurn(sessionId);
    this.retryWaits.get(sessionId)?.(true);
    if (!tracked && !g.interrupted && !this.chainActive.has(g.id) && g.stage !== 'done') {
      const text = L(
        '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
        'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
      );
      g.error = text;
      g.interrupted = true;
      this.touch(g);
      this.host.emit(g.id, { type: 'race.error', message: text });
    }
    log.info('race', 'role turn stop requested', { raceId, role });
    return true;
  }

  /** Abort a race (best-effort): mark done; role sessions are left intact.
   *
   *  **必须同时切断在途阶段链**：`runAuditing`/`runRepair` 的入口没有 done/gen
   *  守卫（gen 只护着 planning/rebuttal），若只盖章不唤醒，在途回合正常收尾后
   *  链会继续推进 —— 把已 done 的赛马 `setStage` 回工作阶段，极端路径下会被
   *  审计通过分支自行为 `finish(delivered)`，把「用户主动中止」翻案成「已交付」。
   *  唤醒 = 让 `runTurn` 的等待以 superseded 静默退场（与剔除选手同语义）。 */
  cancel(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    this.gen.set(g.id, (this.gen.get(g.id) ?? 0) + 1);
    for (const sid of Object.values(g.sessions)) {
      if (!sid) continue;
      if (this.isRoleSessionBusy(sid)) {
        this.host.cancelTurn(sid);
        this.pendingTurns.get(sid)?.();
        this.pendingTurns.delete(sid);
      }
      this.retryWaits.get(sid)?.();
    }
    this.finish(g, 'aborted');
  }

  /** 某会话被删除时的编排器侧级联（由 RaceManager.onSessionDeleted 接线调用）。
   *
   *  与 cancel 的区别：**不结束赛马**、不改 stage —— 只做两件必要的善后：
   *   1. 唤醒挂在该会话上的在途等待（superseded 语义）。不唤醒的话 `runTurn` 的
   *      Promise 永久悬挂：会话已销毁，而销毁路径刻意不 emit turn.ended，回调
   *      永不到来（`settleRacers` 的 allSettled 永不合拢）。
   *   2. 从全部赛马的 sessions 里摘除该 id —— 否则后续阶段 ensureRole 会复用死
   *      id 反复抛 `unknown session`（ensureRole 另有存活校验兜底，两处互为防线）。
   *
   *  **收尾 UX 如实说明**：唤醒只在 `runTurn` 一层是静默的（`runRacerTurn` 吞
   *  superseded），但阶段层拿不到产出，`runPlanning`/`runRacers` 会按「缺少产出」
   *  抛出并 emit `race.error`（横幅），等用户点「重试当前阶段」—— 那时 ensureRole
   *  已因上面的摘除而重 spawn 新会话，可正常续跑。preJudge 会话 mid-review 被删时，
   *  `runPreJudge` 会把 superseded 文案当作「初审不可用」的 reason 直接展示。
   *  即：**可恢复但会留一条错误横幅**，不是完全静默。
   *
   *  摘除后该角色下次 ensureRole 会重 spawn 一个全新会话（阶段可继续跑）；若
   *  用户就是想终止，走 cancel。**不在这里自动结束赛马**：删角色会话可能是
   *  误操作或清理意图，静默把整场赛马判 aborted 会造成不可逆的语义损失。 */
  dropSession(sessionId: string): void {
    if (!sessionId) return;
    // 1) 唤醒在途等待（现成句柄；与剔除选手同一 superseded 路径）。
    const wake = this.pendingTurns.get(sessionId);
    if (wake) {
      this.pendingTurns.delete(sessionId);
      wake();
    }
    this.retryWaits.get(sessionId)?.();
    // 2) 摘除全部赛马里对该会话的登记 —— 全角色遍历。
    //    **preJudge 必须显式列出**：它不在 `RACE_ROLES` 里（该常量只含配置 UI
    //    展示的 6 个角色，见 @shared/race 的注释），漏了它就会让初审链在
    //    preJudge 会话被删后复用死 id（ensurePreJudgeSession 的存活校验是第二道
    //    防线，两处都要有）。
    let dropped = 0;
    for (const g of this.groups.values()) {
      for (const role of [...RACE_ROLES, 'preJudge'] as const) {
        if (g.sessions[role] !== sessionId) continue;
        delete g.sessions[role];
        dropped++;
      }
    }
    if (dropped) {
      log.warn('race', 'deleted session unlinked from race role slots', { sessionId, dropped });
    }
  }

  /** 审计未通过但执行者坚持当前实现时，由用户人工放行：叫停当前审计/修复
   *  回合，把当前改动按"已交付"结束，不再继续审计-修复循环。
   *
   *  门卫按**终局性质**而不是 stage 判：只有「修复预算耗尽未交付」该放行。
   *  若改成「删掉 `stage === 'done'`」，则「用户中止 + 此前已有失败审计」的场次
   *  恰好满足 `!audit.passed && !delivered` → 中止场次会冒出放行按钮，一按就把
   *  「我自己停的」标成「已交付（人工放行）」并把产物回流宿主对话。 */
  overrideAudit(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'overrideAudit' }).ok) return;
    const outcome = raceOutcome(g);
    this.cancelRoleSessions(g, ['builder', 'auditor']);
    g.auditOverridden = true;
    log.info('race', 'audit overridden by user', { raceId, from: outcome ?? 'running' });
    this.finish(g, 'overridden');
  }

  private cancelRoleSessions(g: RaceGroup, roles: readonly RaceRole[]): void {
    for (const role of roles) {
      const sid = g.sessions[role];
      if (!sid || !this.isRoleSessionBusy(sid)) continue;
      // 先唤醒并解绑 in-flight await，避免同步 cancelled 回调在 safe() 落成 user-abort 写回 interrupted。
      this.pendingTurns.get(sid)?.();
      this.pendingTurns.delete(sid);
      this.host.cancelTurn(sid);
      this.retryWaits.get(sid)?.();
    }
  }

  private stale(g: RaceGroup, myGen: number): boolean {
    return g.stage === 'done' || (this.gen.get(g.id) ?? 0) !== myGen;
  }

  private busyStageSession(g: RaceGroup): boolean {
    const map: Partial<Record<RaceStage, readonly (string | undefined)[]>> = {
      planning: this.racersOf(g).map((r) => g.sessions[r]),
      rebuttal: this.racersOf(g).map((r) => g.sessions[r]),
      judging: [g.sessions.judge, g.sessions.preJudge],
      building: [g.sessions.builder],
      auditing: [g.sessions.auditor],
      repairing: [g.sessions.builder, g.sessions.auditor],
    };
    return (map[g.stage] ?? []).some((sid) => Boolean(sid && this.isRoleSessionBusy(sid)));
  }

  /**
   * 重启后继续被打断的赛马：重跑当前阶段（复用已有角色会话，
   * ensureRuntime 会自动复活引擎进程）。judging 纯等待态无需重跑，
   * 仅重发事件让 UI 对齐。由用户手动触发，不自动（防重启风暴）。
   */
  resume(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'resume' }).ok) return;
    // 选手阶段链还活着（回合在跑）时重入会对同一会话双发 prompt ——
    // 此时无需恢复，只消横幅（防误点/重启横幅残留的重复触发）。
    // 错误横幅一并消：链活着说明阶段并未失败，残留 error 只会诱导再点一次。
    if ((g.stage === 'planning' || g.stage === 'rebuttal') && this.chainActive.has(g.id)) {
      this.clearInterrupted(g);
      return;
    }
    // 恢复链在途守卫（**所有阶段**，不只 planning/rebuttal）：双端各有入口
    // （对话页横条 / 赛马页横幅），同一窗口期各点一次会让第二条链撞上
    // RaceManager.prompt 的 busy-guard 同步抛出 → safe() 通用分支把
    // `interrupted`/`error` 写回 —— 第一条链明明在正常跑，界面却被标成
    // 「已打断」并弹错误横幅。这里早退即根除。
    if (this.resuming.has(raceId) || g.preparingRoles?.length) {
      g.interrupted = false;
      return;
    }
    // 链已脱离但当前阶段角色会话仍在引擎侧真实运行/等 drain：
    // 绝不清实时计时窗再撞 AUTOMATED_PROMPT_BLOCKED，而是保留 interrupted 并提示先停止该角色。
    if (this.busyStageSession(g)) {
      const msg = L(
        '当前阶段仍有角色回合在运行或等待后台任务收尾，请先停止该角色回合后再继续',
        'A role turn in the current stage is still active or awaiting background tasks — stop it first before resuming',
      );
      g.interrupted = true;
      g.error = msg;
      this.touch(g);
      this.host.emit(g.id, { type: 'race.error', message: msg });
      return;
    }
    const clearedBanner = this.clearInterrupted(g, false, false);
    this.resuming.add(raceId);
    // 计时表是内存态：重启后没有在飞回合，停机时段天然不计（口径 = 只算 AI
    // 在跑）。恢复动作本身也不计时 —— 真正起表的是随后开窗的角色回合；清表针
    // 的细节（在飞窗归窗口自己所有）见 tracker.clearStageClock。
    this.tracker.clearStageClock(g);
    this.touch(g);
    if (clearedBanner && (g.stage === 'planning' || g.stage === 'judging' || g.stage === 'repairing')) {
      // 不经 setStage() 进入的阶段恢复需复播 stage，确保桌面端清本地 errors 并触发远端同步。
      this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
    }
    void this.safe(raceId, async () => {
      switch (g.stage) {
        case 'planning':
          return this.runPlanning(g);
        case 'rebuttal':
          return this.runRebuttal(g);
        case 'judging': {
          // designate 模式恢复：预置策略尚未采纳 → 重新自动采纳。
          if (g.preJudgeMode === 'designate' && g.designateStrategy && !g.adopt) {
            log.info('race', 'resume: designate mode re-adopting preset strategy', {
              raceId: g.id, strategy: g.designateStrategy,
            });
            // 必须 emit：渲染层据此乐观设置 adopt 切出 4 选 1 界面（adoptStrategy 本身不广播）。
            this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.designateStrategy });
            this.adoptStrategy(g.id, g.designateStrategy, g.designateComment);
            return;
          }
          // AI 初审恢复：preJudge 模式且未产出推荐且未采纳 → 重跑 preJudge；
          // auto 模式已有推荐但未采纳（中断在推荐产出与自动采纳之间）→ 自动采纳。
          if (g.preJudgeMode && g.preJudgeMode !== 'off' && g.preJudgeMode !== 'designate' && !g.adopt) {
            if (!g.preJudgeRecommendation) return this.runPreJudge(g);
            if (g.preJudgeMode === 'auto') {
              this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.preJudgeRecommendation.strategy });
              this.adoptStrategy(g.id, g.preJudgeRecommendation.strategy);
              return;
            }
          }
          // 裁判出方案/修订中被打断 → 重跑那一步；纯等待态 → 重发事件即可。
          if (g.adopt && !g.finalPlan) return this.runFuse(g);
          if (g.finalPlan && g.annotations.length >= g.finalPlanVersion) {
            return this.runRevise(g, g.annotations[g.annotations.length - 1]!);
          }
          this.host.emit(g.id, { type: 'race.stage', stage: g.stage, stageAt: g.stageAt });
          if (g.finalPlan) {
            this.host.emit(g.id, { type: 'race.finalPlan', version: g.finalPlanVersion, text: g.finalPlan });
          }
          return;
        }
        case 'building':
          return this.runBuilding(g);
        case 'auditing':
          return this.runAuditing(g);
        case 'repairing': {
          // 修复中断 → 先续/重跑当前修复回合，不跳过执行者；执行者若拒绝
          // 全部审计意见则停下交人工，不再自动进入审计。
          // 台账里已有表态 = 修复回合其实已收笔（中断发生在「修完 → 重审」之间），
          // 此时重跑执行者会白烧一轮：直接进重审。
          const entry = this.openRepairRound(g);
          if (entry) {
            const decision = await this.runRepairTurn(g, entry);
            if (decision.rejectedAll) this.stopForHuman(g);
          }
          return this.runAuditing(g);
        }
        default:
          return;
      }
    }).finally(() => this.resuming.delete(raceId));
  }

  // ------------------------------------------------------------- stages

  private async runPlanning(g: RaceGroup): Promise<void> {
    this.chainActive.add(g.id);
    // 开局统一预检（首个 prompt 发出前）：cache-only，失败/无锁直接起跑。
    const myGen = this.gen.get(g.id) ?? 0;
    const racers = this.racersOf(g);
    const ids = await Promise.all(racers.map((r) => this.ensureRole(g, r)));
    // 逐选手落盘：一方失败/被中止不影响其余产物，重试只补跑缺失方。
    const failures = await this.settleRacers(
      racers.map((r, i) => this.runRacerTurn(g, r, ids[i]!, this.planKeyOf(r), this.racerStagePrompt(g, r), g.attachments)),
    );
    // 重跑规划已开新代 → 本链是旧代尸变，静默退出（新链自行推进）。
    if ((this.gen.get(g.id) ?? 0) !== myGen) return;
    // 泳道级重试可能已并行补齐产物 —— 产物齐就静默推进，不报旧错。
    if (!this.stageComplete(g, 'plan')) {
      // 缺产物的选手正被泳道级重试补跑 → 链让位退出（删存活标记，
      // 使重试收尾时接棒推进），不把上一回合的旧错抛成新横幅。
      const pendingRetry = this.racersOf(g).some(
        (r) => !g.artifacts?.[this.planKeyOf(r)] && this.retrying.has(`${g.id}:${r}`),
      );
      if (pendingRetry) {
        this.chainActive.delete(g.id);
        return;
      }
      // 重试恰在两次检查的缝隙间完成 → 复查一次再决定抛错。
      if (this.stageComplete(g, 'plan')) {
        await this.runRebuttal(g);
        return;
      }
      const defaultErr = g.roles.racerC ? L('三规划未完成', 'Triple planning incomplete') : L('双规划未完成', 'Dual planning incomplete');
      throw new Error(failures.join('；') || defaultErr);
    }
    await this.runRebuttal(g);
  }

  private async runRebuttal(g: RaceGroup): Promise<void> {
    this.setStage(g, 'rebuttal');
    this.chainActive.add(g.id);
    const myGen = this.gen.get(g.id) ?? 0;
    const racers = this.racersOf(g);
    const ids = await Promise.all(racers.map((r) => this.ensureRole(g, r)));
    const failures = await this.settleRacers(
      racers.map((r, i) => this.runRacerTurn(g, r, ids[i]!, this.rebutKeyOf(r), this.racerStagePrompt(g, r))),
    );
    if ((this.gen.get(g.id) ?? 0) !== myGen) return; // 旧代链静默退出
    if (!this.stageComplete(g, 'rebuttal')) {
      const pendingRetry = this.racersOf(g).some(
        (r) => !g.artifacts?.[this.rebutKeyOf(r)] && this.retrying.has(`${g.id}:${r}`),
      );
      if (pendingRetry) {
        this.chainActive.delete(g.id);
        return;
      }
      if (this.stageComplete(g, 'rebuttal')) {
        await this.runJudging(g);
        return;
      }
      throw new Error(failures.join('；') || L('交叉反驳未完成', 'Cross-rebuttal incomplete'));
    }
    await this.runJudging(g);
  }

  /** 当前阶段下该选手的回合提示词（规划/反驳共用，含只读护栏）。 */
  private racerStagePrompt(g: RaceGroup, role: RacerRole): string {
    const art = g.artifacts ?? {};
    const cfg = g.roles[role]!;
    if (g.stage === 'rebuttal') {
      const own = art[this.planKeyOf(role)] ?? '';
      const opponents = this.racersOf(g)
        .filter((o) => o !== role)
        .map((o) => ({ label: this.racerLetter(o), plan: art[this.planKeyOf(o)] ?? '' }));
      return withGuard(rebuttalPrompt(own, opponents), this.needsGuard(role, cfg));
    }
    // 从对话中发起时可携带用户摘录 —— 仅作背景资料注入规划回合。
    // 分发面（选手/裁判/初审收，执行与审计不收）见 taskWithSeed 的契约说明。
    return withGuard(planPrompt(taskWithRaceContext(g)), this.needsGuard(role, cfg));
  }

  /** ✂ 剔除选手（标记式，不删数据）：仅三人及以上在场且裁判选
   *  策略前允许，剩余必须 ≥2。被剔者运行中回合就地取消（其失败由
   *  runRacerTurn 的剔除静默分支吞掉）；链已死且剩余产物齐时代为推进。 */
  eliminateRacer(raceId: string, role: RaceRole): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    if (!raceCommandAllowed(g, { type: 'eliminateRacer', role }).ok) return; // 窗口 + 参赛资格 + 铁规「剩余 ≥2」
    const racer = role as RacerRole;
    g.eliminated = [...(g.eliminated ?? []), racer];
    this.touch(g);
    this.host.emit(g.id, { type: 'race.eliminated', role: racer });
    const sessionId = g.sessions[racer];
    if (sessionId) {
      this.host.cancelTurn(sessionId);
      // 僵死等待（会话已 idle、不会再有任何事件）也要主动唤醒，
      // 否则阶段链永远挂在被剔者身上（cancelTurn 对 idle 会话是空操作）。
      this.pendingTurns.get(sessionId)?.();
      this.pendingTurns.delete(sessionId);
      this.retryWaits.get(sessionId)?.();
    }
    // 阶段链活着 → 由它自己收尾（stageComplete 已按新参赛集判定）；
    // 链已死（错误横幅态）且剩余产物齐 → 代为推进，与泳道级重试同款。
    if (this.chainActive.has(g.id)) {
      // 链还活着：此前挂着的错误/打断横幅必然是被剔者（或其泳道重试）留下的旧账 ——
      // 剔除就是对它的处置，横幅继续挂着会表现为「剔除后仍提示赛马失败」。
      // 若剩余选手真有失败，链收尾时会重新抛出并落新横幅，不会丢失真实错误。
      this.clearInterrupted(g);
      return;
    }
    if (g.stage === 'planning' && this.stageComplete(g, 'plan')) {
      void this.safe(g.id, () => this.runRebuttal(g));
    } else if (g.stage === 'rebuttal' && this.stageComplete(g, 'rebuttal')) {
      void this.safe(g.id, () => this.runJudging(g));
    }
  }

  /** ✂ 剔除选手后的参赛下限检查由前端按钮可见性兼顾；此处为最终门禁。 */
  private async runRacerTurn(
    g: RaceGroup,
    role: RacerRole,
    sessionId: string,
    key: keyof RaceArtifacts,
    text: string,
    attachments?: string[],
  ): Promise<void> {
    if (g.artifacts?.[key]) return;
    const cfg = g.roles[role];
    if (!cfg) return;
    let out: string;
    try {
      // 自动重试发「继续」断点续跑而非重发整段指令：选手阶段提示词还在
      // 引擎会话里，模型侧瞬时错接着断点干即可。
      out = await this.runTurnWithRetry(g, sessionId, text, cfg, continuePrompt(), attachments);
    } catch (err) {
      // 回合进行中被剔除，或被主动打断（剔除唤醒/重跑规划叫停）
      // → 都是预期内，静默退场不上浮（新代链/推进者会接管）。
      const msg = err instanceof Error ? err.message : String(err);
      if (g.eliminated?.includes(role) || msg.includes('superseded')) return;
      throw err;
    }
    if (!out.trim()) {
      // 慢热引擎的收尾 flush 可能晚于交卷判定（turn.ended + 静默窗）——
      // 空产物先宽限复读再判异常，避免「只是慢」被误报成「未产出内容」。
      for (let recheck = 0; recheck < 2 && !out.trim(); recheck++) {
        await new Promise((r) => setTimeout(r, 1500));
        if (g.eliminated?.includes(role)) return; // 宽限期间被剔除 → 静默退场
        out = this.host.transcript(sessionId);
      }
      if (!out.trim()) {
        if (g.eliminated?.includes(role)) return;
        throw new Error(L(
          `${this.racerLabel(role)} 未产出内容（回合异常），可重试当前阶段（可先调整其引擎/模型）`,
          `${this.racerLabel(role)} produced no output (abnormal turn) — retry the current stage (optionally adjust its engine/model first)`,
        ));
      }
    }
    // 即使刚被剔除也照常落盘（数据只增不减）：racersOf 已不含它，
    // 产物不会进裁判输入，仅作历史可查。
    g.artifacts = { ...g.artifacts, [key]: out };
    this.touch(g);
    this.host.emit(g.id, { type: 'race.artifacts', artifacts: g.artifacts });
  }

  /** 等各方都收尾（健康选手不被其它选手的失败中断），返回失败信息。 */
  private async settleRacers(turns: Promise<void>[]): Promise<string[]> {
    const results = await Promise.allSettled(turns);
    return results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((f) => (f.reason instanceof Error ? f.reason.message : String(f.reason)));
  }

  // ------------------------------------------------- racer set helpers

  /** 本场参赛选手（A/B 必有；C 仅在发起时启用才存在；剔除者退场）。 */
  private racersOf(g: RaceGroup): RacerRole[] {
    return RACER_ROLES.filter((r) => !!g.roles[r] && !g.eliminated?.includes(r));
  }

  private planKeyOf(r: RacerRole): 'planA' | 'planB' | 'planC' {
    return r === 'racerA' ? 'planA' : r === 'racerB' ? 'planB' : 'planC';
  }

  private rebutKeyOf(r: RacerRole): 'rebuttalA' | 'rebuttalB' | 'rebuttalC' {
    return r === 'racerA' ? 'rebuttalA' : r === 'racerB' ? 'rebuttalB' : 'rebuttalC';
  }

  private racerLetter(r: RacerRole): string {
    return r === 'racerA' ? 'A' : r === 'racerB' ? 'B' : 'C';
  }

  private racerLabel(r: RacerRole): string {
    return L(`选手 ${this.racerLetter(r)}`, `Racer ${this.racerLetter(r)}`);
  }

  /** 本阶段产物是否已齐（所有参赛选手都落盘）。 */
  private stageComplete(g: RaceGroup, kind: 'plan' | 'rebuttal'): boolean {
    const art = g.artifacts ?? {};
    return this.racersOf(g).every((r) => !!art[kind === 'plan' ? this.planKeyOf(r) : this.rebutKeyOf(r)]);
  }

  private async runJudging(g: RaceGroup): Promise<void> {
    this.chainActive.delete(g.id); // 选手阶段链结束
    this.setStage(g, 'judging');
    // 只预热裁判会话，不出方案 —— 等用户先选定采纳策略（adoptStrategy），
    // 再按策略 + 评语产出最终方案；之后进入批注/修订循环直到定稿。
    await this.ensureRole(g, 'judge');

    // designate 模式：赛前已预置采纳策略，跳过 AI 初审和人工选择，直接走裁判出方案。
    if (g.preJudgeMode === 'designate' && g.designateStrategy && !g.adopt) {
      log.info('race', 'designate mode: auto-adopting preset strategy', {
        raceId: g.id, strategy: g.designateStrategy,
      });
      // 必须 emit：渲染层据此乐观设置 adopt 切出 4 选 1 界面（adoptStrategy 本身不广播）。
      this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: g.designateStrategy });
      this.adoptStrategy(g.id, g.designateStrategy, g.designateComment);
      return;
    }

    // AI 初审：在用户选策略前由 AI 评审并给出推荐（suggest/auto 模式）。
    // 失败/降级不阻塞 —— 纯人工 4 选 1 始终可用。
    if (g.preJudgeMode && g.preJudgeMode !== 'off' && !g.preJudgeRecommendation && !g.adopt) {
      await this.runPreJudge(g);
    }
  }

  /**
   * ★ AI 初审 —— 在裁判选策略前，由 AI 评审各方方案并给出推荐策略 + 理由。
   *  独立于裁判会话（避免污染裁判上下文），复用裁判的角色配置。
   *  - suggest 模式：产出推荐后 emit 事件，等用户一键采纳或自己改
   *  - auto 模式：产出推荐后自动采纳 → runFuse → autoFinalize
   *  失败/超时/解析失败 → emit preJudgeUnavailable 降级为纯人工，不阻塞。
   */
  private async runPreJudge(g: RaceGroup): Promise<void> {
    if (g.preJudgeRecommendation || g.adopt) return; // 已有推荐或已采纳 → 跳过
    g.preJudgeSettled = false; // 恢复重跑时复位收场标记，评审中窗口重新打开
    this.touch(g);
    this.host.emit(g.id, { type: 'race.preJudgeReviewing' });
    const cfg = g.roles.judge;
    const sessionId = await this.ensurePreJudgeSession(g);
    const art = g.artifacts ?? {};
    const racers = this.racersOf(g).map((r) => ({
      label: this.racerLetter(r),
      plan: art[this.planKeyOf(r)] ?? '',
      rebuttal: art[this.rebutKeyOf(r)] ?? '',
    }));
    let out: string;
    try {
      out = await this.runTurnWithRetry(
        g,
        sessionId,
        withGuard(
          preJudgePrompt(taskWithRaceContext(g), racers, (g.eliminated ?? []).map((r) => this.racerLetter(r))),
          this.needsGuard('preJudge', cfg),
        ),
        cfg,
        continuePrompt(),
      );
    } catch (err) {
      this.fallBackFromPreJudge(g, err instanceof Error ? err.message : String(err));
      return;
    }
    const parsed = parsePreJudgeRecommendation(out);
    if (!parsed) {
      this.fallBackFromPreJudge(g, L('AI 初审输出无法解析', 'AI pre-judge output unparseable'));
      return;
    }
    g.preJudgeRecommendation = parsed;
    g.preJudgeSettled = true;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.preJudgeRecommendation', recommendation: parsed });
    // auto 模式：自动采纳 → runFuse → autoFinalize（链式推进）。
    if (g.preJudgeMode === 'auto') {
      this.host.emit(g.id, { type: 'race.preJudgeAutoAdopted', strategy: parsed.strategy });
      this.adoptStrategy(g.id, parsed.strategy);
    }
    // suggest 模式：等用户在 UI 上点"采纳"或自己改。
  }

  /** AI 初审失败/降级：记日志、emit 事件、不阻塞（回到纯人工 4 选 1）。 */
  private fallBackFromPreJudge(g: RaceGroup, reason: string): void {
    g.preJudgeSettled = true; // 降级收场：评审中窗口关闭，回到纯人工 4 选 1（等决策）
    this.touch(g);
    log.warn('race', 'pre-judge unavailable, falling back to manual', { raceId: g.id, reason });
    this.host.emit(g.id, { type: 'race.preJudgeUnavailable', reason });
  }

  /** 确保 AI 初审会话存在（独立于裁判会话，避免上下文污染）。
   *  优先使用 preJudge 专属配置；旧数据无 preJudge 配置时 fallback 到 judge。 */
  private async ensurePreJudgeSession(g: RaceGroup): Promise<string> {
    const existing = g.sessions.preJudge;
    // 存活校验（同 ensureRole）：缓存的 id 可能已被外部删除，复用会抛
    // `unknown session` 并让初审链永久报错。
    if (existing && (this.host.isSessionAlive?.(existing) ?? true)) return existing;
    if (existing) {
      log.warn('race', 'preJudge session gone; respawning', { raceId: g.id, sessionId: existing });
      delete g.sessions.preJudge;
    }
    const cfg = g.roles.preJudge ?? g.roles.judge;
    if (!cfg) throw new Error(L('裁判角色未配置', 'Judge role not configured'));
    const id = await this.host.spawn({
      role: 'preJudge',
      engine: cfg.engine,
      cwd: g.cwd,
      modelId: cfg.modelId,
      ...resolveRoleMode('preJudge', cfg),
      title: roleSessionTitle('preJudge', g.prompt),
      raceId: g.id,
      // 家族挂接：角色会话是宿主对话的后代 —— 家族时间戳冒泡据此把
      // 赛马进行中的宿主行顶到「最近更新」前列。
      parentSessionId: g.parentSessionId,
    });
    g.sessions.preJudge = id;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.role', role: 'preJudge', sessionId: id });
    return id;
  }

  /** 用户在 UI 上点"采纳 AI 初审建议"：等同于用推荐策略调 adoptStrategy。 */
  acceptPreJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    const rec = g?.preJudgeRecommendation;
    if (!g || !rec || !raceCommandAllowed(g, { type: 'acceptPreJudge' }).ok) return;
    log.info('race', 'accept pre-judge recommendation', { raceId, strategy: rec.strategy });
    this.adoptStrategy(raceId, rec.strategy);
  }

  /** 用户在 UI 上点"忽略 AI 初审建议"：清除推荐，回到纯人工 4 选 1。 */
  dismissPreJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || !raceCommandAllowed(g, { type: 'dismissPreJudge' }).ok) return;
    log.info('race', 'dismiss pre-judge recommendation', { raceId });
    g.preJudgeRecommendation = undefined;
    this.touch(g);
  }

  /** Only the live builder or auditor may receive an intervention. A rejected steer
   *  is an error, not a promise to deliver on an unrelated future prompt. */
  async sendSteering(raceId: string, sessionId: string, text: string, attachments: string[] = []): Promise<{ delivery: 'steered' }> {
    const g = this.groups.get(raceId);
    if (!g) throw new Error('race_not_found');
    const role = g.stage === 'building' || g.stage === 'repairing'
      ? 'builder'
      : g.stage === 'auditing' ? 'auditor' : undefined;
    if (!role || g.interrupted || g.sessions[role] !== sessionId || !this.pendingTurns.has(sessionId)) {
      throw new Error('race_not_steerable');
    }
    if (!text.trim() && attachments.length === 0) throw new Error('race_empty_steering');
    // An engine may acknowledge just as the stage advances; acceptance is still
    // real delivery, not a promise of later work. Never turn that accepted steer
    // into a false rejection (and invite a duplicate user retry).
    const accepted = await this.host.steer?.(sessionId, text.trim(), attachments);
    if (!accepted) throw new Error('race_steer_unsupported');
    log.info('race', 'steering delivered', { raceId, sessionId, chars: text.length, attachments: attachments.length });
    return { delivery: 'steered' };
  }

  private async runBuilding(g: RaceGroup): Promise<void> {
    const myGen = this.gen.get(g.id) ?? 0;
    this.setStage(g, 'building');
    const builderId = await this.ensureRole(g, 'builder');
    if (this.stale(g, myGen)) return;
    const cfg = g.roles.builder;
    // 首次进入发整份【最终方案】；中断恢复发「从中断点继续」—— 产物是**文件
    // 改动**，已在盘上做了一半时重发整份方案会让它从头再做一遍（2026-09-29
    // 用户报障：点「继续」看到执行者又收到一遍完整任务卡）。
    // 判据 = 「整份方案已发给**这个**会话」（`buildingStartedFor` 存会话 id）。
    // 用 id 比对而非布尔：会话被删后 ensureRole 会重 spawn 一个**空白**会话，
    // 那种情况下发「继续」等于让模型接着干一件它没见过的活。
    // （resume 会清 stageAt，不能拿计时当判据。）
    const resuming = g.buildingStartedFor === builderId;
    g.buildingStartedFor = builderId;
    this.touch(g);
    // 瞬时错误续跑用 continueBuildPrompt（产物是文件改动，不能套「不要写入
    // 任何文件」的文本交卷口径）；它与上面的「恢复」共用同一份文案。
    try {
      await this.runTurnWithRetry(
        g,
        builderId,
        resuming ? continueBuildPrompt() : builderPrompt(g.finalPlan ?? ''),
        cfg,
        continueBuildPrompt(),
      );
    } catch (err) {
      // 派发被自动化安全门拦下 = prompt **从未到达引擎**（同步抛出，无重试）。
      // 但「撤回」只在**本次是该方案的首发**（`!resuming`）时才对：resuming=true
      // 说明方案此前已送达该会话，本次被拦的只是那句「继续」—— 此时抹掉标记会
      // 让下次恢复重发整份方案，正好退回本次要修的原始 bug。
      if (!resuming && err instanceof Error && err.message.includes(AUTOMATED_PROMPT_BLOCKED)) {
        g.buildingStartedFor = undefined;
      }
      throw err;
    }
    if (this.stale(g, myGen)) return;
    await this.runAuditing(g);
  }

  /** 跑一轮审计。`auditAttempt` 是本轮审计的尝试序号（含首次）：审计员未产出
   *  可执行裁决时**整体重审**（复用同一审计会话）而不是拿空条目去修复。
   *
   *  取舍：重审保留该会话已有的核查上下文（它可能已读完 diff、只差收尾），
   *  比重开白纸会话省一整轮「重新读代码」的成本；代价是上下文更满，二次收笔
   *  概率略高 —— 故上限只给 2 次，之后交人工并明示「可更换审计角色」。 */
  private async runAuditing(g: RaceGroup, auditAttempt = 1): Promise<void> {
    const myGen = this.gen.get(g.id) ?? 0;
    this.setStage(g, 'auditing');
    const builderId = g.sessions.builder!;
    let digest = '';
    let auditorId = '';
    this.setRolePreparing(g, 'auditor', true);
    try {
      digest = await this.host.changesDigest(builderId);
      if (this.stale(g, myGen)) return;
      if (!digest.trim()) {
        // 执行者用 shell 写文件没有 fileChange 事件，归属靠回合末影子快照扫描
        // （有耗时），先宽限一拍再取一次，避免把采集延迟误当成未实施。
        log.info('race', 'empty changes digest before audit; rechecking after a settle window', { raceId: g.id });
        await new Promise((r) => setTimeout(r, 5000));
        if (this.stale(g, myGen)) return;
        digest = await this.host.changesDigest(builderId);
        if (this.stale(g, myGen)) return;
      }
      auditorId = await this.ensureRole(g, 'auditor');
      if (this.stale(g, myGen)) return;
    } finally {
      if (!this.stale(g, myGen)) this.setRolePreparing(g, 'auditor', false);
    }
    const cfg = g.roles.auditor;
    const out = await this.runTurnWithRetry(
      g,
      auditorId,
      withGuard(auditPrompt(g.finalPlan ?? '', digest), this.needsGuard('auditor', cfg)),
      cfg,
      continuePrompt(),
    );
    if (this.stale(g, myGen)) return;
    const parsedVerdict = parseAuditVerdict(out);
    const emptyDeliveryPass = parsedVerdict.passed && !digest.trim();
    if (emptyDeliveryPass) {
      log.warn('race', 'empty delivery audit pass rejected', { raceId: g.id, attempt: auditAttempt });
    }
    const verdict = emptyDeliveryPass
      ? {
          passed: false,
          issues: [L(
            '执行阶段未产生任何文件改动，不能认定最终方案已实施；请完成方案要求的改动，或明确说明无需改动的理由。',
            'The builder produced no file changes, so the final plan cannot be considered implemented. Complete the required changes or explain why no changes are necessary.',
          )],
          body: [
            L(
              '系统已驳回审计员的 PASS：执行阶段两次核对均无文件改动，不能认定最终方案已实施。',
              'The system rejected the auditor PASS: two checks found no file changes, so the final plan cannot be considered implemented.',
            ),
            parsedVerdict.body,
          ].filter(Boolean).join('\n\n'),
          hasVerdict: true,
        }
      : parsedVerdict;
    // 可执行性闸：passed，或 FAIL 且带编号条目。二者皆无 = 审计员没交卷
    // （正文中途收笔，无 VERDICT 行且无可修条目）——此时 passed=false 与
    // issues=[] 都是解析缺省值而非结论。旧实现直接把它当 FAIL 落盘并
    // runRepair([])，生成零条目修复指令烧掉一个修复配额（2026-08-19 事故：
    // 最后一轮配额被空转消耗，审计发现的真问题再无轮次可修）。
    const actionable = verdict.passed || verdict.issues.length > 0;
    if (!actionable) {
      const reason = verdict.hasVerdict
        ? L('审计员给出了 FAIL 但未列出任何必须修复的问题', 'Auditor returned FAIL without listing any must-fix issue')
        : L('审计员未输出裁决行（疑似中途收笔）', 'Auditor produced no VERDICT line (likely stopped mid-check)');
      log.warn('race', 'audit verdict not actionable', {
        raceId: g.id,
        attempt: auditAttempt,
        hasVerdict: verdict.hasVerdict,
        bodyChars: verdict.body.length,
      });
      if (auditAttempt < MAX_AUDIT_ATTEMPTS) {
        // 重审：不落 g.audit、不发 race.audit、不推进阶段、不消耗 repairRound。
        return this.runAuditing(g, auditAttempt + 1);
      }
      throw new Error(L(
        `${reason}，连续 ${auditAttempt} 次未产出可执行裁决，已停下等你处理（可调整/更换审计角色后点「重试当前阶段」）${AUDIT_STALL_FLAG}`,
        `${reason}; no actionable verdict after ${auditAttempt} attempts — stopped for manual review (adjust or replace the auditor role, then retry the current stage)${AUDIT_STALL_FLAG}`,
      ));
    }
    // 显式挑字段：hasVerdict 是解析期元信息，不进持久化的审计结论。
    g.audit = { passed: verdict.passed, issues: verdict.issues, body: verdict.body };
    // 本轮审计若是「某轮修复的重审」，把结论回填进该轮台账（回看逐轮用）。
    this.recordRepairOutcome(g, g.audit);
    this.touch(g);
    this.host.emit(g.id, {
      type: 'race.audit',
      passed: verdict.passed,
      issues: verdict.issues,
      body: verdict.body,
      repairRound: g.repairRound,
    });
    if (verdict.passed) return this.finish(g, 'delivered');
    if (g.repairRound >= g.maxRepairRounds) return this.finish(g, 'undelivered');
    await this.runRepair(g, g.audit);
  }

  /** 一轮修复回环：开台账 → 执行者表态修复 → 重审。
   *  `trigger` 是打回本轮的审计结论（存进台账，回看时作为「本轮为什么被退回」）。 */
  private async runRepair(g: RaceGroup, trigger: RaceAuditResult): Promise<void> {
    const myGen = this.gen.get(g.id) ?? 0;
    g.repairRound += 1;
    const entry: RaceRepairRound = { round: g.repairRound, trigger, startedAt: Date.now() };
    g.repairHistory = [...(g.repairHistory ?? []), entry];
    // setStage 内部会 touch 持久化（含刚落的台账）并广播 race.stage。
    this.setStage(g, 'repairing');
    this.host.emit(g.id, { type: 'race.repair', repairHistory: g.repairHistory });
    const decision = await this.runRepairTurn(g, entry);
    if (this.stale(g, myGen)) return;
    if (decision.rejectedAll) this.stopForHuman(g);
    await this.runAuditing(g);
  }

  /** 单独跑一轮 Builder 修复（不重复 +1 repairRound）：resume/换配置重试
   *  同一轮修复时使用；执行者必须表态，全部拒绝时由调用方停止回合。
   *  台账 entry 就地更新（表态 / 消息锚点 / 收笔时刻）并即时外发。 */
  private async runRepairTurn(
    g: RaceGroup,
    entry: RaceRepairRound,
  ): Promise<{ rejectedAll: boolean; decision?: RaceRepairDecision }> {
    const builderId = await this.ensureRole(g, 'builder');
    const cfg = g.roles.builder;
    // 回显气泡 id 预生成并交给 host：回看据此把本轮修复切出来（只传首试，
    // 重试改发「↻ 已按相同指令重试」标记，不该复用同一 id —— 消息 id 在
    // 主进程按 put 折叠，同 id 二次到达会落成两条同 id 消息）。
    const echoId = randomUUID();
    entry.builderMessageId = echoId;
    entry.decision = undefined;
    entry.endedAt = undefined;
    // 与 building 同口径：本轮修复指令已发给**这个**会话（中断恢复）→ 发
    // 「从中断点继续」，而不是把整份问题清单再发一遍让执行者从头再修一遍。
    const resuming = entry.builderStartedFor === builderId;
    entry.builderStartedFor = builderId;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.repair', repairHistory: g.repairHistory! });
    let out: string;
    try {
      out = await this.runTurnWithRetry(
        g,
        builderId,
        resuming ? continueBuildPrompt() : repairPrompt(entry.trigger.issues),
        cfg,
        continueBuildPrompt(),
        undefined,
        echoId,
      );
    } catch (err) {
      // 同 runBuilding：只有**本次是该轮清单的首发**（`!resuming`）才撤回 ——
      // resuming=true 说明清单已送达该会话，本次被拦的只是「继续」。
      if (!resuming && err instanceof Error && err.message.includes(AUTOMATED_PROMPT_BLOCKED)) {
        entry.builderStartedFor = undefined;
      }
      throw err;
    }
    const parsed = parseRepairDecision(out);
    entry.decision = parsed.decision;
    entry.endedAt = Date.now();
    this.touch(g);
    this.host.emit(g.id, { type: 'race.repair', repairHistory: g.repairHistory! });
    return parsed;
  }

  /** 把一次审计结论回填为「未收笔修复轮次的重审结果」。初始审计（尚无任何
   *  修复轮次）与已回填过的轮次都是 no-op。 */
  private recordRepairOutcome(g: RaceGroup, audit: RaceAuditResult): void {
    const hist = g.repairHistory;
    const last = hist?.[hist.length - 1];
    if (!last || last.outcome) return;
    last.outcome = audit;
    this.host.emit(g.id, { type: 'race.repair', repairHistory: hist! });
  }

  /** 当前尚未收笔的修复轮次（恢复用）：有台账取末项，无台账按旧持久化数据
   *  现场补一条。返回 undefined = 修复回合已收笔，只差重审，不该重跑执行者。 */
  private openRepairRound(g: RaceGroup): RaceRepairRound | undefined {
    const hist = g.repairHistory;
    const last = hist?.[hist.length - 1];
    if (last) return last.decision ? undefined : last;
    // 台账缺失（升级前的持久化数据停在 repairing 被打断）：用 g.audit 现补
    // 一条，使恢复与回看都拿得到触发报告。issues 为空说明不是真 FAIL。
    const audit = g.audit;
    if (!audit || audit.passed || audit.issues.length === 0) return undefined;
    const entry: RaceRepairRound = { round: g.repairRound, trigger: audit, startedAt: Date.now() };
    g.repairHistory = [entry];
    this.touch(g);
    this.host.emit(g.id, { type: 'race.repair', repairHistory: g.repairHistory });
    return entry;
  }

  /** 执行者拒绝全部审计意见：作为"待人工介入"停下，不自动进入下一轮。 */
  private stopForHuman(g: RaceGroup): never {
    log.warn('race', 'builder rejected all audit issues; awaiting human decision', {
      raceId: g.id,
      repairRound: g.repairRound,
    });
    throw new Error(L(
      `执行者拒绝全部审计意见，回合已停止，请人工介入${REJECT_ALL_FLAG}`,
      `Builder rejected all audit issues; turn stopped for manual review${REJECT_ALL_FLAG}`,
    ));
  }

  /** 收官并盖章终局性质。`outcome` 必须由调用方明确传入 —— 四类终局里
   *  「用户中止」与「修复预算耗尽」在 `delivered` 上同为 false，靠既有字段
   *  事后无法区分（见 {@link RaceOutcome}），这个字段是唯一的记录点。 */
  private finish(g: RaceGroup, outcome: RaceOutcome): void {
    // done 是硬终态：仅允许「修复预算耗尽未交付 (undelivered) → 人工放行 (overridden)」这一次终态翻案，
    // 其余重复 cancel / 迟到 delivered 一律幂等跳过（防用户中止被迟到回调改写或连击 cancel 覆盖 delivered）。
    if (g.stage === 'done' && !(outcome === 'overridden' && g.outcome === 'undelivered')) return;
    const terminal = raceTerminalPatch(outcome);
    g.outcome = terminal.outcome;
    g.delivered = terminal.delivered;
    this.setStage(g, terminal.stage);
    // 修复预算耗尽收官时停掉已解耦但仍在跑的 builder/auditor（须在 emit('race.done') 清 bgDrain 前检查）。
    if (outcome === 'undelivered') this.cancelRoleSessions(g, ['builder', 'auditor']);
    this.host.emit(g.id, { type: 'race.done', delivered: g.delivered, overridden: g.auditOverridden });
  }

  // ------------------------------------------------------------- helpers

  /** 取角色已有会话，没有才新建（重启恢复/重跑阶段时不重复 spawn）。
   *  preJudge 走独立的 ensurePreJudgeSession（复用 judge 配置），不经过此路径。
   *
   *  **存活校验**：缓存的 id 可能已被外部删除（桌面归档页删除角色会话等）——
   *  此时必须丢弃旧 id 重 spawn，否则 prompt 抛 `unknown session`、重试耗尽后
   *  变成永久报错循环（重试当前阶段永远打同一个死 id）。 */
  private async ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string> {
    const existing = g.sessions[role];
    if (existing && (this.host.isSessionAlive?.(existing) ?? true)) return existing;
    if (existing) {
      log.warn('race', 'role session gone; respawning', { raceId: g.id, role, sessionId: existing });
      delete g.sessions[role];
    }
    return this.spawnRole(g, role);
  }

  /** Spawn a role's session, record it, and announce to the renderer. */
  private async spawnRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string> {
    const cfg = g.roles[role];
    if (!cfg) throw new Error(L(`角色未配置：${role}`, `Role not configured: ${role}`));
    const id = await this.host.spawn({
      role,
      engine: cfg.engine,
      cwd: g.cwd,
      modelId: cfg.modelId,
      ...resolveRoleMode(role, cfg),
      title: roleSessionTitle(role, g.prompt),
      raceId: g.id,
      // 家族挂接（同 preJudge）：角色会话是宿主对话的后代。
      parentSessionId: g.parentSessionId,
    });
    g.sessions[role] = id;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.role', role, sessionId: id });
    return id;
  }

  /** 瞬时错误自动重试（用户主动中止/打断/剔除不重试 —— 对被剔者重发
   *  prompt 是灾难）；连续失败才上浮 race.error 交给用户。
   *  retryText 非空时重试改发它而不是原指令 —— 断点续跑（引擎高频的
   *  "Agent execution terminated" 模型侧瞬时错是主要受众）：会话上下文
   *  还在引擎侧，发「继续」让模型接着断点干，比重发整段指令从头再跑省
   *  token 且不丢已完成的半段产物。续跑便宜且幂等 → 给 2 次续跑机会
   *  （共 3 次尝试，递增退避）；无 retryText 保持旧行为（重发原文 1 次）。
   *  attachments 随完整指令首发；若确定未送达则随原任务重发。引擎已接收后的
   *  续跑回合已有原图，不再重复夹带。 */
  private waitRetry(sessionId: string, delayMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.retryWaits.delete(sessionId);
        resolve();
      }, delayMs);
      this.retryWaits.set(sessionId, (userStopped = false) => {
        clearTimeout(timer);
        this.retryWaits.delete(sessionId);
        reject(new Error(userStopped ? L('已手动停止该角色回合', 'Role turn stopped manually') + USER_STOP_FLAG : 'superseded'));
      });
    });
  }

  private async runTurnWithRetry(g: RaceGroup, sessionId: string, text: string, cfg: RaceRoleConfig, retryText?: string, attachments?: string[], echoMessageId?: string): Promise<string> {
    const maxAttempts = retryText ? 3 : 2;
    const generation = this.gen.get(g.id) ?? 0;
    let redeliverOriginal = false;
    for (let attempt = 1; ; attempt++) {
      try {
        const original = attempt === 1 || redeliverOriginal;
        return await this.runTurn(g, sessionId, original ? text : (retryText ?? text), cfg, original ? attachments : undefined, attempt === 1 ? echoMessageId : undefined);
      } catch (err) {
        // 用户中止/自动化安全门/额度耗尽不自动重试 —— 判据与顺序见 raceChainError
        // （叶子模块单测锁住顺序，宿主不再内联 includes）。
        if (!shouldRetryTurnError(err)) throw err;
        if (attempt >= maxAttempts) throw err;
        // 只有确定未送达才重发完整任务与附件；已在引擎侧中断才走 continue。
        redeliverOriginal = isNotDeliveredError(err);
        try {
          await this.waitRetry(sessionId, 1500 * attempt);
        } catch (waitErr) {
          // cancel/restart 已收官或换代时，退避拒绝一律只走 superseded 静默退场，
          // 不得把 aborted 的终态重新写成「角色手动停止」的错误横幅。
          if (g.stage === 'done' || (this.gen.get(g.id) ?? 0) !== generation) throw new Error('superseded');
          throw waitErr;
        }
        if (g.stage === 'done' || (this.gen.get(g.id) ?? 0) !== generation) throw new Error('superseded');
      }
    }
  }

  /** Prompt a session and resolve with its transcript once the turn ends.
   *  等待登记到 pendingTurns：剔除僵死选手时可主动唤醒（reject），
   *  否则阶段链会永远挂在一个不再产生任何事件的会话上。 */
  private runTurn(g: RaceGroup, sessionId: string, text: string, cfg: RaceRoleConfig, attachments?: string[], echoMessageId?: string): Promise<string> {
    // 归属阶段在此快照：本回合的 token/费用记进**起跑时**所属的阶段，而不是
    // 结算时刻的 `g.stage`（见 recordUsage 注释）。`openTurnWindow` 内部按同一
    // 时刻取值，两处口径一致。
    const ownerStage = isWorkStage(g.stage) ? g.stage : undefined;
    // 计时窗：回合真正发出前后开，任何收尾路径（正常/异常/打断/派发失败）
    // 都必须关窗 —— 漏关会让赛马永远显示「AI 在跑」且用时虚增。
    const closeTurnWindow = this.openTurnWindow(g);
    const closeRoleWindow = this.openRoleTurnWindow(g, sessionId);
    const closeWindow = (): void => {
      closeRoleWindow();
      closeTurnWindow();
    };
    return new Promise<string>((resolve, reject) => {
      const commandId = randomUUID();
      const off = this.host.onTurnEnded(sessionId, (stopReason, usage, quotaExhausted, costUsd, costPartial) => {
        this.pendingTurns.delete(sessionId);
        off();
        closeWindow();
        // 成败失败都记账 —— 异常收束的回合 token 也真实烧掉了。
        this.recordUsage(g, usage, costUsd, ownerStage, costPartial);
        // 出错/被中止的回合不算产出 —— 阻断阶段推进，交给用户重试。
        // `cancelled` = 用户手动停止（泳道 ■ / 单角色停止），不是故障、更不是
        // 应用重启：文案必须如实说「已手动停止」，并带 USER_STOP_FLAG 供
        // safe 归类（否则会落「异常结束」+ 重启横幅，2026-10-27 用户报障）。
        if (stopReason === 'cancelled') {
          reject(new Error(
            L(
              '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
              'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
            ) + USER_STOP_FLAG,
          ));
          return;
        }
        if (stopReason === 'error' || stopReason === 'interrupted') {
          reject(new Error(
            L(
              `角色回合异常结束（${stopReason}），可重试当前阶段（可先调整选手配置）`,
              `Role turn ended abnormally (${stopReason}) — retry the current stage (optionally adjust the racer config first)`,
            ) + (quotaExhausted ? QUOTA_FLAG : ''),
          ));
          return;
        }
        resolve(this.host.transcript(sessionId));
      }, commandId);
      this.pendingTurns.set(sessionId, () => {
        off();
        closeWindow();
        // 中性打断语义：剔除僵死选手、重跑规划叫停旧链都走这里，
        // 消费方（runRacerTurn）一律静默，不弹横幅。
        reject(new Error(L('角色回合等待被打断（superseded：剔除或重跑）', 'Role turn wait superseded (eliminated or re-run)')));
      });
      // host.prompt 可能**同步抛出**（自动化输入安全门：会话停在审批/提问或
      // 仍在跑时直接 throw，见 RaceManager.prompt）。同步抛出会跳过下面的
      // .catch，若不在此兜住，计时窗就永久留在「AI 在跑」——而这条路径恰恰
      // 就是「等人工审批」本身（停表正是本特性的目的）。
      try {
        this.host.prompt(sessionId, text, cfg.effort, attachments, echoMessageId, commandId).catch((err) => {
          this.pendingTurns.delete(sessionId);
          off();
          closeWindow();
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      } catch (err) {
        this.pendingTurns.delete(sessionId);
        off();
        closeWindow();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** kimi/dsh 的只读角色需要提示词护栏（kimi 没有只读沙箱；dsh minimal
   *  虽只剩受沙箱约束的持久 shell，但赛马泳道没有审批操作区、以 auto 自动批准
   *  跑，靠 READONLY_GUARD 兑底）。注意 dsh 的只读角色自 2026-09-30 起**已放开可选**
   *  （不再有 UI 层 Builder-only 前置闸），护栏是它们唯一的只读约束来源。 */
  /** 判据单一真源即 `readOnlyMode`：不进 plan 的引擎（kimi/dsh/omp）
   *  必须挂提示词护栏 —— 漏一处 = 只读角色既不进 plan 也不挂护栏（无任何只读约束）。 */
  private needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean {
    return role !== 'builder' && readOnlyMode(cfg.engine).planMode === false;
  }

  private setRolePreparing(g: RaceGroup, role: RaceRole, preparing: boolean): void {
    const next = updatePreparingRoles(g.preparingRoles, role, preparing);
    if (next === g.preparingRoles) return;
    g.preparingRoles = next;
    this.host.emit(g.id, { type: 'race.preparing', preparingRoles: next });
  }

  private setStage(g: RaceGroup, stage: RaceStage): void {
    // done 是**硬终态**：赛马一旦收官，任何在途阶段链都不许把它推回工作阶段
    // （否则「用户中止」会被在途回合翻案成「已交付」，见 cancel() 注释）。
    // 这是不变量守卫，不是入口约定 —— 入口门卫挡不住已经在跑的链。
    // 将来若要支持「未交付后重开」，走显式 reopen()（清 outcome 再进工作阶段），
    // 不要放开这道闸。
    if (g.stage === 'done' && stage !== 'done' && stage !== 'config') {
      log.warn('race', 'stage transition refused: race already finished', {
        raceId: g.id,
        from: g.stage,
        to: stage,
        outcome: g.outcome,
      });
      return;
    }
    this.settleStageTimer(g); // 先结转上一阶段的 AI 用时增量
    log.info('race', 'stage transition', { raceId: g.id, from: g.stage, to: stage, repairRound: g.repairRound });
    g.stage = stage;
    // 阶段被编排器驱动 = 本进程已在实际运行 —— 打断标记随之失效（剔除
    // 选手/调参自动重跑等旁路拉活链条时也能自愈，不留假横幅）。
    g.interrupted = false;
    g.error = undefined;
    g.preparingRoles = undefined;
    // 跨阶段时旧阶段的在飞窗口作废（本进程内不该有；防御阶段被外部推走时
    // 留下永不合拢的窗，让计时虚增）。开新阶段时没有 AI 在跑 → stageAt 为空，
    // 计时由随后开窗的角色回合起表（窗口/忙区间清理口径见 tracker.beginStage）。
    this.tracker.beginStage(g);
    // 执行阶段的「方案已发给哪个会话」标记**随阶段切换作废**：它只在 building
    // 内部区分「首次实施 / 中断恢复」。不清的话，审计打回后再次进入 building
    // （或回炉重跑后再进）会被误判成「已开跑过」而只发「继续」，执行者手里
    // 没有方案、无从下手。
    if (stage !== 'building') g.buildingStartedFor = undefined;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.stage', stage, stageAt: g.stageAt });
  }

  // ------------------------------------------------------ stats bookkeeping

  /** 开一个角色回合运行窗（回合真正发出前调用）。返回关窗句柄。
   *  计时口径（只算 AI 在跑的时间）与并集语义的唯一实现在 tracker.openTurn。 */
  private openTurnWindow(g: RaceGroup): () => void {
    return this.tracker.openTurn(g);
  }

  /** 开一个角色级回合用时窗（与阶段墙钟并集解耦，独立累计单角色用时）。 */
  private openRoleTurnWindow(g: RaceGroup, sessionId: string): () => void {
    return this.tracker.openRoleTurn(g, sessionId);
  }

  /** 结转当前阶段的 AI 用时增量进 stats（阶段切换/收尾时调用）。 */
  private settleStageTimer(g: RaceGroup): void {
    this.tracker.settleStage(g);
  }

  /** 角色回合 token/费用记账（归属阶段/approx/缓存 clamp 口径见 tracker.recordUsage）。 */
  private recordUsage(
    g: RaceGroup,
    usage?: UsageInfo,
    costUsd?: number,
    stage?: RaceWorkStage,
    ...rest: [costPartial?: boolean]
  ): void {
    this.tracker.recordUsage(g, usage, costUsd, stage, rest[0]);
  }

  private touch(g: RaceGroup): void {
    g.updatedAt = Date.now();
    this.host.persist(this.list());
  }

  /** Wrap an async stage chain; surface failures as a race error event.
   *
   *  `lane` = 本链是**单选手补跑链**（retryRacer / retryRacerIfMissing），不是阶段链。
   *  主阶段链仍活着时（其余选手回合在跑），补跑失败只属于该选手：
   *  不得摘 `chainActive`（主链还会自己收尾 —— 摘掉会让 resume 守卫失效，对在跑
   *  选手双发 prompt 撞自动发送门），也不得落 `interrupted`/`error`（整场并未失败，
   *  「赛马失败」横幅是误报；该选手泳道自身已呈停止态）。主链收尾时若该选手
   *  仍缺产物会按原口径抛错；被剔除则照常推进。2026-10-04 用户报障：选手 C
   *  补跑失败 → 剔除后仍挂「赛马失败」，点继续又对 A/B 双发被拦。 */
  private async safe(raceId: string, fn: () => Promise<void>, lane?: RacerRole): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (lane && this.chainActive.has(raceId)) {
        log.warn('race', 'lane retry failed while stage chain alive', { raceId, role: lane }, err);
        return;
      }
      this.chainActive.delete(raceId); // 链已死 —— 单选手重试成功后可代为推进
      const message = err instanceof Error ? err.message : String(err);
      // 被主动打断（撤回决策/重跑规划/剔除唤醒）不是错误，不弹横幅。只有
      // superseded 是静默语义；cancelled/interrupted 是引擎侧回合异常收束，
      // 链已死 → 仍须留横幅给出「重试当前阶段」入口（口径见 raceChainError 头注）。
      if (message.includes('superseded')) return;
      const kind = classifyChainFailure(err);
      // 用户手动停止（cancelled）与「应用重启打断」必须分开表达：
      //  - 文案 = 「已手动停止…」，不再是「异常结束（cancelled）」；
      //  - `interrupted` 仍置 true（链已死、无在飞回合 —— 归档/药丸/「继续」
      //    入口都依赖它），但双端横幅据 `error` 是否存在改用中性文案，
      //    不再谎报「被应用重启打断」（2026-10-27 用户报障）。
      if (kind === 'user-abort') {
        const text = message.replace(USER_STOP_FLAG, '').trim();
        log.warn('race', 'stage chain stopped by user', { raceId }, err);
        const g = this.groups.get(raceId);
        if (g) {
          g.error = text;
          g.interrupted = true;
          this.touch(g);
        }
        this.host.emit(raceId, { type: 'race.error', message: text });
        return;
      }
      // 执行者拒绝全部审计意见 → 按"待人工介入"记录，而不是普通阶段失败。
      if (kind === 'builder-rejected-all') {
        log.warn('race', 'repair stopped for manual review', { raceId }, err);
        this.host.emit(raceId, {
          type: 'race.error',
          message: message.replace(REJECT_ALL_FLAG, '').trim(),
        });
        return;
      }
      // 审计员连续未交卷 → 同样是"待人工介入"。**必须落 g.error**（不能只 emit
      // 事件）：手机端错误横幅与「调整选手 / 重试当前阶段」按钮全部由投影字段
      // g.error 驱动（raceProjection → RacePage），只发瞬态事件会让移动端停在
      // 永远转圈的「审计中」且无任何入口。stage 保持 auditing（重试当前阶段
      // 才会重跑审计），resume → setStage 自动清 error（契约：重试时清除）。
      // **同时必须落 interrupted**：链已死、没有任何回合在飞，这与重启恢复后的状态
      // 完全同形（loadPersisted 对非等人工场次一律置 interrupted）。只落 error 会让
      // 所有读 `raceResumeDirectly / isRaceActive` 的面（总控台赛马条、侧栏、手机状态
      // 药丸、宿主归档拦截）把这场已停摆的赛马当成「仍在审计」，既无「继续」入口，
      // 进度条还在脉动
      // （2026-10-04 用户报障：赛马实际中断，总控台仍显示审计中）。
      if (kind === 'audit-stalled') {
        const text = message.replace(AUDIT_STALL_FLAG, '').trim();
        log.warn('race', 'audit stalled for manual review', { raceId }, err);
        const g = this.groups.get(raceId);
        if (g) {
          g.error = text;
          g.interrupted = true;
          this.touch(g);
        }
        this.host.emit(raceId, { type: 'race.error', message: text });
        return;
      }
      log.error('race', 'stage chain failed', { raceId }, err);
      const g = this.groups.get(raceId);
      // 自动发送门拦截：落库/上屏前剥掉哨兵与内部会话 UUID（它们是程序协议，
      // 出现在横幅里像故障）。判定用分类结果，不再重复 includes。
      const blocked = kind === 'automated-blocked';
      if (g) {
        g.interrupted = true;
        g.error = blocked ? automatedPromptBlockedDisplayText(message) : message;
        this.touch(g);
      }
      this.host.emit(raceId, {
        type: 'race.error',
        message: blocked ? automatedPromptBlockedDisplayText(message) : message,
      });
    }
  }
}
