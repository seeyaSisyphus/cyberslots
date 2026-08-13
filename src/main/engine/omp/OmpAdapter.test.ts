/**
 * OmpAdapter task（子代理）卡单测：omp ACP 通道的 tool_call 不带可靠工具名，
 * task 必须按 rawInput 形态识别（单发 {agent,task} / 批量 {tasks:[…]}）。
 * 回归锚点 —— ① 单发/批量 task 调用识别为 toolName 'task'（TaskCard 分派锚点）；
 * ② task 卡带免审批标注；③ 回执文本尾行映射为卡内进度行；④ 非 task 不受影响。
 * 不经真实子进程：直调私有 onSessionUpdate 驱动事件流。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OmpAdapter, approvalBucket } from './OmpAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：ACP 事件入口、prompt 态与两轴内部件。 */
type AdapterInternals = {
  promptActive: boolean;
  turnId: number;
  sessionId: string;
  onSessionUpdate(n: { update: Json }): void;
  applyMode(modeId: 'plan' | 'default'): Promise<void>;
  respawnForApproval(): Promise<void>;
};

function makeAdapter(): { adapter: OmpAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const internals = adapter as unknown as AdapterInternals;
  internals.promptActive = true; // 走 prompt 回合通道，避免 background 计时器
  internals.turnId = 1;
  return { adapter, as: internals, events };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');

describe('OmpAdapter task（子代理）卡识别', () => {
  it('单发 task（rawInput.agent + task）识别为 task 卡并标免审批', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: '审计模块',
        kind: 'other',
        status: 'in_progress',
        rawInput: { agent: 'task', task: '审计一下模块', effort: 'high' },
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-1');
    expect(up?.toolName).toBe('task');
    expect(up?.content?.autoApproved).toBe(true);
    expect(up?.title).toBe('审计模块');
    await adapter.dispose();
  });

  it('批量并行 task（rawInput.tasks 数组）同样识别', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-2',
        title: 'task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { context: '大重构', tasks: [{ task: '子任务A' }, { task: '子任务B' }] },
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-2');
    expect(up?.toolName).toBe('task');
    expect(up?.content?.autoApproved).toBe(true);
    await adapter.dispose();
  });

  it('task 回执文本尾行 → 卡内进度行', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-3',
        status: 'in_progress',
        rawInput: { agent: 'task', task: '跑测试' },
        content: [{ type: 'content', content: { type: 'text', text: 'Spawned agent `BraveFox`\nRunning 2 agents…' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-3');
    expect(up?.toolName).toBe('task');
    expect(up?.content?.progress?.line).toBe('Running 2 agents…');
    await adapter.dispose();
  });

  it('非 task 工具（bash 形态 rawInput）不误判、无免审批标', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-4',
        title: 'ls src',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'ls src' },
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-4');
    expect(up?.toolName).not.toBe('task');
    expect(up?.content?.autoApproved).toBeUndefined();
    await adapter.dispose();
  });
});

describe('OmpAdapter task 卡标题与摘要', () => {
  it('批量并行：标题带子代理数量与 context', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-10',
        title: 'task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { context: '多会话并发能力完善', tasks: [{ task: 'A' }, { task: 'B' }] },
      },
    });
    expect(upserts(events).find((e) => e.toolCallId === 'tc-10')?.title).toBe('并行子代理 ×2：多会话并发能力完善');
    await adapter.dispose();
  });

  it('单发带实例名且标题无信息时用实例名', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-11',
        title: 'task',
        kind: 'other',
        status: 'in_progress',
        rawInput: { agent: 'scout', name: 'BraveFox', task: '侦察一下' },
      },
    });
    expect(upserts(events).find((e) => e.toolCallId === 'tc-11')?.title).toBe('BraveFox');
    await adapter.dispose();
  });

  it('收卡 <task-result> 摘要提取内文（去 XML 壳）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-12',
        status: 'completed',
        rawInput: { agent: 'task', task: '跑审计' },
        content: [{ type: 'content', content: { type: 'text', text: '<task-result id="job1" status="completed">\n审计结论：无重大问题\n</task-result>' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-12');
    expect(up?.content?.text).toBe('审计结论：无重大问题');
    expect(up?.content?.progress?.line).toBe('审计结论：无重大问题');
    await adapter.dispose();
  });

  it('收卡 <task-result> 未带 status 也补 completed（ACP 无子代理终态信号）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-13',
        rawInput: { agent: 'task', task: '跑审计' },
        content: [{ type: 'content', content: { type: 'text', text: '<task-result id="job1" status="completed">\n审计结论：无重大问题\n</task-result>' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-13');
    expect(up?.status).toBe('completed');
    await adapter.dispose();
  });

  it('无 <task-result> 的进度回执不误补终态', async () => {
    const { adapter, as, events } = makeAdapter();
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-14',
        rawInput: { agent: 'task', task: '跑审计' },
        content: [{ type: 'content', content: { type: 'text', text: 'Spawned agent `BraveFox`\nRunning 2 agents…' } }],
      },
    });
    const up = upserts(events).find((e) => e.toolCallId === 'tc-14');
    expect(up?.status).toBeUndefined(); // status 缺失 → 渲染层保持原 in_progress
    await adapter.dispose();
  });
});

