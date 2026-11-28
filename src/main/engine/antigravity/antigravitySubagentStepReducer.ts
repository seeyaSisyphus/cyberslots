/**
 * antigravitySubagentStepReducer — Antigravity 子代理步骤归约器（实时 tailer 与离线 reader 唯一真源）。
 *
 * 解决三类多波次与线协议边界：
 *  1) 识别父代理跨波次 `send_message` 追问（`step_index > 0` 的 `SYSTEM_MESSAGE [Message] sender=<parent>`）
 *     为独立 `'user'` 条目，同时严格排除 Step 0（已由 `st-prompt` 承载）、内部 `Reminder:`
 *     无信封提醒、孙子代理回信（`invoke_subagent`/`start_subagent`/`swarm(add)` 认领）与同级私信；
 *  2) 将子代理成功发回父代理的 `send_message(Message=...)` 保留为可读 `'text'` 条目，
 *     并在同波次内与 `PLANNER_RESPONSE.content` 做双向等价去重（先正文后发信 & 先发信后复述均不双份渲染；
 *     简短 ack 仍保留并在相邻段落前补 `'\n\n'`，保证离线与实时视图逐段一致）；
 *  3) 提取可选步骤墙钟时间戳 `created_at`，使每波次 `Worked for` 耗时准确还原。
 */
import type { AntigravityTranscriptStep, TranscriptToolCall } from './antigravityTranscriptWatch';
import { isValidAntigravitySessionId } from './antigravityTranscriptWatch';
import { acpSubagentConversationIds, acpSwarmAction, antigravityArg } from './antigravityAcp';
import { canonicalSwarmToolName } from './dialect';
import { parseAntigravitySendMessageResult } from './antigravitySubagentLifecycle';
import { parseAgyJsonRecord } from './dialect/wireParse';

export interface AntigravityTranscriptToolDescription {
  toolName: string;
  toolKind: string;
  text: string;
  input?: string;
}

export interface AntigravitySubagentPendingSend {
  recipient?: string;
  message: string;
}

export interface AntigravitySubagentStepCursor {
  selfChildId?: string;
  knownParentIds: string[];
  knownGrandchildIds: string[];
  pendingGrandchildSteps: number[];
  pendingSendMessages: Record<number, AntigravitySubagentPendingSend>;
  lastAssistantText?: string;
  lastEmittedSendMessage?: string;
  lastEmittedKind?: 'think' | 'text' | 'tool_call' | 'tool_result' | 'user';
  seenStepZero?: boolean;
}

export interface AntigravityStepReducerSink {
  pushUser(text: string): void;
  pushThink(text: string, prependParagraphBreak: boolean): void;
  pushToolCall(call: TranscriptToolCall, desc: AntigravityTranscriptToolDescription): void;
  pushToolResult(step: Extract<AntigravityTranscriptStep, { kind: 'generic' }>, ok: boolean, output?: string): boolean;
  pushText(text: string, prependParagraphBreak: boolean): void;
}

export function createAntigravitySubagentStepCursor(opts?: {
  parentSessionId?: string;
  selfChildId?: string;
}): AntigravitySubagentStepCursor {
  const selfChildId = opts?.selfChildId?.trim() || undefined;
  const parent = opts?.parentSessionId?.trim();
  const knownParentIds: string[] = [];
  if (parent && parent !== selfChildId && isValidAntigravitySessionId(parent)) {
    knownParentIds.push(parent);
  }
  return {
    ...(selfChildId ? { selfChildId } : {}),
    knownParentIds,
    knownGrandchildIds: [],
    pendingGrandchildSteps: [],
    pendingSendMessages: {},
  };
}

export function isAntigravitySubagentStepCursor(
  raw: unknown,
): raw is AntigravitySubagentStepCursor {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Partial<AntigravitySubagentStepCursor>;
  return (
    Array.isArray(r.knownParentIds) &&
    Array.isArray(r.knownGrandchildIds) &&
    Array.isArray(r.pendingGrandchildSteps) &&
    !!r.pendingSendMessages &&
    typeof r.pendingSendMessages === 'object'
  );
}

