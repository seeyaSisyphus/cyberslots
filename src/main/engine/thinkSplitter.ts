/**
 * Streaming splitter for models that inline their reasoning as
 * `<think>…</think>` inside normal content (observed with MiniMax-M3
 * over chat completions — see docs/phase0-findings.md).
 *
 * Feed it text deltas; it re-emits them classified as `text` or
 * `thinking`, handling tags split across chunk boundaries.
 *
 * 2026-09-18 加固（真实事故：omp / `google-antigravity/gemini-3.8-flash` 会话
 * 「对话标题生成」两段回答都断在半句，剩余内容躲进折叠思考块）：旧实现是纯字符串
 * 扫描 —— 正文里只要出现 `<think>` 就吞掉标签并把其后**全部**内容改判为 thinking。
 * 该会话模型正在讨论 titleGen 的 `<think>` 清洗逻辑，用行内代码写了 `` `<think>` ``：
 * 标签被当真标签吃掉（原文 `…仅移除了 \`<think>\` 标签和引号` 变成 text 段
 * `…仅移除了 \`` + thinking 段 `` \` 标签和引号… ``），且那段正文里没有 `</think>`
 * 永不回切 —— 落库即错分，桌面端与手机端同时受害（含 `SessionManager.turnText`
 * 的赛马产物交接）。
 *
 * 判定口径（刻意不对称，按「错判的代价」排优先级）：
 *  - **误判进 thinking 的代价 = 可见正文被吞进折叠块**（本次事故）；**误判成字面
 *    文本的代价 = 多显示一段推理 + 一个可见标签**。所以开标签从紧、闭标签从宽。
 *  - 开标签（`<think>` / `<thinking>`，见文末 2026-10-30 加固）：必须（a）不在围栏
 *    代码块内，（b）位于行首且此前只有 ≤3 空格/制表（对齐 CommonMark 缩进代码块
 *    边界）。真实内联推理的开标签总在内容起始处（MiniMax 形态 = 位置 0，天然满足
 *    行首）；正文里夹带/引用的标签保持可见。
 *  - 闭标签（`</think>` / `</thinking>`）：只要当前处于 thinking 态就生效，**不受围栏
 *    与位置约束** —— 模型在推理里写了未闭合代码块再收闭标签时，闭标签若被代码上下文
 *    挡掉，其后整段正文会重演「被吞进 thinking」，正是本次事故的同源故障。
 *  - 围栏代码块（行首 ≥3 反引号/波浪线开栏；同字符、长度 ≥ 开栏长度、本行余下
 *    全空白才闭栏）：块内开标签一律字面 —— 模型在代码块里写示例
 *    `if (s.includes('<think>'))` 或把标签单独放一行时，不得被当成推理开关。
 *  - 刻意不做行内代码（`` `…` ``）状态跟踪：开标签已要求行首，同行行内代码必然在
 *    标签之前（否则不叫行首），该状态对开标签是死代码；闭标签从宽也不受它约束。
 *    残留差异仅「跨行行内代码」这一 CommonMark 允许的极端形态（第 1 行落单反引号、
 *    第 2 行行首标签），方向是多显示，可接受。
 *  - 围栏判定与渲染层（src/shared/mdFence.ts 的 FENCE_LINE_RE + hasUnclosedFence）
 *    对齐到「不会在危险方向分叉」：开栏「反引号围栏的 info string 不得再含反引号」
 *    与「本行含内部裸 \r 则整行拒认」用同一套「先按围栏挂上、本行再见证据撤销」机制
 *    （见 `openerLine`）；闭栏「同字符 + 长度 ≥ 开栏 + 本行余下全空白（只容忍紧邻行尾
 *    的单个 \r）」按 mdFence 口径实现。若两处口径分叉成「本分流器认为不在围栏内、
 *    渲染器认为在围栏内」，本分流器就会去认渲染层当代码显示的标签（正文被吞）。
 *    单测有口径安全断言：对固定语料与随机语料的**每个行边界前缀**与
 *    `hasUnclosedFence` 比对，绝不允许出现该方向的分叉。
 * 流式安全：尾部「可能不完整 token」（标签前缀、待定围栏行）hold 到下次 push /
 * flush 重扫；**hold 住的字符对状态机完全透明**（状态只对已 emit 前缀推进），因此
 * 任意分片方式与整体喂入等价（单测对全部切点断言）。
 *
 * 2026-10-30 加固（真机：opencode + `qoder/Cantus 400K`，会话 579dae67）：模型把整段
 * 推理写成**普通 text part**，用的却是长拼写 `<thinking>…</thinking>`（同一条 message
 * 另有一条正常 reasoning part）。旧实现只认 `<think>`，整块推理原样进正文，桌面端与
 * 手机端同时可见。故标签族扩为 `think` / `thinking` 两种拼写 —— 开标签的「行首 +
 * 围栏外」约束、闭标签从宽、大小写敏感口径**全部不变**：放宽的只是拼写，不是位置；
 * 未观测到的拼写不纳入，避免凭空扩大「可见正文被吞进折叠块」的面。
 */

