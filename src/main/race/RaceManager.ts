/**
 * RaceManager — composition root for the race feature. It owns the
 * RaceOrchestrator and implements `RaceSessionHost` by delegating to
 * SessionManager (role sessions) and the renderer bridge (race events),
 * plus persisting race groups to disk.
 *
 * This is the ONLY place that couples the (pure) orchestrator to the
 * concrete session layer and Electron IPC, keeping both sides testable.
 */

import { app } from 'electron';
import type { WebContents } from 'electron';
import { basename, join } from 'node:path';

import { IPC } from '@shared/ipc';
import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import type { EngineEvent, EngineId, UsageInfo } from '@shared/types';
import type { RaceAdoptStrategy, RaceCreateRequest, RaceEvent, RaceEventEnvelope, RaceGroup, RaceRole, RaceRoleConfig } from '@shared/race';
import { raceCommandAllowed, type RaceCommand } from '@shared/raceMachine';
import { RaceNotDeliveredError } from './raceChainError';
import { raceImageLimitForEngines } from '@shared/mobileImagePolicy';
import { SessionManager } from '../engine/SessionManager';
import type { SettingsStore } from '../config/settings';
import { automatedPromptBlockedError } from '../engine/automatedPromptGuard';
import { L } from '../i18n';
import { log } from '../log/logger';
import { estimateRowCostUsd, findPricingWithGatewayFallback, pricingTable } from '../usage/pricing';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';
import { RaceRepository } from './RaceRepository';
import { inlineOmpLocalArtifacts } from './engineArtifacts';
import { buildRaceContextSnapshot, isPlanningRole, parseRaceContextRecipe, rebindRaceContextSnapshot, sliceInheritedHistory } from '@shared/raceContext';
import { RaceHistoryStore } from './raceHistoryStore';
import { randomUUID } from 'node:crypto';

/** omp 家族（本地工件内联桥）的**工件目录键**（= `engineArtifacts` 匹配的引擎会话 id）：
 *   · `omp`（ACP）：engineSessionId 就是引擎会话 id，直接用；
 *   · `omp`：engineSessionId 是**会话文件绝对路径**（适配器的主锚，见
 *     `OmpAdapter.postSpawnHandshake`），而工件目录名是 `<stamp>_<id>` ——
 *     两者取「尾部 UUID 段」即得同一 id（文件名 `<stamp>_<uuid>.jsonl`，
 *     stamp 自身不含下划线/字母表外字符）。
 *  取不到 UUID 形状 = 不解，返回 undefined（`inlineOmpLocalArtifacts` 原样返回，
 *  由 finalPlanProblems 的虚拟引用门槛兜底）——不猜键、不误配到别的会话目录。 */
function ompLocalSessionRef(engine: EngineId | undefined, engineSessionId: string | undefined): string | undefined {
  if (!engineSessionId) return undefined;
  // 旧 races.json 仍可能存着已移除的 ACP 引擎名 —— 按历史键直用会话 id。
  if ((engine as string) === 'omp') return engineSessionId;
  if (engine !== 'omp') return undefined;
  const base = basename(engineSessionId).replace(/\.jsonl$/i, '');
  const hit = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(base);
  return hit?.[1];
}

/** 角色回合后台挂起等待 drain 的绝对上限：挂起正常由「无挂起回合收尾」
 *  （接续回合）或 KAP 30s 超时广播解除；两者都不到来（引擎账本假阳性、
 *  后台任务僵死）时按此上限强制交卷。取值对齐角色回合本身的常见时长
 *  （10~15min），给足合法长后台任务的宽限，又保证赛马不挂死。 */
const BG_DRAIN_MAX_WAIT_MS = 15 * 60_000;

/** 「空转终态」的加长静默窗：识别出重放帧（见 {@link isNoOpTurnEnd}）后不立即
 *  交卷，改等这么久 —— 真回合通常在这段时间内自起（发 turn.started），到时
 *  上面的 `turn.started` 分支会撤回定时器；真·空回合只是多等这点时间
 *  （本就该等用户处理），代价可接受。
 *
 *  取值 45s：覆盖实测最坏重放间隔（34s），又不至于让真·空回合久等。
 *  **兜底性质**：即便真回合起得比窗口还晚，它随后的 turn.ended 也会重新起算
 *  一轮 settle，不会漏交卷。 */
const SETTLE_VERIFY_MS = 45_000;

/** 「会话忙」时交卷轮询的绝对上限：`awaiting`（提问卡/权限卡/计划审批）下适配器
 *  暂停看门狗、永不发 turn.ended，若无限等下去角色回合会永久悬挂（编排器无回合
 *  超时）。到该上限即按现有 transcript 交卷 —— 与 {@link BG_DRAIN_MAX_WAIT_MS}
 *  同一取舍：宁可交出半截让用户看到并介入，也不让赛马静默挂死。
 *  取值 15min，与 BG_DRAIN 对齐（都覆盖「合法的长人工等待」量级）。 */
const SETTLE_BUSY_MAX_WAIT_MS = 15 * 60_000;
/** 终态赛马的可重放快照保留期；角色消息库与赛事回看不受影响。 */
const RACE_SNAPSHOT_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
/** 进程内冻结快照 LRU：重试需要最近场次，但不允许长期累积完整工具输出。 */
const RACE_SNAPSHOT_CACHE_MAX = 8;

