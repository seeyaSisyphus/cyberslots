// @vitest-environment jsdom
// chatStore 依赖链（logger.ts 等）模块级访问 window，与 preamble 测试同环境。

import { describe, expect, it } from 'vitest';

import type { TurnRetryViewState } from '@shared/types';

import { turnErrorRetryInFlight } from './chatStore';

const retry = (phase: TurnRetryViewState['phase']): TurnRetryViewState => ({
  retryId: 'r1',
  turnId: 1,
  attempt: 1,
  maxAttempts: 5,
  phase,
  message: 'err',
});

describe('turnErrorRetryInFlight（错误回合未读抑制判定）', () => {
  it('重试进行中（waiting/running）抑制未读角标', () => {
    expect(turnErrorRetryInFlight('error', retry('waiting'))).toBe(true);
    expect(turnErrorRetryInFlight('error', retry('running'))).toBe(true);
  });

  it('不可重试的终态错误（无重试条目）不抑制未读角标', () => {
    expect(turnErrorRetryInFlight('error', undefined)).toBe(false);
  });

  it('重试耗尽后按普通错误回合点亮未读', () => {
    expect(turnErrorRetryInFlight('error', retry('exhausted'))).toBe(false);
  });

  it('非错误收尾从不抑制未读', () => {
    expect(turnErrorRetryInFlight('end_turn', retry('waiting'))).toBe(false);
    expect(turnErrorRetryInFlight('cancelled', retry('running'))).toBe(false);
  });
});
