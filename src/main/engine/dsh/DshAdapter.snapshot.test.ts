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
    { onCatalogSignal: () => () => {} } as never,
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
