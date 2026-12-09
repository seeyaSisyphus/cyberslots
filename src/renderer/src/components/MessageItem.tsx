/**
 * MessageItem — renders each UnifiedMessage kind in the conversation
 * stream, codex-desktop style: right-aligned gray user bubbles, clean
 * left-aligned AI markdown, compact tool rows, collapsible thinking,
 * and a per-answer stats footer (上行/缓存/下行/tts/用时/费用).
 */

import { memo, type ComponentProps } from 'react';

import { isCompactionNotice } from '@shared/compaction';
import {
  extractFallbackSessionLinkReturn,
  parseSessionLinkReturnEnvelope,
} from '@shared/sessionLinkReturn';
import { assertNever, toolPresentationOf } from '@shared/toolPresentation';
import type { TurnUsageCost, UnifiedMessage } from '@shared/types';
import type { TurnMetrics } from '@shared/usageSummary';
import { CompactionCard } from './CompactionCard';
import { FileTypeIcon } from './FileTypeIcon';
import MdLink from './MdLink';
import { MdRender } from './MdRender';
import { ReviewCard } from './ReviewCard';
import { RowIconSlot } from './RowIconSlot';
import { SkillProposalCard } from './SkillProposalCard';
import { SystemMessageItem } from './SystemMessageItem';
import { TaskCard } from './TaskCard';
import { WorkflowCard } from './WorkflowCard';
import { Collapsible } from './stream/leaves/Collapsible';
import { EditCard } from './stream/leaves/EditCard';
import { ErrorCard } from './stream/leaves/ErrorCard';
import { MdCode } from './stream/leaves/MdCode';
import { MonitorCard } from './stream/leaves/MonitorCard';
import { PlanDocCard } from './stream/leaves/PlanDocCard';
import { RaceResultDivider } from './stream/leaves/RaceResultDivider';
import { DecisionRecord, QuestionRecord, TodoCard } from './stream/leaves/RecordCards';
import { ShellCard } from './stream/leaves/ShellCard';
import { SnapshotRun } from './stream/leaves/SnapshotRun';
import { ThinkingBlock } from './stream/leaves/ThinkingBlock';
import { ToolLine } from './stream/leaves/ToolLine';
import { TurnStats } from './stream/leaves/TurnStats';
import { UserBubble, buildQuestionCopyHtml, canUndoMessage } from './stream/leaves/UserBubble';

/** 图标映射已整体外移到叶子模块（契约 448/452，`UserDocumentChips` 共用同一真源）；
 *  这里保留 re-export 维持既有公开面（`race/RaceSetup` 仍从本模块取）。 */
export { FileTypeIcon };

/** 桌面流叶子已搬到 `./stream/leaves/*`（设计 R15：破 `MessageItem ↔ SubagentTranscript`
 *  的 ESM 环）。本模块保留同名 re-export 维持既有公开面 —— `MessageList`、`WorkflowRail`
 *  与既有单测仍从这里取；本地调用点直接用上面的同一批导入。单实现，无第二份定义
 *  （契约 202「禁止半迁移」）。 */
export { Collapsible, ShellCard, SnapshotRun, ThinkingBlock, ToolLine };

/** `MdCode` / `UserBubble` 及其复制、回退纯函数已搬到 `./stream/leaves/*`（R18：
 *  彻底破 `MessageItem ↔ SubagentTranscript` 环）。同名 re-export 维持既有公开面：
 *  `SubagentTranscript` 已直接走叶子；`MessageItem.copyHtml/copyQuestion/canUndo`
 *  单测仍从本模块取。 */
export { MdCode, UserBubble, buildQuestionCopyHtml, canUndoMessage };

export { RowIconSlot };

/** 动态工作流聚合卡已整体搬到 `./WorkflowCard`（设计 R16 / B9*）。本模块保留同名
 *  re-export 维持既有公开面：`WorkflowRail`、`MessageList` 与既有单测仍从这里取
 *  （契约 202「禁止半迁移」—— 单实现，无第二份定义）。 */
export { WorkflowCard };

type SessionMdOverrides = {
  code: NonNullable<ComponentProps<typeof MdRender>['code']>;
  a: NonNullable<ComponentProps<typeof MdRender>['a']>;
};

const SESSION_MD_OVERRIDES_MAX = 128;
const sessionMdOverridesCache = new Map<string, SessionMdOverrides>();

/** 按 sessionId 缓存稳定的 code/a 渲染器引用，杜绝流式 60Hz 更新时行内代码/代码块/链接整批卸载重建。 */
function getSessionMdOverrides(sessionId: string): SessionMdOverrides {
  const hit = sessionMdOverridesCache.get(sessionId);
  if (hit) {
    sessionMdOverridesCache.delete(sessionId);
    sessionMdOverridesCache.set(sessionId, hit);
    return hit;
  }
  const created: SessionMdOverrides = {
    code: (props) => <MdCode {...props} sessionId={sessionId} />,
    a: (props) => <MdLink {...props} sessionId={sessionId} />,
  };
  if (sessionMdOverridesCache.size >= SESSION_MD_OVERRIDES_MAX) {
    const oldest = sessionMdOverridesCache.keys().next().value;
    if (oldest !== undefined) sessionMdOverridesCache.delete(oldest);
  }
  sessionMdOverridesCache.set(sessionId, created);
  return created;
}

