/**
 * opencodeToolEvents — opencode v2 主工具事件流与 todos（plan.update）归一化。
 *
 * 从 `OpencodeAdapter` 抽出的工具生命周期分发器：维护工具名/主体缓存
 * （`toolNames` / `toolTitles`）、看门狗工具持锁（契约 247）、普通工具开卡/终态合并
 * （委托 `ToolCardController`）、`SUBAGENT_TOOL` 经回调交给 `OpencodeSubagents`，
 * 以及 `todowrite` 的合法性校验与 `plan.update` 上报。
 */

import type { PlanEntry, ToolCallContent, ToolCallStatus } from '@shared/types';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolContent } from '../toolCard';
import { compatAudit } from '../compatAudit';
import { TODO_TOOL, type TodoSnapshot } from './opencodeProtocol';
import { SUBAGENT_TOOL, mapToolKind } from './opencodeFrames';
import { calledToolContent } from './dialectInbound';
import type { OpencodeDecodedToolEvent } from './opencodeWireDecoder';
export interface OpencodeToolEventsHost {
  getSessionId: () => string;
  getTurnId: () => number;
  isTurnActive: () => boolean;
  toolCards: ToolCardController;
  holdTool: (callId: string) => void;
  releaseTool: (callId: string) => void;
  emitPlanUpdate: (turnId: number, entries: PlanEntry[]) => void;
  captureSubagentPrompt: (prompt: unknown) => { taskPrompt?: string } | undefined;
  isBgSettled: (callId: string) => boolean;
  onSubagentProgress: (
    callId: string,
    name: string,
    childId: string,
    description: string | undefined,
    agent: string | undefined,
  ) => void;
  onSubagentCalled: (
    callId: string,
    turnId: number,
    name: string,
    input: { description?: string; agent?: string; background: boolean },
    content: ToolCallContent | undefined,
  ) => boolean;
  onSubagentSettled: (
    callId: string,
    turnId: number,
    name: string,
    settled: { childSessionId?: string; subagentStatus: ToolCallStatus },
    output: string,
    failed: boolean,
    fallbackTitle: string | undefined,
  ) => void;
}
export class OpencodeToolEvents {
  readonly toolNames = new Map<string, string>();
  readonly toolTitles = new Map<string, string>();

  constructor(private readonly host: OpencodeToolEventsHost) {}

  clear(): void {
    this.toolNames.clear();
    this.toolTitles.clear();
  }

  /** 处理一条已解码的 v2 `session.tool.*` 事件。 */
  onDecodedToolEvent(evt: OpencodeDecodedToolEvent): void {
    const callId = evt.callId;
    if (!callId) return;
    if (evt.kind === 'session.tool.called') this.host.holdTool(callId);
    else if (evt.kind === 'session.tool.success' || evt.kind === 'session.tool.failed') this.host.releaseTool(callId);
    const name = evt.rawName ?? this.toolNames.get(callId) ?? 'tool';
    if (name !== 'tool') this.toolNames.set(callId, name);
    if (name === 'tool') {
      compatAudit.record('opencode', 'parse-error', 'tool:unknown-name');
      return;
    }
    const isTodo = name === TODO_TOOL;
    if (name.toLowerCase().includes('todo') && !isTodo) compatAudit.record('opencode', 'parse-error', 'todo:unknown-tool');
    const turnId = this.host.getTurnId();

    switch (evt.kind) {
      case 'session.tool.input.started': {
        if (isTodo) return;
        this.host.toolCards.emitOpen({
          turnId,
          toolCallId: callId,
          mode: 'patch',
          title: this.toolTitles.get(callId) ?? name,
          toolKind: mapToolKind(name),
          toolName: name,
          status: 'in_progress',
        });
        return;
      }
      case 'session.tool.progress': {
        if (evt.childSessionId && name === SUBAGENT_TOOL) {
          this.host.onSubagentProgress(callId, name, evt.childSessionId, evt.description, evt.agent);
        }
        return;
      }
      case 'session.tool.called': {
        if (isTodo) return;
        let content = calledToolContent(name, evt);
        if (name === SUBAGENT_TOOL) {
          const captured = this.host.captureSubagentPrompt(evt.prompt);
          if (captured) content = { ...(content ?? {}), ...captured };
          if (evt.agentType) content = { ...(content ?? {}), subagent: { ...(content?.subagent ?? {}), agentType: evt.agentType } };
          if (
            this.host.onSubagentCalled(
              callId,
              turnId,
              name,
              { description: evt.description, agent: evt.agentType, background: evt.background },
              content,
            )
          ) {
            return;
          }
        }
        const subject = evt.subject ?? name;
        this.toolTitles.set(callId, subject);
        this.host.toolCards.emitOpen({
          turnId,
          toolCallId: callId,
          mode: 'patch',
          title: subject,
          toolKind: mapToolKind(name),
          toolName: name,
          status: 'in_progress',
          content,
          locations: evt.loc ? [evt.loc] : undefined,
        });
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        if (isTodo) {
          if (!evt.failed && evt.todoSnap) this.absorbTodos(evt.sessionID, evt.todoSnap);
          return;
        }
        if (this.host.isBgSettled(callId)) return;
        if (name === SUBAGENT_TOOL) {
          this.host.onSubagentSettled(
            callId,
            turnId,
            name,
            { childSessionId: evt.childSessionId, subagentStatus: evt.subagentStatus },
            evt.output,
            evt.failed,
            this.toolTitles.get(callId),
          );
          return;
        }
        const resultContent = buildToolContent({
          text: evt.failed ? (evt.errorMessage ?? evt.output) : evt.output,
        });
        this.host.toolCards.emitSettle({
          turnId,
          toolCallId: callId,
          mode: 'snapshot',
          toolName: name,
          toolKind: mapToolKind(name),
          title: this.toolTitles.get(callId) ?? name,
          status: evt.failed ? 'failed' : 'completed',
          ...(resultContent === undefined ? {} : { content: resultContent }),
        });
        return;
      }
    }
  }

  /** todowrite 成功帧 → plan.update。 */
  absorbTodos(sessionID: string, snap: TodoSnapshot): void {
    if (!this.host.isTurnActive()) {
      compatAudit.record('opencode', 'parse-error', 'todo:no-active-turn');
      return;
    }
    if (sessionID !== this.host.getSessionId()) {
      compatAudit.record('opencode', 'parse-error', 'todo:foreign-session');
      return;
    }
    if (!snap.ok) {
      compatAudit.record('opencode', 'parse-error', `todo:${snap.reason}`);
      return;
    }
    if (snap.dropped) compatAudit.record('opencode', 'parse-error', 'todo:partial-invalid');
    if (snap.unknownStatus) compatAudit.record('opencode', 'parse-error', 'todo:unknown-status');
    this.host.emitPlanUpdate(this.host.getTurnId(), snap.entries);
  }
}
