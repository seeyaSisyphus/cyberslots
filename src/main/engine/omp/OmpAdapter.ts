/**
 * OmpAdapter — drives one `omp acp` child process (oh-my-pi over the
 * Agent Client Protocol, ndjson JSON-RPC on stdio) and translates its
 * event surface into engine-agnostic `EngineEvent`s.
 *
 * omp is a batteries-included fork of pi: 32 tools, subagents (task),
 * LSP, hashline edits. Its ACP surface is the same shape as kimi's
 * (agent_message_chunk / agent_thought_chunk / tool_call / plan /
 * available_commands_update / current_mode_update / config_option_update),
 * so this adapter mirrors KimiAdapter, plus omp-specific handling:
 *
 *  - Approval is NOT on the ACP runtime surface (probe-omp-findings §3):
 *    it rides spawn flags (--approval-mode / --auto-approve) and switching
 *    the approval bucket (ask/write/yolo) mid-session respawns the process
 *    with the new flags and resumes the same session via session/resume
 *    (session/load replays the full history -- never use it for revive).
 *    set_mode only toggles plan<->default.
 *  - Thinking level IS a session-level runtime switch: set_config_option
 *    {configId:'thinking'} takes effect on the next turn and clamps to the
 *    model's supported efforts (fine levels included, no respawn). The
 *    2026-07-29 probe's "fine levels must ride --thinking" was an artifact
 *    of a wrong wire field name (optionId) -- see applyThinking (fixed 2026-09-16).
 *  - Native fork/resume advertised (sessionCapabilities) — no history
 *    replay fallback needed.
 *  - Background turns (async task/jobs results injected after a turn)
 *    are closed with stopReason='background', mirroring codex, so the
 *    race orchestrator doesn't mistake them for a player's submission.
 *  - Virtual URLs (agent://, pr://, conflict://, local://, xd://) are
 *    stripped from tool locations so ChangeTracker never treats them as
 *    real files (probe-omp-findings §7).
 *
 * Verified against omp/17.1.8 (scripts/probe-omp.mjs). prompt event
 * stream shapes are pi-family standard ACP; re-verify with credentials.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import {
  ClientSideConnection,
  ndJsonStream,
  type Client,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type ElicitationPropertySchema,
  type McpServer,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';

import { ASK_BACK_OPTION_ID } from '@shared/types';
import type {
  EngineEvent,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  ToolCallContent,
  ToolCallStatus,
  UsageInfo,
} from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { shellCommandTitle, stripEchoedCommand } from '@shared/shellCommand';
import { endsWithToolCallEcho } from '@shared/mdFence';
import type { EngineAdapter, EngineEventSink, InFlightUsageSnapshot } from '../EngineAdapter';
import {
  SettledTools,
  buildToolCard,
  syntheticCardId,
  buildToolContent,
  filterLocations,
  isVirtualPath,
  type ToolCardContentInput,
} from '../toolCard';
import { TurnUsageAccumulator, approxUsage, estimateTokens } from '../turnUsage';
import { L } from '../../i18n';
import { ThinkSplitter } from '../thinkSplitter';
import { readInlineImageCapped } from '../imageCap';
import { killEngineTree } from '../killTree';
import { acpMcpServerNames } from '../mcpServerNames';
import { DEFAULT_TURN_WATCHDOG_MIN, TurnWatchdog } from '../turnWatchdog';
import { compatAudit } from '../compatAudit';
import { log } from '../../log/logger';
import { formatCompactionTitle } from '../compactionFormat';
import { parseContextOverflowError } from '../contextOverflowError';
import { resolveOmpCli, ompSpawnEnv } from './resolveOmp';
import { ompSessionFileFor, readResumeUsageSeed } from './resumeUsage';
import { SubagentUsageTracker, ompSubagentRoot } from './subagentUsage';
import { OmpSubagentTail, type SubagentTailFrame } from './subagentTail';
import {
  detectOmpTextToolTranscriptStall,
  TEXT_SINCE_TOOL_CAP,
  TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS,
  TEXT_TOOL_TRANSCRIPT_RETRY_TEXT,
  type OmpTextToolTranscriptAnomaly,
} from './textToolTranscriptGuard';

const INIT_TIMEOUT_MS = 30_000;
/** resume/load 的**独立**超时（2026-09-26）：实测成功 resume 的 p99=59.3s、max=78.7s
 *  —— 对健康机器校准的 30s 会把大量**本可成功**的恢复误判为失败并降级新建会话。
 *  为什么只有 omp 需要：它是唯一每次 resume 都要付完整冷启动（bun + 22MB cli.js +
 *  对所有配置 provider 做网络发现）的引擎，其余引擎 p99 均在 1s 内（claude 314ms /
 *  codex 11.7s / dsh 17.2s）。initialize/newSession/fork 仍走 30s 快死。 */
const RESUME_TIMEOUT_MS = 75_000;
/** resume 首轮超时后的**宽限**：`withTimeout` 是裸 Promise.race、**不取消**在途请求 ——
 *  超时那一刻服务端往往仍在推进（真机事故：判死后 30s 引擎才就绪）。故对**同一个
 *  promise** 再等一段，宽限内回来即算成功（不换 id、不发红条、不丢上下文）。
 *  零协议成本；进程真死时 ACP SDK 在连接关闭时立即 reject，不会白等满宽限。 */
const RESUME_GRACE_MS = 45_000;
/** withTimeout 抛出的超时错误标记（调用方据此区分「超时」与「真错误」）。 */
const ACP_TIMEOUT_CODE = 'ACP_TIMEOUT';
/** 后台自发回合的静默收尾窗口（无更多事件即判定该 background 回合结束）。 */
const BACKGROUND_QUIET_MS = 1_500;
/** omp bash 自动后台化的派发回执文本标记（实测：真后台化的工具卡终态文本
 *  恒为「…Backgrounded as job bg_N; result will be delivered automatically.」）。
 *  收账路径④ 的带内送达判别信号，fail-open 语义见 toolBgReceiptMarked。 */
const BG_RECEIPT_MARK = 'Backgrounded as job';

/** 忙拒重投退避（见 promptWithBusyRetry）：累计约 136s 重投窗口，覆盖接续回合长尾。 */
const BUSY_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000, 24_000, 30_000, 30_000, 30_000];
/** 生命周期上界宽限：与引擎真实收账落点留出余量（见 bgJobs 注释⑤）。 */
const BG_LIFETIME_GRACE_MS = 15_000;
/** 未声明 timeoutSeconds 的后台作业（task/eval 等）的绝对上限（同赛马编排层 15 分钟先例）。 */
const BG_LIFETIME_FALLBACK_MS = 15 * 60_000;
/** 声明了超时的作业也把上界封顶（只向「少计」方向容错，绝不让假账挂成永久）。 */
const BG_LIFETIME_MAX_MS = 15 * 60_000;
/** 子代理转写文件采集间隔：2s 够用（assistant 消息整条落盘，几秒一行是常态），且单次只 stat +
 *  读增量字节，成本与子代理数线性。 */
const SUBAGENT_TAIL_POLL_MS = 2_000;
/** 上游「会话已在用」冲突签名（实测 omp/codebuddy 在上游会话被残留占用时，
 *  把这句错误当正常文本流回、prompt 正常 resolve —— 协议层无 error 信号，
 *  只能做文本后置识别；配合 detectUpstreamSessionConflict 的护栏防误伤）。 */
const UPSTREAM_SESSION_CONFLICT_RE = /^session\s+\S+\s+is already in use\b/i;
/** 上游生成失败假正常签名（实测 gemini-3.8-flash 经 omp：模型输出畸形工具调用时，
 *  omp 把 `call:default_api:write{...}Generation failed with finish reason:
 *  MALFORMED_FUNCTION_CALL` 当普通文本流回、回合按 end_turn 正常收尾 —— 回合实际
 *  中止未完成，协议层无 error 信号，只能做文本后置识别（见 detectGenerationFailure）。
 *  只收工具调用类 finish reason；SAFETY/RECITATION 等内容类不在此列（重试无意义）。 */
const GENERATION_FAILED_RE = /Generation failed with finish reason:\s*(MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL)\s*$/i;
/** /compact 结果文本签名（omp builtin-lifecycle.ts 的 runtime.output，实测
 *  17.1.8 / 18.1.4 同格式）：omp ACP 内建命令路径压缩后不推 usage_update
 * （usage_update 仅 agent_end 发，slash 命令回合没有 agent_end），压缩后水位
 *  只能从这句文本解析回填 —— 否则 ContextRing 要等下个回合才刷新。 */
const COMPACT_RESULT_RE = /Compaction complete\.\s*Tokens:\s*([\d,]+)\s*(?:->|→)\s*([\d,]+)/;
/** /compact **无指标的合法成功**回执（omp dist：`else await t.output("Compaction complete.")`，
 *  即引擎拿不到压缩前后水位时的成功出口）。**必须按字面匹配**：任何「非空就行」的宽判据
 *  都会把未识别的引擎文本（如 `/compact snapcompact …` 的拒收回执）归一成成功标记，
 *  而那正是本事故「失败静默伪装成功」的同一形态 —— 且标记标题还会让加载期收敛翻不了案。 */
const COMPACT_COMPLETE_RE = /^\s*Compaction complete\.?\s*$/;
/** /compact **失败**文本签名（omp dist 实证：`handleCompactCommand` 的 catch 分支
 *  `await t.output(\`Compaction failed: ${Vn(l)}\`)`，`Vn(e)=e instanceof Error?e.message:String(e)`）。
 *
 *  **必须锚到回执行**（`(?:^|\n)`）：`turnTextBuffer` 是**整回合**文本缓冲而非只装命令回执，
 *  裸子串匹配会把「模型先答几句再引出失败原文」或摘要复述形态误判成失败。
 *  捕获组取**余下全文**（`[\s\S]`，上限 500 字）而非单行 `.+`：多行 provider/网关错误体的
 *  后续行（超窗文案里 `used` 所在那一行）同样要进 title —— 压缩回合正文刻意不流式
 *  （见 prompt 里 `compactPromptActive` 早退），title 是原文的唯一落点。 */
const COMPACT_FAILED_RE = /(?:^|\n)\s*Compaction failed:\s*([\s\S]{0,500})/;
/** 失败原文进 title 前的裁剪上限（title 会落库并原样跨端下发，见契约 237 的折叠口径）。 */
const COMPACT_FAILED_TITLE_MAX = 500;
/** 错误签名检测的文本缓冲封顶（正常错误回执远小于此；防超大回复白占内存）。 */
const TURN_TEXT_BUFFER_CAP = 8 * 1024;
/** 尾沿检测缓冲封顶：工具调用回执 dump 可达 3KB+（2026-09-30 实测 2941 字符/19 行）
 *  且可跨多个 text 帧投递 —— 8KB 头截断缓冲收不到尾部 dump，故错误签名检测之外
 *  再留一条**保留尾部**的 64KB 窗口专供 `endsWithToolCallEcho` 判尾
 *  （误伤代价仅一次「继续」自动重试，见该函数注释的方向性取舍）。 */
const TURN_TEXT_TAIL_CAP = 64 * 1024;

/** GUI 语境下不适用/危险的斜杠命令（probe-omp-findings §6）。 */
const COMMAND_BLACKLIST = new Set([
  'share', // 发加密链接上公网
  'export', // 导 HTML 文件
  'stats', // 起本地 dashboard
  'computer', // 桌面控制
  'browser', // 浏览器模式切换
  'join', // 加入 collab
  'collab',
  'say', // TTS 播放
  'quit',
  'exit',
]);

/** AskUserQuestion bridge namespace (pi ask tool → q<N>_opt_<M>/skip). */
const QUESTION_OPTION_RE = /^q\d+_(opt_\d+|skip)$/;

/** 权限轴档位全集 — plan 已拆为独立开关（SessionMeta.planMode），不在此列。 */
const AVAILABLE_MODES: PermissionMode[] = ['default', 'auto', 'yolo'];

/** 审批档（spawn flag 粒度）：auto=write 自动批写，yolo=--auto-approve 全放行，
 *  default=always-ask 弹卡；plan 是独立开关、不参与审批桶。档位变化只能换
 *  flag 重启进程生效（probe-omp-findings §3：approval 不在 ACP 运行时面）。 */
export type ApprovalBucket = 'ask' | 'write' | 'yolo';

export function approvalBucket(mode: PermissionMode): ApprovalBucket {
  switch (mode) {
    case 'auto':
      return 'write';
    case 'yolo':
      return 'yolo';
    default:
      return 'ask';
  }
}

/** permissionMode → spawn flag（approval 精细控制不在 ACP 运行时面）。 */
function approvalArgs(mode: PermissionMode): string[] {
  switch (approvalBucket(mode)) {
    case 'write':
      return ['--approval-mode', 'write'];
    case 'yolo':
      return ['--auto-approve'];
    default:
      // default：always-ask（写操作触发 request_permission 弹卡）；
      // plan 只读态是独立开关，在 start 后经 set_mode('plan') 施加。
      return ['--approval-mode', 'always-ask'];
  }
}

export interface OmpAdapterOptions {
  cwd: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  /** plan 独立开关（与 permissionMode 正交）：true = start 尾部经 ACP set_mode
   *  施加 plan 只读态；不进审批桶（approval spawn flag 只看 permissionMode）。 */
  planMode?: boolean;
  /** Resume an existing engine session instead of creating a new one. */
  resumeSessionId?: string;
  /** 会话没有客户端历史时恢复失败静默降级（空会话无上下文可丢）。 */
  quietResumeFallback?: boolean;
  /** 回合活性看门狗（分钟）：连续无协议事件判僵死并中止；0 = 关，缺省 = 默认 30。 */
  turnTimeoutMin?: number;
  /** 无人值守（赛马角色会话）：自动批准权限/计划请求，防无人应答死锁
   * （对齐 ClaudeAdapter unattended；只读约束由 READONLY_GUARD 提示词承载）。 */
  unattended?: boolean;
  /** Optional explicit path to omp.exe (settings override). */
  cliPath?: string;
  /** spawn --thinking 精细档（赛马 per-role effort 承载；缺省 = 不传）。 */
  thinking?: string;
  /** spawn --tools 白名单（收敛工具面；缺省 = 全量）。 */
  tools?: string[];
  /** 多根工作区的其余根目录 → 可重复 `--add-dir` spawn flag（omp 原生
   *  multi-root：进路径白名单 + 系统提示词 <workspace-roots> 区块，
   *  并随会话 header 持久化、resume 后合并恢复）。 */
  extraDirs?: string[];
  /** ACP newSession/resume/fork 的 MCP 服务器注册（browser use 工具服务；
   *  缺省 = []。仅在 settings.browserUse 开时由 SessionManager 注入）。 */
  mcpServers?: McpServer[];
    /** 额外 config overlay 文件（--config；子代理模型覆盖等）。 */
    configFiles?: string[];
    /** 会话 system prompt 追加内容  `omp acp --append-system-prompt`
     *  （browser/computer MCP 工具使用提示；本适配器每会话一个进程，
     *  进程级 flag 即会话级，resume 也重新生效）。空 = 不注入。 */
    systemPrompt?: string;
  }

interface PendingPermission {
  resolve: (r: RequestPermissionResponse) => void;
}

/** ask 工具（AskUserQuestion 桥）表单里的一问（引擎 `askDialog` schema 形态）。 */
interface AskQuestion {
  /** 协议键：`q<N>`（选项答案）。 */
  key: string;
  /** 配套自由文本键：`q<N>__other`。 */
  otherKey: string;
  question: string;
  /** 题头（引擎 schema 的 `description`）——进卡面富正文。 */
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multi: boolean;
  /** 引擎给的推荐项（单选 `default` / 多选 `default[]`）；无人值守时优先选它。 */
  recommended?: string[];
}

/** ACP elicitation（表单）挂起项：OMP 在 plan 提案 / ask 工具提问上走此通道。
 *  **两条形态互斥、必须分流**：`value`（select/confirm/input 单值）与
 *  `q<N>`（ask 工具多问）—— 只认前者会把后者判成「无 value 属性」静默 cancel，
 *  而引擎的 ask 工具把 cancel 当用户取消并 abort 整个回合（见 onElicitation）。 */
type PendingElicitation =
  | {
      kind: 'value';
      resolve: (r: CreateElicitationResponse) => void;
      /** requestedSchema.properties.value.type — 应答时把 optionId 还原成协议值。 */
      valueKind: 'string' | 'boolean' | 'number' | 'integer';
    }
  | {
      kind: 'ask';
      resolve: (r: CreateElicitationResponse) => void;
      questions: AskQuestion[];
      /** 已答键（`q<N>` / `q<N>__other`）→ 协议值；收齐后一次性 accept。 */
      answers: Record<string, string | string[]>;
    };

/** 单值 elicitation 挂起项（`value` 属性形态）。 */
type ValueElicitation = Extract<PendingElicitation, { kind: 'value' }>;

/** form 模式 elicitation 请求（`requestedSchema` 只在 form 分支存在）。 */
type FormElicitationRequest = Extract<CreateElicitationRequest, { mode: 'form' }>;

/** `local://<slug>-plan.md` 计划制品缓存：write 入参原文 + 结果中的真实路径。 */
interface PlanArtifact {
  content?: string;
  fsPath?: string;
}

/** 批量 task（rawInput.tasks）拆卡的一个子代理槽位。 */
interface TaskFanoutSlot {
  /** 子卡 toolCallId：`<原 toolCallId>::<tasks 下标>`。 */
  toolCallId: string;
  /** 子卡标题：tasks[i] 的任务文本摘要。 */
  title: string;
  /** Spawned 列表回执关联的引擎侧 agentId（"Background task X …" 匹配键）。 */
  agent?: string;
  /** 已收到终态（complete/failed/aborted 回执或整卡失败）。 */
  settled: boolean;
  /** 已上卡的引擎实测模型（回执 details progress/results[].resolvedModel，omp ≥15.5）——
   *  去重防重复 upsert，并供后续进度/终态 upsert 复挂徽标。 */
  model?: string;
  /** 创建本槽位的回合号：存活/过程流帧是**跨回合**到达的迟到帧，必须沿用卡自己的回合号
   *  （不得折进别的回合，同 codex 的 `card.localTurnId`）。 */
  turnId: number;
  /** 最近一次非空进度行（采集器暂无行源时保留旧行，绝不用空串冲掉）。 */
  line?: string;
  /** 采集器给出的最新执行统计（后续 `subagent` 整对象覆盖帧必须复挂，否则被顶掉）。 */
  stats?: SubagentTailFrame['stats'];
}

