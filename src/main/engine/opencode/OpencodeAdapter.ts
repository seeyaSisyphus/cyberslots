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
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  EngineEvent,
  OpencodeCatalog,
  PermissionMode,
  PermissionOptionView,
  SteerCancelResult,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { normalizeErrorRaw, normalizeErrorStatus } from '@shared/errorDetail';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolCard, buildToolContent, syntheticCardId, type ToolCardOpts, type ToolUpsertEvent } from '../toolCard';
import { ToolCardRegistry, type ToolCardPatch, type ToolCardState } from '../lifecycle/toolCardRegistry';
import { QuestionRegistry } from '../lifecycle/questionRegistry';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import { L } from '../../i18n';
import { isSameWorkspacePath } from '../../workspace/workspacePaths';
import { inlineImageMime, isTextLikePath } from '../attachments';
import { ThinkSplitter } from '../thinkSplitter';
import { addBreakdown, breakdownOf, bucketsToBreakdown, snapshotFromBreakdown, TurnUsageAccumulator, type UsageBreakdown } from '../turnUsage';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { buildSkillExpansionText, readCommandBody, substituteArgs } from '../../slash/slashService';
import type { OpencodeEventHub, OpencodeSseEvent } from './OpencodeEventHub';
import { OC_V2_ROUTES, TODO_TOOL, looksLikeHtml, ocV2SessionRoute, todoSnapshot } from './opencodeProtocol';
import {
  SUBAGENT_TOOL,
  errMsg,
  firstString,
  formErrorText,
  mapToolKind,
  num,
  rawOf,
  stripSubagentEnvelope,
  tokensOf,
  toolInputContent,
  toolResultText,
} from './opencodeFrames';
import { opencodeFetchWithTimeoutBody } from './opencodeHttp';
import { EngineRetryTracker } from './engineRetry';
import type { OpencodeServerHost } from './OpencodeServerHost';
import type { OpencodeV2InjectTransport } from '../codec/opencodeCodec';

type Json = Record<string, unknown>;

/**
 * 权限应答三档 —— **同时是 UI optionId 与线上取值**：v2 的 `Permission.Reply`
 * 枚举就是 `"once" | "always" | "reject"`。
 */
type OcPermissionReply = 'once' | 'always' | 'reject';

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
  /** Timestamp when the last step started, used to compute subagent output duration. */
  stepStartMs?: number;
}

/** 表单跳过项的保留 optionId —— 与兄弟引擎同值（`CodexAdapter` / `OmpAdapter` 都用
 *  `'skip'`），且 `reject_once` 前缀是渲染层的分流判据（`isRejectKind`）。 */
const FORM_SKIP_OPTION_ID = 'skip';

/** 子问题卡 requestId：`${formId}#${idx}`（对齐 kimi `qid#idx` / codex `uiId#idx`）。 */
function formStepId(formId: string, idx: number): string {
  return `${formId}#${idx}`;
}

/** 卡 requestId → 表单 id（`frm_x#0` → `frm_x`；无 `#` 时原样返回，兼容旧持久化卡片）。 */
function formIdOf(requestId: string): string {
  const i = requestId.indexOf('#');
  return i < 0 ? requestId : requestId.slice(0, i);
}

/** 卡 requestId → 子问题序号（解析不出按 0）。 */
function formStepIndexOf(requestId: string): number {
  const i = requestId.indexOf('#');
  const n = i < 0 ? 0 : Number(requestId.slice(i + 1));
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** v2 `Form.Info.fields[]` 的归一视图（只取本端消费的字段）。 */
interface FormFieldView {
  /** 服务端字段 key —— **`Form.Answer` 的键就是它**（question 工具给 `q0/q1/…`）。 */
  key: string;
  /** `fields[].title` = question 工具的 header（短标签）。 */
  title?: string;
  /** `fields[].description` = **真实题干**（question 工具的 `question.question`）。 */
  description?: string;
  /** `type === 'multiselect'` → 渲染层出复选卡，应答回 optionId 数组。 */
  multiSelect: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
  /** 服务端 `validateAnswer` 对 `required` 且缺席的字段报 400（question 工具从不设）。 */
  required: boolean;
}

/**
 * 一条 v2 Form 提问流 —— **逐问出卡、收齐后一次性 reply**。
 *
 * 为什么按「流」而不是按「卡」记账：服务端把多问做成**一个** `Form.Info`
 * （question 工具一次 ask 的全部子问题 = `fields[]`），而 UI 需要逐问出卡（对齐
 * codex/claude/omp）。flow 只是协议聚合（字段清单 / 归属会话 / 在途标记）；
 * **待答与作答状态的单一真源是 `QuestionRegistry`**（键 = `${formId}#${idx}`），
 * 这里绝不存第二份「未答状态」。
 */
interface PendingFormFlow {
  /** 服务端表单 id（`frm_…`）—— 也是 flow key（服务端自带全局唯一 id）。 */
  formId: string;
  /**
   * 该表单所属的**引擎会话 id**。父会话表单 = `this.sessionID`；子代理（子会话）
   * 发起的表单 = 子会话 id。reply / DELETE 必须打到该会话的路由 —— 服务端
   * `requireOwnedRequest` 按 `{sessionID}/{formId}` 校验归属，用父 id 回子表单必 404
   *（与 `permission.asked` 的子会话路由同因）。
   */
  sessionId: string;
  questions: FormFieldView[];
  /** 提交在途：回帧（`form.replied`/`form.cancelled`）早到时据此判定本端是否已处理。 */
  submitting: boolean;
  /** 引擎侧已结算（回帧先于 HTTP 响应到达）—— 传输层失败时据此仍收卡。 */
  engineSettled: boolean;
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
  /** SSE 帧级观测接缝（录制器专用）：在**解码后的 v2 事件**上只读透传一份。
   *  比在 HTTP 流上 tee 更稳（不必处理分块/重连），且录制产物与 replay 夹具同形。
   *  生产不传 → 零行为变化；实现方不得改事件、不得抛错（适配器侧还有兜底）。 */
  onSseTap?: (event: { type: string; data: Json }) => void;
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
  'session.renamed', 'session.metadata.updated', 'session.viewed',
  // 正常流量：压缩增量是真实高频事件；`session.status` 在 ServerDefinitions 内
  //（当前版本无发布点，留作前向兼容）。v1 的 usage.recorded/command.executed/
  // session.error 不在 v2 公共流，无需登记。
  'session.compaction.delta', 'session.status',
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
  'session.step.started', 'session.step.streamed',
  'session.step.failed', 'session.retry.scheduled',
  // 本端不应答的回执（自己发的 resolved 已就地发过）。
  // ⚠ `form.cancelled` **不在**此表：它是引擎侧的权威结算（`core/form.ts` 的
  // `bus.publish(Form.Event.Cancelled)`），承载「用户点 X 后 DELETE 的回声」与
  // 「引擎自发取消（会话关闭 / 表单被 close）」两条必达路径。放进忽略表会让前端
  // 永远收不到 `permission.resolved` → 提问卡定格在等待态、点 X 也关不掉。
  'permission.replied',
]);

/** 工具卡构造 opts：opencode 现状不做标题清洗（与 v1 口径一致，行为等价）。 */
const TOOL_CARD_OPTS: ToolCardOpts = { cleanTitle: 'never' };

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

export class OpencodeAdapter implements EngineAdapter {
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

  private sessionID = '';
  /** 当前工作目录 —— 引擎可通过 `session_move`/worktree 工具把会话搬到别的目录
   *  （`session.moved`）。位置级 HTTP 端点（model/command/form）与新建会话必须跟它走，
   *  不能钉死在构造时的 `opts.cwd`（否则搬走后目录/命令/表单仍打旧 location）。 */
  private currentDirectory: string;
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
  private readonly engineRetry = new EngineRetryTracker({
    turnId: () => this.turnId,
    emit: (event) => this.emit(event),
    now: () => Date.now(),
  });
  /** 用户主动点停止 → cancel() 置 true，finishTurn 据此区分 cancelled vs error。 */
  private cancelRequested = false;
  private turnStartedAt = 0;
  /** MiniMax-M3 等模型把 `<think>` 内联在 text 里（opencode 不拆），二次分流。 */
  private readonly splitter = new ThinkSplitter();
  /** 本回合最后一次已知的**会话累计** tokens（`session.usage.updated`）。
   *  **只**作异常回合的兜底差分来源（`feedFallbackUsage` / `snapshotInFlightUsage`），
   *  **不得**当上下文水位（那正是 45.15M 事故的成因，见 `lastStepTokens`）。 */
  private turnTokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;
  /** 上一帧 session.usage.updated 的累计值（差分用；同时是下一回合兜底基准的来源）。 */
  private lastCumulative: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;
  /**
   * **进程内「最近一次已知上下文水位」** —— 最后一次 LLM 调用的全量五桶
   * （`session.step.ended` 或 resume 补拉刷新）。上下文环 / 压缩卡 before-after
   * 的**唯一真源**；**刻意不随回合清理**（回合级清空会让空闲态手动压缩与引擎
   * 自发压缩的 before 恒为 `?`）。
   *
   * 与 `turnTokens`（会话生命周期累计）严格区分：本字段是「当前上下文大小」，
   * `turnTokens` 是「会话至今计费总量」，二者相差数量级（实测 37 万 vs 4515 万）。
   */
  private lastStepTokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;
  /** 水位代次：每次 `session.step.ended` 自增。resume 补拉是 fire-and-forget，
   *  慢 HTTP 可能在**新回合已推进**之后才返回 —— 用旧快照回盖更新鲜的水位会让
   *  环短暂偏低（下一回合自愈，但白屏一帧也是谎）。补拉入口捕获代次、落地前比对，
   *  不匹配即弃（绝不回盖）。 */
  private stepSeq = 0;
  /** 回合用量账：以 `session.step.ended` 的**逐步**值为准逐次入账。 */
  private readonly turnUsage = new TurnUsageAccumulator();
  /** 本回合是否已有逐步用量进账（决定收尾是否走累计差分兜底）。 */
  private hasStepUsage = false;
  private turnCost = 0;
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
  /** v2 Form 提问流台账（`form.id` → flow）。多问表单逐问出卡，收齐后一次性 reply。 */
  private readonly formFlows = new Map<string, PendingFormFlow>();
  /** 子问题卡 requestId（`${formId}#${idx}`）→ 所属流 + 序号（应答反查索引）。 */
  private readonly formSteps = new Map<string, { flow: PendingFormFlow; idx: number }>();
  /**
   * 提问卡的**待答 / 作答 / 结清唯一真源**（契约 521）：表单的每个子问题卡按
   * `${formId}#${idx}` 落账，整单 `Form.Answer` 从账推导（`buildFormAnswer`）。
   * `formSteps` / `formFlows` 只回答「这张卡属于哪个表单的第几问」。
   */
  private readonly questions = new QuestionRegistry();
  /** 服务端命令名拦截表（小写 → 清单原始名）。 */
  private serverCommands = new Map<string, string>();
  /** 后台子代理挂起账本（共享件）。 */
  private readonly bg = new BackgroundLedger({
    emit: (s) => this.emit({ type: 'background.status', ...s }),
    log: (m, f) => log.info('engine.opencode', m, f),
  });
  /** 自发回合包络标记 + 细分。
   *
   *  `envelopeKind` 决定自发回合收尾时的 `backgroundKind`（压缩 vs 普通任务），
   *  而「这回合是压缩」的事实由 `session.compaction.started` 给出 —— 它与开络的
   *  `session.execution.started` **谁先到不确定**：先到就记进 `envelopeKind`，
   *  后到就落 `envelopeKindPending` 等开络时认领（此前该字段零赋值点，
   *  压缩类自发回合的 `backgroundKind:'compact'` 语义一直是坏的）。 */
  private spontaneous = false;
  private envelopeKind: 'task' | 'compact' | undefined;
  /** 开络前已知的包络细分（压缩帧先于执行帧到达时暂存）。 */
  private envelopeKindPending: 'compact' | undefined;

