import { describe, expect, it } from 'vitest';

import { automatedPromptBlockedError, automatedPromptBlockingStatus, assertAutomatedPromptAllowed } from './automatedPromptGuard';
import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';

describe('automatedPromptBlockingStatus', () => {
  it('running/awaiting 拦截；idle/starting/error/closed 放行', () => {
    expect(automatedPromptBlockingStatus('running')).toBe('running');
    expect(automatedPromptBlockingStatus('awaiting')).toBe('awaiting');
    expect(automatedPromptBlockingStatus('idle')).toBeNull();
    expect(automatedPromptBlockingStatus('starting')).toBeNull();
    expect(automatedPromptBlockingStatus('error')).toBeNull();
    expect(automatedPromptBlockingStatus('closed')).toBeNull();
    expect(automatedPromptBlockingStatus(undefined)).toBeNull();
  });
});

describe('assertAutomatedPromptAllowed', () => {
  it('用户来源在任何状态下都放行（不改变用户既有发送行为）', () => {
    for (const status of ['running', 'awaiting', 'idle', 'error'] as const) {
      expect(() => assertAutomatedPromptAllowed(status, 'user')).not.toThrow();
    }
    expect(() => assertAutomatedPromptAllowed('running', undefined)).not.toThrow();
  });

  it('自动来源在 running/awaiting 时抛哨兵错误', () => {
    for (const status of ['running', 'awaiting'] as const) {
      expect(() => assertAutomatedPromptAllowed(status, 'auto')).toThrow(/AUTOMATED_PROMPT_BLOCKED/);
    }
    expect(() => assertAutomatedPromptAllowed('idle', 'auto')).not.toThrow();
  });
});

describe('automatedPromptBlockedError', () => {
  it('错误消息带哨兵、状态与可读说明', () => {
    const err = automatedPromptBlockedError('awaiting', 's1');
    expect(err.message).toContain(AUTOMATED_PROMPT_BLOCKED);
    expect(err.message).toContain('awaiting');
    expect(err.message).toContain('[s1]');
  });
});