export class OmpAdapter implements EngineAdapter {
  private child: ChildProcessWithoutNullStreams | undefined;
  private client: ClientSideConnection | undefined;
  private sessionId = '';
  private turnId = 0;
  private disposed = false;
  private promptActive = false;
  /** 活性看门狗：回合内连续 N 分钟零协议事件判僵死（cancel 唤回→杀树）。 */
  private readonly turnWatchdog: TurnWatchdog;
  /** 本进程死于看门狗强杀：exit 走静默收尾（火灾时已报错，不重复）。 */
  private watchdogKilling = false;
  /** compact() 触发的 /compact 回合标记 — 见 prompt() 的 compactTurn。 */
  private compactTurnActive = false;
  /** 当前回合是否为 /compact 回合（收拢压缩结果统一格式化发射，防生硬原文流出）。 */
  private compactPromptActive = false;
  /** 压缩卡的合成 id —— **跨适配器代唯一**（见 toolCard.syntheticCardId），按回合键控：
   *  起跑/完成帧共享同一 id 配对，换回合自动重新取号。
   *  为什么不能用 `compact-<turnId>`：适配器代每次唤醒重建、局部 turnId 从 1 重计，
   *  而消息折叠只按 toolCallId 认卡 —— 撞号会把新压缩并进旧卡（2026-10-02 claude 事故同型）。
   *  **按回合键控而非依赖 prompt() 复位**：直驱路径与异常早退都不会漏换号。 */
  private compactCardId: { turnId: number; id: string } | undefined;
  /** 本压缩回合的卡是否**已由真实结果收尾**（成功帧 / 失败帧 / 无指标归一帧）——
   *  「闭锁兜底」台账：catch 与用户停止两条兜底路径据此让位，绝不把
   *  「已压缩上下文 N→M」顶成失败文案（Claude 同款，见 ClaudeAdapter.compactCardSettled）。
   *  起跑置 false，三种真实收尾各置 true。
   *  **初值 true**（与 ClaudeAdapter 同款）：非压缩回合不会走起跑复位，
   *  初值 false 会让兜底路径在「从未压缩过」的会话上凭空发卡。 */
  private compactCardSettled = true;
  /** 看门狗 fire 所中止的回合号。`cancel()` 会把 `promptCancelRequested` 置真
   *  （用户停止与看门狗共用该旗标），单看旗标会把「看门狗杀树」误判成用户主动停止。
   *  按回合记录火警，才能把看门狗路径正确收成 failed（与 ClaudeAdapter 的
   *  `failed = stopReason === 'error'` 同语义）。 */
  private watchdogFiredTurnId: number | undefined;
  private mode: PermissionMode;
  /** plan 独立开关（与 mode 的审批轴正交）：运行时 ACP set_mode 承载，
   *  不进审批桶；respawn 后由 start 尾部按此重新施加。 */
  private plan: boolean;
  /** 当前生效模型（setModel 运行时改；respawn 时随 --model 重新下发）。 */
  private currentModelId: string | undefined;
  /** start()/respawn 消费的引擎会话恢复 id（omp 原生 session/resume 续接）。 */
  /** ACP session/resume capability (agentCapabilities.sessionCapabilities.resume).
   *  resume hydrates like load but does NOT replay history; load streams the
   *  entire history back as chunk notifications (omp #replaySessionHistory),
   *  which ensureBackgroundTurn would fold into a NEW background turn and
   *  persist duplicated history on every resume -- prefer resume, never load. */
  private resumeCap = false;
  /** 启动分段计时（S2 诊断留痕）：spawn→initialize 完成、以及 initialize→resume 的
   *  两段耗时。真机事故里定位最贵的就是「进程没起」与「resume 慢」分不开 —— 有了这两个
   *  数，下次一眼可判（见 openSession 的 warn/info）。 */
  private lastSpawnTs: number | undefined;
  private lastInitDoneTs: number | undefined;
  private lastSpawnToInitMs: number | undefined;
  /** Legacy-omp fallback marker: while a session/load call is in flight its
   *  history-replay notifications are dropped (see loadSessionSuppressed). */
  private suppressReplay = false;
  private resumeSessionId: string | undefined;
  /** 回合用量账（三桶 → 总上行 / calls 估算 / 上下文水位的唯一实现，见 `../turnUsage`）。
   *  omp 的 prompt.usage 是**回合增量**（引擎侧已基线差分），故只 `addRaw` 进账，
   *  绝不在此差分/累积。 */
  private readonly turnUsage = new TurnUsageAccumulator();
  /** **异步**子代理用量采集（见 `./subagentUsage`）：omp 不把异步 spawn 的 token
   *  折进父会话，只能从子代理转写文件增量采集。采集到的量按子代理**自己的模型名**
   *  并入出账回合的分账槽（`turnUsage.add(..., { model })`）——于是「对话累计」与
   *  「按模型表」同时补上这块，且 Σ段 ≡ 总量仍由累积器结构性保证。 */
  private readonly subagentUsage = new SubagentUsageTracker(() => ompSubagentRoot(this.opts.cwd, this.sessionId));
  /** 本回合已采到的子代理生成活跃时长累计（ms）：随 `turnUsage.reset()` 同点清零；
   *  正常回合经 `usage.subagent-duration` 事件进消息（turn_end.subagentDurationMs），
   *  lossy/后台批次经 `usage.durationMs` 进台账（genMs）—— 双通道按收尾形态互斥。 */
  private turnSubagentDurationMs = 0;
  private lastUsage: { used: number; size: number } | undefined;
  private turnOutputChars = 0;
  /** 回合内主文本流缓冲（== text.delta 原文拼接，截顶防超大回复占内存）——
   *  回合结束时做上游错误签名检测用（见 UPSTREAM_SESSION_CONFLICT_RE）。 */
  private turnTextBuffer = '';
  /** 回合文本尾沿缓冲（保留尾部 TURN_TEXT_TAIL_CAP 字符）——`endsWithToolCallEcho`
   *  的判尾数据源；dump 可达 3KB+ 且可跨帧投递，头截断缓冲接不住（见该常量注释）。 */
  private turnTextTail = '';
  /** **最后一次真实 toolCall 之后**的正文（伪工具转录判据，见 `./textToolTranscriptGuard`）。
   *  与头/尾错误缓冲分离：判据只关心「模型在最后一次真调用之后还说了什么」，真实
   *  toolCall 一到就清空；无真实调用时即整回合正文。 */
  private turnTextSinceTool = '';
  /** 本回合最近一次伪工具转录判定的明细（仅命中时写；供错误文案/日志取块数）。 */
  private textToolAnomaly: OmpTextToolTranscriptAnomaly | undefined;
  /** 本回合去重工具调用 id 集：omp ACP 面无逐 API 调用信号，请求次数按
   *  1 + 去重工具调用数估算（子代理内部循环漏计与同响应多工具调用超计
   *  大体抵消，幅度级准确）；仅 prompt 主回合收账（background/error 回合
   *  本就不产 turn_end 统计行）。 */
  private readonly turnToolCallIds = new Set<string>();
  /** 后台自发回合（异步 task/jobs 结果注入）进行中标记 + 静默收尾计时器。 */
  private backgroundTurnId = 0;
  private backgroundTimer: NodeJS.Timeout | undefined;
  /** 后台作业生命周期上界兜底定时器（bgJobs/bgAliveAnon 最早到期点，见 armBgLifetime）。 */
  private bgLifetimeTimer: NodeJS.Timeout | undefined;
  /** 匿名兜底账（无 jobId 路径）的到期点：无匿名账时为 undefined。 */
  private bgAnonExpiresAt: number | undefined;
  /** 重投等待期间用户点停止的标记（promptWithBusyRetry 立即放弃重投）。 */
  private promptCancelRequested = false;
  /** 后台作业存活台账（降级嗅探）：jobId → 派发回执 details.async
   * （type='bash'|'task'|'eval' + 宿主 toolCallId）。omp 工具入参无
   *  run_in_background 形态（bash={command,timeout}、task={agent,task}/
   *  {context,tasks[]}，17.1.8 exe 内嵌源码实证），后台化是引擎侧决策
   * （bash.autoBackground / async.enabled / /tan），派发回执 = 工具结果
   *  details.async={state:'running',jobId,type}，ACP mapper 把整个结果放进
   *  tool_call_update.rawOutput（SDK zod schema 声明 rawOutput 透传）。
   *  完成无独立协议事件，收账四路径：① 结果注入的自发接续回合开启
   * （ensureBackgroundTurn）；② prompt 回合起点兜底（注入折进上一活跃回合
   *  时）；③ 回合内在途终态嗅探（sniffBackgroundSettle）——模型经 hub
   *  wait/jobs/cancel 同回合轮询消费结果时 omp 会 acknowledgeDeliveries
   *  抑制后续注入，①② 永远等不到，必须靠回执自带终态收账（否则会话永久
   * 「后台任务运行中」）；④ 带内收账/守卫（sniffBackgroundDispatch 守卫 +
   *  settleInBandBackground）——作业自动后台化后结果仍随原工具调用前台
   *  返回时（宿主卡终态且无后台化回执标记），模型不再轮询 hub，①②③ 全部
   *  失效，曾实证台账挂 1 整夜致等待队列死锁（2026-09-13）。④ 只向「少计」
   *  方向容错：omp 将来修复回执语义或改变标记文本，最坏退化为无后台跟踪
   *  旧行为，绝不向「多计卡死」方向错。不开 pendingCont（降级模式同
   *  KimiAdapter）。
   *  ⑤ 生命周期上界兜底（2026-09-17 实证补）：① 在 omp 18.1.18 实际不可达 ——
   *  服务端事件映射要求存在开放 promptTurn，引擎自发接续回合的通知被直接丢弃
   *  （dist/cli.js `#P` 早返回 + 订阅随回合销毁，源码核实）；作业完成时的
   *  async-result 注入同样无 wire 事件（custom message 不入 ACP mapper），客户端
   *  唯一可见的接续信号是 session_busy。hub 轮询/带内送达只覆盖「模型主动收账」
   *  形态，注入型完成曾把台账挂死（2026-09-17 实证：后台早已跑完、界面仍显
   *  「后台任务运行中」，完成语义延迟到下次发言才兑现）。兜底：记录引擎声明的
   *  工具超时（details.timeoutSeconds，bash 到点即杀，实证 'Command timed out
   *  after N seconds'）为作业生命周期硬上界，未声明者取绝对上限；到点自动收账
   *  （armBgLifetime/sweepBgLifetime），只向「少计」方向容错。 */
  private readonly bgJobs = new Map<string, { type: string; toolCallId: string; expiresAt: number; extendable: boolean }>();
  /** 子代理存活/过程流采集器（toolCallId → 槽位 + 采集器，见 `./subagentTail`）：omp 经 ACP
   *  派发后整段静默，卡片的存活信号只能从子代理转写文件的真实写入得出。 */
  private readonly subTails = new Map<string, { slot: TaskFanoutSlot; tail: OmpSubagentTail }>();
  private subTailTimer: NodeJS.Timeout | undefined;
  /** 父会话 artifacts 目录（惰性落盘，找到后缓存；找不到绝不缓存否定结果）。 */
  private subTailRoot: string | undefined;
  /** 无 jobId 派发回执的匿名兜底计数（omp 回执恒带 jobId，此路径仅防协议漂移）。 */
  private bgAliveAnon = 0;
  /** 匿名兜底的已计数 toolCallId：进度回执重复携带 details.async，去重防一次
   *  派发计多回（有 jobId 时由 bgJobs 键天然幂等）。 */
  private readonly bgSniffedToolCalls = new Set<string>();
  /** 出现过「Backgrounded as job」后台化回执标记的 toolCallId 台账：真后台化
   *  的工具卡终态文本必带此标记（omp bash autoBackground 实证）；前台完整结果
   * （running 回执迟到场景）不带 —— 收账路径④ 据此区分「结果带内送达」与
   * 「真后台化」。omp 将来改变标记文本时最坏只是真后台作业被少计（fail-open），
   *  与整条嗅探链同向容错。 */
  private readonly toolBgReceiptMarked = new Set<string>();
  private get bgAlive(): number {
    return this.bgJobs.size + this.bgAliveAnon;
  }
  /** 批量 task（rawInput.tasks）拆卡台账：原始 toolCallId → 子代理槽位。
   *  omp 把一次并行 fan-out 发成单个 tool_call，ACP 面无逐 agent 事件 ——
   *  拆成 N 张独立子卡（toolCallId 后缀 ::index），后续 update 回到原
   *  toolCallId 时按回执文本（Spawned 列表 / Background task X … /
   *  <task-result agent=…>）匹配槽位，驱动各子卡独立终态。 */
  private readonly taskFanouts = new Map<string, TaskFanoutSlot[]>();
  /** 工具终态登记（防回退）：omp ACP mapper 对一切 tool_execution_update
   *  硬编码 status=in_progress —— 后台作业完成回执也是 update，会把已
   *  completed 的卡打回 in_progress（实测「结束后永远 Delegating」）。
   *  首个终态后迟到的 update 只更新内容，status 保持已登记终态。
   *  用共享件 `SettledTools`（唯一真源）：守卫与登记都由 `buildToolCard` 施加，
   *  本类只在需要直接查账的两处（派发守卫 / 产物回填）读它。 */
  private readonly settledTools = new SettledTools();
  /** 子代理产物回填台账：引擎侧 agentId → 该子代理在时间线上的卡 toolCallId。
   *  后台 spawn 的**产物不落在 spawn 卡上** —— omp 只在主回合 yield 时注入，
   *  或被模型 `hub jobs/wait` 快照消费（实测快照文本自带「Delivery: not
   *  auto-delivered; recovered by this snapshot.」），spawn 卡这边只收到一句
   *  「Background task X complete.」作业回执。产物正文（`<task-result id=…>`
   *  信封）于是裹在**别的卡**的输出里 —— 靠本台账按 id 认回原卡
   *  （见 backfillSubagentResults）。 */
  private readonly subagentCards = new Map<string, string>();
  /** 已回填的产物正文长度（key = 子卡 toolCallId）：只许变长 —— 同一信封会在
   *  快照卡 / `read agent://X` 卡里反复出现，短的预览不得覆盖先前更全的正文。 */
  private readonly subagentResultLen = new Map<string, number>();
  /** 命令回显台账（key = toolCallId → 引擎 title 原文）：omp 的
   *  `tool_execution_end` / `tool_execution_update` 帧**不带 title 与 kind**
   *  （只有 `tool_execution_start` 首帧带，实证 acp-event-mapper.ts）—— 而
   *  回显段与真实结果正是这两帧合出来的。故只认首帧登记的原文，末帧据此剥回显
   *  （`@shared/shellCommand` 的 stripEchoedCommand；判据=逐字节相等+换行边界，
   *  不做启发式）。 */
  private readonly echoCommands = new Map<string, string>();
  /** 已发过卡的是子代理卡 id：后续帧常无 rawInput（isTask 形态判定失效），
   *  agentId 学习与产物回填只有靠这张表才认得出「这 id 是张子代理卡」。 */
  private readonly subagentCardIds = new Set<string>();
  /** 最近一次 config_option_update 里的模型值域 — setModel 乐观回发用。 */
  private modelValues: string[] = [];
  /** ACP initialize 声明的图片 prompt 能力（promptCapabilities.image）。
   *  仅在显式 true 时内联 image 块；未声明/旧版保持 resource_link 路径引用。 */
  private imagePromptCap = false;
  private readonly splitter = new ThinkSplitter();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingElicitations = new Map<string, PendingElicitation>();
  /** ask 工具多问流程的出卡步骤（`<uiId>#<idx>` → uiId+下标），应答据此回填。 */
  private readonly askSteps = new Map<string, { uiId: string; idx: number }>();
  private readonly planArtifacts = new Map<string, PlanArtifact>();
  private readonly stderrTail: string[] = [];

  constructor(
    private readonly opts: OmpAdapterOptions,
    private readonly emit: EngineEventSink,
  ) {
    this.mode = opts.permissionMode ?? 'default';
    this.plan = opts.planMode === true;
    this.currentModelId = opts.modelId;
    this.resumeSessionId = opts.resumeSessionId;
    this.turnWatchdog = new TurnWatchdog(
      () => this.opts.turnTimeoutMin ?? DEFAULT_TURN_WATCHDOG_MIN,
      (min) => this.onTurnWatchdogFire(min),
      () => this.onTurnWatchdogKill(),
    );
  }

  // ------------------------------------------------------------ lifecycle

  /** spawn 参数构造（独立方法便于测试断言）：approval/思考/tools 走 flag，
   *  多根走可重复 --add-dir（omp 原生 multi-root；进程级即会话级 —
   *  本适配器每会话一个 omp 进程）。 */
  private buildSpawnArgs(): string[] {
    const args: string[] = [];
    for (const f of this.opts.configFiles ?? []) args.push('--config', f);
    args.push('acp', ...approvalArgs(this.mode), '--no-extensions');
    if (this.currentModelId) args.push('--model', this.currentModelId);
    if (this.opts.thinking) args.push('--thinking', this.opts.thinking);
    if (this.opts.tools?.length) args.push('--tools', this.opts.tools.join(','));
    // 工具使用提示追加进 system prompt（追加语义，不覆盖 omp 默认 system）。
    if (this.opts.systemPrompt) args.push('--append-system-prompt', this.opts.systemPrompt);
    // 多根工作区：omp 的 ACP session/new 无多根字段，但 acp 子命令接受
    // 进程级可重复 --add-dir（baseOptions → 该进程创建/加载的每个会话）。
    for (const dir of this.opts.extraDirs ?? []) args.push('--add-dir', dir);
    return args;
  }

