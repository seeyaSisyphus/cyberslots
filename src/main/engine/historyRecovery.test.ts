/**
 * historyRecovery 单测 —— 崩溃重启/派生历史导入的「进行中」收敛纯函数。
 *
 * 覆盖：中止回合的未终态工具卡 → canceled、正常收尾但未收到终态的卡保留运行态并
 * 标结果未知（不伪造成功/取消）、handover 模式（派生分支无执行所有权）正常收尾也
 * canceled 且不写 bgFallbackSettled、工作流聚合视图同批收口、已终态工具卡的历史分叉
 * 修复、未答审批/提问 → __cancelled__、计划项回 pending、streaming 收尾；以及正文
 * 保留、幂等、源对象不被修改、无改动引用保持。
 * 环境：纯 node，不依赖 Electron / SessionManager / 适配器。
 */

import { describe, expect, it } from 'vitest';

import type { ToolCallContent, UnifiedMessage, WorkflowAgentState, WorkflowRunView } from '@shared/types';
import type { RenderItemOf } from '@shared/turnFold';

import { buildRenderItems } from '@shared/streamItems';
import { recoverInterruptedMessages } from './historyRecovery';

type ToolCallMessage = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type PermissionMessage = Extract<UnifiedMessage, { kind: 'permission' }>;
type AskUserMessage = Extract<UnifiedMessage, { kind: 'ask_user' }>;
type PlanMessage = Extract<UnifiedMessage, { kind: 'plan' }>;
type TextMessage = Extract<UnifiedMessage, { kind: 'text' }>;
type ThinkingMessage = Extract<UnifiedMessage, { kind: 'thinking' }>;

const textMsg = (over: Partial<TextMessage> = {}): TextMessage => ({
  kind: 'text',
  id: 'text-1',
  turnId: 1,
  text: '已生成的正文',
  streaming: true,
  createdAt: 1,
  ...over,
});

const thinkingMsg = (over: Partial<ThinkingMessage> = {}): ThinkingMessage => ({
  kind: 'thinking',
  id: 'think-1',
  turnId: 1,
  text: '推理中',
  streaming: true,
  createdAt: 1,
  ...over,
});

const toolCallMsg = (over: Partial<ToolCallMessage> = {}): ToolCallMessage => ({
  kind: 'tool_call',
  id: 'tool-1',
  turnId: 1,
  toolCallId: 'call-1',
  title: '读取文件',
  toolKind: 'read',
  status: 'completed',
  createdAt: 1,
  ...over,
});

const turnEndMsg = (turnId: number, stopReason: string): UnifiedMessage => ({
  kind: 'turn_end',
  id: `turn-end-${turnId}`,
  turnId,
  stopReason,
  createdAt: 2,
});

const permissionMsg = (over: Partial<PermissionMessage> = {}): PermissionMessage => ({
  kind: 'permission',
  id: 'perm-1',
  turnId: 1,
  requestId: 'req-1',
  title: '允许执行命令？',
  options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
  createdAt: 1,
  ...over,
});

const askUserMsg = (over: Partial<AskUserMessage> = {}): AskUserMessage => ({
  kind: 'ask_user',
  id: 'ask-1',
  turnId: 1,
  requestId: 'req-2',
  question: '选哪个？',
  options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
  createdAt: 1,
  ...over,
});

const planMsg = (over: Partial<PlanMessage> = {}): PlanMessage => ({
  kind: 'plan',
  id: 'plan-1',
  turnId: 1,
  entries: [
    { content: '第一步', status: 'in_progress' },
    { content: '第二步', status: 'completed' },
  ],
  createdAt: 1,
  ...over,
});

const workflowView = (status: WorkflowRunView['status'], agentState: WorkflowAgentState): WorkflowRunView => ({
  name: '批量审计',
  status,
  phases: [{ title: '阶段一', agents: [{ id: 'agent-1', label: 'audit:core', state: agentState }] }],
  agentsTotal: 1,
  agentsDone: 0,
});

/** 深冻结：若实现原地改写源消息/嵌套对象，严格模式下会直接抛错。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/** 递归展开 buildRenderItems 产物，收集全部消息（worked 内层与 tools 组内条目）。 */
function collectRenderMessages(items: Array<RenderItemOf<UnifiedMessage>>): UnifiedMessage[] {
  const out: UnifiedMessage[] = [];
  const walk = (list: Array<RenderItemOf<UnifiedMessage>>): void => {
    for (const it of list) {
      if (it.type === 'worked') walk(it.items);
      else if (it.type === 'tools') for (const entry of it.entries) out.push(entry);
      else out.push(it.msg);
    }
  };
  walk(items);
  return out;
}

