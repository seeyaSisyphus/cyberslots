/**
 * CodexAdapter 多代理分流单测：codex multi-agent v2 把子代理线程的通知复用到
 * 同一 JSON-RPC 连接（v2 通知均带 threadId）。回归锚点 —— 子代理线程事件绝不
 * 进父回合状态机（提前结算 / activeCodexTurnId 覆写 / 正文气泡碎裂），而是
 * 映射为子代理任务卡（kimi KAP subagent 卡的等价物）。
 * 不经真实子进程：直调私有 onNotification/onServerRequest 驱动事件流。
 */
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { createFakeCodexSession, type FakeCodexSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { collaborationModeParam, resolvePolicies } from './CodexAdapter';

type Json = Record<string, unknown>;

async function makeAdapter(
  opts: Parameters<typeof createFakeCodexSession>[0] = {},
): Promise<{ session: FakeCodexSession; events: EngineEvent[] }> {
  const session = createFakeCodexSession({ threadId: 'thread-parent', ...opts });
  await session.start();
  session.events.length = 0;
  return { session, events: session.events };
}

const upserts = (events: EngineEvent[]) => events.filter((e) => e.type === 'tool.upsert');
describe('CodexAdapter 子代理事件分流', () => {
  it('子代理 delta 不进父正文流，开卡并投进度行', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: '你好，我是子代理' });

    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    const up = upserts(events);
    expect(up.some((e) => e.toolCallId === 'subagent:sub-1' && e.toolName === 'subagent' && e.toolKind === 'task' && e.status === 'in_progress')).toBe(true);
    const open = up.find((e) => e.toolCallId === 'subagent:sub-1' && e.status === 'in_progress');
    expect(open?.content?.background).toBe(true);
    await session.dispose();
  });

  it('SubAgentActivity(started) 补代理路径标题（/root/audit_x → audit_x）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    expect(upserts(events).some((e) => e.toolCallId === 'subagent:sub-1' && e.title === 'audit_x')).toBe(true);
    await session.dispose();
  });

  it('v2 专有协作工具回填实际 multi-agent 版本（send_message → v2）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'send_message', status: 'inProgress', receiverThreadIds: [] },
    });
    const patch = events.find((e) => e.type === 'session.meta' && e.patch.codexMultiAgentVersion === 'v2');
    expect(patch).toBeTruthy();
    await session.dispose();
  });

  it('v1 专有协作工具回填实际 multi-agent 版本（close_agent → v1）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'close_agent', status: 'inProgress', receiverThreadIds: [] },
    });
    const patch = events.find((e) => e.type === 'session.meta' && e.patch.codexMultiAgentVersion === 'v1');
    expect(patch).toBeTruthy();
    await session.dispose();
  });

  it('spawn_agent 两版共用，不参与 multi-agent 版本回填', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-9'] },
    });
    expect(events.some((e) => e.type === 'session.meta' && e.patch.codexMultiAgentVersion)).toBe(false);
    await session.dispose();
  });

  it('spawn_agent collab item 直接开卡，不落通用 "Agent spawn_agent" 行', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-9'] },
    });
    const up = upserts(events);
    expect(up.some((e) => e.toolCallId === 'subagent:sub-9')).toBe(true);
    expect(up.some((e) => e.title === 'Agent spawn_agent')).toBe(false);
    await session.dispose();
  });
  it('spawn_agent 的 prompt 作为派发任务书挂上子代理卡（首帧即带）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: {
        type: 'collabAgentToolCall',
        id: 'c1',
        tool: 'spawn_agent',
        status: 'inProgress',
        receiverThreadIds: ['sub-p1'],
        prompt: '审查 compact 展示链：先看 compactMetadata 解析，再核对双端渲染。',
      },
    });
    const card = upserts(events).find((e) => e.toolCallId === 'subagent:sub-p1');
    expect(card?.content?.taskPrompt).toBe('审查 compact 展示链：先看 compactMetadata 解析，再核对双端渲染。');
    expect(card?.content?.taskPromptTruncated).toBe(false);
    expect(card?.content?.background).toBe(true);
    await session.dispose();
  });

  it('卡已被防御性开过时，任务书以增量帧补挂（不带 status）', async () => {
    const { session, events } = await makeAdapter();
    // 先由 turn/started 防御性开卡（正常时序里 SubAgentActivity 会先到）。
    await session.pushNotification('turn/started', { threadId: 'sub-p2', turn: { id: 'sub-turn' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c2', tool: 'spawn_agent', status: 'completed', receiverThreadIds: ['sub-p2'], prompt: '复核沙漏改动' },
    });
    const patch = upserts(events).find((e) => e.toolCallId === 'subagent:sub-p2' && e.content?.taskPrompt != null);
    expect(patch?.content?.taskPrompt).toBe('复核沙漏改动');
    // 元数据帧不二次收敛卡片状态（同 Claude 迟到报告的先例）。
    expect(patch?.status).toBeUndefined();
    await session.dispose();
  });

  it('无 prompt 的 spawn 不伪造任务书字段', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c3', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-p3'] },
    });
    const card = upserts(events).find((e) => e.toolCallId === 'subagent:sub-p3');
    expect(card?.content?.taskPrompt).toBeUndefined();
    await session.dispose();
  });

  it('子代理 turn/completed 收卡带摘要，绝不结算父 prompt 回合', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await session.pushNotification('item/agentMessage/delta', { threadId: 'sub-1', turnId: 't1', itemId: 'i1', delta: '审计结论正文' });
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 't1', status: 'completed' } });
    await new Promise<void>((r) => setImmediate(r));

    expect(settled).toBe(false);
    expect(events.some((e) => e.type === 'turn.ended')).toBe(false);
    const close = upserts(events).find((e) => e.toolCallId === 'subagent:sub-1' && e.status === 'completed');
    expect(close).toBeTruthy();
    expect(close?.content?.text).toContain('审计结论正文');
    await session.dispose();
    await done;
  });

  it('子代理 turn/started 不覆写 activeCodexTurnId（中止不打偏）', async () => {
    const { session } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-turn' } });
    await session.adapter.cancel();
    const interrupts = () => session.calls.filter((c) => c.method === 'turn/interrupt' && c.params?.threadId === 'thread-parent');
    expect(interrupts().at(-1)?.params?.turnId).toBe('turn-1');
    // 父线程 turn/started 照常捕获（cancel/steer 锚点）。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'parent-turn-2' } });
    await session.adapter.cancel();
    expect(interrupts().at(-1)?.params?.turnId).toBe('parent-turn-2');
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'parent-turn-2', status: 'interrupted' } });
    await done;
    await session.dispose();
  });

  it('父线程 delta 照常进正文流；无 threadId 的通知按父线程处理（旧版兼容）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/agentMessage/delta', { threadId: 'thread-parent', turnId: 't1', itemId: 'i1', delta: '父正文' });
    await session.pushNotification('item/agentMessage/delta', { turnId: 't1', itemId: 'i1', delta: ' legacy' });
    const deltas = events.filter((e) => e.type === 'text.delta');
    expect(deltas.map((e) => (e as { text?: string }).text).join('')).toBe('父正文 legacy');
    await session.dispose();
  });

  it('SubAgentActivity(interrupted) 收卡为 canceled', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'interrupted', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    expect(upserts(events).some((e) => e.toolCallId === 'subagent:sub-1' && e.status === 'canceled')).toBe(true);
    await session.dispose();
  });

  it('子代理线程的审批请求标注来源代理', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    await session.pushServerRequest(1, 'item/commandExecution/requestApproval', {
      threadId: 'sub-1',
      turnId: 't1',
      itemId: 'i9',
      command: 'rm -rf x',
    });
    const req = events.find((e) => e.type === 'permission.request');
    expect(req).toBeTruthy();
    expect((req as { title?: string }).title).toContain('[audit_x]');
    // 收尾：答复取消，释放挂起的审批 Promise。
    session.adapter.answerPermission((req as { requestId: string }).requestId);
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({ decision: 'cancel' });
    await session.dispose();
  });
});

describe('CodexAdapter resume 首回合用量（历史补发帧不算本回合）', () => {
  it('补发的 tokenUsage 帧（turnId≠本回合）不参与基线/调用计数，避免用量与 apiCalls 翻倍', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    // 1) resume 之后 codex 补发的**历史累计**帧（turnId = 上一回合）：既不能当基线，
    //    也不能计一次 API 调用（实测并行跑会抖成 apiCalls=2 / inputTokens 2×）。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      turnId: 'prev-turn',
      tokenUsage: {
        total: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 200 },
        last: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, totalTokens: 1100 },
        modelContextWindow: 100000,
      },
    });
    // 2) 本回合第一帧：基线 = total − last = 2000
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      turnId: 'turn-1',
      tokenUsage: {
        total: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 300 },
        last: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, totalTokens: 1100 },
        modelContextWindow: 100000,
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;

    const ended = events.find((e) => e.type === 'turn.ended') as
      | { usage?: { inputTokens?: number; outputTokens?: number; apiCalls?: number } }
      | undefined;
    expect(ended?.usage?.inputTokens, '历史累计帧被算进本回合（会翻倍）').toBe(1000);
    expect(ended?.usage?.outputTokens).toBe(100);
    expect(ended?.usage?.apiCalls, '历史补发帧被计成一次 API 调用').toBe(1);
    await session.dispose();
  });
});

