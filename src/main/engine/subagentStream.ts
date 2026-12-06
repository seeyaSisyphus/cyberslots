/**
 * subagentStream — 子代理过程流（卡内 `content.progress.transcript`）组装的唯一实现
 * （claude / codex / KAP / opencode 共用）。
 *
 * 背景：`4a16774` 那一次修的**同一个 bug 在四家各被独立修了一遍**，随后又在四家
 * 各留了一份同款隐患（见 `.agents/skills/engine-onboard/references/
 * 06-current-status-semantics.md` §④.1）：
 *   · **O(n²) 重发全文**：尾沿节流（coalescer）已共享，但「脏位记账」四份；
 *   · **尾条快照过期**：节流回调**持条目快照**而非**现场读当前值** → 窗口内的
 *     最新增量被丢（四家三种写法）；
 *   · **结构事件时序**：落新条目（工具卡/结果）前必须先冲刷在途正文尾条，
 *     否则渲染层按 seq 拼流时新条目被顶到错误位置（四家都各写一遍）；
 *   · **进度行被冲空**：进度行与转录同通道下发，行源缺失时会用空串覆盖掉已有行；
 *   · **环形下标未平移**：codex/opencode 各写一份**一字不差的**同款循环 ——
 *     窗口 splice 后缓存的下标失效，靠 `toolAt` 回填修补目标。
 *
 * 本模块把这些**结构性地**收口：
 *   · 条目与游标（`seq` / 开着的正文条目）由本类独占，**调用方拿不到下标** ——
 *     `patchTool` 按 `toolCallId` 查找，`toolAt` 那类下标平移**在类型上不可能写出来**；
 *   · 尾沿冲刷**现场读**当前条目（不是闭包快照），窗口内的最新增量必达；
 *   · `pushToolCall` / `pushToolResult` / `close` 内部**先 flush 再落新条目**，
 *     时序不依赖调用方记得；
 *   · 环形上限、进度行上限与 300ms 尾沿窗口都在构造时定死。
 *
 * **正文条目存增量、全文只在收敛点物化一次**（2026-09-23 去截断时一并改的设计）：
 *   · 条目里存的是**本次 delta**（旧口径存 `truncateMiddle(累积全文 + delta, 8K)` ——
 *     每个增量都把累积全文重存一遍，总写入量随增量数放大成平方级，且被 8K 上限
 *     掩盖）；全文由 `openText` **单份**累积；
 *   · 消费面（下发帧）在 `emitTail` 物化**当前完整正文** —— 渲染层与主进程消息表
 *     都按 seq **整体替换**（`messageFold.mergeSubagentTranscript:151`），帧里必须是
 *     全文，发增量会丢前面已发的内容；
 *   · 因此 `transcript` 快照对**进行中的正文条目**只给最近一次增量，**不是**完整
 *     正文（消费面是帧，不是本快照；仓内 `stream.transcript` 的读点只按
 *     `toolCallId` 判重，见 `OpencodeAdapter:1172`）。
 *
 * **刻意不做的事**（属协议知识，留在适配器）：
 *   · **订阅生命周期**：opencode 的过程流来自**另一个订阅**（`attach` 会做 I/O），
 *     且后台派发路径**不能退订**（父卡收尾时子代理仍在服务端跑）—— 句柄留在适配器；
 *   · **卡片归并（adopt）**：KAP 让前台子代理复用发起它的 `Agent` 卡的 `toolCallId`，
 *     swarm 成员恒不归并 —— `toolCallId` 由适配器选定后传入；
 *   · **工具信号域**：codex 只把 `commandExecution` 当工具事件（其余是噪音）；
 *   · **双通道防双显**（claude 的完整块 vs delta）、**工具结果幂等守卫**（opencode）；
 *   · **行源策略**：默认从正文尾缓冲取末行（claude/codex/KAP 口径）；opencode 的
 *     行来自 part 文本自身，用 `line: false` 关掉自动行后自行 `setLine`。
 */

import type { SubagentTranscriptEntry } from '@shared/types';
import { createTailCoalescer, type TailCoalescer } from '@shared/subagentTranscript';
import { appendBoundedTailWindow, cutDetachedText } from '@shared/text';

