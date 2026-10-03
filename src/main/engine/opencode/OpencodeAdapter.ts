/**
 * OpencodeAdapter — 每会话一个实例，驱动共享的 opencode serve（HTTP + SSE），
 * 把 opencode **v2** 事件流翻译为引擎无关的 `EngineEvent`。
 *
 * ## v1 → v2 协议替换（2026-09-30，真机探针 v2.0.20 原始帧佐证）
 *
 * 本文件**只支持 v2**（v1 对接已按用户决策整体替换）。v2 与 v1 的差异不是
 * 字段改名，而是分层重构：
 *
 *  1. **事件信封**：`{type, properties}` → `{id, created, type, data, location?, durable?}`；
 *     会话键 `properties.sessionID` → **`data.sessionID`**。
 *  2. **回合收尾**：`session.idle` → `session.execution.succeeded|failed|interrupted`。
 *     v1 的 `session.idle` 在 v2 schema 里**只存定义、全仓无发布点**（死事件），
 *     故**没有兼容窗口**，必须一次性改到位。
 *  3. **内容管线**：v1 的 `message.part.updated`（全量快照、自算增量）**整条消失**
 *     （它住在 v2 显式隔离的 `v1/` 兼容子树里，不在客户端实际收到的
 *     `ServerDefinitions` 中）。取而代之是**显式事件族**：
 *     `session.text.{started,delta,ended}` / `session.reasoning.*` /
 *     `session.tool.*` —— 且 delta 是**真增量**（不再需要按 partID 自算）。
 *  4. **prompt 异步**：`POST …/prompt` **不阻塞到回合结束**，返回 Inbox 条目；
 *     模型/agent 改为**会话级**端点（`/model`、`/agent`）。
 *  5. **权限**：`permission.asked` 载荷变 `{id, sessionID, action, resources[], …}`；
 *     应答 `POST …/permission/{requestID}/reply` body **`{decision}`**。
 *  6. **ask 面换机制**：v1 的 `/question/*` 已不在 v2 路由表 → **Form**
 *     （`form.created/replied/cancelled` + `POST …/form/{id}/reply` body `{answer}`）。
 *  7. **中断/压缩**：`/abort` → `/interrupt`；`/summarize`（必填模型）→ `/compact`（无参），
 *     并新增 `session.compaction.{started,delta,ended,failed}` 事件族。
 *  8. **子代理**：工具名 `task` → **`subagent`**；跑在**真子会话**里，事件自带子会话
 *     sessionID；父卡锚点 = `session.tool.progress` 的 `metadata.sessionID` /
 *     `session.created` 的 `parentID`；终态 `session.tool.success` 的
 *     `metadata.{sessionID,status}` + `<subagent state="…">` 文本。
 *  9. **计划面消失**：`todowrite` 进 v2 `REMOVED_TOOLS`、`/todo` 404、
 *     `todo.updated` 不存在 → 本引擎不再发射 plan.update。
 * 10. **原生注入消失**：`/sync/history` 与 `/sync/replay` 已从 v2 路由表移除（405）
 *     → `nativeInjectTransport()` 不再实现（回落文本种子重放）。
 * 11. **用量**：`session.usage.updated` 是**会话累计**（实测 101783 → 205393 → 205653）；
 *     `session.step.ended` 才是**逐步**值 —— 回合账必须用逐步值差分累计（红线 #3）。
 *
 * ## 与协议无关、逐字保留的 v1 时期设计
 * 回合活性看门狗 / server 崩溃收尾 / 启动 deadline / 后台账本（`BackgroundLedger`）/
 * 后台卡三处有证据收卡 / 回合用量逐步累计（`TurnUsageAccumulator`）/
 * `<think>` 内联二次分流（`ThinkSplitter`）/ 附件装配 / 额外目录预放行 / 命令清单拦截。
 */

import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  EngineEvent,
  OpencodeCatalog,
  PermissionMode,
  PermissionOptionView,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { normalizeErrorRaw, normalizeErrorStatus } from '@shared/errorDetail';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolCard, buildToolContent, syntheticCardId, type ToolCardOpts } from '../toolCard';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import { L } from '../../i18n';
import { inlineImageMime, isTextLikePath } from '../attachments';
import { ThinkSplitter } from '../thinkSplitter';
import { addBreakdown, breakdownOf, bucketsToBreakdown, snapshotFromBreakdown, TurnUsageAccumulator, type UsageBreakdown } from '../turnUsage';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { readCommandBody, substituteArgs } from '../../slash/slashService';
import type { OpencodeEventHub, OpencodeSseEvent } from './OpencodeEventHub';
import { OC_V2_ROUTES, looksLikeHtml, ocV2SessionRoute } from './opencodeProtocol';
import { opencodeFetchWithTimeout } from './opencodeHttp';
import type { OpencodeServerHost } from './OpencodeServerHost';
import type { OpencodeV2InjectTransport } from '../codec/opencodeCodec';

type Json = Record<string, unknown>;

/**
 * 权限应答三档 —— **同时是 UI optionId 与线上取值**：v2 的 `Permission.Reply`
 * 枚举就是 `"once" | "always" | "reject"`。
 */
type OcPermissionReply = 'once' | 'always' | 'reject';

/** v2 的子代理工具名（v1 叫 `task`，见 `v1-migration.bun.ts` 的 `RENAMED_TOOLS`）。 */
const SUBAGENT_TOOL = 'subagent';

/** 子代理卡视图：子会话自己的过程流挂到父卡上。
 *  **v2 起事件是真增量**（`session.text.delta` 带 `delta`），故不再需要 v1 的
 *  「按 partID 记录已发长度自算增量」。条目组装（seq / 环形窗口 / 尾沿节流 /
 *  结构事件时序 / 进度行 / 工具条目修补）仍在共享件 `SubagentStream` 里。 */
interface ChildSubagentView {
  toolCallId: string;
  /** 子代理自己的 `<think>` 分流器 —— 与主会话共用会在主/子文本交错时串台。 */
  splitter: ThinkSplitter;
  stream: SubagentStream;
  /** 子代理自报模型（`providerID/modelID`）—— 其 token 按它分账。 */
  model?: string;
  agentType?: string;
  /** 上一帧 `session.usage.updated` 的**累计**值 —— v2 该事件是累计，必须差分。 */
  lastUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** 该子代理是否已发过 `session.step.ended`（逐步值 = 回合账**唯一正源**）。
   *
   *  与父会话的 `hasStepUsage` 同款闸门，**子代理这条路原先漏了它** ——
   *  v2 实测每步 `step.ended` 之后紧跟一条**等值**的 `usage.updated`，其差分恰等于
   *  该步值，两条路径都 addRaw 会让第 2 步起每步计两遍（真机实测同一批调用：
   *  逐步 75120 + 差分 73360，回合结算 162766 ≈ 父自身 + 2×子代理）。
   *  有逐步值时累计差分只作**兜底**（子代理只发累计、从不发逐步时才用它）。 */
  sawStepUsage?: boolean;
}

export interface OpencodeAdapterOptions {
  cwd: string;
  /** 复合模型 id：`providerID/modelID`（空 = 首选 zen 免费模型）。 */
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 计划模式独立开关（与 permissionMode 正交）→ 会话级 agent 选择 plan/build。 */
  planMode?: boolean;
  /** Resume an existing opencode session (server-side persisted). */
  resumeSessionId?: string;
  /** 会话没有客户端历史时恢复失败静默降级。 */
  quietResumeFallback?: boolean;
  /** 无人值守（赛马角色会话）：自动批准权限、取消表单，防无人应答死锁。 */
  unattended?: boolean;
  /** 回合活性看门狗（分钟）：连续无 SSE 事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 多根工作区的其余根目录（走会话级 permission ruleset 预放行）。 */
  extraDirs?: string[];
  /** 全局子代理配置（OPENCODE_CONFIG_CONTENT 文本 + 指纹）；server 重启生效。 */
  subagentConfig?: { content: string; key: string };
}

/** plan 开关 → opencode agent（逐消息携带，与权限轴正交）。 */
function agentFor(plan: boolean): string {
  return plan ? 'plan' : 'build';
}