  async start(): Promise<{ engineSessionId: string }> {
    this.emit({ type: 'session.status', status: 'starting' });
    // stderr 尾巴**按进程清零**：respawnForApproval 复用同一实例重跑 start()，若新
    // 进程秒退且没打 stderr，启动错误会拼上**上一个进程**的陈旧尾巴，把真因指错。
    this.stderrTail.length = 0;
    // （重）启动归零并广播 — 后台账本只在内存，respawn/重启后引擎侧作业状态
    // 不可知，渲染层据此清掉可能残留的后台派生态（自愈点同 kimi ACP）。
    this.resetBackgroundSniff();
    const spec = resolveOmpCli(this.buildSpawnArgs(), this.opts.cliPath);

    const child = spawn(spec.command, spec.args, {
      cwd: this.opts.cwd,
      shell: spec.shell ?? false,
      env: ompSpawnEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    log.info('engine.omp', 'engine spawned', {
      command: spec.command,
      args: spec.args.join(' '),
      cwd: this.opts.cwd,
      pid: child.pid,
      resumed: !!this.resumeSessionId,
      // ACP 通道的 MCP 注入在 newSession 参数而非命令行 — server 名单独带结构化字段。
      mcpServers: acpMcpServerNames(this.opts.mcpServers),
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      for (const line of d.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
      }
    });
    child.on('exit', (code, signal) => {
      // respawn 主动杀掉的旧进程不算意外退出（this.child 已指向新进程/置空）。
      if (this.disposed || this.child !== child) {
        // **启动期失败**（还没拿到 sessionId）常常走「start 抛错 → SessionManager
        // 随即 dispose → 本回调被 disposed 短路」这条链：此时别的日志只剩
        // `ACP connection closed`，而真因全在引擎 stderr 里（实证：会话模型已被
        // 下线时 omp 打印 `Model "…" not found` 后 exit 1）。丢掉 stderr 等于把
        // 可行动的错误变成不可诊断的握手失败 —— 这里补一条，绝不静默。
        if (!this.sessionId && this.stderrTail.length > 0) {
          log.warn('engine.omp', 'engine exited during startup', {
            code,
            signal: signal ?? 'none',
            pid: child.pid,
            stderrTail: this.stderrTail.slice(-12).join(' | '),
          });
        }
        return;
      }
      // 进程退出 = 其后台子代理全部陪葬（子代理是引擎进程内的执行体）：开着的
      // fan-out 子卡永远等不到终态帧，此刻统一收 canceled（对齐 claude child exit）。
      this.cancelOpenSubagentCards();
      // 看门狗强杀的预期退出：火灾时已报错；SDK 连接关闭会 reject 在途
      // prompt 收尾回合，这里只换状态标记（adapter 由 SessionManager 重建续接）。
      if (this.watchdogKilling) {
        this.watchdogKilling = false;
        this.child = undefined;
        log.warn('engine.omp', 'engine killed by turn watchdog', { code, signal: signal ?? 'none', pid: child.pid });
        this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
        return;
      }
      log.warn('engine.omp', 'engine exited unexpectedly', {
        code,
        signal: signal ?? 'none',
        pid: child.pid,
        stderrTail: this.stderrTail.slice(-8).join(' | '),
      });
      this.emit({
        type: 'error',
        source: 'engine',
        message: `${L('omp 进程意外退出', 'omp process exited unexpectedly')} (code=${code} signal=${signal ?? 'none'})\n${this.stderrTail.slice(-8).join('\n')}`,
      });
      this.emit({ type: 'session.status', status: 'error', detail: 'engine-exited' });
    });
    child.on('error', (err) => {
      if (this.disposed || this.child !== child) return;
      log.error('engine.omp', 'engine spawn failed', { command: spec.command }, err);
      this.emit({ type: 'error', source: 'client', message: `${L('无法启动 omp CLI', 'Failed to launch the omp CLI')}: ${err.message}` });
      this.emit({ type: 'session.status', status: 'error', detail: 'spawn-failed' });
    });

    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    this.client = new ClientSideConnection(() => this.buildClient(), stream);

    this.lastSpawnTs = Date.now();
    const initRes = await withTimeout(
      this.client.initialize({
        protocolVersion: 1,
        clientCapabilities: this.buildClientCapabilities(),
      }),
      INIT_TIMEOUT_MS,
      'ACP initialize',
    ).catch((err: unknown) => {
      throw this.withStartupStderr(err);
    });
    this.lastInitDoneTs = Date.now();
    this.lastSpawnToInitMs = this.lastInitDoneTs - this.lastSpawnTs;
    this.imagePromptCap =
      (initRes as { agentCapabilities?: { promptCapabilities?: { image?: boolean } } })
        .agentCapabilities?.promptCapabilities?.image === true;
    this.resumeCap =
      (initRes as { agentCapabilities?: { sessionCapabilities?: { resume?: unknown } } })
        .agentCapabilities?.sessionCapabilities?.resume != null;

    const sess = await this.openSession().catch((err: unknown) => {
      throw this.withStartupStderr(err);
    });
    this.sessionId = sess.sessionId;
    // resume 成功的会话补一帧真实用量种子：omp ACP 在 resume/bootstrap 不推
    // usage_update（引擎 #emitBootstrapUpdates 实证），ContextRing 要等首个回合才亮。
    // 判据 = 本次确实恢复了既有会话（sess.sessionId 等于请求的恢复 id；resume 失败
    // 降级 newSession 时两者不等，不补）。异步执行不阻塞 start 返回，失败静默降级。
    if (this.resumeSessionId && sess.sessionId === this.resumeSessionId) {
      const seedSessionId = sess.sessionId;
      void Promise.resolve()
        .then(() => this.seedUsageAfterResume(seedSessionId))
        .catch(() => undefined);
    }
    // 子代理用量采集基线：此刻之前出生的子代理转写已由上一实例（或引擎自身折叠）
    // 交代过，只采本次实例盯上之后的增量 —— 供 resume/重启后不重复吞旧内容。
    this.subagentUsage.begin();
    // resume 回来的引擎会话保留其持久化模型（--model flag 不覆盖 resume 的存储
    // 配置），与期望模型不符时启动后对齐 —— 典型现场：cron switchEngine 同引擎
    // 目标在适配器挂起期 setModel 只落了 meta，resume 后引擎仍在跑旧模型（显示
    // 与真实生效都被引擎实报接管）。先取值再 applyConfigOptions（它会用引擎实报
    // 覆盖 currentModelId）。
    const desiredModel = this.currentModelId;
    this.applyConfigOptions(sess.configOptions);
    await this.reconcileModelAfterStart(desiredModel);

    // plan 独立开关：ACP set_mode 支持 plan<->default；auto/yolo 的自动批准
    // 已由 spawn flag 施加，与 plan 轴正交。
    if (this.plan) {
      // 失败留痕（此前静默 catch，与 kimi 启动丢档同族）：plan 没应用上时
      // 选手是 always-ask + unattended 自动批准 = 实质可写。
      await this.applyMode('plan').catch((err) => {
        const detail = errorMessage(err);
        log.warn('engine.omp', 'startup apply plan mode failed — session stays default', { sessionId: this.sessionId, detail });
        compatAudit.record('omp', 'rejected-method', 'omp startup setSessionMode(plan)', detail);
      });
    }
    // ACP approval mode is carried by spawn flags, so engine mode echoes do not
    // include auto/yolo; anchor the UI once at startup instead of manual.
    this.emit({ type: 'modes.update', current: this.mode, available: AVAILABLE_MODES, planMode: this.plan });

    this.emit({ type: 'session.status', status: 'idle' });
    return { engineSessionId: this.sessionId };
  }

  /**
   * 启动失败时把引擎 stderr 尾巴并进错误消息（2026-10-17 实机定位后补）。
   *
   * ACP 层在子进程退出时只会报 `ACP connection closed`，而**真因全在 stderr**：
   * 实证「会话落盘的 modelId 已被 provider 下线」时，omp 打印
   * `Model "wb/global:deepseek-v4.1-flash" not found. Run "omp models" …` 后 exit 1。
   * 不拼上去，用户看到的只是一句无从下手的握手失败。
   *
   * 幂等：首行已在消息里则原样返回（避免被上层二次包装时重复）。
   */
  private withStartupStderr(err: unknown): Error {
    const base = err instanceof Error ? err : new Error(String(err));
    const tail = this.stderrTail.slice(-8).join('\n').trim();
    if (!tail) return base;
    const firstLine = tail.split('\n')[0] ?? '';
    if (firstLine && base.message.includes(firstLine)) return base;
    const wrapped = new Error(`${base.message}\n${tail}`);
    wrapped.stack = base.stack;
    return wrapped;
  }

  /** Resume the persisted engine session when possible, else start fresh. */
  private async openSession(): Promise<{ sessionId: string; configOptions?: unknown }> {
    const client = this.client!;
    if (this.resumeSessionId) {
      // 提到 try 外：外层 catch 的失败日志也要报「等了多久」（见下）。
      const resumeSentTs = Date.now();
      try {
        const params = { sessionId: this.resumeSessionId, cwd: this.opts.cwd, mcpServers: this.opts.mcpServers ?? [] };
        const tag = this.resumeCap ? 'ACP session/resume' : 'ACP session/load (replay suppressed)';
        // **同一个 promise** 先按 resume 超时等，超时后再宽限等一次 —— 不重发请求
        //（同连接叠第二个 session/resume 有 already-in-use 类冲突风险），而是继续等
        // 那份仍在途的请求（withTimeout 是裸 race、不取消）。
        const p = this.resumeCap ? client.resumeSession(params as never) : this.loadSessionSuppressed(params);
        let res: unknown;
        try {
          res = await withTimeout(p, RESUME_TIMEOUT_MS, tag);
        } catch (err) {
          const isTimeout = (err as { code?: string } | null)?.code === ACP_TIMEOUT_CODE;
          // 仅「超时 + 未 disposed」才宽限：真错误（SDK reject / RPC 拒绝）重等是白等，
          // disposed（starting 窗口点回退）必须立即抛出让 start() 快速失败。
          if (!isTimeout || this.disposed) throw err;
          log.warn('engine.omp', 'session resume exceeded timeout — granting grace on the same in-flight request', {
            sessionId: this.resumeSessionId,
            timeoutMs: RESUME_TIMEOUT_MS,
            graceMs: RESUME_GRACE_MS,
            spawnToInitMs: this.lastSpawnToInitMs,
            initToResumeMs: resumeSentTs - (this.lastInitDoneTs ?? resumeSentTs),
          });
          res = await withTimeout(p, RESUME_GRACE_MS, `${tag} (grace)`);
        }
        const waited = Date.now() - resumeSentTs;
        if (waited > INIT_TIMEOUT_MS) {
          // 慢成功也要留痕：这是「30s 线太紧」的直接证据，回归归因靠它。
          log.info('engine.omp', 'session resume succeeded slowly', {
            sessionId: this.resumeSessionId,
            resumeWaitMs: waited,
            spawnToInitMs: this.lastSpawnToInitMs,
          });
        }
        return {
          sessionId: this.resumeSessionId,
          configOptions: (res as { configOptions?: unknown }).configOptions,
        };
      } catch (err) {
        // start() 在途时被上层 close/undo dispose（starting 窗口点回退）：
        // 进程已被杀，resume 失败属已废弃一代 — 不 emit 红错（回退后的会话
        // 保持干净），直接抛错让 start() 快速失败（newSession fallback 也必
        // 死于同一 closed 连接，不必再走一遍）。
        if (this.disposed) throw err;
        // 空会话不弹红色报错 — 无上下文可丢，降级对用户无感。
        if (!this.opts.quietResumeFallback) {
          this.emit({
            type: 'error',
            source: 'engine',
            message: `${L('会话恢复失败，已新建会话继续（历史上下文不在引擎侧）', 'Session resume failed — started a new session (history context is not engine-side)')}: ${errorMessage(err)}`,
          });
        }
        log.warn('engine.omp', 'session resume failed — falling back to a fresh session', {
          sessionId: this.resumeSessionId,
          resumeWaitMs: Date.now() - resumeSentTs,
          spawnToInitMs: this.lastSpawnToInitMs,
          initToResumeMs: resumeSentTs - (this.lastInitDoneTs ?? resumeSentTs),
          error: errorMessage(err),
        });
      }
    }
    const sess = await withTimeout(
      client.newSession({ cwd: this.opts.cwd, mcpServers: this.opts.mcpServers ?? [] }),
      INIT_TIMEOUT_MS,
      'ACP session/new',
    );
    return sess as { sessionId: string; configOptions?: unknown };
  }

  /** Legacy fallback for omp builds without session/resume: session/load
   *  synchronously replays the full history as chunk notifications BEFORE
   *  resolving (omp acp-agent.ts loadSession awaits #replaySessionHistory),
   *  so a suppression window around the call drops the replayed stream.
   *  Client-side history is restored from local persistence instead. */
  private async loadSessionSuppressed(params: { sessionId: string; cwd: string; mcpServers: unknown[] }): Promise<unknown> {
    this.suppressReplay = true;
    try {
      return await this.client!.loadSession(params as never);
    } finally {
      this.suppressReplay = false;
    }
  }

  /**
   * resume 后的用量种子补拉（omp ACP resume 不推 usage_update）：读会话文件尾部
   * 最后一条 assistant 用量锚点（`./resumeUsage`，口径与引擎 session-stats 同源），
   * 补发一帧 `usage.update`。不标 origin —— 锚点是引擎侧持久化的真实读数，与
   * kimi refreshStatus / claude get_context_usage 的 resume 补拉同地位（'resume-seed'
   * 是 SessionManager 从本地消息库推导的兜底帧专属标记）。
   * size 恒 0 —— 窗口由 SessionManager 管线补齐/异步解析（与压缩回灌同路径）。
   * 一切失败（文件缺失/无锚点/读失败）只记 debug，绝不影响 resume 主流程。
   */
  private seedUsageAfterResume(sessionId: string): void {
    // 会话已被替换（dispose / respawn）或已有更新读数（同实例 respawn 前跑过回合、
    // 或种子落地前引擎已推 usage_update）→ 不盖。
    if (this.disposed || this.sessionId !== sessionId || this.lastUsage) return;
    const file = ompSessionFileFor(this.opts.cwd, sessionId);
    if (!file) {
      log.debug('engine.omp', 'resume usage seed skipped — session file not found', { sessionId });
      return;
    }
    const used = readResumeUsageSeed(file);
    if (used === undefined) {
      log.debug('engine.omp', 'resume usage seed skipped — no usage anchor in session file tail', { sessionId });
      return;
    }
    this.lastUsage = { used, size: 0 };
    log.debug('engine.omp', 'resume usage seed emitted', { sessionId, used });
    this.emit({ type: 'usage.update', used, size: 0 });
  }

  /** 在途用量快照（error/background 收尾终账、优雅退出冲账、周期检查点统一取它）。
   *  与出账行同源（`turnUsage.snapshot`，见 `../turnUsage`）——**先把异步子代理的
   *  新增量收进来再快照**，否则中断/后台回合的终账会把子代理那块整个漏掉（那正是
   *  本引擎唯一能拿到子代理 token 的通道）。采集是增量语义，与出账路径共享同一
   *  offset，多取不重复计。 */
  snapshotInFlightUsage(): InFlightUsageSnapshot | null {
    this.absorbSubagentUsage();
    const snap = this.turnUsage.snapshot();
    // 本回合已采到的子代理生成时长随快照带出（在途检查点 / lossy 终账的 genMs 来源）。
    if (snap && this.turnSubagentDurationMs > 0) return { ...snap, durationMs: this.turnSubagentDurationMs };
    return snap;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.echoCommands.clear();
    this.turnWatchdog.disarm();
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    if (this.bgLifetimeTimer) clearTimeout(this.bgLifetimeTimer);
    this.stopSubTails();
    this.bgLifetimeTimer = undefined;
    for (const [id, pending] of this.pendingPermissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.pendingPermissions.delete(id);
    }
    for (const [id, pending] of this.pendingElicitations) {
      pending.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(id);
    }
    this.askSteps.clear();
    if (this.child) killEngineTree(this.child);
    this.child = undefined;
    this.client = undefined;
    // 子代理用量台账随实例销毁（新实例 `begin()` 重新立基线，绝不跨实例重放）。
    this.subagentUsage.clear();
  }

  // ------------------------------------------------------------- actions

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    const client = this.requireClient();
    // 新回合开始前先收尾未结束的后台自发回合，避免两个回合交叠。
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    this.closeBackgroundTurn();
    // effort → ACP thinking（只吃 off/auto）；精细档由 spawn --thinking 承载。
    await this.applyThinking(effort).catch(() => undefined);

    // /compact 命令回合（compact() 触发或用户手输）：omp 的 ACP 内建命令路径
    // 执行压缩后不推 usage_update（实测 17.1.8：usage_update 仅 agent_end 发；
    // 压缩后水位由下方 COMPACT_RESULT_RE 文本解析回填），若按普通回合(end_turn)
    // 收尾，chatStore 会按普通回合语义处理（派发队列/展示统计）。标 background
    // 复用「自发回合」的现有防护。
    const compactTurn = this.compactTurnActive || /^\/compact(?:\s|$)/.test(text.trim());
    this.compactPromptActive = compactTurn;
    // 压缩卡 id 按回合键控惰性取号（见 compactCardIdFor），此处不预取。
    const turnId = ++this.turnId;
    this.turnUsage.reset();
    this.turnSubagentDurationMs = 0;
    this.turnToolCallIds.clear();
    this.echoCommands.clear(); // 回显台账逐回合清（命令原文只在当回合的末帧复用）
    this.splitter.reset();
    this.promptCancelRequested = false;
    this.promptActive = true;
    this.turnWatchdog.arm();
    this.turnOutputChars = 0;
    this.turnTextBuffer = '';
    this.turnTextTail = '';
    this.turnTextSinceTool = '';
    this.textToolAnomaly = undefined;
    this.emit({ type: 'turn.started', turnId });
    if (compactTurn) {
      // 闭锁台账复位：本回合的卡尚未被任何真实结果收尾。
      this.compactCardSettled = false;
      const compactOpen = buildToolCard(
        {
          turnId,
          toolCallId: this.compactCardIdFor(turnId),
          title: L('正在压缩上下文…', 'Compacting context…'),
          toolKind: 'compact',
          status: 'in_progress',
        },
        { cwd: this.opts.cwd, settled: this.settledTools },
      );
      if (compactOpen) this.emit(compactOpen);
    }
    // 收账点②：注入若恰落在上一活跃回合内被折进主回合（不开自发回合），
    // bg-turn 路径收不到账 —— 新回合起点兜底清零（同 kimi ACP；刻意排在
    this.settleBackgroundSniff('turn-start');
    this.emit({ type: 'session.status', status: 'running' });
    const started = Date.now();
    try {
      // 附件装配（探针实测 omp 17.1.8）：图片走 ACP 原生 image 块
      //（base64 内联，模型直接可见 —— resource_link 在 omp 侧只退化成
      //  纯文本路径，模型看不到图）；内联前经 readInlineImageCapped 压缩
      //  超长边（4K 截图原图 base64 可达数十 MB，单帧 ndjson 有撑爆管道
      //  与服务端 body 上限的风险）；非图片/读失败/旧版无 image 能力时
      // 退化 resource_link 路径引用。
      // 空文本块有毒：kimi ACP 实测空 text 块直接 Internal error，
      //  上游 API 对空 text content 亦一律 400 —— 正文空白时不发文本块。
      const blocks: Array<Record<string, unknown>> = [];
      if (text.trim()) blocks.push({ type: 'text', text });
      for (const path of attachments ?? []) {
        const img = this.imagePromptCap ? readInlineImageCapped(path) : undefined;
        if (img) {
          blocks.push({ type: 'image', data: img.data, mimeType: img.mediaType });
        } else {
          blocks.push({ type: 'resource_link', uri: pathToFileURL(path).href, name: path });
        }
      }
      if (blocks.length === 0) blocks.push({ type: 'text', text });
      const res = await this.promptWithBusyRetry(client, blocks, turnId, started);
      if (res === undefined) {
        // 重投等待期间用户停止：本回合按取消收尾（消息未送达，可重发）。
      // 压缩卡兜底收尾（契约 22「不得遗漏失败帧导致卡片停在 in_progress」）：
      // 这条早退不经过下方收尾块，不补帧则卡永久转圈，直到加载期收敛成
      // 「未发生压缩」——而用户明明是自己停的。
      // **必须限压缩回合**：非压缩回合根本没有压缩卡，无条件调用会凭空造出一张
      // 双端常驻的「未发生压缩」假卡（`compactCardSettled` 的让位拦不住它）。
      if (compactTurn) this.settleCompactCardFallback(turnId, false);
        this.emit({
          type: 'turn.ended',
          turnId,
          stopReason: 'cancelled',
          durationMs: Date.now() - started,
          backgroundPending: this.bgAlive > 0,
        });
        return;
      }
      for (const part of this.splitter.flush()) {
        this.emit({ type: part.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId, text: part.text });
      }
      // /compact 回合：omp 不推压缩后 usage_update（见 COMPACT_RESULT_RE 注释）——
      // 从结果文本解析压缩后水位，回填 lastUsage 并补发 usage.update，ContextRing
      // 立即刷新；下方 usage 构造读到的 lastUsage 也是压缩后新值。解析失败（旧版
      // 无 token 计数、格式变更）静默降级，维持旧行为等下个回合回推。
      if (compactTurn) {
        // ── 三出口归一（契约 22：失败必须收 failed；成功必须给得出「压了多少」）─────
        // 修复前此处只有「带指标成功」与 catch-all（**硬编码 completed**）两支，
        // 引擎的 `Compaction failed: …` 落进 catch-all 被当成成功卡，而 CompactionCard
        // 对不可解析标题会冒认「已压缩上下文」——失败静默伪装成功（2026-10-03 事故）。
        const failMatch = COMPACT_FAILED_RE.exec(this.turnTextBuffer);
        const m = COMPACT_RESULT_RE.exec(this.turnTextBuffer);
        const after = m ? Number(m[2]!.replace(/,/g, '')) : NaN;
        const before = m ? Number(m[1]!.replace(/,/g, '')) : NaN;
        const hasMetrics = Number.isFinite(before) && Number.isFinite(after);
        // 水位回填仍只认「真降」（未降反升时 after 不是可信的后水位）。
        if (hasMetrics && after < before && this.lastUsage && after >= 0) {
          this.lastUsage = { used: after, size: this.lastUsage.size };
          this.emit({ type: 'usage.update', used: after, size: this.lastUsage.size });
        }

        let status: ToolCallStatus = 'completed';
        let title: string | undefined;
        if (failMatch) {
          // ① 失败：收 failed（红卡）。原文进 title —— 它是唯一会落库并被双端投影的
          //    通道（卡片 failed 分支据此铺「原因行」），裁剪上限防超长 provider 错误体。
          status = 'failed';
          const reason = (failMatch[1] ?? '').trim().slice(0, COMPACT_FAILED_TITLE_MAX);
          if (reason) title = reason;
          // 超窗拒收的真值回灌占用环（契约 22）。**判据不得以 lastUsage 为前提** ——
          // 本引擎的 lastUsage 只在引擎推过 usage 或 resume 命中锚点后才存在，而
          // 「fork 后空会话立刻压缩」这类最需要纠偏的场合恰恰两者皆无（本次事故形态）。
          const overflow = parseContextOverflowError(this.turnTextBuffer);
          if (overflow?.used !== undefined) {
            this.lastUsage = { used: overflow.used, size: this.lastUsage?.size ?? 0 };
            this.emit({ type: 'usage.update', used: overflow.used, size: this.lastUsage.size });
          }
        } else if (hasMetrics) {
          // ② 有指标（含 after>=before 未降反升）：**诚实渲染真实前后值** ——
          //    旧实现在「未降反升」时静默退回原文标题，等于把一张没压下去的卡
          //    伪装成成功；现在指标照出，用户自己看得见没省下多少。
          const t = formatCompactionTitle(before, after, this.lastUsage?.size, false);
          title = L(t.zh, t.en);
        } else if (COMPACT_COMPLETE_RE.test(this.turnTextBuffer)) {
          // ③ 无指标的**成功**回执：归一为本地化成功标记，绝不再把引擎原文
          //    （不可解析）当标题 —— 否则渲染层会退化成裸英文原文。
          //    **按字面匹配**，不是「非空就行」（见 COMPACT_COMPLETE_RE 注释）。
          title = L('已压缩上下文', 'Context compacted');
        } else if (this.turnTextBuffer.trim()) {
          // ④ 未识别的引擎文本：**绝不冒认成功** —— 收 failed 并把原文留在 title。
          //    可达形态（dist 实证）：`/compact snapcompact …` 的拒收回执
          //    （`/compact snapcompact does not take focus instructions…`）走
          //    `t.output()` 同一 command_output 通道。在线路径判据与加载期收敛
          //    （completed + 非标记标题 → failed）同口径，两条路径形态一致。
          status = 'failed';
          title = this.turnTextBuffer.trim().slice(0, COMPACT_FAILED_TITLE_MAX);
        } else {
          // ⑤ 引擎零输出：dist 的中止分支 `catch(l){if(l instanceof em&&l.cause===Fi)return;…}`
          //    一个字都不发。此刻压缩确实没发生，收「未发生压缩」——
          //    杜绝卡片停在 in_progress（契约 22 后半句）。
          status = 'canceled';
          title = L('未发生压缩', 'No compaction happened');
        }

        const done = buildToolCard(
          {
            turnId,
            toolCallId: this.compactCardIdFor(turnId),
            ...(title ? { title } : {}),
            toolKind: 'compact',
            status,
          },
          { cwd: this.opts.cwd, settled: this.settledTools },
        );
        if (done) this.emit(done);
        // 闭锁：本卡已由真实结果收尾，catch / 用户停止两条兜底路径必须让位。
        this.compactCardSettled = true;
      }
      // 优先级：prompt 响应的真实 usage（实测 17.1.8 带 inputTokens/
      // outputTokens/totalTokens/cachedReadTokens）> usage_update 快照 > 估算。
      // 请求次数：ACP 面无逐调用信号，按 1 + 去重工具调用数估算并显式
      // 标 estimated（apiCallsEstimated）——真实调用只会更多（task 子代理
      // 内部循环、纯思考重试不产工具事件），估算保证幅度级正确。
      //
      // 口径（唯一实现在 `../turnUsage`）：omp 的 prompt.usage 是**回合增量**
      //（18.1.18 引擎侧 `usageBaseline` 开账 → 收尾逐字段 `max(0, after-before)`，
      //  故此处绝不差分/累积），且 inputTokens **不含缓存**（缓存单列
      //  cachedRead/Write）——三桶交共享件相加 + 无条件归一后，
      // `inputTokens = input + cacheRead + cacheWrite`（总上行，含缓存），
      // `cachedInputTokens = cacheRead`（命中子集，写入不算命中），与
      // dsh/KAP/opencode/claude 同语义；同一回合的「消息行」与「检查点行」
      //（SessionManager 直取 u.inputTokens）因此不再差一份缓存。
      // 上下文水位只存不参与算术，两分支同源（usage_update 快照 lastUsage）。
      this.turnUsage.setContext({ used: this.lastUsage?.used, max: this.lastUsage?.size || undefined });
      // 异步子代理用量（唯一来源 = 子代理转写文件，见 `./subagentUsage`）：omp 不把它
      // 折进父会话，故此处在出账前采集增量并入账 —— 按子代理**自己的模型名**进分账槽，
      // 于是「本对话累计」与「按模型表」同时补上，且 Σ段 ≡ 总量由累积器保证。
      // 三个出账分支（真实/水位兜底/纯估算）之前统一入账，故后续任何一条路径都带上它。
      this.absorbSubagentUsage();
      const turnApiCalls = Math.max(1, 1 + this.turnToolCallIds.size);
      const resUsage = (res as { usage?: Record<string, unknown> }).usage;
      let usage: UsageInfo | undefined;
      if (resUsage) {
        this.turnUsage.addRaw(
          {
            input: numOrU(resUsage.inputTokens),
            cacheRead: numOrU(resUsage.cachedReadTokens),
            cacheWrite: numOrU(resUsage.cachedWriteTokens),
            output: numOrU(resUsage.outputTokens),
          },
          { calls: turnApiCalls, callsEstimated: true },
        );
        usage = this.withTurnSubagentDuration(this.turnUsage.finish());
      } else if (this.lastUsage) {
        // 无真实 token：带上下文水位与调用次数的兜底行 —— **刻意不标 approx**
        //（它不是纯估算行；越标的估算值越多，统计侧就会把真实水位当估算丢弃）。
        this.turnUsage.bumpCalls(turnApiCalls, { estimated: true });
        this.turnUsage.addRaw({ output: estimateTokens(this.turnOutputChars) });
        usage = this.withTurnSubagentDuration(this.turnUsage.finish());
      } else {
        // 三者皆无：纯估算行，**必须带 approx**（估算绝不当真实数据入账）。
        usage = approxUsage(this.turnOutputChars);
      }
      // 上游会话冲突假回合检测（UPSTREAM_SESSION_CONFLICT_RE）：错误以正常
      // 文本流回时协议层无 error 信号，命中签名则按失败回合收尾，并通知上层
      // 重建上下文种子（SessionManager 据此把本地历史序列化进 contextSeed）。
      const conflictText = this.detectUpstreamSessionConflict(Date.now() - started);
      if (conflictText) {
        log.warn('engine.omp', 'upstream session-conflict signature detected', {
          turnId,
          elapsedMs: Date.now() - started,
          text: conflictText,
        });
        compatAudit.record('omp', 'rejected-method', 'upstream-session-conflict', conflictText);
        this.emit({
          type: 'error',
          turnId,
          source: 'provider',
          message: L(
            `上游返回「会话已在使用」（${conflictText}），本回合未产生有效回答；引擎侧上下文已不可信，下一条消息将自动附带历史重播。`,
            `Upstream reported "session already in use" (${conflictText}); the turn produced no answer and engine-side context is no longer trusted. The next message will automatically replay history.`,
          ),
        });
        this.emit({ type: 'session.contextLost', turnId, reason: 'provider-session-conflict', transcript: conflictText });
        this.emit({
          type: 'turn.ended',
          turnId,
          stopReason: 'error',
          usage,
          durationMs: Date.now() - started,
          backgroundPending: this.bgAlive > 0,
        });
        return;
      }
      // 上游生成失败假正常检测（GENERATION_FAILED_RE + endsWithToolCallEcho 双判据）：
      // omp 把模型畸形工具调用当普通文本流回、按 end_turn 收尾，客户端眼里回合
      //「成功」→ 无错误态、不重试、无人值守循环静默停摆。改判 error 回合，自动重试链
      // （继续）接管；引擎侧上下文完好，不发 contextLost。
      const failedReason = this.detectGenerationFailure(String(res.stopReason));
      if (failedReason) {
        log.warn('engine.omp', 'generation-failure signature detected in turn text', {
          turnId,
          reason: failedReason,
          elapsedMs: Date.now() - started,
        });
        const echoShape = failedReason === 'TOOL_CALL_ECHO';
        const transcriptShape = failedReason === 'TEXT_TOOL_TRANSCRIPT';
        // 显式放宽：回合起点把字段复位成 undefined 后，TS 会把本函数内的属性
        // 流分析窄到 undefined（看不到私有方法里的赋值）—— 不改变运行时语义。
        const anomaly = this.textToolAnomaly as OmpTextToolTranscriptAnomaly | undefined;
        const claimCount = anomaly
          ? anomaly.claims.commit + anomaly.claims.tests + anomaly.claims.typecheck
          : 0;
        if (transcriptShape) {
          // 伪工具转录：模型只写了 ```cmd 文本、没真正调用工具（实测整回合零
          // toolCall 并编造完成结论）。留痕块数/字符/声明计数，不落正文。
          log.warn('engine.omp', 'text tool transcript detected in turn text', {
            turnId,
            elapsedMs: Date.now() - started,
            blocks: anomaly?.blocks ?? 0,
            chars: anomaly?.chars ?? 0,
            claims: claimCount,
            realToolCalls: this.turnToolCallIds.size,
          });
          compatAudit.record('omp', 'transcript-anomaly', 'text-tool-transcript', {
            blocks: anomaly?.blocks ?? 0,
            chars: anomaly?.chars ?? 0,
            claims: anomaly?.claims,
            realToolCalls: this.turnToolCallIds.size,
          });
        }
        this.emit({
          type: 'error',
          turnId,
          source: 'provider',
          // 语言无关的分类输入 + 显式瞬时声明（日志与用例锚点）：本形态文案不含
          // malformed function call 那类可被重试正则命中的特征词，仅靠 provider
          // 兜底分类会随文案/正则漂移 —— 按看门狗同款手法显式声明瞬时，保证
          // 自动继续重试链判定与文案解耦（turnRetry 分类器优先信 transient，
          // 见该模块「显式声明必须压过文本表」）。
          ...(transcriptShape
            ? {
                code: 'omp-text-tool-transcript',
                transient: true,
                retryText: TEXT_TOOL_TRANSCRIPT_RETRY_TEXT,
                retryDisplayText: L('自动重试：纠正伪工具转录', 'Auto-retry: correcting pseudo tool transcript'),
                retryMaxAttempts: TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS,
              }
            : echoShape
              ? { code: 'tool-call-echo-stall', transient: true }
              : {}),
          message: transcriptShape
            ? claimCount > 0
              ? L(
                  `模型把工具调用写成了文本，且没有真正执行（检测到 ${anomaly?.blocks ?? 0} 处伪工具转录；其中 ${claimCount} 处声称测试/提交已完成，未证实）；将自动重试续跑一次。`,
                  `The model wrote tool calls as text without executing them (${anomaly?.blocks ?? 0} pseudo tool transcripts; ${claimCount} claimed test/commit completion, unverified); retrying once automatically.`,
                )
              : L(
                  `模型把工具调用写成了文本，且没有真正执行（检测到 ${anomaly?.blocks ?? 0} 处伪工具转录）；将自动重试续跑一次。`,
                  `The model wrote tool calls as text without executing them (${anomaly?.blocks ?? 0} pseudo tool transcripts); retrying once automatically.`,
                )
            : echoShape
              ? L(
                  '模型把想发起的工具调用序列化成了文本（回合未完成）；将自动重试续跑。',
                  'The model emitted a tool-call echo as plain text (turn did not complete); it will be retried automatically.',
                )
              : L(
                  `模型生成了畸形的工具调用（${failedReason}），本回合未完成；将自动重试续跑。`,
                  `The model produced a malformed tool call (${failedReason}); the turn did not complete and will be retried automatically.`,
                ),
        });
        this.emit({
          type: 'turn.ended',
          turnId,
          stopReason: 'error',
          usage,
          durationMs: Date.now() - started,
          backgroundPending: this.bgAlive > 0,
        });
        return;
      }
      this.emit({
        type: 'turn.ended',
        turnId,
        stopReason: compactTurn ? 'background' : res.stopReason,
        backgroundKind: compactTurn ? 'compact' : undefined,
        usage,
        durationMs: Date.now() - started,
        // 降级快照：只有 started 嗅探，完成收账在自发接续回合开启时（pendingCont 恒 0）。
        backgroundPending: this.bgAlive > 0,
      });
    } catch (err) {
      // 看门狗强杀路径：杀树 → SDK 连接关闭 → 在途 prompt 以 reject 收尾，走到这里。
      // 这条 error **必须带上瞬时标记** —— `SessionManager.turnError` 是**单槽**，
      // 它会覆盖掉 `onTurnWatchdogKill` 那条已标 `transient` 的 error；而 SDK 的
      // reject 文案可能含 `cancel`/`cancelled` → 命中 NEVER_RETRY → 看门狗中止
      // 从「可自动重试」掉回「永不重试」，12 个产出点的修复在本引擎成为死信
      //（对抗评审指出：SDK 文案未证伪，故不依赖文案，直接显式声明）。
      const killedByWatchdog = this.watchdogKilling;
      this.emit({
        type: 'error',
        turnId,
        source: classifyError(err),
        ...(killedByWatchdog ? { code: 'watchdog-kill-escalated', transient: true } : {}),
        message: errorMessage(err),
      });
      // 上游以 JSON-RPC 抛错形态报会话冲突时，同样通知上层重建上下文种子。
      if (/already in use/i.test(errorMessage(err))) {
        this.emit({
          type: 'session.contextLost',
          turnId,
          reason: 'provider-session-conflict',
          transcript: errorMessage(err).slice(0, 4000),
        });
      }
      // 压缩卡兜底收尾（契约 22「闭锁兜底」）：prompt 抛错时收尾块整段被跳过，
      // 不补帧则卡永久停在 in_progress，直到加载期收敛成「未发生压缩」。
      // 判据用**按回合记录的火警**而非 `promptCancelRequested`：看门狗 fire 会调
      // `cancel()` 把该旗标一并置真，单看旗标会把「看门狗杀树」误判成用户主动停止，
      // 把一个 error 回合收成契约明令禁止的「未发生压缩」。
      if (compactTurn) {
        const killedByWatchdogTurn = this.watchdogFiredTurnId === turnId;
        this.settleCompactCardFallback(turnId, killedByWatchdogTurn || !this.promptCancelRequested, errorMessage(err));
        this.watchdogFiredTurnId = undefined;
      }
      this.emit({ type: 'turn.ended', turnId, stopReason: 'error', backgroundPending: this.bgAlive > 0 });
    } finally {
      this.turnWatchdog.disarm();
      this.promptActive = false;
      this.compactPromptActive = false;

      if (!this.disposed) this.emit({ type: 'session.status', status: 'idle' });
    }
  }

  /**
   * 引擎忙拒（-32003 session_busy）下的有界重投 —— omp 18.1.18 源码实证：
   * 异步后台作业结果注入会自起一个「接续回合」，而服务端事件映射在没有开放
   * promptTurn 时直接丢弃（`#P` 早返回 + 订阅随回合销毁），客户端收不到任何
   * 通知；唯一可感知的信号就是此刻 session/prompt 被 session_busy 拒绝
   * （promptTurn 已 settled 而 agent 仍在 streaming → AgentBusyError →
   * RequestError(-32003, data.reason='session_busy')）。
   *
   * 该拒绝 = 消息尚未送达引擎：判错会让用户白打一遍（2026-09-17 实证「好了」
   * 丢失并被记成红错回合），因此不抛错、按退避原样重投同一消息，直到引擎
   * 空闲或重投窗口耗尽。用户中途停止（cancel）→ 立即放弃重投、由调用方按
   * cancelled 收尾；返回 undefined = 用户已停止。
   */
  /** 本回合压缩卡 id（起跑/完成同 id 配对；换回合重新取号）。
   *  **回合号必须由调用方传入**（缺省回落 `this.turnId` 仅为兼容既有直调私有面的用例）：
   *  键控源若取字段 `this.turnId`，压缩回合在途期间被第二个 prompt() 抢先自增时，
   *  收尾/兜底帧会取到**新号** —— 起跑那张 in_progress 卡永不收尾（孤儿转圈），
   *  同回合还会多出一张重复终态卡（折叠只按 toolCallId 认卡，见 @shared/messageFold）。 */
  private compactCardIdFor(turnId: number = this.turnId): string {
    if (this.compactCardId?.turnId !== turnId) {
      this.compactCardId = { turnId, id: syntheticCardId('compact') };
    }
    return this.compactCardId.id;
  }

  /**
   * 压缩卡的**兜底收尾**（契约 22「闭锁兜底」）。
   *
   * 为什么需要：`prompt()` 的收尾块只在 prompt **正常返回**后才跑，而压缩回合有两条
   * 不经过它的退出路径 —— ① prompt 抛错（catch）；② 重投等待期用户停止（早退）。
   * 两条都会把起跑时发出的 `in_progress` 卡留在原地，直到加载期收敛成「未发生压缩」，
   * 而那正是契约明文禁止的语义（回合是**报错**了，不是「没发生压缩」）。
   *
   * **三重让位**（任一命中即不发帧）：
   *   ① `compactCardSettled` 已置位（真实结果已收尾）—— 否则一次成功压缩会在随后的
   *      收尾噪声里被顶成失败文案（同 id upsert 会覆盖）；
   *   ② 本回合根本**没开过压缩卡**（`compactCardId?.turnId !== turnId`）—— 这是非压缩
   *      回合误发幻影压缩卡的兜底防线（仅靠调用点的 `if (compactTurn)` 不够：初值与
   *      复位时序都可能被将来的改动破坏）；
   *   ③ 调用方未确认本回合是压缩回合时不调用（见两处调用点的 `if (compactTurn)`）。
   * 终态→终态的**纠正**不受影响：那条路由由 `SettledTools` 守卫（本卡已传 settled），
   * 与这里的让位是两件事。
   */
  private settleCompactCardFallback(turnId: number, failed: boolean, detail?: string): void {
    if (this.compactCardSettled) return;
    if (this.compactCardId?.turnId !== turnId) return;
    this.compactCardSettled = true;
    const reason = failed ? (detail ?? '').trim().slice(0, COMPACT_FAILED_TITLE_MAX) : '';
    const done = buildToolCard(
      {
        turnId,
        toolCallId: this.compactCardIdFor(turnId),
        title: reason || (failed ? L('上下文压缩失败', 'Context compaction failed') : L('未发生压缩', 'No compaction happened')),
        toolKind: 'compact',
        status: failed ? 'failed' : 'canceled',
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (done) this.emit(done);
  }

  private async promptWithBusyRetry(
    client: ClientSideConnection,
    blocks: Array<Record<string, unknown>>,
    turnId: number,
    startedAt: number,
  ): Promise<Awaited<ReturnType<ClientSideConnection['prompt']>> | undefined> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await client.prompt({ sessionId: this.sessionId, prompt: blocks as never });
      } catch (err) {
        const delay = BUSY_RETRY_DELAYS_MS[attempt];
        if (!isAcpSessionBusyError(err) || delay === undefined || this.promptCancelRequested || this.disposed) throw err;
        log.info('engine.omp', 'prompt deferred — engine busy in background continuation', {
          turnId,
          attempt: attempt + 1,
          delayMs: delay,
          elapsedMs: Date.now() - startedAt,
        });
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (this.promptCancelRequested || this.disposed) return undefined;
      }
    }
  }

