/**
 * thinkTagResidue — 渲染层剥离「引擎内联思考标签残片行」（纯函数，双端唯一真源）。
 *
 * 背景：opencode 等引擎把推理内联在正文流里（`<think>…</think>`），主进程
 * `src/main/engine/thinkSplitter.ts` 负责分流。分流器的口径刻意**开标签从紧**
 * （必须行首、不在围栏内），因此正文里夹带/引用的标签会被当成字面文本保留 ——
 * 这是 2026-09-18 事故（正文被吞进折叠思考块）之后的既定设计，代价是「可能多显示
 * 一个可见标签」。真机报障（2026-10-26 手机端截图）正是该代价的极端形态：模型把
 * `</think>` 单独占一行吐出，正文里连续出现整行标签，阅读体验被破坏。
 *
 * 本函数的边界刻意**比正则替换窄得多**，只处理「残片行」，绝不改写正文语义：
 *  - **整行只由 `<think>` / `</think>` 组成**（允许 0–3 空格缩进、同行多个标签、
 *    行尾 CR）→ 整行摘除（含其换行，不留空行）。
 *  - **围栏代码块内一律不动**：围栏判定复用 `@shared/mdFence` 的 `analyzeFences`
 *    （唯一真源，契约 245），模型在代码块里演示标签时必须原样可见。
 *  - **行内出现（非行首）一律不动**：`` `<think>` ``、`正文里 <think> 标签` 这类
 *    引用保持可见 —— 这正是分流器「字面标签保持可见」口径要保护的行为。
 *  - 行首缩进 ≥4 空格 = CommonMark 缩进代码块，同样不动。
 *  - 单行内联成对形态（`<think>推理</think>` 与正文同行）不在本函数职责内：
 *    标签与正文混排无法在渲染层安全切分，保留现状（与分流器口径一致）。
 *
 * 幂等：对已清理文本再跑一次返回同一字符串（无标签时直接返回入参引用）。
 */
import { analyzeFences } from './mdFence';

/** 整行只由 `<think>` / `</think>` 组成（≤3 空格缩进、标签间仅空白）。 */
const THINK_TAG_ONLY_LINE_RE = /^ {0,3}(?:<\/?think>[ \t]*)+$/i;

/** 快速短路：文本里连 `think>` 都没有时不做任何切分与围栏扫描。 */
const NEEDLE = 'think>';

/**
 * 摘除「整行只有思考标签」的残片行（围栏代码块内与缩进代码块内不动）。
 *
 * @param text 模型正文 / 思考正文原文
 * @returns 清理后的文本；无残片时返回**入参引用**（调用方可用引用相等做 memo）
 */
export function stripThinkTagResidue(text: string): string {
  if (!text.includes(NEEDLE)) return text;
  const lines = text.split('\n');
  // 围栏判定与渲染层同源：只摘「不会被渲染成代码块」的行。
  const { codeLines } = analyzeFences(text, lines);
  const kept: string[] = [];
  let dropped = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // 行尾 CR（CRLF 原文）不参与「整行只有标签」判定。
    const bare = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!codeLines.has(i) && THINK_TAG_ONLY_LINE_RE.test(bare)) {
      dropped++;
      continue;
    }
    kept.push(line);
  }
  return dropped > 0 ? kept.join('\n') : text;
}
