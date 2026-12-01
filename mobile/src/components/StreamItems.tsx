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
import type { RemoteMessage } from '../rpc/protocol';

// 共享真源泛型落地为手机端消息类型（本地别名）。
type RenderItem = RenderItemOf<RemoteMessage>;
type StreamItem = StreamItemOf<RemoteMessage>;
import { memo } from 'react';
import { MessageBubble } from './MessageBubble';
import { ActivityGroup } from './ActivityGroup';
import { ThinkingBlock } from './activityLeaves';
import { ToolStandaloneView } from './ToolLeafCards';
import { PermissionWaitRow, QuestionRecordCard, TurnStats, WorkedForRow } from './TurnStats';
import { type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import {
  STANDARD_FOLD_DEFAULTS_MOBILE,
  StreamFoldContext,
  renderItemEqual,
  renderItemKey,
  type StreamRenderContext,
} from './streamContext';

// 纯管线逻辑与 StreamRenderContext 已收口在 ./streamContext（避免 SubagentTranscript → StreamPane
// → StreamItems → TurnParts → SubagentTranscript 依赖环）；这里保留同名导出维持公开面（契约 202）。
export { buildRenderItems, renderItemEqual, renderItemKey, streamItemEqual, streamItemKey, type StreamRenderContext } from './streamContext';

const noopToast = (): void => undefined;

/** 流项渲染：工具组 / 思考 / 独立工具 / 审批提问 / 其余消息气泡与统计行。
 *
 *  外层再包一层折叠默认值 Provider（`ctx.fold`）：思考块 / 命令卡 / 编辑卡等深层叶子
 *  直接 `useFoldDefaults()`，不必逐层透传；子代理转录不注入 `fold` → 固定标准档（契约 670）。 */
export function StreamItemNode({ it, ctx }: { it: StreamItem; ctx: StreamRenderContext }): JSX.Element | null {
  return (
    <StreamFoldContext.Provider value={ctx.fold ?? STANDARD_FOLD_DEFAULTS_MOBILE}>
      {renderStreamItem(it, ctx)}
    </StreamFoldContext.Provider>
  );
}

function renderStreamItem(it: StreamItem, ctx: StreamRenderContext): JSX.Element | null {
  if (it.type === 'tools') {
    return (
      <ActivityGroup
        group={it}
        holdOpen={it.holdOpen}
        tailOnly={ctx.activityWindowTailOnly}
        awaiting={ctx.awaiting}
        bgActive={ctx.bgActive}
      />
    );
  }
  const m = it.msg;
  if (m.kind === 'thinking') return <ThinkingBlock msg={m} />;
  if (m.kind === 'tool_call') {
    return ctx.renderToolCall ? ctx.renderToolCall(m) : <ToolStandaloneView msg={m} />;
  }
  if (m.kind === 'turn_end') {
    return (
      <TurnStats
        msg={m}
        turnTexts={ctx.turnTexts?.get(m.turnId) ?? []}
        conclusionText={ctx.turnConclusions ? (ctx.turnConclusions.get(m.id) ?? '') : undefined}
        sessionEngine={ctx.sessionEngine}
        sessionModelId={ctx.sessionModelId}
        metrics={ctx.turnMetrics?.get(m.id)}
        turnCost={ctx.turnCosts?.[m.id]}
        onToast={ctx.onToast ?? noopToast}
      />
    );
  }
  if (m.kind === 'permission') {
    if (m.answeredOptionId !== undefined) return null;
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
      hideUndo={ctx.hideUndo ?? false}
      onBusyUndoClick={ctx.onBusyUndoClick}
      onImplementPlan={ctx.onImplementPlan}
      canReviewPlan={ctx.canReviewPlan}
      onOpenFileRef={ctx.onOpenFileRef}
      onOpenSelection={ctx.onOpenSelection}
      busy={ctx.busy}
    />
  );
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
      <StreamFoldContext.Provider value={ctx.fold ?? STANDARD_FOLD_DEFAULTS_MOBILE}>
        <WorkedForRow
          durationMs={it.durationMs}
          stageCount={it.stageCount}
          items={it.items}
          renderItem={(child) => <RenderItemNode key={renderItemKey(child)} it={child} ctx={ctx} />}
        />
      </StreamFoldContext.Provider>
    );
  }
  return <StreamItemNode it={it} ctx={ctx} />;
}, (p, n) => renderItemEqual(p.it, n.it) && p.ctx === n.ctx);
