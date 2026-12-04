import { isPlainRecord } from '@shared/jsonNarrow';
import { IR_FRAME_KIND_SET, type CanonicalFrame } from './types';

export type CanonicalValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

const TOOL_STATUSES = new Set(['pending', 'in_progress', 'completed', 'failed', 'canceled']);
const FRAME_MODES = new Set(['patch', 'snapshot']);
const ERROR_SOURCES = new Set(['client', 'engine', 'provider']);
const BG_CHANGES = new Set(['started', 'terminated', 'timeout', 'reset']);
const STEER_CANCEL_REASONS = new Set(['user', 'engine']);
const CONTINUED_REASONS = new Set(['todo_reminder']);

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isNonEmptyStr(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 运行时强校验 CanonicalFrame 必填字段与语义不变量。 */
export function validateCanonicalFrame(frame: unknown): CanonicalValidationResult {
  if (!isPlainRecord(frame)) {
    return { ok: false, errors: ['CanonicalFrame 必须是非 null 对象'] };
  }
  const kind = frame.kind;
  if (!isNonEmptyStr(kind) || !IR_FRAME_KIND_SET.has(kind)) {
    return { ok: false, errors: [`未知 CanonicalFrame.kind: ${String(kind)}`] };
  }

  const errors: string[] = [];
  const f = frame as unknown as CanonicalFrame;
  switch (f.kind) {
    case 'session.status':
      if (!isNonEmptyStr(f.status)) errors.push('session.status 缺少有效 status');
      break;
    case 'session.meta':
      if (!isPlainRecord(f.patch)) errors.push('session.meta.patch 必须是对象');
      break;
    case 'session.contextLost':
      if (!isNonEmptyStr(f.reason)) errors.push('session.contextLost 缺少 reason');
      if (typeof f.transcript !== 'string') errors.push('session.contextLost.transcript 必须是字符串');
      break;
    case 'turn.started':
      if (!isFiniteNum(f.turnId)) errors.push('turn.started 缺少有限数值 turnId');
      if (f.origin !== undefined && !isNonEmptyStr(f.origin)) {
        errors.push('turn.started.origin 必须是非空字符串');
      }
      break;
    case 'turn.ended':
      if (!isFiniteNum(f.turnId)) errors.push('turn.ended 缺少有限数值 turnId');
      if (!isNonEmptyStr(f.stopReason)) errors.push('turn.ended 缺少 stopReason');
      if (f.durationMs !== undefined && (!isFiniteNum(f.durationMs) || f.durationMs < 0)) {
        errors.push('turn.ended.durationMs 必须是非负有限数');
      }
      if (f.apiDurationMs !== undefined && (!isFiniteNum(f.apiDurationMs) || f.apiDurationMs < 0)) {
        errors.push('turn.ended.apiDurationMs 必须是非负有限数');
      }
      if (f.outputDurationMs !== undefined && (!isFiniteNum(f.outputDurationMs) || f.outputDurationMs < 0)) {
        errors.push('turn.ended.outputDurationMs 必须是非负有限数');
      }
      if (f.subagentDurationMs !== undefined && (!isFiniteNum(f.subagentDurationMs) || f.subagentDurationMs < 0)) {
        errors.push('turn.ended.subagentDurationMs 必须是非负有限数');
      }
      if (f.usage !== undefined) {
        if (!isPlainRecord(f.usage)) {
          errors.push('turn.ended.usage 必须是对象');
        } else {
          for (const key of ['genMs', 'mainGenMs', 'subagentGenMs', 'untimedOutputTokens', 'untimedSubagentOutputTokens'] as const) {
            const val = (f.usage as Record<string, unknown>)[key];
            if (val !== undefined && (!isFiniteNum(val) || val < 0)) {
              errors.push(`turn.ended.usage.${key} 必须是非负有限数`);
            }
          }
        }
      }
      break;
    case 'user.echo':
      if (!isFiniteNum(f.turnId)) errors.push('user.echo 缺少有限数值 turnId');
      if (typeof f.text !== 'string') errors.push('user.echo.text 必须是字符串');
      break;
    case 'steer.confirmed':
      if (!isFiniteNum(f.turnId)) errors.push('steer.confirmed 缺少有限数值 turnId');
      if (!isNonEmptyStr(f.messageId)) errors.push('steer.confirmed 缺少 messageId');
      break;
    case 'steer.cancelled':
      if (!isNonEmptyStr(f.messageId)) errors.push('steer.cancelled 缺少 messageId');
      if (!STEER_CANCEL_REASONS.has(f.reason)) errors.push('steer.cancelled.reason 无效');
      break;
    case 'text.delta':
    case 'thinking.delta':
    case 'thinking.promote':
      if (!isFiniteNum(f.turnId)) errors.push(`${f.kind} 缺少有限数值 turnId`);
      if (typeof f.text !== 'string') errors.push(`${f.kind}.text 必须是字符串`);
      break;
    case 'text.continued':
      if (!isFiniteNum(f.turnId)) errors.push('text.continued 缺少有限数值 turnId');
      if (!isNonEmptyStr(f.messageId)) errors.push('text.continued 缺少 messageId');
      if (!CONTINUED_REASONS.has(f.reason)) errors.push(`text.continued.reason 非法: ${String(f.reason)}`);
      break;
    case 'tool.upsert':
      if (!isFiniteNum(f.turnId)) errors.push('tool.upsert 缺少有限数值 turnId');
      if (!isNonEmptyStr(f.toolCallId)) errors.push('tool.upsert 缺少 toolCallId');
      if (!FRAME_MODES.has(f.mode)) errors.push(`tool.upsert.mode 非法: ${String(f.mode)}`);
      if (f.status !== undefined && !TOOL_STATUSES.has(f.status)) {
        errors.push(`tool.upsert.status 非法: ${String(f.status)}`);
      }
      if (f.locations !== undefined && !Array.isArray(f.locations)) {
        errors.push('tool.upsert.locations 必须是数组');
      }
      break;
    case 'plan.update':
      if (!isFiniteNum(f.turnId)) errors.push('plan.update 缺少有限数值 turnId');
      if (!Array.isArray(f.entries)) errors.push('plan.update.entries 必须是数组');
      break;
    case 'plan.document':
      if (!isFiniteNum(f.turnId)) errors.push('plan.document 缺少有限数值 turnId');
      if (typeof f.text !== 'string') errors.push('plan.document.text 必须是字符串');
      break;
    case 'permission.request':
      if (!isFiniteNum(f.turnId)) errors.push('permission.request 缺少有限数值 turnId');
      if (!isNonEmptyStr(f.requestId)) errors.push('permission.request 缺少 requestId');
      if (typeof f.isQuestion !== 'boolean') errors.push('permission.request.isQuestion 必须是布尔值');
      if (f.allowFreeText !== undefined && typeof f.allowFreeText !== 'boolean') {
        errors.push('permission.request.allowFreeText 必须是布尔值');
      }
      if (
        f.defaultSelected !== undefined &&
        (!Array.isArray(f.defaultSelected) || f.defaultSelected.some((x) => typeof x !== 'string'))
      ) {
        errors.push('permission.request.defaultSelected 必须是字符串数组');
      }
      if (f.background !== undefined && typeof f.background !== 'boolean') {
        errors.push('permission.request.background 必须是布尔值');
      }
      if (f.blocking !== undefined && typeof f.blocking !== 'boolean') {
        errors.push('permission.request.blocking 必须是布尔值');
      }
      if (
        f.persistence !== undefined &&
        f.persistence !== 'turn' &&
        f.persistence !== 'session'
      ) {
        errors.push('permission.request.persistence 必须是 turn / session');
      }
      if (f.reopen !== undefined && typeof f.reopen !== 'boolean') {
        errors.push('permission.request.reopen 必须是布尔值');
      }
      if (typeof f.title !== 'string') errors.push('permission.request.title 必须是字符串');
      if (!Array.isArray(f.options)) errors.push('permission.request.options 必须是数组');
      break;
    case 'permission.resolved':
      if (!isNonEmptyStr(f.requestId)) errors.push('permission.resolved 缺少 requestId');
      break;
    case 'commands.update':
      if (!Array.isArray(f.commands)) errors.push('commands.update.commands 必须是数组');
      break;
    case 'models.update':
      if (typeof f.current !== 'string') errors.push('models.update.current 必须是字符串');
      if (!Array.isArray(f.available)) errors.push('models.update.available 必须是数组');
      break;
    case 'subagents.update':
      if (typeof f.applied !== 'boolean') errors.push('subagents.update.applied 必须是布尔值');
      break;
    case 'subagents.conflict':
      if (typeof f.active !== 'boolean') errors.push('subagents.conflict.active 必须是布尔值');
      break;
    case 'modes.update':
      if (!isNonEmptyStr(f.current)) errors.push('modes.update 缺少 current');
      if (!Array.isArray(f.available)) errors.push('modes.update.available 必须是数组');
      if (typeof f.planMode !== 'boolean') errors.push('modes.update.planMode 必须是布尔值');
      break;
    case 'thinking.update':
      if (typeof f.current !== 'string') errors.push('thinking.update.current 必须是字符串');
      if (!Array.isArray(f.available)) errors.push('thinking.update.available 必须是数组');
      break;
    case 'usage.update':
      if (!isFiniteNum(f.used) || f.used < 0) errors.push('usage.update.used 必须是非负有限数');
      if (!isFiniteNum(f.size) || f.size < 0) errors.push('usage.update.size 必须是非负有限数');
      break;
    case 'usage.subagent-duration':
      if (f.turnId !== undefined && !isFiniteNum(f.turnId)) {
        errors.push('usage.subagent-duration.turnId 必须是有限数');
      }
      if (!isFiniteNum(f.durationMs) || f.durationMs < 0) {
        errors.push('usage.subagent-duration.durationMs 必须是非负有限数');
      }
      break;
    case 'swarm.update':
    case 'tower.update':
      if (typeof f.active !== 'boolean') errors.push(`${f.kind}.active 必须是布尔值`);
      break;
    case 'tower.members':
      if (!isFiniteNum(f.running) || !isFiniteNum(f.total)) {
        errors.push('tower.members 缺少有限数值 running / total');
      }
      break;
    case 'goal.update':
      if (f.goal !== null && !isPlainRecord(f.goal)) errors.push('goal.update.goal 必须是 null 或对象');
      break;
    case 'background.status':
      if (!BG_CHANGES.has(f.change)) errors.push(`background.status.change 非法: ${String(f.change)}`);
      if (!isFiniteNum(f.alive) || !isFiniteNum(f.pending)) {
        errors.push('background.status 缺少有限数值 alive / pending');
      }
      break;
    case 'background.task.upsert':
      if (!isPlainRecord(f.task) || !isNonEmptyStr(f.task.id)) {
        errors.push('background.task.upsert.task 缺少 id');
      }
      break;
    case 'background.task.settled':
      if (!isNonEmptyStr(f.taskId)) errors.push('background.task.settled 缺少 taskId');
      if (!isNonEmptyStr(f.status)) errors.push('background.task.settled 缺少 status');
      break;
    case 'background.task.lost':
    case 'background.task.reset':
      break;
    case 'turn.retry.scheduled':
      if (!isFiniteNum(f.turnId)) errors.push('turn.retry.scheduled 缺少 turnId');
      if (!isNonEmptyStr(f.retryId)) errors.push('turn.retry.scheduled 缺少 retryId');
      if (!isFiniteNum(f.attempt) || !isFiniteNum(f.maxAttempts)) {
        errors.push('turn.retry.scheduled 缺少 attempt / maxAttempts');
      }
      if (!isFiniteNum(f.delayMs) || !isFiniteNum(f.nextAt)) {
        errors.push('turn.retry.scheduled 缺少 delayMs / nextAt');
      }
      if (typeof f.message !== 'string') errors.push('turn.retry.scheduled.message 必须是字符串');
      break;
    case 'turn.retry.started':
      if (!isFiniteNum(f.turnId)) errors.push('turn.retry.started 缺少 turnId');
      if (!isNonEmptyStr(f.retryId)) errors.push('turn.retry.started 缺少 retryId');
      if (!isFiniteNum(f.attempt)) errors.push('turn.retry.started 缺少 attempt');
      break;
    case 'turn.retry.recovered':
    case 'turn.retry.cancelled':
      if (!isFiniteNum(f.turnId)) errors.push(`${f.kind} 缺少 turnId`);
      if (!isNonEmptyStr(f.retryId)) errors.push(`${f.kind} 缺少 retryId`);
      break;
    case 'system.notice':
      if (!isFiniteNum(f.turnId)) errors.push('system.notice 缺少有限数值 turnId');
      if (typeof f.text !== 'string') errors.push('system.notice.text 必须是字符串');
      break;
    case 'turn.retry.exhausted':
      if (!isFiniteNum(f.turnId)) errors.push('turn.retry.exhausted 缺少 turnId');
      if (!isNonEmptyStr(f.retryId)) errors.push('turn.retry.exhausted 缺少 retryId');
      if (!isFiniteNum(f.attempts)) errors.push('turn.retry.exhausted 缺少 attempts');
      break;
    case 'error':
      if (typeof f.message !== 'string') errors.push('error.message 必须是字符串');
      if (!ERROR_SOURCES.has(f.source)) errors.push(`error.source 非法: ${String(f.source)}`);
      break;
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function assertValidCanonicalFrame(frame: unknown): asserts frame is CanonicalFrame {
  const res = validateCanonicalFrame(frame);
  if (!res.ok) {
    throw new Error(`Invalid CanonicalFrame: ${res.errors.join('; ')}`);
  }
}
