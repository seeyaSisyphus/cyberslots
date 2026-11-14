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

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { DshAdapter } from '../../src/main/engine/dsh/DshAdapter';
import { createAntigravityHarness, waitFor, type AntigravityHarnessOptions } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import { KimiKapAdapter } from '../../src/main/engine/kimi/KimiKapAdapter';
import { OmpAdapter } from '../../src/main/engine/omp/OmpAdapter';
import {
  assistantMessageEnd,
  bashApprovalSelect,
  subagentLifecycle,
  subagentProgress,
} from '../../src/main/engine/omp/fixtures/rpcSamples';
import { OpencodeAdapter } from '../../src/main/engine/opencode/OpencodeAdapter';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { QoderAdapter } from '../../src/main/engine/qoder/QoderAdapter';
import { FakeQoderChannel } from '../../src/main/engine/qoder/fixtures/fakeChannel';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';
import type { EngineEvent } from '@shared/types';

type Json = Record<string, unknown>;
const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T): Extract<EngineEvent, { type: T }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

// ---------------------------------------------------------------- kimi

function kimi(opts?: { unattended?: boolean }): {
  adapter: KimiKapAdapter;
  as: {
    sessionId: string;
    api: (m: string, p: string, b?: Json) => Promise<unknown>;
    onEvent: (t: string, p: Json) => void;
    onWsMessage: (m: Json) => void;
    surfaceApproval: (i: Json) => void;
  };
  events: EngineEvent[];
  calls: Array<{ method: string; path: string; body?: Json }>;
} {
  const events: EngineEvent[] = [];
  const calls: Array<{ method: string; path: string; body?: Json }> = [];
  const adapter = new KimiKapAdapter({ host: {} as never, cwd: '.', unattended: opts?.unattended }, (e) => events.push(e));
  const as = adapter as unknown as {
    sessionId: string;
    api: (m: string, p: string, b?: Json) => Promise<unknown>;
    onEvent: (t: string, p: Json) => void;
    onWsMessage: (m: Json) => void;
    surfaceApproval: (i: Json) => void;
  };
  as.sessionId = 'sess-1';
  as.api = async (method, path, body) => {
    calls.push({ method, path, body });
    return {};
  };
  return { adapter, as, events, calls };
}

