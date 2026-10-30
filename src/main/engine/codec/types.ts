/**
 * codec/types — 跨引擎交接「原生格式 codec」的**通用接口**（v1 → v2 抽取）。
 *
 * 背景：切引擎过去只有「把历史压成一段纯文本种子」一条路（信息无损但结构有损）。
 * claude 侧已实现「合成目标引擎自己的会话文件」这一最高保真档（见 claudeCodec），
 * 本文件把该实现里**与引擎无关**的部分抽成接口，让后续引擎（codex / omp / dsh /
 * opencode）能以同一流程接入，且 SessionManager 不必认识任何具体引擎的格式。
 *
 * 分层契约（谁负责什么）：
 *   · codec  = **纯编码 + 薄写盘**：IR（`UnifiedMessage[]`）→ 引擎原生会话文件。
 *              不认识会话、不知道交接档位、不做回落决策；失败一律抛出。
 *   · 调用方（SessionManager.nativeHandover） = 能力闸门、id 预置、落盘调用、
 *              失败回落文本种子 + compatAudit 记账 + log 告警。
 *   · 界面（切换分割线 / cron 台账） = 只消费 `NativeCodecStats` 的**件数**如实
 *              披露；不认识任何引擎的格式细节。
 */

import type { EngineId, UnifiedMessage } from '@shared/types';

/**
 * 一次编码的**如实统计**（供分割线 / 日志 / cron 台账披露；不含任何估算）。
 *
 * 「如实」是硬契约：说错数字比不说更糟。凡是**没写进去**的东西都必须计数
 * （如 `imagesSkipped`），绝不允许静默蒸发 —— 用户据此判断这次交接丢没丢东西。
 */
export interface NativeCodecStats {
  /** 对话轮数 = 产出用户回合的 IR 消息条数（与 historySeed 的 turns 同口径：
   *  不以「首条用户消息之前的引导消息」另计一轮）。 */
  turns: number;
  /** 写出的工具调用次数（只数真写出的；无信息量的 think 类一律跳过不计）。 */
  toolCalls: number;
  /** 内联进原生会话文件的图片数。 */
  images: number;
  /** **未内联**的图片数（超张数上限 / 超单张字节上限 / 读盘失败）—— 这些图片
   *  退化为路径文本（信息不丢），但必须计数以便调用方如实披露。 */
  imagesSkipped: number;
  skipped: {
    /** 跳过的 thinking 消息数（跨引擎重放内部推理无意义，v1 起一律不写）。 */
    thinking: number;
    /** 跳过的 turn_end 统计行数（纯记账，对模型无信息量）。 */
    turnEnd: number;
    /** 跳过的 system 消息数（本应用的 UI 分割线 / 公告等 chrome）。 */
    system: number;
  };
  /**
   * **引擎特有的补充披露**（可选）：调用方只做透传（进日志），不解释语义
   * —— 通用字段装不下的诚实说明放这里，不必为某个引擎撑大上面的公共字段。
   * 值必须是可 JSON 序列化的标量（日志只记摘要）。
   */
  extra?: Record<string, string | number | boolean>;
}

/** 一次编码所需的全部外部输入（与引擎无关的公共部分）。 */
export interface NativeCodecContext {
  /** 新会话的**引擎侧** id（= 调用方预置的 `engineSessionId`）：既是引擎
   *  `resume` 的目标，也是产物文件名的主键（两处必须同源，否则 resume 不到）。
   *  由 `newSessionId` 仲裁产出后回填（见该方法的注释）。 */
  sessionId: string;
  /** 目标会话的工作目录（引擎 resume 时进程的 cwd，须与产物里的 cwd 同源）。 */
  cwd: string;
  /** 历史回合的模型标签（各引擎自行决定占位/缺省；空串 = 用该引擎的占位）。 */
  model: string;
  /** 引擎 CLI 版本串（如 `2.1.274` / `0.154.0`）。缺省由 codec 自行决定写不写。 */
  version?: string;
  /** 时间基准（毫秒）；缺省 `Date.now()`。测试注入以便断言稳定。 */
  now?: number;
  /** 内联图片张数上限；缺省由各 codec 自持（见其 DEFAULT_MAX_IMAGES）。 */
  maxImages?: number;
  /** 单张图片字节上限；缺省由各 codec 自持。 */
  maxImageBytes?: number;
  /** 目标引擎的 agent preset（仅 dsh 消费）。写进会话 header 的创建事实 ——
   *  必须与适配器 `session/create` 请求的值**同源**，否则引擎按 header 收编后
   *  与请求值冲突（agent-preset/conflict），用户配置在交接路径静默失效。
   *  缺省由各 codec 自行决定（dsh 回落 'minimal' 以兼容既有产物）。 */
  agentPreset?: string;
  /**
   * 交接期由调用方**读好**的文档附件（附件路径 → base64 载荷）。
   *
   * 只有目标引擎本次真能原生收该文档（能力闸门 + 用户策略 + 模型能力）时才会
   * 出现在这里；未命中的文档已由调用方本地提取并写进消息正文。
   * codec 只按自己的文件块形状内联，**不读盘、不判定能力**（闸门单一真源在
   * `SessionManager.documentPlan`）。
   */
  handoverDocuments?: ReadonlyMap<string, HandoverDocumentAttachment>;
}