  /**
   * 「本回合在途」的**唯一判据**：有 prompt 回合（`turnDone`）**或**自发接续回合
   * （`spontaneous`）在进行。
   *
   * 为什么必须并起来：自发回合没有 prompt 在途，`turnDone` 恒为空。任何 `!turnDone
   * → 丢弃` 的守卫都会把接续回合的正文/思考/用量/重试信号一起静默吞掉 ——
   * 真机实证：后台子代理结束后引擎续跑 13 分钟，工具卡落了 97 张而 `text` 与
   * `thinking` 各 0 行（2026-11-09）。新增「回合在途」判据一律走本 getter，
   * 不要再各自写 `!this.turnDone`。
   */
  private get turnActive(): boolean {
    return !!this.turnDone || this.spontaneous;
  }
  /** 子会话（子代理）订阅台账。 */
  private readonly childSessions = new Map<string, ChildSubagentView>();
  private readonly childUnsubs = new Map<string, () => void>();
  /** 已出卡的父 subagent callID（防重复开卡）。 */
  private readonly openedChildCards = new Set<string>();
  /** 开卡时的回合号（callID → turnId）。迟到的 meta/progress 帧必须沿用**卡自己的**
   *  回合号：`this.turnId` 在用户取消后已推进到新回合，用它会让 outputDuration /
   *  远端分隔把旧子代理帧当新回合的首见工具卡（t/s 边界被污染）。 */
  private readonly childCardTurn = new Map<string, number>();
  /** 后台卡台账（callID → 锚点）—— 收卡三处：终态事件 / 子会话终态 / server 进程更替。 */
  private readonly bgTaskCards = new Map<
    string,
    { desc: string | undefined; childId: string | undefined; turnId: number; settled: boolean }
  >();
  /** 工具名缓存（v2 的 called/success 带 name，progress 不带 —— 用它补齐）。 */
  private readonly toolNames = new Map<string, string>();
  /** 工具卡主体缓存（`called` 帧从入参提取的 pattern/command/path/description）。
   *  终态帧（success/failed）只带 name、不带 input —— 不缓存主体就会把卡面标题
   *  从「Grepped <pattern>」覆盖回裸工具名「grep」（2026-10-18 真机报障）。 */
  private readonly toolTitles = new Map<string, string>();
  /** **主工具卡状态机**（内核件 `lifecycle/toolCardRegistry`）：开卡 upsert、终态只能
   *  settle。v2 的终态帧（success/failed）只带 name + 结果正文，开卡的 `locations` /
   *  `matches` 等结构原本会在终态整卡重建时丢掉；接 registry 后终态帧按合并态重建，
   *  开卡结构结构上不可能缺。
   *
   *  **只管主路径**：`todowrite`（转 plan.update）、压缩卡（synthetic / compact 事件）、
   *  子代理卡（`openChildCard` / 后台回执 / `<subagent>` 合成终态）都不入本账 ——
   *  子代理自有 `openedChildCards` / `bgTaskCards.settled` 守卫。 */
  private readonly toolCards = new ToolCardRegistry();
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
  /** 携带池同行的**派生流生成时长**（ms）：进池的 step 区间时长随 token 同批累计，
   *  `takeBackgroundUsage()` 一并带出（台账行 `genMs`）。与事件通道互斥 ——
   *  回合在途的 step 时长走 `usage.subagent-duration` 事件（tracker 落 turn_end
   *  的 `subagentDurationMs`），只有进池批次才累计到这里，同批时长只走一条道。 */
  private backgroundDurationMs = 0;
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
  /** 已由用户撤回的 inbox id（有界）：引擎的 prompt id 按项目持久，撤回后同 id
   *  重投仍会 409；此时不能按「上一次超时重试已入队」当成已投递，否则这次引导
   *  从未进入引擎却会被 60s 兜底回显成已送达。 */
  private readonly cancelledInboxIds = new Set<string>();
  /** 撤回在途登记：`inboxID` → waiter（等 `session.inbox.cancelled` / `delivered` 对账）。
   *
   *  `DELETE …/inbox/{id}` 的 **204 不可当成功凭据**：服务端删除 handler 会吞掉
   *  `InboxConflictError`（已投递 / 已消失都照样回 204），故撤销是否成立必须由随后
   *  的 SSE 事件裁决 —— `cancelled` → `'cancelled'`、`delivered` → `'consumed'`、
   *  超时 → `'unknown'`（如实失败，绝不假报撤销成功）。 */
  private readonly pendingSteerCancels = new Map<
    string,
    {
      resolve: (r: SteerCancelResult) => void;
      timer: ReturnType<typeof setTimeout>;
      /** 同一 inbox 的并发撤回复用同一条裁决 Promise（不重复发 DELETE，
       *  也不把先到的调用方以假 unknown 结算）。 */
      promise: Promise<SteerCancelResult>;
    }
  >();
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
    this.currentDirectory = opts.cwd;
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
    // 新会话/新 server 代 = 新工具卡 id 空间：状态机随 spawn 作废（对齐 claude/kimi/
    // codex/dsh/antigravity 的 start() 清账点）。跨代迟到终态走 openAndSettle 单帧兜底，
    // 不因清账丢卡。
    this.toolCards.clear();
    await this.host.ensure(this.opts.subagentConfig, this.currentDirectory);
    this.hostExitUnsub = this.host.onExit(() => this.handleHostExit());

