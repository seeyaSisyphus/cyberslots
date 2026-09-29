/**
 * OpencodeAdapter — 每会话一个实例，驱动共享的 opencode serve（HTTP +
 * SSE，探针 scripts/probe-opencode.mjs 对 1.17.18 实测契约），把
 * opencode 事件流翻译为引擎无关的 `EngineEvent`。
 *
 * 关键契约（探针地面真值）：
 * - 回合结束信号 = SSE `session.idle`（HTTP POST message 响应只作错误通道）；
 * - `message.part.updated` 是全量快照非增量 —— 按 partID 记录已发长度自算 delta；
 * - permission 应答 = POST /session/{id}/permissions/{permissionID}
 *   body {response: once|always|reject}；
 * - 模型逐条 prompt 在 body 里带（providerID/modelID 拆自复合 slug）。
 *
 * 后台任务（1.18.9 包源实证，非探针）：task 工具支持 background:true
 *（实验门 OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS，默认关；本客户端
 * spawn 不设置，用户全局 env 可开）—— 工具立即返回 <task state="running">
 * 输出，子代理 job 在 server 进程内续跑，完成时引擎以 synthetic user 消息
 * 注入结果并自起接续回合（TaskTool.injectBackgroundResult → Session.prompt；
 * 会话忙时注入被 s.ignore 丢弃）。协议面无任务生命周期 SSE 事件，账本走
 * 降级收账链路（见下方「后台任务挂起账本」一节）。
 */