/** 一份可原生内联的交接文档（纯 base64，不含 data URL 前缀）。 */
export interface HandoverDocumentAttachment {
  /** 如 `application/pdf`。 */
  mime: string;
  /** 文件原始字节的 base64。 */
  data: string;
  /** 展示名（basename）—— 引擎用它给模型一个可读的附件名。 */
  name: string;
}

/**
 * 一个引擎的「原生格式 codec」—— 两条互斥的实现路线：
 *
 * · **文件级**（claude / codex / omp / dsh）：`encode` 产出一份内存里的**产物串**，
 *   `materialize` 把它落盘到引擎约定的位置。产物串有两种形态，都装在
 *   `artifact: string` 里：
 *     - **文本**（JSONL）：claude / codex / omp 的产物本身就是引擎的文本会话文件；
 *     - **base64 承载的二进制帧**（**dsh**）：产物是 zstd 帧拼接的
 *       `session.v3.jsonl.zstd`，字符串只是无损载体（base64 会把长度虚高约 1/3，
 *       故真字节数必须由 codec 在 `stats.extra.diskBytes` 里另报）。
 * · **协议级**（尚无用例，为 opencode 预留）：历史不在文件里，而是通过引擎自己的
 *   RPC/HTTP 通道注入一个**已存在**的会话 → 只有 `inject`，**没有** `encode`
 *   （没有「产物」可言）。调用方据「有没有 encode」分派两条流程（见 SessionManager
 *   的「延迟注入」：协议级无法在 fork 时预置引擎侧 id，改为落一个持久化待办标记，
 *   等引擎会话建好后再注入）。
 */
export interface NativeCodec {
  readonly engine: EngineId;
  /**
   * 能力声明：**不支持的能力一律 false**。界面 / 日志据此如实说明，禁止假装
   * 支持（例如某引擎的原生会话格式里没有图片块，就必须声明 images:false，
   * 让调用方省掉「K 张图片」子句而不是报 0）。
   */
  readonly capability: {
    /** 能否内联真图片块（base64 / data URL）。false 时调用方会回落文本种子。 */
    images: boolean;
    /** 能否承载真工具调用回合（tool_use ↔ 结果配对）。false = 只值当纯文本用。 */
    toolTurns: boolean;
    /** 该引擎的边界（一句话，进日志与排障；如「文件级；图片内联；thinking 不写」）。 */
    note: string;
  };

  /**
   * 可用性闸门（可选；缺省 = 恒可用）。语义与 claudeCodec 的
   * `claudeTranscriptSupported()` 完全一致：将来某 CLI 版本改了格式就把这里
   * 收口成 false，调用方自动回落文本种子并记账（**不静默**）。
   * 真值必须以探针实测为准 —— 改这里必须附新的探针证据。
   */
  available?(): boolean;

  /**
   * 闸门关闭的**具体原因**（可选；进 compatAudit 与 log.warn）。与 `available`
   * 同源、同一次判定 —— 调用方只该在 `available()` 为 false 时读它。
   *
   * 为什么需要：`available()` 只有布尔，而多引擎的闸门是**多条件合取**（版本区间 ×
   * 可定位性 × 运行时后端）。一律记「not supported by this CLI/build」会让
   * 「协议够但存储格式不够」这类**最像 bug** 的情形查不动 —— 用户看到的是引擎明明
   * 能用、却静默回落了文本种子。缺省（不实现）= 调用方记通用文案。
   */
  unavailableReason?(): string;

