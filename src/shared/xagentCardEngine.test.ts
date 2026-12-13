/**
 * xagentCardEngine — 跨引擎子代理卡引擎识别与方案 A1 头像状态映射的出口覆盖（契约 203）。
 */
import { describe, expect, it } from 'vitest';

import { ENGINE_SHORT_LABELS } from './types';
import { resolveTaskCardAvatarPresentation, resolveXAgentCardEngine } from './xagentCardEngine';

describe('resolveXAgentCardEngine', () => {
  it('xagent 卡 + 唯一命中的引擎短名 → 引擎 id（两侧空白照收）', () => {
    expect(resolveXAgentCardEngine('xagent', 'Claude Code')).toBe('claude');
    expect(resolveXAgentCardEngine('xagent', '  Claude Code  ')).toBe('claude');
  });

  it('每个在册引擎的短名都能唯一还原回自己的 id', () => {
    for (const [id, shortLabel] of Object.entries(ENGINE_SHORT_LABELS)) {
      expect(resolveXAgentCardEngine('xagent', shortLabel)).toBe(id);
    }
  });

  it('非 xagent / 缺失 / 未识别 / 撞车短名 → 返回 undefined', () => {
    expect(resolveXAgentCardEngine('task', 'Claude Code')).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', undefined)).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', '   ')).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', 'Some New Engine')).toBeUndefined();

    const labels = ENGINE_SHORT_LABELS as unknown as Record<string, string>;
    labels['__dup'] = 'Codex';
    try {
      expect(resolveXAgentCardEngine('xagent', 'Codex')).toBeUndefined();
    } finally {
      delete labels['__dup'];
    }
    expect(resolveXAgentCardEngine('xagent', 'Codex')).toBe('codex');
  });
});

describe('resolveTaskCardAvatarPresentation（方案 A1）', () => {
  it('XAgent 进行态 → 淡金圈 + text-ink 承托单色字形', () => {
    expect(
      resolveTaskCardAvatarPresentation({
        active: true,
        terminalBadge: 'none',
        wait: false,
        xagentEngine: 'claude',
      }),
    ).toEqual({ slotClass: 'ring-1 ring-accent/35 bg-accent/10 text-ink' });
  });

  it('XAgent 终态（done / failed / canceled / unknown / none）→ 中性圆片分层表达，不染绿红底', () => {
    expect(
      resolveTaskCardAvatarPresentation({
        active: false,
        terminalBadge: 'done',
        wait: false,
        xagentEngine: 'claude',
      }),
    ).toEqual({ slotClass: 'xagent-done-avatar' });

    expect(
      resolveTaskCardAvatarPresentation({
        active: false,
        terminalBadge: 'failed',
        wait: false,
        xagentEngine: 'codex',
      }),
    ).toEqual({ slotClass: 'bg-bg-hover text-ink-soft ring-1 ring-inset ring-err/45' });

    expect(
      resolveTaskCardAvatarPresentation({
        active: false,
        terminalBadge: 'canceled',
        wait: false,
        xagentEngine: 'claude',
      }),
    ).toEqual({ slotClass: 'bg-bg-hover text-ink-faint', iconClass: 'opacity-55 grayscale' });

    for (const badge of ['unknown', 'none'] as const) {
      expect(
        resolveTaskCardAvatarPresentation({
          active: false,
          terminalBadge: badge,
          wait: false,
          xagentEngine: 'kimi',
        }),
      ).toEqual({ slotClass: 'bg-bg-hover text-ink-faint' });
    }
  });

  it('原生子代理卡或等待卡（wait=true）：done 收为纯净中性（bg-bg-hover text-ink，不染绿）、failed 仍走 bg-err/10 text-err', () => {
    expect(
      resolveTaskCardAvatarPresentation({
        active: true,
        terminalBadge: 'none',
        wait: false,
        xagentEngine: undefined,
      }),
    ).toEqual({ slotClass: 'ring-1 ring-accent/35 bg-accent/10' });

    expect(
      resolveTaskCardAvatarPresentation({
        active: false,
        terminalBadge: 'done',
        wait: false,
        xagentEngine: undefined,
      }),
    ).toEqual({ slotClass: 'bg-bg-hover text-ink' });

    expect(
      resolveTaskCardAvatarPresentation({
        active: false,
        terminalBadge: 'done',
        wait: true,
        xagentEngine: 'claude',
      }),
    ).toEqual({ slotClass: 'bg-bg-hover text-ink' });

    expect(
      resolveTaskCardAvatarPresentation({
        active: false,
        terminalBadge: 'failed',
        wait: false,
        xagentEngine: undefined,
      }),
    ).toEqual({ slotClass: 'bg-err/10 text-err' });
  });
});
