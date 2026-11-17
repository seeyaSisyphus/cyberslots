/**
 * transcript 回合 → 本地回合号的绑定判定（纯函数，无 IO/无状态）。
 *
 * 主 agent 在途回合（`active`）直接复用本地回合号，并在首个 wire turn 到达时
 * 回写引擎 turnId / promptId；其余 agent（子代理 / 引擎自发回合）按
 * `agentId:wireTurnId` 逐个分配新的本地回合号。搬出 adapter 只为体量收口，
 * 判定口径与执行顺序逐字节保持原样。
 */

export interface KapTurnBindingActive {
  localTurn: number;
  promptId?: string;
  engineTurnId?: number;
  enginePromptId?: string;
  /** 占槽瞬间已知的引擎回合地板：迟到旧回合的 ordinal 不得复用 active。 */
  turnFloor?: number;
  settled?: boolean;
}

export interface KapTurnBindingInput {
  active: KapTurnBindingActive | undefined;
  isMainAgent: boolean;
  bindings: ReadonlyMap<string, number>;
  nextTurnId: number;
  agentId: string;
  wireTurnId: string;
  triggerPromptId?: string;
  engineTurnOrdinal: (wireTurnId: string) => number;
}

export interface KapTurnBindingDecision {
  localTurn: number;
  /** 需回写到 active 的引擎字段（仅当原值为空时给出）。 */
  activePatch?: { engineTurnId?: number; enginePromptId?: string };
  /** 需登记的 `agentId:wireTurnId` 绑定与递增后的回合计数器。 */
  binding?: { key: string; localTurn: number; nextTurnId: number };
}

export function decideTranscriptTurnBinding(input: KapTurnBindingInput): KapTurnBindingDecision {
  const { active, isMainAgent, bindings, nextTurnId, agentId, wireTurnId, triggerPromptId } = input;
  if (isMainAgent && active) {
    const ordinal = input.engineTurnOrdinal(wireTurnId);
    const promptMatches =
      triggerPromptId !== undefined &&
      (triggerPromptId === active.enginePromptId || triggerPromptId === active.promptId);
    const turnMatches = active.engineTurnId !== undefined && active.engineTurnId === ordinal;
    // 首回合：active 尚未绑定引擎 id，且 ordinal 高于占槽地板（防上一回合迟到帧）。
    const unboundCurrent =
      active.settled !== true &&
      active.engineTurnId === undefined &&
      (active.turnFloor === undefined || ordinal > active.turnFloor);
    if (promptMatches || turnMatches || unboundCurrent) {
      const patch: { engineTurnId?: number; enginePromptId?: string } = {};
      if (active.engineTurnId === undefined) patch.engineTurnId = ordinal;
      if (triggerPromptId !== undefined && active.enginePromptId === undefined) patch.enginePromptId = triggerPromptId;
      return { localTurn: active.localTurn, activePatch: patch };
    }
  }
  const key = `${agentId}:${wireTurnId}`;
  const bound = bindings.get(key);
  if (bound !== undefined) return { localTurn: bound };
  const localTurn = nextTurnId + 1;
  return { localTurn, binding: { key, localTurn, nextTurnId: localTurn } };
}
