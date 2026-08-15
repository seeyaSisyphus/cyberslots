/**
 * ClaudeAdapter 子代理（Task 工具）聚卡单测：claude stream-json 把子代理活动以
 * 带 parent_tool_use_id 的 assistant/user/stream_event 转发出来（--forward-subagent-text）。
 * 回归锚点 —— ① Task/Agent 卡标题取 description；② 子代理文本/思考 delta 聚进卡进度行，
 * 不混进主正文流；③ 子代理工具调用不进主时间线，只投父卡进度行（↳ 前缀）；
 * ④ 同步 Task 的 tool_result 收卡带摘要（异步 Agent 生命周期见下方专节）。
 * 不经真实子进程：直调私有 handleLine 驱动事件流。
 */
import { describe, expect, it, vi } from 'vitest';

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
/** 等子代理收卡的去抖窗口（SUBAGENT_CLOSE_DELAY_MS=500）兑现。 */
const flushClose = () => new Promise((r) => setTimeout(r, 560));

/** 驱动一轮完整的 Task 子代理生命周期（真实协议：--forward-subagent-text 以
 *  完整 assistant 消息转发子代理正文/思考，非 stream_event delta）。 */
function driveSubagentLifecycle(as: AdapterInternals): void {
  // 主线程：Task tool_use 开卡
  as.handleLine(line({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '审一审', subagent_type: 'coder' } }] },
  }));
  // 子代理转发：完整 text 块
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { role: 'assistant', content: [{ type: 'text', text: '正在审计模块' }] },
  }));
  // 子代理转发：thinking 块
  as.handleLine(line({
    type: 'assistant',
    parent_tool_use_id: 'task-1',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: '需要先看目录结构' }] },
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

  it('子代理完整 text 块驱动进度行，不进主正文流', async () => {
    const { adapter, as, events } = makeAdapter();
    // 仅 text 作为首个进度源（lastEmit=0 立发），聚焦断言完整消息路径。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码' } }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'text', text: '正在审计模块' }] } }));
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    const prog = upserts(events).find((e) => e.toolCallId === 'task-1' && e.content?.progress?.line);
    expect(prog?.content?.progress?.line).toContain('正在审计模块');
    await adapter.dispose();
  });

  it('子代理 thinking 块驱动进度行（完整消息路径）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码' } }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '需要先看目录结构' }] } }));
    const prog = upserts(events).find((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('需要先看目录结构'));
    expect(prog).toBeTruthy();
    await adapter.dispose();
  });

  it('进度行累积进 tail（工具行立发时带全量尾部）', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    // 内部工具（force=true）立发，其 progress.tail 应含 text 与 thinking 两条稳定行。
    const toolProg = upserts(events).find((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('↳'));
    expect(toolProg?.content?.progress?.tail).toEqual(expect.arrayContaining(['正在审计模块', '需要先看目录结构']));
    await adapter.dispose();
  });

  it('子代理内部工具调用不进主时间线，只投父卡进度行（↳ 前缀）', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    // 内部工具不再出主时间线卡（劈开正文/时序错乱事故回归锚点）—— 只有父卡进度行。
    expect(upserts(events).some((e) => e.toolCallId === 'inner-1')).toBe(false);
    expect(upserts(events).some((e) => e.toolCallId === 'task-1' && String(e.content?.progress?.line ?? '').includes('↳'))).toBe(true);
    await adapter.dispose();
  });

  it('tool_result 收卡：completed + 结果摘要', async () => {
    const { adapter, as, events } = makeAdapter();
    driveSubagentLifecycle(as);
    await flushClose();
    const close = upserts(events).find((e) => e.toolCallId === 'task-1' && e.status === 'completed');
    expect(close?.content?.text).toContain('审计结论：无重大问题');
    await adapter.dispose();
  });

  it('tool_result 无文本时回退子代理正文缓冲作摘要', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-2', name: 'Task', input: { description: '排查' } }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'task-2', message: { role: 'assistant', content: [{ type: 'text', text: '结论：缓冲溢出' }] } }));
    // tool_result 不提供摘要文本 → 应回退 textBuf。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-2', content: [] }] } }));
    await flushClose();
    const close = upserts(events).find((e) => e.toolCallId === 'task-2' && e.status === 'completed');
    expect(close?.content?.text).toContain('结论：缓冲溢出');
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 异步后台 Agent 生命周期

/**
 * 异步后台 Agent（2.1.220 实测 scripts/probe-claude-subagents.mjs）单测。协议事实：
 * 模型发出的子代理工具名是 Agent（init 工具表 canonical 名 Task，两者都认）；
 * tool_use 后 CLI 立即回一条「Async agent launched successfully」派发回执
 * tool_result（非完成）；主回合 result 照常到达（CLI 不扣留）——但仍有后台
 * Agent 在跑时适配器挂起回合收尾（不判终、保持 running、用量累积），等全部
 * system/task_notification 收卡 + 注入回合播报的末次 result 才真正 turn.ended。
 * 回归锚点 —— ① Agent 名识别 + 标题取 description；② 派发回执不收卡（多
 * subagent「一发出就 Done」事故锚点）；③ result 到达时 Agent 在跑 → 挂起不判终
 * （「没执行完就出统计行/会话置闲」事故锚点）；④ task_notification 收卡；
 * ⑤ 挂起期多个 result 的 usage 合并成一行总账；⑥ 注入回合未跟随的静默兜底。
 * 直调 handleLine 驱动；手动 arm 回合进行态（不经 prompt() 的真实 spawn）。
 */
type TurnInternals = AdapterInternals & {
  promptActive: boolean;
  turnDone: (() => void) | undefined;
  turnId: number;
  injectedTurnActive: boolean;
};

function armTurn(as: TurnInternals): void {
  as.promptActive = true;
  if (as.turnId < 1) as.turnId = 1; // 注入回合检测要求已有过真实回合（turnId>0）
  as.turnDone = () => {
    as.turnDone = undefined;
    as.promptActive = false;
  };
}

const turnEnded = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');

describe('ClaudeAdapter 异步后台 Agent 生命周期', () => {
  it('Agent 工具名识别：开卡标题取 description，toolKind=task', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索项目结构', prompt: '看看', subagent_type: 'Explore' } }] },
    }));
    const open = upserts(events).find((e) => e.toolCallId === 'agent-1');
    expect(open?.title).toBe('探索项目结构');
    expect(open?.toolKind).toBe('task');
    expect(open?.status).toBe('in_progress');
    await adapter.dispose();
  });

  it('全生命周期：派发回执不收卡 → result 挂起不判终 → 通知收卡 → 末次 result 才收尾（usage 总账）', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    // 立即派发回执（引擎内部元数据）—— 不收卡，只投「后台运行中」进度行。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully. Task ID: t-1 …' }] } }));
    expect(upserts(events).some((e) => e.toolCallId === 'agent-1' && e.status === 'completed')).toBe(false);
    expect(upserts(events).some((e) => e.toolCallId === 'agent-1' && String(e.content?.progress?.line ?? '').includes('后台运行'))).toBe(true);
    // 主回合 result 到达但 Agent 仍在跑 —— 回合挂起：不发 turn.ended、不置 idle
    //（subagent 没执行完不算一轮结束：统计行/侧栏「执行中」都等真正终点）。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 100, output_tokens: 50 }, duration_ms: 1000 }));
    expect(turnEnded(events)).toHaveLength(0);
    expect(t.promptActive).toBe(true);
    expect(upserts(events).some((e) => e.toolCallId === 'agent-1' && e.status === 'completed')).toBe(false);
    // agent 完成：task_notification 带 summary —— 收卡，但回合仍挂起（等注入播报）。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '探索报告全文' }));
    const close = upserts(events).find((e) => e.toolCallId === 'agent-1' && e.status === 'completed');
    expect(close?.content?.text).toContain('探索报告全文');
    expect(turnEnded(events)).toHaveLength(0);
    // 注入回合播报：init 在挂起回合内到达（promptActive）→ 不另起回合。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(0);
    // 末次 result 才真正收尾，统计行是全程总账（主派发 100/50 + 注入播报 10/5）。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, duration_ms: 500 }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.stopReason).toBe('end_turn');
    expect(t.promptActive).toBe(false);
    expect(ended[0]!.usage?.inputTokens).toBe(110);
    expect(ended[0]!.usage?.outputTokens).toBe(55);
    expect(ended[0]!.durationMs).toBe(1500);
    await adapter.dispose();
  });

  it('兜底：最后一个 Agent 收卡后注入回合未跟随（静默满窗）→ 强制收尾', async () => {
    vi.useFakeTimers();
    try {
      const events: EngineEvent[] = [];
      const adapter = new ClaudeAdapter({ cwd: '.', turnTimeoutMin: 0 }, (e) => events.push(e));
      const as = adapter as unknown as AdapterInternals;
      const t = adapter as unknown as TurnInternals;
      armTurn(t);
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-9', name: 'Agent', input: { description: '探索' } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-9', tool_use_id: 'agent-9' }));
      as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-9', content: 'Async agent launched successfully.' }] } }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 100, output_tokens: 50 } }));
      expect(turnEnded(events)).toHaveLength(0);
      expect(t.promptActive).toBe(true);
      // 最后一个 Agent 收卡 → arm 兜底；注入回合始终不来（静默 15s）→ 强制收尾。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-9', tool_use_id: 'agent-9', status: 'completed', summary: '报告' }));
      expect(turnEnded(events)).toHaveLength(0);
      vi.advanceTimersByTime(16_000);
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.stopReason).toBe('end_turn');
      expect(ended[0]!.usage?.inputTokens).toBe(100);
      expect(t.promptActive).toBe(false);
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('多个 Agent 陆续完成：每个注入回合 result 都继续挂起，全部收卡后才收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    for (const [i, id] of ['agent-a', 'agent-b'].entries()) {
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { description: `任务${i}` } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: `t-${i}`, tool_use_id: id }));
    }
    // 主 result：两个 Agent 在跑 → 挂起。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    // agent-a 完成 → 注入回合 result：agent-b 仍在跑 → 继续挂起。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-0', tool_use_id: 'agent-a', status: 'completed', summary: 'A 报告' }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    expect(t.promptActive).toBe(true);
    // agent-b 完成 → 注入回合 result：全部收卡 → 真正收尾。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-b', status: 'completed', summary: 'B 报告' }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.usage?.inputTokens).toBe(30);
    expect(t.promptActive).toBe(false);
    await adapter.dispose();
  });

  it('无 task_started 时凭回执文本前缀识别异步派发；failed 终态收卡', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-2', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-2', content: 'Async agent launched successfully. Task ID: x' }] } }));
    expect(upserts(events).some((e) => e.toolCallId === 'agent-2' && e.status === 'completed')).toBe(false);
    as.handleLine(line({ type: 'system', subtype: 'task_notification', tool_use_id: 'agent-2', status: 'failed', summary: '炸了' }));
    const close = upserts(events).find((e) => e.toolCallId === 'agent-2' && e.status === 'failed');
    expect(close?.content?.text).toContain('炸了');
    await adapter.dispose();
  });

  it('注入回合：空闲 init 起独立回合，其 result 以 background/task/showStats 收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    // 正常回合收尾。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(1);
    // 空闲期 init = 注入回合开始（task_notification 驱动的引擎自发迷你回合）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1', model: 'm' }));
    expect(events.some((e) => e.type === 'turn.started' && e.turnId === 2)).toBe(true);
    expect(t.injectedTurnActive).toBe(true);
    // 注入回合的 result → background + task + showStats（不弹完成通知、出统计行）。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(2);
    expect(ended[1]!.turnId).toBe(2);
    expect(ended[1]!.stopReason).toBe('background');
    expect(ended[1]!.backgroundKind).toBe('task');
    expect(ended[1]!.showStats).toBe(true);
    expect(t.injectedTurnActive).toBe(false);
    await adapter.dispose();
  });

  it('prompt() 在注入回合期间串行等待，注入回合收尾后才发出', async () => {
    const events: EngineEvent[] = [];
    const written: Json[] = [];
    const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
    (adapter as unknown as { child: unknown }).child = {
      stdin: { write: (s: string) => { written.push(JSON.parse(s) as Json); return true; } },
    };
    const as = adapter as unknown as AdapterInternals;
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    // 注入回合开始。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(t.injectedTurnActive).toBe(true);
    // 注入回合期间 prompt：串行等待，不立即写 stdin（防交错污染）。
    const p = adapter.prompt('继续');
    await new Promise((r) => setTimeout(r, 20));
    expect(written.some((w) => w.type === 'user')).toBe(false);
    // 注入回合收尾 → 放行：user 消息写出、新回合开始。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await new Promise((r) => setTimeout(r, 20));
    expect(written.some((w) => w.type === 'user')).toBe(true);
    expect(events.some((e) => e.type === 'turn.started' && e.turnId === 3)).toBe(true);
    // prompt 回合收尾 → promise 兑现。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    await p;
    await adapter.dispose();
  });

  it('进程退出时仍开着的 Agent 卡标 canceled（后台代理随进程陪葬）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-3', name: 'Agent', input: { description: '探索' } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-3', tool_use_id: 'agent-3' }));
    (adapter as unknown as { cancelOpenSubagentCards(): void }).cancelOpenSubagentCards();
    expect(upserts(events).some((e) => e.toolCallId === 'agent-3' && e.status === 'canceled')).toBe(true);
    await adapter.dispose();
  });

  it('未登记 id 的转发事件直接丢弃（防幽灵卡）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'ghost-1', message: { role: 'assistant', content: [{ type: 'text', text: '幽灵正文' }] } }));
    as.handleLine(line({ type: 'assistant', parent_tool_use_id: 'ghost-1', message: { content: [{ type: 'tool_use', id: 'ghost-inner', name: 'Bash', input: { command: 'ls' } }] } }));
    expect(upserts(events).some((e) => e.toolCallId === 'ghost-1' || e.toolCallId === 'ghost-inner')).toBe(false);
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    await adapter.dispose();
  });

  it('stop_reason=tool_deferred 也正常收尾（无子代理在跑时）', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'tool_deferred', usage: { input_tokens: 100, output_tokens: 50 } }));
    expect(turnEnded(events)).toHaveLength(1);
    expect(t.promptActive).toBe(false);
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

