/**
 * StreamItems - 一路 agent 消息流的通用渲染出口（SessionPage 主对话 /
 * 赛马角色执行过程抽屉共用）。
 *
 * 管线与 SessionPage 完全一致：buildStream 分组（连续活动工具共用一组、紧邻思考
 * 回拉组头）-> foldFinishedTurns 回合折叠（已结束回合的
 * 过程块收成 Worked for Xm Xs，trailing text 常驻）-> 逐项落到 TurnParts /
 * MessageBubble（思考卡、活动窗、工具组摘要、shell/edit/task 卡、Markdown 气泡、
 * 审批/提问记录行、TurnStats 统计行）。
 *
 * 复用动机：赛马泳道本质就是某个角色会话的消息流（任务 prompt / thinking /
 * tool_call / text / plan），与主对话必须是同一套输出风格；把口径收在这里，
 * 主对话渲染逻辑演进时赛马执行过程自动同步（桌面端 RaceLane 复用 MessageList
 * 的同构决策）。赛马泳道不显示回合 token 统计行（turn_end 仍在折叠计算里当
 * 回合边界，仅过滤掉最终渲染项，与桌面 RaceLane 口径一致）。
 */
import type { RemoteMessage, RemoteTurnUsageCost } from '../rpc/protocol';
import type { TurnMetrics } from '@shared/usageSummary';

// 共享真源泛型落地为手机端消息类型（本地别名）。
type RenderItem = RenderItemOf<RemoteMessage>;
type StreamItem = StreamItemOf<RemoteMessage>;
import { memo } from 'react';
import { MessageBubble } from './MessageBubble';
import {
  ActivityGroup,
  PermissionWaitRow,
  QuestionRecordCard,
  ThinkingBlock,
  ToolStandalone,
  TurnStats,
  WorkedForRow,
} from './TurnParts';
import { buildStream, foldFinishedTurns, type FoldFinishedTurnsOptions, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import type { RemoteSelectionRef } from '../rpc/protocol';

/** 单项渲染上下文：可选项缺省时组件各自退化为只读/默认态。 */
export interface StreamRenderContext {
  /** turn_end 统计行信息卡用的会话引擎/模型（缺省仍渲染统计，只是没有引擎名）。 */
  sessionEngine?: string;
  sessionModelId?: string;
  /** 各回合结论正文（TurnStats 复制结论用）；不传则统计行只给复制回答。 */
  turnTexts?: Map<number, string[]>;
  /** 各回合过程指标（键 = turn_end 消息 id，@shared/usageSummary.summarizeTurnMetrics 产出）。
   *  **身份必须稳定**：本对象进 RenderItemNode 的 memo 比较器（p.ctx === n.ctx），
   *  每次渲染新建 Map 会让全列表 memo 静默失效（见文件尾 memo 契约）。 */
  turnMetrics?: Map<string, TurnMetrics>;
  /** 各回合预估费用（键 = turn_end 消息 id，主进程算价；useTurnCosts 取回）。
   *  **身份必须稳定**（同上）。 */
  turnCosts?: Record<string, RemoteTurnUsageCost>;
  onToast?: (text: string) => void;
  /** 流内 Waiting 行 / 提问记录行点击定位审批卡（不传则行不可点，只留记录）。 */
  onOpenApproval?: (requestId: string) => void;
  onCopyUserPrompt?: (text: string) => void;
  onRequestUndo?: (msgId: string, text: string) => void;
  /** 文件引用点击打开预览（用户气泡魔法贴 + AI 正文 FileChip；缺省胶囊纯展示）。 */
  onOpenFileRef?: (path: string) => void;
  /** 选区/批注魔法贴点击打开快照查看（缺省胶囊纯展示）。 */
  onOpenSelection?: (messageId: string, ref: RemoteSelectionRef) => void;
  canUndo?: boolean;
  onBusyUndoClick?: () => void;
  onImplementPlan?: (msgId: string) => void;
  /** 计划正文卡是否允许批注重审（仅主会话置 true；泳道/转录缺省 false → 批注 UI 不渲染）。 */
  canReviewPlan?: boolean;
  busy?: boolean;
  /** user 消息本机预览图/缓存图（同 MessageBubble.previews 口径）。 */
  userPreviews?: (msgId: string) => string[] | undefined;
  /** AI 正文超阈值默认收起（子代理转录专用：那边单条正文无尺寸上限）。**主对话缺省
   *  false** —— 提问/回答是用户要连读的正文，不能因为长就加一次点击；阈值与折叠件见
   *  TurnParts 的 LongBodyMd（双端同阈值同口径）。 */
  foldLongBody?: boolean;
}

/** 消息 -> 渲染项（含回合折叠）。hideTurnStats 只影响最终列表，折叠边界照旧。 */
export function buildRenderItems(
  messages: RemoteMessage[],
  opts?: {
    hideTurnStats?: boolean;
    taskRunSettled?: boolean;
    goalActive?: boolean;
    retryPending?: boolean;
    allowTaskRunFold?: boolean;
  },
): RenderItem[] {
  const foldOptions: FoldFinishedTurnsOptions = {
    taskRunSettled: opts?.taskRunSettled,
    goalActive: opts?.goalActive,
    retryPending: opts?.retryPending,
    allowTaskRunFold: opts?.allowTaskRunFold,
  };
  const items = foldFinishedTurns(buildStream(messages), messages, foldOptions);
  if (!opts?.hideTurnStats) return items;
  // 外层任务 Worked for 的 items 里也可能含 turn_end；hideTurnStats 必须递归，
  // 否则赛马/只读流展开外层时仍会看到统计行。
  const strip = (list: RenderItem[]): RenderItem[] =>
    list
      .filter((it) => !(it.type === 'msg' && it.msg.kind === 'turn_end'))
      .map((it) => (it.type === 'worked' ? { ...it, items: strip(it.items) } : it));
  return strip(items);
}

/** 单条流项稳定 key（RenderItem 用 messageWindow.renderItemKey，Worked 内层用本函数）。 */
export function streamItemKey(it: StreamItem): string {
  return it.type === 'tools' ? it.id : it.msg.id;
}

/** 递归渲染项稳定 key：外层任务 Worked for 用其 key，内层再按流项口径。 */
export function renderItemKey(it: RenderItem): string {
  return it.type === 'worked' ? `worked:${it.key}` : streamItemKey(it);
}

const noopToast = (): void => undefined;

/** 流项渲染：工具组 / 思考 / 独立工具 / 审批提问 / 其余消息气泡与统计行。 */
export function StreamItemNode({ it, ctx }: { it: StreamItem; ctx: StreamRenderContext }): JSX.Element {
  if (it.type === 'tools') return <ActivityGroup group={it} />;
  const m = it.msg;
  if (m.kind === 'thinking') return <ThinkingBlock msg={m} />;
  if (m.kind === 'tool_call') return <ToolStandalone msg={m} />;
  if (m.kind === 'turn_end') {
    return (
      <TurnStats
        msg={m}
        turnTexts={ctx.turnTexts?.get(m.turnId) ?? []}
        sessionEngine={ctx.sessionEngine}
        sessionModelId={ctx.sessionModelId}
        metrics={ctx.turnMetrics?.get(m.id)}
        turnCost={ctx.turnCosts?.[m.id]}
        onToast={ctx.onToast ?? noopToast}
      />
    );
  }
  if (m.kind === 'permission') {
    return <PermissionWaitRow title={m.title} onOpen={() => ctx.onOpenApproval?.(m.requestId)} />;
  }
  if (m.kind === 'ask_user') {
    return <QuestionRecordCard msg={m} onOpen={() => ctx.onOpenApproval?.(m.requestId)} />;
  }
  return (
    <MessageBubble
      msg={m}
      previews={m.kind === 'user' ? ctx.userPreviews?.(m.id) : undefined}
      onCopyUserPrompt={ctx.onCopyUserPrompt}
      onRequestUndo={ctx.onRequestUndo}
      canUndo={ctx.canUndo ?? true}
      onBusyUndoClick={ctx.onBusyUndoClick}
      onImplementPlan={ctx.onImplementPlan}
      canReviewPlan={ctx.canReviewPlan}
      onOpenFileRef={ctx.onOpenFileRef}
      onOpenSelection={ctx.onOpenSelection}
      busy={ctx.busy}
      foldLongBody={ctx.foldLongBody}
    />
  );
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
export function streamItemEqual(a: StreamItem, b: StreamItem): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'msg') return b.type === 'msg' && a.msg === b.msg;
  if (b.type !== 'tools') return false;
  if (a.id !== b.id || a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i++) {
    if (a.entries[i] !== b.entries[i]) return false;
  }
  return true;
}

