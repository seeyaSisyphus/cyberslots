import { describe, expect, it } from 'vitest';

import {
  automatedPromptBlockedDisplayText,
  automatedPromptBlockedError,
  automatedPromptBlockingStatus,
  assertAutomatedPromptAllowed,
} from './automatedPromptGuard';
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

  it('自动来源（auto / cron）在 running/awaiting 时均抛哨兵错误，idle 放行', () => {
    for (const origin of ['auto', 'cron'] as const) {
      for (const status of ['running', 'awaiting'] as const) {
        expect(() => assertAutomatedPromptAllowed(status, origin)).toThrow(/AUTOMATED_PROMPT_BLOCKED/);
      }
      expect(() => assertAutomatedPromptAllowed('idle', origin)).not.toThrow();
    }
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

describe('automatedPromptBlockedDisplayText', () => {
  // 2026-09-29 事故：赛马横幅直接把原始 message 上屏，用户看到的是
  // 「AUTOMATED_PROMPT_BLOCKED:running: … [a5cec14d-…]」——哨兵与内部会话
  // UUID 都是程序协议，不该出现在面向用户的文案里。
  it('★ 剥掉哨兵前缀与内部会话 UUID（赛马横幅上屏口径）', () => {
    const err = automatedPromptBlockedError('running', 'a5cec14d-fe6b-4b6f-bd7f-29acb03366da');
    const shown = automatedPromptBlockedDisplayText(err.message);
    expect(shown).not.toContain(AUTOMATED_PROMPT_BLOCKED);
    expect(shown).not.toContain('a5cec14d-fe6b-4b6f-bd7f-29acb03366da');
    // 可读理由必须保留（否则横幅成了没信息的空条）。
    expect(shown).toContain('会话正在运行');
  });

  it('awaiting 分支同样剥净', () => {
    const err = automatedPromptBlockedError('awaiting', 'e663f468-068a-453b-a5ea-976b60ade3b1');
    const shown = automatedPromptBlockedDisplayText(err.message);
    expect(shown).not.toContain(AUTOMATED_PROMPT_BLOCKED);
    expect(shown).not.toContain('e663f468');
    expect(shown).toContain('等待审批');
  });

  it('无会话 id 时也剥哨兵；非本哨兵文案原样返回', () => {
    expect(automatedPromptBlockedDisplayText('AUTOMATED_PROMPT_BLOCKED:busy: 出错了')).toBe('出错了');
    expect(automatedPromptBlockedDisplayText('普通错误')).toBe('普通错误');
  });
});
