import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { parseQoderByokProviderIds, QoderAdapter, qoderIsByokModel, type QoderAdapterOptions } from './QoderAdapter';
import { QoderTransportError } from './QoderTransport';
import { FakeQoderChannel } from './fixtures/fakeChannel';

function harness(opts?: Partial<QoderAdapterOptions> & { respond?: (method: string, params: unknown) => unknown }) {
  const events: EngineEvent[] = [];
  const channelRef: { current?: FakeQoderChannel } = {};
  let spawnArgs: string[] = [];
  const respond =
    opts?.respond ??
    ((method: string) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') {
          return {
            sessionId: 'sess-1',
            models: {
              currentModelId: 'qwen3-coder',
              availableModels: [
                { modelId: 'qwen3-coder', name: 'Qwen3 Coder' },
                { modelId: 'qwen3-max', name: 'Qwen3 Max' },
              ],
            },
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'auto', name: 'Auto' },
                { id: 'bypass_permissions', name: 'Bypass' },
                { id: 'plan', name: 'Plan' },
              ],
            },
          };
        }
        if (method === 'session/prompt') {
          return {
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 2, totalTokens: 17 },
          };
        }
        return {};
      });
  const adapter = new QoderAdapter(
    {
      cwd: '/tmp',
      permissionMode: 'default',
      turnTimeoutMin: 30,
      cancelGraceMs: 20,
      probeVersion: () => '1.1.82',
      resolveSpawn: (args) => {
        spawnArgs = [...args];
        return { command: 'qodercli', args, label: 'qodercli', installType: 'native' };
      },
      createChannel: (transport) => {
        const channel = new FakeQoderChannel({ ...transport, respond });
        channelRef.current = channel;
        return channel;
      },
      ...opts,
    },
    (e) => events.push(e),
  );
  const channel = {
    get calls() { return channelRef.current?.calls ?? []; },
    get notifications() { return channelRef.current?.notifications ?? []; },
    get responses() { return channelRef.current?.responses ?? []; },
    get errors() { return channelRef.current?.errors ?? []; },
    push: (msg: Parameters<FakeQoderChannel['push']>[0]) => channelRef.current?.push(msg),
    setResponder: (fn: Parameters<FakeQoderChannel['setResponder']>[0]) => channelRef.current?.setResponder(fn),
    exit: (code?: number | null) => channelRef.current?.exit(code),
  };
  return { adapter, channel, events, spawnArgs: () => spawnArgs };
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T) =>
  events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);

