/**
 * xagentCardEngine — 跨引擎子代理卡引擎身份还原的出口覆盖（契约 203：每个出口一条用例）。
 */
import { describe, expect, it } from 'vitest';

import { ENGINE_SHORT_LABELS } from '@shared/types';

import { resolveTaskCardAvatarPresentation, resolveXAgentCardEngine } from './xagentCardEngine';

describe('resolveXAgentCardEngine', () => {
  it('xagent 卡 + 唯一命中的引擎短名 → 引擎 id（两侧空白照收）', () => {
    expect(resolveXAgentCardEngine('xagent', 'Claude Code')).toBe('claude');
    expect(resolveXAgentCardEngine('xagent', '  Claude Code  ')).toBe('claude');
  });

  it('每个在册引擎的短名都能唯一还原回自己的 id（与 manifest 同源，不手抄清单）', () => {
    for (const [id, shortLabel] of Object.entries(ENGINE_SHORT_LABELS)) {
      expect(resolveXAgentCardEngine('xagent', shortLabel), `${id} 的短名「${shortLabel}」`).toBe(id);
    }
  });

  it('非 xagent 卡一律不还原（原生子代理的 agentType 是角色 slug，绝不能当引擎名）', () => {
    expect(resolveXAgentCardEngine('task', 'Claude Code')).toBeUndefined();
    expect(resolveXAgentCardEngine('Task', 'Claude Code')).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent ', 'Claude Code')).toBeUndefined();
    expect(resolveXAgentCardEngine(undefined, 'Claude Code')).toBeUndefined();
  });

  it('agentType 缺省 / 空白 → 不还原', () => {
    expect(resolveXAgentCardEngine('xagent', undefined)).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', '')).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', '   ')).toBeUndefined();
  });

  it('短名认不出（未知引擎 / 短名改了 / 大小写不同）→ 不还原', () => {
    expect(resolveXAgentCardEngine('xagent', 'Some New Engine')).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', 'claude')).toBeUndefined();
    expect(resolveXAgentCardEngine('xagent', 'claude-code')).toBeUndefined();
  });

  it('短名撞车（两引擎同短名）→ 不还原，绝不挑一个画错', () => {
    const labels = ENGINE_SHORT_LABELS as unknown as Record<string, string>;
    labels['__dup'] = 'Codex';
    try {
      expect(resolveXAgentCardEngine('xagent', 'Codex')).toBeUndefined();
    } finally {
      delete labels['__dup'];
    }
    // 还原后行为如初（撞车只是临时的）。
    expect(resolveXAgentCardEngine('xagent', 'Codex')).toBe('codex');
  });

  it('转发 resolveTaskCardAvatarPresentation 与共享真源一致', () => {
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
        terminalBadge: 'done',
        wait: false,
        xagentEngine: undefined,
      }),
    ).toEqual({ slotClass: 'bg-bg-hover text-ink' });
  });
});