/**
 * 两轴（permissionMode × planMode）回归锚点：plan 从权限枚举拆为独立开关后 ——
 * ① approvalBucket 只按权限档分桶（plan 不再是输入，类型层面已不可传）；
 * ② 引擎回声只动 plan 轴，权限轴恒以适配器记档为准；
 * ③ setPlanMode 走 ACP set_mode（applyMode），不触发审批 respawn。
 */
describe('OmpAdapter 两轴（permissionMode × planMode）', () => {
  it('approvalBucket 只按权限档分桶：auto→write / yolo→yolo / default→ask', () => {
    expect(approvalBucket('auto')).toBe('write');
    expect(approvalBucket('yolo')).toBe('yolo');
    expect(approvalBucket('default')).toBe('ask');
    // plan 已拆出 PermissionMode —— 传 'plan' 直接编译错误，桶函数无从误收。
  });

  it("回声 'plan' → planMode:true；随后 'default' 回声不动权限轴", async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.', permissionMode: 'yolo' }, (e) => events.push(e));
    const as = adapter as unknown as AdapterInternals;
    as.onSessionUpdate({ update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' } });
    as.onSessionUpdate({ update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } });
    const modes = events.filter((e) => e.type === 'modes.update');
    expect(modes[0]).toMatchObject({ current: 'yolo', planMode: true, available: ['default', 'auto', 'yolo'] });
    expect(modes[1]).toMatchObject({ current: 'yolo', planMode: false });
    await adapter.dispose();
  });

  it('setPlanMode 只走 ACP set_mode（applyMode），不触发审批 respawn', async () => {
    const { adapter, as, events } = makeAdapter();
    const calls: string[] = [];
    as.sessionId = 'sess-1'; // 会话已在：setPlanMode 才会下发 set_mode
    as.applyMode = async (modeId) => {
      calls.push(`apply:${modeId}`);
    };
    as.respawnForApproval = async () => {
      calls.push('respawn');
    };
    await adapter.setPlanMode(true);
    await adapter.setPlanMode(false);
    expect(calls).toEqual(['apply:plan', 'apply:default']);
    const modes = events.filter((e) => e.type === 'modes.update');
    expect(modes[0]).toMatchObject({ current: 'default', planMode: true });
    expect(modes[1]).toMatchObject({ current: 'default', planMode: false });
    await adapter.dispose();
  });
});

describe('OmpAdapter system prompt 注入（--append-system-prompt）', () => {
  it('systemPrompt 注入为 spawn flag（追加语义）', async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.', systemPrompt: '【工具提示】hint' }, (e) => events.push(e));
    // 私有 spawn 参数构造（测试私有面，同 AdapterInternals 模式）。
    const withSpawn = adapter as unknown as { buildSpawnArgs(): string[] };
    const args = withSpawn.buildSpawnArgs();
    const idx = args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('【工具提示】hint');
    await adapter.dispose();
  });

  it('无 systemPrompt 不注入 flag', async () => {
    const events: EngineEvent[] = [];
    const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
    // 私有 spawn 参数构造（测试私有面，同 AdapterInternals 模式）。
    const withSpawn = adapter as unknown as { buildSpawnArgs(): string[] };
    const args = withSpawn.buildSpawnArgs();
    expect(args).not.toContain('--append-system-prompt');
    await adapter.dispose();
  });
});