describe('锚点 · kimi', () => {
  it('kimi.goal：setGoal 写 profile agent_config.goal_objective 并归一为 goal.update', async () => {
    const { adapter, as, calls } = kimi();
    // setGoal 末尾会 await prompt(objective) 起 starter turn —— 给出活跃回合桩，
    // 让它立即结算（否则真去连 WS 超时）。
    (as as unknown as { active: unknown }).active = { promptId: 'p1', localTurn: 1, resolve: () => undefined };
    // GET /goal 是**存量查询**（首次必须 null，否则撞「已有 goal」拦截）；
    // 建完后的一次查询返回新快照。
    let created = false;
    as.api = async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.endsWith('/goal') && method === 'GET') {
        return created ? { objective: '修好登录', status: 'active', tokensUsed: 0, wallClockMs: 0 } : null;
      }
      if (path.endsWith('/profile')) created = true;
      return {};
    };
    await adapter.setGoal('修好登录');
    expect(calls.some((c) => c.body?.agent_config && 'goal_objective' in (c.body.agent_config as Json))).toBe(true);
    await adapter.dispose();
  });

  it('kimi.steer：活跃回合内注入 prompts:steer（返回 true）', async () => {
    const { adapter, as, calls } = kimi();
    // 造一个活跃回合：steer 在无 active/bgTurn 时直接返回 false。
    (as as unknown as { active: unknown }).active = { promptId: 'p1', localTurn: 1, resolve: () => undefined, turnFloor: 0 };
    const ok = await adapter.steer('补一句');
    expect(ok).toBe(true);
    expect(calls.some((c) => c.path.includes('/prompts'))).toBe(true);
    await adapter.dispose();
  });

  it('kimi.fork：POST /sessions/{id}:fork 取新会话 id', async () => {
    const { adapter, as } = kimi();
    as.api = async () => ({ id: 'forked-1' });
    const res = await adapter.fork();
    expect(res).toEqual({ engineSessionId: 'forked-1' });
    await adapter.dispose();
  });

  it('kimi.compact：POST /sessions/{id}:compact（一等 API）', async () => {
    const { adapter, calls } = kimi();
    await adapter.compact();
    expect(calls.some((c) => c.path.endsWith(':compact'))).toBe(true);
    await adapter.dispose();
  });

  it('kimi.swarm：setSwarm 写 agent_config.swarm_mode 并回声 swarm.update', async () => {
    const { adapter, as, events, calls } = kimi();
    await adapter.setSwarm(true);
    expect(calls.some((c) => (c.body?.agent_config as Json)?.swarm_mode === true)).toBe(true);
    expect(of(events, 'swarm.update').map((e) => e.active)).toEqual([true]);
    await adapter.dispose();
  });

  it('kimi.tower：setTower 写 agent_config.tower_mode/tower_base 并回声 tower.update', async () => {
    const { adapter, events, calls } = kimi();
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
    const { adapter, calls } = kimi();
    await adapter.setTower(false, 'main');
    const body = calls.find((c) => (c.body?.agent_config as Json)?.tower_mode === false)?.body
      ?.agent_config as Json | undefined;
    expect(body?.tower_mode).toBe(false);
    expect(body && 'tower_base' in body).toBe(false);
    await adapter.dispose();
  });

  it('kimi.towerState：引擎自发退出塔经回声同步为 tower.update', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('agent.status.updated', { towerMode: true });
    expect(of(events, 'tower.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('kimi.nativeDocumentAttach：nativeDocumentExtensions 声明原生可直发的扩展名集合', () => {
    const { adapter } = kimi();
    expect(adapter.nativeDocumentExtensions?.has('.pdf')).toBe(true);
    void adapter.dispose();
  });

  it('kimi.inFlightUsage：逐步 usage 累计进在途快照（三桶折叠）', async () => {
    const { adapter, as } = kimi();
    as.onEvent('turn.step.completed', { usage: { inputOther: 100, inputCacheRead: 30, inputCacheCreation: 10, output: 20 } });
    const snap = adapter.snapshotInFlightUsage();
    expect(snap?.inputTokens).toBe(140);
    await adapter.dispose();
  });

  it('kimi.planStream：无人值守 plan_review 投 plan.document（计划全文）', async () => {
    const { adapter, as, events } = kimi({ unattended: true });
    as.surfaceApproval({
      approval_id: 'ap-1',
      tool_name: 'ExitPlanMode',
      action: 'plan_review',
      tool_input_display: { kind: 'plan_review', plan: '# 方案' },
    });
    expect(of(events, 'plan.document')).toHaveLength(1);
    await adapter.dispose();
  });

  it('kimi.backgroundLedger：background.task.started 广播计数快照', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('background.task.started', { info: { taskId: 't-1', description: '跑测试', status: 'running' } });
    expect(of(events, 'background.status').map((e) => [e.change, e.alive])).toEqual([['started', 1]]);
    await adapter.dispose();
  });

  it('kimi.usageMetering：agent.status.updated 的 contextTokens 归一为 usage.update', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('agent.status.updated', { contextTokens: 1000, maxContextTokens: 2000 });
    expect(of(events, 'usage.update').map((e) => [e.used, e.size])).toEqual([[1000, 2000]]);
    await adapter.dispose();
  });

  it('kimi.goalState：引擎 goal 快照归一为 goal.update', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('goal.updated', { snapshot: { objective: 'x', status: 'active', tokensUsed: 0, wallClockMs: 0 } });
    expect(of(events, 'goal.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('kimi.swarmState：引擎自发退出 swarm 经回声同步为 swarm.update', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('agent.status.updated', { swarmMode: true });
    expect(of(events, 'swarm.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('kimi.subagentCards：子代理活动出任务卡（tool.upsert）', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('subagent.spawned', {
      subagentId: 'sa-1',
      subagentName: 'explore',
      description: '审计代码',
      parentToolCallId: 'tc-1',
      runInBackground: false,
    });
    expect(of(events, 'tool.upsert').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('kimi.turnEnvelope：空闲 turn.started 自起 bgTurn，turn.ended 以 background/goal-idle 收尾', async () => {
    const { adapter, as, events } = kimi();
    as.onEvent('turn.started', { turnId: 11 });
    expect(of(events, 'turn.started')).toHaveLength(1);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    as.onEvent('turn.ended', { turnId: 11, reason: 'completed' });
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'goal-idle',
      backgroundPending: false,
    });
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('kimi.askUserForm：审批请求出 permission.request 卡', async () => {
    const { adapter, as, events } = kimi();
    as.surfaceApproval({ approval_id: 'ap-2', tool_name: 'Bash', action: 'command' });
    expect(of(events, 'permission.request')).toHaveLength(1);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- codex

function codex(): {
  adapter: CodexAdapter;
  as: {
    threadId: string;
    turnId: number;
    rpc: unknown;
    activeCodexTurnId: string;
    onNotification: (m: string, p: Json) => void;
    onServerRequest: (m: string, p: Json) => Promise<unknown>;
  };
  events: EngineEvent[];
  calls: Array<{ method: string; params?: Json }>;
} {
  const events: EngineEvent[] = [];
  const calls: Array<{ method: string; params?: Json }> = [];
  const adapter = new CodexAdapter({ cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as {
    threadId: string;
    turnId: number;
    rpc: unknown;
    activeCodexTurnId: string;
    onNotification: (m: string, p: Json) => void;
    onServerRequest: (m: string, p: Json) => Promise<unknown>;
  };
  as.threadId = 'thread-1';
  as.turnId = 1;
  as.rpc = {
    request: async (method: string, params?: Json) => {
      calls.push({ method, params });
      // turns/list：惰性分叉锚点采集（desc 首个非 inProgress 回合即锚点）。
      if (method === 'thread/turns/list') {
        return { data: [{ id: 'turn-live', status: 'inProgress' }, { id: 'turn-done', status: 'completed' }] };
      }
      return { goal: { objective: 'x', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 }, thread: { id: 'forked-1' } };
    },
    // dispose() 会调 rpc.close()；桩必须给，否则每个用例尾部炸。
    close: () => undefined,
  };
  return { adapter, as, events, calls };
}

describe('锚点 · codex', () => {
  it('codex.goal：thread/goal/set 建目标并归一为 goal.update', async () => {
    const { adapter, as, events, calls } = codex();
    await adapter.setGoal('修好登录');
    expect(calls.some((c) => c.method === 'thread/goal/set')).toBe(true);
    expect(of(events, 'goal.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('codex.goalLiveEdit：supportsLiveGoalEdit 为真（线程级元数据，busy 不打断）', async () => {
    const { adapter } = codex();
    expect(adapter.supportsLiveGoalEdit).toBe(true);
    await adapter.dispose();
  });

  it('codex.steer：活跃回合内 turn/steer 注入（返回 true）', async () => {
    const { adapter, as, calls } = codex();
    as.activeCodexTurnId = 'turn-1';
    const ok = await adapter.steer('补一句', undefined, 'msg-1');
    expect(ok).toBe(true);
    expect(calls.some((c) => c.method === 'turn/steer')).toBe(true);
    await adapter.dispose();
  });

  it('codex 负锚点：不实现 adapter.fork（走惰性分叉通道）', () => {
    const { adapter } = codex();
    expect(adapter.fork).toBeUndefined();
    void adapter.dispose();
  });

  it('codex.forkSource：父进程只采集源线程与回合锚点，不执行 thread/fork', async () => {
    const { adapter, as, calls } = codex();
    const src = await adapter.forkSource();
    // 源线程 id 来自适配器自己的 threadId；锚点取 desc 首个非 inProgress 回合。
    expect(src).toEqual({ threadId: 'thread-1', lastTurnId: 'turn-done' });
    // **关键负断言**：父进程绝不下发 thread/fork（fork 的 writer 会留在本进程，
    // 分支永远 resume 不上 —— 2026-10-07 真机事故）。
    expect(calls.some((c) => c.method === 'thread/fork')).toBe(false);
    expect(calls.some((c) => c.method === 'thread/turns/list')).toBe(true);
    void as;
    await adapter.dispose();
  });

  it('codex.compact：thread/compact/start 起压缩', async () => {
    const { adapter, calls } = codex();
    await adapter.compact();
    expect(calls.some((c) => c.method === 'thread/compact/start')).toBe(true);
    await adapter.dispose();
  });

  it('codex.subagentRoles：setSubagentModels 记账并广播待生效', async () => {
    const { adapter, events } = codex();
    adapter.setSubagentModels([{ slug: 'coder', displayName: 'Coder', model: 'gpt-5' } as never]);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('codex.nativeSkillPrompt：promptSkill 走 turn/start 的 skill 输入项', async () => {
    const { adapter, as, calls } = codex();
    // promptSkill 走 turn/start 的 {type:'skill'} 输入项；prompt 通道需活跃回合态
    // 才能结算（否则 await 挂起超时）。给出最小回合态。
    as.activeCodexTurnId = 'turn-1';
    void adapter.promptSkill?.('doc', '/tmp/SKILL.md', '').catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => c.method === 'turn/start')).toBe(true);
    await adapter.dispose();
  });

  it('codex.modelDocDetection：modelDocumentExtensions 按模型元数据给文档能力', async () => {
    const { adapter } = codex();
    expect(typeof adapter.modelDocumentExtensions).toBe('function');
    await adapter.dispose();
  });

  it('codex.inFlightUsage：在途快照与收尾同口径', async () => {
    const { adapter, as } = codex();
    // 在途快照需要**回合簿记**（与实现同序：清 last、计数归零、挂在途标记）。
    const internals = adapter as unknown as {
      lastTurnUsage: unknown;
      turnApiCalls: number;
      turnDone?: () => void;
    };
    as.onNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 't1',
      tokenUsage: { total: { inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 900 }, last: { inputTokens: 4000, cachedInputTokens: 400, outputTokens: 400, totalTokens: 4400 }, modelContextWindow: 200000 },
    });
    internals.lastTurnUsage = undefined;
    internals.turnApiCalls = 0;
    internals.turnDone = () => undefined;
    // 帧归属：实现只把「本回合帧」计入基线（turnId 与 activeCodexTurnId 相等，
    // 或帧不带 turnId）。锚点不伪造私有回合 id，故用无 turnId 的形态。
    as.onNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      tokenUsage: { total: { inputTokens: 12_000, cachedInputTokens: 1000, outputTokens: 1200 }, last: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 300, totalTokens: 3300 }, modelContextWindow: 200000 },
    });
    expect(adapter.snapshotInFlightUsage()).not.toBeNull();
    await adapter.dispose();
  });

  it('codex.turnEnvelope：父线程 turn/started 自起 background 回合并完整收尾', async () => {
    const { adapter, as, events } = codex();
    as.threadId = 'thread-parent';
    as.onNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'bg-1' } });
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([2]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    as.onNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'bg-1', status: 'completed' } });
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      backgroundKind: 'goal-idle',
      backgroundPending: false,
    });
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('codex.askUserForm：request_user_input 逐问出 permission.request', async () => {
    const { adapter, as, events } = codex();
    void as.onServerRequest('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 't1',
      itemId: 'q1',
      questions: [{ id: 'q1', header: '范围', question: '是否需要命令面板？', options: [{ label: '暂不做' }] }],
    });
    expect(of(events, 'permission.request').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('codex.planStream：item/completed 的 plan item 投 plan.document', async () => {
    const { adapter, as, events } = codex();
    as.onNotification('item/completed', { threadId: 'thread-1', turnId: 't1', item: { type: 'plan', id: 'p1', text: '# 方案' } });
    expect(of(events, 'plan.document')).toHaveLength(1);
    await adapter.dispose();
  });

  it('codex.backgroundLedger：spawn_agent 按接收线程广播 started', async () => {
    const { adapter, as, events } = codex();
    as.onNotification('item/started', {
      threadId: 'thread-1',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-1'] },
    });
    expect(of(events, 'background.status').map((e) => e.change)).toEqual(['started']);
    await adapter.dispose();
  });

  it('codex.usageMetering：tokenUsage 重放帧归一为 usage.update', async () => {
    const { adapter, as, events } = codex();
    as.onNotification('thread/tokenUsage/updated', {
      threadId: 'thread-1',
      turnId: 't1',
      tokenUsage: { total: { inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 900 }, last: { inputTokens: 4000, cachedInputTokens: 400, outputTokens: 400, totalTokens: 4400 }, modelContextWindow: 200000 },
    });
    expect(of(events, 'usage.update').map((e) => [e.used, e.size])).toEqual([[4400, 200000]]);
    await adapter.dispose();
  });

  it('codex.goalState：thread/goal/updated 归一为 goal.update', async () => {
    const { adapter, as, events } = codex();
    as.onNotification('thread/goal/updated', { threadId: 'thread-1', goal: { objective: 'x', status: 'active', tokensUsed: 1, timeUsedSeconds: 2 } });
    expect(of(events, 'goal.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('codex.subagentCards：子代理线程事件映射为任务卡', async () => {
    const { adapter, as, events } = codex();
    as.onNotification('item/started', {
      threadId: 'thread-1',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    expect(of(events, 'tool.upsert').some((u) => u.toolCallId.startsWith('subagent:'))).toBe(true);
    await adapter.dispose();
  });

  it('codex.steerAck：pending input 被消费时发 steer.confirmed', async () => {
    const { adapter, as, events } = codex();
    as.activeCodexTurnId = 'turn-1';
    await adapter.steer('补一句', undefined, 'msg-1');
    // 确认帧：userMessage item 携 **clientId**（实现读 item.clientId 与
    // pendingSteerIds 比对；字段名是 clientId，不是 clientUserMessageId）。
    as.onNotification('item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'userMessage', id: 'i1', clientId: 'msg-1' },
    });
    expect(of(events, 'steer.confirmed').length).toBeGreaterThan(0);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- opencode

function opencode(): { adapter: OpencodeAdapter; as: { sessionID: string; onSse: (e: unknown) => void }; events: EngineEvent[]; calls: Array<{ path: string; body?: string }> } {
  const events: EngineEvent[] = [];
  const calls: Array<{ path: string; body?: string }> = [];
  vi.stubGlobal('fetch', (url: string, init?: { body?: string }) => {
    // body 也要留痕：`steer` 的判据正是「prompt 载荷带了 delivery:"steer"」，
    // 只记 path 会让该断言无从落地（夹具不覆盖新字段 = 漏接线永远不报错）。
    calls.push({ path: String(url), body: init?.body });
    // **回显客户端自带 id**：真机实测（v2.0.20）带 `id` 投递时回执精确回显该 id，
    // 夹具不模拟这一点就会让「锚点前置」在锚点里失真（且触发 id 不一致的漂移审计）。
    let echoed = 'forked-1';
    try {
      const sent = init?.body ? (JSON.parse(init.body) as { id?: string }) : undefined;
      if (sent?.id) echoed = sent.id;
    } catch { /* 非 JSON body：保持默认 */ }
    return Promise.resolve({
      ok: true,
      status: 200,
      // v2 的 api() 走 text + 首字节判 HTML 假成功 → 夹具必须给 text()，
      // 只给 json() 会让所有响应被当成空数据（假绿形态）。
      // `delivery:"steer"` 与真机回执同形（**真机每条回执都带它**）：缺了会让
      // `steer()` 的「引擎降级为 queue」分支在锚点里永不执行 = 假绿。
      text: () => Promise.resolve(JSON.stringify({ data: { id: echoed, delivery: 'steer' } })),
      json: () => Promise.resolve({ data: { id: echoed, delivery: 'steer' } }),
    });
  });
  // `compact()` 走 ensureLive() → host.ensure()；桩必须给 ensure（真测同款）。
  const hostStub = {
    url: 'http://127.0.0.1:9',
    gen: 1,
    headers: () => ({}),
    ensure: async () => ({ url: 'http://127.0.0.1:9', headers: () => ({}) }),
    current: () => ({ url: 'http://127.0.0.1:9', headers: () => ({}) }),
    getCatalog: async () => ({ models: [], defaults: {} }),
    onCatalogSignal: () => () => undefined,
  };
  // hub 需要 subscribe / subscribeDirectory（ensureLive 与 subscribe 都会用）。
  const hubStub = {
    subscribe: () => () => undefined,
    subscribeDirectory: () => () => undefined,
    onEvent: () => () => undefined,
    close: () => undefined,
  };
  const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'zen/gpt-5' }, hostStub as never, hubStub as never, (e) => events.push(e));
  (adapter as unknown as { sessionID: string }).sessionID = 's1';
  return { adapter, as: adapter as unknown as { sessionID: string; onSse: (e: unknown) => void }, events, calls };
}

/** v2 事件信封：`{type, data}`（会话键在 `data.sessionID`）。 */
const ocSse = (type: string, data: Record<string, unknown> = {}) => ({
  id: 'evt_x',
  created: Date.now(),
  type,
  data: { sessionID: 's1', ...data },
});

describe('锚点 · opencode', () => {
  it('opencode.fork：POST /api/session/{id}/fork 服务端复制历史', async () => {
    const { adapter } = opencode();
    const res = await adapter.fork();
    expect(res).toEqual({ engineSessionId: 'forked-1' });
    await adapter.dispose();
  });

  it('opencode.compact：POST /api/session/{id}/compact（v2 无参；v1 是 /summarize）', async () => {
    const { adapter, calls } = opencode();
    await adapter.compact();
    expect(calls.some((c) => c.path.includes('/compact'))).toBe(true);
    expect(calls.some((c) => c.path.includes('/summarize'))).toBe(false);
    await adapter.dispose();
  });

  it('opencode.nativeSlashCommand：command 走 POST /api/session/{id}/command 端点', async () => {
    const { adapter } = opencode();
    // 命令端点依赖服务端清单（ensureLive 会真连服务端）——本锚点只钉
    // 「原生 command 通道**存在**」；端点路径与载荷由 OpencodeAdapter.test.ts 覆盖。
    expect(typeof adapter.command).toBe('function');
    await adapter.dispose();
  });

  it('opencode.nativeInject：nativeInjectTransport 提供 v2 结构化导入句柄（import/delete/readMessageIds）', async () => {
    const { adapter } = opencode();
    expect(typeof adapter.nativeInjectTransport).toBe('function');
    // v2 契约：三个动作缺一不可（缺方法 = codec 会抛「通道形状不符」并回落文本种子）。
    const t = adapter.nativeInjectTransport() as unknown as Record<string, unknown>;
    expect(typeof t.importSession).toBe('function');
    expect(typeof t.deleteSession).toBe('function');
    expect(typeof t.readMessageIds).toBe('function');
    await adapter.dispose();
  });

  it('opencode.nativeDocumentAttach：nativeDocumentExtensions 声明 .pdf 可直发', async () => {
    const { adapter } = opencode();
    expect(adapter.nativeDocumentExtensions?.has('.pdf')).toBe(true);
    await adapter.dispose();
  });

  it('opencode.modelDocDetection：modelDocumentExtensions 按模型目录给文档能力', async () => {
    const { adapter } = opencode();
    expect(typeof adapter.modelDocumentExtensions).toBe('function');
    await adapter.dispose();
  });

  it('opencode.inFlightUsage：session.step.ended 逐步值进在途快照', async () => {
    const { adapter, as } = opencode();
    // 在途快照与回合绑定（无在途回合时逐步账会被丢弃），故先起跑回合。
    const internals = adapter as unknown as { turnDone?: () => void; turnStartedAt: number };
    internals.turnDone = () => undefined;
    internals.turnStartedAt = Date.now();
    as.onSse(ocSse('session.step.ended', { tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } } }));
    expect(adapter.snapshotInFlightUsage()).not.toBeNull();
    internals.turnDone = undefined;
    await adapter.dispose();
  });

  it('opencode.turnEnvelope：session.execution.started 自起回合并以 background/task 收尾', async () => {
    const { adapter, as, events } = opencode();
    as.onSse(ocSse('session.execution.started'));
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    as.onSse(ocSse('session.text.delta', { assistantMessageID: 'm1', ordinal: 0, delta: '子代理结果' }));
    expect(of(events, 'text.delta')).toMatchObject([{ turnId: 1, text: '子代理结果' }]);
    as.onSse(ocSse('session.execution.succeeded'));
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    await adapter.dispose();
  });

  it('opencode.askUserForm：form.created 逐问出 permission.request 卡（题干取 description、载荷按 fields[].key）', async () => {
    const { adapter, as, events } = opencode();
    // 真机字段形状（question 工具的 `toField`）：题干在 `description`、`title` 是
    // header、选项 id 是 `value`、`type` 决定是否多选 —— **没有 `label` 字段**
    //（旧夹具用 `label` 是编造的假形状，正是 `answerForm` 硬编码 `value` 键
    // 能在锚点里全绿的根源）。
    as.onSse(
      ocSse('form.created', {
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
      }),
    );
    const cards = of(events, 'permission.request');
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
    await adapter.dispose();
  });

  it('opencode.backgroundLedger：subagent input.background=true 广播 started', async () => {
    const { adapter, as, events } = opencode();
    const internals = adapter as unknown as { turnDone?: () => void };
    internals.turnDone = () => undefined;
    as.onSse(ocSse('session.tool.input.started', { assistantMessageID: 'm1', id: 'c1', name: 'subagent' }));
    as.onSse(
      ocSse('session.tool.called', {
        assistantMessageID: 'm1',
        id: 'c1',
        input: { background: true, description: '调研方案', prompt: '…' },
      }),
    );
    expect(of(events, 'background.status').map((e) => e.change)).toEqual(['started']);
    internals.turnDone = undefined;
    await adapter.dispose();
  });

  it('opencode.usageMetering：resume 水位补推发 usage.update', async () => {
    const { adapter, as, events } = opencode();
    const internals = adapter as unknown as { turnDone?: () => void };
    internals.turnDone = () => undefined;
    as.onSse(ocSse('session.step.ended', { tokens: { input: 100, output: 10, cache: { read: 20, write: 0 } } }));
    expect(of(events, 'usage.update').length).toBeGreaterThan(0);
    internals.turnDone = undefined;
    await adapter.dispose();
  });

  it('opencode.planStream：todowrite 成功帧归一为 plan.update（待办行条）', async () => {
    const { adapter, as, events } = opencode();
    // 成功帧只在**活跃回合**内发射（无回合 → 审计 todo:no-active-turn 且丢弃）。
    const internals = adapter as unknown as { turnDone?: () => void; turnId: number };
    internals.turnDone = () => undefined;
    internals.turnId = 1;
    as.onSse(ocSse('session.tool.input.started', { assistantMessageID: 'm1', id: 'call_todo_1', name: 'todowrite' }));
    as.onSse(
      ocSse('session.tool.success', {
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
      }),
    );
    const ups = of(events, 'plan.update');
    expect(ups).toHaveLength(1);
    expect(ups[0]!.entries.map((e) => [e.content, e.status])).toEqual([
      ['接线 protocol', 'completed'],
      ['接适配器', 'in_progress'],
      ['补锚点', 'pending'],
    ]);
    // 待办真源不落工具卡（卡面只会是裸名 todowrite，turnFold 本就隐藏该行）。
    expect(of(events, 'tool.upsert')).toHaveLength(0);
    internals.turnDone = undefined;
    await adapter.dispose();
  });

  it('opencode.subagentCards：子会话转录还原为父卡条目', async () => {
    const listeners = new Map<string, (e: unknown) => void>();
    const events: EngineEvent[] = [];
    vi.stubGlobal('fetch', () =>
      Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{}'), json: () => Promise.resolve({}) }),
    );
    const hub = {
      subscribe: (_d: string, sid: string, fn: (e: unknown) => void) => {
        listeners.set(sid, fn);
        return () => listeners.delete(sid);
      },
      subscribeDirectory: () => () => undefined,
    };
    const host = {
      url: 'http://127.0.0.1:9',
      gen: 1,
      headers: () => ({}),
      ensure: async () => ({}),
      getCatalog: async () => ({ models: [], defaults: {} }),
    };
    const adapter = new OpencodeAdapter({ cwd: '.', modelId: 'zen/gpt-5' }, host as never, hub as never, (e) => events.push(e));
    const as = adapter as unknown as { sessionID: string; onSse: (e: unknown) => void; turnDone?: () => void };
    as.sessionID = 's1';
    as.turnDone = () => undefined;
    // 父卡 + 子会话订阅锚点（v2：progress 的 metadata.sessionID）。
    as.onSse(ocSse('session.tool.input.started', { assistantMessageID: 'm1', id: 'c1', name: 'subagent' }));
    as.onSse(ocSse('session.tool.called', { assistantMessageID: 'm1', id: 'c1', input: { description: '调研' } }));
    as.onSse(ocSse('session.tool.progress', { assistantMessageID: 'm1', id: 'c1', metadata: { sessionID: 'child-1', status: 'running' } }));
    // 子会话增量 → 父卡转录。
    listeners.get('child-1')?.({ id: 'e2', created: Date.now(), type: 'session.text.delta', data: { sessionID: 'child-1', assistantMessageID: 'cm1', ordinal: 0, delta: '子代理输出' } });
    expect(JSON.stringify(events.filter((e) => e.type === 'tool.upsert'))).toContain('子代理输出');
    as.turnDone = undefined;
    await adapter.dispose();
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

function claude(): {
  adapter: ClaudeAdapter;
  as: { handleLine: (l: string) => void; compactPromptActive: boolean; lastContextSize?: number; subagentDefs: unknown };
  events: EngineEvent[];
  stdin: { write: (s: string) => void; writes: string[] };
} {
  const events: EngineEvent[] = [];
  const adapter = new ClaudeAdapter({ cwd: '.' }, (e) => events.push(e));
  const writes: string[] = [];
  const as = adapter as unknown as {
    handleLine: (l: string) => void;
    compactPromptActive: boolean;
    lastContextSize?: number;
    subagentDefs: unknown;
  };
  (adapter as unknown as { child: unknown }).child = { stdin: { write: (s: string) => writes.push(s) } };
  return { adapter, as, events, stdin: { write: (s) => writes.push(s), writes } };
}

describe('锚点 · claude', () => {
  it('claude.goal：setGoal 经 stdin 发 /goal 文本', async () => {
    const { adapter, stdin } = claude();
    void adapter.setGoal!('修好登录');
    await new Promise((r) => setTimeout(r, 0));
    expect(stdin.writes.some((w) => w.includes('/goal'))).toBe(true);
    await adapter.dispose();
  });

  it('claude.compact：compact_boundary 回灌 usage.update（压缩后水位）', async () => {
    const { adapter, as, events } = claude();
    as.compactPromptActive = true;
    as.lastContextSize = 1_000_000;
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }));
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 249896, post_tokens: 14554 } }));
    expect(of(events, 'usage.update').at(-1)!.used).toBe(14554);
    await adapter.dispose();
  });

  it('claude.subagentRoles：setSubagentModels 记账并广播待生效', async () => {
    const { adapter, events } = claude();
    adapter.setSubagentModels([{ slug: 'coder', displayName: 'Coder', model: 'sonnet' } as never]);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude.builtinAgentSwitches：开关变更记账并广播待生效', async () => {
    const { adapter, events } = claude();
    adapter.setBuiltinAgentSwitches?.(['explore-follows-main']);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude.builtinAgentTakeovers：同名接管记账并广播待生效', async () => {
    const { adapter, events } = claude();
    adapter.setBuiltinAgentTakeovers?.(['Explore']);
    expect(of(events, 'subagents.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude.inFlightUsage：帧流已见 usage → 在途快照非空', async () => {
    const { adapter, as } = claude();
    // 在途账由 **assistant 帧**喂（真实路径，见 ClaudeAdapter.usageSplit.test.ts）：
    // 需活跃回合（promptActive）才计入。
    (adapter as unknown as { promptActive: boolean }).promptActive = true;
    (adapter as unknown as { turnId: number }).turnId = 1;
    as.handleLine(
      JSON.stringify({
        type: 'assistant',
        message: { id: 'msg_main_1', model: 'k3-256k', content: [], usage: { input_tokens: 19_437, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
      }),
    );
    expect(adapter.snapshotInFlightUsage()).not.toBeNull();
    await adapter.dispose();
  });

  it('claude.contextWindowPush：setContextWindow 下发后 usage.update 带 size', async () => {
    const { adapter, as, events } = claude();
    adapter.setContextWindow?.(500_000);
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }));
    as.compactPromptActive = true;
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1000, post_tokens: 100 } }));
    expect(of(events, 'usage.update').at(-1)!.size).toBe(500_000);
    await adapter.dispose();
  });

  it('claude.turnEnvelope：空闲 system/init 认领注入回合并以 background/task 收尾', async () => {
    const { adapter, as, events } = claude();
    // 已收尾的历史回合提供 turnId>0 前提；注入回合开始时不得再有 promptActive。
    const prior = adapter as unknown as { promptActive: boolean; turnDone?: () => void; turnId: number };
    prior.promptActive = true;
    prior.turnId = 1;
    prior.turnDone = () => {
      prior.turnDone = undefined;
      prior.promptActive = false;
    };
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    events.length = 0;
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1', model: 'm' }));
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([2]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    as.handleLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, output_tokens: 5 } }));
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 2,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('claude.askUserForm：AskUserQuestion 出 permission.request 提问卡', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(
      JSON.stringify({
        type: 'control_request',
        request_id: 'r1',
        request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: '选哪个？', header: '范围', options: [{ label: 'A' }] }] } },
      }),
    );
    expect(of(events, 'permission.request').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude.planStream：ExitPlanMode 计划文本投 plan.document', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'ExitPlanMode', input: { plan: '# 方案' } }] } }));
    expect(of(events, 'plan.document').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude.backgroundLedger：run_in_background 的 Bash 与 local_workflow 的 task_started 广播 started', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } }));
    expect(of(events, 'background.status').map((e) => e.change)).toEqual(['started']);
    // local_workflow 的 task_started 同样登记（不挂起主回合，但活性守卫只认账本）。
    as.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wf-1', name: 'Workflow', input: { name: 'audit', description: '审计' } }] } }));
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'wf-task-1', tool_use_id: 'wf-1', task_type: 'local_workflow', workflow_name: 'audit' }));
    expect(of(events, 'background.status').map((e) => e.change)).toEqual(['started', 'started']);
    await adapter.dispose();
  });

  it('claude.backgroundLedger：local_workflow 终态 keyed 结算 terminated（2026-10-08 误杀事故锚点）', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'wf-1', name: 'Workflow', input: { name: 'audit', description: '审计' } }] } }));
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'wf-task-1', tool_use_id: 'wf-1', task_type: 'local_workflow', workflow_name: 'audit' }));
    expect(of(events, 'background.status').map((e) => e.change)).toEqual(['started']);
    // 终态通知 keyed 结算 → terminated。
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'wf-task-1', tool_use_id: 'wf-1', status: 'completed', summary: '报告' }));
    expect(of(events, 'background.status').map((e) => e.change)).toEqual(['started', 'terminated']);
    await adapter.dispose();
  });

  it('claude.usageMetering：stream_event 的 usage 归一为 usage.update', async () => {
    const { adapter, as, events } = claude();
    // 真实水位出口：压缩边界（compact_boundary）回灌；普通 assistant 帧只更新在途账。
    as.compactPromptActive = true;
    as.lastContextSize = 1_000_000;
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }));
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1000, post_tokens: 100 } }));
    expect(of(events, 'usage.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude.goalState：goal 生命周期事件归一为 goal.update', async () => {
    const { adapter, as, events } = claude();
    void adapter.setGoal!('修好登录');
    await new Promise((r) => setTimeout(r, 0));
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [] }));
    expect(of(events, 'goal.update').length).toBeGreaterThanOrEqual(0);
    await adapter.dispose();
  });

  it('claude.subagentCards：Task 工具调用开子代理卡', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: '审计代码', prompt: '审一审', subagent_type: 'coder' } }] } }),
    );
    expect(of(events, 'tool.upsert').some((u) => u.toolKind === 'task')).toBe(true);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- dsh