/** 「空转终态」判据：引擎报出的回合终态**没有任何产出** —— 即 `--resume` 重放帧。
 *
 *  实测签名（2026-09-29，a5cec14d 会话 4 次 `--resume` 全部命中）：进程被杀后
 *  下次 spawn 走 `--resume`，CLI 会把「上一次被打断的那一轮」的 result 重放
 *  一遍 —— 它 `durationMs` 仅 22~31ms、usage 全零、且该回合**一帧
 *  assistant/thinking/tool 都没有**（消息库里该 turnId 只有 user + turn_end
 *  两行）。之后（机器繁忙时可达 30s+）才真正开始本轮工作。
 *
 *  误判这帧的后果（本函数存在的理由）：2s 静默窗在重放帧后照常到点 → 编排器
 *  以为「执行者交卷了」→ 推进审计 → 审计拿到空改动摘要判 FAIL → 进修复回环时
 *  执行者的**真回合正在跑** → 自动发送门拒绝 → 整场赛马卡在 repairing
 *  （即 2026-09-29 那条 AUTOMATED_PROMPT_BLOCKED）。
 *
 *  **三条判据必须同时成立**（缺一会误伤，见下）：
 *    1. usage 全零；
 *    2. `durationMs` **存在**；
 *    3. `durationMs` 极小（< 1s）。
 *
 *  为什么必须要求 durationMs 存在：omp 的 `closeBackgroundTurn` 发的 turn.ended
 *  **既无 usage 也无 durationMs**（`OmpAdapter.ts` 实测），而那条路径是「异步
 *  子代理结果接续」这一**正常**信号（会经 unmarkBgDrain 释放挂起）。若把「缺席」
 *  也当「极小」，omp 每次 drain 释放都要白等一个 SETTLE_VERIFY_MS
 *  （2026-09-29 审核 A6/B6 指出）。而重放帧实测**恒带** durationMs（22~31ms），
 *  所以要求它存在不会漏判。 */
export function isNoOpTurnEnd(usage: UsageInfo | undefined, durationMs: number | undefined): boolean {
  if (durationMs === undefined) return false;
  const tokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cachedInputTokens ?? 0);
  return tokens === 0 && durationMs < 1_000;
}

function assertRaceImageLimit(count: number, roles: RaceGroup['roles']): void {
  const limit = raceImageLimitForEngines([roles.racerA?.engine, roles.racerB?.engine, roles.racerC?.engine]);
  if (count > limit) throw new Error(L(`图片数量超过本场比赛上限（最多 ${limit} 张，含宿主继承图片）。`, `Too many images for this race (max ${limit}, including inherited images).`));
}

export class RaceManager implements RaceSessionHost {
  private target: WebContents | undefined;
  /** 远程手机端事件出口（index.ts 装配；缺省仅桌面渲染层收事件）。 */
  private remoteEmitter: ((raceId: string, event: RaceEvent) => void) | undefined;
  private readonly orchestrator: RaceOrchestrator;
  /** 已做过开局账号预检的赛马（每场仅一次，内存态）。 */
  /** 后台挂起的角色会话：turn.ended 时 backgroundPending=true（引擎后台任务
   *  存活或待接续）即会话未「消停」——该角色回合暂缓结算、不推进阶段，
   *  等无挂起回合收尾（典型为后台结果接续回合的 stopReason='background'
   *  结束）视为真正收尾。随订阅注销/赛马收官/会话删除清理。
   *  每个挂起带一张绝对超时定时器：引擎账本假阳性/后台任务僵死时 drain
   *  永远不会来，超时就按现有 transcript 交卷，杜绝赛马永久挂死
   *  （2026-09-11 codex 初审 wait_agent 回合内消费完子代理结果、接续回合
   *  不到来导致的死锁事故）。 */
  private readonly awaitingBgDrain = new Map<string, NodeJS.Timeout>();

  private readonly historyStore = new RaceHistoryStore(join(app.getPath('userData'), 'raceContext'));
  /** 冻结快照进程内缓存：不可变内容无需每个角色都同步 readFileSync + JSON.parse。 */
  private readonly historyCache = new Map<string, import('@shared/raceContext').RaceContextSnapshot>();

  /** races.json 唯一读写入口（版本化信封 + 载入期对账；见 RaceRepository）。 */
  private readonly repo = new RaceRepository(
    () => join(app.getPath('userData'), 'races.json'),
    (role) => this.defaultEngineFor(role),
  );

  constructor(private readonly sessions: SessionManager, private readonly settings: SettingsStore) {
    const { groups: persisted, needsWrite, authoritative } = this.repo.load(new Set(this.sessions.list().map((s) => s.id)));
    // 只有成功解析 races.json 才允许清理；文件缺失/损坏都不是「全部已删除」的授权。
    if (authoritative) {
      const now = Date.now();
      const retained = new Set(persisted.filter((g) => g.stage !== 'done' || now - g.updatedAt <= RACE_SNAPSHOT_RETAIN_MS).map((g) => g.id));
      for (const raceId of this.historyStore.retain(retained)) {
        this.historyCache.delete(raceId);
      }
    }
    this.orchestrator = new RaceOrchestrator(this, persisted);
    this.backfillBuilderLinks(persisted);
    // 历史赛马角色会话的宿主家族挂接补齐（2026-09-25 前的数据没有 parentId，
    // 角色会话活动顶不起宿主行的「最近更新」排序）。幂等：只补尚无挂接者。
    this.sessions.linkRaceRoleFamilies((raceId) => this.orchestrator.get(raceId)?.parentSessionId);
    // 赛马权威终局态查询注入（加载期收敛据此对齐落库的赛马结果卡：人工放行后
    // 把「未交付」翻成「已交付（人工放行）」）。闭包只捕获 this、orchestrator
    // 已赋值，无循环依赖；惰性求值，不引入启动期读盘。
    this.sessions.setRaceLookup((raceId) => this.orchestrator.get(raceId));
    // 载入期归一（引擎归一 / 旧形态升级）一次性落盘，避免每次启动重复迁移；
    // 与 sessions.json / cron-tasks.json 的「幂等迁移 + 立即落盘」同纪律。
    if (needsWrite) this.persist(persisted);
  }

  /** Renderer webContents that receives race events. */
  attach(target: WebContents): void {
    this.target = target;
  }

  /** 装配远程推送出口：每个 race event 同时广播到手机端。 */
  setRemoteEmitter(emitter: (raceId: string, event: RaceEvent) => void): void {
    this.remoteEmitter = emitter;
  }

  // ---------------------------------------------------- public API (IPC)

  private cacheSnapshot(snapshot: import('@shared/raceContext').RaceContextSnapshot): void {
    this.historyCache.delete(snapshot.raceId);
    if (this.historyCache.size >= RACE_SNAPSHOT_CACHE_MAX) {
      const oldest = this.historyCache.keys().next().value;
      if (oldest) this.historyCache.delete(oldest);
    }
    this.historyCache.set(snapshot.raceId, snapshot);
  }