/** 权限选项现用现算 — 标签随当前界面语言（模块级常量会冻结启动时语言）。 */
function permissionOptions(): PermissionOptionView[] {
  return [
    { optionId: 'once', name: L('允许一次', 'Allow once'), kind: 'allow_once' },
    { optionId: 'always', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
    { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' },
  ];
}

/**
 * 已知且刻意不渲染的 v2 事件 —— 不进兼容审计（避免正常流量刷爆审计面板）。
 * 不在表内的事件一律进 `compatAudit`（版本漂移防御）。
 */
const KNOWN_IGNORED_SSE = new Set([
  // 目录刷新（由 hub 的目录级监听者消费，会话级投影无动作）
  'agent.updated', 'command.updated', 'skill.updated', 'model.updated', 'provider.updated',
  'integration.updated', 'plugin.updated', 'reference.updated', 'websearch.updated',
  'vcs.branch.updated', 'project.updated', 'config.updated', 'models-dev.refreshed',
  'credential.updated', 'credential.switched', 'lsp.updated',
  'mcp.status.changed', 'mcp.tools.changed', 'mcp.resources.changed',
  // 会话生命周期（本端不消费，属正常流量）
  'session.moved', 'session.renamed', 'session.metadata.updated', 'session.viewed',
  'session.agent.selected', 'session.model.selected', 'session.permissions', 'session.diff',
  'session.instructions.updated', 'session.message.content.updated',
  'session.inbox.delivery.changed', 'session.skill.activated',
  'session.revert.staged', 'session.revert.cleared', 'session.revert.committed',
  'session.shell.started', 'session.shell.ended', 'session.compacted', 'session.forked',
  'session.deleted', 'session.updated',
  'session.text.started', 'session.text.ended',
  'session.reasoning.started', 'session.reasoning.ended',
  'session.tool.input.delta', 'session.tool.input.ended',
  'session.inbox.enqueued',
  'session.instructions.updated',
  // 服务端连接握手 / 全局
  'server.connected', 'global.disposed', 'location.shutdown',
  // v2 回合内生命周期（**正常流量**，本端不投影：收尾只认 execution.succeeded/failed/
  // interrupted，逐步用量只认 step.ended）。缺了这几条会把高频正常事件刷进兼容审计，
  // 把审计面板淹掉、并让真正的协议漂移看不见（真机 e2e 实测，2026-09-30）。
  'session.execution.started', 'session.step.started', 'session.step.streamed',
  'session.step.failed', 'session.retry.scheduled',
  // 本端不应答的回执（自己发的 resolved 已就地发过）
  // 本端不应答的回执（自己发的 resolved 已就地发过）
  'permission.replied', 'form.cancelled',
]);

/** 工具卡构造 opts：opencode 现状不做标题清洗（与 v1 口径一致，行为等价）。 */
const TOOL_CARD_OPTS: ToolCardOpts = { cleanTitle: 'never' };

export class OpencodeAdapter implements EngineAdapter {
  /** v2 的 `capabilities.input` 是模态数组，PDF 以文档块进模型；
   *  Word/Excel 仍退化成路径附注，由客户端本地抽文本兜底。 */
  readonly nativeDocumentExtensions: ReadonlySet<string> = new Set(['.pdf']);

  /** catalog 能力元数据：attachment=false 或输入模态明确排除文件/PDF 时返回空集合。 */
  modelDocumentExtensions(): ReadonlySet<string> | undefined {
    const entry = this.entryOf(this.modelId);
    if (!entry) return undefined;
    if (entry.attachment === false) return new Set();
    const input = (entry.inputModalities ?? []).map((v) => v.toLowerCase());
    if (entry.attachment === true || input.some((v) => ['pdf', 'document', 'file', 'attachment'].includes(v))) {
      return new Set(['.pdf']);
    }
    return undefined;
  }

  private sessionID = '';
  private turnId = 0;
  private disposed = false;
  private modelId: string;
  private mode: PermissionMode;
  private plan: boolean;
  private catalog: OpencodeCatalog = { models: [], defaults: {} };
  private boundGen = -1;
  private hubUnsub: (() => void) | undefined;
  private dirUnsub: (() => void) | undefined;
  private hostExitUnsub: (() => void) | undefined;
  private turnDone: (() => void) | undefined;
  private readonly turnWatchdog: TurnWatchdog;
  private turnHadError = false;
  /** 用户主动点停止 → cancel() 置 true，finishTurn 据此区分 cancelled vs error。 */
  private cancelRequested = false;
  private turnStartedAt = 0;
  /** MiniMax-M3 等模型把 `<think>` 内联在 text 里（opencode 不拆），二次分流。 */
  private readonly splitter = new ThinkSplitter();
  /** 本回合最后一次已知的**会话累计** tokens（`session.usage.updated`）。
   *  只作上下文水位与兜底来源，**不直接当回合值**（红线 #3）。 */
  private turnTokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;
  /** 上一帧 session.usage.updated 的累计值（差分用）。 */
  private lastCumulative: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;
  /** 回合用量账：以 `session.step.ended` 的**逐步**值为准逐次入账。 */
  private readonly turnUsage = new TurnUsageAccumulator();
  /** 本回合是否已有逐步用量进账（决定收尾是否走累计差分兜底）。 */
  private hasStepUsage = false;
  private turnCost = 0;
  private readonly pendingPermissions = new Set<string>();
  /** 服务端命令名拦截表（小写 → 清单原始名）。 */
  private serverCommands = new Map<string, string>();
  /** 后台子代理挂起账本（共享件）。 */
  private readonly bg = new BackgroundLedger({
    emit: (s) => this.emit({ type: 'background.status', ...s }),
    log: (m, f) => log.info('engine.opencode', m, f),
  });
  /** 自发回合包络标记 + 细分。 */
  private spontaneous = false;
  private envelopeKind: 'task' | 'compact' | undefined;
  /** 子会话（子代理）订阅台账。 */
  private readonly childSessions = new Map<string, ChildSubagentView>();
  private readonly childUnsubs = new Map<string, () => void>();
  /** 已出卡的父 subagent callID（防重复开卡）。 */
  private readonly openedChildCards = new Set<string>();
  /** 后台卡台账（callID → 锚点）—— 收卡三处：终态事件 / 子会话终态 / server 进程更替。 */
  private readonly bgTaskCards = new Map<
    string,
    { desc: string | undefined; childId: string | undefined; turnId: number; settled: boolean }
  >();
  /** 工具名缓存（v2 的 called/success 带 name，progress 不带 —— 用它补齐）。 */
  private readonly toolNames = new Map<string, string>();
  /** 子会话 → 自报模型（**跨 releaseChild 存活**：终态帧常在子会话摘账之后到达，
   *  卡面模型徽标要从这里取；不随 childSessions 一起清）。 */
  private readonly childModels = new Map<string, string>();
  /** 子代理**卡面**累计用量（toolCallID → 已归一的量 + 真实调用数）。
   *  与 `childModels` 同款跨 `releaseChild` 存活 —— 父卡终态帧常在摘账之后到达。
   *  消费点：终态帧写 `content.subagent.stats.totalTokens`（后台子代理消耗在卡上可见，
   *  与「何时/是否入账」解耦）。 */
  private readonly childUsage = new Map<string, { b: UsageBreakdown; calls: number; model?: string }>();
  /** **未入账用量携带池**：父回合收尾后（`turnStartedAt = 0`）才到达的子代理用量。
   *
   *  旧实现当场**丢弃**（`log.warn('child step usage after turn ended — usage dropped')`），
   *  真机实测单次后台子代理 10 万级 token 直接蒸发（父回合权威累计不含它）。
   *  这里改为**携带**：复用回合账累加器（同一套归一与按模型分账），由
   *  `takeBackgroundUsage()` 取出后清空，交 `SessionManager` 冲进兜底台账
   *  （`usageCheckpointLedger` 是读侧认可的记账源，两个消费点同源）——
   *  **故「用户不再发下一轮」也不会丢**（冲账由子代理终态/回合收尾驱动）。
   *
   *  契约：**只存已归一的量**（`normalizeBreakdown` 对加法不成立，见 turnUsage.ts:129）。 */
  private readonly backgroundUsage = new TurnUsageAccumulator();
  /**
   * 引擎会**异步**确认 steer 真正被消费（`session.inbox.delivered`）→ 见 `steer()`。
   *
   * 置位后 `SessionManager` 不再「接受即回显」，而是等 `steer.confirmed`
   * （`SessionManager.steerInner` 的 confirmable 分支，60s 超时兜底仍在）。
   * 这也是「注入成功 ≠ 模型已看到」这条既有契约的落地：POST 200 只代表进了收件箱。
   */
  readonly steerConfirmable = true;
  /** 已投进引擎收件箱、尚未被消费的 steer：`inboxID` → 渲染层 messageId。
   *
   *  **锚点前置**（实测更优，2026-09-30）：`POST …/prompt` 接受客户端自带 `id`
   *  （只要求 `msg_` 前缀，不带前缀 400 拒；**回执精确回显该 id**）。故我们发出去之前
   *  就知道 inboxID —— 登记**先于**请求，`delivered` 早到也不会漏确认，原先为这一竞态
   *  准备的 `earlySteerAcks` 因此整体删除（少一个容器、少一条竞态路径）。
   *  引擎回执若换了 id（异常漂移），响应落地时**追加登记**兜底。 */
  private readonly pendingSteerAck = new Map<string, string>();
  /** 子会话 parentID 待用锚点（`session.created` announce；工具事件可能先到）。 */
  private readonly pendingChildIds = new Map<string, string>();
  /** 压缩卡片：起跑帧 id + 压缩前水位（契约要求 before → after 成对）。 */
  private compactionCardId = '';
  private compactionBefore: number | undefined;

  constructor(
    private readonly opts: OpencodeAdapterOptions,
    private readonly host: OpencodeServerHost,
    private readonly hub: OpencodeEventHub,
    private readonly emit: EngineEventSink,
  ) {
    this.modelId = opts.modelId ?? '';
    this.mode = opts.permissionMode ?? 'default';
    this.plan = opts.planMode === true;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.emit({ type: 'session.status', status: 'starting' });
    // 启动链路含多个 await 长阻塞阶段，且 UI 在 start() resolve 前停在「启动中」。
    // 若某一环挂起，由外层 deadline 兜底：超时杀掉进程，避免僵尸 serve 毒害后续会话。
    return withDeadline(this.startInner(), OPENCODE_START_DEADLINE_MS, () => {
      this.host.stop();
      return new Error(
        L(
          `opencode 启动超时（${OPENCODE_START_DEADLINE_MS / 1000}s），已重启服务，请重试`,
          `opencode startup timed out (${OPENCODE_START_DEADLINE_MS / 1000}s), server restarted - please retry`,
        ),
      );
    });
  }

  private async startInner(): Promise<{ engineSessionId: string }> {
    this.resetBackgroundLedger();
    await this.host.ensure(this.opts.subagentConfig);
    this.hostExitUnsub = this.host.onExit(() => this.handleHostExit());

    this.catalog = await this.host.getCatalog();

    // 恢复：opencode 会话服务端持久化，GET 验证存在即可续接。
    let sid = '';
    let resumed = false;
    if (this.opts.resumeSessionId) {
      const res = await this.api(ocV2SessionRoute(this.opts.resumeSessionId));
      if (res.ok) {
        sid = this.opts.resumeSessionId;
        resumed = true;
      } else if (!this.opts.quietResumeFallback) {
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(`会话恢复失败（HTTP ${res.status}），已新建会话继续`, `Session resume failed (HTTP ${res.status}) — started a new session to continue`),
        });
      }
    }
    if (!sid) sid = await this.createSession();
    this.sessionID = sid;
    if (resumed) await this.grantExtraDirs(sid);
    this.subscribe();

    // 模型合法性兜底：合法 slug 必含 '/'（providerID/modelID）——跨引擎 fork
    // 继承的旧引擎别名无 '/' 直接视为无效；catalog 可用时未命中条目也重置。
    const modelValid = this.modelId.includes('/') && (!this.catalog.models.length || !!this.entryOf(this.modelId));
    if (!modelValid) {
      const free = this.catalog.models.find((m) => m.providerID === 'opencode' && (m.costInput ?? 1) === 0);
      this.modelId = (free ?? this.catalog.models[0])?.slug ?? '';
    }
    this.emitModels();
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 服务端命令清单 → 斜杠面板「引擎命令」组 + prompt 拦截表。best effort。
    await this.refreshCommands().catch(() => undefined);
    // 恢复会话补推上下文水位（v2 resume 不回推 usage）。
    if (resumed) void this.backfillContextUsage();
    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.sessionID };
  }

  /** server 进程更替的统一处置（启动后与运行期共用）。 */
  private handleHostExit(): void {
    if (this.disposed) return;
    // server 进程更替 = 后台 job 全灭（job 是 server 进程内 fiber）。
    if (this.bg.alive > 0) this.bg.rollback();
    for (const [callId, meta] of [...this.bgTaskCards]) {
      this.bgTaskCards.delete(callId);
      if (meta.settled) continue;
      const card = buildToolCard(
        {
          turnId: meta.turnId,
          toolCallId: callId,
          status: 'canceled',
          content: buildToolContent({
            receipt: false,
            background: false,
            text: L('后台任务随引擎进程停止而中断', 'Background task interrupted: the engine process stopped'),
          }),
        },
        TOOL_CARD_OPTS,
      );
      if (card) this.emit(card);
    }
    if (this.turnDone) {
      // 回合进行中服务器停机 = 真错误。**必须带 code/transient**：① 瞬时故障
      //（下次发送自动重启续接），不带则文案里的「中断」命中终态黑名单→永不重试；
      // ② turnError 是单槽，看门狗强杀路径也会走到这里，不带标记会覆盖掉那条。
      this.emit({
        type: 'error',
        source: 'engine',
        code: 'server-exited',
        transient: true,
        message: L('opencode server 进程退出，当前回合中断（下次发送自动重启续接）', 'opencode server exited — current turn interrupted (auto-restarts on next send)'),
      });
      this.emit({ type: 'session.status', status: 'error', detail: 'server-exited' });
      this.finishTurn(this.cancelRequested ? 'cancelled' : 'error');
    } else {
      this.emit({ type: 'session.status', status: 'closed', detail: 'server-stopped' });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // 携带池里若还有未冲账的后台子代理用量 → **如实记审计 + 告警**（绝不静默）：
    // 调用方应在 dispose 前 `takeBackgroundUsage()` 冲进台账（SessionManager 的
    // close/rehome/退出三条路都这么做）；走到这里还有残量，说明那条路没接上，
    // 这笔量会随对象消失 —— 用户在「引擎兼容性诊断」里能看到它，而不是凭空少一截。
    const leftover = this.backgroundUsage.peek();
    if (leftover && (leftover.inputTokens || leftover.outputTokens || leftover.cachedInputTokens)) {
      compatAudit.record(
        'opencode',
        'usage-dropped',
        `background subagent usage dropped at dispose: in=${leftover.inputTokens} out=${leftover.outputTokens} cached=${leftover.cachedInputTokens}`,
        leftover,
      );
      log.warn('engine.opencode', 'background usage dropped at dispose (not flushed to ledger)', {
        inputTokens: leftover.inputTokens,
        outputTokens: leftover.outputTokens,
        cachedInputTokens: leftover.cachedInputTokens,
      });
    }
    this.hubUnsub?.();
    this.hubUnsub = undefined;
    this.dirUnsub?.();
    this.dirUnsub = undefined;
    for (const childId of [...this.childSessions.keys()]) this.releaseChild(childId, { flushTail: false });
    for (const unsub of this.childUnsubs.values()) unsub();
    this.childUnsubs.clear();
    this.childSessions.clear();
    this.openedChildCards.clear();
    this.bgTaskCards.clear();
    this.childModels.clear();
    this.childUsage.clear();
    this.pendingSteerAck.clear();
    this.pendingChildIds.clear();
    this.hostExitUnsub?.();
    this.hostExitUnsub = undefined;
    this.pendingPermissions.clear();
    this.turnWatchdog.disarm();
    this.turnDone?.();
    this.turnDone = undefined;
    // 共享 server 不杀 —— host 生命周期由主进程退出流程管理。
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    await this.ensureLive();
    // 服务端已知命令拦截：server 不解析 prompt 文本里的斜杠（TUI 职责），
    // 命中清单即改走原生命令端点（命令名回贴清单原始名 — 服务端精确匹配）。
    const slash = /^\/([A-Za-z0-9][\w:./-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (slash) {
      const hit = this.serverCommands.get(slash[1]!.toLowerCase());
      if (hit) {
        await this.command(hit, (slash[2] ?? '').trim(), attachments, undefined, undefined, effort);
        return;
      }
    }
    const { files, pathNotes } = this.buildAttachments(attachments);
    let full = text;
    if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');

    // v2 的 prompt body：`{text, files?, agents?, skills?, …}`（必填 text）。
    // 模型与 agent 是**会话级**（v2 把二者从 prompt body 移出），故发送前同步。
    const body: Json = { text: full };
    if (files.length) body.files = files;
    await this.syncSessionSelection(effort);
    await this.runTurn(ocV2SessionRoute(this.sessionID, 'prompt'), body);
  }

  /**
   * **原生回合内插话**（v2 Inbox：`delivery:"steer"`）。
   *
   * v2 把「排队 / 插话」做成了**投递方式**而不是两个端点：仍是 `POST …/prompt`，
   * 但带 `delivery:"steer"` 时该输入会在**当前回合的下一个步边界**被消费
   * （真机实测：投递 +7.3s、被消费 +22.0s、回合收尾 +49.0s，且 `turn.ended` 只一次
   * —— 即同一回合内插话，不是排队到下一轮）。响应体是 Inbox 条目，其 `id` 就是
   * 随后 `session.inbox.delivered` 里的 `inboxID` → 天然的确认锚点。
   *
   * 与 `prompt()` 的关键差异：**绝不建回合**（不走 `runTurn`）。steer 属于**当前**
   * 回合，新起回合会把它的内容、用量与收尾都挂到错误的回合上。
   *
   * 返回 `false` = 没注入（无在途回合、通道失败、或引擎拒绝）→ 调用方按既有语义
   * 降级为「插队到队首 / 空闲则直接发送」，与「不支持 steer」的路径完全一致。
   */
  async steer(text: string, attachments?: string[], messageId?: string): Promise<boolean> {
    // 无在途回合就没有可注入的对象（调用方据此降级）——与 codex 同款前置判据。
    if (!this.turnDone) return false;
    // **客户端自带 id（锚点前置）**：实测（v2.0.20）回执精确回显该 id，且只要求
    // `msg_` 前缀（不带前缀 → 400 `Expected a string starting with "msg_"`）。
    // 于是 inboxID 在**任何 await 之前**就已确定：登记先行 ⇒ `delivered` 无论多早到
    // （同一批 SSE 先于 await 恢复被处理）都能命中，无需「回执早到」兜底容器。
    const engineId = messageId ? `msg_${stripMsgPrefix(messageId)}` : undefined;
    if (engineId) {
      this.pendingSteerAck.set(engineId, messageId!);
      this.trimSteerAcks();
    }
    try {
      // `ensureLive()` 失败（引擎换届/会话建不出来）也走 false：`steer` 的契约是
      // **布尔**（调用方按「不支持」同款降级），抛出去会让渲染层多一条未捕获路径。
      await this.ensureLive();
    } catch (err) {
      log.warn('engine.opencode', 'steer aborted: runtime not live', { sessionId: this.sessionID, message: errMsg(err) });
      compatAudit.record('opencode', 'rejected-method', 'session/prompt(delivery=steer)', `运行时就绪失败：${errMsg(err)}`);
      return false;
    }
    const { files, pathNotes } = this.buildAttachments(attachments);
    let full = text;
    if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
    const body: Json = { text: full, delivery: 'steer' };
    if (files.length) body.files = files;
    if (engineId) body.id = engineId;
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.api(
        ocV2SessionRoute(this.sessionID, 'prompt'),
        { method: 'POST', body: JSON.stringify(body) },
        // steer 的**假阴性代价是重复消息**（超时 → false → 调用方降级排队 → 同文本
        // 再发一次），而实测该 POST 在 +7.3s 才返回（真机 v2.0.20，串行限流下更慢），
        // 控制面 15s 预算只有 ~2x 余量 → 单独放宽到 60s。
        STEER_POST_TIMEOUT_MS,
      );
    } catch (err) {
      // 超时/网络异常**无法区分**「没送到」与「已入收件箱但响应丢了」。返 false 会让
      // 调用方降级排队（可能重复投递一次），故如实记审计 —— 用户至少能在诊断面板
      // 看到「这次引导结果不确定」，而不是静默重复。
      log.warn('engine.opencode', 'steer channel failed', { sessionId: this.sessionID, message: errMsg(err) });
      compatAudit.record('opencode', 'rejected-method', 'session/prompt(delivery=steer)', `通道异常（结果不确定）：${errMsg(err)}`);
      return false;
    }
    if (!res.ok) {
      // **409 = 这条 id 此前已成功投递过**（真机实证 2026-10-01）：
      // `{"_tag":"ConflictError","message":"Prompt message ID conflicts with an existing
      // durable record: msg_…"}`。id 命名空间是**按项目(cwd)持久**的（换会话复用同 id 也 409，
      // 同会话重投同样 409；实测与 id 格式无关，只与「是否用过」有关）。
      //
      // 语义后果：这不是「引擎拒绝了这次引导」，而是「你要投的这条**已经在里面了**」——
      // 最典型的来路正是**上一次 steer 超时/响应丢失后的重试**（`api()` 超时只断了客户端
      // socket，服务端其实已入队）。故此时必须按**已投递**处理：
      // 返 true（别让调用方降级排队 → 否则同一段文本会被再发一次），并保留待确认登记
      // （真正的确认仍由 `session.inbox.delivered` 给出，超时兜底照旧）。
      // 只有当**不是我们自己的 id**时才可能是真冲突 —— 那属于异常，照旧记审计。
      if (res.status === 409 && engineId) {
        log.warn('engine.opencode', 'steer id already admitted — treating as delivered', {
          sessionId: this.sessionID,
          inboxId: engineId,
        });
        return true;
      }
      // 404 = 会话刚被关掉/换代（预期竞态，调用方降级即可，不污染审计面板）；
      // 其余一律上审计表 —— codex 的教训：字段名错会让原生引导**从未生效**却不报错。
      log.warn('engine.opencode', 'steer rejected by engine', { sessionId: this.sessionID, status: res.status });
      if (res.status !== 404) {
        compatAudit.record('opencode', 'rejected-method', 'session/prompt(delivery=steer)', `HTTP ${res.status}`);
      }
      return false;
    }
    // v2 的响应统一包在 `data` 里（`{"data":{"id":"msg_…"}}`）；同文件既有读法
    // 一律 `data.id ?? id` 双兼容，这里照办（真机实测形状见本方法注释）。
    const j = res.json as Json | undefined;
    const inner = (j?.data ?? {}) as Json;
    const inboxId = firstString(inner.id, j?.id);
    // **回执里的 `delivery` 是引擎对本次输入的裁决**：若它把 steer 降级成 queue，
    // 这条要到下一轮才被消费（甚至一直不被消费）——此时必须如实返 false 让调用方
    // 走「插队到队首」降级，而不是标「引导中」白等 60s 超时兜底。
    const delivery = firstString(inner.delivery, j?.delivery);
    if (delivery && delivery !== 'steer') {
      log.warn('engine.opencode', 'steer downgraded by engine', { sessionId: this.sessionID, delivery, inboxId });
      compatAudit.record('opencode', 'protocol-mismatch', 'session/prompt(delivery=steer)', `引擎降级为 delivery=${delivery}`);
      return false;
    }
    if (inboxId) {
      // 正常情况下与发出去的一致（已在请求前置登记）；不一致 = 引擎换了 id，追加登记
      // 兜底并留痕（否则这次 steer 永远等不到确认，只能靠 60s 超时）。
      if (inboxId !== engineId) {
        this.pendingSteerAck.set(inboxId, messageId ?? inboxId);
        this.trimSteerAcks();
        if (engineId) {
          compatAudit.record('opencode', 'protocol-mismatch', 'session/prompt(delivery=steer)', `回执 id 与请求 id 不一致（${engineId} → ${inboxId}）`);
        }
      }
    } else if (!engineId) {
      // 只有**我们没给 id** 时才可能是协议漂移（给了 id 就不依赖回执回显）。
      compatAudit.record('opencode', 'protocol-mismatch', 'session/prompt(delivery=steer)', 'response carries no inbox id');
    }
    return true;
  }

  /** 待确认登记的上界：引擎既不消费也不取消时（丢事件/被丢弃）不留无界内存。
   *  超限丢最旧的（Map 保持插入序）—— 只影响「迟迟不确认」的老 steer，
   *  `SessionManager` 侧仍有 60s 超时兜底回显。 */
  private trimSteerAcks(): void {
    while (this.pendingSteerAck.size > MAX_PENDING_STEER_ACKS) {
      const oldest = this.pendingSteerAck.keys().next().value;
      if (oldest === undefined) break;
      this.pendingSteerAck.delete(oldest);
    }
  }

  /** 引擎确认「这条 steer 真的被消费了」（`session.inbox.delivered`）→ 发 `steer.confirmed`。
   *
   *  登记已在**发请求前**完成（锚点前置），故这里只认「我们自己投过的 id」——
   *  引擎对**每条** inbox 条目都会发 delivered（普通提问也有），不认 id 就会误报。 */
  private ackSteer(inboxId: string): void {
    if (!this.pendingSteerAck.has(inboxId)) return;
    this.confirmSteer(inboxId);
  }

  /** 引擎**取消**了这条输入（`session.inbox.cancelled`：用户撤回 / 回合收尾时被丢弃）。
   *  消掉待确认登记 —— 绝不能让它再被当成「已消费」回显：模型其实没看到，
   *  而 `SessionManager` 的 60s 超时兜底会无条件回显一条 user 气泡（假报已送达）。
   *  这里如实记审计，让「引导没进去」在诊断面板可见。 */
  private cancelSteer(inboxId: string): void {
    const messageId = this.pendingSteerAck.get(inboxId);
    const known = this.pendingSteerAck.delete(inboxId);
    // 不是我们投的（普通提问也会被取消）→ 正常流量，不记账。
    if (!known) return;
    compatAudit.record(
      'opencode',
      'rejected-method',
      'session/prompt(delivery=steer)',
      `引擎取消该输入（inboxID=${inboxId}${messageId ? `, messageId=${messageId}` : ''}）—— 未进入模型`,
    );
    log.warn('engine.opencode', 'steer cancelled by engine (never delivered)', { messageId, inboxId });
  }

  private confirmSteer(inboxId: string): void {
    const messageId = this.pendingSteerAck.get(inboxId);
    if (!messageId) return;
    this.pendingSteerAck.delete(inboxId);
    this.emit({ type: 'steer.confirmed', turnId: this.turnId, messageId });
    log.info('engine.opencode', 'steer confirmed by engine', { messageId, inboxId });
  }

  /** 原生斜杠命令回合：`POST /api/session/{id}/command`（body 必填 `name` + `text`）。 */
  async command(
    name: string,
    args: string,
    attachments?: string[],
    path?: string,
    isSkill?: boolean,
    effort?: string,
  ): Promise<void> {
    await this.ensureLive();
    // 服务端清单缺项（会话启动后新增的文件 / GET /command 曾失败）→ 客户端
    // 展开兜底：命令 = 模板 $ARGUMENTS 代入；技能 = 全文 + base dir 提示。
    if (!this.serverCommands.has(name.toLowerCase()) && path) {
      log.info('session', 'opencode command fallback: client-side expansion', { name });
      const raw = await readCommandBody(path);
      const text = isSkill
        ? [
            `请严格按以下技能文件 ${path} 的说明执行任务（其中的相对路径以 ${dirname(path)} 为基准解析）：`,
            '',
            raw,
            '',
            args ? `任务输入：${args}` : '（无附加输入，按技能默认流程执行。）',
          ].join('\n')
        : substituteArgs(raw, args);
      const { files, pathNotes } = this.buildAttachments(attachments);
      let full = text;
      if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
      const body: Json = { text: full };
      if (files.length) body.files = files;
      await this.syncSessionSelection(effort);
      await this.runTurn(ocV2SessionRoute(this.sessionID, 'prompt'), body);
      return;
    }
    await this.syncSessionSelection(effort);
    const { files, pathNotes } = this.buildAttachments(attachments);
    const body: Json = { name, text: args };
    if (files.length) body.files = files;
    if (pathNotes.length) body.text = (args ? args + '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
    await this.runTurn(ocV2SessionRoute(this.sessionID, 'command'), body);
  }

  /**
   * 发送前的**会话级**选择同步（v2 把模型与 agent 从 prompt body 移出）。
   *
   * 失败**显式记审计**而不是静默：静默失败会让界面显示 A 模型、实际跑 B 模型
   * （与「禁静默吞错」红线一致）。不阻断发送 —— 服务端可能仍按既有选择跑。
   */
  private async syncSessionSelection(effort?: string): Promise<void> {
    if (!this.sessionID) return;
    const { providerID, modelID } = this.parseModel();
    if (providerID && modelID) {
      const ref: Json = { id: modelID, providerID };
      if (effort) ref.variant = effort;
      const res = await this.api(ocV2SessionRoute(this.sessionID, 'model'), {
        method: 'POST',
        body: JSON.stringify({ model: ref }),
      });
      if (!res.ok) compatAudit.record('opencode', 'rejected-method', 'POST /api/session/:id/model', `HTTP ${res.status}`);
    }
    const agentRes = await this.api(ocV2SessionRoute(this.sessionID, 'agent'), {
      method: 'POST',
      body: JSON.stringify({ agent: agentFor(this.plan) }),
    });
    if (!agentRes.ok) compatAudit.record('opencode', 'rejected-method', 'POST /api/session/:id/agent', `HTTP ${agentRes.status}`);
  }

  /**
   * 附件装配 → v2 的 `PromptInput.FileAttachment[]`：`{uri, name?}`。
   *
   * v1 是 `{type:'file', mime, url, filename}` 且 mime 由客户端判定；v2 改为
   * **URI 引用**（不再内联 base64），mime 由服务端按 URI 自行嗅探 —— 故这里
   * 只给 `uri` + `name`，只保留「该不该发原生附件」这一层判定。
   */
  private buildAttachments(attachments?: string[]): { files: Json[]; pathNotes: string[] } {
    const files: Json[] = [];
    const pathNotes: string[] = [];
    for (const path of attachments ?? []) {
      const name = basename(path);
      const uri = pathToFileURL(path).href;
      if (inlineImageMime(path) || isTextLikePath(path) || /\.pdf$/i.test(path)) files.push({ uri, name });
      else pathNotes.push(path);
    }
    return { files, pathNotes };
  }

  /** 恢复既有会话后补推一帧真实上下文水位（ContextRing 免等首个回合）。
   *  用 `GET /api/session/{id}` 的会话累计 tokens（形状比 /context 稳定）。
   *  fire-and-forget：任何失败静默降级只记 debug，绝不影响 resume 主流程。 */
  private async backfillContextUsage(): Promise<void> {
    try {
      const res = await this.api(ocV2SessionRoute(this.sessionID));
      if (!res.ok) {
        log.debug('engine.opencode', 'resume usage backfill skipped (fetch failed)', { status: res.status });
        return;
      }
      const data = (res.json as Json | undefined)?.data as Json | undefined;
      const tokens = data?.tokens as Json | undefined;
      if (!tokens) return;
      const t = tokensOf(tokens);
      const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
      if (used <= 0 || this.disposed) return;
      this.turnTokens = t;
      this.lastCumulative = t;
      this.emit({ type: 'usage.update', used, size: this.entryOf(this.modelId)?.contextWindow ?? 0 });
    } catch (err) {
      log.debug('engine.opencode', 'resume usage backfill failed — skipped', { err: errMsg(err) });
    }
  }

  /** 服务端命令清单：`GET /api/command` → commands.update + 拦截表。 */
  private async refreshCommands(): Promise<void> {
    const res = await this.api(OC_V2_ROUTES.commands);
    if (!res.ok) return;
    const rows = Array.isArray(res.json)
      ? (res.json as Json[])
      : (((res.json as Json | undefined)?.data as Json[] | undefined) ?? []);
    if (!Array.isArray(rows)) return;
    const commands = rows
      .map((c) => ({ name: String(c.name ?? ''), description: c.description == null ? undefined : String(c.description) }))
      .filter((c) => c.name);
    this.serverCommands = new Map(commands.map((c) => [c.name.toLowerCase(), c.name]));
    if (commands.length) this.emit({ type: 'commands.update', commands });
  }

  /**
   * 共享回合生命周期。
   *
   * **v2 关键差异**：`POST …/prompt` 与 `…/command` **立即返回 Inbox 条目**
   * （实测 4.5s 内返回，不阻塞到回合结束）。故 HTTP 响应**更不是**收尾信号 ——
   * 回合收尾一律等 `session.execution.*`。
   */
  private async runTurn(path: string, body: Json): Promise<void> {
    if (this.spontaneous) this.closeSpontaneousTurn();
    const turnId = ++this.turnId;
    this.turnHadError = false;
    this.cancelRequested = false;
    this.splitter.reset();
    this.turnTokens = undefined;
    this.lastCumulative = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
    this.turnStartedAt = Date.now();
    this.toolNames.clear();
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.bg.drain();

    try {
      const done = new Promise<void>((resolve) => {
        this.turnDone = resolve;
      });
      this.turnWatchdog.arm();
      void this.api(path, { method: 'POST', body: JSON.stringify(body) })
        .then((res) => {
          if (!res.ok) {
            this.reportTurnChannelFailure(turnId, 'engine', L(`发送失败 (HTTP ${res.status})`, `Send failed (HTTP ${res.status})`));
          }
        })
        .catch((err) => {
          this.reportTurnChannelFailure(turnId, 'client', `${L('发送失败', 'Send failed')}: ${errMsg(err)}`);
        });
      await done;
    } finally {
      this.turnWatchdog.disarm();
      this.turnDone = undefined;
      if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  /** prompt/command 通道失败：回合成败由 `session.execution.*` 单独决定，POST
   *  通道只是错误通道。真失败由 execution.failed / turnWatchdog / host.onExit
   *  三路独立兜底（各自都会 finishTurn）。仅留 debug 日志。 */
  private reportTurnChannelFailure(turnId: number, source: 'engine' | 'client', message: string): void {
    log.debug('engine.opencode', 'prompt POST channel failed — ignored (execution events own turn end)', {
      turnId,
      sessionId: this.sessionID,
      source,
      message,
    });
  }

  /** 看门狗火灾 = server 连续 min 分钟无本会话 SSE 事件。interrupt fire-and-forget。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.turnDone) return;
    log.warn('engine.opencode', 'turn watchdog fired — no SSE activity', { idleMin: min, turnId: this.turnId, sessionId: this.sessionID });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`opencode 回合无响应（${min} 分钟无活动），已发送中断信号`, `opencode turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    void this.sendInterrupt().catch(() => undefined);
  }

  /** 重启共享 serve 进程：host 懒重启 + 会话服务端持久化（ensureLive 原 id 续接）。 */
  private onTurnWatchdogKill(): void {
    if (!this.turnDone) return;
    log.warn('engine.opencode', 'interrupt failed to recover the turn — restarting shared opencode server', { sessionId: this.sessionID });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('opencode 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'opencode interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.host.stop();
  }

  async cancel(): Promise<void> {
    if (!this.sessionID) return;
    this.cancelRequested = true;
    // 挂起权限先拒掉：interrupt 停回合后若还挂着 permission，服务端可能继续等应答。
    for (const requestId of [...this.pendingPermissions]) this.answerPermission(requestId);
    await this.sendInterrupt();
  }

  /** 裸中断：`POST /api/session/{id}/interrupt`（v2；v1 是 `/abort`）。 */
  private async sendInterrupt(): Promise<void> {
    if (!this.sessionID) return;
    await this.api(ocV2SessionRoute(this.sessionID, 'interrupt'), { method: 'POST' });
  }

  async setModel(modelId: string): Promise<void> {
    // 下一次 prompt 生效（会话级切换在 syncSessionSelection 统一做）。
    this.modelId = modelId;
    this.emitModels();
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    this.emit({ type: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 切到 auto/yolo 时自动应答所有挂起的权限请求（纯权限轴行为）。
    if (mode === 'auto' || mode === 'yolo') {
      for (const id of [...this.pendingPermissions]) {
        this.answerPermission(id, mode === 'yolo' ? 'always' : 'once');
      }
    }
  }

  /** plan 轴独立开关：下条 prompt 前的 syncSessionSelection 生效；权限档原样保留。 */
  async setPlanMode(active: boolean): Promise<void> {
    this.plan = active;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  /**
   * 权限 / 表单应答。
   *
   * UI optionId **就是**线上取值（`once|always|reject`），v2 的 `Permission.Reply`
   * 枚举与之一致 —— 但**端点与 body 形状都变了**：
   *   v1: `POST /session/{id}/permissions/{permissionID}` body `{response}`
   *   v2: `POST /api/session/{id}/permission/{requestID}/reply` body `{decision}`
   *
   * 表单（v2 的 ask 面）：requestId 前缀 `frm_` 走 `…/form/{formID}/reply`
   * body `{answer: Record}`；拒绝走 `DELETE …/form/{formID}`。
   */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    this.turnWatchdog.resume();
    if (requestId.startsWith('frm_')) {
      this.answerForm(requestId, optionId, note);
      return;
    }
    const decision: OcPermissionReply =
      optionId === 'always' ? 'always' : optionId === 'reject' || optionId === undefined ? 'reject' : 'once';
    this.pendingPermissions.delete(requestId);
    this.emit({ type: 'permission.resolved', requestId, optionId: optionId ?? 'reject', note });
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
    void this.api(ocV2SessionRoute(this.sessionID, `permission/${encodeURIComponent(requestId)}/reply`), {
      method: 'POST',
      body: JSON.stringify(note ? { decision, message: note } : { decision }),
    }).catch(() => undefined);
  }

  /** v2 Form 应答：`{answer: {<fieldKey>: value}}`；无选项（拒绝）= DELETE 取消整单。 */
  private answerForm(formId: string, optionId?: string | string[], note?: string): void {
    const route = ocV2SessionRoute(this.sessionID, `form/${encodeURIComponent(formId)}`);
    const noteText = note?.trim();
    // ⚠ 判据必须是「**既无 note 也无选项**」才算取消：只按 `optionId === undefined`
    // 判会把「用户在提问卡上敲了自定义回答、没选任何预设项」当成取消整单 ——
    // 用户以为答了、引擎收到取消（2026-10-01 实测；与桌面 PermissionSheet 的
    // dsh 白名单漏项属同一缺陷类：自由文本这条通道没被单独立面钉住）。
    if (!noteText && optionId === undefined) {
      void this.api(route, { method: 'DELETE' }).catch(() => undefined);
      return;
    }
    // 表单字段 key 由服务端定；未拿到字段清单时按保留键 `value` 提交
    // （自由文本回答进 note，选项回答进 optionId）。
    const answer: Record<string, unknown> = { value: noteText ?? (Array.isArray(optionId) ? optionId : optionId) };
    void this.api(`${route}/reply`, { method: 'POST', body: JSON.stringify({ answer }) }).catch(() => undefined);
  }

  /** Native fork（服务端复制历史）— sidechat 直接续接。
   *  v2 路径同名但**响应换了信封**（`{data:{id}}`，v1 是裸 `{id}`）。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    try {
      const res = await this.api(ocV2SessionRoute(this.sessionID, 'fork'), { method: 'POST', body: '{}' });
      if (!res.ok) {
        compatAudit.record('opencode', 'rejected-method', 'POST /api/session/:id/fork', `HTTP ${res.status}`);
        return null;
      }
      const j = res.json as Json | undefined;
      const id = String((j?.data as Json | undefined)?.id ?? j?.id ?? '');
      return id ? { engineSessionId: id } : null;
    } catch {
      return null;
    }
  }

  /** Native compaction：`POST /api/session/{id}/compact`（v2 无参；v1 是
   *  `/summarize` 且必填 providerID/modelID）。进度经 `session.compaction.*` 事件族。 */
  async compact(): Promise<void> {
    await this.ensureLive();
    const res = await this.api(ocV2SessionRoute(this.sessionID, 'compact'), { method: 'POST', body: '{}' });
    if (!res.ok) {
      this.emit({
        type: 'error',
        source: 'engine',
        message: L('压缩失败 (HTTP ' + res.status + ')', 'Compaction failed (HTTP ' + res.status + ')'),
      });
      return;
    }
    // 压缩是**异步 Inbox 项** —— 起跑帧在此发，收尾由 compaction.ended/failed 驱动
    //（契约：压缩卡必须成对，且不做成 text.delta 混入正文）。
    this.compactionBefore = this.contextUsed();
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: (this.compactionCardId = syntheticCardId('compact')),
        title: L('正在压缩上下文', 'Compacting context'),
        toolKind: 'compact',
        status: 'in_progress',
      },
      TOOL_CARD_OPTS,
    );
    if (card) this.emit(card);
  }

  // -------------------------------------------------------------- events

  /** 子代理父卡开启（幂等）。 */
  private openChildCard(callId: string, toolName: string, description: string | undefined, input: Json): void {
    if (this.openedChildCards.has(callId)) return;
    this.openedChildCards.add(callId);
    const opened = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: callId,
        title: description?.trim() || firstString(input.agent, input.subagent_type, toolName),
        toolName,
        toolKind: 'task',
        status: 'in_progress',
      },
      TOOL_CARD_OPTS,
    );
    if (opened) this.emit(opened);
  }

  /** 子会话订阅（幂等）。 */
  private subscribeChild(childSessionId: string, toolCallId: string, agentType?: string): void {
    if (this.childSessions.has(childSessionId)) return;
    const view: ChildSubagentView = {
      toolCallId,
      splitter: new ThinkSplitter(),
      stream: new SubagentStream({ emit: (frame) => this.emitChildProgress(toolCallId, frame) }),
      agentType,
    };
    this.childSessions.set(childSessionId, view);
    this.pendingChildIds.delete(childSessionId);
    this.childUnsubs.set(
      childSessionId,
      this.hub.subscribe(this.opts.cwd, childSessionId, (evt) => this.onChildSse(childSessionId, view, evt)),
    );
    log.info('engine.opencode', 'subscribed child session for subagent transcript', { childSessionId, toolCallId });
  }

  /** 子会话收摊唯一出口：冲刷尾段 → 退订 → 摘账。幂等。 */
  private releaseChild(childId: string, opts?: { flushTail?: boolean }): void {
    const view = this.childSessions.get(childId);
    if (!view) {
      this.childUnsubs.get(childId)?.();
      this.childUnsubs.delete(childId);
      return;
    }
    if (opts?.flushTail !== false) {
      for (const seg of view.splitter.flush()) {
        this.pushChildSeg(view, seg.kind === 'thinking' ? 'think' : 'text', seg.text);
      }
      view.stream.flushIfDirty();
    }
    view.stream.cancel();
    this.childUnsubs.get(childId)?.();
    this.childUnsubs.delete(childId);
    this.childSessions.delete(childId);
    // 子会话终态 = 引擎自证子代理真的停了 → 后台卡在此收（completed）。
    if (!this.disposed) {
      const meta = this.bgTaskCards.get(view.toolCallId);
      if (meta && !meta.settled) {
        meta.settled = true;
        this.bg.settle({ key: view.toolCallId, title: meta.desc, onUnderflow: 'ignore' });
        const subagentMeta = this.subagentMetaFor(view.toolCallId, childId);
        const card = buildToolCard(
          {
            turnId: meta.turnId,
            toolCallId: view.toolCallId,
            title: meta.desc?.trim() || SUBAGENT_TOOL,
            toolName: SUBAGENT_TOOL,
            toolKind: 'task',
            status: 'completed',
            content: buildToolContent({
              text: L('子代理已结束（结果随后自动汇报）', 'Subagent finished (result follows)'),
              // 终态收卡是**卡面消耗**最后的上车点（此后子会话摘账）——必须带上，
              // 否则 background 子代理的 stats 永远只在 tool.success 路径才出现。
              ...(Object.keys(subagentMeta).length ? { subagent: subagentMeta } : {}),
            }),
          },
          TOOL_CARD_OPTS,
        );
        if (card) this.emit(card);
      }
    }
  }

  /** 子会话事件 → 父卡过程流。v2 事件族与主会话同形（sessionID 是子会话）。 */
  private onChildSse(childSessionId: string, view: ChildSubagentView, evt: OpencodeSseEvent): void {
    if (this.childSessions.get(childSessionId) !== view) return; // 陈旧 listener
    const d = (evt.data ?? {}) as Json;
    switch (evt.type) {
      // ---- 文本 / 推理：v2 是**真增量**，直接转发 ----
      case 'session.text.delta': {
        const delta = String(d.delta ?? '');
        if (!delta) return;
        for (const seg of view.splitter.push(delta)) {
          this.pushChildSeg(view, seg.kind === 'thinking' ? 'think' : 'text', seg.text);
        }
        return;
      }
      case 'session.reasoning.delta': {
        const delta = String(d.delta ?? '');
        if (delta) this.pushChildSeg(view, 'think', delta);
        return;
      }
      // ---- 工具：开条目 / 终态回填 ----
      case 'session.tool.input.started': {
        const callId = String(d.id ?? '');
        if (!callId) return;
        const name = String(d.name ?? 'tool');
        view.stream.pushToolCall({ toolCallId: callId, text: name, toolKind: mapToolKind(name) });
        return;
      }
      case 'session.tool.called': {
        const callId = String(d.id ?? '');
        if (!callId) return;
        const input = (d.input ?? {}) as Json;
        // 条目可能已由 input.started 建过（幂等：patchTool 命中即补入参）。
        if (!view.stream.patchTool(callId, {})) {
          view.stream.pushToolCall({ toolCallId: callId, text: firstString(d.name) ?? 'tool', input: JSON.stringify(input) });
        }
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const callId = String(d.id ?? '');
        if (!callId) return;
        const ok = evt.type === 'session.tool.success';
        const out = toolResultText(d);
        if (!view.stream.patchTool(callId, { output: out, ok })) {
          view.stream.pushToolCall({ toolCallId: callId, text: firstString(d.name) ?? 'tool' });
          view.stream.patchTool(callId, { output: out, ok });
        }
        return;
      }
      // ---- 子代理自报模型（按模型分账 + 卡面徽标） ----
      case 'session.model.selected': {
        const m = d.model as Json | undefined;
        const pid = firstString(m?.providerID);
        const mid = firstString(m?.modelID, m?.id);
        if (pid && mid) {
          view.model = `${pid}/${mid}`;
          this.childModels.set(childSessionId, view.model);
          this.rememberChildModel(view.toolCallId, view.model);
        }
        return;
      }
      // ---- 子代理逐步用量（归父回合账，按子代理模型分账） ----
      case 'session.step.ended': {
        // **逐步值**（v2 实测：每 step 一条，input/cache 逐次累加）—— 直接入账。
        this.addChildStepUsage(view, d);
        return;
      }
      case 'session.usage.updated': {
        // **会话累计值** —— 必须差分后才入账（红线 #3）；无前值则先记基准不计。
        this.addChildCumulativeUsage(view, d, childSessionId);
        return;
      }
      // ---- 子会话终态（v2 收尾信号） ----
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
      case 'session.idle': {
        this.releaseChild(childSessionId);
        return;
      }
      case 'session.created': {
        const agent = firstString(d.agent);
        if (agent) view.agentType = agent;
        return;
      }
      default:
        return;
    }
  }

  /** 子代理逐步用量入账（`session.step.ended` 带 tokens/cost）——**唯一正源**。 */
  private addChildStepUsage(view: ChildSubagentView, d: Json): void {
    const t = tokensOf((d.tokens ?? {}) as Json);
    const raw = { input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output + t.reasoning };
    // **非零才 latch**：该帧 `tokens` 缺失/被截断时 `tokensOf` 全零，若照样记「已有正源」，
    // 后续累计差分就被**永久闸掉** → 整笔少计（真实值只存在于累计帧里）。
    if (raw.input || raw.cacheRead || raw.cacheWrite || raw.output) view.sawStepUsage = true;
    this.bookChildUsage(view, raw);
    void d.cost;
  }

  /**
   * 子代理用量入账的**唯一出口**（两条 ingest 路径共用，防口径分叉）：
   *   · 回合在途 → 进本回合账（`turnUsage`，与父会话同一本）；
   *   · 回合已收尾（后台子代理仍在跑）→ 进**携带池**（旧实现在此丢弃）。
   * 两路都同时累加**卡面**用量（`childUsage`），使卡上能显示它自己的消耗。
   */
  private bookChildUsage(
    view: ChildSubagentView,
    raw: { input: number; cacheRead: number; cacheWrite: number; output: number },
  ): void {
    if (this.turnStartedAt) {
      this.turnUsage.addRaw(raw, { calls: 1, model: view.model });
      this.hasStepUsage = true;
    } else {
      // 父回合已收尾：账已被 finish() 取空，直接入账会被下回合 reset() 清掉 ——
      // 故**携带**到 `backgroundUsage`，由 takeBackgroundUsage() 冲进兜底台账。
      this.backgroundUsage.addRaw(raw, { calls: 1, model: view.model });
      log.info('engine.opencode', 'child usage carried past turn end (will be flushed to ledger)', {
        toolCallId: view.toolCallId,
      });
    }
    // 卡面累计（归一后再相加 —— 原始三方数据先过 bucketsToBreakdown）。
    const b = bucketsToBreakdown(raw);
    const cur = this.childUsage.get(view.toolCallId) ?? {
      b: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      calls: 0,
    };
    this.childUsage.set(view.toolCallId, { b: addBreakdown(cur.b, b), calls: cur.calls + 1, model: cur.model ?? view.model });
  }

  /** 记住子代理自报模型（**按 callID 存进与用量同一条记录**）。
   *
   *  为什么要按 callID 而不是只靠 `childModels`（childID 键）：终态建卡的
   *  `content.subagent` 是**整对象浅合并**，若某一帧只带 `{ stats }`（childId 恰
   *  未知时就会这样），`model/modelSource` 会被整体替换掉 —— 两件事实存同一条记录
   *  后，带 stats 的帧必然同时带 model，结构上不可能只发一半。 */
  private rememberChildModel(toolCallId: string, model: string | undefined): void {
    if (!model) return;
    const cur = this.childUsage.get(toolCallId) ?? {
      b: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      calls: 0,
    };
    this.childUsage.set(toolCallId, { ...cur, model });
  }

  /** 子代理累计用量差分入账（`session.usage.updated`）——**仅兜底**。
   *
   *  该事件是**会话累计**（红线 #3），必须差分。但 v2 每步 `step.ended` 之后紧跟一条
   *  **等值**的 `usage.updated`，其差分恰等于该步值 —— 两条路径都入账会让第 2 步起
   *  每步计两遍（真机实测：逐步 75120 + 差分 73360 对同一批调用）。故与父会话的
   *  `hasStepUsage` 同款加闸：**该子代理已发过逐步值时，差分不入账**。 */
  private addChildCumulativeUsage(view: ChildSubagentView, d: Json, childSessionId: string): void {
    const t = tokensOf((d.tokens ?? {}) as Json);
    const prev = view.lastUsage;
    view.lastUsage = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite };
    if (!prev || view.sawStepUsage) return; // 首帧只作基准；已有正源则差分不重复入账
    const di = Math.max(0, t.input - prev.input);
    const dout = Math.max(0, t.output - prev.output);
    const dr = Math.max(0, t.cacheRead - prev.cacheRead);
    const dw = Math.max(0, t.cacheWrite - prev.cacheWrite);
    if (di || dout || dr || dw) {
      this.bookChildUsage(view, { input: di, cacheRead: dr, cacheWrite: dw, output: dout });
    }
    void childSessionId;
  }

  /** 子代理卡的 `subagent` 元数据（**唯一构造点**；三处终态建卡共用，防口径分叉）。
   *
   *  · `model/modelSource`：v2 有权威值（子会话自己的 `model.selected` /
   *    `session.created` 的 model）—— 读 `childModels` 而非 childSessions：子会话
   *    终态通常**先于**父卡终态到达并已 `releaseChild` 摘账。
   *  · `stats.totalTokens`：该子代理**自身消耗**（与「何时/是否入账」解耦 ——
   *    后台子代理的账走兜底台账，而这张卡让用户当场看到它的成本）。
   *    只报 totalTokens：`totalToolUseCount` 的语义是**工具调用次数**，本适配器
   *    掌握的是 **API 调用（step）数**，混标即撒谎；时长同样没有真值，不填。
   *
   *  返回空对象 = 无任何可披露字段（调用方据此不挂 `subagent` 键）。 */
  private subagentMetaFor(callId: string, childId: string | undefined): NonNullable<ToolCallContent['subagent']> {
    const rec = this.childUsage.get(callId);
    // 模型优先取**按 callID 记**的那份（与 stats 同一条记录 ⇒ 永不半发）；
    // 回落 `childModels`（childID 键，来自 `session.created` 的权威模型）。
    const model = rec?.model ?? (childId ? this.childModels.get(childId) : undefined);
    const cu = rec && rec.calls > 0 ? rec : undefined;
    return {
      ...(model ? { model, modelSource: 'engine' as const } : {}),
      ...(cu ? { stats: { totalTokens: cu.b.inputTokens + cu.b.outputTokens } } : {}),
    };
  }

  /** 子会话一段正文（text/think）→ 过程流。 */
  private pushChildSeg(view: ChildSubagentView, kind: 'text' | 'think', text: string): void {
    const line = text.split(/\r?\n/).filter((l) => l.trim()).pop();
    if (line) view.stream.setLine(line.trim().slice(0, 160));
    view.stream.pushText(text, { line: false, kind });
  }

  /** 一帧卡内进度下发。 */
  private emitChildProgress(toolCallId: string, frame: SubagentProgressFrame): void {
    const updated = buildToolCard(
      { turnId: this.turnId, toolCallId, content: buildToolContent({ progress: frame }) },
      TOOL_CARD_OPTS,
    );
    if (updated) this.emit(updated);
  }

  private subscribe(): void {
    this.hubUnsub?.();
    this.hubUnsub = this.hub.subscribe(this.opts.cwd, this.sessionID, (evt) => this.onSse(evt));
    // 目录级订阅：v2 的目录刷新事件（agent/command/skill/model …）**不带会话键**，
    // 走不了按会话派发 —— 不订阅就会丢掉命令清单与模型目录的刷新。
    this.dirUnsub?.();
    this.dirUnsub = this.hub.subscribeDirectory(this.opts.cwd, (evt) => this.onDirEvent(evt));
    this.boundGen = this.host.gen;
  }

  /**
   * 目录级事件 → 目录刷新（v2 独有：这些事件**无会话键**，走目录订阅而非会话订阅）。
   *
   * ⚠ **严禁在此传 `force=true`**（真机 e2e 实测踩到，2026-09-30）：
   * `getCatalog(force)` 的语义是「**重启 serve 进程**再拉」（见该函数注释），
   * 而目录刷新事件会在**回合进行中**到达 —— 强制重启会把在跑的回合连同子进程
   * 一起杀掉，用户看到的是「发送后立刻报 server 进程退出」。
   * 目录刷新只需**重拉**（不带 force），新值自然覆盖缓存。
   */
  private onDirEvent(evt: OpencodeSseEvent): void {
    if (this.disposed) return;
    // **子会话 announce 的兜底入口（2026-10-01 真机实证）**：v2 的子会话模型**只出现在
    // `session.created`**（`session.model.selected` 只对父会话发过），而该帧的
    // `data.sessionID` 是**子会话 id** —— hub 按会话键精确派发，父 adapter 只订阅父 id，
    // 于是父侧永远收不到它，`childModels` 填不上 → **卡面 model 徽标恒空**（真机实测：
    // `subagent={stats,agentType}` 无 model）。
    // 这里在目录级通道上补收：只挑 `parentID === 本会话` 的那帧转交 `onSse` 的既有分支
    // （复用同一段解析，绝不复制一份逻辑）。
    if (evt.type === 'session.created') {
      const d = (evt.data ?? {}) as Json;
      if (String(d.parentID ?? '') === this.sessionID) this.onSse(evt);
      return;
    }
    if (evt.type === 'command.updated') void this.refreshCommands().catch(() => undefined);
    else if (evt.type === 'model.updated' || evt.type === 'provider.updated') {
      void this.host
        .getCatalog(false, true)
        .then((c) => {
          if (this.disposed) return;
          // 只在新目录非空时覆盖：空目录是「location 还没热」的瞬态（见 host.getCatalog），
          // 用它覆盖会把已有模型列表清空。
          if (!c.models.length) return;
          this.catalog = c;
          this.emitModels();
        })
        .catch(() => undefined);
    }
  }

  /** prompt 前置：server 代次变了（崩溃重启）→ 验会话 + 重订阅。 */
  private async ensureLive(): Promise<void> {
    await this.host.ensure();
    if (this.host.gen === this.boundGen) return;
    this.catalog = await this.host.getCatalog();
    const res = await this.api(ocV2SessionRoute(this.sessionID));
    if (!res.ok) {
      this.sessionID = await this.createSession();
      this.emit({ type: 'session.meta', patch: { engineSessionId: this.sessionID } });
    }
    this.subscribe();
  }

  /**
   * 主会话事件投影（v2 事件族）。
   *
   * 与 v1 的结构性差异：v1 靠 `message.part.updated` 全量快照 + 自算增量，
   * 且要先由 `message.updated` 建 role/mode 表才能过滤 user echo；v2 的
   * text/reasoning/tool 各有 started/delta/ended，**事件自带 assistantMessageID
   * 与 ordinal**，不需要 role 表。
   */
  private onSse(evt: OpencodeSseEvent): void {
    if (this.disposed) return;
    this.turnWatchdog.feed();
    const d = (evt.data ?? {}) as Json;
    switch (evt.type) {
      // -------------------------------------------- 回合收尾（v2 唯一真源）
      case 'session.execution.succeeded': {
        if (this.spontaneous) this.closeSpontaneousTurn();
        else this.finishTurn(this.cancelRequested ? 'cancelled' : this.turnHadError ? 'error' : 'end_turn');
        return;
      }
      case 'session.execution.failed': {
        const err = (d.error ?? {}) as Json;
        this.turnHadError = true;
        // 用户主动中止时引擎也会报 failed —— 不落「供应商错误」卡（同 v1 口径）。
        if (!this.cancelRequested) {
          // v2.0.22 起 `SessionError` 新增可选 `response: { body }`（上游原始响应体，
          // 见 opencode `c14a1f5acf`）—— 透出它让「400 参数错」从一句话变可见原文。
          // **必须在适配层出口完成脱敏 + 截断**（errorDetail.normalizeErrorRaw）：
          // 错误体可能回显 prompt / URL 令牌，而消息随后会落盘并进 RPC，
          // 一旦原样下去就是「凭据进 RPC」红线（契约 36）。
          const raw = normalizeErrorRaw((err.response as Json | undefined)?.body);
          this.emit({
            type: 'error',
            turnId: this.turnId,
            source: 'provider',
            message: String(err.message ?? L('未知引擎错误', 'Unknown engine error')),
            code: firstString(err.type),
            ...(normalizeErrorStatus(err.status) !== undefined
              ? { status: normalizeErrorStatus(err.status) }
              : {}),
            ...(raw ? { raw } : {}),
          });
        }
        if (this.spontaneous) this.closeSpontaneousTurn();
        else this.finishTurn(this.cancelRequested ? 'cancelled' : 'error');
        return;
      }
      case 'session.execution.interrupted': {
        const reason = String(d.reason ?? 'user');
        if (reason !== 'user' && !this.cancelRequested) this.turnHadError = true;
        if (this.spontaneous) this.closeSpontaneousTurn();
        else this.finishTurn(this.cancelRequested || reason === 'user' ? 'cancelled' : 'error');
        return;
      }
      // 废弃事件（v2 schema 保留定义但**全仓无发布点**）—— 收到即记审计，防协议回退。
      case 'session.idle': {
        compatAudit.record('opencode', 'deprecated-event', 'sse:session.idle', evt);
        return;
      }
      // -------------------------------------------- 文本 / 推理（真增量）
      case 'session.text.delta': {
        if (this.cancelRequested || !this.turnDone) return;
        const delta = String(d.delta ?? '');
        if (!delta) return;
        for (const p of this.splitter.push(delta)) {
          this.emit({ type: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId: this.turnId, text: p.text });
        }
        return;
      }
      case 'session.reasoning.delta': {
        if (this.cancelRequested || !this.turnDone) return;
        const delta = String(d.delta ?? '');
        if (delta) this.emit({ type: 'thinking.delta', turnId: this.turnId, text: delta });
        return;
      }
      // 引擎确认「这条输入真的被消费了」—— steer 的**唯一**确认锚点。
      // v2 对每条 inbox 条目都会发（普通提问也有），故必须按 id 过滤：只有我们自己
      // 投过、且还在等确认的 steer 才算 `steer.confirmed`（否则会把普通提问误当确认）。
      case 'session.inbox.delivered': {
        const inboxId = firstString(d.inboxID);
        if (inboxId) this.ackSteer(inboxId);
        return;
      }
      // 引擎取消了该输入（撤回 / 收尾丢弃）—— 必须消掉待确认，否则会被 60s 超时
      // 兜底当成「已送达」回显一条 user 气泡（模型其实没看到）。
      case 'session.inbox.cancelled': {
        const inboxId = firstString(d.inboxID);
        if (inboxId) this.cancelSteer(inboxId);
        return;
      }
      // -------------------------------------------- 工具生命周期
      case 'session.tool.input.started':
      case 'session.tool.called':
      case 'session.tool.progress':
      case 'session.tool.success':
      case 'session.tool.failed':
        this.onToolEvent(evt.type, d);
        return;
      // -------------------------------------------- 用量
      case 'session.step.ended': {
        // **逐步值** = 一次真实 LLM 调用（v2 实测每 step 一条）。回合账的唯一正源。
        const t = tokensOf((d.tokens ?? {}) as Json);
        this.turnUsage.addRaw(
          { input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output + t.reasoning },
          { calls: 1 },
        );
        this.hasStepUsage = true;
        this.turnCost += num(d.cost);
        // 上下文水位 = 本步全量（消息级口径，不是逐步累计总和）。
        const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
        if (used > 0 && this.turnDone) {
          this.emit({ type: 'usage.update', used, size: this.entryOf(this.modelId)?.contextWindow ?? 0 });
        }
        return;
      }
      case 'session.usage.updated': {
        // **会话累计值** —— 只作水位与兜底差分来源，不直接当回合值（红线 #3）。
        const t = tokensOf((d.tokens ?? {}) as Json);
        this.lastCumulative = t;
        this.turnTokens = t;
        this.turnCost = num(d.cost) || this.turnCost;
        const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
        if (used > 0 && this.turnDone && !this.hasStepUsage) {
          this.emit({ type: 'usage.update', used, size: this.entryOf(this.modelId)?.contextWindow ?? 0 });
        }
        return;
      }
      // -------------------------------------------- 压缩（v2 事件族）
      case 'session.compaction.started': {
        // **已有在跑的卡就复用它，绝不另建**（2026-10-01 真机实证的孤儿卡缺陷）：
        // `compact()` 自己会先发一张起跑卡（压缩在 v2 是异步 Inbox 项，
        // 起跑帧由本端发），紧接着引擎又发本事件 —— 旧实现这里再建一张新卡
        // 并覆盖 `compactionCardId`，收尾只认新卡，于是 **旧卡永久停在 in_progress**
        //（真机连做两次压缩 → 孤儿 2 张）。引擎**自发**压缩（自动压缩，未经 `compact()`）
        // 时 id 为空，仍照常建卡 —— 两条来路都覆盖。
        if (!this.compactionCardId) {
          this.compactionCardId = syntheticCardId('compact');
          const card = buildToolCard(
            {
              turnId: this.turnId,
              toolCallId: this.compactionCardId,
              title: L('正在压缩上下文', 'Compacting context'),
              toolKind: 'compact',
              status: 'in_progress',
            },
            TOOL_CARD_OPTS,
          );
          if (card) this.emit(card);
        }
        // 「压缩前」水位只补空缺，绝不覆盖 —— `compact()` 起跑时已按当时水位记过；
        // 这里再写一次会把基准换成压缩**后**的值，卡片就成 `? → N` 或前值虚高。
        if (this.compactionBefore === undefined) this.compactionBefore = this.contextUsed();
        return;
      }
      case 'session.compaction.ended': {
        this.emitCompactionCard(true, d);
        if (this.spontaneous) this.closeSpontaneousTurn();
        return;
      }
      case 'session.compaction.failed': {
        this.emitCompactionCard(false, d);
        if (this.spontaneous) this.closeSpontaneousTurn();
        return;
      }
      // -------------------------------------------- 权限（v2 形状）
      case 'permission.asked': {
        const id = String(d.id ?? '');
        if (!id) return;
        if (this.mode === 'auto' || this.mode === 'yolo' || this.opts.unattended) {
          this.pendingPermissions.add(id);
          this.answerPermission(id, this.mode === 'yolo' ? 'always' : 'once');
          return;
        }
        this.pendingPermissions.add(id);
        const resources = Array.isArray(d.resources) ? (d.resources as unknown[]).map((r) => String(r)) : [];
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId: id,
          isQuestion: false,
          title: String(d.action ?? L('权限请求', 'Permission request')),
          // v2 把动作与资源分开（resources 数组）——正文列出供用户判断。
          body: resources.length ? resources.join('\n') : undefined,
          options: permissionOptions(),
        });
        this.emit({ type: 'session.status', status: 'awaiting' });
        this.turnWatchdog.pause();
        return;
      }
      // -------------------------------------------- 表单（v2 的 ask 面）
      case 'form.created': {
        const form = (d.form ?? d) as Json;
        const id = String(form.id ?? '');
        if (!id) return;
        // 无人值守（赛马）：直接取消，不造假答案、防死锁。
        if (this.opts.unattended) {
          void this.api(ocV2SessionRoute(this.sessionID, `form/${encodeURIComponent(id)}`), { method: 'DELETE' }).catch(() => undefined);
          return;
        }
        const fields = Array.isArray(form.fields) ? (form.fields as Json[]) : [];
        const options: PermissionOptionView[] = [];
        for (const f of fields) {
          const opts = Array.isArray(f.options) ? (f.options as Json[]) : [];
          for (const o of opts) {
            options.push({
              optionId: String(o.value ?? o.id ?? o.label ?? ''),
              name: String(o.label ?? o.value ?? ''),
              kind: 'allow_once',
            });
          }
        }
        const labels = fields.map((f) => firstString(f.label, f.title, f.key)).filter((x): x is string => !!x);
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId: id,
          isQuestion: true,
          title: firstString(form.title) ?? L('模型提问', 'Model question'),
          body: labels.length ? labels.join('\n') : undefined,
          options: options.length ? options : permissionOptions(),
        });
        this.emit({ type: 'session.status', status: 'awaiting' });
        this.turnWatchdog.pause();
        return;
      }
      case 'form.replied': {
        const id = String(d.id ?? '');
        if (id) this.emit({ type: 'permission.resolved', requestId: id });
        if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
        return;
      }
      // -------------------------------------------- 会话生命周期
      case 'session.created': {
        // 子代理的子会话在创建时 announce 其 parentID —— **权威**父子锚点
        //（v1 只能从工具 metadata 里猜）；同时带 agent 与 model。
        const childId = String(d.sessionID ?? '');
        const parentId = String(d.parentID ?? '');
        const cm = d.model as Json | undefined;
        const cpid = firstString(cm?.providerID);
        const cmid = firstString(cm?.modelID, cm?.id);
        if (cpid && cmid) this.childModels.set(childId, `${cpid}/${cmid}`);
        if (childId && parentId && parentId === this.sessionID) {
          this.pendingChildIds.set(childId, firstString(d.agent) ?? '');
          // 已在跑的父卡：立刻接上订阅（不必等 tool.progress）。
          for (const [callId, meta] of this.bgTaskCards) {
            if (!meta.childId) {
              meta.childId = childId;
              this.subscribeChild(childId, callId, firstString(d.agent));
              break;
            }
          }
        }
        return;
      }
      case 'session.synthetic': {
        // 子代理终态的合成消息（`<subagent sessionID="…" state="…">`）——
        // v2 用它把（后台）子代理结果投回父会话。
        this.settleBackgroundOnSynthetic(d);
        return;
      }
      case 'session.retry.scheduled': {
        const err = (d.error ?? {}) as Json;
        this.emit({
          type: 'error',
          turnId: this.turnId,
          source: 'provider',
          transient: true,
          message: L(
            `上游重试中（第 ${num(d.attempt)} 次）：${String(err.message ?? '')}`,
            `Retrying upstream (attempt ${num(d.attempt)}): ${String(err.message ?? '')}`,
          ),
        });
        return;
      }
      default:
        if (!KNOWN_IGNORED_SSE.has(evt.type)) {
          compatAudit.record('opencode', 'unknown-event', `sse:${evt.type}`, evt);
        }
        return;
    }
  }

  /**
   * 当前上下文水位（in + cache 读写）—— 压缩卡的「压缩前」基准。
   *
   * `turnTokens` 在压缩尚未开跑时可能还是 undefined（回合未走完一步），此时回落
   * `lastCumulative`（同为**会话累计**口径，见 `session.step.ended` 分支），避免卡片
   * 打出 `? → N` 这种坏前值（真机实测踩到：同一批帧里引擎自己有值，我们却显示 `?`）。
   */
  private contextUsed(): number | undefined {
    const t = this.turnTokens ?? this.lastCumulative;
    if (!t) return undefined;
    return t.input + t.cacheRead + t.cacheWrite;
  }

  /** 压缩卡片收尾（契约：before → after · 释放量，成对绑定百分比）。 */
  private emitCompactionCard(ok: boolean, d: Json): void {
    const after = this.contextUsed();
    const before = this.compactionBefore;
    const window = this.entryOf(this.modelId)?.contextWindow ?? 0;
    const pct = (v: number | undefined): string => (window > 0 && v !== undefined ? ` (${Math.round((v / window) * 100)}%)` : '');
    const saved = before !== undefined && after !== undefined ? Math.max(0, before - after) : undefined;
    const text = ok
      ? L(
          `已压缩上下文：${before ?? '?'}${pct(before)} → ${after ?? '?'}${pct(after)}${saved !== undefined ? ` · 释放 ${saved}${pct(saved)}` : ''}`,
          `Context compacted: ${before ?? '?'}${pct(before)} → ${after ?? '?'}${pct(after)}${saved !== undefined ? ` · freed ${saved}${pct(saved)}` : ''}`,
        )
      : L(
          `压缩失败：${String(((d.error ?? {}) as Json).message ?? '')}`,
          `Compaction failed: ${String(((d.error ?? {}) as Json).message ?? '')}`,
        );
    const card = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: this.compactionCardId || syntheticCardId('compact'),
        title: ok ? L('已压缩上下文', 'Context compacted') : L('压缩失败', 'Compaction failed'),
        toolKind: 'compact',
        status: ok ? 'completed' : 'failed',
        content: buildToolContent({ text }),
      },
      TOOL_CARD_OPTS,
    );
    if (card) this.emit(card);
    // **收尾即清态**（2026-10-01 真机实证）：`compactionCardId` 若留着不空，下一次
    // **引擎自发压缩**（自动压缩，未经本端 `compact()`）会命中 `started` 分支的
    // 「已有在跑卡」守卫而**永不建卡** —— 修孤儿卡不能把自发压缩的卡一起修没。
    this.compactionCardId = '';
    this.compactionBefore = undefined;
  }

  /**
   * 工具事件投影（v2 事件族）。
   *
   * v2 把一次工具调用拆成多条事件：`input.started`（name）/ `input.delta` /
   * `input.ended`（入参原文）/ `called`（结构化 input + executed）/
   * `progress`（运行中元数据替换）/ `success|failed`（终态 content + metadata）。
   * 与 v1 的单一快照相比，**不再需要**按 partID 自算增量或终态幂等守卫
   *（终态事件本身只发一次；但后台卡仍需防重复复位，见 settled 分支）。
   */
  private onToolEvent(type: string, d: Json): void {
    const callId = String(d.id ?? '');
    if (!callId) return;
    const name = firstString(d.name, this.toolNames.get(callId)) ?? 'tool';
    if (name !== 'tool') this.toolNames.set(callId, name);
    const turnId = this.turnId;

    switch (type) {
      case 'session.tool.input.started': {
        // 入参流开始 = 调用开始：出 in_progress 卡（v1 也是这个时点出卡）。
        const card = buildToolCard(
          { turnId, toolCallId: callId, title: name, toolKind: mapToolKind(name), toolName: name, status: 'in_progress' },
          TOOL_CARD_OPTS,
        );
        if (card) this.emit(card);
        return;
      }
      case 'session.tool.progress': {
        const meta = (d.metadata ?? {}) as Json;
        // 子代理锚点：v2 的 progress 直接给子会话 id（v1 要翻工具入参/metadata）。
        const childId = firstString(meta.sessionID, meta.sessionId);
        if (childId && name === SUBAGENT_TOOL) {
          this.openChildCard(callId, name, firstString(meta.description), {});
          this.subscribeChild(childId, callId, firstString(meta.agent));
        }
        return;
      }
      case 'session.tool.called': {
        const input = (d.input ?? {}) as Json;
        // 任务书捕获 + 类别徽标（**回执卡同样要带**：回执文案只交代去向，
        // 任务书才是「派发了什么」的权威 —— 契约要求回执卡也携带 taskPrompt）。
        let content = toolInputContent(name, input);
        if (name === SUBAGENT_TOOL) {
          const captured = captureTaskPrompt(input.prompt);
          if (captured) content = { ...(content ?? {}), ...captured };
          const agentType = firstString(input.agent, input.subagent_type);
          if (agentType) content = { ...(content ?? {}), subagent: { ...(content?.subagent ?? {}), agentType } };
        }
        if (name === SUBAGENT_TOOL) {
          const childId = this.childIdFor(callId);
          const desc = firstString(input.description);
          this.openChildCard(callId, name, desc, input);
          if (childId) this.subscribeChild(childId, callId, firstString(input.agent));
          // 后台派发（v2 subagent 工具原生支持 background 入参）。
          if (input.background === true) {
            this.bg.register(callId, { title: desc });
            this.bgTaskCards.set(callId, { desc, childId, turnId, settled: false });
            const receipt = buildToolCard(
              {
                turnId,
                toolCallId: callId,
                title: desc?.trim() || name,
                toolName: name,
                toolKind: 'task',
                status: 'in_progress',
                content: {
                  ...(content ?? {}),
                  receipt: true,
                  background: true,
                  text: desc
                    ? L(`已在后台运行，完成后自动汇报 — ${desc}`, `Running in background; will report back when done — ${desc}`)
                    : L('已在后台运行，完成后自动汇报', 'Running in background; will report back when done'),
                },
              },
              TOOL_CARD_OPTS,
            );
            if (receipt) this.emit(receipt);
            return; // 回执卡已发，不再叠普通卡
          }
        }
        const loc = firstString(input.path, input.filePath, input.file);
        const card = buildToolCard(
          {
            turnId,
            toolCallId: callId,
            title: firstString(input.description, input.command, input.pattern, input.path) ?? name,
            toolKind: mapToolKind(name),
            toolName: name,
            status: 'in_progress',
            content,
            locations: loc ? [loc] : undefined,
          },
          TOOL_CARD_OPTS,
        );
        if (card) this.emit(card);
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const failed = type === 'session.tool.failed';
        const meta = (d.metadata ?? {}) as Json;
        const bgMeta = this.bgTaskCards.get(callId);
        // 已收终态的后台卡：整帧不发（content 是浅合并，复位会把 completed 卡
        // 重新挂上 receipt/background 徽标 —— v1 对抗评审主-1 的同型事故）。
        if (bgMeta?.settled) return;
        const output = toolResultText(d);

        if (name === SUBAGENT_TOOL) {
          const childId = firstString(meta.sessionID, meta.sessionId) ?? bgMeta?.childId;
          const status = String(meta.status ?? (failed ? 'failed' : 'completed'));
          const st: ToolCallStatus =
            status === 'running' || status === 'in_progress'
              ? 'in_progress'
              : status === 'failed' || status === 'error'
                ? 'failed'
                : status === 'canceled' || status === 'cancelled'
                  ? 'canceled'
                  : 'completed';
          // 子代理结果正文：剥掉 `<subagent …>` 信封（信封是协议噪音）。
          const resultText = stripSubagentEnvelope(output);
          // 卡面模型徽标：**v2 有权威值**（子会话自己的 `model.selected` /
          // `session.created` 的 model）—— 与 v1「协议不映射到卡面」不同。
          // 读 `childModels` 而非 childSessions：子会话终态（execution.*）通常**先于**
          // 父卡终态到达并已 `releaseChild` 摘账，从会话台账取会恒undefined。
          const subagentMeta = this.subagentMetaFor(callId, childId);
          const content: ToolCallContent = {
            text: resultText || output,
            ...(Object.keys(subagentMeta).length ? { subagent: subagentMeta } : {}),
          };
          const card = buildToolCard(
            {
              turnId: bgMeta?.turnId ?? turnId,
              toolCallId: callId,
              title: bgMeta?.desc?.trim() || name,
              toolKind: 'task',
              toolName: name,
              status: st,
              content,
            },
            TOOL_CARD_OPTS,
          );
          if (card) this.emit(card);
          // 前台子代理终态 = 子会话也跑完了 → 释放订阅（后台卡等子会话自己的终点）。
          if (childId && !bgMeta) {
            for (const [cid, view] of this.childSessions) {
              if (view.toolCallId === callId || cid === childId) this.releaseChild(cid);
            }
          }
          if (bgMeta && st !== 'in_progress') {
            bgMeta.settled = true;
            this.bg.settle({ key: callId, title: bgMeta.desc, onUnderflow: 'ignore' });
          }
          return;
        }

        const card = buildToolCard(
          {
            turnId,
            toolCallId: callId,
            title: name,
            toolKind: mapToolKind(name),
            toolName: name,
            status: failed ? 'failed' : 'completed',
            content: buildToolContent({
              text: failed ? String(((d.error ?? {}) as Json).message ?? output) : output,
            }),
          },
          TOOL_CARD_OPTS,
        );
        if (card) this.emit(card);
        return;
      }
      default:
        return;
    }
  }

  /** 子会话 id 查找：已在订阅台账 → `session.created` announce 的待用锚点。 */
  private childIdFor(callId: string): string | undefined {
    for (const [childId, view] of this.childSessions) {
      if (view.toolCallId === callId) return childId;
    }
    for (const [childId] of this.pendingChildIds) return childId;
    return undefined;
  }

  /** 子代理终态的合成消息收账（`<subagent state="…">`）。 */
  private settleBackgroundOnSynthetic(d: Json): void {
    const text = String(d.text ?? '');
    const m = /<subagent sessionID="([^"]+)"[^>]*state="([^"]+)"/.exec(text);
    if (!m) return;
    const childId = m[1]!;
    const state = m[2]!;
    for (const [callId, meta] of this.bgTaskCards) {
      if (meta.settled || meta.childId !== childId) continue;
      meta.settled = true;
      this.bg.settle({ key: callId, title: meta.desc, onUnderflow: 'ignore' });
      const subagentMeta = this.subagentMetaFor(callId, childId);
      const card = buildToolCard(
        {
          turnId: meta.turnId,
          toolCallId: callId,
          title: meta.desc?.trim() || SUBAGENT_TOOL,
          toolKind: 'task',
          toolName: SUBAGENT_TOOL,
          status: state === 'completed' ? 'completed' : state === 'error' ? 'failed' : 'canceled',
          content: buildToolContent({
            text: stripSubagentEnvelope(text) || text,
            // 后台子代理的终态卡就走这条路（结果以 `session.synthetic` 注入）——
            // 卡面消耗必须在这里带上，否则用户看不到它花了多少。
            ...(Object.keys(subagentMeta).length ? { subagent: subagentMeta } : {}),
          }),
        },
        TOOL_CARD_OPTS,
      );
      if (card) this.emit(card);
      return;
    }
  }

  // ------------------------------------------------------------- usage

  /**
   * **取出并清空**「未入账的后台子代理用量」（取出即消费，幂等：取后再取为 `undefined`）。
   *
   * 谁用：`SessionManager` 在后台账本归零（子代理终态）与回合收尾两处调用，
   * 把结果以**无 turnId 的台账行**冲进 `usageCheckpointLedger` —— 那条通道是读侧
   * 认可的记账源（`usageStats` 与 `sessionUsageCost` 同源），且**不依赖用户再发下一轮**，
   * 故后台子代理的消耗不再蒸发、也不会被错记进下一次真实回合。
   *
   * 返回 `undefined` = 没有待冲账的量（调用方**不建空行**）。
   */
  takeBackgroundUsage(): UsageInfo | undefined {
    const u = this.backgroundUsage.finish();
    if (!u) return undefined;
    this.backgroundUsage.reset();
    log.info('engine.opencode', 'background subagent usage taken for ledger flush', {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cachedInputTokens: u.cachedInputTokens ?? 0,
      apiCalls: u.apiCalls ?? 0,
    });
    return u;
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext();
    const base = this.turnUsage.snapshot();
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return base;
    // 兜底量折成同口径后**只并入这个视图**（周期检查点会中途调用，落账会算两遍）。
    const fallback = bucketsToBreakdown({
      input: t.input,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      output: t.output + t.reasoning,
    });
    const cur = base ? breakdownOf(base.inputTokens, base.cachedInputTokens, base.outputTokens) : undefined;
    return snapshotFromBreakdown(addBreakdown(cur, fallback), base?.apiCalls ?? 0, base?.contextUsed);
  }

  /** 收尾前的账面前置：**唯一的兜底落账点** + 同步上下文水位。 */
  private prepareUsage(): void {
    this.feedFallbackUsage();
    this.syncUsageContext();
  }

  /**
   * 无逐步用量的异常回合兜底（如被中断、引擎未发 step.ended）。
   *
   * ⚠ v2 的 `session.usage.updated` 是**会话累计**（实测 101783 → 205393 → 205653），
   * 不是「本次调用」——直接当回合值会重复计（红线 #3）。故只在**完全没有**逐步
   * 数据时作兜底，且用**累计差分**（相对回合起跑时的基准）。
   */
  private feedFallbackUsage(): void {
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return;
    const base = this.turnBaseCumulative;
    const input = base ? Math.max(0, t.input - base.input) : t.input;
    const cacheRead = base ? Math.max(0, t.cacheRead - base.cacheRead) : t.cacheRead;
    const cacheWrite = base ? Math.max(0, t.cacheWrite - base.cacheWrite) : t.cacheWrite;
    const output = base ? Math.max(0, t.output + t.reasoning - (base.output + base.reasoning)) : t.output + t.reasoning;
    if (input || output || cacheRead || cacheWrite) {
      this.turnUsage.addRaw({ input, cacheRead, cacheWrite, output });
    }
    this.hasStepUsage = true;
  }

  /** 回合起跑时的会话累计基准（差分兜底用；无则退化为「首帧即本回合」）。 */
  private turnBaseCumulative: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;

  private syncUsageContext(): void {
    const t = this.turnTokens;
    const acc = t ? undefined : this.turnUsage.peek();
    const used = t
      ? t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
      : acc
        ? acc.inputTokens + acc.outputTokens
        : undefined;
    this.turnUsage.setContext({ used, max: this.entryOf(this.modelId)?.contextWindow });
  }

  private finishTurn(stopReason: string, backgroundKind?: 'compact' | 'goal-idle' | 'task'): void {
    const done = this.turnDone;
    if (!done) return;
    this.turnDone = undefined;
    this.spontaneous = false;
    this.envelopeKind = undefined;
    // **刻意不清 `pendingSteerAck`**：引擎可能把这条 steer 在**收尾同批**或**下一回合
    // 起始**才消费（`delivery:"steer"` 只是在下一个步边界 promote；收尾边缘投的会被
    // 留到下一轮）。在此清空会让那次确认永远丢失、回显退化成 60s 超时兜底（且 turnId
    // 错记）。登记只在「确认 / 引擎取消 / dispose」三处释放，另有上界 `trimSteerAcks`。
    for (const p of this.splitter.flush()) {
      this.emit({ type: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId: this.turnId, text: p.text });
    }
    this.prepareUsage();
    const usage = this.buildUsage();
    // 费用单独一帧（与 v1 同口径）：turn_end 的 usage 不承载 cost，
    // 由 usage.update 的 costUsd 通道下发给用量看板。
    if (this.turnCost > 0) {
      this.emit({
        type: 'usage.update',
        used: usage?.contextUsed ?? 0,
        size: usage?.contextMax ?? 0,
        costUsd: this.turnCost,
      });
    }
    const durationMs = this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined;
    this.emit({
      type: 'turn.ended',
      turnId: this.turnId,
      stopReason,
      usage,
      durationMs,
      backgroundKind,
      // 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 注入丢失待兜底收账）。
      backgroundPending: this.bg.hasPending(),
    });
    this.turnStartedAt = 0;
    this.turnTokens = undefined;
    this.lastCumulative = undefined;
    this.turnBaseCumulative = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
    this.toolNames.clear();
    done();
  }

  /** 回合用量（`turnUsage.finish()` 已产出完整 `UsageInfo`；cost 另走 usage.update）。 */
  private buildUsage(): UsageInfo | undefined {
    return this.turnUsage.finish();
  }

  // ------------------------------------------------------------ 内部小件

  private resetBackgroundLedger(): void {
    this.bg.quietReset();
  }

  private openSpontaneousTurn(): void {
    if (this.spontaneous) return;
    this.spontaneous = true;
    const turnId = ++this.turnId;
    this.turnStartedAt = Date.now();
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnTokens = undefined;
    this.turnCost = 0;
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });
  }

  private closeSpontaneousTurn(): void {
    if (!this.spontaneous) return;
    const kind = this.envelopeKind;
    const prev = this.turnDone;
    // 自发回合没有 prompt 在途（turnDone 为空），finishTurn 需要一个占位 resolve。
    this.turnDone = () => undefined;
    this.finishTurn('background', kind ?? 'task');
    this.turnDone = prev;
  }

  private emitModels(): void {
    this.emit({ type: 'models.update', current: this.modelId, available: this.catalog.models.map((m) => m.slug) });
  }

  private entryOf(slug: string): (typeof this.catalog.models)[number] | undefined {
    return this.catalog.models.find((m) => m.slug === slug);
  }

  private parseModel(): { providerID: string; modelID: string } {
    const idx = this.modelId.indexOf('/');
    if (idx <= 0) return { providerID: '', modelID: '' };
    return { providerID: this.modelId.slice(0, idx), modelID: this.modelId.slice(idx + 1) };
  }

  /**
   * 额外根目录 → 会话级 permission 规则。
   *
   * v2 的 `Permission.Rule` 是 `{action, resource, effect}`（v1 是
   * `{permission, pattern, action}`）—— **字段名与枚举值都变了**：
   * `action` 现在是动作名（如 `external_directory`），`resource` 是作用资源，
   * `effect` ∈ `allow|deny|ask`。
   */
  private extraDirRules(): Json[] {
    return (this.opts.extraDirs ?? []).map((dir) => ({
      action: 'external_directory',
      resource: `${dir.replaceAll('\\', '/').replace(/\/+$/, '')}/*`,
      effect: 'allow',
    }));
  }

  /** 新建会话（v2 路径 `/api/session`，body 带 permissions 预放行）。 */
  private async createSession(): Promise<string> {
    const rules = this.extraDirRules();
    let res = await this.api(OC_V2_ROUTES.sessions, {
      method: 'POST',
      body: rules.length ? JSON.stringify({ permissions: rules }) : '{}',
    });
    if (!res.ok && rules.length) res = await this.api(OC_V2_ROUTES.sessions, { method: 'POST', body: '{}' });
    if (!res.ok) throw new Error(L(`opencode 建会话失败 (HTTP ${res.status})`, `opencode session creation failed (HTTP ${res.status})`));
    const j = res.json as Json | undefined;
    // v2 信封：`{data:{id}}`（v1 裸 `{id}`）。
    const sid = String((j?.data as Json | undefined)?.id ?? j?.id ?? '');
    if (!sid) throw new Error(L('opencode 建会话未返回 id', 'opencode session creation returned no id'));
    return sid;
  }

  /** 已存会话（resume）补预放行：PATCH `/api/session/{id}` 的 permissions 合并。 */
  private async grantExtraDirs(sid: string): Promise<void> {
    const rules = this.extraDirRules();
    if (!rules.length) return;
    await this.api(ocV2SessionRoute(sid), { method: 'PATCH', body: JSON.stringify({ permissions: rules }) }).catch(() => undefined);
  }

  /** 控制类短请求（统一超时 + **HTML 假成功防御**）。 */
  private async api(
    path: string,
    init?: { method?: string; body?: string },
    /** 覆盖控制面超时（缺省 `OPENCODE_CONTROL_TIMEOUT_MS`）。steer 需要更长预算：
     *  它的**假阴性会直接导致重复消息**（超时 → 返 false → 调用方降级排队 → 同文本
     *  再发一次），而 prompt 那条路同超时无害（没有重发语义）。 */
    timeoutMs = OPENCODE_CONTROL_TIMEOUT_MS,
  ): Promise<{ ok: boolean; status: number; json: unknown }> {
    const res = await opencodeFetchWithTimeout(
      `${this.host.url}${path}`,
      {
        method: init?.method ?? 'GET',
        body: init?.body,
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...this.host.headers(this.opts.cwd),
        },
      },
      timeoutMs,
    );
    const text = await res.text().catch(() => '');
    // v2 对未注册路径回 SPA HTML + 200 —— 当成「空数据」会静默吞掉协议错配
    //（红线 #1：绝不许把「协议写错」伪装成「引擎不支持」）。
    if (looksLikeHtml(text)) {
      compatAudit.record('opencode', 'protocol-mismatch', path, `HTTP ${res.status} text/html`);
      return { ok: false, status: res.status, json: undefined };
    }
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { ok: res.ok, status: res.status, json };
  }

  /**
   * **协议级**原生交接的注入通道（v2）。
   *
   * 形状契约 = `OpencodeV2InjectTransport`（定义见 `../codec/opencodeCodec` 头部）。
   * 本方法只做三件事的**传输实现**（不带任何编码逻辑 —— 编码全在 codec 里）：
   *   · `importSession`     → `POST /api/experimental/session/import`（**会建会话**）
   *   · `deleteSession`     → `DELETE /api/session/{id}`（清适配器建的占位会话；
   *     404 视为成功：调用方的意图是「这个 id 必须是空的」）
   *   · `readMessageIds`    → `GET /api/session/{id}/context` 的 message id 列表
   *     （回读校验用：**200 ≠ 生效**）
   *
   * 鉴权与目录路由**复用 `api()`**（Basic opencode:<password> + x-opencode-directory
   * + HTML 假成功防御 + 统一超时），不另写一套 —— 两套 headers 必然漂移。
   *
   * 导入体量比控制类请求重（整份历史 + base64 图片），故给更宽的预算。
   */
  nativeInjectTransport(): OpencodeV2InjectTransport {
    return {
      importSession: async (payload) => {
        const res = await this.apiWithBudget(
          '/api/experimental/session/import',
          { method: 'POST', body: JSON.stringify(payload) },
          OPENCODE_IMPORT_TIMEOUT_MS,
        );
        return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: res.text.slice(0, 800) };
      },
      deleteSession: async (sessionID) => {
        const res = await this.apiWithBudget(ocV2SessionRoute(sessionID), { method: 'DELETE' }, OPENCODE_CONTROL_TIMEOUT_MS);
        // 404 = 本来就不存在：调用方要的是「这个 id 是空的」，故视为成功。
        return res.ok || res.status === 404
          ? { ok: true, status: res.status }
          : { ok: false, status: res.status, error: res.text.slice(0, 400) };
      },
      readMessageIds: async (sessionID) => {
        const res = await this.apiWithBudget(
          ocV2SessionRoute(sessionID, 'context'),
          undefined,
          OPENCODE_CONTROL_TIMEOUT_MS,
        );
        if (!res.ok) throw new Error(`GET context → HTTP ${res.status}`);
        let json: unknown;
        try {
          json = JSON.parse(res.text) as unknown;
        } catch {
          return [];
        }
        const rows = Array.isArray(json) ? json : ((json as Json | undefined)?.data as unknown[] | undefined) ?? [];
        return rows.map((r) => String((r as Json | undefined)?.id ?? '')).filter(Boolean);
      },
    };
  }

  /** 与 `api()` 同源但**可指定超时**、且保留原始文本（导入体量比控制类重得多）。 */
  private async apiWithBudget(
    path: string,
    init: { method?: string; body?: string } | undefined,
    timeoutMs: number,
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const res = await opencodeFetchWithTimeout(
      `${this.host.url}${path}`,
      {
        method: init?.method ?? 'GET',
        body: init?.body,
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...this.host.headers(this.opts.cwd),
        },
      },
      timeoutMs,
    );
    const text = await res.text().catch(() => '');
    // 同 api()：HTML 假成功必须显式挡（否则 200 + SPA 会被当成导入成功）。
    if (looksLikeHtml(text)) {
      compatAudit.record('opencode', 'protocol-mismatch', path, `HTTP ${res.status} text/html`);
      return { ok: false, status: res.status, text: '' };
    }
    return { ok: res.ok, status: res.status, text };
  }
}