describe('QoderAdapter（ACP）', () => {
  it('start：initialize + session/new → models/modes/thinking 投影', async () => {
    const { adapter, events, channel, spawnArgs } = harness();
    const { engineSessionId } = await adapter.start();
    expect(spawnArgs()).toEqual(expect.arrayContaining(['--context-window', '1000000']));
    expect(engineSessionId).toBe('sess-1');
    expect(channel.calls.map((c) => c.method)).toEqual(['initialize', 'session/new']);

    expect(of(events, 'models.update').at(-1)).toMatchObject({
      current: 'qwen3-coder',
      available: ['qwen3-coder', 'qwen3-max'],
    });
    expect(of(events, 'modes.update').at(-1)).toMatchObject({
      current: 'default',
      available: ['default', 'auto', 'yolo'],
      planMode: false,
    });
    await adapter.dispose();
  });

  it('prompt：session/prompt 的 usage 进 turn.ended（回合总量，不是会话累计）', async () => {
    const { adapter, events, channel } = harness();
    await adapter.start();
    await adapter.prompt('hello');
    const ended = of(events, 'turn.ended').at(-1);
    expect(ended?.stopReason).toBe('end_turn');
    expect(ended?.usage).toMatchObject({ inputTokens: 12, cachedInputTokens: 2, outputTokens: 5 });
    const prompt = channel.calls.find((c) => c.method === 'session/prompt');
    expect(prompt?.params).toMatchObject({ sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hello' }] });
    await adapter.dispose();
  });

  it('session/update：agent_message_chunk / agent_thought_chunk / plan / usage_update', async () => {
    const { adapter, events, channel } = harness();
    await adapter.start();
    const turn = adapter.prompt('hi');
    await Promise.resolve();
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一想' } } },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'completed' }, { content: '改代码', status: 'in_progress' }] },
      },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: 0.02, currency: 'USD' } } },
    });
    await turn;
    expect(of(events, 'text.delta').at(-1)?.text).toBe('你好');
    expect(of(events, 'thinking.delta').at(-1)?.text).toBe('想一想');
    expect(of(events, 'plan.update').at(-1)?.entries).toEqual([
      { content: '读代码', status: 'completed' },
      { content: '改代码', status: 'in_progress' },
    ]);
    expect(of(events, 'usage.update').at(-1)).toMatchObject({ used: 1200, size: 200000, costUsd: 0.02 });
    await adapter.dispose();
  });

  it('tool_call / tool_call_update：Task 卡带 subagent 与 taskPrompt，终态防回退', async () => {
    const { adapter, events, channel } = harness();
    await adapter.start();
    const turn = adapter.prompt('hi');
    await Promise.resolve();
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          title: 'Explore',
          kind: 'other',
          status: 'in_progress',
          rawInput: { subagent_type: 'Explore', description: '找入口', prompt: '找出登录入口' },
        },
      },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 't1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: '找到了' } }],
        },
      },
    });
    // 迟到的 in_progress 不得把已完成打回
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' } },
    });
    await turn;
    const cards = of(events, 'tool.upsert').filter((e) => e.toolCallId === 't1');
    expect(cards[0]).toMatchObject({ toolKind: 'task', status: 'in_progress' });
    expect(cards[0]?.content?.taskPrompt).toBe('找出登录入口');
    expect(cards[0]?.content?.subagent?.agentType).toBe('Explore');
    expect(cards.at(-1)).toMatchObject({ status: 'completed' });
    expect(cards.find((c) => c.status === 'completed')?.content?.text).toBe('找到了');
    await adapter.dispose();
  });

  it('toolKind 兜底：Qoder 的 kind 恒为 other，按 name 前缀认 Edit/Read/Search/Bash', async () => {
    let finishPrompt: ((v: unknown) => void) | undefined;
    const { adapter, events, channel } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return new Promise((resolve) => { finishPrompt = resolve; });
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    await Promise.resolve();
    const pushTool = (update: Record<string, unknown>): void => {
      channel.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update } });
    };
    // 真实帧形状（2026-11-04 实测）：kind=other、name="Edit <path>"、title=<path>，
    // diff 在 content 里。只认 kind 会让这张卡退化成活动组普通行。
    pushTool({
      sessionUpdate: 'tool_call',
      toolCallId: 'edit-1',
      kind: 'other',
      name: 'Edit /tmp/a.ts',
      title: '/tmp/a.ts',
      status: 'completed',
      rawInput: { file_path: '/tmp/a.ts', old_string: 'a', new_string: 'b' },
      content: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'a', newText: 'b' }],
    });
    pushTool({
      sessionUpdate: 'tool_call',
      toolCallId: 'read-1',
      kind: 'other',
      name: 'Read /tmp/a.ts',
      title: '/tmp/a.ts',
      status: 'completed',
      rawInput: { file_path: '/tmp/a.ts' },
    });
    pushTool({
      sessionUpdate: 'tool_call',
      toolCallId: 'search-1',
      kind: 'other',
      name: 'Search needle',
      title: '/tmp/a.ts',
      status: 'completed',
    });
    pushTool({
      sessionUpdate: 'tool_call',
      toolCallId: 'bash-1',
      kind: 'other',
      name: 'Bash',
      title: 'echo hi',
      status: 'completed',
      rawInput: { command: 'echo hi' },
    });
    finishPrompt?.({ stopReason: 'end_turn' });
    await turn;

    const card = (id: string) => of(events, 'tool.upsert').filter((e) => e.toolCallId === id).at(-1);
    expect(card('edit-1')).toMatchObject({
      toolKind: 'edit',
      toolName: 'Edit /tmp/a.ts',
      content: { changeKind: 'modify', diff: { path: '/tmp/a.ts', oldText: 'a', newText: 'b' } },
    });
    expect(card('read-1')?.toolKind).toBe('read');
    expect(card('search-1')?.toolKind).toBe('read');
    expect(card('bash-1')?.toolKind).toBe('execute');
    await adapter.dispose();
  });

  it('permission：request_permission 出卡，answerPermission 回 selected', async () => {
    let finishPrompt: ((v: unknown) => void) | undefined;
    const { adapter, events, channel } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return new Promise((resolve) => { finishPrompt = resolve; });
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    await Promise.resolve();
    channel.push({
      jsonrpc: '2.0',
      id: 77,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-1',
        toolCall: { toolCallId: 't2', title: '运行 ls', rawInput: { command: 'ls' } },
        options: [
          { optionId: 'allow', name: '允许', kind: 'allow_once' },
          { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
        ],
      },
    });
    const req = of(events, 'permission.request').at(-1);
    expect(req).toMatchObject({ requestId: '77', title: '运行 ls', body: 'ls' });
    adapter.answerPermission('77', 'allow');
    expect(channel.responses.at(-1)).toEqual({ id: 77, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
    expect(of(events, 'permission.resolved').at(-1)).toMatchObject({ requestId: '77', optionId: 'allow' });
    finishPrompt?.({ stopReason: 'end_turn' });
    await turn;
    await adapter.dispose();
  });

  it('setModel / setMode / setPlanMode：走 ACP 会话方法并更新投影', async () => {
    const { adapter, events, channel } = harness();
    await adapter.start();
    await adapter.setModel('qwen3-max');
    expect(channel.calls.find((c) => c.method === 'session/set_model')?.params).toEqual({
      sessionId: 'sess-1',
      modelId: 'qwen3-max',
    });
    await adapter.setMode('yolo');
    expect(channel.calls.find((c) => c.method === 'session/set_mode')?.params).toEqual({
      sessionId: 'sess-1',
      modeId: 'bypass_permissions',
    });
    await adapter.setPlanMode(true);
    expect(channel.calls.filter((c) => c.method === 'session/set_mode').at(-1)?.params).toEqual({
      sessionId: 'sess-1',
      modeId: 'plan',
    });
    expect(of(events, 'modes.update').at(-1)?.current).toBe('yolo');
    expect(of(events, 'modes.update').at(-1)?.planMode).toBe(true);
    await adapter.dispose();
  });

  it('fork：session/fork 返回新 id；未实现时返回 null', async () => {
    const { adapter, channel } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/fork') return { sessionId: 'sess-fork' };
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.fork()).resolves.toEqual({ engineSessionId: 'sess-fork' });
    channel.setResponder((method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'sess-1' };
      throw new Error('method not found');
    });
    await expect(adapter.fork()).resolves.toBeNull();
    await adapter.dispose();
  });

  it('cancel：发 session/cancel 并把挂起审批回 cancelled', async () => {
    const { adapter, channel, events } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return new Promise(() => undefined); // 永不回执，模拟长回合
        return {};
      },
    });
    await adapter.start();
    void adapter.prompt('hi');
    await Promise.resolve();
    channel.push({
      jsonrpc: '2.0',
      id: 88,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-1',
        toolCall: { toolCallId: 't3', title: '需要授权' },
        options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
      },
    });
    await adapter.cancel();
    expect(channel.notifications.at(-1)).toMatchObject({ method: 'session/cancel', params: { sessionId: 'sess-1' } });
    expect(channel.responses.at(-1)).toEqual({ id: 88, result: { outcome: { outcome: 'cancelled' } } });
    expect(of(events, 'turn.ended').at(-1)?.stopReason).toBe('cancelled');
    await adapter.dispose();
  });
});