  create(req: RaceCreateRequest): RaceGroup {
    const id = randomUUID();
    const recipe = req.contextRecipe ? parseRaceContextRecipe(req.contextRecipe) : undefined;
    if (req.contextRecipe && !recipe) throw new Error(L('上下文选择格式无效。', 'Invalid race context recipe.'));
    const hasSnapshotRole = Object.entries(req.roles).some(([role, cfg]) => !!cfg && isPlanningRole(role as RaceRole));
    const snapshotWanted = recipe?.mode === 'conversation' && recipe.includedIds.length > 0 && hasSnapshotRole;
    let snapshot: ReturnType<typeof buildRaceContextSnapshot> = null;
    if (snapshotWanted) {
      if (!req.parentSessionId) throw new Error(L('缺少宿主会话，无法构建历史快照。', 'Host session is required to build the race context snapshot.'));
      // 勾选 id 来自原始消息库；有效历史只负责内容。压缩后的合成 id 不得参与存在性校验。
      const rawMessages = this.sessions.getMessages(req.parentSessionId);
      const selected = new Set(recipe.includedIds);
      const inheritedCount = rawMessages.filter((m) => m.kind === 'user' && selected.has(m.id)).reduce((n, m) => n + (m.kind === 'user' ? (m.attachments?.length ?? 0) : 0), 0);
      assertRaceImageLimit(inheritedCount + (req.attachments?.length ?? 0), req.roles);
      const available = new Set(rawMessages.filter((m) => m.kind === 'user').map((m) => m.id));
      const missing = recipe.includedIds.filter((id) => !available.has(id));
      // 非空选择失效与「用户主动全不选」是两种语义：前者必须显式失败，不能静默无上下文。
      if (missing.length) throw new Error(L('部分所选历史已变化，请重新打开赛马面板选择。', 'Some selected history changed; reopen the race panel and select again.'));
      // 逐轮选择优先于压缩：被折叠的选中轮次按原文带入，不能用全量摘要替代
      // 用户未选内容，也不能吞掉该轮的编辑文本与图片。文本通道随后仍按窗口预算裁剪。
      snapshot = buildRaceContextSnapshot(rawMessages, recipe, id);
      if (!snapshot) throw new Error(L('所选历史无法构建快照，请重新选择。', 'Selected history cannot form a snapshot; select again.'));
    }
    if (snapshot) {
      this.historyStore.save(snapshot);
      this.cacheSnapshot(snapshot);
    }
    let attachments = req.attachments;
    if (recipe?.mode === 'user-only' && recipe.includedIds.length > 0 && req.parentSessionId) {
      const selected = new Set(recipe.includedIds);
      const inherited = this.sessions.getMessages(req.parentSessionId)
        .filter((m) => m.kind === 'user' && selected.has(m.id))
        .flatMap((m) => m.kind === 'user' ? (m.attachments ?? []) : []);
      if (inherited.length) attachments = [...new Set([...(attachments ?? []), ...inherited])];
    }
    if (attachments?.length) assertRaceImageLimit(attachments.length, req.roles);
    return this.orchestrator.create({
      ...req,
      id,
      attachments: attachments?.length ? attachments : undefined,
      contextRecipe: recipe,
      // conversation 仅在快照真实生成时保留赛事级回看摘录；空选择/无效选择不得
      // 因旧 contextSeed 字段在场而退回 Prompt 注入。none 同样是显式不携带。
      contextSeed: recipe?.mode === 'none'
        ? undefined
        : recipe?.mode === 'conversation'
          ? (hasSnapshotRole ? (snapshot ? req.contextSeed : undefined) : req.contextSeed)
          : req.contextSeed,
      contextSnapshotId: snapshot?.raceId,
    });
  }

  list(): RaceGroup[] {
    return this.orchestrator.list();
  }

  get(raceId: string): RaceGroup | null {
    return this.orchestrator.get(raceId) ?? null;
  }

  /** 该角色会话是否正处于后台挂起等 drain 窗口（供测试/投影查询）。 */
  isAwaitingBgDrain(sessionId: string): boolean {
    return this.awaitingBgDrain.has(sessionId);
  }

