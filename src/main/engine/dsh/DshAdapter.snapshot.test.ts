/**
 * DshAdapter.snapshotInFlightUsage 单测 —— 直灌归一化 usage 事件驱动本回合
 * 累计，断言快照与 finishTurn 的 UsageInfo 构造同口径（inputTokens = 三桶之和、
 * cachedInputTokens 为其子集、contextUsed = 最后一次调用全量）。构造轻量
 * （纯字段初始化），host/catalog 以空桩注入，不 spawn 任何进程。
 */

import { describe, expect, it } from 'vitest';

import type { DshNormalizedEvent } from './protocol';
import type { EngineEvent, PermissionMode } from '@shared/types';
import { DshAdapter } from './DshAdapter';

function makeAdapter(): { adapter: DshAdapter; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    // 默认 DshCatalogService 构造会订阅 host.onCatalogSignal —— 给最小实现。
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  return { adapter, events };
}

const usage = (p: { input: number; output: number; cacheRead?: number; cacheWrite?: number; reasoning?: number }): DshNormalizedEvent => ({
  kind: 'usage',
  sessionId: 'ses1',
  usage: { input: p.input, output: p.output, cacheRead: p.cacheRead ?? 0, cacheWrite: p.cacheWrite ?? 0, reasoning: p.reasoning ?? 0 },
});

describe('DshAdapter.snapshotInFlightUsage', () => {
  it('零累计返回 null', () => {
    const { adapter } = makeAdapter();
    expect(adapter.snapshotInFlightUsage()).toBeNull();
  });

  it('多条 usage chunk 累计：三桶折叠进 inputTokens，contextUsed 取最后一次调用全量', () => {
    const { adapter } = makeAdapter();
    const onEvent = (adapter as unknown as { onEvent: (e: DshNormalizedEvent) => void }).onEvent;
    // 第一条：billed input = input+cacheRead+cacheWrite = 100+30+10 = 140
    onEvent.call(adapter, usage({ input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 15 }));
    // 第二条：50 + 0 + 0 = 50
    onEvent.call(adapter, usage({ input: 50, output: 10 }));
    const snap = adapter.snapshotInFlightUsage()!;
    expect(snap).not.toBeNull();
    expect(snap.apiCalls).toBe(2);
    expect(snap.inputTokens).toBe(190); // (140) + (50) —— 与 finishTurn 的 totalInput 同口径
    expect(snap.outputTokens).toBe(30); // reasoning 已折进 output，不再单列
    expect(snap.cachedInputTokens).toBe(30);
    expect(snap.contextUsed).toBe(60); // 最后一次调用全量（lastCallTotal），非逐步总和
  });
});

describe('DshAdapter 快照 contextPressure 投影 → usage.update', () => {
  /** 恢复既有会话（重启/闲置重唤醒/断线重连）时引擎不回推回合级 usage，
   *  follow 快照的 contextPressure 投影是 ContextRing 即时读数的唯一通道。 */
  it('带 contextPressure 的快照：立即 emit usage.update（used/size 原样透传）', () => {
    const { adapter, events } = makeAdapter();
    const onEvent = (adapter as unknown as { onEvent: (e: DshNormalizedEvent) => void }).onEvent;
    onEvent.call(adapter, {
      kind: 'followSnapshot', sessionId: 'ses1', cursor: 12, events: [],
      contextPressure: { used: 45_000, size: 128_000 },
    });
    expect(events.filter((e) => e.type === 'usage.update')).toEqual([
      { type: 'usage.update', used: 45_000, size: 128_000 },
    ]);
  });

  it('全新会话无计量（used 缺省/0、size 缺省）或投影缺席：不发 usage.update', () => {
    const { adapter, events } = makeAdapter();
    const onEvent = (adapter as unknown as { onEvent: (e: DshNormalizedEvent) => void }).onEvent;
    const cases: Array<{ used?: number; size?: number } | null | undefined> = [
      undefined,                        // 快照无 contextPressure 键
      null,                             // 有键但无计量
      { size: 128_000 },                // 只有窗口（全新会话）
      { used: 0, size: 128_000 },       // 零占用
      { used: 45_000 },                 // 窗口未知（不发 size=0 的假帧）
    ];
    for (const contextPressure of cases) {
      onEvent.call(adapter, { kind: 'followSnapshot', sessionId: 'ses1', cursor: 12, events: [], contextPressure });
    }
    expect(events.filter((e) => e.type === 'usage.update')).toHaveLength(0);
  });
});