/** 环形窗口上限（条目数）—— 子代理过程流的 **live scrollback 窗口**。
 *
 *  **这是滚动窗口，不是内容刀口**：整条条目要么在窗口里、要么被整条淘汰，永远不会把某条
 *  正文切成两半（内容一律整条全文，`…` 只可能来自引擎自己的入参摘要）。
 *  为什么要有个上限：条目正文无上限（一段转录可以到 MB 级），窗口不封顶则内存与落盘
 *  （消息表整体替换、逐帧下发的 payload）都无界 —— 这是**物理约束**，不是「懒得处理长文本」。
 *
 *  **子代理的最终结果不在这个窗口里**：下游 AI 的依据是任务卡的 `content.text`（终态摘要，
 *  全文、不受本窗口影响）；本窗口只影响用户在卡片里能往回滚多少过程行。
 *
 *  2026-09-23：400 → 2000（用户原则「能不截断则不截断」）。取 2000 的依据：常见长任务的
 *  转录条目数落在数百量级，2000 足够容纳一次完整长任务不再中途丢头；与此同时单帧体量的
 *  增长由中继上限（32MiB）与自适应节流（`SUBAGENT_TAIL_SIZE_STEP`）承接（实测见交付报告）。 */
export const SUBAGENT_TRANSCRIPT_MAX = 2000;
/** 进度行上限（字符）。 */
export const SUBAGENT_LINE_MAX = 160;
/** 取末行用的正文尾缓冲上限（字符）。 */
export const SUBAGENT_BUF_TAIL = 2000;
/** 正文续写的尾沿节流窗口（ms）。 */
export const SUBAGENT_PROGRESS_THROTTLE_MS = 300;
/** 自适应节流的**体积步长**（字符）：正文每涨这么多，最小下发间隔就乘一档。
 *  为什么需要：帧里的正文是**当前全文**（消息表按 seq 整体替换），帧体量随正文
 *  线性增长 —— 一段 1MB 的转录在 300ms 窗口下会以 ~3.3MB/s 持续冲刷 IPC/WS。
 *  去截断后正文不再有上限，这道自适应从「优化」变成了「必要性」。 */
export const SUBAGENT_TAIL_SIZE_STEP = 64_000;
/** 自适应节流的**最大间隔**（ms）：再大就不像「在动」了。 */
export const SUBAGENT_TAIL_GAP_MAX_MS = 2_000;

/** 工具入参 / 输出与正文一律**不计大小全文**：本模块**不做任何内容截断**
 *  （2026-09-23 用户要求「把数据层的截断机制整体去掉，根本就不需要这个截断」）。
 *  本模块只定条目数（环形窗口）/ 进度行宽 / 取行尾缓冲 / 节流窗口 —— 都是**结构**
 *  约束，不是内容刀口。旧口径（入参 2000 / 输出 4000 / 正文 8K，四家各写一份后
 *  收敛进 `@shared/subagentTranscript`）已废，那三个常量已从共享件删除。 */

/** 卡内进度帧（适配器包成自己那张卡的 `content.progress`）。 */
export interface SubagentProgressFrame {
  /** 卡内进度行（**恒带**，空串 = 不更新；用空串冲掉已有行是已知事故）。 */
  line: string;
  transcript?: SubagentTranscriptEntry[];
}

export interface SubagentStreamHost {
  /** 下发一帧进度（适配器在此处建卡 + 补 turnId）。 */
  emit(frame: SubagentProgressFrame): void;
  /** 子代理展示标题（工具条目标题用；缺省时退回工具名）。 */
  titleFor?(toolName: string): string | undefined;
}

export interface SubagentStreamOpts {
  /** 环形窗口上限。 */
  max?: number;
  /** 尾沿节流窗口（ms）。 */
  windowMs?: number;
  /** 本流条目 seq 的起始偏移（默认 0）。批量派发的一张卡内，多个成员共用同一个
   *  合并侧（按 seq 唯一），适配器按成员序号分配互不重叠的段（如 ordinal*1_000_000）。 */
  seqBase?: number;
}