  /** 上游会话冲突假回合识别：文本命中签名且同时满足「瞬时完成、零工具调用、
   *  极短正文」三重护栏才认定 —— 正常回复几乎不可能同时命中，防误伤。
   *  命中返回签名词元（trim 后全文），否则 undefined。 */
  private detectUpstreamSessionConflict(elapsedMs: number): string | undefined {
    if (elapsedMs >= 5_000) return undefined;
    if (this.turnToolCallIds.size > 0) return undefined;
    const text = this.turnTextBuffer.trim();
    if (!text || text.length >= 200) return undefined;
    return UPSTREAM_SESSION_CONFLICT_RE.test(text) ? text : undefined;
  }

  /** 上游生成失败假正常识别：回合文本尾部命中 GENERATION_FAILED_RE，或引擎
   *  以 `end_turn` 正常收尾且整段文本以「工具调用回执 dump」收尾
   *  （`endsWithToolCallEcho`，无失败后缀的第二形态 —— 2026-09-30 事故
   *  5f90ee34…：dump 后直接 end_turn 静默停摆）即认定。omp 的失败原话必定
   *  独占收尾（其 agent loop 在该次生成失败后直接放弃本回合），尾部锚定让
   *  「模型先答了几句再失败」也能命中；正常回答极少以此结尾，误伤代价仅为
   *  一次「继续」自动重试。命中返回 finish reason，否则 undefined。 */
  private detectGenerationFailure(stopReason: string): string | undefined {
    const m = GENERATION_FAILED_RE.exec(this.turnTextBuffer.trim());
    if (m) return m[1];
    // 伪工具转录（2026-10-18 事故）：模型把 `glob path=…` / `read "…"` 写成
    // ```cmd 围栏正文，整回合零真实 toolCall，却继续编造测试通过/提交 SHA。
    // 判据本体在 `./textToolTranscriptGuard`（omp-rpc 共用同一份）；这里只负责
    // 在正常收尾时把「最后一次真实调用之后的正文」喂进去。
    // /compact 回合不参与伪转录判据：压缩结果本身可能复述工具调用文本，且它最终
    // 会以 background 收尾（`:1216` 的映射晚于本判据）；误改判会打断压缩卡。
    const transcript = this.compactPromptActive
      ? undefined
      : detectOmpTextToolTranscriptStall({
          textSinceLastTool: this.turnTextSinceTool,
          realToolCalls: this.turnToolCallIds.size,
          stopReason,
        });
    if (transcript) {
      this.textToolAnomaly = transcript;
      if (transcript.reason === 'no-real-tool-calls') return 'TEXT_TOOL_TRANSCRIPT';
      // 本回合做过真实工具：伪转录只是中途噪声。**绝不能整段改判重试** ——
      // 那会把已完成的真实编辑/命令全部重做（与 endsWithToolCallEcho 的
      // 「中途 dump 后继续产出不改判」方向性一致）。只记账，继续走后续判据。
      log.warn('engine.omp', 'pseudo tool transcript after real tool calls (audit only)', {
        turnId: this.turnId,
        blocks: transcript.blocks,
        chars: transcript.chars,
        realToolCalls: this.turnToolCallIds.size,
      });
      compatAudit.record('omp', 'transcript-anomaly', 'text-tool-transcript-noise', {
        blocks: transcript.blocks,
        chars: transcript.chars,
        claims: transcript.claims,
        realToolCalls: this.turnToolCallIds.size,
      });
      this.textToolAnomaly = undefined;
    }
    // 尾沿缓冲（非头截断缓冲）：dump 可达 3KB+ 且可跨帧投递，见 TURN_TEXT_TAIL_CAP。
    // 只认引擎自称正常收尾（end_turn）：用户中止（cancelled）等已是非正常信号，
    // 在取消路径重复改判会在用户主动停止时误报错误卡（假阳性）。
    if (stopReason === 'end_turn' && endsWithToolCallEcho(this.turnTextTail)) return 'TOOL_CALL_ECHO';
    return undefined;
  }