describe('ClaudeAdapter system prompt 注入（--append-system-prompt）', () => {
  it('systemPrompt 注入为 spawn flag（追加语义）', async () => {
    const events: EngineEvent[] = [];
    const adapter = new ClaudeAdapter({ cwd: '.', systemPrompt: '【工具提示】hint' }, (e) => events.push(e));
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
    const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
    // 私有 spawn 参数构造（测试私有面，同 AdapterInternals 模式）。
    const withSpawn = adapter as unknown as { buildSpawnArgs(): string[] };
    const args = withSpawn.buildSpawnArgs();
    expect(args).not.toContain('--append-system-prompt');
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- compact_boundary

/**
 * compact_boundary 回灌 usage.update 单测：压缩完成后，应用层 ContextRing
 * 必须立即拿到 postTokens，否则下一回合发送会被 Composer.ctxFull 按陈旧
 * 高位 used 误弹「上下文已满」（postTokens 只拿来做文案、没回灌的回归锚点）。
 * 覆盖三条路径：manual /compact（text.delta 文案 + usage.update）、
 * auto-compact（tool.upsert 卡 + usage.update）、post 缺失（used=0 兜底清假红）。
 */
type CompactInternals = AdapterInternals & {
  compactPromptActive: boolean;
  lastContextSize: number;
  lastApiInputTokens: number;
  turnId: number;
};

function makeCompactAdapter(): { adapter: ClaudeAdapter; as: CompactInternals; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  return { adapter, as: adapter as unknown as CompactInternals, events };
}

const usageUpdates = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'usage.update' }> => e.type === 'usage.update');

describe('ClaudeAdapter compact_boundary 回灌 usage', () => {
  it('manual /compact：compact_boundary 后立即发 usage.update(used=postTokens)', () => {
    const { adapter, as, events } = makeCompactAdapter();
    // 模拟压缩前满窗状态：lastContextSize 已知、lastApiInputTokens 接近上限。
    as.lastContextSize = 1_000_000;
    as.lastApiInputTokens = 1_261_000;
    as.compactPromptActive = true;
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 1_261_000, postTokens: 4_500 },
    }));
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(4_500);
    expect(ups[0]!.size).toBe(1_000_000);
    // lastApiInputTokens 被回灌成压缩后读数 —— 下一回合 result handler 不再沿用陈旧高位。
    expect(as.lastApiInputTokens).toBe(4_500);
    void adapter;
  });

  it('auto-compact：compact_boundary 同样回灌 usage.update', () => {
    const { adapter, as, events } = makeCompactAdapter();
    as.lastContextSize = 1_000_000;
    as.lastApiInputTokens = 920_000;
    as.compactPromptActive = false; // 普通回合内引擎自发压缩
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 920_000, postTokens: 180_000 },
    }));
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(180_000);
    expect(ups[0]!.size).toBe(1_000_000);
    expect(as.lastApiInputTokens).toBe(180_000);
    // 工具卡仍照常出（解释 ContextRing 骤降）。
    expect(upserts(events)).toHaveLength(1);
    void adapter;
  });

  it('compact_result 子类型同样回灌（auto-compact 兼容变体）', () => {
    const { adapter, as, events } = makeCompactAdapter();
    as.lastContextSize = 1_000_000;
    as.lastApiInputTokens = 950_000;
    as.compactPromptActive = false;
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_result',
      compactMetadata: { preTokens: 950_000, postTokens: 200_000 },
    }));
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(200_000);
    expect(as.lastApiInputTokens).toBe(200_000);
    void adapter;
  });

  it('postTokens 缺失：清零内部读数并发 usage.update(used=0)，ContextRing 不残留假红', () => {
    const { adapter, as, events } = makeCompactAdapter();
    as.lastContextSize = 1_000_000;
    as.lastApiInputTokens = 1_261_000; // 陈旧高位 —— 必须被清掉
    as.compactPromptActive = true;
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      // 旧版 CLI / 反向代理剥掉 compactMetadata
    }));
    // 代理剥 metadata 场景（2026-08-13 实测）：旧实现不发 usage.update，
    // ContextRing 残留压缩前高位假红，直到下一条 assistant message.usage
    // 才刷新 —— 现立即发 used=0 清环（真实占用未知，宁可短暂显 0）。
    const ups = usageUpdates(events);
    expect(ups).toHaveLength(1);
    expect(ups[0]!.used).toBe(0);
    expect(ups[0]!.size).toBe(1_000_000);
    // 关键断言：陈旧高位被清零，下一条 assistant message.usage 自然覆盖。
    expect(as.lastApiInputTokens).toBe(0);
    void adapter;
  });

  it('postTokens 缺失且 lastContextSize 未知（=0）：只清零内部读数，不发 usage.update', () => {
    const { adapter, as, events } = makeCompactAdapter();
    as.lastContextSize = 0; // 尚未收到 result.modelUsage.contextWindow
    as.lastApiInputTokens = 1_261_000;
    as.compactPromptActive = true;
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      // 反向代理剥掉 compactMetadata，且无 postTokens 可回灌
    }));
    expect(usageUpdates(events)).toHaveLength(0);
    expect(as.lastApiInputTokens).toBe(0);
    void adapter;
  });

  it('lastContextSize 未知（=0）：有 postTokens 也不发 usage.update（size=0 会污染 chatStore）', () => {
    const { adapter, as, events } = makeCompactAdapter();
    as.lastContextSize = 0; // 尚未收到 result.modelUsage.contextWindow
    as.lastApiInputTokens = 1_261_000;
    as.compactPromptActive = true;
    as.handleLine(line({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preTokens: 1_261_000, postTokens: 4_500 },
    }));
    expect(usageUpdates(events)).toHaveLength(0);
    // lastApiInputTokens 仍被回灌 —— 下一回合 result handler 拿到 contextWindow 后会带这个 used 出去。
    expect(as.lastApiInputTokens).toBe(4_500);
    void adapter;
  });
});

