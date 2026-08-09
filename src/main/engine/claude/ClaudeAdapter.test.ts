/**
 * ClaudeAdapter 子代理（Task 工具）聚卡单测：claude stream-json 把子代理活动以
 * 带 parent_tool_use_id 的 assistant/user/stream_event 转发出来（--forward-subagent-text）。
 * 回归锚点 —— ① Task 卡标题取 description；② 子代理文本/思考 delta 聚进卡进度行，
 * 不混进主正文流；③ 子代理工具调用标题 ↳ 前缀并投卡进度行；④ tool_result 收卡带摘要。
 * 不经真实子进程：直调私有 handleLine 驱动事件流。
 */
import { describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ClaudeAdapter, effectiveClaudeMode } from './ClaudeAdapter';

type Json = Record<string, unknown>;

/** 私有面访问（仅测试）：行解析入口。 */
type AdapterInternals = {
  handleLine(line: string): void;
};

function makeAdapter(): { adapter: ClaudeAdapter; as: AdapterInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  return { adapter, as: adapter as unknown as AdapterInternals, events };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');
const line = (ev: Json) => JSON.stringify(ev);

/** 驱动一轮完整的 Task 子代理生命周期。 */
function driveSubagentLifecycle(as: AdapterInternals): void {
  // 主线程：Task tool_use 开卡
  as.handleLine(line({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '审一审', subagent_type: 'coder' } }] },
  }));
  // 子代理转发：文本 delta（流式）
  as.handleLine(line({
    type: 'stream_event',
    parent_tool_use_id: 'task-1',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '正在审计模块' } },
  }));
  // 子代理转发：完整 text 块
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { role: 'assistant', content: [{ type: 'text', text: '正在审计模块' }] },
  }));
  // 子代理转发：内部工具调用
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { content: [{ type: 'tool_use', id: 'inner-1', name: 'Bash', input: { command: 'ls src' } }] },
  }));
  // 收卡：Task 的 tool_result
  as.handleLine(line({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: '审计结论：无重大问题' }] },
  }));
}

describe('ClaudeAdapter 子代理（Task）聚卡', () => {
  it('Task 卡标题取 description，不是字面量 "Task"', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    expect(upserts(events).some((e) => e.toolCallId === 'task-1' && e.title === '审计代码')).toBe(true);
    await adapter.dispose();
  });

  it('子代理文本 delta 聚进卡进度行，不进主正文流', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    const prog = upserts(events).find((e) => e.toolCallId === 'task-1' && e.content?.progress?.line);
    expect(prog?.content?.progress?.line).toContain('正在审计模块');
    await adapter.dispose();
  });

  it('子代理内部工具调用标题 ↳ 前缀，并投卡进度行', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    expect(upserts(events).some((e) => e.toolCallId === 'inner-1' && String(e.title).startsWith('↳'))).toBe(true);
    expect(upserts(events).some((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('↳'))).toBe(true);
    await adapter.dispose();
  });

  it('tool_result 收卡：completed + 结果摘要', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    const close = upserts(events).find((e) => e.toolCallId === 'task-1' && e.status === 'completed');
    expect(close?.content?.text).toContain('审计结论：无重大问题');
    await adapter.dispose();
  });
});


describe('effectiveClaudeMode（权限档 × plan 开关）', () => {
  it('plan 开启：一律下发 plan（权限档仅记账）', () => {
    expect(effectiveClaudeMode('default', true)).toBe('plan');
    expect(effectiveClaudeMode('auto', true)).toBe('plan');
    expect(effectiveClaudeMode('yolo', true)).toBe('plan');
  });

  it('plan 关闭：恢复权限档映射', () => {
    expect(effectiveClaudeMode('default', false)).toBe('default');
    expect(effectiveClaudeMode('auto', false)).toBe('acceptEdits');
    expect(effectiveClaudeMode('yolo', false)).toBe('bypassPermissions');
  });
});