  /** 看门狗火灾 = 引擎连续 min 分钟零协议输出。session/cancel 是通知
   *（调用不悬挂，但僵死时无人消费）→ fire-and-forget；宽限未收尾
   *  由 onTurnWatchdogKill 杀树，SDK 连接关闭 reject 在途 prompt 收尾回合。 */
  private onTurnWatchdogFire(min: number): void {
    if (!this.promptActive) return;
    log.warn('engine.omp', 'turn watchdog fired — no protocol activity', { idleMin: min, turnId: this.turnId, pid: this.child?.pid });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L(`omp 回合无响应（${min} 分钟无活动），已发送中断信号`, `omp turn unresponsive (no activity for ${min} min) — interrupt sent`),
      // 看门狗中止 ≠ 用户主动停止（文案含「中断」会命中 NEVER_RETRY）：显式声明瞬时。
      code: 'watchdog-idle-timeout',
      transient: true,
    });
    // 按回合记录火警：`cancel()` 会把 promptCancelRequested 一并置真，
    // 无此标记则压缩卡的兜底收尾无法把它与「用户主动停止」区分开。
    this.watchdogFiredTurnId = this.turnId;
    void this.cancel().catch(() => undefined);
  }

  private onTurnWatchdogKill(): void {
    if (!this.promptActive || !this.child) return;
    log.warn('engine.omp', 'cancel failed to recover the turn — killing engine tree', { pid: this.child.pid });
    this.emit({
      type: 'error',
      turnId: this.turnId,
      source: 'client',
      message: L('omp 中断无效，已强制结束引擎进程（下次发消息自动恢复会话）', 'omp interrupt ineffective — engine killed (session auto-resumes on next message)'),
      code: 'watchdog-kill-escalated',
      transient: true,
    });
    this.watchdogKilling = true;
    killEngineTree(this.child);
  }

  async cancel(): Promise<void> {
    // 重投等待中的回合没有在途 prompt 可取消：置标记让 promptWithBusyRetry 立即
    // 放弃重投（引擎自发接续回合本身 ACP 面不可取消，session/cancel 是 no-op）。
    this.promptCancelRequested = true;
    if (!this.promptActive) return;
    // 同 kimi ACP：挂起权限/elicitation 一并取消，避免引擎停在等待授权上。
    for (const requestId of [...this.pendingPermissions.keys()]) this.answerPermission(requestId);
    // ask 逐问卡：直接收卡 + 整单 resolve(cancel)，**不走 answerPermission** ——
    // 那条路会 surfaceAskStep 出下一题，取消途中反而再挂起一轮。
    for (const [requestId] of [...this.askSteps]) this.emit({ type: 'permission.resolved', requestId });
    this.askSteps.clear();
    for (const [uiId, pending] of [...this.pendingElicitations]) {
      this.pendingElicitations.delete(uiId);
      pending.resolve({ action: 'cancel' });
    }
    await this.requireClient().cancel({ sessionId: this.sessionId });
  }

  async setModel(modelId: string): Promise<void> {
    const client = this.requireClient();
    try {
      await client.unstable_setSessionModel({ sessionId: this.sessionId, modelId });
    } catch (err) {
      // 降级路径本身正常（旧版无此实验方法），但要留账：新版引擎若砍掉
      // 此方法，这里是唯一能看到信号的地方。
      compatAudit.record('omp', 'rejected-method', 'unstable_setSessionModel', errorMessage(err));
      // 新版 pi 系 wire 字段名 configId；旧版 optionId — 两段式降级同 kimi。
      // **二段失败也必须留账**：只记第一段会让「模型轴从未生效」与「方法真被砍」
      // 在审计面上长得一模一样 —— 同族的思考轴就因为整条链路静默被埋了 5 个月
      // （见本文件「thinking 档」注释自陈）；模型轴此前留着同一个洞。
      try {
        await client.setSessionConfigOption({ sessionId: this.sessionId, configId: 'model', value: modelId } as never);
      } catch (err2) {
        compatAudit.record('omp', 'rejected-method', 'setSessionConfigOption(configId)', errorMessage(err2));
        await client
          .setSessionConfigOption({ sessionId: this.sessionId, optionId: 'model', value: modelId } as never)
          .catch((err3) => {
            compatAudit.record('omp', 'rejected-method', 'setSessionConfigOption(optionId)', errorMessage(err3));
            throw err3; // 两段全败：与改动前同样向上抛（调用方继续按失败处理）
          });
      }
    }
    // 引擎不保证回推 config_option_update（probe-omp-findings §3：运行时面
    // 可能根本没有 model 项）— 成功后乐观回发，否则选择器停留在旧值。
    this.currentModelId = modelId;
    this.emit({ type: 'models.update', current: modelId, available: this.modelValues });
  }

  async setMode(mode: PermissionMode): Promise<void> {
    const prev = this.mode;
    this.mode = mode;
    // 审批档变化只能换 spawn flag 生效（approval 不在 ACP 运行时面）——
    // 带新 flag 重启进程，resume 按原 sessionId 续接上下文；
    // 进程内 plan 状态由 start 尾部按 this.plan 重新施加。
    if (approvalBucket(prev) !== approvalBucket(mode) && this.sessionId) {
      await this.respawnForApproval();
      return;
    }
    // 同桶：运行时 mode 只承载 plan 轴，权限档记档即可，无需引擎侧动作。
    this.emit({ type: 'modes.update', current: this.mode, available: AVAILABLE_MODES, planMode: this.plan });
  }

  /** plan 独立开关（与 setMode 的审批轴正交）：ACP set_mode 只认 plan/default，
   *  运行时切换不触发 respawn（审批档是 spawn flag，plan 不参与审批桶）。 */
  async setPlanMode(active: boolean): Promise<void> {
    this.plan = active;
    if (this.sessionId) await this.applyMode(active ? 'plan' : 'default');
    this.emit({ type: 'modes.update', current: this.mode, available: AVAILABLE_MODES, planMode: active });
  }

  /** ACP set_mode 只认 plan/default，只承载 plan 轴；审批档靠 spawn flag（需重开生效），不在此下发。 */
  private async applyMode(modeId: 'plan' | 'default'): Promise<void> {
    await this.requireClient().setSessionMode({ sessionId: this.sessionId, modeId });
  }

  /** 审批档切换：--approval-mode/--auto-approve 是进程级 flag，只能换参数
   *  重启进程；会话上下文走 omp 原生 session/resume 按原 id 续接，无需历史重放。 */
  private async respawnForApproval(): Promise<void> {
    // 回合进行中先中断 —— 重启进程回合必丢，主动 cancel 给个干净收尾。
    if (this.promptActive) await this.cancel().catch(() => undefined);
    // 挂起的审批卡/elicitation 随旧进程一起作废。
    for (const [id, pending] of this.pendingPermissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.pendingPermissions.delete(id);
    }
    for (const [id, pending] of this.pendingElicitations) {
      pending.resolve({ action: 'cancel' });
      this.pendingElicitations.delete(id);
    }
    this.askSteps.clear();
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    this.closeBackgroundTurn();
    // 旧进程陪葬 = 其后台子代理全部终止：开着的 fan-out 子卡先收 canceled，再换进程
    // （exit 监听凭 this.child !== child 守卫忽略，这里是唯一收卡点）。
    this.cancelOpenSubagentCards();
    const old = this.child;
    // 先摘引用再杀：旧进程的 exit/error 监听凭 this.child !== child 守卫忽略。
    this.child = undefined;
    this.client = undefined;
    if (old) killEngineTree(old);
    log.info('engine.omp', 'respawning for approval mode change', { mode: this.mode, pid: old?.pid ?? 0 });
    this.resumeSessionId = this.sessionId;
    try {
      await this.start();
    } catch (err) {
      log.error('engine.omp', 'approval-mode respawn failed', { mode: this.mode }, err);
      this.emit({
        type: 'error',
        source: 'client',
        message: `${L('切换权限模式失败（引擎重启未完成）', 'Failed to switch permission mode (engine restart incomplete)')}: ${errorMessage(err)}`,
      });
      this.emit({ type: 'session.status', status: 'error', detail: 'respawn-failed' });
      throw err;
    }
    // 回发档位落定：loadSession 期间 config_option_update 的 mode 回声已经
    // uiMode 过滤，这里再锚定一次，确保 UI/元数据停在用户选择的档位。
    this.emit({ type: 'modes.update', current: this.mode, available: AVAILABLE_MODES, planMode: this.plan });
  }

  /** ACP mode 回声 → plan 轴布尔。omp 的 ACP 面只有 default/plan，回声唯一
   *  能携带的就是 plan 轴状态（'plan' → true / 'default' → false）。
   *  权限轴恒以适配器记档 this.mode 为准：auto/yolo 由 spawn flag 承载，
   *  回声不含审批档信息 —— resume 时引擎侧档位未持久化会回声 default，
   *  顺从就把 meta.permissionMode 弹回 default 并持久化（2026-08-03 omp
   *  选手 meta 实测被持久化为 default，与 kimi KAP 丢档同族）。 */
  private uiMode(engineMode: string): boolean {
    return engineMode === 'plan';
  }

  /** effort → ACP thinking config option（session/set_config_option，会话级
   *  运行时热切：立即作用于下一回合，无需 respawn；档位超出当前模型值域时
   *  引擎按模型 ceiling 静默 clamp，不报错）。
   *
   *  wire 字段名必须是 configId —— omp 的 ACP 面自引入（v13.14.2）起就一直读
   *  `params.configId`，从不认 optionId（oh-my-pi
   *  packages/coding-agent/src/modes/acp/acp-agent.ts 的 setSessionConfigOption
   *  分派 + packages/utils/src/acp/protocol.ts 的 SetSessionConfigOptionRequest）。
   *  旧实现写 optionId → 每次下发都被引擎拒绝，且被 prompt() 的静默 catch 吞掉，
   *  导致 omp 思考档自接入起从未真正生效（2026-09-16 修复）。optionId 仅作
   *  旧版二段兜底（与本文件 setModel / KimiAdapter 同款两段式），全失败才留账。 */
  private async applyThinking(effort?: string): Promise<void> {
    if (!effort) return; // 未指定 = 跟随会话当前档，不下发
    const client = this.requireClient();
    const setThinking = (idField: 'configId' | 'optionId'): Promise<unknown> =>
      client.setSessionConfigOption({ sessionId: this.sessionId, [idField]: 'thinking', value: effort } as never);
    try {
      await setThinking('configId');
    } catch {
      try {
        await setThinking('optionId');
      } catch (err) {
        compatAudit.record('omp', 'rejected-method', 'setSessionConfigOption(thinking)', errorMessage(err));
      }
    }
  }

  /** Native sidechat fork — omp advertises sessionCapabilities.fork
   *  (probe-omp-findings §2); session/fork returns a fresh sessionId. */
  async fork(): Promise<{ engineSessionId: string } | null> {
    const client = this.requireClient();
    try {
      const res = await withTimeout(
        client.unstable_forkSession({ sessionId: this.sessionId, cwd: this.opts.cwd, mcpServers: this.opts.mcpServers ?? [] } as never),
        INIT_TIMEOUT_MS,
        'ACP session/fork',
      );
      const forkedId = String((res as { sessionId?: unknown }).sessionId ?? '');
      return forkedId ? { engineSessionId: forkedId } : null;
    } catch (err) {
      // omp 实报 fork 能力（probe ⑧）— 被拒即协议漂移信号，入账。
      compatAudit.record('omp', 'rejected-method', 'unstable_forkSession', errorMessage(err));
      return null;
    }
  }

  /** Context compaction rides the native /compact-style flow as a turn. */
  async compact(): Promise<void> {
    this.compactTurnActive = true;
    try {
      await this.prompt('/compact');
    } finally {
      this.compactTurnActive = false;
    }
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // 用户应答 = 离开等待态：恢复看门狗计时。
    this.turnWatchdog.resume();
    const selected = Array.isArray(optionId) ? optionId[0] : optionId;

    // ask 工具逐问出卡（`<uiId>#<idx>`）优先：回填后可能重出下一题（保持暂停）。
    const askStep = this.askSteps.get(requestId);
    if (askStep) {
      this.answerAskStep(askStep.uiId, askStep.idx, requestId, optionId, note);
      return;
    }

    // ACP elicitation（omp plan 审批等）优先于普通 request_permission。
    const elicitation = this.pendingElicitations.get(requestId);
    if (elicitation) {
      if (elicitation.kind === 'ask') return; // 整单入口不直接应答（走 askSteps）
      this.pendingElicitations.delete(requestId);
      const value = toElicitationValue(elicitation.valueKind, selected);
      elicitation.resolve(value === undefined ? { action: 'cancel' } : { action: 'accept', content: { value } });
      this.emit({ type: 'permission.resolved', requestId, optionId: selected, note: note?.trim() });
      if (this.promptActive) this.emit({ type: 'session.status', status: 'running' });
      return;
    }

    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return;
    this.pendingPermissions.delete(requestId);
    pending.resolve(
      selected === undefined
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: selected } },
    );
    this.emit({ type: 'permission.resolved', requestId, optionId: selected, note: note?.trim() });
    if (this.promptActive) this.emit({ type: 'session.status', status: 'running' });
  }

  // ------------------------------------------------------- ACP callbacks

  /** ACP initialize 能力声明。elicitation.form 缺失时 omp 的 xd://propose
   *  在 ACP 面没有审批 UI 可用，会直接自批并退出 plan —— 必须显式声明。 */
  private buildClientCapabilities(): {
    fs: { readTextFile: false; writeTextFile: false };
    elicitation: { form: Record<string, never> };
  } {
    return {
      fs: { readTextFile: false, writeTextFile: false },
      elicitation: { form: {} },
    };
  }

  private buildClient(): Client {
    return {
      sessionUpdate: async (n: SessionNotification) => this.onSessionUpdate(n),
      requestPermission: async (p: RequestPermissionRequest) => this.onRequestPermission(p),
      unstable_createElicitation: async (p: CreateElicitationRequest) => this.onElicitation(p),
      readTextFile: async () => {
        throw new Error('fs.readTextFile capability not enabled');
      },
      writeTextFile: async () => {
        throw new Error('fs.writeTextFile capability not enabled');
      },
    } as unknown as Client;
  }

  private onSessionUpdate(n: SessionNotification): void {
    this.turnWatchdog.feed();
    // Drop the session/load history-replay window (legacy fallback path).
    if (this.suppressReplay) return;
    const u = n.update as Record<string, unknown> & { sessionUpdate: string };
    // 内容/工具类事件在无活跃 prompt 时到达 = 引擎自发回合（异步 task 结果注入）。
    const contentish = ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update'];
    if (!this.promptActive && contentish.includes(u.sessionUpdate)) {
      this.ensureBackgroundTurn();
    }
    const turnId = this.promptActive ? this.turnId : this.backgroundTurnId || this.turnId;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = contentText(u);
        if (!text) return;
        // 引擎自发注入的后台产物：omp 把子代理结果（含 <task-result id=…> 信封）
        // 作为注入文本回流到会话（本分支承担该通道）—— 顺带回填到对应子卡。
        this.backfillSubagentResults(turnId, text);
        this.turnOutputChars += text.length;
        if (this.turnTextBuffer.length < TURN_TEXT_BUFFER_CAP) {
          this.turnTextBuffer = (this.turnTextBuffer + text).slice(0, TURN_TEXT_BUFFER_CAP);
        }
        this.turnTextTail = (this.turnTextTail + text).slice(-TURN_TEXT_TAIL_CAP);
        this.turnTextSinceTool = (this.turnTextSinceTool + text).slice(-TEXT_SINCE_TOOL_CAP);
        if (this.compactPromptActive) {
          // /compact 回合延迟到收尾统一格式化发射，防生硬原文流出
          return;
        }
        if (this.promptActive) {
          for (const part of this.splitter.push(text)) {
            this.emit({ type: part.kind === 'thinking' ? 'thinking.delta' : 'text.delta', turnId, text: part.text });
          }
        } else {
          this.emit({ type: 'text.delta', turnId, text });
        }
        return;
      }
      case 'agent_thought_chunk': {
        const text = contentText(u);
        if (text) this.emit({ type: 'thinking.delta', turnId, text });
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = String(u.toolCallId ?? '');
        const updText = toolUpdateText(u);
        // 子代理产物回填：**任意**卡的输出都可能裹着 <task-result id=…> 信封 ——
        // 后台 spawn 的产物正是这样回到时间线的（快照卡 / read 卡），而**不是**
        // 回到 spawn 卡（见 backfillSubagentResults 的成因注释）。
        this.backfillSubagentResults(turnId, updText);
        // 后台化回执标记台账（必须先于派发嗅探：真后台化的派发回执与标记同帧
        // 到达，收账路径④ 的带内送达守卫据此放行真后台作业）。
        if (toolCallId && updText.includes(BG_RECEIPT_MARK)) this.toolBgReceiptMarked.add(toolCallId);
        // 后台作业派发嗅探（rawOutput.details.async 可见引擎侧后台化决策）。
        this.sniffBackgroundDispatch(u, turnId);
        // 子代理用量台账（见 `./subagentUsage`）：须看**全部** task 帧 —— 判定
        // 「本次派发含同步子集（引擎已折）」的 `results[]` 只出现在终帧上。
        this.observeSubagentUsageFrame(u);
        // 回合内收账嗅探（同回合 hub 轮询消费结果后 omp 抑制注入，接续回合不来）。
        this.sniffBackgroundSettle(u);
        // 伪工具转录判据只看「最后一次真实 toolCall 之后」的正文：新调用一到即清空。
        // 必须按 id 判新（tool_call_update 同 id 也会走这里，清空会把真实调用之后的
        // 文本误当成「调用之前」而漏判）。
        if (toolCallId && !this.turnToolCallIds.has(toolCallId)) {
          this.turnTextSinceTool = '';
          this.turnToolCallIds.add(toolCallId);
        }
        let toolName = extractToolName(u);
        const content = mapToolContent(u, toolCallId ? this.echoCommands.get(toolCallId) : undefined);
        // task 子代理在 omp 下强制 yolo（headless 不受主会话审批约束）——
        // 显式标注给 UI，TaskCard 据此显「免审批」，不再对全部引擎误显。
        // omp ACP 的 tool_call 不带可靠工具名：task 按 rawInput 形态识别
        // （单发 {agent,task} / 批量并行 {tasks:[…]}）；rawInput.name 是子代理
        // 实例名而非工具名 —— 旧逻辑误读它，isTask 对真实 task 调用几乎永不成立
        // （盲写死代码，17.1.8 源码/exe 核实修正）。
        const rawIn = u.rawInput as Record<string, unknown> | undefined;
          // 捕获 `local://<slug>-plan.md` 计划正文与真实路径：ACP elicitation
          // 的 plan 审批消息只带前 12 行摘要，全文需从这里取。
          this.capturePlanArtifact(u, content);
        const isTask =
          (toolName ?? '').toLowerCase() === 'task' ||
          (!!rawIn && (typeof rawIn.agent === 'string' || typeof rawIn.task === 'string' || Array.isArray(rawIn.tasks)));
        if (isTask) toolName = 'task'; // 渲染层 isTaskTool 锚点（TaskCard 分派）
        // 批量并行 task 拆卡：omp 把一次 fan-out 发成单个 tool_call（ACP 面无
        // 逐 agent 事件），此处按 tasks 数组拆成 N 张独立子卡，后续 update 由
        // fanoutUpdate 按回执文本驱动各子卡独立终态（用户实测单卡合并问题）。
        if (u.sessionUpdate === 'tool_call' && Array.isArray(rawIn?.tasks) && (rawIn.tasks as unknown[]).length > 0) {
          this.emitTaskFanoutCards(turnId, toolCallId, rawIn.tasks as unknown[]);
          return;
        }
        const fanout = this.taskFanouts.get(toolCallId);
        if (fanout) {
          this.fanoutUpdate(turnId, fanout, content, mapStatus(String(u.status ?? 'in_progress')) as ToolCallStatus, taskModelEntries(u));
          return;
        }
        // 引擎给的 title 直接就是命令行（Windows 上包着 `"…\pwsh.exe" -Command …`，
        // 部分还带引擎自加的 `cd <cwd>;` 前缀）——卡面标题的展示清洗交给共享件
        // buildToolCard（缺省策略 'always' + cwd），否则标题被同一段前缀吃满截断
        // 宽度、行与行无法分辨（@shared/shellCommand）。此处只另算一份清洗值供
        // 「标题无信息」判定用（判定要看清洗后的结果，见下方实例名回退）。
        const rawTitle = u.title == null ? undefined : String(u.title);
        const displayTitle = rawTitle === undefined ? undefined : shellCommandTitle(rawTitle, { cwd: this.opts.cwd });
        let title = rawTitle;
        if (isTask && typeof rawIn?.name === 'string' && rawIn.name && (!displayTitle || displayTitle === 'task')) {
          title = rawIn.name; // 单发：实例名且标题无信息时用实例名
        }
        // 单发 task 卡的 agentId → 卡台账（产物回填用）。已过 fan-out 早返回，
        // updText 必属本卡；只认**已发过卡的**子代理卡 id —— fan-out 父帧不发卡，
        // 在它上面学习会把 agentId 挂到一张不存在的卡上（回填时凭空造幻影卡）。
        if (toolCallId && isTask) this.subagentCardIds.add(toolCallId);
        if (toolCallId && this.subagentCardIds.has(toolCallId)) this.learnCardAgent(toolCallId, updText);
        let status: ToolCallStatus | undefined =
          u.status == null ? undefined : (mapStatus(String(u.status)) as ToolCallStatus);
        // omp ACP 面无子代理生命周期终态（probe-omp-findings §7）：子代理
        // 完成的结果经 <task-result> 收卡回执返回，但该 update 不一定携带
        // completed 状态 —— 收到收卡回执即补终态，TaskCard 提前收敛为
        // Done，不必等整个主回合结束才由 turn.ended 兜底。
        if (isTask && status !== 'failed' && status !== 'canceled' && (content?.text ?? '').includes('<task-result')) {
          status = 'completed';
        }
        // 终态防回退：mapper 对一切 update 硬编码 in_progress，后台作业完成
        // 回执会把已 completed 的卡打回 Delegating（实测挂死）—— 已登记终态的
        // 工具，迟到 update 只更新内容，status 保持终态。守卫与登记都由共享件
        // buildToolCard（`{ settled: this.settledTools }`）施加，此处不再手写。
        // 带内收账（收账路径④）：宿主卡终态且从无后台化回执标记 = 名下后台
        // 作业的结果已随原调用前台返回 —— 终态 details 被 onProgress 丢弃、
        // 模型不再轮询 hub、注入被抑制，其余收账路径全部失效，此处立即结清。
        if (
          toolCallId &&
          (status === 'completed' || status === 'failed' || status === 'canceled') &&
          !this.toolBgReceiptMarked.has(toolCallId)
        ) {
          this.settleInBandBackground(toolCallId);
        }
        // task 卡附引擎实测模型徽标：omp ≥15.5 起 task 工具回执 details
        // （TaskToolDetails.progress/results[].resolvedModel，<provider>/<id>[:level]）
        // 经 tool_call_update.rawOutput 透传 —— 比 CyberSlots 侧配置映射更准确。
        let outContent = isTask ? taskContent(content) : content;
        // 命令回显台账登记（首帧=唯一带 title/kind 的帧）：末帧据此剥回显，见字段注释。
        if (toolCallId && !isTask && String(u.kind ?? '') === 'execute' && u.title != null) {
          this.echoCommands.set(toolCallId, String(u.title));
        }
        if (isTask) {
          // 单发 task 的真实任务书 = rawInput.task（ACP 仅 tool_call 首帧带
          // rawInput，后续 update 常缺 —— 缺则不产字段，渲染层 content 浅合并
          // 保活首帧值）。fanout 不走这里（上方已按槽位拆卡）。
          const captured = captureTaskPrompt(rawIn?.task);
          if (captured) outContent = { ...(outContent ?? {}), ...captured };
          // 类别徽标数据源：rawInput.agent = 角色/槽位名（scout/task/…），后续
          // update 常缺 rawInput，靠渲染层浅合并保活首帧值。
          const agentType = typeof rawIn?.agent === 'string' ? rawIn.agent.trim() : '';
          if (agentType) outContent = { ...(outContent ?? {}), subagent: { ...(outContent?.subagent ?? {}), agentType } };
          const m = taskModelEntries(u)[0]?.model;
          if (m) outContent = { ...(outContent ?? {}), subagent: { ...(outContent?.subagent ?? {}), model: m } };
        }
        // 内容先经共享件构造（只建有值的键，不再出现显式 undefined），再按回填
        // 台账删键 —— 已回填过产物正文的卡：后续引擎帧（迟到的作业回执 / 进度行）
        // 不得顶掉它，回填按长度去重，被短文本顶掉后同类信封再也写不回来。判据是
        // 回填台账而非 isTask：后续帧常无 rawInput，形态判定此时已失效。
        const built: ToolCardContentInput = {
          ...(outContent ?? {}),
          // 命令卡：原始命令行（= 引擎 title）留给展开区，卡面 title 已清洗成展示标签。
          command:
            !isTask && String(u.kind ?? '') === 'execute' && u.title != null ? String(u.title) : undefined,
        };
        const cardContent = buildToolContent(built);
        const card = buildToolCard(
          {
            turnId,
            toolCallId,
            title,
            toolKind: u.kind == null ? undefined : String(u.kind),
            toolName,
            status,
            content:
              toolCallId && this.subagentResultLen.has(toolCallId) ? withoutProductText(cardContent) : cardContent,
            locations: mapLocations(u.locations),
          },
          { cwd: this.opts.cwd, settled: this.settledTools },
        );
        if (card) this.emit(card);
        return;
      }
      // omp 实际只发 'plan'（全量快照；acp-event-mapper 无 plan_update/
      // plan_removed 发送点 —— 清空以 entries:[] 表达）。'plan_update' 分支
      // 留作 ACP 协议容忍，非 omp 行为。
      case 'plan':
      case 'plan_update': {
        const entries = mapPlanEntries(u.entries);
        if (entries) this.emit({ type: 'plan.update', turnId, entries });
        return;
      }
      case 'available_commands_update': {
        const cmds = Array.isArray(u.availableCommands) ? u.availableCommands : [];
        this.emit({
          type: 'commands.update',
          commands: cmds
            .map((c: Record<string, unknown>) => ({
              name: String(c.name ?? ''),
              description: c.description == null ? undefined : String(c.description),
              hint:
                (c.input as { hint?: unknown } | undefined)?.hint == null
                  ? undefined
                  : String((c.input as { hint?: unknown }).hint),
            }))
            .filter((c) => c.name && !COMMAND_BLACKLIST.has(c.name)),
        });
        return;
      }
      case 'config_option_update': {
        this.applyConfigOptions(u.configOptions);
        return;
      }
      case 'current_mode_update': {
        const raw = String(u.currentModeId ?? '');
        if (!raw) return;
        this.plan = this.uiMode(raw);
        this.emit({ type: 'modes.update', current: this.mode, available: AVAILABLE_MODES, planMode: this.plan });
        return;
      }
      case 'usage_update': {
        const cost = u.cost as { amount?: number } | null | undefined;
        this.lastUsage = { used: Number(u.used ?? 0), size: Number(u.size ?? 0) };
        this.emit({
          type: 'usage.update',
          used: Number(u.used ?? 0),
          size: Number(u.size ?? 0),
          costUsd: typeof cost?.amount === 'number' ? cost.amount : undefined,
        });
        return;
      }
      default:
        // user_message_chunk 等已知无 UI 影响的 kind 静默；plan_removed 在 omp
        // 源码中无发送点（容忍 ACP 协议词汇才列入）；真正未知的进审计。
        if (!['user_message_chunk', 'session_info_update', 'plan_removed'].includes(u.sessionUpdate)) {
          compatAudit.record('omp', 'unknown-event', `sessionUpdate:${u.sessionUpdate}`, u);
        }
        return;
    }
  }

  /** 开启（或续期）一个后台自发回合：首个事件补 turn.started，静默 1.5s 后补 background 收尾。
   *  注意（omp 18.1.18 源码实证）：服务端对引擎自发回合不转发任何 session/update
   *  （事件映射要求存在开放 promptTurn），本路径当前是「引擎将来恢复转发」的防御性
   *  通道，不再当作后台完成的主信号 —— 兜底以生命周期上界为准（bgJobs 注释⑤）。 */
  private ensureBackgroundTurn(): void {
    if (!this.backgroundTurnId) {
      this.backgroundTurnId = ++this.turnId;
      // **开账**（对齐 kimi `KimiKapAdapter.ts` 的自发回合 reset / opencode
      // `openSpontaneousTurn`）：不 reset 则 `turnUsage.acc` 仍装着**上一个已结算
      // 回合**的账 —— `finish()` 只 `takeHeld()` 清挂起池、**从不清 `acc`**
      // （见 `../turnUsage`），而本路径没有任何别的 reset 点（`prompt()` 的 reset
      // 在回合开头、只覆盖真实 prompt 回合）。
      //
      // 后果（2026-09-26 用户实报，实测 66 行 / 22.2 亿 token）：后台回合静默 1.5s
      // 后由 `closeBackgroundTurn` 发 `turn.ended(background)`（**不带 usage**）→
      // `SessionManager.trackUsageCheckpoint` 走 `snapshotInFlightUsage()` 兜底 →
      // 拿到上一回合的陈旧账 → 按 `turn:<新 turnId>` merge 落盘。turnId 每次递增
      // 故键永不复用 → 每来一次后台回合就多一行同一份账的副本。
      //
      // 开账后快照只含本回合窗口内**真实新采到**的量：omp 后台回合无 prompt 响应
      // （无 `res.usage`）、`usage_update` 只带上下文水位不带 token，故唯一来源是
      // `snapshotInFlightUsage` 里 `absorbSubagentUsage` 采到的异步子代理增量。
      // 无增量 → 快照 null → `trackUsageCheckpoint` 的「row 为 null 不写不删」自然
      // 不落行 —— 这正是期望：后台接续回合**没有属于自己的 token**（其消耗已含在
      // 触发它的那个真实回合行里），此前记的是别人账。与契约 213「只向少计方向
      // 容错」同向：本修复消除的是**多计**源。
      this.turnUsage.reset();
      this.turnSubagentDurationMs = 0;
      this.emit({ type: 'turn.started', turnId: this.backgroundTurnId });
      // 接续到达收账：结果注入的自发回合是 omp 侧主要的后台完成信号，开新
      // 回合即清零 bgAlive。刻意排在 turn.started 之后：drain「无活跃回合」
      // 判定不命中，被延迟的完成语义留到本回合收尾统一实现（时序理由同
      // kimi ACP 收账）。
      // （`settleBackgroundSniff` 只清 `bgJobs/bgAliveAnon`，不碰 `turnUsage`，
      //   故与上面的开账无相互影响。）
      this.settleBackgroundSniff('bg-turn');
    }
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    this.backgroundTimer = setTimeout(() => this.closeBackgroundTurn(), BACKGROUND_QUIET_MS);
  }

  private closeBackgroundTurn(): void {
    if (!this.backgroundTurnId) return;
    const turnId = this.backgroundTurnId;
    this.backgroundTurnId = 0;
    this.backgroundTimer = undefined;
    // stopReason='background'：赛马 onTurnEnded 过滤、通知抑制均据此对齐 codex。
    // backgroundKind='task'：一次性自发工作、没有「下一轮」→ 渲染层补发排队消息。
    //（若紧接的 prompt() 已在开新回合，补发的消息会因 busy 重入队，无副作用。）
    this.emit({
      type: 'turn.ended',
      turnId,
      stopReason: 'background',
      backgroundKind: 'task',
      // 自发回合是用户可见的阶段回答；补统计行才产 turn_end 边界。
      showStats: true,
      backgroundPending: this.bgAlive > 0,
    });
  }

  /** 后台派发嗅探（omp 17.1.8 exe 内嵌源码实证）：工具结果
   *  details.async={state,jobId,type:'bash'|'task'|'eval'} 是引擎侧后台化（bash
   *  autoBackground / task 异步 spawn）的派发回执，ACP mapper 把整个结果放进
   *  tool_call_update.rawOutput（SDK zod schema 声明 rawOutput 透传）——
   *  state:'running' 即后台作业在跑，记一次启动并广播计数快照。进度回执重复
   *  携带同一 details，按 jobId 幂等去重；批量 task 一次派发 N 个作业只计 1
   * （聚合回执 jobId=primaryJobId，降级账本从简，与 kimi 嗅探同粒度）。
   *  反方向（完成）的收账见 bgJobs 注释与 sniffBackgroundSettle。
   *  附带职责：单发 task 的派发回执给该卡打 receipt 标记（见体内注释）。 */
  private sniffBackgroundDispatch(u: Record<string, unknown> & { sessionUpdate: string }, turnId: number): void {
    const rawOut = u.rawOutput as
      | { details?: { async?: { state?: unknown; jobId?: unknown; type?: unknown }; timeoutSeconds?: unknown } }
      | undefined;
    if (rawOut?.details?.async?.state !== 'running') return;
    const jobId = rawOut.details?.async?.jobId;
    const toolCallId = String(u.toolCallId ?? '');
    const type = String(rawOut.details?.async?.type ?? '');
    // 生命周期上界（收账路径⑤）：引擎声明的工具超时即作业硬上界（bash 到点被杀，
    // 实证 'Command timed out after N seconds'），未声明的 task/eval 取绝对上限。
    const timeoutSec = Number(rawOut?.details?.timeoutSeconds);
    const lifetimeMs =
      Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.min(timeoutSec * 1_000, BG_LIFETIME_MAX_MS) : BG_LIFETIME_FALLBACK_MS;
    const expiresAt = Date.now() + lifetimeMs + BG_LIFETIME_GRACE_MS;
    // 带内送达守卫（收账路径④）：宿主卡已终态（或本事件自带终态）且从无后台化
    // 回执标记 = 作业结果已随原调用前台返回，running 回执只是迟到残帧 —— 登记
    // 即留下所有收账路径都收不掉的假账（2026-09-13 实证挂 1 整夜致队列死锁）。
    // task 型不走此路：「派发即完成」回执卡是其固有形态，收账由注入/聚合回执负责。
    // 守卫只向「少计」方向容错：omp 修复回执语义后此分支自然不再触发。
    if (
      type !== 'task' &&
      toolCallId &&
      !this.toolBgReceiptMarked.has(toolCallId) &&
      (this.settledTools.has(toolCallId) ||
        ['completed', 'failed', 'canceled'].includes(mapStatus(String(u.status ?? ''))))
    ) {
      log.info('engine.omp', 'background dispatch skipped — result already delivered in-band', {
        jobId: typeof jobId === 'string' ? jobId : undefined,
        toolCallId,
      });
      return;
    }
    if (typeof jobId === 'string' && jobId) {
      if (this.bgJobs.has(jobId)) return;
      // 引擎声明了工具超时的作业是硬上界（到点被引擎杀），不得被活动续命；
      // 只有「未声明超时、取绝对上限兜底」的作业才能按真实写入顺延（见 extendBgLifetime）。
      this.bgJobs.set(jobId, { type, toolCallId, expiresAt, extendable: !(Number.isFinite(timeoutSec) && timeoutSec > 0) });
    } else {
      if (this.bgSniffedToolCalls.has(toolCallId)) return;
      this.bgSniffedToolCalls.add(toolCallId);
      this.bgAliveAnon += 1;
      this.bgAnonExpiresAt = this.bgAnonExpiresAt === undefined ? expiresAt : Math.min(this.bgAnonExpiresAt, expiresAt);
    }
    this.armBgLifetime();
    // 异步派发回执（单发 task 与 bash job）：卡上 text 是后台派发回执而非执行
    // 结果，且两者协议面都**无终态事件**（「派发即完成」即终态）—— 只打 receipt
    // 标记让 UI 以「派发回执」正名，不动 text，刻意不打 background（无终态事件
    // 驱动会让卡永远转圈；fan-out 子卡的跨回合存续才是 background）。
    // 位置在上方幂等去重之后 = 每卡只打一次。
    // fan-out 判定：父调用已登记 taskFanouts 台账（拆成 ::i 子卡，各带
    // background）→ 父/子卡均不打 receipt；rawInput.tasks 形态守卫兜「回执与
    // 首发 tool_call 同帧、台账尚未登记」的时序（否则会给本不发卡的父 id 造出
    // 幻影卡）。
    const asyncKind = String(rawOut.details?.async?.type ?? '');
    if (asyncKind === 'task' || asyncKind === 'bash') {
      const rawIn = u.rawInput as Record<string, unknown> | undefined;
      const isFanout =
        asyncKind === 'task' &&
        (this.taskFanouts.has(toolCallId) || (Array.isArray(rawIn?.tasks) && (rawIn.tasks as unknown[]).length > 0));
      if (toolCallId && !isFanout) {
        const receipt = buildToolCard(
          { turnId, toolCallId, content: buildToolContent({ receipt: true }) },
          { cwd: this.opts.cwd },
        );
        if (receipt) this.emit(receipt);
      }
    }
    const title = u.title == null ? undefined : String(u.title);
    this.emit({ type: 'background.status', change: 'started', alive: this.bgAlive, pending: 0, title });
    log.info('engine.omp', 'background job dispatch sniffed from tool result details', { alive: this.bgAlive, jobId: typeof jobId === 'string' ? jobId : undefined });
  }

  /** 回合内收账嗅探（omp 源码实证）：模型在同回合内经 hub wait/jobs/cancel
   *  轮询消费后台作业结果时，omp buildJobResult 对已终态作业
   *  acknowledgeDeliveries 抑制后续注入 —— 接续回合永远不来，bg-turn /
   *  turn-start 两个收账点都等不到，必须靠回执自带终态收账（否则 bgAlive
   *  永久挂 1，输入框常显「后台任务运行中」、完成通知永久延迟）。
   *  两条带内终态信号：
   *  ① 工具回执 details.async.state 进入 completed/failed —— task fan-out
   *    聚合回执经 onUpdate 转发 details（omp task/index.ts，全 spawn 收齐
   *    才翻终态）；bash/eval 的完成回执 details 被 onProgress 丢弃
   *   （omp bash.ts onProgress 只转 text），走 ②；
   *  ② hub wait/jobs/cancel 结果快照 details.jobs[] / details.cancelled[] —
   *    JobSnapshot.id 即派发回执的 jobId，status 非 running 即终态。task 型
   *    作业不走此路：fan-out 聚合只计 1，主 spawn 先收不代表整批收齐，批
   *    终态统一由 ① 的聚合回执翻转。
   *  快照刻意用 timeout 而非 terminated：收账多在活跃回合内（结果已被模型
   *  消费），渲染层 terminated 的「结果将自动接续」公告文案会对不上
   * （同 settleBackgroundSniff 的考量）。 */
  private sniffBackgroundSettle(u: Record<string, unknown> & { sessionUpdate: string }): void {
    if (this.bgAlive === 0) return;
    const details = (u.rawOutput as { details?: Record<string, unknown> } | undefined)?.details;
    if (!details) return;
    let settled = 0;
    const asyncD = details.async as { state?: unknown; jobId?: unknown } | undefined;
    if (asyncD && asyncD.state !== 'running' && typeof asyncD.jobId === 'string') {
      if (this.bgJobs.delete(asyncD.jobId)) settled += 1;
    }
    const jobs = details.jobs;
    if (Array.isArray(jobs)) {
      for (const j of jobs) {
        const id = (j as { id?: unknown } | null)?.id;
        const status = (j as { status?: unknown } | null)?.status;
        if (typeof id !== 'string' || typeof status !== 'string' || status === 'running') continue;
        if (this.bgJobs.get(id)?.type === 'task') continue; // task 批终态走聚合回执（①）
        if (this.bgJobs.delete(id)) settled += 1;
      }
    }
    const cancelled = details.cancelled;
    if (Array.isArray(cancelled)) {
      for (const c of cancelled) {
        const id = (c as { id?: unknown } | null)?.id;
        if (typeof id !== 'string') continue;
        if (this.bgJobs.get(id)?.type === 'task') continue;
        if (this.bgJobs.delete(id)) settled += 1;
      }
    }
    this.armBgLifetime();
    if (settled === 0) return;
    this.emit({ type: 'background.status', change: 'timeout', alive: this.bgAlive, pending: 0 });
    log.info('engine.omp', 'background job(s) settled in-turn', { settled, alive: this.bgAlive });
  }

  /** 生命周期上界兜底（见 bgJobs 注释⑤）：把定时器重挂到最早到期点。 */
  private armBgLifetime(): void {
    if (this.bgLifetimeTimer) clearTimeout(this.bgLifetimeTimer);
    this.bgLifetimeTimer = undefined;
    let earliest = this.bgAnonExpiresAt;
    for (const rec of this.bgJobs.values()) {
      if (earliest === undefined || rec.expiresAt < earliest) earliest = rec.expiresAt;
    }
    if (earliest === undefined) return;
    this.bgLifetimeTimer = setTimeout(() => this.sweepBgLifetime(), Math.max(250, earliest - Date.now()));
  }

  /** 到期收账：引擎声明的超时已到（或未声明超时的作业耗尽绝对上限）→ 结清并广播
   *  快照。刻意复用 'timeout' 语义（同 settleBackgroundSniff）：到点只说明「不再
   *  跟踪」，不代表渲染层要公告「结果将自动接续」（接续回合客户端本就看不到）。 */
  private sweepBgLifetime(): void {
    this.bgLifetimeTimer = undefined;
    const now = Date.now();
    let settled = 0;
    for (const [jobId, rec] of [...this.bgJobs]) {
      if (rec.expiresAt > now) continue;
      this.bgJobs.delete(jobId);
      settled += 1;
    }
    if (this.bgAnonExpiresAt !== undefined && this.bgAnonExpiresAt <= now) {
      settled += this.bgAliveAnon;
      this.bgAliveAnon = 0;
      this.bgAnonExpiresAt = undefined;
      this.bgSniffedToolCalls.clear();
    }
    if (settled > 0) {
      this.emit({ type: 'background.status', change: 'timeout', alive: this.bgAlive, pending: 0 });
      log.info('engine.omp', 'background job(s) settled by lifetime bound', { settled, alive: this.bgAlive });
    }
    this.armBgLifetime();
  }

  /** 子代理仍在写转写文件 = 它还活着：把**未声明超时**的 task 作业的生命周期上界顺延到
   *  「最后一次真实写入 + 绝对上限」。旧口径从**派发时刻**起算 15 分钟硬到点，实测子代理
   *  22:01 起跑、22:16:28 被判「已结算」而它此后仍在推进（2026-10-04）—— 账目先于事实
   *  收口，界面的「后台任务运行中」随之错误消失。只顺延不缩短；超过上限仍无写入照旧结算。 */
  private extendBgLifetime(activityAt: number): void {
    const until = activityAt + BG_LIFETIME_FALLBACK_MS + BG_LIFETIME_GRACE_MS;
    let moved = false;
    for (const rec of this.bgJobs.values()) {
      if (rec.type !== 'task' || !rec.extendable || until <= rec.expiresAt) continue;
      rec.expiresAt = until;
      moved = true;
    }
    if (moved) this.armBgLifetime();
  }

  /** 登记并驱动子代理采集器（幂等；fanoutUpdate 每次关联到 agentId 后调用）：为每个
   *  「已关联 agentId 且未收终态」的槽位挂一个采集器，并保证轮询定时器在跑。 */
  private armSubTails(): void {
    if (this.disposed) return;
    this.pollSubTails();
    if (this.subTailTimer || !this.hasOpenAgentSlot()) return;
    this.subTailTimer = setInterval(() => this.pollSubTails(), SUBAGENT_TAIL_POLL_MS);
    this.subTailTimer.unref?.();
  }

  private hasOpenAgentSlot(): boolean {
    for (const slots of this.taskFanouts.values()) {
      if (slots.some((s) => !s.settled && s.agent !== undefined)) return true;
    }
    return false;
  }

  private pollSubTails(): void {
    this.subTailRoot ??= ompSubagentRoot(this.opts.cwd, this.sessionId);
    for (const slots of this.taskFanouts.values()) {
      for (const slot of slots) {
        // agentId 来自回执文本：只收安全文件名（防 `..` / 分隔符把读取带出 artifacts 目录）。
        if (slot.settled || slot.agent === undefined || !/^[\w.-]+$/.test(slot.agent)) continue;
        let entry = this.subTails.get(slot.toolCallId);
        if (!entry) {
          if (!this.subTailRoot) continue; // 目录惰性落盘：下次再试，不缓存否定结果
          entry = { slot, tail: new OmpSubagentTail(join(this.subTailRoot, `${slot.agent}.jsonl`)) };
          this.subTails.set(slot.toolCallId, entry);
        }
        const frame = entry.tail.poll();
        if (frame) this.emitSubTailFrame(slot, frame);
      }
    }
    if (this.subTails.size === 0 && !this.hasOpenAgentSlot()) this.stopSubTails();
  }

  /** 采集帧 → 子卡 upsert（不带 status：不干扰终态防回退登记；进度行恒带——采集器暂无行源时
   *  沿用槽位上的旧行，绝不用空串冲掉）。 */
  private emitSubTailFrame(slot: TaskFanoutSlot, frame: SubagentTailFrame): void {
    if (frame.line) slot.line = frame.line;
    slot.stats = frame.stats;
    const card = buildToolCard(
      {
        turnId: slot.turnId,
        toolCallId: slot.toolCallId,
        title: slot.title,
        toolKind: 'task',
        toolName: 'task',
        content: buildToolContent({
          autoApproved: true,
          background: true,
          progress: {
            line: slot.line ?? '',
            ...(frame.transcript.length > 0 ? { transcript: frame.transcript } : {}),
            activity: frame.activity,
          },
          subagent: this.slotSubagent(slot),
        }),
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (card) this.emit(card);
    if (frame.grew) this.extendBgLifetime(frame.activity.at);
  }

  /** 槽位收终态 / 引擎死亡：补采最后一截并冲刷过程流尾条，再摘采集器。 */
  private finishSubTail(toolCallId: string): void {
    const entry = this.subTails.get(toolCallId);
    if (!entry) return;
    this.subTails.delete(toolCallId);
    const frame = entry.tail.finish();
    if (frame) this.emitSubTailFrame(entry.slot, frame);
  }

  /** 销毁：只停表清账，**不广播**（与 dispose 的「销毁不广播」口径一致）。 */
  private stopSubTails(): void {
    if (this.subTailTimer) clearInterval(this.subTailTimer);
    this.subTailTimer = undefined;
    this.subTails.clear();
  }

  /** 槽位的 `subagent` 整对象（模型徽标 + 采集统计）：该字段在折叠层是**整对象覆盖**，
   *  任何只带 `{ model }` 的帧都会顶掉 stats，故所有发 subagent 的出口走本函数。 */
  private slotSubagent(slot: TaskFanoutSlot): ToolCallContent['subagent'] | undefined {
    if (!slot.model && !slot.stats) return undefined;
    return { ...(slot.model ? { model: slot.model } : {}), ...(slot.stats ? { stats: slot.stats } : {}) };
  }

  /** 带内收账（收账路径④）：结清 toolCallId 名下登记的非 task 后台作业 ——
   *  宿主卡以「无后台化回执标记的完整结果」翻终态时调用（omp 自动后台化后
   *  结果仍随原工具调用前台返回的场景，其余收账路径全部失效，假账挂起曾
   *  致等待队列整夜死锁）。task 型不收：「派发即完成」回执卡同形态，其收账
   *  由结果注入（bg-turn / turn-start）与聚合回执负责。匿名兜底账无法反查
   *  归属（omp 回执恒带 jobId，匿名路径仅防协议漂移），不在此收。
   *  只向「少计」方向容错：误判最坏是真后台作业提前销账（退化无跟踪旧行为）。 */
  private settleInBandBackground(toolCallId: string): void {
    if (this.bgAlive === 0) return;
    let settled = 0;
    for (const [jobId, rec] of this.bgJobs) {
      if (rec.toolCallId !== toolCallId || rec.type === 'task') continue;
      this.bgJobs.delete(jobId);
      settled += 1;
    }
    this.armBgLifetime();
    if (!settled) return;
    this.emit({ type: 'background.status', change: 'timeout', alive: this.bgAlive, pending: 0 });
    log.info('engine.omp', 'background job(s) settled via in-band tool result', { settled, alive: this.bgAlive, toolCallId });
  }

  /** 批量 task 拆卡：为 tasks[i] 各发一张独立子卡（toolCallId 后缀 ::i），
   *  登记槽位台账供后续 update 回执匹配。子卡带 background 标志 —— 主回合
   *  turn.ended 兜底不提前收敛（后台子代理跨回合运行是常态）。 */
  private emitTaskFanoutCards(turnId: number, origToolCallId: string, tasks: unknown[]): void {
    const slots: TaskFanoutSlot[] = tasks.map((t, i) => {
      const task = typeof (t as Record<string, unknown>)?.task === 'string' ? String((t as Record<string, unknown>).task) : '';
      const title = task.trim().slice(0, 60) || `子代理 ${i + 1}`;
      return { toolCallId: `${origToolCallId}::${i}`, title, settled: false, turnId };
    });
    this.taskFanouts.set(origToolCallId, slots);
    log.info('engine.omp', 'task fanout split into subagent cards', { toolCallId: origToolCallId, count: slots.length });
    for (const s of slots) this.subagentCardIds.add(s.toolCallId);
    for (const [i, s] of slots.entries()) {
      // 逐槽位各自的真实任务书（tasks[i].task）—— 一张成员卡只带自己那一份，
      // 绝不把整批 tasks 文本或父卡内容复制到每个成员卡上。
      const captured = captureTaskPrompt((tasks[i] as Record<string, unknown> | undefined)?.task);
      const opened = buildToolCard(
        {
          turnId,
          toolCallId: s.toolCallId,
          title: s.title,
          toolKind: 'task',
          toolName: 'task',
          status: 'in_progress',
          content: buildToolContent({ autoApproved: true, background: true, ...(captured ?? {}) }),
        },
        { cwd: this.opts.cwd },
      );
      if (opened) this.emit(opened);
    }
  }

  /** 引擎死亡扫卡（child exit / 适配器内重启共用的唯一入口，对齐 claude 的
   *  `cancelOpenSubagentCards` 与 opencode 的 hostExit 扫卡）：omp 的子代理是引擎
   *  进程内的执行体，进程一死即全部陪葬。而带 `background: true` 的 fan-out 子卡
   *  跨回合存续（turn.ended 兜底显式豁免它们，见 @shared/messageFold）——它们的终态
   *  帧再也不会到达，不收就永远转圈；且此刻不收，唯一能给终态的就只剩「下一次消息库
   *  重载时的加载期收敛」，时机取决于水合/LRU 淘汰，视图与磁盘还会短暂分歧。
   *
   *  **会话销毁路径（dispose）刻意不调用**：与 claude/codex/opencode 的「销毁不广播」
   *  口径一致（dispose 的迟到事件不得回写已摘引用的会话）。那批残留由主进程消息库的
   *  加载期收敛收尾 —— SessionManager.close 会同步淘汰消息库，保证收敛一定发生。
   *
   *  只收**未结算**的槽位：已收过终态的子卡不得翻成「被中断」（回填的产物正文比
   *  canceled 信息更全，翻掉不可逆）。台账**刻意不删**（同 kimi「不删视图」口径）：
   *  进程刚死时管道里可能还有在途帧，父 id 的 update 必须继续路由进 fanoutUpdate
   *  才不会被当成新工具卡发出一张幻影父卡；而迟到的真产物（<task-result> 回填）还能
   *  按「终态→终态允许纠正」把 canceled 覆盖成 completed + 正文。 */
  private cancelOpenSubagentCards(): void {
    if (this.taskFanouts.size === 0) return;
    let canceled = 0;
    for (const slots of this.taskFanouts.values()) {
      for (const slot of slots) {
        if (slot.settled) continue;
        slot.settled = true;
        this.finishSubTail(slot.toolCallId);
        const card = buildToolCard(
          {
            turnId: this.turnId,
            toolCallId: slot.toolCallId,
            title: slot.title,
            toolKind: 'task',
            toolName: 'task',
            status: 'canceled',
            content: buildToolContent({
              autoApproved: true,
              background: false,
              receipt: false,
              text: L('子代理随引擎进程停止而中断', 'Subagent interrupted: the engine process stopped'),
            }),
          },
          { cwd: this.opts.cwd, settled: this.settledTools },
        );
        if (card) {
          this.emit(card);
          canceled += 1;
        }
      }
    }
    if (canceled > 0) log.info('engine.omp', 'open subagent cards canceled on engine death', { canceled });
  }

  /** 批量 task 后续 update 分派：ACP 面只对原 toolCallId 发整卡 update（status
   *  硬编码 in_progress），逐 agent 生命周期全靠回执文本 —— Spawned 列表关联
   *  agentId、"Background task X complete/failed." 与 <task-result agent=…>
   *  驱动各子卡独立终态（oh-my-pi task/index.ts 源码实证的回执形态）。 */
  private fanoutUpdate(
    turnId: number,
    slots: TaskFanoutSlot[],
    content: ToolCallContent | undefined,
    status: ToolCallStatus,
    models: OmpTaskModelEntry[],
  ): void {
    const text = content?.text ?? '';
    // ① Spawned 回执 → 依序关联未关联槽位的 agent。两种形态都必须认：
    //    多 agent 列表 "- `X` (job `Y`)" 逐行；**单 agent** "Spawned agent `X` (job `Y`)."
    //    （无 "- " 前缀 —— 只含一个任务的 tasks 数组走这条）。漏认单发形态 = 槽位无 agent
    //    关联 → ⑥ 把「completed + 无 agent」当同步 fan-out 收敛，派发回执被当结果直接
    //    结算（卡刚派发就成已完成「结果摘要」、父台账随之删除、后续帧漏成幻影父卡）。
    if (text.includes('(job `')) {
      const spawned = [...text.matchAll(/(?:- |Spawned agent )`([^`]+)` \(job `[^`]+`\)/g)].map((m) => m[1]!);
      let cursor = 0;
      for (const s of slots) {
        if (s.agent !== undefined) continue;
        while (cursor < spawned.length && slots.some((o) => o.agent === spawned[cursor])) cursor++;
        if (cursor >= spawned.length) break;
        s.agent = spawned[cursor++]!;
        this.subagentCards.set(s.agent, s.toolCallId);
      }
    }
    // ② 后台作业回执："Background task X complete./failed."（无反引号）。
    for (const m of text.matchAll(/Background task (\S+) (complete|failed)\./g)) {
      const slot = this.fanoutSlotForAgent(slots, m[1]!);
      if (slot && !slot.settled) {
        this.settleFanoutSlot(turnId, slot, m[2] === 'failed' ? 'failed' : 'completed', text);
      }
    }
    // ③ <task-result …> 收卡回执（同步 fan-out 的 end content / 后台注入文本）。
    //    信封身份键是 **id**（= 引擎侧 agentId，与 Spawned 列表、"Background task X"
    //    回执同一命名 —— omp prompts/tools/task-summary.md）；`agent` 只是**角色名**
    //    （scout/…），旧实现拿它当匹配键，同批同角色成员（实测三个 scout）的信封
    //    会全部撞到同一个槽位，第二个起被 slot.settled 静默吞掉、结果丢一半。
    for (const m of text.matchAll(TASK_RESULT_ENVELOPE_RE)) {
      const attrs = m[1] ?? '';
      const key = /\bid="([^"]*)"/.exec(attrs)?.[1] || /\bagent="([^"]*)"/.exec(attrs)?.[1] || '';
      const body = envelopeBody(m[2] ?? '');
      if (!key || !body) continue;
      const slot = slots.find((s) => s.agent === key) ?? this.fanoutSlotForAgent(slots, key);
      if (!slot || slot.settled) continue;
      slot.settled = true;
      this.applySubagentResult(turnId, slot.toolCallId, body, envelopeStatus(/\bstatus="([^"]*)"/.exec(attrs)?.[1]));
    }
    // ④ 运行进度："Running background task X..." → 对应子卡进度行。
    const run = /Running background task (\S+)\.\.\./.exec(text);
    if (run) {
      const slot = this.fanoutSlotForAgent(slots, run[1]!);
      // 采集器接管后进度行以转写文件为准：ACP 回执那句 `Running background task…` 不得再顶回来。
      if (slot && !slot.settled && !this.subTails.has(slot.toolCallId)) {
        slot.line = text.slice(0, 160);
        const running = buildToolCard(
          {
            turnId,
            toolCallId: slot.toolCallId,
            title: slot.title,
            toolKind: 'task',
            toolName: 'task',
            status: 'in_progress',
            content: buildToolContent({
              autoApproved: true,
              background: true,
              progress: { line: text.slice(0, 160) },
              subagent: this.slotSubagent(slot),
            }),
          },
          { cwd: this.opts.cwd },
        );
        if (running) this.emit(running);
      }
    }
    // ⑤ 引擎实测模型徽标（omp ≥15.5 details progress/results[].resolvedModel）：
    //    agentId（Spawned 回执已关联）→ tasks 下标两级匹配子卡；按槽位去重，
    //    已知或不变不重复 upsert。不带 status —— 不干扰终态防回退登记。
    for (const m of models) {
      const slot =
        (m.id ? slots.find((s) => s.agent === m.id) : undefined) ??
        (m.index != null && m.index >= 0 && m.index < slots.length ? slots[m.index] : undefined);
      if (!slot || slot.model === m.model) continue;
      slot.model = m.model;
      const badge = buildToolCard(
        {
          turnId,
          toolCallId: slot.toolCallId,
          title: slot.title,
          toolKind: 'task',
          toolName: 'task',
          content: buildToolContent({ autoApproved: true, background: true, subagent: this.slotSubagent(slot) }),
        },
        { cwd: this.opts.cwd },
      );
      if (badge) this.emit(badge);
    }
    // ⑥ 整卡终态：failed → 未收终态的子卡全标失败；completed（同步 fan-out
    // 结果已由 ③ settle）→ 无 agent 关联、无从跟踪的槽位收敛完成防挂死，
    // 有关联但未收回执的保持挂起（后台模式等各自回执）。
    if (status === 'failed' || status === 'canceled') {
      for (const s of slots) {
        if (!s.settled) this.settleFanoutSlot(turnId, s, status, text);
      }
    } else if (status === 'completed') {
      for (const s of slots) {
        if (!s.settled && s.agent === undefined) this.settleFanoutSlot(turnId, s, 'completed', text);
      }
    }
    this.armSubTails();
    if (slots.every((s) => s.settled)) this.taskFanouts.delete(slots[0]!.toolCallId.split('::')[0]!);
  }

  /** 按 agent 名定位槽位；未见过的 agent 回退占用首个未关联空槽并登记
   *  （同步 fan-out 的 Spawned 列表不发、agent 名首现于结果回执），同时进
   *  agentId → 卡台账（产物回填按 id 认卡）。 */
  private fanoutSlotForAgent(slots: TaskFanoutSlot[], agent: string): TaskFanoutSlot | undefined {
    const hit = slots.find((s) => s.agent === agent);
    if (hit) return hit;
    const free = slots.find((s) => s.agent === undefined && !s.settled);
    if (free) {
      free.agent = agent;
      this.subagentCards.set(agent, free.toolCallId);
    }
    return free;
  }

  /** 子代理槽位落终态：登记防回退并发独立子卡 upsert。text 是整卡 update 文本 ——
   *  后台 spawn 的终态帧只有一句作业回执（"Background task X complete."）、**不含
   *  产物正文**，照收就成了「结果摘要」，故打 receipt 正名（真产物事后由
   *  backfillSubagentResults 回填，回填会把 receipt 显式翻回 false）。 */
  private settleFanoutSlot(
    turnId: number,
    slot: TaskFanoutSlot,
    status: 'completed' | 'failed' | 'canceled',
    text: string,
  ): void {
    slot.settled = true;
    this.finishSubTail(slot.toolCallId);
    const settled = buildToolCard(
      {
        turnId,
        toolCallId: slot.toolCallId,
        title: slot.title,
        toolKind: 'task',
        toolName: 'task',
        status,
        content: buildToolContent({
          autoApproved: true,
          background: true,
          // 不计大小全文保留（用户 2026-09-23 明确要求）：子代理结果是下游 AI 的行动
          // 依据，截断即无据可依 —— 「数据层不截断」，显示层折叠不在此列。
          text,
          receipt: isJobReceipt(text) ? true : undefined,
          subagent: this.slotSubagent(slot),
        }),
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (settled) this.emit(settled);
  }

  /** 按子卡 id 反查 fan-out 槽位并置终态（产物回填命中时调用；槽位已结算或无
   *  对应槽位则无事发生）。扫描点拿不到 `slots`，反查是唯一能同步槽位状态的路。 */
  private markFanoutSlotSettled(cardId: string): void {
    for (const slots of this.taskFanouts.values()) {
      const slot = slots.find((s) => s.toolCallId === cardId);
      if (slot) {
        slot.settled = true;
        this.finishSubTail(cardId);
        return;
      }
    }
  }

  /** 单发 task 卡：从自身回执文本学习引擎侧 agentId → 卡（产物回填台账）。
   *  后台 spawn 的产物不走本卡，agentId 是唯一能把产物与卡对上的键。 */
  private learnCardAgent(toolCallId: string, text: string): void {
    for (const re of [/Background task (\S+) (?:complete|failed)\./g, /Spawned agent `([^`]+)` \(job `/g]) {
      for (const m of text.matchAll(re)) this.subagentCards.set(m[1]!, toolCallId);
    }
  }

  /** 采集**异步**子代理的新增用量并入本回合账（唯一来源 = 子代理转写文件，见
   *  `./subagentUsage` 的缺口实证）。按子代理自己的模型名进分账槽：
   *   · 有模型名 → 该模型独占一段（「按模型表」因此出现 `deepseek-v4.1-flash` 这类行）；
   *   · 无模型名（文件未自报）→ 只计总量、不建段，由统计侧的「残差归行模型」兜住，
   *     Σ段 ≡ 总量 不破。
   *  时长同批入账（契约 412）：harvest 返回的生成活跃时长增量与本批 token 同集合 ——
   *   · 进 `turnSubagentDurationMs`（本回合累计）：正常回合随 `usage.durationMs`
   *     带出（lossy 收尾时由台账行 `genMs` 承载），在途快照同理；
   *   · 主回合在途时另发 `usage.subagent-duration`：主进程 outputDuration tracker
   *     据以在 turn.ended 上透出 `subagentDurationMs`（正常回合的消息通道）。
   *  调用点只有出账前与在途快照两处 —— 增量语义（采集器按字节 offset 推进），
   *  多调不会重复计。 */
  private absorbSubagentUsage(): void {
    const { samples, durationMs } = this.subagentUsage.harvest();
    for (const s of samples) {
      this.turnUsage.add(s.breakdown, { calls: s.calls, model: s.model || undefined });
    }
    if (durationMs <= 0) return;
    this.turnSubagentDurationMs += durationMs;
    // 事件通道只对**主回合在途**有意义：tracker 的钟只活在回合窗口内，此外发射
    // 必被丢弃（后台/已收尾批次的时长由 `usage.durationMs` → 台账 `genMs` 承载）。
    if (this.promptActive && this.turnId > 0) {
      this.emit({ type: 'usage.subagent-duration', turnId: this.turnId, durationMs });
    }
  }

  /** 回合出账行附上本回合已采到的子代理生成时长（`UsageInfo.durationMs`）：
   *  正常回合它被消息通道忽略（时长走 turn_end.subagentDurationMs），error/background
   *  等 lossy 收尾由 SessionManager 台账路径落 `genMs` —— 时长与 token 同批同入口。 */
  private withTurnSubagentDuration(usage: UsageInfo | undefined): UsageInfo | undefined {
    if (!usage || this.turnSubagentDurationMs <= 0) return usage;
    return { ...usage, durationMs: this.turnSubagentDurationMs };
  }

  /** 把一帧 tool_call/update 交给子代理用量台账（task 帧才有 progress/results）。
   *
   *  **必须看全部帧**（不能只看 `sniffBackgroundDispatch` 那条路）：那条路在
   *  `async.state !== 'running'` 时早返回，而「本次派发含同步子集」的判据
   *  （`results[]` 非空）恰恰出现在**终帧**上 —— 漏看终帧就会把已被引擎折进
   *  父会话的同步子代理当成待采对象（双计，见 `./subagentUsage` 的 foldedCalls）。 */
  private observeSubagentUsageFrame(u: Record<string, unknown> & { sessionUpdate: string }): void {
    const details = (u.rawOutput as { details?: Record<string, unknown> } | undefined)?.details;
    if (!details || typeof details !== 'object') return;
    const asyncD = details.async as { state?: unknown; type?: unknown; jobId?: unknown } | undefined;
    // 只管 task 帧：判据与 `taskModelEntries`（同上，引擎侧 TaskToolDetails 形状）
    // 同源 —— `rawInput.tasks` 的批量形态也走这里（拆卡的 early return 在本函数之后）。
    const isTaskFrame = asyncD?.type === 'task' || Array.isArray(details.results);
    if (!isTaskFrame) return;
    const callKey = String(u.toolCallId ?? '') || (typeof asyncD?.jobId === 'string' ? asyncD.jobId : '');
    if (!callKey) return;
    this.subagentUsage.observe(callKey, details, asyncD?.state === 'running');
  }

  /** 子代理产物回填：从**任意**工具输出 / 注入文本里扫 `<task-result id=…>` 信封，
   *  按引擎侧 agentId 认回子卡并写回正文（信封形态见 omp
   *  prompts/tools/task-summary.md；正文取 `<output>`（≤5KB 时是原文）或
   *  `<preview full-output="agent://id">`（超长时的头部预览）内文）。
   *
   *  为什么必须全时间线扫、而不能只认 spawn 卡的 update：后台 spawn 的产物
   *  **不落在 spawn 卡上** —— omp 只在主回合 yield 时注入，或被模型显式
   *  `hub jobs/wait` 快照消费（实测快照文本自带 "Delivery: not auto-delivered;
   *  recovered by this snapshot."），spawn 卡这边只剩「Background task X
   *  complete.」回执。产物正文于是裹在**别的卡**（快照卡 / `read agent://X`
   *  卡）的输出里，只盯原 toolCallId 永远等不到它。
   *
   *  同一信封会在多张卡里重复出现 → 按正文长度去重（只许变长，短预览不覆盖
   *  先前更全的正文）。**本侧**不再按过程流的 4000 卡口，也**不计大小、不截断**
   *  （用户 2026-09-23 明确要求：结果是下游 AI 的行动依据，截断即无据可依）——
   *  旧口径 truncateResultText / 32KB 上限（超限截断并标注）已废（两者均已删除）。
   *  ⚠ 上游 omp 自己的 ACP 面另有一道 ACP_TEXT_LIMIT=4000
   *  （modes/acp/acp-event-mapper.ts）与 FULL_OUTPUT_THRESHOLD=5000「超长只给头部
   *  预览」——那道口子在本仓之外，本侧放宽不影响它（见 backfill 已知边界）。 */
  private backfillSubagentResults(turnId: number, text: string): void {
    if (this.subagentCards.size === 0 || !text.includes('<task-result')) return;
    for (const m of text.matchAll(TASK_RESULT_ENVELOPE_RE)) {
      const attrs = m[1] ?? '';
      const cardId = this.subagentCards.get(/\bid="([^"]*)"/.exec(attrs)?.[1] ?? '');
      const body = envelopeBody(m[2] ?? '');
      if (!cardId || !body) continue;
      this.applySubagentResult(turnId, cardId, body, envelopeStatus(/\bstatus="([^"]*)"/.exec(attrs)?.[1]));
    }
  }

  /** 把一段子代理产物正文写回其卡。status 缺省 completed、已登记终态优先
   *  （同 settledTools 防回退契约）；正文不比已回填的长就丢弃（去重）。
   *  receipt 显式置 false：真产物到达即把「派发回执」正名翻回「结果摘要」。 */
  private applySubagentResult(
    turnId: number,
    cardId: string,
    body: string,
    status?: 'completed' | 'failed' | 'canceled',
  ): boolean {
    // ⚠ 口径（2026-09-21 审计，2026-09-23 修正）：omp 的子代理**协议面无** token
    // 字段（只有 `<task-result>` 正文与本函数的卡面模型徽标），但**异步 spawn 的
    // 消耗也不在父会话里** —— 引擎只在同步 spawn 时折叠 `details.usage`，异步子集
    // 跑在独立 agent 会话里，父会话 JSONL 一个字节都没有（实证：父文件全量求和与
    // 界面「本对话累计」逐位相同、且不含子代理）。故采集走**子代理转写文件**
    //（唯一真源），见 `./subagentUsage` 与 `absorbSubagentUsage` —— 那条链同时补上
    // 总量与按模型分账。此前本注释断言「只能靠 res.usage 隐含带上、omp 无法按模型
    // 分账」，已被上述实测证伪（异步形态下 res.usage 根本不含它）。
    // 结果正文**不计大小、不截断**（用户 2026-09-23 明确要求：子代理结果是下游 AI 的
    // 行动依据，截断即无据可依）—— 旧口径（truncateResultText / 32KB 上限，
    // 归一上限 + 截断标注）已废（两者均已删除）；去重键仍用**原文**长度，只许变长、
    // 短预览不覆盖更全的。
    const raw = body.trim();
    if (!raw || raw.length <= (this.subagentResultLen.get(cardId) ?? 0)) return false;
    this.subagentResultLen.set(cardId, raw.length);
    this.subagentCardIds.add(cardId);
    // 回填命中即把对应 fan-out 槽位一并置终态：否则该槽位在 ②/⑥ 眼里仍是
    // 「未结算」，随后一帧作业回执会把它重新结算一遍、用回执原文顶掉刚回填的
    // 产物正文 —— 而回填按长度去重，顶掉后同类信封再也写不回来（不可自愈）。
    this.markFanoutSlotSettled(cardId);
    // 终态取「已登记终态优先」（同防回退契约）—— 交给 buildToolCard 的 settled
    // 守卫，本处不再自行 get/set 台账。
    const filled = buildToolCard(
      {
        turnId,
        toolCallId: cardId,
        toolKind: 'task',
        toolName: 'task',
        status: status ?? 'completed',
        content: buildToolContent({ autoApproved: true, receipt: false, text: raw }),
      },
      { cwd: this.opts.cwd, settled: this.settledTools },
    );
    if (filled) this.emit(filled);
    return true;
  }

  /** 收账：台账清零并广播 timeout 兜底快照。omp 无独立 terminated 事件
   * （不开 pendingCont —— 降级模式同 KimiAdapter），两个收账点：① 自发接续
   *  回合开启（'bg-turn'，结果注入到达）；② prompt 回合起点（'turn-start'，
   *  注入恰落在上一活跃回合内被折进主回合时兜底，防账本永久挂起把完成通知
   *  抑制到死）。回合内被 hub 轮询消费掉的作业由 sniffBackgroundSettle 提前
   *  逐笔收账，等不到这两个点。快照刻意不用 'terminated'：收账时刻接续回合
   *  往往已在跑，渲染层「结果将在本轮结束后自动接续」的 terminated 公告文案
   *  会对不上。 */
  private settleBackgroundSniff(reason: 'bg-turn' | 'turn-start'): void {
    if (this.bgAlive === 0) return;
    const cleared = this.bgAlive;
    this.bgAnonExpiresAt = undefined;
    this.bgJobs.clear();
    this.bgAliveAnon = 0;
    this.armBgLifetime();
    this.emit({ type: 'background.status', change: 'timeout', alive: 0, pending: 0 });
    log.info('engine.omp', 'background ledger settled', { cleared, reason });
  }

  /** 引擎（重）启动归零 + 广播 reset — 账本自愈点（同 kimi ACP）。 */
  private resetBackgroundSniff(): void {
    this.bgJobs.clear();
    this.bgAliveAnon = 0;
    this.bgSniffedToolCalls.clear();
    this.toolBgReceiptMarked.clear();
    this.bgAnonExpiresAt = undefined;
    this.armBgLifetime();
    this.emit({ type: 'background.status', change: 'reset', alive: 0, pending: 0 });
    log.info('engine.omp', 'background sniff counters reset', { alive: 0, pending: 0 });
  }

  private onRequestPermission(p: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    this.turnWatchdog.feed();
    const requestId = randomUUID();
    const options: PermissionOptionView[] = (p.options ?? []).map((o) => ({
      optionId: o.optionId,
      name: o.name,
      kind: String(o.kind ?? 'allow_once'),
    }));
    const isQuestion = options.length > 0 && options.every((o) => QUESTION_OPTION_RE.test(o.optionId));
    const title = p.toolCall?.title ? String(p.toolCall.title) : isQuestion ? L('模型提问', 'Model question') : L('请求授权', 'Authorization request');

    // 无人值守（赛马角色会话）：自动放行首个 allow 档，防无人应答死锁
    //（对齐 ClaudeAdapter unattended；plan 只读档拦执行/写操作是赛马
    //  死锁高发位 —— 2026-08-03 omp 选手跑探针脚本卡审批事故）。
    if (this.opts.unattended) {
      const auto = options.find((o) => o.kind.startsWith('allow'))?.optionId ?? options[0]?.optionId;
      log.debug('engine.omp', 'unattended auto-approve', { title: title.slice(0, 80), optionId: auto });
      return Promise.resolve(
        auto === undefined
          ? ({ outcome: { outcome: 'cancelled' } } as RequestPermissionResponse)
          : ({ outcome: { outcome: 'selected', optionId: auto } } as RequestPermissionResponse),
      );
    }

    return new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, { resolve });
      this.emit({
        type: 'permission.request',
        turnId: this.turnId,
        requestId,
        isQuestion,
        title,
        toolCallId: p.toolCall?.toolCallId ? String(p.toolCall.toolCallId) : undefined,
        options,
      });
      this.emit({ type: 'session.status', status: 'awaiting' });
      this.turnWatchdog.pause();
    });
  }

  // ------------------------------------------------------ ACP elicitation

  /** 缓存 omp `local://<slug>-plan.md` 制品：write 入参有全文；edit 增补不回传
   *  content，但回执 details.newText 是增补后的完整终稿（patch.ts:1992），一并
   *  缓存；结果回执 details.resolvedPath / details.path 带真实文件路径（读盘兜底）。 */
  private capturePlanArtifact(u: Record<string, unknown>, content: ToolCallContent | undefined): void {
    const rawIn = u.rawInput as { path?: unknown; content?: unknown } | undefined;
    const virtualPath = typeof rawIn?.path === 'string' && rawIn.path.startsWith('local://') ? rawIn.path : undefined;
    const fsPath = extractPlanFsPath(u, content);
    if (!virtualPath && !fsPath) return;
    let key = virtualPath ? planArtifactKeyFromUrl(virtualPath) : undefined;
    if (!key && fsPath) key = planArtifactKeyFromFsPath(fsPath);
    if (!key) return;
    const entry = this.planArtifacts.get(key) ?? {};
    const rawContent = typeof rawIn?.content === 'string' ? rawIn.content : '';
    // edit 回执的 newText 是整文件最新全文（非 diff 片段），与 write 入参同待遇。
    const rawOut = u.rawOutput as { details?: { newText?: unknown } } | undefined;
    const editedContent = typeof rawOut?.details?.newText === 'string' ? rawOut.details.newText : '';
    // 迟到 update 可能带 partialArgs 片段 —— 只在首次写入或新文本更长时覆盖。
    for (const candidate of [rawContent, editedContent]) {
      if (candidate.trim() && (!entry.content || candidate.length >= entry.content.length)) {
        entry.content = candidate;
      }
    }
    if (fsPath) entry.fsPath = fsPath;
    this.planArtifacts.set(key, entry);
  }

  /** ACP form elicitation：omp 的 plan 审批（xd://propose）在客户端声明
   *  `elicitation.form` 后走这里，而不是引擎内部自批。其他 select/confirm
   *  也复用同一审批卡通道。 */
  private async onElicitation(p: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    this.turnWatchdog.feed();
    if (p.mode !== 'form') return { action: 'cancel' };
    const props = p.requestedSchema.properties ?? {};
    // **两条形态必须先分流**：`q<N>` = ask 工具（AskUserQuestion 桥）多问表单，
    // `value` = select/confirm/input 单值表单。只认后者会把整单提问判成「无 value
    // 属性」静默 cancel —— 而引擎把 cancel 当**用户取消提问**并 `abort()` 整个回合
    //（omp ask 工具源码：`if(!E)throw o.abort(),new Ve("Ask tool was cancelled by the
    // user")`），表现为长回合被一句「已停止」收掉（2026-09-23 实证：130 分钟回合）。
    if (Object.keys(props).some((k) => /^q\d+$/.test(k))) return this.onAskElicitation(p);
    const prop = props.value;
    if (!prop || typeof prop !== 'object') {
      compatAudit.record('omp', 'parse-error', 'elicitation:missing-value-property', p);
      return { action: 'cancel' };
    }
    const valueKind = prop.type;
    if (valueKind !== 'string' && valueKind !== 'boolean' && valueKind !== 'number' && valueKind !== 'integer') {
      compatAudit.record('omp', 'parse-error', `elicitation:unsupported-value-type:${valueKind}`, p);
      return { action: 'cancel' };
    }

    const enumValues = valueKind === 'string' && Array.isArray(prop.enum) ? prop.enum.map((v) => String(v)) : [];
    const planSlug = parsePlanApprovalSlug(p.message);
    const planBody = planSlug === undefined ? undefined : await this.planBodyForSlug(planSlug);

    // 赛马无人值守：计划审批/表单选择按默认正向选项自动应答，防死锁。
    if (this.opts.unattended) {
      const auto = autoElicitationValue(valueKind, enumValues, prop.default, planSlug !== undefined);
      return auto === undefined ? { action: 'cancel' } : { action: 'accept', content: { value: auto } };
    }

    if (valueKind === 'string' && enumValues.length === 0) {
      // 自由文本表单没有选项可挂审批卡；cancel 让引擎侧走原降级路径。
      compatAudit.record('omp', 'rejected-method', 'elicitation:free-text-input', p);
      return { action: 'cancel' };
    }
    if (valueKind === 'number' || valueKind === 'integer') {
      compatAudit.record('omp', 'rejected-method', `elicitation:${valueKind}-input`, p);
      return { action: 'cancel' };
    }

    const isPlanApproval = planSlug !== undefined;
    const options: PermissionOptionView[] =
      valueKind === 'boolean'
        ? [
            { optionId: 'true', name: L('是', 'Yes'), kind: 'allow_once' },
            { optionId: 'false', name: L('否', 'No'), kind: 'reject_once' },
          ]
        : enumValues.map((value) => ({
            optionId: value,
            name: elicitationChoiceName(value),
            kind: isPlanApproval && !/^Approve and execute$/i.test(value) ? 'reject_once' : 'allow_once',
          }));

    const requestId = randomUUID();
    // 全文恢复链（磁盘 → 缓存终稿）都失败时，审批卡只剩 elicitation 自带的
    // 前 12 行摘要 —— 显式标注降级，避免用户把残缺预览当成完整计划静默批准。
    let body: string | undefined = planBody ?? (p.message || undefined);
    if (isPlanApproval && !planBody && body) {
      body = `${body}\n\n${L('（以上为摘要预览，可能不完整——全文以计划文件为准）', '(Summary preview only and may be truncated — see the plan file for the full text)')}`;
    }
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: false,
      title: isPlanApproval ? L('批准计划并开始执行？', 'Approve the plan and start executing?') : p.message,
      body,
      planReview: isPlanApproval,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
    return new Promise<CreateElicitationResponse>((resolve) => {
      this.pendingElicitations.set(requestId, { kind: 'value', resolve, valueKind });
    });
  }

  // ------------------------------------------------------ ask 工具提问

  /**
   * ask 工具（AskUserQuestion 桥）多问表单：omp 把 `ask` 工具的每一问摊成
   * `q<N>`（选项，`type:'string'` + `oneOf`；`multi` 时为 `type:'array'` +
   * `items.anyOf`）+ `q<N>__other`（自由文本）两个属性，整单**一次** elicitation
   * 下发（引擎 askDialog 源码实证）。客户端逐问出卡、收齐后一次性 `accept`。
   *
   * 与 plan 审批（单 `value` 属性）共用 `pendingElicitations`，但应答回填语义不同：
   * 这里必须回**完整对象**（缺键 = 该问未作答，引擎按未答/取消处理）。
   */
  private onAskElicitation(p: FormElicitationRequest): Promise<CreateElicitationResponse> {
    const props = p.requestedSchema.properties ?? {};
    const questions: AskQuestion[] = [];
    for (const key of Object.keys(props).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))) {
      if (!/^q\d+$/.test(key)) continue;
      const prop = props[key];
      if (!prop || typeof prop !== 'object') continue;
      const { options, multi, recommended } = askOptionsOf(prop);
      if (options.length === 0) continue;
      questions.push({
        key,
        otherKey: `${key}__other`,
        question: prop.title?.trim() || p.message || key,
        header: prop.description?.trim() || undefined,
        options,
        multi,
        recommended,
      });
    }
    if (questions.length === 0) {
      compatAudit.record('omp', 'parse-error', 'elicitation:ask-without-options', p);
      return Promise.resolve({ action: 'cancel' });
    }
    // 无人值守（赛马角色会话）：按推荐项/首项自动作答，防无人应答把整回合 abort。
    if (this.opts.unattended) {
      const content: Record<string, string | string[]> = {};
      for (const q of questions) {
        // 推荐项须**确实在选项里**（引擎给的 default 可能与 oneOf 漂移）；否则退首项。
        const picks = (q.recommended ?? []).filter((r) => q.options.some((o) => o.label === r));
        const chosen = picks.length > 0 ? picks : [q.options[0]!.label];
        content[q.key] = q.multi ? chosen : chosen[0]!;
      }
      return Promise.resolve({ action: 'accept', content });
    }
    const uiId = randomUUID();
    return new Promise<CreateElicitationResponse>((resolve) => {
      this.pendingElicitations.set(uiId, { kind: 'ask', resolve, questions, answers: {} });
      this.surfaceAskStep(uiId, 0);
    });
  }

  /** 逐问出卡：子问题 idx → 一张 ask_user 卡（多问时标题带 (n/N) 进度）。 */
  private surfaceAskStep(uiId: string, idx: number): void {
    const flow = this.pendingElicitations.get(uiId);
    if (!flow || flow.kind !== 'ask') return;
    const q = flow.questions[idx];
    if (!q) return;
    const requestId = `${uiId}#${idx}`;
    this.askSteps.set(requestId, { uiId, idx });
    const options: PermissionOptionView[] = q.options.map((o) => ({
      optionId: o.label,
      name: o.label,
      kind: 'allow_once',
    }));
    options.push({ optionId: 'skip', name: L('跳过', 'Skip'), kind: 'reject_once' });
    // header + 选项说明进富正文区（对照 claude/kimi/codex 提问卡展示）。
    const detail = [q.header ?? '', ...q.options.filter((o) => o.description).map((o) => `• ${o.label} — ${o.description}`)]
      .filter(Boolean)
      .join('\n');
    const prefix = flow.questions.length > 1 ? `(${idx + 1}/${flow.questions.length}) ` : '';
    this.emit({
      type: 'permission.request',
      turnId: this.turnId,
      requestId,
      isQuestion: true,
      multiSelect: q.multi || undefined,
      // 多问流程第 2 题起可回上一题（前端出回切按钮，应答 __back__）。
      canBack: idx > 0,
      title: `${prefix}${q.question}`,
      body: detail || undefined,
      options,
    });
    this.emit({ type: 'session.status', status: 'awaiting' });
    this.turnWatchdog.pause();
  }

  /** 单问作答：选项 label / 多选数组 / note 原文；收齐后一次性 accept。
   *
   *  **跳过的语义由引擎决定**（omp ask 工具源码）：多问流程或多选题留空 = 该问
   *  未作答，回合继续；**单问 + 单选**留空则引擎按「用户取消提问」`abort()` 整个
   *  回合（与 TUI 里按 Esc 同义，回执 `Ask tool was cancelled by the user`）——
   *  这是引擎自身的契约，不是本适配器的降级。故此处只负责**如实回空**，
   *  绝不替用户编造一个选项值去换「回合不死」。 */
  private answerAskStep(uiId: string, idx: number, requestId: string, optionId?: string | string[], note?: string): void {
    const flow = this.pendingElicitations.get(uiId);
    if (!flow || flow.kind !== 'ask') {
      this.askSteps.delete(requestId);
      return;
    }
    const noteText = note?.trim();
    // 回上一题：收掉当前卡（不带 optionId → 前端按取消收卡），同一 requestId
    // 重出前一题的卡；引擎侧不感知，flow 挂起等改答。首题收到回切按跳过兜底。
    if (!noteText && optionId === ASK_BACK_OPTION_ID) {
      if (idx > 0) {
        this.askSteps.delete(requestId);
        this.emit({ type: 'permission.resolved', requestId });
        this.surfaceAskStep(uiId, idx - 1);
        return;
      }
      optionId = 'skip';
    }
    this.askSteps.delete(requestId);
    const q = flow.questions[idx]!;
    if (noteText) {
      flow.answers[q.otherKey] = noteText;
    } else if (!optionId || optionId === 'skip') {
      // 跳过：整单不 abort（引擎侧该问按未作答收口），只留空。
    } else if (q.multi) {
      flow.answers[q.key] = Array.isArray(optionId) ? optionId : [optionId];
    } else {
      flow.answers[q.key] = Array.isArray(optionId) ? optionId[0]! : optionId;
    }
    this.emit({ type: 'permission.resolved', requestId, optionId: optionId === 'skip' ? undefined : optionId, note: noteText });
    if (idx + 1 < flow.questions.length) {
      this.surfaceAskStep(uiId, idx + 1);
      return;
    }
    this.pendingElicitations.delete(uiId);
    flow.resolve({ action: 'accept', content: flow.answers });
    if (this.promptActive) this.emit({ type: 'session.status', status: 'running' });
  }

  /** 从已缓存的计划 write 入参 / omp 会话 local 目录读计划全文。 */
  private async planBodyForSlug(slug: string): Promise<string | undefined> {
    // omp 的 slug 会剥掉 title 尾缀 -plan 再拼 -plan.md（approved-plan.ts
    // planSlugFromSupplied），故审批消息里的 title 本身可能已带 -plan ——
    // 两个候选名都试，避免 auth-plan → auth-plan-plan.md 空指。
    const basenames = [`${slug}-plan.md`];
    const stripped = slug.replace(/-plan$/i, '');
    if (stripped && stripped !== slug) basenames.push(`${stripped}-plan.md`);
    const wantedSet = new Set(basenames.map((b) => b.toLowerCase()));
    const entry =
      this.planArtifacts.get(`local://${slug}-plan.md`) ??
      [...this.planArtifacts.entries()].find(([url]) => wantedSet.has(planArtifactBasename(url).toLowerCase()))?.[1];
    if (!entry) return undefined;
    // 防御：历史缓存/异常回执里混入的 scheme:// 伪路径不进 readFile。
    if (entry.fsPath && looksLikeFsPath(entry.fsPath)) {
      try {
        const text = await readFile(stripHashSuffix(entry.fsPath), 'utf8');
        if (text.trim()) return text;
      } catch (err) {
        log.warn('engine.omp', 'failed to read plan artifact for elicitation preview', { fsPath: entry.fsPath, detail: errorMessage(err) });
      }
    }
    return entry.content?.trim() || undefined;
  }



  // -------------------------------------------------------------- helpers

  /** 启动/重启后的模型对齐：resume 回来的引擎会话保留其持久化模型，期望模型
   *  （构造 meta / 生存期 setModel 更新过的 currentModelId）与引擎实报不符时
   *  下发 setModel 对齐（失败不阻断启动，但**必须让用户看见**）。
   *
   *  为什么失败要弹 system.notice（2026-10-04 事故）：期望模型不在引擎目录里时
   *  （目录缓存过期，如 antigravity 的 `claude-opus-5-5-high` 尚未出现在
   *  `~/.omp/agent/models.db`），`--model` flag 被静默忽略、ACP setModel 报
   *  「Unknown ACP config option」—— 用户选了 5.5，实际跑在 4.5 上且界面无任何
   *  异常，白白烧掉另一个模型的额度（与 workbuddy→wb 前缀事故同族，见
   *  FIX-stale-model-prefix.md）。与 ClaudeAdapter 思考档被拒时弹 notice 同口径：
   *  引擎侧降级必须可见，不能只留在日志里。 */
  private async reconcileModelAfterStart(desiredModel: string | undefined): Promise<void> {
    if (!desiredModel || desiredModel === this.currentModelId) return;
    const reported = this.currentModelId;
    await this.setModel(desiredModel).catch((err) => {
      const detail = errorMessage(err);
      log.warn('engine.omp', 'startup model reconcile failed', { sessionId: this.sessionId, desired: desiredModel, reported, err });
      compatAudit.record('omp', 'rejected-method', 'startup-setModel', { desired: desiredModel, reported, detail });
      this.emit({
        type: 'system.notice',
        turnId: -1,
        text: L(
          `⚠ 引擎不接受模型 ${desiredModel}（模型目录里没有该条目），本回合按 ${reported} 运行。` +
            `请运行 \`omp models refresh\` 刷新目录，或在设置里改用目录中已有的模型。`,
          `⚠ The engine rejected model ${desiredModel} (not present in its catalog); this session runs as ${reported}. ` +
            `Run \`omp models refresh\` to refresh the catalog, or pick a model that exists in it.`,
        ),
      });
    });
  }

  private applyConfigOptions(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    const options = raw as Array<Record<string, unknown>>;
    // model 项与 thinking 项顺序无契约：先扫一遍把 currentModelId 对齐引擎实报值，
    // 后面的 thinking 值域才能打上正确归属（omp 的 thinking[] 随模型变化，渲染层
    // 与远端都按该归属丢弃旧模型值域，见 src/renderer/src/effort.ts）。
    for (const opt of options) {
      if (String(opt.id ?? '') !== 'model') continue;
      const reported = String(opt.currentValue ?? '');
      if (reported) this.currentModelId = reported;
      break;
    }
    for (const opt of options) {
      const id = String(opt.id ?? '');
      const current = String(opt.currentValue ?? '');
      const values = Array.isArray(opt.options)
        ? (opt.options as Array<Record<string, unknown>>).map((o) => String(o.value ?? ''))
        : [];
      if (id === 'model') {
        this.modelValues = values;
        this.emit({ type: 'models.update', current, available: values });
      } else if (id === 'mode') {
        this.plan = this.uiMode(current);
        this.emit({ type: 'modes.update', current: this.mode, available: AVAILABLE_MODES, planMode: this.plan });
      } else if (id === 'thinking') {
        // omp ACP 的 thinking configOption 带完整精细档（off/auto + high/max 等）。
        // 推给 renderer 让 effort 选择器展示全部档位；model = 该值域归属 —— 该
        // configOption 是模型相关的（带模型 spawn 后才扩展出精细档），归属与
        // 当前模型不符时渲染层会忽略整份值域，避免停留在上一个模型的档位。
        this.emit({ type: 'thinking.update', current, available: values, model: this.currentModelId });
      }
    }
  }


  private requireClient(): ClientSideConnection {
    if (!this.client || this.disposed) throw new Error('omp session is not running');
    return this.client;
  }
}

