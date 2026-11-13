/**
 * acpSession — ACP `session/update` 分发骨架（基座共享，零状态）。
 *
 * 两家适配器原来各写一份逐字重复的 switch；差异只在「某个 kind 落到哪个
 * 副作用」以及少量引擎特有前置（回放抑制、正文抑制、clearQueueNotice）。
 * 这里只固定**kind 分类与映射**，副作用全部经 handler 注入；前置闸门仍留
 * 各家入口（antigravity 的 replaySuppression / self-resume，qoder 的
 * sessionId 过滤 / watchdog feed）。
 *
 * 未识别的 kind 交给 `onUnknown`（两家既有行为都是兼容性审计），不静默吞。
 */

import type { PlanEntry, SlashCommandInfo } from '@shared/types';

import { acpCommandCatalog, acpPlanEntries, acpStr, acpText, acpTextBlock, acpUsageUpdate, isAcpRecord } from './acpWire';

export interface AcpSessionUpdateHandlers {
  /** 只认 `{type:'text'}` 内容块（qoder 既有口径）；false = 按 acpText 放宽到 resource。 */
  textOnlyBlocks?: boolean;
  /** `agent_message_chunk` 的可显示文本（空文本不回调）。 */
  onAgentText(text: string): void;
  /** `agent_thought_chunk` 的思考文本（空文本不回调）。 */
  onAgentThought(text: string): void;
  /** `user_message_chunk` 的文本（默认忽略；仅用于识别引擎注入的系统/子代理消息，绝不当用户回声）。 */
  onUserText?(text: string): void;
  /** `tool_call`（isUpdate=false）/ `tool_call_update`（isUpdate=true）。 */
  onToolCall(update: Record<string, unknown>, isUpdate: boolean): void;
  /**
   * 内容类帧的**前置活动钩子**：无论 payload 能否解析都先回调。
   * qoder 用它清 BYOK 排队公告（空 chunk / 无 used+size 的 usage 也要停表）。
   */
  onActivity?(kind: string): void;
  /** `plan`。是否只发非空由 handler 决定（两家既有行为）。 */
  onPlan(entries: PlanEntry[]): void;
  /** `plan_update`；不实现时落 `onUnknown`（qoder 既有行为就是审计）。 */
  onPlanUpdate?(entries: PlanEntry[]): void;
  /** `plan_removed`；不实现时落 `onUnknown`（qoder 无该分支，保持审计）。 */
  onPlanRemoved?(): void;
  onCommands(commands: SlashCommandInfo[]): void;
  onCurrentMode(update: Record<string, unknown>): void;
  /** 原始 `configOptions` 数组（形状由 handler 按各自协议解析）。 */
  onConfigOptions(raw: unknown): void;
  onUsage(usage: { used: number; size: number; costUsd?: number }): void;
  /** `session_info_update`；`title` 可能为空（是否采纳由 handler 决定）。 */
  onSessionInfo(title: string | undefined): void;
  onUnknown(kind: string | undefined, update: Record<string, unknown>): void;
  /** plan 条目是否携带 priority（antigravity true；qoder 缺省 false）。 */
  planWithPriority?: boolean;
}

/** `update.sessionUpdate` 的安全取键。 */
export function acpSessionUpdateKind(update: Record<string, unknown>): string | undefined {
  return acpStr(update.sessionUpdate);
}

function textContent(update: Record<string, unknown>, handlers: AcpSessionUpdateHandlers): string | undefined {
  return handlers.textOnlyBlocks === true ? acpTextBlock(update.content) : acpText(update.content);
}

const ACTIVITY_KINDS: ReadonlySet<string> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'usage_update',
]);

export function dispatchAcpSessionUpdate(
  update: Record<string, unknown>,
  handlers: AcpSessionUpdateHandlers,
): void {
  const kind = acpSessionUpdateKind(update);
  if (kind !== undefined && ACTIVITY_KINDS.has(kind)) handlers.onActivity?.(kind);
  switch (kind) {
    case 'agent_message_chunk': {
      const text = textContent(update, handlers);
      if (text) handlers.onAgentText(text);
      return;
    }
    case 'agent_thought_chunk': {
      const text = textContent(update, handlers);
      if (text) handlers.onAgentThought(text);
      return;
    }
    case 'user_message_chunk': {
      const text = textContent(update, handlers);
      // 不回显用户回声；agy 用这条通道识别引擎注入的系统、子代理与后台任务消息。
      if (text) handlers.onUserText?.(text);
      return;
    }
    case 'tool_call':
      handlers.onToolCall(update, false);
      return;
    case 'tool_call_update':
      handlers.onToolCall(update, true);
      return;
    case 'plan':
      handlers.onPlan(acpPlanEntries(update.entries, { withPriority: handlers.planWithPriority === true }));
      return;
    case 'plan_update':
      if (handlers.onPlanUpdate) {
        handlers.onPlanUpdate(acpPlanEntries(update.entries, { withPriority: handlers.planWithPriority === true }));
      } else {
        handlers.onUnknown(kind, update);
      }
      return;
    case 'plan_removed':
      if (handlers.onPlanRemoved) handlers.onPlanRemoved();
      else handlers.onUnknown(kind, update);
      return;
    case 'available_commands_update':
      handlers.onCommands(acpCommandCatalog(update));
      return;
    case 'current_mode_update':
      handlers.onCurrentMode(update);
      return;
    case 'config_option_update':
      handlers.onConfigOptions(isAcpRecord(update) ? update.configOptions : undefined);
      return;
    case 'usage_update': {
      const usage = acpUsageUpdate(update);
      if (usage) handlers.onUsage(usage);
      return;
    }
    case 'session_info_update':
      handlers.onSessionInfo(acpStr(update.title));
      return;
    default:
      handlers.onUnknown(kind, update);
  }
}