describe('CodexAdapter 子代理用量并入与级联中断', () => {
  it('子代理 token 收卡后并入父回合统计行', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    // 父回合基线：首个快照 total − last = 0
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
        last: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, totalTokens: 1100 },
        modelContextWindow: 100000,
      },
    });
    // 子代理回合 token（独立线程累计，500/50/200 + 1 次调用）
    await session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-t' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-1',
      tokenUsage: {
        total: { inputTokens: 500, cachedInputTokens: 50, outputTokens: 200 },
        last: { inputTokens: 500, cachedInputTokens: 50, outputTokens: 200, totalTokens: 700 },
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 'sub-t', status: 'completed' } });
    // 父回合结束：自身累计 3000/0/300 + 2 次调用
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 300 },
        last: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 200, totalTokens: 2200 },
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;

    const ended = events.find((e) => e.type === 'turn.ended') as
      | { usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; apiCalls?: number } }
      | undefined;
    expect(ended?.usage?.inputTokens).toBe(3500);
    expect(ended?.usage?.outputTokens).toBe(500);
    expect(ended?.usage?.cachedInputTokens).toBe(50);
    expect(ended?.usage?.apiCalls).toBe(3);
    await session.dispose();
  });

  it('★ 子代理用量带**子代理模型**入池 → 回合账按模型分账（子代理模型不再被记到主模型名下）', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    // spawn 声明子代理跑 k3-256k[1M]（app 支持逐角色配子代理模型）
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'collabAgentToolCall', id: 'c1', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-1'], model: 'k3-256k[1M]' },
    });
    // 卡片首帧即带模型徽标（子代理卡右侧模型位不再空白）
    expect(upserts(events).find((e) => e.toolCallId === 'subagent:sub-1')?.content?.subagent?.model).toBe('k3-256k[1M]');
    // 父回合基线
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
        last: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, totalTokens: 1100 },
        modelContextWindow: 100000,
      },
    });
    // 子代理线程用量 → 收卡入池（800/80，1 次调用）
    await session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-t' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-1',
      tokenUsage: {
        total: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 80 },
        last: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 80, totalTokens: 880 },
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 'sub-t', status: 'completed' } });
    // 父回合自身：2000/200 + 1 次调用
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 300 },
        last: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 200, totalTokens: 2200 },
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;

    const ended = events.find((e) => e.type === 'turn.ended') as
      | { usage?: { inputTokens?: number; outputTokens?: number; apiCalls?: number; byModel?: unknown } }
      | undefined;
    // 父线程口径同既有锚点：latestTotal − baseline = 3000/300（快照 `last` 各计 1 次调用）
    expect(ended?.usage?.inputTokens).toBe(3800);
    expect(ended?.usage?.outputTokens).toBe(380);
    expect(ended?.usage?.apiCalls).toBe(3);
    // 分账段只含**有模型名**的子代理那笔；父线程那笔由统计侧残差归行模型
    expect(ended?.usage?.byModel).toEqual([{ model: 'k3-256k[1M]', inputTokens: 800, outputTokens: 80, calls: 1 }]);
    await session.dispose();
  });

  it('第三方兼容端点（inputTokens 不含缓存）→ 上行归一为 raw + cached，totalTokens 为回合合计', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 50 },
        last: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
    });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 1500, cachedInputTokens: 1200, outputTokens: 80 },
        last: { inputTokens: 500, cachedInputTokens: 1200, outputTokens: 30, totalTokens: 1730 },
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;

    const ended = events.find((e) => e.type === 'turn.ended') as
      | { usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; totalTokens?: number } }
      | undefined;
    expect(ended?.usage?.inputTokens).toBe(1700);
    expect(ended?.usage?.cachedInputTokens).toBe(1200);
    expect(ended?.usage?.outputTokens).toBe(30);
    expect(ended?.usage?.totalTokens).toBe(1730);
    await session.dispose();
  });

  it('cancel 级联：父线程中断之外逐个补发活子代理线程的 turn/interrupt', async () => {
    const { session } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('turn/started', { threadId: 'sub-1', turn: { id: 'sub-t' } });
    await session.adapter.cancel();
    expect(session.calls.some((c) => c.method === 'turn/interrupt' && c.params?.threadId === 'thread-parent' && c.params?.turnId === 'turn-1')).toBe(true);
    expect(session.calls.some((c) => c.method === 'turn/interrupt' && c.params?.threadId === 'sub-1' && c.params?.turnId === 'sub-t')).toBe(true);
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'interrupted' } });
    await done;
    await session.dispose();
  });
});


describe('resolvePolicies（权限档 × plan 开关 → approvalPolicy × sandbox）', () => {
  it('plan 关闭：sandbox 随档位（workspace-write / danger-full-access）', () => {
    expect(resolvePolicies('default', false)).toEqual({ approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    expect(resolvePolicies('auto', false)).toEqual({ approvalPolicy: 'never', sandbox: 'workspace-write' });
    expect(resolvePolicies('yolo', false)).toEqual({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
  });

  it('plan 开启：sandbox 一律 read-only（优先于 yolo），审批轴不变', () => {
    expect(resolvePolicies('default', true)).toEqual({ approvalPolicy: 'on-request', sandbox: 'read-only' });
    expect(resolvePolicies('auto', true)).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
    expect(resolvePolicies('yolo', true)).toEqual({ approvalPolicy: 'never', sandbox: 'read-only' });
  });
});


describe('collaborationModeParam（plan 开关 × 模型/effort → turn/start collaborationMode）', () => {
  it('plan 开启：mode=plan，model/effort 随 settings 下发（snake_case wire 名），developer_instructions=null 走内置预设', () => {
    expect(collaborationModeParam('gpt-5', true, 'high')).toEqual({
      mode: 'plan',
      settings: { model: 'gpt-5', reasoning_effort: 'high', developer_instructions: null },
    });
  });

  it('plan 关闭：mode=default（线程 sticky 显式退出 plan）；effort 缺省回落 null', () => {
    expect(collaborationModeParam('gpt-5', false)).toEqual({
      mode: 'default',
      settings: { model: 'gpt-5', reasoning_effort: null, developer_instructions: null },
    });
  });

  it('modelId 为空返回 undefined（settings.model 协议必填，无法构造 → 退回沙盒合成形态）', () => {
    expect(collaborationModeParam('', true, 'high')).toBeUndefined();
    expect(collaborationModeParam('', false)).toBeUndefined();
  });
});


describe('CodexAdapter 原生 Plan item 通道', () => {
  const planDocs = (events: EngineEvent[]) =>
    events.filter((e): e is Extract<EngineEvent, { type: 'plan.document' }> => e.type === 'plan.document');

  it('item/completed 的 plan item 投 plan.document（权威全文），item/started 空文本不投', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'plan', id: 't1-plan', text: '' },
    });
    expect(planDocs(events)).toHaveLength(0);
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'plan', id: 't1-plan', text: '# 最终方案\n- first\n- second\n' },
    });
    const docs = planDocs(events);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.text).toBe('# 最终方案\n- first\n- second\n');
    expect(docs[0]!.turnId).toBe(1);
    expect(docs[0]!.questionRequestId).toBeUndefined();
    // plan 正文不得混入普通正文流。
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    await session.dispose();
    await done;
  });

  it('空文本的 completed plan item 不投 plan.document', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'plan', id: 't1-plan', text: '   ' },
    });
    expect(planDocs(events)).toHaveLength(0);
    await session.dispose();
  });

  it('item/plan/delta 不渲染（非权威增量）：无 text.delta / plan.document / 审计事件', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/plan/delta', { threadId: 'thread-parent', turnId: 't1', itemId: 't1-plan', delta: '# 最终方案\n- fi' });
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    expect(planDocs(events)).toHaveLength(0);
    await session.dispose();
  });

  it('子代理线程的 plan item 进子代理通道忽略路径，不投父回合 plan.document', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/completed', {
      threadId: 'sub-1',
      turnId: 'st',
      item: { type: 'plan', id: 'st-plan', text: '# 子代理方案' },
    });
    expect(planDocs(events)).toHaveLength(0);
    await session.dispose();
  });
});


// ---------------------------------------------------------------- request_user_input

/**
 * request_user_input 提问流单测：server request → 逐问出提问卡 → 收齐后
 * questionId → {answers:[原文]} 回包。onServerRequest 返回的 Promise 即回包载体。
 */
const ASK_PARAMS = {
  threadId: 'thread-parent',
  turnId: 't1',
  itemId: 'call1',
  questions: [
    {
      id: 'need_palette', header: '范围', question: '是否需要命令面板？', isOther: false, isSecret: false,
      options: [
        { label: '暂不做', description: '保持现状' },
        { label: '做', description: '加 Ctrl+K' },
      ],
    },
    {
      id: 'cancel_key', header: '快捷键', question: '取消回合用哪个键？', isOther: false, isSecret: false,
      options: [
        { label: 'Esc', description: '中断生成' },
        { label: '不需要快捷键', description: '只点按钮' },
      ],
    },
  ],
};

const permRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

describe('CodexAdapter request_user_input 提问流', () => {
  it('逐问出卡：第一问带 (1/2) 前缀，选项 = label + 跳过，header/说明进 body', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/tool/requestUserInput', ASK_PARAMS);
    const reqs = permRequests(events);
    expect(reqs).toHaveLength(1);
    const card = reqs[0]!;
    expect(card.isQuestion).toBe(true);
    expect(card.title).toBe('(1/2) 是否需要命令面板？');
    expect(card.options.map((o) => o.optionId)).toEqual(['暂不做', '做', 'skip']);
    expect(card.body).toContain('范围');
    expect(card.body).toContain('• 暂不做 — 保持现状');
    session.adapter.answerPermission(card.requestId, 'skip');
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({ answers: {} });
    await session.dispose();
  });

  it('选项作答推进下一问；note 原文作答收齐后按 questionId 注入', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/tool/requestUserInput', ASK_PARAMS);
    const first = permRequests(events)[0]!;
    session.adapter.answerPermission(first.requestId, '暂不做');
    const second = permRequests(events)[1]!;
    expect(second.title).toBe('(2/2) 取消回合用哪个键？');
    session.adapter.answerPermission(second.requestId, undefined, '这是什么');
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({
      answers: {
        need_palette: { answers: ['暂不做'] },
        cancel_key: { answers: ['这是什么'] },
      },
    });
    await session.dispose();
  });

  it('第 N 问跳过 = 整单空 answers，已答部分一并丢弃', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/tool/requestUserInput', ASK_PARAMS);
    session.adapter.answerPermission(permRequests(events)[0]!.requestId, '暂不做');
    session.adapter.answerPermission(permRequests(events)[1]!.requestId, 'skip');
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({ answers: {} });
    await session.dispose();
  });

  it('无人值守：不出卡，立即回空 answers', async () => {
    const { session, events } = await makeAdapter({ unattended: true });
    await session.pushServerRequest(1, 'item/tool/requestUserInput', ASK_PARAMS);
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({ answers: {} });
    expect(permRequests(events)).toHaveLength(0);
    await session.dispose();
  });

  it('无可解析子问题：回空 answers 并入兼容审计', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/tool/requestUserInput', { questions: [] });
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({ answers: {} });
    expect(permRequests(events)).toHaveLength(0);
    await session.dispose();
  });

  it('回合结束时开放提问由 pipeline/K6 结清（adapter 注入缺失则无裸 resolved）', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushServerRequest(1, 'item/tool/requestUserInput', ASK_PARAMS);
    const card = permRequests(events)[0]!;
    expect(card).not.toHaveProperty('reopen');
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await done;
    expect(
      events.filter((e) => e.type === 'permission.resolved' && e.requestId === card.requestId),
    ).toHaveLength(1);
    await session.dispose();
  });

  it('dispose 先由 pipeline/K6 结清开放提问（裸 resolved）再清本地视图', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/tool/requestUserInput', ASK_PARAMS);
    const card = permRequests(events)[0]!;
    await session.dispose();
    expect(
      events.filter((e) => e.type === 'permission.resolved' && e.requestId === card.requestId),
    ).toHaveLength(1);
  });
});


const bgEvents = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status');

describe('CodexAdapter 后台子代理挂起账本（降级收账）', () => {
  const spawnItem = (id: string, receivers: string[], status = 'inProgress') => ({
    type: 'collabAgentToolCall',
    id,
    tool: 'spawn_agent',
    status,
    receiverThreadIds: receivers,
  });

  it('spawn_agent 每个接收线程计一次启动并广播 started；item 双到按 id 去重', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1', 'sub-2']) });
    // 同一 item 的 completed 通知双到（状态翻转）——不得重复计数。
    await session.pushNotification('item/completed', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1', 'sub-2'], 'completed') });
    expect(bgEvents(events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['started', 2, 0],
    ]);
    await session.dispose();
  });

  it('SubAgentActivity(started) 是第二条嗅探路径（路径作标题），与 spawn item 共用去重', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_x' },
    });
    // spawn item 随后到达（同一子代理线程）—— 去重不再计。
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1']) });
    const bg = bgEvents(events);
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ change: 'started', alive: 1, pending: 0, title: 'audit_x' });
    await session.dispose();
  });

  it('prompt 回合收尾带 backgroundPending 快照（活子代理在跑 = true）', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1']) });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end).toBeTruthy();
    expect((end as { backgroundPending?: boolean }).backgroundPending).toBe(true);
    await session.dispose();
  });

  it('自发接续回合起跑收账：清零广播 timeout（次序在 turn.started 后），收尾 backgroundPending=false', async () => {
    const { session, events } = await makeAdapter();
    // 主回合 spawn 子代理后结束（子代理仍跑）—— 收尾挂起。
    const { done } = await session.startTurn();
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1']) });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;
    // 引擎自起接续回合（子代理完成通知投递）—— 起跑即收账。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'bg-1' } });
    const turnStartedIdx = events.findIndex((e) => e.type === 'turn.started' && e.turnId === 2);
    const settleIdx = events.findIndex((e) => e.type === 'background.status' && e.change === 'timeout');
    expect(turnStartedIdx).toBeGreaterThanOrEqual(0);
    expect(settleIdx).toBeGreaterThan(turnStartedIdx);
    const bg = bgEvents(events);
    expect(bg[bg.length - 1]).toMatchObject({ change: 'timeout', alive: 0, pending: 0 });
    // 接续回合收尾：结果已被本回合消费，不再挂起。
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'bg-1', status: 'completed' } });
    const ends = events.filter((e) => e.type === 'turn.ended');
    expect(ends).toHaveLength(2);
    expect(ends[0]).toMatchObject({ backgroundPending: true });
    expect(ends[1]).toMatchObject({ stopReason: 'background', backgroundPending: false });
    await session.dispose();
  });

  it('无挂账时新回合起跑不发 background.status；reset 归零并清空去重集', async () => {
    const { session, events } = await makeAdapter();
    // 无挂账：自发回合起跑静默（收账幂等）。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'bg-1' } });
    expect(bgEvents(events)).toHaveLength(0);
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'bg-1', status: 'completed' } });
    // 挂账后（重）启动 reset：归零 + 广播 reset + 去重集清空（新事件代际同 id 可重计）。
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't2', item: spawnItem('c2', ['sub-1']) });
    await session.start();
    let bg = bgEvents(events);
    expect(bg[bg.length - 1]).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't3', item: spawnItem('c3', ['sub-1']) });
    bg = bgEvents(events);
    expect(bg[bg.length - 1]).toMatchObject({ change: 'started', alive: 1, pending: 0 });
    await session.dispose();
  });

  it('子代理在父回合内跑完（wait_agent 消费）→ 终结减记，父回合收尾不再挂起', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1', 'sub-2']) });
    // sub-1：SubAgentActivity(completed) 与子线程 turn/completed 双到 —— 只减记一次。
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'completed', agentThreadId: 'sub-1' },
    });
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 'st-1', status: 'completed' } });
    // sub-2：仅子线程 turn/completed 到达。
    await session.pushNotification('turn/completed', { threadId: 'sub-2', turn: { id: 'st-2', status: 'completed' } });
    expect(bgEvents(events).map((e) => [e.change, e.alive, e.pending])).toEqual([
      ['started', 1, 0],
      ['started', 2, 0],
      ['terminated', 1, 0],
      ['terminated', 0, 0],
    ]);
    // 父回合收尾：挂起账已减空 —— backgroundPending=false（2026-09-11 初审死锁回归锚点）。
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;
    const end = events.find((e) => e.type === 'turn.ended');
    expect(end).toBeTruthy();
    expect((end as { backgroundPending?: boolean }).backgroundPending).toBe(false);
    await session.dispose();
  });

  it('SubAgentActivity(interrupted) 减记并收卡 canceled', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1']) });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'interrupted', agentThreadId: 'sub-1' },
    });
    expect(bgEvents(events).map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
    ]);
    expect(upserts(events).some((e) => e.toolCallId === 'subagent:sub-1' && e.status === 'canceled')).toBe(true);
    await session.dispose();
  });

  it('减记删出去重集：同线程再次 started 重新计数', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', { threadId: 'thread-parent', turnId: 't1', item: spawnItem('c1', ['sub-1']) });
    await session.pushNotification('turn/completed', { threadId: 'sub-1', turn: { id: 'st-1', status: 'completed' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't2',
      item: { type: 'subAgentActivity', id: 'a2', kind: 'started', agentThreadId: 'sub-1', agentPath: '/root/audit_y' },
    });
    expect(bgEvents(events).map((e) => [e.change, e.alive])).toEqual([
      ['started', 1],
      ['terminated', 0],
      ['started', 1],
    ]);
    await session.dispose();
  });
});

