import type { UnifiedMessage } from '@shared/types';
import { isEngineBookkeepingText, isFenceOnlyText } from '@shared/mdFence';

type TextMessage = Extract<UnifiedMessage, { kind: 'text' }>;
type TurnEndMessage = Extract<UnifiedMessage, { kind: 'turn_end' }>;

/**
 * 与 MessageList.buildStream / foldFinishedTurns 同规的“过程块”判定：
 * thinking 与工具调用都是过程块；todo 工具不渲染，因此也不作为
 * Worked for 和最终结论之间的分界。
 */
function isRenderedProcessMessage(message: UnifiedMessage): boolean {
  if (message.kind === 'thinking') return true;
  if (message.kind !== 'tool_call') return false;
  return !(message.toolName ?? '').toLowerCase().includes('todo');
}

/** 可见结论正文：只收非计划文档、非空、非裸围栏碎片、非引擎内部记账的 text 段。 */
function isVisibleConclusionText(message: UnifiedMessage): message is TextMessage {
  return (
    message.kind === 'text' &&
    !message.planDoc &&
    !!message.text.trim() &&
    !isFenceOnlyText(message.text) &&
    !isEngineBookkeepingText(message.text)
  );
}

/**
 * turnId 在引擎重启/切换后可能重计。按 MessageList.foldFinishedTurns
 * 的同一“代”算法，把每条消息映射到 `turnId#generation`。
 */
function buildTurnGenerationKeys(messages: UnifiedMessage[]): Map<string, string> {
  const generationOf = new Map<string, string>();
  const nextGeneration = new Map<number, number>();
  for (const message of messages) {
    const generation = nextGeneration.get(message.turnId) ?? 0;
    generationOf.set(message.id, `${message.turnId}#${generation}`);
    if (message.kind === 'turn_end') {
      nextGeneration.set(message.turnId, generation + 1);
    }
  }
  return generationOf;
}

/**
 * 为每个已结束回合提取“Worked for 折叠区之外的最终可见结论”。
 * 规则：同一代最后一个过程块之后的全部非空 text 段；没有过程块时，
 * 该代所有非空 text 段都是可见结论。
 *
 * 结果按 turn_end 消息 id 建表，供 MessageList 一次性计算后传给统计行，
 * 避免每个统计行各自重复扫描完整消息列表。
 */
export function buildTurnConclusions(messages: UnifiedMessage[]): Map<string, string> {
  const generationOf = buildTurnGenerationKeys(messages);

  // 每个“代”最后一个过程块在 messages 中的下标。
  const lastProcessIndex = new Map<string, number>();
  messages.forEach((message, index) => {
    const key = generationOf.get(message.id);
    if (key && isRenderedProcessMessage(message)) {
      lastProcessIndex.set(key, index);
    }
  });

  const trailingTextByGeneration = new Map<string, string[]>();
  messages.forEach((message, index) => {
    if (!isVisibleConclusionText(message)) return;
    const key = generationOf.get(message.id);
    if (!key || index <= (lastProcessIndex.get(key) ?? -1)) return;
    const texts = trailingTextByGeneration.get(key);
    if (texts) {
      texts.push(message.text);
    } else {
      trailingTextByGeneration.set(key, [message.text]);
    }
  });

  const conclusions = new Map<string, string>();
  for (const message of messages) {
    if (message.kind !== 'turn_end') continue;
    const key = generationOf.get(message.id);
    conclusions.set(message.id, key ? (trailingTextByGeneration.get(key) ?? []).join('\n\n') : '');
  }
  return conclusions;
}

/** 单条 turn_end 对应的最终可见结论；无独立结论时返回空字符串。 */
export function getTurnConclusion(messages: UnifiedMessage[], turnEnd: TurnEndMessage): string {
  return buildTurnConclusions(messages).get(turnEnd.id) ?? '';
}
