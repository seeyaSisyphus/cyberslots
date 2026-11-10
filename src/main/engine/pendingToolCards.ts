import type { ToolCallContent } from '@shared/types';

import { buildToolContent, type ToolCardContentInput, type ToolUpsertEvent } from './toolCard';

export interface PendingToolCard {
  content?: ToolCallContent;
  locations?: readonly string[];
}

export type SettledToolCard = PendingToolCard;

/**
 * 开卡与终态的配对台账。
 *
 * 引擎的 tool.result 经常只回纯文本，而结构化 diff / locations / command 在
 * tool.start 已经到达。终态必须合并开卡结构，不能从零重建；locations 也必须
 * 原样保留，否则变更台账会失明。
 */
export class PendingToolCards {
  private readonly cards = new Map<string, PendingToolCard>();

  open(toolCallId: string, card: Pick<ToolUpsertEvent, 'content' | 'locations'> | undefined): void {
    if (!toolCallId || (!card?.content && !card?.locations?.length)) return;
    this.cards.set(toolCallId, {
      ...(card.content ? { content: card.content } : {}),
      ...(card.locations?.length ? { locations: [...card.locations] } : {}),
    });
  }

  settle(
    toolCallId: string,
    patch: ToolCardContentInput,
    locations?: readonly string[],
  ): SettledToolCard {
    const pending = this.cards.get(toolCallId);
    this.cards.delete(toolCallId);
    const content = buildToolContent({ ...pending?.content, ...patch });
    const mergedLocations = locations?.length ? locations : pending?.locations;
    return {
      ...(content ? { content } : {}),
      ...(mergedLocations?.length ? { locations: mergedLocations } : {}),
    };
  }

  clear(): void {
    this.cards.clear();
  }
}