  /**
   * 生成引擎侧新会话 id（可选；缺省由调用方 `randomUUID()`）。
   *
   * 为什么由 codec 仲裁：某些引擎把 id 写进**自己的索引**（codex 的
   * `state_5.sqlite#threads`），复用已索引的 id 会让我们的产物被静默忽略 ——
   * 只有 codec 知道该查哪个索引，故「生成 → 查重 → 占用则重生成」这一步在
   * codec 内闭环。返回的 id 会被调用方回填进 `ctx.sessionId` 再交给 encode。
   */
  newSessionId?(ctx: NativeCodecContext): string;

  /**
   * **文件级 codec 必填**：IR → 引擎原生会话产物。**纯函数**（只读图片附件，不写盘）：
   * 写盘走 `materialize`。读盘失败不抛（图片退化为路径文本并计数），其余任何异常
   * （非法 IR 等）一律抛出，由调用方决定回落。
   *
   * `artifact` 是**产物的字符串形式**：文本引擎 = 引擎的 JSONL 文本；dsh = base64
   * 承载的二进制帧（见 `NativeCodec` 顶部两条路线的说明）。调用方只把它当不透明串
   * 透传给 `materialize`，并按 `artifact.length` 记披露用的字符数。
   *
   * 协议级 codec **缺席**本方法（没有产物）：它只有 `inject`。调用方以
   * 「`encode` 缺席 ⇒ 协议级」分派（见 SessionManager.forkToEngineInner）。
   */
  encode?(messages: UnifiedMessage[], ctx: NativeCodecContext): { artifact: string; stats: NativeCodecStats };

  /**
   * 文件级 codec 必填：把 artifact 落盘并返回**最终路径**。原子性由各 codec
   * 自持（先写临时文件再 rename）—— 引擎在 resume 时读这份文件，半个文件就是
   * 「历史丢了半截」。失败必须抛出（调用方回落文本种子并留痕）。
   */
  materialize?(artifact: string, ctx: NativeCodecContext): string;

  /**
   * **协议级 codec**（只有它、没有 `encode`）：把历史注入**已存在的**引擎侧会话。
   *
   * 与文件级的关键差异（调用方必须据此分派，别混用）：
   *   · 目标会话**不是我们造的** —— 调用方要先 ensure runtime 让引擎自己建/续会话，
   *     拿到它给的 `engineSessionId` 后才能注入（**无法在 fork 时预置 id**：见
   *     SessionManager 的 `nativeHandoverPending` 延迟注入流程）；
   *   · **没有 materialize**：注入是远程副作用，成败即结果，没有「产物路径」；
   *   · `transport` 由**适配器**提供（各 codec 自知其形状：opencode 是本地 HTTP
   *     端点、某引擎可能是 ACP 通道对象）。codec 只拿到一个不透明句柄，由它自己
   *     决定怎么用；调用方不解释其内容。缺 transport = 该适配器不支持协议级注入
   *     → 调用方按失败处理（回落文本种子 + 记账）。
   *
   * 失败必须抛出（调用方回落文本种子 + compatAudit + log.warn）；返回的 stats 与
   * 文件级同口径（turns/toolCalls/images/...），供分割线/台账如实披露。
   */
  inject?(messages: UnifiedMessage[], ctx: NativeCodecContext & { transport: unknown }): Promise<NativeCodecStats>;
}

/** 协议级注入的**失败阶段**：调用方据此决定 `branchSeedTokens` 的口径与会话恢复动作。
 *  - `pre-import`：还没动引擎会话（transport 缺失 / 清占位失败）→ 会话可用，种子替换；
 *  - `session-destroyed`：占位已删、import 失败 → 引擎会话**不存在**，必须重建；
 *  - `imported-unverified`：import 已成功但回读不通过 → 历史**可能已在**，不得乐观下调。 */
export type NativeInjectPhase = 'pre-import' | 'session-destroyed' | 'imported-unverified';

export class NativeInjectFailure extends Error {
  readonly phase: NativeInjectPhase;

  constructor(phase: NativeInjectPhase, message: string) {
    super(message);
    this.name = 'NativeInjectFailure';
    this.phase = phase;
  }
}
