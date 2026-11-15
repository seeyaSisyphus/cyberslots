/**
 * xagentReturnPolicy — Auto-Return 触发策略与合并回传报文构建（纯函数）。
 */

import { cutText } from './text';
import { XAGENT_RESULT_MAX_CHARS, XAGENT_RETURN_DEBOUNCE_MS, type XAgentReturnMode, type XAgentTaskStatus } from './xagent';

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
  alreadyAutoReturnedThisRound: boolean;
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
  if (input.alreadyAutoReturnedThisRound) {
    return { action: 'skip', reason: 'already_returned_this_round' };
  }
  if (input.parentStatus === 'running' || input.parentStatus === 'awaiting' || input.parentStatus === 'starting') {
    return { action: 'defer', reason: 'parent_busy', delayMs: XAGENT_RETURN_DEBOUNCE_MS };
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

export function formatMergedReturnPrompt(items: readonly XAgentReturnItem[], maxTotalChars = XAGENT_RESULT_MAX_CHARS): string {
  if (items.length === 0) return '';
  const perItemBudget = Math.max(400, Math.floor((maxTotalChars - 512) / items.length));
  const lines: string[] = [
    `[CyberSlots Background Subagent Results — ${items.length} task(s) finished]`,
    'Review these results and continue helping the user as appropriate:',
    '',
  ];
  for (const item of items) {
    const label = item.role ? `${item.role} (${item.engine}${item.modelId ? `/${item.modelId}` : ''})` : `${item.engine}${item.modelId ? `/${item.modelId}` : ''}`;
    const sec = Math.max(0, Math.round(item.elapsedMs / 1000));
    lines.push(`### Task \`${item.taskId}\` · ${label} · ${item.status} · ${sec}s`);
    if (item.error) {
      lines.push(`Error: ${cutText(item.error, perItemBudget)}`);
    } else if (item.resultSummary) {
      const clipped = cutText(item.resultSummary, perItemBudget);
      lines.push(clipped.length < item.resultSummary.length ? `${clipped}\n…[truncated]` : clipped);
    } else {
      lines.push('(no output text)');
    }
    lines.push('');
  }
  const joined = lines.join('\n').trim();
  return joined.length > maxTotalChars ? `${cutText(joined, maxTotalChars - 16)}\n…[truncated]` : joined;
}
