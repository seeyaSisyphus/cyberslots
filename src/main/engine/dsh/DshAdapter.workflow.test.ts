/**
 * dsh 动态工作流生命周期回归 —— 真实链路：原始 wire 帧经 `normalizeFollowItem`
 * 归一化后直灌适配器（同 DshAdapter.toolResult.test.ts 的设施，不打桩协议面）。
 *
 * 帧形取自 0.1.7 真实会话抓取（`~/.dsh/sessions/--D-ai-agent-cyberslots--`，92 个
 * `tool-workflow/*` 事件）+ 对运行中 dsh-web 的端到端抓帧（两并行 agent 的 run）。
 *
 * 钉住三条高风险不变量：
 *  ① name 认领启发式（载荷无 callId，靠 run-start.name == meta.name）；
 *  ② run-end 终态**不被**紧随的 tool/result 覆写（dsh 的 run-end 先于工具结算落盘，
 *     非 completed 一律 throw 成 isError —— 放行会把 canceled 翻成 failed）；
 *  ③ 同名重跑不被**滞留** pending 误认领（脚本校验失败无 run-start，pending 须摘除）。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent, PermissionMode, WorkflowRunView } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';
import type { ToolUpsertEvent } from '../toolCard';

function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

const adapters: DshAdapter[] = [];

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  return {
    events,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(evt);
    },
  };
}

function upserts(events: EngineEvent[]): ToolUpsertEvent[] {
  return events.filter((e): e is ToolUpsertEvent => e.type === 'tool.upsert');
}

/** 指定 callId 的最后一帧卡内容（后发帧即最新态）。 */
function lastWorkflow(events: EngineEvent[], callId: string): { status?: string; workflow?: WorkflowRunView } {
  const frames = upserts(events).filter((e) => e.toolCallId === callId);
  const last = frames[frames.length - 1];
  return { status: last?.status, workflow: last?.content?.workflow };
}

/** workflow 工具调用帧（arguments.meta.name 是认领键）。 */
function workflowCall(seq: number, callId: string, name: string): Record<string, unknown> {
  return wire('tool/call', seq, {
    turn: 1, step: 1, callId, name: 'workflow',
    arguments: JSON.stringify({ meta: { name, description: 'd' }, script: 'return 1' }),
  });
}

/** v4 工具结果帧（callId 只挂 message，content 是平铺 text 块）。 */
function resultFrame(seq: number, callId: string, text: string, isError = false): Record<string, unknown> {
  return wire('tool/result', seq, {
    turn: 1, step: 1,
    message: { id: `res-${seq}`, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text }], isError },
  });
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.dispose();
});