/** 缓冲区末尾的最后一行非空文本（进度行来源）。 */
export function lastLine(buf: string): string | undefined {
  const lines = buf.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const t = lines[i]!.trim();
    if (t) return t;
  }
  return undefined;
}

/**
 * 在终态按需物化并释放流式回退文本块：若结构化主结果已存在则直接丢弃分块，
 * 避免无谓拼接数 MB 文本并立刻清空尾部滚动窗口。
 */
export function consumeSubagentFallbackText(
  card: { fallbackChunks: string[]; progressLineBuf: string; thinkBuf: string },
  needed: boolean,
): string | undefined {
  const chunks = card.fallbackChunks;
  card.fallbackChunks = [];
  card.progressLineBuf = '';
  card.thinkBuf = '';
  if (!needed || chunks.length === 0) return undefined;
  const text = chunks.join('').trim();
  return text || undefined;
}

/**
 * 单个子代理的过程流。每条过程流一个实例（适配器的 `SubagentView` 字段）。
 */
export class SubagentStream {
  /** 环形窗口内的条目（seq 单调递增）。 */
  private entries: SubagentTranscriptEntry[] = [];
  /** 下一条目的 seq。 */
  private nextSeq: number;
  /** 进行中的 text/think 条目**身份**（不是下标 —— 窗口移位后下标会失效）。 */
  private openSeq: number | undefined;
  /** 正文尾缓冲（取末行作进度行）。 */
  private buf = '';
  /** 进行中正文段落的**全文累积**（唯一一份 —— 条目本身只存该次 delta，见类注释）。 */
  private openText = '';
  /** 最近一次下发的进度行。 */
  private lineText = '';
  private lineAt = 0;
  private linePending: NodeJS.Timeout | undefined;
  /** 转录尾沿节流器：正文续写合并下发，结构事件 / 终态强制冲刷。 */
  private readonly coalescer: TailCoalescer;
  /** 是否有「已续写但尚未下发」的尾条（`flushIfDirty` 据此决定要不要补一刀）。 */
  private tailDirty = false;

  constructor(
    private readonly host: SubagentStreamHost,
    private readonly opts: SubagentStreamOpts = {},
  ) {
    // 窗口传 **getter**：节流仍由 coalescer 单点负责（不叠第二层门，否则两套脏位
    // 会互相掩盖），只是窗口随当前正文长度自适应 —— 见 effectiveTailGapMs。
    this.coalescer = createTailCoalescer(() => this.effectiveTailGapMs(), () => this.emitTail());
    this.nextSeq = this.opts.seqBase ?? 0;
  }

  private get windowMs(): number {
    return this.opts.windowMs ?? SUBAGENT_PROGRESS_THROTTLE_MS;
  }

  /**
   * 当前正文长度决定的**下发间隔**：基础窗口 × ⌈size / 64KB⌉，上限 2s。
   *
   *  为什么需要：帧里的正文是**当前全文**（消息表按 seq 整体替换），帧体量随正文
   *  线性增长 —— 一段 1MB 的转录在 300ms 窗口下会以 ~3.3MB/s 持续冲刷 IPC/WS。
   *  去截断后正文不再有上限，这道自适应从「优化」变成了「必要性」。
   *  **只调节下发频率、绝不丢内容**：结构事件（`flush()`）与终态仍无条件直发全文，
   *  且间隔上限 2s，长流水下也至少每 2s 刷一帧。小正文（< 64KB）与旧行为逐字一致。
   */
  private effectiveTailGapMs(): number {
    const steps = Math.max(1, Math.ceil(this.openText.length / SUBAGENT_TAIL_SIZE_STEP));
    return Math.min(SUBAGENT_TAIL_GAP_MAX_MS, this.windowMs * steps);
  }

  private get max(): number {
    return this.opts.max ?? SUBAGENT_TRANSCRIPT_MAX;
  }

  /** 当前进度行（终态收卡时随摘要带上）。 */
  get line(): string {
    return this.lineText;
  }