describe('codex 命令卡标题清洗（主时间线与子代理卡内同口径）', () => {
  it('主时间线 commandExecution：标题为命令体首行', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: {
        type: 'commandExecution',
        id: 'cmd-1',
        status: 'inProgress',
        command: '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -Command \'rg -n "已压缩上下文" src\'',
      },
    });
    const card = upserts(events).find((e) => e.toolCallId === 'cmd-1');
    expect(card?.title).toBe('rg -n "已压缩上下文" src');
    // 原始命令行另存 content.command（标题只做展示清洗，展开区仍能查到原文）。
    expect(card?.content?.command).toBe('"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -Command \'rg -n "已压缩上下文" src\'');
    await session.dispose();
  });

  it('主时间线多行命令：started/completed 两帧都剥壳且保留全部行（防误用 label 只剩首行）', async () => {
    const { session, events } = await makeAdapter();
    const pwsh = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"';
    const multi = `${pwsh} -Command '$a=1\nWrite-Output $a'`;
    for (const method of ['item/started', 'item/completed']) {
      await session.pushNotification(method, {
        threadId: 'thread-parent',
        turnId: 't1',
        item: { type: 'commandExecution', id: 'cmd-multi', status: method === 'item/started' ? 'inProgress' : 'completed', command: multi, aggregatedOutput: 'ok' },
      });
    }
    const frames = upserts(events).filter((e) => e.toolCallId === 'cmd-multi');
    expect(frames.length).toBeGreaterThanOrEqual(2);
    for (const f of frames) {
      expect(f.title).toContain('Write-Output $a'); // 多行脚本的后续行不丢
      expect(f.title?.startsWith('$a=1')).toBe(true); // 剥壳后首行即命令体（不再是 pwsh 路径）
      expect(f.title ?? '').not.toContain('pwsh.exe');
    }
    await session.dispose();
  });

  it('command 缺失的完成帧不带该键（不擦除首帧原文，C1 回归）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'commandExecution', id: 'cmd-c1', status: 'inProgress', command: 'echo hi' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'commandExecution', id: 'cmd-c1', status: 'completed', aggregatedOutput: 'hi' },
    });
    const frames = upserts(events).filter((e) => e.toolCallId === 'cmd-c1');
    expect(frames[0]?.content?.command).toBe('echo hi');
    // 完成帧**不带 command 键**（而非显式 undefined）—— 渲染层 {...prev,...next} 合并
    // 才能保住首帧原文；显式 undefined 会把它擦掉。
    expect(frames.at(-1)?.content && 'command' in frames.at(-1)!.content!).toBe(false);
    expect(frames.at(-1)?.content?.text).toBe('hi');
    await session.dispose();
  });

  it('子代理进度行/过程流条目恒单行（未包装多行脚本只取首行，原文留在 input）', async () => {
    // m3 回归：进度行与行标签是单行展示位，未包装多行脚本不得把换行带进去（原始命令行
    // 全文仍完整保留在过程流条目的 input 明细里）。
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'sub-1',
      turnId: 't1',
      item: { type: 'commandExecution', id: 'cmd-ml', status: 'inProgress', command: 'echo one\necho two' },
    });
    const ups = upserts(events).filter((e) => e.toolCallId === 'subagent:sub-1');
    const entry = ups.flatMap((e) => e.content?.progress?.transcript ?? []).find((t) => t.kind === 'tool_call');
    expect(entry?.text).toBe('echo one');
    expect(entry?.input).toContain('echo two'); // 原文不丢
    expect(ups.some((e) => e.content?.progress?.line?.includes('echo one'))).toBe(true);
    expect(ups.every((e) => !(e.content?.progress?.line ?? '').includes('\n'))).toBe(true);
    await session.dispose();
  });

  it('子代理卡内过程流行同口径（行标签与进度行都剥包装）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'sub-1',
      turnId: 't1',
      item: {
        type: 'commandExecution',
        id: 'cmd-2',
        status: 'inProgress',
        command: '"C:\\Users\\user\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe" -NoProfile -Command \'npx vitest run src/main/x.test.ts\'',
      },
    });
    const ups = upserts(events).filter((e) => e.toolCallId === 'subagent:sub-1');
    const entry = ups.flatMap((e) => e.content?.progress?.transcript ?? []).find((t) => t.kind === 'tool_call');
    expect(entry?.text).toBe('npx vitest run src/main/x.test.ts');
    expect(ups.some((e) => e.content?.progress?.line?.includes('npx vitest run src/main/x.test.ts'))).toBe(true);
    // 原始命令行仍完整保留在 input 明细里（不丢证据）。
    expect(entry?.input).toContain('pwsh.exe');
    await session.dispose();
  });
});

/**
 * resume 重放用量帧回归锚点：codex ≥0.122 在 thread/resume 响应后向本连接补发
 * 一帧 thread/tokenUsage/updated（include_turns 默认开即触发），恢复会话的
 * 上下文环靠它立刻点亮。无在途回合时该帧只许更新上下文展示与 total 基线，
 * 绝不得计 API 调用 / 产生回合事件 / 虚增在途快照。
 */
describe('CodexAdapter resume 重放用量帧（无在途回合）', () => {
  /** 历史两次调用的累计快照（total ≠ last，含历史量）。 */
  const REPLAY_FRAME = {
    threadId: 'thread-parent',
    // codex 侧 restored_token_usage_turn_id 归属 —— handler 不消费此字段。
    turnId: 'restored-turn',
    tokenUsage: {
      total: { inputTokens: 9000, cachedInputTokens: 1000, outputTokens: 900 },
      last: { inputTokens: 4000, cachedInputTokens: 400, outputTokens: 400, totalTokens: 4400 },
      modelContextWindow: 200000,
    },
  };

  it('重放帧即 emit usage.update（点亮上下文环），且无回合副作用、不计 API 调用', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('thread/tokenUsage/updated', REPLAY_FRAME);

    const updates = events.filter((e) => e.type === 'usage.update');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ used: 4400, size: 200000 });
    // 无副作用：不开/不收回合、不出工具卡。
    expect(events.some((e) => e.type === 'turn.started' || e.type === 'turn.ended' || e.type === 'tool.upsert')).toBe(false);
    // 无在途基线 → 在途快照恒 null（绝不向用量检查点多计）。
    expect(session.adapter.snapshotInFlightUsage()).toBeNull();
    await session.dispose();
  });

  it('重放的 total 基线喂给随后首个真实回合：turn_end 只记本回合差值与真实调用数', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('thread/tokenUsage/updated', REPLAY_FRAME);
    const { done } = await session.startTurn();
    // 本回合两次补全。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 11000, cachedInputTokens: 1100, outputTokens: 1300 },
        last: { inputTokens: 2000, cachedInputTokens: 100, outputTokens: 400, totalTokens: 2400 },
        modelContextWindow: 200000,
      },
    });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 13000, cachedInputTokens: 1200, outputTokens: 1700 },
        last: { inputTokens: 2000, cachedInputTokens: 100, outputTokens: 400, totalTokens: 2400 },
        modelContextWindow: 200000,
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;

    const ended = events.find((e) => e.type === 'turn.ended') as
      | { usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; apiCalls?: number; contextUsed?: number; contextMax?: number } }
      | undefined;
    // 统计行 = 本回合差值（13000−9000 / 1200−1000 / 1700−900），不含重放的历史量。
    expect(ended?.usage?.inputTokens).toBe(4000);
    expect(ended?.usage?.cachedInputTokens).toBe(200);
    expect(ended?.usage?.outputTokens).toBe(800);
    // 重放帧不计数：本回合恰好 2 次补全。
    expect(ended?.usage?.apiCalls).toBe(2);
    expect(ended?.usage?.contextUsed).toBe(2400);
    expect(ended?.usage?.contextMax).toBe(200000);
    await session.dispose();
  });
});

/**
 * 压缩卡生命周期（2026-10-11 事故回归）：codex app-server 的
 * `ThreadItem::ContextCompaction` 协议上只有 `id` 字段（无 status；对照
 * FileChange/McpToolCall 均带 status，见 codex-rs/app-server-protocol
 * v2/item.rs）。生命周期必须按**通知方法名**（item/started vs item/completed）
 * 区分 —— 旧实现依赖 `item.status` 判完成，该字段恒缺席 → 完成帧被误判为
 * 进行帧 → 卡片永远转圈（用户实测：「正在压缩上下文…」没有结束态）。
 *
 * 「能红」自检（实测）：把 `onItem` 的 phase 判据还原成 `item.status` 后，
 * 用例 1/2 全红；用例 3 由兜底逻辑独立兜住（不依赖 phase），恒绿属预期。
 */
