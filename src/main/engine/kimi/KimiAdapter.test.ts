/**
 * KimiAdapter（ACP 通道）后台任务降级嗅探单测。
 * 回归锚点 —— ① tool_call.rawInput.run_in_background=true → bgAlive+1 并
 * 广播 background.status{change:'started'}；② lazy-create 升级路径的
 * tool_call_update 同样带 rawInput，同 toolCallId 去重不重复计数；
 * ③ turn.ended 带 backgroundPending=(bgAlive>0) 快照；④ 计数 reset
 * 归零并广播；⑤ 新回合起点收账（turn.started 后 bgAlive 归零、广播
 * change='timeout' 兜底快照）——ACP 观测不到 terminated，永久挂起会把
 * 完成通知抑制到死。ACP 协议面无 background.task 事件、自发接续回合对
 * 客户端不可见（terminated 无法倒推），故无 terminated 用例 —— 见适配器注释。
 * 不经真实 CLI：internals cast 桩掉 client、直调私有 onSessionUpdate /
 * resetBackgroundSniff 驱动（同 KimiKapAdapter.test.ts 风格）。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { KimiAdapter } from './KimiAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：client 桩 / 会话 id / 事件入口 / 计数重置。 */
type AdapterInternals = {
  client: unknown;
  sessionId: string;
  onSessionUpdate(n: { update: Json }): void;
  resetBackgroundSniff(): void;
};

function makeAdapter(): { adapter: KimiAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new KimiAdapter({ cwd: '.' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.sessionId = 'sess-1';
  internals.client = { prompt: async () => ({ stopReason: 'end_turn' }) };
  return { adapter, as: internals, events };
}

const bgEvents = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

function toolCall(update: Json): { update: Json } {
  return { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Starting background: sleep 5', ...update } };
}

describe('KimiAdapter ACP 后台任务降级嗅探', () => {
  it('tool_call.rawInput.run_in_background=true → started 广播（含标题）', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ rawInput: { command: 'sleep 5', run_in_background: true } }));
    const bg = bgEvents(events);
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: 'Starting background: sleep 5' });
  });

  it('lazy-create 升级路径：tool_call 无 rawInput、tool_call_update 补投 → 计一次', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({})); // 流式参数先行的 lazy-create，无 rawInput
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        rawInput: { command: 'sleep 5', run_in_background: true },
      },
    });
    expect(bgEvents(events).map((e) => e.alive)).toEqual([1]);
  });

  it('同 toolCallId 重复到达（tool_call + 升级 update）→ 去重只计一次', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ rawInput: { run_in_background: true } }));
    as.onSessionUpdate({
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', rawInput: { run_in_background: true } },
    });
    expect(bgEvents(events)).toHaveLength(1);
  });

  it('无 run_in_background 的普通工具调用 → 不广播', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ rawInput: { command: 'ls' } }));
    as.onSessionUpdate(toolCall({}));
    expect(bgEvents(events)).toHaveLength(0);
  });

  it('两次后台启动 → alive 累加', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ rawInput: { run_in_background: true } }));
    as.onSessionUpdate(toolCall({ toolCallId: 'tc-2', rawInput: { run_in_background: true } }));
    expect(bgEvents(events).map((e) => e.alive)).toEqual([1, 2]);
  });

  it('新回合起点收账：bgAlive 归零广播 timeout 快照，turn.ended 不再挂起', async () => {
    const { adapter, as, events } = makeAdapter();
    await adapter.prompt('hi');
    as.onSessionUpdate(toolCall({ rawInput: { run_in_background: true } }));
    await adapter.prompt('hi again');
    const ended = events.filter((e) => e.type === 'turn.ended');
    // 首个回合无后台 → false；第二回合起点已收账（turn.started 后归零）
    // → 收尾同样 false。收账快照 change='timeout' 随第二回合广播。
    expect(ended.map((e) => e.backgroundPending)).toEqual([false, false]);
    expect(bgEvents(events).map((e) => e.change)).toEqual(['started', 'timeout']);
    await adapter.dispose();
  });

  it('turn.ended 按 1 + 去重工具调用数估算 apiCalls（ACP 无逐调用信号）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.client = {
      prompt: async () => {
        as.onSessionUpdate(toolCall({}));
        as.onSessionUpdate(toolCall({ toolCallId: 'tc-2' }));
        as.onSessionUpdate(toolCall({})); // 同 id 更新，不重复计
        return { stopReason: 'end_turn' };
      },
    };
    await adapter.prompt('hi');
    const ended = events.find((e) => e.type === 'turn.ended') as
      | { usage?: { apiCalls?: number; apiCallsEstimated?: boolean } }
      | undefined;
    expect(ended?.usage).toMatchObject({ apiCalls: 3, apiCallsEstimated: true });
    await adapter.dispose();
  });

  it('reset 归零并广播（引擎重启自愈点）', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ rawInput: { run_in_background: true } }));
    events.length = 0;
    as.resetBackgroundSniff();
    expect(bgEvents(events)).toEqual([{ type: 'background.status', change: 'reset', alive: 0, pending: 0 }]);
    // 归零后同 toolCallId 可重新计数（重启后是新引擎世代的工具调用）。
    as.onSessionUpdate(toolCall({ rawInput: { run_in_background: true } }));
    expect(bgEvents(events).map((e) => e.change)).toEqual(['reset', 'started']);
  });
});
