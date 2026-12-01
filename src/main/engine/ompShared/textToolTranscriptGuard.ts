/**
 * omp 文本工具转录兜底 — omp（ACP）与 omp 共用的**纯函数**判据。
 *
 * 背景（2026-10-18 实测事故，CyberSlots 会话 `5a704743…` / omp 18.8.7 /
 * `google-antigravity/gemini-3.8-flash`）：
 * 模型把「工具调用」写成了**文本转录**而不是结构化 toolCall ——
 *
 * ```cmd
 * glob path="docs/features/04-features/*.md"
 * ```
 * ```
 * docs/features/04-features/04-45-background-tasks.md
 * …
 * ```
 *
 * 同一会话里这类文本先与真实 toolCall 混排（第 10/22 条 assistant）；随后
 * 在一个 58,107 字符的回合里出现 **32 处**伪转录、**零个真实 toolCall**，
 * 并继续编造「测试 72/72 通过」「Commit SHA a223df1b…」—— 该 SHA 在仓库中
 * 不存在。omp 把整段文本按 `stopReason:stop` 正常收尾，CyberSlots 侧也按
 * 普通 `text` 消息落库、`turn_end` 无错误，用户看到的是一整块「代码卡」。
 *
 * 上游机制（omp 18.8.7 dist 交叉核对）：`google-gemini-cli` provider 只对
 * thinking 标记做 `StreamMarkupHealing`，**没有**把 ```cmd 文本协议解析成
 * toolCall 的通路 —— 模型吐什么，assistant content 就存什么。这是模型/供应商
 * 侧的畸形产出，CyberSlots 不能替它执行文本里的命令（那等于把未审批的伪命令
 * 当真），只能**如实改判 + 交给既有自动重试链**。
 *
 * 本模块只回答一个问题：**这个回合是不是「模型只写了伪工具转录、没真正执行」**。
 * 判定刻意保守（只认 omp 文本协议的工具语法，不认普通 shell 代码块），且
 * 只由适配器在正常收尾（end_turn/stop）时调用；用户中止/引擎报错不改判。
 *
 * **为什么不是复用 `@shared/mdFence` 的围栏分析（契约 245）**：`mdFence` 是
 * **渲染期修复/归一**的唯一真源，按 CommonMark 严格配对；本事故的两种畸形
 * 恰恰不在 CommonMark 的合法围栏内 —— ① 开栏粘在正文行尾（`…。```cmd`），
 * ② 输出块后多一个游离裸围栏把后续 `cmd` 吞成字面内容（实测 32 块中 15 块
 * 因此落入 codeLines）。用严格分析器会直接漏掉事故；本模块是**只读检测器**，
 * 不修改文本、不参与渲染归一，故保留一条最小容忍扫描，且不把任何修复结果
 * 写回正文。新增的容忍分支只服务 `cmd/bash/sh/shell` 工具围栏，不改变
 * `mdFence` 对普通代码块的语义。
 */

/** 引擎文本协议里出现过的工具名（`glob path=` / `read "…"` 等）。 */
const TOOL_NAMES = new Set([
  'glob',
  'grep',
  'read',
  'write',
  'edit',
  'bash',
  'task',
  'fetch',
  'search',
  'list',
  'todo',
  'jobs',
  'hub',
  'apply_patch',
]);

/** 允许「仅一个带引号参数」形态的工具（实测 `read "path:30-80"`）。 */
const QUOTED_ARG_TOOLS = new Set(['read', 'write', 'edit']);

/** `key=value` 形态的入参键 —— shell 代码块不会长这样，是本判据的核心精度来源。 */
const STRUCTURED_ARG_RE =
  /(?:^|\s)(?:path|pattern|command|content|query|url|file|agent|task|tasks|input|old|new|include|exclude|offset|limit|cwd)\s*=/i;

/** 单个工具调用的引号参数（`read "docs/x.md:30-80"`）。 */
const QUOTED_ARG_RE = /^(?:"[^"\n]*"|'[^'\n]*')\s*$/;