/** 渲染项是否可跳过重渲染：worked 折叠行额外比 key / 耗时 / 内层逐项身份。 */
export function renderItemEqual(a: RenderItem, b: RenderItem): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'worked') {
    if (b.type !== 'worked') return false;
    if (a.key !== b.key || a.durationMs !== b.durationMs || a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      // 外层任务 Worked for 的 items 可再含内层 Worked for —— 必须递归比，
      // 否则每次重建都会让已收口的整条任务链 memo 失效。
      if (!renderItemEqual(a.items[i]!, b.items[i]!)) return false;
    }
    return true;
  }
  return streamItemEqual(a, b as StreamItem);
}

/** 渲染项渲染：worked 折叠行走 WorkedForRow，其余透传流项。
 *
 *  **memo 是流式性能的主承重结构**：drip 每 40ms 让 SessionPage 整页重渲染一次，
 *  但只有正在增长的那一条 live 气泡的身份会变（`mergeStreamEcho` 保其余引用），
 *  故这里 400+ 项只有 1 项真正重渲染。`ctx` 必须由调用方用 useMemo 稳定住
 *  （见 SessionPage 的 `streamCtx`）—— 传内联字面量会让本 memo **静默失效**。 */
export const RenderItemNode = memo(function RenderItemNode({ it, ctx }: { it: RenderItem; ctx: StreamRenderContext }): JSX.Element {
  if (it.type === 'worked') {
    return (
      <WorkedForRow
        durationMs={it.durationMs}
        items={it.items}
        renderItem={(child) => <RenderItemNode key={renderItemKey(child)} it={child} ctx={ctx} />}
      />
    );
  }
  return <StreamItemNode it={it} ctx={ctx} />;
}, (p, n) => renderItemEqual(p.it, n.it) && p.ctx === n.ctx);