export function cloneAntigravitySubagentStepCursor(
  cursor: AntigravitySubagentStepCursor,
): AntigravitySubagentStepCursor {
  const pendingSendMessages: Record<number, AntigravitySubagentPendingSend> = {};
  for (const [k, v] of Object.entries(cursor.pendingSendMessages)) {
    pendingSendMessages[Number(k)] = { ...v };
  }
  return {
    ...(cursor.selfChildId !== undefined ? { selfChildId: cursor.selfChildId } : {}),
    knownParentIds: [...cursor.knownParentIds],
    knownGrandchildIds: [...cursor.knownGrandchildIds],
    pendingGrandchildSteps: [...cursor.pendingGrandchildSteps],
    pendingSendMessages,
    ...(cursor.lastAssistantText !== undefined ? { lastAssistantText: cursor.lastAssistantText } : {}),
    ...(cursor.lastEmittedSendMessage !== undefined ? { lastEmittedSendMessage: cursor.lastEmittedSendMessage } : {}),
    ...(cursor.lastEmittedKind !== undefined ? { lastEmittedKind: cursor.lastEmittedKind } : {}),
    ...(cursor.seenStepZero !== undefined ? { seenStepZero: cursor.seenStepZero } : {}),
  };
}

/** 从精简转录切换到完整转录时保留身份表与尚未结算的跨界挂起步。 */
export function preserveAntigravityCursorForResync(
  cursor: AntigravitySubagentStepCursor,
  skipUntilStepIndex: number,
): void {
  cursor.pendingGrandchildSteps = cursor.pendingGrandchildSteps.filter((idx) => idx > skipUntilStepIndex);
  for (const key of Object.keys(cursor.pendingSendMessages)) {
    if (Number(key) <= skipUntilStepIndex) {
      delete cursor.pendingSendMessages[Number(key)];
    }
  }
}

export function extractAntigravityStepTimestamp(line: string): number | undefined {
  if (!line.includes('created_at')) return undefined;
  try {
    const rec = parseAgyJsonRecord(line.trim());
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return undefined;
    const raw = (rec as Record<string, unknown>).created_at;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw > 1e12 ? raw : raw * 1000;
    }
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeReportText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value);
}

function isGrandchildDispatchCall(call: TranscriptToolCall): boolean {
  const swarmTool = canonicalSwarmToolName(call.name);
  return (
    /^(?:invoke|start)_subagent$/i.test(call.name) ||
    (swarmTool === 'swarm' && acpSwarmAction(call.args) === 'add')
  );
}