  /** 窗口内条目的**只读快照**（浅拷贝数组：调用方持引用期间后续推送不会改变它；
   *  需要改条目请走 `patchTool`，那会写时复制并下发）。
   *
   *  **进行中**的正文条目在此**就地物化成当前全文**（`openText` 是单份累积、引用拷贝，
   *  不是每 delta 重存 —— 见类注释）：读到的仍是「该条目此刻的完整正文」。已收笔的
   *  正文段落在 `sealOpenText` 时已把全文写回条目，故本 getter 对**任何**条目都给全文。 */
  get transcript(): readonly SubagentTranscriptEntry[] {
    return this.entries.map((e) => (e.seq === this.openSeq ? { ...e, text: this.openText } : e));
  }

  /**
   * 追加正文（**非 delta 增量**：适配器传本段的增量文本）。
   * `line: false` = 不做自动行推导（行源由调用方 `setLine` 提供，opencode 口径）。
   */
  pushText(delta: string, opts?: { line?: string | false; kind?: 'text' | 'think'; ts?: number }): void {
    this.pushBody(delta, opts?.kind ?? 'text', opts?.line, opts?.ts);
  }

  /** 追加思考（同 `pushText`，条目 kind = think）。 */
  pushThink(delta: string, opts?: { line?: string | false; ts?: number }): void {
    this.pushBody(delta, 'think', opts?.line, opts?.ts);
  }

  private pushBody(
    delta: string,
    kind: 'text' | 'think',
    lineOpt: string | false | undefined,
    ts?: number,
  ): void {
    if (!delta) return;
    // 进度行源：有界滚动尾窗（既保住最近尾行，又经剥离拷贝断掉大串 SlicedString 父引用）。
    this.buf = appendBoundedTailWindow(this.buf, delta, SUBAGENT_BUF_TAIL);
    // **先推行、再落/续条目**：转录帧要带上「当刻」的进度行，次序倒了首帧就会带
    // 空行、后续帧带上一帧的旧行（`ClaudeAdapter.subagentTranscript.test.ts:64`
    // 与 `CodexAdapter...:61` 钉的正是「转录帧带真实进度行」）。四家原实现
    // （claude / codex / KAP）也都是这个次序。
    if (lineOpt !== false) {
      const fromBuf = lastLine(this.buf);
      const line = typeof lineOpt === 'string' ? lineOpt : fromBuf;
      if (line) this.setLine(line);
    }
    const open = this.openEntry();
    const canExtend = open !== undefined && open.kind === kind;
    if (canExtend) {
      // 同 kind 相邻段**续写同一条目**（seq 不变）：条目只存**本次增量**，全文由
      // `openText` 单份累积（旧口径每增量都把累积全文重存一遍 → 总写入量平方级，
      // 且被 8K 上限掩盖）。下发帧在 `emitTail` 于收敛点物化一次**当前全文**。
      //
      // **写时复制**，不就地改：已下发的帧持有的是同一个对象引用，就地改会让
      // 历史帧被后续增量**追溯改写**（四家原实现都是 `transcript[i] = {...prev, text}`
      // 的替换写法，KAP 的 A 级判据 `:732-753` 正钉着这条）。
      const idx = this.entries.indexOf(open);
      this.entries[idx] = { ...open, text: delta } as SubagentTranscriptEntry;
      this.openText += delta;
      this.tailDirty = true;
      this.schedule();
    } else {
      this.append({ kind, text: delta, ...(ts !== undefined ? { ts } : {}) });
    }
  }

