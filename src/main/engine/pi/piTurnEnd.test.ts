/**
 * `turn.ended` 载荷：`backgroundKind` 有才带、`durationMs` 键恒在（见 `piTurnEnd.ts` 文件头）。
 *
 * 反例自检：
 *  · 把 `backgroundKind` 改成恒带（`backgroundKind: input.backgroundKind`）→
 *    「普通回合不得带 backgroundKind」必红；
 *  · 改成恒不带（删掉那个展开）→ 三条「压缩/目标/任务回合必须带」全红。
 */
import { describe, expect, it } from 'vitest';

import { buildPiTurnEnd, type PiTurnEndInput } from './piTurnEnd';

const BASE: PiTurnEndInput = { turnId: 3, stopReason: 'end_turn', usage: undefined, turnStartAt: 1000, now: 2500 };

describe('buildPiTurnEnd · backgroundKind 有才带', () => {
  it('★ 普通回合：载荷里没有 backgroundKind 键（不能把正常回答当后台任务结算）', () => {
    const payload = buildPiTurnEnd(BASE);
    expect('backgroundKind' in payload).toBe(false);
    expect(Object.keys(payload).sort()).toEqual(['durationMs', 'kind', 'stopReason', 'turnId', 'usage']);
  });

  it.each(['compact', 'goal-idle', 'task'] as const)('★ %s 回合：backgroundKind 原样带上', (kind) => {
    expect(buildPiTurnEnd({ ...BASE, backgroundKind: kind }).backgroundKind).toBe(kind);
  });
});

describe('buildPiTurnEnd · 耗时', () => {
  it('有起点：now - turnStartAt', () => {
    expect(buildPiTurnEnd(BASE).durationMs).toBe(1500);
  });

  it('★ 无起点（turnStartAt = 0）：键仍在但值为 undefined（渲染层按 undefined 处理）', () => {
    const payload = buildPiTurnEnd({ ...BASE, turnStartAt: 0 });
    expect('durationMs' in payload).toBe(true);
    expect(payload.durationMs).toBeUndefined();
  });

  it('无起点（undefined）同样不编造 0', () => {
    expect(buildPiTurnEnd({ ...BASE, turnStartAt: undefined }).durationMs).toBeUndefined();
  });
});

describe('buildPiTurnEnd · 其余字段原样', () => {
  it('stopReason / turnId / usage 透传（usage 缺席也是显式键）', () => {
    // UsageInfo 全字段可选，不需要任何类型断言（旁路断言会被引擎旁路棘轮判新增）。
    const usage = { inputTokens: 1, outputTokens: 2 };
    const payload = buildPiTurnEnd({ ...BASE, stopReason: 'aborted', usage });
    expect(payload.kind).toBe('turn.ended');
    expect(payload.turnId).toBe(3);
    expect(payload.stopReason).toBe('aborted');
    expect(payload.usage).toBe(usage);
    expect('usage' in buildPiTurnEnd(BASE)).toBe(true);
  });
});
