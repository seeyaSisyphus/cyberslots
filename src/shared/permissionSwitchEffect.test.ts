/**
 * permissionSwitchEffect 单测：执行中切权限档「何时生效」的单一真源。
 *
 * 钉住三类容易说错的事：
 *  1. omp 的 YOLO 是唯一「立即放行」的档（其余档要等回合结束重启），
 *  2. opencode/dsh 切到 auto/yolo 会代答挂起卡、切回 default 不会，
 *  3. 未知引擎与缺省必须是保守的 next-turn（绝不谎报已生效）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import { PERMISSION_SWITCH_EFFECT, permissionSwitchEffect } from './permissionSwitchEffect';

const ALL_ENGINES: EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];

describe('permissionSwitchEffect 单一真源', () => {
  it('Record<EngineId> 穷举：每个引擎都有基线生效方式', () => {
    expect(Object.keys(PERMISSION_SWITCH_EFFECT).sort()).toEqual([...ALL_ENGINES].sort());
  });

  it('omp：切到 YOLO = 即时放行；其余档（含降档）= 本回合结束后重启生效', () => {
    expect(permissionSwitchEffect('omp', 'yolo')).toBe('omp-yolo');
    expect(permissionSwitchEffect('omp', 'auto')).toBe('turn-end');
    expect(permissionSwitchEffect('omp', 'default')).toBe('turn-end');
  });

  it('opencode / dsh：切到 auto/yolo 代答挂起卡（live）；切回 default 只剩新请求即时（live-pending）', () => {
    for (const engine of ['opencode', 'dsh'] as const) {
      expect(permissionSwitchEffect(engine, 'yolo'), engine).toBe('live');
      expect(permissionSwitchEffect(engine, 'auto'), engine).toBe('live');
      expect(permissionSwitchEffect(engine, 'default'), engine).toBe('live-pending');
    }
  });

  it('claude / kimi：新询问即时，但已弹出的卡仍需手动（元方向无关）', () => {
    for (const engine of ['claude', 'kimi'] as const) {
      for (const to of ['default', 'auto', 'yolo'] as const) {
        expect(permissionSwitchEffect(engine, to), `${engine}->${to}`).toBe('live-pending');
      }
    }
  });

  it('codex / antigravity：本回合不变（next-turn）；pi：无权限面', () => {
    for (const to of ['default', 'auto', 'yolo'] as const) {
      expect(permissionSwitchEffect('codex', to)).toBe('next-turn');
      expect(permissionSwitchEffect('antigravity', to)).toBe('next-turn');
      expect(permissionSwitchEffect('pi', to)).toBe('none');
    }
  });

  it('缺省 / 未知引擎回落 next-turn（绝不谎报已生效）', () => {
    expect(permissionSwitchEffect(undefined, 'yolo')).toBe('next-turn');
    expect(permissionSwitchEffect('brand-new-engine', 'yolo')).toBe('next-turn');
  });
});
