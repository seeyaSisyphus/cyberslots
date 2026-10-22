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
import { RACE_ROLES, RACER_ROLES, raceOutcome, readOnlyMode, resolveRoleMode } from '@shared/race';
import { log } from '../log/logger';
import { automatedPromptBlockedDisplayText } from '../engine/automatedPromptGuard';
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
  taskWithSeed,
  withGuard,
} from './racePrompts';
import { L } from '../i18n';

/** Session spawn spec handed to the host. */
export interface RaceSpawnSpec {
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
  prompt(sessionId: string, text: string, effort?: string, attachments?: string[], echoMessageId?: string): Promise<void>;
  /** 开局首个 prompt 发出前的统一准备钩子（可选；如 agy 账号起跑预检 ——
   *  对全部 agy 席位统一查一次，不逐席位查）。每次 runPlanning 入口调用，
   *  实现方自行保证每场仅生效一次、失败不阻塞起跑。 */
  beforeRacePrompts?(g: RaceGroup): Promise<void>;
  /** 取消会话当前回合（剔除选手时就地叫停其运行中回合）。 */
  cancelTurn(sessionId: string): void;
  /** Inject into a role's active turn. False means the adapter did not accept the steer. */
  steer?(sessionId: string, text: string, attachments?: string[]): Promise<boolean>;
  /** 会话是否仍存活（未被删除/归档）。ensureRole 用它避免复用死 id：
   *  角色会话被外部删除后（桌面归档页/未来入口），缓存的 g.sessions[role]
   *  会指向一个不存在的会话，prompt 抛 unknown session → 阶段永久报错循环。 */
  isSessionAlive?(sessionId: string): boolean;
  /** Fold a session's assistant output into plain text (for hand-off). */
  transcript(sessionId: string): string;
  /** A textual digest of the builder's file changes (for the auditor). */
  changesDigest(sessionId: string): Promise<string>;
  /** Subscribe to one turn completion on a session; returns unsubscribe.
   *  usage 为本次交卷所含全部内部回合的 token 用量累计（可缺省，cachedInputTokens
   *  为其中命中 provider 缓存的上行子集）；quotaExhausted 标记本次失败是否
   *  坐实为额度耗尽（引擎在 turn.ended 前完成核实）。costUsd 为本次交卷的
   *  估算费用合计（USD，官方名义价；未匹配费率的回合不计，undefined = 无数据）。 */
  onTurnEnded(sessionId: string, cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number) => void): () => void;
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

/** runTurn 拒绝错误里的额度耗尽哨兵：嵌在 message 里传给 runTurnWithRetry
 *  （Error 无自定义字段，避免靠英文文案匹配）。 */
const QUOTA_FLAG = ' [quotaExhausted]';
/** 执行者拒绝全部审计意见的哨兵：safe 据此按"待人工介入"处理而不是普通错误。 */
const REJECT_ALL_FLAG = ' [builderRejectedAll]';
/** 审计员连续未产出可执行裁决（无 VERDICT 行，或有裁决行但零可修条目）：
 *  safe 据此按"待人工介入"处理而不是普通错误。 */