describe('recoverInterruptedMessages', () => {
  it.each(['pending', 'in_progress', 'proposed'] as const)('工具卡 %s → canceled，正文与定位保留', (status) => {
    const content: ToolCallContent = { text: '工具已产生的部分输出', command: 'ls -la' };
    const msg = toolCallMsg({ status, content, locations: ['src/main/engine'] });
    const input = [msg];

    const out = recoverInterruptedMessages(input);

    expect(out).not.toBe(input);
    const recovered = out[0]!;
    expect(recovered.kind).toBe('tool_call');
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('canceled');
    expect(recovered.title).toBe('读取文件');
    expect(recovered.content).toBe(content);
    expect(recovered.locations).toBe(msg.locations);
    expect(recovered).not.toBe(msg);
    // 源对象未被改写
    expect(msg.status).toBe(status);
  });

  it('中断工具卡同批收口工作流聚合视图（成员 running → cancelled，计数重算）', () => {
    const workflow = workflowView('in_progress', 'running');
    const msg = toolCallMsg({ status: 'in_progress', toolKind: 'workflow', content: { workflow } });
    const input = deepFreeze([msg]);

    const out = recoverInterruptedMessages(input);

    const recovered = out[0]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('canceled');
    expect(recovered.content?.workflow?.status).toBe('canceled');
    expect(recovered.content?.workflow?.phases[0]!.agents[0]!.state).toBe('cancelled');
    expect(recovered.content?.workflow?.agentsDone).toBe(1);
    // 源消息与嵌套视图均未被原地修改
    expect(msg.status).toBe('in_progress');
    expect(workflow.status).toBe('in_progress');
    expect(workflow.phases[0]!.agents[0]!.state).toBe('running');
    expect(workflow.agentsDone).toBe(0);
  });

  it('已终态工具卡的历史分叉：healWorkflowCardMessage 有返回时采用', () => {
    const msg = toolCallMsg({
      status: 'completed',
      toolKind: 'workflow',
      content: { workflow: workflowView('in_progress', 'running') },
    });
    const input = deepFreeze([msg]);

    const out = recoverInterruptedMessages(input);

    expect(out).not.toBe(input);
    const recovered = out[0]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('completed');
    expect(recovered.content?.workflow?.status).toBe('completed');
    expect(recovered.content?.workflow?.phases[0]!.agents[0]!.state).toBe('done');
    expect(recovered.content?.workflow?.agentsDone).toBe(1);
    expect(msg.content?.workflow?.status).toBe('in_progress');
  });

  it('已干净的终态工具卡不被改写', () => {
    const clean = toolCallMsg({
      status: 'completed',
      content: { workflow: workflowView('completed', 'done') },
    });
    const input = [clean];
    expect(recoverInterruptedMessages(input)).toBe(input);
  });

  it('未答 permission / ask_user → answeredOptionId __cancelled__，已答保持原样', () => {
    const pendingPermission = permissionMsg();
    const answeredPermission = permissionMsg({ id: 'perm-2', answeredOptionId: 'allow', answeredNote: '放行' });
    const pendingAsk = askUserMsg();
    const answeredAsk = askUserMsg({ id: 'ask-2', answeredOptionId: 'a', answeredOptionIds: ['a'] });
    const input = [pendingPermission, answeredPermission, pendingAsk, answeredAsk];

    const out = recoverInterruptedMessages(input);

    expect(out).not.toBe(input);
    expect(out[0]).toMatchObject({ kind: 'permission', answeredOptionId: '__cancelled__', title: '允许执行命令？' });
    expect(out[1]).toBe(answeredPermission);
    expect(out[2]).toMatchObject({ kind: 'ask_user', answeredOptionId: '__cancelled__', question: '选哪个？' });
    expect(out[3]).toBe(answeredAsk);
    expect(pendingPermission.answeredOptionId).toBeUndefined();
    expect(pendingAsk.answeredOptionId).toBeUndefined();
  });

  it('restart / handover 都不保留后台或会话级未答交互（无可回传通道，绝不挂死卡）', () => {
    for (const mode of ['restart', 'handover'] as const) {
      const bg = askUserMsg({ id: 'ask-bg', requestId: 'req-bg', background: true, persistence: 'session' });
      const sessionPerm = permissionMsg({
        id: 'perm-session',
        requestId: 'req-session',
        blocking: false,
        persistence: 'session',
      });
      const out = recoverInterruptedMessages([bg, sessionPerm], { mode });

      expect(out[0]).toMatchObject({ kind: 'ask_user', answeredOptionId: '__cancelled__' });
      expect(out[1]).toMatchObject({ kind: 'permission', answeredOptionId: '__cancelled__' });
    }
  });

  it('计划项 in_progress → pending，其它项与源数组保持原引用', () => {
    const msg = planMsg();
    const completedEntry = msg.entries[1]!;
    const input = [msg];

    const out = recoverInterruptedMessages(input);

    const recovered = out[0]!;
    if (recovered.kind !== 'plan') throw new Error('unreachable');
    expect(recovered.entries[0]).toMatchObject({ content: '第一步', status: 'pending' });
    expect(recovered.entries[1]).toBe(completedEntry);
    expect(recovered).not.toBe(msg);
    // 源计划未被原地改写
    expect(msg.entries[0]!.status).toBe('in_progress');
  });

  it('text / thinking 的 streaming 收尾为 false，正文保留', () => {
    const text = textMsg();
    const thinking = thinkingMsg();
    const input = [text, thinking];

    const out = recoverInterruptedMessages(input);

    expect(out[0]).toMatchObject({ kind: 'text', streaming: false, text: '已生成的正文' });
    expect(out[1]).toMatchObject({ kind: 'thinking', streaming: false, text: '推理中' });
    expect(text.streaming).toBe(true);
    expect(thinking.streaming).toBe(true);
  });

  it('无改动时原数组原引用返回（含空数组与已收敛消息）', () => {
    const input: UnifiedMessage[] = [
      textMsg({ streaming: false }),
      thinkingMsg({ streaming: false }),
      toolCallMsg({ status: 'canceled' }),
      permissionMsg({ answeredOptionId: '__cancelled__' }),
      planMsg({ entries: [{ content: '第一步', status: 'pending' }] }),
    ];
    expect(recoverInterruptedMessages(input)).toBe(input);
    const empty: UnifiedMessage[] = [];
    expect(recoverInterruptedMessages(empty)).toBe(empty);
  });

  it('幂等：混合历史收敛两遍，第二遍返回第一遍的引用', () => {
    const input: UnifiedMessage[] = [
      textMsg(),
      thinkingMsg(),
      toolCallMsg({ status: 'in_progress', toolKind: 'workflow', content: { workflow: workflowView('in_progress', 'running') } }),
      toolCallMsg({ id: 'tool-2', status: 'pending' }),
      permissionMsg(),
      askUserMsg(),
      planMsg(),
    ];
    const once = recoverInterruptedMessages(input);
    expect(once).not.toBe(input);
    expect(recoverInterruptedMessages(once)).toBe(once);
  });

  it('有改动时只复制命中的消息，未命中的消息保持原引用', () => {
    const untouched = toolCallMsg({ id: 'tool-clean', status: 'canceled' });
    const changed = textMsg();
    const input = [untouched, changed];

    const out = recoverInterruptedMessages(input);

    expect(out).not.toBe(input);
    expect(out[0]).toBe(untouched);
    expect(out[1]).not.toBe(changed);
  });
});

