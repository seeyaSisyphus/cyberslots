/**
 * KimiKapAdapter — drives one kimi session over the KAP surface
 * (kap-server: REST /api/v1 + WebSocket event stream) and translates
 * the ~48-kind KAP event vocabulary into engine-agnostic `EngineEvent`s.
 *
 * 与 KimiAdapter（ACP/stdio 窄面）互为备选：本通道原生具备 goal /
 * steer / fork / compact / 真实 usage（turn.step.completed）/ 独立
 * thinking.delta —— ACP 下靠模拟或缺失的能力这里全部走原生。
 * server 进程由 KapServerHost 单例共享（一 server 多会话）。
 *
 * 协议事实（kimi-code 源码逐项核实）：
 *  - REST 信封 { code, msg, data, request_id }，code 0 = 成功。
 *  - goal / plan / permission 的写路径是 POST /sessions/{id}/profile
 *    的 agent_config（prompts 路由只消费 model/thinking/permission）。
 *  - WS 鉴权走子协议 `kimi-code.bearer.<token>`；事件信封带 seq/epoch，
 *    volatile 事件（*.delta 等）不推进 seq、断线不重放。
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

import WebSocket from 'ws';

import type {
  GoalControlAction,
  GoalInfo,
  PermissionMode,
  ToolCallStatus,
  PermissionOptionView,
  PlanEntry,
  ToolCallContent,
  KimiCatalogModel,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { cleanGoalObjective } from '@shared/goal';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { buildToolCard, buildToolContent, syntheticCardId } from '../toolCard';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { BackgroundLedger } from '../backgroundLedger';
import { TurnUsageAccumulator } from '../turnUsage';
import { L } from '../../i18n';
import { inlineImageMime } from '../attachments';
import { formatCompactionTitle } from '../compactionFormat';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import type { KapServerHost, KapServerInfo } from './KapServerHost';
import { displayBody, planReviewChoices, recommendedPlanLabel, recommendedPlanOptionId } from './kapApprovalDisplay';
import { TOWER_WORKER_PROFILE, TowerBackground } from './towerBackground';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';

type Json = Record<string, unknown>;

const WS_RECONNECT_MIN_MS = 1_000;
const WS_RECONNECT_MAX_MS = 10_000;

/** kap-server（kimi web）的 JSON body 上限 = fastify 默认 bodyLimit 1MiB
 *（服务端未自定义，超限被 50001 Request body is too large 整回合拒收）。
 *  内联 base64 图片 + 正文共享该配额 —— 预留 ~12% 给信封/thinking/块语法。 */
const KAP_INLINE_BUDGET = 900 * 1024;
/** 单个内容块 JSON 语法开销（键名/引号/逗号）的保守估计。 */
const BLOCK_OVERHEAD = 160;
/** 超长正文落盘目录的保留期（文件名内嵌时间戳,清扫不依赖 stat）。 */
const PAYLOAD_RETENTION_MS = 7 * 24 * 3600 * 1000;
/** active goal 快照轮询间隔 —— kimi 的 goal.updated 只在生命周期点/回合边界
 *  推送（agent-core-v2 accountTokenUsage 只记账不 emit），首回合内 tokens/
 *  wallClock 不外发，GoalBar 会一直停在创建时的 0；active 期间周期拉取补齐。 */
const GOAL_POLL_INTERVAL_MS = 30_000;

/** 40931 占用退避：只覆盖 kap-server 空闲释放锁的 ~3s 窗口；对端整回合占用
 *  不可能靠短退避恢复，UI 仍需给「接管会话」入口（见 emitApiError）。 */
const OCCUPIED_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;

/** KAP 全局事件信封的 session_id（GLOBAL_SESSION_ID）——全局 journal 与会话
 *  journal 分离，绝不能拿它推进会话 lastSeq/epoch 或喂会话看门狗。 */
const KAP_GLOBAL_SESSION_ID = '__global__';
/** 全局目录/配置/插件刷新合并窗口（多适配器会同时收到同一帧）。 */
const GLOBAL_REFRESH_DEBOUNCE_MS = 1_000;

/** KAP 会话锁错误码（kap-server transport/errors.ts）。 */
export const KAP_SESSION_OCCUPIED = 40931;
export const KAP_SESSION_STALE = 40932;

/** 40931 的 `details.holder`（sessionLock.ts）。token 只用于内部识别，
 *  **绝不进 UI 文案**。 */
export interface KapLockHolder {
  version?: number;
  token?: string;
  pid?: number;
  hostname?: string;
  startedAt?: number;
  clientIdentity?: string;
  clientDisplayName?: string;
}

/** KAP REST 信封错误。消息保持既有的 `KAP <method> <path> → … (code …)` 形状，
 *  调用方按 `occupied`/`stale` 分支；`details` 只对 40931/40932 透出
 *  （kap-server 的 PUBLIC_DETAIL_CODES），其它错误码不暴露内部细节。 */
export class KapApiError extends Error {
  override readonly name = 'KapApiError';

  constructor(
    readonly code: number,
    readonly msg: string,
    readonly method: string,
    readonly path: string,
    readonly httpStatus: number,
    readonly requestId?: string,
    readonly details?: unknown,
  ) {
    super(`KAP ${method} ${path} → ${msg} (code ${code})`);
  }

  get occupied(): boolean {
    return this.code === KAP_SESSION_OCCUPIED;
  }

  get stale(): boolean {
    return this.code === KAP_SESSION_STALE;
  }

  get sessionId(): string | undefined {
    const rec = asRecord(this.details);
    return typeof rec?.sessionId === 'string' ? rec.sessionId : undefined;
  }

  get holder(): KapLockHolder | undefined {
    const h = asRecord(asRecord(this.details)?.holder);
    if (!h) return undefined;
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    return {
      ...(num(h.version) !== undefined ? { version: num(h.version) } : {}),
      ...(typeof h.token === 'string' ? { token: h.token } : {}),
      ...(num(h.pid) !== undefined ? { pid: num(h.pid) } : {}),
      ...(typeof h.hostname === 'string' ? { hostname: h.hostname } : {}),
      ...(num(h.startedAt) !== undefined ? { startedAt: num(h.startedAt) } : {}),
      ...(typeof h.clientIdentity === 'string' ? { clientIdentity: h.clientIdentity } : {}),
      ...(typeof h.clientDisplayName === 'string' ? { clientDisplayName: h.clientDisplayName } : {}),
    };
  }

  /** 人类可读的持有者标签（上游展示名 / pid / hostname / startedAt）；
   *  永远不包含 token。 */
  holderLabel(): string | undefined {
    const h = this.holder;
    if (!h) return undefined;
    const parts: string[] = [];
    if (h.clientDisplayName) parts.push(h.clientDisplayName);
    if (h.pid !== undefined) parts.push(`pid ${h.pid}`);
    if (h.hostname) parts.push(`@ ${h.hostname}`);
    if (!h.clientDisplayName && h.clientIdentity) parts.push(`(${h.clientIdentity})`);
    if (h.startedAt !== undefined) {
      const at = new Date(h.startedAt);
      if (!Number.isNaN(at.getTime())) parts.push(`since ${at.toISOString()}`);
    }
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
}

export function isKapApiError(e: unknown): e is KapApiError {
  return e instanceof KapApiError;
}

/** 信封 → KapApiError；`details` 仅 40931/40932 透出（PUBLIC_DETAIL_CODES）。 */
export function kapErrorFromEnvelope(
  env: { code?: number; msg?: string; request_id?: string; details?: unknown },
  method: string,
  path: string,
  httpStatus: number,
): KapApiError {
  const code = Number(env.code ?? httpStatus);
  const details =
    code === KAP_SESSION_OCCUPIED || code === KAP_SESSION_STALE ? env.details : undefined;
  return new KapApiError(code, env.msg ?? 'error', method, path, httpStatus, env.request_id, details);
}

/** KAP 主 agent 的固定 id（agent-core-v2 MAIN_AGENT_ID）。适配器的 mainAgentId
 *  是**动态习得**的（首个 turn.started 时记下），但 skill 回合恰恰可能整帧丢掉
 *  turn.started（见 turn.ended 注释）—— 需要一条不依赖习得的判据来识别主 agent
 *  回合内活动，故这里直接锚引擎侧常量。 */
const KAP_MAIN_AGENT_ID = 'main';

/** 主 agent 的回合内活动帧（携带引擎 turnId）—— skill 回合没有 prompt id 可对齐，
 *  只能靠「这个 turnId 确实活动过」来证明回合开跑（见 turn.ended 的失配兜底）。 */
const TURN_ACTIVITY_TYPES = new Set([
  'turn.step.started',
  'turn.step.completed',
  'tool.call.started',
  'tool.result',
  'tool.progress',
  'assistant.delta',
  'thinking.delta',
]);

/** 子代理**生命周期**事件（必须走 `onSubagentLifecycle`，不得被子代理流路由吞掉）。
 *  见 `onEvent` 里的派发顺序注释：终态帧携 `agentId`（= 视图键），先经流分支会静默丢。 */
const SUBAGENT_LIFECYCLE_TYPES = new Set([
  'subagent.spawned',
  'subagent.started',
  'subagent.suspended',
  'subagent.completed',
  'subagent.failed',
  // 引擎的**第三个终态**（events-zod 的 subagentCancelledEventSchema）：漏收会让
  // 被取消的子代理卡永远停在 in_progress（实测已落 compatAudit unknown-event）。
  'subagent.cancelled',
]);

/** 已知且刻意不渲染的 KAP 事件 — 不进兼容审计（不是协议漂移）。 */
const KNOWN_IGNORED_EVENTS = new Set([
  'prompt.submitted',
  'prompt.steered',
  'turn.step.started',
  'turn.step.retrying',
  'turn.step.interrupted',
  'tool.call.delta',
  'tool.list.updated',
  'shell.started',
  'shell.output',
  'shell.completed',
  'session.meta.updated',
  'event.session.created',
  'event.session.status_changed',
  'event.workspace.created',
  'event.workspace.updated',
  'event.workspace.deleted',
  'mcp.server.status',
  'skill.activated',
  'plugin_command.activated',
  'hook.result',
  'cron.fired',
  // task.*/background.task.* 是同一后台任务生命周期的 v2 原生/v1 别名两种拼写
  //（kap-server 对 v1 消费者同时广播）——账本只计 background.task.*（见
  // onBackgroundTask），v2 原生拼写留在这里忽略，防双计。
  'task.started',
  'task.terminated',
  'warning',
  // 实测漂移集（2026-10-11→10-16 本机 compat-audit.jsonl 统计，共 91 条 unknown-event）：
  // 这些名字**不在** kap-server 的 `events-zod` 类型联合里，但 v1 broadcaster 会把
  // 核心域事件原样透传（`TRANSCRIPT_PROJECTED_EVENT_TYPES` 及其上游的 core 事件面），
  // 故它们会真实到达 —— 处理集必须以**实测 wire** 收敛，不能只按类型联合推导。
  // 逐条：均为「本程序无需渲染」的信息面（正文/进度/回执走各自既有通道）。
  'context.spliced', // 上下文拼接点（工具卡与正文流已各自就位，无需额外渲染）
  'prompt.started', // 提示开跑（回合起跑由 turn.started 表达）
  'prompt.queued', // 引擎侧排队（本程序队列是唯一权威，见契约 283/284）
  'turn.steer', // steer 回声（注入结果由回合继续表达）
  'task.notified', // 后台任务通知（账本只计 background.task.*，见上「防双计」）
  'agent.created', // agent 生命周期（子代理卡由 subagent.* 开/收）
  'agent.disposed', // 同族（上游会发：sessionEventBroadcaster enqueueDurable；本机实测集未观测到，归并处理）
  'permission.approval.requested', // 仅驱动引擎内部 phase 重算，无客户端载荷
  'permission.approval.resolved',
  // 交互**结算**侧：审批/提问的推送侧已处理（见 onEvent 的 event.approval.requested /
  // event.question.requested），结算侧暂不接 —— 跨宿主（用户在 kimi web 里作答）
  // 的卡片消解仍未接线，属既有缺口，非本次引入。
  'event.approval.resolved',
  'event.question.answered',
  // 计划修订快照只有 key/sha/bytes，正文由 plan_review 审批卡承载。
  'plan.revision',
]);

/** 单条工具入参 / 工具结果的截断上限（展开区可读即可，全量进消息会撑爆落盘）。 */

/** 待接续结果的兜底保鲜期（作为 pendingTtlMs 交给共享账本，见 `../backgroundLedger`）：
 *  后台任务 terminated 后引擎应自起接续回合认领；超时无人认领（结果注入丢失/
 *  引擎本就不会自起）则清零并广播 timeout —— 防 pending 泄漏让会话永远等不到 drain。 */
const BG_PENDING_TIMEOUT_MS = 30_000;

/** 引擎「等后台任务」工具调用的 description 形态（线上真实文案）。唯一判定源：
 *  等待卡标题改名（task id → 可读名）与 bgWait 标记共用，避免两处口径漂移。 */
const BG_WAIT_TITLE_RE = /[Ww]aiting up to [\d.]+\s*s for task (\S+)/;

interface SubagentView {
  toolCallId: string;
  title: string;
  /** 子代理自报模型（spawned 帧的 `model`）—— 子代理用量按模型分账用。 */
  model?: string;
  /** 已因「事件流确证丢失」收过 canceled 帧（`cancelOpenSubagentCards` 的幂等位）。 */
  cancelled?: boolean;
  /** 已并入回合统计的逐步 usage 条数 — >0 时终态 cumulative usage 不重复并入（防双计）。 */
  usageSteps?: number;
  /** 子代理自己的过程流（展开后按主对话同款管线渲染）：条目、seq 身份、
   *  环形窗口、尾沿节流、进度行、结构事件先冲刷 —— 全部收敛在共享件
   *  `../subagentStream`（同一套组装在 claude / codex / opencode 各写了一遍）。 */
  stream: SubagentStream;
}

/** 一次 question 下发的全量子问题 + 已收集答案（按子问题 id 记账）。 */
interface QuestionFlow {
  qid: string;
  items: Json[];
  answers: Json;
}

export interface KimiKapAdapterOptions {
  host: KapServerHost;
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 计划模式独立开关（与 permissionMode 正交；SessionManager 由 SessionMeta.planMode 注入）。 */
  planMode?: boolean;
  resumeSessionId?: string;
  quietResumeFallback?: boolean;
  /** 无人值守（赛马角色会话）：自动批准权限/计划请求，防无人应答死锁
   * （对齐 ClaudeAdapter unattended；只读约束由 READONLY_GUARD 提示词承载）。 */
  unattended?: boolean;
  /** 回合活性看门狗（分钟）：连续无 WS 事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
}


interface ActivePrompt {
  promptId: string;
  localTurn: number;
  /** 引擎侧回合 id（首个 turn.started 时补记）— skill 激活回合无
   *  prompt id，靠它在 turn.ended 时解挂等待。 */
  engineTurnId?: number;
  /** 引擎侧 prompt id（turn.started 帧携带）—— skill 激活的 REST 回包**不回传**
   *  prompt_id，靠它在 prompt.completed/aborted 上多一条对齐通道。 */
  enginePromptId?: string;
  /** 占槽瞬间的「上一个已知引擎回合 id」地板（引擎 turnId 单调递增）。失配兜底
   *  只认**高于**这个地板的锚点 —— 防上一回合的迟到帧把本回合边界认领走
   *  （时序上不该发生，但不依赖时序假设更稳）。 */
  turnFloor?: number;
  /** 提交回执已返回（prompt POST / skill :activate 已回）。skill 的会话状态兜底
   *  必须等它为真才能查：回执返回前回合尚未开跑（引擎 activate 等 turn.ready 才
   *  reply），此刻 `main_turn_active === false` 是「还没开始」而非「已结束」，
   *  据此解挂会把刚起的回合误判成收尾。 */
  submitDone?: boolean;
  resolve: (reason: string) => void;
}

export class KimiKapAdapter implements EngineAdapter {
  /** KAP 协议层：非图片附件统一走 POST /files 上传 + {type:'file'} 原生
   *  附件块，PDF/Word/Excel 由服务端/模型决定如何消费，客户端不再重复抽文本。 */
  readonly nativeDocumentExtensions: ReadonlySet<string> = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx']);
  private server: KapServerInfo | undefined;
  private ws: WebSocket | undefined;
  private sessionId = '';
  private turnId = 0;
  private disposed = false;
  private mode: PermissionMode;
  private plan: boolean;
  /** desired* 是客户端目标，mode/plan 是引擎回声。权限强制档与尚未生效的
   *  plan 需重断言；planActiveAck 后的 false 是评审通过/他端退出等权威事实。 */
  private desiredMode: PermissionMode;
  private desiredPlan: boolean;
  private planActiveAck = false;
  private lastReassertAt = 0;
  /** reassertMode 失败的 system.notice 节流（60s）—— 防每个 status 回声都刷一条。 */
  private lastModeNoticeAt = 0;

  private active: ActivePrompt | undefined;
  /** 活性看门狗：回合内连续 N 分钟零会话 WS 事件判僵死（abort 唤回→重启共享 server）。 */
  private readonly turnWatchdog: TurnWatchdog;
  /** 停止点落在 prompt id 未返回的空窗：记账，id 一到立即补发 prompt 级 abort。 */
  private cancelRequested = false;
  /** 最近一次观测到的主 agent 引擎回合 id（回合内活动帧携带）。skill 回合
   *  没有 prompt id 可对齐，turn.started 又可能整帧丢失 —— 这个「确实活动过」
   *  的锚点是 turn.ended 失配兜底的唯一证据（见该处注释）。 */
  private lastMainEngineTurnId: number | undefined;
  /** 最近一次 goal.updated 的状态 — bgTurn 收尾判「引擎是否还会自起下一轮」用。 */
  private lastGoalStatus: string | undefined;
  /** active goal 快照轮询定时器（见 GOAL_POLL_INTERVAL_MS 注释）。 */
  private goalPollTimer: NodeJS.Timeout | undefined;
  /** 引擎自发回合（goal continuation / 压缩 / cron）— 不经 prompt() 发起，
   *  也要补全 turn 生命周期，否则 UI 状态装死（同 CodexAdapter 的教训）。 */
  private bgTurn: { engineTurnId: number; localTurn: number } | undefined;
  /** 手动 compact 的合成回合（compaction.* 事件无 turn 边界）。 */
  private compactTurn: number | undefined;
  /** 压缩卡的合成 id —— **每次压缩唯一**（见 toolCard.syntheticCardId），按回合键控：
   *  起跑/完成/取消帧共享同一 id 配对，换回合自动重新取号。
   *  为什么不能用常量 `kap-compact-turn`：消息折叠只按 toolCallId 认卡（跨回合配对是
   *  刻意契约）—— 同一会话第二次压缩会把新数据并进第一张旧卡，正文里看不到新卡
   *  （2026-10-02 claude 撞号事故同型）。
   *  **按回合键控而非依赖收尾复位**：blocked/cancelled 等分支不保证走复位。 */
  private compactCardId: { turnId: number; id: string } | undefined;
  /** 引擎后台任务挂起账本（background.task.* 精确链路）：存活任务数 / 已完成但
   *  结果接续回合尚未开始的任务数 —— 计数算术、广播快照与兜底保鲜期定时器的
   *  唯一实现见 `../backgroundLedger`；事件契约与「消停」延迟语义见 types.ts 的
   *  background.status / turn.ended.backgroundPending。 */
  private readonly bg = new BackgroundLedger(
    {
      emit: (s) => this.emit({ type: 'background.status', ...s }),
      log: (message, fields) => log.warn('engine.kimi', message, { sessionId: this.sessionId, ...fields }),
    },
    // KAP 有「已完成、但结果接续回合尚未开始」这个中间态，且 30s 无人认领兜底（见 BG_PENDING_TIMEOUT_MS）。
    { pendingChannel: true, pendingTtlMs: BG_PENDING_TIMEOUT_MS },
  );