describe('CodexAdapter 压缩卡生命周期（2026-10-11 事故回归）', () => {
  it('★ 事故锚点：item/completed（ContextCompaction 无 status）→ 卡必须收尾为完成态，不得停在转圈', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    // 协议实测形态：item 只有 id，无 status（rollout 实证 2026-10-11）。
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-1' },
    });

    const cards = upserts(events).filter((e) => e.toolKind === 'compact');
    expect(cards.length).toBeGreaterThan(0);
    const last = cards[cards.length - 1];
    expect(last?.toolCallId).toBe('cc-1');
    expect(last?.status).toBe('completed');
    expect(last?.title).toContain('已压缩上下文');
    // 完成帧绝不能落成进行态卡（修复前：误判为进行帧 → 转圈卡）。
    expect(cards.some((e) => e.status === 'in_progress')).toBe(false);
    await session.dispose();
  });

  it('★ 手动压缩全链路：起跑记录 before（不被压缩任务用量覆盖）→ 完成帧 → 下一条消息回填 X→Y·释放', async () => {
    const { session, events } = await makeAdapter();
    const { done: warmupDone } = await session.startTurn();
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await warmupDone;
    events.length = 0;

    // 压缩前真实水位（90 万 / 100 万窗口）。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000 },
        last: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000, totalTokens: 901000 },
        modelContextWindow: 1000000,
      },
    });
    await session.adapter.compact();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    // 压缩任务自身的 token_count（小值）——起跑已记录 before，不得被它污染。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 145, cachedInputTokens: 0, outputTokens: 456 },
        last: { inputTokens: 145, cachedInputTokens: 0, outputTokens: 456, totalTokens: 601 },
      },
    });
    // 完成帧（无 status）→ 简单完成卡即时收尾。
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-2' },
    });
    // 回合收尾（兜底让位：完成帧已到）。
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct', status: 'completed' } });
    // 用户下一条消息：真实水位骤降 → 同 id 回填完整卡。
    // 消费帧时回合号已前进（模拟后续回合）——回填必须挂**压缩回合**号（2），不得漂移。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'next-turn' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500 },
        last: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500, totalTokens: 10500 },
        modelContextWindow: 1000000,
      },
    });

    const cards = upserts(events).filter((e) => e.toolKind === 'compact' && e.toolCallId === 'cc-2');
    const final = cards[cards.length - 1];
    expect(final?.status).toBe('completed');
    // before = 起跑时的 lastContextUsed（= 压缩前 last.totalTokens 901000，含 output 1000）；
    // after = 下一条消息的 10500。绝不能是压缩任务自身的 601（污染即回归）。
    expect(final?.title).toContain('901k');
    expect(final?.title).toContain('10.5k');
    expect(final?.title).toContain('释放');
    expect(final?.title).not.toContain('601');
    // 回填帧挂压缩回合号（backgroundLocalTurnId=2），不是消费帧时的 this.turnId=3。
    expect(final?.turnId).toBe(2);
    await session.dispose();
  });

  it('★ 完成帧缺失：进行帧后回合结束 → 兜底收尾（卡不得停在转圈）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-3' },
    });
    expect(upserts(events).some((e) => e.toolCallId === 'cc-3' && e.status === 'in_progress')).toBe(true);

    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct', status: 'completed' } });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-3');
    const last = cards[cards.length - 1];
    expect(last?.status).toBe('completed');
    expect(last?.title).toContain('已压缩上下文');
    await session.dispose();
  });

  it('压缩回合失败（无完成帧）→ 兜底发失败卡（不伪装成功）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-4' },
    });
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'ct', status: 'failed', error: { message: 'compaction failed' } },
    });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-4');
    const last = cards[cards.length - 1];
    expect(last?.status).toBe('failed');
    expect(last?.title).toContain('上下文压缩失败');
    await session.dispose();
  });

  it('非压缩回合（无压缩 item）回合结束 → 不得凭空发出压缩卡', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'gt' } });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'gt', status: 'completed' } });
    expect(upserts(events).some((e) => e.toolKind === 'compact')).toBe(false);
    await session.dispose();
  });

  it('压缩请求被引擎吞掉（起跑标记但无任何压缩 item）→ 回合结束不得凭空发卡', async () => {
    const { session, events } = await makeAdapter();
    await session.adapter.compact();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'gt2' } });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'gt2', status: 'completed' } });
    expect(upserts(events).some((e) => e.toolKind === 'compact')).toBe(false);
    await session.dispose();
  });

  it('★ 中断的压缩回合（完成帧缺失）→ 兜底发 canceled「未发生压缩」，不得冒认成功', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-5' },
    });
    // 用户点停止 / 引擎中断：压缩根本没执行完（replace_compacted_history 未跑）。
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct', status: 'interrupted' } });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-5');
    const last = cards[cards.length - 1];
    expect(last?.status).toBe('canceled');
    expect(last?.title).toContain('未发生压缩');
    expect(cards.some((e) => e.status === 'completed')).toBe(false);
    await session.dispose();
  });

  it('★ prompt 回合内联自动压缩（完成帧缺失）→ prompt 收尾同样兜底（不依赖 background 回合）', async () => {
    const { session, events } = await makeAdapter();
    // prompt 回合在飞：引擎在普通回合内联自动压缩（上游 run_pre_sampling_compact），
    // 该路径 backgroundTurnActive 恒 false、不进 endBackgroundTurn。
    const { done } = await session.startTurn();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-6' },
    });
    expect(upserts(events).some((e) => e.toolCallId === 'cc-6' && e.status === 'in_progress')).toBe(true);

    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-6');
    const last = cards[cards.length - 1];
    expect(last?.status).toBe('completed');
    expect(last?.title).toContain('已压缩上下文');
    await session.dispose();
  });

  it('★ 完成帧缺失 → 兜底收尾后，下一条消息仍可回填数字（reportId 被补上）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000 },
        last: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000, totalTokens: 901000 },
        modelContextWindow: 1000000,
      },
    });
    await session.adapter.compact();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    // 只有进行帧（完成帧缺失）→ 回合结束兜底收尾。
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-8' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct', status: 'completed' } });
    // 下一条消息的真实水位 → 同 id 回填完整卡（兜底已把 reportId 补成 cc-8）。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500 },
        last: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500, totalTokens: 10500 },
        modelContextWindow: 1000000,
      },
    });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-8');
    const final = cards[cards.length - 1];
    expect(final?.title).toContain('901k');
    expect(final?.title).toContain('释放');
    await session.dispose();
  });

  it('双帧序列（item/started + item/completed 同 id）→ 同 id 覆盖，终态为完成、无孤儿进行卡', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-7' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-7' },
    });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-7');
    expect(cards[0]?.status).toBe('in_progress');
    expect(cards[cards.length - 1]?.status).toBe('completed');
    // 同 id：消息库按 toolCallId 合并，只应产生一条卡的身份。
    expect(new Set(cards.map((c) => c.toolCallId)).size).toBe(1);
    await session.dispose();
  });

  it('★ 竞态：压缩帧晚于排队 prompt 回合到达 → 帧挂压缩回合号，兜底不被跳过', async () => {
    const { session, events } = await makeAdapter();
    const { done: warmupDone } = await session.startTurn();
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await warmupDone;
    events.length = 0;

    await session.adapter.compact();
    // 压缩回合起跑（backgroundLocalTurnId = ++turnId = 2）。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    // 排队 prompt 回合先自增（runTurn 的 ++turnId → 3）：此后到达的压缩帧若按
    // this.turnId 记回合号，就会挂到排队回合上，endBackgroundTurn 的回合匹配
    // 会让位 → 真兜底被跳过（复审实证的竞态）。
    const { done: promptDone } = await session.startTurn();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-race' },
    });
    const opening = upserts(events).find((e) => e.toolCallId === 'cc-race' && e.status === 'in_progress');
    expect(opening?.turnId).toBe(2);

    // 压缩回合中断收尾（完成帧缺失）→ 兜底必须以**压缩回合**的状态定案。
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct', status: 'interrupted' } });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-race');
    expect(cards[cards.length - 1]?.status).toBe('canceled');
    expect(cards[cards.length - 1]?.title).toContain('未发生压缩');
    await session.dispose();
    await promptDone;
  });

  it('★ 上一轮取消收尾的残留 before 不得被下一轮复用（数字失真防护）', async () => {
    const { session, events } = await makeAdapter();
    // 第一轮：20k 处压缩被中断（canceled 收尾，before 残留）。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 20000, cachedInputTokens: 0, outputTokens: 1000 },
        last: { inputTokens: 20000, cachedInputTokens: 0, outputTokens: 1000, totalTokens: 21000 },
        modelContextWindow: 1000000,
      },
    });
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct1' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-old' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct1', status: 'interrupted' } });
    // 上下文随后长到 900k。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000 },
        last: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000, totalTokens: 901000 },
        modelContextWindow: 1000000,
      },
    });
    // 第二轮压缩（完成帧缺失 → 兜底成功 → 下一条消息回填）。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct2' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-new' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct2', status: 'completed' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500 },
        last: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500, totalTokens: 10500 },
        modelContextWindow: 1000000,
      },
    });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-new');
    const final = cards[cards.length - 1];
    // before 必须是第二轮开始时的 901k，不是第一轮残留的 21k。
    expect(final?.title).toContain('901k');
    expect(final?.title).toContain('释放');
    expect(final?.title).not.toContain('21k');
    await session.dispose();
  });

  it('★ 引擎吞掉压缩请求后起跑快照作废：下一轮压缩的 before 必须重取（不得复用旧快照）', async () => {
    const { session, events } = await makeAdapter();
    // 第一轮：marked-compact 起跑（快照=21k）但引擎吞掉请求（无任何 item）。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 20000, cachedInputTokens: 0, outputTokens: 1000 },
        last: { inputTokens: 20000, cachedInputTokens: 0, outputTokens: 1000, totalTokens: 21000 },
        modelContextWindow: 1000000,
      },
    });
    await session.adapter.compact();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct1' } });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct1', status: 'completed' } });
    // 上下文随后长到 900k。
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000 },
        last: { inputTokens: 900000, cachedInputTokens: 0, outputTokens: 1000, totalTokens: 901000 },
        modelContextWindow: 1000000,
      },
    });
    // 第二轮：正常压缩 → 完成帧 → 回合收尾 → 下一条消息回填。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct2' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-r' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-r' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct2', status: 'completed' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      tokenUsage: {
        total: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500 },
        last: { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 500, totalTokens: 10500 },
        modelContextWindow: 1000000,
      },
    });
    const cards = upserts(events).filter((e) => e.toolCallId === 'cc-r');
    const final = cards[cards.length - 1];
    // before 必须是第二轮的 901k（快照已作废重取），不是第一轮残留的 21k。
    expect(final?.title).toContain('901k');
    expect(final?.title).not.toContain('21k');
    await session.dispose();
  });

  it('★ 看门狗中止的压缩回合（完成帧缺失）→ 兜底按 failed 收（契约 349），不得落「未发生压缩」', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let session: FakeCodexSession | undefined;
    try {
      const made = await makeAdapter({ turnTimeoutMin: 1 });
      session = made.session;
      const { events } = made;
      const { done } = await session.startTurn();
      await session.pushNotification('item/started', {
        threadId: 'thread-parent',
        turnId: 't1',
        item: { type: 'contextCompaction', id: 'cc-wd' },
      });
      // 触发看门狗超时：onTurnWatchdogFire 记录 watchdogFiredTurnId 并下发 turn/interrupt。
      await vi.advanceTimersByTimeAsync(60_000);
      // 引擎把看门狗中断报成 interrupted（与用户停止同形态）——但火警台账在场。
      await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'interrupted' } });
      await done;
      const cards = upserts(events).filter((e) => e.toolCallId === 'cc-wd');
      const last = cards[cards.length - 1];
      expect(last?.status).toBe('failed');
      expect(last?.title).toContain('上下文压缩失败');
    } finally {
      vi.useRealTimers();
      await session?.dispose();
    }
  });

  it('完成帧已到的卡不被回合收尾的兜底重复发帧（settled 让位，emit 计数锚定）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-g' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-g' },
    });
    const before = upserts(events).filter((e) => e.toolCallId === 'cc-g').length;
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct', status: 'completed' } });
    const after = upserts(events).filter((e) => e.toolCallId === 'cc-g').length;
    // settled 让位：兜底不得再发帧（同 id upsert 会把真实结果顶成无数字版本）。
    expect(after).toBe(before);
    await session.dispose();
  });

  it('★ 两连压缩：第二张卡的收尾标志被复位，完成帧缺失时兜底仍为它收尾（不串卡）', async () => {
    const { session, events } = await makeAdapter();
    // 第一轮：完成帧正常收尾（settled=true）。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct1' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-a' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-a' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct1', status: 'completed' } });
    // 第二轮：只有进行帧（完成帧缺失）。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'ct2' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'contextCompaction', id: 'cc-b' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'ct2', status: 'completed' } });

    // 第二张卡必须收尾（不因第一轮 settled 残留让位）。
    const bCards = upserts(events).filter((e) => e.toolCallId === 'cc-b');
    expect(bCards[bCards.length - 1]?.status).toBe('completed');
    // 第一张卡不受影响（id 不串）。
    const aCards = upserts(events).filter((e) => e.toolCallId === 'cc-a');
    expect(aCards[aCards.length - 1]?.status).toBe('completed');
    await session.dispose();
  });
});

