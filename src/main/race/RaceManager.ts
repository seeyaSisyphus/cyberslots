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
import { join } from 'node:path';

import { IPC } from '@shared/ipc';
import { ENGINE_LABELS, LEGACY_ENGINE_ID_OMP_RPC } from '@shared/types';
import type { EngineEventEnvelope, EngineId, SteerCancelResult, UsageInfo } from '@shared/types';
import { capabilityOf } from '@shared/engineCapabilities';
import { engineManifest } from '@shared/engines';
import type {
  RaceAdoptStrategy,
  RaceBuilderRevertResult,
  RaceCreateRequest,
  RaceEvent,
  RaceEventEnvelope,
  RaceFinalizeOptions,
  RaceGroup,
  RaceOutcome,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSetPreJudgeModeOptions,
  RaceSteerableRole,
  RaceSteeringDelivery,
  RaceUpdateRoleOptions,
} from '@shared/race';
import { isTerminalStage, raceOutcome, sanitizeRaceMaxRepairRounds, validateDesignateStrategy } from '@shared/race';
import { viewModelToRemoteRaceGroup } from '@shared/raceSnapshotSync';
import type { RaceViewEnvelopeHead, RaceViewModel } from '@shared/raceViewModel';
import type { RemoteRaceGroup } from '@shared/remote';
import { raceCommandAllowed, type RaceCommand } from '@shared/raceMachine';
import { buildRaceResultReport } from '@shared/raceResultReport';
import { RaceNotDeliveredError } from './raceChainError';
import { raceImageLimitForEngines } from '@shared/mobileImagePolicy';
import { projectBackgroundActivity } from '@shared/backgroundTask';
import type { SessionPort } from '../app/sessionPort';
import { isNoOpTurnEnd, settleEngineTurn } from '../infra/turnSettle';
import type { SettingsStore } from '../config/settings';
import { automatedPromptBlockedError } from '../infra/automatedPromptGuard';
import { L, mainLang } from '../i18n';
import { log } from '../log/logger';
import { computePricedRowSegments } from '../usage/effectiveUsageCore';
import { estimateRowCostUsd, findPricingWithGatewayFallback, pricingTable } from '../usage/pricing';
import { RaceOrchestrator, type RaceClock, type RaceOrchestratorOptions, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';
import { RaceRepository } from './RaceRepository';
import { RaceViewModelProjector, RaceViewPushCoalescer, type ReadClaudeAliasesFn } from './raceViewModel';
import { inlineOmpLocalArtifacts } from './engineArtifacts';
import { buildRaceContextSnapshot, isPlanningRole, parseRaceContextRecipe, rebindRaceContextSnapshot, sliceInheritedHistory } from '@shared/raceContext';
import { RaceHistoryStore } from './raceHistoryStore';
import { randomUUID } from 'node:crypto';

export type { RaceClock };

export interface RaceManagerOptions extends RaceOrchestratorOptions {
  settleMsOverride?: number;
  verifyMsOverride?: number;
  bgDrainMaxWaitMs?: number;
  readClaudeAliases?: ReadClaudeAliasesFn;
  initialEpoch?: number;
}

/** omp 家族（本地工件内联桥）的**工件目录键**（= `engineArtifacts` 匹配的引擎会话 id）：
 *   · `omp`（ACP）：engineSessionId 就是引擎会话 id，直接用；
 *   · `omp`：engineSessionId 是**会话文件绝对路径**（适配器的主锚，见
 *     `OmpAdapter.postSpawnHandshake`），而工件目录名是 `<stamp>_<id>` ——
 *     两者取「尾部 UUID 段」即得同一 id（文件名 `<stamp>_<uuid>.jsonl`，
 *     stamp 自身不含下划线/字母表外字符）。
 *  取不到 UUID 形状 = 不解，返回 undefined（`inlineOmpLocalArtifacts` 原样返回，
 *  由 finalPlanProblems 的虚拟引用门槛兜底）——不猜键、不误配到别的会话目录。 */
function ompLocalSessionRef(engine: EngineId | undefined, engineSessionId: string | undefined): string | undefined {
  if (!engine || !engineSessionId) return undefined;
  return engineManifest(engine)?.sharesOmpRuntimeCatalog ? engineSessionId : undefined;
}

export { isNoOpTurnEnd };

/** 终态赛马的可重放快照保留期；角色消息库与赛事回看不受影响。 */
const RACE_SNAPSHOT_RETAIN_MS = 30 * 24 * 60 * 60 * 1000;
/** 进程内冻结快照 LRU：重试需要最近场次，但不允许长期累积完整工具输出。 */
const RACE_SNAPSHOT_CACHE_MAX = 8;

function raceRoleLabel(role: RaceRole, lang: 'zh' | 'en'): string {
  const labels: Record<RaceRole, [string, string]> = {
    racerA: ['选手 A', 'Racer A'],
    racerB: ['选手 B', 'Racer B'],
    racerC: ['选手 C', 'Racer C'],
    judge: ['裁判', 'Judge'],
    builder: ['执行者', 'Builder'],
    auditor: ['审计', 'Auditor'],
    preJudge: ['AI 初审', 'AI Pre-judge'],
  };
  return labels[role][lang === 'en' ? 1 : 0];
}

function raceDoneAnnouncementText(
  prompt: string,
  version: number,
  outcome: RaceOutcome,
  lang: 'zh' | 'en',
): string {
  const short = prompt.slice(0, 40);
  if (outcome === 'overridden') {
    return lang === 'en'
      ? `🏇 Race complete: “${short}” · results delivered via manual override (audit failed, final plan v${version}). Click 🏇 in the composer to review the whole run and artifacts`
      : `🏇 赛马完成：「${short}」· 成果已交付（人工放行，审计未通过，最终方案 v${version}）。点输入栏 🏇 可回看全程与产物`;
  }
  if (outcome === 'delivered') {
    return lang === 'en'
      ? `🏇 Race complete: “${short}” · results delivered (final plan v${version}). Click 🏇 in the composer to review the whole run and artifacts`
      : `🏇 赛马完成：「${short}」· 成果已交付（最终方案 v${version}）。点输入栏 🏇 可回看全程与产物`;
  }
  if (outcome === 'undelivered') {
    return lang === 'en'
      ? `🏇 Race not delivered: “${short}” — audit failed and the repair budget is exhausted; you can override or review. Click 🏇 in the composer to review`
      : `🏇 赛马未交付：「${short}」—— 审计未通过且修复轮次已用尽，可人工放行或回看。点输入栏 🏇 可回看`;
  }
  return lang === 'en'
    ? `🏇 Race stopped: “${short}” (not delivered). Click 🏇 in the composer to review`
    : `🏇 赛马已停止：「${short}」（未交付）。点输入栏 🏇 可回看`;
}

function assertRaceImageLimit(count: number, roles: RaceGroup['roles']): void {
  const limit = raceImageLimitForEngines([roles.racerA?.engine, roles.racerB?.engine, roles.racerC?.engine]);
  if (count > limit) throw new Error(L(`图片数量超过本场比赛上限（最多 ${limit} 张，含宿主继承图片）。`, `Too many images for this race (max ${limit}, including inherited images).`));
}

export class RaceManager implements RaceSessionHost {
  private target: WebContents | undefined;
  /** 远程手机端事件出口（index.ts 装配；缺省仅桌面渲染层收事件）。 */
  private remoteEmitter: ((raceId: string, event: RaceEvent, envelope: RaceEventEnvelope) => void) | undefined;
  private readonly orchestrator: RaceOrchestrator;
  private readonly projector: RaceViewModelProjector;
  /** 远程 WS 推送经 250ms 合并后出队，独立分配单调序号以免被合并的帧制造假 gap。 */
  private readonly remoteProjector: RaceViewModelProjector;
  private readonly syncCoalescer: RaceViewPushCoalescer;
  private readonly offDomainSync: (() => void) | undefined;
  /** 已做过开局账号预检的赛马（每场仅一次，内存态）。 */

  private readonly historyStore = new RaceHistoryStore(join(app.getPath('userData'), 'raceContext'));
  /** 冻结快照进程内缓存：不可变内容无需每个角色都同步 readFileSync + JSON.parse。 */
  private readonly historyCache = new Map<string, import('@shared/raceContext').RaceContextSnapshot>();

  /** races.json 唯一读写入口（版本化信封 + 载入期对账；见 RaceRepository）。 */
  private readonly repo = new RaceRepository(
    () => join(app.getPath('userData'), 'races.json'),
    (role) => this.defaultEngineFor(role),
  );
  private readonly nowMs: () => number;
  private readonly nextId: () => string;
  private readonly deliveryChains = new Map<string, Promise<void>>();
  private readonly lastRevisionSent = new Map<string, number>();
  private readonly deletingHosts = new Set<string>();

  constructor(
    private readonly sessions: SessionPort,
    private readonly settings: SettingsStore,
    private readonly options: RaceManagerOptions = {},
  ) {
    this.nowMs = options.clock ? () => options.clock!.now() : Date.now;
    this.nextId = options.idGenerator ?? randomUUID;
    const { groups: persisted, needsWrite, authoritative } = this.repo.load(new Set(this.sessions.list().map((s) => s.id)));
    // 只有成功解析 races.json 才允许清理；文件缺失/损坏都不是「全部已删除」的授权。
    if (authoritative) {
      const now = this.nowMs();
      const retained = new Set(persisted.filter((g) => g.stage !== 'done' || now - g.updatedAt <= RACE_SNAPSHOT_RETAIN_MS).map((g) => g.id));
      for (const raceId of this.historyStore.retain(retained)) {
        this.historyCache.delete(raceId);
      }
    }
    this.orchestrator = new RaceOrchestrator(this, persisted, options);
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
    this.projector = new RaceViewModelProjector(sessions, {
      isAwaitingBgDrain: (sid) => this.isAwaitingBgDrain(sid),
      isRoleTurnSettling: (raceId, role, sid) => this.isRoleTurnSettling(raceId, role, sid),
      readClaudeAliases: options.readClaudeAliases,
      initialEpoch: options.initialEpoch,
      now: this.nowMs,
    });
    this.remoteProjector = new RaceViewModelProjector(sessions, {
      isAwaitingBgDrain: (sid) => this.isAwaitingBgDrain(sid),
      isRoleTurnSettling: (raceId, role, sid) => this.isRoleTurnSettling(raceId, role, sid),
      readClaudeAliases: options.readClaudeAliases,
      initialEpoch: this.projector.currentEpoch,
      now: this.nowMs,
    });
    this.syncCoalescer = new RaceViewPushCoalescer({
      onFlush: (raceId, event) => this.emit(raceId, event),
    });
    this.offDomainSync = this.sessions.domainEvents?.onEnvelopeBatch((batch) => {
      this.handleRoleSessionDomainBatch(batch);
    });
  }

  /** Renderer webContents that receives race events. */
  attach(target: WebContents): void {
    this.target = target;
  }

  /** 装配远程推送出口：每个 race event 同时广播到手机端。 */
  setRemoteEmitter(emitter: (raceId: string, event: RaceEvent, envelope: RaceEventEnvelope) => void): void {
    this.remoteEmitter = emitter;
  }

  dispose(): void {
    this.offDomainSync?.();
    this.syncCoalescer.dispose();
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
    if (req.parentSessionId) {
      for (const existing of this.orchestrator.list()) {
        if (existing.parentSessionId === req.parentSessionId && existing.stage !== 'done') {
          throw new Error('race_host_active_conflict');
        }
      }
    }
    const designateCheck = validateDesignateStrategy(
      req.preJudgeMode ?? 'off',
      req.designateStrategy,
      { hasRacerC: Boolean(req.roles?.racerC) },
    );
    if (!designateCheck.ok) {
      throw new Error('invalid_params: designateStrategy');
    }
    const id = this.nextId();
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
      snapshot = buildRaceContextSnapshot(rawMessages, recipe, id, Date.now(), mainLang());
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
      maxRepairRounds: req.maxRepairRounds ?? sanitizeRaceMaxRepairRounds(this.settings.get()?.race?.defaultMaxRepairRounds),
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

  viewModels(opts: { includeBodies?: boolean } = { includeBodies: true }): RaceViewModel[] {
    return this.orchestrator.list().map((g) => this.projector.projectCurrent(g, opts));
  }

  viewModel(raceId: string, opts: { includeBodies?: boolean } = { includeBodies: true }): RaceViewModel | null {
    const g = this.orchestrator.get(raceId);
    return g ? this.projector.projectCurrent(g, opts) : null;
  }

  viewHead(raceId: string): RaceViewEnvelopeHead | null {
    const g = this.orchestrator.get(raceId);
    return g ? this.projector.currentHead(g.id, g.revision ?? 0) : null;
  }

  /** 读取远程传输层最近已发布的序列头（供 race.list / race.get / 命令回执对齐，不跳号）。 */
  remoteViewHead(raceId: string): RaceViewEnvelopeHead | null {
    const g = this.orchestrator.get(raceId);
    return g ? this.remoteProjector.currentHead(g.id, g.revision ?? 0) : null;
  }

  /** 远程合并推送出队时分配下一连续 `(producerEpoch, seq)`。 */
  nextRemoteViewHead(raceId: string, revision?: number): RaceViewEnvelopeHead {
    const rev = revision ?? this.orchestrator.get(raceId)?.revision ?? 0;
    return this.remoteProjector.nextHead(raceId, rev);
  }

  /** 构建远程投影 `RemoteRaceGroup`（无正文，同源携带 `isRoleTurnSettling` / `isAwaitingBgDrain`）。 */
  remoteViewModel(raceId: string, opts: { head?: RaceViewEnvelopeHead } = {}): RemoteRaceGroup | null {
    const g = this.orchestrator.get(raceId);
    if (!g) return null;
    const vm = this.remoteProjector.projectCurrent(g, { includeBodies: false, head: opts.head });
    return viewModelToRemoteRaceGroup(vm);
  }

  /** 该角色会话是否正处于后台挂起等 drain 窗口（供测试/投影查询）。 */
  isAwaitingBgDrain(sessionId: string): boolean {
    return this.orchestrator.roleRunner.isAwaitingBgDrain(sessionId);
  }

  /** 该角色回合是否仍在编排器/结算器持有期内（派发中 / 静默防抖窗 / 同步收尾衔接）。 */
  isRoleTurnSettling(raceId: string, role: RaceRole, sessionId: string): boolean {
    return this.orchestrator.roleRunner.isRoleTurnSettling(raceId, role, sessionId);
  }

  /** 用户选定采纳策略（+可选评语）→ 裁判产出最终方案。 */
  adopt(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'adopt' })) return;
    log.info('race', 'adopt strategy', { raceId, strategy, hasComment: !!comment });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.adoptStrategy(raceId, strategy, comment));
  }

  revise(raceId: string, annotation: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'revise' })) return;
    this.runSynchronizedCommand(raceId, () => this.orchestrator.reviseJudge(raceId, annotation));
  }

  finalize(raceId: string, opts?: RaceFinalizeOptions): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'finalize' })) return;
    log.info('race', 'finalize plan → building', { raceId, forceConcurrentWrite: Boolean(opts?.forceConcurrentWrite) });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.finalize(raceId, opts));
  }

  /** §4.1b：从未交付（undelivered）显式追加轮数重进 repairing。 */
  reopen(raceId: string, opts?: RaceReopenOptions): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'reopen' })) return;
    log.info('race', 'reopen race requested', {
      raceId,
      addRounds: opts?.addRounds,
      swapBuilder: Boolean(opts?.builderConfig),
      revertBuilderChanges: Boolean(opts?.revertBuilderChanges),
    });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.reopen(raceId, opts));
    this.patchHostCardReopened(raceId);
  }

  /** §4.3C：赛中切换 AI 初审模式。 */
  setPreJudgeMode(raceId: string, opts: RaceSetPreJudgeModeOptions): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'setPreJudgeMode' })) return;
    log.info('race', 'set preJudge mode requested', {
      raceId,
      mode: opts.mode,
      hasPreJudgeConfig: Boolean(opts.preJudgeConfig),
    });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.setPreJudgeMode(raceId, opts));
  }

  /** 重启后继续被打断的赛马（重跑当前阶段）。 */
  resume(raceId: string): void {
    log.info('race', 'resume requested', { raceId });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.resume(raceId));
  }

  /** 审计未通过时由用户人工放行：接受当前实现并交付。 */
  overrideAudit(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'overrideAudit' })) return;
    log.info('race', 'override audit requested', { raceId });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.overrideAudit(raceId));
  }

  /** 重试前调整角色配置（选手 A/B/C、裁判、执行者、审计）。 */
  updateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'updateRole', role })) return;
    this.runSynchronizedCommand(raceId, () => this.orchestrator.updateRole(raceId, role, cfg, opts));
  }

  /** 单选手重试：只补跑该选手当前阶段回合。 */
  retryRacer(raceId: string, role: RaceRole): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'retryRacer', role })) return;
    this.runSynchronizedCommand(raceId, () => this.orchestrator.retryRacer(raceId, role));
  }

  /** 单角色停止：只中止该角色当前回合（不终止整场赛马）。返回是否真有在飞回合被停。 */
  stopRole(raceId: string, role: RaceRole): boolean {
    if (!this.rejectIfNotAllowed(raceId, { type: 'stopRole', role })) return false;
    return this.runSynchronizedCommand(raceId, () => this.orchestrator.stopRole(raceId, role));
  }

  /** ④a 反悔：撤回采纳决策，回到选策略关口（约束在编排器）。 */
  revokeAdopt(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'revokeAdopt' })) return;
    log.info('race', 'adopt revoked', { raceId });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.revokeAdopt(raceId));
  }

  /** 让裁判按既定策略重新出方案（换裁判引擎后手动重跑）。 */
  rerunJudge(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'rerunJudge' })) return;
    this.runSynchronizedCommand(raceId, () => this.orchestrator.rerunJudge(raceId));
  }

  /** 采纳 AI 初审的推荐策略（等同于用推荐策略调 adopt）。 */
  acceptPreJudge(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'acceptPreJudge' })) return;
    log.info('race', 'accept pre-judge requested', { raceId });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.acceptPreJudge(raceId));
  }

  /** 忽略 AI 初审推荐，回到纯人工 4 选 1。 */
  dismissPreJudge(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'dismissPreJudge' })) return;
    log.info('race', 'dismiss pre-judge requested', { raceId });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.dismissPreJudge(raceId));
  }

  /** Inject or queue an intervention for the current builder/auditor turn. */
  sendSteering(
    raceId: string,
    sessionId: string,
    text: string,
    attachments: string[] = [],
    opts?: RaceSendSteeringOptions,
  ): Promise<{ delivery: RaceSteeringDelivery }> {
    return this.orchestrator.sendSteering(raceId, sessionId, text, attachments, opts);
  }

  cancelSteering(raceId: string, role: RaceSteerableRole, steerId: string): Promise<SteerCancelResult> {
    return this.orchestrator.cancelSteering(raceId, role, steerId);
  }

  dismissSteering(raceId: string, role: RaceSteerableRole, steerId: string): boolean {
    return this.orchestrator.dismissSteering(raceId, role, steerId);
  }

  getPendingSteerAttachments(raceId: string, role: RaceSteerableRole, steerId: string): string[] | undefined {
    return this.orchestrator.getPendingSteerAttachments(raceId, role, steerId);
  }

  /** ✂ 剔除选手（标记式；约束与竞态处理在编排器）。 */
  eliminateRacer(raceId: string, role: RaceRole): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'eliminateRacer', role })) return;
    log.info('race', 'racer eliminated', { raceId, role });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.eliminateRacer(raceId, role));
  }

  /** 若角色会话正处于前台空闲的 awaitingBgDrain 窗口，直接摘除挂起并按 cancelled 结算，不触发底层适配器 cancel。 */
  consumeIdleBgDrainCancel(sessionId: string): boolean {
    return this.orchestrator.roleRunner.consumeIdleBgDrainCancel(
      sessionId,
      Boolean(this.sessions.isSessionBusy?.(sessionId)),
    );
  }

  /** 取消会话当前回合（剔除选手/单角色停止时就地叫停；区别于整场 cancel）。
   *  仅处于 `awaitingBgDrain` 且前台适配层已空闲时，直接摘除挂起并异步按
   *  `cancelled` 结算 —— 绝不透传空转的 `sessions.cancel`，避免让 Claude 等适配器
   *  把 `cancelRequested` 污染到下一回合或挂死 15 分钟等待窗。 */
  cancelTurn(sessionId: string): void {
    if (this.consumeIdleBgDrainCancel(sessionId)) {
      return;
    }
    void this.sessions.cancel(sessionId);
  }

  /** 裁判选策略前回退：清空产物重跑双规划。 */
  restartPlanning(raceId: string): void {
    if (!this.rejectIfNotAllowed(raceId, { type: 'restartPlanning' })) return;
    this.runSynchronizedCommand(raceId, () => this.orchestrator.restartPlanning(raceId));
  }

  cancel(raceId: string): void {
    log.info('race', 'race cancelled', { raceId });
    this.runSynchronizedCommand(raceId, () => this.orchestrator.cancel(raceId));
  }

  private runSynchronizedCommand<T>(raceId: string, fn: () => T): T {
    const result = fn();
    const after = this.orchestrator.get(raceId);
    if (after) {
      const rev = after.revision ?? 0;
      if (this.lastRevisionSent.get(raceId) !== rev) {
        this.emit(raceId, { type: 'race.sync' });
      }
    }
    return result;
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
      ...(spec.effort ? { effort: spec.effort } : {}),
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

  async prompt(sessionId: string, text: string, effort?: string, attachments?: string[], echoMessageId?: string, commandId?: string): Promise<void> {
    // 立即打断续跑（interrupt）或快速连发场景下，turn.ended 到达与上一回合 adapter.prompt()
    // 退出 finally（发 idle + dispatchingEnd）之间存在真实异步缝隙；先等中止静默与收尾，
    // 避免误撞 AUTOMATED_PROMPT_BLOCKED 或提前 announceUser 留空气泡。
    const trackedAttempt = Boolean(commandId && this.orchestrator.roleRunner.isCommandActive(sessionId, commandId));
    const preSignal =
      trackedAttempt && commandId
        ? this.orchestrator.roleRunner.beginPreDispatchWait(sessionId, commandId)
        : undefined;
    try {
      if (this.sessions.waitTurnQuiescence) {
        await this.sessions.waitTurnQuiescence(sessionId, preSignal);
      }
    } finally {
      if (trackedAttempt && commandId) {
        this.orchestrator.roleRunner.endPreDispatchWait(sessionId, commandId);
      }
    }
    if (
      preSignal?.aborted ||
      (trackedAttempt && commandId && !this.orchestrator.roleRunner.isCommandActive(sessionId, commandId))
    ) {
      throw new RaceNotDeliveredError(
        L(
          '回合投递被中止（未送达引擎），可重试当前阶段',
          'Turn dispatch was aborted before reaching the engine — retry the current stage',
        ),
        'aborted',
      );
    }
    // 安全门预检：角色会话停在审批/提问、仍在跑或已有并发派发在途时，禁止再注入下一阶段
    // prompt —— 先回显后拒绝会把未送达指令留成气泡。
    const blocked =
      this.sessions.automatedPromptBlockingStatus(sessionId) ??
      (this.sessions.isDispatching?.(sessionId) ? 'running' : null);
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
    const effectiveEffort = effort
      ? (this.sessions.clampAntigravityEffortForSession?.(sessionId, effort) ?? effort)
      : effort;
    const delivery = await this.sessions.prompt(sessionId, text, attachments, effectiveEffort, undefined, 'auto', undefined, undefined, undefined, commandId);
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
  steer(sessionId: string, text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    return this.sessions.steer(sessionId, text, attachments, messageId);
  }

  cancelSteer(sessionId: string, messageId: string): Promise<SteerCancelResult> {
    return this.sessions.cancelSteer(sessionId, messageId);
  }

  steerCapabilities(sessionId: string): { confirmable: boolean; cancellable: boolean } | undefined {
    const meta = this.sessions.metaOf(sessionId);
    if (!meta) return undefined;
    return {
      confirmable: capabilityOf(meta.engine, 'steerAck')?.state === 'native',
      cancellable: meta.capabilities?.steerCancel === true,
    };
  }

  hasMessageEcho(sessionId: string, messageId: string): boolean {
    return this.sessions.getMessages(sessionId).some((m) => m.kind === 'user' && m.id === messageId);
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

  changesDigestMany(sessionIds: readonly string[]): Promise<string> {
    return this.sessions.changesDigestMany
      ? this.sessions.changesDigestMany(sessionIds)
      : this.sessions.changesDigest(sessionIds[sessionIds.length - 1] ?? '');
  }

  revertBuilderSessions(
    hostSessionId: string | undefined,
    sessionIds: readonly string[],
    root: string,
  ): Promise<RaceBuilderRevertResult> {
    const port = this.sessions as Partial<SessionPort>;
    if (typeof port.revertBuilderSessions === 'function') {
      return port.revertBuilderSessions(hostSessionId, sessionIds, root);
    }
    return Promise.resolve({ reverted: false, revertedFiles: [], reason: 'unavailable' });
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
  onTurnEnded(sessionId: string, cb: (stopReason: string, usage?: UsageInfo, quotaExhausted?: boolean, costUsd?: number, costPartial?: boolean) => void, expectedCommandId?: string): () => void {
    // 统一从主进程已解析的 ProtocolProfile.turnSettlement 取 K2 回合结算配置（单一真源）。
    const profile = this.sessions.turnSettlementProfileFor?.(sessionId);
    const settleMs = this.options.settleMsOverride ?? profile?.quietWindowMs ?? 2000;
    const verifyMs = this.options.verifyMsOverride ?? profile?.noOpVerifyMs;
    return settleEngineTurn({
      sessionId,
      subscribe: (sid, fn) => this.sessions.subscribe(sid, fn),
      automatedPromptBlockingStatus: (sid) => this.sessions.automatedPromptBlockingStatus(sid),
      pendingAccountRecovery: (sid) => this.sessions.pendingAccountRecovery?.(sid),
      profile,
      settleMs,
      verifyMs,
      clock: this.options.clock,
      logScope: 'race',
      expectedCommandId,
      commandIdForTurn: (turnId, producerEpoch) => this.sessions.commandIdForTurn(sessionId, turnId, producerEpoch),
      onMarkBgDrain: (sid, onTimeout, onCancel) => this.markBgDrain(sid, onTimeout, onCancel),
      onUnmarkBgDrain: (sid) => this.unmarkBgDrain(sid),
      isBackgroundActive: (sid) => this.isBackgroundActive(sid),
      onSettled: ({ stopReason, usage, quotaExhausted, contextUsed, resolvedModel }) => {
        const est = this.estimateTurnCost(sessionId, usage, contextUsed, resolvedModel);
        cb(stopReason, usage, quotaExhausted, est.costUsd, est.costPartial);
      },
    });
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
  private estimateTurnCost(
    sessionId: string,
    usage: UsageInfo,
    contextUsed?: number,
    resolvedModel?: string,
  ): { costUsd?: number; costPartial?: boolean } {
    const input = usage.inputTokens ?? 0;
    const output = usage.outputTokens ?? 0;
    if (!input && !output) return {};
    const raw = resolvedModel?.trim() || this.sessions.sessionModelOf(sessionId) || '';
    const cached = Math.min(usage.cachedInputTokens ?? 0, input);
    const byModel = usage.byModel?.length
      ? usage.byModel.map((seg) => ({
          ...seg,
          model: seg.model.trim() || raw,
          ...(seg.cachedInputTokens != null
            ? { cachedInputTokens: Math.min(seg.cachedInputTokens, seg.inputTokens) }
            : {}),
        }))
      : undefined;
    // 复用 effectiveUsageCore.computePricedRowSegments（与用量页 / XAgent 同源口径，契约 216）：
    // 先按原始分段查用户专属费率、未命中再按归一计费键查官方条目；byModel 仅含子代理分段时
    // 自动把总量减去 ΣbyModel 的残差归回主模型，且仅对主模型段透传 contextUsed。
    const table = pricingTable();
    const now = this.nowMs();
    const cnyRate = this.settings.get().cnyRate;
    const aliases = this.options.readClaudeAliases?.();
    const resolveAlias = (m: string): string => aliases?.[m.trim().toLowerCase()]?.actualId ?? m;
    const pricedSegments = computePricedRowSegments(
      {
        ts: now,
        calls: usage.apiCalls ?? 1,
        input,
        output,
        cached,
        contextUsed,
        model: raw ? (this.sessions.normalizeModelName?.(raw) ?? raw) : '',
        display: raw,
        ...(byModel ? { byModel } : {}),
      },
      cnyRate,
      table,
      resolveAlias,
    );
    let sum = 0;
    let matched = false;
    let missedPositiveSeg = false;
    for (const seg of pricedSegments) {
      if (!seg.input && !seg.output) continue;
      if (seg.pricing) {
        sum += seg.costUsd;
        matched = true;
        continue;
      }
      // 未注入 readClaudeAliases 时（如仅提供 normalizeModelName 的窄端口替身），
      // 对未命中的 byModel 分段再走一次 normalizeModelName 兜底解析别名。
      const altKey = seg.display ? this.sessions.normalizeModelName?.(seg.display) : undefined;
      const altEntry = altKey && altKey !== seg.model ? findPricingWithGatewayFallback(altKey, table) : undefined;
      if (altEntry) {
        sum += estimateRowCostUsd(
          altEntry,
          now,
          seg.input,
          seg.output,
          Math.min(seg.cached, seg.input),
          cnyRate,
          seg.contextUsed,
        );
        matched = true;
      } else {
        missedPositiveSeg = true;
      }
    }
    return matched ? { costUsd: sum, ...(missedPositiveSeg ? { costPartial: true } : {}) } : {};
  }

  /** 会话是否仍有会阻塞回合交卷的引擎后台任务或待接续结果。 */
  private isBackgroundActive(sessionId: string): boolean {
    const counts = this.sessions.remoteBackgroundCounts?.(sessionId);
    const tasks = this.sessions.backgroundTasksSnapshot?.(sessionId)?.tasks;
    return projectBackgroundActivity({
      bgAlive: counts?.alive,
      bgPending: counts?.pending,
      tasks,
    }).blocksTurnCompletion;
  }

  /** 登记后台挂起并挂绝对超时（已挂起 = 保持原定时器不重置，日志只记一次）。
   *  超时回调由登记处的订阅闭包提供（拿得到 settle/acc/cb），标记清除即
   *  定时器清除，绝不会过期误火。 */
  private syncBgDrainOnGroup(sessionId: string, awaiting: boolean, emitEvent = true): void {
    this.orchestrator.syncBgDrain(sessionId, awaiting, emitEvent);
  }

  private markBgDrain(sessionId: string, onTimeout: () => void, onCancel?: () => void): void {
    this.orchestrator.roleRunner.markBgDrain(sessionId, onTimeout, onCancel);
  }

  /** 摘挂起标记（并清超时定时器）；返回是否曾挂起（语义同原 Set.delete）。 */
  private unmarkBgDrain(sessionId: string, emitEvent = true): boolean {
    return this.orchestrator.roleRunner.unmarkBgDrain(sessionId, emitEvent);
  }

  onBgDrainChanged(sessionId: string, awaiting: boolean, emitEvent: boolean): void {
    this.syncBgDrainOnGroup(sessionId, awaiting, emitEvent);
  }

  adapterEpochOf(sessionId: string): number {
    return this.sessions.adapterEpochOf?.(sessionId) ?? 0;
  }

  commandIdForTurn(sessionId: string, turnId: number, producerEpoch?: number): string | undefined {
    return this.sessions.commandIdForTurn?.(sessionId, turnId, producerEpoch);
  }

  subscribeDomainEvents(listener: (batch: readonly EngineEventEnvelope[]) => void): () => void {
    return this.sessions.domainEvents?.onEnvelopeBatch(listener) ?? (() => undefined);
  }

  isForegroundBusy(sessionId: string): boolean {
    return Boolean(this.sessions.isSessionBusy?.(sessionId));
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
    this.deletingHosts.add(sessionId);
    try {
      // 宿主删除级联：先停止并终止其名下所有未终态赛马，避免子角色继续烧 token 或向已删宿主交付成果。
      for (const g of this.orchestrator.list()) {
        if (g.parentSessionId !== sessionId || g.stage === 'done') continue;
        this.syncCoalescer.cancel(g.id);
        this.orchestrator.cancel(g.id);
        this.clearAwaitingBgDrain(g.id);
      }
      this.orchestrator.dropSession(sessionId);
    } finally {
      this.deletingHosts.delete(sessionId);
    }
  }

  /** 会话是否仍存活（未被删除）—— RaceSessionHost 契约，供 ensureRole 判活。
   *  用 `hasSession` 而非 `list().some(...)`：后者每次都会跑全量家族时间戳
   *  排序（computeFamilyTimestamps），而本方法在阶段推进时被高频调用。 */
  isSessionAlive(sessionId: string): boolean {
    return this.sessions.hasSession(sessionId);
  }

  /** 会话是否仍在运行/阻塞或挂起等 drain —— 供 RaceOrchestrator 识别已与 pendingTurns 解耦的在飞回合。 */
  isSessionBusy(sessionId: string): boolean {
    return Boolean(this.sessions.isSessionBusy?.(sessionId)) || this.isAwaitingBgDrain(sessionId);
  }

  /** 等待当前全部宿主交付与公告异步任务收尾（场景测试与退出收尾用）。 */
  async flushHostDeliveries(): Promise<void> {
    while (this.deliveryChains.size > 0) {
      await Promise.allSettled([...this.deliveryChains.values()]);
    }
  }

  emit(raceId: string, event: RaceEvent): void {
    if (event.type !== 'race.sync') this.syncCoalescer.cancel(raceId);
    // Builder 会话创建/赛马收官时，把它的变更台账挂到主对话 —— 主对话的
    // 「文件变更」面板从此可看到并直接接受/回退赛马写入（同 cwd 才挂接）。
    if (event.type === 'race.role' && event.role === 'builder') this.linkBuilderToHost(raceId);
    if (event.type === 'race.eliminated') this.deliverEliminatedAnnouncement(raceId, event.role);
    // 赛马收官（完成/取消/人工放行统一发 race.done）：清掉本场角色会话
    // 可能残留的后台挂起标记；兜底补一次挂接并由主进程幂等交付结果卡与公告。
    if (event.type === 'race.done') {
      this.syncCoalescer.cancel(raceId);
      this.clearAwaitingBgDrain(raceId);
      this.linkBuilderToHost(raceId);
      this.deliverRaceDoneToHost(raceId, event);
    }
    const hasTarget = Boolean(this.target && !this.target.isDestroyed());
    const hasSubscribers = hasTarget || this.remoteEmitter !== undefined;
    const g = this.orchestrator.get(raceId);
    if (g) this.lastRevisionSent.set(raceId, g.revision ?? 0);
    const viewModel = hasSubscribers && g ? this.projector.projectNext(g, { includeBodies: true }) : undefined;
    const head = viewModel?.head ?? this.projector.nextHead(raceId, g?.revision ?? 0);
    const envelope: RaceEventEnvelope = {
      raceId,
      event,
      ts: this.nowMs(),
      producerEpoch: head.producerEpoch,
      seq: head.seq,
      revision: head.revision,
      ...(viewModel ? { viewModel } : {}),
    };
    if (hasTarget && this.target) {
      this.target.send(IPC.raceEvent, envelope);
    }
    this.remoteEmitter?.(raceId, event, envelope);
  }

  private handleRoleSessionDomainBatch(batch: readonly EngineEventEnvelope[]): void {
    if (batch.length === 0) return;
    let roleRaceBySession: Map<string, string> | undefined;
    for (const env of batch) {
      if (env.event.type === 'user.echo' && env.event.messageId) {
        this.orchestrator.onSteerConsumed(env.sessionId, env.event.messageId);
      } else if (env.event.type === 'steer.cancelled') {
        this.orchestrator.onSteerReturned(
          env.sessionId,
          env.event.messageId,
          env.event.reason === 'user' ? 'user' : 'engine',
        );
      }
      const t = env.event.type;
      const relevant =
        t === 'session.status' ||
        t === 'turn.started' ||
        t === 'turn.ended' ||
        t === 'text.delta' ||
        t === 'thinking.delta' ||
        t === 'tool.upsert' ||
        t === 'background.status' ||
        t === 'background.task.upsert' ||
        t === 'background.task.settled' ||
        t === 'background.task.lost' ||
        t === 'background.task.reset' ||
        t === 'background.tasks' ||
        t === 'error' ||
        t === 'session.contextLost';
      if (!relevant) continue;
      if (!roleRaceBySession) {
        roleRaceBySession = new Map<string, string>();
        for (const g of this.orchestrator.list()) {
          if (isTerminalStage(g.stage)) continue;
          for (const sid of Object.values(g.sessions)) {
            if (sid) roleRaceBySession.set(sid, g.id);
          }
        }
      }
      if (roleRaceBySession.size === 0) return;
      const raceId = roleRaceBySession.get(env.sessionId);
      if (!raceId) continue;
      const immediate =
        t === 'error' ||
        t === 'session.contextLost' ||
        (env.event.type === 'session.status' && env.event.status === 'error');
      this.syncCoalescer.schedule(raceId, { type: 'race.sync' }, immediate);
    }
  }

  private enqueueHostDelivery(raceId: string, task: () => Promise<void>): void {
    const prev = this.deliveryChains.get(raceId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task).finally(() => {
      if (this.deliveryChains.get(raceId) === next) this.deliveryChains.delete(raceId);
    });
    this.deliveryChains.set(raceId, next);
  }

  private deliverEliminatedAnnouncement(raceId: string, role: RaceRole): void {
    const g = this.orchestrator.get(raceId);
    const parentSessionId = g?.parentSessionId;
    if (!parentSessionId || !this.isHostDeliveryAllowed(parentSessionId)) return;
    const lang = mainLang();
    const label = raceRoleLabel(role, lang);
    const text =
      lang === 'en'
        ? `✂ Eliminated ${label} mid-race; remaining racers continue`
        : `✂ 赛马中已剔除${label}，剩余选手继续比赛`;
    this.enqueueHostDelivery(raceId, async () => {
      if (!this.isHostDeliveryAllowed(parentSessionId)) return;
      await (this.sessions as Partial<SessionPort>).appendSystemText?.(parentSessionId, text).catch((err) => {
        log.warn('race', 'announce eliminated failed', { raceId, role }, err);
      });
    });
  }

  private deliverRaceDoneToHost(raceId: string, event: Extract<RaceEvent, { type: 'race.done' }>): void {
    const g = this.orchestrator.get(raceId);
    const parentSessionId = g?.parentSessionId;
    if (!g || !parentSessionId || !this.isHostDeliveryAllowed(parentSessionId)) return;
    const outcome: RaceOutcome = raceOutcome(g) ?? (event.overridden ? 'overridden' : event.delivered ? 'delivered' : 'aborted');
    const receiptKey = `${g.id}:${g.finalPlanVersion}:${outcome}`;
    if (!this.orchestrator.recordDeliveryReceipt(raceId, receiptKey)) return;

    const lang = mainLang();
    const finalPlan = g.finalPlan;
    const prompt = g.prompt;
    const version = g.finalPlanVersion;
    const auditPassed = !!g.audit?.passed;
    const repairRound = g.repairRound;
    const delivered = event.delivered;
    const overridden = event.overridden;

    this.enqueueHostDelivery(raceId, async () => {
      if (!this.isHostDeliveryAllowed(parentSessionId)) return;
      const port = this.sessions as Partial<SessionPort>;
      const fallbackText = raceDoneAnnouncementText(prompt, version, outcome, lang);
      if (finalPlan) {
        const delivery = {
          delivered,
          overridden,
          auditPassed,
          repairRound,
          version,
          finalPlan,
        };
        let patched = false;
        try {
          patched = Boolean(await port.patchRaceResultCard?.({ sessionId: parentSessionId, raceId, delivery, lang }));
        } catch (err) {
          log.warn('race', 'patchRaceResultCard failed on done delivery', { raceId, parentSessionId }, err);
        }
        if (patched) {
          const followUpText =
            outcome === 'aborted'
              ? fallbackText
              : overridden
                ? lang === 'en'
                  ? `Race results delivered via manual override (final plan v${version}).`
                  : `赛马成果已人工放行交付（最终方案 v${version}）。`
                : delivered
                  ? lang === 'en'
                    ? `Reopened repair completed and passed audit; results delivered (final plan v${version}).`
                    : `赛马续修已完成并通过审计，已交付（最终方案 v${version}）。`
                  : lang === 'en'
                    ? `Reopened repair finished without passing audit (final plan v${version}).`
                    : `赛马续修结束，仍未通过审计（最终方案 v${version}）。`;
          await port.appendSystemText?.(parentSessionId, followUpText).catch((err) => {
            log.warn('race', 'append delivery follow-up announcement failed', { raceId, parentSessionId }, err);
          });
          return;
        }
        const engineText = buildRaceResultReport({ ...delivery, prompt }, lang);
        const raceResult = { raceId, prompt, ...delivery };
        try {
          const deliveryRes = await port.prompt?.(
            parentSessionId,
            engineText,
            undefined,
            undefined,
            this.nextId(),
            'auto',
            { raceResult },
          );
          if (
            deliveryRes &&
            typeof deliveryRes === 'object' &&
            'delivered' in deliveryRes &&
            deliveryRes.delivered === false &&
            !deliveryRes.persisted
          ) {
            await port.appendSystemText?.(parentSessionId, fallbackText).catch(() => undefined);
          }
          return;
        } catch (err) {
          log.warn('race', 'deliverRaceDoneToHost prompt failed, falling back to system announcement', { raceId, parentSessionId }, err);
        }
      }
      await port.appendSystemText?.(parentSessionId, fallbackText).catch((err) => {
        log.warn('race', 'announce done fallback failed', { raceId, parentSessionId }, err);
      });
    });
  }

  /** §4.1b：reopen 启动后同步把宿主结果卡交付态标回「继续修复中」。 */
  private patchHostCardReopened(raceId: string): void {
    const g = this.orchestrator.get(raceId);
    const parentSessionId = g?.parentSessionId;
    if (!g || !parentSessionId || g.stage === 'done' || !g.finalPlan) return;
    const lang = mainLang();
    const delivery = {
      delivered: false,
      overridden: false,
      reopened: true,
      auditPassed: !!g.audit?.passed,
      repairRound: g.repairRound,
      version: g.finalPlanVersion,
      finalPlan: g.finalPlan,
    };
    this.enqueueHostDelivery(raceId, async () => {
      if (!this.isHostDeliveryAllowed(parentSessionId)) return;
      const port = this.sessions as Partial<SessionPort>;
      await port.patchRaceResultCard?.({ sessionId: parentSessionId, raceId, delivery, lang }).catch((err) => {
        log.warn('race', 'patchRaceResultCard failed on reopen', { raceId, parentSessionId }, err);
      });
    });
  }

  persist(groups: RaceGroup[]): void {
    this.repo.save(groups);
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

  private isHostDeliveryAllowed(parentSessionId: string): boolean {
    if (this.deletingHosts.has(parentSessionId)) return false;
    const hasSession = (this.sessions as Partial<SessionPort>).hasSession;
    return typeof hasSession === 'function' ? hasSession.call(this.sessions, parentSessionId) : true;
  }

  /** 把指定赛马历任 Builder 会话挂到其宿主对话变更台账。 */
  private linkBuilderToHost(raceId: string): void {
    const g = this.orchestrator.get(raceId);
    const parentSessionId = g?.parentSessionId;
    if (!g || !parentSessionId || !this.isHostDeliveryAllowed(parentSessionId)) return;
    const ids = new Set<string>(g.builderSessions ?? []);
    if (g.sessions.builder) ids.add(g.sessions.builder);
    for (const sid of ids) {
      this.sessions.linkChanges(parentSessionId, sid);
    }
  }

  /** 启动时补齐历史赛马的 Builder 挂接（linkChanges 幂等，新赛马在
   *  builder 角色会话创建事件里即时挂接，不依赖这里的全量回填）。 */
  private backfillBuilderLinks(groups: RaceGroup[]): void {
    for (const g of groups) {
      if (!g.parentSessionId) continue;
      const ids = new Set<string>(g.builderSessions ?? []);
      if (g.sessions.builder) ids.add(g.sessions.builder);
      for (const sid of ids) {
        this.sessions.linkChanges(g.parentSessionId, sid);
      }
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
