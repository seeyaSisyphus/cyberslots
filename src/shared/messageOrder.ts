import type { UnifiedMessage } from './types';
import { isBlockingInteraction } from './interactionPolicy';

/**
 * Message-flow ordering guard for the ask_user card.
 *
 * Several engines (opencode 1.18.x is the observed offender) publish the
 * `question.asked` / permission-request event before the final
 * `message.part.updated` snapshot of the text that precedes the question.
 * The renderer folds events in arrival order, so the question card lands
 * first and the model's preamble text lands after it.
 *
 * While a question card is still unanswered the engine turn is parked on
 * the question tool: no continuation text can legitimately arrive after the
 * card. A text/thinking delta arriving in that window is therefore the
 * trailing preamble and belongs before the card.
 */

/**
 * Return the index a newly arriving same-turn text/thinking segment should be
 * inserted at, or -1 to append at the end.
 *
 * Only unanswered question cards claim the insert position: once the card is
 * answered, text that follows it is the normal post-answer continuation and
 * keeps chronological order.
 */
export function pendingQuestionInsertIndex(messages: readonly UnifiedMessage[], turnId: number): number {
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m?.kind === 'ask_user' && m.turnId === turnId && m.answeredOptionId === undefined && isBlockingInteraction(m)) {
      return i;
    }
  }
  return -1;
}

/**
 * Repair persisted histories that already recorded the out-of-order shape:
 * move same-turn text/thinking messages that directly follow an answered
 * question card but were timestamped before the answer in front of the card.
 *
 * Post-answer continuations have `createdAt > resolvedAt` and stay put. The
 * function only scans the contiguous run after the card; other message kinds
 * break the run, matching the observed wire shape.
 */
export function hoistLateQuestionPreamble(messages: UnifiedMessage[]): UnifiedMessage[] {
  let changed = false;
  const out: UnifiedMessage[] = [];
  for (let i = 0; i < messages.length;) {
    const m = messages[i];
    if (m === undefined) {
      i += 1;
      continue;
    }
    if (m.kind !== 'ask_user' || m.resolvedAt === undefined || !isBlockingInteraction(m)) {
      out.push(m);
      i += 1;
      continue;
    }
    const late: UnifiedMessage[] = [];
    let j = i + 1;
    while (j < messages.length) {
      const n = messages[j];
      if (n === undefined || n.turnId !== m.turnId) break;
      if ((n.kind === 'text' || n.kind === 'thinking') && n.createdAt < m.resolvedAt) {
        late.push(n);
        j += 1;
        continue;
      }
      break;
    }
    if (late.length > 0) {
      out.push(...late);
      changed = true;
    }
    out.push(m);
    i = j;
  }
  return changed ? out : messages;
}
