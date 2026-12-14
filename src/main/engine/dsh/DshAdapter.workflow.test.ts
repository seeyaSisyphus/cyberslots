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

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode, UsageInfo, WorkflowRunView } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';
import type { ToolUpsertEvent } from '../toolCard';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

/** 指定墙钟时刻的帧（`time` 是 run 耗时口径的唯一来源）。 */
function wireAt(
  type: string,
  seq: number,
  time: number,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time, data } };
}

const adapters: DshAdapter[] = [];

function makeAdapter(): {
  events: EngineEvent[];
  feed: (frame: Record<string, unknown>) => void;
  urls: string[];
  bodies: string[];
} {
  const events: EngineEvent[] = [];
  const urls: string[] = [];
  const bodies: string[] = [];
  // 终态补读用量会打 `session/projections`（每成员一次）。默认回执「无该会话数据」
  // —— 用量用例单独覆写 `setProjections`，其余用例拿到的是「引擎未回报」的如实形态。
  vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
    urls.push(String(url));
    bodies.push(String(init?.body ?? ''));
    const sessionId = String((JSON.parse(String(init?.body ?? '{}')) as {
      payload?: { args?: { request?: { sessionId?: string } } };
    }).payload?.args?.request?.sessionId ?? '');
    const value = projectionsBySession.get(sessionId);
    return new Response(
      JSON.stringify({
        type: 'server-response',
        rpcId: 'x',
        result: value === undefined
          ? { ok: false, error: { code: 'not-found', message: 'no such session' } }
          : { ok: true, value },
      }),
      { status: 200 },
    );
  });
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    urls,
    bodies,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
  };
}

/** 子会话 id → `session/projections` 回执（补读用量的打桩面）。 */
const projectionsBySession = new Map<string, unknown>();

/** 子会话用量回执（`tokenUsage` 四桶；与真机 wire 形态逐字同形）。 */
function usageProjection(buckets: Record<string, number>): unknown {
  return { asOfSeq: 9, values: { tokenUsage: buckets } };
}

function upserts(events: EngineEvent[]): ToolUpsertEvent[] {
  return events.filter((e): e is ToolUpsertEvent => e.type === 'tool.upsert');
}

/** 指定 callId 的最后一帧卡内容（后发帧即最新态）。 */
function lastWorkflow(
  events: EngineEvent[],
  callId: string,
): { status?: string; background?: boolean; workflow?: WorkflowRunView } {
  const frames = upserts(events).filter((e) => e.toolCallId === callId);
  const last = frames[frames.length - 1];
  return { status: last?.status, background: last?.content?.background, workflow: last?.content?.workflow };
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
  it('run-end 的原始错误正文回填到 workflow.error，tool/result 不改权威失败终态', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-run-error', 'parse-failure'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R-error', name: 'parse-failure' }));
    h.feed(wire('tool-workflow/run-end', 4, { runId: 'R-error', stopReason: 'error' }));
    const terminal = lastWorkflow(h.events, 'call-run-error');
    expect(terminal.status).toBe('failed');
    expect(terminal.workflow?.error).toBe('workflow failed');

    h.feed(resultFrame(5, 'call-run-error', 'SyntaxError: Unexpected identifier Compaction', true));
    const detailed = lastWorkflow(h.events, 'call-run-error');
    expect(detailed.status).toBe('failed');
    expect(detailed.workflow?.status).toBe('failed');
    expect(detailed.workflow?.error).toBe('SyntaxError: Unexpected identifier Compaction');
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
    // run 仍在跑 —— 结果帧被吞，卡保持 in_progress（未被提前翻 completed），
    // 且立即标上 background:true 以允许跨回合存活，直到 run-end 显式翻回 false。
    const bgFrame = lastWorkflow(h.events, 'call-bg');
    expect(bgFrame.status).toBe('in_progress');
    expect(bgFrame.background).toBe(true);
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'R5', seq: 1, label: 'w', childId: 'cw' }));
    expect(lastWorkflow(h.events, 'call-bg').status).toBe('in_progress');
    expect(lastWorkflow(h.events, 'call-bg').background).toBe(true);
    h.feed(wire('tool-workflow/run-end', 6, { runId: 'R5', stopReason: 'completed' }));
    expect(lastWorkflow(h.events, 'call-bg').status).toBe('completed');
    expect(lastWorkflow(h.events, 'call-bg').background).toBe(false);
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