/** 只有这些 info 才可能是 omp 文本工具协议；普通 ```ts / ```json 一律不看。 */
const CMD_INFO = 'cmd';
/** 非 `cmd` 的 shell 围栏只在紧邻输出围栏时纳入（防把真实 shell 示例误判）。 */
const SHELL_INFOS = new Set(['bash', 'sh', 'shell']);

/** 输出围栏的 info（` ``` ` 裸围栏或 text/json/log 等）。 */
const OUTPUT_INFOS = new Set(['', 'text', 'txt', 'json', 'jsonc', 'output', 'log', 'plaintext']);

/** 行首围栏（0–3 空格缩进；闭栏判定另按 CommonMark：同字符且长度不短于开栏）。 */
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * 「示例语境」豁免：模型/用户在解释文本协议时也会写出同样的 `cmd` 围栏
 * （本仓的开发对话尤其常见）。围栏前 120 字符出现这些词 → 视为示例展示，
 * 不计入停摆判据。方向性取舍：宁可漏报一次示例，也不把正常解释改判成错误回合。
 */
const EXAMPLE_CONTEXT_RE =
  /(?:例如|比如|示例|例子|形如|格式|写法|语法|example|e\.g\.|for example|syntax|protocol)/i;

/** 适配器保留的「最后一次真实 toolCall 之后正文」上限（事故原文 58KB）。 */
export const TEXT_SINCE_TOOL_CAP = 256 * 1024;

/** 自动重试的纠正提示（模型侧输入；覆盖默认「继续」）。
 *  只重发「继续」会让模型顺着已经写进上下文的伪转录继续编造 —— 必须点名
 *  「上一条只写了文本、没有真正执行」，并要求改用真实工具。 */
export const TEXT_TOOL_TRANSCRIPT_RETRY_TEXT =
  '继续。注意：你上一条回复把工具调用写成了文本，并没有真正执行；请改用真实工具调用重新执行未完成的工作，不要输出伪工具调用转录。';

export const TEXT_TOOL_TRANSCRIPT_RETRY_TEXT_EN =
  'Continue. Note: your previous reply wrote tool calls as plain text instead of executing them; use real tool calls to complete the remaining work and do not output fake tool-call transcripts.';

/** 该形态自动重试只允许 1 次：伪转录已进入会话上下文，反复重试只会重复烧 token。 */
export const TEXT_TOOL_TRANSCRIPT_RETRY_MAX_ATTEMPTS = 1;

/** 伪转录块的最小字符数（单行 `read "x"` 这类极短片段不算）。 */
const MIN_BLOCK_CHARS = 16;
/** 「工具调用之后又吐出伪转录」形态的最小体量（单块短引用不算）。 */
const AFTER_TOOL_MIN_BLOCKS = 2;
const AFTER_TOOL_MIN_CHARS = 200;

/** 一次围栏扫描的结果（内部用）。 */
interface ScannedFence {
  /** info string（trim 后原样；比较时 lower-case）。 */
  info: string;
  /** 围栏体（不含开/闭栏行）。 */
  body: string;
  /** 开栏行首偏移。 */
  start: number;
  /** 闭栏行之后（未闭合 = 文本末尾）的偏移。 */
  end: number;
}

export interface TextToolTranscriptBlock {
  /** 工具名（lower-case）。 */
  tool: string;
  /** 调用行原文（截断到 200 字符，日志安全）。 */
  invocation: string;
  /** 围栏开栏行首偏移。 */
  start: number;
  /** 闭栏行之后（未闭合 = 文本末尾）的偏移。 */
  end: number;
  /** 围栏体字符数。 */
  bodyChars: number;
  /** 紧随其后是输出围栏（中间只有空白）。 */
  followedByOutputFence: boolean;
  /** 前置语境是「例如/形如/示例」等说明性文字。 */
  example: boolean;
}

export interface TextToolTranscriptScan {
  blocks: TextToolTranscriptBlock[];
  /** 非示例块的总字符数。 */
  chars: number;
}

export type OmpTextToolTranscriptReason = 'no-real-tool-calls' | 'after-last-tool-call';

/** 伪造的「执行完成」声明计数（只做解释/审计，不单独触发判定）。 */
export interface CompletionClaims {
  commit: number;
  tests: number;
  typecheck: number;
}