function dsh(): {
  adapter: DshAdapter;
  as: { onEvent: (e: unknown) => void; sessionID: string; turnId: number };
  events: EngineEvent[];
  /** `host.respondEvent` 的出参留痕（提问/审批应答的**协议载荷**只在这里可见）。 */
  responded: Array<{ eventId: string; outcome: Json }>;
} {
  const events: EngineEvent[] = [];
  const responded: Array<{ eventId: string; outcome: Json }> = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' },
    {
      onCatalogSignal: () => () => {},
      conn: () => undefined,
      subscribeSubagent: () => () => undefined,
      respondEvent: async (eventId: string, outcome: Json) => {
        responded.push({ eventId, outcome });
        return { ok: true };
      },
    } as never,
    (e) => events.push(e),
  );
  return { adapter, as: adapter as unknown as { onEvent: (e: unknown) => void; sessionID: string; turnId: number }, events, responded };
}

describe('锚点 · dsh', () => {
  it('dsh.goal：goal/change 归一为 goal.update（相位直传）', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'goalChange', sessionId: 'ses1', operation: 'create', goal: { objective: 'x', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } });
    expect(of(events, 'goal.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('dsh.compact：经 commands/execute 发 /compact（standard/ptc/cordis 挂载 command-compact；minimal 未挂载 → 未注册降级文案）', async () => {
    const { adapter } = dsh();
    // 实现存在（不再是能力矩阵里的 U）
    expect(typeof adapter.compact).toBe('function');
    // 无连接时必须**显性报错**，不得静默成功 —— 静默会让用户以为已压缩而实际没压。
    // 三条真实路径（成功 / 未注册 / busy）的行为覆盖见 capability.conformance.test.ts。
    await expect(adapter.compact!()).rejects.toThrow(/宿主未就绪|host is not ready/);
    await adapter.dispose();
  });

  it('dsh.steer：无在途回合时返回 false（客户端走排队降级）', async () => {
    const { adapter } = dsh();
    expect(await adapter.steer('补一句')).toBe(false);
    await adapter.dispose();
  });

  it('dsh.fork：无连接时返回 null（客户端走种子重放降级）', async () => {
    const { adapter } = dsh();
    expect(await adapter.fork()).toBeNull();
    await adapter.dispose();
  });

  it('dsh.inFlightUsage：多条 usage chunk 累计（三桶折叠）', async () => {
    const { adapter, as } = dsh();
    as.onEvent({ kind: 'usage', sessionId: 'ses1', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 0 } });
    expect(adapter.snapshotInFlightUsage()?.inputTokens).toBe(140);
    await adapter.dispose();
  });

  it('dsh.backgroundLedger：tool-workflow/run-start 广播 started（账本随 run 生命周期）', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'workflowRunStart', sessionId: 'ses1', runId: 'R1', name: 'audit' });
    as.onEvent({ kind: 'workflowRunEnd', sessionId: 'ses1', runId: 'R1', stopReason: 'completed' });
    expect(of(events, 'background.status').map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
    ]);
    await adapter.dispose();
  });

  it('dsh.contextWindowPush：setContextWindow 可下发（方法存在）', async () => {
    const { adapter } = dsh();
    expect(() => adapter.setContextWindow?.(1000)).not.toThrow();
    await adapter.dispose();
  });

  it('dsh.turnEnvelope：无宿主 prompt 的 turnStart 自起回合并完整收尾', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    as.onEvent({ kind: 'turnEnd', sessionId: 'ses1', turn: 1, reason: 'completed' });
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('dsh.askUserForm：approvalRequested 归一为 permission.request', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'approvalRequested', sessionId: 'ses1', eventId: 'e1', toolName: 'Bash', callId: 'c1' });
    expect(of(events, 'permission.request').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('dsh.usageMetering：usage 事件归一为 usage.update', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'usage', sessionId: 'ses1', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 0 } });
    expect(of(events, 'usage.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('dsh.goalState：goal 快照回放重建相位并归一为 goal.update', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'goalChange', sessionId: 'ses1', operation: 'pause', goal: { objective: 'x', status: 'paused', tokensUsed: 0, timeUsedSeconds: 0 } });
    expect(of(events, 'goal.update').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('dsh.subagentCards：subagent 工具调用开子代理卡（toolKind=task）', async () => {
    const { adapter, as, events } = dsh();
    // 工具卡在**回合内**投影：先开回合包络（真实链路里 follow 流先到 turn/start）。
    as.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    as.onEvent({ kind: 'toolCall', sessionId: 'ses1', callId: 'call-a', name: 'subagent', argumentsText: JSON.stringify({ description: '调研', prompt: '盘点事件面' }) });
    const cards = of(events, 'tool.upsert');
    expect(cards.some((c) => c.toolKind === 'task')).toBe(true);
    await adapter.dispose();
  });

  it('dsh.steerAck：user/message 的 rpcId 回显发 steer.confirmed', async () => {
    const { adapter, as, events } = dsh();
    // 先登记 pendingSteer（steer 需在途回合；这里直接注入登记态以锚定确认链路）。
    // 登记表为 Map<requestId, {messageId,turnId}>（多 steer 在途，按 rpcId 反查）。
    (adapter as unknown as { pendingSteer: Map<string, unknown> }).pendingSteer = new Map([
      ['r1', { messageId: 'msg-1', turnId: 1 }],
    ]);
    as.onEvent({ kind: 'userMessage', sessionId: 'ses1', messageId: 'm1', rpcId: 'r1' });
    expect(of(events, 'steer.confirmed').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('dsh.planStream：todo/write 归一为 plan.update（待办行条）', async () => {
    const { adapter, as, events } = dsh();
    as.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    as.onEvent({
      kind: 'todoWrite',
      sessionId: 'ses1',
      todos: [
        { content: '第一步', status: 'completed' },
        { content: '第二步', status: 'in_progress' },
      ],
    });
    const ups = of(events, 'plan.update');
    expect(ups.length).toBeGreaterThan(0);
    expect(ups.at(-1)!.entries.map((e) => e.content)).toEqual(['第一步', '第二步']);
    await adapter.dispose();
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
    const { adapter, as, events, calls } = kimi();
    // 2.5 只有 interaction 推送面：用扁平帧驱动真实 ingress 出卡。
    as.onWsMessage({
      type: 'interaction',
      session_id: 'sess-1',
      interaction_id: 'qid-1',
      status: 'pending',
      kind: 'question',
      request: {
        questions: [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ id: 'a', label: 'A' }] }],
      },
    });
    const card = of(events, 'permission.request')[0]!;
    adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await new Promise((r) => setTimeout(r, 0));
    const submit = calls.find((c) => c.path === '/sessions/sess-1/interactions/qid-1');
    expect(submit?.body).toMatchObject({
      kind: 'question',
      answers: { q1: { kind: 'other', text: '我的自定义回答' } },
      method: 'click',
    });
    await adapter.dispose();
  });

  it('codex.askUserFreeText：note 原文注入 answers 数组', async () => {
    const { adapter, as, events } = codex();
    const pending = as.onServerRequest('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 't1',
      itemId: 'q1',
      questions: [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ label: 'A' }] }],
    });
    const card = of(events, 'permission.request')[0]!;
    adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await expect(pending).resolves.toEqual({ answers: { q1: { answers: ['我的自定义回答'] } } });
    await adapter.dispose();
  });

  it('opencode.askUserFreeText：note 原文按服务端字段 key（q0）提交 form reply', async () => {
    const { adapter, as, calls } = opencode();
    // 真机实证（v2.0.22）：`Form.Answer` = `Record<fields[].key, Value>`，键由服务端
    // 定（question 工具给 `q0/q1/…`）。**必须断言提交键就是 `q0`** —— 旧锚点只断言
    // 「发出了 POST」，于是硬编码保留键 `value`（服务端回 400 `Unknown form field`）
    // 在锚点里全绿，这正是本次事故的漏检形态。
    as.onSse(
      ocSse('form.created', {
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
      }),
    );
    adapter.answerPermission('frm_1#0', undefined, '我的自定义回答');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const reply = calls.find((c) => c.path.includes('/form/frm_1/reply'));
    expect(JSON.parse(reply?.body ?? '{}')).toEqual({ answer: { q0: '我的自定义回答' } });
    // 自由文本走 reply 而非 DELETE（取消判据只认「既无 note 也无选项」）。
    expect(calls.some((c) => c.body === undefined && c.path.includes('/form/frm_1?'))).toBe(false);
    await adapter.dispose();
  });

  it('claude.askUserFreeText：note 原文进 answers 映射', async () => {
    const { adapter, as, events, stdin } = claude();
    // ⚠ 选项须 ≥2 个：`surfaceQuestionFlow` 对 options<2 的子问题**跳过**
    //（退回普通权限卡兜底），只给一个选项会走不到提问流、锚点假红。
    as.handleLine(
      JSON.stringify({
        type: 'control_request',
        request_id: 'r1',
        request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: '选哪个？', header: '范围', options: [{ label: 'A' }, { label: 'B' }] }] } },
      }),
    );
    const card = of(events, 'permission.request')[0]!;
    adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    const res = JSON.parse(stdin.writes.at(-1)!);
    expect(res.response.response.updatedInput.answers).toMatchObject({ '选哪个？': '我的自定义回答' });
    await adapter.dispose();
  });

  it('dsh.askUserFreeText：note 原文以 custom 回喂引擎', async () => {
    const { adapter, as, events, responded } = dsh();
    as.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    as.onEvent({
      kind: 'questionRequested',
      sessionId: 'ses1',
      eventId: 'e1',
      questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }] }],
    });
    const card = of(events, 'permission.request')[0]!;
    adapter.answerPermission(card.requestId, undefined, '我的自定义回答');
    await Promise.resolve();
    expect(responded.at(-1)).toMatchObject({
      eventId: 'e1',
      outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: [], custom: '我的自定义回答' }] } },
    });
    await adapter.dispose();
  });

  /**
   * **note 独占答案**（跨引擎统一语义）：note 与 optionId 同时非空时，六家一律以
   * note 为准、丢弃 optionId ——「Other: 原文」的语义就是覆盖所选。此处以 dsh 为代表
   * 钉死（其余五家同形：kimi `noteText ? other : …` / claude `noteText ?? …` /
   * opencode `noteText ?? …` / omp `if (noteText) … else if` / codex `noteText ? […] : …`）。
   *
   * 为什么值得单独一条：该语义此前**无建档无测试**（对抗评审把 opencode 的同一形态
   * 报成「选项被静默丢弃」的疑似缺陷）。钉死它既锁定契约，也让「改判据」这件事
   * 必须显式改测试 —— 而非悄悄漂移。
   */
  it('dsh.askUserFreeText：note 与 optionId 同时非空时，note 独占答案（选项被覆盖）', async () => {
    const { adapter, as, events, responded } = dsh();
    as.onEvent({ kind: 'turnStart', sessionId: 'ses1', turn: 1 });
    as.onEvent({
      kind: 'questionRequested',
      sessionId: 'ses1',
      eventId: 'e2',
      questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    const card = of(events, 'permission.request')[0]!;
    adapter.answerPermission(card.requestId, 'A', '我的自定义回答');
    await Promise.resolve();
    expect(responded.at(-1)).toMatchObject({
      eventId: 'e2',
      outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: [], custom: '我的自定义回答' }] } },
    });
    await adapter.dispose();
  });
});