  /**
   * 工具调用（结构事件：先冲刷在途正文尾条再落新条目）。
   * `input`（入参原文）与 `text`（条目正文，默认 = 工具名）**本模块与调用方都不截断**
   * （2026-09-23 去截断；旧口径由调用方先按 2000 截）。
   */
  pushToolCall(input: {
    toolCallId?: string;
    toolName?: string;
    text?: string;
    /** 工具入参 JSON 原文（全文，不计大小）。 */
    input?: string;
    toolKind?: string;
    locations?: string[];
    diff?: { path: string; oldText?: string; newText?: string };
    patch?: string;
    changeKind?: 'add' | 'modify' | 'delete';
    additions?: number;
    deletions?: number;
    ts?: number;
  }): void {
    // **有值才建键**（与 `toolCard` 同一条纪律）：`text` 缺省时若写死 `''`，
    // 会给原本没有该键的引擎凭空加一个空 `text`。
    const text = input.text ?? input.toolName;
    this.append({
      kind: 'tool_call',
      ...(text !== undefined ? { text } : {}),
      // 原始工具名单独存：`text` 可以是命令/路径等展示目标，渲染层不能拿它当工具名
      // （否则 `read src/a.ts` 会被动词表按路径里的子串误判，见 2026-10-19 收口）。
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      input: input.input,
      toolCallId: input.toolCallId,
      toolKind: input.toolKind,
      ...(input.locations !== undefined ? { locations: input.locations } : {}),
      ...(input.diff !== undefined ? { diff: input.diff } : {}),
      ...(input.patch !== undefined ? { patch: input.patch } : {}),
      ...(input.changeKind !== undefined ? { changeKind: input.changeKind } : {}),
      ...(input.additions !== undefined ? { additions: input.additions } : {}),
      ...(input.deletions !== undefined ? { deletions: input.deletions } : {}),
      ...(input.ts !== undefined ? { ts: input.ts } : {}),
    });
  }

  /** 工具结果（结构事件，同上；按 `toolCallId` 与原调用配对）。`output` 同样**不计大小全文**。 */
  pushToolResult(input: {
    toolCallId?: string;
    toolName?: string;
    text?: string;
    output?: string;
    ok?: boolean;
    locations?: string[];
    diff?: { path: string; oldText?: string; newText?: string };
    patch?: string;
    changeKind?: 'add' | 'modify' | 'delete';
    additions?: number;
    deletions?: number;
    ts?: number;
  }): void {
    const text = input.text ?? input.toolName;
    this.append({
      kind: 'tool_result',
      ...(text !== undefined ? { text } : {}),
      output: input.output,
      toolCallId: input.toolCallId,
      ok: input.ok !== false,
      ...(input.locations !== undefined ? { locations: input.locations } : {}),
      ...(input.diff !== undefined ? { diff: input.diff } : {}),
      ...(input.patch !== undefined ? { patch: input.patch } : {}),
      ...(input.changeKind !== undefined ? { changeKind: input.changeKind } : {}),
      ...(input.additions !== undefined ? { additions: input.additions } : {}),
      ...(input.deletions !== undefined ? { deletions: input.deletions } : {}),
      ...(input.ts !== undefined ? { ts: input.ts } : {}),
    });
  }

  /**
   * 清掉进度行的行源缓冲（工具调用打断正文时用 —— 否则下一条正文会从
   * **上一段**的末尾推导出陈旧的行）。
   */
  clearLineSource(): void {
    this.buf = '';
  }

  /**
   * 重置进度行与行源缓冲（轮询文件截断/inode 替换回卷时调用 ——
   * 清掉已推送的旧文件最后一行并取消未触发的节流定时器，避免旧行在新文件无新正文时残留在卡片上）。
   */
  resetLineState(): void {
    if (this.linePending) {
      clearTimeout(this.linePending);
      this.linePending = undefined;
    }
    this.buf = '';
    this.lineText = '';
    this.lineAt = 0;
  }

  /**
   * 就地修补一条**已存在**的工具条目（结果后到、状态翻转等）。
   * 按 `toolCallId` 查找 —— 调用方不持下标，故环形窗口移位不可能让它指错条目
   * （codex/opencode 曾各写一份同款的「下标平移」补丁）。
   * 返回是否命中。
   */
  patchTool(
    toolCallId: string,
    patch: {
      ok?: boolean;
      output?: string;
      text?: string;
      input?: string;
      toolKind?: string;
      toolName?: string;
      streaming?: boolean;
      locations?: string[];
      diff?: { path: string; oldText?: string; newText?: string };
      patch?: string;
      changeKind?: 'add' | 'modify' | 'delete';
      additions?: number;
      deletions?: number;
    },
  ): boolean {
    const idx = this.entries.findIndex((e) => e.kind === 'tool_call' && e.toolCallId === toolCallId);
    if (idx < 0) return false;
    const patched: SubagentTranscriptEntry = { ...this.entries[idx]! };
    if (patch.ok !== undefined) patched.ok = patch.ok;
    if (patch.output !== undefined) patched.output = patch.output; // 全文（调用方亦不再截断）
    if (patch.text !== undefined) patched.text = patch.text;
    if (patch.input !== undefined) patched.input = patch.input;
    if (patch.toolKind !== undefined) patched.toolKind = patch.toolKind;
    if (patch.toolName !== undefined) patched.toolName = patch.toolName;
    if (patch.streaming !== undefined) patched.streaming = patch.streaming;
    if (patch.locations !== undefined) patched.locations = patch.locations;
    if (patch.diff !== undefined) patched.diff = patch.diff;
    if (patch.patch !== undefined) patched.patch = patch.patch;
    if (patch.changeKind !== undefined) patched.changeKind = patch.changeKind;
    if (patch.additions !== undefined) patched.additions = patch.additions;
    if (patch.deletions !== undefined) patched.deletions = patch.deletions;
    this.entries[idx] = patched; // 写时复制（同上：不得追溯改写已下发的帧）
    // 修补的是历史条目（非 open 段）→ 立发，不等尾沿窗口。
    this.host.emit({ line: this.lineText, transcript: [patched] });
    return true;
  }

