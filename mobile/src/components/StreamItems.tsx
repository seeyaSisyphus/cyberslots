/**
 * StreamItems - 一路 agent 消息流的通用渲染出口（SessionPage 主对话 /
 * 赛马角色执行过程抽屉共用）。
 *
 * 管线与 SessionPage 完全一致：buildStream 分组（read/search/fetch -> explore、
 * execute -> shell、紧邻思考回拉组头）-> foldFinishedTurns 回合折叠（已结束回合的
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
import { buildStream, foldFinishedTurns, type RenderItemOf, type StreamItemOf } from '@shared/turnFold';
import type { RemoteSelectionRef } from '../rpc/protocol';

/** 单项渲染上下文：可选项缺省时组件各自退化为只读/默认态。 */
export interface StreamRenderContext {
  /** turn_end 统计行信息卡用的会话引擎/模型（缺省仍渲染统计，只是没有引擎名）。 */
  sessionEngine?: string;
  sessionModelId?: string;
  /** 各回合结论正文（TurnStats 复制结论用）；不传则统计行只给复制回答。 */
  turnTexts?: Map<number, string[]>;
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
  busy?: boolean;
  /** user 消息本机预览图/缓存图（同 MessageBubble.previews 口径）。 */
  userPreviews?: (msgId: string) => string[] | undefined;
}

/** 消息 -> 渲染项（含回合折叠）。hideTurnStats 只影响最终列表，折叠边界照旧。 */
export function buildRenderItems(messages: RemoteMessage[], opts?: { hideTurnStats?: boolean }): RenderItem[] {
  const items = foldFinishedTurns(buildStream(messages), messages);
  if (!opts?.hideTurnStats) return items;
  return items.filter((it) => !(it.type === 'msg' && it.msg.kind === 'turn_end'));
}

/** 单条流项稳定 key（RenderItem 用 messageWindow.renderItemKey，Worked 内层用本函数）。 */
export function streamItemKey(it: StreamItem): string {
  return it.type === 'tools' ? it.id : it.msg.id;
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
      onOpenFileRef={ctx.onOpenFileRef}
      onOpenSelection={ctx.onOpenSelection}
      busy={ctx.busy}
    />
  );
}

/** 渲染项渲染：worked 折叠行走 WorkedForRow，其余透传流项。 */
export function RenderItemNode({ it, ctx }: { it: RenderItem; ctx: StreamRenderContext }): JSX.Element {
  if (it.type === 'worked') {
    return (
      <WorkedForRow
        durationMs={it.durationMs}
        items={it.items}
        renderItem={(child) => <StreamItemNode key={streamItemKey(child)} it={child} ctx={ctx} />}
      />
    );
  }
  return <StreamItemNode it={it} ctx={ctx} />;
}