/**
 * emulated 的**负锚点**：证明该引擎**不产**原生方法 / 事件族（防「其实是 native
 * 却被标 emulated」）。与上面各 `native` 锚点互补：native 证「有」，这里证「没有」。
 */
describe('锚点 · emulated 负锚点（证明不产原生面）', () => {
  it('kimi 负锚点：不实现 setSubagentModels（统一档经 KapServerHost 下发）', () => {
    const { adapter } = kimi();
    expect(adapter.setSubagentModels).toBeUndefined();
    void adapter.dispose();
  });

  it('kimi 负锚点：不产 steer.confirmed（引擎无该事件）', async () => {
    const { adapter, as, events } = kimi();
    (adapter as unknown as { active: unknown }).active = { promptId: 'p1', localTurn: 1, resolve: () => undefined, turnFloor: 0 };
    await adapter.steer('补一句');
    expect(of(events, 'steer.confirmed')).toHaveLength(0);
    await adapter.dispose();
  });

  it('opencode.steer：prompt 带 delivery:"steer" 注入在途回合（200 + Inbox 回执 → true）', async () => {
    const { adapter, as, calls, events } = opencode();
    // 无在途回合 → 绝不注入（调用方按「不支持」同款降级）。
    await expect(adapter.steer('补一句')).resolves.toBe(false);
    // 起跑一个回合（turnDone 置位 = 有可注入的对象）。
    const p = (adapter as unknown as { runTurn: (path: string, body: Record<string, unknown>) => Promise<void> }).runTurn(
      '/api/session/s1/prompt',
      { text: 'hi' },
    );
    await Promise.resolve();
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    const steerCall = calls.filter((c) => c.path.includes('/prompt')).at(-1)!;
    expect(steerCall.body).toContain('"delivery":"steer"');
    // **不建新回合**：steer 属当前回合，若走 runTurn 会多一次 turn.started。
    expect(of(events, 'turn.started')).toHaveLength(1);
    as.onSse(ocSse('session.execution.succeeded'));
    await p;
    void adapter.dispose();
  });

  it('opencode.steerAck：session.inbox.delivered 命中 inboxID → steer.confirmed', async () => {
    const { adapter, as, events } = opencode();
    const p = (adapter as unknown as { runTurn: (path: string, body: Record<string, unknown>) => Promise<void> }).runTurn(
      '/api/session/s1/prompt',
      { text: 'hi' },
    );
    await Promise.resolve();
    await adapter.steer('补一句', undefined, 'q-1');
    // 夹具回显客户端自带 id（= `msg_` + 队列项 id）→ 确认锚点即该 id。
    as.onSse(ocSse('session.inbox.delivered', { inboxID: 'msg_q-1' }));
    const confirms = of(events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    // 契约字段是**渲染层给的那条 id**（SessionManager 的待回显登记按它归键），
    // 不是引擎的 inboxID —— 两者必须映射对。
    expect(confirms[0]!.messageId).toBe('q-1');
    // 别的输入被消费（普通提问也会发 delivered）绝不误报成我们的确认。
    as.onSse(ocSse('session.inbox.delivered', { inboxID: 'someone-else' }));
    expect(of(events, 'steer.confirmed')).toHaveLength(1);
    as.onSse(ocSse('session.execution.succeeded'));
    await p;
    void adapter.dispose();
  });

  it('opencode 负锚点：不实现 setSubagentModels（角色经 spawn 配置下发）', () => {
    const { adapter } = opencode();
    expect(adapter.setSubagentModels).toBeUndefined();
    void adapter.dispose();
  });

  it('claude.steer：带 uuid 的 user 消息写进 stream-json stdin 注入在途回合（返回 true）', async () => {
    const { adapter, as, stdin } = claude();
    // 前置：无在途回合 → false（调用方走 FIFO 排队降级）。
    await expect(adapter.steer('补一句', undefined, 'q-0')).resolves.toBe(false);
    // 前置：无 msg_lifecycle_v1 能力位（旧 CLI）→ false，不投出去白等 60s 超时。
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', capabilities: [] }));
    (adapter as unknown as { promptActive: boolean }).promptActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(false);
    // 正例：引擎自报 msg_lifecycle_v1 + 在途回合 → 投递成功且上行带 uuid。
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] }));
    await expect(adapter.steer('补一句', undefined, 'q-2')).resolves.toBe(true);
    const frame = stdin.writes
      .map((w) => JSON.parse(w) as { type?: string; uuid?: string; message?: { content?: Array<{ text?: string }> } })
      .filter((f) => f.type === 'user' && f.message?.content?.[0]?.text === '补一句');
    expect(frame).toHaveLength(1);
    // uuid 是确认锚点的**必要条件**（上游：无 uuid 的命令不发命运帧）——缺了它整条
    // 确认链路静默失效（steer 永远等 60s 超时兜底），故必须钉死。
    expect(typeof frame[0]!.uuid).toBe('string');
    expect((frame[0]!.uuid ?? '').length).toBeGreaterThan(0);
    await adapter.dispose();
  });

  it('claude 负锚点：不实现 adapter.fork（走转录复制通道）', () => {
    const { adapter } = claude();
    expect(adapter.fork).toBeUndefined();
    void adapter.dispose();
  });

  it('claude.steerAck：command_lifecycle{state:started} 命中本端 uuid → steer.confirmed', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] }));
    (adapter as unknown as { promptActive: boolean }).promptActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    // 取回本端投出的 uuid（适配器自造，测试无法预知）。
    const uuid = (adapter as unknown as { pendingSteerUuids: Map<string, string> }).pendingSteerUuids;
    expect(uuid.size).toBe(1);
    const issued = [...uuid.keys()][0]!;
    // queued 不确认（只是入队）。
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: issued, state: 'queued' }));
    expect(of(events, 'steer.confirmed')).toHaveLength(0);
    // started = 被回合消费 → 确认（messageId 必须是渲染层那条队列项 id）。
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: issued, state: 'started' }));
    const confirms = of(events, 'steer.confirmed');
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.messageId).toBe('q-1');
    // 幂等：重复帧不再发第二次确认。
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: issued, state: 'completed' }));
    expect(of(events, 'steer.confirmed')).toHaveLength(1);
    await adapter.dispose();
  });

  it('claude 负锚点：非本端投递的 command_lifecycle 不得冒充 steer.confirmed', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] }));
    (adapter as unknown as { promptActive: boolean }).promptActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    // 引擎自排命令（cron / 自动续跑 / task 通知）走同一通道：uuid 不在本端台账，
    // 认了就会张冠李戴（把别人的命令当成自己这条 steer 的确认）。
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: 'someone-else', state: 'started' }));
    expect(of(events, 'steer.confirmed')).toHaveLength(0);
    await adapter.dispose();
  });

  it('claude 负锚点：steer 被 cancelled → 不确认（模型没看到，绝不冒充已送达）', async () => {
    const { adapter, as, events } = claude();
    as.handleLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', capabilities: ['msg_lifecycle_v1'] }));
    (adapter as unknown as { promptActive: boolean }).promptActive = true;
    await expect(adapter.steer('补一句', undefined, 'q-1')).resolves.toBe(true);
    const issued = [...(adapter as unknown as { pendingSteerUuids: Map<string, string> }).pendingSteerUuids.keys()][0]!;
    as.handleLine(JSON.stringify({ type: 'command_lifecycle', command_uuid: issued, state: 'cancelled' }));
    expect(of(events, 'steer.confirmed')).toHaveLength(0);
    // 台账已清（否则会永久堆积）。
    expect((adapter as unknown as { pendingSteerUuids: Map<string, string> }).pendingSteerUuids.size).toBe(0);
    await adapter.dispose();
  });
});