// ------------------------------------------------- 错误分类：BYOK 排队 vs 官方额度

const USAGE_LIMIT = "You've reached your usage limit. Please upgrade your subscription plan.";

function quotaHarness(modelId: string, isByok: boolean, queue?: { max?: number; delayMs?: number }) {
  return harness({
    modelId,
    isByokModel: (id) => isByok && id.startsWith('qoder-hub/'),
    ...(queue?.max !== undefined ? { queueMaxRetries: queue.max } : {}),
    ...(queue?.delayMs !== undefined ? { queueRetryDelayMs: queue.delayMs } : {}),
    respond: (method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') {
        return {
          sessionId: 'sess-1',
          models: { currentModelId: modelId, availableModels: [{ modelId }] },
        };
      }
      if (method === 'session/prompt') throw new QoderTransportError(USAGE_LIMIT, 500);
      return {};
    },
  });
}

describe('QoderAdapter 错误分类（BYOK 排队 vs 官方额度）', () => {
  it('BYOK 模型 → 排队：不在适配器内重试（同回合只发一次 prompt），按 qoder-upstream-queue 收尾', async () => {
    const { adapter, events, channel } = quotaHarness('qoder-hub/Ultimate-200K', true, { max: 2, delayMs: 1 });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(USAGE_LIMIT);

    // 2026-11-11 结论：ACP 没有「恢复上一 turn」的原语，重试只能新建一轮并只发
    // 一句「继续」——服务端看到的是不断出现的新请求，队列位置每次归零。故适配器内
    // 重试关闭：单次 session/prompt 吃满网关 hold，到期按排队错误收尾。
    const prompts = channel.calls.filter((c) => c.method === 'session/prompt');
    expect(prompts).toHaveLength(1);
    expect(of(events, 'system.notice').map((n) => n.text).some((t) => t.includes('自动重试'))).toBe(false);

    // 整个过程只开一个 turn：排队不再「同回合内反复重发」，也不提前结束。
    expect(of(events, 'turn.started')).toHaveLength(1);
    expect(of(events, 'turn.ended')).toHaveLength(1);
    expect(of(events, 'turn.ended')[0]?.stopReason).toBe('error');

    const err = of(events, 'error').at(-1);
    expect(err).toMatchObject({
      source: 'provider',
      code: 'qoder-upstream-queue',
      transient: false,
    });
    expect(err?.retryDelayMs).toBeUndefined();
    expect(err?.retryMaxAttempts).toBeUndefined();
    expect(err?.quotaExhausted).toBeUndefined();
    await adapter.dispose();
  });

  it('排队错误不改写请求：单次 prompt 保留用户原文，「继续」重试通道关闭', async () => {
    const prompts: unknown[] = [];
    const { adapter, events } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      queueMaxRetries: 1,
      queueRetryDelayMs: 1,
      respond: (method, params) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') {
          return {
            sessionId: 'sess-1',
            models: { currentModelId: 'qoder-hub/Ultimate-200K', availableModels: [{ modelId: 'qoder-hub/Ultimate-200K' }] },
          };
        }
        if (method === 'session/prompt') {
          prompts.push(params);
          throw new QoderTransportError(USAGE_LIMIT, 500);
        }
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(USAGE_LIMIT);

    // 旧实现会把第二次请求改写成「继续」并把队列位置清零；现在只发用户原文一次。
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ prompt: [{ type: 'text', text: 'hi' }] });
    expect(of(events, 'system.notice').map((n) => n.text).some((t) => t.includes('上游已恢复'))).toBe(false);
    await adapter.dispose();
  });

  it('BYOK 504/Internal server error → 同一 turn 内灰色重试，不出红卡', async () => {
    let attempt = 0;
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      queueRetryDelayMs: 1,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') {
          return {
            sessionId: 'sess-1',
            models: { currentModelId: 'qoder-hub/Ultimate-200K', availableModels: [{ modelId: 'qoder-hub/Ultimate-200K' }] },
          };
        }
        if (method === 'session/prompt') {
          attempt += 1;
          if (attempt === 1) throw new QoderTransportError('Internal server error. Report Issue (input /feedback)', 500);
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    await adapter.start();
    await adapter.prompt('hi');
    expect(attempt).toBe(2);
    expect(of(events, 'turn.started')).toHaveLength(1);
    expect(of(events, 'error')).toHaveLength(0);
    const notices = of(events, 'system.notice').map((n) => n.text);
    expect(notices.some((t) => t.includes('瞬时故障'))).toBe(true);
    expect(channel.calls.filter((c) => c.method === 'session/prompt')).toHaveLength(2);
    await adapter.dispose();
  });

  it('官方模型 → 额度耗尽：不可重试、quotaExhausted、停链语义', async () => {
    const { adapter, events } = quotaHarness('ultimate', false);
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(USAGE_LIMIT);

    const err = of(events, 'error').at(-1);
    expect(err).toMatchObject({
      source: 'provider',
      code: 'qoder-quota-exhausted',
      transient: false,
      quotaExhausted: true,
    });
    expect(err?.retryMaxAttempts).toBeUndefined();
    expect(err?.retryDelayMs).toBeUndefined();
    expect(err?.message).toContain('额度已用完');
    // 赛马编排器读 turn.ended 的额度哨兵 → 官方额度耗尽不得被当成普通故障重跑。
    expect(of(events, 'turn.ended').at(-1)?.quotaExhausted).toBe(true);
    await adapter.dispose();
  });

  it('普通传输错误保持原语义（qoder-rpc-500 + transient）', async () => {
    const { adapter, events } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') throw new QoderTransportError('internal server error', 500);
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow('internal server error');

    const err = of(events, 'error').at(-1);
    expect(err).toMatchObject({ code: 'qoder-rpc-500', transient: true });
    expect(err?.message).toContain('Qoder 引擎错误');
    expect(err?.quotaExhausted).toBeUndefined();
    expect(err?.retryDelayMs).toBeUndefined();
    await adapter.dispose();
  });

  it('settings provider 解析：只认 openai-compatible / anthropic-compatible', () => {
    expect(
      parseQoderByokProviderIds({
        providers: {
          'qoder-hub': { type: 'openai-compatible', apiKey: 'never-read', baseUrl: 'http://never-read' },
          officialish: { type: 'openai' },
          'corp-anthropic': { type: 'anthropic-compatible' },
          broken: null,
        },
      }),
    ).toEqual(['qoder-hub', 'corp-anthropic']);
    expect(parseQoderByokProviderIds({ providers: [] })).toEqual([]);
    expect(parseQoderByokProviderIds(undefined)).toEqual([]);
  });

  it('模型前缀判定：provider 表命中才算 BYOK；官方模型 id 无 `/`', () => {
    expect(qoderIsByokModel('qoder-hub/Ultimate-200K', ['qoder-hub'])).toBe(true);
    expect(qoderIsByokModel('other/Model', ['qoder-hub'])).toBe(false);
    expect(qoderIsByokModel('ultimate', ['qoder-hub'])).toBe(false);
    expect(qoderIsByokModel('', ['qoder-hub'])).toBe(false);
  });
});