// ------------------------------------------------------------------ utils

const OPENCODE_START_DEADLINE_MS = 45_000;
const OPENCODE_CONTROL_TIMEOUT_MS = 15_000;
/** 引擎侧 id 的前缀（`SessionMessage.ID` = `Schema.isStartsWith("msg_")`，实测不带即 400）。
 *  我方队列项 id 是裸 `crypto.randomUUID()`，故出站时加前缀；**幂等加前缀**
 *  （已带则不再叠），这样 `inboxID → 我方 messageId` 是纯函数、可逆。 */
function stripMsgPrefix(id: string): string {
  return id.startsWith('msg_') ? id.slice(4) : id;
}
/** steer 的 POST 预算（60s）。它比控制类请求慢得多（真机实测 +7.3s 才返回，串行
 *  限流下更慢），而**假阴性的代价是重复消息**（超时 → false → 降级排队 → 同文本
 *  再发一次）—— 宁可多等，不可误判未送达。 */
const STEER_POST_TIMEOUT_MS = 60_000;
/** 待确认 steer 登记的上界（防引擎既不消费也不取消时无界增长）。 */
const MAX_PENDING_STEER_ACKS = 64;
/** 历史导入的预算：整份历史 + base64 图片，比控制类请求重得多（真机实测
 *  4 条消息 + 79 模型目录时导入 <1s；给 60s 是留大历史的余量）。 */