describe('dsh 动态工作流生命周期', () => {
  it('完整 run：认领 → phase 分组 → 终态（run-end 权威，不被 isError 结果覆写）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-wf', 'audit'));
    // 开卡即 in_progress、空视图（标题取 meta.name）。
    expect(lastWorkflow(h.events, 'call-wf')).toMatchObject({
      status: 'in_progress',
      workflow: { name: 'audit', status: 'in_progress', phases: [], agentsTotal: 0 },
    });
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R1', name: 'audit' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'R1', seq: 1, label: 'audit 34', phase: 'Per-version', childId: 'c1' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'R1', seq: 2, label: 'audit 35', phase: 'Per-version', childId: 'c2' }));
    h.feed(wire('tool-workflow/agent-end', 6, { runId: 'R1', seq: 1, outcome: 'failed' }));
    h.feed(wire('tool-workflow/run-end', 7, { runId: 'R1', stopReason: 'cancelled' }));
    // 紧随的 isError 结果（cancelled 也 throw）：**必须被吞**，不得把 canceled 翻成 failed。
    h.feed(resultFrame(8, 'call-wf', 'Error: workflow run was cancelled', true));
    const wf = lastWorkflow(h.events, 'call-wf');
    expect(wf.status).toBe('canceled');
    expect(wf.workflow?.status).toBe('canceled');
    expect(wf.workflow?.phases).toHaveLength(1);
    expect(wf.workflow?.phases[0]?.title).toBe('Per-version');
    expect(wf.workflow?.agentsTotal).toBe(2);
    // seq1 显式 agent-end(failed)；seq2 无 agent-end → 被 run-end(cancelled) 收尾修复为 cancelled。
    expect(wf.workflow?.agentsDone).toBe(2);
    expect(wf.workflow?.phases[0]?.agents.map((a) => a.state)).toEqual(['failed', 'cancelled']);
  });

  it('★ 后台模式：run 在跑时的 "started…" 结果不提前翻状态，run-end 才收尾', () => {
    // 真实时序（dsh 源码 tool-workflow/index.ts:274-310）：后台 `jobs.start` **同步**登记
    // run-start，execute 立即返回 "started in the background…"（isError=false，此时 run 仍在跑），
    // 成员事件随后，run-end 在 job done 里最后到达。无守卫时中间那帧结果会把卡提前翻
    // `completed`（渲染层还会就此定格错误的 durationMs）—— 本断言正是为鉴别它而设：
    // 删掉 toolResult 的 workflowCallIds 守卫，下面的 in_progress 断言即转红。
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-bg', 'bg'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R5', name: 'bg' }));
    h.feed(resultFrame(4, 'call-bg', 'started in the background as job workflow-1', false));
    // run 仍在跑 —— 结果帧被吞，卡保持 in_progress（未被提前翻 completed）。
    expect(lastWorkflow(h.events, 'call-bg').status).toBe('in_progress');
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'R5', seq: 1, label: 'w', childId: 'cw' }));
    expect(lastWorkflow(h.events, 'call-bg').status).toBe('in_progress');
    h.feed(wire('tool-workflow/run-end', 6, { runId: 'R5', stopReason: 'completed' }));
    expect(lastWorkflow(h.events, 'call-bg').status).toBe('completed');
  });

  it('无 phase 的成员归入稳定分组（不产生空标题分组头）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-np', 'np'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R3', name: 'np' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'R3', seq: 1, label: 'solo', childId: 'c9' }));
    const wf = lastWorkflow(h.events, 'call-np').workflow;
    expect(wf?.phases[0]?.title).toBe('Members');
    expect(wf?.phases[0]?.agents[0]?.label).toBe('solo');
  });

  it('★ 丢帧修复：run-end(completed) 时仍 running 的成员按终态收成 done（非 failed）', () => {
    // 引擎保证 run-end 前 settle 全部成员；仍 running = 其 agent-end 帧丢失。
    // completed run 里把丢帧成员标 failed 会误导（红叉），故按 run 终态三态收口。
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-drop', 'drop'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R6', name: 'drop' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'R6', seq: 1, label: 'lost', childId: 'cl' }));
    h.feed(wire('tool-workflow/run-end', 5, { runId: 'R6', stopReason: 'completed' })); // 无 agent-end
    const wf = lastWorkflow(h.events, 'call-drop').workflow;
    expect(wf?.status).toBe('completed');
    expect(wf?.phases[0]?.agents[0]?.state).toBe('done');
    expect(wf?.agentsDone).toBe(1);
  });

  it('★ 词表漂移：agent-end 带未知 outcome → queued，run-end 时同样被收口', () => {
    // 引擎 outcome 词表漂移（未来新增取值）时 mapWorkflowAgentState 归 queued；
    // 若 sweep 只扫 running，该成员会永远停在空心点、agentsDone 差一 —— 与丢帧同形。
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-drift', 'drift'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R7', name: 'drift' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'R7', seq: 1, label: 'x', childId: 'cd' }));
    h.feed(wire('tool-workflow/agent-end', 5, { runId: 'R7', seq: 1, outcome: 'bizarre-future-value' }));
    expect(lastWorkflow(h.events, 'call-drift').workflow?.phases[0]?.agents[0]?.state).toBe('queued');
    h.feed(wire('tool-workflow/run-end', 6, { runId: 'R7', stopReason: 'completed' }));
    const wf = lastWorkflow(h.events, 'call-drift').workflow;
    expect(wf?.phases[0]?.agents[0]?.state).toBe('done');
    expect(wf?.agentsDone).toBe(1);
  });

  it('★ 同名重跑：失败的旧 pending 已摘除，新 run 不误认领旧卡', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    // 第一次：脚本校验失败 —— 引擎同步 throw、**无 run-start**，结果 isError。
    h.feed(workflowCall(2, 'call-dup-1', 'dup'));
    h.feed(resultFrame(3, 'call-dup-1', 'Error: META_INVALID', true));
    expect(lastWorkflow(h.events, 'call-dup-1').status).toBe('failed');
    // 第二次同名重跑：run-start 必须认领**新** callId，不得回填旧卡。
    h.feed(workflowCall(4, 'call-dup-2', 'dup'));
    h.feed(wire('tool-workflow/run-start', 5, { runId: 'R4', name: 'dup' }));
    h.feed(wire('tool-workflow/agent-start', 6, { runId: 'R4', seq: 1, label: 'x', childId: 'cx' }));
    h.feed(wire('tool-workflow/run-end', 7, { runId: 'R4', stopReason: 'completed' }));
    // 旧卡保持 failed（未被刷新）。
    expect(lastWorkflow(h.events, 'call-dup-1').status).toBe('failed');
    // 新卡拿到完整运行树。
    const fresh = lastWorkflow(h.events, 'call-dup-2');
    expect(fresh.status).toBe('completed');
    expect(fresh.workflow?.agentsTotal).toBe(1);
    expect(fresh.workflow?.agentsDone).toBe(1);
  });
});