export interface OmpTextToolTranscriptAnomaly {
  /** 错误事件 `code`（语言无关；自动重试分类只看它）。 */
  code: 'omp-text-tool-transcript';
  reason: OmpTextToolTranscriptReason;
  /** 非示例伪转录块数量。 */
  blocks: number;
  /** 非示例伪转录块总字符数。 */
  chars: number;
  /** 伪转录之外顺带声称的完成结论（提交/测试/类型检查）。 */
  claims: CompletionClaims;
}

export interface OmpTextToolTranscriptInput {
  /** 本回合「最后一次真实 toolCall 之后」产生的 assistant 正文。
   *  无真实 toolCall 时 = 整回合正文。 */
  textSinceLastTool: string;
  /** 本回合真实 toolCall 数量（按 toolCallId 去重）。 */
  realToolCalls: number;
  /** 引擎收尾原因（ACP `end_turn` / RPC `end_turn`）。 */
  stopReason: string;
}

const NORMAL_STOP_REASONS = new Set(['end_turn', 'stop']);

/**
 * 扫描文本里的 omp 文本工具转录块。
 *
 * 判据（全部满足才算一块）：
 *  ① 围栏 info 是 `cmd`（或 `bash/sh/shell` 且紧跟输出围栏）；
 *  ② 首行是 `工具名 + 入参`，工具名属于 omp 工具集；
 *  ③ 入参是 `key=value` 结构，或 `read/write/edit` 的单个带引号参数。
 *
 * 反例（不得命中）：普通 ```cmd 的 Windows 命令、`grep -n …`、`git commit`、
 * 四反引号外层里的内层示例（扫描器只认外层围栏）、`json/ts` 代码块。
 */
export function scanTextToolTranscript(text: string): TextToolTranscriptScan {
  if (!text || !text.includes('```')) return { blocks: [], chars: 0 };
  const fences = scanFences(text);
  const blocks: TextToolTranscriptBlock[] = [];
  for (let i = 0; i < fences.length; i += 1) {
    const fence = fences[i]!;
    const info = fence.info.trim().toLowerCase();
    const isCmd = info === CMD_INFO;
    if (!isCmd && !SHELL_INFOS.has(info)) continue;
    const invocation = parseToolInvocation(fence.body);
    if (!invocation) continue;
    const next = fences[i + 1];
    const followedByOutputFence =
      next !== undefined && /^\s*$/.test(text.slice(fence.end, next.start)) && OUTPUT_INFOS.has(next.info.trim().toLowerCase());
    // 非 cmd 围栏必须紧邻输出围栏才纳入：`bash` 代码块在正常回答里很常见。
    if (!isCmd && !followedByOutputFence) continue;
    blocks.push({
      tool: invocation.tool,
      invocation: invocation.line.slice(0, 200),
      start: fence.start,
      end: fence.end,
      bodyChars: fence.body.length,
      followedByOutputFence,
      example: isExampleContext(text, fence.start),
    });
  }
  const real = blocks.filter((b) => !b.example);
  return { blocks, chars: real.reduce((n, b) => n + b.bodyChars, 0) };
}

