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
 *     多问表单**逐问出卡**（`requestId = ${formId}#${idx}`，对齐 kimi 的 `qid#idx`），
 *     收齐后一次性提交；`Form.Answer` 是 `Record<fields[].key, Value>` —— 键由服务端
 *     定（question 工具给 `q0/q1/…`），**绝不可硬编码保留键**。
 *  7. **中断/压缩**：`/abort` → `/interrupt`；`/summarize`（必填模型）→ `/compact`（无参），
 *     并新增 `session.compaction.{started,delta,ended,failed}` 事件族。
 *  8. **子代理**：工具名 `task` → **`subagent`**；跑在**真子会话**里，事件自带子会话
 *     sessionID；父卡锚点 = `session.tool.progress` 的 `metadata.sessionID` /
 *     `session.created` 的 `parentID`；终态 `session.tool.success` 的
 *     `metadata.{sessionID,status}` + `<subagent state="…">` 文本。
 *  9. **待办面**：`todowrite` 自 2.1.0 起 opt-in 存在（`experimental.todo`）；本端按
 *     success 帧的 `metadata.todos` 归一为 `plan.update`（不建工具卡，空表 = 清空）。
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

import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  OpencodeCatalog,
  PermissionMode,
  SteerCancelResult,
  UsageInfo,
} from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import type { ToolCardController } from '../lifecycle/toolCardController';
import {
  DialectCensusTracker,
  EngineSessionPipeline,
  TurnLifecycleKernel,
  TurnSettlementController,
  type DialectCensusSnapshot,
  type EmittedEventSink,
  type ResolvedProtocolProfile,
} from '../ir';
// 单源：profile 定义在插件层，适配器只引用（保留 `DEFAULT_OPENCODE_FALLBACK_PROFILE`
// 这个既有导出名，协议档测试与 wire 解码仍从本文件取）。插件对适配器只是
// createAdapter 里的**动态** import，故此处静态引用不构成模块初始化环。
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from '../plugins/opencode.plugin';
import { QuestionFlowController, questionResolvedEventFromState } from '../lifecycle/questionFlowController';
import type {
  CommandCatalogAware,
  Compactable,
  DialectCensusAware,
  DocumentCapable,
  EngineAdapter,
  Forkable,
  InFlightUsageSnapshot,
  BlockedRetryAbortable,
  NativeInjectable,
  PermissionAnswerOutcome,
  SteerCancellable,
  Steerable,
  TelemetryReadable,
} from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import { L } from '../../i18n';
import { canonicalPathOf } from '../../util/pathIdentity';
import { isSameWorkspacePath } from '../../workspace/workspacePaths';
import { ThinkSplitter } from '../thinkSplitter';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { buildSkillExpansionText, readCommandBody, substituteArgs } from '../../slash/slashService';
import { sessionIdOf, type OpencodeEventHub, type OpencodeSseEvent } from './OpencodeEventHub';
import { OC_V2_ROUTES, looksLikeHtml, ocV2SessionRoute } from './opencodeProtocol';
import { decodeOpencodeInboundSse, type OpencodeDecodedPermissionAsked } from './opencodeWireDecoder';
import {
  errMsg,
  firstString,
} from './opencodeFrames';
import { OpencodeCompactionUsage, type OpencodeTokenBucket } from './opencodeCompactionUsage';
import { OpencodeFormFlow, type PendingFormFlow } from './opencodeFormFlow';
import { OpencodeSteerController } from './opencodeSteer';
import { OpencodeSubagents } from './opencodeSubagents';
import { OpencodeToolEvents } from './opencodeToolEvents';
import { splitOpencodeAttachments } from './opencodeAttachments';
import { buildOpencodeReadOnlyRules, type OpencodePermissionRule } from './subagentConfig';
import { OpencodeMcpSessionController, type OpencodeMcpSessionBridge } from './opencodeMcpSession';
import { readOnlyDenyMessage } from '../readOnlyPolicy';
import { buildPermissionAskedFrameFromDecoded } from './opencodePermissionCard';
import { opencodeFetchWithTimeoutBody } from './opencodeHttp';
import { EngineRetryTracker } from './engineRetry';
import { parseOpencodeInjectContextIds, parseOpencodeJsonOrUndefined } from './dialect/wireParse';
import type { OpencodeServerHost } from './OpencodeServerHost';
import type { OpencodeV2InjectTransport } from '../codec/opencodeCodec';

export type OpencodeServerHostLike = Pick<
  OpencodeServerHost,
  'url' | 'gen' | 'headers' | 'onExit' | 'ensure' | 'getCatalog' | 'stop'
> &
  Partial<Pick<OpencodeServerHost, 'claimGlobalForm' | 'isGlobalFormOwner' | 'isGlobalFormClaimed'>>;
export type OpencodeEventHubLike = Pick<OpencodeEventHub, 'subscribe' | 'subscribeDirectory'>;

const fallbackGlobalFormOwners = new WeakMap<OpencodeServerHostLike, Map<string, string>>();
const loggedDroppedGlobalForms = new Set<string>();

function fallbackOwnersOf(host: OpencodeServerHostLike): Map<string, string> {
  let map = fallbackGlobalFormOwners.get(host);
  if (!map) {
    map = new Map();
    fallbackGlobalFormOwners.set(host, map);
  }
  return map;
}

function sameOpencodeDir(a: string, b: string): boolean {
  return isSameWorkspacePath(a, b) || isSameWorkspacePath(canonicalPathOf(a), canonicalPathOf(b));
}

type Json = Record<string, unknown>;

/**
 * 权限应答三档 —— **同时是 UI optionId 与线上取值**：v2 的 `Permission.Reply`
 * 枚举就是 `"once" | "always" | "reject"`。
 */
type OcPermissionReply = 'once' | 'always' | 'reject';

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
  /** SSE 帧级观测接缝（录制器专用）：在**解码后的 v2 事件**上只读透传一份。
   *  比在 HTTP 流上 tee 更稳（不必处理分块/重连），且录制产物与 replay 夹具同形。
   *  生产不传 → 零行为变化；实现方不得改事件、不得抛错（适配器侧还有兜底）。 */
  onSseTap?: (event: { type: string; data: Json }) => void;
  /** 无人值守（赛马角色会话）：自动批准权限、取消表单，防无人应答死锁。 */
  unattended?: boolean;
  /** 只读 sidechat：构造期冻结会话级 permissions 只读规则集。 */
  readOnly?: boolean;
  /** 回合活性看门狗（分钟）：连续无 SSE 事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 多根工作区的其余根目录（走会话级 permission ruleset 预放行）。 */
  extraDirs?: string[];
  subagentConfig?: { content: string; key: string };
  mcpSession?: OpencodeMcpSessionBridge;
  protocolProfile?: ResolvedProtocolProfile;
}

/** plan 开关 → opencode agent（逐消息携带，与权限轴正交）。 */
function agentFor(plan: boolean): string {
  return plan ? 'plan' : 'build';
}

/** 权限选项现用现算 — 标签随当前界面语言（模块级常量会冻结启动时语言）。 */
/** Known SSE event taxonomy lives in `./dialect` (`OPENCODE_SSE_CATALOG`). */

/**
 * 引擎内部目录的 `external_directory` 白名单（镜像 opencode
 * `packages/util/src/global-roots.ts` 与 v2.0.26 前的 agent 默认权限）。
 *
 * v2.0.26 删除了这些 allow（因为当时默认就是 allow）。本应用为恢复「cwd 外先问」
 * 的旧语义加了 `ask *`，若不同时放行内部目录，模型按引擎系统提示读写
 * tool-output / tmp / config 时会弹权限卡（内置提示明确说 tmp 已获外部访问批准）。
 * 顺序：`ask *` → 额外根 allow → 本组 allow（权限规则后匹配覆盖前匹配）。
 */
let internalDirRuleCache: Json[] | undefined;
function internalDirRules(): Json[] {
  if (internalDirRuleCache) return internalDirRuleCache;
  const slash = (p: string): string => p.replaceAll('\\', '/');
  const home = homedir();
  const dataRoot = join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode');
  const configRoot =
    process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  let tmpRoot: string;
  try {
    // Global 服务会把 tmp canonicalize（realpath）；镜像同一口径，避免 macOS /var 符号链接误判。
    tmpRoot = join(realpathSync(tmpdir()), 'opencode');
  } catch {
    tmpRoot = join(tmpdir(), 'opencode');
  }
  internalDirRuleCache = [
    { action: 'external_directory', resource: `${slash(dataRoot)}/shell/*/*`, effect: 'allow' },
    { action: 'external_directory', resource: `${slash(dataRoot)}/tool-output/*`, effect: 'allow' },
    { action: 'external_directory', resource: `${slash(tmpRoot)}/*`, effect: 'allow' },
    { action: 'external_directory', resource: `${slash(configRoot)}/*`, effect: 'allow' },
  ];
  return internalDirRuleCache;
}

/** 权限规则结构化指纹（忽略对象键序，保留数组顺序）；非规则数组返回 undefined。 */
function readOnlyRuleFingerprint(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const triples: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const rec = item as Record<string, unknown>;
    if (typeof rec.action !== 'string' || typeof rec.resource !== 'string' || typeof rec.effect !== 'string') {
      return undefined;
    }
    triples.push(JSON.stringify([rec.action, rec.resource, rec.effect]));
  }
  return JSON.stringify(triples);
}

/** 既有导出名保持稳定（`ir/protocolProfile.test`、`opencodeWireDecoder.test` 从这里取）。 */
export { DEFAULT_OPENCODE_FALLBACK_PROFILE };