/** 内联推理开标签族（长拼写在前；长短互不为真前缀，整串匹配无歧义）。 */
const OPEN_TAGS = ['<thinking>', '<think>'] as const;
/** 内联推理闭标签族（思考态内不受围栏与位置约束，口径同开标签）。 */
const CLOSE_TAGS = ['</thinking>', '</think>'] as const;

/** 行首前导 ≤3 空格才可能是围栏行（≥4 = CommonMark 缩进代码块；制表符记 4 列）。 */
const MAX_INDENT = 3;
/** 围栏最少同字符数（反引号或波浪线）。 */
const MIN_FENCE = 3;

const CH_TAB = 9;
const CH_NL = 10;
const CH_CR = 13;
const CH_SPACE = 32;
const CH_LT = 60;
const CH_TICK = 96;
const CH_TILDE = 126;

/** 围栏行余下部分的三态：行尾（闭栏成立）/ 有内容（块内内容）/ 待定（缓冲区用尽）。 */
type TailState = 'line-end' | 'content' | 'pending';

export type SplitPart = { kind: 'text' | 'thinking'; text: string };

export class ThinkSplitter {
  private inThink = false;
  /** 尾巴暂存：可能是「不完整 token」（标签前缀 / 待定围栏行）。 */
  private pending = '';
  /** 围栏代码块的开栏记号（字符码 + 长度），null = 不在围栏内。 */
  private fence: { ch: number; len: number } | null = null;
  /** 刚挂上的反引号围栏是否还在「本行 info 校验窗口」内（本行再出现反引号则撤销开栏）。 */
  private openerLine = false;
  /** 本行是否还只有前导空白（行首开标签判定用）。 */
  private lineStart = true;
  /** 本行已消费的前导空白数（制表符记 4）；lineStart 为假后不再有意义。 */
  private indent = 0;

  push(delta: string): SplitPart[] {
    const buf = this.pending + delta;
    this.pending = '';
    const out: SplitPart[] = [];
    let seg = 0; // 尚未定级的文本段起点（定级点 = 标签位置）
    let i = 0;
    while (i < buf.length) {
      // 尾部可能还缺字符才能定性 → 留到下次 push 重扫（不重复输出、不丢字）。
      if (this.holdLen(buf, i) > 0) break;
      const ch = buf.charCodeAt(i);
      // 行首围栏行：run < 3 或非行首的落到下方通用分支。
      if (this.lineStart && this.indent <= MAX_INDENT && (ch === CH_TICK || ch === CH_TILDE)) {
        const end = runEnd(buf, i, ch);
        const run = end - i;
        if (run >= MIN_FENCE) {
          if (!this.fence) {
            this.fence = { ch, len: run };
            // 开栏行的 info 校验窗口（对齐 mdFence 的 FENCE_LINE_RE）：两种围栏都开窗口
            // —— 反引号围栏的 info 不得再含反引号；**任何**围栏行的 info 里出现内部裸 \r
            // 都让整行不成立（`. 不匹配 \r`）。旧实现只给反引号开窗口，导致 `~~~…\r\r`
            // 这类行分流器认作围栏、渲染层不认，后续闭栏随之错位（契约 473 的危险方向：
            // 分流器认为不在围栏内、渲染层认为在围栏内 → 正文被吞）。先按围栏挂上，
            // 本行后续见证据再撤销 —— 不 hold 整行，故无流式延迟。
            this.openerLine = true;
          } else if (this.fence.ch === ch && run >= this.fence.len && tailState(buf, end) === 'line-end') {
            // 闭栏：同字符 + 长度不短于开栏 + 本行余下全空白（"``` " 不算闭栏）。
            this.fence = null;
          }
          this.consumeNonSpace();
          i = end;
          continue;
        }
      }
      if (ch === CH_LT) {
        // 开标签：不在围栏内 + 行首；闭标签：只要处于 thinking 态（不受围栏/位置约束）。
        const tags = this.inThink ? CLOSE_TAGS : OPEN_TAGS;
        const tag = matchTag(buf, i, tags);
        if (tag !== null && (this.inThink || (!this.fence && this.atLineStart()))) {
          if (i > seg) pushPart(out, this.inThink ? 'thinking' : 'text', buf.slice(seg, i));
          this.inThink = !this.inThink;
          i += tag.length; // 标签字符按既有语义吞掉（不进正文）
          seg = i;
          this.consumeNonSpace();
          continue;
        }
      }
      if (this.openerLine) {
        // 开栏行的校验窗口（对齐 mdFence 的 FENCE_LINE_RE）：本行出现（a）反引号
        // —— 反引号围栏的 info string 不许再含反引号；（b）非行尾的裸 \r —— 该正则用
        // `.` 配 info，而 `.` 不匹配 \r，故含内部 \r 的整行被拒认 —— 都撤销开栏。
        // 只做「先挂上、再见证据撤销」，不 hold 整行，故无流式延迟（窗口内状态被临时
        // 置为「在围栏内」不改变输出：开标签要求行首、同行不可能；闭标签不受围栏约束）。
        const bareCr = ch === CH_CR && buf.charCodeAt(i + 1) !== CH_NL;
        if (bareCr || (ch === CH_TICK && this.fence?.ch === CH_TICK)) {
          this.fence = null;
          this.openerLine = false;
          this.consumeNonSpace();
          i++;
          continue;
        }
      }
      if (ch === CH_NL) {
        this.lineStart = true;
        this.indent = 0;
        this.openerLine = false; // 开栏行结束，info 校验窗口关闭
        i++;
        continue;
      }
      if (ch === CH_SPACE || ch === CH_TAB) {
        // 只统计行首缩进：行首开标签与围栏行都以 ≤3 空格内缩进为前提。
        if (this.lineStart) this.indent += ch === CH_TAB ? 4 : 1;
        i++;
        continue;
      }
      this.consumeNonSpace();
      i++;
    }
    if (i > seg) pushPart(out, this.inThink ? 'thinking' : 'text', buf.slice(seg, i));
    this.pending = buf.slice(i);
    return out;
  }