/** `Approve plan "slug" and start implementation?...` → slug。 */
function parsePlanApprovalSlug(message: string): string | undefined {
  const m = /^Approve plan "([^"]+)" and start implementation\?/.exec(message);
  return m?.[1]?.trim() || undefined;
}

/** `local://race-done-page-fixes-plan.md` → 文件名（不含 local:// 前缀）。 */
function planArtifactBasename(url: string): string {
  return url.split('://').at(-1) ?? url;
}

function planArtifactKeyFromUrl(url: string): string | undefined {
  const trimmed = url.trim();
  return trimmed.startsWith('local://') && /\.md$/i.test(trimmed) ? trimmed : undefined;
}

function planArtifactKeyFromFsPath(fsPath: string): string | undefined {
  const base = basename(stripHashSuffix(fsPath));
  return /plan\.md$/i.test(base) ? `local://${base}` : undefined;
}

function stripHashSuffix(p: string): string {
  return p.split(/[#?]/)[0] ?? p;
}

/** 真实文件系统路径绝不带 scheme://（omp 同款规则）——edit 回执正文
 *  「Updated local://x-plan.md」里的是用户入参虚拟路径，不是磁盘路径。 */
function looksLikeFsPath(v: unknown): v is string {
  return typeof v === 'string' && !!v.trim() && !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(v.trim());
}

/** 从工具结果回执里解析 omp local 制品的真实文件路径（正文/rawOutput 两路）。 */
function extractPlanFsPath(u: Record<string, unknown>, content: ToolCallContent | undefined): string | undefined {
  // write 回执 details.resolvedPath；edit（patch）回执 details.path（patch.ts:1984，
  // 恒为解析后的绝对路径）——两条通道都接住，fsPath 才不会在「write 骨架 + edit
  // 增补」流程里缺失或被回执正文的 local:// 虚拟路径污染。
  const rawOut = u.rawOutput as { resolvedPath?: unknown; details?: { resolvedPath?: unknown; path?: unknown } } | undefined;
  const fromRaw = rawOut?.resolvedPath ?? rawOut?.details?.resolvedPath ?? rawOut?.details?.path;
  if (looksLikeFsPath(fromRaw)) return stripHashSuffix(fromRaw.trim());
  const text = content?.text;
  if (!text) return undefined;
  const bracket = /^\[([A-Za-z]:[^\]\n]+\.md)(?:#[^\]]*)?\]/m.exec(text);
  if (bracket?.[1]) return stripHashSuffix(bracket[1]);
  const wrote = /Successfully wrote [\d,]+ bytes? to ([^\r\n]+\.md)/.exec(text);
  if (wrote?.[1] && looksLikeFsPath(wrote[1])) return stripHashSuffix(wrote[1]);
  const updated = /Updated ([^\r\n]+\.md)$/m.exec(text);
  if (updated?.[1] && looksLikeFsPath(updated[1])) return stripHashSuffix(updated[1]);
  return undefined;
}

/** 无人值守自动应答值：计划审批恒选 Approve and execute；其余选默认/首项。 */
function autoElicitationValue(
  valueKind: ValueElicitation['valueKind'],
  enumValues: string[],
  defaultValue: unknown,
  planApproval: boolean,
): string | number | boolean | undefined {
  if (valueKind === 'boolean') return true;
  if (valueKind === 'number' || valueKind === 'integer') {
    const n = Number(defaultValue);
    return Number.isFinite(n) ? n : undefined;
  }
  if (planApproval) {
    return enumValues.find((v) => /^Approve and execute$/i.test(v)) ?? enumValues[0];
  }
  if (typeof defaultValue === 'string' && defaultValue) return defaultValue;
  return enumValues[0];
}

/** ask 表单的一问 → 选项集（引擎 askDialog 的两条形态：单选 `oneOf`/`enum`、
 *  多选 `items.anyOf`/`items.enum`；label 即选项文本，也是应答值）。
 *
 *  逐项 `description` 由引擎写入 `oneOf[]`（`askDialog` 源码：
 *  `{const:m.label,title:m.label,...m.description?{description}:{}}`），但 ACP SDK 的
 *  `EnumOption` 类型没有该字段 —— 只能按 `in` 守卫读，不能当契约字段断言。 */
function askOptionsOf(prop: ElicitationPropertySchema): {
  options: Array<{ label: string; description?: string }>;
  multi: boolean;
  recommended?: string[];
} {
  // 引擎写入的 `description` 不在 ACP SDK 的 `EnumOption` 里，故形参按运行期实际
  // 形态声明（可选 `unknown` 再逐项守卫），不假装是 SDK 契约字段。
  const titled = (list: ReadonlyArray<{ title: string; description?: unknown }>): Array<{ label: string; description?: string }> =>
    list.map((o) => ({
      label: o.title,
      ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim() } : {}),
    }));
  if (prop.type === 'array') {
    const items = prop.items;
    return {
      options: 'anyOf' in items ? titled(items.anyOf) : items.enum.map((v) => ({ label: v })),
      multi: true,
      recommended: prop.default ?? undefined,
    };
  }
  if (prop.type !== 'string') return { options: [], multi: false };
  return {
    options: prop.oneOf ? titled(prop.oneOf) : (prop.enum ?? []).map((v) => ({ label: v })),
    multi: false,
    recommended: prop.default ? [prop.default] : undefined,
  };
}

/** optionId → ACP elicitation content value。 */
function toElicitationValue(
  valueKind: ValueElicitation['valueKind'],
  optionId: string | undefined,
): string | number | boolean | undefined {
  if (optionId === undefined) return undefined;
  switch (valueKind) {
    case 'boolean':
      if (optionId === 'true') return true;
      if (optionId === 'false') return false;
      return undefined;
    case 'number':
    case 'integer': {
      const n = Number(optionId);
      return Number.isFinite(n) ? n : undefined;
    }
    default:
      return optionId;
  }
}

/** 已知 omp plan 审批选项的中文名；未知选项原样透传。 */
function elicitationChoiceName(value: string): string {
  if (/^Approve and execute$/i.test(value)) return L('批准并执行', 'Approve and execute');
  if (/^Refine plan$/i.test(value)) return L('修改计划', 'Refine plan');
  return value;
}



// ------------------------------------------------------------------ utils

function contentText(u: Record<string, unknown>): string {
  const c = u.content as { type?: string; text?: string } | undefined;
  return c?.type === 'text' && typeof c.text === 'string' ? c.text : '';
}

/** omp tool_call 的原始工具名（rawInput.name / title 兜底）供明细行动词。 */
function extractToolName(u: Record<string, unknown>): string | undefined {
  const raw = u.rawInput as { name?: unknown } | undefined;
  if (raw?.name) return String(raw.name);
  const name = u.toolName ?? u.name;
  return name == null ? undefined : String(name);
}

/** omp/pi 的 tool status → cyberslots ToolCallStatus（含两阶段 proposed）。 */
function mapStatus(s: string): string {
  switch (s) {
    case 'proposed':
    case 'awaiting_confirmation':
      return 'proposed';
    case 'in_progress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'success':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    default:
      return s;
  }
}

/** `<task-result …>` 信封（omp prompts/tools/task-summary.md 渲染）：捕获属性串
 *  与信封内文。属性串里 `id` 是引擎侧 agentId（身份键）、`agent` 是角色名、
 *  `status` 是终态。只配 matchAll 使用（其内部克隆正则，不污染共享 lastIndex）。 */
const TASK_RESULT_ENVELOPE_RE = /<task-result\s([^>]*)>([\s\S]*?)<\/task-result>/g;

/** 信封内文 → 产物正文：`<output>`（≤5KB 时是原文）或
 *  `<preview full-output="agent://id">`（超长时的头部预览，omp
 *  FULL_OUTPUT_THRESHOLD=5000）优先；只有 merge-summary 的取它；都没有
 *  （aborted run 只有 abort-reason/meta）剥掉**已知信封标签**留文本 ——
 *  绝不按 `<[^>]*>` 全剥，产物正文里的 HTML/尖括号原样保留。 */
function envelopeBody(inner: string): string {
  const wrapped = /<(?:output|preview)[^>]*>([\s\S]*?)<\/(?:output|preview)>/.exec(inner);
  if (wrapped) return wrapped[1]!.trim();
  const merge = /<merge-summary>([\s\S]*?)<\/merge-summary>/.exec(inner);
  if (merge) return merge[1]!.trim();
  return inner
    .replace(/<meta\b[^>]*?\/?>/g, '')
    .replace(/<abort-reason>([\s\S]*?)<\/abort-reason>/g, '$1')
    .trim();
}

/** 信封 `status` 属性 → 工具终态。omp 取值形如 completed / aborted / cancelled /
 *  failed (exit 1) / merge failed（result-summary.ts formatTaskResultSummary）；
 *  未知或缺失按 completed —— 信封只描述**已终态**的 run。 */
function envelopeStatus(raw: string | undefined): 'completed' | 'failed' | 'canceled' {
  const s = (raw ?? '').toLowerCase();
  if (s.startsWith('abort') || s.startsWith('cancel')) return 'canceled';
  if (!s || s.startsWith('complete')) return 'completed';
  return 'failed';
}

/** 去掉会顶掉已回填产物正文的字段（`text`/`receipt`）—— 渲染层合并不认 `undefined`
 *  （显式 undefined 同样覆盖），必须真删键，交渲染层浅合并保活已回填的正文。
 *  其余字段（command/progress/subagent/…）照常上行。
 *  作用对象是 `buildToolContent` 的产物（构造点已收敛到共享件），本函数只负责
 *  「按台账删键」这一步适配器侧语义。 */
function withoutProductText(content: ToolCallContent | undefined): ToolCallContent | undefined {
  if (!content) return content;
  const out: ToolCallContent = { ...content };
  delete out.text;
  delete out.receipt;
  return out;
}

/** 作业回执判定：omp 后台 spawn 的终态帧只有作业回执、**不含产物正文**
 *  （task/index.ts reportProgress："Background task X complete./failed."）。
 *  卡面若照收就成了「结果摘要」，故打 receipt 正解为派发回执。
 *  只认「整段全是回执行」—— 带产物正文的整段文本（含 <task-result> 信封）
 *  不算回执，仍按结果摘要展示。 */
function isJobReceipt(text: string): boolean {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((l) => JOB_RECEIPT_LINE_RE.test(l));
}
const JOB_RECEIPT_LINE_RE = /^Background task \S+ (?:complete|failed)\.$/;

/** task（子代理）卡内容：免审批标注（子代理强制 yolo，executor.ts 源码依据）+
 *  最新回执文本的尾行作进度行（ACP 面无逐行进度，Spawned/Running 回执是唯一进度源）。 */
function taskContent(content: ToolCallContent | undefined): ToolCallContent {
  const out: ToolCallContent = { ...(content ?? {}), autoApproved: true };
  // 收卡摘要常裹在 <task-result …>…</task-result> 里 —— 提取内文，去掉 XML 壳。
  // 不计大小全文保留（用户 2026-09-23 明确要求）：子代理结果是下游 AI 的行动依据，
  // 截断即无据可依 —— 「数据层不截断」，显示层折叠不在此列（旧口径 32KB 截断 +
  // 原始字数标注已废，相关常量/函数均已删除）。
  if (out.text) {
    const m = /<task-result[^>]*>([\s\S]*?)<\/task-result>/.exec(out.text);
    if (m?.[1]?.trim()) out.text = m[1].trim();
  }
  if (out.text) {
    const lines = out.text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i]!.trim();
      if (t) {
        out.progress = { line: t.slice(0, 160) };
        break;
      }
    }
  }
  return out;
}