  /** 回合用量账（三桶 → 总上行 / calls 逐 step / 上下文水位的唯一实现，见 `../turnUsage`）。 */
  private readonly turnUsage = new TurnUsageAccumulator();
  private lastCtx: { used: number; size: number } | undefined;
  private curModel = '';
  private modelCatalog: string[] = [];
  /** `/models` 的权威元数据（展示名/档位/窗口），与 `modelCatalog` 同帧下发。 */
  private catalogEntries: KimiCatalogModel[] = [];
  /** 会话可用 skill 名（斜杠命令拦截用；/name 命中则走 :activate）。 */
  private skillNames = new Set<string>();
  private mainAgentId: string | undefined;
  /** 塔成员 Map 由 `towerBackground` 统一维护：spawned / task.started 登记，
   *  终态减记；alive/pending 仍由 BackgroundLedger 独占。绝不按本地化卡标题计数。 */
  private readonly towerMembers = new Map<string, boolean>();
  private readonly towerBackground = new TowerBackground({
    bg: this.bg,
    members: this.towerMembers,
    emitMembers: (running, total) => this.emit({ type: 'tower.members', running, total }),
    cancel: (agentId) => this.onSubagentLifecycle('subagent.cancelled', { subagentId: agentId }),
  });
  /** 在途塔工具的原始工具名（toolCallId → name）。见 `tool.result` 分支的用法：
   *  结果帧不带 name，但塔看板的失效信号**必须**挂在结果帧上（否则恒滞后一步）。 */
  private readonly towerToolNames = new Map<string, string>();
  private curSwarm = false;
  /** 塔模式回声（agent.status.updated.towerMode / status 水合）。
   *  塔是**工作区级单例**（`.tower/comms/state.json` 的 sessionId 持有归属），
   *  引擎会在别的会话开塔时把本会话的塔顶掉（foreign-reconcile）—— 故回声必须
   *  无条件跟随，UI 才不会卡在假开启态。 */
  private curTower = false;
  /** 活子代理（agentId → 卡视图）— swarm/task 并行进度可视化。 */
  private readonly subagents = new Map<string, SubagentView>();

  /** WS 游标（durable 事件推进；重连时带上续订）。 */
  private lastSeq = 0;
  private epoch: string | undefined;
  private wsBackoff = WS_RECONNECT_MIN_MS;
  /** Cold-session subscribe recovery attempts (bounded, reset on accept). */
  private subscribeRetries = 0;
  /** 引擎在别的客户端归档/删除了本会话：终态守卫，防迟到的 idle 事件把
   *  UI 从「已关闭」拉回「空闲」。 */
  private terminatedByEngine = false;
  /** 全局事件的按类型尾部去抖（多适配器会同时收到同一帧）。 */
  private readonly globalRefreshTimers = new Map<string, NodeJS.Timeout>();
  private readonly globalRefreshPayloads = new Map<string, Json>();

  private readonly pendingApprovals = new Set<string>();
  /** plan_review 的本地 optionId → 引擎原始 label（selected_label 回传用）。 */
  private readonly planOptionLabels = new Map<string, Map<string, string>>();
  /** 待答问题流：一个 question_id 可携 1-4 个子问题，逐问出卡收集，
   *  答案最后一次性合并 POST（KAP 协议要求整体提交）。 */
  private readonly questionFlows = new Map<string, QuestionFlow>();
  /** 子问题卡 requestId（`${qid}#${idx}`）→ 所属流 + 序号。 */
  private readonly questionSteps = new Map<string, { flow: QuestionFlow; idx: number }>();
  /** 已投射为计划面板的 TodoList 工具调用 id — 其 tool.result 不再出卡。 */
  private readonly planToolCalls = new Set<string>();
  /** 主 agent 在途的 Agent/AgentSwarm 工具调用 id —— 子代理卡归并判定用。
   *  前台、非 swarm 成员的 spawned 携 parentToolCallId 直指发起它的工具调用
   *  （kimi-code 协议 SubagentSpawnedEvent.parentToolCallId，时序上
   *  tool.call.started → spawned → completed → tool.result），其进度/终态
   *  直接挂进那张工具卡，不再另开 subagent:<id> 重复卡。tool.result 到达即注销。 */
  private readonly agentToolCalls = new Set<string>();
  /** 后台派发的 Agent 工具调用 id（spawned 携 runInBackground:true 时登记）——
   *  其 tool.result 文本是「派发回执」（task_id/status: running/next_step…）
   *  而非执行结果，tool.result 分支改发 receipt 短文案卡。tool.result 到达即注销。 */
  private readonly bgReceiptToolCalls = new Set<string>();
  /** NotifyUser 进度更新工具调用 id —— tool.result 是引擎固定回执样板
   *  （'Update shown to the user.' 等），不是内容：收卡时带状态不带 content，
   *  保住开卡帧写入的 message 正文（浅合并下 text 会被样板串替换）。 */
  private readonly notifyToolCalls = new Set<string>();
  /** 后台任务 id → 可读名（回执 description 段，缺省回退发起卡标题/命令行）：
   *  后台 bash/agent 派发回执的 task_id 在此配对登记，「Waiting up to Ns for
   *  task <id>」等待卡据此把裸 id 换成可读名。 */
  private readonly bgTaskNames = new Map<string, string>();
  /** 在途工具调用 id → 开卡标题（tool.result 收获 task_id 配对名用，到达即注销）。 */
  private readonly pendingToolTitles = new Map<string, string>();

  constructor(
    private readonly opts: KimiKapAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.mode = opts.permissionMode ?? 'default';
    this.desiredMode = this.mode;
    this.plan = opts.planMode === true;
    this.desiredPlan = this.plan;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
  }

  // ------------------------------------------------------------ lifecycle

  async start(): Promise<{ engineSessionId: string }> {
    // 新建/恢复一代：清掉上一代引擎侧归档留下的终态闩锁（restoreSession 也会清）。
    this.terminatedByEngine = false;
    this.emit({ type: 'session.status', status: 'starting' });
    this.server = await this.opts.host.ensure();

    this.sessionId = await this.openSession();
    await this.connectWs();

    // 模型目录 + 会话状态 + skill 目录（best effort，不阻断启动）。
    await this.refreshCatalog().catch(() => undefined);
    await this.refreshStatus().catch(() => undefined);
    await this.refreshSkills().catch(() => undefined);
    // 显式绑定模型到 agent profile：交互式 prompt 缺 model 会回落引擎默认，
    // 但 goal 续跑等引擎自发回合不走 prompts 路由、不回落，profile 未绑模型
    // 会「Model not set」（实测：不选模型发 goal 不跑、暂停续跑报错，手点模型后才好）。
    // opts.modelId 优先（用户显式选择），否则绑 status 回报的当前/默认模型。
    const boundModel = this.opts.modelId || this.curModel;
    // 失败必须留痕（同下方 setMode/setPlanMode 模式）：resume 后期望模型靠这行
    // 断言兑现，静默落空会让引擎旧模型经 status 实报推回 UI，退化为零痕迹漂移。
    if (boundModel) {
      await this.setModel(boundModel).catch((err) => {
        const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
        log.warn('engine.kimi', 'startup setModel failed — session keeps engine-side model', { sessionId: this.sessionId, model: boundModel, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap startup setModel', detail);
        this.emit({
          type: 'system.notice',
          turnId: -1,
          text: L(`启动时应用模型失败：${detail}`, `Failed to apply model at startup: ${detail}`),
        });
        // 40931/40932 是会话锁占用，不是模型配置错误：走既有接管/重载事件，
        // 绝不把用户引向改 config.toml。
        if (isKapApiError(err) && (err.occupied || err.stale)) {
          this.emitApiError(err);
          return;
        }
        // 只有 KAP 40001 / 明确的 model.not_configured 才升级为模型配置错误卡。
        const modelConfigIssue =
          !isKapApiError(err) || err.code === 40001 || /model.*not[ _-]?configured|not[ _-]?configured.*model/i.test(detail);
        if (!modelConfigIssue) return;
        this.emit({
          type: 'error',
          source: 'engine',
          message: L(`Kimi Code 模型不可用：${detail}`, `Kimi Code model unavailable: ${detail}`),
          detail: {
            source: 'engine',
            cause: 'engine-config',
            impact: 'blocking',
            phase: 'turn',
            code: 'kimi.model.not-configured',
            evidence: {
              sourceId: 'kimi.config',
              locator: 'file',
              displayPath: '~/.kimi-code/config.toml',
              keyPath: 'default_model',
            },
          },
        });
      });
    }
    // Apply the client-desired mode (opts.permissionMode), not just the engine
    // status read by refreshStatus: old/resumed sessions may be manual, and this
    // is the only startup path that applies the default YOLO to a KAP session.
    const desiredMode = this.opts.permissionMode;
    if (desiredMode && desiredMode !== 'default') {
      // 失败必须留痕（此前静默 catch）：丢档零痕迹，只能直连 KAP 实测排查。
      await this.setMode(desiredMode).catch((err) => {
        const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
        log.warn('engine.kimi', 'startup setMode failed — session stays engine-side manual', { sessionId: this.sessionId, mode: desiredMode, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap startup setMode', detail);
        this.emit({
          type: 'system.notice',
          turnId: -1,
          text: L(`启动时应用权限模式失败：${detail}`, `Failed to apply permission mode at startup: ${detail}`),
        });
      });
    }
    // plan 轴同权限档：恢复客户端期望的 plan 开关（失败必须留痕）。
    if (this.plan) {
      await this.setPlanMode(true).catch((err) => {
        const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
        log.warn('engine.kimi', 'startup setPlanMode failed — session stays engine-side non-plan', { sessionId: this.sessionId, detail });
        compatAudit.record('kimi', 'rejected-method', 'kap startup setPlanMode', detail);
        this.emit({
          type: 'system.notice',
          turnId: -1,
          text: L(`启动时应用计划模式失败：${detail}`, `Failed to apply plan mode at startup: ${detail}`),
        });
      });
    }

    if (!this.terminatedByEngine) this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.sessionId };
  }

  /** Resume the persisted engine session when possible, else start fresh. */
  private async openSession(): Promise<string> {
    if (this.opts.resumeSessionId) {
      try {
        const sess = await this.api<Json>('GET', `/sessions/${this.opts.resumeSessionId}`);
        // GET /sessions/{id} only reads the session index (no hydration),
        // while WS subscribe accepts LIVE sessions only -- a cold session is
        // acked not_found and would silently receive no turn events (the
        // prompt promise then hangs forever). Hydrate via the prompts route
        // (resumeSessionById server-side) before connectWs. The ack handler
        // (recoverColdSubscription) is the second line of defense.
        await this.api('GET', `/sessions/${this.opts.resumeSessionId}/prompts`).catch(() => undefined);
        return String(sess.id ?? this.opts.resumeSessionId);
      } catch (err) {
        // start() 在途被上层 close/undo dispose（starting 窗口点回退）：失败
        // 属已废弃一代 — 不 emit 红错，直接抛错快速失败（omp/kimi ACP 同族）。
        if (this.disposed) throw err;
        // 空会话不弹红色报错 — 无上下文可丢，降级对用户无感。
        // （跨通道切换 ACP→KAP 的旧 id 也走这里：两侧引擎代际不同。）
        if (!this.opts.quietResumeFallback) {
          this.emit({
            type: 'error',
            source: 'engine',
            message: `${L('会话恢复失败，已新建会话继续（历史上下文不在引擎侧）', 'Session resume failed — started a new session (history context is not engine-side)')}: ${errorMessage(err)}`,
          });
        }
      }
    }
    const body: Json = { metadata: { cwd: this.opts.cwd } };
    const agentConfig: Json = {};
    if (this.opts.modelId) agentConfig.model = this.opts.modelId;
    if (this.mode !== 'default') agentConfig.permission_mode = mapModeToKap(this.mode);
    if (this.plan) agentConfig.plan_mode = true;
    if (Object.keys(agentConfig).length) body.agent_config = agentConfig;
    try {
      const sess = await this.api<Json>('POST', '/sessions', body);
      return String(sess.id ?? '');
    } catch (err) {
      // agent_config 可能因模型别名不合法被整体拒 — 裸建兜底。
      if (!body.agent_config) throw err;
      const sess = await this.api<Json>('POST', '/sessions', { metadata: { cwd: this.opts.cwd } });
      return String(sess.id ?? '');
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // 全局事件去抖定时器不随 adapter 存活 —— 销毁即清，防回调打到已销毁会话。
    for (const timer of this.globalRefreshTimers.values()) clearTimeout(timer);
    this.globalRefreshTimers.clear();
    this.globalRefreshPayloads.clear();
    // 停表但不动计数（销毁期不广播：重连握手会走 rollback 归零重建并广播）。
    this.bg.suspendPendingTtl();
    this.stopGoalPoll();
    for (const view of this.subagents.values()) view.stream.cancel();
    this.subagents.clear();
    this.agentToolCalls.clear();
    this.bgReceiptToolCalls.clear();
    this.bgTaskNames.clear();
    this.pendingToolTitles.clear();
    if (this.active) {
      // 尽力中止在途回合；共享 server 不归本 adapter 停。
      // ⚠ skill 槽的记账键是 'skill:<name>' 合成键，拼进 URL 只会吃 40402
      //（prompt not found）—— 有引擎真值（turn.started 带回）时用它，没有则退
      // 会话级 abort（幂等，40903 已结束静默）。
      const promptId = this.active.promptId.startsWith('skill:')
        ? this.active.enginePromptId
        : this.active.promptId;
      void this.api(
        'POST',
        promptId
          ? `/sessions/${this.sessionId}/prompts/${promptId}:abort`
          : `/sessions/${this.sessionId}:abort`,
        {},
      ).catch(() => undefined);
      this.active.resolve('cancelled');
      this.active = undefined;
    }
    this.turnWatchdog.disarm();
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  // ------------------------------------------------------------- actions

  /** 在途用量快照（error 收尾兜底 / 退出冲账 / 周期检查点）—— 与 `turn.ended` 的
   *  UsageInfo **同源构造**（同一份 `TurnUsageAccumulator`，不再是两处手写对齐）。
   *  KAP 的 error 路径 turn.ended 不带 usage，本快照是该引擎唯一的兜底数据源。
   *  纯只读；零累计返回 null。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext();
    return this.turnUsage.snapshot();
  }

  /** 上下文水位同步进回合账。`lastCtx` 在事件流里独立更新，故每个出口前同步一次
   *  （`contextUsed` 只存不参与算术，漏同步只影响这一栏的时效，不影响 token 账）。 */
  private syncUsageContext(): void {
    this.turnUsage.setContext({ used: this.lastCtx?.used, max: this.lastCtx?.size });
  }

  /** `turn.step.completed` 的 usage 进账 —— 主 agent 与子代理**同一套**三桶映射
   *  （此前是三份手写拷贝）。KAP 的输入三桶互斥：billed 总上行 = `inputOther +
   *  inputCacheRead + inputCacheCreation`，而 `cachedInputTokens` 子集只含
   *  cacheRead（cacheCreation 是写入不是命中）。 */
  private addStepUsage(u: Json | undefined, opts?: { calls?: number; model?: string }): void {
    if (!u) return;
    this.turnUsage.addRaw(
      {
        input: Number(u.inputOther ?? 0),
        cacheRead: Number(u.inputCacheRead ?? 0),
        cacheWrite: Number(u.inputCacheCreation ?? 0),
        output: Number(u.output ?? 0),
      },
      opts,
    );
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    // 斜杠命令拦截 — KAP 的 prompts 路由不解析斜杠（与 ACP 不同，CLI
    // 内置命令在 KAP 下是 REST 一等 API / skill 激活端点）：
    //   /compact → POST :compact（compaction 事件自己合成回合）；
    //   /<skill> → POST skills/{name}:activate（skill_activation 回合）；
    //   未命中 → 原文作普通 prompt 交给模型。
    const slash = /^\/([A-Za-z0-9_:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (slash && !attachments?.length) {
      const [, rawName = '', args] = slash;
      // kimi 引擎技能名小写不敏感（normalizeSkillName）— 拦截表同样小写化，
      // 否则手输大小写不同会错失拦截、原文发给模型。
      const name = rawName.toLowerCase();
      if (name === 'compact') {
        await this.compact();
        return;
      }
      // 兼容 ACP 习惯的 /skill:name 形式 — KAP 端点只收裸名，剥前缀激活。
      const bare = name.startsWith('skill:') ? name.slice('skill:'.length) : name;
      if (this.skillNames.has(bare)) {
        await this.runSkill(bare, args?.trim() || undefined);
        return;
      }
    }
    const localTurn = ++this.turnId;
    // 新回合重置空窗记账：上一回合 submit 失败/被 abort 后若残留 true，
    // 会让下一个正常回合的 prompt id 一到就被误 abort。
    this.cancelRequested = false;
    // ⚠ 刻意不清 lastMainEngineTurnId：失配兜底的地板在占槽时快照
    //（ActivePrompt.turnFloor），清锚会让地板恒为 undefined、把兜底退化成
    // 「锚点存在即成立」；地板比较才是时序无关的判据（见 turn.ended 注释）。
    this.turnUsage.reset();
    this.emit({ type: 'turn.started', turnId: localTurn });
    this.emit({ type: 'session.status', status: 'running' });
    const started = Date.now();
    // 先占 active 槽再提交 — WS 的 turn.started 可能跑赢 HTTP 响应，
    // 不先占位会被误认为引擎自发回合（bgTurn）导致双回合错乱。
    const done = new Promise<string>((resolve) => {
      this.active = { promptId: '', localTurn, resolve, turnFloor: this.lastMainEngineTurnId };
      this.turnWatchdog.arm();
    });
    // Watchdog: if WS events are lost entirely (a cold-subscription window
    // the ack recovery could not fix, durable-buffer overflow, ...), the
    // engine-side turn still finishes -- reconcile periodically so this
    // prompt can never hang the UI forever. 间隔对齐移动端「停止确认」15s 窗口：
    // 丢帧时用户不必等到下一次 60s 心跳才自愈（每次只是一条轻量 GET）。
    const watchdog = setInterval(() => void this.reconcileActivePrompt().catch(() => undefined), 15_000);
    watchdog.unref?.();
    try {
      const body: Json = { content: await this.buildContent(text, attachments) };
      if (effort) body.thinking = effort;
      const submitted = await this.apiRetry<Json>('POST', `/sessions/${this.sessionId}/prompts`, body);
      if (this.active?.localTurn === localTurn) {
        this.active.promptId = String(submitted.prompt_id ?? '');
        this.active.submitDone = true;
      }
      this.flushPendingCancel();

      const reason = await done;

      this.syncUsageContext();
      this.emit({
        type: 'turn.ended',
        turnId: localTurn,
        stopReason: mapStopReason(reason),
        usage: this.turnUsage.finish(),
        durationMs: Date.now() - started,
        backgroundPending: this.hasBackgroundPending(),
      });
    } catch (err) {
      this.emitApiError(err, localTurn);
      this.emit({ type: 'turn.ended', turnId: localTurn, stopReason: 'error', backgroundPending: this.hasBackgroundPending() });
    } finally {
      clearInterval(watchdog);
      this.turnWatchdog.disarm();
      this.active = undefined;
      // 回合收尾：清在途转录节流定时器（尾条不丢，见 cancelSubagentCoalescers）。
      this.cancelSubagentCoalescers();
      if (!this.disposed && !this.bgTurn && !this.terminatedByEngine) {
        this.emit({ type: 'session.status', status: 'idle' });
      }
    }
  }

  /** 看门狗火灾 = server 连续 min 分钟无本会话 WS 事件。:abort 是 fetch
   *（server 僵死时自身会挂）→ fire-and-forget；宽限未收尾重启共享 kap-server。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.active) return;
    log.warn('engine.kimi', 'turn watchdog fired — no WS activity', { idleMin: min, turnId: this.turnId, sessionId: this.sessionId });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`kimi 回合无响应（${min} 分钟无活动），已发送中断信号`, `kimi turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    void this.cancel().catch(() => undefined);
  }

  /** 重启共享 kap-server：host 懒重启 + 会话服务端持久化（丢不了）；本回合
   *  按取消收尾，WS 重连 + reconcile 后台自愈。外来实例（用户自起 kimi web）
   *  host.stop 只断引用不杀 —— 本回合同样按取消收尾。 */
  private onTurnWatchdogKill(): void {
    if (!this.active) return;
    log.warn('engine.kimi', 'abort failed to recover the turn — restarting shared kap-server', { sessionId: this.sessionId });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('kimi 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'kimi interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.opts.host.stop();
    // ⚠ 本引擎的看门狗强杀按**取消**收尾（`resolve('cancelled')` → `stopReason='cancelled'`），
    // 而重试链只在 `stopReason==='error'` 启动 → 上面那条 `transient` 标记在 KAP 上
    // **不产生自动重试**（既有设计，非缺陷）。故「12 个看门狗产出点已显式声明瞬时」
    // 对 KAP 实际是 10 点生效 + 2 点名义生效；改这个语义等于改「中止=取消」的既有
    // 约定（chatStore 据此抑制队列派发），需单独评估，不在本次范围。
    this.active.resolve('cancelled');
  }

  async cancel(): Promise<void> {
    // 先取消挂起的审批 — abort 只停回合，不撤销 pending approval 的话，
    // 引擎可能继续等审批、回合迟迟不收尾（实测「停止无效」的主要形态之一）。
    for (const requestId of [...this.pendingApprovals]) this.answerPermission(requestId);
    if (this.active) {
      // skill 激活回合无 prompt id — 用会话级 abort；40903 = 已结束（幂等）静默。
      if (this.active.promptId && !this.active.promptId.startsWith('skill:')) {
        await this.api('POST', `/sessions/${this.sessionId}/prompts/${this.active.promptId}:abort`, {}).catch(
          () => undefined,
        );
      } else {
        // prompt id 尚未返回（提交请求在途）：记账补发 + 先用会话级 abort 兜底。
        this.cancelRequested = true;
        await this.api('POST', `/sessions/${this.sessionId}:abort`, {}).catch(() => undefined);
      }
      return;
    }
    if (this.bgTurn || this.compactTurn !== undefined) {
      await this.api('POST', `/sessions/${this.sessionId}:abort`, {}).catch(() => undefined);
    }
  }

  /** prompt id 迟到时补发空窗期记账的中止；失败显性化（无调用方可接异常）。 */
  private flushPendingCancel(): void {
    if (!this.cancelRequested || !this.active?.promptId) return;
    this.cancelRequested = false;
    void this.cancel().catch((err) => {
      this.emit({ type: 'error', source: 'engine', message: `${L('中止失败：', 'Cancel failed: ')}${errorMessage(err)}` });
    });
  }

  async setModel(modelId: string): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: { model: modelId } });
    this.curModel = modelId;
    this.emitModels(modelId);
  }

  async setMode(mode: PermissionMode): Promise<void> {
    // 权限轴：只写 permission_mode，不碰 plan_mode（两轴正交，进/出 plan
    // 走 setPlanMode）。写路径是 profile 的 agent_config（按 key merge）。
    // 先记客户端权威档：POST 飞行期间的引擎回声不再把档位弹回手动。
    this.desiredMode = mode;
    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { permission_mode: mapModeToKap(mode) },
    });
    this.mode = mode;
    this.emit({ type: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 切到自动档：把在途挂起审批一次性放行（引擎侧 permission_mode 生效前的
    // 兜底，与 dsh / opencode 同款）—— 否则已出卡的审批会一直等用户，
    // yolo 形同虚设。answerPermission 统一出口：回 KAP approvals + 本地
    // resolved（收卡）；plan_review 走推荐项 label 回填 selected_label。
    if (mode === 'auto' || mode === 'yolo') {
      for (const id of [...this.pendingApprovals]) {
        this.answerPermission(id, recommendedPlanOptionId(this.planOptionLabels.get(id)) ?? 'approve');
      }
    }
  }

  async setPlanMode(active: boolean): Promise<void> {
    // plan 轴：KAP 独立开关 plan_mode，与 permission_mode 正交 —— 只写
    // plan_mode，不动权限档（进/出 plan 不得改变权限档）。
    this.desiredPlan = active;
    this.planActiveAck = false;
    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { plan_mode: active },
    });
    this.plan = active;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  /** 引擎回声同步权限/plan；plan 仅在开启未确认时重断言，
   *  planActiveAck 只认引擎 true 回声，其后的退出是权威事实。 */
  private syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean {
    let changed = false;
    if (reported.plan !== undefined) {
      if (reported.plan) this.planActiveAck = true;
      if (this.desiredPlan && !reported.plan && !this.planActiveAck) {
        if (!this.plan) {
          this.plan = true;
          changed = true;
        }
        this.reassertMode();
      } else if (reported.plan !== this.plan) {
        this.plan = reported.plan;
        if (!reported.plan) {
          this.desiredPlan = false;
          this.planActiveAck = false;
        }
        changed = true;
      }
    }
    if (reported.perm !== undefined) {
      if (this.desiredMode !== 'default' && reported.perm !== this.desiredMode) {
        if (this.mode !== this.desiredMode) {
          this.mode = this.desiredMode;
          changed = true;
        }
        this.reassertMode();
      } else if (reported.perm !== this.mode) {
        this.mode = reported.perm;
        changed = true;
      }
    }
    if (changed) {
      this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    }
    return changed;
  }

  /** 把客户端强制档重写回引擎（节流 5s：回声不合时每个 status 事件都路过）。
   *  权限 + plan 两轴一次 POST —— agent_config 按 key merge，互不覆盖。 */
  private reassertMode(): void {
    if (!this.sessionId) return;
    const now = Date.now();
    if (now - this.lastReassertAt < 5_000) return;
    this.lastReassertAt = now;
    const mode = this.desiredMode;
    const plan = this.desiredPlan;
    void this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { permission_mode: mapModeToKap(mode), plan_mode: plan },
    }).catch((err) => {
      const detail = isKapApiError(err) ? `${err.msg} (code ${err.code})` : errorMessage(err);
      log.warn('engine.kimi', 're-assert permission/plan mode failed', { sessionId: this.sessionId, mode, plan, detail });
      compatAudit.record('kimi', 'rejected-method', 'kap profile re-assert mode', detail);
      const now = Date.now();
      if (now - this.lastModeNoticeAt >= 60_000) {
        this.lastModeNoticeAt = now;
        this.emit({
          type: 'system.notice',
          turnId: -1,
          text: L(`重新应用权限/计划模式失败：${detail}`, `Failed to re-apply permission/plan mode: ${detail}`),
        });
      }
    });
  }

  /** Native swarm：profile agent_config.swarm_mode（v2 IAgentSwarmService
   *  enter('manual')/exit）。引擎自发退出（auto-exit）经 agent.status.updated
   *  的 swarmMode 回声同步，UI 不会卡在假开启态。 */
  async setSwarm(active: boolean): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}/profile`, {
      agent_config: { swarm_mode: active },
    });
    this.curSwarm = active;
    this.emit({ type: 'swarm.update', active });
  }

  /** Native tower：profile agent_config.tower_mode（v2 IAgentTowerService
   *  enter(base)/exit）。塔是**工作区级单例** —— 一个 repo 一个塔，归属记在
   *  `.tower/comms/state.json` 的 sessionId。
   *
   *  ⚠ **错误必须原样上抛**（不 catch）：enter() 有四种静默失败，KAP 会翻成
   *  `SESSION_TOWER_MODE_INVALID` 并把 `towerEnterFailureMessage` 拼进消息 ——
   *  「实验开关未开」「特性未装配需重启」「另一忙着的会话持有此塔」都要如实到 UI，
   *  由 store 回滚开关并展示原因（吞错 = 界面显示已开、引擎其实没开）。
   *
   *  base 只在开启时下发：关塔携带基准分支没有语义（引擎会忽略，但别发无意义的字段）。 */
  async setTower(active: boolean, base?: string): Promise<void> {
    const agentConfig: Json = { tower_mode: active };
    if (active && base && base.trim()) agentConfig.tower_base = base.trim();
    await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: agentConfig });
    this.curTower = active;
    this.emit({ type: 'tower.update', active });
    // 关塔只清成员展示计数；后台 alive/pending 仍由任务终态或代际 reset 结算。
    if (!active) this.towerBackground.clearMembers();
  }

  /** 补拉通道（SessionManager.towerRunningFor → 手机 runtime 投影）：
   *  手机冷启动/重连后事件已过去，必须能主动问一次当前在跑数。 */
  towerRunningCount(): number {
    return this.towerBackground.counts().running;
  }

  /** Native mid-turn steer：排队 prompt + prompts:steer 并入活跃回合。 */
  async steer(text: string, attachments?: string[]): Promise<boolean> {
    if (!this.active && !this.bgTurn) return false;
    const submitted = await this.api<Json>('POST', `/sessions/${this.sessionId}/prompts`, {
      // 与 prompt 共用附件装配：图片 base64 内联、文件上传拿 file_id，
      // 失败退化路径附注——steer 注入不丢附件。
      content: await this.buildContent(text, attachments),
    });
    const promptId = String(submitted.prompt_id ?? '');
    // promptId 缺失属于异常响应：prompt 已入队、会自成一回合，消息不丢，
    // 不能再拼 [''] 调 steer（服务端必 400）。
    if (String(submitted.status ?? '') === 'queued') {
      // 回合刚结束的竞态：steer 失败时排队项会自成一回合 — 消息未丢，仍算送达。
      if (promptId) {
        await this.api('POST', `/sessions/${this.sessionId}/prompts:steer`, { prompt_ids: [promptId] }).catch((err) => {
          const detail = errorMessage(err);
          log.warn('engine.kimi', 'kap prompts:steer failed', { sessionId: this.sessionId, promptId, detail });
          compatAudit.record('kimi', 'rejected-method', 'kap prompts:steer', detail);
        });
      }
    }
    return true;
  }

  /** Native fork：POST /sessions/{id}:fork → 新会话 id（引擎侧真分支）。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    try {
      const sess = await this.apiRetry<Json>('POST', `/sessions/${this.sessionId}:fork`, {});
      const id = String(sess.id ?? '');
      return id ? { engineSessionId: id } : null;
    } catch (err) {
      // 占用/过期是**用户可见**失败：返回 null 会静默降级成历史重放 fork
      //（SessionManager.fork 的既有回落），用户以为分叉成功但引擎侧没有分支。
      if (isKapApiError(err) && (err.occupied || err.stale)) {
        this.emitApiError(err);
        throw err;
      }
      compatAudit.record('kimi', 'rejected-method', 'kap sessions:fork', errorMessage(err));
      return null;
    }
  }

  /** Native compact：一等 API + compaction.* 事件（合成回合驱动 UI）。 */
  async compact(): Promise<void> {
    try {
      await this.apiRetry('POST', `/sessions/${this.sessionId}:compact`, {});
    } catch (err) {
      if (isKapApiError(err) && (err.occupied || err.stale)) this.emitApiError(err);
      throw err;
    }
  }

  /** 接管会话锁（POST :takeover）。**仅在用户确认持有者进程已退出后调用**：
   *  服务端不做 liveness 检查，直接 unlink 锁；对端还活着会让两边历史交错。
   *  本适配器有在途回合时拒绝（本地状态无法安全让位）。 */
  async takeoverSession(): Promise<void> {
    if (this.active || this.bgTurn || this.compactTurn !== undefined) {
      throw new Error(L('当前会话正在执行回合，不能接管', 'Cannot take over while a turn is running'));
    }
    await this.api('POST', `/sessions/${this.sessionId}:takeover`, {});
    this.terminatedByEngine = false;
    void this.refreshStatus().catch(() => undefined);
  }

  /** 重载会话（POST :reload）：重新读取配置/插件/工作区并 close+resume。
   *  40901（有 agent loop 或压缩在跑）原样上抛给调用方排队；不自动重试。 */
  async reloadSession(): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}:reload`, {});
    this.terminatedByEngine = false;
    // 先强制刷目录再刷 status：refreshStatus 的 models.update 会带 catalogEntries，
    // 反过来会让选择器短暂回退到旧档位（同全局 config.changed 的顺序）。
    await this.refreshCatalog(true).catch(() => undefined);
    await Promise.all(
      [this.refreshStatus(), this.refreshSkills()].map((p) => p.catch(() => undefined)),
    );
  }