// ---------------------------------------------------------------- 动态工作流（Workflow 工具）

/**
 * Claude Code 2.1.220 实测：`Workflow` 工具调用后会启动 `local_workflow` 后台任务；
 * 主回合 result 不扣留（与后台 Agent 不同），完成通知走 system/task_notification；
 * 子代理成员由顶层 `workflow_agent` 事件推送。
 */
describe('ClaudeAdapter 动态工作流（Workflow）', () => {
  it('Workflow tool_use 打开 toolKind=workflow 聚合卡', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-1',
          name: 'Workflow',
          input: { name: 'deep-research', description: 'Deep research harness', args: '研究一个问题' },
        }],
      },
    }));
    const open = upserts(events).find((e) => e.toolCallId === 'wf-1');
    expect(open?.toolKind).toBe('workflow');
    expect(open?.title).toBe('deep-research');
    expect(open?.status).toBe('in_progress');
    expect(open?.content?.workflow?.name).toBe('deep-research');
    await adapter.dispose();
  });

  it('全生命周期：task_started + workflow_agent 聚合、主回合不被挂起、task_notification 收卡', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-2',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研', args: '问题' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_started',
      task_id: 'wf-task-2',
      tool_use_id: 'wf-2',
      task_type: 'local_workflow',
      workflow_name: 'deep-research',
      description: '调研',
    }));
    // 派发回执：成功启动，WorkflowCard 保持 in_progress。
    as.handleLine(line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'wf-2', content: 'Workflow launched' }] },
    }));
    expect(upserts(events).some((e) => e.toolCallId === 'wf-2' && e.status === 'completed')).toBe(false);

    // 两个子代理成员分别落在不同 phase。
    as.handleLine(line({
      type: 'workflow_agent',
      index: 0,
      label: 'scope',
      phaseIndex: 0,
      phaseTitle: 'Scope',
      agentId: 'a-1',
      state: 'done',
      model: 'MiniMax-M3',
      tokens: 100,
      toolCalls: 2,
      durationMs: 8000,
      resultPreview: '{"angles":[]}',
    }));
    as.handleLine(line({
      type: 'workflow_agent',
      index: 1,
      label: 'search:官方',
      phaseIndex: 1,
      phaseTitle: 'Search',
      agentId: 'a-2',
      state: 'progress',
      model: 'MiniMax-M3',
      lastToolName: 'WebSearch',
      lastToolSummary: '3 results',
      tokens: 50,
    }));
    as.handleLine(line({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'wf-task-2',
      usage: { total_tokens: 150, tool_uses: 3, duration_ms: 8000 },
    }));

    const latest = upserts(events).filter((e) => e.toolCallId === 'wf-2').at(-1);
    expect(latest?.content?.workflow?.phases.map((p) => p.title)).toEqual(['Scope', 'Search']);
    expect(latest?.content?.workflow?.agentsTotal).toBe(2);
    expect(latest?.content?.workflow?.agentsDone).toBe(1);
    expect(latest?.content?.workflow?.usage?.totalTokens).toBe(150);
    expect(latest?.content?.workflow?.phases[1]?.agents[0]?.state).toBe('running');

    // 关键差异：后台 Workflow 不挂起主回合 —— result 立即正常 turn.ended。
    as.handleLine(line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 5 },
    }));
    expect(turnEnded(events)).toHaveLength(1);
    expect(t.promptActive).toBe(false);

    // 后台完成通知收卡。
    as.handleLine(line({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'wf-task-2',
      tool_use_id: 'wf-2',
      status: 'completed',
      summary: '调研报告全文',
    }));
    const close = upserts(events).find((e) => e.toolCallId === 'wf-2' && e.status === 'completed');
    expect(close?.content?.workflow?.summary).toBe('调研报告全文');
    await adapter.dispose();
  });

  it('Workflow tool_result 被拒/失败时立即收为 failed', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'wf-3',
          name: 'Workflow',
          input: { name: 'deep-research', description: '调研' },
        }],
      },
    }));
    as.handleLine(line({
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'wf-3',
          content: 'Review dynamic workflow before running',
          is_error: true,
        }],
      },
    }));
    const close = upserts(events).find((e) => e.toolCallId === 'wf-3' && e.status === 'failed');
    expect(close?.content?.workflow?.error).toContain('Review dynamic workflow');
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- 后台任务挂起账本