/** omp task 工具回执 details（TaskToolDetails）里逐子代理解析模型条目的消费子集。 */
interface OmpTaskModelEntry {
  /** tasks 数组下标（spawn 序）—— fanout 槽位按位匹配键。 */
  index?: number;
  /** 引擎侧 agentId（Spawned / "Background task X" 回执名）。 */
  id?: string;
  /** 解析模型显示串 `<provider>/<id>[:thinkingLevel]`（omp ≥15.5 resolvedModel）。 */
  model: string;
}

/** 从 tool_call_update.rawOutput.details 提取逐子代理实测模型：omp ≥15.5 起
 *  TaskToolDetails.progress（进行中快照，模型解析完成即出现）与 results（终态
 *  收账）均带 resolvedModel，ACP mapper 把整个结果经 rawOutput 透传。progress
 *  优先、results 兜底，按 agentId/index 去重；无模型信息返回空数组。 */
function taskModelEntries(u: Record<string, unknown>): OmpTaskModelEntry[] {
  const details = (u.rawOutput as { details?: { progress?: unknown; results?: unknown } } | undefined)?.details;
  if (!details) return [];
  const out: OmpTaskModelEntry[] = [];
  const seen = new Set<string>();
  for (const list of [details.progress, details.results]) {
    if (!Array.isArray(list)) continue;
    for (const e of list as Array<Record<string, unknown>>) {
      const model = typeof e.resolvedModel === 'string' && e.resolvedModel ? e.resolvedModel : undefined;
      if (!model) continue;
      const index = typeof e.index === 'number' ? e.index : undefined;
      const id = typeof e.id === 'string' && e.id ? e.id : undefined;
      const key = id ?? `idx:${index ?? '?'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ index, id, model });
    }
  }
  return out;
}

/** 从 tool_call/_update 事件提取可见文本（嗅探标记用，双通道）：u.content
 *  的 {type:'content',content:{type:'text'}} 形态（渲染正文通道）与
 *  rawOutput.content 的 {type:'text'} 形态（omp 后台化回执实测通道）都收。
 *  渲染正文仍走 mapToolContent 单通道，这里只为收账路径④ 的标记判别服务。 */
function toolUpdateText(u: Record<string, unknown>): string {
  const parts: string[] = [];
  const collect = (raw: unknown): void => {
    if (!Array.isArray(raw)) return;
    for (const item of raw as Array<Record<string, unknown> | null | undefined>) {
      if (!item) continue;
      if (item.type === 'content') {
        const inner = item.content as { type?: string; text?: string } | undefined;
        if (inner?.type === 'text' && inner.text) parts.push(inner.text);
      } else if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      }
    }
  };
  collect(u.content);
  collect((u.rawOutput as Record<string, unknown> | undefined)?.content);
  return parts.join('\n');
}

function mapToolContent(u: Record<string, unknown>, echoCommand?: string): ToolCallContent | undefined {
  const raw = u.content;
  const out: ToolCallContent = {};
  const texts: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw as Array<Record<string, unknown>>) {
      if (item.type === 'diff') {
        out.diff = {
          path: String(item.path ?? ''),
          oldText: item.oldText == null ? undefined : String(item.oldText),
          newText: item.newText == null ? undefined : String(item.newText),
        };
      } else if (item.type === 'content') {
        const inner = item.content as { type?: string; text?: string } | undefined;
        if (inner?.type === 'text' && inner.text) texts.push(inner.text);
      }
    }
  }
  // hashline / ast_edit 的统一 patch 文本（若引擎在 update 顶层给出）。
  if (typeof u.patch === 'string') out.patch = u.patch;
  // 子代理（task）进度流字段：omp ACP 面从不发送（progress 推送只在 rpc-ui 通道），
  // 保留兼容以防上游补齐；omp 侧实际进度行由 taskContent() 从回执文本提取。
  const prog = u.progress as { line?: unknown; tail?: unknown } | undefined;
  if (prog && (prog.line != null || Array.isArray(prog.tail))) {
    out.progress = {
      line: prog.line == null ? '' : String(prog.line),
      tail: Array.isArray(prog.tail) ? (prog.tail as unknown[]).map((t) => String(t)) : undefined,
    };
  }
  // 工具输出图片（generate_image / inspect_image 结果）。
  const imgs = collectImages(raw);
  if (imgs.length) out.images = imgs;
  if (texts.length > 0) out.text = texts.join('\n');
  // 引擎侧命令回显段剥离（ACP mapper 先塞 `$ <command>` 再拼真实结果，全等去重放行
  // 两段）：不剥则展开区「卡面 title / COMMAND 段 / 输出头部」同一命令行连排三次。
  // 末帧（tool_execution_end / update）**不带 title 与 kind**（实证
  // acp-event-mapper.ts）—— 只认首帧登记、随调用传入的原文；命中要求 `text` 与
  // 引擎原始标题逐字节相等 + 换行边界，判据全在引擎自报数据里，无启发式
  //（@shared/shellCommand）。
  if (out.text && echoCommand) out.text = stripEchoedCommand(out.text, echoCommand);
  // 编辑行数不在此补算：卡内容经 buildToolContent 构造时统一补算（唯一真源）。
  return out.text || out.diff || out.patch || out.progress || out.images ? out : undefined;
}

/** 从 tool content 数组里提取图片（data URI 或 file 路径）。 */
function collectImages(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    if (item.type === 'image') {
      const data = item.data ?? item.uri;
      const mime = String(item.mimeType ?? 'image/png');
      if (typeof data === 'string' && data) {
        out.push(data.startsWith('data:') || isVirtualPath(data) ? data : `data:${mime};base64,${data}`);
      }
    }
  }
  return out;
}

/** content 数组里的 locations → 卡上路径列表。
 *  虚拟路径（agent:// / pr:// / local:// …）的剔除交给共享件 `filterLocations`
 *  （唯一真源，本文件不再自留一份正则）。 */
function mapLocations(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return filterLocations((raw as Array<Record<string, unknown>>).map((l) => String(l.path ?? '')));
}

function mapPlanEntries(raw: unknown): PlanEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Array<Record<string, unknown>>).map((e) => ({
    content: String(e.content ?? ''),
    status: (String(e.status ?? 'pending') as PlanEntry['status']) || 'pending',
    priority: e.priority == null ? undefined : String(e.priority),
  }));
}

/** ACP session_busy（omp AgentBusyError → RequestError -32003, data.reason='session_busy'）
 *  判定：SDK 未定义该 code，按 code / data.reason / 文案三重匹配防版本漂移。 */
function isAcpSessionBusyError(err: unknown): boolean {
  const e = err as { code?: unknown; data?: { reason?: unknown }; message?: unknown } | null;
  if (e && typeof e === 'object') {
    if (e.code === -32003) return true;
    if (e.data && typeof e.data === 'object' && e.data.reason === 'session_busy') return true;
  }
  return /already processing|session_busy/i.test(String(e?.message ?? err ?? ''));
}

function classifyError(err: unknown): 'client' | 'engine' | 'provider' {
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes('auth') || msg.includes('credential') || msg.includes('api key')) return 'provider';
  if (msg.includes('timeout') || msg.includes('spawn')) return 'client';
  return 'engine';
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function numOrU(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number, tag: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(L(`${tag} 超时 (${ms}ms)`, `${tag} timed out (${ms}ms)`));
      // 挂标记供调用方区分「超时」与「真错误」—— 只有超时才值得宽限重等
      //（真错误如 SDK reject / RPC 拒绝，重等只是白等）。
      (err as Error & { code?: string }).code = ACP_TIMEOUT_CODE;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer!));
}
