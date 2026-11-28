/**
 * streamItems — 流渲染项管线的纯逻辑真源（双端共用，无 React / DOM / 平台依赖）。
 *
 * 来源：`mobile/src/components/StreamItems.tsx:75-192` 的
 * `buildRenderItems` / `streamItemKey` / `streamItemEqual` / `renderItemEqual`，
 * 逐字搬移 + 泛型化（`T extends StreamMsg`：桌面按 `UnifiedMessage`、手机端按
 * `RemoteMessage` 落地）。手机端保留同名 re-export 维持公开面（契约 202）。
 *
 * 刻意不下沉：`renderItemKey` 仍留在两端 —— 桌面 `SubagentTranscript` 用 `w-` 前缀，
 * 手机端 `StreamItems` 用 `worked:`、`messageWindow` 用 `worked-`。**前缀差异是刻意的**
 * （各自锁 React key 形态），不是漏迁移，不要「顺手统一」。
 *
 * 边界：只依赖 shared 内部纯逻辑（`./turnFold`）；比较器语义见各函数注释。
 */

import {
  buildStream,
  foldFinishedTurns,
  type FoldFinishedTurnsOptions,
  type RenderItemOf,
  type StreamItemOf,
  type StreamMsg,
} from './turnFold';

/** 消息 -> 渲染项（含回合折叠）。hideTurnStats 只影响最终列表，折叠边界照旧。 */
export function buildRenderItems<T extends StreamMsg>(
  messages: T[],
  opts?: {
    hideTurnStats?: boolean;
    taskRunSettled?: boolean;
    goalActive?: boolean;
    retryPending?: boolean;
    allowTaskRunFold?: boolean;
    /** 宿主回合真实在途（running / awaiting）；见 FoldFinishedTurnsOptions。 */
    turnActive?: boolean;
  },
): Array<RenderItemOf<T>> {
  const foldOptions: FoldFinishedTurnsOptions = {
    taskRunSettled: opts?.taskRunSettled,
    goalActive: opts?.goalActive,
    retryPending: opts?.retryPending,
    allowTaskRunFold: opts?.allowTaskRunFold,
    turnActive: opts?.turnActive,
  };
  const items = foldFinishedTurns(buildStream(messages), messages, foldOptions);
  if (!opts?.hideTurnStats) return items;
  // 外层任务 Worked for 的 items 里也可能含 turn_end；hideTurnStats 必须递归，
  // 否则赛马/只读流展开外层时仍会看到统计行。
  const strip = (list: Array<RenderItemOf<T>>): Array<RenderItemOf<T>> =>
    list
      .filter((it) => !(it.type === 'msg' && it.msg.kind === 'turn_end'))
      .map((it) => (it.type === 'worked' ? { ...it, items: strip(it.items) } : it));
  return strip(items);
}

/** 单条流项稳定 key（RenderItem 用 messageWindow.renderItemKey，Worked 内层用本函数）。 */
export function streamItemKey<T extends StreamMsg>(it: StreamItemOf<T>): string {
  return it.type === 'tools' ? it.id : it.msg.id;
}

/** 单条流项包含的全部消息 id（供工具组/搜索/rail 定位；工具组只挂首条 id 会漏点）。 */
export function streamItemIds<T extends StreamMsg>(it: StreamItemOf<T>): string[] {
  return it.type === 'msg' ? [it.msg.id] : it.entries.map((e) => e.id);
}

/** 渲染项包含的全部消息 id：外层任务 Worked for 是递归嵌套，必须逐层展开。 */
export function renderItemIds<T extends StreamMsg>(it: RenderItemOf<T>): string[] {
  if (it.type === 'worked') return it.items.flatMap((x) => renderItemIds(x));
  return streamItemIds(it);
}

/** 在 Worked for 子项列表中查找包含目标消息 id 的直接子项下标（未命中返回 -1）。 */
export function findWorkedTargetIndex<T extends StreamMsg>(
  items: ReadonlyArray<RenderItemOf<T>>,
  messageId: string | null | undefined,
): number {
  if (!messageId) return -1;
  return items.findIndex((it) => renderItemIds(it).includes(messageId));
}

/** 两个流项是否可视为同一渲染结果（**按身份比较**，不按内容比较）。
 *
 *  身份语义的真源是 @shared/turnFold：`buildStream` 直接复用原消息对象、
 *  工具组逐条 push 原条目，`foldFinishedTurns` 对未折叠项直接复用流项 ——
 *  所以「消息对象没换」⇔「这一项的内容没变」。渲染项包装对象（`{type:'msg'}` /
 *  `{type:'tools'}`）每次 build 都是新的，故只比 msg / entries 的身份。
 *
 *  比较器一律**有疑就判不等**（宁可多渲染一次，也不留过期 UI）。
 *  改本函数前先读 `mobile/src/components/StreamItems.memo.test.tsx`：它锁死了
 *  「同批消息重建 items → 子项不重渲染」「只有尾部流式项换新对象 → 只它重渲染」。 */
export function streamItemEqual<T extends StreamMsg>(a: StreamItemOf<T>, b: StreamItemOf<T>): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'msg') return b.type === 'msg' && a.msg === b.msg;
  if (b.type !== 'tools') return false;
  // holdOpen 是渲染投影里的瞬态状态（封口翻转必须触发当帧重渲染）；
  // undefined / false 等价 → 归一成布尔比较，避免旧调用与新调用无谓失配。
  if (Boolean(a.holdOpen) !== Boolean(b.holdOpen)) return false;
  if (a.id !== b.id || a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i++) {
    if (a.entries[i] !== b.entries[i]) return false;
  }
  return true;
}

/** 渲染项是否可跳过重渲染：worked 折叠行额外比 key / 耗时 / 内层逐项身份。 */
export function renderItemEqual<T extends StreamMsg>(a: RenderItemOf<T>, b: RenderItemOf<T>): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'worked') {
    if (b.type !== 'worked') return false;
    if (a.key !== b.key || a.durationMs !== b.durationMs || a.stageCount !== b.stageCount || a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      // 外层任务 Worked for 的 items 可再含内层 Worked for —— 必须递归比，
      // 否则每次重建都会让已收口的整条任务链 memo 失效。
      if (!renderItemEqual(a.items[i]!, b.items[i]!)) return false;
    }
    return true;
  }
  return streamItemEqual(a, b as StreamItemOf<T>);
}