describe('QoderAdapter provider 错误正文抑制', () => {
  it('错误回合：qodercli 以 agent_message_chunk 下发的 [Error] 正文不进 transcript', async () => {
    let rejectPrompt: ((err: Error) => void) | undefined;
    const pending = new Promise((_resolve, reject) => {
      rejectPrompt = reject;
    });
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      queueMaxRetries: 0,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') {
          return {
            sessionId: 'sess-1',
            models: { currentModelId: 'qoder-hub/Ultimate-200K', availableModels: [{ modelId: 'qoder-hub/Ultimate-200K' }] },
          };
        }
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "[Error] You've reached" } },
      },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' your usage limit. Please upgrade your subscription plan.' },
        },
      },
    });
    rejectPrompt?.(new QoderTransportError(USAGE_LIMIT, 500));
    await expect(turn).rejects.toThrow(USAGE_LIMIT);

    expect(of(events, 'text.delta')).toHaveLength(0);
    expect(of(events, 'error').at(-1)?.code).toBe('qoder-upstream-queue');
    await adapter.dispose();
  });

  it('成功回合：纯 [Error] 正文仍被丢弃，不因 end_turn 回灌', async () => {
    let resolvePrompt: ((v: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolvePrompt = resolve;
    });
    const { adapter, events, channel } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: USAGE_LIMIT } },
      },
    });
    resolvePrompt?.({ stopReason: 'end_turn' });
    await turn;

    expect(of(events, 'text.delta')).toHaveLength(0);
    await adapter.dispose();
  });

  it('成功回合：错误正文与真实回答同帧时只保留真实回答', async () => {
    let resolvePrompt: ((v: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolvePrompt = resolve;
    });
    const { adapter, events, channel } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${USAGE_LIMIT}完美！让我详细总结一下。` },
        },
      },
    });
    resolvePrompt?.({ stopReason: 'end_turn' });
    await turn;

    const text = of(events, 'text.delta').map((e) => e.text).join('');
    expect(text).toBe('完美！让我详细总结一下。');
    await adapter.dispose();
  });
});

describe('QoderAdapter BYOK 排队公告', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function noticeHarness() {
    let finish: ((v: unknown) => void) | undefined;
    const h = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') {
          return {
            sessionId: 'sess-1',
            models: { currentModelId: 'qoder-hub/Ultimate-200K', availableModels: [{ modelId: 'qoder-hub/Ultimate-200K' }] },
          };
        }
        if (method === 'session/prompt') return new Promise((resolve) => { finish = resolve; });
        return {};
      },
    });
    return { ...h, finish: () => finish };
  }

  it('排队公告按 30s → 60s → 120s → 300s 递进续报已等待时长', async () => {
    vi.useFakeTimers();
    const { adapter, events, finish } = noticeHarness();
    await adapter.start();
    const turn = adapter.prompt('hi');

    await vi.advanceTimersByTimeAsync(30_000);
    expect(of(events, 'system.notice')).toHaveLength(1);
    expect(of(events, 'system.notice')[0]?.text).toContain('排队中');

    await vi.advanceTimersByTimeAsync(60_000); // t=90s
    expect(of(events, 'system.notice')).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(120_000); // t=210s
    expect(of(events, 'system.notice')).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(300_000); // t=510s
    expect(of(events, 'system.notice')).toHaveLength(4);

    await vi.advanceTimersByTimeAsync(300_000); // t=810s
    expect(of(events, 'system.notice')).toHaveLength(5);
    expect(of(events, 'system.notice').at(-1)?.text).toContain('810 秒');

    finish()?.({ stopReason: 'end_turn' });
    await turn;
    await adapter.dispose();
  });

  it('首个内容帧清掉定时器 → 不再发公告', async () => {
    vi.useFakeTimers();
    const { adapter, events, channel, finish } = noticeHarness();
    await adapter.start();
    const turn = adapter.prompt('hi');

    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(of(events, 'system.notice')).toHaveLength(0);

    finish()?.({ stopReason: 'end_turn' });
    await turn;
    await adapter.dispose();
  });
});

  it('长回合之后遇到排队：同样不在适配器内重试（单次 prompt 直接以排队错误收尾）', async () => {
    let attempt = 0;
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Kimi-K3.1-Pro-1M',
      isByokModel: () => true,
      queueMaxWaitMs: 50,
      queueRetryDelayMs: 1,
      respond: async (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') {
          attempt += 1;
          // 回合已经跑了远超排队预算的时长，此时才遇到排队。
          await new Promise((resolve) => setTimeout(resolve, 80));
          throw new QoderTransportError('Chat Completions 流内错误：upstream queue busy for this model; retry in 300s', 500);
        }
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(/upstream queue busy/);

    expect(attempt).toBe(1);
    expect(channel.calls.filter((c) => c.method === 'session/prompt')).toHaveLength(1);
    expect(of(events, 'error').at(-1)?.code).toBe('qoder-upstream-queue');
    expect(of(events, 'turn.ended')[0]?.stopReason).toBe('error');
    await adapter.dispose();
  });

// ---------------------------------------- 连接被对端关闭（网关重启/网络抖动）

describe('QoderAdapter 瞬时断连重试', () => {
  const SOCKET_CLOSED = 'The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()';

  it('socket 被关闭 → 同一 turn 内重试，不判成整轮失败', async () => {
    let attempt = 0;
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Kimi-K3.1-Pro-1M',
      isByokModel: () => true,
      queueRetryDelayMs: 1,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') {
          attempt += 1;
          if (attempt === 1) throw new QoderTransportError(SOCKET_CLOSED, 500);
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    await adapter.start();
    await adapter.prompt('hi');

    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'turn.started')).toHaveLength(1);
    expect(of(events, 'turn.ended')[0]?.stopReason).toBe('end_turn');
    expect(channel.calls.filter((c) => c.method === 'session/prompt')).toHaveLength(2);
    const notices = of(events, 'system.notice').map((n) => n.text);
    expect(notices.some((t) => t.includes('瞬时故障'))).toBe(true);
    await adapter.dispose();
  });

  it('连续断连超过上限才如实失败', async () => {
    const { adapter, events } = harness({
      modelId: 'qoder-hub/Kimi-K3.1-Pro-1M',
      isByokModel: () => true,
      queueRetryDelayMs: 1,
      queueTransientMaxRetries: 1,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') throw new QoderTransportError(SOCKET_CLOSED, 500);
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(SOCKET_CLOSED);

    expect(of(events, 'error')).toHaveLength(1);
    expect(of(events, 'error')[0]?.code).toBe('qoder-rpc-500');
    await adapter.dispose();
  });
});

// ------------------------------------------- hub 排队文案（native 通道，300s hold）

/** hub hold 预算耗尽后经 qodercli 包装的真实文案（2026-11-05 线上实测）。 */
const HUB_QUEUE_BUSY = 'Chat Completions 流内错误：upstream queue busy for this model; retry in 300s';

describe('QoderAdapter hub 排队文案识别', () => {
  it('upstream queue busy → 不在适配器内重试，按排队错误收尾（不判成引擎故障）', async () => {
    let attempt = 0;
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      queueMaxRetries: 1,
      queueRetryDelayMs: 1,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') {
          return {
            sessionId: 'sess-1',
            models: { currentModelId: 'qoder-hub/Ultimate-200K', availableModels: [{ modelId: 'qoder-hub/Ultimate-200K' }] },
          };
        }
        if (method === 'session/prompt') {
          attempt += 1;
          throw new QoderTransportError(HUB_QUEUE_BUSY, 500);
        }
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(HUB_QUEUE_BUSY);

    expect(attempt).toBe(1);
    expect(channel.calls.filter((c) => c.method === 'session/prompt')).toHaveLength(1);
    expect(of(events, 'error')).toHaveLength(1);
    expect(of(events, 'error')[0]?.code).toBe('qoder-upstream-queue');
    expect(of(events, 'turn.ended')[0]?.stopReason).toBe('error');
    await adapter.dispose();
  });

  it('排队未放行 → qoder-upstream-queue，且不套「Qoder 引擎错误」前缀', async () => {
    const { adapter, events } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      queueMaxRetries: 1,
      queueRetryDelayMs: 1,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') throw new QoderTransportError(HUB_QUEUE_BUSY, 500);
        return {};
      },
    });
    await adapter.start();
    await expect(adapter.prompt('hi')).rejects.toThrow(HUB_QUEUE_BUSY);

    const err = of(events, 'error').at(-1);
    expect(err?.code).toBe('qoder-upstream-queue');
    // 无适配器内重试 → 走「网关已等到本次上限」档文案（不是「重试 N 次仍未成功」）。
    expect(err?.message).toContain('上游排队未放行');
    expect(err?.message).not.toContain('Qoder 引擎错误');
    expect(err?.message).not.toContain('upstream queue busy');
    await adapter.dispose();
  });

  it('纯 [Error] Chat Completions 流内错误正文：不进 transcript', async () => {
    let rejectPrompt: ((e: unknown) => void) | undefined;
    const pending = new Promise((_resolve, reject) => {
      rejectPrompt = reject;
    });
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      queueMaxRetries: 0,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `[Error] ${HUB_QUEUE_BUSY}` },
        },
      },
    });
    rejectPrompt?.(new QoderTransportError(HUB_QUEUE_BUSY, 500));
    await expect(turn).rejects.toThrow(HUB_QUEUE_BUSY);

    expect(of(events, 'text.delta')).toHaveLength(0);
    await adapter.dispose();
  });

  it('错误正文与真实回答同帧：只下发真实回答', async () => {
    let resolvePrompt: ((v: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolvePrompt = resolve;
    });
    const { adapter, events, channel } = harness({
      modelId: 'qoder-hub/Ultimate-200K',
      isByokModel: () => true,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `[Error] ${HUB_QUEUE_BUSY}\n好的，我继续。` },
        },
      },
    });
    resolvePrompt?.({ stopReason: 'end_turn' });
    await turn;

    const text = of(events, 'text.delta').map((e) => e.text).join('');
    expect(text).toBe('好的，我继续。');
    await adapter.dispose();
  });

  it('permission：unattended 自动选 allow*，不弹卡', async () => {
    let resolvePrompt: ((v: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolvePrompt = resolve;
    });
    const { adapter, events, channel } = harness({
      unattended: true,
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();
    const turn = adapter.prompt('hi');
    channel.push({
      jsonrpc: '2.0',
      id: 9,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-1',
        toolCall: { toolCallId: 't9', title: '运行 ls' },
        options: [
          { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
          { optionId: 'allow', name: '允许', kind: 'allow_once' },
        ],
      },
    });
    expect(channel.responses.at(-1)).toEqual({
      id: 9,
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    expect(of(events, 'permission.request')).toHaveLength(0);
    resolvePrompt?.({ stopReason: 'end_turn' });
    await turn;
    await adapter.dispose();
  });

  it('session/update：config_option_update 同步 model/thinking；plan_removed 不产生 plan.update', async () => {
    const { adapter, events, channel } = harness();
    await adapter.start();
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'qwen3-max',
              options: [{ value: 'qwen3-coder' }, { value: 'qwen3-max' }],
            },
            {
              id: 'reasoning_effort',
              name: 'Reasoning',
              type: 'select',
              currentValue: 'high',
              options: [{ value: 'low' }, { value: 'high' }],
            },
          ],
        },
      },
    });
    expect(of(events, 'models.update').at(-1)?.current).toBe('qwen3-max');
    expect(of(events, 'thinking.update').at(-1)).toMatchObject({
      current: 'high',
      available: ['low', 'high'],
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'plan_removed' } },
    });
    // qoder 原本没有 plan_update 分支：仍落 unknown-event 审计，不得发 plan.update。
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: 'plan_update', entries: [{ content: 'x', status: 'pending' }] } },
    });
    expect(of(events, 'plan.update')).toHaveLength(0);
    await adapter.dispose();
  });

  it('AcpSessionCore 语义：终态工具卡不被迟到 in_progress 回滚且 usage_update 保留上下文与 rawInput', async () => {
    let resolvePrompt: ((value: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolvePrompt = resolve;
    });
    const { adapter, events, channel } = harness({
      respond: (method) => {
        if (method === 'initialize') return { protocolVersion: 1 };
        if (method === 'session/new') return { sessionId: 'sess-1' };
        if (method === 'session/prompt') return pending;
        return {};
      },
    });
    await adapter.start();

    const promptPromise = adapter.prompt('verify acp core');

    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'usage_update', used: 3200, size: 128_000, cost: { amount: 0.05, currency: 'USD' } },
      },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'q-term', title: 'Read file', kind: 'read', status: 'completed', rawInput: { path: 'a.ts' } },
      },
    });
    channel.push({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'q-term', status: 'in_progress' },
      },
    });
    resolvePrompt?.({
      stopReason: 'end_turn',
      usage: { inputTokens: 300, outputTokens: 30, totalTokens: 330 },
    });
    await promptPromise;

    const frames = of(events, 'tool.upsert').filter((ev) => ev.toolCallId === 'q-term');
    expect(frames.length).toBeGreaterThanOrEqual(1);
    expect(frames.every((ev) => ev.status === 'completed')).toBe(true);
    expect(of(events, 'usage.update').at(-1)).toMatchObject({ used: 3200, size: 128_000, costUsd: 0.05 });
    expect(of(events, 'turn.ended').at(-1)?.usage).toMatchObject({ contextUsed: 3200, contextMax: 128_000 });
    await adapter.dispose();
  });

  it('dispose 在活动回合中只发 session.status=closed，不补发 turn.ended 或 idle（契约 529）', async () => {
    let rejectPrompt: ((err: Error) => void) | undefined;
    let disposedCount = 0;
    const events: EngineEvent[] = [];
    const adapter = new QoderAdapter(
      {
        cwd: '/tmp',
        permissionMode: 'default',
        turnTimeoutMin: 30,
        cancelGraceMs: 20,
        probeVersion: () => '1.1.82',
        resolveSpawn: (args) => ({ command: 'qodercli', args, label: 'qodercli', installType: 'native' }),
        createChannel: (transport) => {
          const base = new FakeQoderChannel({
            ...transport,
            respond: (method) => {
              if (method === 'initialize') return { protocolVersion: 1 };
              if (method === 'session/new') return { sessionId: 'sess-active-dispose' };
              if (method === 'session/prompt') {
                return new Promise((_resolve, reject) => {
                  rejectPrompt = reject;
                });
              }
              return {};
            },
          });
          return {
            pid: base.pid,
            request: (method, params, opts) => base.request(method, params, opts),
            notify: (method, params) => base.notify(method, params),
            respond: (id, result) => base.respond(id, result),
            respondError: (id, code, message) => base.respondError(id, code, message),
            dispose: async () => {
              disposedCount += 1;
              rejectPrompt?.(new Error('channel disposed'));
              await base.dispose();
            },
          };
        },
      },
      (e) => events.push(e),
    );

    await adapter.start();
    const turnPromise = adapter.prompt('active turn before dispose');
    await vi.waitFor(() => {
      expect(rejectPrompt).toBeDefined();
    });

    expect(of(events, 'turn.started')).toHaveLength(1);
    const beforeDisposeCount = events.length;

    await adapter.dispose();
    await turnPromise;

    expect(disposedCount).toBe(1);
    expect(of(events, 'turn.ended')).toHaveLength(0);
    expect(of(events, 'error')).toHaveLength(0);
    const afterDispose = events.slice(beforeDisposeCount);
    expect(afterDispose).toEqual([{ type: 'session.status', status: 'closed', detail: 'engine-exited' }]);
  });
});