  /** 恢复被引擎侧归档的会话（POST :restore）：本地取消归档时调用。
   *  与 reload 同形，但先让引擎侧会话重新可见；删除不可恢复。 */
  async restoreSession(): Promise<void> {
    await this.api('POST', `/sessions/${this.sessionId}:restore`, {});
    this.terminatedByEngine = false;
    await this.refreshCatalog(true).catch(() => undefined);
    await Promise.all(
      [this.refreshStatus(), this.refreshSkills()].map((p) => p.catch(() => undefined)),
    );
  }

  /** /skill 斜杠命令 → 原生 skill 激活（POST :activate）。回合以
   *  skill_activation origin 自发开启、无 prompt id — 占 active 槽以
   *  engineTurnId 对齐等待，保持与普通 prompt 一致的忙碌/排队语义。 */
  private async runSkill(name: string, args?: string): Promise<void> {
    const localTurn = ++this.turnId;
    // 同 prompt()：刻意不清 lastMainEngineTurnId（占槽时快照为地板）。
    this.turnUsage.reset();
    this.emit({ type: 'turn.started', turnId: localTurn });
    this.emit({ type: 'session.status', status: 'running' });
    const started = Date.now();
    // 先占槽后提交（同 prompt）：turn.started 可能跑赢 :activate 响应。
    const done = new Promise<string>((resolve) => {
      this.active = { promptId: `skill:${name}`, localTurn, resolve, turnFloor: this.lastMainEngineTurnId };
    });
    // 同 prompt()：WS 事件整段丢失（冷订阅窗口等）时回合仍会结束，周期性对账
    // 保证 skill 回合不会把 UI 永久钉在「执行中」（引擎侧无对应 prompt 即解挂）。
    // 间隔同 prompt() 的 15s（对齐移动端停止确认窗口）。
    const watchdog = setInterval(() => void this.reconcileActivePrompt().catch(() => undefined), 15_000);
    watchdog.unref?.();
    try {
      await this.api(
        'POST',
        `/sessions/${this.sessionId}/skills/${encodeURIComponent(name)}:activate`,
        args ? { args } : {},
      );
      // 回执已回 = 引擎侧回合已开跑（服务端 await turn.ready 后才 reply）；此后
      // 会话状态查询才有判据意义（见 ActivePrompt.submitDone）。
      if (this.active?.localTurn === localTurn) this.active.submitDone = true;
      const reason = await done;
      this.syncUsageContext();
      this.emit({
        type: 'turn.ended',
        turnId: localTurn,
        stopReason: mapStopReason(reason),
        usage: this.turnUsage.finish(),
        durationMs: Date.now() - started,
        backgroundPending: this.hasBackgroundPending(),
      });
    } catch (err) {
      // 刻意不重试 :activate：recordActivation 在 loop.submit 前已派发/持久化
      // SkillActivated，重试会留下重复激活标记与遥测。占用错误只做显性化。
      this.emitApiError(err, localTurn);
      this.emit({ type: 'turn.ended', turnId: localTurn, stopReason: 'error', backgroundPending: this.hasBackgroundPending() });
    } finally {
      clearInterval(watchdog);
      this.active = undefined;
      // 回合收尾：清在途转录节流定时器（尾条不丢，见 cancelSubagentCoalescers）。
      this.cancelSubagentCoalescers();
      if (!this.disposed && !this.bgTurn && !this.terminatedByEngine) {
        this.emit({ type: 'session.status', status: 'idle' });
      }
    }
  }

  // ----------------------------------------------------------------- goal
  // Fully native: agent-core-v2 goal service（CreateGoal/UpdateGoal 工具 +
  // goal driver 自动续跑），写路径 = profile agent_config 的 goal_objective /
  // goal_control，状态经 goal.updated 事件 + GET /sessions/{id}/goal 推拉。