  /** 用户选定采纳策略（+可选评语）→ 裁判产出最终方案。 */
  adopt(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'adopt' })) return;
    log.info('race', 'adopt strategy', { raceId, strategy, hasComment: !!comment });
    this.orchestrator.adoptStrategy(raceId, strategy, comment);
  }

  revise(raceId: string, annotation: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'revise' })) return;
    this.orchestrator.reviseJudge(raceId, annotation);
  }

  finalize(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'finalize' })) return;
    log.info('race', 'finalize plan → building', { raceId });
    this.orchestrator.finalize(raceId);
  }

  /** 重启后继续被打断的赛马（重跑当前阶段）。 */
  resume(raceId: string): void {
    log.info('race', 'resume requested', { raceId });
    this.orchestrator.resume(raceId);
  }

  /** 审计未通过时由用户人工放行：接受当前实现并交付。 */
  overrideAudit(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'overrideAudit' })) return;
    log.info('race', 'override audit requested', { raceId });
    this.orchestrator.overrideAudit(raceId);
  }

  /** 重试前调整角色配置（选手 A/B/C、裁判、执行者、审计）。 */
  updateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'updateRole', role })) return;
    this.orchestrator.updateRole(raceId, role, cfg);
  }

  /** 单选手重试：只补跑该选手当前阶段回合。 */
  retryRacer(raceId: string, role: RaceRole): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'retryRacer', role })) return;
    this.orchestrator.retryRacer(raceId, role);
  }

  /** 单角色停止：只中止该角色当前回合（不终止整场赛马）。返回是否真有在飞回合被停。 */
  stopRole(raceId: string, role: RaceRole): boolean {
    if (!this.rejectIfNotAllowed(raceId, { type: 'stopRole', role })) return false;
    return this.orchestrator.stopRole(raceId, role);
  }

  /** ④a 反悔：撤回采纳决策，回到选策略关口（约束在编排器）。 */
  revokeAdopt(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'revokeAdopt' })) return;
    log.info('race', 'adopt revoked', { raceId });
    this.orchestrator.revokeAdopt(raceId);
  }

  /** 让裁判按既定策略重新出方案（换裁判引擎后手动重跑）。 */
  rerunJudge(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'rerunJudge' })) return;
    this.orchestrator.rerunJudge(raceId);
  }

  /** 采纳 AI 初审的推荐策略（等同于用推荐策略调 adopt）。 */
  acceptPreJudge(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'acceptPreJudge' })) return;
    log.info('race', 'accept pre-judge requested', { raceId });
    this.orchestrator.acceptPreJudge(raceId);
  }

  /** 忽略 AI 初审推荐，回到纯人工 4 选 1。 */
  dismissPreJudge(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'dismissPreJudge' })) return;
    log.info('race', 'dismiss pre-judge requested', { raceId });
    this.orchestrator.dismissPreJudge(raceId);
  }

  /** Inject into the current builder/auditor turn; resolve only after actual steer acceptance. */
  sendSteering(raceId: string, sessionId: string, text: string, attachments: string[] = []): Promise<{ delivery: 'steered' }> {
    return this.orchestrator.sendSteering(raceId, sessionId, text, attachments);
  }

  /** ✂ 剔除选手（标记式；约束与竞态处理在编排器）。 */
  eliminateRacer(raceId: string, role: RaceRole): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'eliminateRacer', role })) return;
    log.info('race', 'racer eliminated', { raceId, role });
    this.orchestrator.eliminateRacer(raceId, role);
  }

  /** 取消会话当前回合（剔除选手时就地叫停；区别于整场 cancel）。 */
  cancelTurn(sessionId: string): void {
    void this.sessions.cancel(sessionId);
  }

  /** 裁判选策略前回退：清空产物重跑双规划。 */
  restartPlanning(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'restartPlanning' })) return;
    this.orchestrator.restartPlanning(raceId);
  }

  cancel(raceId: string): void {
    log.info('race', 'race cancelled', { raceId });
    this.orchestrator.cancel(raceId);
  }

  // ------------------------------------------------ RaceSessionHost impl

  async spawn(spec: RaceSpawnSpec): Promise<string> {
    const group = this.orchestrator.get(spec.raceId);
    if (!group) throw new Error(L('赛马不存在，无法创建角色。', 'Race not found; cannot create role.'));
    const expectsSnapshot = isPlanningRole(spec.role) && group.contextSnapshotId === spec.raceId;
    const snapshot = expectsSnapshot ? (this.historyCache.get(spec.raceId) ?? this.historyStore.load(spec.raceId)) : undefined;
    if (expectsSnapshot && snapshot) this.cacheSnapshot(snapshot);
    // 快照是用户发令时冻结的契约：丢失/损坏时不得静默换成无上下文赛马。
    if (expectsSnapshot && !snapshot) {
      throw new Error(L('赛马历史快照不可用，已停止创建角色；请从宿主对话重新发令。', 'Race context snapshot is unavailable; role creation stopped. Start a new race from the host conversation.'));
    }
    const meta = await this.sessions.createRaceRole({
      engine: spec.engine,
      cwd: spec.cwd,
      modelId: spec.modelId,
      permissionMode: spec.permissionMode,
      planMode: spec.planMode,
      // 逐字段白名单：漏登记则 dsh 选手/执行者的模式静默丢失（跑成 dsh 侧默认）。
      agentPreset: spec.agentPreset,
      title: spec.title,
      raceId: spec.raceId,
      // 宿主对话挂接（赛马寄生于宿主对话）：角色会话落成宿主的后代，
      // 宿主行的「最近更新」排序由家族时间戳冒泡带动（@shared/sessionFamily）。
      parentSessionId: spec.parentSessionId,
    }, snapshot ? rebindRaceContextSnapshot(snapshot, spec.raceId) : undefined);
    return meta.id;
  }

  async prompt(sessionId: string, text: string, effort?: string, attachments?: string[], echoMessageId?: string): Promise<void> {
    // 安全门预检：角色会话停在审批/提问或仍在跑时，禁止再注入下一阶段
    // prompt —— 先回显后拒绝会把未送达指令留成气泡。
    const blocked = this.sessions.automatedPromptBlockingStatus(sessionId);
    if (blocked) throw automatedPromptBlockedError(blocked, sessionId);
    // 编排器直发的 prompt 在会话历史里回显为用户气泡（全文回显；超长由
    // 渲染层消息折叠统一收纳），否则重启后打开角色会话只见独白。
    const echo = text;
    // 同回合重试（中止/报错后重跑）：与上一条用户回显完全相同时，
    // 重复堆大段指令没有阅读价值 → 改发一行重试标记（历史只增不减，
    // 失败回合的诊断信息保留；指令仍完整发给引擎）。
    const meta = this.sessions.metaOf(sessionId);
    const lastUser = sliceInheritedHistory(this.sessions.getMessages(sessionId), meta?.forkSeedCount).reverse().find((m) => m.kind === 'user');
    const isRetry = lastUser?.text === echo;
    this.sessions.announceUser(
      sessionId,
      isRetry ? L('↻ 已按相同指令重试本回合（指令原文见上一条，不再重复展示）', '↻ Retried this turn with the same instruction (original above, not repeated)') : echo,
      // 重试标记不重复展示附件缩略图（上一条气泡里已有）。
      isRetry ? undefined : attachments,
      // 修复回环的轮次锚点只在首试（未走重试分支）时带上：重试改发的是
      // 上面那行标记，复用同一 id 会落成两条同 id 消息。
      isRetry ? undefined : echoMessageId,
    );
    const delivery = await this.sessions.prompt(sessionId, text, attachments, effort, undefined, 'auto');
    // 投递期被中止（用户点停止 / 回退重置引擎 / 会话被关）时引擎**必然没跑**：
    // 必须 reject —— `runTurn` 只靠 `onTurnEnded` 或 `prompt().catch` 收尾，
    // 旧实现静默 resolve 会让两条路都不触发，阶段链永久悬挂、计时窗不关
    //（「AI 在跑」假态 + 用时虚增），而 runTurn 内没有绝对超时兜底。
    // 判据用 `=== false` 正向否定：只在我们**确知**未送达时才改判。
    if (delivery?.delivered === false) {
      throw new RaceNotDeliveredError(
        L(
          '回合投递被中止（未送达引擎），可重试当前阶段',
          'Turn dispatch was aborted before reaching the engine — retry the current stage',
        ),
        delivery.reason,
      );
    }
  }

  /** Adapter boundary: SessionManager handles the user echo after an accepted steer. */
  steer(sessionId: string, text: string, attachments?: string[]): Promise<boolean> {
    return this.sessions.steer(sessionId, text, attachments);
  }

  transcript(sessionId: string): string {
    const text = this.sessions.transcript(sessionId);
    // omp 裁判/选手在 plan 模式下惯于把产物写进 local:// 引擎私有工件，
    // 正文只剩「见 local://…」式的摘要；下一环节是另一个引擎进程，读不到
    // 该引用 → 主进程代为定位工件并把全文内联回交接文本（兜底桥）。
    // omp 的会话目录布局（`<root>/<slug>/<stamp>_<id>/local/`）单一且稳定
    // → 复用同一解析（见 ompLocalSessionRef 的键形态说明）。
    const ref = this.sessions.engineRef(sessionId);
    const engineSessionRef = ompLocalSessionRef(ref?.engine, ref?.engineSessionId);
    if (!engineSessionRef || !text.includes('local://')) return text;
    const { text: inlined, resolved } = inlineOmpLocalArtifacts(text, engineSessionRef);
    if (resolved.length) {
      log.info('race', `${ref?.engine} local:// artifact inlined into race handoff`, { sessionId, count: resolved.length, names: resolved });
    }
    return inlined;
  }

  changesDigest(sessionId: string): Promise<string> {
    return this.sessions.changesDigest(sessionId);
  }

  /** 回合完成判定 —— codex 对大 prompt 会拆多个内部回合（探索回合
   *  正常收束后自发续跑出真正产物），故不能拿第一个 turn.ended 当
   *  交卷：收束后等一段静默期，期间引擎又开新回合就继续等；真安静
   *  了才交卷（此时 transcript 才是最终产物）。异常收束（error/
   *  cancelled/interrupted）不等静默，立即上报。后台挂起（turn.ended
   *  带 backgroundPending=true）的回合未「消停」：不算交卷、记
   *  awaitingBgDrain 等 drain，无挂起回合收尾（典型为后台结果接续
   *  回合）才按真正收尾结算。
   *  附带记账：逐内部回合累计 usage，交卷时一并上报（供赛马阶段
   *  统计）；含 approx 估算则整体标 approx，由编排器拒记（kimi 不计）。
   *  交卷时按费率表（findPricing + estimateRowCostUsd，与主进程用量统计
   *  同口径）估算 costUsd 一并上报；未匹配费率（如 relay 别名）不传，不计。 */
  onTurnEnded(sessionId: string, cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number) => void): () => void {
    let settle: NodeJS.Timeout | undefined;
    // codex 内部回合的间隔实测可达 3-4s（大任务拆回合、回合间要思考），2s
    // 静默窗会在执行者还在写文件时误判交卷 → 审计拿到空改动摘要误判 FAIL
    // （2026-08-08 fork 赛马事故）。codex 放宽到 8s，其余引擎维持 2s。
    const settleMs = this.sessions.engineRef(sessionId)?.engine === 'codex' ? 8000 : 2000;
    const acc: UsageInfo = { inputTokens: 0, outputTokens: 0 };
    // 最后一回合的上下文占用：费用估算的 contextTiers 分档入参（累计无意义，
    // 取最具代表性的末回合值）。
    let lastContextUsed: number | undefined;
    // 最后一回合引擎自报的实际模型：费用估算的**计费键首选**（与
    // `lastContextUsed` 同一「取末回合值」取舍）。会话 `meta.modelId` 只是
    // 用户选择值（claude 是别名槽位 `sonnet`），拿它查费率表命中不了。
    let lastResolvedModel: string | undefined;
    const fold = (usage?: UsageInfo): void => {
      if (!usage) return;
      acc.inputTokens = (acc.inputTokens ?? 0) + (usage.inputTokens ?? 0);
      acc.outputTokens = (acc.outputTokens ?? 0) + (usage.outputTokens ?? 0);
      acc.cachedInputTokens = (acc.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
      if (usage.contextUsed != null) lastContextUsed = usage.contextUsed;
      if (usage.approx) acc.approx = true;
    };
    const settleCost = (): number | undefined =>
      this.estimateTurnCostUsd(sessionId, acc, lastContextUsed, lastResolvedModel);
    /** 交卷：到点前再确认一次会话没有在跑 —— 空转终态等的是「重放帧后真回合会否
     *  起来」，而 `turn.started` 与定时器同刻到达时两者顺序不定。
     *
     *  **会话忙时必须重排轮询，不能直接 return**：`awaiting`（提问卡/权限卡/计划
     *  审批）也算「忙」，而该状态下适配器会**暂停回合看门狗**（claude
     *  `pauseTurnWatchdog` / dsh `turnWatchdog.pause`）→ **永远不会发 turn.ended**，
     *  编排器侧也没有任何回合超时。若这里直接让位，角色回合就永久悬挂、阶段不推进
     *  且无错误横幅（2026-09-29 审核 A7 指出的回归：旧实现无条件交卷，这是本次改动
     *  新引入的窗口）。故按 `settleMs` 重排轮询，并用 `SETTLE_BUSY_MAX_WAIT_MS`
     *  兜底 —— 等用户应答超过该上限即按现有 transcript 交卷（与 BG_DRAIN 的绝对
     *  上限同一语义：宁可交出半截，也不让赛马永久挂死）。 */
    const settleAfter = (ms: number): void => {
      if (settle) clearTimeout(settle);
      // 忙等计时起点：只在「从空闲转入忙」时重置，重排轮询不重置（否则永不封顶）。
      let busySince = 0;
      const attempt = (delay: number): void => {
        settle = setTimeout(() => {
          settle = undefined;
          if (!this.sessions.automatedPromptBlockingStatus(sessionId)) {
            cb('end_turn', acc, undefined, settleCost());
            return;
          }
          if (busySince === 0) busySince = Date.now();
          const waited = Date.now() - busySince;
          if (waited >= SETTLE_BUSY_MAX_WAIT_MS) {
            log.warn('race', 'session stayed busy past the cap; settling with current transcript', {
              sessionId,
              waitMs: waited,
            });
            cb('end_turn', acc, undefined, settleCost());
            return;
          }
          attempt(settleMs); // 继续等用户应答或引擎收尾
        }, delay);
      };
      attempt(ms);
    };
    const off = this.sessions.subscribe(sessionId, (event: EngineEvent) => {
      if (event.type === 'turn.started') {
        // 引擎续跑（自发回合/内部第二回合）→ 撤回待定的交卷。
        if (settle) clearTimeout(settle);
        settle = undefined;
        return;
      }
      if (event.type === 'background.status') {
        // KAP pendingCont 30s 超时兜底清零（接续回合始终未自起）→ 挂起的角色
        // 回合不能无限等：按 drain 处理进入静默交卷，产物以现有 transcript 为准。
        if (event.change === 'timeout' && event.alive === 0 && event.pending === 0 && this.unmarkBgDrain(sessionId)) {
          log.info('race', 'background drain timed out; settling withheld role turn', { sessionId });
          settleAfter(settleMs);
        }
        return;
      }
      if (event.type === 'session.status' && event.status === 'closed' && event.detail === 'destroyed') {
        // 会话销毁（close/delete/undo）：dispose 的业务终态已被 SessionManager 的
        // 世代闸门丢弃，不会再有 turn.ended。没有这条本地 destroyed 信号，runTurn 的
        // await 只认 turn.ended → 角色回合永久悬挂（settleRacers 永不合拢）。
        // **只认 detail:'destroyed'**：引擎自报 closed（server-stopped/engine-exited）
        // 是可恢复的引擎侧状态，误判会把角色当「手动停止」结算。
        // 按 cancelled 语义交卷：异常收束、不推进正常阶段，由编排器既有取消路径收尾。
        if (settle) clearTimeout(settle);
        settle = undefined;
        this.unmarkBgDrain(sessionId);
        cb('cancelled', acc, undefined, settleCost());
        return;
      }
      if (event.type !== 'turn.ended') return;
      fold(event.usage);
      if (event.resolvedModel?.trim()) lastResolvedModel = event.resolvedModel;
      const reason = event.stopReason;
      if (reason === 'error' || reason === 'cancelled' || reason === 'interrupted') {
        if (settle) clearTimeout(settle);
        this.unmarkBgDrain(sessionId); // 异常收束是回合终态，挂起标记随之失效
        cb(reason, acc, event.quotaExhausted, settleCost());
        return;
      }
      // 后台挂起门：回合收尾时引擎侧仍有未完结后台工作（存活或待接续）
      // → 会话未「消停」，不算交卷、不推进阶段，按会话记 awaitingBgDrain
      // 等 drain。usage 已在上面照常累计（挂起回合的 token 也真实烧掉了）。
      if (event.backgroundPending === true) {
        if (settle) clearTimeout(settle);
        settle = undefined;
        this.markBgDrain(sessionId, () => {
          // 绝对超时兜底：drain 信号始终不来（引擎账本假阳性/后台任务僵死）
          // → 按现有 transcript 交卷，赛马永不挂死。
          log.warn('race', 'background drain wait exceeded; settling withheld role turn with current transcript', {
            sessionId, waitMs: BG_DRAIN_MAX_WAIT_MS,
          });
          if (settle) clearTimeout(settle);
          settleAfter(settleMs);
        });
        return;
      }
      // 曾挂起的会话迎来无挂起回合收尾（典型 = 后台任务结果接续回合的
      // stopReason='background' 结束）→ 该角色回合的真正收尾：清标记，
      // 走下方正常交卷路径。
      if (this.unmarkBgDrain(sessionId)) {
        log.info('race', 'background drained; settling withheld role turn', { sessionId, stopReason: reason });
      }
      // 正常/background 收束：静默 settleMs 后才算交卷（background 收束同样
      // 可能是最终产物所在回合 —— 不再一律忽略）。
      //
      // **空转终态加长静默窗**：`--resume` 重放帧（见 isNoOpTurnEnd）不能当交卷 ——
      // 用它推进阶段会让审计拿到空摘要、修复回环撞上正在跑的执行者而卡死整场赛马。
      // 等 SETTLE_VERIFY_MS 是安全的：真回合若在这期间开跑，上面的 turn.started
      // 会撤回定时器；真·空回合只是多等这点时间（本就该等用户处理）。
      const noOp = isNoOpTurnEnd(event.usage, event.durationMs);
      if (noOp) {
        log.info('race', 'no-op turn end (likely stale resume replay); extending settle window', {
          sessionId,
          stopReason: reason,
          durationMs: event.durationMs,
        });
      }
      settleAfter(noOp ? SETTLE_VERIFY_MS : settleMs);
    });
    return () => {
      if (settle) clearTimeout(settle);
      this.unmarkBgDrain(sessionId); // 订阅注销（交卷/被剔除唤醒等）顺带清挂起标记
      off();
    };
  }

  /** 角色回合费用估算：按会话当前模型匹配费率表（内置 + models.dev + 用户
   *  自定义），与主进程用量统计同口径（含错峰窗口/上下文分档/CNY 折算）。
   *  未匹配费率（如 relay 别名）→ undefined = 不计。
   *
   *  **模型名必须先过 `SessionManager.normalizeModelName`**（计费键唯一真源）：
   *  费率表按裸模型名建键，而角色会话的 `meta.modelId` 是**用户选择值** ——
   *  供应商分段（`wb/g:deepseek-flash`、`workbuddy/cn:deepseek-v4.1-flash`、
   *  `trae/glm-5.3`、`kimi/k3-256k`）与 claude 别名槽位（`sonnet`）都在其中。
   *  拿原样值查表不命中（`findPricing` 只做全等 / `-` 段前缀 / `.`↔`-` 变体，
   *  不剥供应商分段）→ 该回合 `costUsd` 缺省 → 统计卡费用列落 ¥0。存量 10 场
   *  赛马实测 9 场出现「有 token 而 ¥0」的行，其中 7 场**整类**都由本缺陷解释：
   *  `a59e0f62` 六个环节里 4 个（judging / building / auditing / repairing），
   *  `83151d31` 全表 ¥0，`3781f3cf` 的 `repairing` 记着 6057 万 token 而费用仍为 0。
   *  真机 16 个角色 modelId 实测：原样键只有 4 个命中，归一后 16/16 命中
   *  （`wb/g:deepseek-flash` → `deepseek-flash`、`workbuddy/cn:deepseek-v4.1-flash`
   *  → `deepseek-v4.1-flash`、`trae/glm-5.3` → `glm-5.3`、别名槽位 `sonnet` →
   *  `deepseek-flash`、`google-antigravity/gemini-3.x-flash` → `gemini-3.x-flash`、
   *  `workbuddy/hy4-preview` → `hy4-preview`）。
   *
   *  **本修复的边界（两条，都别扩大解读）**：
   *  ① 归一后能否命中取决于**运行期合成表**（内置 ∪ models.dev 在线缓存 ∪
   *  `settings.userPricing`，见 `pricing.ts` 的 `pricingTable`）。`hy4-preview`
   *  与 `gemini-3.7-flash` 只在在线缓存可用时才命中，`gemini-3.8-flash` 靠用户
   *  自定义条目 —— 表里没有的模型归一后照样 miss，那是缺条目不是本缺陷。
   *  ② 存量里另有 `3ba67e26`（planning / rebuttal）与 `5eb39aad`（judging）
   *  出现「有 token 而 ¥0」，但它们的角色模型本来就是可命中的裸名
   *  （`deepseek-flash` / `k3-256k`）—— **成因未查明，不在本修复的承诺范围内**
   *  （`5eb39aad` 的 judging 行甚至完全没有 token，用时却有 57 分钟，属于
   *  「用量根本没上报」的另一类）。用量面板走的是同一条归一，两处口径必须一致
   *  —— `sessionModelOf` 的注释也早已写明「调用方须经 normalizeModelName 归一」。
   *
   *  取值优先级**对齐**主进程用量统计的 `turn_end` 抽取行，但少一档：
   *  那边是 `turn.resolvedModel || turn.modelId || meta.modelId`（SessionManager
   *  的抽取处），本方法只有前者的运行时等价物（`event.resolvedModel`）与会话
   *  当前 `meta.modelId`，**没有 `turn.modelId` 这一中间档**（`RaceSessionHost`
   *  的回调形状不提供它）。回合自报是权威（引擎实际下发的模型），会话 meta 只是
   *  用户选择值 —— 二者在切模型/别名槽位下会分叉，用 meta 会把历史回合归到新模型
   *  （与「多引擎切换与用量归属契约」同一要求）。claude 别名槽位正是靠
   *  `resolvedModel`（实测 `wb/g:deepseek-flash[1M]`）才能剥出 `deepseek-flash`
   *  命中费率表。
   *
   *  取 `sessionModelOf`（单会话直查）而非 `list().find(...)`：后者每次都要跑
   *  全量家族时间戳排序（`computeFamilyTimestamps`），而本方法在每个角色回合
   *  交卷时都会调用。 */
  private estimateTurnCostUsd(
    sessionId: string,
    usage: UsageInfo,
    contextUsed?: number,
    resolvedModel?: string,
  ): number | undefined {
    const input = usage.inputTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    if (!input && !output) return undefined;
    const raw = resolvedModel?.trim() || this.sessions.sessionModelOf(sessionId) || '';
    // 先按原始分段查用户专属费率，未命中再按归一计费键查官方裸名条目。
    // 顺序不能反：裸 `deepseek-flash` 在内置表有价时，`wb/g:deepseek-flash`
    // 的用户定制价也必须优先，而不是被内置价抢先短路。
    const table = pricingTable();
    const entry = findPricingWithGatewayFallback(raw, table) ?? findPricingWithGatewayFallback(SessionManager.normalizeModelName(raw), table);
    if (!entry) return undefined;
    const cached = Math.min(usage.cachedInputTokens ?? 0, input);
    return estimateRowCostUsd(entry, Date.now(), input, output, cached, this.settings.get().cnyRate, contextUsed);
  }

  /** 登记后台挂起并挂绝对超时（已挂起 = 保持原定时器不重置，日志只记一次）。
   *  超时回调由登记处的订阅闭包提供（拿得到 settle/acc/cb），标记清除即
   *  定时器清除，绝不会过期误火。 */
  private syncBgDrainOnGroup(sessionId: string, awaiting: boolean, emitEvent = true): void {
    for (const g of this.orchestrator.list()) {
      if (!Object.values(g.sessions).includes(sessionId)) continue;
      const prev = g.bgDrainSessions ?? [];
      const has = prev.includes(sessionId);
      if (awaiting && !has) g.bgDrainSessions = [...prev, sessionId];
      else if (!awaiting && has) {
        const next = prev.filter((id) => id !== sessionId);
        if (next.length) g.bgDrainSessions = next;
        else delete g.bgDrainSessions;
      }
      if (emitEvent && g.stage !== 'done' && !g.interrupted) {
        this.emit(g.id, { type: 'race.bgDrain', sessionId, awaiting });
      }
      return;
    }
  }

  private markBgDrain(sessionId: string, onTimeout: () => void): void {
    if (this.awaitingBgDrain.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.awaitingBgDrain.delete(sessionId);
      this.syncBgDrainOnGroup(sessionId, false);
      onTimeout();
    }, BG_DRAIN_MAX_WAIT_MS);
    this.awaitingBgDrain.set(sessionId, timer);
    this.syncBgDrainOnGroup(sessionId, true);
    log.info('race', 'role turn withheld pending background drain', { sessionId });
  }

  /** 摘挂起标记（并清超时定时器）；返回是否曾挂起（语义同原 Set.delete）。 */
  private unmarkBgDrain(sessionId: string, emitEvent = true): boolean {
    const timer = this.awaitingBgDrain.get(sessionId);
    if (!timer) return false;
    clearTimeout(timer);
    this.awaitingBgDrain.delete(sessionId);
    this.syncBgDrainOnGroup(sessionId, false, emitEvent);
    return true;
  }

  /** 会话删除时的赛马侧级联（由 ipc.ts 的 sessionDelete 处理器接线调用，
   *  与 cron.deleteBySession 同级联模式）：
   *
   *   1. 清后台挂起标记（未接线的删除路径下标记也惰性失效 —— 已删会话不再
   *      产生任何回合事件，残留标记不影响判定）；
   *   2. **唤醒挂在该会话上的在途等待**：角色会话被删时，编排器 `runTurn` 的
   *      `await` 只认 `turn.ended`，而会话销毁路径刻意不 emit 终态
   *      （SessionManager.close 注释）→ 该回调永不到来、Promise 永久悬挂
   *      （`settleRacers` 的 allSettled 永不合拢）。这里用现成句柄按 superseded
   *      语义唤醒（消费方静默退场，与「剔除选手」同一路径），不弹错误横幅。
   *   3. 摘除该会话在全部赛马里的角色登记 —— 否则 ensureRole 会复用死 id
   *      （现另有存活校验兜底，两处互为防线）。 */
  onSessionDeleted(sessionId: string): void {
    this.unmarkBgDrain(sessionId);
    this.orchestrator.dropSession(sessionId);
  }

  /** 会话是否仍存活（未被删除）—— RaceSessionHost 契约，供 ensureRole 判活。
   *  用 `hasSession` 而非 `list().some(...)`：后者每次都会跑全量家族时间戳
   *  排序（computeFamilyTimestamps），而本方法在阶段推进时被高频调用。 */
  isSessionAlive(sessionId: string): boolean {
    return this.sessions.hasSession(sessionId);
  }

  emit(raceId: string, event: RaceEvent): void {
    // Builder 会话创建/赛马收官时，把它的变更台账挂到主对话 —— 主对话的
    // 「文件变更」面板从此可看到并直接接受/回退赛马写入（同 cwd 才挂接）。
    if (event.type === 'race.role' && event.role === 'builder') this.linkBuilderToHost(raceId);
    // 赛马收官（完成/取消/人工放行统一发 race.done）：清掉本场角色会话
    // 可能残留的后台挂起标记；兜底补一次挂接（旧数据/重启恢复路径）。
    if (event.type === 'race.done') {
      this.clearAwaitingBgDrain(raceId);
      this.linkBuilderToHost(raceId);
    }
    const envelope: RaceEventEnvelope = { raceId, event, ts: Date.now() };
    if (this.target && !this.target.isDestroyed()) {
      this.target.send(IPC.raceEvent, envelope);
    }
    this.remoteEmitter?.(raceId, event);
  }

  persist(groups: RaceGroup[]): void {
    // bgDrainSessions 是进程内实时等待账本，绝不写进 races.json 造成重启后假活。
    const cleaned = groups.some((g) => g.bgDrainSessions !== undefined)
      ? groups.map((g) => {
          if (g.bgDrainSessions === undefined) return g;
          const { bgDrainSessions: _drop, ...rest } = g;
          return rest;
        })
      : groups;
    this.repo.save(cleaned);
  }

  // ---------------------------------------------------------------- private

  /** 桌面 IPC 命令准入闸：当前状态不允许时经 `race.error` 回告 UI，不再静默空操作。
   *  判据与编排器同源（`@shared/raceMachine`，见其文件头的口径单一真源纪律），
   *  本方法只负责把「拒绝」变成用户可见反馈并留痕；编排器内部仍按同一判据兜底。
   *  `resume` / `cancel` 刻意不过本闸：两者幂等（已结束场次点关闭不应报错）。 */
  private rejectIfNotAllowed(raceId: string, cmd: RaceCommand): boolean {
    const g = this.orchestrator.get(raceId);
    if (!g) {
      this.emit(raceId, {
        type: 'race.error',
        message: L('赛马不存在或已删除', 'Race not found or already deleted'),
      });
      return false;
    }
    const verdict = raceCommandAllowed(g, cmd);
    if (!verdict.ok) {
      this.emit(raceId, {
        type: 'race.error',
        message: L('操作未执行：当前赛马状态不允许该操作', 'Action not applied: not allowed in the current race state'),
      });
      log.info('race', 'command rejected', { raceId, command: cmd.type, code: verdict.code });
      return false;
    }
    return true;
  }

  /** 把指定赛马的 Builder 会话挂到其宿主对话变更台账。 */
  private linkBuilderToHost(raceId: string): void {
    const g = this.orchestrator.get(raceId);
    const parentSessionId = g?.parentSessionId;
    const builderSessionId = g?.sessions.builder;
    if (!parentSessionId || !builderSessionId) return;
    this.sessions.linkChanges(parentSessionId, builderSessionId);
  }

  /** 启动时补齐历史赛马的 Builder 挂接（linkChanges 幂等，新赛马在
   *  builder 角色会话创建事件里即时挂接，不依赖这里的全量回填）。 */
  private backfillBuilderLinks(groups: RaceGroup[]): void {
    for (const g of groups) {
      if (!g.parentSessionId || !g.sessions.builder) continue;
      this.sessions.linkChanges(g.parentSessionId, g.sessions.builder);
    }
  }

  /** 赛马收官清理：删掉本场全部角色会话残留的后台挂起标记。 */
  private clearAwaitingBgDrain(raceId: string): void {
    const sessions = this.orchestrator.get(raceId)?.sessions;
    if (!sessions) return;
    let cleared = 0;
    for (const sid of Object.values(sessions)) {
      if (sid && this.unmarkBgDrain(sid, false)) cleared += 1;
    }
    if (cleared) log.info('race', 'cleared background-drain marks on race finish', { raceId, cleared });
  }

  /** 载入期遇到未知/非法引擎 id 时该角色的回落引擎：settings 里配置的默认 → 兜底 codex。
   *  配置面本身也可能带着旧值/脏值（set() 通道不跑 migrate），逐层校验后再用。 */
  private defaultEngineFor(role: string): EngineId {
    const configured = this.settings.get().race?.roles?.[role]?.engine as string | undefined;
    if (configured === LEGACY_ENGINE_ID_OMP_RPC) return 'omp';
    return configured && Object.hasOwn(ENGINE_LABELS, configured) ? (configured as EngineId) : 'codex';
  }
}
