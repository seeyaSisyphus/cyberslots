/**
 * TailWindowed — 桌面流内核的长序列尾部窗口（从 `SubagentTranscript.tsx` 逐字搬出）。
 *
 * 长序列的尾部窗口 —— 默认只渲染最后 `SUBAGENT_TRANSCRIPT_WINDOW` 条，顶部一行按钮
 * 「显示更早的 N 条」逐次往前多放同样多条（可反复，直到最早一条）。
 *
 * 状态是**本地 state**，且存的是**窗口起点**而不是「已多放的条数」：子代理还在跑时
 * 新条目不断追加，存条数会让窗口整体右移 —— 用户刚放出来的历史又被推回不可见，
 * 看起来就像「展开进度被重置了」；存起点则原地不动，放出来的就一直在。
 *
 * 承载包裹标 `data-tx-item`（测试断言「进 DOM 的条目数」用），外层 `contents`
 * 让这层包裹在版式上等于不存在 —— 视觉与全量渲染一致。
 *
 * 窗口步长只许取 `@shared/subagentTranscript` 的 `SUBAGENT_TRANSCRIPT_WINDOW`
 * （双端唯一真源，契约 225）；本文件不写第二份数字。
 */
import { useState, type ReactNode } from 'react';

import { SUBAGENT_TRANSCRIPT_WINDOW, tailWindowStart } from '@shared/subagentTranscript';

import { useT } from '../../i18n';

export function TailWindowed<T>({
  items,
  keyOf,
  render,
}: {
  items: readonly T[];
  keyOf: (item: T) => string;
  render: (item: T) => ReactNode;
}): JSX.Element {
  const t = useT();
  const [anchor, setAnchor] = useState<number | null>(null);
  // 起点算法在 `@shared/subagentTranscript` 的 `tailWindowStart`（双端唯一实现）——
  // 本组件只持有 anchor state，与移动端 `useTailWindow` 共用同一份钳位语义。
  const start = tailWindowStart(items.length, anchor, SUBAGENT_TRANSCRIPT_WINDOW);
  return (
    <>
      {start > 0 && (
        <button
          onClick={() => setAnchor(Math.max(0, start - SUBAGENT_TRANSCRIPT_WINDOW))}
          className="mx-auto shrink-0 rounded-md px-2 py-1 text-[11.5px] leading-none text-ink-faint transition hover:bg-bg-hover hover:text-ink-soft"
        >
          {t('subagentShowEarlier', { n: Math.min(SUBAGENT_TRANSCRIPT_WINDOW, start) })}
        </button>
      )}
      {items.slice(start).map((it) => (
        <div className="contents" data-tx-item key={keyOf(it)}>
          {render(it)}
        </div>
      ))}
    </>
  );
}
