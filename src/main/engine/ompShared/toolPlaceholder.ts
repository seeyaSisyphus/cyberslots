import type { EngineEvent, EngineId, UnifiedMessage } from '@shared/types';

export type OmpBodyChannel = 'text' | 'thinking';
type OmpBodyEvent = Extract<EngineEvent, { type: 'text.delta' | 'thinking.delta' }>;

export interface OmpBodyDelta {
  channel: OmpBodyChannel;
  messageId?: string;
  text: string;
}

export interface OmpToolPlaceholderHost {
  emit(event: OmpBodyEvent): void;
  accumulateText(text: string): void;
}

interface ChannelState {
  hasContent: boolean;
  pending: boolean;
}

function freshStates(): Record<OmpBodyChannel, ChannelState> {
  return {
    text: { hasContent: false, pending: false },
    thinking: { hasContent: false, pending: false },
  };
}

export function ompMessageHasToolCall(message: Record<string, unknown>): boolean {
  if (message.stopReason === 'toolUse') return true;
  const content = Array.isArray(message.content) ? message.content : [];
  return content.some((part) => typeof part === 'object' && part !== null && (part as Record<string, unknown>).type === 'toolCall');
}

/** OMP 工具调用前的单点占位正文过滤器；缺 messageId 或判据不完整时一律保真放行。 */
export class OmpToolPlaceholderFilter {
  private messageId: string | undefined;
  private states = freshStates();
  private pendingOrder: OmpBodyChannel[] = [];

  constructor(private readonly host: OmpToolPlaceholderHost) {}

  private dispatch(turnId: number, deltas: OmpBodyDelta[]): void {
    for (const delta of deltas) {
      const message = {
        turnId,
        text: delta.text,
        ...(delta.messageId !== undefined ? { messageId: delta.messageId } : {}),
      };
      if (delta.channel === 'thinking') {
        this.host.emit({ type: 'thinking.delta', ...message });
      } else {
        this.host.accumulateText(delta.text);
        this.host.emit({ type: 'text.delta', ...message });
      }
    }
  }

  push(turnId: number, eventType: string | undefined, messageId: string | undefined, delta: string): void {
    this.dispatch(turnId, this.read(eventType, messageId, delta));
  }

  read(eventType: string | undefined, messageId: string | undefined, delta: string): OmpBodyDelta[] {
    const channel = eventType === 'thinking_delta' ? 'thinking' : eventType === 'text_delta' ? 'text' : undefined;
    if (!channel) return [];
    const out = messageId === this.messageId ? [] : this.flush();
    if (messageId !== this.messageId) {
      this.messageId = messageId;
      this.states = freshStates();
      this.pendingOrder = [];
    }
    if (!messageId) {
      out.push({ channel, text: delta });
      return out;
    }

    const state = this.states[channel];
    if (state.pending) {
      if (!delta) return out;
      state.pending = false;
      state.hasContent = true;
      this.pendingOrder = this.pendingOrder.filter((item) => item !== channel);
      out.push({ channel, messageId, text: `.${delta}` });
      return out;
    }
    if (!state.hasContent && delta === '.') {
      state.pending = true;
      this.pendingOrder.push(channel);
      return out;
    }
    if (delta) state.hasContent = true;
    if (delta) out.push({ channel, messageId, text: delta });
    return out;
  }

  end(turnId: number, message: Record<string, unknown>): void {
    this.dispatch(turnId, this.finishMessage(ompMessageHasToolCall(message)));
  }

  finishMessage(hasToolCall: boolean): OmpBodyDelta[] {
    if (!hasToolCall) return this.flush();
    this.discardPending();
    return [];
  }

  discardPending(): void {
    for (const channel of this.pendingOrder) {
      this.states[channel].hasContent = true;
      this.states[channel].pending = false;
    }
    this.pendingOrder = [];
  }

  flush(): OmpBodyDelta[] {
    const out: OmpBodyDelta[] = [];
    const messageId = this.messageId;
    for (const channel of this.pendingOrder) {
      const state = this.states[channel];
      if (!state.pending) continue;
      state.pending = false;
      state.hasContent = true;
      out.push({ channel, text: '.', ...(messageId !== undefined ? { messageId } : {}) });
    }
    this.pendingOrder = [];
    return out;
  }

  close(turnId: number): void {
    this.dispatch(turnId, this.flush());
    this.reset();
  }

  reset(): void {
    this.messageId = undefined;
    this.states = freshStates();
    this.pendingOrder = [];
  }
}

const OMP_HISTORY_ENGINES: ReadonlySet<EngineId> = new Set(['omp']);

/** 已落库的 OMP 占位点：OMP 回合内某内容通道只有点，且所属消息后紧接工具卡。 */
export function reconcileOmpToolPlaceholderHistory(messages: UnifiedMessage[]): UnifiedMessage[] {
  type Entry = { index: number; text: string };
  const ompTurns = new Set<number>();
  for (const message of messages) {
    if (message.kind === 'turn_end' && message.engine && OMP_HISTORY_ENGINES.has(message.engine)) {
      ompTurns.add(message.turnId);
    }
  }
  if (ompTurns.size === 0) return messages;

  const groups = new Map<string, { turnId: number; lastIndex: number; entries: Record<OmpBodyChannel, Entry[]> }>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if ((message.kind !== 'text' && message.kind !== 'thinking') || !message.messageId || !ompTurns.has(message.turnId)) continue;
    const key = `${message.turnId}\0${message.messageId}`;
    const group = groups.get(key) ?? { turnId: message.turnId, lastIndex: index, entries: { text: [], thinking: [] } };
    group.lastIndex = index;
    group.entries[message.kind].push({ index, text: message.text });
    groups.set(key, group);
  }

  const removed = new Set<number>();
  for (const group of groups.values()) {
    const next = messages[group.lastIndex + 1];
    if (next?.kind !== 'tool_call' || next.turnId !== group.turnId) continue;
    for (const channel of ['text', 'thinking'] as const) {
      const entries = group.entries[channel];
      if (entries.length === 0 || !entries.every((entry) => entry.text === '.')) continue;
      for (const entry of entries) removed.add(entry.index);
    }
  }
  return removed.size > 0 ? messages.filter((_, index) => !removed.has(index)) : messages;
}
