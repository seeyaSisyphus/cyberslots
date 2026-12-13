import { createContext, useContext, type JSX } from 'react';
import type { RemoteMessage, RemoteSelectionRef, RemoteTurnUsageCost, SessionRuntimeView } from '../rpc/protocol';
import { foldDefaults, type FoldDefaults } from '@shared/transcriptFold';
import type { TurnMetrics } from '@shared/usageSummary';
import { streamItemKey } from '@shared/streamItems';
import type { RenderItemOf } from '@shared/turnFold';
import type { ToolCallMsg } from './activityLeaves';

export { buildRenderItems, renderItemEqual, streamItemEqual, streamItemKey } from '@shared/streamItems';

type RenderItem = RenderItemOf<RemoteMessage>;

/** 递归渲染项稳定 key：外层任务 Worked for 用其 key，内层再按流项口径。 */
export function renderItemKey(it: RenderItem): string {
  return it.type === 'worked' ? `worked:${it.key}` : streamItemKey(it);
}

/** 单项渲染上下文：可选项缺省时组件各自退化为只读/默认态。 */
export interface StreamRenderContext {
  /** turn_end 统计行信息卡用的会话引擎/模型（缺省仍渲染统计，只是没有引擎名）。 */
  sessionEngine?: string;
  sessionModelId?: string;
  /** 各回合结论正文（TurnStats 复制回答用）；不传则统计行只给复制回答。 */
  turnTexts?: Map<number, string[]>;
  /** 各回合最终可见结论（键 = turn_end 消息 id，@shared/turnFold.buildTurnConclusions 产出；
   *  **身份必须稳定**，由调用方按 `[messages]` `useMemo` 缓存）。 */
  turnConclusions?: Map<string, string>;
  /** 各回合过程指标（键 = turn_end 消息 id，@shared/usageSummary.summarizeTurnMetrics 产出）。
   *  **身份必须稳定**：本对象进 RenderItemNode 的 memo 比较器（p.ctx === n.ctx），
   *  每次渲染新建 Map 会让全列表 memo 静默失效（见 StreamItems 尾 memo 契约）。 */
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
  /** 场景没有回退能力时直接隐藏菜单项（SideChat 等）。 */
  hideUndo?: boolean;
  onBusyUndoClick?: () => void;
  onImplementPlan?: (msgId: string) => void;
  onImplementPlanInWorktree?: (msgId: string, planExitRequestId?: string) => void;
  planWorktreeBusy?: boolean;
  /** PlanDocCard 执行型操作忙碌态（显式排除 awaiting，避免待审批态误禁用「在 Worktree 中实施」）。 */
  planActionBusy?: boolean;
  /** 计划正文卡是否允许批注重审（仅主会话置 true；泳道/转录缺省 false → 批注 UI 不渲染）。 */
  canReviewPlan?: boolean;
  busy?: boolean;
  /** 活动窗头部的会审状态与后台任务活性（唯一真源 @shared/toolPresentation.resolveActivityWindowHeader）。 */
  awaiting?: boolean;
  bgActive?: boolean;
  /** user 消息本机预览图/缓存图（同 MessageBubble.previews 口径）。 */
  userPreviews?: (msgId: string) => string[] | undefined;
  /** 仅允许流尾驻留的活动组（`holdOpen`）以活动窗展开；非流尾历史组强制折为摘要
   *  （子代理转录专用，与桌面 `TranscriptPane.liveToolsKey` 同口径：防止历史组内
   *  因单条未收口 tool_call 残留多个 Exploring 活动窗）。主对话缺省 false。 */
  activityWindowTailOnly?: boolean;
  /** 完整 tool_call 渲染槽位（由 SessionPage / SideChatOverlay / RaceLaneSheet 传入 TurnParts.renderToolStandalone，
   *  避免 StreamItems → TurnParts → SubagentTranscript → StreamPane → StreamItems 依赖环）。 */
  renderToolCall?: (msg: ToolCallMsg) => JSX.Element;
  /** 「详细过程（CLI 风格）」折叠默认值（按泳道/会话当前引擎 × `mobileVerboseTranscript` 解析）。
   *  缺省 = 标准档手机端（`SubagentTranscript` 不注入，固定标准档 —— 契约 670）。
   *  **身份必须稳定**（同其它 ctx 字段）：渲染项 memo 比较 `p.ctx === n.ctx`。 */
  fold?: FoldDefaults;
  /** 当前活跃回合重试态（来自 session.runtime），以及唯一命中的错误卡 id。 */
  activeRetry?: SessionRuntimeView['retry'];
  activeRetryCardId?: string;
  onRetryNow?: () => void;
  onCancelRetry?: () => void;
  onContinueErrorTurn?: () => void;
}

/** 定位当前活跃重试应挂靠的错误卡 id（带数字 turnId 只匹配同回合或 -1 哨兵卡；缺失 turnId 时回落最近错误卡）。 */
export function findActiveRetryCardId(
  messages: readonly RemoteMessage[],
  retry: SessionRuntimeView['retry'],
): string | undefined {
  if (!retry) return undefined;
  const turnId = retry.turnId;
  if (typeof turnId === 'number') {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.kind === 'error' && m.turnId === turnId) return m.id;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.kind === 'error' && m.turnId === -1) return m.id;
    }
    return undefined;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'error' && m.turnId === -1) return m.id;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'error') return m.id;
  }
  return undefined;
}

/** 折叠默认值的渲染通道：`StreamItemNode` 用 `ctx.fold` 作 Provider，
 *  深层叶子（思考块 / 命令卡 / 编辑卡）无需逐层透传 props 即可消费。 */
export const STANDARD_FOLD_DEFAULTS_MOBILE: FoldDefaults = foldDefaults('standard', 'mobile');

export const StreamFoldContext = createContext<FoldDefaults>(STANDARD_FOLD_DEFAULTS_MOBILE);

/** 读当前流内折叠默认值（外层无 Provider 时 = 标准档手机端）。 */
export function useFoldDefaults(): FoldDefaults {
  return useContext(StreamFoldContext);
}

/** 会话流上下文通道：使 MessageBubble / PlanDocCard 等叶子无需改动 StreamItems 中间层即可消费 Plan Worktree 等主会话回调。 */
export const StreamRenderCtxContext = createContext<StreamRenderContext | null>(null);

export function useStreamRenderCtx(): StreamRenderContext | null {
  return useContext(StreamRenderCtxContext);
}
