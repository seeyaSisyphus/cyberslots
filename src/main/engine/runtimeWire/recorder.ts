/**
 * runtimeWireRecorder — **运行期** wire 采集（环形缓冲，默认关）。
 *
 * 为什么需要它：升级对接时最强的证据是「出问题那一轮的真实帧」，而 `scripts/engine-wire-recorder.mjs`
 * 只能在**受控剧本**下重录。用户现场出问题时，我们没有帧可看，只能靠日志摘要猜。
 * 本模块把「最近 N 帧」留在内存里，出问题时可一键导出成**候选夹具**（wire + snapshot），
 * 供人审阅后走 `engine-evidence` 晋级 —— 与脚本录制器的产物同形，但**明确标注不是 recorded**。
 *
 * 三条硬红线：
 *   1. **默认关**：只有显式开启（环境变量 `CS_WIRE_RUNTIME=1` 或程序内 enable）才采集；
 *   2. **只存脱敏帧**：正文/命令/提示词一律 `<text:length=N>`，路径与 home 令牌化 ——
 *      内存里也不许出现原文（否则崩溃转储 / 顺手打印都会泄露）；
 *   3. **内存有界**：固定容量环形缓冲，超限丢最旧帧并计数（不无限增长）。
 *
 * 采集点（本轮）：omp 的 `createTransport` 接缝（见 `ompTap.ts`）。其余引擎的
 * 进程接缝（claude/codex 的 `createProcess`、antigravity 的 Stream tap）后续接同一条 API。
 */

/** wire 通道：与脚本录制器 `WIRE_CHANNELS` 同口径。 */
export type WireChannel = 'http' | 'ws' | 'rpc' | 'proc';

/** 帧方向：`in` = 引擎→适配器，`out` = 适配器→引擎。 */
export type WireDirection = 'in' | 'out';

export interface RuntimeWireFrame {
  /** 采集序号（本缓冲内单调递增，从 1 开始）。 */
  seq: number;
  channel: WireChannel;
  direction: WireDirection;
  /** 已脱敏的帧对象。 */
  payload: Record<string, unknown>;
}

export interface RuntimeWireRecorderOptions {
  engine: string;
  /** 环形缓冲容量（帧）。默认 2000 —— 约等于一次长回合的量级。 */
  maxFrames?: number;
  /** 环形缓冲总字节上限（脱敏后序列化口径）。默认 8MiB —— 帧数有界不等于字节有界。 */
  maxBytes?: number;
  /** 单帧字节上限（脱敏后序列化口径），超出替换为摘要帧。默认 256KiB。 */
  maxFrameBytes?: number;
  /** 注入时钟（测试用）。 */
  now?: () => number;
}

export interface RuntimeWireExportInput {
  scenario: string;
  engineVersion?: string;
  protocolGen?: string;
  normalizer?: string;
  driverType?: 'adapter' | 'normalize-only' | 'production-composition';
  description?: string;
}

export interface RuntimeWireExport {
  /** `wire.jsonl` 全文（首行注释 + 逐行 JSON）。 */
  wire: string;
  /** `snapshot.json` 内容（`source:'runtime-capture'`，绝不冒充 recorded）。 */
  snapshot: Record<string, unknown>;
}

const DEFAULT_MAX_FRAMES = 2000;
/**
 * 字节预算：2026-12-14 omp `details.trace` 风暴事故 —— bash 工具把每次 fork 累积进
 * `details.trace.units[]` 并逐帧全量重发，单帧 2.9MB、约 180 帧/s。2000 帧的环形缓冲
 * 因此常驻 250MB+，事故导出又同步写出 261MB bundle（主进程阻塞约 16s，磁盘 100%）。
 * 只按帧数限容挡不住这种帧，必须同时按字节限容。
 */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 256 * 1024;

/** 脱敏结构预算：诊断数组/对象只留头部样本 + 总数占位，节点预算耗尽即停止深入。 */
const MAX_ARRAY_ITEMS = 32;
const MAX_OBJECT_KEYS = 64;
const NODE_BUDGET = 4000;
const ARRAY_TRUNCATED = (total: number): string => `<array-truncated:total=${total}>`;
const NODE_EXHAUSTED = '<node-budget-exhausted>';

/** 判定是否显式开启采集。默认关；只认 `1` / `true`（大小写不敏感）。 */
export function isRuntimeWireRecorderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.CS_WIRE_RUNTIME ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/** 正文类键：字符串值一律替换为 `<text:length=N>`（不保留任何原文）。 */
const TEXT_KEYS = new Set([
  'text',
  'content',
  'message',
  'prompt',
  'command',
  'cmd',
  'args',
  'input',
  'output',
  'body',
  'delta',
  'title',
  'description',
  'intent',
  'name',
  'path',
  'cwd',
  'url',
  'uri',
  'stderr',
  'stdout',
  'error',
  'reason',
  'justification',
  'note',
  'answer',
  'answers',
  'options',
  'headers',
  'authorization',
]);