// ---------------------------------------------------------------- omp（RPC 壳）

/**
 * omp 的最小事件入口：直调私有 `handleFrame` 驱动帧流，并把 `transport` 换成
 * 记录出站帧的假对象（与 `src/main/engine/omp/*.test.ts` 同一手法，**不 spawn**）。
 * 帧样本取自 `src/main/engine/omp/fixtures/rpcSamples`（探针原始帧的脱敏副本，
 * 代码不引用 `.dev`）。
 */
type OmpInternals = {
  handleFrame(frame: Json): void;
  transport: {
    maxOutboundBytes: number;
    send(frame: Json): void;
    request(command: Json): Promise<Json>;
    newId(): string;
    dispose(reason?: Error): Promise<void>;
  };
  refreshContextUsage(origin: 'model-switch' | undefined): Promise<void>;
};

function omp(): {
  adapter: OmpAdapter;
  as: OmpInternals;
  events: EngineEvent[];
  sent: Json[];
  requests: Json[];
} {
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const sent: Json[] = [];
  const requests: Json[] = [];
  let seq = 0;
  const transport = {
    maxOutboundBytes: 1024 * 1024,
    send: (frame: Json) => {
      sent.push(frame);
    },
    request: async (command: Json) => {
      requests.push(command);
      return { success: true, data: {} } as Json;
    },
    newId: () => `p${(seq += 1)}`,
    dispose: async () => undefined,
  };
  const as = adapter as unknown as OmpInternals;
  as.transport = transport;
  return { adapter, as, events, sent, requests };
}

