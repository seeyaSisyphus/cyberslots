/**
 * TailWindow — 长序列的**尾部窗口**（手机端渲染层刀口，与桌面
 * `src/renderer/src/components/stream/TailWindowed.tsx` 的 `TailWindowed` 同粒度；
 * 起点算法统一在 `@shared/subagentTranscript` 的 `tailWindowStart`）。
 *
 * 默认只把最后 TAIL_WINDOW_STEP 条挂进 DOM，顶部一行按钮「显示更早的 N 条」
 * 每次再往前放同样多条（可反复，直到最早一条）。窗口只决定「此刻挂进 DOM 的是
 * 哪些」，**数据一条不丢**；展开进度是本地 state，收展不重置。
 *
 * state 存的是**窗口起点**而不是「已多放的条数」：子代理还在跑时新条目不断追加，
 * 存条数会让窗口整体右移 —— 刚放出来的历史又被推回不可见，看起来就像「展开进度
 * 被重置了」；存起点则原地不动，放出来的就一直在。
 *
 * 顶层（SubagentTranscriptBody 的渲染项序列）与内层折叠段（TurnParts 的
 * WorkedForRow / ToolSummary）共用本模块。**内层必须自己窗口化**：已结束的子代理
 * 整段过程会被折成**一条** `Worked for`，而顶层窗口只切「渲染项」—— 1 项不触发
 * 窗口，展开那一下仍是一次性挂载上千条过程行（桌面端 WorkedRow 内层已包一层，
 * 手机端此前漏了这一步）。
 */
import { useCallback, useState } from 'react';

import { SUBAGENT_TRANSCRIPT_WINDOW, tailWindowStart } from '@shared/subagentTranscript';
import { useT } from '../i18n';

/** 窗口步长 —— 渲染层常量（不动数据）。值已**下沉到 `@shared/subagentTranscript`**
 *  （`SUBAGENT_TRANSCRIPT_WINDOW`，双端唯一真源；取 120 的依据见那边的注释）。
 *  这里保留同名别名只为不破坏既有导入面（本模块与测试都 import 它）——
 *  **不要再把数字写回来**，`engineParity` 的 `deny.local-transcript-window` 会拦下。 */
export const TAIL_WINDOW_STEP = SUBAGENT_TRANSCRIPT_WINDOW;

/** 尾部窗口状态：窗口起点（0 = 全量可见）+「再往前放一屏」的动作。
 *  起点算法在 `@shared/subagentTranscript` 的 `tailWindowStart`（双端唯一实现）——
 *  本模块只持有 anchor state，不再自己写 Math.max/Math.min 组合。 */
export function useTailWindow(
  total: number,
  step: number = TAIL_WINDOW_STEP,
  initialAnchor: number | null = null,
): { start: number; showEarlier: () => void; revealIndex: (index: number) => void } {
  const [anchor, setAnchor] = useState<number | null>(initialAnchor);
  const start = tailWindowStart(total, anchor, step);
  const revealIndex = useCallback((index: number) => {
    if (index < 0) return;
    setAnchor((prev) => (prev == null || index < prev ? index : prev));
  }, []);
  return { start, showEarlier: () => setAnchor(Math.max(0, start - step)), revealIndex };
}

/** 「显示更早的 N 条」按钮（顶层与内层折叠段共用同一呈现与粒度）。没有更早的
 *  条目（start <= 0）时不渲染任何节点 —— 短序列的 DOM 与窗口化之前逐字相同。 */
export function ShowEarlierButton({ start, step = TAIL_WINDOW_STEP, onClick, testId, className = 'mb-2' }: {
  start: number;
  step?: number;
  onClick: () => void;
  /** 每个窗口一个独立 testid（顶层 subagent-show-earlier / 内层带后缀）——
   *  同一屏可能同时挂着内外两层窗口，同名会让测试选到错的那个。 */
  testId: string;
  className?: string;
}): JSX.Element | null {
  const t = useT();
  if (start <= 0) return null;
  return (
    <div className={`flex justify-center ${className}`}>
      <button
        type="button"
        data-testid={testId}
        onClick={onClick}
        className="rounded-full px-3 py-1 text-[11px] active:opacity-70"
        style={{ color: 'var(--ink-faint)', background: 'var(--bg-panel)', border: '1px solid var(--line)' }}
      >
        {t('subagentShowEarlier', { n: Math.min(step, start) })}
      </button>
    </div>
  );
}
