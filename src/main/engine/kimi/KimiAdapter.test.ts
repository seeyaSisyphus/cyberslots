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

const toolUpserts = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');

describe('KimiAdapter ACP 子代理任务书捕获', () => {
  it('派发形态的 rawInput.prompt → 工具卡任务书字段（trim 后原文 + 显式未截断布尔）', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(
      toolCall({
        title: 'Agent',
        rawInput: { description: '审计', prompt: '  审计一下模块  ', subagent_type: 'explore' },
      }),
    );
    const up = toolUpserts(events).find((e) => e.toolCallId === 'tc-1');
    expect(up?.content).toMatchObject({ taskPrompt: '审计一下模块', taskPromptTruncated: false });
    // 类别徽标数据源 = rawInput.subagent_type（此前只作派发形态判定即弃）。
    expect(up?.content?.subagent?.agentType).toBe('explore');
  });

  it('非派发形态（Bash 的 command / 无 prompt / 非字符串 prompt）不误捕', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ rawInput: { command: 'ls', run_in_background: true } }));
    as.onSessionUpdate(toolCall({ toolCallId: 'tc-2', rawInput: { description: '审计' } }));
    as.onSessionUpdate(toolCall({ toolCallId: 'tc-3', rawInput: { prompt: { nested: true }, description: '审计' } }));
    expect(toolUpserts(events).every((e) => e.content?.taskPrompt === undefined)).toBe(true);
  });

  it('lazy-create 升级补投的 rawInput → 任务书随升级帧下发（首帧无 rawInput 时缺省）', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ title: 'Agent' })); // 流式参数先行，无 rawInput
    expect(toolUpserts(events)[0]!.content?.taskPrompt).toBeUndefined();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        rawInput: { description: '审计', prompt: '审计一下模块', subagent_type: 'explore' },
      },
    });
    expect(toolUpserts(events).at(-1)?.content).toMatchObject({ taskPrompt: '审计一下模块' });
  });
});

// ------------------------------------------------------- 命令卡标题展示清洗

describe('KimiAdapter ACP 命令卡标题（展示清洗）', () => {
  it('引擎标题是 shell 包装的命令行 → 剥成命令体', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(
      toolCall({ title: 'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId"', kind: 'execute' }),
    );
    const card = events.find((e) => e.type === 'tool.upsert') as { title?: string; content?: { command?: string } } | undefined;
    expect(card?.title).toBe('Get-CimInstance Win32_Process | Select-Object ProcessId');
    // 原始命令行另存 content.command（展开区可查原文）。
    expect(card?.content?.command).toBe('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Select-Object ProcessId"');
  });

  it('非命令标题原样保留（如子代理名 / 说明文案）', () => {
    const { as, events } = makeAdapter();
    as.onSessionUpdate(toolCall({ title: '审计模块', kind: 'other' }));
    expect(events.find((e) => e.type === 'tool.upsert')?.title).toBe('审计模块');
  });
});
