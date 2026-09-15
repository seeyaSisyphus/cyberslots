/**
 * mdFence — 模型产出 markdown 的「未闭合代码围栏」折叠闸门（手机端组件壳）。
 *
 * 唯一真源：hasUnclosedFence 已下沉 src/shared/mdFence.ts，本文件只保留
 * React context / MdFenceScope 组件壳（MdStreamingContext 为手机端专有）。
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { hasUnclosedFence } from '@shared/mdFence';

/** true = 当前 markdown 源文本存在未闭合围栏（伪巨型代码块的信号）。 */
export const MdFenceUnclosedContext = createContext(false);

/** true = 当前消息仍处流式输出中。长代码块在流式期间禁止自动折叠，
 *  避免行数越过阈值时整块高度突变，把阅读位置甩出屏幕。 */
export const MdStreamingContext = createContext(false);

/** true = 当前 code 节点位于围栏块内（MdPre 下发）——行内代码与块级代码
 *  分流判定（行内代码像文件路径才渲染 FileChip，块级路径不换 chip）。 */
export const MdInPreContext = createContext(false);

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
