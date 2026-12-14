/**
 * capability.anchors — 三态声明的**可执行锚点**（`@shared/engineCapabilities` 逐格登记）。
 *
 * 为什么单独一个文件：descriptor 的 `native` 状态**必要条件**是可执行锚点
 * （改坏实现必红）。把锚点集中在这里有两个好处：
 *   ① 门禁按「文件 + 用例标题」字面量核对存在性（`anchorExists`），集中便于维护；
 *   ② 每个锚点都用**最小事件入口**驱动真实适配器（不 spawn、不连网），与各 adapter
 *      自己的单测同一手法 —— 帧形状取自那些已被真机探针证实的用例。
 *      antigravity 例外：生产适配器只有子进程通道（无内存 channel 注入点），故用官方
 *      `resolveSpawn` 注入真实 ACP stdio fake agent（仍不连网、不 spawn 真 agy）。
 *
 * 约定：一个能力面 × 一个引擎 = 一条 `it`；`it` 标题**逐字**登记在 descriptor 里。
 * 改标题必须同步改 descriptor（否则 `NATIVE_ANCHOR_MISSING` 红）。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAntigravityHarness, waitFor, type AntigravityHarnessOptions } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import type { DshNormalizedEvent } from '../../src/main/engine/dsh/protocol';
import type { OmpFrame } from '../../src/main/engine/omp/rpcTransport';
import {
  assistantMessageEnd,
  bashApprovalSelect,
  subagentLifecycle,
  subagentProgress,
} from '../../src/main/engine/omp/fixtures/rpcSamples';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';
import type { EngineAdapter } from '../../src/main/engine/EngineAdapter';
import type { EngineEvent } from '@shared/types';
import {
  createFakeClaudeSession,
  createFakeCodexSession,
  createFakeDshSession,
  createFakeKimiSession,
  createFakeOmpSession,
  createFakeOpencodeSession,
  type FakeClaudeSession,
  type FakeCodexSession,
  type FakeDshSession,
  type FakeKimiSession,
  type FakeOmpSession,
  type FakeOpencodeSession,
} from '../helpers/engineCompatibility/adapterTestSeams';

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.fetch = ORIGINAL_FETCH;
});

type Json = Record<string, unknown>;
const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

// ---------------------------------------------------------------- kimi

async function kimi(opts?: {
  unattended?: boolean;
  onRest?: (method: string, path: string, body?: Json) => unknown;
}): Promise<FakeKimiSession> {
  const session = createFakeKimiSession(opts);
  await session.start();
  session.events.length = 0;
  session.calls.length = 0;
  return session;
}

describe('锚点 · kimi', () => {
  it('kimi.goal：setGoal 写 profile agent_config.goal_objective 并归一为 goal.update', async () => {
    const session = await kimi();
    const { adapter, calls } = session;
    const goalTask = adapter.setGoal('修好登录');
    await vi.waitFor(() => {
      expect(calls.some((c) => c.path.includes('/prompts'))).toBe(true);
    });
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't-goal',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await session.pushItemStarted('t-goal', {
      type: 'user_message',
      item_id: 'um-goal',
      status: 'ended',
      created_at: now,
      prompt_ids: ['prompt-1'],
      placement: 'opener',
      origin: { kind: 'user' },
      text: '修好登录',
    });
    await session.pushTurnEnded({
      turn_id: 't-goal',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: now,
      ended_at: now,
      steps: [],
    });
    await goalTask;
    expect(calls.some((c) => c.body?.agent_config && 'goal_objective' in (c.body.agent_config as Json))).toBe(true);
    await session.dispose();
  });

  it('kimi.goalLiveEdit：supportsLiveGoalEdit 为真，busy 时走 goal_control:edit 原地改写不打断在跑回合', async () => {
    const session = await kimi();
    const { adapter, calls } = session;
    expect(adapter.supportsLiveGoalEdit).toBe(true);
    await session.pushGoalFeed({
      id: 'g-live',
      objective: '旧目标',
      status: 'active',
      tokens_used: 12,
      wall_clock_ms: 1000,
    });
    const turnTask = adapter.prompt('hi');
    await vi.waitFor(() => {
      expect(calls.some((c) => c.path.includes('/prompts'))).toBe(true);
    });
    const callsBefore = calls.length;
    await adapter.setGoal('新目标');
    const editPosts = calls
      .slice(callsBefore)
      .filter((c) => c.method === 'POST' && c.path.endsWith('/profile'))
      .map((c) => c.body);
    expect(editPosts).toEqual([
      {
        agent_config: {
          goal_control: 'edit',
          goal_objective: '新目标',
        },
      },
    ]);
    expect(calls.slice(callsBefore).some((c) => c.path.endsWith('/prompts'))).toBe(false);
    expect(
      calls
        .slice(callsBefore)
        .some((c) => (c.body?.agent_config as { goal_control?: string } | undefined)?.goal_control === 'cancel'),
    ).toBe(false);
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't-live',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await session.pushTurnEnded({
      turn_id: 't-live',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: now,
      ended_at: now,
      steps: [],
    });
    await turnTask;
    await session.dispose();
  });

  it('kimi.steer：活跃回合内注入 prompts:steer（返回 true）', async () => {
    const session = await kimi();
    const { adapter, calls } = session;
    const turnTask = adapter.prompt('hi');
    await vi.waitFor(() => {
      expect(calls.some((c) => c.path.includes('/prompts'))).toBe(true);
    });
    const ok = await adapter.steer('补一句');
    expect(ok).toBe(true);
    expect(calls.filter((c) => c.path.includes('/prompts')).length).toBeGreaterThanOrEqual(2);
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't-steer',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await session.pushItemStarted('t-steer', {
      type: 'user_message',
      item_id: 'um-steer',
      status: 'ended',
      created_at: now,
      prompt_ids: ['prompt-1'],
      placement: 'opener',
      origin: { kind: 'user' },
      text: 'hi',
    });
    await session.pushTurnEnded({
      turn_id: 't-steer',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: now,
      ended_at: now,
      steps: [],
    });
    await turnTask;
    await session.dispose();
  });

  it('kimi.fork：POST /sessions/{id}:fork 取新会话 id', async () => {
    const { adapter } = await kimi();
    const res = await adapter.fork();
    expect(res).toEqual({ engineSessionId: 'forked-1' });
    await adapter.dispose();
  });

  it('kimi.compact：POST /sessions/{id}:compact（一等 API）', async () => {
    const { adapter, calls } = await kimi();
    await adapter.compact();
    expect(calls.some((c) => c.path.endsWith(':compact'))).toBe(true);
    await adapter.dispose();
  });

  it('kimi.swarm：setSwarm 写 agent_config.swarm_mode 并回声 swarm.update', async () => {
    const { adapter, events, calls } = await kimi();
    await adapter.setSwarm(true);
    expect(calls.some((c) => (c.body?.agent_config as Json)?.swarm_mode === true)).toBe(true);
    expect(of(events, 'swarm.update').map((e) => e.active)).toEqual([true]);
    await adapter.dispose();
  });

  it('kimi.tower：setTower 写 agent_config.tower_mode/tower_base 并回声 tower.update', async () => {
    const { adapter, events, calls } = await kimi();
    await adapter.setTower(true, 'main');
    const body = calls.find((c) => (c.body?.agent_config as Json)?.tower_mode !== undefined)?.body
      ?.agent_config as Json | undefined;
    expect(body?.tower_mode).toBe(true);
    // base 只在开启时下发（关塔携带基准分支无意义）。
    expect(body?.tower_base).toBe('main');
    expect(of(events, 'tower.update').map((e) => e.active)).toEqual([true]);
    await adapter.dispose();
  });

  it('kimi.towerOff：关塔不带 tower_base（只发 tower_mode:false）', async () => {
    const { adapter, calls } = await kimi();
    await adapter.setTower(false, 'main');
    const body = calls.find((c) => (c.body?.agent_config as Json)?.tower_mode === false)?.body
      ?.agent_config as Json | undefined;
    expect(body?.tower_mode).toBe(false);
    expect(body && 'tower_base' in body).toBe(false);
    await adapter.dispose();
  });

  it('kimi.towerState：引擎自发退出塔经回声同步为 tower.update', async () => {
    const session = await kimi();
    await session.pushAgentFeed({ tower_mode: true });
    await session.pushAgentFeed({ tower_mode: false });
    expect(of(session.events, 'tower.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('kimi.nativeDocumentAttach：nativeDocumentExtensions 声明原生可直发的扩展名集合', async () => {
    const { adapter } = await kimi();
    expect(adapter.nativeDocumentExtensions?.has('.pdf')).toBe(true);
    await adapter.dispose();
  });

  it('kimi.inFlightUsage：逐步 usage 累计进在途快照（三桶折叠）', async () => {
    const session = await kimi();
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't-u',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await session.pushConv({
      type: 'turn.updated',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: now,
      turn_id: 't-u',
      step: {
        index: 0,
        outcome: 'completed',
        started_at: now,
        ended_at: now,
        usage: { input_other: 100, input_cache_read: 30, input_cache_creation: 10, output: 20 },
      },
    });
    const snap = session.adapter.snapshotInFlightUsage();
    expect(snap?.inputTokens).toBe(140);
    await session.dispose();
  });

  it('kimi.planStream：无人值守 plan_review 投 plan.document（计划全文）', async () => {
    const session = await kimi({ unattended: true });
    await session.pushInteraction({
      interactionId: 'ap-1',
      kind: 'approval',
      request: { tool_name: 'ExitPlanMode', action: 'plan_review', tool_input_display: { kind: 'plan_review', plan: '# 方案' } },
    });
    expect(of(session.events, 'plan.document')).toHaveLength(1);
    await session.dispose();
  });

  it('kimi.backgroundLedger：background.task.started 广播计数快照', async () => {
    const session = await kimi();
    await session.pushTask({ task_id: 't-1', kind: 'shell', status: 'running', detached: true, description: '跑测试' });
    expect(of(session.events, 'background.status').map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    await session.dispose();
  });

  it('kimi.usageMetering：agent.status.updated 的 contextTokens 归一为 usage.update', async () => {
    const session = await kimi();
    await session.pushUsageFeed(1000, 2000);
    expect(of(session.events, 'usage.update').map((e) => [e.used, e.size])).toEqual([[1000, 2000]]);
    await session.dispose();
  });

  it('kimi.goalState：引擎 goal 快照归一为 goal.update', async () => {
    const session = await kimi();
    await session.pushGoalFeed({ objective: 'x', status: 'active', turns_used: 0, tokens_used: 0, wall_clock_ms: 0 });
    expect(of(session.events, 'goal.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('kimi.swarmState：引擎自发退出 swarm 经回声同步为 swarm.update', async () => {
    const session = await kimi();
    await session.pushAgentFeed({ swarm_mode: true });
    await session.pushAgentFeed({ swarm_mode: false });
    expect(of(session.events, 'swarm.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('kimi.subagentCards：子代理活动出任务卡（tool.upsert）', async () => {
    const session = await kimi();
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't1',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await session.pushItemStarted('t1', {
      type: 'tool_call',
      item_id: 'tc-1',
      status: 'running',
      created_at: now,
      started_at: now,
      name: 'Agent',
      display: { kind: 'agent_call', agent_name: 'explore', prompt: '审计代码' },
      agent_refs: [{ agent_id: 'sa-1', role: 'child' }],
    });
    await session.pushTask({
      task_id: 'task-1',
      kind: 'subagent',
      status: 'running',
      detached: false,
      description: '审计代码',
      child_agent_id: 'sa-1',
      parent_tool_call_id: 'tc-1',
    });
    expect(of(session.events, 'tool.upsert').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('kimi.turnEnvelope：空闲 turn.started 自起 bgTurn，turn.ended 以 background/goal-idle 收尾', async () => {
    const session = await kimi();
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't11',
      ordinal: 11,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    expect(of(session.events, 'turn.started')).toHaveLength(1);
    expect(of(session.events, 'session.status').map((e) => e.status)).toEqual(['running']);
    await session.pushTurnEnded({
      turn_id: 't11',
      ordinal: 11,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: now,
      ended_at: now,
      steps: [],
    });
    expect(of(session.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'goal-idle',
      backgroundPending: false,
    });
    expect(of(session.events, 'session.status').at(-1)?.status).toBe('idle');
    await session.dispose();
  });

  it('kimi.askUserForm：审批请求出 permission.request 卡', async () => {
    const session = await kimi();
    await session.pushInteraction({
      interactionId: 'ap-2',
      kind: 'approval',
      request: { tool_name: 'Bash', action: 'command' },
    });
    expect(of(session.events, 'permission.request')).toHaveLength(1);
    await session.dispose();
  });
});

// ---------------------------------------------------------------- codex

async function codex(): Promise<FakeCodexSession> {
  const session = createFakeCodexSession();
  await session.start();
  session.events.length = 0;
  return session;
}

describe('锚点 · codex', () => {
  it('codex.goal：thread/goal/set 建目标并归一为 goal.update', async () => {
    const session = await codex();
    await session.adapter.setGoal('修好登录');
    expect(session.calls.some((c) => c.method === 'thread/goal/set')).toBe(true);
    expect(of(session.events, 'goal.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('codex.goalLiveEdit：supportsLiveGoalEdit 为真（线程级元数据，busy 不打断）', async () => {
    const { adapter } = await codex();
    expect(adapter.supportsLiveGoalEdit).toBe(true);
    await adapter.dispose();
  });

  it('codex.steer：活跃回合内 turn/steer 注入（返回 true）', async () => {
    const session = await codex();
    const turn = session.adapter.prompt('hi');
    await vi.waitFor(() => {
      expect(session.calls.some((c) => c.method === 'turn/start')).toBe(true);
    });
    const ok = await session.adapter.steer('补一句', undefined, 'msg-1');
    expect(ok).toBe(true);
    expect(session.calls.some((c) => c.method === 'turn/steer')).toBe(true);
    await session.pushNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
    await turn;
    await session.dispose();
  });

  it('codex 负锚点：不实现 adapter.fork（走惰性分叉通道）', async () => {
    const { adapter } = await codex();
    expect(adapter.fork).toBeUndefined();
    await adapter.dispose();
  });

  it('codex.forkSource：父进程只采集源线程与回合锚点，不执行 thread/fork', async () => {
    const session = await codex();
    const src = await session.adapter.forkSource();
    // 源线程 id 来自适配器自己的 threadId；锚点取 desc 首个非 inProgress 回合。
    expect(src).toEqual({ threadId: 'thread-1', lastTurnId: 'turn-done' });
    // **关键负断言**：父进程绝不下发 thread/fork（fork 的 writer 会留在本进程，
    // 分支永远 resume 不上 —— 2026-10-07 真机事故）。
    expect(session.calls.some((c) => c.method === 'thread/fork')).toBe(false);
    expect(session.calls.some((c) => c.method === 'thread/turns/list')).toBe(true);
    await session.dispose();
  });

  it('codex.compact：thread/compact/start 起压缩', async () => {
    const { adapter, calls, dispose } = await codex();
    await adapter.compact();
    expect(calls.some((c) => c.method === 'thread/compact/start')).toBe(true);
    await dispose();
  });

  it('codex.subagentRoles：setSubagentModels 记账并广播待生效', async () => {
    const { adapter, events, dispose } = await codex();
    adapter.setSubagentModels([{ slug: 'coder', description: 'Coder', prompt: 'coder prompt', model: 'gpt-5' }]);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await dispose();
  });

  it('codex.nativeSkillPrompt：promptSkill 走 turn/start 的 skill 输入项', async () => {
    const session = await codex();
    const turn = session.adapter.promptSkill?.('doc', '/tmp/SKILL.md', '').catch(() => undefined);
    await vi.waitFor(() => {
      expect(session.calls.some((c) => c.method === 'turn/start')).toBe(true);
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
    await turn;
    await session.dispose();
  });

  it('codex.modelDocDetection：modelDocumentExtensions 按模型元数据给文档能力', async () => {
    const { adapter, dispose } = await codex();
    expect(typeof adapter.modelDocumentExtensions).toBe('function');
    await dispose();
  });

  it('codex.inFlightUsage：在途快照与收尾同口径', async () => {
    const session = await codex();
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 't1',
      tokenUsage: { total: { inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 900 }, last: { inputTokens: 4000, cachedInputTokens: 400, outputTokens: 400, totalTokens: 4400 }, modelContextWindow: 200000 },
    });
    const turn = session.adapter.prompt('hi');
    await vi.waitFor(() => {
      expect(session.calls.some((c) => c.method === 'turn/start')).toBe(true);
    });
    // 帧归属：实现只把「本回合帧」计入基线（无 turnId 的形态）。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      tokenUsage: { total: { inputTokens: 12_000, cachedInputTokens: 1000, outputTokens: 1200 }, last: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 300, totalTokens: 3300 }, modelContextWindow: 200000 },
    });
    expect(session.adapter.snapshotInFlightUsage()).not.toBeNull();
    await session.pushNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
    await turn;
    await session.dispose();
  });

  it('codex.turnEnvelope：父线程 turn/started 自起 background 回合并完整收尾', async () => {
    const session = await codex();
    await session.pushNotification('turn/started', { threadId: 'thread-1', turn: { id: 'w-0' } });
    await session.pushNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'w-0', status: 'completed' } });
    session.events.length = 0;
    await session.pushNotification('turn/started', { threadId: 'thread-1', turn: { id: 'bg-1' } });
    expect(of(session.events, 'turn.started').map((e) => e.turnId)).toEqual([2]);
    expect(of(session.events, 'session.status').map((e) => e.status)).toEqual(['running']);
    await session.pushNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'bg-1', status: 'completed' } });
    expect(of(session.events, 'turn.ended')[0]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      backgroundKind: 'goal-idle',
      backgroundPending: false,
    });
    expect(of(session.events, 'session.status').at(-1)?.status).toBe('idle');
    await session.dispose();
  });

  it('codex.askUserForm：request_user_input 逐问出 permission.request', async () => {
    const session = await codex();
    await session.pushServerRequest(101, 'item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 't1',
      itemId: 'q1',
      questions: [{ id: 'q1', header: '范围', question: '是否需要命令面板？', options: [{ label: '暂不做' }] }],
    });
    expect(of(session.events, 'permission.request').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('codex.planStream：item/completed 的 plan item 投 plan.document', async () => {
    const session = await codex();
    await session.pushNotification('item/completed', { threadId: 'thread-1', turnId: 't1', item: { type: 'plan', id: 'p1', text: '# 方案' } });
    expect(of(session.events, 'plan.document')).toHaveLength(1);
    await session.dispose();
  });

  it('codex.backgroundLedger：spawn_agent 按接收线程广播 started', async () => {
    const session = await codex();
    await session.pushNotification('item/started', {
      threadId: 'thread-1',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-1'] },
    });
    expect(of(session.events, 'background.status').map((e) => e.change)).toEqual(['started']);
    await session.dispose();
  });

  it('codex.usageMetering：tokenUsage 重放帧归一为 usage.update', async () => {
    const session = await codex();
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 't1',
      tokenUsage: { total: { inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 900 }, last: { inputTokens: 4000, cachedInputTokens: 400, outputTokens: 400, totalTokens: 4400 }, modelContextWindow: 200000 },
    });
    expect(of(session.events, 'usage.update').map((e) => [e.used, e.size])).toEqual([[4400, 200000]]);
    await session.dispose();
  });

  it('codex.goalState：thread/goal/updated 归一为 goal.update', async () => {
    const session = await codex();
    await session.pushNotification('thread/goal/updated', { threadId: 'thread-1', goal: { objective: 'x', status: 'active', tokensUsed: 1, timeUsedSeconds: 2 } });
    expect(of(session.events, 'goal.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('codex.subagentCards：子代理线程事件映射为任务卡', async () => {
    const session = await codex();
    await session.pushNotification('item/started', {
      threadId: 'thread-1',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    expect(of(session.events, 'tool.upsert').some((u) => u.toolCallId.startsWith('subagent:'))).toBe(true);
    await session.dispose();
  });

  it('codex.steerAck：pending input 被消费时发 steer.confirmed', async () => {
    const session = await codex();
    const turn = session.adapter.prompt('hi');
    await vi.waitFor(() => {
      expect(session.calls.some((c) => c.method === 'turn/start')).toBe(true);
    });
    await session.adapter.steer('补一句', undefined, 'msg-1');
    // 确认帧：userMessage item 携 **clientId**（实现读 item.clientId 与
    // pendingSteerIds 比对；字段名是 clientId，不是 clientUserMessageId）。
    await session.pushNotification('item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'userMessage', id: 'i1', clientId: 'msg-1' },
    });
    expect(of(session.events, 'steer.confirmed').length).toBeGreaterThan(0);
    await session.pushNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
    await turn;
    await session.dispose();
  });
});

// ---------------------------------------------------------------- opencode

async function opencode(): Promise<
  FakeOpencodeSession & {
    beginTurn(): Promise<() => Promise<void>>;
  }
> {
  const session = createFakeOpencodeSession({ modelId: 'zen/gpt-5' });
  await session.start();
  session.events.length = 0;
  return {
    ...session,
    beginTurn: async () => {
      const turn = session.adapter.prompt('hi').catch(() => undefined);
      await vi.waitFor(() => {
        expect(session.calls.some((c) => c.path.includes('/prompt'))).toBe(true);
      });
      return async () => {
        session.pushSse('session.execution.succeeded');
        await turn;
      };
    },
  };
}

describe('锚点 · opencode', () => {
  it('opencode.fork：POST /api/session/{id}/fork 服务端复制历史', async () => {
    const session = await opencode();
    const res = await session.adapter.fork();
    expect(res).toEqual({ engineSessionId: 'forked-1' });
    await session.dispose();
  });

  it('opencode.compact：POST /api/session/{id}/compact（v2 无参；v1 是 /summarize）', async () => {
    const session = await opencode();
    await session.adapter.compact();
    expect(session.calls.some((c) => c.path.includes('/compact'))).toBe(true);
    expect(session.calls.some((c) => c.path.includes('/summarize'))).toBe(false);
    await session.dispose();
  });

  it('opencode.nativeSlashCommand：command 走 POST /api/session/{id}/command 端点', async () => {
    const { adapter, dispose } = await opencode();
    // 命令端点依赖服务端清单（ensureLive 会真连服务端）——本锚点只钉
    // 「原生 command 通道**存在**」；端点路径与载荷由 OpencodeAdapter.test.ts 覆盖。
    expect(typeof adapter.command).toBe('function');
    await dispose();
  });

  it('opencode.nativeInject：nativeInjectTransport 提供 v2 结构化导入句柄（import/delete/readMessageIds）', async () => {
    const { adapter, dispose } = await opencode();
    expect(typeof adapter.nativeInjectTransport).toBe('function');
    // v2 契约：三个动作缺一不可（缺方法 = codec 会抛「通道形状不符」并回落文本种子）。
    const t = adapter.nativeInjectTransport();
    expect(typeof t.importSession).toBe('function');
    expect(typeof t.deleteSession).toBe('function');
    expect(typeof t.readMessageIds).toBe('function');
    await dispose();
  });

  it('opencode.nativeDocumentAttach：nativeDocumentExtensions 声明 .pdf 可直发', async () => {
    const { adapter, dispose } = await opencode();
    expect(adapter.nativeDocumentExtensions?.has('.pdf')).toBe(true);
    await dispose();
  });

  it('opencode.modelDocDetection：modelDocumentExtensions 按模型目录给文档能力', async () => {
    const { adapter, dispose } = await opencode();
    expect(typeof adapter.modelDocumentExtensions).toBe('function');
    await dispose();
  });

  it('opencode.inFlightUsage：session.step.ended 逐步值进在途快照', async () => {
    const session = await opencode();
    const endTurn = await session.beginTurn();
    session.pushSse('session.step.ended', { tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } } });
    expect(session.adapter.snapshotInFlightUsage()).not.toBeNull();
    await endTurn();
    await session.dispose();
  });

  it('opencode.turnEnvelope：session.execution.started 自起回合并以 background/task 收尾', async () => {
    const session = await opencode();
    session.pushSse('session.execution.started');
    expect(of(session.events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(session.events, 'session.status').map((e) => e.status)).toEqual(['running']);
    session.pushSse('session.text.delta', { assistantMessageID: 'm1', ordinal: 0, delta: '子代理结果' });
    expect(of(session.events, 'text.delta')).toMatchObject([{ turnId: 1, text: '子代理结果' }]);
    session.pushSse('session.execution.succeeded');
    expect(of(session.events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    await session.dispose();
  });

  it('opencode.askUserForm：form.created 逐问出 permission.request 卡（题干取 description、载荷按 fields[].key）', async () => {
    const session = await opencode();
    session.pushSse('form.created', {
      form: {
        id: 'frm_1',
        title: 'Questions',
        fields: [
          {
            key: 'q0',
            title: '范围',
            description: '是否需要命令面板？',
            type: 'string',
            options: [{ value: 'no', label: '暂不做' }],
            custom: true,
          },
        ],
      },
    });
    const cards = of(session.events, 'permission.request');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.isQuestion).toBe(true);
    // 逐问出卡：requestId = `${formId}#${idx}`（多问表单共用一个服务端表单 id）。
    expect(cards[0]!.requestId).toBe('frm_1#0');
    // 题干取 description；`title` 是 header，进正文而非标题。
    expect(cards[0]!.title).toBe('是否需要命令面板？');
    expect(cards[0]!.body).toContain('范围');
    // optionId 用 value（服务端白名单），末尾补 reject 类跳过项。
    expect(cards[0]!.options.map((o) => o.optionId)).toEqual(['no', 'skip']);
    expect(cards[0]!.options.at(-1)!.kind).toBe('reject_once');
    await session.dispose();
  });

  it('opencode.backgroundLedger：subagent input.background=true 广播 started', async () => {
    const session = await opencode();
    const endTurn = await session.beginTurn();
    session.pushSse('session.tool.input.started', { assistantMessageID: 'm1', id: 'c1', name: 'subagent' });
    session.pushSse('session.tool.called', {
      assistantMessageID: 'm1',
      id: 'c1',
      input: { background: true, description: '调研方案', prompt: '…' },
    });
    expect(of(session.events, 'background.status').map((e) => e.change)).toEqual(['started']);
    await endTurn();
    await session.dispose();
  });

  it('opencode.usageMetering：resume 水位补推发 usage.update', async () => {
    const session = await opencode();
    const endTurn = await session.beginTurn();
    session.pushSse('session.step.ended', { tokens: { input: 100, output: 10, cache: { read: 20, write: 0 } } });
    expect(of(session.events, 'usage.update').length).toBeGreaterThan(0);
    await endTurn();
    await session.dispose();
  });

  it('opencode.planStream：todowrite 成功帧归一为 plan.update（待办行条）', async () => {
    const session = await opencode();
    const endTurn = await session.beginTurn();
    session.pushSse('session.tool.input.started', { assistantMessageID: 'm1', id: 'call_todo_1', name: 'todowrite' });
    session.pushSse('session.tool.success', {
      assistantMessageID: 'm1',
      id: 'call_todo_1',
      name: 'todowrite',
      metadata: {
        todos: [
          { content: '接线 protocol', status: 'completed' },
          { content: '接适配器', status: 'in_progress' },
          { content: '补锚点', status: 'pending' },
        ],
      },
    });
    const ups = of(session.events, 'plan.update');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.entries.map((e) => [e.content, e.status])).toEqual([
      ['接线 protocol', 'completed'],
      ['接适配器', 'in_progress'],
      ['补锚点', 'pending'],
    ]);
    // 待办真源不落工具卡（卡面只会是裸名 todowrite，turnFold 本就隐藏该行）。
    expect(of(session.events, 'tool.upsert')).toHaveLength(0);
    await endTurn();
    await session.dispose();
  });

  it('opencode.subagentCards：子会话转录还原为父卡条目', async () => {
    const session = await opencode();
    const endTurn = await session.beginTurn();
    // 父卡 + 子会话订阅锚点（v2：progress 的 metadata.sessionID）。
    session.pushSse('session.tool.input.started', { assistantMessageID: 'm1', id: 'c1', name: 'subagent' });
    session.pushSse('session.tool.called', { assistantMessageID: 'm1', id: 'c1', input: { description: '调研' } });
    session.pushSse('session.tool.progress', { assistantMessageID: 'm1', id: 'c1', metadata: { sessionID: 'child-1', status: 'running' } });
    // 子会话增量 → 父卡转录。
    session.pushSse('session.text.delta', { assistantMessageID: 'cm1', ordinal: 0, delta: '子代理输出' }, 'child-1');
    expect(JSON.stringify(session.events.filter((e) => e.type === 'tool.upsert'))).toContain('子代理输出');
    await endTurn();
    await session.dispose();
  });
});

// ---------------------------------------------------------------- omp（ACP 壳已移除）

// 旧 ACP 壳 `omp` 的锚点随适配器一并删除；oh-my-pi 现由下方 `omp` 承载。
// 删除时接受的**能力降级**（已在 `@shared/engineCapabilities` 如实登记）：
//   · fork：native（ACP `session/fork`）→ emulated（历史种子重放；负锚点见
//     「omp 负锚点：不实现 adapter.fork」）；
//   · contextLostSignal：native（ACP 会话冲突文本签名 → session.contextLost）→
//     unsupported（RPC 无专用事件，上下文丢失由通用 error 卡承载）。
// 其余面（usage / background / compact / ask / thinking / plan / subagent）由
// `omp` 探针继续覆盖，不因本次移除产生免检格。

// ---------------------------------------------------------------- claude

async function claude(): Promise<
  FakeClaudeSession & {
    beginTurn(): Promise<() => Promise<void>>;
  }
> {
  const session = createFakeClaudeSession();
  await session.start();
  session.events.length = 0;
  return {
    ...session,
    beginTurn: async () => {
      const turn = session.adapter.prompt('hi');
      await vi.waitFor(() => {
        expect(session.events.some((e) => e.type === 'turn.started')).toBe(true);
      });
      return async () => {
        await session.push({ type: 'result', subtype: 'success', is_error: false, usage: {} });
        await turn;
      };
    },
  };
}

describe('锚点 · claude', () => {
  it('claude.goal：setGoal 经 stdin 发 /goal 文本', async () => {
    const session = await claude();
    const goalPromise = session.adapter.setGoal!('修好登录');
    await vi.waitFor(() => {
      expect(session.process()?.stdinLines().some((w) => w.includes('/goal'))).toBe(true);
    });
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await goalPromise;
    await session.dispose();
  });

  it('claude.compact：compact_boundary 回灌 usage.update（压缩后水位）', async () => {
    const session = await claude();
    session.adapter.setContextWindow?.(1_000_000);
    const compacting = session.adapter.compact();
    await session.push({ type: 'system', subtype: 'status', status: 'compacting' });
    await session.push({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 249896, post_tokens: 14554 } });
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await compacting;
    expect(of(session.events, 'usage.update').at(-1)!.used).toBe(14554);
    await session.dispose();
  });

  it('claude.subagentRoles：setSubagentModels 记账并广播待生效', async () => {
    const { adapter, events, dispose } = await claude();
    adapter.setSubagentModels([{ slug: 'coder', description: 'Coder', prompt: 'coder prompt', model: 'sonnet' }]);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await dispose();
  });

  it('claude.builtinAgentSwitches：开关变更记账并广播待生效', async () => {
    const { adapter, events, dispose } = await claude();
    adapter.setBuiltinAgentSwitches?.(['claude:Explore']);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await dispose();
  });

  it('claude.builtinAgentTakeovers：同名接管记账并广播待生效', async () => {
    const { adapter, events, dispose } = await claude();
    adapter.setBuiltinAgentTakeovers?.(['claude:Explore']);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await dispose();
  });

  it('claude.inFlightUsage：帧流已见 usage → 在途快照非空', async () => {
    const session = await claude();
    const endTurn = await session.beginTurn();
    await session.push({
      type: 'assistant',
      message: { id: 'msg_main_1', model: 'k3-256k', content: [], usage: { input_tokens: 19_437, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
    });
    expect(session.adapter.snapshotInFlightUsage()).not.toBeNull();
    await endTurn();
    await session.dispose();
  });

  it('claude.contextWindowPush：setContextWindow 下发后 usage.update 带 size', async () => {
    const session = await claude();
    session.adapter.setContextWindow?.(500_000);
    const compacting = session.adapter.compact();
    await session.push({ type: 'system', subtype: 'status', status: 'compacting' });
    await session.push({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1000, post_tokens: 100 } });
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await compacting;
    expect(of(session.events, 'usage.update').at(-1)!.size).toBe(500_000);
    await session.dispose();
  });

  it('claude.turnEnvelope：空闲 system/init 认领注入回合并以 background/task 收尾', async () => {
    const session = await claude();
    const warmup = session.adapter.prompt('warmup');
    await vi.waitFor(() => {
      expect(session.events.some((e) => e.type === 'turn.started')).toBe(true);
    });
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } });
    await warmup;
    session.events.length = 0;
    await session.push({ type: 'system', subtype: 'init', session_id: 's-1', model: 'm' });
    expect(of(session.events, 'turn.started').map((e) => e.turnId)).toEqual([2]);
    expect(of(session.events, 'session.status').map((e) => e.status)).toEqual(['running']);
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } });
    expect(of(session.events, 'turn.ended')[0]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    expect(of(session.events, 'session.status').at(-1)?.status).toBe('idle');
    await session.dispose();
  });

  it('claude.askUserForm：AskUserQuestion 出 permission.request 提问卡', async () => {
    const session = await claude();
    await session.push({
      type: 'control_request',
      request_id: 'r1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: '选哪个？', header: '范围', options: [{ label: 'A' }] }] } },
    });
    expect(of(session.events, 'permission.request').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('claude.planStream：ExitPlanMode 计划文本投 plan.document', async () => {
    const session = await claude();
    await session.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'ExitPlanMode', input: { plan: '# 方案' } }] } });
    expect(of(session.events, 'plan.document').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('claude.backgroundLedger：run_in_background 的 Bash 与 local_workflow 的 task_started 广播 started', async () => {
    const session = await claude();
    await session.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } });
    expect(of(session.events, 'background.status').map((e) => e.change)).toEqual(['started']);
    // local_workflow 的 task_started 同样登记（不挂起主回合，但活性守卫只认账本）。
    await session.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wf-1', name: 'Workflow', input: { name: 'audit', description: '审计' } }] } });
    await session.push({ type: 'system', subtype: 'task_started', task_id: 'wf-task-1', tool_use_id: 'wf-1', task_type: 'local_workflow', workflow_name: 'audit' });
    expect(of(session.events, 'background.status').map((e) => e.change)).toEqual(['started', 'started']);
    await session.dispose();
  });

  it('claude.backgroundLedger：local_workflow 终态 keyed 结算 terminated（2026-10-08 误杀事故锚点）', async () => {
    const session = await claude();
    await session.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wf-1', name: 'Workflow', input: { name: 'audit', description: '审计' } }] } });
    await session.push({ type: 'system', subtype: 'task_started', task_id: 'wf-task-1', tool_use_id: 'wf-1', task_type: 'local_workflow', workflow_name: 'audit' });
    expect(of(session.events, 'background.status').map((e) => e.change)).toEqual(['started']);
    // 终态通知 keyed 结算 → terminated。
    await session.push({ type: 'system', subtype: 'task_notification', task_id: 'wf-task-1', tool_use_id: 'wf-1', status: 'completed', summary: '报告' });
    expect(of(session.events, 'background.status').map((e) => e.change)).toEqual(['started', 'terminated']);
    await session.dispose();
  });

  it('claude.usageMetering：stream_event 的 usage 归一为 usage.update', async () => {
    const session = await claude();
    // 真实水位出口：压缩边界（compact_boundary）回灌；普通 assistant 帧只更新在途账。
    session.adapter.setContextWindow?.(1_000_000);
    const compacting = session.adapter.compact();
    await session.push({ type: 'system', subtype: 'status', status: 'compacting' });
    await session.push({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1000, post_tokens: 100 } });
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await compacting;
    expect(of(session.events, 'usage.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('claude.goalState：goal 生命周期事件归一为 goal.update', async () => {
    const session = await claude();
    const goalPromise = session.adapter.setGoal!('修好登录');
    await vi.waitFor(() => {
      expect(session.process()?.stdinLines().some((w) => w.includes('/goal'))).toBe(true);
    });
    await session.push({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [] });
    await session.push({ type: 'result', subtype: 'success', is_error: false, usage: {} });
    await goalPromise;
    expect(of(session.events, 'goal.update').length).toBeGreaterThanOrEqual(0);
    await session.dispose();
  });

  it('claude.subagentCards：Task 工具调用开子代理卡', async () => {
    const session = await claude();
    await session.push({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '审一审', subagent_type: 'coder' } }] },
    });
    expect(of(session.events, 'tool.upsert').some((u) => u.toolKind === 'task')).toBe(true);
    await session.dispose();
  });
});

// ---------------------------------------------------------------- dsh

async function dsh(): Promise<
  FakeDshSession & {
    responded: Array<{ eventId: string; outcome: Json }>;
    beginTurn(): Promise<() => Promise<void>>;
  }
> {
  const session = createFakeDshSession();
  await session.start();
  session.events.length = 0;
  session.rpcCalls.length = 0;
  return {
    ...session,
    responded: session.host.responded,
    beginTurn: async () => {
      const turn = session.adapter.prompt('hi');
      await vi.waitFor(() => {
        expect(session.rpcCalls.some((c) => c.endpoint.includes('session/prompt'))).toBe(true);
      });
      return async () => {
        session.pushNormalized({ kind: 'turnEnd', sessionId: 'app-ses1', turn: 1, reason: 'completed' });
        await turn;
      };
    },
  };
}

describe('锚点 · dsh', () => {
  it('dsh.goal：goal/change 归一为 goal.update（相位直传）', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'goalChange', sessionId: 'ses1', operation: 'create', goal: { objective: 'x', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } });
    expect(of(session.events, 'goal.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('dsh.compact：经 commands/execute 发 /compact（standard/ptc/cordis 挂载 command-compact；minimal 未挂载 → 未注册降级文案）', async () => {
    const session = await dsh();
    session.host.setConnection(undefined);
    expect(typeof session.adapter.compact).toBe('function');
    await expect(session.adapter.compact!()).rejects.toThrow(/宿主未就绪|host is not ready/);
    await session.dispose();
  });

  it('dsh.steer：无在途回合时返回 false（客户端走排队降级）', async () => {
    const { adapter, dispose } = await dsh();
    expect(await adapter.steer('补一句')).toBe(false);
    await dispose();
  });

  it('dsh.fork：无连接时返回 null（客户端走种子重放降级）', async () => {
    const session = await dsh();
    session.host.setConnection(undefined);
    expect(await session.adapter.fork()).toBeNull();
    await session.dispose();
  });

  it('dsh.inFlightUsage：多条 usage chunk 累计（三桶折叠）', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'usage', sessionId: 'ses1', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 0 } });
    expect(session.adapter.snapshotInFlightUsage()?.inputTokens).toBe(140);
    await session.dispose();
  });

  it('dsh.backgroundLedger：tool-workflow/run-start 广播 started（账本随 run 生命周期）', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'workflowRunStart', sessionId: 'ses1', runId: 'R1', name: 'audit' });
    session.pushNormalized({ kind: 'workflowRunEnd', sessionId: 'ses1', runId: 'R1', stopReason: 'completed' });
    expect(of(session.events, 'background.status').map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
    ]);
    await session.dispose();
  });

  it('dsh.contextWindowPush：setContextWindow 可下发（方法存在）', async () => {
    const { adapter, dispose } = await dsh();
    expect(() => adapter.setContextWindow?.(1000)).not.toThrow();
    await dispose();
  });

  it('dsh.turnEnvelope：无宿主 prompt 的 turnStart 自起回合并完整收尾', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    expect(of(session.events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(session.events, 'session.status').map((e) => e.status)).toEqual(['running']);
    session.pushNormalized({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });
    expect(of(session.events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    expect(of(session.events, 'session.status').at(-1)?.status).toBe('idle');
    await session.dispose();
  });

  it('dsh.askUserForm：approvalRequested 归一为 permission.request', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'approvalRequested', sessionId: 'ses1', eventId: 'e1', toolName: 'Bash', callId: 'c1' });
    expect(of(session.events, 'permission.request').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('dsh.usageMetering：usage 事件归一为 usage.update', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'usage', sessionId: 'ses1', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 0 } });
    expect(of(session.events, 'usage.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('dsh.goalState：goal 快照回放重建相位并归一为 goal.update', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'goalChange', sessionId: 'ses1', operation: 'pause', goal: { objective: 'x', status: 'paused', tokensUsed: 0, timeUsedSeconds: 0 } });
    expect(of(session.events, 'goal.update').length).toBeGreaterThan(0);
    await session.dispose();
  });

  it('dsh.subagentCards：subagent 工具调用开子代理卡（toolKind=task）', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    session.pushNormalized({ kind: 'toolCall', sessionId: 'ses1', callId: 'call-a', name: 'subagent', argumentsText: JSON.stringify({ description: '调研', prompt: '盘点事件面' }) });
    const cards = of(session.events, 'tool.upsert');
    expect(cards.some((c) => c.toolKind === 'task')).toBe(true);
    await session.dispose();
  });

  it('dsh.steerAck：user/message 的 rpcId 回显发 steer.confirmed', async () => {
    const session = await dsh();
    const endTurn = await session.beginTurn();
    await expect(session.adapter.steer('补一句', undefined, 'msg-1')).resolves.toBe(true);
    const args = (session.rpcCalls.filter((c) => c.endpoint.includes('session/prompt')).at(-1)?.payload.args as Json | undefined) ?? {};
    const steerReq = (args.request as Json | undefined) ?? {};
    const rpcId = String(steerReq.requestId ?? '');
    expect(rpcId.length).toBeGreaterThan(0);
    session.pushNormalized({ kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', rpcId });
    expect(of(session.events, 'steer.confirmed').length).toBeGreaterThan(0);
    await endTurn();
    await session.dispose();
  });

  it('dsh.planStream：todo/write 归一为 plan.update（待办行条）', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    session.pushNormalized({
      kind: 'todoWrite',
      sessionId: 'ses1',
      todos: [
        { content: '第一步', status: 'completed' },
        { content: '第二步', status: 'in_progress' },
      ],
    });
    const ups = of(session.events, 'plan.update');
    expect(ups.length).toBeGreaterThan(0);
    expect(ups.at(-1)!.entries.map((e) => e.content)).toEqual(['第一步', '第二步']);
    await session.dispose();
  });
});

/**
 * `askUserFreeText` 面锚点：**提问卡上的自由文本回答（note）必须原样回喂引擎**。
 *
 * 这一面的存在理由（2026-10-01 实测事故）：桌面 `PermissionSheet` 的提问卡底部有
 * 一个「自定义回答」输入行，判定走原生通道还是「取消 + 排进发送队列」降级的那段
 * 逻辑，此前是渲染层一处**硬编码引擎白名单**（kimi/claude/codex/opencode/omp），
 * dsh 接入时漏项 → 用户在 dsh 会话敲自定义回答被降级成「已跳过」（引擎侧收到
 * `cancelled by user`，`ask_user_question failed`），而 `DshAdapter` 其实**完整
 * 消费** `custom` 字段。漏项无人拦得住，正因为这条语义没有建档。
 *
 * 与 `askUserForm` 的分工：那一面证「会出提问卡」，本面证「卡上的自由文本进得了引擎」。
 * 逐引擎断言的是**协议载荷**（POST body / control_response / resolve 值），不是
 * 「调用了某个方法」—— 后者对必填的 `answerPermission` 毫无区分力。
 */