import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import type {
  EngineEvent,
  OpencodeCatalog,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { ASK_BACK_OPTION_ID } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { SubagentStream, type SubagentProgressFrame } from '../subagentStream';
import { buildToolCard, buildToolContent, type ToolCardContentInput, type ToolCardOpts } from '../toolCard';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import { BackgroundLedger } from '../backgroundLedger';
import { L } from '../../i18n';
import { inlineImageMime, isTextLikePath } from '../attachments';
import { ThinkSplitter } from '../thinkSplitter';
import { addBreakdown, breakdownOf, bucketsToBreakdown, snapshotFromBreakdown, TurnUsageAccumulator } from '../turnUsage';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { readCommandBody, substituteArgs } from '../../slash/slashService';
import type { OpencodeEventHub, OpencodeSseEvent } from './OpencodeEventHub';
import type {
  OpencodeInjectTransport,
  OpencodeModelRef,
  OpencodeReplayEvent,
  OpencodeReplayResult,
} from '../codec/opencodeCodec';
import { opencodeFetch, opencodeFetchWithTimeout } from './opencodeHttp';
import type { OpencodeServerHost } from './OpencodeServerHost';

type Json = Record<string, unknown>;

/** question.asked 提问流：一次请求携 1-N 个子问题（v1.1.7+ question 工具），
 *  逐问出卡收集，收齐后 POST /question/{id}/reply（answers 按问对齐 string[][]）。 */
interface OcQuestion {
  question: string;
  header?: string;
  /** 多选题（服务端 multiple 标记）：答案 string[] 原生多值。 */
  multiple?: boolean;
  options: Array<{ label: string; description?: string }>;
}

interface OcQuestionFlow {
  /** 服务端请求 id（reply/reject 端点路径段 + 回声事件 requestID）。 */
  serverId: string;
  questions: OcQuestion[];
  /** 按问索引对齐的答案（string[] 为多选预留，当前 UI 单选）。 */
  answers: string[][];
  uiId: string;
  toolCallId?: string;
}

/** task 派生子会话（子代理）的卡视图：子会话自己的过程流挂到父 task 卡上。
 *  part 是**全量快照**（同 partID 反复到达），故按 partID 记录已发长度自算增量
 *  （与主会话 partSent 同一口径）。
 *  **条目组装（seq / 环形窗口 / 尾沿节流 / 结构事件时序 / 进度行 / 工具条目修补）
 *  全在共享件 `SubagentStream` 里** —— 本视图只留「协议知识」：增量自算、
 *  splitter 隔离、订阅台账（订阅/退订在适配器侧，见 `subscribeChild` / `releaseChild`）。 */
interface ChildSubagentView {
  /** 父卡 tool.upsert 锚点（父 task 的 callID）。 */
  toolCallId: string;
  /** 子会话内 partID → 已下发字符数（text/reasoning 增量自算）。 */
  partSent: Map<string, number>;
  /** 子代理自己的 `<think>` 分流器 —— 与主会话共用会在主/子文本交错时串台。 */
  splitter: ThinkSplitter;
  /** 过程流（共享件）：条目、seq、环形窗口、进度行、尾沿节流都在它里面。 */
  stream: SubagentStream;
  /** 子代理自报的模型（`providerID/modelID`，assistant 消息 info 带）——
   *  子代理的 token 按它分账；缺席时那部分 token 由统计侧残差规则归行模型。 */
  model?: string;
}

export interface OpencodeAdapterOptions {
  cwd: string;
  /** 复合模型 id：`providerID/modelID`（空 = 首选 zen 免费模型）。 */
  modelId?: string;
  permissionMode?: PermissionMode;
  /** 计划模式独立开关（与 permissionMode 正交）：驱动逐消息 agent 选择 plan/build。 */
  planMode?: boolean;
  /** Resume an existing opencode session (server-side persisted). */
  resumeSessionId?: string;
  /** 会话没有客户端历史时恢复失败静默降级。 */
  quietResumeFallback?: boolean;
  /** 无人值守（赛马角色会话）：自动批准权限/计划请求，防无人应答死锁
   * （对齐 ClaudeAdapter unattended；只读约束由 READONLY_GUARD 提示词承载）。 */
  unattended?: boolean;
  /** 回合活性看门狗（分钟）：连续无 SSE 事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
    /** 多根工作区的其余根目录。opencode 引擎侧无多根概念（单
     *  directory/worktree 边界），根外访问走 external_directory 权限
     *  审批（默认 ask） 这里通过会话级 permission ruleset 预放行，
     *  免去每次访问额外目录都弹权限卡。 */
    extraDirs?: string[];
    /** 全局子代理配置（OPENCODE_CONFIG_CONTENT 文本 + 指纹）；
     *  opencode server 是共享单例，因此这是全局作用域、server 重启生效。 */
    subagentConfig?: { content: string; key: string };
  }

/** plan 开关 → opencode agent（逐消息携带，与权限轴正交；auto/yolo 的自动应答另见 setMode/SSE 处理器）。 */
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

/** 已知且刻意不渲染的 SSE 事件/part 类型 — 不进兼容审计。 */
const KNOWN_IGNORED_SSE = new Set(['session.status', 'session.diff', 'session.updated', 'message.part.removed', 'message.removed', 'message.part.delta']);
const KNOWN_IGNORED_PARTS = new Set(['step-start', 'snapshot', 'patch', 'file']);
/** 子代理工具入参 / 工具结果的截断上限（展开区可读即可，全量会撑爆落盘）。
 *  共享件不再截工具文本（各家上限不同），**按本引擎的原口径截好再传入**。
 *  过程流的环形上限（400）与尾沿节流窗口（300ms）改由共享件定死
 *  （`SUBAGENT_TRANSCRIPT_MAX` / `SUBAGENT_PROGRESS_THROTTLE_MS`，取值与原一致）。 */

/**
 * 工具卡构造 opts（走共享件 `buildToolCard`）。
 *
 * `cleanTitle: 'never'` 是 **opencode 现状**：标题不做任何 `shellCommandTitle` 清洗，
 * 直接吃 `state.title` / `input.command` / `input.pattern`（claude/codex 是
 * `execute-only`、omp/kimi/dsh 是 `always`）。是否补齐清洗留待后续单独决定 ——
 * 本批迁移只做结构收口，行为逐字等价。同理，本引擎**不产** `content.command`
 * （命令行被 title 吃掉），也不要顺带补上。
 */
const TOOL_CARD_OPTS: ToolCardOpts = { cleanTitle: 'never' };
export class OpencodeAdapter implements EngineAdapter {
  /** opencode parts 只有 PDF 有原生文档 file part（application/pdf）；
   *  Word/Excel 当前会退化成路径附注，仍由客户端本地抽文本兜底。 */
  readonly nativeDocumentExtensions: ReadonlySet<string> = new Set(['.pdf']);
  /** catalog 能力元数据：attachment=false 或输入模态明确排除文件/PDF 时，
   *  返回空集合（模型明确不支持）；否则返回可发送的 {'.pdf'}。 */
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
  /** plan 轴（独立于权限档）：true 时逐消息带 plan agent。 */
  private plan: boolean;
  private catalog: OpencodeCatalog = { models: [], defaults: {} };
  /** server 代次绑定 — 进程更替后 prompt 前重订阅/验会话。 */
  private boundGen = -1;
  private hubUnsub: (() => void) | undefined;
  private hostExitUnsub: (() => void) | undefined;
  private turnDone: (() => void) | undefined;
  /** 活性看门狗：回合内连续 N 分钟零会话 SSE 事件判僵死（abort 唤回→重启共享 server）。 */
  private readonly turnWatchdog: TurnWatchdog;
  private turnHadError = false;
  /** 用户主动点停止 → cancel() 置 true，finishTurn 据此区分 cancelled vs error
   *  （opencode abort 后 SSE 流报 error → idle，仅看 turnHadError 无法分辨
   *  「引擎自身报错」与「用户主动中止后引擎报错」）。 */
  private cancelRequested = false;
  private turnStartedAt = 0;
  /** partID → 已下发字符数（part.updated 全量快照 → 自算增量）。 */
  private readonly partSent = new Map<string, number>();
  /** 已回填真实思考时长的 reasoning partID（time.end 只报一次）。 */
  private readonly reasoningEndSent = new Set<string>();
  /** MiniMax-M3 等模型把 `<think>` 内联在 text part 里（opencode 不拆），二次分流。 */
  private readonly splitter = new ThinkSplitter();
  /** messageID → role（过滤用户消息 echo 的 part 事件）。 */
  private readonly messageRoles = new Map<string, string>();
  /** 消息 mode（build/plan/compaction…）— compaction 消息的 part 全静默。 */
  private readonly messageModes = new Map<string, string>();
  /** 消息 id → 属性记录，FIFO 512 上限（长会话只增不删会缓涨内存）。 */
  private rememberMsg(map: Map<string, string>, id: string, value: string): void {
    if (!map.has(id) && map.size >= 512) map.delete(map.keys().next().value!);
    map.set(id, value);
  }
  /** 本回合 assistant 消息的 token/cost 快照（message.updated 持续刷新）——
   *  1.18.x 起消息级 tokens 每 step 覆盖（cost 才跨步累加，处理器
   *  `assistantMessage.tokens = $.tokens` vs `cost += $.cost`），只能当
   *  「最后一次调用 / 当前上下文占用」用；回合统计走 turnUsage 逐步累计。 */
  private turnTokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | undefined;
  /** 回合用量账：逐步累计（step-finish 每条 = 一次真实 API 调用）/ 调用计数 /
   *  上下文水位的唯一实现（口径收口见 `../turnUsage`）。opencode 协议事实在
   *  入账处折算：input 不含缓存（cache.read/write 单列），output 折进 reasoning
   *  （`outputTokens = output + reasoning`）。 */
  private readonly turnUsage = new TurnUsageAccumulator();
  /** 本回合用量是否已进账 —— step-finish 逐步累计置位，或收尾前把消息级快照
   *  补入兜底时置位（即任务书里的 hasStepUsage；后者同样置位是因为 `snapshot()`
   *  与 `finish()` 会先后经过同一个补入点，不置位会把最后一步补两遍）。
   *  置位后 `turnTokens` 只作 contextUsed 来源，不再并入 token 账。 */
  private hasStepUsage = false;
  private turnCost = 0;
  private readonly pendingPermissions = new Set<string>();
  /** question.asked 提问流（uiId → flow）。 */
  private readonly questionFlows = new Map<string, OcQuestionFlow>();
  /** 逐问出卡的步骤索引（`${uiId}#${idx}` → flow+idx）。 */
  private readonly questionSteps = new Map<string, { flow: OcQuestionFlow; idx: number }>();
  /** plan_exit 拦截：挂起的 plan_exit question flow（不出卡、等用户「按此计划实施」触发 answer）。
   *  渲染层通过 plan.document 事件拿 questionRequestId，回答时路由到此处的 flow。 */
  private pendingPlanExit: { flow: OcQuestionFlow; requestId: string } | undefined;
  /** 服务端命令名拦截表（小写 → 清单原始名）：GET /command 拉取，prompt 时
   *  命中改走原生命令端点。服务端按原始名精确匹配 — 必须回贴清单名，
   *  用户手输大小写不同才不至于假命中后 Command not found。 */
  private serverCommands = new Map<string, string>();
  /** 后台子代理挂起账本（共享件 `backgroundLedger` 的唯一实现；降级收账链路，
   *  对齐 KimiAdapter ACP 模式）。启动 = task 工具 part 的
   *  state.metadata.background === true 嗅探（实验门之后引擎才写该标记，到达即
   *  真实启动）；完成 = 接续回合 synthetic part 收账 + 新回合起跑兜底清零
   *  （注入在会话忙时会被丢弃，证据可能永不到达）。**不开 pending 通道、不设
   *  TTL**：opencode 完成与接续是同一信号，拆不出第二本账（pending 恒 0）。 */
  private readonly bg = new BackgroundLedger({
    emit: (s) => this.emit({ type: 'background.status', ...s }),
    log: (m, f) => log.info('engine.opencode', m, f),
  });
  /** 已收账的注入 partID（part.updated 多次快照去重）—— 协议知识（注入文本
   *  形态与 <task>/<summary> 解析），留在适配器，不并入共享件。 */
  private readonly bgInjectSniffed = new Set<string>();
  /** 自发回合包络（openSpontaneousTurn 合成）标记 + 细分：task=后台结果
   *  接续回合，compact=压缩回合 —— 供 turn.ended 的 backgroundKind。 */
  private spontaneous = false;
  private envelopeKind: 'task' | 'compact' | undefined;
  /** task 派生的子会话（子代理）订阅台账：child sessionID → 卡视图。
   *  opencode 的 task 工具真的建子会话（tool/task.ts sessions.create({parentID})），
   *  子会话 id 写在父 task part 的 state.metadata.sessionId；/event 是 directory
   *  级全流，子会话的 part 事件同样推给我们，只是 hub 按 sessionID 分发、
   *  没有订阅者就被丢弃 —— 这里补订阅，把子代理自己的过程流接到父卡上。 */
  private readonly childSessions = new Map<string, ChildSubagentView>();
  /** 子会话订阅退订句柄（dispose 时统一释放）。 */
  private readonly childUnsubs = new Map<string, () => void>();
  /** 已出卡的父 task callID（防 part.updated 多次快照重复开卡）。 */
  private readonly openedChildCards = new Set<string>();
  /** **后台 task 卡台账**（toolCallId → 锚点信息）—— 派发侧保持 in_progress，
   *  收卡点有三个（都在"确有证据"处，刻意**不在 turn 起跑**：后台任务跨回合存活是
   *  既定用法，见 AGENTS.md:610「后台任务运行中（可继续输入）」，按回合起跑收会误收活卡）：
   *    ① 注入回合（引擎的完成通知，按 **jobId** 精确锚，描述兜底）；
   *    ② 子会话 idle（子代理真的停了 —— 引擎自证语义）；
   *    ③ server 进程更替（job 是 server 进程内 fiber，随进程全灭）。
   *  上限 32：条目要留到注入到达为止（注入可能晚一两个回合），超限**优先丢已收终态的**。
   *  `settled` 之后条目**仍保留** —— 它同时是「这张卡已收终态」的记忆，重复 part 快照与
   *  迟到的注入都靠它判断（摘掉会让卡被复位回派发态，三轮对抗评审主-1 的次生窗口）。
   *  `settledStatus` = 已收的终态，供「注入 failed 单向降级」判定（次-2）。 */
  private readonly bgTaskCards = new Map<
    string,
    { desc: string | undefined; jobId: string | undefined; turnId: number; settled: boolean; settledStatus?: 'completed' | 'failed' | 'canceled' }
  >();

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
    // 启动链路含多个 await 长阻塞阶段（host.ensure / providers catalog 拉取 /
    // 首次建会话），且 UI 在 start() resolve 前停在「启动中」。若某一环挂起，
    // 由外层 deadline 兜底：超时杀掉进程，避免僵尸 serve 毒害后续会话。
    return withDeadline(
      this.startInner(),
      OPENCODE_START_DEADLINE_MS,
      () => {
        // 杀掉僵尸 serve（否则端口/会话状态残留会毒害后续会话）；下次
        // startInner 的 host.ensure() 会重新 spawn。
        this.host.stop();
        return new Error(
          L(
            `opencode 启动超时（${OPENCODE_START_DEADLINE_MS / 1000}s），已重启服务，请重试`,
            `opencode startup timed out (${OPENCODE_START_DEADLINE_MS / 1000}s), server restarted - please retry`,
          ),
        );
      },
    );
  }

  /** start() 阻塞启动主线（交由外层 deadline 兜底超时）。 */
  private async startInner(): Promise<{ engineSessionId: string }> {
    // （重）启动即归零并广播 —— 渲染层据此清掉可能残留的后台派生态。
    this.resetBackgroundLedger();
    await this.host.ensure(this.opts.subagentConfig);
    this.hostExitUnsub = this.host.onExit(() => {
      if (this.disposed) return;
      // server 进程更替 = 后台 job 全灭（job 是 server 进程内 fiber，注入
      // fiber 与之同生死）—— 账本归零自愈，残留挂起随下回合收尾收敛。
      if (this.bg.alive > 0) {
        this.bg.rollback();
        this.bgInjectSniffed.clear();
      }
      // 后台 task 卡同样随 server 进程全灭：此刻收 `canceled` 是**有证据的**
      //（job 是 server 进程内 fiber）—— 不谎报 completed、也不留下永远转圈的卡。
      for (const [callId, meta] of [...this.bgTaskCards]) {
        this.bgTaskCards.delete(callId);
        // 已收过终态的卡**不再翻成「被中断」**：settled 条目会滞留到这一刻（注入可能
        // 永远不来），不判它就会把真实跑完的卡谎报成中断（对抗评审主1）。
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
        // 回合进行中服务器停机 = 真错误：报错 + 结束等待防队列卡死。
        // **必须带 `code`/`transient`**：① 回合中途 server 死亡是瞬时故障（下次发送
        // 自动重启续接，如本条文案所承诺），不带则文案里的「中断」命中终态黑名单 →
        // 永不重试；② `turnError` 是单槽，本处理器会被看门狗强杀路径触发
        // （kill → host.stop() → 这里再发一条），不带标记就会**覆盖掉**那条已标
        // transient 的 error，使 12 个看门狗产出点的修复在这台引擎上成为死信。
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
        // 空闲时停机（如强制刷新模型目录重启 serve）= 懒唤醒态，
        // 非错误 —— 下次 prompt 的 ensureLive 自动重连续接。
        this.emit({ type: 'session.status', status: 'closed', detail: 'server-stopped' });
      }
    });

    this.catalog = await this.host.getCatalog();

    // 恢复：opencode 会话服务端持久化，GET 验证存在即可续接。
    let sid = '';
    let resumed = false;
    if (this.opts.resumeSessionId) {
      const res = await this.api(`/session/${this.opts.resumeSessionId}`);
      if (res.ok) {
        sid = this.opts.resumeSessionId;
        resumed = true;
      } else if (!this.opts.quietResumeFallback) {
        this.emit({ type: 'error', source: 'engine', message: L(`会话恢复失败（HTTP ${res.status}），已新建会话继续`, `Session resume failed (HTTP ${res.status}) — started a new session to continue`) });
      }
    }
    if (!sid) {
      sid = await this.createSession();
    }
    this.sessionID = sid;
    // 恢复路径不经建会 body —— 额外目录的预放行改走 PATCH 合并
    //（目录集可能在两次启动间变过；merge 语义重复无害）。
    if (resumed) await this.grantExtraDirs(sid);
    this.subscribe();

    // 模型合法性兑底：合法 slug 必含 '/'（providerID/modelID）——跨引擎
    // fork 继承的旧引擎别名（如 'minimax-m3'）无 '/' 直接视为无效，
    // 否则 prompt 不带 model，server 会静默用自己的默认模型；
    // catalog 可用时未命中条目也重置。重置首选 zen 免费模型（免登录）。
    const modelValid =
      this.modelId.includes('/') && (!this.catalog.models.length || !!this.entryOf(this.modelId));
    if (!modelValid) {
      const free = this.catalog.models.find((m) => m.providerID === 'opencode' && (m.costInput ?? 1) === 0);
      this.modelId = (free ?? this.catalog.models[0])?.slug ?? '';
    }
    this.emitModels();
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 服务端命令清单（opencode.json/插件/md 命令全集，目录扫描覆盖不到
    // 前两类）→ 斜杠面板「引擎命令」组 + prompt 拦截表。best effort。
    await this.refreshCommands().catch(() => undefined);
    // 恢复会话回填待办：引擎侧 todo 会话级持久（SQLite），todo.updated 只在
    // todowrite 时推 —— 启动时拉一次免面板空窗（老版 server 无端点则静默跳过）。
    if (resumed) await this.backfillTodos().catch(() => undefined);
    // 恢复会话补推上下文水位：恢复路径引擎不回推 usage.update，ContextRing 要等
    // 首个回合结束才亮 —— 补拉最近消息按 TUI 同口径 emit 一帧（fire-and-forget，
    // 不阻塞 resume；失败在方法内静默降级）。
    if (resumed) void this.backfillContextUsage();
    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.sessionID };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.hubUnsub?.();
    this.hubUnsub = undefined;
    // 子会话批量收摊（与单卡释放同一出口）；销毁期不再冲刷尾段 —— emit 出口随
    // dispose 关闭。残留退订句柄兜底再扫一遍。
    for (const childId of [...this.childSessions.keys()]) this.releaseChild(childId, { flushTail: false });
    for (const unsub of this.childUnsubs.values()) unsub();
    this.childUnsubs.clear();
    this.childSessions.clear();
    this.openedChildCards.clear();
    this.bgTaskCards.clear();
    this.hostExitUnsub?.();
    this.hostExitUnsub = undefined;
    this.pendingPermissions.clear();
    this.questionFlows.clear();
    this.questionSteps.clear();
    this.turnWatchdog.disarm();
    this.turnDone?.();
    this.turnDone = undefined;
    // 共享 server 不杀 —— host 生命周期由主进程退出流程管理。
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    await this.ensureLive();
    // plan_exit question 挂起时，用户发任何消息 = 批准实施（等同点「按此计划实施」）。
    // answer Yes → opencode plan_exit 内部切 build agent + 注入 synthetic "Execute the plan"
    // → plan 回合自然收尾 → build 回合由 opencode 自发起跑。用户的消息文本不另发
    //（synthetic message 已涵盖实施意图；若有附加指令，用户在 build 回合补发即可）。
    if (this.pendingPlanExit) {
      this.approvePendingPlanExit();
      return;
    }
    // 服务端已知命令拦截：server 不解析 message 文本里的斜杠（TUI 职责），
    // 命中清单即改走原生命令端点（命令名回贴清单原始名 — 服务端精确匹配）。
    // 带附件同样走端点：file parts 与 message 通道同一装配（CommandInput
    //  原生有 parts 字段），不可消化类型退化路径文本随 arguments 展开。
    const slash = /^\/([A-Za-z0-9][\w:./-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (slash) {
      const hit = this.serverCommands.get(slash[1]!.toLowerCase());
      if (hit) {
        await this.command(hit, (slash[2] ?? '').trim(), attachments, undefined, undefined, effort);
        return;
      }
    }
    // 附件装配与 command 端点同策（见 buildAttachmentParts）。
    const { fileParts, pathNotes } = this.buildAttachmentParts(attachments);
    let full = text;
    if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
    // text part 作为首个 part 无条件补齐：无附件时也至少保留一个 text part，
    // 引擎按首个 text part 作答（parts 为空会导致请求没有任何可执行内容）。
    const parts: Json[] = [...fileParts];
    if (full.trim() || parts.length === 0) parts.unshift({ type: 'text', text: full });

    const { providerID, modelID } = this.parseModel();
    const body: Json = {
      parts,
      agent: agentFor(this.plan),
    };
    if (providerID && modelID) body.model = { providerID, modelID };
    if (effort) body.variant = effort;
    await this.runTurn(`/session/${this.sessionID}/message`, body);
  }

  /** 原生斜杠命令回合：POST /session/{id}/command，服务端展开命令模板
   *  （opencode server 不解析 message 文本里的斜杠 — TUI 侧职责，
   *  此处由 SessionManager 的发送侧斜杠路由调度进来）。
   *  附件：file parts 与 message 通道同一装配（CommandInput 原生 parts
   *  字段）；不可消化类型退化路径文本追加进 arguments（随 $ARGUMENTS 展开）。 */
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
    // 展开兜底：命令 = 模板 $ARGUMENTS 代入；技能 = 全文 + base dir 提示
    // （对齐服务端注入形态）。硬打端点只会换一条报错。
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
      const { fileParts, pathNotes } = this.buildAttachmentParts(attachments);
      let full = text;
      if (pathNotes.length) full += (full ? '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
      const parts: Json[] = [...fileParts];
      if (full.trim() || parts.length === 0) parts.unshift({ type: 'text', text: full });
      const fallbackBody: Json = { parts, agent: agentFor(this.plan) };
      const sel = this.parseModel();
      if (sel.providerID && sel.modelID) fallbackBody.model = { providerID: sel.providerID, modelID: sel.modelID };
      if (effort) fallbackBody.variant = effort;
      await this.runTurn(`/session/${this.sessionID}/message`, fallbackBody);
      return;
    }
    const { providerID, modelID } = this.parseModel();
    const body: Json = { command: name, arguments: args, agent: agentFor(this.plan) };
    // CommandInput.model 是**字符串 slug**（`provider/model`；引擎只在 subtask
    // 分支 Provider.parseModel(它) 解析），与 message 通道的 ModelRef 对象不同 ——
    // 历史上这里复用了对象形状，与端点 schema 不符（2026-09-16 修复）。
    if (providerID && modelID) body.model = `${providerID}/${modelID}`;
    // variant（= 思考档）同样随命令回合下发：命令回合是完整回合，漏发会让
    // 斜杠/技能回合退回模型默认档（与 prompt 回合的档位不一致）。
    if (effort) body.variant = effort;
    const { fileParts, pathNotes } = this.buildAttachmentParts(attachments);
    if (fileParts.length) body.parts = fileParts;
    if (pathNotes.length) {
      body.arguments = (args ? args + '\n' : '') + pathNotes.map((p) => '[附件] ' + p).join('\n');
    }
    await this.runTurn(`/session/${this.sessionID}/command`, body);
  }

  /** 附件装配（opencode 1.18.9 源码 + 探针双证）：parts 原生支持
   *  {type:'file', mime, url, filename} —— file:// URL 由服务端自读
   * （bypassCwdCheck，工作区外可读）：图片转 data URL 直接进模型（零工具
   *  往返），text/plain 走 Read 工具内联正文；PDF 以文档块进模型。
   *  其余二进制（zip/exe 等）退化路径文本注记，不冒险发不可消化类型。
   *  message 与 command 端点共用。 */
  private buildAttachmentParts(attachments?: string[]): { fileParts: Json[]; pathNotes: string[] } {
    const fileParts: Json[] = [];
    const pathNotes: string[] = [];
    for (const path of attachments ?? []) {
      const filename = basename(path);
      const url = pathToFileURL(path).href;
      const imgMime = inlineImageMime(path);
      if (imgMime) {
        fileParts.push({ type: 'file', mime: imgMime, url, filename });
      } else if (isTextLikePath(path)) {
        fileParts.push({ type: 'file', mime: 'text/plain', url, filename });
      } else if (/\.pdf$/i.test(path)) {
        fileParts.push({ type: 'file', mime: 'application/pdf', url, filename });
      } else {
        pathNotes.push(path);
      }
    }
    return { fileParts, pathNotes };
  }

  /** GET /session/{id}/todo → plan.update（与 todo.updated 同口径映射）。
   *  sessionLevel：引擎侧 todo 是会话级持久状态（SQLite），回填不属于任何
   *  对话回合 —— 渲染层只拿它喂 PlanWidget，不落内联卡片（否则恢复会话
   *  会在最后一回合统计行后面拖一条陈旧 To-dos 卡）。 */
  private async backfillTodos(): Promise<void> {
    const res = await this.api(`/session/${this.sessionID}/todo`);
    if (!res.ok || !Array.isArray(res.json)) return;
    const entries: PlanEntry[] = (res.json as Json[])
      .filter((t) => String(t.status ?? '') !== 'cancelled')
      .map((t) => ({
        content: String(t.content ?? ''),
        status: mapTodoStatus(String(t.status ?? 'pending')),
        priority: t.priority ? String(t.priority) : undefined,
      }));
    if (entries.length) this.emit({ type: 'plan.update', turnId: this.turnId, entries, sessionLevel: true });
  }

  /** 恢复既有会话后补推一帧真实上下文水位（ContextRing 免等首个回合结束）。
   *  口径 = 原生 TUI（prompt/index.tsx usage memo）：倒序取最后一条
   *  `role==='assistant' && tokens.output > 0` 的消息，
   *  `used = input + output + reasoning + cache.read + cache.write`；
   *  size 复用静态目录窗口（`entryOf(modelId)?.contextWindow`，缺则 0，由
   *  SessionManager 管线补窗口）。
   *  `GET /session/{id}/message?limit=N` 的 body 是按时间**升序**的
   *  `{info, parts}[]`（服务端 MessageV2.page：desc 查询取最近 N 条后 reverse
   *  回升序；不带 before 时首页即最新一页），故从数组尾部倒序找锚点。
   *  跳过 compaction 摘要消息：其 tokens.input ≈ 压缩前全量上下文，锚到它会让
   *  压缩刚结束的会话瞬显满窗（与 onSse 消息级快照的排除口径一致）。
   *  fire-and-forget 专用：任何失败（HTTP 非 2xx / 结构缺失 / 网络异常）静默
   *  降级只记 debug，绝不向上抛、绝不影响 resume 主流程。 */
  private async backfillContextUsage(): Promise<void> {
    try {
      const res = await this.api(`/session/${this.sessionID}/message?limit=50`);
      if (!res.ok) {
        log.debug('engine.opencode', 'resume usage backfill skipped (fetch failed)', { status: res.status });
        return;
      }
      if (!Array.isArray(res.json)) return;
      for (let i = res.json.length - 1; i >= 0; i--) {
        const info = (res.json[i] as Json | undefined)?.info as Json | undefined;
        if (!info || String(info.role ?? '') !== 'assistant') continue;
        if (String(info.mode ?? '') === 'compaction') continue;
        const tokens = info.tokens as Json | undefined;
        if (!tokens) continue;
        const output = num(tokens.output);
        if (output <= 0) continue;
        const cache = (tokens.cache ?? {}) as Json;
        const used = num(tokens.input) + output + num(tokens.reasoning) + num(cache.read) + num(cache.write);
        if (used <= 0) continue;
        if (this.disposed) return;
        this.emit({ type: 'usage.update', used, size: this.entryOf(this.modelId)?.contextWindow ?? 0 });
        return;
      }
    } catch (err) {
      log.debug('engine.opencode', 'resume usage backfill failed — skipped', { err: errMsg(err) });
    }
  }

  /** 服务端命令清单：GET /command → commands.update（斜杠面板）+ 拦截表。 */
  private async refreshCommands(): Promise<void> {    const res = await this.api('/command');
    if (!res.ok || !Array.isArray(res.json)) return;
    const commands = (res.json as Array<Record<string, unknown>>)
      .map((c) => ({
        name: String(c.name ?? ''),
        description: c.description == null ? undefined : String(c.description),
      }))
      .filter((c) => c.name);
    this.serverCommands = new Map(commands.map((c) => [c.name.toLowerCase(), c.name]));
    if (commands.length) this.emit({ type: 'commands.update', commands });
  }

  /** 共享回合生命周期：HTTP 响应会阻塞到回合完成，但只作错误通道 ——
   *  resolve 一律以 SSE session.idle 为准（防时序卡死队列）。 */
  private async runTurn(path: string, body: Json): Promise<void> {
    // 残留的自发回合包络先收掉（其收尾事件丢失的异常路径），防与正常回合串线。
    if (this.spontaneous) this.closeSpontaneousTurn();
    const turnId = ++this.turnId;
    this.turnHadError = false;
    this.cancelRequested = false;
    this.splitter.reset();
    this.turnTokens = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
    this.turnStartedAt = Date.now();
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });
    // 后台账本兜底收账，刻意排在 turn.started 之后发射：drain 路径 B 的
    // 「无活跃回合」判定不命中，延迟语义留到本回合收尾走路径 A。
    this.bg.drain();
    // ⚠ 这里**刻意不**按「回合起跑」收后台 task 卡（曾这么写，被对抗评审 M1 判定为真缺陷）：
    // 后台任务跨回合存活是**既定用法**（AGENTS.md:610「后台任务运行中（可继续输入）」），
    // 而协议层没有「任务还活着」的信号 → 任何按回合起跑猜测的收卡都会误收活卡，
    // 之后注入到达又找不到卡（既谎报终态、又让过程流继续落在 canceled 卡上）。
    // 收卡改挂**确有证据**的三处：注入回合（引擎的完成通知）、子会话 idle
    //（releaseChild —— 引擎自证「该会话无在途回合」）、server 进程更替（host exit：
    // job 是 server 进程内 fiber，随进程全灭）。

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

  /** POST message 通道失败：回合成败由 SSE session.idle 单独决定，POST 通道只是
   *  错误通道（文件头注释）。这里不提前报错/收尾 —— 历史实证（08-12 日志 78/78 报错
   *  session 全部「prompt turn completed」，无一真中断）：长回合末尾 opencode server
   *  的静默收尾期（~16s，只发无 sessionID 的心跳，hub 在 dispatch 丢弃、不刷新
   *  session 活性）被旧「SSE 静默 10s」活性判定误判成真断连，把已成功回合误报
   *  「发送失败」。真失败/僵死/崩溃由 session.error / turnWatchdog / host.onExit
   *  三路独立兜底（各自都会 finishTurn 收尾），无需此处提前收尾。仅留 debug 日志。 */
  private reportTurnChannelFailure(turnId: number, source: 'engine' | 'client', message: string): void {
    log.debug('engine.opencode', 'message POST channel failed — ignored (SSE owns turn end)', {
      turnId, sessionId: this.sessionID, source, message,
    });
  }

  /** 看门狗火灾 = server 连续 min 分钟无本会话 SSE 事件。abort 走 opencodeFetch
   *（headersTimeout/bodyTimeout=0，server 僵死不响应时自身会挂起）→ fire-and-forget
   *（不 await 不阻塞主流程）；宽限未收尾重启共享 serve。 */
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
    // 看门狗中止 ≠ 用户主动停止：直接 abort 不设 cancelRequested，
    // 赛马编排器可对此类瞬时错误自动重试。
    void this.sendAbort().catch(() => undefined);
  }

  /** 重启共享 serve 进程：host 懒重启 + 会话服务端持久化（ensureLive 原 id
   *  续接）；onExit 广播自动 finishTurn 收尾本回合。 */
  private onTurnWatchdogKill(): void {
    if (!this.turnDone) return;
    log.warn('engine.opencode', 'abort failed to recover the turn — restarting shared opencode server', { sessionId: this.sessionID });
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
    // 标记用户主动中止：finishTurn 据此发 'cancelled' 而非 'error'，
    // 赛马编排器不对 cancelled 自动重试。
    this.cancelRequested = true;
    // 挂起权限先拒掉：abort 停回合后若还挂着 permission，服务端可能继续等
    // 应答（曾现「停止没反应」）。reject 让引擎立刻收掉当前等待。
    // 不传 optionId：服务端收到 reject，UI 侧按「已取消」收卡。
    for (const requestId of [...this.pendingPermissions]) this.answerPermission(requestId);
    // 提问卡同理（answerPermission(undefined) → 整单 POST reject 收尾）。
    for (const requestId of [...this.questionSteps.keys()]) this.answerPermission(requestId);
    await this.sendAbort();
  }

  /** 裸 abort：只发 HTTP 请求，不设 cancelRequested（看门狗/内部重用）。 */
  private async sendAbort(): Promise<void> {
    if (!this.sessionID) return;
    await this.api(`/session/${this.sessionID}/abort`, { method: 'POST', body: '{}' });
  }

  async setModel(modelId: string): Promise<void> {
    // 下一次 prompt 生效（opencode 无会话级热切换端点）。
    this.modelId = modelId;
    this.emitModels();
  }

  async setMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
    this.emit({ type: 'modes.update', current: mode, available: ['default', 'auto', 'yolo'], planMode: this.plan });
    // 切到 auto/yolo 时自动应答所有挂起的权限请求（纯权限轴行为，与 plan 状态无关）。
    if (mode === 'auto' || mode === 'yolo') {
      for (const id of [...this.pendingPermissions]) {
        this.answerPermission(id, mode === 'yolo' ? 'always' : 'once');
      }
    }
  }

  /** plan 轴独立开关：opencode 的 agent 逐消息携带（无服务端写路径），翻牌后
   *  下条 prompt 自然生效；权限档 this.mode 原样保留。 */
  async setPlanMode(active: boolean): Promise<void> {
    // 手动退 plan 时清理挂起的 plan_exit question（对齐 prompt 入口的清理逻辑）。
    if (!active) this.rejectPendingPlanExit();
    this.plan = active;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: active });
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 用户应答 = 离开等待态：恢复看门狗计时（多问流程 back/next 分支会再次
    // surfaceQuestionStep → 再次 pause，净效果仍暂停；terminal 分支则恢复）。
    this.turnWatchdog.resume();

    // ── plan_exit 拦截应答 ──────────────────────────────────────
    // 渲染层「按此计划实施」→ requestId 匹配 pendingPlanExit → approve。
    if (this.pendingPlanExit && this.pendingPlanExit.requestId === requestId) {
      this.approvePendingPlanExit();
      if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
      return;
    }

    // question.asked 子问题卡 → 提问流记账（选项 label 或 note 原文）。
    const step = this.questionSteps.get(requestId);
    if (step) {
      this.answerQuestionStep(step, optionId, note);
      return;
    }
    if (!this.pendingPermissions.delete(requestId)) return;
    const response = optionId === 'once' || optionId === 'always' || optionId === 'reject' ? optionId : 'reject';
    void this.api(`/session/${this.sessionID}/permissions/${requestId}`, {
      method: 'POST',
      body: JSON.stringify({ response }),
    }).catch(() => undefined);
    this.emit({ type: 'permission.resolved', requestId, optionId, note: note?.trim() });
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
  }

  // ------------------------------------------------------ question.asked

  /** 把原始 question.asked 的 questions 数组解析成 OcQuestion[]（结构不符即丢项）。 */
  private parseQuestions(raw: unknown): OcQuestion[] {
    const list = Array.isArray(raw) ? raw : [];
    const questions: OcQuestion[] = [];
    for (const item of list.slice(0, 4)) {
      const q = item as Json;
      const question = String(q.question ?? '');
      if (!question) continue;
      const options = (Array.isArray(q.options) ? q.options : [])
        .slice(0, 4)
        .map((o) => {
          const opt = o as Json;
          return { label: String(opt.label ?? ''), description: opt.description == null ? undefined : String(opt.description) };
        })
        .filter((o) => !!o.label);
      questions.push({ question, header: q.header == null ? undefined : String(q.header), multiple: q.multiple === true, options });
    }
    return questions;
  }

  /** plan_exit 提问形态判据（单问、header="Build Agent"、Yes/No 选项）。
   *  **交互与无人值守两条路径共用**：无人值守下 question 会被整体 reject，
   *  若只在 surfaceQuestionFlow 里拦截，计划全文（plan.document）在赛马
   *  场景永不发射 —— 而赛马只读角色默认 planMode:true，opencode 选手的
   *  方案就只剩正文残片，会重演「未产出内容（回合异常）」（2026-09-25）。 */
  private isPlanExitQuestion(questions: OcQuestion[]): boolean {
    return (
      this.plan &&
      questions.length === 1 &&
      questions[0]!.header === 'Build Agent' &&
      questions[0]!.options.some((o) => o.label === 'Yes') &&
      questions[0]!.options.some((o) => o.label === 'No')
    );
  }

  /** question.asked → 逐问出提问卡。结构不符时 reject + 留账（不卡死服务端等待）。
   *  plan_exit question（header="Build Agent"）特殊处理：不出卡，读计划文件后
   *  emit plan.document 事件，question 挂起等「按此计划实施」触发 answer。 */
  private surfaceQuestionFlow(serverId: string, props: Json): void {
    const questions = this.parseQuestions(props.questions);
    if (questions.length === 0) {
      compatAudit.record('opencode', 'parse-error', 'question.asked:no-questions', props);
      void this.api(`/question/${serverId}/reject`, { method: 'POST', body: '{}' }).catch(() => undefined);
      return;
    }
    const tool = (props.tool ?? {}) as Json;
    const flow: OcQuestionFlow = { serverId, questions, answers: [], uiId: randomUUID(), toolCallId: firstString(tool.callID) };
    this.questionFlows.set(flow.uiId, flow);

    // ── plan_exit 拦截 ──────────────────────────────────────────
    // plan_exit question: 单问、header="Build Agent"、Yes/No 选项。
    // 不出 permission.request 卡——读计划文件 → emit plan.document → question 挂起。
    // 用户「按此计划实施」→ answerPermission 路由到 pendingPlanExit → answer Yes。
    if (this.isPlanExitQuestion(questions)) {
      const requestId = `${flow.uiId}#0`;
      this.pendingPlanExit = { flow, requestId };
      // 挂起 awaiting 态（与普通 question 一致）。
      this.emit({ type: 'session.status', status: 'awaiting' });
      this.turnWatchdog.pause();
      // 异步读计划文件 → emit plan.document。
      void this.emitPlanDocument(questions[0]!.question, requestId);
      return;
    }

    this.surfaceQuestionStep(flow, 0);
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceQuestionStep(flow: OcQuestionFlow, idx: number): void {
    const q = flow.questions[idx]!;
    const requestId = `${flow.uiId}#${idx}`;
    this.questionSteps.set(requestId, { flow, idx });
    const options: PermissionOptionView[] = q.options.map((o) => ({ optionId: o.label, name: o.label, kind: 'allow_once' }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    // header + 选项说明进富正文区（对照 claude/codex 提问卡展示）。
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: true,
      // 多选题（multiple）标记给渲染层：出复选卡，确认回 optionId 数组。
      multiSelect: q.multiple,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      toolCallId: flow.toolCallId,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  /** plan_exit 拦截后异步读计划文件 → emit plan.document。
   *  计划路径从 question text 提取（`Plan at {relativePath} is complete`）+ cwd 拼接；
   *  提取失败或读失败降级：补回普通 question 卡（不吞消息）。
   *  requestId 缺省 = 无人值守调用方（提问已被 reject，无卡可补、无审批可挂）。 */
  private async emitPlanDocument(questionText: string, requestId?: string): Promise<void> {
    try {
      // plan_exit question: "Plan at plans/1718000000-abc.md is complete. Would you like to..."
      const m = /^Plan at (.+?) is complete\b/.exec(questionText);
      if (!m) throw new Error('plan path not found in question text');
      const planPath = join(this.opts.cwd, m[1]!);
      const text = await readFile(planPath, 'utf8');
      if (!text.trim()) throw new Error('plan file is empty');
      this.emit({ type: 'plan.document', turnId: this.turnId, text, questionRequestId: requestId });
    } catch (err) {
      // 降级：清 pendingPlanExit，按普通 question 出卡。
      // 无人值守无挂起流（pendingPlanExit 恒空）→ 无卡可补（提问已 reject），
      // 计划全文就此丢失：赛马会以空 transcript 判「未产出」并给重试入口 ——
      // 故日志必须如实区分两态，否则事后排查会去找一张不存在的卡。
      const pe = this.pendingPlanExit;
      this.pendingPlanExit = undefined;
      log.warn(
        'session',
        pe
          ? 'plan_exit document read failed, falling back to question card'
          : 'plan_exit document read failed (unattended): plan document lost, question already rejected',
        {
          cwd: this.opts.cwd,
          err: err instanceof Error ? err.message : String(err),
        },
      );
      if (pe) {
        this.questionSteps.set(pe.requestId, { flow: pe.flow, idx: 0 });
        this.surfaceQuestionStep(pe.flow, 0);
      }
    }
  }

  /** 清理挂起的 plan_exit question（用户发新消息/手动退 plan 时调用）：
   *  reject 让 opencode plan_exit 工具收 RejectedError → 模型继续 plan 规划。 */
  private rejectPendingPlanExit(): void {
    const pe = this.pendingPlanExit;
    if (!pe) return;
    this.pendingPlanExit = undefined;
    this.questionFlows.delete(pe.flow.uiId);
    void this.api(`/question/${pe.flow.serverId}/reject`, { method: 'POST', body: '{}' }).catch(() => undefined);
    this.turnWatchdog.resume();
  }

  /** 批准挂起的 plan_exit（用户发消息/点「按此计划实施」时调用）：
   *  answer Yes → opencode plan_exit 内部切 build agent + 注入 synthetic
   *  "Execute the plan" → plan 回合自然收尾 → build 回合自发起跑。 */
  private approvePendingPlanExit(): void {
    const pe = this.pendingPlanExit;
    if (!pe) return;
    this.pendingPlanExit = undefined;
    pe.flow.answers[0] = ['Yes'];
    this.questionFlows.delete(pe.flow.uiId);
    void this.api(`/question/${pe.flow.serverId}/reply`, {
      method: 'POST',
      body: JSON.stringify({ answers: pe.flow.answers }),
    }).catch(() => undefined);
    this.plan = false;
    this.emit({ type: 'modes.update', current: this.mode, available: ['default', 'auto', 'yolo'], planMode: false });
    this.turnWatchdog.resume();
  }

  /** 单问作答：选项 label 或 note 原文记账；跳过/取消 = 整单 POST reject（工具
   *  收 QuestionRejectedError 续走，不造假答案）；收齐后 POST reply 注入。 */
  private answerQuestionStep(step: { flow: OcQuestionFlow; idx: number }, optionId?: string | string[], note?: string): void {
    const { flow, idx } = step;
    const requestId = `${flow.uiId}#${idx}`;
    const noteText = note?.trim();
    // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），同一 requestId
    // 重出前一题的卡；引擎侧不感知，flow 挂起等改答。首题收到回切按取消兜底。
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.questionSteps.delete(requestId);
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceQuestionStep(flow, idx - 1);
        return;
      }
      optionId = undefined;
    }
    this.questionSteps.delete(requestId);
    if (!noteText && (!optionId || optionId === 'skip')) {
      // 多问流程在第 N 问取消：清掉整单（含未出卡步骤）。
      for (const [id, s] of [...this.questionSteps]) {
        if (s.flow === flow) this.questionSteps.delete(id);
      }
      this.questionFlows.delete(flow.uiId);
      void this.api(`/question/${flow.serverId}/reject`, { method: 'POST', body: '{}' }).catch(() => undefined);
      this.emit({ type: 'permission.resolved', requestId, optionId });
      if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
      return;
    }
    // 多选：string[] 原生多值（opencode answers 按问对齐 string[][]）。
    flow.answers[idx] = noteText ? [noteText] : Array.isArray(optionId) ? optionId : [String(optionId)];
    this.emit({ type: 'permission.resolved', requestId, optionId, note: noteText });
    if (idx + 1 < flow.questions.length) {
      this.surfaceQuestionStep(flow, idx + 1);
      return;
    }
    this.questionFlows.delete(flow.uiId);
    void this.api(`/question/${flow.serverId}/reply`, {
      method: 'POST',
      body: JSON.stringify({ answers: flow.answers }),
    }).catch(() => undefined);
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
  }

  /** question.replied/rejected 回声（他端已了结）→ 本端同单流清账收卡。 */
  private settleQuestionFlowEcho(flow: OcQuestionFlow): void {
    for (const [id, s] of [...this.questionSteps]) {
      if (s.flow !== flow) continue;
      this.questionSteps.delete(id);
      this.emit({ type: 'permission.resolved', requestId: id });
    }
    this.questionFlows.delete(flow.uiId);
    if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
  }

  /** Native fork（服务端复制历史）— sidechat 直接续接。 */
  async fork(): Promise<{ engineSessionId: string } | null> {
    try {
      const res = await this.api(`/session/${this.sessionID}/fork`, { method: 'POST', body: '{}' });
      if (!res.ok) {
        // 非 2xx = server 版本不支持/禁用了 fork — 降级静默，证据入账。
        compatAudit.record('opencode', 'rejected-method', 'POST /session/:id/fork', `HTTP ${res.status}`);
        return null;
      }
      const id = String((res.json as Json)?.id ?? '');
      return id ? { engineSessionId: id } : null;
    } catch {
      return null;
    }
  }

  /** Native compaction（summarize），进度走正常事件流。 */
  async compact(): Promise<void> {
    await this.ensureLive();
    const { providerID, modelID } = this.parseModel();
    // summarize 的 payload 必填（实测 1.18.9 缺 providerID → 400 BadRequest）——
    // 模型标识不完整时显式报错，不再静默发出注定失败的请求；非 2xx 同样显性化。
    if (!providerID || !modelID) {
      this.emit({ type: 'error', source: 'client', message: L('无法压缩：当前模型标识不完整', 'Cannot compact: incomplete model id') });
      return;
    }
    const res = await this.api(`/session/${this.sessionID}/summarize`, {
      method: 'POST',
      body: JSON.stringify({ providerID, modelID }),
    });
    if (!res.ok) {
      this.emit({ type: 'error', source: 'engine', message: L('压缩失败 (HTTP ' + res.status + ')', 'Compaction failed (HTTP ' + res.status + ')') });
    }
  }

  // -------------------------------------------------------------- events

  /** 子代理父卡开启（幂等）：出 task 卡。opencode 的 task 工具本身就是这张卡，
   *  子会话过程流挂同一 toolCallId（订阅时按 callId 复用）。 */
  private openChildCard(callId: string, toolName: string, description: string | undefined, input: Json): void {
    if (this.openedChildCards.has(callId)) return;
    this.openedChildCards.add(callId);
    const opened = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId: callId,
        title: description?.trim() || String(input.subagent_type ?? toolName),
        toolName,
        toolKind: 'task',
        status: 'in_progress',
      },
      TOOL_CARD_OPTS,
    );
    if (opened) this.emit(opened);
  }

  /** 子会话（子代理）订阅：与主会话同一 hub、同一 directory，按子 sessionID
   *  单独挂一个 listener（hub 以 sessionID 分发，此前无人订阅即被丢弃）。
   *  幂等：同一子会话只订阅一次。 */
  private subscribeChild(childSessionId: string, toolCallId: string): void {
    if (this.childSessions.has(childSessionId)) return;
    const view: ChildSubagentView = {
      toolCallId,
      partSent: new Map(),
      splitter: new ThinkSplitter(),
      // 过程流组装全在共享件里：尾沿冲刷「现场读当前条目」（不是调用点快照）、
      // 结构事件前先冲尾条、进度行不被冲空，都是它的内部契约。
      // **订阅生命周期不归它管**：命中本视图的退订句柄留在 childUnsubs（后台派发
      // 路径不能退订，见 onSse 的 task 终态分支）。
      stream: new SubagentStream({
        emit: (frame) => this.emitChildProgress(toolCallId, frame),
      }),
    };
    this.childSessions.set(childSessionId, view);
    this.childUnsubs.set(
      childSessionId,
      this.hub.subscribe(this.opts.cwd, childSessionId, (evt) => this.onChildSse(childSessionId, view, evt)),
    );
    log.info('engine.opencode', 'subscribed child session for subagent transcript', { childSessionId, toolCallId });
  }

  /** 子会话收摊唯一出口：先把挂起的尾段正文冲刷出去（终态收尾），再退订 + 摘账 +
   *  停掉节流定时器。幂等；释放后不再 emit（陈旧 listener 由 onChildSse 的台账守卫
   *  拦住）。flushTail:false 供销毁期批量收摊（emit 出口已随 dispose 关闭）。 */
  private releaseChild(childId: string, opts?: { flushTail?: boolean }): void {
    const view = this.childSessions.get(childId);
    if (!view) {
      // 台账已摘但退订句柄残留（异常路径）—— 兜底释放句柄，保持幂等。
      this.childUnsubs.get(childId)?.();
      this.childUnsubs.delete(childId);
      return;
    }
    if (opts?.flushTail !== false) {
      // 子会话自己的 think 分流器同样要先吐尾巴（挂起的可能是行首反引号 run 等
      // 待定 token）—— 漏掉它会让转录尾段（典型：以代码块收尾的闭栏 ```）缺字。
      for (const seg of view.splitter.flush()) {
        this.pushChildSeg(view, seg.kind === 'thinking' ? 'think' : 'text', seg.text);
      }
      // 有挂起的尾条才冲（共享件的 `flushIfDirty` 自带脏位；`flush` 是无条件重发，
      // 没变过就会白发一帧）。
      view.stream.flushIfDirty();
    }
    // 只停表不 flush（dispose 路径 flushTail:false：emit 出口已随 dispose 关闭）。
    view.stream.cancel();
    this.childUnsubs.get(childId)?.();
    this.childUnsubs.delete(childId);
    this.childSessions.delete(childId);
    // 子会话 idle = **引擎自证子代理真的停了**（1.18.x 语义：该会话无在途回合）——
    // 后台 task 卡在这里收（completed；摘要若有会在注入回合补挂，见
    // settleBackgroundTaskCard 的 settled 分支）。dispose 路径不 emit（出口已关）。
    if (!this.disposed) {
      const meta = this.bgTaskCards.get(view.toolCallId);
      if (meta && !meta.settled) {
        this.settleBackgroundTaskCard(
          // 身份已确知：直接给 callId（精确锚定，避开同描述任务的歧义）
          { callId: view.toolCallId },
          { status: 'completed', text: L('子代理已结束（结果随后自动汇报）', 'Subagent finished (result follows)') },
        );
      }
    }
  }

  /** 子会话事件 → 父卡过程流（只取消息/part/子会话终态事件；子会话的回合状态机不进父回合）。 */
  private onChildSse(childSessionId: string, view: ChildSubagentView, evt: OpencodeSseEvent): void {
    // 陈旧 listener（释放后 hub 已派发在手的投递 / 重复投递）一律不再动作：
    // 释放后绝不再 emit，同时保证释放路径可重入。
    if (this.childSessions.get(childSessionId) !== view) return;
    const props = (evt.properties ?? {}) as Json;
    if (evt.type === 'message.updated') {
      // hub 严格按 properties.sessionID 分发 —— 子会话的 message.updated 只会到达
      // 这里（父会话的监听器收不到）。不在此登记角色，下面的 part 过滤就会把子代理
      // 的 part 全部丢掉（角色表恒空 → 转录恒空）。这里只记角色与**子代理模型**
      // （按模型分账用），不跑父回合的开络/上下文状态机（上下文水位是父会话的）。
      const info = props.info as Json | undefined;
      const mid = String(info?.id ?? '');
      if (mid) this.rememberMsg(this.messageRoles, mid, String(info?.role ?? ''));
      // 子代理自报模型（真机实测 1.18.x：assistant info 带 providerID/modelID，
      // 见 scripts/probe-opencode-subagent-usage.mjs）—— 子代理换模型时以最后一次为准。
      if (String(info?.role ?? '') === 'assistant') {
        const modelId = String(info?.modelID ?? '');
        const providerId = String(info?.providerID ?? '');
        if (modelId) view.model = providerId ? `${providerId}/${modelId}` : modelId;
      }
      return;
    }
    // 子会话终态 = session.idle（1.18.x 实证语义：该会话无在途回合，与 opencode 自己的
    // ACP runUntilIdle 同口径）或 session.status{status.type='idle'} 的同一信号：先冲刷
    // 挂起的尾段正文，再释放订阅。只收摊子会话，不碰父卡（父卡生命周期归父 task part /
    // 回执逻辑）；idle 后迟到的 part 快照与主会话同一口径不再收（尾段由增量 + 此处冲刷保底）。
    const status = (props.status ?? {}) as Json;
    if (evt.type === 'session.idle' || (evt.type === 'session.status' && status.type === 'idle')) {
      this.releaseChild(childSessionId);
      return;
    }
    if (evt.type !== 'message.part.updated') return;
    const part = props.part as Json | undefined;
    if (!part || String(part.sessionID ?? '') !== childSessionId) return;
    const role = this.messageRoles.get(String(part.messageID ?? ''));
    // 只丢**确知**是 user echo 的 part：早于本订阅的 message.updated 不会补发，
    // 已送达的 part 角色未知时实际上就是 assistant 的 —— 宁可多画也不能让转录
    // 丢空（漏记一条 message.updated 时同样由此兜住）。
    if (role === 'user') return;
    this.onChildPart(view, part);
  }

  /** 子会话 part → 过程流条目（text/reasoning 自算增量；tool 开条目、结果回填）。 */
  private onChildPart(view: ChildSubagentView, part: Json): void {
    const partID = String(part.id ?? '');
    switch (String(part.type ?? '')) {
      case 'text': {
        const full = String(part.text ?? '');
        const sent = view.partSent.get(partID) ?? 0;
        if (full.length <= sent) return;
        view.partSent.set(partID, full.length);
        const delta = full.slice(sent);
        // MiniMax 一类把 <think> 内联在 text 里，与主会话同一分流器口径。
        for (const seg of view.splitter.push(delta)) {
          this.pushChildSeg(view, seg.kind === 'thinking' ? 'think' : 'text', seg.text);
        }
        return;
      }
      case 'reasoning': {
        const full = String(part.text ?? '');
        const sent = view.partSent.get(partID) ?? 0;
        if (full.length <= sent) return;
        view.partSent.set(partID, full.length);
        this.pushChildSeg(view, 'think', full.slice(sent));
        return;
      }
      case 'tool': {
        const state = (part.state ?? {}) as Json;
        const input = (state.input ?? {}) as Json;
        const status = String(state.status ?? 'pending');
        const callId = String(part.callID ?? partID);
        // 「这条调用开过条目没有」按 id 查窗口内条目（**不持下标**：环形窗口 splice
        // 之后缓存的下标会指错条目，旧实现靠 `toolAt` 平移打补丁，共享件在类型上
        // 就不给下标，改成 `patchTool(callId)` 定位）。part 是全量快照、同一条调用
        // 会反复到达，故这一步不能省，否则每次快照都会再落一条重复条目。
        const known = view.stream.transcript.some((e) => e.toolCallId === callId);
        if (!known) {
          view.stream.pushToolCall({
            toolCallId: callId,
            text: String(part.tool ?? 'tool'),
            // 入参 / 工具类别是本引擎的口径（共享件不截工具文本，本处同样不计大小全文）。
            input: JSON.stringify(input),
            toolKind: mapToolKind(String(part.tool ?? '')),
          });
          // 刻意不 return：慢订阅时首个快照就可能已是终态（part 早跑完了），
          // 直接落到下面的终态回填，否则这次工具的输出永远拿不到。
        }
        // 终态才回填输出（running 期 output 可能是增量流，只认 completed/error）。
        if (status !== 'completed' && status !== 'error') return;
        const out =
          status === 'error' ? String(state.error ?? '') : String(state.output ?? (state.metadata as Json | undefined)?.output ?? '');
        // 幂等守卫（本引擎特有，刻意不并进共享件）：同一条终态快照反复到达时
        // 不重复回填、不重复下发。**现场读**条目（共享件写时复制，缓存对象会过期）。
        const entry = view.stream.transcript.find((e) => e.toolCallId === callId);
        if (!entry || (entry.output != null && entry.ok != null)) return; // 已回填，幂等
        // 自足式工具条目：结果补丁回**同一条**（改 kind='tool_result' 会丢掉与工具名的配对）。
        view.stream.patchTool(callId, {
          output: out,
          ok: status !== 'error',
        });
        return;
      }
      case 'step-finish': {
        // 子代理每一次 API 调用都是**真实计费、且属于本回合**。旧实现把它连同
        // 「子代理有自己的回合与 token 账」一起写在了注释里 —— 而那本账在全仓并不
        // 存在（唯一用量出口是 turn_end 的 usage），于是子代理烧掉的 token 在会话
        // 累计与全局统计里整笔消失。真机实测（scripts/probe-opencode-subagent-usage.mjs）：
        // 一次 task 子代理 3 次调用共 20880 token（in 1699 / out 94 / reasoning 15 /
        // cacheRead 19072），父回合的 step-finish 一行都不含。
        //
        // 口径与主会话 step-finish 同一套（input 不含缓存、output 含 reasoning）；
        // 带子代理自报的模型名（`view.model`）以便按模型分账 —— 未自报时不带模型，
        // 那部分 token 由统计侧的「残差归行模型」兜住，绝不丢账。
        //
        // 只入账、**不发 usage.update**：上下文水位是**父会话**的（子会话的 used
        // 与父模型的窗口无关），也不置 hasStepUsage —— 那是父消息级兜底的开关。
        //
        // 无在途回合（父回合已收尾、后台子代理还在跑）→ **丢弃并记审计**：此刻账已
        // 被 `finish()` 取空，入账只会被下一回合的 `reset()` 清掉或被错记进下一回合。
        // 台账契约是「只向**少计**方向容错，绝不向多计方向容错」，故宁可丢弃不清算；
        // 改动前这些 token 本就不计，这不是回归，只是不给它变坏的机会。
        if (!this.turnStartedAt) {
          // 只记日志不进 compatAudit：这是本仓的记账取舍（不是引擎降级指纹），
          // 审计面板是给「引擎行为变了」用的，别混进去。
          log.warn('engine.opencode', 'child step-finish after turn ended — usage dropped', { childSessionId: String(part.sessionID ?? '') });
          return;
        }
        const tokens = (part.tokens ?? {}) as Json;
        const cache = (tokens.cache ?? {}) as Json;
        this.turnUsage.addRaw(
          {
            input: num(tokens.input),
            cacheRead: num(cache.read),
            cacheWrite: num(cache.write),
            output: num(tokens.output) + num(tokens.reasoning),
          },
          { calls: 1, model: view.model },
        );
        return;
      }
      default:
        return;
    }
  }

  /** 子会话一段正文（text/think）→ 过程流。
   *
   *  **行源是本引擎的策略位**：opencode 的 part 文本里没有独立行源（对比 claude/codex/
   *  KAP 会把行摘进摘要事件），旧实现是从本段文本自算末个非空行。故这里用
   *  `line: false` 关掉共享件的自动行推导（它会去读正文尾缓冲的末行 —— 那是别家的
   *  口径），自己算好再 `setLine` 交给它。 */
  private pushChildSeg(view: ChildSubagentView, kind: 'text' | 'think', text: string): void {
    // 卡面进度行 = 本段末个非空行（≤160 字符，与旧 updateChildLine 一字不差）。
    const line = text.split(/\r?\n/).filter((l) => l.trim()).pop();
    // 先设行再落条目：共享件下发条目帧时带的是**当前**行值（旧实现也是先更新
    // view.line 再出卡），反了会让这帧带着上一段的行。
    if (line) view.stream.setLine(line.trim().slice(0, 160));
    // 条目组装（seq / 续写同条目 / 单条 8KB 头尾截断 / 环形窗口 / 结构事件时序）
    // 全在共享件里；这里只负责「这是哪一种正文」与行源。
    view.stream.pushText(text, { line: false, kind });
  }

  /** 一帧卡内进度下发（进度行与转录同通道：折叠卡的「在途实时进度行」读
   *  progress.line —— 共享件保证行不被冲空，每次下发都带当前值）。
   *  共享件把「结构事件前先冲刷尾条」的时序定死在内部，此处只建卡。 */
  private emitChildProgress(toolCallId: string, frame: SubagentProgressFrame): void {
    const updated = buildToolCard(
      {
        turnId: this.turnId,
        toolCallId,
        content: buildToolContent({ progress: frame }),
      },
      TOOL_CARD_OPTS,
    );
    if (updated) this.emit(updated);
  }

  private subscribe(): void {
    this.hubUnsub?.();
    this.hubUnsub = this.hub.subscribe(this.opts.cwd, this.sessionID, (evt) => this.onSse(evt));
    this.boundGen = this.host.gen;
  }

  /** prompt 前置：server 代次变了（崩溃重启）→ 验会话 + 重订阅。 */
  private async ensureLive(): Promise<void> {
    await this.host.ensure();
    if (this.host.gen === this.boundGen) return;
    this.catalog = await this.host.getCatalog();
    const res = await this.api(`/session/${this.sessionID}`);
    if (!res.ok) {
      // 服务端会话丢失（数据目录变化等）— 重建并同步 engineSessionId。
      this.sessionID = await this.createSession();
      this.emit({ type: 'session.meta', patch: { engineSessionId: this.sessionID } });
    }
    this.subscribe();
  }

  private onSse(evt: OpencodeSseEvent): void {
    if (this.disposed) return;
    this.turnWatchdog.feed();
    const props = evt.properties as Json;
    switch (evt.type) {
      case 'message.updated': {
        const info = props.info as Json | undefined;
        if (!info) return;
        const mid = String(info.id ?? '');
        const role = String(info.role ?? '');
        // 子会话（子代理）的消息：只记 role（其 part 由 onChildPart 消费），
        // 不进父会话的开络/用量状态机 —— 子代理有自己的回合与 token 账。
        const childOf = String(info.sessionID ?? '');
        if (childOf && this.childSessions.has(childOf)) {
          if (mid) this.rememberMsg(this.messageRoles, mid, role);
          return;
        }
        // 无 prompt 在途时出现新 assistant 消息 = 引擎自发回合（后台任务结果
        // 注入的接续回合；session.status busy 未达时的兜底开络触发）。已知
        // mid 的尾随更新（idle 后的 token 刷新等）不开络。
        if (role === 'assistant' && mid && !this.turnDone && !this.messageRoles.has(mid)) {
          this.openSpontaneousTurn();
        }
        if (mid) this.rememberMsg(this.messageRoles, mid, role);
        const msgMode = String(info.mode ?? '');
        if (mid && msgMode) this.rememberMsg(this.messageModes, mid, msgMode);
        // 压缩消息标自发回合细分（task 优先：注入与压缩不同回合）。
        if (msgMode === 'compaction' && this.spontaneous && !this.envelopeKind) this.envelopeKind = 'compact';
        // compaction 摘要消息不计入回合 token 统计：其 input ≈ 压缩前全量上下文，
        // 记入会让回合统计与 ContextRing 在压缩刚结束时瞬显满窗（实测 1.18.9）。
        if (role === 'assistant' && msgMode !== 'compaction') {
          const tokens = info.tokens as Json | undefined;
          if (tokens) {
            const cache = (tokens.cache ?? {}) as Json;
            this.turnTokens = {
              input: num(tokens.input),
              output: num(tokens.output),
              reasoning: num(tokens.reasoning),
              cacheRead: num(cache.read),
              cacheWrite: num(cache.write),
            };
          }
          this.turnCost = num(info.cost) || this.turnCost;
        }
        return;
      }
      case 'message.part.updated':
        this.onPart(props.part as Json | undefined);
        return;
      case 'session.idle':
        // 回合结束的唯一 resolve 信号（探针实测 error → idle 顺序）。
        // cancelRequested = 用户主动中止：统一报 cancelled（即使 abort 途中
        // 引擎报了 error 事件），赛马编排器据此不自动重试。
        // 自发回合（后台结果接续 / 压缩）走包络收尾。
        if (this.spontaneous) {
          this.closeSpontaneousTurn();
          return;
        }
        this.finishTurn(this.cancelRequested ? 'cancelled' : this.turnHadError ? 'error' : 'end_turn');
        return;
      case 'session.compacted': {
        // 压缩完成（手动 summarize 或引擎 overflow 自动压缩，实测 1.18.9 均推送）：
        // 合成一条完成的工具行提示 — completed 态不进 trackTurnText 的重置分支，
        // 赛马 transcript 无损。
        const compacted = buildToolCard(
          {
            turnId: this.turnId,
            toolCallId: 'compacted-' + Date.now(),
            title: L('已压缩上下文', 'Context compacted'),
            toolKind: 'compact',
            status: 'completed',
          },
          TOOL_CARD_OPTS,
        );
        if (compacted) this.emit(compacted);
        return;
      }
      case 'session.status': {
        // compact / 后台结果注入等无 prompt 在途的引擎工作：busy 即合成自发
        // 回合包络（openSpontaneousTurn 幂等）；正常回合的 running/idle 由
        // runTurn/finishTurn 自管（turnDone 在 = 回合中，不覆盖）。
        const t = String(((props.status as Json | undefined) ?? {}).type ?? '');
        if (t === 'busy') {
          this.openSpontaneousTurn();
        } else if (t === 'idle') {
          // 自发回合的收尾双通道之一：压缩等不走 prompt 循环的工作可能只发
          // status idle 不发 session.idle —— 任一先到即收（后到幂等）。
          if (this.spontaneous) this.closeSpontaneousTurn();
          else if (!this.turnDone) this.emit({ type: 'session.status', status: 'idle' });
        }
        return;
      }
      case 'session.error': {
        const error = props.error as Json | undefined;
        const data = (error?.data ?? {}) as Json;
        const message = String(data.message ?? error?.name ?? L('未知引擎错误', 'Unknown engine error'));
        this.turnHadError = true;
        // 用户主动中止时，abort 端点内部会把中止本身报成
        // MessageAbortedError/Aborted（探针 1.18.16 实测）——这不是供应商
        // 错误，不应落一张 "Aborted" 错误卡；真正的 stop 提示由随后的
        // session.idle → turn.ended(cancelled) 统一呈现。
        if (this.cancelRequested && (String(error?.name ?? '') === 'MessageAbortedError' || /abort/i.test(message))) {
          return;
        }
        this.emit({ type: 'error', turnId: this.turnId, source: 'provider', message });
        return;
      }
      case 'permission.updated':
      case 'permission.asked': {
        // 1.17.x 发 permission.updated（Permission 对象）；1.18.x 改名
        // permission.asked（Request 对象，无 title、tool 下挂 callID）。
        // 两套字段兼容取值，避免升级 server 后权限卡消失。
        const id = String(props.id ?? '');
        if (!id) return;
        // 赛马无人值守（unattended）视同 auto 档自动应答，防角色会话死锁
        //（对齐 ClaudeAdapter unattended）。
        if (this.mode === 'auto' || this.mode === 'yolo' || this.opts.unattended) {
          this.pendingPermissions.add(id);
          this.answerPermission(id, this.mode === 'yolo' ? 'always' : 'once');
          return;
        }
        const tool = (props.tool ?? {}) as Json;
        this.pendingPermissions.add(id);
        this.emit({
          type: 'permission.request',
          turnId: this.turnId,
          requestId: id,
          isQuestion: false,
          title: String(props.title ?? props.type ?? props.permission ?? L('权限请求', 'Permission request')),
          toolCallId: firstString(props.callID, tool.callID),
          options: permissionOptions(),
        });
        this.emit({ type: 'session.status', status: 'awaiting' });
        this.turnWatchdog.pause();
        return;
      }
      case 'question.asked': {
        // 模型结构化提问（v1.1.7+ question 工具）：逐问出提问卡，收齐
        // POST /question/{id}/reply。交互模式（含 auto/yolo）一律出卡 ——
        // 提问不是权限门，自动驳回会让模型收到「用户驳回」空答（对齐 claude
        // bypassPermissions 空答事故）。仅无人值守（赛马）直接 reject
        //（不造假答案、防死锁）。
        const id = String(props.id ?? '');
        if (!id) return;
        if (this.opts.unattended) {
          // 无人值守（赛马）下 plan_exit 提问同样要先把计划全文投出去：赛马只读
          // 角色默认 planMode:true，plan.document 是该场景下方案**唯一**的通道
          //（提问卡被整体 reject、审批区又不接受无人值守会话的操作）。缺这一步
          // 会让 opencode 选手的方案只剩正文残片 → 赛马误判「未产出内容」
          //（2026-09-25 codex 同型事故，opencode 是同一缺口的另一入口）。
          // 不建 flow、不挂 pendingPlanExit：本端不会应答，reject 让模型继续。
          // questionRequestId 不带 —— 手机端据此合成审批卡，无人值守场景下那张
          // 卡永远无人能答（见 remoteService plan.document 分支守卫）。
          const questions = this.parseQuestions(props.questions);
          if (this.isPlanExitQuestion(questions)) {
            void this.emitPlanDocument(questions[0]!.question);
          }
          void this.api(`/question/${id}/reject`, { method: 'POST', body: '{}' }).catch(() => undefined);
          return;
        }
        this.surfaceQuestionFlow(id, props);
        return;
      }
      case 'question.replied':
      case 'question.rejected': {
        // 他端应答/驳回回声 — 本端挂起的同单提问流清账收卡。
        const id = firstString(props.requestID) ?? '';
        const flow = id ? [...this.questionFlows.values()].find((f) => f.serverId === id) : undefined;
        if (flow) this.settleQuestionFlowEcho(flow);
        return;
      }
      case 'permission.replied': {
        // 他端应答（或本端确认回声）— 解除挂起态。
        // 1.17.x 字段 permissionID/response；1.18.x 改 requestID/reply。
        const id = firstString(props.permissionID, props.requestID) ?? '';
        if (id && this.pendingPermissions.delete(id)) {
          this.emit({ type: 'permission.resolved', requestId: id, optionId: firstString(props.response, props.reply) });
          if (this.turnDone) this.emit({ type: 'session.status', status: 'running' });
        }
        return;
      }
      case 'todo.updated': {
        const todos = Array.isArray(props.todos) ? (props.todos as Json[]) : [];
        const entries: PlanEntry[] = todos
          .filter((t) => String(t.status ?? '') !== 'cancelled')
          .map((t) => ({
            content: String(t.content ?? ''),
            status: mapTodoStatus(String(t.status ?? 'pending')),
            priority: t.priority ? String(t.priority) : undefined,
          }));
        this.emit({ type: 'plan.update', turnId: this.turnId, entries });
        return;
      }
      default:
        // session.status/diff/updated 等已知事件静默；真正未知的类型进
        // 兼容审计（版本漂移防御 + 维护者可见）。
        if (!KNOWN_IGNORED_SSE.has(evt.type)) {
          compatAudit.record('opencode', 'unknown-event', `sse:${evt.type}`, evt);
        }
        return;
    }
  }

  /** part 全量快照 → 增量事件。用户消息的 part 回声按 role 过滤。 */
  private onPart(part: Json | undefined): void {
    if (!part) return;
    // 后台任务结果注入的收账嗅探先于 role 过滤：synthetic user 文本 part
    // 是「任务完成」在协议面的唯一可达信号（无任务生命周期 SSE 事件）。
    if (part.type === 'text' && part.synthetic === true) this.settleBackgroundOnTaskInject(part);
    // 用户主动中止后不再渲染任何 part：opencode 的 abort 不会立刻截断已生成
    // 的 part 快照，若继续翻译会看到「已显示 Aborted/Stopped，后面又冒出
    // 一段输出」。这些尾巴统一丢弃。
    if (this.cancelRequested) return;
    // 回合已收尾（turnDone 已清空）后的迟到 part 快照同样丢弃。实测 abort
    // 顺序是 session.error → session.idle → message.part.updated（最终全量
    // 快照排在 idle 之后）；若不拦，渲染层会把这段文本追加到 turn_end 之后。
    if (!this.turnDone) return;
    const mid = String(part.messageID ?? '');
    const role = this.messageRoles.get(mid);
    if (role !== 'assistant') return; // user echo 或 role 未知（实测 message.updated 先于 part）
    // compaction 消息的 part（摘要文本/推理/step-finish）全静默：摘要不属于
    // 用户可见回答，流入上一回合气泡只会误导；压缩完成由 session.compacted 提示。
    if (this.messageModes.get(mid) === 'compaction') return;
    const partID = String(part.id ?? '');
    const turnId = this.turnId;
    switch (part.type) {
      case 'text': {
        const full = String(part.text ?? '');
        const sent = this.partSent.get(partID) ?? 0;
        if (full.length > sent) {
          this.partSent.set(partID, full.length);
          for (const p of this.splitter.push(full.slice(sent))) {
            this.emit({ type: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId, text: p.text });
          }
        }
        return;
      }
      case 'reasoning': {
        const full = String(part.text ?? '');
        const sent = this.partSent.get(partID) ?? 0;
        // 引擎报的真实思考起止时间（SSE 快照常整段突发送达，渲染端
        // 墙钟会把几秒的思考算成几十毫秒 — 时长以 part.time 为准）。
        const time = (part.time ?? {}) as Json;
        const durationMs =
          typeof time.start === 'number' && typeof time.end === 'number' && time.end > time.start
            ? time.end - time.start
            : undefined;
        const delta = full.length > sent ? full.slice(sent) : '';
        // 无新增量且无新时长可报 → 静默；纯时长回填用空 delta 携带。
        if (!delta && (durationMs === undefined || this.reasoningEndSent.has(partID))) return;
        this.partSent.set(partID, full.length);
        if (durationMs !== undefined) this.reasoningEndSent.add(partID);
        this.emit({ type: 'thinking.delta', turnId, text: delta, durationMs });
        return;
      }
      case 'tool': {
        const state = (part.state ?? {}) as Json;
        const input = (state.input ?? {}) as Json;
        const meta = (state.metadata ?? {}) as Json;
        // 后台子代理启动嗅探（metadata.background 到达 = 真实启动）。
        this.sniffBackgroundTask(part, state, input, meta);
        const tool = String(part.tool ?? 'tool');
        const status = String(state.status ?? 'pending');
        // 运行中 shell 把实时输出推在 metadata.output；完成后才有 state.output。
        const output =
          status === 'error'
            ? String(state.error ?? '')
            : state.output
              ? String(state.output)
              : meta.output
                ? String(meta.output)
                : '';
        const loc = firstString(input.filePath, input.path, input.file);
        // ★ 已收终态的后台 task 卡：重复快照**整帧不发**（三轮对抗评审主-1）。
        // 只保护 status 不够 —— 本帧的 content 仍以派发态重写（receipt / background /
        // 「已在后台运行」），而 content 是**浅合并**（`{...prev, ...next}`）：终态帧里
        // 显式翻回的 `receipt:false` / `background:false` 与摘要文本会被盖回派发态，
        // 而渲染层两个徽标与「回执 / 结果摘要」标签都**不看 status** → 一张 completed
        // 的卡重新挂上 `in background` + `dispatched`。若注入恰是被 server 丢弃的那一路
        //（契约 199 已声明 opencode 是「降级终态通道」），这回退会永久滞留 —— 正是本批
        // 要消灭的观感。
        // 顺带堵掉一处放大：不再为**已释放**的子会话重复 `subscribeChild`（重复快照会
        // 重订阅一个已 idle 的死会话，泄漏一个 hub listener 直到 dispose）。
        if (
          tool.toLowerCase() === 'task' &&
          meta.background === true &&
          this.bgTaskCards.get(String(part.callID ?? partID))?.settled === true
        ) {
          return;
        }
        // 前台 task 工具派生真实子会话（tool/task.ts sessions.create({parentID})），
        // 子会话 id 在 state.metadata.sessionId —— 订阅它即可拿到子代理自己的
        // 过程流（思考/正文/工具入参/结果）。后台派发（metadata.background）同样
        // 建子会话，一并订阅。
        if (tool.toLowerCase() === 'task') {
          const childId = firstString(meta.sessionId, meta.sessionID);
          const callId = String(part.callID ?? partID);
          if (childId && callId) {
            // 父卡先开（子会话的 part 可能先于父 task part 的终态到达）。
            this.openChildCard(callId, String(part.tool ?? 'task'), firstString(state.title, input.subagent_type, input.description), input);
            this.subscribeChild(childId, callId);
          }
        }
        // 后台 task（实验门后 `metadata.background===true`，与 sniffBackgroundTask 同条件）：
        // 引擎立刻返回的 `<task id=… state=running>` XML 是**派发回执**而非执行结果。
        // 卡的处理对齐 claude 的形态（2026-09-21）：**派发侧保持 in_progress** —— 引擎把
        // part 报成 completed 是回执语义，照搬会让卡立刻转灰，而子代理还在服务端跑、
        // 过程流与结果随后还要落到同一张卡上（「灰卡却看不到过程」的观感来源）。
        // 收卡点有三（都在**有证据**处；刻意不按回合起跑收 —— 见 bgTaskCards 字段注释）：
        // ① 注入回合（settleBackgroundOnTaskInject，按 jobId/描述锚卡）；② 子会话 idle
        //（releaseChild：引擎自证子代理已停）；③ server 进程更替（host exit，job 随进程全灭）。
        let content = buildToolContentFromPart(tool, output, input, meta);
        let bgTask = false;
        let bgTaskDesc: string | undefined;
        let bgJobId: string | undefined;
        // part 快照会**重复到达**（`openedChildCards` 就是为此建的）——已收终态的卡
        // 走上面那条「整帧不发」的早退（对抗评审次1 + 三轮主-1），此处只会处理在跑的卡。
        if (tool.toLowerCase() === 'task' && meta.background === true) {
          bgTask = true;
          bgTaskDesc = firstString(state.title, input.description);
          // 收卡锚点：**协议内的 jobId**（`state.metadata.jobId`，1.18.9 包源实证；
          // 回执 XML `<task id="…">` 与注入文本同用它）—— 描述匹配只是兜底，
          // 同名任务 / 描述被截断时它会失效（对抗评审 M3 实测：本仓夹具里
          // `metadata.jobId: 'job-c1'` 与注入 `<task id="job-c1">` 是同一个 id）。
          bgJobId =
            typeof meta.jobId === 'string' && meta.jobId
              ? meta.jobId
              : /<task id="([^"]+)"/.exec(String(output ?? ''))?.[1];
          content = content ?? {};
          content.receipt = true;
          content.background = true;
          content.text = bgTaskDesc
            ? L(`已在后台运行，完成后自动汇报 — ${bgTaskDesc}`, `Running in background; will report back when done — ${bgTaskDesc}`)
            : L('已在后台运行，完成后自动汇报', 'Running in background; will report back when done');
        }
        // task 工具的真实任务书 = 派发入参 input.prompt（opencode task 工具入参
        // 实测形态 {description, prompt, subagent_type}）。回执卡也带 —— 回执
        // 文案只交代去向，任务书才是「派发了什么」的权威。
        if (tool.toLowerCase() === 'task') {
          const captured = captureTaskPrompt(input.prompt);
          if (captured) content = { ...(content ?? {}), ...captured };
          // 类别徽标数据源：input.subagent_type（回执卡同样可带，形态同上）。
          const agentType = typeof input.subagent_type === 'string' ? input.subagent_type.trim() : '';
          if (agentType) content = { ...(content ?? {}), subagent: { ...(content?.subagent ?? {}), agentType } };
        }
        // 前台 task 终态 = 子会话也跑完了：过程流已收全，此刻释放子会话订阅
        //（/event 是 directory 级全流，长期挂着的子订阅只会浪费分发）。
        // 后台派发例外（meta.background）：卡保持 in_progress（等子代理自己的终点），
        // 子代理仍在服务端续跑 —— 此刻退订等于把它后续的过程流（转录的唯一来源）
        // 整段丢掉，也会让「子会话 idle 收卡」这条证据链断掉。
        if (tool.toLowerCase() === 'task' && (status === 'completed' || status === 'error') && meta.background !== true) {
          const callId = String(part.callID ?? partID);
          for (const [childId, view] of this.childSessions) {
            if (view.toolCallId !== callId) continue;
            this.releaseChild(childId); // 收摊唯一出口：冲刷尾段 + 退订 + 摘账
          }
        }
        const card = buildToolCard(
          {
            turnId,
            toolCallId: String(part.callID ?? partID),
            title:
              firstString(state.title, input.command, input.pattern) ??
              (loc ? String(loc).split(/[\\/]/).filter(Boolean).pop() || tool : tool),
            toolKind: mapToolKind(tool),
            toolName: tool,
            // 后台 task 卡派发侧**保持 in_progress**（见上方 bgTask 注释）：引擎的
            // completed 在这里是「派发回执」语义，不是「活儿干完了」。
            status: bgTask ? 'in_progress' : mapToolStatus(status),
            content,
            locations: loc ? [loc] : undefined,
          },
          TOOL_CARD_OPTS,
        );
        if (card) this.emit(card);
        // 登记后台 task 卡台账（收卡锚点 = jobId 优先、描述兜底；上限 32）。
        if (bgTask) {
          this.bgTaskCards.set(String(part.callID ?? partID), { desc: bgTaskDesc, jobId: bgJobId, turnId, settled: false });
          // 超限丢最旧，但**优先丢已收终态的条目**：未收终态的是活卡，台账是它唯一的
          // 收卡依据（host exit 只扫台账），丢了就再没有收敛点 → 永远转圈。
          // 代价（终审次-N1 记录在案）：条目同时是「这张卡已收终态」的记忆，被逐出后
          // 同一 part 的重复快照会再次走完整派发路径、把卡复位回派发态（并重新
          // subscribeChild）。触发条件是**同时**有 33+ 个后台任务且老 part 重推 ——
          // 真实使用极罕见，且相对「丢活卡」（永远转圈 + 谎报中断）是可接受的取舍。
          while (this.bgTaskCards.size > 32) {
            const keys = [...this.bgTaskCards.keys()];
            const victim = keys.find((k) => this.bgTaskCards.get(k)?.settled === true) ?? keys[0];
            if (victim === undefined) break;
            if (this.bgTaskCards.get(victim)?.settled !== true) {
              log.warn('engine.opencode', 'background task card evicted while still open', { callId: victim, alive: this.bgTaskCards.size });
            }
            this.bgTaskCards.delete(victim);
          }
        }
        return;
      }
      case 'step-finish': {
        // 每个 step-finish = 一次真实 LLM 请求完成：计 API 调用次数并刷上下文占用。
        // 1.18.x 的消息级 tokens 每 step 覆盖（成本才累加），回合统计必须在
        // 这里逐步累计，否则工具循环多步回合只记到最后一步的用量。
        const tokens = (part.tokens ?? {}) as Json;
        const cache = (tokens.cache ?? {}) as Json;
        const input = num(tokens.input);
        const output = num(tokens.output);
        const reasoning = num(tokens.reasoning);
        const cacheRead = num(cache.read);
        const cacheWrite = num(cache.write);
        this.turnUsage.addRaw({ input, cacheRead, cacheWrite, output: output + reasoning }, { calls: 1 });
        this.hasStepUsage = true;
        const used = input + output + reasoning + cacheRead + cacheWrite;
        const max = this.entryOf(this.modelId)?.contextWindow ?? 0;
        if (used > 0) this.emit({ type: 'usage.update', used, size: max });
        return;
      }
      default:
        // step-start / snapshot / patch / file 等已知 part 静默；未知的入账。
        if (!KNOWN_IGNORED_PARTS.has(String(part.type ?? ''))) {
          compatAudit.record('opencode', 'unknown-event', `part:${String(part.type ?? '')}`, part);
        }
        return;
    }
  }

  /** 在途用量快照（error 收尾兜底 / 退出冲账 / 周期检查点）—— 与下方 finishTurn
   *  **同源构造**（同一份回合账 + 同一套字段集）。**纯只读**；零累计且零调用返回 null。
   *
   *  ★ 「无 step-finish 的兜底量」只并入**快照视图**，不落账 —— 本方法会被
   *  `SessionManager` 的周期检查点（30s sweep）在**回合中途**调用，落账就会把随后到达的
   *  `step-finish` 算两遍：协议次序是「消息级 tokens 先于 step-finish」（本文件
   *  `:576-582` 的用例钉着），sweep 正好落进那个间隙时该步 token 翻倍。
   *  兜底的**唯一落账点**是 `finishTurn`（`prepareUsage`）。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.syncUsageContext(); // 只 setContext（不参与算术）
    const base = this.turnUsage.snapshot();
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return base;
    // 兜底量折成同样口径后**只并入这个视图**。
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

  /** 无 step-finish 的异常回合兜底：把消息级快照（`turnTokens`）补进回合账。
   *  step-finish 已进账（或本兜底已补过）则不补 —— `snapshot()` 与 `finish()`
   *  会先后经过这里，重复补入会把最后一次调用算两遍。 */
  private feedFallbackUsage(): void {
    const t = this.turnTokens;
    if (this.hasStepUsage || !t) return;
    this.turnUsage.addRaw({ input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output + t.reasoning });
    this.hasStepUsage = true;
  }

  /** 上下文水位同步进回合账：`contextUsed` = **最后一次调用的全量**（消息级快照
   *  口径，不是逐步累计总和）；无消息级快照的异常回合退回累计全量。
   *  `contextMax` 取静态目录（`entryOf(modelId)?.contextWindow`）。只存不参与
   *  算术，故每次出口前同步一次即可。 */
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
    for (const p of this.splitter.flush()) {
      this.emit({ type: p.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId: this.turnId, text: p.text });
    }
    // 回合统计优先 step-finish 逐步累计（消息级 tokens 每步覆盖，拿快照只会
    // 记到最后一步）；无 step-finish 的异常回合退回消息级快照兜底
    //（见 feedFallbackUsage）。三桶互斥 → 总上行的归一在入账处收口。
    this.prepareUsage();
    const usage: UsageInfo | undefined = this.turnUsage.finish();
    if (this.turnCost > 0) {
      this.emit({
        type: 'usage.update',
        used: usage?.contextUsed ?? 0,
        size: usage?.contextMax ?? 0,
        costUsd: this.turnCost,
      });
    }
    this.emit({
      type: 'turn.ended',
      turnId: this.turnId,
      stopReason,
      backgroundKind,
      // 回合收尾快照：引擎侧仍有未完结的后台工作（存活 / 注入丢失待兜底收账）。
      backgroundPending: this.bg.hasPending(),
      usage,
      durationMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined,
    });
    // 回合已收尾：清掉 `turnStartedAt` 兼作「**无在途回合**」信号 —— 用于拦截
    // 父回合结束后才到达的子代理 step-finish（见 onChildPart 的 step-finish 分支）。
    this.turnStartedAt = 0;
    done();
  }

  // -------------------------------------------------- 后台任务挂起账本
  // 降级收账链路（对齐 KimiAdapter ACP 模式；实证依据见文件头与 bg 字段
  // 注释）：启动嗅探 → register；完成靠接续回合收账 / 新回合起跑兜底。
  // 「消停」判定与完成语义延迟的契约见 types.ts background.status /
  // turn.ended.backgroundPending。
  // 计数算术全部收口在共享件 `../backgroundLedger`（唯一实现）；本适配器只留
  // 「谁算后台任务 / 谁算终态」的协议知识与 drain 的广播次序编排。

  /** 启动嗅探：task 工具 part 的 state.metadata.background === true →
   *  登记进账本并广播。该标记由引擎在实验门（OPENCODE_EXPERIMENTAL_
   *  BACKGROUND_SUBAGENTS）之后写入 —— 未开门时工具报错返回、无此标记，
   *  故到达即真实启动（input.background 只是入参意图，不能凭它计数）。
   *  callID 去重由账本负责（register 返回 false = 重复帧，早退）；
   *  标题交账本随快照带出。 */
  private sniffBackgroundTask(part: Json, state: Json, input: Json, meta: Json): void {
    if (meta.background !== true) return;
    const toolCallId = String(part.callID ?? part.id ?? '');
    const title = firstString(state.title, input.description);
    if (!this.bg.register(toolCallId, { title })) return;
    log.info('engine.opencode', 'background subagent start sniffed from task tool metadata', { alive: this.bg.alive, toolCallId });
  }

  /** 完成收账：接续回合的 synthetic user 文本 part（<task id=… state=…> +
   *  <summary>Background task completed/failed: 描述</summary> —— 包源实证
   *  TaskTool.injectBackgroundResult 的注入格式）→ 结算账本（alive−1）并广播
   *  terminated 快照。part.updated 多次快照按 partID 去重。
   *  终态无 id 可锚（注入文本里的 job id 与登记 key 不同源）→ `'ignore'` 档：
   *  alive 已 0 时整体空转（账本负责该早退），不误熄别人的「后台运行中」徽章。
   *  `envelopeKind` 是**无条件**执行：注入到达即证明这是任务接续回合，与账本
   *  是否还有存活任务无关（账本已零时不再广播，但回合仍标 background/task）。 */
  private settleBackgroundOnTaskInject(part: Json): void {
    const text = String(part.text ?? '');
    if (!/^<task id="[^"]+" state="[^"]+">/.test(text)) return;
    const partID = String(part.id ?? '');
    if (partID && this.bgInjectSniffed.has(partID)) return;
    if (partID) this.bgInjectSniffed.add(partID);
    // 当前/即将到来的自发回合 = 后台结果接续回合（kind 细分供渲染层补发队列）。
    this.envelopeKind = 'task';
    const title = /<summary>Background task (?:completed|failed): ([^<]*)<\/summary>/.exec(text)?.[1];
    if (this.bg.settle({ title, onUnderflow: 'ignore' })) {
      log.info('engine.opencode', 'background subagent result injected; ledger settled', { alive: this.bg.alive });
    }
    // 收掉对应的后台 task 卡（对齐 claude：派发侧保持 in_progress，结果到达才收）。
    // 锚点 = 注入文本里的 `<task id="…">`（与派发回执的 `<task id>` 同源）+ 描述兜底。
    const jobId = /<task id="([^"]+)"/.exec(text)?.[1];
    // 结果正文优先于摘要描述：这段注入文本里**两者同时都在**，卡面要的是交付物本身
    //（`<summary>` 只是「哪个任务、成了没有」，与卡头标题重复）。真机探针实证
    //（.dev/_oc-bg-result-probe.mjs）：信封正文 === 子会话最后一条 assistant text 全文。
    const result = extractBackgroundTaskResult(text);
    this.settleBackgroundTaskCard(
      { jobId, desc: title },
      { status: /Background task failed/.test(text) ? 'failed' : 'completed', text: title, result },
    );
  }

  /** 后台 task 卡的**收尾出口**：按 **jobId** 精确锚（描述兜底）收卡。
   *
   *  · 已 `settled`（子会话先 idle 收过一轮）→ 只**补文本**，status 默认不再动；
   *    **唯一例外**是注入为 `failed` 而当前不是（单向降级，见下）；
   *  · 匹配 0 张或多张 → 不动作、只记告警（宁可漏收，绝不误收别人的卡）；
   *  · 条目**保留**（settled 只改标记）—— 台账同时是「这张卡已收终态」的记忆，
   *    摘除会让下一次重复 part 快照读不到条目、把卡复位回派发态（三轮主-1 的次生窗口）。
   *  注意：本方法**只由确有证据的调用点**驱动（注入回合 / 子会话 idle / server 更替），
   *  刻意不做「按回合起跑猜测」—— 后台任务跨回合存活是既定用法（见字段注释）。
   *
   *  `opts.result` = **真结果正文**（只有注入回合拿得到，见
   *  `extractBackgroundTaskResult`）。有它就用它当卡面文本；没有才回退
   *  `opts.text`（摘要描述，或 `releaseChild` 的「结果随后自动汇报」占位）——
   *  未收终态的卡先由子会话 idle 收一轮占位，注入回合再补挂正文（`settled`
   *  分支只补文本、不动 status，正是为这条升级路径留的）。 */
  private settleBackgroundTaskCard(
    anchor: { callId?: string | undefined; jobId?: string | undefined; desc?: string | undefined },
    opts: { status: 'completed' | 'failed' | 'canceled'; text?: string; result?: string },
  ): void {
    // 身份已确知（`releaseChild` 手里就有 callId）时不走模糊锚定 —— 否则两个同描述、
    // 双缺 jobId 的任务会 hits=2 被拒收、漏到 host exit（还触发主1 的误报中断；
    // 对抗评审次3）。
    const byCall = anchor.callId ? [...this.bgTaskCards].filter(([id]) => id === anchor.callId) : [];
    const byJob = byCall.length || !anchor.jobId ? [] : [...this.bgTaskCards].filter(([, v]) => v.jobId === anchor.jobId);
    const byDesc = byCall.length || byJob.length || !anchor.desc ? [] : [...this.bgTaskCards].filter(([, v]) => v.desc === anchor.desc);
    const hits = byCall.length ? byCall : byJob.length ? byJob : byDesc;
    if (hits.length !== 1) {
      log.warn('engine.opencode', 'background task card not uniquely anchored', {
        jobId: anchor.jobId,
        desc: anchor.desc,
        hits: hits.length,
      });
      return;
    }
    const [callId, meta] = hits[0]!;
    // settled 过就不再改终态（迟到的注入只补摘要文本）—— **唯一例外**：注入带来 `failed`
    // 而当前不是。`releaseChild` 的 idle 只证明「子代理停了」，不证明「成了」；注入文本里的
    // `Background task failed` 才是真终态。没有这条单向闸，失败任务在「注入晚到 / 被 server
    // 丢弃」时永远显示 completed = 谎报成功（三轮对抗评审次-2）；反过来把 failed 洗成
    // completed 的方向**不允许** —— 只有乐观方向需要闸。
    const canRewriteStatus = !meta.settled || (opts.status === 'failed' && meta.settledStatus !== 'failed');
    // 真结果正文优先（注入回合同帧带来）；没有正文才回退摘要描述 / idle 占位文案。
    const body = opts.result ?? opts.text;
    const card = buildToolCard(
      {
        turnId: meta.turnId,
        toolCallId: callId,
        ...(canRewriteStatus ? { status: opts.status } : {}),
        content: buildToolContent({
          // 显式翻回：派发期挂的是「派发回执 / 后台运行中」，终态到了要正名。
          receipt: false,
          background: false,
          ...(body ? { text: body } : {}),
        }),
      },
      TOOL_CARD_OPTS,
    );
    if (card) this.emit(card);
    if (canRewriteStatus) meta.settledStatus = opts.status;
    meta.settled = true;
  }

  /** 引擎（重）启动 / server 进程更替 = 后台 job 全灭（job 是 server 进程内
   *  fiber，注入 fiber 与之同生死）—— 账本归零并广播 reset 自愈渲染层。
   *  注入去重集一并清掉（新事件代级里 partID 可重用）。 */
  private resetBackgroundLedger(): void {
    this.bg.rollback();
    this.bgInjectSniffed.clear();
  }

  /** 引擎自发回合（无 prompt 在途）：后台任务结果注入的接续回合 / 手动或
   *  overflow 自动压缩 —— 协议面无 turn 边界事件，按「session.status busy /
   *  新 assistant 消息」合成 turn 包络，session.idle 或 status idle 收尾
   * （finishTurn 复用，对齐 codex/omp 的自发回合建模）。幂等：回合包络
   *  在（turnDone）即不重开。 */
  private openSpontaneousTurn(): void {
    if (this.turnDone || this.disposed) return;
    this.turnHadError = false;
    this.cancelRequested = false;
    this.splitter.reset();
    this.turnTokens = undefined;
    this.turnUsage.reset();
    this.hasStepUsage = false;
    this.turnCost = 0;
    this.turnStartedAt = Date.now();
    this.spontaneous = true;
    const turnId = ++this.turnId;
    this.emit({ type: 'turn.started', turnId });
    this.emit({ type: 'session.status', status: 'running' });
    this.turnWatchdog.arm();
    // finishTurn 的收尾回调 = runTurn finally 的等价物（回收看门狗）。
    this.turnDone = () => this.turnWatchdog.disarm();
  }

  /** 自发回合收尾：stopReason='background' + 细分 kind（渲染层据此补发
   *  排队消息、不触自动压缩，见 types.ts backgroundKind）。未知的自发工作
   *  按 'task' 计（opencode 无 goal 续跑概念，自发回合都是一次性工作）。 */
  private closeSpontaneousTurn(): void {
    const kind = this.envelopeKind ?? 'task';
    const reason = this.cancelRequested ? 'cancelled' : this.turnHadError ? 'error' : 'background';
    this.finishTurn(reason, reason === 'background' ? kind : undefined);
    if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
  }

  // -------------------------------------------------------------- helpers

  private emitModels(): void {
    this.emit({
      type: 'models.update',
      current: this.modelId,
      available: this.catalog.models.map((m) => m.slug),
    });
  }

  private entryOf(slug: string): (typeof this.catalog.models)[number] | undefined {
    return this.catalog.models.find((m) => m.slug === slug);
  }

  private parseModel(): { providerID: string; modelID: string } {
    const idx = this.modelId.indexOf('/');
    if (idx <= 0) return { providerID: '', modelID: '' };
    return { providerID: this.modelId.slice(0, idx), modelID: this.modelId.slice(idx + 1) };
  }

  /** 额外根目录 → 会话级 external_directory allow 规则。pattern 用正斜杠
   *  `dir/*`：opencode 的 Wildcard.match 把 `*` 展开为跨斜杠的 `.*` 且
   *  双侧反斜杠归一化，整棵子树（含嵌套子目录的请求 glob）都命中。 */
  private extraDirRules(): Json[] {
    return (this.opts.extraDirs ?? []).map((dir) => ({
      permission: 'external_directory',
      pattern: `${dir.replaceAll('\\', '/').replace(/\/+$/, '')}/*`,
      action: 'allow',
    }));
  }

  /** 新建会话；多根工作区时建会 body 直接携带预放行规则（会话级
   *  ruleset 经 merge 后优先于 agent 默认的 external_directory ask）。
   *  旧版 server 不认 permission 字段时退回空 body 重试，不阻断建会。 */
  private async createSession(): Promise<string> {
    const rules = this.extraDirRules();
    let res = await this.api('/session', {
      method: 'POST',
      body: rules.length ? JSON.stringify({ permission: rules }) : '{}',
    });
    if (!res.ok && rules.length) {
      res = await this.api('/session', { method: 'POST', body: '{}' });
    }
    if (!res.ok) throw new Error(L(`opencode 建会话失败 (HTTP ${res.status})`, `opencode session creation failed (HTTP ${res.status})`));
    const sid = String((res.json as Json)?.id ?? '');
    if (!sid) throw new Error(L('opencode 建会话未返回 id', 'opencode session creation returned no id'));
    return sid;
  }

  /** 已存会话（resume）补预放行：PATCH /session/{id} 的 permission
   *  服务端与现有规则 merge。失败静默 —— 兜底路径是权限卡照弹。 */
  private async grantExtraDirs(sid: string): Promise<void> {
    const rules = this.extraDirRules();
    if (!rules.length) return;
    await this.api(`/session/${sid}`, { method: 'PATCH', body: JSON.stringify({ permission: rules }) }).catch(() => undefined);
  }

  /**
   * **协议级**原生交接的注入通道（跨引擎 fork 时把历史注入本会话）。
   *
   * 形状契约 = `OpencodeInjectTransport`（定义见 `../codec/opencodeCodec` 头部，
   * 那里也写了每一步「为什么」）。这里只做三件事的**传输实现**：
   *   · `sessionModel`  → `GET /session/{id}` 的当前模型（历史事件的模型标签要写
   *     「引擎实际会用」的那个，而不是 fork 那一刻的意图快照）；
   *   · `nextSeq`       → `POST /sync/history` 里末条 seq + 1。body = `{<aggregateID>:
   *     <seq 下界>}`，实现传 **0**（取回该聚合 `seq > 0` 的全部事件）。**不能传 -1**：
   *     服务端对 body 里的 seq 校验下限是 0，传 -1 直接 400
   *     `Expected a value greater than or equal to 0, got -1`。取不到就**抛**（不是猜 0）
   *     ——codec 会退回「从 1 起头 + seq 冲突自愈」，宁可多一次往返也不给一个错答案；
   *   · `replay` / `readMessages` → `POST /sync/replay`（**原样带回服务端错误原文**：
   *     seq 冲突的期望值就写在里面）与 `GET /session/{id}/message`。
   *
   * 鉴权与目录路由**复用既有 `headers()`**（Basic opencode:<password> +
   * `x-opencode-directory`），不另写一套；目录取 codec 传来的值（header 与 replay
   * body 用**同一个**值，免得两处漂移导致注入落到别的 directory）。
   *
   * 不参与能力快照（见 `EngineAdapter.nativeInjectTransport` 注释）：它不是 UI 能力位，
   * 只是本引擎私有的协议通路。
   */
  nativeInjectTransport(): OpencodeInjectTransport {
    // 返回的是**普通对象字面量**（不是本类实例）：方法里的 `this` 指向它自己，
    // 故先把要用到的两件东西取到闭包里（`opts.cwd` 与 host 都由 `send` 的闭包持有）。
    const cwd = this.opts.cwd;
    const send = async (
      path: string,
      opts: { method?: string; body?: string; directory: string; timeoutMs?: number },
    ): Promise<{ ok: boolean; status: number; json: unknown; text: string }> => {
      // 控制类短请求统一超时（与 api() 同源的 15s 量级）；replay 会带更多事件、
      // 由调用方放宽。
      const res = await opencodeFetchWithTimeout(
        `${this.host.url}${path}`,
        {
          method: opts.method ?? 'GET',
          body: opts.body,
          headers: {
            Accept: 'application/json',
            ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
            ...this.host.headers(opts.directory),
          },
        },
        opts.timeoutMs ?? OPENCODE_CONTROL_TIMEOUT_MS,
      );
      const text = await res.text().catch(() => '');
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { ok: res.ok, status: res.status, json, text };
    };

    return {
      async sessionModel(sessionID: string): Promise<OpencodeModelRef | undefined> {
        const res = await send(`/session/${sessionID}`, { directory: cwd });
        if (!res.ok) throw new Error(`GET /session/${sessionID} → HTTP ${res.status}`);
        const m = (res.json as Json | undefined)?.model as Json | undefined;
        if (!m) return undefined;
        const providerID = typeof m.providerID === 'string' ? m.providerID : '';
        // 会话对象里的 model 形状是 `{id, providerID, variant?}`（与建会 body 同款，
        // 注意**不是** message body 的 `{providerID, modelID}`）——两个字段名都认，
        // 以免某一侧的字段名随版本漂移就静默退化成占位标签。
        const modelID = typeof m.modelID === 'string' ? m.modelID : typeof m.id === 'string' ? m.id : '';
        if (!providerID || !modelID) return undefined;
        return { providerID, modelID, ...(typeof m.variant === 'string' ? { variant: m.variant } : {}) };
      },

      async nextSeq(sessionID: string): Promise<number> {
        const res = await send(`/sync/history?directory=${encodeURIComponent(cwd)}`, {
          method: 'POST',
          body: JSON.stringify({ [sessionID]: 0 }),
          directory: cwd,
        });
        if (!res.ok) throw new Error(`POST /sync/history → HTTP ${res.status} ${res.text.slice(0, 200)}`);
        // 返回的是该聚合 **seq > 0** 的全部事件（snake_case 原始行），取末号 + 1。
        const rows = Array.isArray(res.json) ? res.json : [];
        let max = 0;
        for (const r of rows) {
          const s = (r as Json | undefined)?.seq;
          if (typeof s === 'number' && s > max) max = s;
        }
        // 一条都没读回来 → 该会话还没有事件，下一条就是 1。
        // **依据（真机探针实测，非猜测）**：真 server 上对 `POST /session` 新建的会话，
        // 首次 `POST /sync/replay` 带 seq=1 **直接成功**（无 "Sequence mismatch"）
        // —— 见 `.dev/probe-opencode-codec.mjs` 的 stats.extra.startSeq/seqHeals。
        // （注：body 里的 seq 下限是 **0**，传 -1 会被 400 挡掉：
        //  `Expected a value greater than or equal to 0, got -1`。）
        return max + 1;
      },

      async replay(sessionID: string, directory: string, events: OpencodeReplayEvent[]): Promise<OpencodeReplayResult> {
        const res = await send('/sync/replay', {
          method: 'POST',
          body: JSON.stringify({ directory, events }),
          directory,
          // 整批历史的重放比控制类请求重：给 60s（不分块 —— 引擎自身 Workspace
          // 同步按 10 条分块是为跨 workspace 搬运，本场景不需要）。
          timeoutMs: 60_000,
        });
        if (res.ok) return { ok: true, status: res.status };
        return { ok: false, status: res.status, error: res.text.slice(0, 800) || `HTTP ${res.status}` };
      },

      async readMessages(sessionID: string, directory: string): Promise<unknown[]> {
        const res = await send(`/session/${sessionID}/message`, { directory });
        if (!res.ok) throw new Error(`GET /session/${sessionID}/message → HTTP ${res.status}`);
        return Array.isArray(res.json) ? res.json : [];
      },
    };
  }

  private async api(path: string, init?: { method?: string; body?: string }): Promise<{ ok: boolean; status: number; json: unknown }> {
    // 控制类短请求统一加超时（建会话 / 恢复验证 / 命令清单等）：server 失联挂起
    // 时不再让 UI 永久转圈；回合长连接（message / command / SSE）不受此限。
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
      OPENCODE_CONTROL_TIMEOUT_MS,
    );
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
    return { ok: res.ok, status: res.status, json };
  }
}

