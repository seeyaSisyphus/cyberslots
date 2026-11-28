/**
 * xagentReturnPolicy — Auto-Return 触发策略与合并回传报文构建（纯函数）。
 */

import {
  XAGENT_MAX_AUTO_RETURNS_PER_ROUND,
  XAGENT_RETURN_DEBOUNCE_MS,
  type XAgentReturnMode,
  type XAgentTaskStatus,
} from './xagent';

export const COMPOSER_TYPING_ACTIVE_WINDOW_MS = 15_000;

export interface ComposerPresenceSnapshot {
  sessionId: string;
  active: boolean;
  updatedAt: number;
}

export interface EvaluateReturnPolicyInput {
  returnMode: XAgentReturnMode;
  parentStatus: string | undefined;
  composerPresence?: ComposerPresenceSnapshot;
  pendingCount: number;
  /** 本轮用户交互以来已触发的自动回传次数（优先使用；未传时回落兼容 `alreadyAutoReturnedThisRound`）。 */
  autoReturnCountThisRound?: number;
  /** 单轮用户交互允许的自动回传上限（默认 `XAGENT_MAX_AUTO_RETURNS_PER_ROUND`）。 */
  maxAutoReturnsPerRound?: number;
  /** @deprecated 兼容旧调用方：等价于达到单轮上限。 */
  alreadyAutoReturnedThisRound?: boolean;
  now: number;
}

export type ReturnPolicyDecision =
  | { action: 'skip'; reason: 'mode_off' | 'no_pending' | 'already_returned_this_round' | 'parent_closed' }
  | { action: 'defer'; reason: 'parent_busy' | 'user_typing'; delayMs: number }
  | { action: 'dispatch'; mode: 'auto' | 'prompt_user' };

export function evaluateReturnPolicy(input: EvaluateReturnPolicyInput): ReturnPolicyDecision {
  if (input.pendingCount <= 0) {
    return { action: 'skip', reason: 'no_pending' };
  }
  if (input.parentStatus === 'closed') {
    return { action: 'skip', reason: 'parent_closed' };
  }
  if (input.returnMode === 'off') {
    return { action: 'skip', reason: 'mode_off' };
  }
  if (input.returnMode === 'ask') {
    return { action: 'dispatch', mode: 'prompt_user' };
  }
  if (input.parentStatus === 'running' || input.parentStatus === 'awaiting' || input.parentStatus === 'starting') {
    return { action: 'defer', reason: 'parent_busy', delayMs: XAGENT_RETURN_DEBOUNCE_MS };
  }
  const maxReturns = Math.max(1, input.maxAutoReturnsPerRound ?? XAGENT_MAX_AUTO_RETURNS_PER_ROUND);
  const limitReached =
    input.autoReturnCountThisRound !== undefined
      ? input.autoReturnCountThisRound >= maxReturns
      : input.alreadyAutoReturnedThisRound === true;
  if (limitReached) {
    return { action: 'skip', reason: 'already_returned_this_round' };
  }
  if (
    input.composerPresence?.active &&
    input.now - input.composerPresence.updatedAt < COMPOSER_TYPING_ACTIVE_WINDOW_MS
  ) {
    return { action: 'defer', reason: 'user_typing', delayMs: XAGENT_RETURN_DEBOUNCE_MS };
  }
  return { action: 'dispatch', mode: 'auto' };
}

export interface XAgentReturnItem {
  taskId: string;
  engine: string;
  modelId?: string;
  role?: string;
  status: XAgentTaskStatus;
  elapsedMs: number;
  resultSummary?: string;
  error?: string;
}

export function formatMergedReturnPrompt(items: readonly XAgentReturnItem[]): string {
  if (items.length === 0) return '';
  const lines: string[] = [
    `[CyberSlots Background Subagent Results — ${items.length} task(s) finished]`,
    'Review these results and continue helping the user as appropriate:',
    '',
  ];
  for (const item of items) {
    const label = item.role ? `${item.role} (${item.engine}${item.modelId ? `/${item.modelId}` : ''})` : `${item.engine}${item.modelId ? `/${item.modelId}` : ''}`;
    const sec = Math.max(0, Math.round(item.elapsedMs / 1000));
    lines.push(`### Task \`${item.taskId}\` · ${label} · ${item.status} · ${sec}s`);
    const err = item.error?.trim() ? item.error : undefined;
    const summary = item.resultSummary?.trim() ? item.resultSummary : undefined;
    if (err) {
      lines.push(`Error: ${err}`);
    }
    if (summary) {
      if (err || item.status !== 'completed') {
        lines.push(`Partial output (${item.status}):\n${summary}`);
      } else {
        lines.push(summary);
      }
    }
    if (!err && !summary) {
      lines.push('(no output text)');
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}