describe('recoverInterruptedMessages · 真实共享渲染管线验收', () => {
  it('★ 恢复后的历史经 buildRenderItems 不再有 streaming / active 工具组', () => {
    const input: UnifiedMessage[] = [
      { kind: 'user', id: 'user-1', turnId: 1, text: '继续处理', createdAt: 1 },
      thinkingMsg(),
      textMsg(),
      toolCallMsg({ status: 'in_progress', content: { text: '半截输出' } }),
    ];
    const recovered = recoverInterruptedMessages(input);
    const items = buildRenderItems(recovered, { turnActive: false, taskRunSettled: true });

    // 递归收集渲染项里的消息（worked 内层同样展开）。
    const messages: UnifiedMessage[] = [];
    const groupEntries: Array<Extract<UnifiedMessage, { kind: 'thinking' | 'tool_call' }>> = [];
    const walk = (list: typeof items): void => {
      for (const it of list) {
        if (it.type === 'worked') walk(it.items);
        else if (it.type === 'tools') {
          for (const entry of it.entries) {
            messages.push(entry);
            groupEntries.push(entry);
          }
        } else {
          messages.push(it.msg);
        }
      }
    };
    walk(items);

    // 工具组确实存在（否则「组内无 active」是空断言）。
    expect(items.some((it) => it.type === 'tools')).toBe(true);
    // 全流无 streaming:true（text / thinking）。
    expect(messages.some((m) => (m.kind === 'text' || m.kind === 'thinking') && m.streaming)).toBe(false);
    // 工具组内无 active：无 pending/in_progress 工具，也没有仍在流的思考行。
    expect(
      groupEntries.some((e) => e.kind === 'tool_call' && (e.status === 'pending' || e.status === 'in_progress')),
    ).toBe(false);
    expect(groupEntries.some((e) => e.kind === 'thinking' && e.streaming)).toBe(false);
    // 正文 / Thinking 文本 / 工具内容都还在。
    expect(messages.some((m) => m.kind === 'text' && m.text === '已生成的正文')).toBe(true);
    expect(messages.some((m) => m.kind === 'thinking' && m.text === '推理中')).toBe(true);
    expect(messages.some((m) => m.kind === 'tool_call' && m.status === 'canceled' && m.content?.text === '半截输出')).toBe(true);
  });
});