describe('CodexAdapter 压缩卡：一个回合内两对压缩（codex ≥0.163 async_compaction 采纳+回退时序）', () => {
  it('★ 同回合两对（不同 id）：两张卡各自终态收尾，无进行态残卡', async () => {
    // 0.163 后台压缩接入 turn 生命周期后的引擎可见时序：采纳时一对**近瞬时**
    // item/started+item/completed（无前置网络活动）；采纳后仍超预算会再跑一次前台
    // 压缩 → 同回合第二对、新 item id。客户端不得假定「一回合一对」。
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'pt' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'ca' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'ca' },
    });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'cb' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'cb' },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'pt', status: 'completed' } });

    for (const id of ['ca', 'cb']) {
      const cards = upserts(events).filter((e) => e.toolCallId === id);
      expect(cards.length).toBeGreaterThan(0);
      expect(cards[cards.length - 1]?.status).toBe('completed');
    }
    // 每张卡的末帧都必须是终态（无转圈残卡）。
    const lastStatus = new Map<string, string>();
    for (const e of upserts(events)) {
      if (e.toolKind === 'compact') lastStatus.set(e.toolCallId, String(e.status));
    }
    for (const s of lastStatus.values()) expect(s).not.toBe('in_progress');
    await session.dispose();
  });

  it('★ 第二对 started 不把第一对拉回进行态（先完成后开始，id 不串、终态不回退）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'pt' } });
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'ca2' },
    });
    await session.pushNotification('item/completed', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'ca2' },
    });
    // 第二对 started 到达：第一张卡（ca2）已终态，后续帧只属于 cb2。
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'pt',
      item: { type: 'contextCompaction', id: 'cb2' },
    });
    const aCards = upserts(events).filter((e) => e.toolCallId === 'ca2');
    expect(aCards[aCards.length - 1]?.status).toBe('completed');
    const bCards = upserts(events).filter((e) => e.toolCallId === 'cb2');
    expect(bCards[bCards.length - 1]?.status).toBe('in_progress');
    // 完成帧缺失的第二对由回合收尾兜底（不因第一对 settled 让位）。
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'pt', status: 'completed' } });
    const bFinal = upserts(events).filter((e) => e.toolCallId === 'cb2');
    expect(bFinal[bFinal.length - 1]?.status).toBe('completed');
    await session.dispose();
  });
});

describe('CodexAdapter 错误分类声明：codex ≥0.163 不完整响应终态（#53451）', () => {
  it('★ error 通知携带 Incomplete response 文案 → transient:false 显式声明（压过 "disconnected" 文本表）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('error', {
      threadId: 'thread-parent',
      turnId: 't1',
      error: { message: 'stream disconnected before completion: Incomplete response returned, reason: max_output_tokens' },
      willRetry: false,
    });
    const err = events.find((e) => e.type === 'error') as { message?: string; transient?: boolean } | undefined;
    expect(err?.transient).toBe(false);
    expect(err?.message).toContain('Incomplete response returned');
    await session.dispose();
  });

  it('★ turn/completed(failed) 携带同一文案 → 双到达路径同口径声明终态', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: {
        id: 'turn-1',
        status: 'failed',
        error: { message: 'stream disconnected before completion: Incomplete response returned, reason: content_filter' },
      },
    });
    await done;
    const err = events.find((e) => e.type === 'error') as { transient?: boolean } | undefined;
    expect(err?.transient).toBe(false);
    await session.dispose();
  });

  it('对照：普通断流文案（无 incomplete 签名）→ 不下 transient:false（保留文本表判定空间）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('error', {
      threadId: 'thread-parent',
      turnId: 't1',
      error: { message: 'stream disconnected before completion: connection reset by peer' },
    });
    const err = events.find((e) => e.type === 'error') as { transient?: boolean } | undefined;
    expect(err?.transient).toBeUndefined();
    await session.dispose();
  });

  it('★ 后台回合（引擎自发）收尾同口径：endBackgroundTurn 的 failed 文案同样声明终态', async () => {
    const { session, events } = await makeAdapter();
    // 引擎自发回合（goal 续跑 / 压缩）：无 turnDone → turn/started 进 backgroundTurnActive，
    // turn/completed 走 endBackgroundTurn —— 第三发射点独立于 prompt 收尾分支。
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'bg' } });
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: {
        id: 'bg',
        status: 'failed',
        error: { message: 'stream disconnected before completion: Incomplete response returned, reason: max_output_tokens' },
      },
    });
    const err = events.find((e) => e.type === 'error') as { transient?: boolean } | undefined;
    expect(err?.transient).toBe(false);
    await session.dispose();
  });
});