export function reduceAntigravitySubagentStep(params: {
  cursor: AntigravitySubagentStepCursor;
  step: AntigravityTranscriptStep;
  cwd: string;
  describeToolCall: (call: TranscriptToolCall, cwd: string) => AntigravityTranscriptToolDescription;
  sink: AntigravityStepReducerSink;
}): void {
  const { cursor, step, cwd, describeToolCall, sink } = params;

  if (step.kind === 'checkpoint') return;

  if (step.kind === 'system') {
    const msg = step.subagentMessage;
    if (!msg) return;
    const sender = msg.childId.trim();
    if (step.stepIndex === 0) {
      cursor.seenStepZero = true;
      if (
        sender &&
        sender !== cursor.selfChildId &&
        !cursor.knownGrandchildIds.includes(sender) &&
        isValidAntigravitySessionId(sender)
      ) {
        pushUnique(cursor.knownParentIds, sender);
      }
      return;
    }
    if (!sender || sender === cursor.selfChildId || cursor.knownGrandchildIds.includes(sender)) {
      return;
    }
    if (cursor.knownParentIds.length > 0) {
      if (!cursor.knownParentIds.includes(sender)) return;
    } else if (isValidAntigravitySessionId(sender)) {
      pushUnique(cursor.knownParentIds, sender);
    } else {
      return;
    }
    if (!msg.text.trim()) return;
    cursor.lastAssistantText = undefined;
    cursor.lastEmittedSendMessage = undefined;
    sink.pushUser(msg.text);
    cursor.lastEmittedKind = 'user';
    return;
  }

  if (step.kind === 'planner') {
    if (step.thinking) {
      sink.pushThink(step.thinking, cursor.lastEmittedKind === 'think');
      cursor.lastEmittedKind = 'think';
    }
    for (const call of step.toolCalls) {
      if (isGrandchildDispatchCall(call) && !cursor.pendingGrandchildSteps.includes(call.resultStepIndex)) {
        cursor.pendingGrandchildSteps.push(call.resultStepIndex);
      }
      if (call.name.toLowerCase() === 'send_message') {
        const recipient = antigravityArg(call.args, 'Recipient', 'recipient')?.trim();
        const message = antigravityArg(call.args, 'Message', 'message');
        if (typeof message === 'string' && message.trim().length > 0) {
          cursor.pendingSendMessages[call.resultStepIndex] = {
            ...(recipient ? { recipient } : {}),
            message,
          };
        }
      }
      const desc = describeToolCall(call, cwd);
      sink.pushToolCall(call, desc);
      cursor.lastEmittedKind = 'tool_call';
    }
    if (step.content) {
      const normContent = normalizeReportText(step.content);
      const normSent = cursor.lastEmittedSendMessage ? normalizeReportText(cursor.lastEmittedSendMessage) : undefined;
      if (normSent && normContent === normSent) {
        cursor.lastAssistantText = step.content;
        return;
      }
      const prependBreak = cursor.lastEmittedKind === 'text';
      sink.pushText(step.content, prependBreak);
      cursor.lastAssistantText = prependBreak && cursor.lastAssistantText
        ? `${cursor.lastAssistantText}\n\n${step.content}`
        : step.content;
      cursor.lastEmittedKind = 'text';
    } else if (step.toolCalls.some((c) => c.name.toLowerCase() !== 'send_message')) {
      cursor.lastAssistantText = undefined;
    }
    return;
  }

  // `generic` 工具结果步
  const grandIdx = cursor.pendingGrandchildSteps.indexOf(step.stepIndex);
  const isRunning = step.status === 'RUNNING';
  if (grandIdx >= 0 && !isRunning) {
    cursor.pendingGrandchildSteps.splice(grandIdx, 1);
    if (step.content) {
      const childIds = acpSubagentConversationIds({
        content: [{ type: 'content', content: { type: 'text', text: step.content } }],
      });
      for (const gid of childIds) {
        if (gid === cursor.selfChildId) continue;
        pushUnique(cursor.knownGrandchildIds, gid);
        const parentIdx = cursor.knownParentIds.indexOf(gid);
        if (parentIdx >= 0) cursor.knownParentIds.splice(parentIdx, 1);
      }
    }
  }

  const pendingSend = cursor.pendingSendMessages[step.stepIndex];
  if (!isRunning) {
    delete cursor.pendingSendMessages[step.stepIndex];
  }

  const ok = !(step.status === 'ERROR' || step.status === 'INVALID');
  const output = step.content ?? step.error;
  if (sink.pushToolResult(step, ok, output)) {
    cursor.lastEmittedKind = 'tool_result';
  }

  if (isRunning || !pendingSend) return;

  const statusOk = !(
    step.status === 'ERROR' ||
    step.status === 'INVALID' ||
    step.status === 'CANCELED' ||
    step.status === 'CANCELLED' ||
    step.status === 'SKIPPED'
  );
  const sendRes = parseAntigravitySendMessageResult(step.content);
  if (!statusOk || !sendRes.ok) return;

  const recipient = pendingSend.recipient || sendRes.recipient;
  if (!recipient || cursor.knownGrandchildIds.includes(recipient)) return;
  if (!cursor.knownParentIds.includes(recipient)) return;

  const normMsg = normalizeReportText(pendingSend.message);
  if (!normMsg) return;
  if (cursor.lastAssistantText && normalizeReportText(cursor.lastAssistantText) === normMsg) return;
  if (cursor.lastEmittedSendMessage && normalizeReportText(cursor.lastEmittedSendMessage) === normMsg) return;

  sink.pushText(pendingSend.message, cursor.lastEmittedKind === 'text');
  cursor.lastEmittedSendMessage = pendingSend.message;
  cursor.lastAssistantText = pendingSend.message;
  cursor.lastEmittedKind = 'text';
}