  /**
   * 追加一条父代理后续波次指令（Wave 2+ `user` 段落）：冲刷前段、清空行源并在转录流切出新回合。
   */
  pushUser(text: string, ts?: number): void {
    if (!text.trim()) return;
    this.clearLineSource();
    this.append({ kind: 'user', text, ...(ts !== undefined ? { ts } : {}) });
  }

  /**
   * 追加一条系统行（子代理自身压缩/告警）。`notice` 不参与正文续写：它前后都是
   * 独立条目，渲染层按系统行呈现，绝不并入相邻模型正文。
   */
  pushNotice(text: string, level?: 'info' | 'warning' | 'error', ts?: number): void {
    if (!text.trim()) return;
    this.append({
      kind: 'notice',
      text,
      ...(level !== undefined ? { noticeLevel: level } : {}),
      ...(ts !== undefined ? { ts } : {}),
    });
  }

  /** 进度行（窗口内只留最新一条，尾沿必发）。 */
  setLine(line: string, opts?: { force?: boolean }): void {
    this.lineText = cutDetachedText(line, SUBAGENT_LINE_MAX);
    const elapsed = Date.now() - this.lineAt;
    if (opts?.force || elapsed >= this.windowMs) this.emitLine();
    else if (!this.linePending) this.linePending = setTimeout(() => this.emitLine(), this.windowMs - elapsed);
  }

  /** 立即下发当前进度行并撤销在途定时器。 */
  private emitLine(): void {
    this.lineAt = Date.now();
    if (this.linePending) {
      clearTimeout(this.linePending);
      this.linePending = undefined;
    }
    this.host.emit({ line: this.lineText });
  }

  /**
   * 冲刷在途正文尾条 —— **现场读当前条目**再下发，**无条件**（与
   * `@shared/subagentTranscript` 的 `createTailCoalescer.flush()` 同语义：
   * 结构事件前一律重发一次尾条）。
   * 读闭包快照会把节流窗口内的中间态当尾条发出去、丢掉最新增量（四家重犯的坑）。
   */
  flush(): void {
    this.emitTail();
  }

  /**
   * **仅有未下发的续写时**才冲刷尾条 —— 供「关掉这条流但没东西要补」的路径用
   * （opencode 的 `releaseChild`：子会话释放时若没有待发变更就不该再补一刀，
   * 否则下游会多收一帧）。
   */
  flushIfDirty(): void {
    if (this.tailDirty) this.emitTail();
  }

  /** 尾条出口：现场读当前 open 条目并下发（正文物化成**当前全文**），随后清脏位。 */
  private emitTail(): void {
    this.tailDirty = false;
    const open = this.openEntry();
    if (!open) return;
    // 收敛点取一次全量：帧里的正文条目必须是**当前完整正文**（消息表按 seq 整体
    // 替换，发增量会丢前面的文本 —— `messageFold.mergeSubagentTranscript:151`）。
    // 物化成新对象，不改环形窗口里那条「只存本次增量」的条目。
    this.host.emit({ line: this.lineText, transcript: [{ ...open, text: this.openText }] });
  }