describe('recoverInterruptedMessages · 未终态工具卡只在回合中止时才标取消', () => {
  it('★ 后台任务成功但未收到终态的卡：正常收尾后保留运行态并标记结果未知，绝不伪造 canceled', () => {
    const content: ToolCallContent = { text: '后台任务已产出结果，但终态帧未落库', background: true };
    const card = toolCallMsg({ status: 'in_progress', toolKind: 'task', content });
    const input: UnifiedMessage[] = [
      { kind: 'user', id: 'user-1', turnId: 1, text: '跑后台任务', createdAt: 1 },
      card,
      turnEndMsg(1, 'end_turn'),
    ];

    const out = recoverInterruptedMessages(input);

    const recovered = out[1]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('in_progress');
    expect(recovered.status).not.toBe('completed');
    expect(recovered.status).not.toBe('canceled');
    expect(recovered.content?.text).toBe(content.text);
    expect(recovered.content?.background).toBe(true);
    expect(recovered.content?.bgFallbackSettled).toBe(true);
    // 源消息不被原地改写
    expect(card.content).toBe(content);
    expect(card.status).toBe('in_progress');
  });

  it('正常收尾的 Monitor：重启后保留原始状态并标未知，不伪造监控结局', () => {
    const card = toolCallMsg({
      status: 'in_progress',
      toolName: 'Monitor',
      content: { monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000 } },
    });
    const out = recoverInterruptedMessages([card, turnEndMsg(1, 'end_turn')]);
    const recovered = out[0]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('in_progress');
    expect(recovered.content?.bgFallbackSettled).toBe(true);
  });

  it.each(['aborted', 'cancelled', 'canceled', 'interrupted'] as const)(
    '回合 stopReason=%s（真正中止）→ 未终态卡收敛为 canceled',
    (stopReason) => {
      const card = toolCallMsg({ status: 'in_progress' });
      const out = recoverInterruptedMessages([card, turnEndMsg(1, stopReason)]);
      const recovered = out[0]!;
      if (recovered.kind !== 'tool_call') throw new Error('unreachable');
      expect(recovered.status).toBe('canceled');
      expect(recovered.content?.bgFallbackSettled).toBeUndefined();
    },
  );

  it('回合无 turn_end（进程在回合中途退出）→ 仍按中断收敛为 canceled', () => {
    const card = toolCallMsg({ status: 'pending' });
    const out = recoverInterruptedMessages([card]);
    const recovered = out[0]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('canceled');
  });

  it('幂等：正常收尾的未知卡第二遍原引用返回', () => {
    const input = [toolCallMsg({ status: 'in_progress' }), turnEndMsg(1, 'background')];
    const once = recoverInterruptedMessages(input);
    expect(once).not.toBe(input);
    expect(recoverInterruptedMessages(once)).toBe(once);
  });
});

