import { describe, expect, it } from 'vitest';

import { decideTranscriptTurnBinding } from './kapTurnBinding';

describe('kapTurnBinding：active 只认本回合的 wire turn', () => {
  const ordinal = (wire: string): number => Number(wire.replace(/^t/, ''));

  it('首回合：active 未绑定且 ordinal 高于地板 → 复用并回写 engineTurnId', () => {
    const d = decideTranscriptTurnBinding({
      active: { localTurn: 7, promptId: 'client-p', turnFloor: 3 },
      isMainAgent: true,
      bindings: new Map(),
      nextTurnId: 7,
      agentId: 'main',
      wireTurnId: 't4',
      triggerPromptId: 'engine-p',
      engineTurnOrdinal: ordinal,
    });
    expect(d.localTurn).toBe(7);
    expect(d.activePatch).toEqual({ engineTurnId: 4, enginePromptId: 'engine-p' });
  });

  it('active 已结算但 finally 未清槽时，未绑定的新续跑不得复用旧 localTurn', () => {
    const d = decideTranscriptTurnBinding({
      active: { localTurn: 7, promptId: 'client-old', turnFloor: 3, settled: true },
      isMainAgent: true,
      bindings: new Map(),
      nextTurnId: 7,
      agentId: 'main',
      wireTurnId: 't4',
      engineTurnOrdinal: ordinal,
    });
    expect(d.localTurn).toBe(8);
    expect(d.activePatch).toBeUndefined();
    expect(d.binding?.key).toBe('main:t4');
  });

  it('迟到的上一回合（ordinal <= 地板）不得复用 active，另分配并登记', () => {
    const d = decideTranscriptTurnBinding({
      active: { localTurn: 7, promptId: 'client-p', turnFloor: 5 },
      isMainAgent: true,
      bindings: new Map(),
      nextTurnId: 7,
      agentId: 'main',
      wireTurnId: 't3',
      triggerPromptId: 'old-engine-p',
      engineTurnOrdinal: ordinal,
    });
    expect(d.localTurn).toBe(8);
    expect(d.activePatch).toBeUndefined();
    expect(d.binding?.key).toBe('main:t3');
  });

  it('prompt id 命中 active.enginePromptId 时复用（正常回合同一回合）', () => {
    const d = decideTranscriptTurnBinding({
      active: { localTurn: 4, promptId: 'client-p', enginePromptId: 'engine-p' },
      isMainAgent: true,
      bindings: new Map(),
      nextTurnId: 4,
      agentId: 'main',
      wireTurnId: 't9',
      triggerPromptId: 'engine-p',
      engineTurnOrdinal: ordinal,
    });
    expect(d.localTurn).toBe(4);
  });

  it('子代理不碰 active，按 agentId:wireTurnId 幂等绑定', () => {
    const bindings = new Map<string, number>();
    const a = decideTranscriptTurnBinding({
      active: { localTurn: 7 },
      isMainAgent: false,
      bindings,
      nextTurnId: 7,
      agentId: 'sub-1',
      wireTurnId: 't1',
      engineTurnOrdinal: ordinal,
    });
    expect(a.localTurn).toBe(8);
    bindings.set('sub-1:t1', 8);
    const b = decideTranscriptTurnBinding({
      active: { localTurn: 7 },
      isMainAgent: false,
      bindings,
      nextTurnId: 8,
      agentId: 'sub-1',
      wireTurnId: 't1',
      engineTurnOrdinal: ordinal,
    });
    expect(b.localTurn).toBe(8);
  });
});