export class OpencodeAdapter
  implements
    EngineAdapter,
    BlockedRetryAbortable,
    Forkable,
    Compactable,
    CommandCatalogAware,
    Steerable,
    SteerCancellable,
    DocumentCapable,
    TelemetryReadable,
    NativeInjectable,
    DialectCensusAware
{
  readonly steerConfirmable = true;
  readonly steerTurnTopology = 'turn-splitting' as const;
  readonly steerHandoffTimeoutMs = 4_000;

  /** v2 的 `capabilities.input` 是模态数组，PDF 以文档块进模型；
   *  Word/Excel 仍退化成路径附注，由客户端本地抽文本兜底。 */
  readonly nativeDocumentExtensions: ReadonlySet<string> = new Set(['.pdf']);
  /** catalog 能力元数据：attachment=false 或输入模态明确排除 PDF 时返回空集合。
   *
   * **判据必须与引擎逐字对齐**：opencode 的 `model-request` 用
   * `capabilities.input.some(item => item.startsWith('pdf'))`（大小写敏感）决定放行，
   * 不认 `document` / `file` / `attachment`。本端多认一个词，就会把「引擎明确不收」的
   * 模型判成原生，PDF 被引擎替换成「Cannot read ... does not support pdf input」。
   * 所以这里只认 `pdf` 前缀，且**不做小写归一**（引擎也不做）。
   *
   * `attachment:true` 只表示「有非文本模态」（图片也算），绝不能拿来推断 PDF ——
   * 2026-10-29 实证：`qoder/Sonus 400K` 的 `modalities.input = ['text','image']`，
   * 被旧判据当成「PDF 原生」，PDF 夹在 `files` 里发过去后模型只能回「读不了 PDF」，
   * 而 omp（无原生文档通道、一律本地提取）同一份 PDF 正常。 */
  modelDocumentExtensions(): ReadonlySet<string> | undefined {
    const entry = this.entryOf(this.modelId);
    // 查不到条目 = 没有可靠元数据：**不赌原生**，让调用方走本地提取（内容照样送达）。
    // 引擎不支持 pdf 时是「in-band 文本替换」而非抛错（`documentFailureCache` 兜不住），
    // 所以「模型级判据」是唯一防线；宁可在扫描件上丢排版，也不静默让模型收到一句
    // 「Cannot read ... this model does not support pdf input」。
    if (!entry) return new Set();
    if (entry.attachment === false) return new Set();
    // 只拿到 attachment 位、模态数组缺失（残缺目录/老条目）同样不赌。
    if (entry.inputModalities === undefined) return new Set();
    return entry.inputModalities.some((v) => v.startsWith('pdf')) ? new Set(['.pdf']) : new Set();
  }

  readonly dialectCensus = new DialectCensusTracker('opencode');
  private sessionID = '';
  /** 当前工作目录 —— 引擎可通过 `session_move`/worktree 工具把会话搬到别的目录
   *  （`session.moved`）。位置级 HTTP 端点（model/command/form）与新建会话必须跟它走，
   *  不能钉死在构造时的 `opts.cwd`（否则搬走后目录/命令/表单仍打旧 location）。 */
  private currentDirectory: string;
  private disposed = false;
  private modelId: string;
  private selectedEffort: string | undefined;
  private mode: PermissionMode;
  private plan: boolean;
  private catalog: OpencodeCatalog = { models: [], defaults: {} };
  private boundGen = -1;
  private hubUnsub: (() => void) | undefined;
  private dirUnsub: (() => void) | undefined;
  private hostExitUnsub: (() => void) | undefined;
  private readonly turnWatchdog: TurnWatchdog;
  private readonly turnSettlement: TurnSettlementController;
  private readonly engineRetry: EngineRetryTracker;
  /** MiniMax-M3 等模型把 `<think>` 内联在 text 里（opencode 不拆），二次分流。 */
  private readonly splitter = new ThinkSplitter();
  /** 用量账本、上下文水位回填与压缩卡片状态机。 */
  private readonly usage: OpencodeCompactionUsage;
  /** 单测私有桥接：保留 `turnTokens` / `lastStepTokens` 读写入口。 */
  private get turnTokens(): OpencodeTokenBucket | undefined {
    return this.usage.turnTokens;
  }
  private set turnTokens(v: OpencodeTokenBucket | undefined) {
    this.usage.turnTokens = v;
  }
  private get lastStepTokens(): OpencodeTokenBucket | undefined {
    return this.usage.lastStepTokens;
  }
  private set lastStepTokens(v: OpencodeTokenBucket | undefined) {
    this.usage.lastStepTokens = v;
  }
  private readonly readOnly: boolean;
  private readonly mcpSession: OpencodeMcpSessionController | undefined;
  private readOnlyRulesApplied = false;
  private readOnlyRulesInFlight: Promise<void> | undefined;
  private readOnlySettlementFailed = false;
  private readOnlyArmed = false;
  private readOnlyDriftSeen = false;
  private readOnlyDriftReason: string | undefined;
  private readonly pendingPermissions = new Set<string>();
  /**
   * 子会话发起的权限请求路由表：`per_…` requestId → **子会话 id**。
   *
   * 子代理（子会话）命中 `external_directory` 等闸口时，引擎发的 `permission.asked`
   * 会话键是**子会话 id**（经 hub 路由到 `onChildSse`）。reply 必须打到该子会话的
   * 路由 —— 服务端按 `{sessionID}/{requestID}` 校验归属，用父会话 id 回子请求必 404。
   * 缺了本表与 `onChildSse` 的对应分支，子代理工具会**永久挂起**（引擎侧 `Deferred.await`
   * 永不解），父回合零事件 → 30 分钟看门狗误杀（2026-10-03 真机实证）。
   */
  private readonly childSessionByPermission = new Map<string, string>();
  /**
   * 提问流 + 卡状态机（共享控制器 `QuestionFlowController` + pipeline K6 单一权威账，
   * 契约 521）：多问表单（`form.id` → flow）逐问出卡，每个子问题卡按 `${formId}#${idx}`
   * 落账，整单 `Form.Answer` 从账推导（`buildFormAnswer`）。
   */
  private readonly questions: QuestionFlowController<PendingFormFlow>;
  /** 服务端命令名拦截表（小写 → 清单原始名）。 */
  private serverCommands = new Map<string, string>();
  /** 后台子代理挂起账本（共享件）。 */
  private readonly bg: BackgroundLedger;

  private get turnId(): number {
    return this.turnSettlement.turnId;
  }
  private get turnStartedAt(): number {
    return this.turnSettlement.startedAtMs;
  }
  private get cancelRequested(): boolean {
    return this.turnSettlement.isCancelRequested();
  }
  private get turnHadError(): boolean {
    return this.turnSettlement.isErrorFlagged();
  }
  private get turnActive(): boolean {
    return this.turnSettlement.isTurnActive();
  }
  /** 子代理订阅、后台卡台账与子代理卡面用量。 */
  private readonly subagents: OpencodeSubagents;
  /** v2 Form 提问流控制器。 */
  private readonly forms: OpencodeFormFlow;
  /** 单测私有桥接：保留 `childModels` 视图读取入口。 */
  private get childModels(): Map<string, string> {
    return this.subagents.childModels;
  }
  /** v2 主工具事件流与 todowrite 处理器。 */
  private readonly toolEvents: OpencodeToolEvents;
  /** 单测私有桥接：保留 `toolTitles` 视图读取入口。 */
  private get toolTitles(): Map<string, string> {
    return this.toolEvents.toolTitles;
  }
  /** **主工具卡 + 压缩卡控制器**（共享壳 `TurnLifecycleKernel` / `ToolCardController`）：
   *  每条 `tool.upsert` 均通过显式 `mode: 'patch' | 'snapshot'` 决定部分补丁或全量快照，
   *  消除全局模式开关。
   *
   *  `SUBAGENT_TOOL` 的非终态/普通终态帧自有 `openedChildCards` / `bgTaskCards.settled` 守卫，
   *  不入本台账（避免 `receipt`/`background` 在合并态回吐给终态帧）。 */
  private readonly pipeline: EngineSessionPipeline;
  private readonly kernel: TurnLifecycleKernel;
  private readonly toolCards: ToolCardController;
  /** run-time 实时引导、inbox 确认与撤回状态机。 */
  private readonly steers: OpencodeSteerController;
  /** 单测私有桥接：保留 `pendingSteerAck` 读取入口。 */
  private get pendingSteerAck(): Map<string, string> {
    return this.steers.pendingSteerAck;
  }

  private static nextKernelSeq = 0;
  private readonly adapterInstanceId = `opencode-adapter-${++OpencodeAdapter.nextKernelSeq}`;

  private claimGlobalForm(formId: string): boolean {
    if (this.host.claimGlobalForm) return this.host.claimGlobalForm(formId, this.adapterInstanceId);
    const map = fallbackOwnersOf(this.host);
    const existing = map.get(formId);
    if (existing !== undefined) return existing === this.adapterInstanceId;
    if (map.size >= 256) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(formId, this.adapterInstanceId);
    return true;
  }

  private isGlobalFormOwner(formId: string): boolean {
    if (this.host.isGlobalFormOwner) return this.host.isGlobalFormOwner(formId, this.adapterInstanceId);
    return fallbackOwnersOf(this.host).get(formId) === this.adapterInstanceId;
  }

  private isGlobalFormClaimed(formId: string): boolean {
    if (this.host.isGlobalFormClaimed) return this.host.isGlobalFormClaimed(formId);
    return fallbackOwnersOf(this.host).has(formId);
  }

  constructor(
    private readonly opts: OpencodeAdapterOptions,
    private readonly host: OpencodeServerHostLike,
    private readonly hub: OpencodeEventHubLike,
    emit: EmittedEventSink,
  ) {
    this.pipeline = new EngineSessionPipeline({
      engine: 'opencode',
      sessionId: opts.resumeSessionId ?? `opencode:${opts.cwd}#${++OpencodeAdapter.nextKernelSeq}`,
      emit,
      profile: opts.protocolProfile ?? DEFAULT_OPENCODE_FALLBACK_PROFILE,
      toolCardOptions: {
        cleanTitle: 'never',
        settledGuard: true,
      },
    });
    this.kernel = this.pipeline.turnKernel;
    this.toolCards = this.kernel.toolCards;
    this.bg = new BackgroundLedger(
      {
        emit: (s) => this.kernel.applyIntent({ kind: 'background.status', ...s }),
        log: (m, f) => log.info('engine.opencode', m, f),
      },
      this.pipeline.profile.background ?? { pendingChannel: false },
    );
    this.turnSettlement = this.pipeline.settlement;
    this.questions = new QuestionFlowController<PendingFormFlow>({
      // K6 单一权威账：直接复用 pipeline 的提问内核，绝不再 private new 第二个。
      questionKernel: this.pipeline.question,
      emit: (event) => {
        if (event.type !== 'permission.resolved') return;
        this.kernel.applyIntent({
          kind: 'permission.resolved',
          requestId: event.requestId,
          ...(event.optionId !== undefined ? { optionId: event.optionId } : {}),
          ...(event.note !== undefined ? { note: event.note } : {}),
        });
      },
    });
    this.engineRetry = new EngineRetryTracker({
      turnId: () => this.turnId,
      ingest: (frame) => this.kernel.applyIntent(frame),
      now: () => Date.now(),
      ...(this.pipeline.profile.retry ? { retryProfile: this.pipeline.profile.retry } : {}),
    });
    this.currentDirectory = opts.cwd;
    this.modelId = opts.modelId ?? '';
    this.readOnly = opts.readOnly === true;
    this.mcpSession = opts.mcpSession ? new OpencodeMcpSessionController(opts.mcpSession) : undefined;
    this.mode = this.readOnly ? 'default' : (opts.permissionMode ?? 'default');
    this.plan = this.readOnly ? false : opts.planMode === true;
    this.usage = new OpencodeCompactionUsage({
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      getModelId: () => this.modelId,
      isTurnActive: () => this.turnActive,
      isDisposed: () => this.disposed,
      getContextWindow: (modelId) => this.entryOf(modelId)?.contextWindow,
      usageProfile: this.pipeline.profile.usage,
      ...(this.pipeline.profile.compaction ? { compactionProfile: this.pipeline.profile.compaction } : {}),
      kernelSink: this.kernel,
      toolCards: this.toolCards,
      emitUsageUpdate: (u) => {
        this.kernel.applyIntent({ kind: 'usage.update', ...u });
      },
      api: (path, init) => this.api(path, init),
    });
    this.subagents = new OpencodeSubagents({
      getDirectory: () => this.currentDirectory,
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      getTurnStartedAt: () => this.turnStartedAt,
      isDisposed: () => this.disposed,
      subscribeHub: (dir, sid, fn) => this.hub.subscribe(dir, sid, fn),
      toolCards: this.toolCards,
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      applyDecodeResult: (res) => this.pipeline.applyDecodeResult(res),
      census: this.dialectCensus,
      emitToolSingle: (frame) => this.toolCards.emitSettle({ ...frame, mode: 'snapshot' }),
      registerBg: (id, bgOpts) => this.bg.register(id, bgOpts),
      settleBg: (bgOpts) => this.bg.settle(bgOpts),
      turnUsage: this.usage.turnUsage,
      markStepUsage: () => this.usage.markStepUsage(),
      onChildPermissionAsked: (childSessionId, perm) => this.handlePermissionAsked(childSessionId, perm),
      onChildFormEvent: (childSessionId, event) => this.forms.handleDecodedSse(childSessionId, event),
      onSseTap: this.opts.onSseTap,
      subagentCardProfile: this.pipeline.profile.subagentCard,
    });
    this.forms = new OpencodeFormFlow({
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      isTurnRunning: () => this.turnActive,
      isDisposed: () => this.disposed,
      isUnattended: () => this.opts.unattended === true,
      questions: this.questions,
      kernel: this.kernel,
      emitQuestionRequest: (req) => {
        this.kernel.applyIntent({ kind: 'permission.request', ...req, isQuestion: true });
      },
      pauseWatchdog: () => this.turnWatchdog.pause(),
      resumeWatchdog: () => {
        if (this.pendingPermissions.size === 0 && this.questions.pendingCount() === 0) {
          this.turnWatchdog.resume();
        }
      },
      api: (path, init) => this.api(path, init),
    });
    this.toolEvents = new OpencodeToolEvents({
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      isTurnActive: () => this.turnActive,
      toolCards: this.toolCards,
      holdTool: (id) => this.turnWatchdog.holdTool(id),
      releaseTool: (id) => this.turnWatchdog.releaseTool(id),
      emitPlanUpdate: (turnId, entries) => this.kernel.applyIntent({ kind: 'plan.update', turnId, entries }),
      captureSubagentPrompt: (prompt) => captureTaskPrompt(prompt),
      isBgSettled: (callId) => this.subagents.bgTaskCards.get(callId)?.settled === true,
      isMcpTool: (toolName) => this.mcpSession?.isManagedMcpTool(toolName) ?? false,
      onSubagentProgress: (callId, name, childId, desc, agent) => {
        this.openChildCard(callId, name, desc, {});
        this.subagents.subscribeChild(childId, callId, agent);
        this.emitChildMeta(callId, childId);
      },
      onSubagentCalled: (callId, turnId, name, input, content) => {
        const childId = this.subagents.childIdFor(callId);
        this.openChildCard(callId, name, input.description, { agent: input.agent });
        if (childId) this.subagents.subscribeChild(childId, callId, input.agent);
        return this.subagents.emitBackgroundReceiptIfNeeded(callId, turnId, name, input, content);
      },
      onSubagentSettled: (callId, turnId, name, settled, output, failed, fallbackTitle) => {
        this.subagents.settleToolSubagent(callId, turnId, name, settled, output, failed, fallbackTitle);
      },
    });
    this.steers = new OpencodeSteerController({
      steerKernel: this.pipeline.steer,
      getSessionId: () => this.sessionID,
      getTurnId: () => this.turnId,
      hasActiveTurn: () => this.turnActive,
      ensureLive: () => this.ensureLive(),
      buildAttachments: (attachments) => this.buildAttachments(attachments),
      emitFrame: (frame) => this.kernel.applyIntent(frame),
      api: (path, init, timeoutMs) => this.api(path, init, timeoutMs),
    });
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    this.kernel.setStatus('starting');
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
    if (this.readOnly) {
      this.readOnlyRulesApplied = false;
      this.readOnlyArmed = false;
      this.readOnlyDriftSeen = false;
      this.readOnlyDriftReason = undefined;
      this.readOnlySettlementFailed = false;
    }
    this.resetBackgroundLedger();
    // 新会话/新 server 代 = 新工具卡 id 空间：状态机随 spawn 作废（对齐 claude/kimi/
    // codex/dsh/antigravity 的 start() 清账点）。跨代迟到终态走 openAndSettle 单帧兜底，
    // 不因清账丢卡。
    this.toolCards.clear();
    await this.host.ensure(this.opts.subagentConfig, this.currentDirectory);
    this.hostExitUnsub = this.host.onExit(() => this.handleHostExit());

    this.catalog = await this.host.getCatalog(false, false, this.currentDirectory);

    // 恢复：opencode 会话服务端持久化，GET 验证存在即可续接。
    let sid = '';
    let resumed = false;
    let resumedPermissions: unknown;
    if (this.opts.resumeSessionId) {
      const res = await this.api(ocV2SessionRoute(this.opts.resumeSessionId));
      if (res.ok) {
        sid = this.opts.resumeSessionId;
        resumed = true;
        // 会话可能在上次运行中被引擎搬到了别的目录（session_move / worktree）：
        // 以服务端 location 为准，避免续接后位置级请求仍打旧目录。
        const data = (res.json as Json | undefined)?.data as Json | undefined;
        resumedPermissions = data?.permissions;
        const dir = firstString((data?.location as Json | undefined)?.directory);
        if (dir) this.applyDirectoryMove(dir);
      } else if (!this.opts.quietResumeFallback) {
        this.kernel.applyIntent({
          kind: 'error',
          source: 'engine',
          message: L(`会话恢复失败（HTTP ${res.status}），已新建会话继续`, `Session resume failed (HTTP ${res.status}) — started a new session to continue`),
        });
      }
    }
    if (!sid) sid = await this.createSession();
    this.sessionID = sid;
    if (resumed) await this.grantExtraDirs(sid, resumedPermissions);
    else if (this.readOnly) this.readOnlyRulesApplied = true;
    this.subscribe();

    // 模型合法性兜底：合法 slug 必含 '/'（providerID/modelID）——跨引擎 fork
    // 继承的旧引擎别名无 '/' 直接视为无效；catalog 可用时未命中条目也重置。
    //
    // ⚠ **目录未就绪时不得据「查不到」重置**（2026-10-07）：`settled === false` 表示
    // 用户配置的 provider 还没注册完（目录残缺），此时未命中**不等于**模型非法 ——
    // 旧行为会把用户选的 `wb/...` 静默重置成内置免费模型（实测会话建出来就是
    // `opencode/fledge-alpha-free`）。残缺时保留用户选择并记账，等目录就绪再复核。
    const catalogSettled = this.catalog.settled !== false;
    const known = !!this.entryOf(this.modelId);
    const modelValid = this.modelId.includes('/') && (!this.catalog.models.length || known || !catalogSettled);
    if (!modelValid) {
      const configuredDefault =
        (this.catalog.defaultModel
          ? this.entryOf(this.catalog.defaultModel) ?? (!catalogSettled ? { slug: this.catalog.defaultModel } : undefined)
          : undefined) ??
        this.catalog.models.find((m) => this.catalog.defaults?.[m.providerID] === m.modelID);
      const free =
        this.catalog.models.find((m) => m.providerID === 'opencode' && m.costInput === 0) ??
        // 仅用于配置自定义的 `opencode` provider 模型（`Info.default` → `cost: []`）
        this.catalog.models.find(
          (m) => m.providerID === 'opencode' && m.costInput === undefined && m.costOutput === undefined,
        );
      this.modelId = (configuredDefault ?? free ?? this.catalog.models[0])?.slug ?? '';
    } else if (!known && this.modelId && !catalogSettled) {
      // 如实留痕（不阻断启动）：模型未命中且目录残缺 —— 下次 prompt 会重拉目录复核。
      // 走 log 而非 compatAudit：新增审计 kind 要连带 i18n 四处齐备（契约 206），
      // 而这是**正常降级**不是协议漂移，诊断面板加一条新分类反而噪声。
      log.info('engine.opencode', 'model not in partial catalog — keeping user selection', {
        modelId: this.modelId,
        catalogModels: this.catalog.models.length,
      });
    }
    this.emitModels();
    this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 服务端命令清单 → 斜杠面板「引擎命令」组 + prompt 拦截表。best effort。
    await this.refreshCommands().catch(() => undefined);
    // 恢复会话补推上下文水位（v2 resume 不回推 usage）。
    if (resumed) void this.backfillContextUsage();
    this.kernel.setStatus('idle');
    return { engineSessionId: this.sessionID };
  }

  /** server 进程更替的统一处置（启动后与运行期共用）。 */
  private handleHostExit(): void {
    if (this.disposed) return;
    this.mcpSession?.retire(this.boundGen);
    // server 进程更替 = 后台 job 全灭（job 是 server 进程内 fiber）。
    if (this.bg.alive > 0) this.bg.rollback();
    this.subagents.interruptBackgroundOnExit();
    if (this.turnActive) {
      // 回合进行中服务器停机 = 真错误。**必须带 code/transient**：① 瞬时故障
      //（下次发送自动重启续接），不带则文案里的「中断」命中终态黑名单→永不重试；
      // ② turnError 是单槽，看门狗强杀路径也会走到这里，不带标记会覆盖掉那条。
      this.kernel.applyIntent({
        kind: 'error',
        source: 'engine',
        code: 'server-exited',
        transient: true,
        message: L('opencode server 进程退出，当前回合中断（下次发送自动重启续接）', 'opencode server exited — current turn interrupted (auto-restarts on next send)'),
      });
      this.kernel.setStatus('error', 'server-exited');
      this.settleCurrentTurn(this.cancelRequested ? 'cancelled' : 'error', undefined, false);
    } else {
      this.kernel.setStatus('closed', 'server-stopped');
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.mcpSession?.retire();
    this.engineRetry.clear();
    // 携带池里若还有未冲账的后台子代理用量 → **如实记审计 + 告警**（绝不静默）：
    // 调用方应在 dispose 前 `takeBackgroundUsage()` 冲进台账（SessionManager 的
    // close/rehome/退出三条路都这么做）；走到这里还有残量，说明那条路没接上，
    // 这笔量会随对象消失 —— 用户在「引擎兼容性诊断」里能看到它，而不是凭空少一截。
    this.usage.dispose();
    this.hubUnsub?.();
    this.hubUnsub = undefined;
    this.dirUnsub?.();
    this.dirUnsub = undefined;
    this.subagents.disposeAll();
    this.steers.disposeAll();
    this.hostExitUnsub?.();
    this.hostExitUnsub = undefined;
    this.pendingPermissions.clear();
    this.childSessionByPermission.clear();
    // 释放 = 本代内核与工具卡账作废（对齐其余引擎的 dispose 清账点；此后只可能是迟到帧兜底）。
    // 开放提问由 `pipeline.dispose` 统一按 dispose 结清（K6 发裸 resolved，此后不再有
    // 任何作答通道）；本地 flow/step 视图清理由 `questions.clear()` 跟随其后 ——
    // 顺序反了会先 reset K6 账本，让 dispose 结算变成空操作。
    //
    // 清账**只清本端台账，不向引擎发取消**：dispose 是「拆会话」，共享 server 不随之
    // 停止（会话服务端持久化，下次 resume 还能续上）；此刻发 DELETE 会把用户「稍后
    // 回这个会话继续答」的可能性一并抹掉。真正的「不再等应答」由 cancel()（用户主动
    // 停止）与引擎侧的会话关闭兜底。
    this.pipeline.dispose({ settleOpenTurn: false });
    this.questions.clear();
    this.turnWatchdog.disarm();
    // 共享 server 不杀 —— host 生命周期由主进程退出流程管理。
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    if (this.readOnly) {
      const att = await this.assertReadOnlyEnforced();
      if (!att.active) {
        throw new Error(
          L(
            `只读分支投递前断言失败（${att.detail ?? 'unknown'}）`,
            `Read-only attestation failed before dispatch (${att.detail ?? 'unknown'})`,
          ),
        );
      }
    }
    await this.ensureLive();
    if (!this.readOnly && this.mcpSession?.hasPendingSync()) {
      await this.syncMcpAccess().catch(() => undefined);
    }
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
    if (pathNotes.length) {
      const tag = L('[附件]', '[Attachment]');
      full += (full ? '\n' : '') + pathNotes.map((p) => `${tag} ${p}`).join('\n');
    }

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
    return this.steers.steer(text, attachments, messageId);
  }

  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    return this.steers.cancelSteer(messageId);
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
    if (!this.readOnly && this.mcpSession?.hasPendingSync()) {
      await this.syncMcpAccess().catch(() => undefined);
    }
    // 服务端清单缺项（会话启动后新增的文件 / GET /command 曾失败）→ 客户端
    // 展开兜底：命令 = 模板 $ARGUMENTS 代入；技能 = 全文 + base dir 提示。
    if (!this.serverCommands.has(name.toLowerCase()) && path) {
      log.info('session', 'opencode command fallback: client-side expansion', { name });
      const raw = await readCommandBody(path);
      // 与发送侧折叠共用 slashService 的唯一实现（契约 202：禁止第二份文案）。
      const text = isSkill ? buildSkillExpansionText(path, raw, args) : substituteArgs(raw, args);
      const { files, pathNotes } = this.buildAttachments(attachments);
      let full = text;
      if (pathNotes.length) {
        const tag = L('[附件]', '[Attachment]');
        full += (full ? '\n' : '') + pathNotes.map((p) => `${tag} ${p}`).join('\n');
      }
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
    if (pathNotes.length) {
      const tag = L('[附件]', '[Attachment]');
      body.text = (args ? args + '\n' : '') + pathNotes.map((p) => `${tag} ${p}`).join('\n');
    }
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
    this.selectedEffort = effort;
    await this.syncSessionModel(this.modelId, effort, false);
    const agentRes = await this.api(ocV2SessionRoute(this.sessionID, 'agent'), {
      method: 'POST',
      body: JSON.stringify({ agent: agentFor(this.plan) }),
    });
    if (!agentRes.ok) compatAudit.record('opencode', 'rejected-method', 'POST /api/session/:id/agent', `HTTP ${agentRes.status}`);
  }

  private async syncSessionModel(modelId: string, effort: string | undefined, throwOnFailure: boolean): Promise<void> {
    const { providerID, modelID } = this.parseModel(modelId);
    if (!providerID || !modelID) return;
    const ref: Json = { id: modelID, providerID };
    if (effort) ref.variant = effort;
    const res = await this.api(ocV2SessionRoute(this.sessionID, 'model'), {
      method: 'POST',
      body: JSON.stringify({ model: ref }),
    });
    if (res.ok) return;
    const detail = `HTTP ${res.status}`;
    compatAudit.record('opencode', 'rejected-method', 'POST /api/session/:id/model', detail);
    if (throwOnFailure) {
      throw new Error(L(`切换模型失败：${detail}`, `Model switch failed: ${detail}`));
    }
  }

  /**
   * 附件装配 → v2 的 `PromptInput.FileAttachment[]`：`{uri, name?}`。
   *
   * v1 是 `{type:'file', mime, url, filename}` 且 mime 由客户端判定；v2 改为
   * **URI 引用**（不再内联 base64），mime 由服务端按 URI 自行嗅探 —— 故这里
   * 只给 `uri` + `name`，只保留「该不该发原生附件」这一层判定。
   */
  private buildAttachments(attachments?: string[]): { files: Json[]; pathNotes: string[] } {
    // 分流下沉为纯函数（`opencodeAttachments.splitOpencodeAttachments`）。
    return splitOpencodeAttachments(attachments);
  }

  /**
   * 恢复既有会话后补推一帧真实上下文水位（ContextRing 免等首个回合）。
   *
   * 口径 = 官方 TUI `contextUsage`（`packages/tui/src/util/session.ts:45-73`）：
   * 取**最后一条** `type==='assistant' && tokens` 的消息五桶求和，**遇 completed
   * 压缩即停**（只认压缩边界之后的 assistant）—— 压缩刚完成、尚未产生新回合就重启
   * 时，压缩前的旧水位绝不能贴回环上（宁可本次不发帧，也不谎报）。
   * 与 TUI 的两处细微分叉（如实标注，均偏「有值优于空」）：① 跳过零输出 assistant
   * 继续找更旧一条（TUI 直接返回 undefined）；② 遇**非 completed** 压缩（running/
   * failed）不停车 —— failed 压缩下旧上下文原样保留，取压缩前水位是对的。
   *
   * **`GET /api/session/{id}` 的 `.data.tokens` 是会话生命周期累计计费量**（每次 LLM
   * 调用 `+=` 完整 prompt，`projector.ts:62-67`），拿它当水位就是 2026-10-03 的
   * 「45.15M 已超出 1M 窗口」事故（回归提交 60f389c37）—— **严禁**再回落该字段。
   *
   * 形状：`{ data: PublicSessionMessage[] }`，元素**直接**是消息（无 v1 的 `.info`
   * 包裹，v1 形状判据会让本方法静默早退、从不发帧）。`order=desc` 返回最新在前，
   * 故**从索引 0 正序**扫。
   *
   * 命中时只写 `lastStepTokens`（水位真源，让重启后压缩卡的 before 有数）。
   * **不写** `lastCumulative` / `turnTokens` —— 它们都是**会话累计计费量**口径
   * （≈4500 万），而本端点取的是「某条消息的 tokens」（当前上下文 ≈38 万），
   * 量纲不同；混用会让下一回合的兜底差分算出巨值。resume 后首回合无累计基准 →
   * 兜底按「无基准跳过」处理（少计，契约 213）。
   * fire-and-forget：任何失败静默降级只记 debug，绝不影响 resume 主流程。
   */
  private async backfillContextUsage(): Promise<void> {
    return this.usage.backfillContextUsage();
  }

  /** 服务端命令清单：`GET /api/command` → commands.update + 拦截表。 */
  private async refreshCommands(): Promise<void> {
    const res = await this.api(OC_V2_ROUTES.commands);
    if (!res.ok) return;
    const rawRows: unknown = Array.isArray(res.json)
      ? res.json
      : typeof res.json === 'object' && res.json !== null && !Array.isArray(res.json)
        ? (res.json as Json).data
        : undefined;
    if (!Array.isArray(rawRows)) return;
    const commands = rawRows
      .filter((c): c is Json => typeof c === 'object' && c !== null && !Array.isArray(c))
      .map((c) => {
        const source = typeof c.source === 'string' ? c.source.trim() : '';
        return {
          name: String(c.name ?? ''),
          description: c.description == null ? undefined : String(c.description),
          ...(source.length > 0 ? { source } : {}),
        };
      })
      .filter((c) => c.name);
    this.serverCommands = new Map(commands.map((c) => [c.name.toLowerCase(), c.name]));
    if (commands.length) this.kernel.applyIntent({ kind: 'commands.update', commands });
  }

  /**
   * 共享回合生命周期。
   *
   * **v2 关键差异**：`POST …/prompt` 与 `…/command` **立即返回 Inbox 条目**
   * （实测 4.5s 内返回，不阻塞到回合结束）。故 HTTP 响应**更不是**收尾信号 ——
   * 回合收尾一律等 `session.execution.*`。
   */
  private async runTurn(path: string, body: Json): Promise<void> {
    if (this.turnSettlement.isSpontaneous()) {
      this.settleCurrentTurn('background', undefined, false);
    }
    this.splitter.reset();
    this.toolEvents.clear();
    this.toolCards.clear();
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', emitFrames: false });
    this.usage.onTurnStart();
    const turnId = this.turnId;
    this.kernel.beginPrompt({ turnId });
    this.bg.drain();

    try {
      const done = this.turnSettlement.createPromptWaiter();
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
      this.turnSettlement.resolvePromptWaiter();
      if (this.kernel.shouldEmitIdleOnFinally(this.disposed, this.turnSettlement.isTurnActive())) {
        this.kernel.setStatus('idle');
      }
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
    if (!this.turnActive) return;
    log.warn('engine.opencode', 'turn watchdog fired — no SSE activity', { idleMin: min, turnId: this.turnId, sessionId: this.sessionID });
    this.kernel.applyIntent({
      kind: 'error',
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
    if (!this.turnActive) return;
    log.warn('engine.opencode', 'interrupt failed to recover the turn — restarting shared opencode server', { sessionId: this.sessionID });
    this.kernel.applyIntent({
      kind: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('opencode 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'opencode interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.host.stop();
  }

  async cancel(): Promise<void> {
    await this.cancelAndVerifyInterrupt();
  }

  private async cancelAndVerifyInterrupt(): Promise<boolean> {
    if (!this.sessionID) return false;
    this.turnSettlement.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    // pendingPermissions 只含权限请求（表单卡在 questions 台账）；其 reply 由 answerPermission
    // 内部 fire-and-forget（`void this.api(...).catch`），此处只需同步定格/清账，不阻塞后续 interrupt。
    for (const requestId of [...this.pendingPermissions]) void this.answerPermission(requestId);
    // 提问卡同理，但**刻意不走 answerPermission**（对齐 omp 的注释）：那条路会
    // surface 下一问，取消途中反而再挂起一轮。这里直接逐卡定格 + 清账。
    // 引擎侧必须一并取消：v2 的 pending 表单 Cache `timeToLive = infinity`
    //（`core/form.ts`），不取消就永不回收，中断后模型仍卡在 question 工具上。
    this.questions.settleOpen('cancel', {
      emitResolved: (state) => this.kernel.applyIntent(questionResolvedEventFromState(state)),
      clearFlows: true,
      onFlowCleared: (_flowId, flow) => {
        if (flow.sessionId === 'global' && !this.isGlobalFormOwner(flow.formId)) return;
        // 带 message 的 DELETE：question 工具据此返回 ToolFailure（模型可见反馈、继续），
        // 无 message 会让它 `Effect.die(CancelledError)` 直接终结整个步骤。
        // `quiet=true`：这是「用户主动停止」路径，DELETE 失败只留痕（log + 兼容审计），
        // 不再往会话里塞一张「作答未能送达」错误卡 —— 与 dispose 同口径（用户想停，
        // 此刻再弹错误卡没有可操作性）。
        void this.forms.deleteForm(
          flow.formId,
          L('用户中止了回合，未作答', 'Turn interrupted by the user before answering'),
          true,
          flow.sessionId,
        );
      },
    });
    // **必须显式 resume**：上面刻意绕开 answerPermission（避免 surface 下一问），
    // 因而也跳过了它的 `turnWatchdog.resume()`。若挂起的是 form 卡（pendingPermissions
    // 为空），看门狗会保持 paused → feed() 空转 → interrupt 无效时 onFire/onKill
    // 永不触发，「停止无效」的兜底被关掉、回合可无限挂。
    this.turnWatchdog.resume();
    this.mcpSession?.abortInFlight(this.boundGen, this.sessionID);
    await this.steers.withdrawPendingOnAbort(1_500);
    return this.sendInterrupt();
  }

  /** 裸中断：`POST /api/session/{id}/interrupt`（v2；v1 是 `/abort`）。 */
  private async sendInterrupt(): Promise<boolean> {
    if (!this.sessionID) return false;
    const res = await this.api(ocV2SessionRoute(this.sessionID, 'interrupt'), { method: 'POST' });
    return res.ok;
  }

  /**
   * 集中总闸阻断重试的严格强停 facet：不得落回不发取消、不结清 turn 的通用 dispose()。
   * 优先调严格 `cancelAndVerifyInterrupt()`（校验 `POST /interrupt` 返回 `res.ok === true`），
   * 非 2xx / 异常或 escalate=true 时按回合代际复核，先以 error 结清本地回合（阻断 handleHostExit
   * 二次发 server-exited 错误）再停共享 server。
   */
  async abortBlockedRetry(turnId: number, opts?: { escalate?: boolean }): Promise<void> {
    const isTargetTurnActive = (): boolean => !this.disposed && this.turnActive && this.turnId === turnId;
    if (!isTargetTurnActive()) return;
    if (opts?.escalate) {
      this.forceStopBlockedTurn(turnId);
      return;
    }
    try {
      const ok = await this.cancelAndVerifyInterrupt();
      if (ok) return;
      log.warn('engine.opencode', 'abortBlockedRetry: interrupt returned non-ok; force-stopping opencode host', {
        sessionId: this.sessionID,
        turnId,
      });
    } catch (err) {
      log.warn('engine.opencode', 'abortBlockedRetry: cancel/interrupt failed; force-stopping opencode host', {
        sessionId: this.sessionID,
        turnId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!isTargetTurnActive()) return;
    this.forceStopBlockedTurn(turnId);
  }

  private forceStopBlockedTurn(turnId: number): void {
    if (this.disposed || !this.turnActive || this.turnId !== turnId) return;
    this.engineRetry.clear();
    // 先结清本地回合（turnActive=false），避免后续 host.stop() → handleHostExit() 补发第二条 server-exited 错误。
    this.settleCurrentTurn('error', undefined, false);
    this.host.stop();
  }

  async setModel(modelId: string): Promise<void> {
    // v2 的会话模型在每次 step 重新解析；已建会话时立即下发即可影响当前回合的后续模型调用。
    // 先等引擎接收再翻本地态，失败由 SessionManager 回滚，保留最近一次实际使用的 thinking variant。
    if (this.sessionID) await this.syncSessionModel(modelId, this.selectedEffort, true);
    this.modelId = modelId;
    this.emitModels();
  }

  async setMode(mode: PermissionMode): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换权限模式', 'Read-only branch cannot change permission mode'));
    this.mode = mode;
    this.kernel.applyIntent({ kind: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 切到 auto/yolo 时自动应答所有挂起的权限请求（纯权限轴行为）。
    if (mode === 'auto' || mode === 'yolo') {
      // 自动放行只改本地状态；reply 由 answerPermission 内部 fire-and-forget，不等网络回执。
      for (const id of [...this.pendingPermissions]) {
        void this.answerPermission(id, mode === 'yolo' ? 'always' : 'once');
      }
    }
  }

  /** plan 轴独立开关：下条 prompt 前的 syncSessionSelection 生效；权限档原样保留。 */
  async setPlanMode(active: boolean): Promise<void> {
    if (this.readOnly) throw new Error(L('只读分支不可切换 Plan 模式', 'Read-only branch cannot toggle Plan mode'));
    this.plan = active;
    this.kernel.applyIntent({ kind: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  /**
   * 权限 / 表单应答。
   *
   * UI optionId **就是**线上取值（`once|always|reject`），v2 的 `Permission.Reply`
   * 枚举与之一致 —— 但**端点与 body 形状都变了**：
   *   v1: `POST /session/{id}/permissions/{permissionID}` body `{response}`
   *   v2: `POST /api/session/{id}/permission/{requestID}/reply` body `{decision}`
   *
   * 表单（v2 的 ask 面）走**逐问台账**：卡 requestId = `${formId}#${idx}`，
   * 收齐后一次性 `POST …/form/{formID}/reply` body `{answer: {<fields[].key>: value}}`。
   */
  answerPermission(
    requestId: string,
    optionId?: string | string[],
    note?: string,
  ): boolean | PermissionAnswerOutcome | Promise<PermissionAnswerOutcome> | void {
    const noteText = note?.trim();
    // **必须先查逐问台账**：卡 requestId 是 `frm_x#0`，按前缀判会把整个
    // `frm_x#0` 当表单 id 拼进 URL（`/form/frm_x%230/reply` → 404）。
    const step = this.questions.getStep(requestId);
    // 本端账上对该卡的认知（未知 = 进程重启/会话恢复后的持久化卡片）。
    const known = this.questions.getQuestion(requestId);
    if (step) {
      // 已结清旧题的迟到/重复作答：幂等丢弃（不覆盖已定格答案、不重开下一问，
      // 也不 resume 看门狗 —— 此刻仍有别的卡在等待用户思考）。
      if (!known || known.status !== 'pending') return false;
      // 用户应答 = 离开等待态：恢复看门狗计时（多问流程 back/next 分支会再次
      // surface → 再次 pause，净效果仍是暂停；terminal 分支则正常恢复）。
      this.turnWatchdog.resume();
      try {
        return this.forms.answerStep(step, optionId, noteText);
      } catch (err) {
        // 本地校验拒收时卡片仍在等待用户修正，保持看门狗暂停。
        this.turnWatchdog.pause();
        throw err;
      }
    }
    // 台账里没有、但形如表单卡：本端没有该表单的字段清单（会话恢复/进程重启后
    // 引擎侧表单仍 pending —— 服务端 pending 态 Cache 的 TTL 是 infinity；或旧版本
    // 遗留的持久化卡片）。此时向服务端**读回字段清单**再作答 —— 按前缀盲目 DELETE
    // 会把用户刚点的那个答案丢掉，正是「点了没反应」的另一种形态。
    if (requestId.startsWith('frm_')) {
      // 但**已结清的旧题**（`formSteps` 收卡时已删、registry 仍记得结论）不能再走
      // 兜底复活：那会把旧卡的迟到点击当成有效作答覆盖已定格答案并重开下一问。
      if (known && known.status !== 'pending') return false;
      this.turnWatchdog.resume();
      return this.forms.answerWithoutLedger(requestId, optionId, noteText);
    }
    this.turnWatchdog.resume();
    const decision: OcPermissionReply =
      optionId === 'always' ? 'always' : optionId === 'reject' || optionId === undefined ? 'reject' : 'once';
    // **路由归属**：子代理（子会话）发起的权限请求必须回子会话路由，否则服务端
    // `requireOwnedRequest` 按 `{sessionID}/{requestID}` 判归属、用父 id 回必 404。
    const routeSession = this.childSessionByPermission.get(requestId) ?? this.sessionID;
    this.pendingPermissions.delete(requestId);
    this.childSessionByPermission.delete(requestId);
    this.kernel.applyIntent({ kind: 'permission.resolved', requestId, optionId: optionId ?? 'reject', note });
    if (this.turnActive) this.kernel.setStatus('running');
    void this.api(ocV2SessionRoute(routeSession, `permission/${encodeURIComponent(requestId)}/reply`), {
      method: 'POST',
      body: JSON.stringify(note ? { decision, message: note } : { decision }),
    }).catch(() => undefined);
  }

  /**
   * `permission.asked` 唯一处理出口（父会话与子会话共用，防两处口径分叉）。
   *
   * `sessionId` = **请求归属的引擎会话**（父 `this.sessionID` / 子会话 id）：
   *   · 子会话请求必须记入 `childSessionByPermission`，`answerPermission` 据此把
   *     reply 打到子会话路由（否则服务端 404，子代理工具永久挂起 → 看门狗误杀）；
   *   · 自动档（auto/yolo/unattended）直接放行，同样经 `answerPermission` 走该路由；
   *   · 其余档位出卡。子会话的卡也走同一 `this.turnId`（父回合），与过程流同流。
   */
  private handlePermissionAsked(sessionId: string, permission: OpencodeDecodedPermissionAsked): void {
    const id = permission.id;
    if (!id) return;
    if (this.readOnly) {
      log.warn('session', 'read-only permission request rejected', {
        sessionId: sessionId || this.sessionID,
        engine: 'opencode',
        toolCategory: String((permission as { action?: unknown }).action ?? 'unknown').slice(0, 40),
        reason: 'tool-deny',
      });
      this.pendingPermissions.delete(id);
      this.childSessionByPermission.delete(id);
      const routeSession = sessionId || this.sessionID;
      void this.api(ocV2SessionRoute(routeSession, `permission/${encodeURIComponent(id)}/reply`), {
        method: 'POST',
        body: JSON.stringify({ decision: 'reject', message: readOnlyDenyMessage() }),
      })
        .then((res) => {
          if (!res.ok) this.failReadOnlyPermissionSettlement('respond-failed');
        })
        .catch(() => this.failReadOnlyPermissionSettlement('transport-error'));
      return;
    }
    if (sessionId !== this.sessionID) this.childSessionByPermission.set(id, sessionId);
    if (this.mode === 'auto' || this.mode === 'yolo' || this.opts.unattended) {
      this.pendingPermissions.add(id);
      // SSE 事件回调不能阻塞后续帧；自动放行的 reply 由 answerPermission 内部 fire-and-forget。
      void this.answerPermission(id, this.mode === 'yolo' ? 'always' : 'once');
      return;
    }
    this.pendingPermissions.add(id);
    this.kernel.applyIntent(buildPermissionAskedFrameFromDecoded(permission, this.turnId));
    this.kernel.setStatus('awaiting');
    this.turnWatchdog.pause();
  }
  private failReadOnlyPermissionSettlement(reason: string): void {
    if (!this.readOnly || this.readOnlySettlementFailed) return;
    this.readOnlySettlementFailed = true;
    log.warn('session', 'opencode read-only permission settlement failed', {
      sessionId: this.sessionID || 'opencode',
      engine: 'opencode',
      phase: 'permission',
      reason,
    });
    void this.cancel().catch(() => undefined);
  }

  async assertReadOnlyEnforced(): Promise<{ enforcement: 'permission-ruleset'; active: boolean; toolMode?: 'read-only-tools'; detail?: string }> {
    if (!this.readOnly) return { enforcement: 'permission-ruleset', active: false, detail: 'not-read-only' };
    if (!this.sessionID || this.disposed) return { enforcement: 'permission-ruleset', active: false, detail: 'not-live' };
    if (this.readOnlySettlementFailed) return { enforcement: 'permission-ruleset', active: false, detail: 'interaction-settlement-failed' };
    if (this.readOnlyDriftSeen) {
      return {
        enforcement: 'permission-ruleset',
        active: false,
        toolMode: 'read-only-tools',
        detail: this.readOnlyDriftReason ?? 'rules-drift',
      };
    }
    // 每次投递前重新 GET 权威会话权限；禁止用 PATCH 目标规则掩盖已发生的漂移。
    try {
      await this.host.ensure(undefined, this.currentDirectory);
    } catch {
      return { enforcement: 'permission-ruleset', active: false, toolMode: 'read-only-tools', detail: 'rules-unverified' };
    }
    const res = await this.api(ocV2SessionRoute(this.sessionID));
    if (!res.ok) {
      this.readOnlyRulesApplied = false;
      return { enforcement: 'permission-ruleset', active: false, toolMode: 'read-only-tools', detail: 'rules-unverified' };
    }
    const data = (res.json as Json | undefined)?.data as Json | undefined;
    const expected = buildOpencodeReadOnlyRules(
      this.opts.extraDirs,
      internalDirRules() as unknown as Parameters<typeof buildOpencodeReadOnlyRules>[1],
    );
    const expectedFingerprint = readOnlyRuleFingerprint(expected);
    const actualFingerprint = readOnlyRuleFingerprint(data?.permissions);
    if (!actualFingerprint || actualFingerprint !== expectedFingerprint) {
      const detail = actualFingerprint === undefined ? 'rules-missing' : 'rules-drift';
      this.readOnlyRulesApplied = false;
      if (this.readOnlyArmed) {
        this.readOnlyDriftSeen = true;
        this.readOnlyDriftReason = detail;
        log.warn('session', 'opencode read-only runtime rules drift detected', {
          sessionId: this.sessionID || 'opencode',
          engine: 'opencode',
          phase: 'runtime',
          reason: detail,
        });
        void this.cancel().catch(() => undefined);
      }
      return { enforcement: 'permission-ruleset', active: false, toolMode: 'read-only-tools', detail };
    }
    this.readOnlyRulesApplied = true;
    this.readOnlyArmed = true;
    return { enforcement: 'permission-ruleset', active: true, toolMode: 'read-only-tools' };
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
      this.kernel.applyIntent({
        kind: 'error',
        source: 'engine',
        message: L('压缩失败 (HTTP ' + res.status + ')', 'Compaction failed (HTTP ' + res.status + ')'),
      });
      return;
    }
    // 压缩是**异步 Inbox 项** —— 起跑帧在此发，收尾由 compaction.ended/failed 驱动
    //（契约：压缩卡必须成对，且不做成 text.delta 混入正文）。
    this.usage.openCompactionCard();
  }

  // -------------------------------------------------------------- events

  /** 子代理父卡开启（幂等）。 */
  private openChildCard(callId: string, toolName: string, description: string | undefined, input: Json): void {
    if (!this.subagents.markOpened(callId, this.turnId)) return;
    this.toolCards.emitOpen({
      turnId: this.turnId,
      toolCallId: callId,
      mode: 'patch',
      title: description?.trim() || firstString(input.agent, input.subagent_type, toolName),
      toolName,
      toolKind: 'task',
      status: 'in_progress',
    });
  }

  /** 子代理元数据（model/stats）单帧下发 —— 运行中就让卡面出现模型徽标。 */
  private emitChildMeta(toolCallId: string, childId: string | undefined): void {
    this.subagents.emitChildMeta(toolCallId, childId);
  }

  private subscribe(): void {
    this.hubUnsub?.();
    this.hubUnsub = this.hub.subscribe(this.currentDirectory, this.sessionID, (evt) => this.onSse(evt));
    // 目录级订阅：v2 的目录刷新事件（agent/command/skill/model …）**不带会话键**，
    // 走不了按会话派发 —— 不订阅就会丢掉命令清单与模型目录的刷新。
    this.dirUnsub?.();
    this.dirUnsub = this.hub.subscribeDirectory(this.currentDirectory, (evt) => this.onDirEvent(evt));
    this.boundGen = this.host.gen;
    this.mcpSession?.registerBinding(this.boundGen, this.sessionID);
  }

  /** 热更新会话 MCP 权限（设置变化时由 SessionManager 触发，串行化 GET→merge→PATCH 并即时更新 Router）。 */
  syncMcpAccess(): Promise<void> {
    if (this.disposed || !this.mcpSession || !this.sessionID) return Promise.resolve();
    return this.mcpSession.syncLiveAccess({
      hostGen: this.boundGen,
      engineSessionId: this.sessionID,
      readOnly: this.readOnly,
      baseRules: this.extraDirRules() as unknown as OpencodePermissionRule[],
      isDisposed: () => this.disposed,
      readSessionPermissions: async (sid) => {
        const res = await this.api(ocV2SessionRoute(sid));
        if (!res.ok) {
          throw new Error(`GET /api/session/${sid} permissions failed (HTTP ${res.status})`);
        }
        const data = (res.json as Json | undefined)?.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw new Error(`GET /api/session/${sid} returned invalid session payload`);
        }
        const perms = (data as Json).permissions;
        if (Array.isArray(perms)) return perms as OpencodePermissionRule[];
        // 仅当响应已确认为合法会话对象（带非空 id）且未设置 permissions 时视作确认空表；
        // 其他畸形响应（HTML 200 / 非数组 permissions / 空 data）一律抛错，禁止按空表 PATCH。
        if ((perms === undefined || perms === null) && typeof (data as Json).id === 'string' && (data as Json).id) {
          return [];
        }
        throw new Error(`GET /api/session/${sid} returned invalid permissions shape`);
      },
      patchSessionPermissions: async (sid, rules) => {
        const res = await this.api(ocV2SessionRoute(sid), {
          method: 'PATCH',
          body: JSON.stringify({ permissions: rules }),
        });
        if (!res.ok) {
          compatAudit.record('opencode', 'rejected-method', 'PATCH /api/session/:id permissions', `HTTP ${res.status}`);
          throw new Error(`PATCH /api/session/${sid} permissions failed (HTTP ${res.status})`);
        }
      },
    });
  }

  /**
   * 工作目录漂移统一入口（`session.moved` 与 resume/换代对账共用）。
   *
   * v2 的 `session_move` / worktree 工具会在回合安全边界把会话搬到别的目录。
   * 搬走后 `/api/event` 仍是**跨全部 location 的全局流**（协议文档：across all
   * server locations），既有 SSE 订阅不需要重连；但**位置级 HTTP 端点**
   *（`/api/command`、`/api/form` 等）必须改用新目录头，否则仍打旧 location。
   * 会话级端点由服务端按 session 路由，不受影响。`/api/model` 由 host 统一拉取
   *（`OpencodeServerHost.getCatalog` 当前按 server 默认 location），不在本方法的覆盖面。
   */
  private applyDirectoryMove(next: string): void {
    if (!next || sameOpencodeDir(next, this.currentDirectory)) return;
    const prev = this.currentDirectory;
    this.currentDirectory = next;
    // SessionManager 据此更新 meta.cwd/engineSessionCwd，并重置跨根的变更台账。
    this.kernel.applyIntent({ kind: 'session.meta', patch: { cwd: next, engineSessionCwd: next } });
    log.info('engine.opencode', 'session working directory changed', { sessionId: this.sessionID, prev, next });
    // 命令清单按 location 解析；目录/表单读取都走 api()（已用 currentDirectory），无需另拉。
    void this.refreshCommands().catch(() => undefined);
  }

  /** 廉价 location 对账：SSE 是**易失流**（协议明言断线期间事件会丢），断线重连
   *  窗口可能错过 `session.moved`。每次发送前用 `GET /api/session/:id` 的 location
   *  兜一次，防位置级请求一直打旧目录。失败静默（下次再试）。 */
  private async reconcileDirectoryFromServer(): Promise<void> {
    if (!this.sessionID) return;
    try {
      const res = await this.api(ocV2SessionRoute(this.sessionID));
      if (!res.ok) return;
      const data = (res.json as Json | undefined)?.data as Json | undefined;
      const dir = firstString((data?.location as Json | undefined)?.directory);
      if (dir) this.applyDirectoryMove(dir);
    } catch {
      /* 对账失败不阻断 prompt */
    }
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
    if (
      (evt.type === 'form.created' || evt.type === 'form.replied' || evt.type === 'form.cancelled') &&
      sessionIdOf(evt) === 'global'
    ) {
      if (evt.location?.directory && !sameOpencodeDir(evt.location.directory, this.currentDirectory)) return;
      const decoded = decodeOpencodeInboundSse(evt, { census: this.dialectCensus });
      if (decoded.event.kind !== 'form') return;
      const formEvent = decoded.event.event;
      if (evt.type === 'form.created') {
        const formId = formEvent.formId;
        if (!formId) return;
        if (!this.turnActive) {
          queueMicrotask(() => {
            if (this.isGlobalFormClaimed(formId) || loggedDroppedGlobalForms.has(formId)) return;
            if (loggedDroppedGlobalForms.size >= 128) loggedDroppedGlobalForms.clear();
            loggedDroppedGlobalForms.add(formId);
            log.warn('engine.opencode', 'global form.created dropped (no active turn claimed it)', {
              formId,
              sessionId: this.sessionID,
            });
          });
          return;
        }
        if (this.opts.unattended) {
          // 让同目录交互式会话在同步派发内先抢占所有权，无人值守会话仅在无人认领时兜底取消。
          queueMicrotask(() => {
            if (this.disposed || !this.turnActive) return;
            if (!this.claimGlobalForm(formId)) return;
            this.forms.handleDecodedSse('global', formEvent);
          });
          return;
        }
        if (!this.claimGlobalForm(formId)) return;
        this.forms.handleDecodedSse('global', formEvent);
        return;
      }
      if (!this.questions.getFlow(formEvent.formId)) return;
      this.forms.handleDecodedSse('global', formEvent);
      return;
    }
    if (evt.type === 'command.updated') void this.refreshCommands().catch(() => undefined);
    else if (evt.type === 'model.updated' || evt.type === 'provider.updated') {
      void this.host
        .getCatalog(false, true, this.currentDirectory)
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

  /** prompt 前置：server 代次变了（崩溃重启）→ 验会话 + 重订阅。
   *
   *  另含**目录残缺自愈**：适配器持有自己的 `this.catalog` 快照（只在启动、
   *  server 换代、目录事件时刷新），若它落在未就绪状态（`settled === false`），
   *  这个残缺快照会**伴随整个会话** —— 经 `emitModels` 把残缺 `available` 下发，
   *  渲染层 `Composer` 因「available 非空」不再走目录兜底，选择器少模型；
   *  `entryOf` 查不到还会连带影响档位与窗口。故每次 prompt 前给一次复核机会。
   *  （开销可控：host 侧对未就绪目录有重拉节流，命中节流时是纯内存返回。） */
  private async ensureLive(): Promise<void> {
    await this.host.ensure(undefined, this.currentDirectory);
    if (this.host.gen === this.boundGen) {
      if (this.catalog.settled === false) await this.refreshCatalogIfSettled();
      // SSE 易失：断线窗口可能错过 session.moved，发送前做一次廉价 location 对账。
      await this.reconcileDirectoryFromServer();
      return;
    }
    if (this.boundGen !== -1) this.kernel.advanceEpoch();
    this.catalog = await this.host.getCatalog(false, false, this.currentDirectory);
    const res = await this.api(ocV2SessionRoute(this.sessionID));
    if (!res.ok) {
      this.sessionID = await this.createSession();
      this.kernel.applyIntent({ kind: 'session.meta', patch: { engineSessionId: this.sessionID } });
    } else {
      // 换代/断线期间可能错过 `session.moved` —— 以服务端 location 对账。
      const data = (res.json as Json | undefined)?.data as Json | undefined;
      const dir = firstString((data?.location as Json | undefined)?.directory);
      if (dir) this.applyDirectoryMove(dir);
      if (!this.readOnly && this.mcpSession) await this.grantExtraDirs(this.sessionID, data?.permissions);
    }
    this.subscribe();
    if (this.readOnly) {
      this.readOnlyRulesApplied = false;
      this.readOnlyArmed = false;
      this.readOnlyDriftSeen = false;
      this.readOnlyDriftReason = undefined;
      await this.ensureReadOnlyRules();
    }
  }

  /** 重拉目录；**只在结果确有改善时**覆盖并广播（避免用残缺集顶掉已有值）。 */
  private async refreshCatalogIfSettled(): Promise<void> {
    try {
      const next = await this.host.getCatalog(false, false, this.currentDirectory);
      if (this.disposed) return;
      const improved = next.models.length > this.catalog.models.length || next.settled !== false;
      if (!improved || next.models.length === 0) return;
      this.catalog = next;
      this.emitModels();
    } catch {
      /* 目录重拉失败不阻断 prompt（下次再试） */
    }
  }

  /**
   * 主会话事件投影（v2 事件族）。
   *
   * 与 v1 的结构性差异：v1 靠 `message.part.updated` 全量快照 + 自算增量，
   * 且要先由 `message.updated` 建 role/mode 表才能过滤 user echo；v2 的
   * text/reasoning/tool 各有 started/delta/ended，**事件自带 assistantMessageID
   * 与 ordinal**，不需要 role 表。
   */
  getDialectCensus(): DialectCensusSnapshot {
    return this.dialectCensus.snapshot();
  }

  private onSse(evt: OpencodeSseEvent): void {
    if (this.disposed) return;
    // 录制器旁路：只读透传解码后的事件（不改 evt、不影响任何分支）。
    try {
      this.opts.onSseTap?.({ type: evt.type, data: (evt.data ?? {}) as Json });
    } catch {
      /* 采集是旁路：失败不许影响真实事件处理 */
    }
    this.turnWatchdog.feed();
    const decoded = decodeOpencodeInboundSse(evt, { census: this.dialectCensus });
    this.pipeline.applyDecodeResult(decoded.result);
    const e = decoded.event;
    switch (e.kind) {
      // -------------------------------------------- 回合收尾（v2 唯一真源）
      case 'session.execution.succeeded': {
        this.engineRetry.settle('recovered');
        this.settleViaEnvelope(this.cancelRequested ? 'cancelled' : this.turnHadError ? 'error' : 'end_turn');
        return;
      }
      case 'session.execution.failed': {
        this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
        if (!this.cancelRequested) {
          this.kernel.applyIntent({
            kind: 'error',
            turnId: this.turnId,
            source: 'provider',
            message: e.message,
            code: e.code,
            ...(e.status !== undefined ? { status: e.status } : {}),
            ...(e.raw ? { raw: e.raw } : {}),
          });
        }
        this.engineRetry.settle(this.cancelRequested ? 'cancelled' : 'exhausted');
        this.settleViaEnvelope(this.cancelRequested ? 'cancelled' : 'error');
        return;
      }
      case 'session.execution.interrupted': {
        if (e.reason !== 'user' && !this.cancelRequested) {
          this.turnSettlement.submit({ kind: 'turn.settlement', op: 'error-flagged' });
        }
        this.engineRetry.settle(
          this.cancelRequested || e.reason === 'user' ? 'cancelled' : 'exhausted',
        );
        this.settleViaEnvelope(this.cancelRequested || e.reason === 'user' ? 'cancelled' : 'error');
        return;
      }
      case 'session.idle': {
        compatAudit.record('opencode', 'deprecated-event', 'sse:session.idle', e.raw);
        return;
      }
      // -------------------------------------------- 文本 / 推理（真增量）
      case 'session.text.delta': {
        if (this.cancelRequested || !this.turnActive || !e.delta) return;
        for (const p of this.splitter.push(e.delta)) {
          this.kernel.applyIntent({ kind: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId: this.turnId, text: p.text });
        }
        return;
      }
      case 'session.reasoning.delta': {
        if (this.cancelRequested || !this.turnActive) return;
        if (e.delta) this.kernel.applyIntent({ kind: 'thinking.delta', turnId: this.turnId, text: e.delta });
        return;
      }
      case 'session.inbox.enqueued': {
        if (e.synthetic) this.subagents.settleBackgroundOnSynthetic(e.synthetic);
        return;
      }
      case 'session.inbox.delivered': {
        if (e.inboxId) this.steers.ackSteer(e.inboxId);
        return;
      }
      case 'session.inbox.cancelled': {
        if (e.inboxId) this.steers.handleInboxCancelled(e.inboxId);
        return;
      }
      // -------------------------------------------- 工具生命周期
      case 'tool':
        this.toolEvents.onDecodedToolEvent(e.event);
        return;
      // -------------------------------------------- 用量
      case 'session.step.ended': {
        this.usage.onStepEnded(e.tokens, e.cost);
        return;
      }
      case 'session.step.failed': {
        if (e.tokens || e.cost > 0) {
          this.usage.onStepEnded(
            e.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
            e.cost,
          );
        }
        return;
      }
      case 'session.usage.updated': {
        this.usage.onUsageUpdated(e.tokens);
        return;
      }
      // -------------------------------------------- 压缩（v2 事件族）
      case 'session.compaction.started': {
        this.usage.onCompactionStarted();
        if (!this.turnSettlement.isPromptPending()) {
          this.turnSettlement.submit({ kind: 'turn.settlement', op: 'pending-background-kind', backgroundKind: 'compact' });
        }
        return;
      }
      case 'session.compaction.ended': {
        this.usage.finishCompaction(true);
        if (this.turnSettlement.isSpontaneous() && this.turnSettlement.activeTurn?.backgroundKind === 'compact') {
          this.settleCurrentTurn('background', 'compact');
        }
        return;
      }
      case 'session.compaction.failed': {
        this.usage.finishCompaction(false, e.errorMessage);
        if (this.turnSettlement.isSpontaneous() && this.turnSettlement.activeTurn?.backgroundKind === 'compact') {
          this.settleCurrentTurn('background', 'compact');
        }
        return;
      }
      case 'permission.asked': {
        this.handlePermissionAsked(this.sessionID, e.permission);
        return;
      }
      // -------------------------------------------- 表单（v2 的 ask 面）
      case 'form': {
        this.forms.handleDecodedSse(this.sessionID, e.event);
        return;
      }
      // -------------------------------------------- 会话生命周期
      case 'session.moved': {
        if (e.directory) this.applyDirectoryMove(e.directory);
        return;
      }
      case 'session.created': {
        if (e.sessionId && e.parentId === this.sessionID) {
          this.mcpSession?.registerEngineChild(this.boundGen, e.sessionId);
        }
        this.subagents.onSessionCreated(e);
        return;
      }
      case 'session.synthetic': {
        this.subagents.settleBackgroundOnSynthetic(e.synthetic);
        return;
      }
      case 'session.retry.scheduled':
        if (this.turnActive) {
          this.engineRetry.scheduled({
            attempt: e.attempt,
            nextAt: e.nextAt,
            message: e.message,
            assistantMessageId: e.assistantMessageId,
          });
        }
        return;
      case 'session.execution.started': {
        if (!this.turnSettlement.isPromptPending() && !this.turnSettlement.isSpontaneous()) {
          this.splitter.reset();
          this.toolCards.clear();
          this.turnSettlement.submit({ kind: 'turn.settlement', op: 'spontaneous-started', origin: 'background' });
          this.usage.onTurnStart();
        }
        return;
      }
      case 'session.step.started': {
        this.engineRetry.stepStarted(e.assistantMessageId);
        return;
      }
      case 'session.model.selected':
      case 'ignored':
      case 'unknown':
        return;
    }
  }
  // ------------------------------------------------------------- usage

  takeBackgroundUsage(): UsageInfo | undefined {
    return this.usage.takeBackgroundUsage();
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    return this.usage.snapshotInFlightUsage();
  }

  private settleViaEnvelope(promptReason: string): void {
    if (this.turnSettlement.isSpontaneous()) {
      this.settleCurrentTurn('background');
    } else {
      this.settleCurrentTurn(promptReason);
    }
  }

  /**
   * 回合终态：开放提问统一交给 pipeline/K6 结清（正常 end_turn/background 只收口
   * 回合级前台卡，会话级提问存活；取消/错误全清；dispose 另走 pipeline.dispose）。
   * 适配器只按 K6 结果同步本地 flow/step 视图 —— 不再用 `questions.settleOpen(...)`
   * 这类与 stopReason 无关的手工口径（它会把取消/错误也按「正常回合末」处理）。
   */
  private settleQuestionsForTurn(stopReason: string): void {
    const res = this.pipeline.settleQuestionsOnTurnEnd({
      stopReason,
      turnId: this.turnId,
      ...(stopReason === 'cancelled' ? { userStopped: true } : {}),
    });
    const flowIds = new Set<string>();
    for (const record of res.settled) {
      this.questions.dropStep(record.requestId);
      if (record.flowId !== undefined) flowIds.add(record.flowId);
    }
    for (const flowId of flowIds) {
      if (this.questions.getStepIdsForFlow(flowId).length === 0) this.questions.deleteFlow(flowId);
    }
  }

  private settleCurrentTurn(
    stopReason: string,
    explicitBackgroundKind?: 'compact' | 'goal-idle' | 'task',
    emitIdle?: boolean,
  ): void {
    if (!this.turnSettlement.isTurnActive()) return;
    this.mcpSession?.abortInFlight(this.boundGen, this.sessionID);
    const wasSpontaneous = this.turnSettlement.isSpontaneous();
    this.settleQuestionsForTurn(stopReason);
    this.engineRetry.settle(this.cancelRequested ? 'cancelled' : 'exhausted');
    if (stopReason === 'cancelled' || stopReason === 'error' || this.cancelRequested) {
      this.steers.cancelUnconsumedSteers();
    }
    for (const p of this.splitter.flush()) {
      this.kernel.applyIntent({ kind: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId: this.turnId, text: p.text });
    }
    const usage = this.usage.finishTurnUsage();
    const backgroundKind = explicitBackgroundKind ?? (wasSpontaneous ? (this.turnSettlement.activeTurn?.backgroundKind ?? 'task') : undefined);
    this.turnSettlement.submit({
      kind: 'turn.settlement',
      op: 'turn-finished',
      stopReason,
      ...(backgroundKind !== undefined ? { backgroundKind } : {}),
      usage,
      backgroundPending: this.bg.hasPending(),
      emitIdle: emitIdle ?? (wasSpontaneous && !this.turnSettlement.isPromptPending() && !this.disposed),
    });
    this.usage.resetAfterTurnEnd();
    this.toolEvents.clear();
    if (!this.readOnly && !this.disposed && this.mcpSession?.hasPendingSync()) {
      void this.syncMcpAccess().catch(() => undefined);
    }
  }

  // ------------------------------------------------------------ 内部小件

  private resetBackgroundLedger(): void {
    this.bg.quietReset();
  }
  private emitModels(): void {
    this.kernel.applyIntent({ kind: 'models.update', current: this.modelId, available: this.catalog.models.map((m) => m.slug) });
  }

  private entryOf(slug: string): (typeof this.catalog.models)[number] | undefined {
    return this.catalog.models.find((m) => m.slug === slug);
  }

  private parseModel(modelId = this.modelId): { providerID: string; modelID: string } {
    const idx = modelId.indexOf('/');
    if (idx <= 0) return { providerID: '', modelID: '' };
    return { providerID: modelId.slice(0, idx), modelID: modelId.slice(idx + 1) };
  }

  /**
   * 额外根目录 → 会话级 permission 规则。
   *
   * v2 的 `Permission.Rule` 是 `{action, resource, effect}`（v1 是
   * `{permission, pattern, action}`）—— **字段名与枚举值都变了**：
   * `action` 现在是动作名（如 `external_directory`），`resource` 是作用资源，
   * `effect` ∈ `allow|deny|ask`。
   *
   * **必须显式加回 `ask *`**（2026-10 适配）：v2.0.26 起引擎默认删掉了
   * `external_directory: ask`（默认 wildcard allow），cwd 外访问不再弹卡。
   * cyberslots 的权限模式 UX 依赖「cwd 外先问」的旧语义，故这里显式恢复；
   * 额外根的 allow 排在 ask **之后**（权限规则后匹配覆盖前匹配）。
   */
  private extraDirRules(): Json[] {
    const rules: Json[] = [{ action: 'external_directory', resource: '*', effect: 'ask' }];
    for (const dir of this.opts.extraDirs ?? []) {
      rules.push({
        action: 'external_directory',
        resource: `${dir.replaceAll('\\', '/').replace(/\/+$/, '')}/*`,
        effect: 'allow',
      });
    }
    // 引擎内部目录（tool-output / tmp / config / shell 输出）必须放行，否则模型
    // 按系统提示访问它们时会弹卡（见 internalDirRules 注释）。
    rules.push(...internalDirRules());
    return rules;
  }

  /**
   * 新建会话（v2 路径 `/api/session`，body 带 location + permissions 预放行）。
   *
   * **必须显式带 `location.directory = currentDirectory`**（2026-10-03 真机实证）：服务端
   * `session.create` handler 用 `ctx.payload.location ?? { directory: process.cwd() }`
   *（`packages/server/src/handlers/session.ts`），而 serve 进程 cwd = userData
   *（`OpencodeServerHost` spawn `{ cwd: app.getPath('userData') }`）—— 不带 location
   * 会把会话注册到 userData 项目，用户仓库整个变成「外部目录」，子代理读仓库文件
   * 即触发 `external_directory` 权限（本次事故的源头）。`x-opencode-directory` 头
   * 对该端点**无效**（handler 不读 Location.Service）。
   * 子会话由引擎侧建（`parentID` 分支不带 location）→ 自动继承父 location，无需另处理。
   * `currentDirectory` 会跟随 `session.moved` 更新（引擎可把会话搬到 worktree）。
   */
  private async createSession(): Promise<string> {
    const rules = this.readOnly
      ? buildOpencodeReadOnlyRules(this.opts.extraDirs, internalDirRules() as unknown as Parameters<typeof buildOpencodeReadOnlyRules>[1])
      : this.mcpSession
        ? this.mcpSession.buildCreateRules(this.extraDirRules() as unknown as OpencodePermissionRule[])
        : this.extraDirRules();
    const body = JSON.stringify({
      location: { directory: this.currentDirectory },
      ...(rules.length ? { permissions: rules } : {}),
    });
    let res = await this.api(OC_V2_ROUTES.sessions, { method: 'POST', body });
    // 只读分支服务端拒收 permissions 字段（400/422）必须 fail-closed：严禁无权限重试。
    if (this.readOnly && !res.ok && (res.status === 400 || res.status === 422)) {
      compatAudit.record('opencode', 'rejected-method', 'POST /api/session permissions', `HTTP ${res.status}`);
      throw new Error(L(`opencode 拒绝只读权限规则集 (HTTP ${res.status})`, `opencode rejected the read-only permissions ruleset (HTTP ${res.status})`));
    }
    // 仅当服务端**明确拒绝 permissions 字段**（400/422）时才无权限重发（非只读会话）。对 5xx/401
    // 重发会重复建会话（服务端不传 id 时每次生成新 id → 孤儿会话）。
    if (!res.ok && rules.length && (res.status === 400 || res.status === 422)) {
      res = await this.api(OC_V2_ROUTES.sessions, {
        method: 'POST',
        body: JSON.stringify({ location: { directory: this.currentDirectory } }),
      });
    }
    if (!res.ok) throw new Error(L(`opencode 建会话失败 (HTTP ${res.status})`, `opencode session creation failed (HTTP ${res.status})`));
    const j = res.json as Json | undefined;
    // v2 信封：`{data:{id}}`（v1 裸 `{id}`）。
    const sid = String((j?.data as Json | undefined)?.id ?? j?.id ?? '');
    if (!sid) throw new Error(L('opencode 建会话未返回 id', 'opencode session creation returned no id'));
    if (this.readOnly) this.readOnlyRulesApplied = true;
    return sid;
  }

  /** 只读规则 PATCH（fail-closed：失败/拒收原样抛错）。 */
  private async applyReadOnlyRules(sid: string, current?: unknown): Promise<void> {
    const rules = buildOpencodeReadOnlyRules(this.opts.extraDirs, internalDirRules() as unknown as Parameters<typeof buildOpencodeReadOnlyRules>[1]);
    if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(rules)) {
      this.readOnlyRulesApplied = true;
      return;
    }
    const res = await this.api(ocV2SessionRoute(sid), {
      method: 'PATCH',
      body: JSON.stringify({ permissions: rules }),
    });
    if (!res.ok) {
      compatAudit.record('opencode', 'rejected-method', 'PATCH /api/session/:id permissions', `HTTP ${res.status}`);
      this.readOnlyRulesApplied = false;
      throw new Error(L(`opencode 只读权限规则下发失败 (HTTP ${res.status})`, `opencode read-only permissions update failed (HTTP ${res.status})`));
    }
    this.readOnlyRulesApplied = true;
  }

  /** 已存会话（resume/fork 首启）补权限规则：只读走 fail-closed PATCH；常规补 extraDirs 预放行。 */
  private async grantExtraDirs(sid: string, current?: unknown): Promise<void> {
    if (this.readOnly) {
      await this.applyReadOnlyRules(sid, current);
      return;
    }
    if (this.mcpSession && current !== undefined && current !== null && !Array.isArray(current)) {
      this.mcpSession.markSyncPending();
      log.warn('engine.opencode', 'skipping resume MCP permission patch due to non-array permissions payload', {
        sessionId: sid,
      });
      return;
    }
    const baseRules = this.extraDirRules();
    const rules = this.mcpSession
      ? this.mcpSession.buildPatchRules(current, baseRules as unknown as OpencodePermissionRule[])
      : baseRules;
    if (!rules.length) return;
    // 引擎 `setPermissions` 是**整表替换**：已是同一份规则时不重复 PATCH，
    // 避免每次 resume 把插件/他端设置的 session 权限冲掉。
    if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(rules)) return;
    const res = await this.api(ocV2SessionRoute(sid), {
      method: 'PATCH',
      body: JSON.stringify({ permissions: rules }),
    }).catch(() => undefined);
    if (!res || !res.ok) {
      if (res) {
        compatAudit.record('opencode', 'rejected-method', 'PATCH /api/session/:id permissions', `HTTP ${res.status}`);
      }
      this.mcpSession?.markSyncPending();
    }
  }

  /** 幂等确保会话只读规则已生效（重连 / server 换代 / attestation 用）。 */
  private ensureReadOnlyRules(): Promise<void> {
    if (!this.readOnly || !this.sessionID) return Promise.resolve();
    if (this.readOnlyRulesApplied) return Promise.resolve();
    const existing = this.readOnlyRulesInFlight;
    if (existing) return existing;
    const run = this.applyReadOnlyRules(this.sessionID).finally(() => {
      if (this.readOnlyRulesInFlight === run) this.readOnlyRulesInFlight = undefined;
    });
    this.readOnlyRulesInFlight = run;
    return run;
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
    // 头 + body 整体限时：`fetch` 收到头就 resolve，若 body 挂起，原封装会无限等
    // （Agent bodyTimeout=0）。控制面每个请求都必须有界，尤其新增的 per-prompt 对账 GET。
    const { res, text } = await opencodeFetchWithTimeoutBody(
      `${this.host.url}${path}`,
      {
        method: init?.method ?? 'GET',
        body: init?.body,
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...this.host.headers(this.currentDirectory),
        },
      },
      timeoutMs,
    );
    // v2 对未注册路径回 SPA HTML + 200 —— 当成「空数据」会静默吞掉协议错配
    //（红线 #1：绝不许把「协议写错」伪装成「引擎不支持」）。
    if (looksLikeHtml(text)) {
      compatAudit.record('opencode', 'protocol-mismatch', path, `HTTP ${res.status} text/html`);
      return { ok: false, status: res.status, json: undefined };
    }
    return { ok: res.ok, status: res.status, json: parseOpencodeJsonOrUndefined(text) };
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
        return parseOpencodeInjectContextIds(res.text);
      },
    };
  }

  /** 与 `api()` 同源但**可指定超时**、且保留原始文本（导入体量比控制类重得多）。 */
  private async apiWithBudget(
    path: string,
    init: { method?: string; body?: string } | undefined,
    timeoutMs: number,
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const { res, text } = await opencodeFetchWithTimeoutBody(
      `${this.host.url}${path}`,
      {
        method: init?.method ?? 'GET',
        body: init?.body,
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...this.host.headers(this.currentDirectory),
        },
      },
      timeoutMs,
    );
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
/** 历史导入的预算：整份历史 + base64 图片，比控制类请求重得多（真机实测
 *  4 条消息 + 79 模型目录时导入 <1s；给 60s 是留大历史的余量）。 */
const OPENCODE_IMPORT_TIMEOUT_MS = 60_000;