  /** Flush any held-back tail as literal text at stream end（不改状态）。 */
  flush(): SplitPart[] {
    if (!this.pending) return [];
    const part: SplitPart = { kind: this.inThink ? 'thinking' : 'text', text: this.pending };
    this.pending = '';
    return [part];
  }

  reset(): void {
    this.inThink = false;
    this.pending = '';
    this.fence = null;
    this.openerLine = false;
    this.lineStart = true;
    this.indent = 0;
  }

  /** 开标签位置约束：行首，且此前只有 ≤3 个空格/制表（≥4 = 缩进代码块）。 */
  private atLineStart(): boolean {
    return this.lineStart && this.indent <= MAX_INDENT;
  }

  private consumeNonSpace(): void {
    this.lineStart = false;
    this.indent = 0;
  }

  /** 尾部需要 hold 的字符数（0 = 可立即定级）。只判「不完整 token」，run 起点 O(run)。 */
  private holdLen(buf: string, i: number): number {
    const ch = buf.charCodeAt(i);
    if (ch === CH_LT && (this.inThink || (!this.fence && this.atLineStart()))) {
      // 标签前缀：只有「还短于标签且能补全成某一拼写」才值得 hold（完整标签当场定级）。
      const rest = buf.length - i;
      const tail = buf.slice(i);
      for (const tag of this.inThink ? CLOSE_TAGS : OPEN_TAGS) {
        if (rest < tag.length && tag.startsWith(tail)) return rest;
      }
      return 0;
    }
    if (this.openerLine && ch === CH_CR && i + 1 >= buf.length) {
      // 开栏校验窗口内的行尾 \r：下一字符是 \n（CRLF，合规）还是别的（内部裸 \r，撤销）
      // 未定 → hold 这一字符，防 CRLF 被分片切开时误判成内部裸 \r。
      return 1;
    }
    if (ch === CH_TICK || ch === CH_TILDE) {
      if (!this.lineStart || this.indent > MAX_INDENT) return 0; // 非行首不可能是围栏行
      const end = runEnd(buf, i, ch);
      if (end === buf.length) return end - i; // run 未完 → 长度未定（≥3 才是围栏）
      const run = end - i;
      if (run < MIN_FENCE) return 0;
      // 候选闭栏：本行余下必须全空白才算闭栏 → 扫到行尾或非空白才能定性。
      if (this.fence && this.fence.ch === ch && run >= this.fence.len && tailState(buf, end) === 'pending') {
        return buf.length - i;
      }
      return 0;
    }
    return 0;
  }
}

/** 从 `i` 起同字符 run 的结束下标。 */
function runEnd(buf: string, i: number, ch: number): number {
  let j = i;
  while (j < buf.length && buf.charCodeAt(j) === ch) j++;
  return j;
}

/** 从 `i` 起匹配标签族（整串匹配；长短拼写互不为真前缀，命中即唯一）。 */
function matchTag(buf: string, i: number, tags: readonly string[]): string | null {
  for (const tag of tags) if (buf.startsWith(tag, i)) return tag;
  return null;
}

/** 围栏行从 `end` 起的余下部分：行尾 / 有内容 / 缓冲区用尽待定。 */
function tailState(buf: string, end: number): TailState {
  let k = end;
  while (k < buf.length) {
    const c = buf.charCodeAt(k);
    if (c === CH_NL) return 'line-end';
    if (c === CH_CR) {
      // 只容忍紧邻行尾的单个 \r（CRLF）：mdFence 用 `.` 配 info，内部 \r 会让整行不匹配。
      if (k + 1 >= buf.length) return 'pending';
      return buf.charCodeAt(k + 1) === CH_NL ? 'line-end' : 'content';
    }
    if (c !== CH_SPACE && c !== CH_TAB) return 'content';
    k++;
  }
  return 'pending';
}

/** 同 kind 相邻段就地合并，保证输出顺序与原文一致。 */
function pushPart(out: SplitPart[], kind: SplitPart['kind'], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ kind, text });
}
