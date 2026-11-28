/**
 * xagentMessageView — `cyberslots-agents` MCP 工具调用的统一语义标签与正文明细格式化（双端共用）。
 *
 * 从 `turnFold.ts` 下沉以保持主折叠文件分支预算在上限以内。
 */

import { extractXAgentToolName, type XAgentToolName } from './mcpToolName';

export interface XAgentFormattedView {
  verb: string;
  object?: string;
  detail?: string;
}

export interface XAgentMessageViewHelpers {
  asRecord: (v: unknown) => Record<string, unknown> | undefined;
  trimmedString: (v: unknown) => string | undefined;
  parseResultJson: (text: string | undefined) => unknown;
}

const XAGENT_VERBS: Record<XAgentToolName, string> = {
  agent_spawn: 'Delegated',
  agent_wait: 'Waited',
  agent_send: 'Messaged',
  agent_resume: 'Resumed',
  agent_retask: 'Retasked',
  agent_cancel: 'Cancelled',
  agent_status: 'Checked',
};

function xagentTaskCountLabel(tasks: unknown[]): string {
  return `${tasks.length} ${tasks.length === 1 ? 'agent' : 'agents'}`;
}

function indentContinuation(text: string): string {
  return text.includes('\n') ? text.replace(/\n/g, '\n  ') : text;
}

function formatTaskLiveProgress(
  raw: unknown,
  asRecord: XAgentMessageViewHelpers['asRecord'],
  trimmedString: XAgentMessageViewHelpers['trimmedString'],
): string | undefined {
  const lp = asRecord(raw);
  if (!lp) return undefined;
  const phase = trimmedString(lp.phase);
  if (!phase) return undefined;
  const parts = [phase];
  if (typeof lp.toolCallCount === 'number' && Number.isFinite(lp.toolCallCount) && lp.toolCallCount > 0) {
    parts.push(`${Math.trunc(lp.toolCallCount)} tools`);
  }
  if (typeof lp.outputChars === 'number' && Number.isFinite(lp.outputChars) && lp.outputChars > 0) {
    parts.push(`${Math.trunc(lp.outputChars)} chars`);
  } else if (typeof lp.thinkingChars === 'number' && Number.isFinite(lp.thinkingChars) && lp.thinkingChars > 0) {
    parts.push(`${Math.trunc(lp.thinkingChars)} think`);
  }
  if (typeof lp.idleMs === 'number' && Number.isFinite(lp.idleMs) && lp.idleMs >= 0) {
    parts.push(`${Math.max(0, Math.round(lp.idleMs / 1000))}s idle`);
  }
  return parts.join(' · ');
}

function formatTaskListSuffix(
  taskRec: Record<string, unknown>,
  asRecord: XAgentMessageViewHelpers['asRecord'],
  trimmedString: XAgentMessageViewHelpers['trimmedString'],
): string {
  const summary = trimmedString(taskRec.resultSummary);
  const err = trimmedString(taskRec.error);
  if (err && summary) {
    return ` — Error: ${indentContinuation(err)}\n  Partial output: ${indentContinuation(summary)}`;
  }
  const lpText = formatTaskLiveProgress(taskRec.liveProgress, asRecord, trimmedString);
  const single = summary ?? err;
  const parts = [lpText, single ? indentContinuation(single) : undefined].filter(Boolean);
  return parts.length > 0 ? ` — ${parts.join(' | ')}` : '';
}

/** 格式化 XAgent 7 工具调用结果为 `{ verb, object?, detail? }`；非 XAgent 工具返回 `undefined`。 */
export function formatXAgentMessageView(
  toolName: string | undefined,
  raw: string | undefined,
  helpers: XAgentMessageViewHelpers,
  fallbackTitle?: string,
): XAgentFormattedView | undefined {
  const tool =
    extractXAgentToolName(toolName) ??
    (fallbackTitle && /cyberslots[-_]agents/i.test(fallbackTitle) ? extractXAgentToolName(fallbackTitle) : undefined);
  if (!tool) return undefined;

  const { asRecord, trimmedString, parseResultJson } = helpers;
  const verb = XAGENT_VERBS[tool];
  const rec = asRecord(parseResultJson(raw));
  if (!rec) return { verb };

  const singleTask = asRecord(rec.task);
  const src = singleTask ?? rec;

  let object: string | undefined;
  if (tool === 'agent_spawn') {
    const label = [trimmedString(src.role), trimmedString(src.engine)].filter(Boolean).join(' · ');
    object = label || trimmedString(src.taskId);
  } else if ((tool === 'agent_wait' || tool === 'agent_status') && Array.isArray(rec.tasks)) {
    object = xagentTaskCountLabel(rec.tasks);
  } else {
    object =
      trimmedString(src.taskId) ??
      ([trimmedString(src.role), trimmedString(src.engine)].filter(Boolean).join(' · ') || undefined);
  }

  const lines: string[] = [];
  const err = trimmedString(rec.error) ?? trimmedString(singleTask?.error);
  const code = trimmedString(rec.code);
  if (err) lines.push(code ? `Error (${code}): ${indentContinuation(err)}` : `Error: ${indentContinuation(err)}`);

  if (Array.isArray(rec.tasks)) {
    for (const item of rec.tasks) {
      const taskRec = asRecord(item);
      if (!taskRec) continue;
      const tid = trimmedString(taskRec.taskId) ?? 'task';
      const who = [trimmedString(taskRec.role), trimmedString(taskRec.engine)].filter(Boolean).join(' · ');
      const st = trimmedString(taskRec.status) ?? '';
      const suffix = formatTaskListSuffix(taskRec, asRecord, trimmedString);
      lines.push(`- ${tid}${who ? ` (${who})` : ''}${st ? `: ${st}` : ''}${suffix}`);
    }
  }

  for (const key of ['taskId', 'sourceTaskId', 'engine', 'modelId', 'role', 'access', 'status', 'closeReason', 'reason', 'resumeMode', 'retaskMode'] as const) {
    const val = trimmedString(src[key]) ?? trimmedString(rec[key]);
    if (val) lines.push(`${key}: ${val}`);
  }
  const liveProgressText = formatTaskLiveProgress(src.liveProgress, asRecord, trimmedString);
  if (liveProgressText) lines.push(`liveProgress: ${liveProgressText}`);
  const summary = singleTask ? trimmedString(singleTask.resultSummary) : trimmedString(rec.resultSummary);
  if (summary) {
    lines.push(summary.includes('\n') ? `resultSummary:\n  ${indentContinuation(summary)}` : `resultSummary: ${summary}`);
  }
  for (const key of ['settled', 'timedOut', 'delivered', 'steered', 'cancelled', 'alreadyTerminal', 'alreadyActive', 'degraded'] as const) {
    const bVal = typeof rec[key] === 'boolean' ? rec[key] : singleTask && typeof singleTask[key] === 'boolean' ? singleTask[key] : undefined;
    if (typeof bVal === 'boolean') lines.push(`${key}: ${bVal}`);
  }

  return {
    verb,
    ...(object ? { object } : {}),
    ...(lines.length > 0 ? { detail: lines.join('\n') } : {}),
  };
}