// ------------------------------------------------------------------ utils

const OPENCODE_START_DEADLINE_MS = 45_000;
const OPENCODE_CONTROL_TIMEOUT_MS = 15_000;

/** 给 Promise 加硬性 deadline：超时执行 onTimeout 生成错误并拒绝，防止调用方永久挂起。 */
function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function mapToolKind(tool: string): string {
  const t = tool.toLowerCase();
  if (t.includes('bash') || t.includes('shell')) return 'execute';
  if (t.includes('edit') || t.includes('write') || t.includes('patch')) return 'edit';
  if (t.includes('grep') || t.includes('glob')) return 'search';
  if (t.includes('read') || t.includes('list')) return 'read';
  if (t.includes('fetch') || t.includes('search') || t.includes('web')) return 'fetch';
  if (t.includes('todo')) return 'think';
  return 'other';
}

/** 后台任务**注入文本** → 真结果正文（`<task_result>` / 失败时的 `<task_error>` 内文）。
 *
 *  引擎侧实证（1.18.31 包源 `TaskTool.injectBackgroundResult` → 序列化函数
 *  `Rr(...)`，本机 bin/opencode.exe 反查）：后台 job 完成时引擎往**父会话**塞一条
 *  synthetic user 文本 part，形如
 *      <task id="<子会话 id>" state="completed">
 *      <summary>Background task completed: <描述></summary>
 *      <task_result>
 *      <子代理最终答复全文>
 *      </task_result>
 *      </task>
 *  （失败时 state="error" 且元素名换 `<task_error>`，summary 换
 *  `Background task failed:`。）**结果全文就在父侧**，字段就是这条 part 的 `text` ——
 *  真机探针三判据实测（.dev/_oc-bg-result-probe.mjs）：信封正文与子会话最后一条
 *  assistant text **逐字相等**（P3 EQUAL）。
 *
 *  适配器此前只抽 `<summary>`（描述），正文被整段丢掉，卡上最终只剩
 *  「子代理已结束（结果随后自动汇报）」—— 切引擎交接时用户看得到「完成了」却拿不到
 *  结果，正是本次修的缺口。
 *
 *  两条口径：
 *  ① 解析**对齐引擎自己的读法**（包源解析函数 `$t`）：非贪婪匹配 + trim，正文为空
 *     视作「无正文」→ 调用方回退摘要，绝不落一段空白；
 *  ② 全文落卡：**数据层不截断**（用户 2026-09-23 明确要求——子代理结果是下游 AI 的
 *     行动依据），与 claude / codex / omp 同一条口径；`buildToolContentFromPart`
 *     也不再对通用工具输出做 20_000 头截（详见该函数注释）。显示层折叠不在此列。 */