/**
 * 后台任务挂起账本（background.status / turn.ended.backgroundPending 契约）单测。
 * 精确链路：tool_use 嗅探 run_in_background===true 记 started（Bash/Agent，包源
 * sdk-tools.d.ts 核实入参）；task_notification 终态记 terminated（bgAlive−1 护 0、
 * pendingCont+1）；注入回合（空闲 init 独立回合 / 挂起回合内 init 合并播报）消费
 * pending。回归锚点 —— ① 嗅探去重与标题；② 收卡→pending；③ 注入回合消费后
 * turn.ended 不背挂起（drain 点）；④ error 提前收尾→迟到注入回合收账；⑤ pending
 * 30s 超时兜底（与 15s 兜底收回合定时器并存）；⑥ 拒绝/派发失败回滚 started 防泄漏；
 * ⑦ （重）spawn 归零 reset 自愈。
 */
const bgStatus = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

describe('ClaudeAdapter 后台任务挂起账本', () => {
  it('tool_use 嗅探：Bash/Agent 的 run_in_background===true 记 started（去重 + 标题）', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', prompt: '看', run_in_background: true } }] } }));
    // 同一 tool_use 重复到达不重计；无后台参数的前台调用不计。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-2', name: 'Bash', input: { command: 'ls' } }] } }));
    const bg = bgStatus(events);
    expect(bg).toHaveLength(2);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: 'npm test' });
    expect(bg[1]).toMatchObject({ change: 'started', alive: 2, pending: 0, title: '探索' });
    await adapter.dispose();
  });

  it('挂起链路：收卡记 terminated(pending+1)，挂起回合内 init 消费，末次 result 收尾不背挂起', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched successfully. Task ID: t-1' }] } }));
    // 主 result 到达但 Agent 仍在跑 → 挂起不判终。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(turnEnded(events)).toHaveLength(0);
    // 收卡 = terminated：alive 1→0，pending 0→1（快照带嗅探时的标题）。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1, title: '探索' });
    // 挂起回合内的 init = 注入接续回合开始（合并播报）：消费 pending，不另起回合。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(0);
    // 末次 result 收尾：backgroundPending=false —— 完成语义不再延迟。
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    const ended = turnEnded(events);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('error 提前收尾带挂起快照；迟到注入回合消费 pending 后以 background/task 收尾', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
    // 回合 error 收尾（不挂起）：bgAlive=1 → turn.ended 背 backgroundPending。
    as.handleLine(line({ type: 'result', subtype: 'error', is_error: true, usage: {} }));
    const e1 = turnEnded(events);
    expect(e1).toHaveLength(1);
    expect(e1[0]!.stopReason).toBe('error');
    expect(e1[0]!.backgroundPending).toBe(true);
    // 迟到收卡 = terminated：pending 1。
    as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
    // 空闲 init = 注入回合开始：消费 pending（护 0）。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(t.injectedTurnActive).toBe(true);
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    const e2 = turnEnded(events);
    expect(e2).toHaveLength(2);
    expect(e2[1]!.backgroundKind).toBe('task');
    expect(e2[1]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('注入回合无 pending 可领时清零 bgAlive 收账（漏计/残账自愈）', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    // 嗅探到后台 Bash 启动，但 task_started/通知丢失（假设）：bgAlive 残 1。
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } }] } }));
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(turnEnded(events)[0]!.backgroundPending).toBe(true);
    // 空闲 init = 注入回合：无 pending → 清零收账 + 广播 terminated(0,0)。
    as.handleLine(line({ type: 'system', subtype: 'init', session_id: 's-1' }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 0 });
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(turnEnded(events)[1]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('pending 30s 无人认领：超时清零并广播 timeout 快照（与 15s 兜底收回合并存）', async () => {
    vi.useFakeTimers();
    try {
      const events: EngineEvent[] = [];
      const adapter = new ClaudeAdapter({ cwd: '.', turnTimeoutMin: 0 }, (e) => events.push(e));
      const as = adapter as unknown as AdapterInternals;
      const t = adapter as unknown as TurnInternals;
      armTurn(t);
      as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: '探索', run_in_background: true } }] } }));
      as.handleLine(line({ type: 'system', subtype: 'task_started', task_id: 't-1', tool_use_id: 'agent-1' }));
      as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
      // 收卡 → pending 1（同时 arm 15s 兜底收回合）。
      as.handleLine(line({ type: 'system', subtype: 'task_notification', task_id: 't-1', tool_use_id: 'agent-1', status: 'completed', summary: '报告' }));
      expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 1 });
      // 注入回合始终不来：15s 兜底强制收尾，turn.ended 仍背 backgroundPending。
      vi.advanceTimersByTime(16_000);
      const ended = turnEnded(events);
      expect(ended).toHaveLength(1);
      expect(ended[0]!.backgroundPending).toBe(true);
      // 累计 30s+：pending 超时清零 + 广播 timeout（两定时器互不冲突）。
      vi.advanceTimersByTime(15_000);
      expect(bgStatus(events).at(-1)).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
      await adapter.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('嗅探后被拒/派发失败（is_error tool_result）：回滚 started，bgAlive 不泄漏', async () => {
    const { adapter, as, events } = makeAdapter();
    const t = adapter as unknown as TurnInternals;
    armTurn(t);
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    expect(bgStatus(events)).toHaveLength(1);
    // 用户拒绝 → is_error 即时回执（后台任务从未起跑）：回滚启动计数。
    as.handleLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'User rejected', is_error: true }] } }));
    expect(bgStatus(events).at(-1)).toMatchObject({ change: 'terminated', alive: 0, pending: 0 });
    as.handleLine(line({ type: 'result', subtype: 'success', is_error: false, usage: {} }));
    expect(turnEnded(events)[0]!.backgroundPending).toBe(false);
    await adapter.dispose();
  });

  it('（重）spawn 归零：resetBackgroundLedger 清账并广播 reset', async () => {
    const { adapter, as, events } = makeAdapter();
    as.handleLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    expect(bgStatus(events)).toHaveLength(1);
    (adapter as unknown as { resetBackgroundLedger(): void }).resetBackgroundLedger();
    const bg = bgStatus(events);
    expect(bg).toHaveLength(2);
    expect(bg[1]).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await adapter.dispose();
  });
});
