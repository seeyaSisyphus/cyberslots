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
 *   · 环形上限、单条正文上限、进度行上限与 300ms 尾沿窗口都在构造时定死。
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
import {
  createTailCoalescer,
  SUBAGENT_TRANSCRIPT_TEXT_MAX,
  truncateMiddle,
  type TailCoalescer,
} from '@shared/subagentTranscript';

/** 环形窗口上限（条目数）—— 防 payload 与落盘膨胀。 */
export const SUBAGENT_TRANSCRIPT_MAX = 400;
/** 进度行上限（字符）。 */
export const SUBAGENT_LINE_MAX = 160;
/** 取末行用的正文尾缓冲上限（字符）。 */
export const SUBAGENT_BUF_TAIL = 2000;
/** 正文续写的尾沿节流窗口（ms）。 */
export const SUBAGENT_PROGRESS_THROTTLE_MS = 300;

/** 工具入参 / 输出的转录正文上限**由调用方先截**：`pushToolCall` / `pushToolResult`
 *  收的是**已截断**的文本，本模块不再动它（本模块只定条目数/行宽/尾缓冲/节流）。
 *  上限常量在 `@shared/subagentTranscript`（`SUBAGENT_TRANSCRIPT_ARG_MAX` /
 *  `_OUTPUT_MAX`）—— 2026-09-21 收敛：四家此前各写一份，值却完全相同
 *  （入参 2000 / 输出 4000、同为 `truncateMiddle`），旧注释「口径互不相同」与代码不符。 */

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
 * 单个子代理的过程流。每条过程流一个实例（适配器的 `SubagentView` 字段）。
 */