    this.catalog = await this.host.getCatalog();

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
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(`会话恢复失败（HTTP ${res.status}），已新建会话继续`, `Session resume failed (HTTP ${res.status}) — started a new session to continue`),
        });
      }
    }
    if (!sid) sid = await this.createSession();
    this.sessionID = sid;
    if (resumed) await this.grantExtraDirs(sid, resumedPermissions);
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
      const free = this.catalog.models.find((m) => m.providerID === 'opencode' && (m.costInput ?? 1) === 0);
      this.modelId = (free ?? this.catalog.models[0])?.slug ?? '';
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
    if (this.turnActive) {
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
    this.engineRetry.clear();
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
    this.childCardTurn.clear();
    this.bgTaskCards.clear();
    this.childModels.clear();
    this.childUsage.clear();
    // 释放 = 本代工具卡账作废（对齐其余引擎的 dispose 清账点；此后只可能是迟到帧兜底）。
    this.toolCards.clear();
    this.pendingSteerAck.clear();
    this.cancelledInboxIds.clear();
    // 在途撤回：拆会话后事件不会再对账，waiter 一律以 unknown 收口（不留悬空 Promise/定时器）。
    for (const waiter of this.pendingSteerCancels.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve('unknown');
    }
    this.pendingSteerCancels.clear();
    this.pendingChildIds.clear();
    this.hostExitUnsub?.();
    this.hostExitUnsub = undefined;
    this.pendingPermissions.clear();
    this.childSessionByPermission.clear();
    // 提问流同样清账：**只清本端台账，不向引擎发取消**。dispose 是「拆会话」，
    // 共享 server 不随之停止（会话服务端持久化，下次 resume 还能续上）；此刻发
    // DELETE 会把用户「稍后回这个会话继续答」的可能性一并抹掉。真正的「不再等应答」
    // 由 cancel()（用户主动停止）与引擎侧的会话关闭兜底。
    this.formSteps.clear();
    this.formFlows.clear();
    // 提问卡账随本代作废（对齐其余引擎的 dispose 清账点）。
    this.questions.clear();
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
        // 先排除「这条 id 是我们刚撤回的」：id 命名空间持久，撤回后重投同 id
        // 必然 409，但它并未进入引擎。按未投递返回 false，让调用方降级为队首
        // 排队（回合结束按普通 prompt 派发，不再复用这个已作废的 steer id）。
        if (this.cancelledInboxIds.delete(engineId)) {
          this.pendingSteerAck.delete(engineId);
          log.warn('engine.opencode', 'steer id was cancelled earlier — 409 is not a delivery', {
            sessionId: this.sessionID,
            inboxId: engineId,
          });
          return false;
        }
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

  /**
   * 撤回一条**已被引擎受理、尚未消费**的 steer：`DELETE /api/session/{sid}/inbox/{inboxId}`。
   *
   * **204 不是成功凭据**：服务端删除 handler 会吞 `InboxConflictError`（已投递 /
   * 已消失都照样 204），故这里先登记 waiter、再发 DELETE，最终由 SSE 事件对账：
   *   · `session.inbox.cancelled` → `'cancelled'`（真撤销，handleInboxCancelled 结算）；
   *   · `session.inbox.delivered` → `'consumed'`（引擎已消费，撤回失败）；
   *   · 3s 内无事件 / 通道异常 → `'unknown'`（如实失败，绝不假报撤销成功）。
   *
   * inboxID 与 `steer()` 同源：优先派生（`msg_` + 队列项 id），其次反查登记
   * （引擎回执换过 id 的漂移兜底路径）。两者都没有 ⇒ 已不在待确认账上 = 已被消费。
   */
  async cancelSteer(messageId: string): Promise<SteerCancelResult> {
    const derived = `msg_${stripMsgPrefix(messageId)}`;
    let inboxId = this.pendingSteerAck.has(derived) ? derived : undefined;
    if (!inboxId) {
      for (const [id, mid] of this.pendingSteerAck) {
        if (mid === messageId) {
          inboxId = id;
          break;
        }
      }
    }
    // 无待确认登记：要么已 delivered（登记已被 ackSteer 消掉），要么从未投过。
    // 两种情况都**无法撤回** —— 如实报 consumed（引擎已无法再定位），不假报成功。
    if (!inboxId) return 'consumed';
    if (!this.sessionID) return 'unknown';

    // 双击/双端并发撤回同一条：复用已有在途裁决，不重复发 DELETE（DELETE 的
    // 204 本就不作数，重复请求只会制造两条互相矛盾的回执）。
    const inFlight = this.pendingSteerCancels.get(inboxId);
    if (inFlight) return inFlight.promise;

    // **先登记再发请求**：cancelled 事件可能先于 HTTP 响应到达（与 steer 的锚点前置同理）。
    const verdict = this.waitSteerCancel(inboxId);
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.api(ocV2SessionRoute(this.sessionID, `inbox/${encodeURIComponent(inboxId)}`), {
        method: 'DELETE',
      });
    } catch (err) {
      log.warn('engine.opencode', 'steer cancel channel failed', {
        sessionId: this.sessionID,
        messageId,
        inboxId,
        message: errMsg(err),
      });
      compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE)', `撤回通道异常（结果不确定）：${errMsg(err)}`);
      this.settleSteerCancel(inboxId, 'unknown');
      return verdict;
    }
    if (!res.ok) {
      // 404 = inbox 里已没有这条（已消费/已丢弃）；409 = 删除撞上已投递冲突。
      // 两者都不能算撤销成功；其余（含 api() 挡下的 HTML 假 200）一律无法判定。
      if (res.status === 404 || res.status === 409) {
        this.settleSteerCancel(inboxId, 'consumed');
      } else {
        compatAudit.record('opencode', 'rejected-method', 'session/inbox(DELETE)', `HTTP ${res.status}`);
        this.settleSteerCancel(inboxId, 'unknown');
      }
    }
    // 2xx（尤其 204）**不**直接判成功 —— 必须等 cancelled/delivered 事件裁决。
    return verdict;
  }

  /** 登记撤回 waiter（调用方必须先登记再发 DELETE：事件可能先于响应到达）。
   *  同一 inbox 已有在途 waiter 时直接复用其 Promise —— 不结算旧 waiter
   *  （旧实现把先到的调用方以 'unknown' 假报失败）。 */
  private waitSteerCancel(inboxId: string): Promise<SteerCancelResult> {
    const existing = this.pendingSteerCancels.get(inboxId);
    if (existing) return existing.promise;
    let resolveFn!: (r: SteerCancelResult) => void;
    const promise = new Promise<SteerCancelResult>((resolve) => {
      resolveFn = resolve;
    });
    const timer = setTimeout(() => {
      this.pendingSteerCancels.delete(inboxId);
      resolveFn('unknown');
    }, STEER_CANCEL_ACK_TIMEOUT_MS);
    this.pendingSteerCancels.set(inboxId, { resolve: resolveFn, timer, promise });
    return promise;
  }

  /** 结算撤回 waiter（事件 / 通道失败 / 超时共用；已结算过的幂等忽略）。 */
  private settleSteerCancel(inboxId: string, result: SteerCancelResult): void {
    const waiter = this.pendingSteerCancels.get(inboxId);
    if (!waiter) return;
    this.pendingSteerCancels.delete(inboxId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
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
    // 撤回在途时 delivered 到达 = 引擎已消费 → 对账为 consumed（绝不假报撤销成功）。
    this.settleSteerCancel(inboxId, 'consumed');
    this.confirmSteer(inboxId);
  }

  /** 引擎**取消**了这条输入（`session.inbox.cancelled`：用户撤回 / 回合收尾时被丢弃）。
   *  消掉待确认登记 —— 绝不能让它再被当成「已消费」回显：模型其实没看到，
   *  而 `SessionManager` 的 60s 超时兜底会无条件回显一条 user 气泡（假报已送达）。
   *  这里如实记审计，让「引导没进去」在诊断面板可见；并下发 `steer.cancelled`
   *  （渲染层清 steering、**保留队列项在原位置**，之后按普通排队项派发）。
   *  若撤回 waiter 在途，同时结算为 `'cancelled'`（事件即裁决）。 */
  private handleInboxCancelled(inboxId: string): void {
    const messageId = this.pendingSteerAck.get(inboxId);
    const known = this.pendingSteerAck.delete(inboxId);
    if (known) {
      // 记住「这条 id 已被用户撤回」：同 id 重投的 409 不是「已入队」。
      this.cancelledInboxIds.add(inboxId);
      while (this.cancelledInboxIds.size > 64) {
        const oldest = this.cancelledInboxIds.values().next().value;
        if (oldest === undefined) break;
        this.cancelledInboxIds.delete(oldest);
      }
    }
    // 撤回 waiter 在途 = 这是用户主动撤回的成功路径；没有 waiter = 引擎自行
    // 丢弃（回合收尾）。reason 如实区分，避免与 SessionManager 的 user 帧矛盾。
    const userInitiated = this.pendingSteerCancels.has(inboxId);
    // 先结算 waiter：即便不是我们投的（known=false），在途撤回也应由事件裁决。
    this.settleSteerCancel(inboxId, 'cancelled');
    // 不是我们投的（普通提问也会被取消）→ 正常流量，不发事件、不记账。
    if (!known) return;
    this.emit({ type: 'steer.cancelled', messageId: messageId ?? inboxId, reason: userInitiated ? 'user' : 'engine' });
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

  /** 用户中止回合：未消费的 steer 在唯一 `turn.ended` 前逐条结算（契约 504）。
   *
   *  中止之后这些输入不会再被引擎消费；不结算就只能等 `SessionManager` 的 60s
   *  兜底回显 —— 那会把「未送达」冒充成「已送达」。同步登记 `cancelledInboxIds`：
   *  同 id 重投的 409 不是「已在里面」，`steer()` 据此按未投递返回 false。 */
  private cancelUnconsumedSteers(): void {
    for (const [inboxId, messageId] of [...this.pendingSteerAck]) {
      this.pendingSteerAck.delete(inboxId);
      this.cancelledInboxIds.add(inboxId);
      while (this.cancelledInboxIds.size > 64) {
        const oldest = this.cancelledInboxIds.values().next().value;
        if (oldest === undefined) break;
        this.cancelledInboxIds.delete(oldest);
      }
      // 撤回 waiter 在途：回合中止即该输入已不可撤回，先兑现等待器（事件只发一条）。
      this.settleSteerCancel(inboxId, 'cancelled');
      this.emit({ type: 'steer.cancelled', messageId, reason: 'engine' });
      compatAudit.record(
        'opencode',
        'rejected-method',
        'session/prompt(delivery=steer)',
        `回合被用户中止，该输入未进入模型（inboxID=${inboxId}）`,
      );
      log.info('engine.opencode', 'steer settled by aborted turn', { messageId, inboxId });
    }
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
      // 与发送侧折叠共用 slashService 的唯一实现（契约 202：禁止第二份文案）。
      const text = isSkill ? buildSkillExpansionText(path, raw, args) : substituteArgs(raw, args);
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
    // 代次守卫：本补拉是 fire-and-forget，慢 HTTP 可能在新回合已推进（已有更新鲜的
    // `step.ended`）之后才返回 —— 用旧快照回盖会让环短暂偏低。捕获入口代次，落地前比对。
    const seq = this.stepSeq;
    try {
      const res = await this.api(`${ocV2SessionRoute(this.sessionID, 'message')}?limit=50&order=desc`);
      if (!res.ok) {
        log.debug('engine.opencode', 'resume usage backfill skipped (fetch failed)', { status: res.status });
        return;
      }
      const rows = (res.json as Json | undefined)?.data;
      if (!Array.isArray(rows)) return;
      for (const row of rows as Json[]) {
        const type = String(row?.type ?? '');
        // 压缩边界：最后一条 completed 压缩之后的 assistant 才是当前上下文。
        if (type === 'compaction') {
          if (String((row as Json)?.status ?? '') === 'completed') return;
          continue;
        }
        if (type !== 'assistant') continue;
        const tokens = row?.tokens as Json | undefined;
        if (!tokens) continue;
        const t = tokensOf(tokens);
        // 跳过夭折/未产出的 assistant（零输出），取更旧一条。
        // **与 TUI 的分叉（如实标注）**：TUI 取到「最后一条带 tokens 的 assistant」
        // 后若其和为 0 直接返回 undefined（不回落更旧一条）；本实现跳过它继续找。
        // 差异仅在「最新一条是零输出夭折帧」的罕见窗口，方向偏「有值优于空」，
        // 且下一帧 step.ended 即被真值覆盖，故保留。
        if (t.output <= 0) continue;
        const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
        if (used <= 0 || this.disposed) return;
        // 代次已变（本补拉在途期间已有更新鲜的 step.ended）→ 弃，绝不回盖。
        if (seq !== this.stepSeq) return;
        // 只播水位真源。**不写 `lastCumulative`** —— 本端点是「某条消息的 tokens」
        // （当前上下文 ≈ 38 万），而 `lastCumulative` 的语义是**会话累计计费量**
        // （≈ 4500 万），二者量纲不同；混用会让下一回合的兜底差分算出「45M − 38万」
        // 的巨值。resume 后首个回合无累计基准 → 兜底按「无基准跳过」处理（少计）。
        this.lastStepTokens = t;
        this.emit({ type: 'usage.update', used, size: this.entryOf(this.modelId)?.contextWindow ?? 0 });
        return;
      }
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
      .map((c) => ({
        name: String(c.name ?? ''),
        description: c.description == null ? undefined : String(c.description),
        source: c.source as string | undefined,
      }))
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
    // 回合起跑基准 = 上一回合末的会话累计（异常回合兜底差分用）。
    // **先捕获再清** `lastCumulative`：它是跨回合存活的「最近已知累计值」，
    // 正是差分的基准来源；`lastStepTokens`（上下文水位）刻意不清（会话级读数）。
    this.turnBaseCumulative = this.lastCumulative;
    this.lastCumulative = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
    this.turnStartedAt = Date.now();
    this.toolNames.clear();
    this.toolTitles.clear();
    // 新回合起点清工具卡状态机（对齐 claude/kimi/antigravity）：上一回合的卡若在本回合
    // 迟到收尾，终态路径走 openAndSettle 单帧兜底（不丢卡）；这里清空只防跨回合
    // toolCallId 空间与台账无界增长。
    this.toolCards.clear();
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
    if (!this.turnActive) return;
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
    if (!this.turnActive) return;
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
    // 提问卡同理，但**刻意不走 answerPermission**（对齐 omp 的注释）：那条路会
    // surface 下一问，取消途中反而再挂起一轮。这里直接逐卡定格 + 清账。
    // 引擎侧必须一并取消：v2 的 pending 表单 Cache `timeToLive = infinity`
    //（`core/form.ts`），不取消就永不回收，中断后模型仍卡在 question 工具上。
    for (const [requestId] of [...this.formSteps]) {
      this.questions.settle(requestId, 'cancelled');
      this.emit({ type: 'permission.resolved', requestId });
    }
    this.formSteps.clear();
    for (const flow of [...this.formFlows.values()]) {
      this.formFlows.delete(flow.formId);
      // 带 message 的 DELETE：question 工具据此返回 ToolFailure（模型可见反馈、继续），
      // 无 message 会让它 `Effect.die(CancelledError)` 直接终结整个步骤。
      // `quiet=true`：这是「用户主动停止」路径，DELETE 失败只留痕（log + 兼容审计），
      // 不再往会话里塞一张「作答未能送达」错误卡 —— 与 dispose 同口径（用户想停，
      // 此刻再弹错误卡没有可操作性）。
      void this.deleteForm(flow.formId, L('用户中止了回合，未作答', 'Turn interrupted by the user before answering'), true, flow.sessionId);
    }
    // **必须显式 resume**：上面刻意绕开 answerPermission（避免 surface 下一问），
    // 因而也跳过了它的 `turnWatchdog.resume()`。若挂起的是 form 卡（pendingPermissions
    // 为空），看门狗会保持 paused → feed() 空转 → interrupt 无效时 onFire/onKill
    // 永不触发，「停止无效」的兜底被关掉、回合可无限挂。
    this.turnWatchdog.resume();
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
   * 表单（v2 的 ask 面）走**逐问台账**：卡 requestId = `${formId}#${idx}`，
   * 收齐后一次性 `POST …/form/{formID}/reply` body `{answer: {<fields[].key>: value}}`。
   */
  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // **必须先查逐问台账**：卡 requestId 是 `frm_x#0`，按前缀判会把整个
    // `frm_x#0` 当表单 id 拼进 URL（`/form/frm_x%230/reply` → 404）。
    const step = this.formSteps.get(requestId);
    // 本端账上对该卡的认知（未知 = 进程重启/会话恢复后的持久化卡片）。
    const known = this.questions.get(requestId);
    if (step) {
      // 已结清旧题的迟到/重复作答：幂等丢弃（不覆盖已定格答案、不重开下一问，
      // 也不 resume 看门狗 —— 此刻仍有别的卡在等待用户思考）。
      if (!known || known.status !== 'pending') return;
      // 用户应答 = 离开等待态：恢复看门狗计时（多问流程 back/next 分支会再次
      // surface → 再次 pause，净效果仍是暂停；terminal 分支则正常恢复）。
      this.turnWatchdog.resume();
      this.answerFormStep(step, optionId, note);
      return;
    }
    // 台账里没有、但形如表单卡：本端没有该表单的字段清单（会话恢复/进程重启后
    // 引擎侧表单仍 pending —— 服务端 pending 态 Cache 的 TTL 是 infinity；或旧版本
    // 遗留的持久化卡片）。此时向服务端**读回字段清单**再作答 —— 按前缀盲目 DELETE
    // 会把用户刚点的那个答案丢掉，正是「点了没反应」的另一种形态。
    if (requestId.startsWith('frm_')) {
      // 但**已结清的旧题**（`formSteps` 收卡时已删、registry 仍记得结论）不能再走
      // 兜底复活：那会把旧卡的迟到点击当成有效作答覆盖已定格答案并重开下一问。
      if (known && known.status !== 'pending') return;
      this.turnWatchdog.resume();
      void this.answerFormWithoutLedger(requestId, optionId, note);
      return;
    }
    this.turnWatchdog.resume();
    const decision: OcPermissionReply =
      optionId === 'always' ? 'always' : optionId === 'reject' || optionId === undefined ? 'reject' : 'once';
    // **路由归属**：子代理（子会话）发起的权限请求必须回子会话路由，否则服务端
    // `requireOwnedRequest` 按 `{sessionID}/{requestID}` 判归属、用父 id 回必 404。
    const routeSession = this.childSessionByPermission.get(requestId) ?? this.sessionID;
    this.pendingPermissions.delete(requestId);
    this.childSessionByPermission.delete(requestId);
    this.emit({ type: 'permission.resolved', requestId, optionId: optionId ?? 'reject', note });
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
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
  private handlePermissionAsked(sessionId: string, d: Json): void {
    const id = String(d.id ?? '');
    if (!id) return;
    if (sessionId !== this.sessionID) this.childSessionByPermission.set(id, sessionId);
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
  }

  // ------------------------------------------------------------ 表单（ask 面）

  /** 由服务端 `Form.Info` 建一条提问流（**不登记、不出卡** —— 两条来路各自决定下一步）。 */
  private adoptForm(formId: string, form: Json, sessionId: string = this.sessionID): PendingFormFlow | undefined {
    const raw = Array.isArray(form.fields) ? (form.fields as Json[]) : [];
    const questions: FormFieldView[] = [];
    for (const f of raw) {
      const key = firstString(f.key);
      if (!key) continue;
      const opts = Array.isArray(f.options) ? (f.options as Json[]) : [];
      questions.push({
        key,
        title: firstString(f.title),
        description: firstString(f.description),
        // 只有 `multiselect` 收字符串数组（服务端 `validateField` 对非数组直接
        // 报 `Expected string array`）；question 工具按 `multiple:true` 给该类型。
        multiSelect: f.type === 'multiselect',
        options: opts
          .map((o) => {
            // optionId **必须**取 `value`：服务端 `validateField` 的白名单就是它，
            // 用 label 提交会命中 `Invalid option for form field`。
            const value = firstString(o.value);
            return value ? { value, label: firstString(o.label) ?? value, description: firstString(o.description) } : undefined;
          })
          .filter((o): o is { value: string; label: string; description: string | undefined } => !!o),
        required: f.required === true,
      });
    }
    if (!questions.length) {
      // 字段清单为空 = 这份帧不是可作答的表单（服务端 `validateFields` 也要求
      // 至少一个字段）。如实记账，不出一个没有任何选项的空卡。
      compatAudit.record('opencode', 'parse-error', 'form:fields-missing', form);
      log.warn('engine.opencode', 'form.created without usable fields — ignored', { sessionId: this.sessionID, formId });
      return undefined;
    }
    return { formId, sessionId, questions, submitting: false, engineSettled: false };
  }

  /**
   * 把第 `idx` 问登记进 `QuestionRegistry`（唯一待答/作答真源），返回卡 id 与选项。
   * 只落账、不发光 —— 出卡（`surfaceFormStep`）与「台账缺失兜底作答」
   *（`answerFormWithoutLedger`，卡片已由持久化留下）各自决定下一步。
   *
   * 同一 pending 卡重复 open 幂等（不重置作答）；结清后同 id 再 open = 新代
   *（「回上一题」改答走这条路径，旧答案不会串到新代）。
   */
  private openFormStep(flow: PendingFormFlow, idx: number): { requestId: string; options: PermissionOptionView[] } | undefined {
    const q = flow.questions[idx];
    if (!q) return undefined;
    const requestId = formStepId(flow.formId, idx);
    const options: PermissionOptionView[] = q.options.map((o) => ({
      optionId: o.value,
      name: o.label,
      kind: 'allow_once',
    }));
    // 跳过项：`reject_once` 前缀是渲染层的分流判据（`isRejectKind`）—— 它被移出
    // 选项列表、渲染成右下角 Skip 按钮。kind 写成别的值会掉进列表变成一行假答案；
    // 缺了它则多问流程中途没有任何整单放弃入口。
    options.push({ optionId: FORM_SKIP_OPTION_ID, name: L('跳过', 'Skip'), kind: 'reject_once' });
    this.questions.open(requestId, {
      options,
      multi: q.multiSelect,
      flowId: flow.formId,
      turnId: this.turnId,
    });
    return { requestId, options };
  }

  /**
   * 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。
   *
   * flow key 直接取**服务端表单 id**（对齐 kimi 的 `qid`）：服务端自带全局唯一 id，
   * 不必再造 randomUUID —— 下游三处按 requestId 认卡且**只增不减**（手机端
   * `seenApprovalIdsRef` 去重集 / ApprovalTracker 键 / messageFold 同 id 复位分支），
   * 撞号即第二张卡静默不弹或覆盖第一张。
   */
  private surfaceFormStep(flow: PendingFormFlow, idx: number): void {
    const q = flow.questions[idx];
    if (!q) return;
    // 出卡即落 registry：待答状态单一真源；`formSteps` 只是「属于整单的第几问」。
    const opened = this.openFormStep(flow, idx);
    if (!opened) return;
    const { requestId, options } = opened;
    this.formSteps.set(requestId, { flow, idx });
    // **题干在 `description`**（question 工具 = `question.question`），`title` 只是
    // header 短标签 —— 早期实现读反了，卡面于是显示「Questions」这种无信息标签。
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    const header = q.title && q.title !== q.description ? q.title : '';
    const detail = [header, ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: true,
      multiSelect: q.multiSelect || undefined,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答保留值 __back__）。
      canBack: idx > 0,
      title: `${prefix}${q.description ?? q.title ?? q.key}`,
      body: detail || undefined,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  /**
   * 单问作答：选项 value / 多选数组 / note 原文；收齐后一次性 reply。
   *
   * 三种「非答案」语义严格分流（旧实现把前两者混为一谈）：
   *   · `__back__` = 回上一题（本应用保留值，**绝不能当字面答案提交给引擎**）；
   *   · `skip`     = 跳过本问（该字段整键缺席 → 模型侧显示 Unanswered，流程继续）；
   *   · 无值无 note = X 关闭 = 取消整单（带 message 的 DELETE）。
   */
  private answerFormStep(step: { flow: PendingFormFlow; idx: number }, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = formStepId(flow.formId, idx);
    const noteText = note?.trim();
    // 提交在途：本次点击整笔忽略（不得把新值写进 registry —— 否则账上是 b、
    // 引擎收到的是 a，界面/历史与引擎实际答案相反；`submitForm` 内还有同款闸）。
    if (flow.submitting) {
      log.debug('engine.opencode', 'form step answer ignored (submit in flight)', {
        sessionId: this.sessionID,
        formId: flow.formId,
        requestId,
      });
      return;
    }
    // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），**同一 requestId**
    // 重出前一题的卡（messageFold 的同 id 分支就地复位，不追加重复卡）；引擎侧
    // 不感知，flow 挂起等改答。首题收到回切按取消兜底。
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questions.settle(requestId, 'cancelled');
        this.formSteps.delete(requestId);
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceFormStep(flow, idx - 1);
        return;
      }
      optionId = undefined;
    }
    const q = flow.questions[idx];
    if (!q) {
      this.formSteps.delete(requestId);
      return;
    }
    // X（无 optionId 无 note）= 取消整单。
    if (!noteText && optionId === undefined) {
      void this.cancelFormFlow(flow, requestId, L('用户关闭了提问，未作答', 'User dismissed the question without answering'));
      return;
    }
    // 作答先落 `QuestionRegistry`（唯一写入口），再由账回带 / 组装整单答案。
    // 分支次序即语义优先级：note 独占答案（跨引擎统一契约「Other: 原文即覆盖所选」）
    // → 跳过 → 多选数组 → 单选字符串。
    if (noteText) {
      // 自由文本：question 工具把字段声明为 `custom:true` → 任意字符串合法。
      // ⚠ 但 `multiselect` 字段的 Value **类型是字符串数组**（引擎 `validateField`
      // 走 `isStringArray`，标量直接 400 `Expected string array`）——`custom:true`
      // 只跳过选项白名单、不跳过数组类型。故多选卡上的自定义回答组装答案时必须
      // 包成数组元素（官方客户端同形）——裸字符串会让「输入内容发送后没了」
      // 在 `multiple:true` 的提问上原样复发。
      this.questions.answer(requestId, { selected: [], custom: noteText });
    } else if (optionId === FORM_SKIP_OPTION_ID) {
      // 跳过：账上记**空答案的显式跳过**（`selected: []`）→ 组装答案时该字段
      // 整键缺席（模型侧 Unanswered，流程继续），绝不替用户编一个选项值。
      // 后写覆盖前写，故「回上一题」改答时旧值不会残留。
      this.questions.answer(requestId, { selected: [] });
    } else if (optionId === undefined) {
      // 理论不可达（「无值无 note」已在上面按取消整单收口）；防御性返回，
      // 绝不把 undefined 写进答案（那会变成「提交了一个空答案」）。
      this.formSteps.delete(requestId);
      return;
    } else {
      // 单选卡的数组形态（多选 UI 误发）取首项；空数组 = 显式跳过（见上）。
      this.questions.answer(requestId, { selected: Array.isArray(optionId) ? optionId : [optionId] });
    }
    if (idx + 1 < flow.questions.length) {
      // 收卡结论由账推导：有答案 → answered，空答案（跳过）→ skipped。
      this.questions.settle(requestId, 'answered');
      this.formSteps.delete(requestId);
      this.emit({ type: 'permission.resolved', requestId, optionId, note: noteText });
      this.surfaceFormStep(flow, idx + 1);
      return;
    }
    // 终问：**先提交、成功才定格**。失败时台账与卡片原样保留（用户可重试），
    // 发 resolved 等于「假装答了」—— 正是本 bug 最初被掩盖的形态。
    void this.submitForm(flow, { requestId, optionId, note: noteText });
  }

  /** 按服务端 `fields[].key` 组装 `Form.Answer`（**只放有答案的字段**，未答整键缺席）。 */
  private buildFormAnswer(flow: PendingFormFlow): Record<string, string | string[]> {
    const answer: Record<string, string | string[]> = {};
    flow.questions.forEach((q, idx) => {
      const picked = this.questions.get(formStepId(flow.formId, idx))?.answer;
      if (picked === undefined) return;
      if (picked.custom !== undefined) {
        // 自由文本独占答案；multiselect 字段的 Value 类型是字符串数组。
        answer[q.key] = q.multiSelect ? [picked.custom] : picked.custom;
        return;
      }
      if (picked.selected.length === 0) return; // 显式跳过 = 整键缺席
      answer[q.key] = q.multiSelect ? [...picked.selected] : picked.selected[0]!;
    });
    return answer;
  }

  /** 收齐后的**一次性**提交（对齐 codex/claude/omp「多问共享一份 answers，末尾提交」）。 */
  private async submitForm(
    flow: PendingFormFlow,
    settled: { requestId: string; optionId?: string | string[]; note?: string },
  ): Promise<void> {
    // **在途互斥**：上一笔提交/取消还没落地时再点，直接忽略本次意图 ——
    // 没有这道闸时双击两个不同选项会并发两条 reply，服务端只认第一条、
    // 第二条拿 409 却按**本地**选项收卡，界面/历史显示与引擎实际答案相反
    // （reply 与 DELETE 并发更糟：一边记了答案、一边显示已取消）。
    if (flow.submitting) {
      log.debug('engine.opencode', 'form submit ignored (another request in flight)', {
        sessionId: this.sessionID,
        formId: flow.formId,
      });
      return;
    }
    const answer = this.buildFormAnswer(flow);
    // 引擎侧已结算（回帧早于本次点击到达）：**不再发请求** —— 服务端必然回
    // `FormAlreadySettledError`，白跑一趟还可能把「他端已答」误报成失败。
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return;
    }
    // 整单一个键都没有（全部跳过）：`{answer:{}}` 对无 required 的表单是合法的
    // （模型侧显示 Unanswered、步骤不终止）；但**含 required 字段时**服务端必然
    // 回 400 `Missing required form field` —— 那条路直接降级为带 message 的 DELETE，
    // 省一次注定失败的往返（required 由 MCP elicitation / websearch 表单设置，
    // question 工具从不设）。
    if (Object.keys(answer).length === 0 && flow.questions.some((q) => q.required)) {
      log.info('engine.opencode', 'form skip degraded to cancel (required fields present)', {
        sessionId: this.sessionID,
        formId: flow.formId,
        required: flow.questions.filter((q) => q.required).map((q) => q.key),
      });
      await this.cancelFormFlow(flow, settled.requestId, L('用户跳过了这次提问', 'User skipped the question'));
      return;
    }
    flow.submitting = true;
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.api(ocV2SessionRoute(flow.sessionId, `form/${encodeURIComponent(flow.formId)}/reply`), {
        method: 'POST',
        body: JSON.stringify({ answer }),
      });
    } catch (err) {
      // 传输层异常无法区分「没送到」与「已结算但响应丢了」—— 交给回帧判定
      // （`form.replied` 早到会把 `engineSettled` 置位）。
      flow.submitting = false;
      if (flow.engineSettled) {
        this.settleFlowLocally(flow, settled);
        // 与成功分支同口径：卡收了就必须把会话状态从 awaiting 收回 running，
        // 漏发会让状态停在 awaiting 直到回合收尾才被修正。
        this.emitFormSettled();
      } else {
        this.reportFormFailure('POST reply', flow.formId, { message: errMsg(err) });
        // 失败刻意保留卡片供重试 —— 引擎仍在等这次作答，看门狗必须回到挂起态，
        // 否则用户思考期间会按「回合僵死」误 interrupt。
        this.turnWatchdog.pause();
      }
      return;
    }
    // 409 = `FormAlreadySettledError`：表单已被结算（他端作答 / 本端重试）。
    // 这不是失败 —— 卡片必须收掉，否则用户会对着一个引擎早已关闭的表单反复点。
    if (res.ok || res.status === 409) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return;
    }
    // 回帧已自证引擎侧结算（早到的 `form.replied`/`form.cancelled`）：以引擎为准收卡。
    // 引擎不可能既「已结算」又「拒绝这次作答」，故这里不把本端重试被拒报成用户可见错误。
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, settled);
      this.emitFormSettled();
      return;
    }
    flow.submitting = false;
    this.reportFormFailure('POST reply', flow.formId, {
      status: res.status,
      raw: rawOf(res),
      message: formErrorText(res),
    });
    // 同上：卡片保留待答 = 引擎仍在等，看门狗回到挂起态防误杀。
    this.turnWatchdog.pause();
  }

  /**
   * 取消整单：`DELETE …/form/{id}?message=…`。
   *
   * **必须带 message**（依据在引擎源码 `packages/core/src/tool/plugin/question.ts`）：
   * 该工具的收尾判据是 `state.status === 'cancelled' && state.message !== undefined`
   * → 返回 `ToolFailure`（普通模型可见反馈，模型继续往下走）；**无 message 的
   * dismissal 走 `Effect.die(CancelledError)`** —— 整个步骤失败，体验更差。
   *
   * 失败时**不定格卡片**（用户可重试），只把失败留痕并显性报错。
   */
  private async cancelFormFlow(flow: PendingFormFlow, requestId: string | undefined, message: string): Promise<void> {
    // **在途互斥**（同 submitForm）：已有提交/取消在飞时忽略本次意图 ——
    // reply 与 DELETE 并发会让「引擎记了答案 / 界面显示已取消」两头对不上。
    if (flow.submitting) {
      log.debug('engine.opencode', 'form cancel ignored (another request in flight)', {
        sessionId: this.sessionID,
        formId: flow.formId,
      });
      return;
    }
    // 引擎侧已结算：不再发 DELETE（服务端必回 409），直接收卡。
    if (flow.engineSettled) {
      this.settleFlowLocally(flow, requestId ? { requestId } : undefined);
      this.emitFormSettled();
      return;
    }
    flow.submitting = true;
    const settled = await this.deleteForm(flow.formId, message, false, flow.sessionId);
    // 传输层失败但回帧已自证结算（`form.cancelled` 早到）→ 引擎侧确实关了，照常收卡。
    if (!settled && !flow.engineSettled) {
      flow.submitting = false;
      // 卡片保留（用户可重试）= 引擎仍在等，看门狗回挂起态防误判僵死。
      this.turnWatchdog.pause();
      return; // deleteForm 已留痕 + 报错
    }
    this.settleFlowLocally(flow, requestId ? { requestId } : undefined);
    this.emitFormSettled();
  }

  /** 裸取消：`DELETE …/form/{id}?message=…`。返回服务端是否已结算（2xx 或 409）。
   *
   *  `quiet` = 拆会话路径（dispose）：失败只留痕不弹错误卡 —— 那时用户已经在关会话，
   *  弹一张「取消失败」的卡没有可操作性，但**仍然留痕**（log + 兼容审计），不静默。 */
  private async deleteForm(formId: string, message: string, quiet = false, sessionId: string = this.sessionID): Promise<boolean> {
    const route = ocV2SessionRoute(sessionId, `form/${encodeURIComponent(formId)}`);
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.api(`${route}?message=${encodeURIComponent(message)}`, { method: 'DELETE' });
    } catch (err) {
      this.reportFormFailure('DELETE', formId, { message: errMsg(err) }, quiet);
      return false;
    }
    // 409 = 早已结算，同样达成「服务端不再等应答」这一目的。
    if (res.ok || res.status === 409) return true;
    this.reportFormFailure('DELETE', formId, { status: res.status, raw: rawOf(res), message: formErrorText(res) }, quiet);
    return false;
  }

  /**
   * 本端结算一条提问流：清台账 + **逐卡**发 `permission.resolved`。
   *
   * `permission.resolved` 是前端定格卡片的**唯一信号**（`PermissionSheet` 按
   * `answeredOptionId === undefined` 筛待处理卡，`messageFold` 靠它写
   * `__note__`/`__cancelled__` 哨兵）—— 少发一张卡就永远挂在弹层里。
   */
  private settleFlowLocally(flow: PendingFormFlow, settled?: { requestId: string; optionId?: string | string[]; note?: string }): void {
    const steps = [...this.formSteps].filter(([, s]) => s.flow === flow).map(([id]) => id);
    for (const id of steps) {
      this.formSteps.delete(id);
      // 本次作答的那张卡按答案结算（有答案 → answered，空答案 → skipped），
      // 其余仍在等待的卡按取消结清；已结清的重复 settle 幂等（答案不擦）。
      this.questions.settle(id, settled?.requestId === id ? 'answered' : 'cancelled');
    }
    if (this.formFlows.get(flow.formId) === flow) this.formFlows.delete(flow.formId);
    for (const id of steps) {
      this.emit(
        settled?.requestId === id
          ? { type: 'permission.resolved', requestId: id, optionId: settled.optionId, note: settled.note }
          : { type: 'permission.resolved', requestId: id },
      );
    }
  }

  /** 引擎侧/他端结算（`form.replied` / `form.cancelled`）：清账 + 按帧回填后逐卡定格。 */
  private settleFlowFromEngine(flow: PendingFormFlow, answer?: Json): void {
    const steps = [...this.formSteps].filter(([, s]) => s.flow === flow);
    for (const [id] of steps) this.formSteps.delete(id);
    if (this.formFlows.get(flow.formId) === flow) this.formFlows.delete(flow.formId);
    for (const [id, s] of steps) {
      // 他端作答（TUI / 官方 Web / MCP）时按帧里的 answer 回填该问的 optionId ——
      // 卡片显示用户实际选的那一项，而不是笼统的「已取消」。
      const v = answer?.[flow.questions[s.idx]?.key ?? ''];
      const optionId =
        typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
      // 回填答案是「他端已答」的旁证：registry 按答案结算为 answered，缺席则 cancelled。
      if (optionId) this.questions.answer(id, { selected: Array.isArray(optionId) ? optionId : [optionId] });
      this.questions.settle(id, optionId ? 'answered' : 'cancelled');
      this.emit({ type: 'permission.resolved', requestId: id, optionId });
    }
    this.emitFormSettled();
  }

  /** 逐卡定格某表单仍在等待态的子问题卡（台账里已无 flow 的迟到回帧路径）。 */
  private settleStepsOfForm(formId: string): void {
    for (const [rid] of [...this.formSteps]) {
      if (formIdOf(rid) !== formId) continue;
      this.formSteps.delete(rid);
      this.questions.settle(rid, 'cancelled');
      this.emit({ type: 'permission.resolved', requestId: rid });
    }
  }

  /** 提问流结算后的状态回收（与审批同口径：回合在跑 → running，否则 idle）。 */
  private emitFormSettled(): void {
    if (this.turnDone || this.spontaneous) this.emit({ type: 'session.status', status: 'running' });
    else if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
  }

  /**
   * 台账缺失时反查表单的**归属会话 id**（`GET /api/form` 全局清单，`Form.Info` 带
   * `sessionID`）。子代理表单的 owner 是子会话 id，reply/DELETE 必须打子会话路由 ——
   * 缺此反查会把子代理表单的作答打到父会话、服务端 `requireOwnedRequest` 404
   *（「点了没反应」）。失败/未命中返回 undefined（调用方回落父会话）。
   */
  private async resolveFormSession(formId: string): Promise<string | undefined> {
    try {
      const res = await this.api(OC_V2_ROUTES.forms);
      if (!res.ok) return undefined;
      const j = res.json as Json | undefined;
      const list = (j?.data ?? j) as unknown;
      if (!Array.isArray(list)) return undefined;
      const hit = (list as Json[]).find((f) => String(f.id ?? '') === formId);
      const sid = firstString(hit?.sessionID);
      return sid && sid !== 'global' ? sid : undefined;
    } catch {
      return undefined; // 反查失败静默降级为父会话（不阻断作答）
    }
  }

  /**
   * 台账无此表单卡时的兜底（会话恢复 / 进程重启后引擎侧表单仍 pending —— 服务端
   * pending 态 Cache 的 TTL 是 infinity；或旧版本遗留的持久化卡片）。
   *
   * 作答路径**必须先向服务端读回字段清单**：`Form.Answer` 的键是服务端
   * `fields[].key`，本端没有清单就无从组装；按前缀盲目 DELETE 会把用户刚点的那个
   * 答案丢掉（「点了没反应」的另一种形态）。取消路径（无值无 note）不需要清单，
   * 直接走带 message 的 DELETE。
   */
  private async answerFormWithoutLedger(requestId: string, optionId?: string | string[], note?: string): Promise<void> {
    const formId = formIdOf(requestId);
    const idx = formStepIndexOf(requestId);
    // 归属会话：台账已有则用台账（子代理表单 reply 必须打子会话路由）；台账缺失
    // （进程重启/会话恢复后引擎侧表单仍 pending —— 服务端 pending TTL = infinity）
    // 时向**全局表单清单**反查 —— `Form.Info` 带 `sessionID`（子代理表单即子会话 id），
    // 端点 `GET /api/form` 是全局的，不经会话路由。再不行才回落父会话。
    const sessionId =
      this.formFlows.get(formId)?.sessionId ?? (await this.resolveFormSession(formId)) ?? this.sessionID;
    const noteText = note?.trim();
    if (!noteText && optionId === undefined) {
      const settled = await this.deleteForm(formId, L('用户关闭了提问，未作答', 'User dismissed the question without answering'), false, sessionId);
      if (!settled) return; // deleteForm 已留痕 + 报错
      this.emit({ type: 'permission.resolved', requestId });
      this.emitFormSettled();
      return;
    }
    let res: { ok: boolean; status: number; json: unknown };
    try {
      res = await this.api(ocV2SessionRoute(sessionId, `form/${encodeURIComponent(formId)}`));
    } catch (err) {
      this.reportFormFailure('GET', formId, { message: errMsg(err) });
      return;
    }
    if (!res.ok) {
      this.reportFormFailure('GET', formId, { status: res.status, raw: rawOf(res), message: formErrorText(res) });
      return;
    }
    const form = ((res.json as Json | undefined)?.data ?? res.json) as Json | undefined;
    if (!form || typeof form !== 'object') {
      this.reportFormFailure('GET', formId, { status: res.status, message: L('表单详情形状不可识别', 'Unrecognized form payload') });
      return;
    }
    // 引擎侧早已结算（他端作答 / 会话关闭取消）：卡片必须收掉，而不是报错。
    if (String(((form.state ?? {}) as Json).status ?? '') !== 'pending') {
      this.emit({ type: 'permission.resolved', requestId });
      this.emitFormSettled();
      return;
    }
    const flow = this.formFlows.get(formId) ?? this.adoptForm(formId, form, sessionId);
    if (!flow) return; // adoptForm 已留痕
    if (!this.formFlows.has(formId)) this.formFlows.set(formId, flow);
    if (!flow.questions[idx]) {
      this.reportFormFailure('answer', formId, { message: L(`表单没有第 ${idx + 1} 问`, `Form has no question #${idx + 1}`) });
      return;
    }
    // 台账缺失是进程重启 / 会话恢复后的兜底：卡片已由持久化留下，这里只补账
    //（`openFormStep` 不发光），作答仍走同一条 registry 写入口。
    if (!this.openFormStep(flow, idx)) return;
    this.formSteps.set(requestId, { flow, idx });
    this.answerFormStep({ flow, idx }, optionId, note);
  }

  /**
   * 表单通道失败**必须留痕且用户可见**（红线 #1：绝不许把协议写错伪装成没发生）。
   *
   * 为什么不能 `.catch(() => undefined)`：本 bug 的原始形态正是如此 —— 服务端回的
   * 400 响应体里明写 `Unknown form field: value`，却被吞掉，于是「点选项没反应」
   * 在现场没有任何信号可查（用户看到的只是卡片不动）。失败时**刻意不发
   * `permission.resolved`**：卡片留在待答态可重试；发 resolved 等于「假装答了」。
   */
  private reportFormFailure(
    action: string,
    formId: string,
    detail: { status?: number; raw?: string; message: string },
    quiet = false,
  ): void {
    compatAudit.record('opencode', 'rejected-method', `${action} form/${formId}`, detail.raw ?? detail.message);
    log.warn('engine.opencode', 'form channel failed', {
      sessionId: this.sessionID,
      action,
      formId,
      status: detail.status,
      message: detail.message,
    });
    if (quiet) return;
    const raw = normalizeErrorRaw(detail.raw);
    const status = normalizeErrorStatus(detail.status);
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'engine',
      code: 'form-channel-failed',
      message: L(`提问作答未能送达引擎：${detail.message}`, `Form answer was not delivered: ${detail.message}`),
      ...(status !== undefined ? { status } : {}),
      ...(raw ? { raw } : {}),
    });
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
    this.childCardTurn.set(callId, this.turnId);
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
      this.hub.subscribe(this.currentDirectory, childSessionId, (evt) => this.onChildSse(childSessionId, view, evt)),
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
      // ---- 子会话权限请求（真机实证：子代理读外部目录必触发，旧实现 default 吞掉
      //      → 引擎侧 Deferred 永不解 → 工具挂死 → 父回合零事件 → 看门狗 30 分钟误杀）。
      case 'permission.asked': {
        this.handlePermissionAsked(childSessionId, d);
        return;
      }
      // ---- 子会话提问表单（子代理调 question 工具）：与 permission.asked 同因，
      //      会话键是子会话 id；flow 记账归属子会话，reply/DELETE 才打得对路由。
      case 'form.created': {
        const form = (d.form ?? d) as Json;
        const id = String(form.id ?? '');
        if (!id) return;
        if (this.opts.unattended) {
          void this.deleteForm(id, L('无人值守会话自动跳过提问', 'Unattended session skipped the question'), true, childSessionId);
          return;
        }
        const flow = this.adoptForm(id, form, childSessionId);
        if (!flow) return;
        this.formFlows.set(id, flow);
        this.surfaceFormStep(flow, 0);
        return;
      }
      case 'form.replied': {
        const id = String(d.id ?? '');
        const flow = id ? this.formFlows.get(id) : undefined;
        if (!flow) {
          if (id) this.settleStepsOfForm(id);
          return;
        }
        flow.engineSettled = true;
        if (flow.submitting) return;
        this.settleFlowFromEngine(flow, (d.answer ?? {}) as Json);
        return;
      }
      case 'form.cancelled': {
        const id = String(d.id ?? '');
        if (!id) return;
        const flow = this.formFlows.get(id);
        if (!flow) {
          this.settleStepsOfForm(id);
          return;
        }
        // 与父分支**逐行对齐**：引擎权威结算先置 `engineSettled`（提交在途时由
        // submitForm 的响应分支据它吞掉「引擎已取消、服务端回 400」的假失败），
        // 再判 submitting 早退。子分支漏置会让提交在途 + 引擎取消时弹假错误卡。
        flow.engineSettled = true;
        if (flow.submitting) return;
        this.settleFlowFromEngine(flow);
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
    if (raw.input || raw.cacheRead || raw.cacheWrite || raw.output) {
      view.sawStepUsage = true;
      // 计算子代理该步骤的输出时长（从上次 step 开始到此刻）并发射事件供 tracker 汇总
      const now = Date.now();
      let stepDuration = 0;
      if (view.stepStartMs) {
        stepDuration = now - view.stepStartMs;
        if (stepDuration > 0) {
          this.emit({
            type: 'usage.subagent-duration',
            turnId: this.turnId,
            durationMs: stepDuration,
          });
        }
      }
      view.stepStartMs = now;
      this.bookChildUsage(view, raw, stepDuration);
      void d.cost;
      return;
    }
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
    /** 本批 token 对应的 step 生成时长（ms；`session.step.ended` 实测区间）。
     *  仅进携带池分支消费（在途回合的时长已由 `usage.subagent-duration` 事件承担，
     *  两条道互斥、同批不双计）。 */
    stepDurationMs = 0,
  ): void {
    if (this.turnStartedAt) {
      this.turnUsage.addRaw(raw, { calls: 1, model: view.model });
      this.hasStepUsage = true;
    } else {
      // 父回合已收尾：账已被 finish() 取空，直接入账会被下回合 reset() 清掉 ——
      // 故**携带**到 `backgroundUsage`，由 takeBackgroundUsage() 冲进兜底台账。
      this.backgroundUsage.addRaw(raw, { calls: 1, model: view.model });
      if (stepDurationMs > 0) this.backgroundDurationMs += stepDurationMs;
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

  /** 子代理卡的 `subagent` 元数据（**唯一构造点**；终态建卡与运行中 meta 帧共用，防口径分叉）。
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

  /** 子代理元数据（model/stats）单帧下发 —— 运行中就让卡面出现模型徽标。
   *
   *  为什么单独发一帧：`content.subagent` 在折叠层是**整对象浅合并**，而 model 过去
   *  只在终态建卡时写入（tool.success/failed、releaseChild、synthetic），于是徽标要等
   *  子代理结束才出现（2026-10-19 真机报障）。这里只更新 content、**不带 status**：
   *  `tool.upsert` 缺 status 时折叠层保留原状态，绝不会把已终态卡打回 in_progress。
   *
   *  复用 `subagentMetaFor` 保证 model 与 stats 同源、不半发（契约 354：凡发
   *  `subagent` 的出口必须复挂既有 stats/model，否则会被下一帧整对象覆盖掉）。
   *
   *  只在卡已存在时发：两个台账都没有该 callId 时，`tool.upsert` 会在消息流里新建
   *  一张无标题孤儿卡。 */
  private emitChildMeta(toolCallId: string, childId: string | undefined): void {
    if (this.disposed || !childId) return;
    if (!this.openedChildCards.has(toolCallId) && !this.bgTaskCards.has(toolCallId)) return;
    const meta = this.subagentMetaFor(toolCallId, childId);
    if (!Object.keys(meta).length) return;
    const card = buildToolCard(
      {
        turnId: this.bgTaskCards.get(toolCallId)?.turnId ?? this.childCardTurn.get(toolCallId) ?? this.turnId,
        toolCallId,
        content: buildToolContent({ subagent: meta }),
      },
      TOOL_CARD_OPTS,
    );
    if (card) this.emit(card);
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
    this.hubUnsub = this.hub.subscribe(this.currentDirectory, this.sessionID, (evt) => this.onSse(evt));
    // 目录级订阅：v2 的目录刷新事件（agent/command/skill/model …）**不带会话键**，
    // 走不了按会话派发 —— 不订阅就会丢掉命令清单与模型目录的刷新。
    this.dirUnsub?.();
    this.dirUnsub = this.hub.subscribeDirectory(this.currentDirectory, (evt) => this.onDirEvent(evt));
    this.boundGen = this.host.gen;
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
    if (!next || isSameWorkspacePath(next, this.currentDirectory)) return;
    const prev = this.currentDirectory;
    this.currentDirectory = next;
    // SessionManager 据此更新 meta.cwd/engineSessionCwd，并重置跨根的变更台账。
    this.emit({ type: 'session.meta', patch: { cwd: next, engineSessionCwd: next } });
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
    this.catalog = await this.host.getCatalog();
    const res = await this.api(ocV2SessionRoute(this.sessionID));
    if (!res.ok) {
      this.sessionID = await this.createSession();
      this.emit({ type: 'session.meta', patch: { engineSessionId: this.sessionID } });
    } else {
      // 换代/断线期间可能错过 `session.moved` —— 以服务端 location 对账。
      const data = (res.json as Json | undefined)?.data as Json | undefined;
      const dir = firstString((data?.location as Json | undefined)?.directory);
      if (dir) this.applyDirectoryMove(dir);
    }
    this.subscribe();
  }

  /** 重拉目录；**只在结果确有改善时**覆盖并广播（避免用残缺集顶掉已有值）。 */
  private async refreshCatalogIfSettled(): Promise<void> {
    try {
      const next = await this.host.getCatalog();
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
  private onSse(evt: OpencodeSseEvent): void {
    if (this.disposed) return;
    // 录制器旁路：只读透传解码后的事件（不改 evt、不影响任何分支）。
    try {
      this.opts.onSseTap?.({ type: evt.type, data: (evt.data ?? {}) as Json });
    } catch {
      /* 采集是旁路：失败不许影响真实事件处理 */
    }
    this.turnWatchdog.feed();
    const d = (evt.data ?? {}) as Json;
    switch (evt.type) {
      // -------------------------------------------- 回合收尾（v2 唯一真源）
      case 'session.execution.succeeded': {
        // 重试后重新产出成功步骤 = 重试链已恢复（step.started 通常已结算，幂等）。
        this.engineRetry.settle('recovered');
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
        // 重试链终态：**先落错误卡再结算**，脚注才能挂到刚落的这张卡上
        //（「已自动重试 N 次仍失败」）；用户中止时无卡可挂，只清渲染层状态。
        this.engineRetry.settle(this.cancelRequested ? 'cancelled' : 'exhausted');
        if (this.spontaneous) this.closeSpontaneousTurn();
        else this.finishTurn(this.cancelRequested ? 'cancelled' : 'error');
        return;
      }
      case 'session.execution.interrupted': {
        const reason = String(d.reason ?? 'user');
        if (reason !== 'user' && !this.cancelRequested) this.turnHadError = true;
        this.engineRetry.settle(
          this.cancelRequested || reason === 'user' ? 'cancelled' : 'exhausted',
        );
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
        if (this.cancelRequested || !this.turnActive) return;
        const delta = String(d.delta ?? '');
        if (!delta) return;
        for (const p of this.splitter.push(delta)) {
          this.emit({ type: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId: this.turnId, text: p.text });
        }
        return;
      }
      case 'session.reasoning.delta': {
        if (this.cancelRequested || !this.turnActive) return;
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
        if (inboxId) this.handleInboxCancelled(inboxId);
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
        // 上下文水位 = **本步全量**（消息级口径，不是逐步累计总和）——唯一真源。
        // 代次自增：让在途的 resume 补拉作废（绝不回盖更新鲜的水位）。
        this.stepSeq++;
        this.lastStepTokens = t;
        const used = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
        if (used > 0 && this.turnActive) {
          this.emit({ type: 'usage.update', used, size: this.entryOf(this.modelId)?.contextWindow ?? 0 });
        }
        return;
      }
      case 'session.usage.updated': {
        // **会话累计值** —— 只作异常回合的兜底差分来源（`feedFallbackUsage`），
        // **绝不**当上下文水位（那正是 45.15M 事故的成因）。
        const t = tokensOf((d.tokens ?? {}) as Json);
        this.lastCumulative = t;
        this.turnTokens = t;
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
        // 包络细分：压缩帧可能先于/晚于开络帧到达，两种顺序都要认得出「这回合是压缩」。
        // 有 prompt 在途（用户回合内的 /compact）不登记 —— 那类收尾走 prompt 回合。
        if (this.spontaneous) this.envelopeKind = 'compact';
        else if (!this.turnDone) this.envelopeKindPending = 'compact';
        return;
      }
      case 'session.compaction.ended': {
        // 压缩后上下文已变，但引擎**不发 `step.ended`**（Compaction 是独立命名空间）
        // → 不清水位就会让 `after` 恒等于 `before`、卡面打出「400k → 400k · 释放 0」
        // 这种干净谎话。**必须在收卡前清** → `after` 诚实显示 `?`，下一个 step 自然刷新。
        this.lastStepTokens = undefined;
        this.emitCompactionCard(true, d);
        if (this.spontaneous) this.closeSpontaneousTurn();
        return;
      }
      case 'session.compaction.failed': {
        this.lastStepTokens = undefined;
        this.emitCompactionCard(false, d);
        if (this.spontaneous) this.closeSpontaneousTurn();
        return;
      }
      // -------------------------------------------- 权限（v2 形状）
      case 'permission.asked': {
        this.handlePermissionAsked(this.sessionID, d);
        return;
      }
      // -------------------------------------------- 表单（v2 的 ask 面）
      case 'form.created': {
        const form = (d.form ?? d) as Json;
        const id = String(form.id ?? '');
        if (!id) return;
        // 无人值守（赛马）：直接取消，不造假答案、防死锁。**必须带 message** ——
        // 无 message 的 dismissal 会让 question 工具 `Effect.die(CancelledError)`
        // 终结整个步骤（见 `cancelFormFlow` 的依据），带 message 才退化成模型可见
        // 的 ToolFailure、让赛马角色会话继续往下跑。
        if (this.opts.unattended) {
          void this.deleteForm(id, L('无人值守会话自动跳过提问', 'Unattended session skipped the question'), true);
          return;
        }
        const flow = this.adoptForm(id, form);
        if (!flow) return;
        this.formFlows.set(id, flow);
        this.surfaceFormStep(flow, 0);
        return;
      }
      case 'form.replied': {
        // 真帧形状（schema `form.ts`）：`data = {id, sessionID, answer}` —— 顶层 `id`
        // 是表单 id（不是 `data.form.id`）。会话键也由 `sessionIdOf` 的顶层分支路由。
        const id = String(d.id ?? '');
        const flow = id ? this.formFlows.get(id) : undefined;
        if (!flow) {
          // 台账里没有 = 本端不是作答方（他端 TUI/Web 作答、或本端已提交）。
          // 按 id 找不到流就不硬造一张；但若还有该表单的卡挂在等待态（重连后
          // 卡片仍在等待），逐卡补发 resolved 收卡（与 form.cancelled 同口径）。
          if (id) this.settleStepsOfForm(id);
          return;
        }
        flow.engineSettled = true;
        // 本端提交在途 → 由 submitForm 的响应分支统一收卡（避免重复 resolved 与
        // 「响应 400 但回帧说已结算」两条结论打架）。否则是**他端**作答，立即收卡。
        if (flow.submitting) return;
        this.settleFlowFromEngine(flow, (d.answer ?? {}) as Json);
        return;
      }
      case 'form.cancelled': {
        // 引擎侧的**权威结算**（`core/form.ts` 的 `bus.publish(Form.Event.Cancelled)`）：
        // 承载「用户点 X 后 DELETE 的回声」与「引擎自发取消（会话关闭 / close）」两条
        // 必达路径。此前它在 KNOWN_IGNORED_SSE 里被显式忽略 → 前端拿不到
        // permission.resolved → 卡片永久定格（点 X 也关不掉）。
        const id = String(d.id ?? '');
        if (!id) return;
        const flow = this.formFlows.get(id);
        if (!flow) {
          // 台账已清（本端刚发的取消）或本端从未持有该表单：若有卡仍挂在等待态，
          // 补发 resolved 收卡（幂等 —— 已收的卡再收一次无副作用）。
          this.settleStepsOfForm(id);
          return;
        }
        flow.engineSettled = true;
        if (flow.submitting) return;
        this.settleFlowFromEngine(flow);
        return;
      }
      // -------------------------------------------- 会话生命周期
      case 'session.moved': {
        // 引擎在安全边界把会话搬到新目录（session_move / worktree 工具）。
        // 事件本身经旧 location 的全局 SSE 流送达；后续位置级请求必须跟新目录走。
        const loc = (d.location ?? {}) as Json;
        const next = firstString(loc.directory);
        if (next) this.applyDirectoryMove(next);
        return;
      }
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
          // 顺序兜底：只认**本帧之前已经存在**的订阅（progress 的 metadata.sessionID 是
          // 权威配对）。绝不在下面的 bgTaskCards 循环里发模型帧 —— 「第一个未绑定卡」
          // 在并行后台派发时会串卡，提前发会把别人的 model 挂到错卡上。
          const existingView = this.childSessions.get(childId);
          // 已在跑的父卡：立刻接上订阅（不必等 tool.progress）。
          for (const [callId, meta] of this.bgTaskCards) {
            if (!meta.childId) {
              meta.childId = childId;
              this.subscribeChild(childId, callId, firstString(d.agent));
              break;
            }
          }
          if (existingView) this.emitChildMeta(existingView.toolCallId, childId);
        }
        return;
      }
      case 'session.synthetic': {
        // 子代理终态的合成消息（`<subagent sessionID="…" state="…">`）——
        // v2 用它把（后台）子代理结果投回父会话。
        this.settleBackgroundOnSynthetic(d);
        return;
      }
      case 'session.retry.scheduled':
        // 契约 425：回合外/重放的迟到帧不得公告。
        if (this.turnActive) this.engineRetry.scheduled(d);
        return;
      case 'session.execution.started': {
        // v2 引擎自起接续（后台子代理结束后的自动续跑）：**唯一触发点**。
        // 没有它，UI 会在子代理还在跑时宣告完成（busy=false、bgRunning=false、
        // 输入框回落到空闲态 placeholder），且正文/思考静默丢弃（0 行落库）。
        // **必须开络**：否则 finishTurn() 会因 turnDone=null 直接 early return。
        if (!this.turnDone) this.openSpontaneousTurn();
        return;
      }
      case 'session.step.started': {
        this.engineRetry.stepStarted(d);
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
   * 当前上下文水位（**五桶**全量）—— 压缩卡的 before/after 基准，与 `usage.update`
   * 的 `used` 同口径（官方 TUI `contextUsage` 亦为五桶）。
   *
   * 唯一来源是 `lastStepTokens`（进程内「最后已知水位」）。**绝不回落会话累计值** ——
   * 那正是 45.15M 事故的成因（累计 4515 万 vs 真实 37 万）。
   */
  private contextUsed(): number | undefined {
    const t = this.lastStepTokens;
    if (!t) return undefined;
    return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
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
    // **契约 247 在途工具账**（唯一早退点 = 上面的空 callId，其后无条件记账）：
    // 工具在途期间墙钟静默**不判僵死**（前台长执行与真僵死在事件流上同形），改由
    // 看门狗按 yieldMs 让位续等、maxHoldMs 兜底。出账必须钉在一切分支之前 ——
    // 下面有 settled/子代理/普通终态等多条 return，放进任一分支都会漏账。
    if (type === 'session.tool.called') this.turnWatchdog.holdTool(callId);
    else if (type === 'session.tool.success' || type === 'session.tool.failed') this.turnWatchdog.releaseTool(callId);
    const name = firstString(d.name, this.toolNames.get(callId)) ?? 'tool';
    if (name !== 'tool') this.toolNames.set(callId, name);
    if (name === 'tool') {
      compatAudit.record('opencode', 'parse-error', 'tool:unknown-name');
      return;
    }
    const isTodo = name === TODO_TOOL;
    if (name.toLowerCase().includes('todo') && !isTodo) compatAudit.record('opencode', 'parse-error', 'todo:unknown-tool');
    const turnId = this.turnId;

    switch (type) {
      case 'session.tool.input.started': {
        if (isTodo) return;
        // 入参流开始 = 调用开始：出 in_progress 卡（v1 也是这个时点出卡）。
        const title = this.toolTitles.get(callId) ?? name;
        const toolKind = mapToolKind(name);
        // 开卡入账（子代理卡例外：它有 openedChildCards / bgTaskCards.settled 独立台账，
        // 不入主工具卡状态机）。事件帧保持本帧形状，status 取 registry 归一值 ——
        // 终态后的迟到开卡帧不得把卡打回 in_progress（registry 的终态粘滞语义）。
        const status =
          name === SUBAGENT_TOOL
            ? 'in_progress'
            : this.toolCards.upsert(callId, turnId, { title, toolKind, toolName: name, status: 'in_progress' }).status;
        const card = buildToolCard(
          {
            turnId,
            toolCallId: callId,
            title,
            toolKind,
            toolName: name,
            status,
          },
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
          // 子会话 announce 的 model 已由目录通道写入 childModels —— 运行中立刻补一帧，
          // 不必等终态（模型未到则空转；父侧 session.created 的 existingView 兜底再补）。
          this.emitChildMeta(callId, childId);
        }
        return;
      }
      case 'session.tool.called': {
        if (isTodo) return;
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
            // 已结算的后台派发：迟到/重放的 `tool.called` 不得把 completed 卡翻回
            // 「派发回执」并重挂 background 徽标（账本 tombstone 已拒绝重申，
            // 卡面必须同口径终态粘滞）。
            if (this.bgTaskCards.get(callId)?.settled) return;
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
        // 主体缓存：终态帧（success/failed）不带 input，必须回读这里 ——
        // 否则卡面标题会被裸工具名覆盖（真机实测 `Grepped grep` 而非 pattern）。
        const subjectRaw = firstString(input.description, input.command, input.pattern, input.path);
        const subject = subjectRaw && subjectRaw.trim() ? subjectRaw : name;
        this.toolTitles.set(callId, subject);
        const toolKind = mapToolKind(name);
        const locations = loc ? [loc] : undefined;
        // 开卡/补主体入账：终态帧（只带 name + 结果正文）据此合并保活 locations/matches
        // 等开卡结构。子代理卡不入主工具卡状态机（独立台账，见上）。
        const status =
          name === SUBAGENT_TOOL
            ? 'in_progress'
            : this.toolCards.upsert(callId, turnId, {
                title: subject,
                toolKind,
                toolName: name,
                status: 'in_progress',
                ...(content === undefined ? {} : { content }),
                ...(locations === undefined ? {} : { locations }),
              }).status;
        const card = buildToolCard(
          {
            turnId,
            toolCallId: callId,
            title: subject,
            toolKind,
            toolName: name,
            status,
            content,
            locations,
          },
          TOOL_CARD_OPTS,
        );
        if (card) this.emit(card);
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const failed = type === 'session.tool.failed';
        if (isTodo) {
          if (!failed) this.absorbTodos(d);
          return;
        }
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
              title: bgMeta?.desc?.trim() || this.toolTitles.get(callId) || name,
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

        const resultContent = buildToolContent({
          text: failed ? String(((d.error ?? {}) as Json).message ?? output) : output,
        });
        const patch: ToolCardPatch = {
          toolName: name,
          toolKind: mapToolKind(name),
          title: this.toolTitles.get(callId) ?? name,
          status: failed ? 'failed' : 'completed',
          ...(resultContent === undefined ? {} : { content: resultContent }),
        };
        const existing = this.toolCards.get(callId);
        // 终态只能 merge：v2 的 success/failed 帧只带 name + 结果正文，开卡帧的
        // locations / matches 等结构由 registry 保活，终态按合并态**整卡重建**。
        // 未开卡（跨回合/跨代迟到终态，开卡账已随 clear 作废）显式 openAndSettle
        // 单帧兜底 —— 保持迁移前「终态帧可自成一卡」的行为，不因内核接入丢卡。
        const state =
          existing === undefined
            ? this.toolCards.openAndSettle(callId, turnId, patch)
            : this.toolCards.settle(callId, existing.turnId, patch);
        const card = this.toolCardFrameFromState(state, turnId);
        if (card) this.emit(card);
        return;
      }
      default:
        return;
    }
  }

  /**
   * registry 状态 → 完整结构帧（终态 / openAndSettle 兜底专用）。
   *
   * 开卡帧仍按本帧形状发射（见 onToolEvent 的分支注释）；终态帧才回吐整卡：
   * registry 的逐键 merge 保证开卡结构一个不少，事件层从此不可能「终态重建把
   * 开卡时的 locations/matches 冲掉」（与 kimi/antigravity 的终态整卡同型）。
   */
  private toolCardFrameFromState(state: ToolCardState, turnId: number): ToolUpsertEvent | undefined {
    return buildToolCard(
      {
        turnId,
        toolCallId: state.toolCallId,
        ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
        ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
        ...(state.title === undefined ? {} : { title: state.title }),
        status: state.status,
        ...(state.content === undefined ? {} : { content: state.content }),
        ...(state.locations === undefined ? {} : { locations: state.locations }),
      },
      TOOL_CARD_OPTS,
    );
  }

  /** todowrite 成功帧 → plan.update（真源 §2.3.3）。 */
  private absorbTodos(d: Json): void {
    if (!this.turnDone && !this.spontaneous) {
      compatAudit.record('opencode', 'parse-error', 'todo:no-active-turn');
      return;
    }
    if (String(d.sessionID ?? '') !== this.sessionID) {
      compatAudit.record('opencode', 'parse-error', 'todo:foreign-session');
      return;
    }
    const snap = todoSnapshot(((d.metadata ?? {}) as Json).todos);
    if (!snap.ok) {
      compatAudit.record('opencode', 'parse-error', `todo:${snap.reason}`);
      return;
    }
    if (snap.dropped) compatAudit.record('opencode', 'parse-error', 'todo:partial-invalid');
    if (snap.unknownStatus) compatAudit.record('opencode', 'parse-error', 'todo:unknown-status');
    this.emit({ type: 'plan.update', turnId: this.turnId, entries: snap.entries });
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
    const durationMs = this.backgroundDurationMs;
    this.backgroundUsage.reset();
    this.backgroundDurationMs = 0;
    log.info('engine.opencode', 'background subagent usage taken for ledger flush', {
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cachedInputTokens: u.cachedInputTokens ?? 0,
      apiCalls: u.apiCalls ?? 0,
      durationMs,
    });
    // 时长随本批 token 同批带出（SessionManager 落台账行 `genMs`）；无真值时长
    // 的旧路径（差分兜底）自然为 0 → 不带字段，只向少计容错。
    return durationMs > 0 ? { ...u, durationMs } : u;
  }

  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext();
    const base = this.turnUsage.snapshot();
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return base;
    // 兜底差分（与 `feedFallbackUsage` **同口径**）：相对回合起跑基准 `turnBaseCumulative`。
    // 无基准即不并入（少计方向，契约 213）——**绝不**把会话全量累计原样记进检查点行
    // （与 45.15M 水位事故同源）。兜底量折成同口径后**只并入这个视图**（周期检查点会
    // 中途调用，落账会算两遍）。
    const cum = this.turnBaseCumulative;
    if (!cum) return base;
    const fallback = bucketsToBreakdown({
      input: Math.max(0, t.input - cum.input),
      cacheRead: Math.max(0, t.cacheRead - cum.cacheRead),
      cacheWrite: Math.max(0, t.cacheWrite - cum.cacheWrite),
      output: Math.max(0, t.output + t.reasoning - (cum.output + cum.reasoning)),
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
   * 数据时作兜底，且必须用**累计差分**（相对回合起跑时的基准 `turnBaseCumulative`，
   * 由 `runTurn` / `openSpontaneousTurn` 起跑时捕获）。
   *
   * **无基准时直接跳过（少计方向，契约 213）**：绝不把会话全量累计原样记成本回合
   * ——那会让 token 桶与费用同样虚高（与 45.15M 水位事故同源）。
   */
  private feedFallbackUsage(): void {
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return;
    const base = this.turnBaseCumulative;
    if (!base) return; // 无基准 = 无法差分 → 不记（少计优于虚增）
    const input = Math.max(0, t.input - base.input);
    const cacheRead = Math.max(0, t.cacheRead - base.cacheRead);
    const cacheWrite = Math.max(0, t.cacheWrite - base.cacheWrite);
    const output = Math.max(0, t.output + t.reasoning - (base.output + base.reasoning));
    if (input || output || cacheRead || cacheWrite) {
      this.turnUsage.addRaw({ input, cacheRead, cacheWrite, output });
    }
    this.hasStepUsage = true;
  }

  /** 回合起跑时的会话累计基准（差分兜底用；起跑时从 `lastCumulative` 捕获）。 */
  private turnBaseCumulative: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;

  private syncUsageContext(): void {
    // 水位取 `lastStepTokens`（当前上下文全量，五桶）——**不再**用 `turnTokens`
    // （那是会话生命周期累计，会经 turn_end.contextUsed 污染环与费率档）。
    const t = this.lastStepTokens;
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
    // 安全网：旁路收尾（server 退出 / 看门狗强杀 / 自发回合）也不能把重试状态
    // 带进下一回合。execution.* 三条主路径已按成功/失败/中断结算，这里是幂等兜底。
    this.engineRetry.settle(this.cancelRequested ? 'cancelled' : 'exhausted');
    this.turnDone = undefined;
    this.spontaneous = false;
    this.envelopeKind = undefined;
    // **非中止收尾刻意不清 `pendingSteerAck`**：引擎可能把这条 steer 在**收尾同批**
    // 或**下一回合起始**才消费（`delivery:"steer"` 只是在下一个步边界 promote；
    // 收尾边缘投的会被留到下一轮）。在此清空会让那次确认永远丢失、回显退化成 60s
    // 超时兜底（且 turnId 错记）。登记只在「确认 / 引擎取消 / 用户中止 / dispose」
    // 几处释放，另有上界 `trimSteerAcks`。
    // **用户中止是例外（契约 504）**：回合被中止后这些 steer 不会再被消费，必须在
    // 唯一 `turn.ended` 之前逐条结算，否则 UI 的「引导中」只能等 60s 超时兜底
    // （把「未送达」冒充成「已送达」）。
    if (stopReason === 'cancelled') this.cancelUnconsumedSteers();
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
      // 自发 task/goal-idle 回合是用户可见的阶段回答；必须产 turn_end，
      // 否则消息层没有阶段边界，多阶段任务链无法收进外层 Worked for。
      ...(stopReason === 'background' && (backgroundKind === 'task' || backgroundKind === 'goal-idle')
        ? { showStats: true as const }
        : {}),
      // 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 注入丢失待兜底收账）。
      backgroundPending: this.bg.hasPending(),
    });
    this.turnStartedAt = 0;
    this.turnTokens = undefined;
    // **刻意不清 `lastCumulative`**：它是跨回合存活的「最近已知会话累计」，
    // 正是下一回合兜底差分的基准来源（见 `feedFallbackUsage`）。
    // `lastStepTokens`（上下文水位）同样保留 —— 会话级读数，回合结束不失效。
    //
    // 与契约 218「(重)spawn 必须清差分快照」的关系（如实说明）：218 针对的是
    // **进程级计数器**（claude `result.modelUsage`、omp `acc`）——新进程从零起跑，
    // 旧快照会让首帧差分误判。opencode 的会话累计是**服务端持久化**（resume 后同一
    // 会话续增），故保留 base 是正确的；若 `ensureLive` 真的新建了会话（累计从 0 起），
    // `t − base` 为负被 `Math.max(0,…)` 钳成 0 → 少计，绝不产生多计。刻意不清。
    this.turnBaseCumulative = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
    this.toolNames.clear();
    this.toolTitles.clear();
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
    // 认领开络前已到达的包络细分（压缩帧先到的那一半竞态）。
    this.envelopeKind = this.envelopeKindPending;
    this.envelopeKindPending = undefined;
    const turnId = ++this.turnId;
    this.turnStartedAt = Date.now();
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnTokens = undefined;
    // 自起接续回合同样是新回合起点（对齐 antigravity 的 startTurn）：上一回合的卡迟到
    // 收尾走 openAndSettle 单帧兜底。工具名/标题缓存刻意不清 —— 接续回合里的同一调用
    // 仍要靠它们补 name/title。
    this.toolCards.clear();
    // 自发回合同样捕获兜底差分基准（会话累计，跨回合存活）；与 `runTurn` 同口径
    // **捕获后即清**，防同一份累计被两次开账重复消费。
    this.turnBaseCumulative = this.lastCumulative;
    this.lastCumulative = undefined;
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
    // 收尾即清细分：否则下一个普通接续回合会继承 'compact'，收尾打出错误的 backgroundKind。
    this.envelopeKind = undefined;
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
    const rules = this.extraDirRules();
    const body = JSON.stringify({
      location: { directory: this.currentDirectory },
      ...(rules.length ? { permissions: rules } : {}),
    });
    let res = await this.api(OC_V2_ROUTES.sessions, { method: 'POST', body });
    // 仅当服务端**明确拒绝 permissions 字段**（400/422）时才无权限重发。对 5xx/401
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
    return sid;
  }

  /** 已存会话（resume）补预放行：PATCH `/api/session/{id}` 的 permissions 合并。 */
  private async grantExtraDirs(sid: string, current?: unknown): Promise<void> {
    const rules = this.extraDirRules();
    if (!rules.length) return;
    // 引擎 `setPermissions` 是**整表替换**：已是同一份规则时不重复 PATCH，
    // 避免每次 resume 把插件/他端设置的 session 权限冲掉。
    if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(rules)) return;
    const res = await this.api(ocV2SessionRoute(sid), {
      method: 'PATCH',
      body: JSON.stringify({ permissions: rules }),
    }).catch(() => undefined);
    if (res && !res.ok) {
      compatAudit.record('opencode', 'rejected-method', 'PATCH /api/session/:id permissions', `HTTP ${res.status}`);
    }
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
/** 撤回的对账窗口（3s）：`DELETE …/inbox/{id}` 的 204 不作数（handler 吞冲突），
 *  必须等 `session.inbox.cancelled` / `delivered` 事件裁决；窗口内无事件 → `'unknown'`
 *  （如实失败，绝不假报撤销成功）。 */
const STEER_CANCEL_ACK_TIMEOUT_MS = 3_000;
/** 待确认 steer 登记的上界（防引擎既不消费也不取消时无界增长）。 */
const MAX_PENDING_STEER_ACKS = 64;
/** 历史导入的预算：整份历史 + base64 图片，比控制类请求重得多（真机实测
 *  4 条消息 + 79 模型目录时导入 <1s；给 60s 是留大历史的余量）。 */
const OPENCODE_IMPORT_TIMEOUT_MS = 60_000;
