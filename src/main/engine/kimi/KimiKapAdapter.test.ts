/**
 * KimiKapAdapter 模式两轴（permission / plan）单测。
 * 回归锚点 —— ① mapModeToKap/mapKapPerm 映射（plan 不再折叠进权限枚举）；
 * ② 两轴正交：setMode('yolo') 后进/出 plan，modes.update 的 current 恒为
 * 'yolo'，且写引擎的 profile 体不跨轴；③ 引擎自进 plan 回声（权限已锚
 * yolo）→ plan 顺从为 true、权限不被弹回；④ 权限回声矛盾 → 锚定 +
 * reassert 一次 POST 同写两键。
 * 不经真实 server：internals cast 桩掉 api（直记 POST 体），直调私有
 * syncModeFromEngine 驱动回声（同 OmpAdapter.test.ts 风格）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';
import { KimiKapAdapter, mapKapPerm, mapModeToKap } from './KimiKapAdapter';
import type { KapServerHost } from './KapServerHost';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：api 桩 / 会话 id / 回声入口。 */
type AdapterInternals = {
  sessionId: string;
  api(method: string, path: string, body?: Json): Promise<unknown>;
  syncModeFromEngine(reported: { perm?: PermissionMode; plan?: boolean }): boolean;
};

type ApiCall = { method: string; path: string; body?: Json };

function makeAdapter(): { adapter: KimiKapAdapter; as: AdapterInternals; events: EngineEvent[]; calls: ApiCall[] } {
  const events: EngineEvent[] = [];
  const calls: ApiCall[] = [];
  const adapter = new KimiKapAdapter({ host: {} as KapServerHost, cwd: '.' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.sessionId = 'sess-1';
  internals.api = async (method, path, body) => {
    calls.push({ method, path, body });
    return {};
  };
  return { adapter, as: internals, events, calls };
}

const modes = (events: EngineEvent[]) => events.filter((e) => e.type === 'modes.update');

describe('KAP 模式映射（plan 不折叠进权限枚举）', () => {
  it('mapModeToKap：default→manual、auto→auto、yolo→yolo', () => {
    expect(mapModeToKap('default')).toBe('manual');
    expect(mapModeToKap('auto')).toBe('auto');
    expect(mapModeToKap('yolo')).toBe('yolo');
  });

  it('mapKapPerm：auto/yolo 保留，manual/未知 → default', () => {
    expect(mapKapPerm('auto')).toBe('auto');
    expect(mapKapPerm('yolo')).toBe('yolo');
    expect(mapKapPerm('manual')).toBe('default');
    expect(mapKapPerm('whatever')).toBe('default');
  });
});

describe('KimiKapAdapter 模式两轴正交', () => {
  it('setMode 后进/出 plan：current 恒为权限档，profile 写体不跨轴', async () => {
    const { adapter, events, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    const seq = modes(events);
    expect(seq.map((e) => e.current)).toEqual(['yolo', 'yolo', 'yolo']);
    expect(seq.map((e) => e.planMode)).toEqual([false, true, false]);
    expect(seq.every((e) => e.available.join('/') === 'default/auto/yolo')).toBe(true);
    expect(calls.map((c) => c.body)).toEqual([
      { agent_config: { permission_mode: 'yolo' } },
      { agent_config: { plan_mode: true } },
      { agent_config: { plan_mode: false } },
    ]);
    await adapter.dispose();
  });

  it('引擎自进 plan 回声（权限已锚 yolo）：plan 顺从、权限不弹回、只 emit 一次', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.setMode('yolo');
    events.length = 0;
    const changed = as.syncModeFromEngine({ perm: 'yolo', plan: true });
    expect(changed).toBe(true);
    const seq = modes(events);
    expect(seq).toHaveLength(1);
    expect(seq[0]?.current).toBe('yolo');
    expect(seq[0]?.planMode).toBe(true);
    expect(seq[0]?.available).toEqual(['default', 'auto', 'yolo']);
    await adapter.dispose();
  });

  it('权限回声矛盾（yolo+plan 已锚，回声 manual）：锚定不 emit，reassert 一次 POST 同写两键', async () => {
    const { adapter, as, events, calls } = makeAdapter();
    await adapter.setMode('yolo');
    await adapter.setPlanMode(true);
    events.length = 0;
    calls.length = 0;
    const changed = as.syncModeFromEngine({ perm: 'default', plan: true });
    expect(changed).toBe(false);
    expect(modes(events)).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.path).toBe('/sessions/sess-1/profile');
    expect(calls[0]?.body).toEqual({ agent_config: { permission_mode: 'yolo', plan_mode: true } });
    await adapter.dispose();
  });
});
