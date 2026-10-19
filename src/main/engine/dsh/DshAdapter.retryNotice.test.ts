/**
 * dsh 自动重试公告回归（`llm/retry` → `system.notice`）。
 *
 * 真机事故（2026-10-18）：直连上游 h2 流卡死，dsh 首轮 300s stream idle timeout
 * 后进入 5 次重试链；`llm/retry` 被协议层当「无 UI 面」静默，用户只看到
 * `Working…`，与真卡死同形。本文件走**真实 wire 帧 → normalizeFollowItem →
 * DshAdapter.onEvent** 的生产链路，验证：
 *   ① 链首调度即公告（含失败原因与第 n/m 次）；
 *   ② 同一链的后续尝试不重复刷消息；
 *   ③ 回合外/错回合的迟到帧不公告（重连补档不制造假现场）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem, type DshNormalizedEvent } from './protocol';

/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

const adapters: DshAdapter[] = [];

/** onEvent 是私有生产入口（单测直达）；结构断言只用于测试接缝。 */
interface AdapterInternals {
  onEvent(evt: DshNormalizedEvent): void;
}

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  // TS 私有字段无法从外部表达；运行时同形（与其余 DshAdapter 单测同法）。
  const internals = adapter as unknown as AdapterInternals;
  return {
    events,
    // **生产链路**：真帧 → normalizeFollowItem → adapter.onEvent（无打桩协议面）。
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) internals.onEvent(evt);
    },
  };
}

afterEach(() => {
  for (const a of adapters.splice(0)) void a.dispose();
});

/** 真机会话抓取的重试帧（`LlmRetryEventData`，normal 模式）。 */
function retryFrame(
  seq: number,
  over: { turn?: number; retry?: number; retryId?: string; code?: string; message?: string } = {},
): Record<string, unknown> {
  return wire('llm/retry', seq, {
    retryId: over.retryId ?? 'retry-1',
    turn: over.turn ?? 1,
    step: 1,
    provider: 'deepseek-official',
    mode: 'normal',
    policyKey: '["normal",5,["EMPTY_RESPONSE","RATE_LIMIT","SERVER","TIMEOUT","TRANSPORT"],500,10000,0.1]',
    retry: over.retry ?? 1,
    maxRetries: 5,
    delayMs: 468,
    failure: { message: over.message ?? 'DeepSeek Messages stream idle timeout', code: over.code ?? 'TIMEOUT' },
  });
}

const notices = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'system.notice' }> => e.type === 'system.notice');

describe('dsh 自动重试公告', () => {
  it('★ 链首调度即公告（原因 + 第 n/m 次）；同一链后续尝试不重复', () => {
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 1 }));
    feed(retryFrame(2, { retry: 1 }));

    expect(notices(events)).toEqual([
      {
        type: 'system.notice',
        turnId: 1,
        text: '上游请求失败（DeepSeek Messages stream idle timeout），正在自动重试（第 1/5 次）…',
      },
    ]);

    // 第 2 次调度只是同一故障的继续：不追加系统消息（否则消息流被淹）。
    feed(retryFrame(3, { retry: 2 }));
    expect(notices(events)).toHaveLength(1);
  });

  it('★ 不同重试链（新 retryId）各自公告一次', () => {
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 1 }));
    feed(retryFrame(2, { retryId: 'chain-a' }));
    feed(retryFrame(3, { retryId: 'chain-b', code: 'RATE_LIMIT', message: 'too many requests' }));

    expect(notices(events).map((n) => n.text)).toEqual([
      '上游请求失败（DeepSeek Messages stream idle timeout），正在自动重试（第 1/5 次）…',
      '上游请求失败（too many requests），正在自动重试（第 1/5 次）…',
    ]);
  });

  it('★ 恢复会话：引擎轮次远大于适配器本地计数仍按引擎号归属并公告', () => {
    // 事故场景：应用重启后 resume 既有会话，适配器本地 turnId 从 1 起，引擎却在
    // turn 7。拿两个计数直接比会**永久静默**（正是要修的问题）。
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 7 }));
    feed(retryFrame(2, { turn: 7 }));

    expect(notices(events)).toHaveLength(1);
  });

  it('★ 错过链首（重连后首次看到 retry=2）仍公告一次，且按 retryId 去重', () => {
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 1 }));
    feed(retryFrame(2, { retry: 2, retryId: 'resumed-chain' }));
    feed(retryFrame(3, { retry: 3, retryId: 'resumed-chain' }));

    expect(notices(events).map((n) => n.text)).toEqual([
      '上游请求失败（DeepSeek Messages stream idle timeout），正在自动重试（第 2/5 次）…',
    ]);
  });

  it('★ 回合外/错回合的迟到帧不公告（重连补档与历史回放不制造假现场）', () => {
    const { events, feed } = makeAdapter();
    // ① 回合尚未开始（重连补档晚到）。
    feed(retryFrame(1));
    expect(notices(events)).toHaveLength(0);

    // ② 回合已收尾。
    feed(wire('turn/start', 2, { turn: 1 }));
    feed(wire('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }));
    feed(retryFrame(4));
    expect(notices(events)).toHaveLength(0);

    // ③ 回合进行中但事件属于旧回合（turn 号不匹配）。
    feed(wire('turn/start', 5, { turn: 2 }));
    feed(retryFrame(6, { turn: 1, retryId: 'stale' }));
    expect(notices(events)).toHaveLength(0);
  });
});