/** 无长度上限的字符串兜底阈值：超长一律占位（防止未知键把整段正文带进来）。 */
const LONG_STRING = 200;

/**
 * 敏感键：无论值长短一律 `<redacted>`。
 * 刻意只在**词尾**匹配（`accessToken` / `apiKey` / `authorization` / `cookie`），
 * 否则 `widgetKey`、`keyCount` 这类正常观测字段会被误杀。
 */
const SENSITIVE_KEY = /(token|secret|password|authorization|credential|cookie|api[_-]?key)$/i;

function placeholder(value: string, token: string | undefined): string {
  const length = token ? token.length : value.length;
  return `<text:length=${length}>`;
}

/** 令牌化绝对路径：home / cwd / 临时目录 三类最常见泄漏源。 */
function tokenizePaths(value: string, tokens: readonly { from: string; to: string }[]): string {
  let out = value;
  for (const token of tokens) {
    if (token.from.length > 1) out = out.split(token.from).join(token.to);
  }
  return out;
}

/**
 * 脱敏一帧：返回**新对象**，绝不改写入参（调用方可能还要用原帧）。
 *
 * 规则：文本类键 → `<text:length=N>`；其余字符串做路径令牌化，超长占位；
 * 数组/对象递归。数字与布尔原样保留（计数、时长、状态才是排障真正需要的）。
 */
export function sanitizeWireValue(
  value: unknown,
  options: { pathTokens?: readonly { from: string; to: string }[] } = {},
  depth = 0,
): unknown {
  // 节点预算在一次顶层调用内共享：递归不能各自重置，否则巨型诊断字段（trace）照样全量展开。
  const budget = { remaining: NODE_BUDGET };
  const walk = (input: unknown, level: number): unknown => {
    if (level > 12) return '<depth-limit>';
    if (budget.remaining <= 0) return NODE_EXHAUSTED;
    budget.remaining -= 1;
    if (typeof input === 'string') {
      const tokenized = tokenizePaths(input, options.pathTokens ?? []);
      return tokenized.length > LONG_STRING ? placeholder(tokenized, undefined) : tokenized;
    }
    if (typeof input === 'number' || typeof input === 'boolean' || input === null) return input;
    if (Array.isArray(input)) {
      const kept = input.slice(0, MAX_ARRAY_ITEMS).map((item) => walk(item, level + 1));
      if (input.length > MAX_ARRAY_ITEMS) kept.push(ARRAY_TRUNCATED(input.length));
      return kept;
    }
    if (typeof input === 'object' && input !== undefined) {
      const out: Record<string, unknown> = {};
      const entries = Object.entries(input as Record<string, unknown>);
      for (const [key, item] of entries.slice(0, MAX_OBJECT_KEYS)) {
        if (typeof item === 'string' && SENSITIVE_KEY.test(key)) {
          out[key] = '<redacted>';
          continue;
        }
        if (typeof item === 'string' && TEXT_KEYS.has(key.toLowerCase())) {
          out[key] = placeholder(item, undefined);
          continue;
        }
        const sanitized = walk(item, level + 1);
        if (sanitized !== undefined) out[key] = sanitized;
      }
      if (entries.length > MAX_OBJECT_KEYS) out['<object-truncated>'] = entries.length - MAX_OBJECT_KEYS;
      return out;
    }
    // 函数 / symbol / undefined：不落盘
    return undefined;
  };
  return walk(value, depth);
}

/** 环形 wire 采集器。实例化即「已开启」——是否创建由调用方按开关决定。 */
export class RuntimeWireRecorder {
  readonly engine: string;
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private readonly maxFrameBytes: number;
  private readonly now: () => number;
  private readonly frames: RuntimeWireFrame[] = [];
  private readonly pathTokens: { from: string; to: string }[];
  private nextSeq = 1;
  private droppedFrames = 0;
  private totalBytes = 0;
  private readonly startedAt: number;

