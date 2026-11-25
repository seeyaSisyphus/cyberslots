/**
 * askUserPatch — 原位落库 ask_user 卡片应答字段（answeredNote / answeredOptionId(s) / resolvedAt）。
 * 从 SessionManager.answerPermission 抽离，服务引擎直连与 xagent 路由双路径。
 */
import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import type { UnifiedMessage } from '@shared/types';

export function persistAskUserAnswer(
  messages: readonly UnifiedMessage[],
  patchMessage: (messageId: string, updater: (m: UnifiedMessage) => UnifiedMessage) => void,
  requestId: string,
  optionId?: string | string[],
  note?: string,
): void {
  const cleanNote = note?.trim();
  if (!cleanNote && optionId === undefined) return;
  const singleOption = Array.isArray(optionId) ? optionId[0] : optionId;
  try {
    const ids = messages
      .filter((m) => m.kind === 'ask_user' && m.requestId === requestId)
      .map((m) => m.id);
    for (const id of ids) {
      patchMessage(id, (m) =>
        m.kind !== 'ask_user' || m.requestId !== requestId
          ? m
          : {
              ...m,
              answeredNote: cleanNote ? note : m.answeredNote,
              answeredOptionId:
                singleOption ??
                (cleanNote
                  ? m.answeredOptionId && m.answeredOptionId !== CANCELLED_INTERACTION_OPTION_ID
                    ? m.answeredOptionId
                    : '__note__'
                  : CANCELLED_INTERACTION_OPTION_ID),
              answeredOptionIds: Array.isArray(optionId) ? optionId : m.answeredOptionIds,
              resolvedAt: Date.now(),
            },
      );
    }
  } catch {
    /* best effort */
  }
}