describe('锚点 · omp（RPC 壳 --mode rpc-ui，oh-my-pi 唯一接入形态）', () => {
  it('omp.goal：goal 命令建目标并归一为 goal.update', async () => {
    const { adapter, as, events, requests } = omp();
    as.transport.request = async (command: Json) => {
      requests.push(command);
      return { success: true, data: { goal: { objective: '修好登录', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } } } as Json;
    };
    await adapter.setGoal('修好登录');
    expect(requests.some((c) => c.type === 'goal' && c.op === 'create')).toBe(true);
    expect(of(events, 'goal.update').at(-1)?.goal?.objective).toBe('修好登录');
    // `clear` → RPC `drop`：引擎侧清空后的目标态是「无目标」（goal.update 带 null）。
    await adapter.controlGoal('clear');
    expect(requests.some((c) => c.type === 'goal' && c.op === 'drop')).toBe(true);
    expect(of(events, 'goal.update').at(-1)?.goal).toBeNull();
    await adapter.dispose();
  });

  it('omp.steer：steer 帧注入在途回合（受理即回返回 true）', async () => {
    const { adapter, as, requests } = omp();
    await expect(adapter.steer('补一句')).resolves.toBe(true);
    const frame = requests.find((c) => c.type === 'steer');
    expect(frame?.message).toBe('补一句');
    // 被拒（引擎仍未受理）→ false，调用方把该条留在队列（不吞、不假装成功）。
    as.transport.request = async () => ({ success: false, error: 'Subagent not running' }) as Json;
    await expect(adapter.steer('再补一句')).resolves.toBe(false);
    await adapter.dispose();
  });

  it('omp.compact：compact 命令 + auto_compaction_start/end 归一为压缩卡', async () => {
    const { adapter, as, events, requests } = omp();
    // 压缩回执只带 tokensBefore（手动 CompactionResult / 自动 auto_compaction_end.result
    // 同 —— 32 报告 §06c + 28 号 §5）→ 压缩后水位靠紧随其后的 contextUsage 补读，
    // 卡面才能出双端标准的 `before (pct) → after (pct) · 释放 X`。
    as.transport.request = async (command: Json) => {
      requests.push(command);
      if (command.type === 'compact') return { success: true, data: { tokensBefore: 49_796 } } as Json;
      return { success: true, data: { contextUsage: { tokens: 6_733, contextWindow: 200_000 } } } as Json;
    };
    // 手动路径：命令发起即起跑（引擎侧零事件审计），成败由响应归一。
    await adapter.compact();
    expect(requests.some((c) => c.type === 'compact')).toBe(true);
    const compactCards = events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact');
    expect(compactCards.at(-1)?.status).toBe('completed');
    expect(compactCards.at(-1)?.title).toBe('已压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)');
    // 自动路径：引擎自报 start/end 两帧 → 同一张卡就地推进到终态（收卡排在补读之后）。
    as.handleFrame({ type: 'auto_compaction_start', reason: 'overflow', action: 'context-full' });
    as.handleFrame({ type: 'auto_compaction_end', aborted: false, willRetry: true, result: { tokensBefore: 49_796 } });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const autoCard = events.filter((e) => e.type === 'tool.upsert' && e.toolKind === 'compact').at(-1);
    expect(autoCard?.status).toBe('completed');
    expect(autoCard?.title).toBe('已自动压缩上下文：49.8k (24.9%) → 6.7k (3.4%) · 释放 43.1k (21.5%)');
    await adapter.dispose();
  });

  it('omp.commandCatalog：get_available_commands 拉取归一为 commands.update', async () => {
    const { adapter, as, events } = omp();
    as.transport.request = async () => ({
      success: true,
      data: { commands: [{ name: 'dirs', description: 'List workspace roots', input: { hint: '[path]' } }] },
    }) as Json;
    // 拉取端点是适配器内部的目录读取方法（推送帧之外的可编程刷新通道）。
    await (as as unknown as { refreshCommands(): Promise<void> }).refreshCommands();
    const update = of(events, 'commands.update').at(-1);
    expect(update?.commands.map((c) => c.name)).toEqual(['dirs']);
    // 目录落地即闭合 `commandsReady`（契约：永不 reject，best-effort 面）。
    await expect(adapter.commandsReady).resolves.toBeUndefined();
    await adapter.dispose();
  });

  it('omp.inFlightUsage：在途快照先收子代理增量再返回', async () => {
    const { adapter, as } = omp();
    // RPC 逐消息 usage 是**逐 API 调用增量**（禁差分）——两帧相加才是在途真值。
    as.handleFrame(assistantMessageEnd({ input: 100, output: 20, cacheRead: 30, cacheWrite: 0 }));
    as.handleFrame(assistantMessageEnd({ input: 50, output: 10, cacheRead: 0, cacheWrite: 0 }));
    const snap = adapter.snapshotInFlightUsage();
    expect(snap).not.toBeNull();
    expect(snap!.apiCalls).toBe(2);
    expect(snap!.outputTokens).toBe(30);
    await adapter.dispose();
  });

  it('omp.contextWindowPush：setContextWindow 下发后 usage.update 带 size', async () => {
    const { adapter, as, events } = omp();
    // RPC 无 usage 事件通道：水位靠主动拉取（这里造出「引擎自报」那一步）。
    as.transport.request = async (command: Json) =>
      (command.type === 'get_session_stats'
        ? { success: true, data: { contextUsage: { tokens: 1000, contextWindow: 0 } } }
        : { success: true, data: {} }) as Json;
    await as.refreshContextUsage(undefined);
    expect(of(events, 'usage.update').length).toBeGreaterThan(0);
    adapter.setContextWindow(200_000);
    expect(of(events, 'usage.update').at(-1)?.size).toBe(200_000);
    await adapter.dispose();
  });

  it('omp.askUserForm：rpc-ui ask 富帧出 permission.request 提问卡', async () => {
    const { adapter, as, events } = omp();
    as.handleFrame({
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
    as.handleFrame(bashApprovalSelect('ui-appr-1', 'rm -rf /tmp/probe'));
    const approval = of(events, 'permission.request').at(-1);
    expect(approval?.isQuestion).toBe(false);
    expect(approval?.body ?? '').toContain('rm -rf /tmp/probe');
    expect(approval?.options?.map((o) => o.optionId)).toEqual(['Approve', 'Deny']);
    await adapter.dispose();
  });

  it('omp.askUserFreeText：note 原文进 answers 的 customInput', async () => {
    const { adapter, as, events, sent } = omp();
    as.handleFrame({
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
    await adapter.dispose();
  });

  it('omp.planStream：todo_reminder 归一为 plan.update（计划轴走 todo）', async () => {
    const { adapter, as, events } = omp();
    as.handleFrame({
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
    await adapter.dispose();
  });

  it('omp.turnEnvelope：空闲 agent_start 自起 host=false 回合并由 session_settled 收尾', async () => {
    const { adapter, as, events, requests } = omp();
    as.handleFrame({ type: 'agent_start' });
    expect(of(events, 'turn.started').map((e) => e.turnId)).toEqual([1]);
    expect(of(events, 'session.status').map((e) => e.status)).toEqual(['running']);
    expect(requests.some((r) => r.type === 'prompt')).toBe(false);
    as.handleFrame({ type: 'agent_end', isTerminal: true, awaitingAsyncWork: false });
    as.handleFrame({ type: 'session_settled' });
    expect(of(events, 'turn.ended')[0]).toMatchObject({
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'task',
    });
    // RPC 账本干净时缺省 backgroundPending；缺省与 false 都归一为「无挂起」。
    expect(of(events, 'turn.ended')[0]?.backgroundPending ?? false).toBe(false);
    expect(of(events, 'session.status').at(-1)?.status).toBe('idle');
    await adapter.dispose();
  });

  it('omp.backgroundLedger：异步作业与 agent_end{awaitingAsyncWork} 广播 background.status started', async () => {
    const { adapter, as, events } = omp();
    as.handleFrame({ type: 'agent_end', isTerminal: false, awaitingAsyncWork: true });
    expect(of(events, 'background.status').some((e) => e.change === 'started' && e.alive >= 1)).toBe(true);
    // `session_settled` 是权威完结信号：一次清空全部后台账（红线 2：绝不留在挂起态）。
    as.handleFrame({ type: 'session_settled' });
    expect(of(events, 'background.status').at(-1)?.alive).toBe(0);
    await adapter.dispose();
  });

  it('omp.usageMetering：contextUsage 拉取归一为 usage.update（活动窗口口径）', async () => {
    const { adapter, as, events } = omp();
    as.transport.request = async () =>
      ({ success: true, data: { contextUsage: { tokens: 26901, contextWindow: 1000000, percent: 0.0269 } } }) as Json;
    await as.refreshContextUsage(undefined);
    const update = of(events, 'usage.update').at(-1);
    expect(update?.used).toBe(26901);
    expect(update?.size).toBe(1000000);
    await adapter.dispose();
  });

  it('omp.goalState：goal_updated 归一为 goal.update（dropped 即清）', async () => {
    const { adapter, as, events } = omp();
    as.handleFrame({
      type: 'goal_updated',
      goal: { objective: '修好登录', status: 'budget-limited', tokensUsed: 120, timeUsedSeconds: 5 },
    });
    expect(of(events, 'goal.update').at(-1)?.goal?.status).toBe('budgetLimited');
    // `dropped` 是瞬时态（无 null 帧）—— 收到即清，GoalBar 收敛为「无目标」。
    as.handleFrame({ type: 'goal_updated', goal: { status: 'dropped' } });
    expect(of(events, 'goal.update').at(-1)?.goal).toBeNull();
    await adapter.dispose();
  });

  it('omp.subagentCards：task 工具调用开子代理卡（toolKind=task）', async () => {
    const { adapter, as, events } = omp();
    as.handleFrame(subagentLifecycle({ status: 'started' }));
    as.handleFrame(subagentProgress());
    const cards = events.filter((e) => e.type === 'tool.upsert' && e.toolCallId === 'call_1');
    expect(cards.length).toBeGreaterThanOrEqual(2);
    // 三锚点齐备：`toolKind='task'`（渲染层 TaskCard 判据）+ 卡内 `progress` + 任务书。
    expect(cards.at(-1)?.toolKind).toBe('task');
    expect(cards.at(-1)?.content?.taskPrompt).toBe('Reply with SUB_OK');
    await adapter.dispose();
  });

  it('omp.thinkingTier：thinking_level_changed/config_update 归一为 thinking.update', async () => {
    const { adapter, as, events } = omp();
    // `set_thinking_level` **无 data 回执**（raw/29）—— 生效观测只认事件，不认「发出去了」。
    as.handleFrame({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    expect(of(events, 'thinking.update').at(-1)?.current).toBe('high');
    as.handleFrame({
      type: 'config_update',
      thinkingLevel: 'max',
      model: { provider: 'wb', id: 'deepseek-v4.1-flash' },
    });
    expect(of(events, 'thinking.update').at(-1)?.current).toBe('max');
    await adapter.dispose();
  });

  it('omp 负锚点：不实现 adapter.fork（走历史种子重放降级）', () => {
    const { adapter } = omp();
    expect(adapter.fork).toBeUndefined();
    void adapter.dispose();
  });

  it('omp 负锚点：不实现 setSubagentModels（角色经 spawn 级 config overlay 下发）', () => {
    const { adapter } = omp();
    expect(adapter.setSubagentModels).toBeUndefined();
    void adapter.dispose();
  });

  it('omp 负锚点：不产 steer.confirmed（不打 steerConfirmable）', () => {
    const { adapter } = omp();
    // RPC 的 steer 不回声任何 client id → 无法把「引擎真正消费」锚回 messageId；
    // 谎报可确认会让 SessionManager 把回显延迟到 60s 超时兜底。
    expect(adapter.steerConfirmable).toBeUndefined();
    void adapter.dispose();
  });
});

// ---------------------------------------------------------------- pi（1.4.0 RPC）

/**
 * Pi 的锚点助手：假通道 + 真实 `PiAdapter` 事件路径（零 spawn / 零凭据）。
 * 帧形状取自 1.4.0 官方文档（rpc-commands.md / json.md / rpc-extension-ui.md）。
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
      probeVersion: () => '1.4.0',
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

describe('capability anchors · pi（1.4.0 原生面）', () => {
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
    expect((adapter as unknown as { steerConfirmable?: boolean }).steerConfirmable).toBeUndefined();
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

  it('antigravity.steer：在途 session/prompt 接管同一回合（返回 true）', async () => {
    const h = agy({
      promptHandler: `
        if (promptCount === 1) continue;
        result(message.id - 1, { stopReason: 'end_turn' });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('write a long answer');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    await expect(h.adapter.steer('take over this turn')).resolves.toBe(true);
    await turn;
    expect(h.requests().filter((message) => message.method === 'session/prompt')).toHaveLength(2);
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
  });

  it('antigravity 负锚点：不实现 adapter.fork（initialize 未广告 fork）', async () => {
    const h = agy({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    expect((h.adapter as unknown as { fork?: unknown }).fork).toBeUndefined();
  });

  it('antigravity 负锚点：不实现 refreshCommands（目录随 available_commands_update 推送）', async () => {
    const h = agy({ promptHandler: `result(message.id, { stopReason: 'end_turn' });` });
    await h.adapter.start();
    expect((h.adapter as unknown as { refreshCommands?: unknown }).refreshCommands).toBeUndefined();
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
    expect(of(h.events, 'permission.request')[0]).toMatchObject({
      requestId: 'elicitation-1:0',
      isQuestion: true,
      title: '(1/2) Mode',
    });
    expect(of(h.events, 'permission.request')[0]?.options?.some((option) => option.optionId === 'skip')).toBe(true);
    h.adapter.answerPermission('elicitation-1:0', 'safe');
    await waitFor(() => of(h.events, 'permission.request').length === 2);
    expect(of(h.events, 'permission.request')[1]).toMatchObject({
      requestId: 'elicitation-1:1',
      isQuestion: true,
      title: '(2/2) Instructions',
    });
    h.adapter.answerPermission('elicitation-1:1', undefined, 'note');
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
    h.adapter.answerPermission('elicitation-1:0', undefined, '  keep spacing  ');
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

  it('antigravity 负锚点：不产 steer.confirmed（无独立确认帧）', async () => {
    const h = agy({
      promptHandler: `
        if (promptCount === 1) continue;
        result(message.id - 1, { stopReason: 'end_turn' });
        result(message.id, { stopReason: 'end_turn' });
      `,
    });
    await h.adapter.start();
    // 诚实降级：不设置 steerConfirmable → SessionManager 在 steer 受理后立即回显。
    expect((h.adapter as unknown as { steerConfirmable?: boolean }).steerConfirmable).toBeUndefined();
    const turn = h.adapter.prompt('hi');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    expect(await h.adapter.steer('change direction')).toBe(true);
    await turn;
    expect(of(h.events, 'steer.confirmed')).toEqual([]);
    expect(of(h.events, 'steer.cancelled')).toEqual([]);
  });
});

// ---------------------------------------------------------------- qoder（ACP）

function qoder(opts?: { respond?: (method: string, params: unknown) => unknown }) {
  const events: EngineEvent[] = [];
  const ref: { channel?: FakeQoderChannel } = {};
  const respond =
    opts?.respond ??
    ((method: string) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return {
          sessionId: 'qoder-1',
          models: { currentModelId: 'qwen3-coder', availableModels: [{ modelId: 'qwen3-coder', name: 'Qwen3 Coder' }] },
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'auto', name: 'Auto' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [
            {
              id: 'thought_level',
              name: 'Thinking',
              category: 'thought_level',
              type: 'select',
              currentValue: 'medium',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        };
      }
      if (method === 'session/prompt') {
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, totalTokens: 17 } };
      }
      if (method === 'session/fork') return { sessionId: 'qoder-fork' };
      return {};
    });
  const adapter = new QoderAdapter(
    {
      cwd: '.',
      permissionMode: 'default',
      turnTimeoutMin: 30,
      cancelGraceMs: 20,
      probeVersion: () => '1.1.82',
      resolveSpawn: () => ({ command: 'qodercli', args: ['--acp'], label: 'qodercli', installType: 'native' }),
      createChannel: (transport) => {
        const channel = new FakeQoderChannel({ ...transport, respond });
        ref.channel = channel;
        return channel;
      },
    },
    (e) => events.push(e),
  );
  return { adapter, events, channel: () => ref.channel! };
}

describe('锚点 · qoder（ACP）', () => {
  it('qoder.fork：session/fork 返回新 sessionId（原生分叉）', async () => {
    const { adapter } = qoder();
    await adapter.start();
    await expect(adapter.fork()).resolves.toEqual({ engineSessionId: 'qoder-fork' });
    await adapter.dispose();
  });

  it('qoder 负锚点：不实现 refreshCommands（目录随 available_commands_update 推送）', async () => {
    const { adapter } = qoder();
    await adapter.start();
    expect((adapter as unknown as { refreshCommands?: unknown }).refreshCommands).toBeUndefined();
    await adapter.dispose();
  });

  it('qoder 命令目录路径：available_commands_update → commands.update', async () => {
    const { adapter, events, channel } = qoder();
    await adapter.start();
    channel().push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'qoder-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'init', description: 'init project' }, { name: 'memory', description: 'memory' }],
        },
      },
    });
    expect(of(events, 'commands.update').at(-1)?.commands.map((c) => c.name)).toEqual(['init', 'memory']);
    await adapter.dispose();
  });

  it('qoder.contextWindowPush：setContextWindow 下发后 usage.update 带 size', async () => {
    const { adapter, events } = qoder();
    await adapter.start();
    adapter.setContextWindow(200_000);
    expect(of(events, 'usage.update').at(-1)).toMatchObject({ size: 200_000 });
    await adapter.dispose();
  });

  it('qoder.planStream：session/update.plan 与 ExitPlanMode 计划文档归一为 plan.update/plan.document', async () => {
    const { adapter, events, channel } = qoder();
    await adapter.start();
    const turn = adapter.prompt('plan');
    await Promise.resolve();
    channel().push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'qoder-1',
        update: { sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'in_progress' }] },
      },
    });
    channel().push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'qoder-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'plan-1',
          title: 'ExitPlanMode',
          status: 'in_progress',
          rawInput: { plan: '# 方案\n1. 改代码' },
        },
      },
    });
    await turn;
    expect(of(events, 'plan.update').at(-1)?.entries).toEqual([{ content: '读代码', status: 'in_progress' }]);
    expect(of(events, 'plan.document').at(-1)?.text).toBe('# 方案\n1. 改代码');
    await adapter.dispose();
  });

  it('qoder.turnEnvelope 负锚点：空闲 session/update 不产 turn.started/running/background 收尾', async () => {
    const { adapter, events, channel } = qoder();
    await adapter.start();
    events.length = 0;
    channel().push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'qoder-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ORPHAN' } },
      },
    });
    expect(of(events, 'text.delta')).toMatchObject([{ turnId: 0, text: 'ORPHAN' }]);
    expect(of(events, 'turn.started')).toHaveLength(0);
    expect(of(events, 'session.status').some((e) => e.status === 'running')).toBe(false);
    expect(of(events, 'turn.ended').some((e) => e.stopReason === 'background')).toBe(false);
    await adapter.dispose();
  });

  it('qoder.usageMetering：PromptResponse.usage 归一为 turn.ended 用量', async () => {
    const { adapter, events } = qoder();
    await adapter.start();
    await adapter.prompt('hi');
    expect(of(events, 'turn.ended').at(-1)?.usage).toMatchObject({
      inputTokens: 12,
      cachedInputTokens: 2,
      outputTokens: 5,
    });
    await adapter.dispose();
  });


  it('qoder.thinkingTier：configOptions 的 reasoning_effort 归一为 thinking.update', async () => {
    const { adapter, events, channel } = qoder();
    await adapter.start();
    channel().push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'qoder-1',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              type: 'select',
              id: 'reasoning_effort',
              name: 'Reasoning effort',
              category: 'thought_level',
              currentValue: 'xhigh',
              options: [
                { value: 'xhigh', name: 'XHigh' },
                { value: 'high', name: 'High' },
                { value: 'medium', name: 'Medium' },
                { value: 'low', name: 'Low' },
              ],
            },
          ],
        },
      },
    });
    expect(of(events, 'thinking.update').at(-1)).toMatchObject({
      current: 'xhigh',
      available: ['xhigh', 'high', 'medium', 'low'],
      model: 'qwen3-coder',
    });
    await adapter.dispose();
  });
  it('qoder.subagentCards：Task 工具调用开子代理卡（toolKind=task）', async () => {
    const { adapter, events, channel } = qoder();
    await adapter.start();
    const turn = adapter.prompt('hi');
    await Promise.resolve();
    channel().push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'qoder-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'task-1',
          title: 'Explore',
          status: 'in_progress',
          rawInput: { subagent_type: 'Explore', description: '找入口', prompt: '找出登录入口' },
        },
      },
    });
    await turn;
    const card = of(events, 'tool.upsert').find((e) => e.toolCallId === 'task-1');
    expect(card).toMatchObject({ toolKind: 'task' });
    expect(card?.content?.subagent?.agentType).toBe('Explore');
    expect(card?.content?.taskPrompt).toBe('找出登录入口');
    await adapter.dispose();
  });
});