function extractBackgroundTaskResult(text: string): string | undefined {
  const m =
    /<task_result>\s*([\s\S]*?)\s*<\/task_result>/.exec(text) ??
    /<task_error>\s*([\s\S]*?)\s*<\/task_error>/.exec(text);
  const body = m?.[1]?.trim();
  // 结果**不计大小全文保留**：子代理结果是下游 AI 的行动依据，截断即无据可依
  //（用户 2026-09-23 明确要求）。数据层与交接层都不得加刀口，显示层折叠不在此列。
  return body || undefined;
}

/** 从工具 state.metadata / input 提炼 UI 徽章数据：行数变更、A/M 判定、
 *  搜索命中数、shell 退出码（opencode edit 带 filediff，write 带 exists）。
 *
 *  本函数只负责**解析**引擎私有词汇（`filediff` / `diff` / `matches` / `count` /
 *  `exit` / `exists`）；最终 content 的组装（有值才建键、diff 行数补算）交共享件
 *  `buildToolContent`。opencode 是**引擎自报 additions/deletions** 的家 —— 本函数
 *  从不传 `diff`，故共享件的 `fillEditCounts` 不会介入，自报值原样保留。 */
function buildToolContentFromPart(
  tool: string,
  output: string,
  input: Json,
  meta: Json,
): ToolCallContent | undefined {
  const c: ToolCardContentInput = {};
  // 工具输出**全文**（原先 20_000 头截是静默的：真实库里约 10% 的前台 task 结果
  // 因此被砍）。前台 task 卡在此保留引擎自己的 `<task…>` 信封原文，不在这一层
  // 解包改写——解包只发生在后台注入路径（extractBackgroundTaskResult）。
  if (output) c.text = output;
  const fd = meta.filediff as Json | undefined;
  if (fd && typeof fd === 'object') {
    c.additions = num(fd.additions);
    c.deletions = num(fd.deletions);
    // diff **全文**：编辑类工具的 patch 才是真改动（`text` 常只是「已编辑」标签），
    // 与上面 `c.text` 同口径（旧实现的 40_000 静默截与「工具输出是下游 AI 的行动
    // 依据 → 全文」直接矛盾）。显示层折叠不在此列。
    if (fd.patch) c.patch = String(fd.patch);
  } else if (typeof meta.diff === 'string' && meta.diff) {
    c.patch = meta.diff;
  }
  const t = tool.toLowerCase();
  if (t.includes('write')) {
    c.changeKind = meta.exists === false ? 'add' : 'modify';
    // write 不返回行数统计 — 新建文件时用入参内容行数兑底。
    if (c.additions == null && c.changeKind === 'add' && typeof input.content === 'string') {
      c.additions = input.content.split('\n').length;
    }
  } else if (t.includes('edit') || t.includes('patch')) {
    c.changeKind = String(input.oldString ?? ' ') === '' ? 'add' : 'modify';
  }
  if (meta.matches != null) c.matches = num(meta.matches);
  else if (meta.count != null) c.matches = num(meta.count);
  if (typeof meta.exit === 'number') c.exitCode = meta.exit;
  return buildToolContent(c);
}

function mapToolStatus(s: string): ToolCallStatus {
  switch (s) {
    case 'running':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'error':
      return 'failed';
    default:
      return 'pending';
  }
}

function mapTodoStatus(s: string): PlanEntry['status'] {
  if (s === 'in_progress') return 'in_progress';
  if (s === 'completed') return 'completed';
  return 'pending';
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
  // undici 网络层错误只报 "fetch failed"，真实原因（ECONNRESET / socket hang up /
  // 超时等）藏在 err.cause —— 逐层展开让日志可诊断。
  const parts: string[] = [];
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur instanceof Error && !seen.has(cur)) {
    seen.add(cur);
    if (cur.message) parts.push(cur.message);
    cur = cur.cause;
  }
  return parts.join(' ← ') || err.message;
}