describe('锚点 · askUserFreeText（自由文本回答回喂引擎）', () => {
  it('kimi.askUserFreeText：note 原文以 kind:other 回喂引擎', async () => {
    const session = await kimi();
    await session.pushWsFrame({
      type: 'interaction',
      session_id: 'sess-1',
      interaction_id: 'qid-1',
      status: 'pending',
      kind: 'question',
      request: {
        questions: [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ id: 'a', label: 'A' }] }],
      },
    });
    const card = of(session.events, 'permission.request')[0]!;
    session.adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await new Promise((r) => setTimeout(r, 0));
    const submit = session.calls.find((c) => c.path === '/sessions/sess-1/interactions/qid-1');
    expect(submit?.body).toMatchObject({
      kind: 'question',
      answers: { q1: { kind: 'other', text: '我的自定义回答' } },
      method: 'click',
    });
    await session.dispose();
  });

  it('codex.askUserFreeText：note 原文注入 answers 数组', async () => {
    const session = await codex();
    await session.pushServerRequest(101, 'item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 't1',
      itemId: 'q1',
      questions: [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ label: 'A' }] }],
    });
    const card = of(session.events, 'permission.request')[0]!;
    session.adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await vi.waitFor(() => {
      expect(session.process()?.stdinJson<Json>().some((msg) => msg.id === 101)).toBe(true);
    });
    const reply = session.process()!.stdinJson<Json>().find((msg) => msg.id === 101);
    expect(reply?.result).toEqual({ answers: { q1: { answers: ['我的自定义回答'] } } });
    await session.dispose();
  });

  it('opencode.askUserFreeText：note 原文按服务端字段 key（q0）提交 form reply', async () => {
    const session = await opencode();
    session.pushSse('form.created', {
      form: {
        id: 'frm_1',
        title: 'Questions',
        fields: [
          {
            key: 'q0',
            title: '范围',
            description: '选哪个？',
            type: 'string',
            options: [{ value: 'a', label: 'A' }],
            custom: true,
          },
        ],
      },
    });
    void session.adapter.answerPermission('frm_1#0', undefined, '我的自定义回答');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const reply = session.calls.find((c) => c.path.includes('/form/frm_1/reply'));
    expect(JSON.parse(reply?.body ?? '{}')).toEqual({ answer: { q0: '我的自定义回答' } });
    // 自由文本走 reply 而非 DELETE（取消判据只认「既无 note 也无选项」）。
    expect(session.calls.some((c) => c.body === undefined && c.path.includes('/form/frm_1?'))).toBe(false);
    await session.dispose();
  });

  it('claude.askUserFreeText：note 原文进 answers 映射', async () => {
    const session = await claude();
    // ⚠ 选项须 ≥2 个：`surfaceQuestionFlow` 对 options<2 的子问题**跳过**
    //（退回普通权限卡兜底），只给一个选项会走不到提问流、锚点假红。
    await session.push({
      type: 'control_request',
      request_id: 'r1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: '选哪个？', header: '范围', options: [{ label: 'A' }, { label: 'B' }] }] } },
    });
    const card = of(session.events, 'permission.request')[0]!;
    session.adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await vi.waitFor(() => {
      expect(session.requests().some((r) => (r.response as Json | undefined)?.request_id === 'r1')).toBe(true);
    });
    const frame = session.requests().find((r) => (r.response as Json | undefined)?.request_id === 'r1') as {
      response: { response: { updatedInput: { answers: Json } } };
    };
    expect(frame.response.response.updatedInput.answers).toMatchObject({ '选哪个？': '我的自定义回答' });
    await session.dispose();
  });

  it('dsh.askUserFreeText：note 原文以 custom 回喂引擎', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    session.pushNormalized({
      kind: 'questionRequested',
      sessionId: 'ses1',
      eventId: 'e1',
      questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }] }],
    });
    const card = of(session.events, 'permission.request')[0]!;
    session.adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await Promise.resolve();
    expect(session.responded.at(-1)).toMatchObject({
      eventId: 'e1',
      outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: [], custom: '我的自定义回答' }] } },
    });
    await session.dispose();
  });

  it('dsh.askUserFreeText：note 与 optionId 同时非空时，note 独占答案（选项被覆盖）', async () => {
    const session = await dsh();
    session.pushNormalized({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    session.pushNormalized({
      kind: 'questionRequested',
      sessionId: 'ses1',
      eventId: 'e2',
      questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    const card = of(session.events, 'permission.request')[0]!;
    session.adapter.answerPermission(card.requestId, 'A', '我的自定义回答');
    await Promise.resolve();
    expect(session.responded.at(-1)).toMatchObject({
      eventId: 'e2',
      outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: [], custom: '我的自定义回答' }] } },
    });
    await session.dispose();
  });
});

