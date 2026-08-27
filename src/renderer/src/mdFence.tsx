/**
 * mdFence — 模型产出 markdown 的「未闭合代码围栏」源级检测 + 折叠闸门。
 *
 * 背景：CommonMark 里未闭合的 ``` 围栏会把其后所有内容（含后续正文段落）
 * 吞进同一个代码块直到文本末尾。触发场景：流式中闭栏未到达、回合被打断/
 * 引擎中途出错、模型漏写闭栏、代码内容里出现 ``` 把外层围栏提前闭合造成
 * 级联错配。后果：MdPre 统计到的「行数」是整个伪巨型块，远超
 * codeCollapseThreshold → 自动折叠成 4 行预览 —— 观感即「三四行的短代码
 * 也被折叠了，阈值时灵时不灵」（阈值判定本身没有错，错的是被统计的对象）。
 *
 * 修复：在渲染前对源文本做行级围栏扫描（规则对齐 CommonMark：缩进 ≤3
 * 空格才算围栏行、反引号围栏 info string 不允许再含反引号、闭栏须同字符
 * 且长度 ≥ 开栏、后随仅空白），把「源文本存在未闭合围栏」经 context 下发
 * 给 MdPre —— 此时该消息内的代码块一律禁用自动折叠：伪块的内容边界本就
 * 不可信，把它藏进 4 行预览只会放大错误；正常闭合的长代码不受影响。
 *
 * 已知边界：列表项容器缩进、blockquote 前缀（"> ```"）不做上下文分析，
 * 极端嵌套下可能误报「未闭合」—— 误报的方向是多显示不折叠，安全。
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';
/** 行首围栏行（含 info string）：0–3 空格缩进 + ≥3 个 ` 或 ~；尾部容忍
 *  空白与 CRLF 残留的 \r（split('\n') 后挂在行尾，而 JS 的 . 不匹配 \r）。 */
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)[ \t]*\r?$/;

/** 源文本扫描：扫完仍处于开栏状态 → 存在未闭合围栏。O(n)，流式增量可承受。 */
export function hasUnclosedFence(text: string): boolean {
  let openChar = '';
  let openLen = 0;
  for (const line of text.split('\n')) {
    const m = FENCE_LINE_RE.exec(line);
    const fence = m?.[1];
    if (!fence) continue;
    const ch = fence[0];
    if (!ch) continue;
    const info = m[2] ?? '';
    if (!openChar) {
      // 开栏：反引号围栏的 info string 不允许再出现反引号（否则非围栏）。
      if (ch === '`' && info.includes('`')) continue;
      openChar = ch;
      openLen = fence.length;
    } else if (ch === openChar && fence.length >= openLen && info.trim() === '') {
      // 闭栏：同字符、长度不短于开栏、后随仅空白（兼容 CRLF 残留的 \r）。
      openChar = '';
      openLen = 0;
    }
  }
  return openChar !== '';
}

/** 判断文本是否只由 Markdown 围栏碎片组成。
 *  这类文本一般是引擎在工具调用之间吐出的裸 ``` / ~~~ 行，
 *  不是真实代码块，渲染出来只会变成空代码块/灰块，并会切断工具分组。 */
export function isFenceOnlyText(text: string): boolean {
  const nonEmpty = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every((line) => /^(`{3,}|~{3,})/.test(line));
}

/** true = 当前 markdown 源文本存在未闭合围栏（伪巨型代码块的信号）。 */
export const MdFenceUnclosedContext = createContext(false);

/** MdPre 消费：本次渲染的源文本是否带未闭合围栏。 */
export function useSourceHasUnclosedFence(): boolean {
  return useContext(MdFenceUnclosedContext);
}

/**
 * 包住 ReactMarkdown：按源文本计算未闭合围栏并下发。已平衡文本走相同
 * 计算（useMemo 按 text 缓存），结果恒为 false，MdPre 行为零变化。
 */
export function MdFenceScope({ text, children }: { text: string; children: ReactNode }): JSX.Element {
  const unclosed = useMemo(() => hasUnclosedFence(text), [text]);
  return <MdFenceUnclosedContext.Provider value={unclosed}>{children}</MdFenceUnclosedContext.Provider>;
}
