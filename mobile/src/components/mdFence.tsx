/**
 * mdFence — 模型产出 markdown 的「未闭合代码围栏」源级检测 + 折叠闸门。
 * 移动端移植自桌面端 mdFence.tsx。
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

/** true = 当前 markdown 源文本存在未闭合围栏（伪巨型代码块的信号）。 */
export const MdFenceUnclosedContext = createContext(false);

/** true = 当前消息仍处流式输出中。长代码块在流式期间禁止自动折叠，
 *  避免行数越过阈值时整块高度突变，把阅读位置甩出屏幕。 */
export const MdStreamingContext = createContext(false);

/** MdPre 消费：本次渲染的源文本是否带未闭合围栏。 */
export function useSourceHasUnclosedFence(): boolean {
  return useContext(MdFenceUnclosedContext);
}

/**
 * 包住 ReactMarkdown：按源文本计算未闭合围栏并下发。
 */
export function MdFenceScope({ text, children }: { text: string; children: ReactNode }): JSX.Element {
  const unclosed = useMemo(() => hasUnclosedFence(text), [text]);
  return <MdFenceUnclosedContext.Provider value={unclosed}>{children}</MdFenceUnclosedContext.Provider>;
}
