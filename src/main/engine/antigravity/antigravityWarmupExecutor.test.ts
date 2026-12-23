import { describe, expect, it } from 'vitest';

import { resolveChannelWarmupModel } from './antigravityWarmupExecutor';

describe('resolveChannelWarmupModel hidden models', () => {
  it('filters automatic fallbacks by canonical hidden slugs while preserving an explicit current model', () => {
    const source = ['gemini-4-argon', 'gemini-visible'];
    expect(resolveChannelWarmupModel(
      { channel: 'gemini' },
      source,
      [],
      ['gemini-4-argon-high'],
    )).toEqual({ chosenModel: 'gemini-visible' });
    expect(resolveChannelWarmupModel(
      { channel: 'gemini', requestedModelId: 'gemini-4-argon-high' },
      source,
      [],
      ['gemini-4-argon'],
    )).toEqual({ chosenModel: 'gemini-4-argon' });
    expect(resolveChannelWarmupModel(
      { channel: 'gemini' },
      ['gemini-4-argon'],
      [],
      ['gemini-4-argon'],
    ).skipReason).toContain('no available models');
  });
});
