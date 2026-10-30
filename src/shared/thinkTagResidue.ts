/**
 * thinkTagResidue — 渲染层剥离「引擎内联思考标签残片」（纯函数，双端唯一真源）。
 *
 * 背景：opencode 等引擎把推理内联在正文流里（`<think>…</think>`），主进程
 * `src/main/engine/thinkSplitter.ts` 负责分流。分流器的口径刻意**开标签从紧**
 * （必须行首、不在围栏内），因此正文里夹带/引用的标签会被当成字面文本保留 ——
 * 这是 2026-09-18 事故（正文被吞进折叠思考块）之后的既定设计，代价是「可能多显示
 * 一个可见标签」。真机报障（2026-10-26 手机端截图）正是该代价的极端形态：模型把
 * `</think>` 单独占一行吐出，正文里连续出现整行标签，阅读体验被破坏。
 *
 * 本函数只处理两种**结构性**残片，边界刻意比「无条件正则替换」窄得多：
 *  ① **泄漏整块**（2026-10-30 真机：会话 579dae67 / opencode + `qoder/Cantus 400K`）：
 *     文本条目**起始处**（允许前置空白行）是「整行开标签」，其后存在「整行闭标签」——
 *     这就是引擎把整段推理当正文发出的形态。整段（含两条边界行与其后的空行）摘除，
 *     正文从闭标签后第一行开始。任一边界不在围栏外、或找不到闭标签 → 不成立，
 *     退化为 ②（宁可多显示，绝不猜着删）。
 *  ② **整行只有标签**（`<think>` / `<thinking>` 开闭任意组合；允许 0–3 空格缩进、
 *     同行多个标签、行尾 CR）→ 整行摘除（含其换行，不留空行）。
 *
 * 不动的形态（反向回归锚点）：
 *  - **围栏代码块内一律不动**：围栏判定复用 `@shared/mdFence` 的 `analyzeFences`
 *    （唯一真源，契约 245），模型在代码块里演示标签时必须原样可见。
 *  - **行内出现（非行首）一律不动**：`` `<think>` ``、`正文里 <think> 标签` 这类引用
 *    保持可见 —— 这正是分流器「字面标签保持可见」口径要保护的行为。
 *  - 行首缩进 ≥4 空格 = CommonMark 缩进代码块，同样不动。
 *  - 单行内联成对形态（`<think>推理</think>` 与正文同行）不在本函数职责内：标签与
 *    正文混排无法在渲染层安全切分，保留现状（与分流器口径一致）。
 *  - ②的整行摘除**不要求**成对：单边残片行同样摘掉（标签本身没有阅读价值）。
 *
 * 幂等：对已清理文本再跑一次返回同一字符串（无标签时直接返回入参引用）。
 */
import { analyzeFences } from './mdFence';

/** 整行只由思考标签组成（≤3 空格缩进、标签间仅空白；`think` / `thinking` 两种拼写）。 */
const THINK_TAG_ONLY_LINE_RE = /^ {0,3}(?:<\/?think(?:ing)?>[ \t]*)+$/i;

/** 整行只有一个开标签（泄漏块的起始边界）。 */
const OPEN_TAG_LINE_RE = /^ {0,3}<think(?:ing)?>[ \t]*$/i;

/** 整行只有一个闭标签（泄漏块的结束边界）。 */
const CLOSE_TAG_LINE_RE = /^ {0,3}<\/(?:think(?:ing)?)>[ \t]*$/i;

/** 快速短路：既没有开标签前缀（`<think` / `<thinking`）也没有闭标签前缀时，不做任何
 *  切分与围栏扫描（不能用裸 `think` 作短路词 —— 英文正文里 "I think" 很常见，会白付一趟 O(n) 扫描）。 */
const NEEDLE_OPEN = '<think';
const NEEDLE_CLOSE = '</think';

/** 泄漏块最多连续摘几轮（防止病态文本里无限嵌套；超限即按 ② 收口）。 */
const MAX_BLOCK_ROUNDS = 8;

/** 行尾 CR（CRLF 原文）不参与「整行只有标签」判定。 */
function bareLine(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * ① 泄漏整块：文本**起始处**（允许前置空白行）整行开标签 → 其后第一条整行闭标签。
 *
 * @returns 摘除后剩余行；不成立时返回 null（调用方退化为②）
 */
function takeLeakedBlock(lines: string[], codeLines: Set<number>): string[] | null {
  let start = 0;
  while (start < lines.length && !bareLine(lines[start]!).trim()) start++;
  if (start >= lines.length) return null;
  if (codeLines.has(start) || !OPEN_TAG_LINE_RE.test(bareLine(lines[start]!))) return null;
  for (let end = start + 1; end < lines.length; end++) {
    if (codeLines.has(end)) continue;
    if (!CLOSE_TAG_LINE_RE.test(bareLine(lines[end]!))) continue;
    // 块后紧跟的空行一并吞掉，正文不以空行开场。
    let next = end + 1;
    while (next < lines.length && !bareLine(lines[next]!).trim()) next++;
    return lines.slice(next);
  }
  return null;
}

/**
 * 摘除「泄漏整块」与「整行标签残片」（围栏代码块内与缩进代码块内不动）。
 *
 * @param text 模型正文 / 思考正文原文
 * @returns 清理后的文本；无残片时返回**入参引用**（调用方可用引用相等做 memo）
 */
export function stripThinkTagResidue(text: string): string {
  if (!text.includes(NEEDLE_OPEN) && !text.includes(NEEDLE_CLOSE)) return text;
  let cur = text;
  for (let round = 0; round < MAX_BLOCK_ROUNDS; round++) {
    const lines = cur.split('\n');
    // 围栏判定与渲染层同源：只摘「不会被渲染成代码块」的行。
    const { codeLines } = analyzeFences(cur, lines);
    const block = takeLeakedBlock(lines, codeLines);
    if (block) {
      cur = block.join('\n');
      continue;
    }
    const kept: string[] = [];
    let dropped = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!codeLines.has(i) && THINK_TAG_ONLY_LINE_RE.test(bareLine(line))) {
        dropped++;
        continue;
      }
      kept.push(line);
    }
    if (dropped === 0) return round === 0 ? text : cur;
    return kept.join('\n');
  }
  return cur;
}