function MessageItem({
  msg,
  sessionId,
  conclusionText,
  turnCost,
  turnMetrics,
}: {
  msg: UnifiedMessage;
  sessionId: string;
  conclusionText?: string;
  /** 该 turn_end 统计行的估算费用（未匹配费率/不可计算时缺省）。 */
  turnCost?: TurnUsageCost;
  /** 该 turn_end 的单回合过程指标（@shared/usageSummary.summarizeTurnMetrics 产出）。 */
  turnMetrics?: TurnMetrics;
}): JSX.Element | null {
  switch (msg.kind) {
    case 'user': {
      // 赛马结果汇报：渲染为轻量里程碑分割线，而非普通用户气泡或厚重大卡片。
      if (msg.raceResult) return <RaceResultDivider msg={msg} />;
      const strictReturn = parseSessionLinkReturnEnvelope(msg.text);
      const parsedReturn = strictReturn ?? extractFallbackSessionLinkReturn(msg.text);
      if (parsedReturn) {
        const isFallback = !strictReturn;
        return (
          <>
            {parsedReturn.items.map((item, idx) => (
              <SystemMessageItem
                key={`${item.linkId}_${idx}`}
                sessionId={sessionId}
                msg={{
                  kind: 'system',
                  id: `${msg.id}_slr_${idx}`,
                  turnId: msg.turnId,
                  text: item.body,
                  notice: {
                    type: 'sessionLink',
                    linkId: item.linkId,
                    action: 'returned',
                    targetSessionId: item.fromSessionId,
                    targetTitle: item.fromTitle,
                    ...(item.body && item.body !== '(empty)' ? { summary: item.body } : {}),
                    ...(isFallback ? { summaryTruncated: true } : {}),
                  },
                  createdAt: msg.createdAt,
                }}
              />
            ))}
          </>
        );
      }
      return <UserBubble msg={msg} sessionId={sessionId} />;
    }

    case 'text': {
      if (msg.planDoc) return <PlanDocCard msg={msg} sessionId={sessionId} />;
      // 严格判定（isCompactionNotice）：只有**整条消息本身就是**压缩提示才收成卡片；
      // 正文里提到「压缩上下文」四个字（说明文档、示意图）必须走正文 markdown 渲染。
      if (isCompactionNotice(msg.text)) return <CompactionCard text={msg.text} />;
      // 正文 markdown 一律走唯一渲染壳 MdRender：归一走 @shared/mdFence 真源
      // （模型漏写开栏 / 开栏粘正文导致「正文被误渲染成代码块」的根治），
      // 折叠闸门与 `pre` 覆写由壳固定。调用方**不要**再自行 repairStrayFence。
      const mdOverrides = getSessionMdOverrides(sessionId);
      return (
        <MdRender
          text={msg.text}
          streaming={msg.streaming === true}
          className="md-body max-w-none"
          sessionId={sessionId}
          messageId={msg.id}
          code={mdOverrides.code}
          a={mdOverrides.a}
        />
      );
    }

    case 'thinking':
      return <ThinkingBlock text={msg.text} streaming={msg.streaming} createdAt={msg.createdAt} durationMs={msg.durationMs} />;

    case 'tool_call':
      return <ToolCallItem msg={msg} sessionId={sessionId} />;

    case 'plan':
      // 内联 To-dos 卡片（同一条消息随 plan.update 就地刷新状态）；
      // Composer 上方的 PlanWidget 仍作为常驻进度条。
      return <TodoCard entries={msg.entries} />;

    case 'permission':
      return <DecisionRecord msg={msg} />;

    case 'ask_user':
      return <QuestionRecord msg={msg} />;

    case 'error':
      return <ErrorCard msg={msg} sessionId={sessionId} />;

    case 'turn_end':
      return <TurnStats msg={msg} sessionId={sessionId} conclusionText={conclusionText ?? ''} turnCost={turnCost} turnMetrics={turnMetrics} />;

    case 'system':
      return <SystemMessageItem msg={msg} sessionId={sessionId} />;

    default:
      return null;
  }
}

/** 工具调用分派：呈现分类的唯一真源在 @shared/toolPresentation（双端共用）。
 *  本地不再写 workflow / task / 花名册 等第二套判定 — 新增一类产物卡只改真源
 *  与本 switch（见契约 202）。 */
export function ToolCallItem({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'tool_call' }>; sessionId: string }): JSX.Element {
  const presentation = toolPresentationOf(msg);
  switch (presentation) {
    case 'monitor':
      return <MonitorCard msg={msg} />;
    case 'workflow':
      return <WorkflowCard msg={msg} sessionId={sessionId} />;
    case 'review':
      return <ReviewCard msg={msg} sessionId={sessionId} />;
    case 'skillProposal':
      return <SkillProposalCard msg={msg} sessionId={sessionId} />;
    case 'compact':
      return <CompactionCard title={msg.title} status={msg.status} fallbackSettled={msg.content?.bgFallbackSettled} />;
    case 'task':
      return <TaskCard msg={msg} sessionId={sessionId} />;
    case 'edit':
      return <EditCard msg={msg} sessionId={sessionId} />;
    case 'shell':
      return <ShellCard msg={msg} />;
    case 'line':
      // line / agent 类（ListAgents、SendMessage、MCP…）：一次性查询只成行。
      return <ToolLine msg={msg} />;
  }
  // 穷尽性守卫：新增 presentation 而这里漏接线 → typecheck 报错（不静默降级）。
  return assertNever(presentation);
}

/** React.memo + 引用比较：流式更新时只有尾部消息对象引用变化，其余
 *  MessageItem 直接跳过重渲染（热路径 P1，配合 foldMessage 尾替换）。 */
const MessageItemMemo = memo(
  MessageItem,
  (prev, next) =>
    prev.msg === next.msg &&
    prev.sessionId === next.sessionId &&
    prev.conclusionText === next.conclusionText &&
    prev.turnCost === next.turnCost &&
    prev.turnMetrics === next.turnMetrics,
);
export default MessageItemMemo;