describe('CodexAdapter 额外权限申请：item/permissions/requestApproval（不再落 -32603 未知分支）', () => {
  const PARAMS: Json = {
    threadId: 'thread-parent',
    turnId: 't1',
    itemId: 'perm-1',
    cwd: '/repo',
    reason: '需要访问网络',
    permissions: { network: { enabled: true }, fileSystem: null },
  };

  it('★ 出审批卡；拒绝 → 空档回包 {permissions:{},scope:turn}', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/permissions/requestApproval', PARAMS);
    const req = events.find((e) => e.type === 'permission.request') as { requestId: string; title?: string } | undefined;
    expect(req).toBeTruthy();
    expect(req?.title).toContain('请求额外权限');
    session.adapter.answerPermission(req!.requestId, 'decline');
    const resp = await session.waitForResponse(1);
    expect(resp.result).toEqual({ permissions: {}, scope: 'turn' });
    await session.dispose();
  });

  it('★ 允许一次 → 回显请求档 + scope:turn；本会话总是允许 → scope:session', async () => {
    const { session, events } = await makeAdapter();
    await session.pushServerRequest(1, 'item/permissions/requestApproval', PARAMS);
    const r1 = events.find((e) => e.type === 'permission.request') as { requestId: string };
    session.adapter.answerPermission(r1.requestId, 'accept');
    expect((await session.waitForResponse(1)).result).toEqual({ permissions: PARAMS.permissions, scope: 'turn' });

    events.length = 0;
    await session.pushServerRequest(2, 'item/permissions/requestApproval', PARAMS);
    const r2 = events.find((e) => e.type === 'permission.request') as { requestId: string };
    session.adapter.answerPermission(r2.requestId, 'acceptForSession');
    expect((await session.waitForResponse(2)).result).toEqual({ permissions: PARAMS.permissions, scope: 'session' });
    await session.dispose();
  });

  it('无人值守（赛马）→ 直接按拒绝回包（不自动放开权限）', async () => {
    const { session, events } = await makeAdapter({ unattended: true });
    await session.pushServerRequest(1, 'item/permissions/requestApproval', PARAMS);
    expect((await session.waitForResponse(1)).result).toEqual({
      permissions: {},
      scope: 'turn',
    });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
    await session.dispose();
  });
});

describe('CodexAdapter Guardian 审查线程过滤（source.subAgent.other === "guardian"）', () => {
  it('★ Guardian 线程 thread/started 不成卡，其后续 delta / turn 帧被整线程忽略', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('thread/started', {
      threadId: 'g-1',
      thread: { id: 'g-1', preview: 'Approval review', source: { subAgent: { other: 'guardian' } } },
    });
    await session.pushNotification('item/agentMessage/delta', {
      threadId: 'g-1',
      turnId: 't1',
      itemId: 'i1',
      delta: '审批回放正文',
    });
    await session.pushNotification('turn/started', { threadId: 'g-1', turn: { id: 'gt' } });
    expect(upserts(events).some((e) => e.toolCallId === 'subagent:g-1')).toBe(false);
    expect(events.some((e) => e.type === 'text.delta')).toBe(false);
    await session.dispose();
  });

  it('对照：普通子线程（无 guardian source）thread/started 照常补 preview 兜底任务书', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 't1',
      item: { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: 'sub-2', agentPath: '/root/audit_y' },
    });
    await session.pushNotification('thread/started', {
      threadId: 'sub-2',
      thread: { id: 'sub-2', agentRole: 'explorer', preview: '任务摘要' },
    });
    const frames = upserts(events).filter((e) => e.toolCallId === 'subagent:sub-2');
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((f) => f.content?.taskPrompt === '任务摘要')).toBe(true);
    await session.dispose();
  });
});

describe('CodexAdapter steer 回合中止收尾', () => {
  it('★ interrupted：未确认 steer 发 steer.cancelled，并在 turn.ended 前收口', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await expect(session.adapter.steer('stop', undefined, 'q-stop')).resolves.toBe(true);

    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'interrupted' } });
    await done;

    expect(events.filter((e) => e.type === 'steer.cancelled')).toEqual([
      { type: 'steer.cancelled', messageId: 'q-stop', reason: 'engine' },
    ]);
    const cancelAt = events.findIndex((e) => e.type === 'steer.cancelled');
    const endAt = events.findIndex((e) => e.type === 'turn.ended');
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(endAt).toBeGreaterThan(cancelAt);
    await session.dispose();
  });

  it('契约 504：正常 completed 在 turn.ended 前取消未消费 steer（reason engine）', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await expect(session.adapter.steer('continue', undefined, 'q-normal')).resolves.toBe(true);

    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await done;

    expect(events.filter((e) => e.type === 'steer.cancelled')).toEqual([
      { type: 'steer.cancelled', messageId: 'q-normal', reason: 'engine' },
    ]);
    const cancelAt = events.findIndex((e) => e.type === 'steer.cancelled');
    const endAt = events.findIndex((e) => e.type === 'turn.ended');
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(endAt).toBeGreaterThan(cancelAt);
    await session.dispose();
  });
});

/** 原生 Goal 运行时替换（Live Edit）回归 —— 契约 158。 */
const goalUpdates = (events: EngineEvent[]) =>
  events.filter((event): event is Extract<EngineEvent, { type: 'goal.update' }> => event.type === 'goal.update');

describe('CodexAdapter · setGoal（运行时替换 / Live Edit）', () => {
  it('★ replace 语义：先 clear 再 set(objective, active)，并广播新 goal 快照', async () => {
    const { session, events } = await makeAdapter({
      onRpcRequest: (method) => {
        if (method === 'thread/goal/set') {
          return { goal: { objective: '新目标', status: 'active', tokensUsed: 0, timeUsedSeconds: 0 } };
        }
        return undefined;
      },
    });

    await session.adapter.setGoal('新目标');

    const goalCalls = session.calls.filter((c) => c.method.startsWith('thread/goal/'));
    expect(goalCalls.map((call) => call.method)).toEqual(['thread/goal/clear', 'thread/goal/set']);
    expect(goalCalls[1]!.params).toMatchObject({ threadId: 'thread-parent', objective: '新目标', status: 'active' });
    expect(goalUpdates(events).at(-1)?.goal).toMatchObject({ objective: '新目标', status: 'active' });
    await session.dispose();
  });

  it('★ 替换窗口内吞掉引擎的 cleared（不闪「无目标」）', async () => {
    let session!: FakeCodexSession;
    let events!: EngineEvent[];
    ({ session, events } = await makeAdapter({
      onRpcRequest: async (method) => {
        if (method === 'thread/goal/clear') {
          // 模拟官方 FIFO：cleared 通知在 clear 响应前后到达（此刻仍在替换窗口内）。
          await session.pushNotification('thread/goal/cleared', {});
          return { cleared: true };
        }
        if (method === 'thread/goal/set') {
          return { goal: { objective: '新目标', status: 'active' } };
        }
        return undefined;
      },
    }));

    await session.adapter.setGoal('新目标');

    expect(goalUpdates(events).filter((event) => event.goal === null)).toEqual([]);
    expect(goalUpdates(events).at(-1)?.goal).toMatchObject({ objective: '新目标' });
    await session.dispose();
  });

  it('窗口外收到 cleared → 按「无 goal」广播（不合成完成公告）', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('thread/goal/cleared', {});
    expect(goalUpdates(events)).toEqual([{ type: 'goal.update', goal: null }]);
    await session.dispose();
  });

  it('clear 方法不存在（老版本）→ 退化 update 语义并留审计，不抛错', async () => {
    const { session, events } = await makeAdapter({
      onRpcRequest: (method) => {
        if (method === 'thread/goal/clear') throw new Error('method not found');
        if (method === 'thread/goal/set') return { goal: { objective: 'X', status: 'active' } };
        return undefined;
      },
    });
    await expect(session.adapter.setGoal('X')).resolves.toBeUndefined();
    const goalCalls = session.calls.filter((c) => c.method.startsWith('thread/goal/'));
    expect(goalCalls.map((c) => c.method)).toEqual(['thread/goal/clear', 'thread/goal/set']);
    expect(goalUpdates(events).at(-1)?.goal).toMatchObject({ objective: 'X' });
    await session.dispose();
  });

  it('编辑门禁：supportsLiveGoalEdit 为真（运行中可替换，不需要重开会话）', async () => {
    const { session } = await makeAdapter();
    expect(session.adapter.supportsLiveGoalEdit).toBe(true);
    await session.dispose();
  });
});