const OPENCODE_IMPORT_TIMEOUT_MS = 60_000;

/** v2 的 token 信封 → 扁平桶（`{input,output,reasoning,cache:{read,write}}`）。 */
function tokensOf(tokens: Json): { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } {
  const cache = (tokens.cache ?? {}) as Json;
  return {
    input: num(tokens.input),
    output: num(tokens.output),
    reasoning: num(tokens.reasoning),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
  };
}

/** 工具结果文本：v2 的 `content` 是 `[{type:'text',text} | {type:'file',uri,mime,name}]`。 */
function toolResultText(d: Json): string {
  const content = d.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Json[])
    .map((c) => (c.type === 'text' ? String(c.text ?? '') : c.type === 'file' ? `[文件] ${String(c.uri ?? c.name ?? '')}` : ''))
    .filter(Boolean)
    .join('\n');
}

/** 剥掉 v2 子代理结果的信封 `<subagent …>…</subagent>`，只留正文。 */
function stripSubagentEnvelope(text: string): string {
  const m = /<subagent[^>]*>([\s\S]*?)<\/subagent>/.exec(text);
  return (m ? m[1]! : text).trim();
}

/** 工具入参 → 卡片内容（v2 的入参是结构化对象，没有 v1 的 state.metadata）。 */
function toolInputContent(tool: string, input: Json): ToolCallContent | undefined {
  const c: ToolCallContent = {};
  if (typeof input.command === 'string') c.text = input.command;
  else if (typeof input.content === 'string' && /write/i.test(tool)) c.text = input.content;
  if (typeof input.matches === 'number') c.matches = input.matches;
  return Object.keys(c).length ? c : undefined;
}

function mapToolKind(tool: string): string {
  const t = tool.toLowerCase();
  if (t === SUBAGENT_TOOL || t === 'task') return 'task';
  if (t.includes('bash') || t.includes('shell')) return 'execute';
  if (t.includes('edit') || t.includes('write') || t.includes('patch')) return 'edit';
  if (t.includes('grep') || t.includes('glob') || t.includes('find')) return 'search';
  if (t.includes('read') || t.includes('list')) return 'read';
  if (t.includes('fetch') || t.includes('search') || t.includes('web')) return 'fetch';
  return 'other';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v) return v;
  return undefined;
}

function errMsg(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const seen = new Set<Error>();
  let cur: unknown = err;
  const parts: string[] = [];
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur);
    parts.push(cur.message);
    cur = cur.cause;
  }
  return parts.join(' ← ') || err.message;
}

function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