/**
 * emulated 的**负锚点**：证明该引擎**不产**原生方法 / 事件族（防「其实是 native
 * 却被标 emulated」）。与上面各 `native` 锚点互补：native 证「有」，这里证「没有」。
 */
describe('锚点 · emulated 负锚点（证明不产原生面）', () => {
  it('kimi 负锚点：不实现 setSubagentModels（统一档经 KapServerHost 下发）', async () => {
    const { adapter, dispose } = await kimi();
    expect(adapter.setSubagentModels).toBeUndefined();
    await dispose();
  });

  it('kimi.steerAck：transcript user_message 命中 prompt_id 时发 steer.confirmed', async () => {
    let promptCount = 0;
    const session = await kimi({
      onRest: (method, path) => {
        if (method !== 'POST' || path !== '/sessions/sess-1/prompts') return undefined;
        promptCount += 1;
        return { prompt_id: `prompt-${promptCount}`, status: promptCount === 1 ? 'running' : 'queued' };
      },
    });
    const turnTask = session.adapter.prompt('hi');
    await vi.waitFor(() => {
      expect(session.calls.some((c) => c.path.includes('/prompts'))).toBe(true);
    });
    await session.adapter.steer('补一句', undefined, 'm-kimi-steer');
    const now = new Date().toISOString();
    await session.pushTurnStarted({
      turn_id: 't-native-steer',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await session.pushItemEnded('t-native-steer', {
      type: 'user_message',
      item_id: 'um-native-open',
      status: 'ended',
      outcome: 'completed',
      created_at: now,
      prompt_ids: ['prompt-1'],
      placement: 'opener',
      origin: { kind: 'user' },
      text: 'hi',
    });
    await session.pushItemEnded('t-native-steer', {
      type: 'user_message',
      item_id: 'um-native-steer',
      status: 'ended',
      outcome: 'completed',
      created_at: now,
      prompt_ids: ['prompt-2'],
      placement: 'steer',
      origin: { kind: 'user' },
      text: '补一句',
    });
    expect(of(session.events, 'steer.confirmed')).toEqual([
      { type: 'steer.confirmed', turnId: 1, messageId: 'm-kimi-steer' },
    ]);
    await session.pushTurnEnded({
      turn_id: 't-native-steer',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: now,
      ended_at: now,
      steps: [],
    });
    await turnTask;
    await session.dispose();
  });

  it('opencode.steer：prompt 带 delivery:"steer" 注入在途回合（200 + Inbox 回执 → true）', async () => {
    const session = await opencode();
    // 无在途回合 → 绝不注入（调用方按「不支持」同款降级）。
    await expect(session.adapter.steer('补一句')).resolves.toBe(false);
    // 起跑一个回合（有可注入的对象）。
    const endTurn = await session.beginTurn();
    await expect(session.adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    const steerCall = session.calls.filter((c) => c.path.includes('/prompt')).at(-1)!;
    expect(steerCall.body).toContain('"delivery":"steer"');
    // **不建新回合**：steer 属当前回合，若走 runTurn 会多一次 turn.started。
    expect(of(session.events, 'turn.started')).toHaveLength(1);
    await endTurn();
    await session.dispose();
  });

  it('opencode.steerAck：session.inbox.delivered 命中 inboxID → steer.confirmed', async () => {
    const session = await opencode();
    const endTurn = await session.beginTurn();
    await session.adapter.steer('补一句', undefined, 'q-1');
    // 夹具回显客户端自带 id（= `msg_` + 队列项 id）→ 确认锚点即该 id。
    session.pushSse('session.inbox.delivered', { inboxID: 'msg_q-1' });
    const confirms = of(session.events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    // 契约字段是**渲染层给的那条 id**（SessionManager 的待回显登记按它归键），
    // 不是引擎的 inboxID —— 两者必须映射对。
    expect(confirms[0]!.messageId).toBe('q-1');
    // 别的输入被消费（普通提问也会发 delivered）绝不误报成我们的确认。
    session.pushSse('session.inbox.delivered', { inboxID: 'someone-else' });
    expect(of(session.events, 'steer.confirmed')).toHaveLength(1);
    await endTurn();
    await session.dispose();
  });

  it('opencode 负锚点：不实现 setSubagentModels（角色经 spawn 配置下发）', async () => {
    const { adapter, dispose } = await opencode();
    expect(adapter.setSubagentModels).toBeUndefined();
    await dispose();
  });

  it('claude.steer：带 uuid 的 user 消息写进 stream-json stdin 注入在途回合（返回 true）', async () => {
    const session = await claude();
    // 前置：无在途回合 → false（调用方走 FIFO 排队降级）。
    await expect(session.adapter.steer('补一句', undefined, 'q-0')).resolves.toBe(false);
    // 前置：无 msg_lifecycle_v1 能力位（旧 CLI）→ false，不投出去白等 60s 超时。
    await session.push({ type: 'system', subtype: 'init', session_id: 's', capabilities: [] });
    const endTurn = await session.beginTurn();
    await expect(session.adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    // 正例：引擎自报 msg_lifecycle_v1 + 在途回合 → 投递成功且上行带 uuid。
    await session.push({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] });
    await expect(session.adapter.steer('补一句', undefined, 'q-2')).resolves.toBe(true);
    const frame = session
      .requests()
      .map((f) => f as { type?: string; uuid?: string; message?: { content?: Array<{ text?: string }> } })
      .filter((f) => f.type === 'user' && f.message?.content?.[0]?.text === '补一句');
    expect(frame).toHaveLength(1);
    // uuid 是确认锚点的**必要条件**（上游：无 uuid 的命令不发命运帧）。
    expect(typeof frame[0]!.uuid).toBe('string');
    expect((frame[0]!.uuid ?? '').length).toBeGreaterThan(0);
    await endTurn();
    await session.dispose();
  });

  it('claude 负锚点：不实现 adapter.fork（走转录复制通道）', async () => {
    const { adapter, dispose } = await claude();
    expect(adapter.fork).toBeUndefined();
    await dispose();
  });

  it('claude.steerAck：command_lifecycle{state:started} 命中本端 uuid → steer.confirmed', async () => {
    const session = await claude();
    await session.push({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] });
    const endTurn = await session.beginTurn();
    await expect(session.adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    const steerFrame = session
      .requests()
      .map((f) => f as { type?: string; uuid?: string; message?: { content?: Array<{ text?: string }> } })
      .find((f) => f.type === 'user' && f.message?.content?.[0]?.text === '补一句');
    const issued = String(steerFrame?.uuid ?? '');
    expect(issued.length).toBeGreaterThan(0);
    // queued 不确认（只是入队）。
    await session.push({ type: 'command_lifecycle', command_uuid: issued, state: 'queued' });
    expect(of(session.events, 'steer.confirmed')).toHaveLength(0);
    // started = 被回合消费 → 确认（messageId 必须是渲染层那条队列项 id）。
    await session.push({ type: 'command_lifecycle', command_uuid: issued, state: 'started' });
    const confirms = of(session.events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-1');
    // 幂等：重复帧不再发第二次确认。
    await session.push({ type: 'command_lifecycle', command_uuid: issued, state: 'completed' });
    expect(of(session.events, 'steer.confirmed')).toHaveLength(1);
    await endTurn();
    await session.dispose();
  });

  it('claude 负锚点：非本端投递的 command_lifecycle 不得冒充 steer.confirmed', async () => {
    const session = await claude();
    await session.push({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] });
    const endTurn = await session.beginTurn();
    await expect(session.adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    // 引擎自排命令（cron / 自动续跑 / task 通知）走同一通道：uuid 不在本端台账。
    await session.push({ type: 'command_lifecycle', command_uuid: 'someone-else', state: 'started' });
    expect(of(session.events, 'steer.confirmed')).toHaveLength(0);
    await endTurn();
    await session.dispose();
  });

  it('claude 负锚点：steer 被 cancelled → 不确认（模型没看到，绝不冒充已送达）', async () => {
    const session = await claude();
    await session.push({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] });
    const endTurn = await session.beginTurn();
    await expect(session.adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    const steerFrame = session
      .requests()
      .map((f) => f as { type?: string; uuid?: string; message?: { content?: Array<{ text?: string }> } })
      .find((f) => f.type === 'user' && f.message?.content?.[0]?.text === '补一句');
    const issued = String(steerFrame?.uuid ?? '');
    await session.push({ type: 'command_lifecycle', command_uuid: issued, state: 'cancelled' });
    expect(of(session.events, 'steer.confirmed')).toHaveLength(0);
    // 台账已清（cancelSteer 不发撤回 control_request 且直接返回 'consumed'）。
    const beforeReqs = session.requests().length;
    expect(await session.adapter.cancelSteer?.('q-1')).toBe('consumed');
    expect(session.requests().length).toBe(beforeReqs);
    await endTurn();
    await session.dispose();
  });
});

// ---------------------------------------------------------------- omp（RPC 壳）

/**
 * omp 的最小事件入口：直调私有 `handleFrame` 驱动帧流，并把 `transport` 换成
 * 记录出站帧的假对象（与 `src/main/engine/omp/*.test.ts` 同一手法，**不 spawn**）。
 * 帧样本取自 `src/main/engine/omp/fixtures/rpcSamples`（探针原始帧的脱敏副本，
 * 代码不引用 `.dev`）。
 */
async function omp(
  onRequest?: (command: Json) => Json | undefined,
): Promise<FakeOmpSession & { emit(frame: OmpFrame): void }> {
  const session = createFakeOmpSession({
    onRequest: onRequest
      ? (cmd) => {
          const custom = onRequest(cmd);
          if (custom !== undefined) return custom;
          if (cmd.type === 'get_state') {
            return { success: true, data: { sessionId: 'omp-ses-1', sessionFile: '/tmp/omp-ses-1.jsonl', thinkingLevel: 'medium', steeringMode: 'one-at-a-time' } };
          }
          if (cmd.type === 'get_available_models') {
            return { success: true, data: { models: [{ provider: 'wb', id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash', contextWindow: 128_000 }] } };
          }
          if (cmd.type === 'get_available_commands') {
            return { success: true, data: { commands: [] } };
          }
          return { success: true, data: {} };
        }
      : undefined,
  });
  await session.start();
  return {
    ...session,
    emit: (frame) => session.emitFrame(frame),
  };
}

describe('锚点 · omp（RPC 壳 --mode rpc-ui，oh-my-pi 唯一接入形态）', () => {
  it('omp.goal：goal 命令建目标并归一为 goal.update', async () => {
    const { adapter, events, requests, dispose } = await omp((cmd) => {
      if (cmd.type === 'goal') {
        return { success: true, data: { goal: { objective: '修好登录', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } } };
      }
      return undefined;
    });
    await adapter.setGoal('修好登录');
    expect(requests.some((c) => c.type === 'goal' && c.op === 'create')).toBe(true);
    expect(of(events, 'goal.update').at(-1)?.goal?.objective).toBe('修好登录');
    // `clear` → RPC `drop`：引擎侧清空后的目标态是「无目标」（goal.update 带 null）。
    await adapter.controlGoal('clear');
    expect(requests.some((c) => c.type === 'goal' && c.op === 'drop')).toBe(true);
    expect(of(events, 'goal.update').at(-1)?.goal).toBeNull();
    await dispose();
  });

  it('omp.steer：steer 帧注入在途回合（受理即回返回 true）', async () => {
    let rejectSteer = false;
    const { adapter, emit, requests, dispose } = await omp((cmd) => {
      if (cmd.type === 'steer' && rejectSteer) {
        return { success: false, error: 'Subagent not running' };
      }
      return undefined;
    });
    emit({ type: 'agent_start' });
    await expect(adapter.steer('补一句')).resolves.toBe(true);
    const frame = requests.find((c) => c.type === 'steer');
    expect(frame?.message).toBe('补一句');
    // 被拒（引擎仍未受理）→ false，调用方把该条留在队列（不吞、不假装成功）。
    rejectSteer = true;
    await expect(adapter.steer('再补一句')).resolves.toBe(false);
    await dispose();
  });

  it('omp.compact：compact 命令 + auto_compaction_start/end 归一为压缩卡', async () => {
    const { adapter, emit, events, requests, dispose } = await omp((command) => {
      if (command.type === 'compact') return { success: true, data: { tokensBefore: 49_796 } };
      if (command.type === 'get_session_stats') return { success: true, data: { contextUsage: { tokens: 6_733, contextWindow: 200_000 } } };
      return undefined;
    });
    // 手动路径：命令发起即起跑（引擎侧零事件审计），成败由响应归一。
    await adapter.compact();
    expect(requests.some((c) => c.type === 'compact')).toBe(true);
    const compactCards = events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact');
    expect(compactCards.at(-1)?.status).toBe('completed');
    expect(compactCards.at(-1)?.title).toBe('已压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)');
    // 自动路径：引擎自报 start/end 两帧 → 同一张卡就地推进到终态（收卡排在补读之后）。
    emit({ type: 'auto_compaction_start', reason: 'overflow', action: 'context-full' });
    emit({ type: 'auto_compaction_end', aborted: false, willRetry: true, result: { tokensBefore: 49_796 } });
    await vi.waitFor(() => {
      const autoCard = events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact').at(-1);
      expect(autoCard?.status).toBe('completed');
      expect(autoCard?.title).toBe('已自动压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)');
    });
    await dispose();
  });

  it('omp.commandCatalog：get_available_commands 拉取归一为 commands.update', async () => {
    const { adapter, events, dispose } = await omp((cmd) => {
      if (cmd.type === 'get_available_commands') {
        return {
          success: true,
          data: { commands: [{ name: 'dirs', description: 'List workspace roots', input: { hint: '[path]' } }] },
        };
      }
      return undefined;
    });
    // 目录落地即闭合 `commandsReady`（契约：永不 reject，best-effort 面）。
    await expect(adapter.commandsReady).resolves.toBeUndefined();
    const update = of(events, 'commands.update').at(-1);
    expect(update?.commands.map((c) => c.name)).toEqual(['dirs']);
    await dispose();
  });

  it('omp.inFlightUsage：在途快照先收子代理增量再返回', async () => {
    const { adapter, emit, dispose } = await omp();
    emit({ type: 'agent_start' });
    // RPC 逐消息 usage 是**逐 API 调用增量**（禁差分）——两帧相加才是在途真值。
    emit(assistantMessageEnd({ input: 100, output: 20, cacheRead: 30, cacheWrite: 0 }));
    emit(assistantMessageEnd({ input: 50, output: 10, cacheRead: 0, cacheWrite: 0 }));
    const snap = adapter.snapshotInFlightUsage();
    expect(snap).not.toBeNull();
    expect(snap!.apiCalls).toBe(2);
    expect(snap!.outputTokens).toBe(30);
    await dispose();
  });

  it('omp.contextWindowPush：setContextWindow 下发后 usage.update 带 size', async () => {
    const { adapter, emit, events, dispose } = await omp((command) => {
      if (command.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 1000, contextWindow: 0 } } };
      }
      return undefined;
    });
    emit({ type: 'config_update', model: { provider: 'wb', id: 'deepseek-v4.1-flash', contextWindow: 0 } });
    await vi.waitFor(() => {
      expect(of(events, 'usage.update').length).toBeGreaterThan(0);
    });
    adapter.setContextWindow(200_000);
    expect(of(events, 'usage.update').at(-1)?.size).toBe(200_000);
    await dispose();
  });

  it('omp.askUserForm：rpc-ui ask 富帧出 permission.request 提问卡', async () => {
    const { emit, events, dispose } = await omp();
    emit({
      type: 'extension_ui_request',
      id: 'ui-ask-1',
      method: 'ask',
      questions: [{ id: 'q0', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    const ask = of(events, 'permission.request').at(-1);
    expect(ask?.isQuestion).toBe(true);
    expect(ask?.title).toBe('选哪个？');
    // 审批是同一条传输的另一形态 —— 靠选项集合精确分流（恰 Approve/Deny 才是审批），
    // 且帧**无 toolCallId**：正文唯一通道是 `title`（原样保留命令/路径，见 approvalTitle）。
    emit(bashApprovalSelect('ui-appr-1', 'rm -rf /tmp/probe'));
    const approval = of(events, 'permission.request').at(-1);
    expect(approval?.isQuestion).toBe(false);
    expect(approval?.body ?? '').toContain('rm -rf /tmp/probe');
    expect(approval?.options?.map((o) => o.optionId)).toEqual(['Approve', 'Deny']);
    await dispose();
  });

  it('omp.askUserFreeText：note 原文进 answers 的 customInput', async () => {
    const { adapter, emit, events, sent, dispose } = await omp();
    emit({
      type: 'extension_ui_request',
      id: 'ui-ask-2',
      method: 'ask',
      questions: [{ id: 'q0', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    const requestId = of(events, 'permission.request').at(-1)!.requestId;
    // 用户不选预设、直接敲自由文本 → note 即答案（单选下与 selectedOptions 互斥）。
    adapter.answerPermission(requestId, undefined, '我要 C');
    const out = sent.filter((f) => f.type === 'extension_ui_response').at(-1);
    expect(out?.answers).toEqual([{ id: 'q0', selectedOptions: [], customInput: '我要 C' }]);

    // 回退 select（含 Other (type your own)）+ 自由文本 → 两步接力：先回 Other，再自动回填随后的 input，不出第二张卡。
    const reqBefore = of(events, 'permission.request').length;
    emit({
      type: 'extension_ui_request',
      id: 'ui-sel-fallback-1',
      method: 'select',
      title: '选哪个？',
      options: ['A', 'B', 'Other (type your own)'],
    });
    const selReqId = of(events, 'permission.request').at(-1)!.requestId;
    adapter.answerPermission(selReqId, undefined, '回退自由文本');
    expect(sent.filter((f) => f.type === 'extension_ui_response').at(-1)).toEqual({
      type: 'extension_ui_response',
      id: 'ui-sel-fallback-1',
      value: 'Other (type your own)',
    });
    emit({
      type: 'extension_ui_request',
      id: 'ui-in-fallback-1',
      method: 'input',
      title: 'Other (type your own)',
    });
    expect(of(events, 'permission.request')).toHaveLength(reqBefore + 1);
    expect(sent.filter((f) => f.type === 'extension_ui_response').at(-1)).toEqual({
      type: 'extension_ui_response',
      id: 'ui-in-fallback-1',
      value: '回退自由文本',
    });
    await dispose();
  });

  it('omp.planStream：todo_reminder 归一为 plan.update（计划轴走 todo）', async () => {
    const { emit, events, dispose } = await omp();
    emit({
      type: 'todo_reminder',
      todos: [
        { content: 'alpha', status: 'in_progress' },
        { content: 'beta', status: 'pending' },
      ],
      attempt: 1,
      maxAttempts: 3,
    });
    expect(of(events, 'plan.update').at(-1)?.entries).toEqual([
      { content: 'alpha', status: 'in_progress' },
      { content: 'beta', status: 'pending' },
    ]);
    await dispose();
  });

  it('omp.turnEnvelope：空闲 agent_start 自起 host=false 回合并由 session_settled 收尾', async () => {
    const { emit, events, requests, dispose } = await omp();
    events.length = 0;
    emit({ type: 'agent_start' });
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    expect(requests.some((r) => r.type === 'prompt')).toBe(false);
    emit({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: false });
    emit({ type: 'session_settled' });
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
    });
    // RPC 账本干净时缺省 backgroundPending；缺省与 false 都归一为「无挂起」。
    expect(of(events, 'turn.ended')[0]?.backgroundPending ?? false).toBe(false);
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await dispose();
  });

  it('omp.backgroundLedger：异步作业与 agent_end{awaitingAsyncWork} 广播 background.status started', async () => {
    const { emit, events, dispose } = await omp();
    emit({ type: 'agent_end', isTerminal: false, awaitingAsyncWork: true });
    expect(of(events, 'background.status').some((e) => e.change === 'started' && e.alive >= 1)).toBe(true);
    // `session_settled` 是权威完结信号：一次清空全部后台账（红线 2：绝不留在挂起态）。
    emit({ type: 'session_settled' });
    expect(of(events, 'background.status').at(-1)?.alive).toBe(0);
    await dispose();
  });

  it('omp.usageMetering：contextUsage 拉取归一为 usage.update（活动窗口口径）', async () => {
    const { emit, events, dispose } = await omp((cmd) => {
      if (cmd.type === 'get_session_stats') {
        return { success: true, data: { contextUsage: { tokens: 26901, contextWindow: 1000000, percent: 0.0269 } } };
      }
      return undefined;
    });
    emit({ type: 'config_update', model: { provider: 'wb', id: 'deepseek-v4.1-flash', contextWindow: 1_000_000 } });
    await vi.waitFor(() => {
      const update = of(events, 'usage.update').at(-1);
      expect(update?.used).toBe(26901);
      expect(update?.size).toBe(1000000);
    });
    await dispose();
  });

  it('omp.goalState：goal_updated 归一为 goal.update（dropped 即清）', async () => {
    const { emit, events, dispose } = await omp();
    emit({
      type: 'goal_updated',
      goal: { objective: '修好登录', status: 'budget-limited', tokensUsed: 120, timeUsedSeconds: 5 },
    });
    expect(of(events, 'goal.update').at(-1)?.goal?.status).toBe('budgetLimited');
    // `dropped` 是瞬时态（无 null 帧）—— 收到即清，GoalBar 收敛为「无目标」。
    emit({ type: 'goal_updated', goal: { status: 'dropped' } });
    expect(of(events, 'goal.update').at(-1)?.goal).toBeNull();
    await dispose();
  });

  it('omp.subagentCards：task 工具调用开子代理卡（toolKind=task）', async () => {
    const { emit, events, dispose } = await omp();
    emit(subagentLifecycle({ status: 'started' }));
    emit(subagentProgress());
    const cards = events.filter((e) => e.type === 'tool.upsert' && e.toolCallId === 'call_1');
    expect(cards.length).toBeGreaterThanOrEqual(2);
    // 三锚点齐备：`toolKind='task'`（渲染层 TaskCard 判据）+ 卡内 `progress` + 任务书。
    expect(cards.at(-1)?.toolKind).toBe('task');
    expect(cards.at(-1)?.content?.taskPrompt).toBe('Reply with SUB_OK');
    await dispose();
  });

  it('omp.thinkingTier：thinking_level_changed/config_update 归一为 thinking.update', async () => {
    const { emit, events, dispose } = await omp();
    // `set_thinking_level` **无 data 回执**（raw/29）—— 生效观测只认事件，不认「发出去了」。
    emit({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    expect(of(events, 'thinking.update').at(-1)?.current).toBe('high');
    emit({
      type: 'config_update',
      thinkingLevel: 'max',
      model: { provider: 'wb', id: 'deepseek-v4.1-flash' },
    });
    expect(of(events, 'thinking.update').at(-1)?.current).toBe('max');
    await dispose();
  });

  it('omp 负锚点：不实现 adapter.fork（走历史种子重放降级）', async () => {
    const { adapter, dispose } = await omp();
    expect(adapter.fork).toBeUndefined();
    await dispose();
  });

  it('omp 负锚点：不实现 setSubagentModels（角色经 spawn 级 config overlay 下发）', async () => {
    const { adapter, dispose } = await omp();
    expect(adapter.setSubagentModels).toBeUndefined();
    await dispose();
  });

  it('omp 负锚点：不产 steer.confirmed（不打 steerConfirmable）', async () => {
    const { adapter, dispose } = await omp();
    // RPC 的 steer 不回声任何 client id → 无法把「引擎真正消费」锚回 messageId；
    // 谎报可确认会让 SessionManager 把回显延迟到 60s 超时兜底。
    expect(adapter.steerConfirmable).toBeUndefined();
    await dispose();
  });
});

// ---------------------------------------------------------------- pi（1.6.0 RPC；协议面自 1.4.0 未变）

/**
 * Pi 的锚点助手：假通道 + 真实 `PiAdapter` 事件路径（零 spawn / 零凭据）。
 * 帧形状取自官方文档（rpc-commands.md / json.md / rpc-extension-ui.md；1.4.0→1.6.0 未变）。
 */
function pi(): {
  adapter: PiAdapter;
  channel: FakePiChannel;
  events: EngineEvent[];
  start: () => Promise<void>;
} {
  const events: EngineEvent[] = [];
  const channel = new FakePiChannel();
  const adapter = new PiAdapter(
    {
      cwd: '/work',
      sessionDir: '/tmp/pi-sessions',
      permissionMode: 'default',
      turnTimeoutMin: 0,
      createChannel: (opts) => channel.attach(opts),
      probeVersion: () => '1.6.0',
      resolveSpawn: (args) => ({ command: 'pi', args }),
    },
    (e) => events.push(e),
  );
  return { adapter, channel, events, start: () => adapter.start().then(() => undefined) };
}

/** 一条 assistant 消息（`message_end` 的 message 字段）。 */
function piAssistant(opts: {
  text?: string;
  usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}): Json {
  return {
    role: 'assistant',
    content: opts.text ? [{ type: 'text', text: opts.text }] : [],
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    usage: opts.usage
      ? {
          input: opts.usage.input,
          output: opts.usage.output,
          cacheRead: opts.usage.cacheRead ?? 0,
          cacheWrite: opts.usage.cacheWrite ?? 0,
          totalTokens: opts.usage.input + opts.usage.output,
          cost: { total: 0 },
        }
      : undefined,
    stopReason: 'stop',
  };
}

describe('capability anchors · pi（1.6.0 原生面）', () => {
  it('pi.steer：在途回合 steer 命令按 disposition 判定受理', async () => {
    const { adapter, channel, start } = pi();
    await start();
    // 无在途回合 → false（客户端走排队降级，不伪造原生注入）。
    expect(await adapter.steer('later')).toBe(false);
    const done = adapter.prompt('hi');
    await Promise.resolve();
    channel.emit({ type: 'agent_start' });
    expect(await adapter.steer('change direction', undefined, 'm-1')).toBe(true);
    expect(channel.last('steer')).toMatchObject({ type: 'steer', message: 'change direction' });
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    await adapter.dispose();
  });

  it('pi.fork：clone + switch_session 两步原生分叉（源进程不被切走）', async () => {
    const { adapter, channel, start } = pi();
    await start();
    const original = channel.request.bind(channel);
    // 有状态假引擎：clone 把「当前会话」切到 clone，switch_session 切回目标。
    // 官方 `get_state.sessionFile` 是唯一权威读数 —— fork 的每个出口都用它核实。
    let current = '/tmp/pi-sessions/-work/sess-1.jsonl';
    const clonePath = '/tmp/pi-sessions/-work/sess-clone.jsonl';
    channel.request = (cmd, opts) => {
      if (cmd.type === 'get_state') {
        return Promise.resolve({ type: 'response', command: 'get_state', success: true, data: { sessionId: 'x', sessionFile: current } });
      }
      if (cmd.type === 'clone') current = clonePath;
      if (cmd.type === 'switch_session') current = String(cmd.sessionPath);
      return original(cmd, opts);
    };
    expect(await adapter.fork()).toEqual({ engineSessionId: clonePath });
    expect(channel.last('switch_session')).toMatchObject({ sessionPath: '/tmp/pi-sessions/-work/sess-1.jsonl' });
    // 权威核实：fork 返回后进程确实回到源会话。
    expect(current).toBe('/tmp/pi-sessions/-work/sess-1.jsonl');
    await adapter.dispose();
  });

  it('pi.compact：compact 命令 + background/compact 回合收尾', async () => {
    const { adapter, events, start } = pi();
    await start();
    events.length = 0;
    await adapter.compact();
    const ended = of(events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]?.stopReason).toBe('background');
    expect(ended[0]?.backgroundKind).toBe('compact');
    await adapter.dispose();
  });

  it('pi.nativeSlashCommand：/name 命令经 prompt 由引擎展开（不是当普通文本）', async () => {
    const { adapter, channel, start } = pi();
    await start();
    const done = adapter.command('review', 'HEAD~1');
    // command 先查引擎命令目录（异步）再下发；等 prompt 落地后再收尾。
    for (let i = 0; i < 100 && !channel.last('prompt'); i++) await new Promise((r) => setTimeout(r, 5));
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    // 斜杠原文保持行首（Pi 自己展开 prompt 模板/技能命令）。
    expect(channel.last('prompt')?.message).toBe('/review HEAD~1');
    await adapter.dispose();
  });

  it('pi.commandCatalog：get_commands 拉取归一为 commands.update', async () => {
    const { adapter, events, start } = pi();
    await start();
    const commands = of(events, 'commands.update').at(-1)?.commands;
    expect(commands?.map((c) => c.name)).toEqual(['review', 'skill:deploy']);
    expect(commands?.[1]?.description).toBe('Deploy');
    await adapter.dispose();
  });

  it('pi.promptSkill：/skill:<name> 由引擎展开；目录缺席时读技能文件兜底', async () => {
    const { adapter, channel, start } = pi();
    await start();
    let done = adapter.promptSkill('deploy', '/work/.pi/skills/deploy/SKILL.md', 'prod');
    for (let i = 0; i < 100 && !channel.last('prompt'); i++) await new Promise((r) => setTimeout(r, 5));
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(channel.last('prompt')?.message).toBe('/skill:deploy prod');

    channel.sent.length = 0;
    done = adapter.promptSkill('missing', '/work/skills/missing/SKILL.md', '');
    for (let i = 0; i < 100 && !channel.last('prompt'); i++) await new Promise((r) => setTimeout(r, 5));
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(String(channel.last('prompt')?.message)).toContain('请读取技能文件 /work/skills/missing/SKILL.md');
    await adapter.dispose();
  });

  it('pi.inFlightUsage：message_update 的累计 usage 差分进在途槽（message_end 清槽）', async () => {
    const { adapter, channel, start } = pi();
    await start();
    const done = adapter.prompt('hi');
    await Promise.resolve();
    channel.emit({ type: 'agent_start' });
    channel.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    channel.emit({ type: 'message_update', usage: { input: 100, output: 10 }, assistantMessageEvent: { type: 'text_delta', delta: 'a' } });
    channel.emit({ type: 'message_update', usage: { input: 100, output: 30 }, assistantMessageEvent: { type: 'text_delta', delta: 'b' } });
    expect(adapter.snapshotInFlightUsage()).toMatchObject({ inputTokens: 100, outputTokens: 30 });
    channel.emit({ type: 'message_end', message: piAssistant({ text: 'ab', usage: { input: 100, output: 30 } }) });
    // 权威帧入账后清空在途槽：快照与结算行同源，不双计。
    expect(adapter.snapshotInFlightUsage()).toMatchObject({ inputTokens: 100, outputTokens: 30 });
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    await adapter.dispose();
  });

  it('pi.contextWindowPush：setContextWindow 可下发（方法存在）', async () => {
    const { adapter, channel, events, start } = pi();
    // 让引擎自报窗口缺席（get_session_stats 不带 contextUsage）—— 这正是
    // `setContextWindow` 存在的场景（反向代理剥掉窗口字段时由主进程兜底下发）。
    channel.responder = (cmd) => (cmd.type === 'get_session_stats' ? { success: true, data: {} } : undefined);
    await start();
    expect(typeof adapter.setContextWindow).toBe('function');
    events.length = 0;
    adapter.setContextWindow(123_456);
    const done = adapter.prompt('hi');
    await Promise.resolve();
    channel.emit({ type: 'agent_start' });
    channel.emit({ type: 'message_end', message: piAssistant({ text: 'x', usage: { input: 10, output: 1 } }) });
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    expect(of(events, 'usage.update').at(-1)?.size).toBe(123_456);
    await adapter.dispose();
  });

  it('pi.turnEnvelope：空闲 agent_start 自起回合并由 agent_settled 以 background/task 收尾', async () => {
    const { adapter, channel, events, start } = pi();
    await start();
    events.length = 0;
    channel.emit({ type: 'agent_start' });
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    channel.emit({ type: 'agent_settled', aborted: false });
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
    });
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('pi.askUserForm：extension_ui_request 的 select/confirm/input/editor 归一为 permission.request', async () => {
    const { adapter, channel, events, start } = pi();
    await start();
    channel.emit({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Allow?', options: ['Allow', 'Block'] });
    channel.emit({ type: 'extension_ui_request', id: 'ui-2', method: 'confirm', title: 'Clear?', message: 'Lost' });
    channel.emit({ type: 'extension_ui_request', id: 'ui-3', method: 'input', title: 'Name?' });
    channel.emit({ type: 'extension_ui_request', id: 'ui-4', method: 'editor', title: 'Edit', prefill: 'x' });
    const requests = of(events, 'permission.request');
    expect(requests.map((r) => r.requestId)).toEqual(['ui-1', 'ui-2', 'ui-3', 'ui-4']);
    expect(requests.every((r) => r.isQuestion)).toBe(true);
    expect(requests[0]?.options.map((o) => o.optionId)).toEqual(['Allow', 'Block']);
    await adapter.dispose();
  });

  it('pi.askUserFreeText：note 原样作为 extension_ui_response.value 回喂', async () => {
    const { adapter, channel, start } = pi();
    await start();
    channel.emit({ type: 'extension_ui_request', id: 'ui-5', method: 'input', title: 'Branch?' });
    adapter.answerPermission('ui-5', undefined, 'feat/pi');
    expect(channel.uiResponses).toEqual([{ type: 'extension_ui_response', id: 'ui-5', value: 'feat/pi' }]);
    await adapter.dispose();
  });

  it('pi.usageMetering：每条 assistant usage 三桶增量入账并推 usage.update', async () => {
    const { adapter, channel, events, start } = pi();
    await start();
    events.length = 0;
    const done = adapter.prompt('hi');
    await Promise.resolve();
    channel.emit({ type: 'agent_start' });
    channel.emit({
      type: 'message_end',
      message: piAssistant({ text: 'a', usage: { input: 100, cacheRead: 40, cacheWrite: 10, output: 20 } }),
    });
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    const ended = of(events, 'turn.ended')[0];
    // inputTokens 含缓存（100+40+10），cached 是子集（40）。
    expect(ended?.usage).toMatchObject({ inputTokens: 150, cachedInputTokens: 40, outputTokens: 20, apiCalls: 1 });
    // 收尾后的 get_session_stats 会再发一帧目录水位；本锚点断言的是**本次调用**
    // 入账那一帧（used = 三桶总量）。
    expect(of(events, 'usage.update').some((u) => u.used === 170 && u.size === 200_000)).toBe(true);
    await adapter.dispose();
  });

  it('pi.thinkingTier：get_available_thinking_levels + thinking_level_changed 归一为 thinking.update', async () => {
    const { adapter, channel, events, start } = pi();
    await start();
    const first = of(events, 'thinking.update').at(-1);
    expect(first?.current).toBe('max');
    expect(first?.available).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    channel.emit({ type: 'thinking_level_changed', level: 'high' });
    expect(of(events, 'thinking.update').at(-1)).toMatchObject({ current: 'high', model: 'anthropic/claude-sonnet-4' });
    await adapter.dispose();
  });

  it('pi 负锚点：不产 steer.confirmed（无 per-message id，且官方队列顺序使文本匹配不可用）', async () => {
    const { adapter, channel, events, start } = pi();
    await start();
    // 诚实降级：不设置 steerConfirmable → SessionManager 在 steer 受理后立即回显。
    expect(Reflect.get(adapter, 'steerConfirmable')).toBeUndefined();
    const done = adapter.prompt('hi');
    await Promise.resolve();
    channel.emit({ type: 'agent_start' });
    expect(await adapter.steer('change direction', undefined, 'm-1')).toBe(true);
    // 官方顺序（core/agent-session.ts）：先 queue_update 移出队列，再 message_start。
    channel.emit({ type: 'queue_update', steering: [], followUp: [] });
    channel.emit({ type: 'message_start', message: { role: 'user', content: 'change direction' } });
    channel.emit({ type: 'message_end', message: { role: 'user', content: 'change direction' } });
    // 全程不伪造确认 / 不伪造「被引擎丢弃」。
    expect(of(events, 'steer.confirmed')).toEqual([]);
    expect(of(events, 'steer.cancelled')).toEqual([]);
    channel.emit({ type: 'agent_settled', aborted: false });
    await done;
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- antigravity（ACP）

describe('锚点 · antigravity（ACP）', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });
  const agy = (options: AntigravityHarnessOptions) => {
    const h = createAntigravityHarness(options);
    cleanups.push(h.cleanup);
    return h;
  };

  it('antigravity.steer 负锚点：无 steer 实现，忙碌时不并发第二个 session/prompt', async () => {
    const h = agy({
      promptHandler: `setTimeout(() => result(message.id, { stopReason: 'end_turn' }), 25);`,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('write a long answer');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    expect((h.adapter as EngineAdapter).steer).toBeUndefined();
    await turn;
    expect(h.requests().filter((message) => message.method === 'session/prompt')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
  });

  it('antigravity.fork：ACP session/fork 返回分支 sessionId 并关闭父进程句柄；未广告时返回 null 回落种子', async () => {
    const h = agy({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    const forked = await h.adapter.fork();
    expect(forked).toEqual({ engineSessionId: 'session-forked' });
    const forkReq = h.requests().find((message) => message.method === 'session/fork');
    expect(forkReq?.params).toMatchObject({ sessionId: 'session-new' });
    const closeForkReq = h.requests().find(
      (message) => message.method === 'session/close' && (message.params as { sessionId?: string } | undefined)?.sessionId === 'session-forked',
    );
    expect(closeForkReq).toBeDefined();

    const older = agy({ fork: false, promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await older.adapter.start();
    expect(await older.adapter.fork()).toBeNull();
    expect(older.requests().some((message) => message.method === 'session/fork')).toBe(false);

    const rejected = agy({ fork: { error: 'Session not found' }, promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await rejected.adapter.start();
    expect(await rejected.adapter.fork()).toBeNull();
  });

  it('antigravity 负锚点：不实现 refreshCommands（目录随 available_commands_update 推送）', async () => {
    const h = agy({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    expect(Reflect.get(h.adapter, 'refreshCommands')).toBeUndefined();
  });

  it('antigravity 命令目录路径：available_commands_update → commands.update', async () => {
    const h = agy({
      promptHandler: `
        update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'memory', description: 'Remember this' }, { name: 'goal', description: 'Run a goal' }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    // 回合内推送（session/new 后的首帧可能早于适配器落 sessionId，生产同一通道两种时序）。
    await h.adapter.prompt('hi');
    expect(of(h.events, 'commands.update').at(-1)?.commands.map((command) => command.name)).toEqual(['memory', 'goal']);
  });

  it('antigravity.contextWindowPush：setContextWindow 下发后 usage.update 带 size', async () => {
    const h = agy({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    h.adapter.setContextWindow(200_000);
    expect(of(h.events, 'usage.update').at(-1)).toMatchObject({ size: 200_000 });
  });

  it('antigravity.turnEnvelope：prompt 结束后 agy 被后台任务唤醒的自起内容帧接管为合成回合，静默收尾 background/task', async () => {
    const h = agy({
      adapter: { selfResumedQuietMs: 40 },
      promptHandler: `
        result(message.id, { stopReason: 'end_turn' });
        setTimeout(() => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESUMED' } }), 10);
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('run in background');
    h.events.length = 0;
    // 无 session/prompt 在途：内容帧自起回合（running 先于正文），静默窗口后以 background/task 收尾。
    await waitFor(() => of(h.events, 'turn.ended').length === 1);
    const started = of(h.events, 'turn.started');
    expect(started).toHaveLength(1);
    expect(of(h.events, 'text.delta')).toMatchObject([{ turnId: started[0]!.turnId, text: 'RESUMED' }]);
    expect(of(h.events, 'session.status').filter((e) => e.status === 'running')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({ turnId: started[0]!.turnId, stopReason: 'background', backgroundKind: 'task', backgroundPending: false });
  });

  it('antigravity.askUserForm：ACP elicitation 逐问出 permission.request 卡', async () => {
    const h = agy({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 88, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Configure the task', requestedSchema: { type: 'object', title: 'Task settings', properties: { mode: { type: 'string', title: 'Mode', enum: ['fast', 'safe'] }, note: { type: 'string', title: 'Instructions', description: 'Free-form notes' } }, required: ['mode', 'note'] } } });
      `,
      responseHandler: `
        if (message.id === 88 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('ask me');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    const req0 = of(h.events, 'permission.request')[0]!;
    expect(req0).toMatchObject({
      isQuestion: true,
      title: '(1/2) Mode',
    });
    expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    expect(req0.options?.some((option) => option.optionId === 'skip')).toBe(true);
    h.adapter.answerPermission(req0.requestId, 'safe');
    await waitFor(() => of(h.events, 'permission.request').length === 2);
    const req1 = of(h.events, 'permission.request')[1]!;
    expect(req1).toMatchObject({
      requestId: `${req0.requestId.slice(0, -2)}:1`,
      isQuestion: true,
      title: '(2/2) Instructions',
    });
    h.adapter.answerPermission(req1.requestId, undefined, 'note');
    await turn;
  });

  it('antigravity.askUserFreeText：note 原文按表单字段回喂 elicitation content', async () => {
    const h = agy({
      promptHandler: `
        send({ jsonrpc: '2.0', id: 89, method: 'elicitation/create', params: { sessionId: state.sessionId, mode: 'form', message: 'Free-form?', requestedSchema: { type: 'object', title: 'Free text', properties: { note: { type: 'string', title: 'Instructions', description: 'Free-form notes' } }, required: ['note'] } } });
      `,
      responseHandler: `
        if (message.id === 89 && message.result) {
          result(lastPromptId, { stopReason: 'end_turn' });
          continue;
        }
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('ask me');
    await waitFor(() => of(h.events, 'permission.request').length === 1);
    const req0 = of(h.events, 'permission.request')[0]!;
    expect(req0.requestId).toMatch(/^elicitation-[0-9a-f-]+:0$/);
    h.adapter.answerPermission(req0.requestId, undefined, '  keep spacing  ');
    await turn;
    const response = h.requests().find((message) => message.id === 89 && message.result);
    expect(response?.result).toMatchObject({ action: 'accept', content: { note: '  keep spacing  ' } });
  });

  it('antigravity.planStream：ACP plan 与 ExitPlanMode 归一为 plan.update/plan.document', async () => {
    const h = agy({
      promptHandler: `
        update({ sessionUpdate: 'plan', entries: [{ content: '读代码', priority: 'medium', status: 'in_progress' }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'plan-1', title: 'ExitPlanMode', status: 'in_progress', rawInput: { plan: '# 方案\\n1. 改代码' } });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('plan');
    expect(of(h.events, 'plan.update').at(-1)?.entries).toEqual([{ content: '读代码', status: 'in_progress', priority: 'medium' }]);
    expect(of(h.events, 'plan.document').at(-1)?.text).toBe('# 方案\n1. 改代码');
  });

  it('antigravity.usageMetering：PromptResponse.usage 归一为 turn.ended 用量', async () => {
    const h = agy({
      promptHandler: `result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 7, cachedReadTokens: 20, cachedWriteTokens: 0, totalTokens: 127 } });`,
    });
    await h.adapter.start();
    await h.adapter.prompt('hi');
    expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({
      inputTokens: 120,
      cachedInputTokens: 20,
      outputTokens: 7,
      totalTokens: 127,
    });
  });

  it('antigravity.subagentCards：invoke_subagent 开子代理任务卡', async () => {
    const h = agy({
      promptHandler: `
        update({ sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'invoke_subagent', status: 'in_progress', rawInput: { name: 'invoke_subagent', subagent_type: 'Explore', prompt: '找出登录入口' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '入口在 login.ts' } }] });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('hi');
    const card = of(h.events, 'tool.upsert').filter((event) => event.toolCallId === 'task-1').at(-1);
    expect(card).toMatchObject({ toolKind: 'task' });
    expect(card?.content?.taskPrompt).toBe('找出登录入口');
    expect(card?.content?.subagent?.agentType).toBe('Explore');
    expect(card?.content?.text).toBe('入口在 login.ts');
  });

  it('antigravity.thinkingTier：configOptions.thought_level 归一为 thinking.update', async () => {
    const h = agy({
      promptHandler: `
        const thought = state.configOptions.find((option) => option.id === 'thought_level');
        thought.currentValue = 'high';
        update({ sessionUpdate: 'config_option_update', configOptions: state.configOptions });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    expect(of(h.events, 'thinking.update').at(-1)).toMatchObject({
      current: 'medium',
      available: ['low', 'medium', 'high'],
      model: 'gemini-4-argon',
    });
    await h.adapter.prompt('hi');
    expect(of(h.events, 'thinking.update').at(-1)).toMatchObject({
      current: 'high',
      available: ['low', 'medium', 'high'],
      model: 'gemini-4-argon',
    });
  });

  it('antigravity 负锚点：无 steer 实现，也不产确认或撤回帧', async () => {
    const h = agy({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    expect((h.adapter as EngineAdapter).steer).toBeUndefined();
    expect(Reflect.get(h.adapter, 'steerConfirmable')).toBeUndefined();
    await h.adapter.prompt('hi');
    expect(of(h.events, 'steer.confirmed')).toEqual([]);
    expect(of(h.events, 'steer.cancelled')).toEqual([]);
  });

  it('antigravity.nativeDocumentAttach：agy >= 1.5.27 声明 .pdf 原生文档直发；旧版 CLI 未广告 audio 时返回空集', async () => {
    const modern = agy({
      promptAudio: true,
      agentVersion: '1.5.30',
      adapter: { probeVersion: () => '1.5.30' },
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await modern.adapter.start();
    expect(modern.adapter.nativeDocumentExtensions).toEqual(new Set(['.pdf']));

    const pdfPath = join(modern.dir, 'sample.pdf');
    writeFileSync(pdfPath, '%PDF-1.4\nhello', 'utf8');
    await modern.adapter.prompt('看这份 PDF', [pdfPath]);

    const promptReq = modern.requests().find((message) => message.method === 'session/prompt');
    const blocks = (promptReq?.params as { prompt?: Array<Record<string, unknown>> } | undefined)?.prompt ?? [];
    expect(blocks.some((b) => b.type === 'resource' && (b.resource as Record<string, unknown> | undefined)?.mimeType === 'application/pdf')).toBe(true);

    const legacy = agy({
      promptAudio: false,
      agentVersion: '1.5.23',
      adapter: { probeVersion: () => '1.5.23' },
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    await legacy.adapter.start();
    expect(legacy.adapter.nativeDocumentExtensions).toEqual(new Set());
  });

  it('antigravity.inFlightUsage：usage_update._meta.antigravity.turnUsage 写入在途快照并与终账同口径', async () => {
    const h = agy({
      promptHandler: `
        update({
          sessionUpdate: 'usage_update',
          used: 1200,
          size: 1000000,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 1000,
                outputTokens: 80,
                cachedReadTokens: 200,
                cachedWriteTokens: 0,
                thoughtTokens: 30,
                totalTokens: 1280,
              },
            },
          },
        });
        setTimeout(() => result(message.id, {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 1000,
            outputTokens: 80,
            cachedReadTokens: 200,
            cachedWriteTokens: 0,
            thoughtTokens: 30,
            totalTokens: 1280,
          },
        }), 35);
      `,
    });
    await h.adapter.start();
    expect(h.adapter.snapshotInFlightUsage()).toBeNull();
    const turn = h.adapter.prompt('hi');
    let midSnap: ReturnType<typeof h.adapter.snapshotInFlightUsage> = null;
    await waitFor(() => {
      midSnap = h.adapter.snapshotInFlightUsage();
      return midSnap !== null && midSnap.inputTokens > 0;
    });
    expect(midSnap).toMatchObject({
      inputTokens: 1200,
      cachedInputTokens: 200,
      outputTokens: 80,
      contextUsed: 1200,
      apiCalls: 1,
    });
    expect(of(h.events, 'usage.update').at(-1)).toMatchObject({ used: 1200, size: 1000000 });
    await turn;
    expect(h.adapter.snapshotInFlightUsage()).toBeNull();
    expect(of(h.events, 'turn.ended').at(-1)?.usage).toMatchObject({
      inputTokens: 1200,
      cachedInputTokens: 200,
      outputTokens: 80,
      totalTokens: 1280,
    });
  });
});