  constructor(options: RuntimeWireRecorderOptions, pathTokens: readonly { from: string; to: string }[] = []) {
    this.engine = options.engine;
    this.maxFrames = Math.max(1, options.maxFrames ?? DEFAULT_MAX_FRAMES);
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxFrameBytes = Math.max(256, options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
    this.now = options.now ?? Date.now;
    this.pathTokens = [...pathTokens];
    this.startedAt = this.now();
  }

  /** 帧的落盘口径字节数（与 exportFixture 逐行 JSON 同形，不含换行符）。 */
  private static frameBytes(frame: RuntimeWireFrame): number {
    return JSON.stringify({ channel: frame.channel, direction: frame.direction, payload: frame.payload }).length;
  }

  /**
   * 单帧超字节上限时换成摘要帧：保留排障真正要看的类型/工具标识与原始体量，
   * 丢掉诊断大字段本身。绝不抛出 —— 采集是旁路。
   */
  private static summarizeOversize(frame: RuntimeWireFrame, bytes: number): RuntimeWireFrame {
    const payload: Record<string, unknown> = { '<frame-truncated-bytes>': bytes };
    for (const key of ['type', 'toolCallId', 'toolName']) {
      const value = frame.payload[key];
      if (typeof value === 'string') payload[key] = value;
    }
    return { ...frame, payload };
  }

  /** 记录一帧（调用方传**原始**帧，这里负责脱敏）。 */
  record(channel: WireChannel, direction: WireDirection, payload: Record<string, unknown>): void {
    // 采集是旁路：畸形帧（getter 抛错 / 循环引用）只丢这一帧，绝不向事件主链路抛错。
    let sanitized: unknown;
    try {
      sanitized = sanitizeWireValue(payload, { pathTokens: this.pathTokens });
    } catch {
      return;
    }
    if (typeof sanitized !== 'object' || sanitized === null || Array.isArray(sanitized)) return;
    let frame: RuntimeWireFrame = {
      seq: this.nextSeq,
      channel,
      direction,
      payload: sanitized as Record<string, unknown>,
    };
    let bytes = RuntimeWireRecorder.frameBytes(frame);
    if (bytes > this.maxFrameBytes) {
      frame = RuntimeWireRecorder.summarizeOversize(frame, bytes);
      bytes = RuntimeWireRecorder.frameBytes(frame);
    }
    this.frames.push(frame);
    this.totalBytes += bytes;
    this.nextSeq += 1;
    while (this.frames.length > 1 && (this.frames.length > this.maxFrames || this.totalBytes > this.maxBytes)) {
      const oldest = this.frames.shift();
      if (oldest) this.totalBytes -= RuntimeWireRecorder.frameBytes(oldest);
      this.droppedFrames += 1;
    }
  }

  /** 当前缓冲的总字节（脱敏后序列化口径）。 */
  get bufferedBytes(): number {
    return this.totalBytes;
  }

  get size(): number {
    return this.frames.length;
  }

  get dropped(): number {
    return this.droppedFrames;
  }

  get capacity(): number {
    return this.maxFrames;
  }

  /** 只读快照（副本，调用方改不到内部状态）。 */
  snapshot(): RuntimeWireFrame[] {
    return this.frames.map((frame) => ({ ...frame, payload: { ...frame.payload } }));
  }

  clear(): void {
    this.frames.length = 0;
    this.droppedFrames = 0;
    this.totalBytes = 0;
  }

  /** 导出为「候选夹具」：wire.jsonl + snapshot.json（与脚本录制器同形，source 明确不同）。 */
  exportFixture(input: RuntimeWireExportInput): RuntimeWireExport {
    if (this.frames.length === 0) {
      throw new Error('runtime wire recorder: 没有可导出的帧（未开启采集或该会话没有流量）');
    }
    const header = {
      engine: this.engine,
      scenario: input.scenario,
      source: 'runtime-capture',
      frames: this.frames.length,
      dropped: this.droppedFrames,
      capturedAt: new Date(this.startedAt).toISOString(),
    };
    const lines = [`// runtime wire capture ${JSON.stringify(header)}`];
    for (const frame of this.frames) {
      lines.push(JSON.stringify({ channel: frame.channel, direction: frame.direction, payload: frame.payload }));
    }
    const snapshot: Record<string, unknown> = {
      description:
        input.description ??
        `${this.engine} ${input.scenario}: 运行期采集（默认关闭的环形缓冲；已脱敏，source=runtime-capture，不是 recorded）`,
      source: 'runtime-capture',
      engineVersion: input.engineVersion ?? 'unknown',
      protocolGen: input.protocolGen ?? 'unknown',
      normalizer: input.normalizer ?? 'unknown',
      driverType: input.driverType ?? 'adapter',
      capturedAt: header.capturedAt,
      frames: this.frames.length,
      dropped: this.droppedFrames,
    };
    return { wire: `${lines.join('\n')}\n`, snapshot };
  }
}