describe('CodexAdapter 多回合并发 / 退出终态 / 跨回合子代理归属与后台用量回归', () => {
  it('★ 自发后台回合与 prompt 重叠运行：token 分账互推基线，prompt finally 不提前发 idle', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'bg-1' } });
    const { done } = await session.startTurn();

    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      turnId: 'bg-1',
      tokenUsage: {
        total: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 },
        last: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, totalTokens: 110 },
      },
    });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      turnId: 'turn-1',
      tokenUsage: {
        total: { inputTokens: 600, cachedInputTokens: 0, outputTokens: 60 },
        last: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 50, totalTokens: 550 },
      },
    });
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await done;

    const statusesAfterPrompt = events
      .filter((e): e is Extract<EngineEvent, { type: 'session.status' }> => e.type === 'session.status')
      .map((e) => e.status);
    expect(statusesAfterPrompt.includes('idle')).toBe(false);

    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'thread-parent',
      turnId: 'bg-1',
      tokenUsage: {
        total: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 90 },
        last: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 30, totalTokens: 230 },
      },
    });
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'bg-1', status: 'completed' },
    });

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended).toHaveLength(2);
    const promptEnd = ended.find((e) => e.stopReason === 'end_turn');
    const bgEnd = ended.find((e) => e.stopReason === 'background');
    expect(promptEnd?.turnId).not.toBe(bgEnd?.turnId);
    expect(promptEnd?.usage).toMatchObject({ inputTokens: 500, outputTokens: 50, apiCalls: 1 });
    expect(bgEnd?.usage).toMatchObject({ inputTokens: 300, outputTokens: 40, apiCalls: 2 });

    const finalStatuses = events
      .filter((e): e is Extract<EngineEvent, { type: 'session.status' }> => e.type === 'session.status')
      .map((e) => e.status);
    expect(finalStatuses.at(-1)).toBe('idle');
    await session.dispose();
  });

  it('★ 进程异常退出叠加 prompt finally：保留 error 终态，不被 idle 覆写', async () => {
    const { session, events } = await makeAdapter();
    await session.pushNotification('turn/started', { threadId: 'thread-parent', turn: { id: 'bg-1' } });
    const { done } = await session.startTurn();
    session.process()!.emit('exit', 1, null);
    await done;

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended.length).toBeGreaterThanOrEqual(2);
    expect(ended.every((e) => e.stopReason === 'error')).toBe(true);
    const statuses = events
      .filter((e): e is Extract<EngineEvent, { type: 'session.status' }> => e.type === 'session.status')
      .map((e) => e.status);
    expect(statuses.at(-1)).toBe('error');
    await session.dispose();
  });

  it('★ T1 子代理跨越到 T2 后收卡：卡保留 T1 出生 turnId，用量进 takeBackgroundUsage 不污染 T2', async () => {
    const { session, events } = await makeAdapter();
    const t1 = await session.startTurn();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'turn-1',
      item: { type: 'collabAgentToolCall', id: 'c-late', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-late'] },
    });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'completed' } });
    await t1.done;

    const t1TurnId = (events.find((e) => e.type === 'turn.started') as Extract<EngineEvent, { type: 'turn.started' }>).turnId;

    const t2 = await session.startTurn();
    await session.pushNotification('item/agentMessage/delta', {
      threadId: 'sub-late',
      turnId: 'sub-t',
      itemId: 'i-late',
      delta: '跨回合子代理进展',
    });
    await session.pushNotification('turn/started', { threadId: 'sub-late', turn: { id: 'sub-t' } });
    await session.pushNotification('thread/tokenUsage/updated', {
      threadId: 'sub-late',
      tokenUsage: {
        total: { inputTokens: 300, cachedInputTokens: 20, outputTokens: 80 },
        last: { inputTokens: 300, cachedInputTokens: 20, outputTokens: 80, totalTokens: 400 },
      },
    });
    await session.pushNotification('turn/completed', { threadId: 'sub-late', turn: { id: 'sub-t', status: 'completed' } });
    await session.pushNotification('turn/completed', { threadId: 'thread-parent', turn: { id: 'turn-2', status: 'completed' } });
    await t2.done;

    const subFrames = upserts(events).filter((e) => e.toolCallId === 'subagent:sub-late');
    expect(subFrames.length).toBeGreaterThanOrEqual(2);
    expect(subFrames.every((e) => e.turnId === t1TurnId)).toBe(true);
    expect(subFrames.at(-1)?.status).toBe('completed');

    const ends = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    const t2End = ends[1];
    expect(t2End?.turnId).not.toBe(t1TurnId);
    expect(t2End?.usage).toBeUndefined();

    expect(session.adapter.takeBackgroundUsage()).toMatchObject({
      inputTokens: 300,
      cachedInputTokens: 20,
      outputTokens: 80,
      apiCalls: 1,
    });
    expect(session.adapter.takeBackgroundUsage()).toBeUndefined();
    await session.dispose();
  });

  it('进程崩溃退场（settleOpenTurnsOnExit）会清零 BackgroundLedger，不留 backgroundPending 幽灵挂账', async () => {
    const { session, events } = await makeAdapter();
    const t1 = await session.startTurn();
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'turn-1',
      item: { type: 'collabAgentToolCall', id: 'c-crash', tool: 'spawn_agent', status: 'inProgress', receiverThreadIds: ['sub-crash'] },
    });
    expect(events.some((e) => e.type === 'background.status' && e.alive > 0)).toBe(true);

    session.process()!.emit('exit', 1, null);
    await t1.done;

    const ended = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended');
    expect(ended.length).toBeGreaterThanOrEqual(1);
    expect(ended.at(-1)?.stopReason).toBe('error');
    expect(ended.at(-1)?.backgroundPending).toBe(false);
    await session.dispose();
  });
});

describe('CodexAdapter 引导中遇停止与有限迟到确认窗口', () => {
  it('cancel() + turn/completed(interrupted)：在 turn.ended 前撤回未消费 steer（零虚假确认）', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await expect(session.adapter.steer('redirect', undefined, 'q-codex-stop')).resolves.toBe(true);

    await session.adapter.cancel();
    expect(session.calls.some((c) => c.method === 'turn/interrupt')).toBe(true);

    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'turn-1', status: 'interrupted' },
    });
    await done;

    const cancelIdx = events.findIndex(
      (e) => e.type === 'steer.cancelled' && e.messageId === 'q-codex-stop' && e.reason === 'engine',
    );
    const endedIdx = events.findIndex((e) => e.type === 'turn.ended' && e.stopReason === 'interrupted');
    expect(cancelIdx).toBeGreaterThanOrEqual(0);
    expect(endedIdx).toBeGreaterThan(cancelIdx);
    expect(events.filter((e) => e.type === 'steer.confirmed')).toHaveLength(0);
    await session.dispose();
  });

  it('turn/completed → finally 窗口内允许 1 次真实迟到 userMessage 确认（重复去重），finally 后彻底拦截', async () => {
    const { session, events } = await makeAdapter();
    const { done } = await session.startTurn();
    await expect(session.adapter.steer('race-1', undefined, 'q-race-1')).resolves.toBe(true);
    await expect(session.adapter.steer('race-2', undefined, 'q-race-2')).resolves.toBe(true);

    // 同步推进 turn/completed（不 await done，保持在 runTurn finally 清理 activeCodexTurnId 之前）
    void session.adapter.ingestEngineFrame({
      method: 'turn/completed',
      params: { threadId: 'thread-parent', turn: { id: 'turn-1', status: 'interrupted' } },
    });

    // 窗口内到达真实 userMessage(q-race-1)：放行 1 次，重复帧去重
    void session.adapter.ingestEngineFrame({
      method: 'item/started',
      params: {
        threadId: 'thread-parent',
        turnId: 'turn-1',
        item: { type: 'userMessage', id: 'um-1', clientId: 'q-race-1' },
      },
    });
    void session.adapter.ingestEngineFrame({
      method: 'item/started',
      params: {
        threadId: 'thread-parent',
        turnId: 'turn-1',
        item: { type: 'userMessage', id: 'um-1-dup', clientId: 'q-race-1' },
      },
    });

    // 等待 runTurn finally 清空 activeCodexTurnId
    await done;

    // finally 之后再到达的 userMessage(q-race-2) 被彻底丢弃
    await session.pushNotification('item/started', {
      threadId: 'thread-parent',
      turnId: 'turn-1',
      item: { type: 'userMessage', id: 'um-2', clientId: 'q-race-2' },
    });

    const confirmed = events.filter((e) => e.type === 'steer.confirmed');
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]).toMatchObject({ type: 'steer.confirmed', messageId: 'q-race-1' });
    await session.dispose();
  });

  it('P1-1: 旧回合阻断重试的 turn/interrupt 延迟失败时若已进入新回合，绝不强杀子进程误伤新回合', async () => {
    let rejectInterrupt!: (err: Error) => void;
    const { session, events } = await makeAdapter({
      onRpcRequest: (method) => {
        if (method === 'turn/interrupt') {
          return new Promise((_res, rej) => {
            rejectInterrupt = rej;
          });
        }
        return undefined;
      },
    });
    const proc = session.process()!;
    const killSpy = vi.spyOn(proc, 'kill');

    const { done: t1 } = await session.startTurn('turn-1');
    await session.pushNotification('error', {
      turnId: 'turn-1',
      willRetry: true,
      error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。' },
    });
    await vi.waitFor(() => expect(rejectInterrupt).toBeDefined());

    // 旧回合 1 先结束并开启新回合 2
    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'turn-1', status: 'interrupted' },
    });
    await t1;

    const { done: t2 } = await session.startTurn('turn-2');
    // 旧回合 1 的 turn/interrupt 迟到 reject → 不得杀进程误伤回合 2
    rejectInterrupt(new Error('stale interrupt failed'));
    await new Promise((r) => setTimeout(r, 15));
    expect(killSpy).not.toHaveBeenCalled();

    await session.pushNotification('turn/completed', {
      threadId: 'thread-parent',
      turn: { id: 'turn-2', status: 'completed' },
    });
    await t2;
    expect(events.filter((e) => e.type === 'turn.ended').at(-1)).toMatchObject({ stopReason: 'end_turn' });
    await session.dispose();
  });
});