/**
 * 用量行对接（用户 2026-10-07 报障：Claude 卡有「用量/工具调用/总耗时」，dsh 卡空白）。
 *
 * 两个口径来源**不同**，是本组用例的核心：
 *  · 总耗时 = **run 墙钟**（`run-end.time − run-start.time`），帧上自带，同步产出；
 *  · tokens = **成员各自子会话**的 `tokenUsage` 折叠，引擎不上父流，须在 run-end
 *    （成员已 settle 的权威时点）逐成员补读 `session/projections`。
 * 工具调用数**不补**（父侧无此帧，成员的工具活动只存在于子会话内部）——
 * 「工具调用」格对 dsh 恒不显示，是如实表达而非缺失。
 */
describe('dsh 动态工作流 · 用量行对接', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    projectionsBySession.clear();
  });

  it('★ 总耗时 = run 墙钟（run-end.time − run-start.time），不累加成员耗时', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-dur', 'timed'));
    h.feed(wireAt('tool-workflow/run-start', 3, 1_000, { runId: 'RD', name: 'timed' }));
    h.feed(wireAt('tool-workflow/agent-start', 4, 1_050, { runId: 'RD', seq: 1, label: 'a', childId: 'cd1' }));
    h.feed(wireAt('tool-workflow/agent-start', 5, 1_100, { runId: 'RD', seq: 2, label: 'b', childId: 'cd2' }));
    // 两个成员各跑 300ms（重叠）→ 若错误地累加成员耗时，读数是 600 而非 400。
    h.feed(wireAt('tool-workflow/agent-end', 6, 1_350, { runId: 'RD', seq: 1, outcome: 'completed' }));
    h.feed(wireAt('tool-workflow/agent-end', 7, 1_400, { runId: 'RD', seq: 2, outcome: 'completed' }));
    h.feed(wireAt('tool-workflow/run-end', 8, 1_400, { runId: 'RD', stopReason: 'completed' }));
    const wf = lastWorkflow(h.events, 'call-dur').workflow;
    expect(wf?.usage?.durationMs).toBe(400);
    // 无成员用量（打桩面未注册任何子会话）→ 不产 tokens 格，也不伪造工具调用数。
    expect(wf?.usage?.totalTokens).toBe(0);
    expect(wf?.usage?.toolUses).toBe(0);
  });

  it('★ 成员 tokens 从各自子会话补读：逐成员落格 + 聚合求和，调用数/工具次数缺省不编造', async () => {
    projectionsBySession.set('cm1', usageProjection({
      uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23,
    }));
    projectionsBySession.set('cm2', usageProjection({
      uncachedInputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 50, outputTokens: 77,
    }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-tok', 'tok'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RT', name: 'tok' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RT', seq: 1, label: 'one', childId: 'cm1' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'RT', seq: 2, label: 'two', childId: 'cm2' }));
    h.feed(wire('tool-workflow/agent-end', 6, { runId: 'RT', seq: 1, outcome: 'completed' }));
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'RT', seq: 2, outcome: 'completed' }));
    h.feed(wire('tool-workflow/run-end', 8, { runId: 'RT', stopReason: 'completed' }));
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-tok').workflow?.usage?.totalTokens).toBe(1750);
    });
    const wf = lastWorkflow(h.events, 'call-tok').workflow;
    // 逐成员读数落到成员行（与 Claude 的成员 Tokens 列同构）。
    expect(wf?.phases[0]?.agents.map((a) => [a.label, a.tokens])).toEqual([['one', 623], ['two', 1127]]);
    // 只读子会话（每成员**两拍**：agent-end 补读 + run-end 兜底；用例帧是同步喂的，
    // agent-end 的异步回执尚未落地，故 run-end 仍会再读一次），不开流。
    expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(4);
    expect(h.urls.filter((u) => u.includes('remote.mux'))).toHaveLength(0);
    // 请求体钉死 childId（防把父 sessionId 误传，那会读到整棵树的用量）。
    const ids = h.bodies.map((b) => (JSON.parse(b) as { payload?: { args?: { request?: { sessionId?: string } } } })
      .payload?.args?.request?.sessionId);
    expect(ids.sort()).toEqual(['cm1', 'cm1', 'cm2', 'cm2']);
  });

  it('★ 补读是异步的：终态帧先落卡（含耗时），tokens 迟到后再并一帧', async () => {
    projectionsBySession.set('casync', usageProjection({ outputTokens: 42 }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-async', 'async'));
    h.feed(wireAt('tool-workflow/run-start', 3, 1_000, { runId: 'RA', name: 'async' }));
    h.feed(wireAt('tool-workflow/agent-start', 4, 1_010, { runId: 'RA', seq: 1, label: 'a', childId: 'casync' }));
    h.feed(wireAt('tool-workflow/agent-end', 5, 1_200, { runId: 'RA', seq: 1, outcome: 'completed' }));
    h.feed(wireAt('tool-workflow/run-end', 6, 1_250, { runId: 'RA', stopReason: 'completed' }));
    // 同步段：终态 + 耗时已可见，tokens 尚未到（补读还在飞）。
    const immediate = lastWorkflow(h.events, 'call-async').workflow;
    expect(immediate?.status).toBe('completed');
    expect(immediate?.usage?.durationMs).toBe(250);
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-async').workflow?.usage?.totalTokens).toBe(42);
    });
    // 迟到帧**不倒退**已定的耗时与终态（合并语义，非覆盖）。
    const settled = lastWorkflow(h.events, 'call-async').workflow;
    expect(settled?.usage).toEqual({ totalTokens: 42, toolUses: 0, durationMs: 250 });
    expect(settled?.status).toBe('completed');
  });

  it('成员四桶全零 / 读失败 → 静默（不填 0 冒充「测到了」，不重发 RPC）', async () => {
    projectionsBySession.set('czero', usageProjection({
      uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
    }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-zero', 'zero'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RZ', name: 'zero' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RZ', seq: 1, label: 'z', childId: 'czero' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'RZ', seq: 2, label: 'missing', childId: 'cnope' }));
    h.feed(wire('tool-workflow/agent-end', 6, { runId: 'RZ', seq: 1, outcome: 'completed' }));
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'RZ', seq: 2, outcome: 'failed' }));
    h.feed(wire('tool-workflow/run-end', 8, { runId: 'RZ', stopReason: 'completed' }));
    await vi.waitFor(() => {
      // 2 成员 × 两拍（agent-end 补读 + run-end 兜底，同步喂帧时两拍都会发生）。
      expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(4);
    });
    // 重复 run-end（同一 runId 的第二帧）**不得**重发 RPC（计数保持 4）。真实时序里
    // 这一帧可能来自跨代重建的快照回放；实测三道按 run 收尾的清理各自都能拦住它
    // （台账摘除 / 成员表摘除 / 视图释放），三道**全摘**才转红（计数变 6）—— 本断言
    // 钉的就是这组收尾不变量，不是某个单一闸门。
    h.feed(wire('tool-workflow/run-end', 9, { runId: 'RZ', stopReason: 'completed' }));
    await Promise.resolve();
    expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(4);
    const wf = lastWorkflow(h.events, 'call-zero').workflow;
    // 耗时来自 run 墙钟（本用例帧 time = seq，故 5ms）—— 但 tokens 格恒不产：
    // 四桶全零的成员与读失败的成员都不写读数，聚合值保持 0（渲染层按 >0 判门不显示）。
    expect(wf?.usage?.totalTokens).toBe(0);
    expect(wf?.usage?.toolUses).toBe(0);
    expect(wf?.phases[0]?.agents.map((a) => a.tokens)).toEqual([undefined, undefined]);
  });

  it('★ 错误正文与 tokens 迟到帧共用同一终态视图：两帧互不顶掉', async () => {
    // 前台 run 的真机时序：run-end（error）→ tool/result（原始错误正文）→ 补读回执。
    // 三处写同一份终态视图，故最终帧必须同时带**错误正文**与**tokens**：
    // 任一处改回「各自 clone 一份」，本断言即转红（后发帧会顶掉先发帧的字段）。
    projectionsBySession.set('cerr', usageProjection({ uncachedInputTokens: 300, outputTokens: 90 }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-err', 'boom'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RE', name: 'boom' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RE', seq: 1, label: 'a', childId: 'cerr' }));
    h.feed(wire('tool-workflow/run-end', 5, { runId: 'RE', stopReason: 'error' }));
    h.feed(resultFrame(6, 'call-err', 'SyntaxError: Unexpected identifier Compaction', true));
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-err').workflow?.usage?.totalTokens).toBe(390);
    });
    const wf = lastWorkflow(h.events, 'call-err').workflow;
    expect(wf?.status).toBe('failed');
    expect(wf?.error).toBe('SyntaxError: Unexpected identifier Compaction');
    expect(wf?.usage?.totalTokens).toBe(390);
    expect(wf?.phases[0]?.agents[0]?.tokens).toBe(390);
  });

  it('★ 批边界（真机单 run 实测 33 成员）：跨批求和与逐成员落格都不丢', async () => {
    // 补读按 8 个一批并发（`BATCH`），成员数跨过批边界时最容易出现「只算最后一批」
    // 或「批间覆盖」的退化 —— 真机最大单 run 为 33 成员（本机会话实测），故用例取 11。
    const MEMBERS = 11;
    for (let i = 0; i < MEMBERS; i++) {
      // 第 i 个成员自耗 100*(i+1)，与成员数无关的固定增量：漏一个成员总和就变。
      projectionsBySession.set(`cb${i}`, usageProjection({ outputTokens: 100 * (i + 1) }));
    }
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-batch', 'batch'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RB', name: 'batch' }));
    for (let i = 0; i < MEMBERS; i++) {
      h.feed(wire('tool-workflow/agent-start', 4 + i, { runId: 'RB', seq: i + 1, label: `m${i}`, childId: `cb${i}` }));
    }
    const seqEnd = 4 + MEMBERS;
    for (let i = 0; i < MEMBERS; i++) {
      h.feed(wire('tool-workflow/agent-end', seqEnd + i, { runId: 'RB', seq: i + 1, outcome: 'completed' }));
    }
    h.feed(wire('tool-workflow/run-end', seqEnd + MEMBERS, { runId: 'RB', stopReason: 'completed' }));
    const expected = (100 * (MEMBERS * (MEMBERS + 1))) / 2; // 100+200+…+1100
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-batch').workflow?.usage?.totalTokens).toBe(expected);
    });
    const wf = lastWorkflow(h.events, 'call-batch').workflow;
    expect(wf?.phases[0]?.agents.map((a) => a.tokens)).toEqual(
      Array.from({ length: MEMBERS }, (_, i) => 100 * (i + 1)),
    );
    // 11 成员 × 两拍（agent-end + run-end 兜底）。
    expect(h.urls.filter((u) => u.includes('session/projections'))).toHaveLength(MEMBERS * 2);
  });

  it('★ 成员用量喂携带池：takeBackgroundUsage 取走 byModel 分账 + calls 硬下限，再取为空', async () => {
    // 反例锚点：workflow 成员 token 不上父流，补读是**唯一账源** —— 若不喂携带池，
    // 整笔消耗在用量面板里消失（2026-10-09 用户报障的 dsh 侧形态）。
    const proj = (provider: string, model: string, buckets: Record<string, number>) => ({
      asOfSeq: 9,
      values: { modelSelection: { lastUsed: { provider, model } }, tokenUsage: buckets },
    });
    projectionsBySession.set('cm1', proj('deepseek-official', 'deepseek-flash', {
      uncachedInputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 23,
    }));
    projectionsBySession.set('cm2', proj('deepseek-official', 'deepseek-reasoner', {
      uncachedInputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 50, outputTokens: 77,
    }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-pool', 'pool'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RP', name: 'pool' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RP', seq: 1, label: 'one', childId: 'cm1' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'RP', seq: 2, label: 'two', childId: 'cm2' }));
    h.feed(wire('tool-workflow/agent-end', 6, { runId: 'RP', seq: 1, outcome: 'completed' }));
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'RP', seq: 2, outcome: 'completed' }));
    h.feed(wire('tool-workflow/run-end', 8, { runId: 'RP', stopReason: 'completed' }));
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-pool').workflow?.usage?.totalTokens).toBe(1750);
    });
    const adapter = adapters[adapters.length - 1]!;
    const u = adapter.takeBackgroundUsage?.() as UsageInfo | undefined;
    // 三桶互斥：billed 总上行 = uncached + cacheRead + cacheWrite；cached 只等于 cacheRead。
    expect(u).toMatchObject({
      inputTokens: 1650, outputTokens: 100, cachedInputTokens: 100,
      apiCalls: 2, apiCallsEstimated: true, // tokens>0 蕴含 ≥1 次调用/成员（硬下限，标估算）
    });
    const seg = Object.fromEntries((u?.byModel ?? []).map((s) => [s.model, s]));
    expect(seg['deepseek-official/deepseek-flash']).toMatchObject({ inputTokens: 600, outputTokens: 23, cachedInputTokens: 100, calls: 1 });
    expect(seg['deepseek-official/deepseek-reasoner']).toMatchObject({ inputTokens: 1050, outputTokens: 77, calls: 1 });
    // finish+reset：再取必须为空（各轮冲账是互不重叠的增量，绝不双计）。
    expect(adapter.takeBackgroundUsage?.()).toBeUndefined();
  });

  it('★ 调用数/工具次数取 sessionStats（steps/toolCalls），不再按 1 次/成员估算', async () => {
    // 反例锚点（2026-10-22 用户报障「很多 workflow，不可能就这点用量」）：23 个成员
    // 1538 次真实调用被记成 19 次 —— `tokenUsage` 没有调用数，但**同一次**
    // `session/projections` 回执里的 `sessionStats.steps` 就是真实调用数（一次 step
    // 恰对应一次模型请求），工具次数同理（`toolCalls`）。回退成 `calls: 1` 即红。
    const proj = (steps: number, toolCalls: number) => ({
      asOfSeq: 9,
      values: {
        modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' } },
        tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
        sessionStats: {
          turns: 1, steps, toolCalls, llmMs: 1, toolMs: 1, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
        },
      },
    });
    projectionsBySession.set('cs1', proj(71, 109));
    projectionsBySession.set('cs2', proj(102, 170));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-steps', 'steps'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RS', name: 'steps' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RS', seq: 1, label: 'a', childId: 'cs1' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'RS', seq: 2, label: 'b', childId: 'cs2' }));
    h.feed(wire('tool-workflow/agent-end', 6, { runId: 'RS', seq: 1, outcome: 'completed' }));
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'RS', seq: 2, outcome: 'completed' }));
    h.feed(wire('tool-workflow/run-end', 8, { runId: 'RS', stopReason: 'completed' }));
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-steps').workflow?.usage?.totalTokens).toBe(220);
    });
    const adapter = adapters[adapters.length - 1]!;
    const u = adapter.takeBackgroundUsage?.() as UsageInfo | undefined;
    // 71 + 102 = 173 次真实调用；109 + 170 = 279 次子会话工具调用。
    expect(u).toMatchObject({ apiCalls: 173, toolCalls: 279, inputTokens: 200, outputTokens: 20 });
    expect(u?.apiCallsEstimated).toBeUndefined();
    // agent-end + run-end 两拍读到同一份累计快照 → 增量 0，不双计。
    expect(adapter.takeBackgroundUsage?.()).toBeUndefined();
  });

  it('★ 运行中多成员陆续结算：卡头聚合用量 = 成员合计（累计快照），不得逐拍重复累加', async () => {
    // 反例锚点（2026-10-23 用户报障「卡头 101.55M，5 个成员合计只有 44.09M」）：
    // 每个 `agent-end` 补读都传**全部成员累计和**，而聚合行曾是**累加**语义 →
    // 读数按结算顺序被重复加权（首结算成员计 N 次、末结算只计 1 次）：实测该 run
    // 5 个成员 3.49/6.72/7.98/7.35/18.54M，卡头被算成 101.55M。
    // 快照语义下任意时刻都恒等于成员合计 —— 与成员行（`memberTokens` 逐行覆盖）同源。
    projectionsBySession.set('cw1', usageProjection({ outputTokens: 100 }));
    projectionsBySession.set('cw2', usageProjection({ outputTokens: 200 }));
    projectionsBySession.set('cw3', usageProjection({ outputTokens: 400 }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-cum', 'cum'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RC', name: 'cum' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RC', seq: 1, label: 'a', childId: 'cw1' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'RC', seq: 2, label: 'b', childId: 'cw2' }));
    h.feed(wire('tool-workflow/agent-start', 6, { runId: 'RC', seq: 3, label: 'c', childId: 'cw3' }));
    // run 仍在跑（run-end 未到）= 用户截图那一刻的形态：读数必须在运行中就正确。
    const tokensNow = () => lastWorkflow(h.events, 'call-cum').workflow?.usage?.totalTokens;
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'RC', seq: 1, outcome: 'completed' }));
    await vi.waitFor(() => expect(tokensNow()).toBe(100));
    h.feed(wire('tool-workflow/agent-end', 8, { runId: 'RC', seq: 2, outcome: 'completed' }));
    // 累加语义在这里会读到 100 + 300 = 400（把先结算的 100 又加了一遍）。
    await vi.waitFor(() => expect(tokensNow()).toBe(300));
    h.feed(wire('tool-workflow/agent-end', 9, { runId: 'RC', seq: 3, outcome: 'completed' }));
    // 累加语义在这里会读到 400 + 700 = 1100。
    await vi.waitFor(() => expect(tokensNow()).toBe(700));
    // 成员行与聚合行同源：逐成员快照之和必须逐字等于卡头。
    const wf = lastWorkflow(h.events, 'call-cum').workflow;
    expect(wf?.phases[0]?.agents.map((a) => a.tokens)).toEqual([100, 200, 400]);
    expect(wf?.usage?.totalTokens).toBe(700);
  });

  it('★ 真实时序：运行中读数已落地后再 run-end，终态卡不得把累计和再加一遍', async () => {
    // 反例锚点（审核实测：旧实现终态 1800 = 运行中 1100 + 全量快照 700）：
    // 真实 run 的 run-end **恒晚于**成员结算 —— 旧实现先 `workflowViewClone` 一份已被
    // 逐拍膨胀的 live 视图，再并一次全量累计快照。2026-10-23 真实 run 因此从截图时的
    // 101.55M 落库成 158.47M（6 成员真值 56.92M），比截图更离谱。
    projectionsBySession.set('ct1', usageProjection({ outputTokens: 100 }));
    projectionsBySession.set('ct2', usageProjection({ outputTokens: 200 }));
    projectionsBySession.set('ct3', usageProjection({ outputTokens: 400 }));
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-term', 'term'));
    h.feed(wireAt('tool-workflow/run-start', 3, 1_000, { runId: 'RTM', name: 'term' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'RTM', seq: 1, label: 'a', childId: 'ct1' }));
    h.feed(wire('tool-workflow/agent-start', 5, { runId: 'RTM', seq: 2, label: 'b', childId: 'ct2' }));
    h.feed(wire('tool-workflow/agent-start', 6, { runId: 'RTM', seq: 3, label: 'c', childId: 'ct3' }));
    // 成员行读数两实现都对，用它当同步点：保证红点落在 run-end 那一拍，而不是提前。
    const memberTokens = (i: number) => lastWorkflow(h.events, 'call-term').workflow?.phases[0]?.agents[i]?.tokens;
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'RTM', seq: 1, outcome: 'completed' }));
    await vi.waitFor(() => expect(memberTokens(0)).toBe(100));
    h.feed(wire('tool-workflow/agent-end', 8, { runId: 'RTM', seq: 2, outcome: 'completed' }));
    await vi.waitFor(() => expect(memberTokens(1)).toBe(200));
    h.feed(wire('tool-workflow/agent-end', 9, { runId: 'RTM', seq: 3, outcome: 'completed' }));
    await vi.waitFor(() => expect(memberTokens(2)).toBe(400));
    // run-end：终态卡 = 成员合计 700（旧实现 1800），墙钟只加一拍 400ms。
    h.feed(wireAt('tool-workflow/run-end', 10, 1_400, { runId: 'RTM', stopReason: 'completed' }));
    await vi.waitFor(() => {
      expect(lastWorkflow(h.events, 'call-term').workflow?.usage?.totalTokens).toBe(700);
    });
    const settled = lastWorkflow(h.events, 'call-term').workflow;
    expect(settled?.status).toBe('completed');
    expect(settled?.usage?.durationMs).toBe(400);
    expect(settled?.phases[0]?.agents.map((a) => a.tokens)).toEqual([100, 200, 400]);
  });


  it('★ 后台模式 error 终态：不得在终态台账里留下无人消费的滞留条目', async () => {
    // 事故形态（审核逮出）：run-end(error) 曾**无条件**把终态视图写进
    // `workflowTerminalErrors`，而该表的唯一读者（tool/result 分支）在
    // `workflowCallIds.has(callId)` 闸后。后台模式的结果帧（"started in the
    // background…"）在 run 开跑时就已到达并把 callId 摘掉 → 这条永远不会被读、
    // 也不会被删，每个 error 后台 run 漏一条，直到适配器销毁。
    // 判据：run-end 后该表必须为空（本用例直接读私有台账，钉住「写入点必须在闸内」）。
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-bg-err', 'bg-err'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'RBE', name: 'bg-err' }));
    // 后台回执先到（isError=false）：callId 出账，此后没人再来读终态台账。
    h.feed(resultFrame(4, 'call-bg-err', 'started in the background as job workflow-1', false));
    h.feed(wire('tool-workflow/run-end', 5, { runId: 'RBE', stopReason: 'error' }));
    const seam = dshAdapterSeam(adapters[adapters.length - 1]!);
    expect([...seam.workflowTerminalErrors.keys()]).toEqual([]);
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

/**
 * 后台 rail 台账镜像（契约 199/502/506）：DSH 的 workflow run 既进计数账本，也进
 * 跨引擎任务台账（kind: 'workflow'，通用 rail 按结构化身份去重）。两类帧同点发射，
 * 明细永不替计数加减 —— 只在计数之外回答「在跑什么」。
 */
describe('dsh 后台任务 rail 台账镜像（background.task.* 明细）', () => {
  const detailUpserts = (events: EngineEvent[]) =>
    events.filter(
      (e): e is Extract<EngineEvent, { type: 'background.task.upsert' }> => e.type === 'background.task.upsert',
    );
  const detailSettles = (events: EngineEvent[]) =>
    events.filter(
      (e): e is Extract<EngineEvent, { type: 'background.task.settled' }> => e.type === 'background.task.settled',
    );
  const counts = (events: EngineEvent[]) =>
    events.filter(
      (e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status',
    );

  it('run-start 入账为 kind workflow、标题取 run.name；run-end 按 stopReason 三分终态', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-rail', 'audit'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R-rail', name: 'audit' }));
    expect(detailUpserts(h.events).map((e) => e.task)).toMatchObject([
      {
        id: 'dsh:run:R-rail',
        engine: 'dsh',
        kind: 'workflow',
        status: 'running',
        title: 'audit',
        cancellable: false,
        tracking: 'live',
        source: 'engine',
      },
    ]);
    // 计数口径不变（同一登记点各走各的帧）。
    expect(counts(h.events).map((e) => [e.change, e.alive])).toEqual([['started', 1]]);

    h.feed(wire('tool-workflow/run-end', 4, { runId: 'R-rail', stopReason: 'cancelled' }));
    expect(detailSettles(h.events).map((e) => [e.taskId, e.status])).toEqual([['dsh:run:R-rail', 'canceled']]);
  });

  it('未认领 run-start 同样镜像（与计数同纪律）；未镜像的 run-end 不凭空补细节', () => {
    const h = makeAdapter();
    h.feed(wire('tool-workflow/run-start', 1, { runId: 'R-orphan-rail', name: 'audit' }));
    expect(detailUpserts(h.events).map((e) => e.task.id)).toEqual(['dsh:run:R-orphan-rail']);

    h.feed(wire('tool-workflow/run-end', 2, { runId: 'ghost-rail', stopReason: 'completed' }));
    expect(detailSettles(h.events)).toHaveLength(0);
  });

  it('★ T1 打开的 workflow 跨越到 T2 后才收 agent-end / run-end：工具卡保留 T1 turnId', () => {
    const h = makeAdapter();
    h.feed(wire('turn/start', 1, { turn: 1 }));
    h.feed(workflowCall(2, 'call-wf-t1', 'cross-turn'));
    h.feed(wire('tool-workflow/run-start', 3, { runId: 'R-cross', name: 'cross-turn' }));
    h.feed(wire('tool-workflow/agent-start', 4, { runId: 'R-cross', seq: 1, childId: 'child-x', label: 'A', phase: 'P1' }));
    h.feed(wire('turn/end', 5, { turn: 1, reason: 'completed' }));

    const t1Id = (h.events.find((e) => e.type === 'turn.started') as Extract<EngineEvent, { type: 'turn.started' }>).turnId;

    h.feed(wire('turn/start', 6, { turn: 2 }));
    h.feed(wire('tool-workflow/agent-end', 7, { runId: 'R-cross', seq: 1, outcome: 'completed' }));
    h.feed(wire('tool-workflow/run-end', 8, { runId: 'R-cross', stopReason: 'completed' }));

    const wfFrames = upserts(h.events).filter((e) => e.toolCallId === 'call-wf-t1');
    expect(wfFrames.length).toBeGreaterThanOrEqual(4);
    expect(wfFrames.every((e) => e.turnId === t1Id)).toBe(true);
    expect(wfFrames.at(-1)?.status).toBe('completed');
  });
});