describe('recoverInterruptedMessages · handover 模式（派生分支无执行所有权）', () => {
  it('★ 正常 end_turn 后的跨回合后台卡：handover 也 canceled，不写 bgFallbackSettled', () => {
    const content: ToolCallContent = { text: '后台任务已产出结果，但终态帧未落库', background: true };
    const card = toolCallMsg({ status: 'in_progress', toolKind: 'task', content });
    const input: UnifiedMessage[] = [
      { kind: 'user', id: 'user-1', turnId: 1, text: '跑后台任务', createdAt: 1 },
      card,
      turnEndMsg(1, 'end_turn'),
    ];

    const out = recoverInterruptedMessages(input, { mode: 'handover' });

    const recovered = out[1]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('canceled');
    expect(recovered.content?.text).toBe(content.text);
    expect(recovered.content?.background).toBe(true);
    // handover 没有 adapter：不能沿用 restart 的「结果未知」标记，否则分支永久转圈。
    expect(recovered.content?.bgFallbackSettled).toBeUndefined();
    // 源对象不被改写（restart 缺省仍保留原语义，见上一组用例）。
    expect(card.status).toBe('in_progress');
    expect(card.content?.bgFallbackSettled).toBeUndefined();

    const rendered = collectRenderMessages(buildRenderItems(out, { turnActive: false, taskRunSettled: true }));
    expect(
      rendered.some((m) => m.kind === 'tool_call' && (m.status === 'pending' || m.status === 'in_progress')),
    ).toBe(false);
  });

  it('★ 正常 end_turn 后的 workflow 卡：handover 收口 view/成员，渲染无 active', () => {
    const workflow = workflowView('in_progress', 'running');
    const card = toolCallMsg({ status: 'in_progress', toolKind: 'workflow', content: { workflow } });
    const input: UnifiedMessage[] = [
      { kind: 'user', id: 'user-1', turnId: 1, text: '跑工作流', createdAt: 1 },
      card,
      turnEndMsg(1, 'end_turn'),
    ];

    const out = recoverInterruptedMessages(input, { mode: 'handover' });

    const recovered = out[1]!;
    if (recovered.kind !== 'tool_call') throw new Error('unreachable');
    expect(recovered.status).toBe('canceled');
    expect(recovered.content?.workflow?.status).toBe('canceled');
    expect(recovered.content?.workflow?.phases[0]!.agents[0]!.state).toBe('cancelled');
    expect(recovered.content?.workflow?.agentsDone).toBe(1);
    // 源消息与嵌套视图均未被原地修改。
    expect(card.status).toBe('in_progress');
    expect(workflow.status).toBe('in_progress');
    expect(workflow.phases[0]!.agents[0]!.state).toBe('running');

    const rendered = collectRenderMessages(buildRenderItems(out, { turnActive: false, taskRunSettled: true }));
    expect(
      rendered.some((m) => m.kind === 'tool_call' && (m.status === 'pending' || m.status === 'in_progress')),
    ).toBe(false);
    const renderedCard = rendered.find((m) => m.kind === 'tool_call');
    if (renderedCard?.kind !== 'tool_call') throw new Error('unreachable');
    expect(renderedCard.content?.workflow?.status).toBe('canceled');
    expect(renderedCard.content?.workflow?.phases[0]!.agents[0]!.state).toBe('cancelled');
  });
});

describe('recoverInterruptedMessages · XAgent 跨引擎子代理卡重启收敛', () => {
  it('★ XAgent 卡（toolCallId=xagent:*）：即使所在回合已正常 end_turn，restart 重启也直接收敛为 canceled 并清掉 background/ids', () => {
    const runningCard = toolCallMsg({
      id: 'xa-msg-1',
      toolCallId: 'xagent:xa_1',
      toolKind: 'task',
      toolName: 'xagent',
      status: 'in_progress',
      content: {
        background: true,
        subagent: { agentType: 'Kimi Code', ids: ['xagent:xa_1'] },
      },
    });
    const doneCard = toolCallMsg({
      id: 'xa-msg-2',
      toolCallId: 'xagent:xa_done',
      toolKind: 'task',
      toolName: 'xagent',
      status: 'completed',
      content: {
        background: false,
        text: 'finished before crash',
        subagent: { agentType: 'Kimi Code', ids: [] },
      },
    });
    const input: UnifiedMessage[] = [
      { kind: 'user', id: 'user-1', turnId: 1, text: '派两个子代理', createdAt: 1 },
      runningCard,
      doneCard,
      turnEndMsg(1, 'end_turn'),
    ];

    const out = recoverInterruptedMessages(input);

    const recRunning = out[1]!;
    if (recRunning.kind !== 'tool_call') throw new Error('unreachable');
    expect(recRunning.status).toBe('canceled');
    expect(recRunning.content?.background).toBe(false);
    expect(recRunning.content?.subagent?.ids).toEqual([]);
    expect(recRunning.content?.bgFallbackSettled).toBeUndefined();

    const rendered = collectRenderMessages(buildRenderItems(out, { turnActive: false, taskRunSettled: true }));
    expect(
      rendered.some((m) => m.kind === 'tool_call' && (m.status === 'pending' || m.status === 'in_progress')),
    ).toBe(false);

    const recDone = out[2]!;
    if (recDone.kind !== 'tool_call') throw new Error('unreachable');
    expect(recDone.status).toBe('completed');
    expect(recDone.content?.text).toBe('finished before crash');
  });
});