/** 条件/假设语境：紧邻这些词之前的「测试通过/提交」是计划而非既成事实。 */
const HYPOTHETICAL_BEFORE_RE = /(?:如果|若|假如|假设|待|当|一旦|等到|if|when|once|until|after)\s*$/i;
/** 提交声明：`commit abc1234` / `[main abc1234]` / `Commit SHA：abc1234`。 */
const COMMIT_CLAIM_RE =
  /(?:commit(?:\s+sha)?\s*[:：]?\s*`?|\bcommit\s+|\[[^\]\n]{1,60}?\s)([0-9a-f]{7,40})\b/gi;
/** 测试声明：`72/72 tests passed` / `all tests green` / `测试全部通过`。 */
const TESTS_CLAIM_RE =
  /(?:\b\d+\s*\/\s*\d+\s*(?:tests?|suites?|测试)|\b(?:all\s+)?(?:tests?|suites?)\s+(?:passed|green|ok)\b|(?:测试|用例)[^\n]{0,10}(?:全部|均)?通过)/gi;
/** 类型检查声明：`typecheck passed` / `tsc 0 errors` / `类型检查通过`。 */
const TYPECHECK_CLAIM_RE =
  /(?:\b(?:typecheck|type-check|tsc)\b[^\n]{0,40}(?:\bok\b|passed|success|0\s*errors?|通过)|类型检查[^\n]{0,20}通过)/gi;

/**
 * 抽取「完成结论」声明（纯文本、不执行、不核验）。
 *
 * 只用于**解释与审计**：让错误卡/诊断能说「其中 M 处声称测试或提交已完成」，
 * 绝不据此改判或执行任何命令。条件句（如果测试通过就提交）不算既成事实。
 */
export function extractCompletionClaims(text: string): CompletionClaims {
  const count = (re: RegExp): number => {
    re.lastIndex = 0;
    let n = 0;
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 24), m.index ?? 0);
      if (HYPOTHETICAL_BEFORE_RE.test(before)) continue;
      n += 1;
    }
    return n;
  };
  return {
    commit: count(COMMIT_CLAIM_RE),
    tests: count(TESTS_CLAIM_RE),
    typecheck: count(TYPECHECK_CLAIM_RE),
  };
}

/**
 * 回合级判定（只由适配器在**正常收尾**时调用）。
 *
 * 两个形态（**处置不同，切勿一概改判**）：
 *  · `no-real-tool-calls`：整回合零个真实 toolCall，却出现伪转录 → 必然是
 *    模型自说自话（实测事故形态；58KB / 32 块）。**唯一允许改判 error + 自动
 *    重试**的形态 —— 本回合没有任何真实副作用，重试不会重做已完成的工作。
 *  · `after-last-tool-call`：本回合做过真实工具，但最后一次调用之后又吐出
 *    成规模的伪转录 → 模型中途失控。**只记账、不改判**：整段重试会把已经
 *    完成的真实工具工作全部重做（与 `endsWithToolCallEcho` 的既有方向性一致）。
 *
 * 单块、短文本、用户中止、引擎报错、示例语境一律不判。
 */
export function detectOmpTextToolTranscriptStall(
  input: OmpTextToolTranscriptInput,
): OmpTextToolTranscriptAnomaly | undefined {
  if (!NORMAL_STOP_REASONS.has(input.stopReason)) return undefined;
  const scan = scanTextToolTranscript(input.textSinceLastTool);
  const blocks = scan.blocks.filter((b) => !b.example && b.bodyChars >= MIN_BLOCK_CHARS);
  if (blocks.length === 0) return undefined;
  const chars = blocks.reduce((n, b) => n + b.bodyChars, 0);
  const claims = extractCompletionClaims(input.textSinceLastTool);
  if (input.realToolCalls === 0) {
    // 收紧：单块且没有输出围栏 → 可能只是正文里的短引用/单条示例，不判。
    // 事故形态是 32 块且块块带裸输出围栏，不受此收紧影响。
    if (blocks.length < 2 && !blocks.some((b) => b.followedByOutputFence)) return undefined;
    return { code: 'omp-text-tool-transcript', reason: 'no-real-tool-calls', blocks: blocks.length, chars, claims };
  }
  if (blocks.length >= AFTER_TOOL_MIN_BLOCKS || chars >= AFTER_TOOL_MIN_CHARS) {
    return { code: 'omp-text-tool-transcript', reason: 'after-last-tool-call', blocks: blocks.length, chars, claims };
  }
  return undefined;
}

/** 粘在正文行尾的围栏（事故原文：`Let's grep …。```cmd`）——只认工具围栏。 */
const GLUED_FENCE_RE = /(`{3,}|~{3,})[ \t]*(cmd|bash|sh|shell)[ \t]*\r?$/i;

/** 工具围栏 info（`cmd` / `bash` / `sh` / `shell`）。 */
function isToolFenceInfo(info: string): boolean {
  return info === CMD_INFO || SHELL_INFOS.has(info);
}

/**
 * CommonMark 风格的围栏扫描：只产出**最外层**围栏；未闭合围栏延伸到 EOF。
 *
 * 对 omp 的两种畸形做**窄穿透**（只为识别文本工具协议，不改变正常代码块的
 * 语义）：
 *  · 游离裸围栏：输出块后多出一个 ``` 开栏，把紧随其后的 ```cmd 吞成字面
 *    内容（事故原文即如此，也是整段正文被渲染成巨型代码块的成因）。仅当
 *    外层是 **3 反引号裸围栏**、内层是工具围栏时就地截断外层、内层重开。
 *  · 粘尾围栏：`正文。```cmd` 把开栏粘在行尾（事故原文第 53/62 行）。检测
 *    器把标记位置当作开栏起点，下一行起算围栏体。
 * 四反引号/带 info 的外层（示例展示）不穿透。
 */
function scanFences(text: string): ScannedFence[] {
  const fences: ScannedFence[] = [];
  let offset = 0;
  let open:
    | { char: string; len: number; info: string; start: number; bodyStart: number }
    | undefined;
  const close = (end: number): void => {
    if (!open) return;
    fences.push({
      info: open.info,
      body: text.slice(open.bodyStart, end),
      start: open.start,
      end,
    });
    open = undefined;
  };
  for (const line of text.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1; // split('\n') 丢掉的换行（末行多算 1 无影响：body/end 用实际长度兜底）
    const atStart = FENCE_LINE_RE.exec(line);
    const glued = atStart ? null : GLUED_FENCE_RE.exec(line);
    if (open) {
      if (atStart) {
        const fence = atStart[1]!;
        const info = atStart[2] ?? '';
        if (fence[0] === open.char && fence.length >= open.len && info.trim() === '') {
          close(Math.min(offset, text.length));
          continue;
        }
        const innerInfo = info.trim().toLowerCase();
        if (open.info === '' && open.len <= 3 && fence[0] === '`' && isToolFenceInfo(innerInfo)) {
          close(lineStart);
          open = { char: fence[0], len: fence.length, info: innerInfo, start: lineStart, bodyStart: offset };
        }
        continue;
      }
      if (glued) {
        const info = glued[2]!.toLowerCase();
        if (open.info === '' && open.len <= 3) {
          const markerStart = lineStart + glued.index;
          close(markerStart);
          open = { char: glued[1]![0]!, len: glued[1]!.length, info, start: markerStart, bodyStart: offset };
        }
      }
      continue;
    }
    if (atStart) {
      const fence = atStart[1]!;
      const info = atStart[2] ?? '';
      // 反引号围栏的 info 不允许再含反引号（否则不是围栏）。
      if (fence[0] === '`' && info.includes('`')) continue;
      open = { char: fence[0]!, len: fence.length, info: info.trim(), start: lineStart, bodyStart: offset };
      continue;
    }
    if (glued) {
      const markerStart = lineStart + glued.index;
      open = {
        char: glued[1]![0]!,
        len: glued[1]!.length,
        info: glued[2]!.toLowerCase(),
        start: markerStart,
        bodyStart: offset,
      };
    }
  }
  close(text.length);
  return fences;
}

/** 围栏体首行 → omp 文本工具调用（不匹配返回 undefined）。 */
function parseToolInvocation(body: string): { tool: string; line: string } | undefined {
  const first = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return undefined;
  const m = /^([A-Za-z][A-Za-z0-9_-]{0,31})\s+([\s\S]+)$/.exec(first);
  if (!m) return undefined;
  const tool = m[1]!.toLowerCase();
  if (!TOOL_NAMES.has(tool)) return undefined;
  const args = m[2]!.trim();
  const structured = STRUCTURED_ARG_RE.test(args);
  const quoted = QUOTED_ARG_TOOLS.has(tool) && QUOTED_ARG_RE.test(args);
  if (!structured && !quoted) return undefined;
  return { tool, line: first };
}

/** 围栏前 120 字符是否处于「例如/形如/示例」说明语境。 */
function isExampleContext(text: string, start: number): boolean {
  const before = text.slice(Math.max(0, start - 120), start);
  return EXAMPLE_CONTEXT_RE.test(before);
}
