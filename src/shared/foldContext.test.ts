import { describe, expect, it } from 'vitest';

import { buildFoldCtx } from './foldContext';

describe('buildFoldCtx', () => {
  it('turn.ended：正常与后台不算 aborted，其余终态与 userStopped 算', () => {
    expect(buildFoldCtx({ event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' }, lang: 'zh' }).aborted).toBe(false);
    expect(buildFoldCtx({ event: { type: 'turn.ended', turnId: 1, stopReason: 'background' }, lang: 'zh' }).aborted).toBe(false);
    expect(buildFoldCtx({ event: { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' }, lang: 'zh' }).aborted).toBe(true);
    expect(
      buildFoldCtx({
        event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', userStopped: true },
        lang: 'zh',
      }).aborted,
    ).toBe(true);
  });

  it('modes.update 使用事件生效前的 planMode，其它事件使用当前值', () => {
    expect(
      buildFoldCtx({
        event: { type: 'modes.update', current: 'default', available: ['default'], planMode: false },
        planMode: false,
        planModeBefore: true,
        lang: 'zh',
      }).planMode,
    ).toBe(true);
    expect(
      buildFoldCtx({
        event: { type: 'text.delta', turnId: 1, text: 'x' },
        planMode: true,
        planModeBefore: false,
        lang: 'en',
      }),
    ).toMatchObject({ planMode: true, aborted: undefined, lang: 'en' });
  });

  it('空 modelId 归一为 undefined，其余会话盖章原样透传', () => {
    expect(
      buildFoldCtx({
        event: { type: 'turn.started', turnId: 2 },
        engine: 'kimi',
        modelId: '',
        agentPreset: 'standard',
        lang: 'zh',
      }),
    ).toMatchObject({ engine: 'kimi', modelId: undefined, agentPreset: 'standard' });
  });
});
