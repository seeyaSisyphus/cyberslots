/**
 * opencodeToolEvents — opencode v2 主工具事件流与 todos（plan.update）归一化。
 *
 * 从 `OpencodeAdapter` 抽出的工具生命周期分发器：维护工具名/主体缓存
 * （`toolNames` / `toolTitles`）、看门狗工具持锁（契约 247）、普通工具开卡/终态合并
 * （委托 `ToolCardController`）、`SUBAGENT_TOOL` 经回调交给 `OpencodeSubagents`，
 * 以及 `todowrite` 的合法性校验与 `plan.update` 上报。
 */

import type { PlanEntry, ToolCallContent } from '@shared/types';
import type { EngineEventSink } from '../EngineAdapter';
import type { ToolCardController } from '../lifecycle/toolCardController';
import { buildToolCard, buildToolContent, type ToolCardOpts } from '../toolCard';
import { compatAudit } from '../compatAudit';
import { TODO_TOOL, todoSnapshot } from './opencodeProtocol';
import {
  SUBAGENT_TOOL,
  firstString,
  mapToolKind,
  toolInputContent,
  toolResultText,
} from './opencodeFrames';

type Json = Record<string, unknown>;

export interface OpencodeToolEventsHost {
  getSessionId: () => string;
  getTurnId: () => number;
  isTurnActive: () => boolean;
  toolCards: ToolCardController;
  toolCardOpts: ToolCardOpts;
  holdTool: (callId: string) => void;
  releaseTool: (callId: string) => void;
  emit: EngineEventSink;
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
    input: Json,
    content: ToolCallContent | undefined,
  ) => boolean;
  onSubagentSettled: (
    callId: string,
    turnId: number,
    name: string,
    d: Json,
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

  /** 处理一条 v2 `session.tool.*` 事件。 */
  onToolEvent(type: string, d: Json): void {
    const callId = String(d.id ?? '');
    if (!callId) return;
    if (type === 'session.tool.called') this.host.holdTool(callId);
    else if (type === 'session.tool.success' || type === 'session.tool.failed') this.host.releaseTool(callId);
    const name = firstString(d.name, this.toolNames.get(callId)) ?? 'tool';
    if (name !== 'tool') this.toolNames.set(callId, name);
    if (name === 'tool') {
      compatAudit.record('opencode', 'parse-error', 'tool:unknown-name');
      return;
    }
    const isTodo = name === TODO_TOOL;
    if (name.toLowerCase().includes('todo') && !isTodo) compatAudit.record('opencode', 'parse-error', 'todo:unknown-tool');
    const turnId = this.host.getTurnId();

    switch (type) {
      case 'session.tool.input.started': {
        if (isTodo) return;
        const frame = {
          turnId,
          toolCallId: callId,
          title: this.toolTitles.get(callId) ?? name,
          toolKind: mapToolKind(name),
          toolName: name,
          status: 'in_progress' as const,
        };
        if (name === SUBAGENT_TOOL) {
          const card = buildToolCard(frame, this.host.toolCardOpts);
          if (card) this.host.emit(card);
          return;
        }
        this.host.toolCards.emitOpen({ ...frame, mode: 'patch' });
        return;
      }
      case 'session.tool.progress': {
        const meta = (d.metadata ?? {}) as Json;
        const childId = firstString(meta.sessionID, meta.sessionId);
        if (childId && name === SUBAGENT_TOOL) {
          this.host.onSubagentProgress(callId, name, childId, firstString(meta.description), firstString(meta.agent));
        }
        return;
      }
      case 'session.tool.called': {
        if (isTodo) return;
        const input = (d.input ?? {}) as Json;
        let content = toolInputContent(name, input);
        if (name === SUBAGENT_TOOL) {
          const captured = this.host.captureSubagentPrompt(input.prompt);
          if (captured) content = { ...(content ?? {}), ...captured };
          const agentType = firstString(input.agent, input.subagent_type);
          if (agentType) content = { ...(content ?? {}), subagent: { ...(content?.subagent ?? {}), agentType } };
          if (this.host.onSubagentCalled(callId, turnId, name, input, content)) return;
        }
        const loc = firstString(input.path, input.filePath, input.file);
        const subjectRaw = firstString(input.description, input.command, input.pattern, input.path);
        const subject = subjectRaw && subjectRaw.trim() ? subjectRaw : name;
        this.toolTitles.set(callId, subject);
        const frame = {
          turnId,
          toolCallId: callId,
          title: subject,
          toolKind: mapToolKind(name),
          toolName: name,
          status: 'in_progress' as const,
          content,
          locations: loc ? [loc] : undefined,
        };
        if (name === SUBAGENT_TOOL) {
          const card = buildToolCard(frame, this.host.toolCardOpts);
          if (card) this.host.emit(card);
          return;
        }
        this.host.toolCards.emitOpen({ ...frame, mode: 'patch' });
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const failed = type === 'session.tool.failed';
        if (isTodo) {
          if (!failed) this.absorbTodos(d);
          return;
        }
        if (this.host.isBgSettled(callId)) return;
        const output = toolResultText(d);
        if (name === SUBAGENT_TOOL) {
          this.host.onSubagentSettled(callId, turnId, name, d, output, failed, this.toolTitles.get(callId));
          return;
        }
        const resultContent = buildToolContent({
          text: failed ? String(((d.error ?? {}) as Json).message ?? output) : output,
        });
        this.host.toolCards.emitSettle({
          turnId,
          toolCallId: callId,
          mode: 'snapshot',
          toolName: name,
          toolKind: mapToolKind(name),
          title: this.toolTitles.get(callId) ?? name,
          status: failed ? 'failed' : 'completed',
          ...(resultContent === undefined ? {} : { content: resultContent }),
        });
        return;
      }
      default:
        return;
    }
  }

  /** todowrite 成功帧 → plan.update。 */
  absorbTodos(d: Json): void {
    if (!this.host.isTurnActive()) {
      compatAudit.record('opencode', 'parse-error', 'todo:no-active-turn');
      return;
    }
    if (String(d.sessionID ?? '') !== this.host.getSessionId()) {
      compatAudit.record('opencode', 'parse-error', 'todo:foreign-session');
      return;
    }
    const snap = todoSnapshot(((d.metadata ?? {}) as Json).todos);
    if (!snap.ok) {
      compatAudit.record('opencode', 'parse-error', `todo:${snap.reason}`);
      return;
    }
    if (snap.dropped) compatAudit.record('opencode', 'parse-error', 'todo:partial-invalid');
    if (snap.unknownStatus) compatAudit.record('opencode', 'parse-error', 'todo:unknown-status');
    this.host.emitPlanUpdate(this.host.getTurnId(), snap.entries);
  }
}