  /** 只停表，条目与其最新文本原样保留（回合尾 / 断连口径：卡不随回合销毁）。 */
  cancel(): void {
    this.coalescer.cancel();
    if (this.linePending) {
      clearTimeout(this.linePending);
      this.linePending = undefined;
    }
  }

  /** 终态释放内存：停表并清空已落入消息库的转录条目与全文缓存，避免长会话驻留 MB 级过程流。 */
  clear(): void {
    this.cancel();
    this.entries = [];
    this.openSeq = undefined;
    this.buf = '';
    this.openText = '';
    this.lineText = '';
    this.tailDirty = false;
  }

  /** 若尾沿进度行定时器仍在挂起，立即冲刷当前最新行（排空停表等收敛点用）。 */
  flushPendingLine(): void {
    if (this.linePending) this.emitLine();
  }

  /**
   * 终态：**先冲刷尾条再停表**（绝不丢最后一截）。此后调用方**不应**再 push
   *（卡已收；再 push 仍会 append 并重排节流器 —— 本类没有 closed 硬闸，靠调用方
   *  的"已收卡即不再喂帧"约定；2026-09-21 对抗评审指出旧注释「不再下发」与实现不符）。
   * 与 `cancel()` 的区别是语义：`close()` 表示这条流结束了，`cancel()` 只是
   * 把在途定时器撤掉（KAP 回合尾用 `cancel` —— 条目始终在转录里、卡跨回合不销毁，
   * 硬 flush 会重复下发）。
   */
  close(): void {
    this.coalescer.flush();
    // 进度行同理：窗口内最后一次 `setLine` 若还挂在定时器上，`cancel()` 会把它连同
    // 定时器一起丢掉（`lineText` 已更新但永不出站，与「绝不丢最后一截」矛盾）。
    // 只在**确有挂起**时补一刀，避免把没变过的行重复发一次。
    this.flushPendingLine();
    this.buf = '';
    this.cancel();
  }

  /** 追加条目：**先冲刷在途正文尾条再落新条目**（结构事件时序契约）。 */
  private append(entry: Omit<SubagentTranscriptEntry, 'seq' | 'ts'> & { ts?: number }): void {
    this.coalescer.flush();
    // 上一段正文**收笔**：把累积全文一次性写回它的条目（每段一次 O(n)，不是每 delta 一次）。
    this.sealOpenText();
    this.nextSeq += 1;
    const full: SubagentTranscriptEntry = { ...entry, seq: this.nextSeq, ts: entry.ts ?? Date.now() };
    this.entries.push(full);
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    // 工具调用 / 结果都打断正文续写（其后的 text 要另起一条）。
    const isBody = full.kind === 'text' || full.kind === 'think';
    this.openSeq = isBody ? full.seq : undefined;
    // 新正文段落 = 新的全文累积起点（首条条目的正文即首个 delta，逐字相等）。
    this.openText = isBody ? full.text ?? '' : '';
    this.host.emit({ line: this.lineText, transcript: [full] });
  }

  /** 段落**收笔**：把 `openText` 的累积全文一次性写回该条目（写时复制，绝不就地改 ——
   *  已下发的帧持的是旧对象引用，见 `pushBody` 的写时复制说明）。每段只做一次，
   *  故总写入量仍是线性；这样环形窗口里留下的任何正文条目都是**完整正文**。 */
  private sealOpenText(): void {
    const open = this.openEntry();
    if (!open || open.text === this.openText) return;
    const idx = this.entries.indexOf(open);
    if (idx < 0) return;
    this.entries[idx] = { ...open, text: this.openText } as SubagentTranscriptEntry;
  }

  /** 进行中的 text/think 条目（按 seq 身份找，不缓存下标）。 */
  private openEntry(): (SubagentTranscriptEntry & { text?: string }) | undefined {
    if (this.openSeq === undefined) return undefined;
    return this.entries.find((e) => e.seq === this.openSeq) as
      | (SubagentTranscriptEntry & { text?: string })
      | undefined;
  }

  /** 正文续写走尾沿节流（窗口内合并，回调现场读条目）。 */
  private schedule(): void {
    this.coalescer.schedule();
  }
}