// ---------------------------------------------------------------- AskUserQuestion

/**
 * AskUserQuestion 提问流单测：can_use_tool 控制请求 → 逐问出提问卡 →
 * 收齐后 allow + updatedInput.answers 注入。挂假 child 捕获 stdin 写出的
 * control_response（不经真实子进程）。
 */
function makeAdapterWithStdin(): { adapter: ClaudeAdapter; as: AdapterInternals; events: EngineEvent[]; written: Json[] } {
  const events: EngineEvent[] = [];
  const written: Json[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  (adapter as unknown as { child: unknown }).child = {
    stdin: { write: (s: string) => { written.push(JSON.parse(s) as Json); return true; } },
  };
  return { adapter, as: adapter as unknown as AdapterInternals, events, written };
}

const ASK_INPUT = {
  questions: [
    {
      question: '是否需要命令面板？', header: '范围', multiSelect: false,
      options: [
        { label: '暂不做', description: '保持现状' },
        { label: '做', description: '加 Ctrl+K' },
      ],
    },
    {
      question: '取消回合用哪个键？', header: '快捷键', multiSelect: false,
      options: [
        { label: 'Esc', description: '中断生成' },
        { label: '不需要快捷键', description: '只点按钮' },
      ],
    },
  ],
};

function driveAskUser(as: AdapterInternals, input: unknown = ASK_INPUT): void {
  as.handleLine(line({
    type: 'control_request',
    request_id: 'cli-req-1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input },
  }));
}

const permRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

const lastControlResponse = (written: Json[]) => {
  const list = written.filter((w) => w.type === 'control_response');
  return list[list.length - 1] as Json | undefined;
};

describe('ClaudeAdapter AskUserQuestion 提问流', () => {
  it('逐问出卡：第一问带 (1/2) 前缀，选项 = label + 跳过，header/说明进 body', async () => {
    const { adapter, as, events } = makeAdapterWithStdin();
    driveAskUser(as);
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    const card = reqs[0]!;
    expect(card.isQuestion).toBe(true);
    expect(card.title).toBe('(1/2) 是否需要命令面板？');
    expect(card.options.map((o) => o.optionId)).toEqual(['暂不做', '做', 'skip']);
    expect(card.body).toContain('范围');
    expect(card.body).toContain('• 暂不做 — 保持现状');
    await adapter.dispose();
  });

  it('选项作答推进下一问；note 原文作答收齐后 allow + answers 注入', async () => {
    const { adapter, as, events, written } = makeAdapterWithStdin();
    driveAskUser(as);
    const first = permRequests(events)[0]!;
    adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.title).toBe('(2/2) 取消回合用哪个键？');
    adapter.answerPermission(second.requestId, undefined, '这是什么');
    const resp = lastControlResponse(written);
    const inner = (resp?.response as Json)?.response as Json;
    expect(resp?.type).toBe('control_response');
    expect((resp?.response as Json)?.request_id).toBe('cli-req-1');
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({
      '是否需要命令面板？': '暂不做',
      '取消回合用哪个键？': '这是什么',
    });
    await adapter.dispose();
  });

  it('跳过 = 整单拒绝：回 deny，未出卡的子问题一并清账', async () => {
    const { adapter, as, events, written } = makeAdapterWithStdin();
    driveAskUser(as);
    const first = permRequests(events)[0]!;
    adapter.answerPermission(first.requestId, 'skip');
    expect(permRequests(events)).toHaveLength(1);
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('deny');
    await adapter.dispose();
  });

  it('结构不符（无可解析子问题）退回普通权限卡兜底', async () => {
    const { adapter, as, events } = makeAdapterWithStdin();
    driveAskUser(as, { questions: [] });
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.isQuestion).toBe(false);
    await adapter.dispose();
  });

  it('多选题：卡片带 multiSelect 标记，数组作答 join 注入', async () => {
    const { adapter, as, events, written } = makeAdapterWithStdin();
    driveAskUser(as, {
      questions: [
        {
          question: '要哪些范围？', header: '范围', multiSelect: true,
          options: [
            { label: '前端', description: 'UI' },
            { label: '后端', description: 'API' },
            { label: '文档', description: 'docs' },
          ],
        },
      ],
    });
    const card = permRequests(events)[0]!;
    expect(card.multiSelect).toBe(true);
    expect(card.title).toBe('要哪些范围？');
    adapter.answerPermission(card.requestId, ['前端', '文档']);
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({ '要哪些范围？': '前端, 文档' });
    await adapter.dispose();
  });

  it('回上一题：Q2 回切 → Q2 收卡、Q1 同 requestId 重出，改答后 answers 是新值', async () => {
    const { adapter, as, events, written } = makeAdapterWithStdin();
    driveAskUser(as);
    const first = permRequests(events)[0]!;
    expect(first.canBack).toBe(false);
    adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.canBack).toBe(true);
    adapter.answerPermission(second.requestId, '__back__');
    // Q2 收卡（resolved 不带 optionId），Q1 用同一 requestId 重出。
    const resolvedQ2 = events
      .filter((e): e is Extract<EngineEvent, { type: 'permission.resolved' }> => e.type === 'permission.resolved')
      .filter((e) => e.requestId === second.requestId);
    expect(resolvedQ2).toHaveLength(1);
    expect(resolvedQ2[0]!.optionId).toBeUndefined();
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(3);
    const q1Again = reqs[2]!;
    expect(q1Again.requestId).toBe(first.requestId);
    expect(q1Again.title).toBe('(1/2) 是否需要命令面板？');
    expect(q1Again.canBack).toBe(false);
    // 改答 Q1 → 推进 Q2（同一 requestId 再出）→ 作答收齐，answers 是改后的值。
    adapter.answerPermission(q1Again.requestId, '做');
    const q2Again = permRequests(events)[3]!;
    expect(q2Again.requestId).toBe(second.requestId);
    adapter.answerPermission(q2Again.requestId, 'Esc');
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({
      '是否需要命令面板？': '做',
      '取消回合用哪个键？': 'Esc',
    });
    await adapter.dispose();
  });

  it('yolo 也出卡：提问不是权限门（bypassPermissions 空答事故回归）', async () => {
    const events: EngineEvent[] = [];
    const written: Json[] = [];
    const adapter = new ClaudeAdapter({ cwd: '.', permissionMode: 'yolo' }, (e) => events.push(e));
    (adapter as unknown as { child: unknown }).child = {
      stdin: { write: (s: string) => { written.push(JSON.parse(s) as Json); return true; } },
    };
    (adapter as unknown as AdapterInternals).handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-9',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: ASK_INPUT },
    }));
    const card = permRequests(events)[0]!;
    expect(card.isQuestion).toBe(true);
    adapter.answerPermission(card.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    adapter.answerPermission(second.requestId, 'Esc');
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toEqual({
      '是否需要命令面板？': '暂不做',
      '取消回合用哪个键？': 'Esc',
    });
    await adapter.dispose();
  });

  it('无人值守：不出卡，空答放行（防赛马死锁）', async () => {
    const events: EngineEvent[] = [];
    const written: Json[] = [];
    const adapter = new ClaudeAdapter({ cwd: '.', unattended: true }, (e) => events.push(e));
    (adapter as unknown as { child: unknown }).child = {
      stdin: { write: (s: string) => { written.push(JSON.parse(s) as Json); return true; } },
    };
    (adapter as unknown as AdapterInternals).handleLine(line({
      type: 'control_request',
      request_id: 'cli-req-10',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: ASK_INPUT },
    }));
    expect(permRequests(events)).toHaveLength(0);
    const inner = (lastControlResponse(written)?.response as Json)?.response as Json;
    expect(inner?.behavior).toBe('allow');
    expect((inner?.updatedInput as Json)?.answers).toBeUndefined();
    await adapter.dispose();
  });
});