const AUDIT_STALL_FLAG = ' [auditStalled]';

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
  /** 代际计数：重跑规划（restartPlanning）会 bump，旧阶段链收尾时
   *  发现代际不符 → 静默退出，不报错不推进（防旧链尸变干扰新链）。 */
  private readonly gen = new Map<string, number>();
  /** 当前阶段**在飞的角色回合**（raceId → 窗口 id → 该回合的运行窗）。
   *  计时只认这些窗的并集 —— 等用户决策/批注/审核、阶段间隙、故障待处理
   *  期间没有在飞回合，计时停表（口径见 @shared/race 的 RaceStageStats）。
   *  仅内存态：重启后无在飞回合，停机时段天然不计。
   *  用自增窗口 id 而非 sessionId 作键：同一会话的重试/续跑会先后开窗，
   *  id 唯一可彻底避免键碰撞导致的「窗口关错」。 */
  private readonly turnWindows = new Map<string, Map<number, { startedAt: number; stage: RaceWorkStage }>>();
  /** 当前**忙区间**起点（raceId → ms）：本阶段从「无 AI 在跑」进入「AI 在跑」
   *  的时刻。并集语义的关键 —— 并发窗各自关窗时不能各记一段，必须等最后
   *  一个窗关闭、用这个统一起点结算（否则双人赛马会少算重叠部分）。 */
  private readonly busySince = new Map<string, { at: number; stage: RaceWorkStage }>();
  private windowSeq = 0;

  constructor(private readonly host: RaceSessionHost, persisted?: RaceGroup[]) {
    for (const g of persisted ?? []) this.groups.set(g.id, g);
    // 持久化的 stageAt 属于上一进程的计时窗：重启后没有在飞回合（本进程
    // turnWindows 为空），留着会让界面按「AI 在跑」走针并停不下来。
    // 口径是「只算 AI 跑的时间」，停机时段与人工处理时段都不计 → 一律清空。
    for (const g of this.groups.values()) g.stageAt = undefined;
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
      id: randomUUID(),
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
    if (!g || g.stage !== 'judging' || g.adopt) return;
    g.adopt = { strategy, comment };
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
          taskWithSeed(g.prompt, g.contextSeed),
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
    // 首次出方案为 v1；手动重新出方案（rerunJudge，如换裁判后）时 v+1
    // 覆盖展示（旧方案文本在弃用的旧裁判会话历史中仍可回看）。
    const version = g.finalPlan ? g.finalPlanVersion + 1 : 1;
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
    if (!g || g.stage !== 'judging' || !g.adopt) return;
    const judgeId = g.sessions.judge;
    if (judgeId) {
      this.host.cancelTurn(judgeId);
      this.pendingTurns.get(judgeId)?.();
      this.pendingTurns.delete(judgeId);
      // 白纸重来：弃用旧裁判会话（只断引用不删数据，旧会话及历史
      // 照常持久化可回看），runFuse 里 ensureRole 以原配置重建全新
      // 会话 —— 避免上一版方案留在上文锚定新输出（与重跑规划、换
      // 引擎重建同义；fuse 提示词自包含全部输入，换会话不丢上下文）。
      delete g.sessions.judge;
      this.touch(g);
    }
    void this.safe(g.id, () => this.runFuse(g));
  }

  /** Judge revision loop: apply a user annotation and re-fuse. */
  reviseJudge(raceId: string, annotation: string): void {
    const g = this.groups.get(raceId);
    if (!g || g.stage !== 'judging') return;
    g.annotations.push(annotation);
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
    if (!g || g.stage !== 'judging' || !g.adopt || g.finalPlan) return;
    const judgeId = g.sessions.judge;
    if (judgeId) {
      this.host.cancelTurn(judgeId);
      // 先同步唤醒（superseded 静默路径），后到的 cancelled 事件无人
      // 监听 → 不会误弹错误横幅。
      this.pendingTurns.get(judgeId)?.();
      this.pendingTurns.delete(judgeId);
    }
    g.adopt = undefined;
    this.touch(g);
    // 复播阶段事件：前端顺带清错误横幅；快照由 store 动作 refresh。
    this.host.emit(g.id, { type: 'race.stage', stage: 'judging', stageAt: g.stageAt });
  }

  /** User approved the final plan → hand off to the Builder. */
  finalize(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || g.stage !== 'judging' || !g.finalPlan) return;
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
    if (!g || g.stage === 'done') return;
    // 与建场（normalizeCreateRoles）/载入（normalizePersistedRoles）同一口径：
    // 旧手机包缓存里仍有退役的 omp-rpc 引擎名，或手编载荷可能提交未知 id。
    // 不在这里归一/拒绝，要等到 spawnRole → buildAdapter 才炸 —— 此时赛马已落库、
    // 阶段链已开跑，用户只能看着一次注定失败的赛马跑完。
    cfg = this.normalizeRoleConfig(role, cfg);
    if (role === 'judge') return this.updateJudge(g, cfg);
    if (role === 'builder') return this.updateBuilder(g, cfg);
    if (role === 'auditor') return this.updateAuditor(g, cfg);
    if (!(RACER_ROLES as readonly string[]).includes(role)) return;
    const racer = role as RacerRole;
    const prev = g.roles[racer];
    if (!prev || g.eliminated?.includes(racer)) return; // 未参赛/已剔除不接受调整
    if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
    const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
    g.roles = { ...g.roles, [racer]: cfg };
    if (respawn) delete g.sessions[racer]; // effort 只影响下次 prompt，不必重建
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
    // 符合直觉：改完配置就是为了让它跑。阶段链已停摆（错误态）且
    // 处在选手阶段 → 自动重跑该选手当前回合（新引擎/模型重建会话）；
    // 链还活着则不插手，等它自己收尾。judging 阶段仍需配合「↩ 重跑规划」。
    if (!this.chainActive.has(g.id) && (g.stage === 'planning' || g.stage === 'rebuttal')) {
      this.retryRacer(raceId, racer);
    }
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
    const running = judgeId ? this.pendingTurns.has(judgeId) : false;
    if (respawn && judgeId) {
      // 换引擎/模型：叫停旧回合（superseded 静默退场，不弹错误横幅），
      // 弃用旧会话（仅断引用，会话及历史照常保留可查）。
      this.host.cancelTurn(judgeId);
      this.pendingTurns.get(judgeId)?.();
      this.pendingTurns.delete(judgeId);
      delete g.sessions.judge;
    }
    this.touch(g);
    if (g.stage !== 'judging') return; // 裁判环节之外只落配置
    // 仅思考档变更且旧回合还在跑 → 不打断，新档位下一回合生效。
    if (!respawn && running) return;
    if (g.adopt && !g.finalPlan) {
      void this.safe(g.id, () => this.runFuse(g));
    } else if (g.finalPlan && g.annotations.length >= g.finalPlanVersion) {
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
    if (prev.engine === cfg.engine && prev.modelId === cfg.modelId && prev.effort === cfg.effort) return;
    const respawn = prev.engine !== cfg.engine || prev.modelId !== cfg.modelId;
    // 先落配置：即便因守卫不动回合，配置也已生效（ensureRole 现读 g.roles）。
    g.roles = { ...g.roles, builder: cfg };
    this.touch(g);
    if (g.stage !== 'building' && g.stage !== 'repairing') return; // 执行/修复环节之外只落配置
    const builderId = g.sessions.builder;
    const running = builderId ? this.pendingTurns.has(builderId) : false;
    // 仅思考档变更且旧回合还在跑 → 不打断，新档位下一回合生效。
    if (!respawn && running) return;
    // 仅在「本链能立刻接管舞台」时才动旧回合：并发 resume 在跑，或**别的**角色
    // 回合在飞（修复回环里 builder 正在修、此刻改 auditor）→ 只落配置，等它收尾。
    // 排除 builder 自己的在飞回合 —— 那正是本次要叫停并替换的目标。
    if (this.resuming.has(g.id)) return;
    if (Object.entries(g.sessions).some(([r, sid]) => r !== 'builder' && !!sid && this.pendingTurns.has(sid))) return;
    if (respawn && builderId) {
      // 换引擎/模型：叫停旧回合（superseded 静默退场，不弹错误横幅），
      // 弃用旧会话（仅断引用，会话及历史照常保留可查）。
      this.host.cancelTurn(builderId);
      this.pendingTurns.get(builderId)?.();
      this.pendingTurns.delete(builderId);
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
    const running = auditorId ? this.pendingTurns.has(auditorId) : false;
    if (!respawn && running) return;
    // 并发 resume 在跑，或**别的**角色回合在飞 → 不重跑本回合（避免对在飞会话
    // 双发）。但换引擎/模型且目标会话**空闲**时仍弃用它 —— 否则下一轮
    // ensureRole 复用旧引擎会话，更换本场静默不生效，与 `raceTuneHintRespawn`
    // 文案「改引擎或模型会重建会话」矛盾。**绝不动在飞的目标会话**。
    if (this.resuming.has(g.id)) return;
    if (Object.entries(g.sessions).some(([r, sid]) => r !== 'auditor' && !!sid && this.pendingTurns.has(sid))) {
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
      delete g.sessions.auditor;
    }
    this.resume(g.id);
  }

  /** 单选手重试：只补跑该选手当前阶段回合（另一侧产物/进行中回合不受
   *  影响）；若补齐后双产物齐且阶段链已死，由此处代为推进下一阶段。
   *  重试 = 清历史重做：先弃用旧会话（只断引用不删数据，侧栏可回看），
   *  ensureRole 以原配置重建全新会话白纸重跑，避免旧失败尝试锚定新回合。 */
  retryRacer(raceId: string, role: RaceRole): void {
    const g = this.groups.get(raceId);
    if (!g || (g.stage !== 'planning' && g.stage !== 'rebuttal')) return;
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

  /** 额度耗尽切号后的断点续跑：【保留会话 + conversation_id】发「继续」
   *  让该选手从断点接续（agy 额度小，切号是常规续命操作，不是重做 —— 已烧
   *  的额度与产出不该作废）。续跑失败（如 conversation db 已被清、断点已脏）
   *  兜底回退白纸重跑当前阶段。只补跑缺产物的那名选手，不动其余。 */
  retryRacerIfMissing(raceId: string, role: RaceRole): void {
    const g = this.groups.get(raceId);
    if (!g || (g.stage !== 'planning' && g.stage !== 'rebuttal')) return;
    if (!(RACER_ROLES as readonly string[]).includes(role)) return;
    const racer = role as RacerRole;
    const key = g.stage === 'planning' ? this.planKeyOf(racer) : this.rebutKeyOf(racer);
    if (g.artifacts?.[key]) return; // 已有产物（切号期间对手/自己补齐）→ 不重跑
    const tag = `${raceId}:${racer}`;
    if (this.retrying.has(tag)) return;
    this.retrying.add(tag);
    const sid = g.sessions[racer];
    this.clearInterrupted(g);
    void this.safe(raceId, async () => {
      if (sid) {
        // 续接模式：不重建会话，agy 下一次 prompt 带 --conversation 续上。
        try {
          await this.runRacerTurn(g, racer, sid, key, continuePrompt());
          this.advanceIfChainDead(g);
          return;
        } catch (err) {
          // 被剔除/被打断是预期内静默退场，不兜底重跑（新链会接管）。
          const msg = err instanceof Error ? err.message : String(err);
          if (g.eliminated?.includes(racer) || msg.includes('superseded')) return;
          log.warn('race', 'quota-resume continue failed, falling back to a fresh re-run', { raceId, racer }, err);
          delete g.sessions[racer]; // 断点已不可续 → 弃旧会话，走白纸重跑
        }
      }
      // 兜底白纸重跑（无会话可续 / 续接失败）。
      const sessionId = await this.ensureRole(g, racer);
      await this.runRacerTurn(g, racer, sessionId, key, this.racerStagePrompt(g, racer), g.stage === 'planning' ? g.attachments : undefined);
      this.advanceIfChainDead(g);
    }, racer).finally(() => this.retrying.delete(tag));
  }

  /** 摘掉打断标记（重试/续跑 = 恢复运行），免得链被此路径拉活后
   *  「继续赛马」横幅卡死（resume 的防双发守卫会早退不再清它）。 */
  private clearInterrupted(g: RaceGroup): void {
    if (g.interrupted || g.error) {
      g.interrupted = false;
      g.error = undefined;
      this.touch(g);
    }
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
    if (g.stage !== 'planning' && g.stage !== 'rebuttal' && g.stage !== 'judging') return;
    if (g.adopt || g.finalPlan) return;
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
      if (!sid || !this.pendingTurns.has(sid)) continue;
      this.host.cancelTurn(sid);
      this.pendingTurns.get(sid)?.();
      this.pendingTurns.delete(sid);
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
    if (!g || !g.audit || g.audit.passed || g.delivered) return;
    const outcome = raceOutcome(g);
    // 未终结：正常流程中的人工放行（审计 FAIL 后的回环窗口）。
    // 已终结：仅「预算耗尽未交付」可事后放行。
    if (outcome !== undefined && outcome !== 'undelivered') return;
    for (const role of ['builder', 'auditor'] as const) {
      const sid = g.sessions[role];
      if (!sid || !this.pendingTurns.has(sid)) continue;
      this.host.cancelTurn(sid);
      this.pendingTurns.get(sid)?.();
      this.pendingTurns.delete(sid);
    }
    g.auditOverridden = true;
    log.info('race', 'audit overridden by user', { raceId, from: outcome ?? 'running' });
    this.finish(g, 'overridden');
  }

  /**
   * 重启后继续被打断的赛马：重跑当前阶段（复用已有角色会话，
   * ensureRuntime 会自动复活引擎进程）。judging 纯等待态无需重跑，
   * 仅重发事件让 UI 对齐。由用户手动触发，不自动（防重启风暴）。
   */
  resume(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || g.stage === 'done') return;
    // 先摘打断标记并持久化 —— 即使下面因链还活着而不重跑，也必须消掉
    // 「继续赛马」横幅，否则快照刷新会让横幅复活、可无限点击。
    const hadBanner = !!g.interrupted || !!g.error;
    g.interrupted = false;
    // 选手阶段链还活着（回合在跑）时重入会对同一会话双发 prompt ——
    // 此时无需恢复，只消横幅（防误点/重启横幅残留的重复触发）。
    // 错误横幅一并消：链活着说明阶段并未失败，残留 error 只会诱导再点一次。
    if ((g.stage === 'planning' || g.stage === 'rebuttal') && this.chainActive.has(g.id)) {
      if (hadBanner) {
        g.error = undefined;
        this.touch(g);
      }
      return;
    }
    // 恢复链在途守卫（**所有阶段**，不只 planning/rebuttal）：双端各有入口
    // （对话页横条 / 赛马页横幅），同一窗口期各点一次会让第二条链撞上
    // RaceManager.prompt 的 busy-guard 同步抛出 → safe() 通用分支把
    // `interrupted`/`error` 写回 —— 第一条链明明在正常跑，界面却被标成
    // 「已打断」并弹错误横幅。这里早退即根除（横幅已在上方消掉，无需补动作）。
    if (this.resuming.has(raceId)) return;
    this.resuming.add(raceId);
    // 计时表是内存态：重启后没有在飞回合，停机时段天然不计（口径 = 只算 AI
    // 在跑）。恢复动作本身也不计时 —— 真正起表的是随后开窗的角色回合。
    g.stageAt = undefined;
    this.touch(g);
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
    await this.host.beforeRacePrompts?.(g);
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
    return withGuard(planPrompt(taskWithSeed(g.prompt, g.contextSeed)), this.needsGuard(role, cfg));
  }

  /** ✂ 剔除选手（标记式，不删数据）：仅三人及以上在场且裁判选
   *  策略前允许，剩余必须 ≥2。被剔者运行中回合就地取消（其失败由
   *  runRacerTurn 的剔除静默分支吞掉）；链已死且剩余产物齐时代为推进。 */
  eliminateRacer(raceId: string, role: RaceRole): void {
    const g = this.groups.get(raceId);
    if (!g) return;
    const window =
      g.stage === 'planning' || g.stage === 'rebuttal' || (g.stage === 'judging' && !g.adopt);
    if (!window) return;
    if (!(RACER_ROLES as readonly string[]).includes(role)) return;
    const racer = role as RacerRole;
    if (!g.roles[racer] || g.eliminated?.includes(racer)) return;
    if (this.racersOf(g).length <= 2) return; // 铁规：剩余 ≥2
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
      // 引擎会话里，模型侧瞬时错（agy 的 agent error 高发）接着断点干即可。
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
          preJudgePrompt(taskWithSeed(g.prompt, g.contextSeed), racers, (g.eliminated ?? []).map((r) => this.racerLetter(r))),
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
    if (!g || g.stage !== 'judging' || !g.preJudgeRecommendation || g.adopt) return;
    log.info('race', 'accept pre-judge recommendation', { raceId, strategy: g.preJudgeRecommendation.strategy });
    this.adoptStrategy(raceId, g.preJudgeRecommendation.strategy);
  }

  /** 用户在 UI 上点"忽略 AI 初审建议"：清除推荐，回到纯人工 4 选 1。 */
  dismissPreJudge(raceId: string): void {
    const g = this.groups.get(raceId);
    if (!g || g.stage !== 'judging' || g.adopt) return;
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
    this.setStage(g, 'building');
    const builderId = await this.ensureRole(g, 'builder');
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
    await this.runAuditing(g);
  }

  /** 跑一轮审计。`auditAttempt` 是本轮审计的尝试序号（含首次）：审计员未产出
   *  可执行裁决时**整体重审**（复用同一审计会话）而不是拿空条目去修复。
   *
   *  取舍：重审保留该会话已有的核查上下文（它可能已读完 diff、只差收尾），
   *  比重开白纸会话省一整轮「重新读代码」的成本；代价是上下文更满，二次收笔
   *  概率略高 —— 故上限只给 2 次，之后交人工并明示「可更换审计角色」。 */
  private async runAuditing(g: RaceGroup, auditAttempt = 1): Promise<void> {
    this.setStage(g, 'auditing');
    const builderId = g.sessions.builder!;
    let digest = await this.host.changesDigest(builderId);
    if (!digest.trim()) {
      // 执行者用 shell 写文件没有 fileChange 事件，归属靠回合末影子快照扫描
      // （有耗时），空摘要直接审计必误判 FAIL（2026-08-08 fork 赛马事故）。
      // 宽限一拍再取一次 —— 真是「无改动」的方案也只多花 5s，审计语义不变。
      log.info('race', 'empty changes digest before audit; rechecking after a settle window', { raceId: g.id });
      await new Promise((r) => setTimeout(r, 5000));
      digest = await this.host.changesDigest(builderId);
    }
    const auditorId = await this.ensureRole(g, 'auditor');
    const cfg = g.roles.auditor;
    const out = await this.runTurnWithRetry(
      g,
      auditorId,
      withGuard(auditPrompt(g.finalPlan ?? '', digest), this.needsGuard('auditor', cfg)),
      cfg,
      continuePrompt(),
    );
    const verdict = parseAuditVerdict(out);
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
    g.repairRound += 1;
    const entry: RaceRepairRound = { round: g.repairRound, trigger, startedAt: Date.now() };
    g.repairHistory = [...(g.repairHistory ?? []), entry];
    // setStage 内部会 touch 持久化（含刚落的台账）并广播 race.stage。
    this.setStage(g, 'repairing');
    this.host.emit(g.id, { type: 'race.repair', repairHistory: g.repairHistory });
    const decision = await this.runRepairTurn(g, entry);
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
    g.outcome = outcome;
    g.delivered = outcome === 'delivered' || outcome === 'overridden';
    this.setStage(g, 'done');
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
   *  retryText 非空时重试改发它而不是原指令 —— 断点续跑（agy 高频的
   *  "Agent execution terminated" 模型侧瞬时错是主要受众）：会话上下文
   *  还在引擎侧，发「继续」让模型接着断点干，比重发整段指令从头再跑省
   *  token 且不丢已完成的半段产物。续跑便宜且幂等 → 给 2 次续跑机会
   *  （共 3 次尝试，递增退避）；无 retryText 保持旧行为（重发原文 1 次）。
   *  attachments（任务图片等）只随 attempt 1 的完整指令首发 —— 续跑/重试
   *  回合的会话里已有原图，重复夹带只会白烧 token。 */
  private async runTurnWithRetry(g: RaceGroup, sessionId: string, text: string, cfg: RaceRoleConfig, retryText?: string, attachments?: string[], echoMessageId?: string): Promise<string> {
    const maxAttempts = retryText ? 3 : 2;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.runTurn(g, sessionId, attempt === 1 ? text : (retryText ?? text), cfg, attempt === 1 ? attachments : undefined, attempt === 1 ? echoMessageId : undefined);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 用户主动中止/打断/被主动唤醒（剔除或重跑规划）不自动重试。
        if (msg.includes('cancelled') || msg.includes('interrupted') || msg.includes('superseded')) throw err;
        // 自动化输入安全门拦截（等待审批/仍在运行）不是瞬时故障：
        // 重试只会再次被拦，直接上报，由用户处理审批后手动重跑阶段。
        if (msg.includes(AUTOMATED_PROMPT_BLOCKED)) throw err;
        // 额度耗尽不盲目重试：重发必撞同一没额度账号（2026-08 实测 1.5s 内
        // 重发即再失败）。把复活交给渲染层切号后的 retryRacer 精确补跑。
        if (this.quotaErr(err)) throw err;
        if (attempt >= maxAttempts) throw err;
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  /** 从 runTurn 的拒绝错误里识别额度终态（message 内嵌 quotaExhausted 哨兵）。 */
  private quotaErr(err: unknown): boolean {
    return err instanceof Error && err.message.includes(QUOTA_FLAG);
  }

  /** Prompt a session and resolve with its transcript once the turn ends.
   *  等待登记到 pendingTurns：剔除僵死选手时可主动唤醒（reject），
   *  否则阶段链会永远挂在一个不再产生任何事件的会话上。 */
  private runTurn(g: RaceGroup, sessionId: string, text: string, cfg: RaceRoleConfig, attachments?: string[], echoMessageId?: string): Promise<string> {
    // 归属阶段在此快照：本回合的 token/费用记进**起跑时**所属的阶段，而不是
    // 结算时刻的 `g.stage`（见 recordUsage 注释）。`openTurnWindow` 内部按同一
    // 时刻取值，两处口径一致。
    const ownerStage = this.isWorkStage(g.stage) ? g.stage : undefined;
    // 计时窗：回合真正发出前后开，任何收尾路径（正常/异常/打断/派发失败）
    // 都必须关窗 —— 漏关会让赛马永远显示「AI 在跑」且用时虚增。
    const closeWindow = this.openTurnWindow(g);
    return new Promise<string>((resolve, reject) => {
      const off = this.host.onTurnEnded(sessionId, (stopReason, usage, quotaExhausted, costUsd) => {
        this.pendingTurns.delete(sessionId);
        off();
        closeWindow();
        // 成败失败都记账 —— 异常收束的回合 token 也真实烧掉了。
        this.recordUsage(g, cfg.engine, usage, costUsd, ownerStage);
        // 出错/被中止的回合不算产出 —— 阻断阶段推进，交给用户重试。
        if (stopReason === 'error' || stopReason === 'cancelled' || stopReason === 'interrupted') {
          reject(new Error(
            L(
              `角色回合异常结束（${stopReason}），可重试当前阶段（可先调整选手配置）`,
              `Role turn ended abnormally (${stopReason}) — retry the current stage (optionally adjust the racer config first)`,
            ) + (quotaExhausted ? QUOTA_FLAG : ''),
          ));
          return;
        }
        resolve(this.host.transcript(sessionId));
      });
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
        this.host.prompt(sessionId, text, cfg.effort, attachments, echoMessageId).catch((err) => {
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

  /** kimi/agy/dsh 的只读角色需要提示词护栏（kimi/agy 没有只读沙箱；dsh minimal
   *  虽只剩受沙箱约束的持久 shell，但赛马泳道没有审批操作区、以 auto 自动批准
   *  跑，靠 READONLY_GUARD 兑底）。注意 dsh 的只读角色自 2026-09-30 起**已放开可选**
   *  （不再有 UI 层 Builder-only 前置闸），护栏是它们唯一的只读约束来源。 */
  /** 判据单一真源即 `readOnlyMode`：不进 plan 的引擎（kimi/agy/dsh/omp）
   *  必须挂提示词护栏 —— 漏一处 = 只读角色既不进 plan 也不挂护栏（无任何只读约束）。 */
  private needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean {
    return role !== 'builder' && readOnlyMode(cfg.engine).planMode === false;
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
    // 跨阶段时旧阶段的在飞窗口作废（本进程内不该有；防御阶段被外部推走时
    // 留下永不合拢的窗，让计时虚增）。**忙区间标记必须一并清** —— 只清
    // turnWindows 会让下一个窗误判成「非首窗」而不记起点、不起表。
    // 开新阶段时没有 AI 在跑 → stageAt 为空，计时由随后开窗的角色回合起表。
    this.turnWindows.delete(g.id);
    this.busySince.delete(g.id);
    g.stageAt = undefined;
    // 执行阶段的「方案已发给哪个会话」标记**随阶段切换作废**：它只在 building
    // 内部区分「首次实施 / 中断恢复」。不清的话，审计打回后再次进入 building
    // （或回炉重跑后再进）会被误判成「已开跑过」而只发「继续」，执行者手里
    // 没有方案、无从下手。
    if (stage !== 'building') g.buildingStartedFor = undefined;
    this.touch(g);
    this.host.emit(g.id, { type: 'race.stage', stage, stageAt: g.stageAt });
  }

  // ------------------------------------------------------ stats bookkeeping

  private isWorkStage(stage: RaceStage): stage is RaceWorkStage {
    return stage !== 'config' && stage !== 'done';
  }

  /** 开一个角色回合运行窗（回合真正发出前调用）。返回关窗句柄。
   *
   *  **计时口径**：赛马用时只算 AI 在跑的时间。等用户选策略/写批注/审核、
   *  阶段间隙、故障待处理（执行者拒绝全部意见、审计未交卷、重试耗尽）
   *  期间没有在飞回合 → 计时停表。
   *
   *  **并集语义**：同阶段多选手并发跑时，重叠的墙钟只算一次（否则双人赛马
   *  的用时会被算成两倍）。做法是「忙区间」而非逐窗累加：第一个窗开启时
   *  记下忙区间起点，最后一个窗关闭时才把整段区间结转进 stats。 */
  private openTurnWindow(g: RaceGroup): () => void {
    const stage = g.stage;
    if (!this.isWorkStage(stage)) return () => undefined;
    const id = ++this.windowSeq;
    let windows = this.turnWindows.get(g.id);
    if (!windows) {
      windows = new Map();
      this.turnWindows.set(g.id, windows);
    }
    const startedAt = Date.now();
    windows.set(id, { startedAt, stage });
    // 首窗开启 = 本阶段从「无 AI 在跑」进入「AI 在跑」：记忙区间起点、置
    // stageAt 起表并广播（态势条/审计卡的走针据此起停）。并发的后续窗
    // 不重复记起点，只在同一忙区间里挂靠。
    if (windows.size === 1) {
      this.busySince.set(g.id, { at: startedAt, stage });
      g.stageAt = startedAt;
      this.touch(g);
      this.host.emit(g.id, { type: 'race.timer', stageAt: g.stageAt });
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const cur = this.turnWindows.get(g.id);
      const win = cur?.get(id);
      if (!cur || !win) return;
      cur.delete(id);
      // 还有别的窗在飞 → 忙区间继续，增量等最后一个窗关闭时统一结转。
      if (cur.size > 0) return;
      this.turnWindows.delete(g.id);
      // 忙区间起点在首窗开启时已记（并发窗共用），增量按整段区间结算一次。
      const busy = this.busySince.get(g.id);
      this.busySince.delete(g.id);
      const from = busy?.at ?? win.startedAt;
      // 增量只落进该忙区间所属阶段的桶（跨阶段兜底：阶段被推走时按窗自己的
      // 阶段记账，不污染新阶段）。非工作阶段不开窗，无需在此再判。
      this.bumpStats(g, busy?.stage ?? win.stage, { durationMs: Math.max(0, Date.now() - from) });
      // 最后一个窗关闭 = 本阶段回到「无 AI 在跑」：停表（stageAt 清空）。
      g.stageAt = undefined;
      this.touch(g);
      this.host.emit(g.id, { type: 'race.timer', stageAt: undefined });
    };
  }

  /** 结算某赛马全部在飞窗口（赛马收官/中止/阶段链整体退场时调用）——
   *  防止残留窗让「无 AI 在跑」被误判成在跑（stageAt 不落空）。
   *  并发窗同样只按整段忙区间结算一次（起点取首窗开启时刻）。 */
  private closeTurnWindows(g: RaceGroup): void {
    const windows = this.turnWindows.get(g.id);
    const busy = this.busySince.get(g.id);
    if (!windows && !busy) return;
    this.turnWindows.delete(g.id);
    this.busySince.delete(g.id);
    const all = windows ? [...windows.values()] : [];
    const from = busy?.at ?? all.reduce((min, w) => Math.min(min, w.startedAt), Number.POSITIVE_INFINITY);
    const ms = Number.isFinite(from) ? Math.max(0, Date.now() - from) : 0;
    // 阶段归属：优先忙区间自己的阶段（正常路径：收尾发生在原阶段内）；
    // 缺省退回当前阶段，避免把增量丢进非工作阶段。
    const stage = busy?.stage ?? (this.isWorkStage(g.stage) ? g.stage : all[0]?.stage);
    if (ms > 0 && stage) this.bumpStats(g, stage, { durationMs: ms });
    g.stageAt = undefined;
  }

  /** 结转当前阶段的 AI 用时增量进 stats（阶段切换/收尾时调用）。
   *  窗口的增量在关窗时已逐笔落账，这里负责：①把还在飞的窗就地结算（收尾
   *  路径上不该有，防御性兜底）；②确保「已无在飞回合」时 stageAt 落空 ——
   *  持久化残留值或异常路径漏清都会让界面一直走针。 */
  private settleStageTimer(g: RaceGroup): void {
    this.closeTurnWindows(g);
    if (!this.turnWindows.has(g.id) && g.stageAt !== undefined) g.stageAt = undefined;
  }

  /** 角色回合 token/费用记账。字符数估算（approx，kimi ACP 降级）不参与统计，
   *  与主进程用量统计同口径；kimi KAP 通道的真实 usage 照常计入。costUsd
   *  由 host 按费率表估算（undefined = 未匹配费率，不计）。
   *
   *  `stage` = **该回合起跑时所属的阶段**（`runTurn` 派发时快照后传入），不是
   *  结算时刻的 `g.stage`。**可达路径（实测 B1）**：preJudge 回合在 `judging`
   *  里飞着，用户点「重跑规划」—— `restartPlanning` 只唤醒选手
   *  （`pendingTurns` 里没有 preJudge），紧接着 `setStage(g, 'planning')`；
   *  该回合随后交卷时 `g.stage` 已是 `planning`，按结算时刻判定会把这一百万级
   *  token 记到 `planning` 头上，而它实际是裁判的预热消耗。起跑快照后记进
   *  `judging`。（`cancel()` / `overrideAudit()` 会**先唤醒**在途等待，回调里
   *  直接 `off()` 而不记账 —— 那条路的用量死在唤醒路径上，任何归属规则都到不了。）
   *
   *  **本修复的边界（勿扩大解读）**：它只对「回调仍在册」的回合生效。若
   *  `turn.ended` 到达时该会话已无监听者（上一回合被 stale replay 帧提前交卷、
   *  `off()` 已摘除订阅，而真回合的 result 几十分钟后才回来），用量在进入本函数
   *  **之前**就没了 —— race 3781f3cf 的 turn 9 正是这一类：2026-09-29
   *  21:13:14 → 22:16:50（`durationMs` 3,815,941 / 5770 万上行 / `stopReason:
   *  background`），同会话 turn 8 的 22ms 空帧在 21:13:13 提前交卷并推进
   *  `building → auditing`（21:13:15），审计打回 `repairing` 后链失败
   *  （21:19:22 `stage chain failed`），执行者直到 22:20:33 才被再次派发 ——
   *  turn 9 的 result 落在 22:16:50 这段**无监听者的空窗**里。统计侧证据：
   *  `building` = 0 / 0 / ¥0，`repairing` = 60,465,225 恰等于 turn 10 + turn 13
   *  （9,433,180 + 51,032,045），turn 9 一笔不在。根治那条要靠「stale replay 帧
   *  不得提前交卷」（RaceManager `isNoOpTurnEnd` + `SETTLE_VERIFY_MS`），不是本函数。
   *
   *  传 `undefined` 表示本回合起跑时就不在工作阶段（`isWorkStage` 为假），此时
   *  回落按**结算时刻**的 `g.stage` 记账 —— 这是刻意保留的兼容分支：宁可把这笔
   *  用量记在当下这个工作阶段头上，也不让它无声消失（`runTurn` 是唯一调用点，
   *  恒传 `ownerStage`，故该分支只在「起跑于非工作阶段」时生效）。 */
  private recordUsage(
    g: RaceGroup,
    engine: EngineId,
    usage?: UsageInfo,
    costUsd?: number,
    stage?: RaceWorkStage,
  ): void {
    if (!usage || usage.approx) return;
    const target = stage ?? (this.isWorkStage(g.stage) ? g.stage : undefined);
    if (!target) return;
    const inputTokens = usage.inputTokens ?? 0;
    const outputTokens = usage.outputTokens ?? 0;
    const cachedTokens = Math.min(usage.cachedInputTokens ?? 0, inputTokens);
    if (!inputTokens && !outputTokens) return;
    this.bumpStats(g, target, { inputTokens, outputTokens, cachedTokens, costUsd });
  }

  /** 往某阶段的累计桶加增量，随后持久化并推 race.stats。 */
  private bumpStats(
    g: RaceGroup,
    stage: RaceWorkStage,
    delta: { durationMs?: number; inputTokens?: number; outputTokens?: number; cachedTokens?: number; costUsd?: number },
  ): void {
    const prev = g.stats?.[stage] ?? { durationMs: 0, inputTokens: 0, outputTokens: 0 };
    g.stats = {
      ...g.stats,
      [stage]: {
        durationMs: prev.durationMs + (delta.durationMs ?? 0),
        inputTokens: prev.inputTokens + (delta.inputTokens ?? 0),
        outputTokens: prev.outputTokens + (delta.outputTokens ?? 0),
        cachedTokens: (prev.cachedTokens ?? 0) + (delta.cachedTokens ?? 0),
        costUsd: (prev.costUsd ?? 0) + (delta.costUsd ?? 0),
      },
    };
    this.touch(g);
    this.host.emit(g.id, { type: 'race.stats', stats: g.stats });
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
      // 被主动打断（撤回决策/重跑规划/剔除唤醒）不是错误，不弹横幅。
      if (message.includes('superseded')) return;
      // 执行者拒绝全部审计意见 → 按"待人工介入"记录，而不是普通阶段失败。
      if (message.includes(REJECT_ALL_FLAG)) {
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
      if (message.includes(AUDIT_STALL_FLAG)) {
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
      if (g) {
        g.interrupted = true;
        // 自动发送门拦截：落库/上屏前剥掉哨兵与内部会话 UUID（它们是程序协议，
        // 出现在横幅里像故障；判定仍用上面的原始 message）。
        g.error = message.includes(AUTOMATED_PROMPT_BLOCKED)
          ? automatedPromptBlockedDisplayText(message)
          : message;
        this.touch(g);
      }
      this.host.emit(raceId, {
        type: 'race.error',
        message: message.includes(AUTOMATED_PROMPT_BLOCKED) ? automatedPromptBlockedDisplayText(message) : message,
      });
    }
  }
}