export class SubagentStream {
  /** 环形窗口内的条目（seq 单调递增）。 */
  private entries: SubagentTranscriptEntry[] = [];
  /** 下一条目的 seq。 */
  private nextSeq = 0;
  /** 进行中的 text/think 条目**身份**（不是下标 —— 窗口移位后下标会失效）。 */
  private openSeq: number | undefined;
  /** 正文尾缓冲（取末行作进度行）。 */
  private buf = '';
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
    this.coalescer = createTailCoalescer(this.windowMs, () => this.emitTail());
  }

  private get windowMs(): number {
    return this.opts.windowMs ?? SUBAGENT_PROGRESS_THROTTLE_MS;
  }

  private get max(): number {
    return this.opts.max ?? SUBAGENT_TRANSCRIPT_MAX;
  }

  /** 当前进度行（终态收卡时随摘要带上）。 */
  get line(): string {
    return this.lineText;
  }

  /** 窗口内条目的**只读快照**（浅拷贝数组：调用方持引用期间后续推送不会改变它；
   *  元素本身仍与内部同引用 —— 需要改条目请走 `patchTool`，那会写时复制并下发）。 */
  get transcript(): readonly SubagentTranscriptEntry[] {
    return [...this.entries];
  }

  /**
   * 追加正文（**非 delta 增量**：适配器传本段的增量文本）。
   * `line: false` = 不做自动行推导（行源由调用方 `setLine` 提供，opencode 口径）。
   */
  pushText(delta: string, opts?: { line?: string | false; kind?: 'text' | 'think' }): void {
    this.pushBody(delta, opts?.kind ?? 'text', opts?.line);
  }

  /** 追加思考（同 `pushText`，条目 kind = think）。 */
  pushThink(delta: string, opts?: { line?: string | false }): void {
    this.pushBody(delta, 'think', opts?.line);
  }

  private pushBody(delta: string, kind: 'text' | 'think', lineOpt: string | false | undefined): void {
    if (!delta) return;
    // 进度行源：正文尾缓冲的末行（claude/codex/KAP 口径）。
    this.buf = (this.buf + delta).slice(-SUBAGENT_BUF_TAIL);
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
      // 同 kind 相邻段**续写同一条目**（seq 不变）：全文重发（渲染层按 seq 整体替换），
      // 单条正文封顶走截断（头 + … + 尾）。
      //
      // **写时复制**，不就地改：已下发的帧持有的是同一个对象引用，就地改会让
      // 历史帧被后续增量**追溯改写**（四家原实现都是 `transcript[i] = {...prev, text}`
      // 的替换写法，KAP 的 A 级判据 `:732-753` 正钉着这条）。
      const idx = this.entries.indexOf(open);
      this.entries[idx] = {
        ...open,
        text: truncateMiddle(`${open.text ?? ''}${delta}`, SUBAGENT_TRANSCRIPT_TEXT_MAX),
      } as SubagentTranscriptEntry;
      this.tailDirty = true;
      this.schedule();
    } else {
      this.append({ kind, text: truncateMiddle(delta, SUBAGENT_TRANSCRIPT_TEXT_MAX) });
    }
  }

  /**
   * 工具调用（结构事件：先冲刷在途正文尾条再落新条目）。
   * `input`（入参原文）与 `text`（条目正文，默认 = 工具名）须由调用方**先截断**。
   */
  pushToolCall(input: {
    toolCallId?: string;
    toolName?: string;
    text?: string;
    /** 工具入参 JSON 原文（已按该引擎的上限截断）。 */
    input?: string;
    toolKind?: string;
  }): void {
    // **有值才建键**（与 `toolCard` 同一条纪律）：`text` 缺省时若写死 `''`，
    // 会给原本没有该键的引擎凭空加一个空 `text`。
    const text = input.text ?? input.toolName;
    this.append({
      kind: 'tool_call',
      ...(text !== undefined ? { text } : {}),
      input: input.input,
      toolCallId: input.toolCallId,
      toolKind: input.toolKind,
    });
  }

  /** 工具结果（结构事件，同上；按 `toolCallId` 与原调用配对）。`output` 同样须先截断。 */
  pushToolResult(input: {
    toolCallId?: string;
    toolName?: string;
    text?: string;
    output?: string;
    ok?: boolean;
  }): void {
    const text = input.text ?? input.toolName;
    this.append({
      kind: 'tool_result',
      ...(text !== undefined ? { text } : {}),
      output: input.output,
      toolCallId: input.toolCallId,
      ok: input.ok !== false,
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
   * 就地修补一条**已存在**的工具条目（结果后到、状态翻转等）。
   * 按 `toolCallId` 查找 —— 调用方不持下标，故环形窗口移位不可能让它指错条目
   * （codex/opencode 曾各写一份同款的「下标平移」补丁）。
   * 返回是否命中。
   */
  patchTool(toolCallId: string, patch: { ok?: boolean; output?: string; text?: string }): boolean {
    const idx = this.entries.findIndex((e) => e.toolCallId === toolCallId);
    if (idx < 0) return false;
    const patched: SubagentTranscriptEntry = { ...this.entries[idx]! };
    if (patch.ok !== undefined) patched.ok = patch.ok;
    if (patch.output !== undefined) patched.output = patch.output; // 已由调用方按本引擎上限截断
    if (patch.text !== undefined) patched.text = patch.text;
    this.entries[idx] = patched; // 写时复制（同上：不得追溯改写已下发的帧）
    // 修补的是历史条目（非 open 段）→ 立发，不等尾沿窗口。
    this.host.emit({ line: this.lineText, transcript: [patched] });
    return true;
  }

  /** 进度行（窗口内只留最新一条，尾沿必发）。 */
  setLine(line: string, opts?: { force?: boolean }): void {
    this.lineText = line.slice(0, SUBAGENT_LINE_MAX);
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

  /** 尾条出口：现场读当前 open 条目并下发，随后清脏位。 */
  private emitTail(): void {
    this.tailDirty = false;
    const open = this.openEntry();
    if (open) this.host.emit({ line: this.lineText, transcript: [open] });
  }

  /** 只停表，条目与其最新文本原样保留（回合尾 / 断连口径：卡不随回合销毁）。 */
  cancel(): void {
    this.coalescer.cancel();
    if (this.linePending) {
      clearTimeout(this.linePending);
      this.linePending = undefined;
    }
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
    if (this.linePending) this.emitLine();
    this.cancel();
  }

  /** 追加条目：**先冲刷在途正文尾条再落新条目**（结构事件时序契约）。 */
  private append(entry: Omit<SubagentTranscriptEntry, 'seq' | 'ts'>): void {
    this.coalescer.flush();
    this.nextSeq += 1;
    const full: SubagentTranscriptEntry = { ...entry, seq: this.nextSeq, ts: Date.now() };
    this.entries.push(full);
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    // 工具调用 / 结果都打断正文续写（其后的 text 要另起一条）。
    this.openSeq = full.kind === 'text' || full.kind === 'think' ? full.seq : undefined;
    this.host.emit({ line: this.lineText, transcript: [full] });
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