// ---------------------------------------------------------------- 共享后台账本（契约 199）

/**
 * workflow run 生命周期必须登记共享 BackgroundLedger —— 活性守卫（canSuspendAdapter）/
 * 双端徽标 / 延迟完成只认 `background.status` 事件流（2026-10-08 claude 侧 workflow
 * 未入账、主对话回 idle 被空闲回收树杀的同型盲区）。dsh 无「已完成待接续回合」通道，
 * pendingChannel 关闭（pending 恒 0）。
 */
describe('dsh workflow 共享后台账本', () => {
  const bgStatus = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

  it('run-start → started(alive 1)；run-end → terminated(alive 0, pending 恒 0)', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-bg', 'audit'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R1', name: 'audit' }));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([['started', 1, 0]]);
    h.feed(wire('tool-workflow/run-end', 4, { runId: 'R1', stopReason: 'completed' }));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['terminated', 0, 0],
    ]);
  });

  it('随后被吞的 tool/result 不二次结算（keyed 幂等，tombstone 拒残帧）', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-bg2', 'audit'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R2', name: 'audit' }));
    h.feed(wire('tool-workflow/run-end', 4, { runId: 'R2', stopReason: 'cancelled' }));
    // cancelled 也 throw → isError 结果帧被 workflowCallIds 守卫吞掉；账本同样不得再动。
    h.feed(resultFrame(5, 'call-bg2', 'Error: workflow run was cancelled', true));
    expect(bgStatus(h.events).map((e) => e.change)).toEqual(['started', 'terminated']);
    // 迟到残帧（同 runId 重复 run-start）被 tombstone 拒绝，不得重新记上假账。
    h.feed(wire('tool-workflow/run-start', 6, { runId: 'R2', name: 'audit' }));
    expect(bgStatus(h.events).map((e) => e.change)).toEqual(['started', 'terminated']);
  });

  it('入账无条件且先于一切早退：未认领 run-start 同样登记，run-end keyed 结算', () => {
    // 首订窗口外 / 跨代重建的 run-start（无待认领卡）：「run 在飞」是正交事实，
    // 与 turnWatchdog.holdTool 同纪律 —— 漏记即回到墙钟误杀形态。
    const h = makeAdapter();
    h.feed(wire('tool-workflow/run-start', 1, { runId: 'R-orphan', name: 'audit' }));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    h.feed(wire('tool-workflow/run-end', 2, { runId: 'R-orphan', stopReason: 'completed' }));
    expect(bgStatus(h.events).map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
    ]);
  });

  it('完全未登记的 run-end keyed 空转：不误熄别人的徽章', () => {
    const h = makeAdapter();
    h.feed(wire('tool-workflow/run-end', 1, { runId: 'ghost', stopReason: 'completed' }));
    expect(bgStatus(h.events)).toHaveLength(0);
  });

  it('dispose 清账不广播（quietReset：下一代 start 的首订归零负责广播重建）', async () => {
    const h = makeAdapter();
    h.feed(wire('tool-workflow/run-start', 1, { runId: 'R3', name: 'audit' }));
    expect(bgStatus(h.events)).toHaveLength(1);
    const adapter = adapters[adapters.length - 1]!;
    await adapter.dispose();
    expect(bgStatus(h.events)).toHaveLength(1);
  });
});
