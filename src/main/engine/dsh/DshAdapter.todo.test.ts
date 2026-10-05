/**
 * dsh 待办（`todo/write` → `plan.update`）的**端到端接缝**与**投影恢复**回归。
 *
 * 为什么单列：对抗评审指出既有覆盖被拆成两段 —— `protocol.wire.test.ts` 只测
 * `normalizeFollowItem` 的帧→事件，`capability.conformance/anchors` 只直投**归一化
 * 事件**。中间那层（`normalizeSessionEvent` 的 `case 'todo/write'` 分派）**没有任何
 * 单条用例串起来** —— 若该 case 被误删，两层各自的测试仍全绿。
 *
 * 本文件用**真实 wire 帧**喂 `normalizeFollowItem`，再把结果投给真实 `DshAdapter`，
 * 断言产出 `plan.update`（走的是生产链路，不打桩协议面）。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';

/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

/** follow 快照帧（携 projections.values）。 */
function snapshot(values: Record<string, unknown>, records: unknown[] = [], cursor = 5): Record<string, unknown> {
  return { type: 'snapshot', cursor, records, projections: { values } };
}

const adapters: DshAdapter[] = [];

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void; lastSeq: () => number } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  return {
    events,
    // **生产链路**：真帧 → normalizeFollowItem → adapter.onEvent（无打桩）。
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(evt);
    },
    lastSeq: () => (adapter as unknown as { lastSeq: number }).lastSeq,
  };
}

afterEach(() => {
  for (const a of adapters.splice(0)) void a.dispose();
});

const plans = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'plan.update' }> => e.type === 'plan.update');

describe('dsh 待办 · 端到端接缝（真 wire 帧 → adapter → plan.update）', () => {
  it('★ 真帧 `todo/write` 走完整链路产出 plan.update（覆盖 case 分派这一接缝）', () => {
    const { events, feed } = makeAdapter();
    feed(wire('todo/write', 7, {
      todos: [
        { content: '接线协议层', status: 'completed' },
        { content: '接线适配器', status: 'in_progress' },
      ],
    }));
    const ups = plans(events);
    expect(ups.length, '接缝断裂（case 被删/归一化丢失）时本断言会红').toBe(1);
    expect(ups[0]!.entries.map((e) => [e.content, e.status])).toEqual([
      ['接线协议层', 'completed'],
      ['接线适配器', 'in_progress'],
    ]);
  });

  it('★ 二次真帧 = 整表替换（last-write-wins，不增量合并）', () => {
    const { events, feed } = makeAdapter();
    feed(wire('todo/write', 7, { todos: [{ content: 'A', status: 'pending' }, { content: 'B', status: 'pending' }] }));
    feed(wire('todo/write', 8, { todos: [{ content: 'B', status: 'completed' }] }));
    const ups = plans(events);
    expect(ups.length).toBe(2);
    expect(ups.at(-1)!.entries).toEqual([{ content: 'B', status: 'completed' }]);
  });

  it('★ 畸形帧落 unknown（不产出 plan.update）—— 协议漂移不谎报成「清空」', () => {
    const { events, feed } = makeAdapter();
    feed(wire('todo/write', 7, { todos: 'nope' }));
    // 适配器对 unknown 只记 compatAudit、**不 emit EngineEvent**（见 case 'unknown'），
    // 故此处断言「没有 plan.update」= 畸形载荷确实没被当成清空清单投出去。
    // 记账本身由 protocol.wire.test.ts 断言（frameType: 'event:todo/write:bad-payload'）。
    expect(plans(events)).toHaveLength(0);
  });

  it('★ 重连补档：lastSeq>=0 时快照 records 里的 todo/write 被回放（窗口内恢复）', () => {
    const { events, feed, lastSeq } = makeAdapter();
    // 先跑一帧把 lastSeq 推起来（模拟「已订阅过」）。
    feed(wire('todo/write', 3, { todos: [{ content: '旧', status: 'pending' }] }));
    expect(lastSeq()).toBeGreaterThanOrEqual(3);
    // 再收快照（records 里带一条 seq 更大的 todo/write）→ 应回放。
    feed(snapshot({}, [wire('todo/write', 9, { todos: [{ content: '新', status: 'in_progress' }] })], 9));
    const ups = plans(events);
    expect(ups.at(-1)!.entries).toEqual([{ content: '新', status: 'in_progress' }]);
  });
});

describe('dsh 待办 · 投影恢复（跨重启，同 goal 的权威通道）', () => {
  it('★ 首订（lastSeq=-1）走投影恢复：`todos` 投影非空 → 直接产出 plan.update', () => {
    // 这是本次补的关键缺口：`todo/write` 是尾部窗口事件，长会话重启后早滚出 records
    // 窗口 → 只回放 records 恢复不出待办（行条消失）。投影不受窗口影响。
    const { events, feed } = makeAdapter();
    feed(snapshot({ todos: [{ content: '重启前的待办', status: 'in_progress' }] }, [], 42));
    const ups = plans(events);
    expect(ups.length).toBe(1);
    expect(ups[0]!.entries).toEqual([{ content: '重启前的待办', status: 'in_progress' }]);
  });

  it('★ 投影为 null（引擎侧确无待办）→ 不产出 plan.update', () => {
    const { events, feed } = makeAdapter();
    feed(snapshot({ todos: null }, [], 42));
    expect(plans(events)).toHaveLength(0);
  });

  it('★ 投影缺键（服务端未给）→ 退回 records 回放（窗口内有则恢复）', () => {
    const { events, feed } = makeAdapter();
    feed(snapshot({}, [wire('todo/write', 5, { todos: [{ content: '窗口内', status: 'pending' }] })], 5));
    const ups = plans(events);
    expect(ups.length).toBe(1);
    expect(ups[0]!.entries).toEqual([{ content: '窗口内', status: 'pending' }]);
  });

  it('★ 投影优先于 records（两者都在时以投影为准，不重复投递）', () => {
    const { events, feed } = makeAdapter();
    feed(snapshot(
      { todos: [{ content: '投影权威', status: 'completed' }] },
      [wire('todo/write', 5, { todos: [{ content: '窗口内陈旧', status: 'pending' }] })],
      5,
    ));
    const ups = plans(events);
    expect(ups.length, '投影与 records 双投 = 行条抖动').toBe(1);
    expect(ups[0]!.entries).toEqual([{ content: '投影权威', status: 'completed' }]);
  });
});