  async setGoal(objective: string): Promise<void> {
    // 同一次 profile 更新里带上 model — applyAgentConfig 先 setModel 再
    // createGoal，保证 goal driver 启动初始续跑回合时 profile 已绑模型
    // （否则引擎自发回合「Model not set」，goal 建了却不跑）。
    const busy = !!(this.active || this.bgTurn || this.compactTurn);
    // 已有 goal 时 profile 面无 replace（40913 GOAL_ALREADY_EXISTS，实测）
    // —— 先 cancel 再建（对齐 codex clear+set）。但 busy 时 cancel 会连坐
    // 取消在跑回合（kimi cancelGoal 停 live turn），编辑先拦下。
    const existing = await this.api<Json | null>('GET', `/sessions/${this.sessionId}/goal`).catch(() => null);
    const existingObjective = existing ? String(existing.objective ?? '') : '';
    if (existing) {
      if (busy) {
        throw new Error(L('已有进行中的 Goal，请先停止当前回合再改目标', 'A goal is already running — stop the current turn before changing it'));
      }
      await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: { goal_control: 'cancel' } });
    }
    const cfg: Json = { goal_objective: objective };
    if (this.curModel) cfg.model = this.curModel;
    try {
      await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: cfg });
    } catch (err) {
      // create 失败但旧 goal 已被 cancel —— 尽力恢复原目标（计数归零也好过
      // 「UI 回滚显示旧 goal、引擎实际已没有」的脱钩），恢复不成只能认。
      if (existingObjective) {
        await this.api('POST', `/sessions/${this.sessionId}/profile`, {
          agent_config: { goal_objective: existingObjective },
        }).catch(() => undefined);
      }
      throw err;
    }
    // WS 也会推 goal.updated — 这里主动拉一次保证 GoalBar 无空窗。拉取失败
    // （undefined）不发事件：emitGoal(null) 会把乐观 GoalBar 清成「无 goal」
    // 与引擎脱钩，WS 推送随后会补上正确快照。
    const snap = await this.api<Json | null>('GET', `/sessions/${this.sessionId}/goal`).catch(() => undefined);
    if (snap !== undefined) this.emitGoal(snap);
    // kimi 的 createGoal 自身不起回合（实测：设完会话一直 idle）——官方
    // kimi-web 建 goal 后把 objective 当普通 prompt 发出做 starter turn
    // （handleTurnLaunched 认领为 goal 驱动回合，之后 driver 自动续跑）。
    // busy 时不发：在跑回合已被认领，结束自会续跑。
    if (!busy) await this.prompt(objective);
  }

  async controlGoal(action: GoalControlAction): Promise<void> {
    const control = action === 'clear' ? 'cancel' : action;
    const cfg: Json = { goal_control: control };
    // resume 会重启续跑回合 — 一并确保 model 绑定（同 setGoal 的理由）。
    if (action === 'resume' && this.curModel) cfg.model = this.curModel;
    try {
      // 一律只发一次：pause/clear 是纯 profile 写入；resume 虽然会起续跑回合，
      // 但服务端的 40931 是在 goal.resumeGoal() 应用完 active/paused 生命周期并
      // 发出 GoalUpdate/GoalUpdated 之后才抛的（runGate.begin），重试会重放这些
      // 生命周期事件，甚至留下 active goal 而没有续跑回合。40931/40932 原样上抛
      // 给调用方，由 emitApiError 透出，由用户决定接管/重载。
      await this.api('POST', `/sessions/${this.sessionId}/profile`, { agent_config: cfg });
    } catch (err) {
      if (isKapApiError(err) && (err.occupied || err.stale)) this.emitApiError(err);
      throw err;
    }
    if (action === 'clear') {
      this.stopGoalPoll();
      this.emit({ type: 'goal.update', goal: null });
      return;
    }
    // 同 setGoal：快照拉取失败（undefined）不发事件，避免误清 GoalBar。
    const snap = await this.api<Json | null>('GET', `/sessions/${this.sessionId}/goal`).catch(() => undefined);
    if (snap !== undefined) this.emitGoal(snap);
  }

  private emitGoal(raw: Json | null | undefined): void {
    if (!raw) {
      this.lastGoalStatus = undefined;
      this.stopGoalPoll();
      this.emit({ type: 'goal.update', goal: null });
      return;
    }
    const budget = (raw.budget ?? {}) as Json;
    const goal: GoalInfo = {
      objective: String(raw.objective ?? ''),
      status: String(raw.status ?? 'active') as GoalInfo['status'],
      tokensUsed: Number(raw.tokensUsed ?? 0),
      timeUsedSeconds: Math.round(Number(raw.wallClockMs ?? 0) / 1000),
      tokenBudget: budget.tokenBudget == null ? undefined : Number(budget.tokenBudget),
    };
    this.lastGoalStatus = goal.status;
    this.syncGoalPoll(goal.status);
    this.emit({ type: 'goal.update', goal });
  }

  private stopGoalPoll(): void {
    if (this.goalPollTimer) {
      clearInterval(this.goalPollTimer);
      this.goalPollTimer = undefined;
    }
  }

  /** goal active 时保证轮询在跑、非 active（paused/blocked/complete/无 goal）
   *  停止 —— 每次快照落点调用，幂等。 */
  private syncGoalPoll(status: string): void {
    if (this.disposed || status !== 'active') {
      this.stopGoalPoll();
      return;
    }
    if (this.goalPollTimer) return;
    log.debug('engine.kimi', 'goal snapshot polling on', { sessionId: this.sessionId, intervalMs: GOAL_POLL_INTERVAL_MS });
    this.goalPollTimer = setInterval(() => {
      void this.api<Json | null>('GET', `/sessions/${this.sessionId}/goal`)
        .then((snap) => {
          // 拉取失败（server 重启中/会话已清）静默跳过，下个周期重试。
          if (snap) this.emitGoal(snap);
        })
        .catch(() => undefined);
    }, GOAL_POLL_INTERVAL_MS);
  }

  // -------------------------------------------------- approvals/questions

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 用户应答 = 离开等待态：恢复看门狗计时（多问流程 back/next 分支会再次
    // surfaceQuestionStep → 再次 pause，净效果仍暂停；terminal 分支则恢复）。
    this.turnWatchdog.resume();
    if (this.pendingApprovals.has(requestId)) {
      this.pendingApprovals.delete(requestId);
      if (this.planOptionLabels.has(requestId) && optionId !== undefined && optionId !== 'reject') {
        this.desiredPlan = false;
        this.planActiveAck = false;
      }
      const selectedLabel = typeof optionId === 'string' ? this.planOptionLabels.get(requestId)?.get(optionId) : undefined;
      this.planOptionLabels.delete(requestId);
      // note 是引擎原生的 reject feedback 通道（KAP approvals schema 的
      // `feedback`）：附了 feedback 的 rejected 会让引擎**不 stopTurn**，
      // 把「User rejected the plan. Feedback: …」作为 tool result 喂回同一回合
      // 继续修订 —— 与 claude 的 deny message 完全同构（无 feedback 才 stopTurn
      // 收尾并留在 plan 模式）。此前 note 被丢弃，计划批注重审只能靠补发 prompt。
      const feedback = note?.trim();
      const body: Json =
        optionId === undefined
          ? { decision: 'cancelled' }
          : optionId === 'reject'
            ? { decision: 'rejected', ...(feedback ? { feedback } : {}) }
            : optionId === 'approve_session'
              ? { decision: 'approved', scope: 'session' }
              : selectedLabel !== undefined
                ? { decision: 'approved', selected_label: selectedLabel }
                : { decision: 'approved' };
      void this.api('POST', `/sessions/${this.sessionId}/approvals/${requestId}`, body).catch((err) =>
        compatAudit.record('kimi', 'rejected-method', 'kap approvals resolve', errorMessage(err)),
      );
    } else if (this.questionSteps.has(requestId)) {
      const { flow, idx } = this.questionSteps.get(requestId)!;
      // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），同一 requestId
      // 重出前一题的卡；引擎侧不感知，flow 挂起等改答。首题收到回切兜底按跳过。
      if (!note?.trim() && optionId === ASK_BACK_OPTION_ID) {
        if (idx > 0) {
          this.questionSteps.delete(requestId);
          this.emit({ type: 'permission.resolved', requestId });
          this.surfaceQuestionStep(flow, idx - 1);
          return;
        }
        optionId = 'skip';
      }
      this.questionSteps.delete(requestId);
      const item = flow.items[idx] ?? {};
      const subId = String(item.id ?? `q${idx}`);
      // 记账本问答案：自定义文本 → other（KAP questions 原生形态，服务端
      // 展开为文本答案喂回模型）；跳过/取消 → skipped；multi_select 问题
      // 用 multi 形态（多选卡确认回数组，单选回单元素），其余 single。
      const noteText = note?.trim();
      flow.answers[subId] = noteText
        ? { kind: 'other', text: noteText }
        : !optionId || optionId === 'skip'
          ? { kind: 'skipped' }
          : item.multi_select === true
            ? { kind: 'multi', option_ids: Array.isArray(optionId) ? optionId : [optionId] }
            : { kind: 'single', option_id: optionId };
      this.emit({ type: 'permission.resolved', requestId, optionId, note: noteText });
      // 还有后续子问题 → 继续出下一张卡（保持 awaiting）；否则整体提交。
      if (idx + 1 < flow.items.length) {
        this.surfaceQuestionStep(flow, idx + 1);
        return;
      }
      this.questionFlows.delete(flow.qid);
      void this.api('POST', `/sessions/${this.sessionId}/questions/${flow.qid}`, {
        answers: flow.answers,
        method: 'click',
      }).catch((err) => compatAudit.record('kimi', 'rejected-method', 'kap questions resolve', errorMessage(err)));
      if (this.active || this.bgTurn) this.emit({ type: 'session.status', status: 'running' });
      return;
    } else {
      return;
    }
    this.emit({ type: 'permission.resolved', requestId, optionId, note: note?.trim() });
    if (this.active || this.bgTurn) this.emit({ type: 'session.status', status: 'running' });
  }

  /** 会话终态（引擎侧归档/删除）时收掉所有交互卡：不再有事件能消解它们，
   *  留着会让审批/提问卡可点击但必然失败。只发本地 resolved，不向死会话回写。 */
  private cancelAllInteractions(): void {
    for (const requestId of this.pendingApprovals) {
      this.emit({ type: 'permission.resolved', requestId });
    }
    this.pendingApprovals.clear();
    this.planOptionLabels.clear();
    for (const requestId of this.questionSteps.keys()) {
      this.emit({ type: 'permission.resolved', requestId });
    }
    this.questionSteps.clear();
    this.questionFlows.clear();
  }

  private async pullApprovals(): Promise<void> {
    if (this.terminatedByEngine) return;
    const data = await this.api<Json>('GET', `/sessions/${this.sessionId}/approvals?status=pending`);
    for (const item of (Array.isArray(data.items) ? data.items : []) as Json[]) {
      this.surfaceApproval(item);
    }
  }

  private surfaceApproval(item: Json): void {
    if (this.terminatedByEngine) return;
    const requestId = String(item.approval_id ?? '');
    if (!requestId || this.pendingApprovals.has(requestId)) return;
    this.pendingApprovals.add(requestId);
    const toolName = String(item.tool_name ?? L('工具', 'tool'));
    const action = item.action == null ? '' : String(item.action);
    // tool_input_display 是结构化 display 块（非纯文本）— 按 kind 摘要，
    // 直接 String() 会变 [object Object]。
    const display = displaySummary(item.tool_input_display);
    // display 块原始 kind — plan_review 需标记给渲染层（计划全文落 planDoc 卡）。
    const displayKind =
      item.tool_input_display != null && typeof item.tool_input_display === 'object'
        ? String((item.tool_input_display as Json).kind ?? '')
        : '';
    const planChoices = displayKind === 'plan_review' ? planReviewChoices(item.tool_input_display) : undefined;
    if (displayKind === 'plan_review') this.planOptionLabels.set(requestId, planChoices?.labels ?? new Map());
    // 无人值守（赛马角色会话）：自动批准，防角色会话死锁（对齐 claude
    // unattended）；引擎侧 permission_mode 尚未生效期间的最后一道保险。
    //
    // **注意（2026-10-30 收口）**：本分支只认「无人值守」，**auto/yolo 两档
    // 不得在此自动批准** —— kimi 引擎的 `dangerous-command-ask` 策略排在
    // `yolo-mode-approve` **之前**（yolo 对危险命令仍逐条 ask；auto 整条跳过
    // 守卫但禁 AskUserQuestion），故引擎在 yolo 档仍会就 `rm -rf` 等挂起审批，
    // 而那正是用户的「最后一道保险」（见 04-26 升级清单第 1 条的底线）。
    // 宿主在此静默放行 = 绕过引擎的危险命令守卫，绝不允许。
    // auto/yolo 的放行只发生在**档位热切那一刻**（见 setMode 的在途审批放行）。
    if (this.opts.unattended) {
      // plan_review 的计划全文必须先投 plan.document 再自动批准：批准后审批卡
      // 即撤，计划全文（displayBody 的 d.plan）**只存在于这张卡上** —— 交互
      // 会话靠卡片持久在流内可读，无人值守没有卡，不投就等于把方案整份丢掉。
      // 而 plan.document 正是 SessionManager.transcript 取赛马产物的通道
      //（2026-09-25 codex/opencode 同型事故：方案交卷了、赛马报「未产出内容」）。
      // 无 questionRequestId：kimi 计划无 plan_exit 挂起提问，带 id 会让手机端
      // 合成一张永不可答的评审卡（见 remoteService plan.document 分支守卫）。
      if (displayKind === 'plan_review') {
        this.desiredPlan = false;
        this.planActiveAck = false;
        const plan = displayBody(item.tool_input_display);
        if (plan) this.emit({ type: 'plan.document', turnId: this.currentTurn(), text: plan });
      }
      const title = [toolName, action, display && display.slice(0, 120)].filter(Boolean).join(' · ');
      log.debug('engine.kimi', 'unattended auto-approve (kap)', { requestId, title: title.slice(0, 80) });
      const selectedLabel = recommendedPlanLabel(planChoices?.labels);
      this.planOptionLabels.delete(requestId);
      void this.api('POST', `/sessions/${this.sessionId}/approvals/${requestId}`, {
        decision: 'approved',
        ...(selectedLabel !== undefined ? { selected_label: selectedLabel } : {}),
      }).catch((err) =>
        compatAudit.record('kimi', 'rejected-method', 'kap approvals auto-approve', errorMessage(err)),
      );
      return;
    }
    const options: PermissionOptionView[] = planChoices
      ? [...planChoices.options, { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' }]
      : [
          { optionId: 'approve', name: L('允许', 'Allow'), kind: 'allow_once' },
          { optionId: 'approve_session', name: L('本会话总是允许', 'Always allow in this session'), kind: 'allow_always' },
          { optionId: 'reject', name: L('拒绝', 'Reject'), kind: 'reject_once' },
        ];
    this.emit({
      type: 'permission.request',
      turnId: this.currentTurn(),
      requestId,
      isQuestion: false,
      title: [toolName, action, display && display.slice(0, 120)].filter(Boolean).join(' · '),
      // 富确认正文：plan_review 计划全文 / goal_start objective / 长命令。
      body: displayBody(item.tool_input_display),
      planReview: displayKind === 'plan_review',
      toolCallId: item.tool_call_id == null ? undefined : String(item.tool_call_id),
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  /** 单个提问项 → 逐问出卡。REST 列表项与 `event.question.requested` 的载荷同形
   *  （都出自 `toWireQuestion`），故两条通道共用本函数；已在册的 qid 直接跳过，
   *  推送与轮询并发到达时幂等。 */
  private adoptQuestion(item: Json): void {
    if (this.terminatedByEngine) return;
    const qid = String(item.question_id ?? '');
    if (!qid || this.questionFlows.has(qid)) return;
    const items = Array.isArray(item.questions) ? (item.questions as Json[]) : [];
    if (items.length === 0) return;
    const flow: QuestionFlow = { qid, items, answers: {} };
    this.questionFlows.set(qid, flow);
    this.surfaceQuestionStep(flow, 0);
  }

  private async pullQuestions(): Promise<void> {
    if (this.terminatedByEngine) return;
    const data = await this.api<Json>('GET', `/sessions/${this.sessionId}/questions?status=pending`);
    for (const item of (Array.isArray(data.items) ? data.items : []) as Json[]) {
      this.adoptQuestion(item);
    }
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: QuestionFlow, idx: number): void {
    if (this.terminatedByEngine) return;
    const item = flow.items[idx] ?? {};
    const requestId = `${flow.qid}#${idx}`;
    this.questionSteps.set(requestId, { flow, idx });
    const rawOpts = Array.isArray(item.options) ? (item.options as Json[]) : [];
    const options: PermissionOptionView[] = rawOpts.map((o) => ({
      optionId: String(o.id ?? ''),
      name: String(o.label ?? ''),
      kind: 'allow_once',
    }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    const prefix = flow.items.length > 1 ? `(${idx + 1}/${flow.items.length}) ` : '';
    // header/body 是问题的补充说明 — 进富正文区滚动展示。
    const detail = [item.header, item.body]
      .filter((x): x is string => typeof x === 'string' && !!x.trim())
      .join('\n\n');
    this.emit({
      type: 'permission.request',
      turnId: this.currentTurn(),
      requestId,
      isQuestion: true,
      // 多选题（multi_select）标记给渲染层：出复选卡，确认回 optionId 数组。
      multiSelect: item.multi_select === true,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      title: `${prefix}${String(item.question ?? L('模型提问', 'Model question'))}`,
      body: detail || undefined,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  // ------------------------------------------------------------ WS stream

  private connectWs(): Promise<void> {
    const info = this.requireServer();
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${info.origin.replace(/^http/, 'ws')}/api/v1/ws`, [
        `kimi-code.bearer.${info.token}`,
      ]);
      this.ws = ws;
      let settled = false;

      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'client_hello', id: randomUUID(), payload: { client_id: randomUUID() } }));
        const cursors =
          this.lastSeq > 0 ? { [this.sessionId]: { seq: this.lastSeq, epoch: this.epoch } } : undefined;
        ws.send(
          JSON.stringify({ type: 'subscribe', id: randomUUID(), payload: { session_ids: [this.sessionId], cursors } }),
        );
        this.wsBackoff = WS_RECONNECT_MIN_MS;
        // New connection, new subscription attempt budget (a server restart
        // makes every session cold again -- the recovery must not stay
        // exhausted from a previous generation).
        this.subscribeRetries = 0;
        // 账本归零**不在此处无条件做**（2026-10-08 起）：纯抖动的重连若发过游标，
        // 断线窗口的 started/terminated 会按游标重放，同 epoch 干净续订必须保留
        // 计数 —— 否则后台任务在跑时一次抖动就把活性计数清零，主对话回 idle 后
        // 被空闲回收误杀（claude 侧 wf_bb854a92 事故的同型盲区）。归零判据收在
        // onAckFrame（首次附着 / 换代 / 缺 epoch 保守归零）与 resync_required。
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      ws.on('message', (raw) => {
        try {
          this.onWsMessage(JSON.parse(String(raw)) as Json);
        } catch (err) {
          compatAudit.record('kimi', 'parse-error', 'kap ws message', errorMessage(err));
        }
      });
      ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(`KAP WebSocket 连接失败: ${err.message}`));
        }
      });
      ws.on('close', () => {
        if (this.ws !== ws) return;
        this.ws = undefined;
        // 断连期间不再跑 pending 兜底计时（停表但不动计数 —— 认领不可能到达，
        // 让 TTL 到点清零会把「后台仍在跑」误报成消停）；重连后由 onAckFrame
        // 按换代判据决定是否归零重建（同 epoch 干净续订保留计数）。
        this.bg.suspendPendingTtl();
        if (!this.disposed) {
          log.warn('engine.kimi', 'kap ws closed, scheduling reconnect', { sessionId: this.sessionId, backoffMs: this.wsBackoff });
          this.scheduleReconnect();
        }
      });
    });
  }

  /** 断线重连：指数退避 + 游标续订；server 换代（端口漂移）时经 host 重定位。 */
  private scheduleReconnect(): void {
    const delay = this.wsBackoff;
    this.wsBackoff = Math.min(this.wsBackoff * 2, WS_RECONNECT_MAX_MS);
    setTimeout(() => {
      if (this.disposed || this.ws) return;
      void this.opts.host
        .ensure()
        .then((server) => {
          this.server = server;
          return this.connectWs();
        })
        .then(async () => {
          log.info('engine.kimi', 'kap ws reconnected', { sessionId: this.sessionId });
          // 断线窗口可能跨 server 换代/CLI 升级：先强制刷目录，再让
          // refreshStatus 的 models.update 带新 catalogEntries。
          await this.refreshCatalog(true).catch(() => undefined);
          void this.refreshStatus().catch(() => undefined);
          void this.reconcileActivePrompt().catch(() => undefined);
        })
        .catch(() => this.scheduleReconnect());
    }, delay);
  }

  /** 断线窗口可能丢 prompt.completed（durable 但缓冲可溢出）— 重连后
   *  对账：引擎侧已无我方在途 prompt 则解挂等待，防回合永久悬挂。 */
  /** subscribe ack: adopt the server cursor on first attach (starts the
   *  durable watermark without replaying pre-attach history) and recover
   *  cold-session rejections. */
  private onAckFrame(p: Json): void {
    const cursors = (p.cursors ?? {}) as Json;
    const cur = cursors[this.sessionId] as Json | undefined;
    if (cur && this.lastSeq === 0) {
      if (cur.seq != null) this.lastSeq = Number(cur.seq);
      if (cur.epoch != null) this.epoch = String(cur.epoch);
      // 首次附着 = 新事件代际起步：归零广播清掉渲染层/主进程镜像的残留计数。
      this.resetBackgroundLedger();
    } else if (this.lastSeq > 0) {
      // 游标续订的 ack：只在**换代**判据成立时归零 —— 同 epoch 干净续订保留计数
      //（断线窗口的 started/terminated 会按游标重放回来，账本无需推倒）。
      // 换代判据：回执游标的 epoch ≠ 既有 epoch（server 重启换代）；回执缺游标/
      // 缺 epoch（老服务端说不清代际）时**保守归零** —— 只向少计容错，绝不多计卡死。
      const ackEpoch = cur?.epoch != null ? String(cur.epoch) : undefined;
      if (ackEpoch === undefined || ackEpoch !== this.epoch) this.resetBackgroundLedger();
    }
    const accepted = Array.isArray(p.accepted) ? p.accepted.map(String) : [];
    if (accepted.includes(this.sessionId)) this.subscribeRetries = 0;
    const notFound = Array.isArray(p.not_found) ? p.not_found.map(String) : [];
    if (notFound.includes(this.sessionId)) void this.recoverColdSubscription();
  }

  /** kap-server accepts subscriptions for LIVE sessions only
   *  (getLiveSessionById); a persisted-but-cold session is acked not_found.
   *  Hydrate via the prompts route (resumeSessionById), then re-subscribe
   *  with the durable cursor so journaled events in the gap replay back. */
  /** 收掉所有仍开着的子代理卡（事件流确证回不来时的收敛唯一出口，形态照抄 claude 的
   *  `cancelOpenSubagentCards`）：先 `close()` 兑现尾条，再发 `canceled` 并翻回
   *  `background:false`。**刻意不删视图** —— 迟到的终态帧若真到了，仍能把它收成
   *  completed + 摘要（覆盖 canceled 是无害的、且信息更全）。 */
  private cancelOpenSubagentCards(): void {
    for (const [, view] of this.subagents) {
      // 已收过 canceled 的视图不再重发（重试耗尽这条路径可能多次进入 —— 重复帧无意义，
      // 对抗评审次4）。
      if (view.cancelled) continue;
      view.cancelled = true;
      view.stream.close();
      const card = buildToolCard({
        turnId: this.turnId,
        toolCallId: view.toolCallId,
        status: 'canceled',
        content: buildToolContent({
          background: false,
          text: L('结果未送达（事件流已断开，不再跟踪）', 'Result not delivered (event stream lost; tracking stopped)'),
        }),
      });
      if (card) this.emit(card);
    }
  }

  private async recoverColdSubscription(): Promise<void> {
    if (this.disposed || !this.ws) return;
    if (this.subscribeRetries >= 3) {
      log.warn('engine.kimi', 'kap subscribe still rejected after hydration retries', { sessionId: this.sessionId });
      // **事件流已确证回不来**：在途子代理的终态帧再也不会到达 —— 此刻把开着的子代理卡
      // 收 `canceled`（对齐 claude 的引擎死亡路径 cancelOpenSubagentCards），否则卡永远
      // 转圈（对抗评审 M4：本改动把「唯一那张卡」暴露在该风险下）。
      // 刻意**只挂这一处**：epoch 变化单凭本身不能证明子代理已死（流重连也会 bump），
      // 在那个信号上收卡会误收还在跑的卡 —— 误收比漏收更糟。
      this.cancelOpenSubagentCards();
      return;
    }
    this.subscribeRetries++;
    try {
      await this.api('GET', `/sessions/${this.sessionId}/prompts`);
    } catch (err) {
      log.warn('engine.kimi', 'kap cold-session hydrate failed', { sessionId: this.sessionId, error: errorMessage(err) });
      return;
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== ws.OPEN) return;
    const cursors = this.lastSeq > 0 ? { [this.sessionId]: { seq: this.lastSeq, epoch: this.epoch } } : undefined;
    ws.send(JSON.stringify({ type: 'subscribe', id: randomUUID(), payload: { session_ids: [this.sessionId], cursors } }));
    log.info('engine.kimi', 'kap re-subscribed after hydration', { sessionId: this.sessionId, attempt: this.subscribeRetries });
  }

  private async reconcileActivePrompt(): Promise<void> {
    if (!this.active) return;
    const isSkill = this.active.promptId.startsWith('skill:');
    const key = isSkill ? this.active.enginePromptId : this.active.promptId;
    if (isSkill && !key) {
      // skill 回合既没有可用 prompt id（REST 回包不携带），turn.started 又可能整帧丢失
      //（连 enginePromptId 都拿不到）—— 上面那条 prompt 列表对账在这条路上是**死路**。
      // 改用与事件帧完全解耦的**会话状态查询**：引擎的 skill 激活接口在回合真正开跑
      // 之后才返回（服务端 `await turn.ready` 后才 reply），故回执已到（submitDone）
      // 之后 `main_turn_active === false` 即证明本回合已收尾。这是「丢帧导致卡死」的
      // 终极兜底：不依赖任何一帧，只问引擎当前状态。
      // ⚠ 必须等 submitDone：回执未回时回合还没开跑，此刻的 false 是「尚未开始」。
      if (this.active.submitDone !== true) return;
      const sess = await this.api<Json>('GET', `/sessions/${this.sessionId}`);
      if (sess.main_turn_active === false) {
        this.active.resolve('completed');
      }
      return;
    }
    if (!key) return;
    const data = await this.api<Json>('GET', `/sessions/${this.sessionId}/prompts`);
    const activeRemote = data.active as Json | null | undefined;
    if (!activeRemote || String(activeRemote.prompt_id ?? '') !== key) {
      // ⚠ 普通回合同样可能整帧丢失（turn.started + prompt.completed 都没到，见 turn.ended
      // 注释的真机实证）：此时 prompt 列表也可能读不到活跃项。解挂前补一次会话状态
      // 复核 —— 引擎若仍在跑本回合（main_turn_active === true）就不能判收尾，否则会把
      // 活着的回合误杀（漏收可自愈，误收会丢结果）。读不到状态字段则维持原判据。
      const sess = await this.api<Json>('GET', `/sessions/${this.sessionId}`).catch(() => undefined);
      if (sess === undefined || sess.main_turn_active !== true) {
        this.active.resolve('completed');
      }
    }
  }

  private onWsMessage(msg: Json): void {
    const type = String(msg.type ?? '');
    // 引擎侧已归档/删除：迟到的任何帧都不再推进游标或驱动 UI。
    if (this.terminatedByEngine) return;
    // 控制帧（无 seq 字段）
    if (msg.seq === undefined) {
      if (type === 'ack') {
        this.onAckFrame((msg.payload ?? {}) as Json);
        return;
      }
      if (type === 'ping') {
        this.ws?.send(JSON.stringify({ type: 'pong', payload: msg.payload ?? {} }));
      } else if (type === 'resync_required') {
        // durable 缓冲溢出/epoch 变化 — 消息流靠本地持久化，无需重放；
        // 对齐游标 + 刷一次状态即可继续。
        const p = (msg.payload ?? {}) as Json;
        if (p.current_seq != null) this.lastSeq = Number(p.current_seq);
        if (p.epoch != null) this.epoch = String(p.epoch);
        // 断档不可重放 = 断线窗口的 started/terminated 已丢：账本不再可信，
        // 归零广播自愈（rollback 只发 reset，不播完成公告；只向少计容错）。
        this.resetBackgroundLedger();
        // epoch 变化 = server 换代：目录可能换了 CLI/供应商，必须绕过 TTL。
        void this.refreshCatalog(true).catch(() => undefined);
        void this.refreshStatus().catch(() => undefined);
      }
      // server_hello / error control frames need no handling (close covers failures).
      return;
    }
    // 事件信封
    // __global__ 是独立 journal（server/events/__global__.jsonl）：只做目录/配置/
    // 插件/归档刷新，**绝不**推进会话 lastSeq/epoch，也不喂会话看门狗。
    if (msg.session_id === KAP_GLOBAL_SESSION_ID) {
      this.onGlobalEvent(type, (msg.payload ?? {}) as Json);
      return;
    }
    if (msg.session_id !== undefined && msg.session_id !== this.sessionId) return;
    if (msg.volatile !== true) {
      this.lastSeq = Number(msg.seq ?? this.lastSeq);
      if (msg.epoch != null) this.epoch = String(msg.epoch);
    }
    this.turnWatchdog.feed();
    this.onEvent(type, (msg.payload ?? {}) as Json);
  }

  /** 全局事件（session_id === '__global__'）：目录/配置/插件/归档删除。
   *  不触碰会话游标、epoch、看门狗、后台账本或 active/bgTurn 槽位
   *  （归档/删除终态是唯一例外：必须解挂在途回合）。 */
  private onGlobalEvent(type: string, p: Json): void {
    if (this.disposed || this.terminatedByEngine) return;
    switch (type) {
      case 'event.model_catalog.changed': {
        this.scheduleGlobalRefresh(type, p, async (payload) => {
          const prevModel = this.curModel;
          await this.refreshCatalog(true).catch(() => undefined);
          if (!this.curModel) await this.refreshStatus();
          else this.emitModels(this.curModel);
          // retired_default：引擎已把会话模型迁走或仅公告退役。刷新 status 读
          // 引擎真值，再按「当前模型是否仍是 from」区分文案；绝不自动 setModel。
          const retired = asRecord(payload.retired_default);
          const from = typeof retired?.from === 'string' ? retired.from : '';
          if (from) {
            // retired_default 存在时读一次引擎真值：引擎可能已把会话迁到 to，
            // 也可能仍停在 from（不自动 setModel）。
            await this.refreshStatus().catch(() => undefined);
            const to = typeof retired?.to === 'string' ? retired.to : '';
            const toLabel = this.catalogEntries.find((e) => e.model === to)?.displayName ?? to;
            const fromLabel =
              typeof retired?.from_display_name === 'string' && retired.from_display_name
                ? retired.from_display_name
                : from;
            if (prevModel !== from && this.curModel !== from) return;
            const followed = this.curModel !== from;
            this.emit({
              type: 'system.notice',
              turnId: -1,
              text: followed
                ? L(
                    `模型 ${fromLabel}（${from}）已退役，当前会话已使用 ${toLabel}`,
                    `Model ${fromLabel} (${from}) is retired — this session now uses ${toLabel}`,
                  )
                : L(
                    `当前模型 ${fromLabel}（${from}）将退役，建议迁移到 ${toLabel}`,
                    `Current model ${fromLabel} (${from}) is retiring — migrate to ${toLabel}`,
                  ),
            });
          }
        });
        return;
      }
      case 'event.config.changed': {
        this.scheduleGlobalRefresh(type, p, async (payload) => {
          const fields = Array.isArray(payload.changedFields)
            ? payload.changedFields.map(String)
            : [];
          // refreshStatus 会带旧 catalogEntries 发 models.update —— 模型/供应商
          // 变更必须先强制刷新目录，否则选择器停留在旧档位。
          if (fields.includes('models') || fields.includes('providers')) {
            await this.refreshCatalog(true).catch(() => undefined);
          }
          // skill 配置域变更不会走 event.plugin.changed（插件安装才有），
          // 这里补一次技能目录刷新，否则斜杠菜单停留在旧清单。
          if (fields.some((f) => f === 'extraSkillDirs' || f === 'mergeAllAvailableSkills' || f === 'skills')) {
            await this.refreshSkills().catch(() => undefined);
          }
          await this.refreshStatus();
        });
        return;
      }
      case 'event.plugin.changed': {
        this.scheduleGlobalRefresh(type, p, async () => {
          await this.refreshSkills();
        });
        return;
      }
      case 'event.session.archived':
      case 'event.session.deleted': {
        // payload.sessionId 是 dispatchGlobal 运行时注入的 camelCase 目标会话；
        // 信封 session_id 恒为 '__global__'。缺字段 = 不匹配（fail closed）。
        const target = p.sessionId ?? p.session_id;
        if (target == null || String(target) !== this.sessionId) return;
        this.onSessionTerminatedByEngine(type === 'event.session.archived');
        return;
      }
      // 明确无客户端动作的全局类型：不进 unknown-event 审计。
      case 'event.workspace.created':
      case 'event.workspace.updated':
      case 'event.workspace.deleted':
      case 'event.capability.changed':
      case 'event.config.warning':
      case 'event.di.unit_changed':
        return;
      default:
        compatAudit.record('kimi', 'unknown-event', `kap-global:${type}`, p);
    }
  }

  /** 全局事件尾部去抖（1s，按类型合并 payload）；归档/删除不走这里。 */
  private scheduleGlobalRefresh(
    type: string,
    payload: Json,
    run: (payload: Json) => Promise<void>,
  ): void {
    if (this.disposed) return;
    const merged = this.mergeGlobalPayload(
      type,
      this.globalRefreshPayloads.get(type) ?? {},
      payload,
    );
    this.globalRefreshPayloads.set(type, merged);
    const prev = this.globalRefreshTimers.get(type);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.globalRefreshTimers.delete(type);
      const latest = this.globalRefreshPayloads.get(type) ?? {};
      this.globalRefreshPayloads.delete(type);
      void run(latest).catch((err) => {
        log.warn('engine.kimi', 'kap global event refresh failed', {
          sessionId: this.sessionId,
          type,
          detail: errorMessage(err),
        });
      });
    }, GLOBAL_REFRESH_DEBOUNCE_MS);
    timer.unref?.();
    this.globalRefreshTimers.set(type, timer);
  }

  /** 同一去抖窗口内的多帧不能简单取最后一帧：config.changed 的 changedFields
   *  是并集语义（前一帧 models、后一帧 permission 时不能丢掉 models 的强制目录
   *  刷新）；model_catalog.changed 的 retired_default 只在部分帧出现，也必须
   *  跨帧保留。 */
  private mergeGlobalPayload(type: string, prev: Json, next: Json): Json {
    if (type === 'event.config.changed') {
      const prevFields = Array.isArray(prev.changedFields) ? prev.changedFields.map(String) : [];
      const nextFields = Array.isArray(next.changedFields) ? next.changedFields.map(String) : [];
      return {
        ...prev,
        ...next,
        changedFields: [...new Set([...prevFields, ...nextFields])],
      };
    }
    if (type === 'event.model_catalog.changed') {
      return {
        ...prev,
        ...next,
        ...(prev.retired_default !== undefined && next.retired_default === undefined
          ? { retired_default: prev.retired_default }
          : {}),
      };
    }
    return next;
  }

  /** 引擎侧归档/删除本会话：终态守卫 + 解挂在途等待（防 prompt 悬挂）。 */
  private onSessionTerminatedByEngine(archived: boolean): void {
    if (this.terminatedByEngine) return;
    this.terminatedByEngine = true;
    // 终态后不再执行任何目录/配置/插件刷新（定时器可能仍在途）。
    for (const timer of this.globalRefreshTimers.values()) clearTimeout(timer);
    this.globalRefreshTimers.clear();
    this.globalRefreshPayloads.clear();
    this.turnWatchdog.disarm();
    this.stopGoalPoll();
    // 终态后不再有事件能收卡/消解交互：主动收掉子代理卡、审批/提问卡与 GoalBar，
    // 否则 UI 会留下永远转圈的子代理卡和可点击但必然失败的审批卡。
    this.cancelAllInteractions();
    this.cancelOpenSubagentCards();
    this.subagents.clear();
    this.agentToolCalls.clear();
    this.bgReceiptToolCalls.clear();
    this.bgTaskNames.clear();
    this.pendingToolTitles.clear();
    this.planToolCalls.clear();
    this.notifyToolCalls.clear();
    // 后台台账/塔/swarm 都是会话级状态：终态后没有事件能结算它们，必须清零，
    // 否则 prompt 收尾会带 backgroundPending:true 让 SessionManager 永久延迟完成，
    // 且塔/群开关会以「仍开启」的假状态留在 UI。
    this.towerBackground.reset();
    if (this.curSwarm) {
      this.curSwarm = false;
      this.emit({ type: 'swarm.update', active: false });
    }
    if (this.curTower) {
      this.curTower = false;
      this.emit({ type: 'tower.update', active: false });
    }
    this.emitGoal(null);
    this.emit({
      type: 'system.notice',
      turnId: -1,
      text: archived
        ? L(
            '会话已在其他客户端归档，当前会话已停止。',
            'This session was archived in another client — the current session has stopped.',
          )
        : L(
            '会话已在其他客户端删除，当前会话已停止。',
            'This session was deleted in another client — the current session has stopped.',
          ),
    });
    if (archived) {
      this.emit({
        type: 'session.meta',
        patch: { archived: true, archivedAt: Date.now(), unread: false },
      });
    }
    // 有在途回合：resolve 等待，prompt()/runSkill() 的 finally 会发
    // turn.ended(cancelled) 并清槽；idle 由 terminatedByEngine 守卫。
    if (this.active) this.active.resolve('cancelled');
    if (this.bgTurn) {
      const local = this.bgTurn.localTurn;
      this.bgTurn = undefined;
      this.emit({ type: 'turn.ended', turnId: local, stopReason: 'cancelled', backgroundPending: false });
    }
    if (this.compactTurn !== undefined) {
      const local = this.compactTurn;
      this.compactTurn = undefined;
      this.emit({
        type: 'turn.ended',
        turnId: local,
        stopReason: 'cancelled',
        backgroundKind: 'compact',
        backgroundPending: false,
      });
    }
    // 即使有在途回合也立即广播终态 idle：prompt()/runSkill() 的 finally 被
    // terminatedByEngine 守卫，不会再补发；不在这里发会让 UI 停在 running。
    this.emit({
      type: 'session.status',
      status: 'idle',
      detail: archived ? 'session-archived' : 'session-deleted',
    });
  }

  private onEvent(type: string, p: Json): void {
    // 会话已被引擎侧归档/删除：迟到事件不再驱动任何 UI/回合状态。
    if (this.terminatedByEngine) return;
    // 交互**推送**（审批/提问）必须**先于子代理流路由**：信封 agentId =
    // interactionAgentId（发起交互的 agent），子代理发起的审批/提问其 agentId
    // 正是该子代理 —— 命中 subagents 表就会被 onSubagentStream 静默吞掉（它只认
    // delta/tool/step 五类），推送通道对子代理来源不可达（兜底仍靠 work_changed
    // 轮询，只是丢掉快一拍）。生命周期事件同因先路由，见下方注释。
    if (type === 'event.approval.requested' || type === 'event.question.requested') {
      if (type === 'event.approval.requested') this.surfaceApproval(p);
      else this.adoptQuestion(p);
      return;
    }
    // 后台任务挂起计数是会话级账本（子代理发起的后台任务也计入）—— 先于
    // 子代理流路由与 fromMain 门控处理。
    if (type === 'background.task.started' || type === 'background.task.terminated') {
      this.onBackgroundTask(type, p);
      return;
    }
    // ★ 生命周期事件必须**先于子代理流路由**（2026-09-21 用户报障根因）：终态帧同样
    // 携 `agentId`（= 子代理自己的 id = `subagents` 视图键），若先走下面的 `sub`
    // 分支，就会被 `onSubagentStream` 吞掉 —— 它只认 delta/tool/step 五类，其余类型
    // **静默 fall-through**。后果：卡永远 `in_progress`、「结果摘要」永远不落
    // （实测：子代理其实跑完了，交付摘要就在转录最后一条，用户却只看到转圈）；
    // `subagent.suspended`（挂起行）同因被吞。
    // 前台/归并子代理看不出这个洞：它们的终态文本另由父工具的 `tool.result` 落卡。
    if (SUBAGENT_LIFECYCLE_TYPES.has(type)) {
      // 生命周期事件由发起方 agent 发出（携 subagentId 字段），不按 fromMain
      // 门控 — 嵌套子代理也照常出卡。
      this.onSubagentLifecycle(type, p);
      return;
    }
    // 主 agent id 取首个回合的 agentId；子代理的流（agentId 在 subagents
    // 表里）路由到并行任务卡的进度行，其余非主 agent 事件不混入主流。
    const agentId = p.agentId == null ? undefined : String(p.agentId);
    if (this.mainAgentId === undefined && type === 'turn.started' && agentId) this.mainAgentId = agentId;
    const sub = agentId ? this.subagents.get(agentId) : undefined;
    if (sub) {
      this.onSubagentStream(type, p, sub);
      return;
    }
    const fromMain = !this.mainAgentId || !agentId || agentId === this.mainAgentId;
    const turnId = this.currentTurn();
    // skill 回合的对齐证据：主 agent 的回合内活动帧带引擎 turnId，记下来供
    // turn.ended 失配兜底比对（判据不依赖动态习得的 mainAgentId，见常量注释）。
    if (agentId === KAP_MAIN_AGENT_ID && TURN_ACTIVITY_TYPES.has(type) && p.turnId != null) {
      this.lastMainEngineTurnId = Number(p.turnId);
    }

    switch (type) {
      case 'turn.started': {
        if (!fromMain) return;
        // 我方发起的回合（prompt / skill 激活）：补记引擎回合 id。
        if (this.active) {
          // ⚠ 只认主 agent 的边界：turn.started 整帧丢失时 mainAgentId 尚未习得，
          // fromMain 对子代理也放行 —— 若把子代理的 turnId 记进 active 槽，
          // turn.ended 的失配兜底（要求 engineTurnId === undefined）会永久失效。
          if (agentId === KAP_MAIN_AGENT_ID || agentId === undefined) {
            if (this.active.engineTurnId === undefined) this.active.engineTurnId = Number(p.turnId ?? -1);
            // skill 激活回合的 REST 回包**不回传** prompt_id（只回 {activated}）——
            // turn.started 帧是唯一能拿到引擎侧 prompt id 的机会，补记后
            // prompt.completed/aborted 就能按 id 精确解挂，不必等到 turn.ended。
            if (this.active.enginePromptId === undefined && p.promptId != null) {
              this.active.enginePromptId = String(p.promptId);
            }
          }
          return;
        }
        if (this.bgTurn || this.compactTurn !== undefined) return;
        // 引擎自发回合（goal continuation / cron / 注入）：补全生命周期。
        // 开始即认领一个待接续的后台结果（护 0 —— goal 续跑等同族回合与后台
        // 任务无关时也照路过，减到 0 为止，接受这种近似）。
        this.bg.claimPending();
        this.bgTurn = { engineTurnId: Number(p.turnId ?? -1), localTurn: ++this.turnId };
        this.turnUsage.reset();
        this.emit({ type: 'turn.started', turnId: this.bgTurn.localTurn });
        this.emit({ type: 'session.status', status: 'running' });
        return;
      }
      case 'turn.ended': {
        if (!fromMain) return;
        const engineTid = Number(p.turnId ?? -2);
        // skill 激活回合没有可用的 prompt id（REST 回包不携带），只能靠引擎回合 id
        // 解挂。⚠ 但 turn.started 可能**整帧丢失**：kap-server 冷恢复竞态下，回合在
        // broadcaster 挂上 agent 事件总线之前就已启动（2026-09-29 真机实证 turnId=3/4/6
        // 的 turn.started 从未入 journal，seq 连续无空洞）。此时 engineTurnId 永远是
        // undefined —— 若只认 id 全等，被中止的回合永远收不了尾：active 槽永不释放 →
        // prompt() 永不返回 → turn.ended / session.status(idle) 永不外发 → 会话卡死
        // 「执行中」，用户连点停止毫无效果（真机 15 次 cancel 全部空转）。
        // 故补一条失配兜底：主 agent 的回合边界到达时，若本适配器正持有 skill 槽、
        // 从未记到引擎回合 id、且最近活动过的正是这个 turnId（证明回合确实开跑过）、
        // 同时没有其它在途回合认领该边界 —— 即判定为本回合收尾。
        if (this.active?.promptId.startsWith('skill:')) {
          const matched =
            this.active.engineTurnId !== undefined && this.active.engineTurnId === engineTid;
          const orphaned =
            this.active.engineTurnId === undefined &&
            this.lastMainEngineTurnId !== undefined &&
            this.lastMainEngineTurnId === engineTid &&
            // 锚点必须高于占槽地板（= 本回合的新活动）：上一回合的迟到帧即使
            // 重新写入同一个旧 turnId，也不会被误当成本回合的边界。
            this.lastMainEngineTurnId !== this.active.turnFloor &&
            !this.bgTurn &&
            this.compactTurn === undefined;
          if (matched || orphaned) {
            this.active.resolve(String(p.reason ?? 'completed'));
            return;
          }
        }
        if (this.bgTurn && engineTid === this.bgTurn.engineTurnId) {
          const local = this.bgTurn.localTurn;
          this.bgTurn = undefined;
          // 引擎自发回合收尾：同清在途转录节流定时器。
          this.cancelSubagentCoalescers();
          this.syncUsageContext();
          this.emit({
            type: 'turn.ended',
            turnId: local,
            // background：goal 有独立完成通知、不触压缩；但 goal 续跑是用户要看/要
            // 复制的真实回答 — showStats 让渲染层照常出统计行（复制 + token）。
            // goal 不活跃（完成/取消/暂停）或非 goal 自发回合（cron/注入）= 引擎
            // 不会再自起下一轮 → 标 goal-idle，渲染层据此补发排队消息。
            stopReason: 'background',
            backgroundKind: this.lastGoalStatus === 'active' ? undefined : 'goal-idle',
            showStats: true,
            usage: this.turnUsage.finish(),
            durationMs: p.durationMs == null ? undefined : Number(p.durationMs),
            backgroundPending: this.hasBackgroundPending(),
          });
          if (!this.active && !this.terminatedByEngine) {
            this.emit({ type: 'session.status', status: 'idle' });
          }
        }
        return;
      }
      case 'assistant.delta': {
        if (fromMain && p.delta) this.emit({ type: 'text.delta', turnId, text: String(p.delta) });
        return;
      }
      case 'thinking.delta': {
        if (fromMain && p.delta) this.emit({ type: 'thinking.delta', turnId, text: String(p.delta) });
        return;
      }
      case 'tool.call.started': {
        if (!fromMain) return;
        const display = p.display as Json | undefined;
        // TodoList → 计划面板。agent-core-v2 的 TodoListTool 不构造 display
        //（源码核实：resolveExecution 只返回 description/approvalRule/execute），
        // KAP 的真值在 args.todos 全量入参；display 分支留给 v1/ACP 同源信号
        //（acp-adapter 的 planFromDisplayBlock 从 display 投射）。
        if (String(p.name ?? '') === 'TodoList') {
          const todos = (p.args as Json | undefined)?.todos;
          if (Array.isArray(todos)) {
            // 空数组 = 清空清单 —— 发空 entries 清面板（mapTodoEntries 对空返 undefined）。
            this.emit({ type: 'plan.update', turnId, entries: mapTodoEntries(todos) ?? [] });
            this.planToolCalls.add(String(p.toolCallId ?? ''));
            return;
          }
          // 读取模式（无 todos 入参）：无新状态，落普通工具卡（渲染层按名隐藏）。
        }
        if (display?.kind === 'todo_list') {
          const entries = mapTodoEntries(display.items);
          if (entries) this.emit({ type: 'plan.update', turnId, entries });
          this.planToolCalls.add(String(p.toolCallId ?? ''));
          return;
        }
        const view = displayView(display);
        const toolCallId = String(p.toolCallId ?? '');
        // Agent/AgentSwarm 调用登记在途表 —— spawned 携 parentToolCallId 到达时
        // 据此把子代理活动归并进这张卡（详见 onSubagentLifecycle）。
        if (display?.kind === 'agent_call' && toolCallId) this.agentToolCalls.add(toolCallId);
        const rawTitle = view.title ?? (p.description == null ? String(p.name ?? '') : String(p.description));
        if (toolCallId) this.pendingToolTitles.set(toolCallId, rawTitle);
        // 后台任务等待卡：这张卡是「等」而非子代理执行（带 progress 行会被两端
        // 渲染成子代理 TaskCard），打标供渲染层换成沙漏图标；task id 未登记可读名
        // 时标题保持原样，但仍是等待卡，标记照打。
        //
        // 判定附加「这张卡没有 display 标题」：等待工具调用在 KAP 面上不带 display，
        // 标题只能来自引擎给的 description；带 display 的工具（Bash 命令行、文件操作…）
        // 其标题是引擎自己投射的展示文本 —— 即便正文里撞上同一句话也不是等待卡，
        // 打标/改名都会把普通命令卡伪装成等待卡（沙漏 + 「等待后台任务：…」）。
        const bgWait = view.title == null && BG_WAIT_TITLE_RE.test(rawTitle);
        // 卡片一律经共享 builder 构造（标题清洗 / content 有值才建键 / locations 过滤
        // 虚拟路径 / 空 toolCallId 不建卡，全在 toolCard.ts 收口）。
        // 标题策略：非等待卡标题可能是引擎投射的整条命令行（Windows 上带 shell 包装），
        // 过展示标签清洗；等待卡标题是 rewriteBgWaitTitle 改写后的「等待后台任务：X」
        // 文案，不含 shell 包装 —— 缺省 'always' 策略下 shellCommandTitle 原样返回。
        const content = bgWait ? { ...view.content, bgWait: true } : view.content;
        // 塔工具名记账（toolCallId → 原始工具名）：`tool.result` 帧**不带 name**，
        // 而塔看板的失效信号必须挂在**结果**帧上 —— 引擎在执行**之前**就派发 started
        //（toolExecutorService.ts:434 vs 439），只有结果帧才保证 state.json 已重写；
        // 挂在 started 上会让看板**恒滞后一次塔动作**（TowerInit 之后仍显「尚未初始化」）。
        // 故 started 记名、result 复挂，让 SessionManager 的 isTowerToolEvent 两帧都命中。
        const toolName = p.name == null ? undefined : String(p.name);
        if (toolName !== undefined && /^Tower[A-Z]/.test(toolName)) {
          this.towerToolNames.set(toolCallId, toolName);
        }
        // NotifyUser 进度更新（引擎实验面，默认关）：引擎只给 args{title?,message}，
        // **没有** display 视图 —— 不特化就会退化成「标题 NotifyUser + 入参 JSON」裸卡。
        // 这里按人读形态正名：title 作卡头、message 作正文（正文即引擎要求的
        // 「标题之外别重复」的那段），标题走 never 清洗策略保持 agent 原文。
        // 宿主无法拒绝该工具的投递（kap-server 硬编码声明 update_panel 能力），
        // 故必须在这一层兜住用户自行开启 `[experimental] notify_user` 的形态。
        if (toolName === 'NotifyUser') {
          const rawArgs = p.args;
          const notifyArgs =
            rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
              ? (rawArgs as Record<string, unknown>)
              : undefined;
          const notifyTitle = typeof notifyArgs?.title === 'string' ? notifyArgs.title.trim() : '';
          const notifyMessage = typeof notifyArgs?.message === 'string' ? notifyArgs.message.trim() : '';
          const notifyCard = buildToolCard(
            {
              turnId,
              toolCallId,
              title: notifyTitle || L('进度更新', 'Progress update'),
              toolName,
              status: 'in_progress',
              content: notifyMessage ? { text: notifyMessage } : undefined,
            },
            { cwd: this.opts.cwd, cleanTitle: 'never' },
          );
          if (notifyCard) {
            // 登记 tool.result 收卡守卫：结果帧只收状态、不写 content（见
            // notifyToolCalls 注释），否则样板回执会顶掉 message 正文。
            this.notifyToolCalls.add(toolCallId);
            this.emit(notifyCard);
          }
          return;
        }
        const card = buildToolCard(
          {
            turnId,
            toolCallId,
            title: bgWait ? this.rewriteBgWaitTitle(rawTitle) : rawTitle,
            toolName,
            toolKind: view.toolKind,
            status: 'in_progress',
            // 等待卡不产 command（它的 title 是等待文案，不是命令行）。
            content: content ? buildToolContent(content) : undefined,
            locations: view.locations,
          },
          { cwd: this.opts.cwd },
        );
        if (card) this.emit(card);
        return;
      }
      case 'tool.progress': {
        if (!fromMain) return;
        const update = (p.update ?? {}) as Json;
        const line = update.text == null ? '' : String(update.text);
        if (!line) return;
        const card = buildToolCard({
          turnId,
          toolCallId: String(p.toolCallId ?? ''),
          content: buildToolContent({ progress: { line: line.split(/\r?\n/).pop() ?? line } }),
        });
        if (card) this.emit(card);
        return;
      }
      case 'tool.result': {
        if (!fromMain) return;
        const toolCallId = String(p.toolCallId ?? '');
        // TodoList 已投射为计划面板 — 结果不出孤儿工具卡。
        if (this.planToolCalls.delete(toolCallId)) return;
        // NotifyUser 的结果帧：引擎输出恒为固定回执样板（'Update shown to the
        // user.' 等，notifyUserTool.ts 的 NOTIFY_USER_DELIVERED_OUTPUT），不是
        // 内容 —— 只收状态、不写 content，message 正文（开卡帧写入）经浅合并
        // 原样保留。顺带注销登记，回合兜底不再特殊化它。
        if (this.notifyToolCalls.delete(toolCallId)) {
          const notifyCard = buildToolCard({
            turnId,
            toolCallId,
            status: p.isError === true ? 'failed' : 'completed',
          });
          if (notifyCard) this.emit(notifyCard);
          return;
        }
        const towerToolName = this.towerToolNames.get(toolCallId);
        this.towerBackground.revoke(toolCallId, p.isError === true);
        const wasAgentCall = this.agentToolCalls.has(toolCallId);
        const text = stringifyOutput(p.output);
        // 后台派发回执里的 task_id 配对可读名（回执 description 段优先，
        // 缺省回退发起卡标题/命令行），供后续等待卡把裸 id 换成名字。
        if (text) {
          const fallbackName = this.pendingToolTitles.get(toolCallId);
          const desc = /^description:\s*(.+)$/m.exec(text)?.[1]?.trim();
          for (const m of text.matchAll(/task_id:\s*(\S+)/g)) {
            const name = desc || fallbackName;
            if (name) this.bgTaskNames.set(m[1]!, name);
          }
        }
        this.pendingToolTitles.delete(toolCallId);
        // 后台派发的 tool.result 是派发回执而非执行结果：不发原始回执文本，
        // 改发 receipt 短文案卡（UI 以「派发回执」标签正名）。命中来源有二：
        // spawned 登记的 bgReceiptToolCalls（主路径）；输出文本模式兜底
        //（防 spawned/result 时序颠倒与 AgentSwarm 后台回执未登记场景）。
        const registeredReceipt = this.bgReceiptToolCalls.delete(toolCallId);
        const isReceipt =
          p.isError !== true &&
          (registeredReceipt ||
            (wasAgentCall && text != null && /^\s*task_id\s*:/m.test(text) && /\bstatus:\s*running\b/.test(text)));
        // 必须在 receipt 提前返回之前复挂：TowerSpawn 的结果正是后台派发回执，
        // 漏掉 toolName 会让 SessionManager 只读到 spawn 前的 planned 快照。
        if (towerToolName !== undefined) this.towerToolNames.delete(toolCallId);
        if (isReceipt) {
          const taskId = text == null ? undefined : /task_id:\s*(\S+)/.exec(text)?.[1];
          const brief = taskId
            ? L(
                `已派发后台子代理，完成后自动汇报（task_id: ${taskId}）`,
                `Dispatched a background subagent — it will report back on completion (task_id: ${taskId})`,
              )
            : L('已派发后台子代理，完成后自动汇报', 'Dispatched a background subagent — it will report back on completion');
          // 已归并（视图就挂在这张父卡上）→ **不写终态**：子代理还在后台跑，卡的生命周期
          // 跟着「活儿」走（对齐 claude：派发侧刻意保持 in_progress，等子代理自己的终态帧）。
          // 写 completed 会让卡立刻转灰，而过程流随后还要往同一张卡上落 —— 那正是
          // 「灰色已完成却看不到过程」的观感来源（2026-09-21 报障）。
          // 未归并（swarm / 嵌套 / 旧引擎）→ 这张父卡没有别的收尾路径，保持原语义：
          // 回执即终态。
          const merged = [...this.subagents.values()].some((v) => v.toolCallId === toolCallId);
          const card = buildToolCard({
            turnId,
            toolCallId,
            status: merged ? 'in_progress' : 'completed',
            toolName: towerToolName,
            content: buildToolContent({ receipt: true, text: brief, ...(merged ? { background: true } : {}) }),
          });
          if (card) this.emit(card);
          // ⚠ **刻意不在这里 `agentToolCalls.delete`**：回执先于 spawned 到达的时序真实存在
          //（下方注释自证「防 spawned/result 时序颠倒」），删掉 id 会让迟到的 spawned
          // 判不出 adopt → 另开 `subagent:<id>` 卡 → 用户报障的「两张卡」原样复发
          // （对抗评审 M5）。真实结果到达那一支才删（那才是这场 Agent 调用的终态）。
          return;
        }
        this.agentToolCalls.delete(toolCallId);
        const card = buildToolCard({
          turnId,
          toolCallId,
          status: p.isError === true ? 'failed' : 'completed',
          // 塔工具名只在**结果**帧复挂（其它工具保持原状，避免无谓的卡面变化）。
          toolName: towerToolName,
          // text 可能为 undefined（stringifyOutput 对 null 输出）—— 经 buildToolContent
          // 「有值才建键」，绝不写显式 undefined：渲染层 `{...prev, ...next}` 浅合并下
          // 显式 undefined 会**擦掉**开卡帧 / 回执帧已写入的 text（本处修复的现存缺陷）。
          content: buildToolContent({ text }),
        });
        if (card) this.emit(card);
        return;
      }
      case 'turn.step.completed': {
        if (!fromMain) return;
        this.addStepUsage(p.usage as Json | undefined, { calls: 1 });
        return;
      }
      case 'agent.status.updated':
        this.onAgentStatus(p, fromMain);
        return;
      case 'event.session.work_changed': {
        const pending = String(p.pending_interaction ?? 'none');
        if (pending === 'approval') void this.pullApprovals().catch(() => undefined);
        else if (pending === 'question') void this.pullQuestions().catch(() => undefined);
        return;
      }
      // event.approval.requested / event.question.requested 在 onEvent 顶部
      // 先于子代理流路由分派（见该处注释），不在此重复。
      case 'goal.updated': {
        this.emitGoal((p.snapshot ?? null) as Json | null);
        return;
      }
      case 'prompt.completed': {
        // 对齐两个 id：active.promptId 是我方提交时的记账键（skill 回合是
        // 'skill:<name>' 这种合成键），enginePromptId 是 turn.started 帧带回来的
        // 引擎真值 —— 两者任一命中都算本回合收尾。
        if (this.active && this.matchesActivePrompt(p.promptId)) {
          this.active.resolve(String(p.reason ?? 'completed'));
        }
        return;
      }
      case 'prompt.aborted': {
        if (this.active && this.matchesActivePrompt(p.promptId)) {
          this.active.resolve('aborted');
        }
        return;
      }
      case 'compaction.started': {
        if (this.compactTurn === undefined && !this.active && !this.bgTurn) {
          // compact 与 goal 续跑同属自发回合族（stopReason='background' 收尾）——
          // 同样认领一个待接续结果（护 0，见 turn.started 分支注释）。
          this.bg.claimPending();
          this.compactTurn = ++this.turnId;
          // 本张压缩卡取新号：跨代/跨次唯一，防并进历史卡。
          // 压缩卡 id 按回合键控惰性取号（见 compactCardIdFor）。
          this.emit({ type: 'turn.started', turnId: this.compactTurn });
          this.emit({ type: 'session.status', status: 'running' });
          // 进度反馈走完成态工具行而非 text.delta：正文会触发 trackTurnText
          // 懒重置，压缩回合若插在赛马两次交接之间会把 transcript 洗成压缩
          // 提示文本；completed 态不进重置分支，完成时同 id 合并刷新标题。
          const card = buildToolCard(
            {
              turnId: this.compactTurn,
              toolCallId: this.compactCardIdFor(),
              title: L('正在压缩上下文…', 'Compacting context…'),
              toolKind: 'compact',
              status: 'in_progress',
            },
            { cwd: this.opts.cwd },
          );
          if (card) this.emit(card);
        }
        return;
      }
      case 'compaction.completed': {
        const r = (p.result ?? {}) as Json;
        const before = Number(r.tokensBefore ?? 0);
        const after = Number(r.tokensAfter ?? 0);
        const size = this.lastCtx?.size;
        if (this.compactTurn !== undefined) {
          // 同 id 合并刷新「正在压缩…」行 — 见 compaction.started 的 transcript 注释。
          const t = formatCompactionTitle(before, after, size, false);
          const card = buildToolCard(
            {
              turnId: this.compactTurn,
              toolCallId: this.compactCardIdFor(),
              title: L(t.zh, t.en),
              toolKind: 'compact',
              status: 'completed',
            },
            { cwd: this.opts.cwd },
          );
          if (card) this.emit(card);
          this.emit({ type: 'turn.ended', turnId: this.compactTurn, stopReason: 'background', backgroundKind: 'compact', backgroundPending: this.hasBackgroundPending() });
          this.compactTurn = undefined;
          // （id 按回合键控，无需手工复位）
          // 合成回合收尾：同清在途转录节流定时器。
          this.cancelSubagentCoalescers();
          if (!this.active && !this.bgTurn && !this.terminatedByEngine) {
            this.emit({ type: 'session.status', status: 'idle' });
          }
        } else if (this.active) {
          // 引擎内部压缩（活跃回合内发生，无合成回合）：完成态工具行提示 ——
          // completed 不进 trackTurnText 重置分支，赛马 transcript 无损；
          // 进行中状态不发（in_progress 会触发重置）。
          const t = formatCompactionTitle(before, after, size, true);
          const card = buildToolCard(
            {
              turnId: this.turnId,
              toolCallId: syntheticCardId('kap-compact'),
              title: L(t.zh, t.en),
              toolKind: 'compact',
              status: 'completed',
            },
            { cwd: this.opts.cwd },
          );
          if (card) this.emit(card);
        }
        void this.refreshStatus().catch(() => undefined);
        return;
      }
      case 'compaction.blocked':
      case 'compaction.cancelled': {
        if (this.compactTurn !== undefined) {
          // 压缩未执行/被取消：按 background 收尾（'cancelled' 会被 chatStore
          // 当「用户点停止」抑制队列派发 —— 引擎端取消不该背这个语义）。
          const card = buildToolCard(
            {
              turnId: this.compactTurn,
              toolCallId: this.compactCardIdFor(),
              title: L('上下文压缩未执行（引擎端取消）', 'Context compaction was not performed (cancelled engine-side)'),
              toolKind: 'other',
              status: 'completed',
            },
            { cwd: this.opts.cwd },
          );
          if (card) this.emit(card);
          this.emit({ type: 'turn.ended', turnId: this.compactTurn, stopReason: 'background', backgroundKind: 'compact', backgroundPending: this.hasBackgroundPending() });
          this.compactTurn = undefined;
          // （id 按回合键控，无需手工复位）
          // 合成回合收尾：同清在途转录节流定时器。
          this.cancelSubagentCoalescers();
          if (!this.active && !this.bgTurn && !this.terminatedByEngine) {
            this.emit({ type: 'session.status', status: 'idle' });
          }
        } else if (type === 'compaction.blocked') {
          // 无合成回合（多因回合进行中）：手动压缩竞态下原本毫无反馈 —— 显性化。
          this.emit({ type: 'error', source: 'engine', message: L('压缩未执行：引擎正忙或上下文不足', 'Compaction not performed: engine busy or insufficient context') });
        }
        return;
      }
      case 'error': {
        const code = String(p.code ?? '');
        this.emit({
          type: 'error',
          turnId,
          source: code.startsWith('provider.') ? 'provider' : 'engine',
          message: String(p.message ?? (code || L('未知错误', 'Unknown error'))),
          quotaExhausted: code.includes('rate_limit') || code.includes('quota'),
        });
        return;
      }
      default:
        if (!KNOWN_IGNORED_EVENTS.has(type)) {
          compatAudit.record('kimi', 'unknown-event', `kap:${type}`, p);
        }
    }
  }

  /** agent.status.updated（volatile）：上下文水位 / 模型 / 模式热同步 +
   *  awaiting_approval 内嵌审批直达（比 work_changed → 拉取快一拍）。 */
  private onAgentStatus(p: Json, fromMain: boolean): void {
    if (!fromMain) return;
    const used = p.contextTokens == null ? undefined : Number(p.contextTokens);
    const size = p.maxContextTokens == null ? undefined : Number(p.maxContextTokens);
    if (used !== undefined && size !== undefined && (this.lastCtx?.used !== used || this.lastCtx?.size !== size)) {
      this.lastCtx = { used, size };
      this.emit({ type: 'usage.update', used, size });
    }
    const model = p.model == null ? '' : String(p.model);
    if (model && model !== this.curModel) {
      this.curModel = model;
      this.emitModels(model);
    }
    if (p.permission != null || p.planMode != null) {
      this.syncModeFromEngine({
        perm: p.permission != null ? mapKapPerm(String(p.permission)) : undefined,
        plan: p.planMode != null ? p.planMode === true : undefined,
      });
    }
    // swarm 回声：含引擎自发退出（auto-exit）与他端/旧版状态变化；
    // 2.3.2+ 只能由用户显式开启，模型不能自行调用 AgentSwarm 进入。
    if (p.swarmMode != null && (p.swarmMode === true) !== this.curSwarm) {
      this.curSwarm = p.swarmMode === true;
      this.emit({ type: 'swarm.update', active: this.curSwarm });
    }
    // 塔回声：含引擎自发退出（foreign-reconcile 让位给别的会话 / takeover 接管）。
    if (p.towerMode != null && (p.towerMode === true) !== this.curTower) {
      this.curTower = p.towerMode === true;
      this.emit({ type: 'tower.update', active: this.curTower });
    }
    const phase = p.phase as Json | undefined;
    if (phase?.kind === 'awaiting_approval') {
      // phase 里的 `approval` 只有 `{approvalId, toolCallId}`（引擎 legacyStatus.ts
      // 核实，camelCase；0.36→HEAD 一贯）——**不含** tool_name/action/
      // tool_input_display，出卡所需的字段一个都没有，故这里只把它当「有审批在等」
      // 的信号去拉全量列表。真正的推送通道是 `event.approval.requested`
      //（载荷 = toWireApproval 全量），见 onEvent 对应分支。
      // 旧代码按 `approval_id` 判定并直接把 phase 片段当 REST 项用：键名错（恒不命中）
      // + 形状错（即便命中也会出一张空标题卡），两个 bug 叠在一起正好互相掩盖。
      void this.pullApprovals().catch(() => undefined);
    }
  }

  // -------------------------------------------------- subagent 可视化
  // spawned 开卡，自身流（assistant/thinking/工具）节流成卡内进度行，
  // completed/failed 收卡带结果摘要。复用 omp 子代理的 progress 卡机制。
  // 卡的锚点分两类：前台单个 Agent 调用派生的子代理归并进父工具卡（一个
  // 子代理一张卡，标题从「子代理 explore」升级为「explore · 任务描述」）；
  // swarm 成员 / 后台 / 嵌套子代理各开独立的 subagent:<id> 任务卡（TUI
  // 网格的桌面等价物）。归并判定详见 spawned 分支注释。

  private onSubagentLifecycle(type: string, p: Json): void {
    // id 取 `subagentId`，**缺席时回退 `agentId`**：两者同为视图键（本文件 `onEvent`
    // 的子代理流路由就用 `agentId` 查同一张表）。若某版本终态帧只带 `agentId`，
    // 只认 `subagentId` 会让终态帧静默丢弃 → 卡永不收敛（对抗评审 S5）。
    const id = String(p.subagentId ?? p.agentId ?? '');
    if (!id) return;
    const turnId = this.currentTurn();
    if (type === 'subagent.spawned') {
      const idx = p.swarmIndex == null ? undefined : Number(p.swarmIndex);
      // 塔 worker/reviewer 的 subagentName 恒为引擎内部 profile slug `tower-worker`
      //（mirrorAgentRun.emitAgentRunSpawned 把 profileName 直接当 subagentName 下发），
      // 而 description 恰好是塔自己拼的可读标识 —— worker 为 `${missionId} ${name}: ${title}`、
      // reviewer 为 `${missionId} review: ${target}`（两版引擎一致，已 git show 对账）。
      // 故此处只把内部 slug 换成可读词，mission id / 成员名 / 标题三样原样保留，
      // 让塔的成员卡在对话流里可读、且与行条看板的 mission id 对得上。
      const rawName = String(p.subagentName ?? L('子代理', 'subagent'));
      // 塔的 worker/reviewer 在对话流里显示为「塔任务 · <mission id> <名字>: <标题>」。
      // ⚠ 「在跑几个」**不从这里数**：卡标题经 `L()` 本地化，按字面量匹配会在
      // 另一种语言下恒为 0。实时计数由 `towerBackground` 经 `tower.members` 投影。
      const name = rawName === TOWER_WORKER_PROFILE ? L('塔任务', 'Tower task') : rawName;
      const desc = p.description == null ? '' : String(p.description);
      const parentTc = String(p.parentToolCallId ?? '');
      // 引擎先 emitAgentRunSpawned、后 registerTask；后台账本必须在 spawned 当场入账。
      const spawnResult = this.towerBackground.spawn({
        agentId: id,
        profile: rawName,
        parentToolCallId: parentTc,
        runInBackground: p.runInBackground === true,
        title: desc || name,
      });
      if (spawnResult === 'duplicate') return;
      const spawnAccepted = spawnResult === 'accepted';
      const title = `${idx == null ? '' : `#${String(idx + 1).padStart(2, '0')} `}${name}${desc ? ` · ${desc}` : ''}`;
      // 归并：前台、非 swarm 成员的子代理与发起它的 Agent 工具卡是同一件事
      // （spawned 携 parentToolCallId 直指父调用，时序上必在 tool.result 之前）。
      // 锚到父工具卡后，这条 upsert 只升级标题（子代理 explore → explore · 任务
      // 描述），进度行、终态摘要、tool.result 全文此后都落在同一张卡上。
      // 保持独立卡的情形：后台子代理（tool.result 先行返回 task 回执，子代理仍
      // 长跑，收编会让已完结的卡复活）、swarm 成员（N 子代理共享同一
      // parentToolCallId，需各自一卡）、嵌套子代理（父调用在另一子代理内部，
      // 主时间线无此卡）、旧引擎（spawned 无 parentToolCallId）。
      // 后台派发登记（与 adopt 判定无关）：父工具调用的 tool.result 是派发
      // 回执而非执行结果，届时改发 receipt 短文案卡（见 tool.result 分支）。
      if (spawnAccepted && p.runInBackground === true && parentTc !== '') this.bgReceiptToolCalls.add(parentTc);
      // 归并（adopt）：前台与**后台**派发都归并到发起它的 Agent 工具卡 —— 一个子代理
      // **一张卡**（派发 → 后台运行中 → 过程流 → 结果），与 claude 的形态对齐（claude 的
      // 卡 key 就是 Agent 工具调用 id，转发帧的 `parent_tool_use_id` 正是它）。
      // 此前把后台排除在外，同一次派发裂成两张卡（父卡「派发回执」立刻变灰 +
      // `subagent:<agentId>` 执行卡），用户读成「两个 subagent」（2026-09-21 报障）。
      // 仍各自一卡的例外（注释里论证过，保持独立）：swarm 成员（N 子代理共享同一
      // parentToolCallId）、嵌套子代理（父调用在另一子代理内部，主时间线无此卡）、
      // 旧引擎（spawned 无 parentToolCallId）。
      // 同一父卡已有打开视图时不再归并（引擎内部重试 / 漏标 swarmIndex 的旧引擎可能让
      // 一个 Agent 调用派生两个子代理）—— 否则两个子代理往同一张卡上写，先完成的那个
      // 就把卡收成终态、后一个的过程流继续往上盖（对抗评审 S1）。
      const parentTaken = parentTc !== '' && [...this.subagents.values()].some((v) => v.toolCallId === parentTc);
      const adopt = idx == null && parentTc !== '' && !parentTaken && this.agentToolCalls.has(parentTc);
      const toolCallId = adopt ? parentTc : `subagent:${id}`;
      const view: SubagentView = {
        toolCallId,
        title,
        // 子代理模型（spawned 帧自报）——子代理的 token 按它分账；缺席时由统计侧
        // 残差规则归到行模型，绝不丢账。
        ...(p.model == null ? {} : { model: String(p.model) }),
        stream: new SubagentStream({
          emit: (frame) => this.emitSubagentProgress(toolCallId, frame),
        }),
      };
      if (spawnAccepted) {
        this.subagents.set(id, view);
      } else {
        this.subagents.get(id)?.stream.close();
        this.subagents.delete(id);
      }
      // 归并成功即摘掉 agentToolCalls 条目：它的使命（供 adopt 判定）已完成，留着会让
      // 后台派发的条目在会话生命周期里只增不减（后台派发的回执就是该 toolCallId 唯一的
      // `tool.result`，"真实结果支路"永远不会替它清；对抗评审次2）。
      // 代价（有意接受，与 references/03-subagent.md 同步）：视图存活期内同一父卡的第二个
      // 子代理由 `parentTaken` 挡住；视图**终态收卡删除后**（引擎内部重试）本行已摘掉的条目
      // 使 `adopt` 为 false → 重试**另开一张独立卡**。重试是新的执行，另开卡不谎报；换来的是
      // 不必为「重新归并」把条目永久留存（那正是次2 要消灭的无界增长）。
      if (adopt) this.agentToolCalls.delete(parentTc);
      // 未被失败回执提前判死的卡，终态由后续 subagent.completed/failed 驱动。
      const card = buildToolCard(
        {
          turnId,
          toolCallId: view.toolCallId,
          title,
          toolName: 'subagent',
          toolKind: 'task',
          status: spawnAccepted ? 'in_progress' : 'canceled',
          // background 三态：**后台派发一律 true**（不论是否归并 —— 它跨回合存活，
          // turn.ended 兜底据此不收它，等子代理自己的终态帧）；其余独立卡（swarm /
          // 嵌套 / 旧引擎）也 true；前台归并卡与父调用同生命周期，不建键。
          content: buildToolContent({
            subagent:
              p.model == null && rawName !== TOWER_WORKER_PROFILE
                ? undefined
                : {
                    ...(p.model == null ? {} : { model: String(p.model) }),
                    ...(rawName === TOWER_WORKER_PROFILE ? { agentType: rawName } : {}),
                  },
            background: spawnAccepted ? (p.runInBackground === true || !adopt ? true : undefined) : false,
          }),
        },
        { cwd: this.opts.cwd },
      );
      if (card) this.emit(card);
      return;
    }
    const view = this.subagents.get(id);
    if (!view) return;
    if (type === 'subagent.started') return; // spawned 已开卡
    if (type === 'subagent.suspended') {
      view.stream.setLine(`${L('已挂起：', 'Suspended: ')}${String(p.reason ?? '')}`, { force: true });
      return;
    }
    // 终态：completed / failed / cancelled — 先强制冲刷在途正文尾条（绝不丢最后一截），
    // 再清进度行 / 转录节流定时器、收卡。共享件的 `close()` 就是这个次序。
    view.stream.close();
    this.subagents.delete(id);
    // 塔成员台账减记（终态 = 不再在跑；条目保留以便「共 N 个」仍有总数）。
    this.towerBackground.settleMember(id);
    // 三态终态映射：cancelled 的载荷只有 `subagentId`（无 error/resultSummary），
    // 故它没有正文可落 —— 状态位本身就是全部信息（用户中止或引擎取消）。
    const terminal: ToolCallStatus =
      type === 'subagent.completed' ? 'completed' : type === 'subagent.failed' ? 'failed' : 'canceled';
    // 子代理的 token 消耗也是真实成本 — 并入当前回合统计。
    // 逐步 usage 已入账的（usageSteps>0）跳过终态 cumulative，防双计；
    // 终态 usage 不含调用次数，calls 无法回补，保持不增。
    if (!(view.usageSteps ?? 0)) this.addStepUsage(p.usage as Json | undefined, { model: view.model });
    const summary =
      type === 'subagent.completed'
        ? String(p.resultSummary ?? '')
        : type === 'subagent.failed'
          ? String(p.error ?? '')
          : '';
    const card = buildToolCard({
      turnId,
      toolCallId: view.toolCallId,
      status: terminal,
      // 空摘要不建 content 键（buildToolContent 对「无任何有值入参」返回 undefined）。
      content: buildToolContent({
        text: summary ? (summary.length > 2000 ? `${summary.slice(0, 2000)}…` : summary) : undefined,
        // **显式翻回**：归并卡在派发期挂过 `receipt:true`（渲染层据此显示「派发回执」），
        // 终态到了必须写 false 才能把标签正名为「结果摘要」—— 三态语义见 toolCard 注释
        //（漏了会让卡永远挂着回执徽标）。
        receipt: false,
        // 后台派发收尾即「不再后台运行」：显式翻回，避免「后台运行中」徽标滞留。
        background: false,
      }),
    });
    if (card) this.emit(card);
  }

  /** 子代理自身的事件流（按 agentId 路由到这）→ 卡内进度行 + 完整过程流。
   *  进度行（节流摘要）保持原样；transcript 是新增的全量过程流，展开后按主对话
   *  同款管线渲染（思考/正文/工具入参/工具结果全留，旧实现把 tool.result 当噪音丢了）。 */
  private onSubagentStream(type: string, p: Json, view: SubagentView): void {
    if (type === 'assistant.delta' || type === 'thinking.delta') {
      const delta = String(p.delta ?? '');
      // 正文/思考：条目续写、8KB 封顶、进度行推导（从正文尾缓冲取末行）、尾沿节流
      // 全在共享件里；本处只决定「这是哪一种」。
      view.stream.pushText(delta, { kind: type === 'assistant.delta' ? 'text' : 'think' });
      return;
    }
    if (type === 'tool.call.started') {
      // 子代理的 TodoList 写：v2 清单会话级共享（写入 main 代理的 wire），
      // 同样投射计划面板；不进子代理进度行。
      if (String(p.name ?? '') === 'TodoList') {
        const todos = (p.args as Json | undefined)?.todos;
        if (Array.isArray(todos)) {
          this.emit({ type: 'plan.update', turnId: this.currentTurn(), entries: mapTodoEntries(todos) ?? [] });
        }
        return;
      }
      const summary = displaySummary(p.display) || String(p.name ?? '');
      if (summary) view.stream.setLine(`⚙ ${summary}`, { force: true });
      // 工具调用打断正文：行源缓冲一并清掉，否则下一条正文会从上一段末尾推导出陈旧行。
      view.stream.clearLineSource();
      // 工具调用开新条目：入参原文 + 引擎自报的 toolKind（复用 displayView 口径）。
      // 入参**不计大小全文**传入（2026-09-23 用户要求数据层去截断；旧口径
      // truncateMiddle 到 2000 已废。共享件本就不截工具文本）。
      view.stream.pushToolCall({
        text: String(p.name ?? 'tool'),
        input: p.args == null ? '' : JSON.stringify(p.args),
        toolCallId: p.toolCallId == null ? undefined : String(p.toolCallId),
        toolKind: displayView(p.display as Json | undefined).toolKind ?? 'other',
      });
      return;
    }
    if (type === 'tool.result') {
      // 工具结果原文 —— 旧实现注释为「噪音」整条丢弃，展开视图里它是关键内容。
      view.stream.pushToolResult({
        text: String(p.name ?? ''),
        output: String(p.output ?? ''),
        toolCallId: p.toolCallId == null ? undefined : String(p.toolCallId),
        ok: p.isError !== true,
      });
      return;
    }
    if (type === 'turn.step.completed') {
      // 子代理逐步 usage 并入回合统计（真实 API 成本）—— 与主 agent 同一条
      // 三桶映射，防双计的 `usageSteps` 台账留在本处（子代理视图的知识）。
      const u = p.usage as Json | undefined;
      if (u) {
        this.addStepUsage(u, { calls: 1, model: view.model });
        view.usageSteps = (view.usageSteps ?? 0) + 1;
      }
    }
    // 其余（turn.* 等）不进卡 — 噪音。
  }

  /** 一帧卡内进度下发（进度行恒带，transcript 为增量条目）。共享件把
   *  「先冲刷尾条再落结构事件」的时序与「行不被冲空」都定死在内部。 */
  private emitSubagentProgress(toolCallId: string, frame: SubagentProgressFrame): void {
    const card = buildToolCard({
      turnId: this.currentTurn(),
      toolCallId,
      content: buildToolContent({ progress: frame }),
    });
    if (card) this.emit(card);
  }

  /** 回合收尾：清掉在途的转录节流定时器。定时器只负责补发尾条，条目与其最新
   *  文本始终在流里 —— 后续任一事件或子代理终态 flush 都会照常重发，
   *  此处只防陈旧定时器跨回合再补一枪；卡本身不随回合销毁（后台子代理跨回合）。 */
  private cancelSubagentCoalescers(): void {
    for (const view of this.subagents.values()) view.stream.cancel();
  }

  /** 「Waiting up to Ns for task <id>」等待卡标题改写：后台任务 id 已登记
   *  可读名（bgTaskNames）时换成名字，未登记保持原标题。 */
  private rewriteBgWaitTitle(title: string): string {
    const m = BG_WAIT_TITLE_RE.exec(title);
    if (!m) return title;
    const name = this.bgTaskNames.get(m[1]!.replace(/[.,;:]$/, ''));
    if (!name) return title;
    return L(`等待后台任务：${name}`, `Waiting for background task: ${name}`);
  }


  // -------------------------------------------------- 后台任务挂起账本
  // background.task.*（KAP 精确链路）→ 共享账本（`../backgroundLedger`）的存活 /
  // 待接续计数；「消停」判定与完成语义延迟的契约见 types.ts background.status /
  // turn.ended.backgroundPending。普通任务沿用引擎事件唯一性与终态下溢补偿；
  // 塔另有 spawned 提前帧，必须按本次执行的 key 配对，避免提前入账后双计。

  /** started → register（alive+1）；terminated → settle（alive−1，已为 0 也照记
   *  pending —— 引擎重启遗留的幽灵任务等 terminated 没有对应 started，事件本身
   *  就是「有任务存在过」的证据）。计数变化由账本各自广播快照。 */
  private onBackgroundTask(type: string, p: Json): void {
    const info = (p.info ?? {}) as Json;
    const title = info.description == null ? undefined : String(info.description);
    const taskId = info.taskId == null ? '' : String(info.taskId);
    const towerHandled = this.towerBackground.handleTask(type, info, title);
    if (type === 'background.task.started') {
      if (!towerHandled) this.bg.register();
      // taskId → description，等待卡标题据此把裸 id 换成可读名。
      if (taskId && title !== undefined) this.bgTaskNames.set(taskId, title);
      return;
    }
    if (!towerHandled) this.bg.settle({ title, onUnderflow: 'compensate' });
  }

  /** 账本归零并广播 reset 自愈渲染层（rollback 只发 reset，无发 terminated 的能力
   * —— 回滚不得播完成公告）。调用点（全部是「断线窗口事件已不可重放」的判据）：
   * 首次附着的 ack / 游标续订 ack 判出换代（epoch 不同或缺 epoch 保守）/
   * resync_required（durable 断档）。
   *
   * 塔成员台账同属「事件代际」：断线窗口可能已丢 spawned/终态帧，旧计数不再可信
   *（引擎重连后若塔仍在跑，后续 subagent 事件会重建；已终结的不会重复上报），
   * 故一并归零并广播 —— 宁可暂时少计（下次事件即修正），绝不多计（卡死假态）。 */
  private resetBackgroundLedger(): void {
    this.towerBackground.reset();
  }

  /** 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 已完成待接续）。 */
  private hasBackgroundPending(): boolean {
    return this.bg.hasPending();
  }

  // -------------------------------------------------------------- helpers

  /** 事件携带的引擎 prompt id 是否属于当前在途回合：我方记账键（prompt 提交时的
   *  prompt_id；skill 回合是 'skill:<name>' 合成键）与 turn.started 帧带回来的引擎
   *  真值（enginePromptId）任一命中即算 —— skill 回合的 REST 回包不回传 prompt_id，
   *  少了这条通道就只能干等 turn.ended（而那一帧可能整帧丢失，见 turn.ended 注释）。 */
  private matchesActivePrompt(rawPromptId: unknown): boolean {
    const pid = rawPromptId == null ? '' : String(rawPromptId);
    if (!pid) return false;
    if (pid === this.active?.promptId) return true;
    return this.active?.enginePromptId !== undefined && pid === this.active.enginePromptId;
  }

  private currentTurn(): number {
    return this.active?.localTurn ?? this.bgTurn?.localTurn ?? this.compactTurn ?? this.turnId;
  }

  private async refreshCatalog(force = false): Promise<void> {
    // 目录走宿主共享缓存（server 级、与会话无关；解析与档位合成也在宿主侧收口）：
    // 远端目录水合读的是同一份，免每会话各拉一次。force = 全局目录变更/重连时
    // 绕过 60s TTL（宿主侧 single-flight，N 个适配器只发一次 GET）。
    this.catalogEntries = await this.opts.host.fetchModelCatalog(force);
    this.modelCatalog = this.catalogEntries.map((e) => e.model);
  }

  /** `models.update` 的唯一出口 —— `catalog` 必须与 `available` 同帧下发：
   *  三处调用点各自拼装的话，漏带目录的那条路径会让选择器退回裸技术 id。 */
  private emitModels(current: string): void {
    this.emit({ type: 'models.update', current, available: this.modelCatalog, catalog: this.catalogEntries });
  }

  /** skill 目录 → 斜杠菜单（commands.update，与 ACP available_commands 同位）
   *  + 本地拦截表（/name 命中则走 :activate 而非当普通正文）。 */
  private async refreshSkills(): Promise<void> {
    const data = await this.api<Json>('GET', `/sessions/${this.sessionId}/skills`);
    const skills = (Array.isArray(data.skills) ? data.skills : []) as Json[];
    // 拦截表统一小写（引擎 normalizeSkillName 小写不敏感；prompt 拦截处同小写比对）。
    this.skillNames = new Set(skills.map((s) => String(s.name ?? '').toLowerCase()).filter(Boolean));
    this.emit({
      type: 'commands.update',
      commands: [
        { name: 'compact', description: L('压缩上下文（原生 API）', 'Compact context (native API)') },
        ...skills.map((s) => ({
          name: String(s.name ?? ''),
          description: s.description == null ? undefined : String(s.description),
        })),
      ],
    });
  }

  /** 本回合压缩卡 id（起跑/完成/取消同 id 配对；换回合重新取号）。 */
  private compactCardIdFor(): string {
    const turnId = this.compactTurn ?? this.turnId;
    if (this.compactCardId?.turnId !== turnId) {
      this.compactCardId = { turnId, id: syntheticCardId('kap-compact') };
    }
    return this.compactCardId.id;
  }

  private async refreshStatus(): Promise<void> {
    const s = await this.api<Json>('GET', `/sessions/${this.sessionId}/status`);
    this.curModel = s.model == null ? this.curModel : String(s.model);
    this.emitModels(this.curModel);
    const reported = {
      perm: s.permission != null ? mapKapPerm(String(s.permission)) : undefined,
      plan: s.plan_mode != null ? s.plan_mode === true : undefined,
    };
    // 初次水合无条件广播一次锚定 UI（值 = 防降级后的权威档）。
    if (!this.syncModeFromEngine(reported)) {
      this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    }
    this.curSwarm = s.swarm_mode === true;
    this.emit({ type: 'swarm.update', active: this.curSwarm });
    // 塔水合：重连/懒唤醒/冷启动后行条复位（状态类推送必须有一条补拉通道，
    // 否则切会话/重连即丢行条 —— 与影子 git 判拒同教训）。
    this.curTower = s.tower_mode === true;
    this.emit({ type: 'tower.update', active: this.curTower });
    // 塔成员计数同属「状态类推送」——**必须有补拉**（F4）：`tower.members` 只在计数
    // **变化**时发，而塔成员的存活期可能横跨整个重连窗口；不在这里补一发，桌面端
    // 重连/重载后「N 在跑」归 0 而手机端（有 runtime 回落）显示正确 ⇒ 双端口径分裂。
    // 强制广播（跳过去重）：水合语义是「把权威值重新告诉 UI」，
    // 渲染层可能刚重启、内存里并没有这个值。
    this.towerBackground.refreshMembers();
    const used = Number(s.context_tokens ?? 0);
    const size = Number(s.max_context_tokens ?? 0);
    if (size > 0) {
      this.lastCtx = { used, size };
      this.emit({ type: 'usage.update', used, size });
    }
    // 活跃 goal（重连/懒唤醒后 GoalBar 复位）。
    const goal = await this.api<Json | null>('GET', `/sessions/${this.sessionId}/goal`).catch(() => null);
    if (goal) this.emitGoal(goal);
  }

  /** 附件装配：图片默认内联 base64（KAP image 块）；会撑破
   *  KAP_INLINE_BUDGET（kap-server fastify 默认 1MiB JSON body 上限，超限
   *  50001 整回合拒收）的图片改走 POST /files 真上传 + {kind:'file', file_id}
   *  引用 —— 服务端 resolvePromptMediaFiles 对 file 引用与内联 base64 走同一条
   *  compressImageForModel 管线（同模型限额、同原件留存），模型收到的像素完全
   *  一致、零精度损失，而 multipart 通道上限 50MB 远高于 1MiB。其余文件同样经
   *  POST /files 上传进模型附件通道；上传/读取失败退化为路径附注
   *（kimi 文件工具接受绝对路径，兜底不丢信息）。 */
  private async buildContent(text: string, attachments?: string[]): Promise<Json[]> {
    const blocks: Json[] = [];
    const notes: string[] = [];
    const bodyText = await this.spillOversizedText(text);
    let remaining = KAP_INLINE_BUDGET - Buffer.byteLength(bodyText, 'utf8') - BLOCK_OVERHEAD;
    for (const path of attachments ?? []) {
      const mime = inlineImageMime(path);
      if (mime) {
        let bytes: Buffer | undefined;
        try {
          bytes = readFileSync(path);
        } catch {
          /* 读失败 → 退化路径附注 */
        }
        if (bytes) {
          const inlineCost = Math.ceil((bytes.length * 4) / 3) + BLOCK_OVERHEAD;
          if (inlineCost <= remaining) {
            blocks.push({
              type: 'image',
              source: { kind: 'base64', media_type: mime, data: bytes.toString('base64') },
            });
            remaining -= inlineCost;
            continue;
          }
          // 大图不占 JSON body 配额：上传后按 file_id 引用（见函数头注释）。
          try {
            const meta = await this.uploadFile(path);
            const block: Json = { type: 'image', source: { kind: 'file', file_id: meta.id } };
            blocks.push(block);
            remaining -= JSON.stringify(block).length;
            log.debug('engine.kimi', 'image over KAP inline budget — sent as uploaded file ref', {
              kb: Math.ceil(bytes.length / 1024),
              name: basename(path),
            });
            continue;
          } catch (err) {
            compatAudit.record('kimi', 'rejected-method', 'kap files upload', errorMessage(err));
          }
        }
      } else {
        try {
          const meta = await this.uploadFile(path);
          const block: Json = {
            type: 'file',
            file_id: meta.id,
            name: meta.name,
            media_type: meta.media_type,
            size: meta.size,
          };
          blocks.push(block);
          remaining -= JSON.stringify(block).length;
          continue;
        } catch (err) {
          compatAudit.record('kimi', 'rejected-method', 'kap files upload', errorMessage(err));
        }
      }
      notes.push(`[附件] ${path}`);
    }
    const fullText = notes.length ? `${bodyText}\n\n${notes.join('\n')}` : bodyText;
    // 空文本也要保留 text 块 —— KAP content 有 min(1) 校验；纯附件消息没有
    // text 块曾被 kimi ACP / codex 侧拒收（Internal error / 400），不省这一块。
    if (fullText.trim() || blocks.length === 0) blocks.unshift({ type: 'text', text: fullText });
    return blocks;
  }

  /** 正文本身超配额（粘贴大段日志等）：整体落盘临时文件、正文换成读取指引 ——
   *  kimi 读文件工具支持绝对路径 + 分页（FS_READ_MAX_BYTES 10MB/页），信息零损失；
   *  直接硬发只会被 50001 整回合拒收。写盘失败按原文发，让服务端错误如实暴露。 */
  private async spillOversizedText(text: string): Promise<string> {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= KAP_INLINE_BUDGET - BLOCK_OVERHEAD) return text;
    let file: string;
    try {
      const dir = join(tmpdir(), 'cyberslots-kap-payloads');
      await mkdir(dir, { recursive: true });
      this.sweepPayloadDir(dir);
      file = join(dir, `prompt-${Date.now()}-${randomUUID().slice(0, 8)}.txt`);
      await writeFile(file, text, 'utf8');
    } catch {
      // 写盘失败按原文发，让服务端错误如实暴露。
      return text;
    }
    const kb = Math.ceil(bytes / 1024);
    log.info('engine.kimi', 'prompt text over KAP inline budget — spilled to file', { kb, path: file });
    return L(
      `【完整消息已写入本地文件】本条消息约 ${kb}KB，超出 kimi 单条消息上限。请先用读取文件工具完整阅读 ${file}（内容较长时务必分页读完），再严格按其中的要求执行。`,
      `[Full message written to a local file] This message (~${kb}KB) exceeds kimi's per-message limit. Read ${file} in full with the file-read tool first (page through to the end), then follow its instructions.`,
    );
  }

  private payloadSwept = false;

  /** payload 临时目录过期清扫（每实例一次，fire-and-forget；文件名内嵌时间戳）。 */
  private sweepPayloadDir(dir: string): void {
    if (this.payloadSwept) return;
    this.payloadSwept = true;
    const cutoff = Date.now() - PAYLOAD_RETENTION_MS;
    void (async () => {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const ts = Number(/^prompt-(\d+)-/.exec(name)?.[1]);
        if (ts && ts < cutoff) await rm(join(dir, name), { force: true }).catch(() => undefined);
      }
    })().catch(() => undefined);
  }

  /** multipart 上传（字段名 file，@fastify/multipart 单文件）→ FileMeta
   *  {id,name,media_type,size}；不走 api()（那边强制 JSON content-type）。 */
  private async uploadFile(
    path: string,
  ): Promise<{ id: string; name: string; media_type: string; size: number }> {
    const info = this.requireServer();
    const bytes = readFileSync(path);
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type: guessMime(path) }), basename(path));
    const res = await fetch(`${info.origin}/api/v1/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.token}` },
      body: fd,
    });
    const env = (await res.json()) as { code?: number; msg?: string; data?: Json };
    if (env.code !== 0 || !env.data) {
      throw new Error(`KAP POST /files → ${env.msg ?? `HTTP ${res.status}`} (code ${env.code ?? res.status})`);
    }
    const d = env.data;
    return {
      id: String(d.id ?? ''),
      name: String(d.name ?? basename(path)),
      media_type: String(d.media_type ?? 'application/octet-stream'),
      size: Number(d.size ?? bytes.length),
    };
  }

  /** REST 请求 + 信封解包（{code,msg,data,request_id,details}，code 0 = 成功）。 */
  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const info = this.requireServer();
    const res = await fetch(`${info.origin}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${info.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let env: { code?: number; msg?: string; data?: unknown; request_id?: string; details?: unknown };
    try {
      env = (await res.json()) as typeof env;
    } catch {
      throw new KapApiError(
        res.status,
        L(`HTTP ${res.status}（非 JSON 响应）`, `HTTP ${res.status} (non-JSON response)`),
        method,
        path,
        res.status,
      );
    }
    if (env.code !== 0) throw kapErrorFromEnvelope(env, method, path, res.status);
    return env.data as T;
  }

  /** 40931 会话占用重试（1s/2s/4s，带抖动由调用方按需注入）。
   *  **只用于可安全重放的请求**：prompt / compact / fork。
   *  skill `:activate` 不在此列 —— recordActivation 先落 SkillActivated 再
   *  loop.submit，重试会留下重复激活标记；goal resume 也不在此列 —— 服务端
   *  已应用生命周期并发出 GoalUpdate/GoalUpdated 后才抛 40931，重试会重放
   *  生命周期事件；40932 也绝不重试。 */
  private async apiRetry<T>(
    method: string,
    path: string,
    body?: unknown,
    delaysMs: readonly number[] = OCCUPIED_RETRY_DELAYS_MS,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await this.api<T>(method, path, body);
      } catch (err) {
        const delay = delaysMs[attempt];
        if (!isKapApiError(err) || !err.occupied || delay === undefined) throw err;
        log.warn('engine.kimi', 'kap session occupied — backing off', {
          sessionId: this.sessionId,
          method,
          path,
          attempt: attempt + 1,
          delayMs: delay,
          holder: err.holderLabel(),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        attempt += 1;
      }
    }
  }

  /** 40931/40932 → 用户可见错误事件（prompt / runSkill / compact / fork /
   *  controlGoal 的出口）。其它错误回退既有 classifyError/errorMessage。 */
  private emitApiError(err: unknown, turnId?: number): void {
    if (isKapApiError(err) && (err.occupied || err.stale)) {
      if (err.occupied) {
        const holder = err.holderLabel();
        this.emit({
          type: 'error',
          turnId,
          source: 'engine',
          code: 'session-occupied',
          transient: false,
          message: L(
            `会话正被另一个 Kimi Code 进程占用${holder ? `（${holder}）` : ''}，请等对方空闲后重试；确认对方已退出可接管会话。`,
            `This session is in use by another Kimi Code process${holder ? ` (${holder})` : ''}. Retry after it goes idle, or take over if that process has exited.`,
          ),
        });
      } else {
        this.emit({
          type: 'error',
          turnId,
          source: 'engine',
          code: 'session-stale',
          transient: false,
          message: L(
            '会话已被其他客户端更新，请重载后重试。',
            'This session was updated by another client — reload and retry.',
          ),
        });
      }
      return;
    }
    this.emit({ type: 'error', turnId, source: classifyError(err), message: errorMessage(err) });
  }

  private requireServer(): KapServerInfo {
    if (!this.server || this.disposed) throw new Error('Kimi KAP session is not running');
    return this.server;
  }
}

// ------------------------------------------------------------------ utils

/** cyberslots PermissionMode → KAP permission_mode（plan 是独立开关，不在此折叠）。 */
export function mapModeToKap(mode: PermissionMode): 'manual' | 'auto' | 'yolo' {
  return mode === 'auto' ? 'auto' : mode === 'yolo' ? 'yolo' : 'manual';
}

/** KAP permission_mode → cyberslots PermissionMode（plan 轴独立回传，不在此折叠）。 */
export function mapKapPerm(permission: string): PermissionMode {
  if (permission === 'auto') return 'auto';
  if (permission === 'yolo') return 'yolo';
  return 'default';
}

function mapStopReason(reason: string): string {
  if (reason === 'completed') return 'end_turn';
  if (reason === 'aborted') return 'cancelled';
  if (reason === 'failed') return 'error';
  return reason || 'end_turn';
}

/** 非图片附件的 MIME 猜测（上传时给 Blob 标类型）。 */
function guessMime(path: string): string {
  const ext = extname(path).toLowerCase();
  return (
    inlineImageMime(path) ??
    {
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.json': 'application/json',
      '.csv': 'text/csv',
      '.pdf': 'application/pdf',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.xls': 'application/vnd.ms-excel',
      '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      '.html': 'text/html',
      '.xml': 'application/xml',
    }[ext] ??
    'application/octet-stream'
  );
}

function stringifyOutput(output: unknown): string | undefined {
  if (output == null) return undefined;
  if (typeof output === 'string') return output.length > 4000 ? `${output.slice(0, 4000)}…` : output;
  try {
    const s = JSON.stringify(output);
    return s.length > 4000 ? `${s.slice(0, 4000)}…` : s;
  } catch {
    return String(output);
  }
}

/** TodoList display → 计划面板条目（对齐 acp-adapter 的 mapTodoStatus：
 *  done → completed，未知状态安全回落 pending）。 */
function mapTodoEntries(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return (raw as Json[]).map((item) => {
    const status = String(item.status ?? 'pending');
    return {
      content: String(item.title ?? ''),
      status: status === 'done' ? 'completed' : status === 'in_progress' ? 'in_progress' : 'pending',
    } as PlanEntry;
  });
}

/** 结构化 ToolInputDisplay → 工具卡投影（标题/diff/位置）。 */
function displayView(display: Json | undefined): {
  title?: string;
  toolKind?: string;
  content?: ToolCallContent;
  locations?: string[];
} {
  if (!display) return {};
  const kind = String(display.kind ?? '');
  switch (kind) {
    case 'command':
      // title 走展示标签（调用侧再清洗）；command 留引擎上报的原始命令行供展开区查。
      return { title: String(display.command ?? ''), toolKind: 'execute', content: { command: String(display.command ?? '') } };
    case 'file_io': {
      const path = String(display.path ?? '');
      const op = String(display.operation ?? '');
      const view: ReturnType<typeof displayView> = {
        title: `${op} ${path}`.trim(),
        toolKind: op === 'read' ? 'read' : op === 'glob' || op === 'grep' ? 'search' : 'edit',
        locations: path ? [path] : undefined,
      };
      if (display.before != null || display.after != null) {
        // 行数补算（+N/−N）不在此做：本 content 经 buildToolContent 下发，由 builder
        // 在 diff 两侧有正文时统一 fillEditCounts（口径与 claude/omp/dsh 同一处）。
        view.content = {
          diff: {
            path,
            oldText: display.before == null ? undefined : String(display.before),
            newText: display.after == null ? undefined : String(display.after),
          },
        };
      }
      return view;
    }
    case 'diff': {
      const path = String(display.path ?? '');
      // 同上：行数补算交给下游 buildToolContent。
      const content: ToolCallContent = {
        diff: { path, oldText: String(display.before ?? ''), newText: String(display.after ?? '') },
      };
      return {
        title: `edit ${path}`,
        toolKind: 'edit',
        locations: path ? [path] : undefined,
        content,
      };
    }
    case 'search':
      return { title: `search ${String(display.query ?? '')}`, toolKind: 'search' };
    case 'url_fetch':
      return { title: String(display.url ?? ''), toolKind: 'fetch' };
    case 'agent_call': {
      // 任务书 = agent_call 的 display.prompt —— KAP 面上唯一能看到真实派发
      // 任务文本的地方（args 里没有 prompt，display 是引擎自己投射的展示块）。
      // **只在本卡自己的 display 上捕获**：swarm 的 N 个成员共享同一
      // parentToolCallId（onSubagentLifecycle 的 adopt 对 swarmIndex 非空者恒
      // false，各开 subagent:<id> 独立卡），若在 spawned 分支按父卡复制，每个
      // 成员卡都会顶着一份父级「并行调查」任务书 —— 明确禁止，故 spawned 分支
      // 不碰 taskPrompt。
      // text 与捕获的任务书**同源同规范化**：渲染层靠 `text === taskPrompt` 判定「这份
      // 文本就是任务书」（去重，不再当结果摘要重复渲染）—— 若这里写未 trim 的原文，
      // 首尾空白或超 8KB 截断后二者不等，任务书会被重复显示一遍。
      const captured = captureTaskPrompt(display.prompt);
      const content: ToolCallContent = { text: captured ? captured.taskPrompt : String(display.prompt ?? '') };
      if (captured) Object.assign(content, captured);
      // 类别徽标数据源：display.agent_name = KAP 面上的 agent 类别名（explore…）。
      const agentType = String(display.agent_name ?? '').trim();
      if (agentType) content.subagent = { ...content.subagent, agentType };
      return {
        title: `${L('子代理', 'Subagent')} ${String(display.agent_name ?? '')}`,
        toolKind: 'task',
        content,
      };
    }
    case 'skill_call':
      return { title: `skill ${String(display.skill_name ?? '')}` };
    case 'plan_review':
      return { title: L('计划评审', 'Plan review'), content: { text: String(display.plan ?? '') } };
    case 'goal_start':
      return { title: `${L('Goal 启动确认：', 'Goal start confirmation: ')}${cleanGoalObjective(String(display.objective ?? ''))}` };
    default:
      return {};
  }
}

/** display 块的单行摘要（审批卡标题用）。 */
function displaySummary(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw !== 'object') return String(raw);
  const d = raw as Json;
  const kind = String(d.kind ?? '');
  if (kind === 'command') return String(d.command ?? '');
  if (kind === 'file_io') return `${String(d.operation ?? '')} ${String(d.path ?? '')}`.trim();
  if (kind === 'diff') return `edit ${String(d.path ?? '')}`;
  if (kind === 'search') return `search ${String(d.query ?? '')}`;
  if (kind === 'url_fetch') return String(d.url ?? '');
  if (kind === 'agent_call') return `${L('子代理', 'Subagent')} ${String(d.agent_name ?? '')}`;
  if (kind === 'skill_call') return `skill ${String(d.skill_name ?? '')}`;
  if (kind === 'plan_review') return L('退出计划评审', 'Exit plan review');
  if (kind === 'goal_start') return `${L('启动 Goal：', 'Start Goal: ')}${cleanGoalObjective(String(d.objective ?? ''))}`;
  return kind;
}

/** 非数组对象 → 可安全按键读取的字典（同 KapServerHost 的 asRecord 口径）。 */
function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function classifyError(err: unknown): 'client' | 'engine' | 'provider' {
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes('auth') || msg.includes('401')) return 'provider';
  if (msg.includes('timeout') || msg.includes('fetch failed') || msg.includes('econnrefused')) return 'client';
  return 'engine';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
