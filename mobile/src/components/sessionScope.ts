import { createContext, useContext } from 'react';

import type { RemoteWorkflowAgentTranscript } from '../rpc/protocol';

/** 当前会话 id 的极简通道（工具卡按需拉正文用）。
 *
 *  为什么需要：`TurnParts` 的四个卡组件（ToolLine / ShellCard / EditCard / TaskCard）
 *  都没有 sessionId，而「按需拉取工具卡大正文」既要用它做缓存键、又要做
 *  `session.messageBody` 的入参。透传要穿过 StreamItems → MessageBubble → 卡组件
 *  多层，一个 context 比五层 prop drilling 聚焦；独立成文件避免
 *  TurnParts ⇄ SessionPage 循环引用。
 *
 *  缺省空串：不在会话页内的渲染（单测、快照预览）拿到空串时按需拉取直接失败返回，
 *  卡保持折叠 —— 与「旧桌面无此方法」同一条容忍路径。 */
export const SessionIdContext = createContext<string>('');

export function useSessionId(): string {
  return useContext(SessionIdContext);
}

/** 工具卡大正文的**取回通道**（默认走 session.messageBody）。
 *
 *  为什么需要单独一层：赛马角色会话带 `raceId`，被 `session.messageBody` 的守卫
 *  按 4004 一律拒（赛马会话不进 session 面，是既有防线）；但 `race.messages` 的投影
 *  同样带 `*Deferred` 标记。泳道因此必须走自己的 `race.messageBody {raceId, role, messageId}`
 *  —— 信任边界与 `race.messages` 完全一致。
 *
 *  缺省 = 会话面通道；泳道用 Provider 覆盖成 race 通道。返回 false 表示取回失败
 *  （卡保持折叠、可重试），调用方一律容忍。 */
export type MessageBodyFetcher = (messageId: string) => Promise<boolean>;

export const MessageBodyFetcherContext = createContext<MessageBodyFetcher | null>(null);

export function useMessageBodyFetcher(): MessageBodyFetcher | null {
  return useContext(MessageBodyFetcherContext);
}

/** Workflow 子代理逐字转录的**取回通道**（默认走 `session.workflowTranscript`）。
 *
 *  与 `MessageBodyFetcher` 同一条理由：赛马角色会话带 `raceId`，
 *  `session.workflowTranscript` 的会话面守卫按 4004 一律拒；泳道内 Workflow 卡的
 *  「查看执行过程」必须改走 `race.workflowTranscript {raceId, role, messageId, agentId}`
 *  （信任边界与 `race.messageBody` 一致），否则泳道里永远拉不到且会跟着 3s 轮询
 *  无限失败空转。
 *
 *  缺省 = null（会话面直调）；泳道用 Provider 覆盖成 race 通道。 */
export type WorkflowTranscriptFetcher = (
  messageId: string,
  agentId: string,
) => Promise<RemoteWorkflowAgentTranscript>;

export const WorkflowTranscriptFetcherContext = createContext<WorkflowTranscriptFetcher | null>(null);

export function useWorkflowTranscriptFetcher(): WorkflowTranscriptFetcher | null {
  return useContext(WorkflowTranscriptFetcherContext);
}
