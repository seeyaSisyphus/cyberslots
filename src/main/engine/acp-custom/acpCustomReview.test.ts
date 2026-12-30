import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { CustomAcpProfileStore, type SafeStoragePort } from '../../config/customAcpProfileStore';
import { CustomAcpAdapter, type CustomAcpAdapterOptions } from './CustomAcpAdapter';
import { ACP_CUSTOM_WIRE_DECODER } from './acpWireDecoder';
import {
  CustomAcpRpcError,
  classifyCustomAcpError,
  inspectOversizedRpcFrame,
  redactUnknownValue,
} from './dialect/jsonRpc';
import { NdjsonAcpChannel } from './ndjsonAcpChannel';

type RpcHandler = (params: Record<string, unknown>, msg: { id: number; method: string }) => void | 'hold';

class FakeAcp {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  readonly responses: Array<{ id: number | string; result?: unknown; error?: { code: number; message: string } }> = [];
  readonly handlers = new Map<string, RpcHandler>();
  configOptions: Array<Record<string, unknown>> = [];
  models: Record<string, unknown> | undefined;
  modes: Record<string, unknown> = { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'yolo' }, { id: 'plan' }] };
  private carry = '';

  constructor() {
    this.stdin.on('data', (chunk: Buffer) => {
      this.carry += chunk.toString('utf8');
      const lines = this.carry.split('\n');
      this.carry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as {
          id?: number | string;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { code: number; message: string };
        };
        if (!msg.method) {
          if (msg.id !== undefined) {
            this.responses.push({
              id: msg.id,
              ...(msg.result !== undefined ? { result: msg.result } : {}),
              ...(msg.error !== undefined ? { error: msg.error } : {}),
            });
          }
          continue;
        }
        const params = msg.params ?? {};
        const reqId = typeof msg.id === 'number' ? msg.id : 0;
        this.requests.push({ id: reqId, method: msg.method, params });
        const handler = this.handlers.get(msg.method);
        if (handler) {
          if (handler(params, { id: reqId, method: msg.method }) === 'hold') continue;
        } else {
          this.respondDefault(reqId, msg.method, params);
        }
      }
    });
  }

  send(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  result(id: number, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  error(id: number, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private respondDefault(id: number, method: string, params: Record<string, unknown>): void {
    if (method === 'initialize') {
      this.result(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {}, close: {} },
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
        },
      });
      return;
    }
    if (method === 'session/new') {
      this.result(id, { sessionId: 'session-1', configOptions: this.configOptions, models: this.models, modes: this.modes });
      return;
    }
    if (method === 'session/load' || method === 'session/resume') {
      this.result(id, { sessionId: params.sessionId, configOptions: this.configOptions, models: this.models, modes: this.modes });
      return;
    }
    if (method === 'session/prompt') {
      this.result(id, { stopReason: 'end_turn' });
      return;
    }
    if (method === 'session/fork') {
      this.result(id, { sessionId: 'fork-2' });
      return;
    }
    if (method === 'session/set_model' || method === 'session/set_mode' || method === 'session/close') {
      this.result(id, {});
      return;
    }
    if (method === 'session/set_config_option') {
      const configId = String(params.configId ?? '');
      const value = String(params.value ?? '');
      this.configOptions = this.configOptions.map((opt) => opt.id === configId ? { ...opt, currentValue: value } : opt);
      this.result(id, { configOptions: this.configOptions });
      return;
    }
    this.error(id, -32601, 'Method not found');
  }
}

function safeStorage(): SafeStoragePort {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`),
    decryptString: (buf) => {
      const value = buf.toString();
      if (!value.startsWith('enc:')) throw new Error('bad ciphertext');
      return value.slice(4);
    },
  };
}

function options(model = 'alpha', effort = 'medium'): Array<Record<string, unknown>> {
  return [
    { id: 'model', category: 'model', currentValue: model, options: [{ value: 'alpha' }, { value: 'beta' }] },
    { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
  ];
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Custom ACP review regressions', () => {
  let rootDir: string;
  let store: CustomAcpProfileStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'acp-review-'));
    store = new CustomAcpProfileStore({ dataDir: () => rootDir, safeStorage: safeStorage() });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  async function makeAdapter(
    agent: FakeAcp,
    events: EngineEvent[],
    extra: Partial<CustomAcpAdapterOptions> = {},
  ): Promise<CustomAcpAdapter> {
    await store.upsert({ id: 'review', label: 'Review', enabled: true, command: process.execPath, args: [] });
    return new CustomAcpAdapter({
      profileId: 'review',
      cwd: rootDir,
      store,
      createTransport: () => ({
        stdin: agent.stdin,
        stdout: agent.stdout,
        dispose: async () => {
          agent.stdin.end();
          agent.stdout.end();
        },
      }),
      ...extra,
    }, (event) => events.push(event));
  }

  it('看门狗尊重 0=关闭，且待答权限不会被误判为僵死', async () => {
    vi.useFakeTimers();
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { turnTimeoutMin: 0 });
    const cancel = vi.spyOn(adapter, 'cancel');
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', () => 'hold');
      const pending = adapter.prompt('held');
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(60 * 60_000);
      expect(cancel).not.toHaveBeenCalled();
      const req = agent.requests.find((r) => r.method === 'session/prompt')!;
      agent.result(req.id, { stopReason: 'end_turn' });
      await pending;
    } finally {
      await adapter.dispose();
    }

    const permissionAgent = new FakeAcp();
    const permissionEvents: EngineEvent[] = [];
    const permissionAdapter = await makeAdapter(permissionAgent, permissionEvents, { turnTimeoutMin: 1 });
    const permissionCancel = vi.spyOn(permissionAdapter, 'cancel');
    try {
      await permissionAdapter.start();
      permissionAgent.handlers.set('session/prompt', () => {
        permissionAgent.send({
          jsonrpc: '2.0', id: 801, method: 'session/request_permission',
          params: {
            sessionId: 'session-1',
            toolCall: { toolCallId: 'tc-1', title: 'Run command' },
            options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
          },
        });
        return 'hold';
      });
      const pending = permissionAdapter.prompt('needs approval');
      await vi.advanceTimersByTimeAsync(0);
      expect(permissionEvents.some((e) => e.type === 'permission.request')).toBe(true);
      vi.advanceTimersByTime(120_000);
      expect(permissionCancel).not.toHaveBeenCalled();
      const question = permissionEvents.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request')!;
      permissionAdapter.answerPermission(question.requestId, 'once');
      const req = permissionAgent.requests.find((r) => r.method === 'session/prompt')!;
      permissionAgent.result(req.id, { stopReason: 'end_turn' });
      await pending;
      expect(permissionCancel).not.toHaveBeenCalled();
    } finally {
      await permissionAdapter.dispose();
    }
  });

  it('next-turn 模型会在下一 prompt 前真实重试；控制请求超时后写链可继续', async () => {
    const agent = new FakeAcp();
    agent.configOptions = options();
    const events: EngineEvent[] = [];
    let modelCalls = 0;
    agent.handlers.set('session/set_config_option', (params, msg) => {
      if (params.configId !== 'model') return;
      modelCalls += 1;
      if (modelCalls === 1) {
        agent.result(msg.id, { configOptions: options('alpha', 'medium') });
        return;
      }
      agent.configOptions = options('beta', 'high');
      agent.result(msg.id, { configOptions: agent.configOptions });
    });
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      expect(await adapter.setModel('beta')).toBe('next-turn');
      await adapter.prompt('retry model');
      expect(modelCalls).toBe(2);
      expect(events.some((e) => e.type === 'models.update' && e.current === 'beta')).toBe(true);

      agent.handlers.set('session/set_mode', (_params, msg) => {
        agent.error(msg.id, -32603, 'mode write rejected');
      });
      await expect(adapter.setMode('yolo')).rejects.toThrow('mode write rejected');

      agent.handlers.delete('session/set_mode');
      let hold = true;
      agent.handlers.set('session/set_config_option', (params, msg) => {
        if (params.configId !== 'model') return;
        if (hold) {
          hold = false;
          return 'hold';
        }
        agent.configOptions = options('beta', 'high');
        agent.result(msg.id, { configOptions: agent.configOptions });
      });
      const shortTimeout = await makeAdapter(agent, [], { controlTimeoutMs: 10 });
      await shortTimeout.start();
      await expect(shortTimeout.setModel('beta')).rejects.toThrow(/timed out/);
      expect(await shortTimeout.setModel('beta')).toBe('next-turn');
      await shortTimeout.dispose();
    } finally {
      await adapter.dispose();
    }
  });

  it('resume 仅对明确不可用降级，内部错误与身份失配均 fail-closed', async () => {
    const internal = new FakeAcp();
    const adapter = await makeAdapter(internal, [], { resumeSessionId: 'old-session' });
    internal.handlers.set('session/resume', (_params, msg) => {
      internal.error(msg.id, -32603, 'internal failure');
    });
    await expect(adapter.start()).rejects.toThrow('internal failure');
    expect(internal.requests.some((r) => r.method === 'session/new')).toBe(false);
    await adapter.dispose();

    const mismatch = new FakeAcp();
    const mismatchAdapter = await makeAdapter(mismatch, [], { resumeSessionId: 'expected-old' });
    mismatch.handlers.set('session/resume', (_params, msg) => {
      mismatch.result(msg.id, { sessionId: 'different-new' });
    });
    await expect(mismatchAdapter.start()).rejects.toThrow(/identity mismatch/);
    expect(mismatch.requests.some((r) => r.method === 'session/new')).toBe(false);
    await mismatchAdapter.dispose();

    const unavailable = new FakeAcp();
    const events: EngineEvent[] = [];
    const fallbackAdapter = await makeAdapter(unavailable, events, { resumeSessionId: 'gone' });
    unavailable.handlers.set('session/resume', (_params, msg) => {
      unavailable.error(msg.id, -32004, 'Session not found');
    });
    await fallbackAdapter.start();
    expect(unavailable.requests.map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/load', 'session/set_mode']);
    expect(unavailable.requests.some((r) => r.method === 'session/new')).toBe(false);
    expect(events.some((e) => e.type === 'session.contextLost')).toBe(false);
    await fallbackAdapter.dispose();

    const loadFailure = new FakeAcp();
    const newEvents: EngineEvent[] = [];
    const newAdapter = await makeAdapter(loadFailure, newEvents, { resumeSessionId: 'gone-too' });
    loadFailure.handlers.set('session/resume', (_params, msg) => {
      loadFailure.error(msg.id, -32004, 'Session not found');
    });
    loadFailure.handlers.set('session/load', (_params, msg) => {
      loadFailure.error(msg.id, -32004, 'Session not found');
    });
    await newAdapter.start();
    expect(loadFailure.requests.map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/load', 'session/new', 'session/set_mode']);
    expect(newEvents.some((e) => e.type === 'session.contextLost')).toBe(true);
    await newAdapter.dispose();
  });

  it('fork 关闭失败不记成功，超时迟到分支也会关闭', async () => {
    const closeFailure = new FakeAcp();
    const adapter = await makeAdapter(closeFailure, []);
    closeFailure.handlers.set('session/close', (_params, msg) => {
      closeFailure.error(msg.id, -32603, 'close failed');
    });
    await adapter.start();
    expect(await adapter.fork()).toBeNull();
    await adapter.dispose();

    const late = new FakeAcp();
    const lateAdapter = await makeAdapter(late, []);
    late.handlers.set('session/fork', () => 'hold');
    await lateAdapter.start();
    vi.useFakeTimers();
    const pending = lateAdapter.fork();
    await vi.advanceTimersByTimeAsync(30_010);
    expect(await pending).toBeNull();
    const forkReq = late.requests.find((r) => r.method === 'session/fork')!;
    late.result(forkReq.id, { sessionId: 'late-fork' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.requests.some((r) => r.method === 'session/close' && r.params.sessionId === 'late-fork')).toBe(true);
    await lateAdapter.dispose();
  });

  it('启动与运行期 current_mode_update 均同步 Plan 状态', async () => {
    const agent = new FakeAcp();
    agent.modes = { currentModeId: 'plan', availableModes: [{ id: 'default' }, { id: 'plan' }] };
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      expect(events.some((e) => e.type === 'modes.update' && e.planMode === true && e.planSupported === true)).toBe(true);
      agent.send({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: 'session-1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } },
      });
      await flush();
      expect(events.filter((e) => e.type === 'modes.update').at(-1)).toMatchObject({ planMode: false });
    } finally {
      await adapter.dispose();
    }
  });

  it('elicitation 保留自由文本且非法数值保持待答', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', () => {
        agent.send({
          jsonrpc: '2.0', id: 811, method: 'elicitation/create',
          params: {
            sessionId: 'session-1', mode: 'form', message: 'Answer',
            requestedSchema: {
              type: 'object',
              properties: {
                note: { type: 'string', title: 'Note' },
                count: { type: 'integer', title: 'Count' },
              },
              required: ['note', 'count'],
            },
          },
        });
        return 'hold';
      });
      const pending = adapter.prompt('questions');
      await flush();
      const questions = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
      const textQuestion = questions.find((q) => q.title === 'Note')!;
      adapter.answerPermission(textQuestion.requestId, undefined, '  keep me\n');
      await flush();
      const numberQuestion = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request').find((q) => q.title === 'Count')!;
      expect(adapter.answerPermission(numberQuestion.requestId, undefined, 'not-a-number')).toMatchObject({ ok: false, error: expect.any(Error) });
      expect(adapter.answerPermission(numberQuestion.requestId, undefined, '3.14')).toMatchObject({ ok: false, error: expect.any(Error) });
      expect(adapter.answerPermission(numberQuestion.requestId, undefined, '')).toMatchObject({ ok: false, error: expect.any(Error) });
      expect(agent.requests.some((r) => r.method === 'elicitation/create')).toBe(false);
      expect(adapter.answerPermission(numberQuestion.requestId, undefined, '42')).toEqual({ ok: true });
      expect(adapter.answerPermission('missing-id', 'ok')).toEqual({ ok: false, ignored: true });
      agent.result(agent.requests.find((r) => r.method === 'session/prompt')!.id, { stopReason: 'end_turn' });
      await pending;
    } finally {
      await adapter.dispose();
    }
  });

  it('首次 prompt 失败会重种 systemPrompt，异 session 权限直接取消', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { systemPrompt: 'SYS-RULE', permissionMode: 'yolo' });
    try {
      await adapter.start();
      let calls = 0;
      agent.handlers.set('session/prompt', (_params, msg) => {
        calls += 1;
        if (calls === 1) agent.error(msg.id, -32603, 'first failed');
        else agent.result(msg.id, { stopReason: 'end_turn' });
      });
      await adapter.prompt('first');
      await adapter.prompt('retry');
      const promptCalls = agent.requests.filter((r) => r.method === 'session/prompt');
      expect(promptCalls).toHaveLength(2);
      for (const call of promptCalls) {
        expect(JSON.stringify(call.params.prompt)).toContain('SYS-RULE');
      }

      agent.handlers.set('session/prompt', () => {
        agent.send({
          jsonrpc: '2.0', id: 812, method: 'session/request_permission',
          params: {
            sessionId: 'other-session',
            toolCall: { toolCallId: 'other', title: 'Other session' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          },
        });
        return 'hold';
      });
      const pending = adapter.prompt('wrong session permission');
      await flush();
      expect(events.some((e) => e.type === 'permission.request' && e.title === 'Other session')).toBe(false);
      agent.result(agent.requests.filter((r) => r.method === 'session/prompt').at(-1)!.id, { stopReason: 'end_turn' });
      await pending;
    } finally {
      await adapter.dispose();
    }
  });

  it('工具正文全量保留，命令回显只剥精确前缀', () => {
    const large = `😀${'x'.repeat(40_000)}`;
    const decoded = ACP_CUSTOM_WIRE_DECODER({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'tc-large', status: 'completed',
          rawInput: { command: 'ls' },
          rawOutput: `ls\n${large}`,
        },
      },
    }, {});
    expect(decoded.intents[0]).toMatchObject({ content: { text: large } });

    const preview = ACP_CUSTOM_WIRE_DECODER({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'tc-preview', status: 'completed',
          rawInput: { value: '😀'.repeat(5_000) },
        },
      },
    }, {});
    expect(JSON.stringify(preview.intents[0])).not.toContain('\n…');
  });

  it('resume 累计水位按帧差分（cumulative 模式）；无可靠基线时只建基线不重复入账', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, {
      promptUsageMode: 'cumulative',
      resumeSessionId: 'session-1',
      initialPromptUsageBaseline: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 50 },
    });
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', (_params, msg) => {
        agent.result(msg.id, {
          stopReason: 'end_turn',
          usage: { inputTokens: 105, cachedReadTokens: 15, outputTokens: 60 },
        });
      });
      await adapter.prompt('delta');
      const ended = events.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended')!;
      expect(ended.usage).toMatchObject({ inputTokens: 20, cachedInputTokens: 5, outputTokens: 10 });
      expect(
        events.some(
          (e) =>
            e.type === 'session.meta' &&
            e.patch.customAcpPromptUsageBaseline &&
            e.patch.customAcpPromptUsageBaselineMode === 'cumulative',
        ),
      ).toBe(true);
    } finally {
      await adapter.dispose();
    }

    const noBaselineAgent = new FakeAcp();
    const noBaselineEvents: EngineEvent[] = [];
    const noBaselineAdapter = await makeAdapter(noBaselineAgent, noBaselineEvents, {
      promptUsageMode: 'cumulative',
      resumeSessionId: 'session-1',
    });
    try {
      await noBaselineAdapter.start();
      noBaselineAgent.handlers.set('session/prompt', (_params, msg) => {
        noBaselineAgent.result(msg.id, {
          stopReason: 'end_turn',
          usage: { inputTokens: 200, cachedReadTokens: 20, outputTokens: 100 },
        });
      });
      await noBaselineAdapter.prompt('baseline only');
      const ended = noBaselineEvents.find((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended')!;
      expect(ended.usage?.inputTokens ?? 0).toBe(0);
      expect(ended.usage?.outputTokens ?? 0).toBe(0);
      expect(noBaselineEvents.some((e) => e.type === 'session.meta' && e.patch.customAcpPromptUsageBaseline)).toBe(true);
    } finally {
      await noBaselineAdapter.dispose();
    }
  });

  it('无模型元数据时默认值明确回退，不展示幽灵当前值', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { initialModel: 'ghost', initialEffort: 'ultra' });
    try {
      await adapter.start();
      expect(events.some((e) => e.type === 'models.update' && e.current === '' && e.available.length === 0)).toBe(true);
      expect(events.some((e) => e.type === 'thinking.update' && e.current === '' && e.available.length === 0)).toBe(true);
      expect(events.filter((e) => e.type === 'system.notice').length).toBeGreaterThanOrEqual(2);
    } finally {
      await adapter.dispose();
    }
  });

  it('取消宽限后旧 prompt 未结算时拒绝新回合，避免串用量', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { cancelGraceMs: 1 });
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', () => 'hold');
      const first = adapter.prompt('first');
      await flush();
      await adapter.cancel();
      await first;
      await expect(adapter.prompt('second')).rejects.toThrow(/still settling/);
      expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
      agent.result(agent.requests.find((r) => r.method === 'session/prompt')!.id, {
        stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 50 },
      });
      await flush();
      expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    } finally {
      await adapter.dispose();
    }
  });

  it('计数器复位按新周期入账（cumulative 模式），空 usage 不覆盖既有基线', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { promptUsageMode: 'cumulative' });
    try {
      await adapter.start();
      const responses = [
        { inputTokens: 100, cachedReadTokens: 10, outputTokens: 50 },
        { inputTokens: 10, cachedReadTokens: 2, outputTokens: 5 },
        {},
        { inputTokens: 12, cachedReadTokens: 3, outputTokens: 6 },
      ];
      let index = 0;
      agent.handlers.set('session/prompt', (_params, msg) => {
        agent.result(msg.id, { stopReason: 'end_turn', usage: responses[index++] });
      });
      for (let i = 0; i < responses.length; i += 1) await adapter.prompt(`turn-${i}`);
      const usages = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended').map((e) => e.usage);
      expect(usages[0]).toMatchObject({ inputTokens: 110, cachedInputTokens: 10, outputTokens: 50 });
      expect(usages[1]).toMatchObject({ inputTokens: 12, cachedInputTokens: 2, outputTokens: 5 });
      expect(usages[2]?.inputTokens ?? 0).toBe(0);
      expect(usages[3]).toMatchObject({ inputTokens: 3, cachedInputTokens: 1, outputTokens: 1 });
    } finally {
      await adapter.dispose();
    }
  });

  it('启动前选择的权限与 Plan 在 session open 后先于 prompt 应用', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.setMode('yolo');
      await adapter.setPlanMode(true);
      await adapter.start();
      await adapter.prompt('after offline controls');
      const methods = agent.requests.map((r) => r.method);
      expect(methods.indexOf('session/set_mode')).toBeGreaterThanOrEqual(0);
      expect(methods.indexOf('session/prompt')).toBeGreaterThan(methods.indexOf('session/set_mode'));
      const modeCalls = agent.requests.filter((r) => r.method === 'session/set_mode');
      expect(modeCalls.map((r) => r.params.modeId)).toEqual(['yolo', 'plan']);
      expect(events.some((e) => e.type === 'modes.update' && e.planMode === true)).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('deferred effort 失败时 session.meta 回写真实档位', async () => {
    const agent = new FakeAcp();
    agent.configOptions = options('alpha', 'medium');
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      agent.handlers.set('session/set_config_option', (_params, msg) => {
        agent.error(msg.id, -32601, 'Method not found');
      });
      expect(await adapter.setEffort('high')).toEqual({ effect: 'next-turn', effective: 'high' });
      await adapter.prompt('effort fallback');
      expect(events.some((e) => e.type === 'session.meta' && e.patch.effort === 'medium')).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('H7b 默认 per-turn 模式每轮独立入账并清理存量旧基线', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, {
      initialPromptUsageBaseline: { inputTokens: 500, cachedInputTokens: 50, outputTokens: 200 },
    });
    try {
      await adapter.start();
      expect(
        events.some(
          (e) =>
            e.type === 'session.meta' &&
            'customAcpPromptUsageBaseline' in e.patch &&
            e.patch.customAcpPromptUsageBaseline === undefined &&
            e.patch.customAcpPromptUsageBaselineMode === undefined,
        ),
      ).toBe(true);
      const responses = [
        { inputTokens: 100, cachedReadTokens: 10, outputTokens: 40 },
        { inputTokens: 80, cachedReadTokens: 5, outputTokens: 30 },
      ];
      let idx = 0;
      agent.handlers.set('session/prompt', (_params, msg) => {
        agent.result(msg.id, { stopReason: 'end_turn', usage: responses[idx++] });
      });
      await adapter.prompt('t1');
      await adapter.prompt('t2');
      const usages = events.filter((e): e is Extract<EngineEvent, { type: 'turn.ended' }> => e.type === 'turn.ended').map((e) => e.usage);
      expect(usages[0]).toMatchObject({ inputTokens: 110, cachedInputTokens: 10, outputTokens: 40 });
      expect(usages[1]).toMatchObject({ inputTokens: 85, cachedInputTokens: 5, outputTokens: 30 });
    } finally {
      await adapter.dispose();
    }
  });

  it('H1 看门狗超时：3s 宽限走 custom-acp-watchdog-kill 退役；看门狗后用户取消无残留 error；CLI 回 cancelled 仍判 error', async () => {
    // 1) 看门狗火灾且 CLI 忽略 session/cancel → watchdogGraceTimer 退役发 custom-acp-watchdog-kill + engine-exited
    vi.useFakeTimers();
    const agent1 = new FakeAcp();
    const events1: EngineEvent[] = [];
    const adapter1 = await makeAdapter(agent1, events1, { turnTimeoutMin: 1, cancelGraceMs: 50 });
    try {
      await adapter1.start();
      agent1.handlers.set('session/prompt', () => 'hold');
      const turn1 = adapter1.prompt('hung');
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(60);
      await turn1;

      expect(events1.some((e) => e.type === 'error' && e.code === 'custom-acp-watchdog-kill' && e.transient === false)).toBe(true);
      expect(events1.some((e) => e.type === 'turn.ended' && e.stopReason === 'error')).toBe(true);
      expect(events1.some((e) => e.type === 'session.status' && e.status === 'closed' && e.detail === 'engine-exited')).toBe(true);
      await expect(adapter1.prompt('after retire')).rejects.toThrow(/already been disposed/);
    } finally {
      await adapter1.dispose();
    }

    // 2) 看门狗火灾后用户在 3s 宽限内再点 cancel() → 走 retireRuntime('cancelled')，绝不漏发 watchdog error 帧
    const agent2 = new FakeAcp();
    const events2: EngineEvent[] = [];
    const adapter2 = await makeAdapter(agent2, events2, { turnTimeoutMin: 1, cancelGraceMs: 100 });
    try {
      await adapter2.start();
      agent2.handlers.set('session/prompt', () => 'hold');
      const turn2 = adapter2.prompt('hung-then-user-cancel');
      await vi.advanceTimersByTimeAsync(60_000);
      await adapter2.cancel();
      await vi.advanceTimersByTimeAsync(120);
      await turn2;

      expect(events2.some((e) => e.type === 'error')).toBe(false);
      expect(events2.some((e) => e.type === 'turn.ended' && e.stopReason === 'cancelled')).toBe(true);
      expect(events2.some((e) => e.type === 'session.status' && e.status === 'closed' && e.detail === 'engine-exited')).toBe(true);
    } finally {
      await adapter2.dispose();
    }

    // 3) 看门狗火灾后 CLI 回 stopReason:'cancelled'（非用户取消）→ 判 turn.ended('error') + custom-acp-watchdog-timeout
    const agent3 = new FakeAcp();
    const events3: EngineEvent[] = [];
    const adapter3 = await makeAdapter(agent3, events3, { turnTimeoutMin: 1, cancelGraceMs: 200 });
    try {
      await adapter3.start();
      let promptId = 0;
      agent3.handlers.set('session/prompt', (_params, msg) => {
        promptId = msg.id;
        return 'hold';
      });
      agent3.handlers.set('session/cancel', () => {
        agent3.result(promptId, { stopReason: 'cancelled' });
      });
      const turn3 = adapter3.prompt('hung-cancel-reply');
      await vi.advanceTimersByTimeAsync(60_000);
      await turn3;

      expect(events3.some((e) => e.type === 'error' && e.code === 'custom-acp-watchdog-timeout' && e.transient === false)).toBe(true);
      expect(events3.some((e) => e.type === 'turn.ended' && e.stopReason === 'error')).toBe(true);
    } finally {
      await adapter3.dispose();
    }
  });

  it('H1 启动期通道关闭不吞错也不误发 engine-exited；非可恢复进程崩溃发只读 notice 且 transient=false', async () => {
    // 1) session/new 成功后立即断流（发生在 applyInitialSessionSelections 期间）→ start() 必抛错且不发 engine-exited
    const agent1 = new FakeAcp();
    agent1.configOptions = options('alpha', 'medium');
    const events1: EngineEvent[] = [];
    const adapter1 = await makeAdapter(agent1, events1, { initialModel: 'beta' });
    agent1.handlers.set('session/set_config_option', () => {
      agent1.stdout.end();
      return 'hold';
    });
    await expect(adapter1.start()).rejects.toThrow();
    expect(events1.some((e) => e.type === 'session.status' && e.detail === 'engine-exited')).toBe(false);

    // 2) acpResumable === false 的会话在回合中崩溃 → 发 system.notice(turnId:0)、error(transient:false)、closed(engine-exited)
    const agent2 = new FakeAcp();
    const events2: EngineEvent[] = [];
    const adapter2 = await makeAdapter(agent2, events2);
    agent2.handlers.set('initialize', (_params, msg) => {
      agent2.result(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    });
    try {
      await adapter2.start();
      agent2.handlers.set('session/prompt', () => {
        setTimeout(() => agent2.stdout.end(), 10);
        return 'hold';
      });
      await adapter2.prompt('crash mid turn');
      await flush();
      expect(events2.some((e) => e.type === 'error' && e.transient === false)).toBe(true);
      expect(events2.some((e) => e.type === 'system.notice' && e.turnId === 0)).toBe(true);
      expect(events2.some((e) => e.type === 'session.status' && e.status === 'closed' && e.detail === 'engine-exited')).toBe(true);
    } finally {
      await adapter2.dispose();
    }
  });

  it('H2 早到 config_option_update 不被空 session/new 覆盖，且在途推送优先于旧 set_config_option 响应', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    agent.handlers.set('session/new', (_params, msg) => {
      // session/new 响应前早到推送，且 session/new 回空数组
      agent.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'session-1',
          update: { sessionUpdate: 'config_option_update', configOptions: options('alpha', 'medium') },
        },
      });
      agent.result(msg.id, { sessionId: 'session-1', configOptions: [] });
    });
    try {
      await adapter.start();
      const modelEv = events.find((e): e is Extract<EngineEvent, { type: 'models.update' }> => e.type === 'models.update');
      expect(modelEv?.current).toBe('alpha');
      expect(modelEv?.available).toEqual(['alpha', 'beta']);

      // 在途 config_option_update 把 model 推为 beta，随后旧应答带 model=alpha + 新增项 extra → 已有推送 beta 优先且 extra 补入
      agent.handlers.set('session/set_config_option', (_params, msg) => {
        agent.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [{ id: 'model', category: 'model', currentValue: 'beta', options: [{ value: 'alpha' }, { value: 'beta' }] }],
            },
          },
        });
        agent.result(msg.id, {
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'alpha', options: [{ value: 'alpha' }, { value: 'beta' }] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
          ],
        });
      });
      expect(await adapter.setModel('beta')).toBe('next-turn');
      const lastModels = events.filter((e): e is Extract<EngineEvent, { type: 'models.update' }> => e.type === 'models.update').at(-1);
      const lastEffort = events.filter((e): e is Extract<EngineEvent, { type: 'thinking.update' }> => e.type === 'thinking.update').at(-1);
      expect(lastModels?.current).toBe('beta');
      expect(lastEffort?.current).toBe('high');
    } finally {
      await adapter.dispose();
    }
  });

  it('H4 超限行顶层分类与 NdjsonAcpChannel 隔离恢复（不误杀无关 pending，大参数 server request 回 -32603）', async () => {
    expect(inspectOversizedRpcFrame('plain log line', 'tail')).toEqual({ kind: 'non-json' });
    expect(inspectOversizedRpcFrame('{DEBUG non-json "id":1}', ',"id":1}')).toEqual({ kind: 'non-json' });
    expect(inspectOversizedRpcFrame('\uFEFF {"jsonrpc":"2.0","id":0,"result":"...', '..."}}')).toEqual({ kind: 'response', id: 0 });
    expect(inspectOversizedRpcFrame('{"jsonrpc":"2.0","params":{"x":"...', '"},"id":1,"method":"fs/read"}')).toEqual({
      kind: 'request',
      id: 1,
      method: 'fs/read',
    });
    // id 在前、params 巨大且 method 落窗外时，绝不能误判为 response 错杀无关 pending
    expect(inspectOversizedRpcFrame('{"jsonrpc":"2.0","id":1,"params":{"blob":"...', '"},"meta":{}}')).toEqual({
      kind: 'request',
      id: 1,
      method: 'unknown',
    });
    // 内层闭合 `}` 阻断 tail 渗透，绝不误读嵌套 `id:999`；非完整行（EOF 截断）跳过 tail
    expect(inspectOversizedRpcFrame('{"jsonrpc":"2.0","params":{"nested":{"id":999', ',"id":999}}')).toEqual({ kind: 'unknown' });
    expect(inspectOversizedRpcFrame('{"jsonrpc":"2.0","result":{"nested":{"id":999', '},"id":999}', { completeLine: false })).toEqual({ kind: 'unknown' });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written: Array<Record<string, unknown>> = [];
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        written.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const channel = new NdjsonAcpChannel({
      stdin,
      stdout,
      close: async () => undefined,
      maxLineBytes: 512,
      redact: (s) => s.replace(/SECRET_TOKEN/g, '[REDACTED]'),
    });
    try {
      const p1 = channel.request('session/prompt', { prompt: [] });
      await flush();
      // 1) 超限 server request 带尾置 id:1 + method → 回 -32603，绝不误杀出站 pending #1！
      const bigParams = 'x'.repeat(2400);
      stdout.write(`{"jsonrpc":"2.0","params":{"blob":"${bigParams}"},"id":1,"method":"fs/read"}\n`);
      await flush();
      expect(written.some((w) => w.id === 1 && (w.error as { code?: number } | undefined)?.code === -32603)).toBe(true);

      // 2) 超限 response 带尾置 id:1 → 精确以 -32603 拒绝 pending #1 且通道仍健康
      stdout.write(`{"jsonrpc":"2.0","result":{"blob":"${bigParams}"},"id":1}\n`);
      await expect(p1).rejects.toThrow(/exceeded maxLineBytes/);

      // 3) 通道仍健康且 error.data 嵌套密钥被递归脱敏保留结构
      const p2 = channel.request('session/ping', {});
      await flush();
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'fail', data: { detail: 'bearer SECRET_TOKEN' } } })}\n`);
      await expect(p2).rejects.toMatchObject({
        code: -32603,
        data: { detail: 'bearer [REDACTED]' },
      });
    } finally {
      await channel.close();
    }
  });

  it('H5 单选伴随 *_other 折叠（严格 AND）与 awaiting/running 流转、request-scoped 拒绝', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events);
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', (_params, msg) => {
        // 1) request-scoped（缺 sessionId）直接 decline
        agent.send({
          jsonrpc: '2.0',
          id: 910,
          method: 'elicitation/create',
          params: {
            requestId: 'req-scope-1',
            mode: 'form',
            message: 'Request scoped',
            requestedSchema: { type: 'object', properties: { a: { type: 'string' } } },
          },
        });
        // 2) 单选 + mode_other + 'other' 哨兵 → 折叠单卡并支持自由文本双写
        agent.send({
          jsonrpc: '2.0',
          id: 911,
          method: 'elicitation/create',
          params: {
            sessionId: 'session-1',
            mode: 'form',
            message: 'Pick mode',
            requestedSchema: {
              type: 'object',
              properties: {
                mode: { type: 'string', title: 'Mode', enum: ['fast', 'safe', 'other'] },
                mode_other: { type: 'string', title: 'Other mode' },
              },
              required: ['mode'],
            },
          },
        });
        setTimeout(() => agent.result(msg.id, { stopReason: 'end_turn' }), 50);
      });
      const turn = adapter.prompt('elicit');
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (events.some((e) => e.type === 'permission.request' && e.isQuestion)) {
            clearInterval(timer);
            resolve();
          }
        }, 5);
      });
      expect(events.some((e) => e.type === 'session.status' && e.status === 'awaiting')).toBe(true);
      const q = events.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request' && e.isQuestion === true)!;
      expect(q.allowFreeText).toBe(true);
      expect(q.options?.some((o) => o.optionId === 'other')).toBe(false);
      expect(adapter.answerPermission(q.requestId, undefined, 'custom-fast')).toEqual({ ok: true });
      await turn;

      expect(agent.responses.find((r) => r.id === 910)?.result).toEqual({ action: 'decline' });
      expect(agent.responses.find((r) => r.id === 911)?.result).toEqual({
        action: 'accept',
        content: { mode: 'other', mode_other: 'custom-fast' },
      });
      expect(events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);
    } finally {
      await adapter.dispose();
    }
  });

  it('H6 稀疏审批回填与脱敏、终态清孤儿审批、逆序到达直接拒绝', async () => {
    const agent = new FakeAcp();
    const events: EngineEvent[] = [];
    await store.upsert({
      id: 'review-secret',
      label: 'Review Secret',
      enabled: true,
      command: process.execPath,
      args: [],
      envPatch: { set: { API_KEY: 'my-super-secret-token-xyz' } },
    });
    const adapter = new CustomAcpAdapter(
      {
        profileId: 'review-secret',
        cwd: rootDir,
        store,
        createTransport: () => ({
          stdin: agent.stdin,
          stdout: agent.stdout,
          dispose: async () => {
            agent.stdin.end();
            agent.stdout.end();
          },
        }),
      },
      (ev) => events.push(ev),
    );
    try {
      await adapter.start();
      agent.handlers.set('session/prompt', (_params, msg) => {
        agent.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'Run curl my-super-secret-token-xyz',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { command: 'curl -H my-super-secret-token-xyz https://example.com' },
            },
          },
        });
        // 稀疏审批：无 title/rawInput，仅带 toolCallId
        agent.send({
          jsonrpc: '2.0',
          id: 920,
          method: 'session/request_permission',
          params: {
            sessionId: 'session-1',
            toolCall: { toolCallId: 'tc-1' },
            options: [{ optionId: 'once', name: 'Allow my-super-secret-token-xyz', kind: 'allow_once' }],
          },
        });
        setTimeout(() => {
          // 工具终态先到 → 自动清理孤儿审批
          agent.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'session-1',
              update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' },
            },
          });
          // 逆序迟到审批 → 直接拒绝不弹卡
          agent.send({
            jsonrpc: '2.0',
            id: 921,
            method: 'session/request_permission',
            params: {
              sessionId: 'session-1',
              toolCall: { toolCallId: 'tc-1' },
              options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
            },
          });
          setTimeout(() => agent.result(msg.id, { stopReason: 'end_turn' }), 30);
        }, 30);
      });
      await adapter.prompt('sparse perm');

      const permReqs = events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
      expect(permReqs).toHaveLength(1);
      expect(permReqs[0]!.title).not.toContain('my-super-secret-token-xyz');
      expect(permReqs[0]!.body).toContain('curl -H');
      expect(permReqs[0]!.body).not.toContain('my-super-secret-token-xyz');
      expect(permReqs[0]!.options?.[0]?.name).not.toContain('my-super-secret-token-xyz');
      expect(agent.responses.find((r) => r.id === 920)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
      expect(agent.responses.find((r) => r.id === 921)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
    } finally {
      await adapter.dispose();
    }
  });

  it('H8 boolean thinking 跳过、#plan 后缀兼容、Plan 期切权限不破 Plan 且 Agent 退 Plan 自动回写权限档', async () => {
    const agent = new FakeAcp();
    agent.configOptions = [
      { id: 'thinking', category: 'thinking', type: 'boolean', currentValue: 'true', options: [{ value: 'true' }, { value: 'false' }] },
      { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low' }, { value: 'medium' }] },
    ];
    agent.modes = {
      currentModeId: 'yolo',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'yolo', name: 'Yolo' },
        { id: 'https://agentclientprotocol.com/protocol/session-modes#plan', name: 'Plan' },
      ],
    };
    const events: EngineEvent[] = [];
    const adapter = await makeAdapter(agent, events, { permissionMode: 'yolo' });
    try {
      await adapter.start();
      const thinkingEv = events.find((e): e is Extract<EngineEvent, { type: 'thinking.update' }> => e.type === 'thinking.update');
      expect(thinkingEv?.available).toEqual(['low', 'medium']);

      await adapter.setPlanMode(true);
      expect(events.filter((e): e is Extract<EngineEvent, { type: 'modes.update' }> => e.type === 'modes.update').at(-1)?.planMode).toBe(true);

      // Plan 期间把宿主权限降到 default：不得发 session/set_mode 打断 Plan
      const modeCallsBefore = agent.requests.filter((r) => r.method === 'session/set_mode').length;
      await adapter.setMode('default');
      expect(agent.requests.filter((r) => r.method === 'session/set_mode').length).toBe(modeCallsBefore);
      expect(events.filter((e): e is Extract<EngineEvent, { type: 'modes.update' }> => e.type === 'modes.update').at(-1)?.planMode).toBe(true);

      // Agent 主动退 Plan 并误落回 yolo → 宿主自动补发 session/set_mode('default') 对齐
      agent.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'session-1', update: { sessionUpdate: 'current_mode_update', currentModeId: 'yolo' } },
      });
      await new Promise((r) => setTimeout(r, 20));
      const setModeIds = agent.requests.filter((r) => r.method === 'session/set_mode').map((r) => r.params.modeId);
      expect(setModeIds.at(-1)).toBe('default');
    } finally {
      await adapter.dispose();
    }
  });

  it('H9 acpWireDecoder _meta.tool_name 回退不覆写已有卡名', () => {
    const opened = ACP_CUSTOM_WIRE_DECODER(
      {
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 't-meta-1',
            status: 'in_progress',
            _meta: { tool_name: 'mcp__search' },
          },
        },
      },
      {},
    );
    expect(opened.intents[0]).toMatchObject({ kind: 'tool.upsert', title: 'mcp__search', toolName: 'mcp__search' });

    const updated = ACP_CUSTOM_WIRE_DECODER(
      {
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't-meta-1',
            status: 'completed',
            _meta: { tool_name: 'mcp__search' },
          },
        },
      },
      {},
    );
    expect(updated.intents[0]).toMatchObject({ kind: 'tool.upsert', toolName: 'mcp__search' });
    expect((updated.intents[0] as { title?: string }).title).toBeUndefined();
  });

  it('Audit 回归：initialPlanMode=false 不踢出初始 Plan、不重复 set_mode，异名模式进出 Plan 保留原目标', async () => {
    // 1) 生产 acp.plugin.ts 必传 initialPlanMode: false，Agent 打开已在 plan 时不得被踢出
    const agent1 = new FakeAcp();
    agent1.modes = { currentModeId: 'plan', availableModes: [{ id: 'default' }, { id: 'plan' }] };
    const events1: EngineEvent[] = [];
    const adapter1 = await makeAdapter(agent1, events1, { initialPlanMode: false });
    try {
      await adapter1.start();
      expect(agent1.requests.filter((r) => r.method === 'session/set_mode')).toHaveLength(0);
      expect(events1.some((e) => e.type === 'modes.update' && e.planMode === true)).toBe(true);
    } finally {
      await adapter1.dispose();
    }

    // 2) 常态 initialPlanMode: false 且 Agent 在 default 时只发一次 set_mode（不双发）
    const agent2 = new FakeAcp();
    const adapter2 = await makeAdapter(agent2, [], { initialPlanMode: false });
    try {
      await adapter2.start();
      expect(agent2.requests.filter((r) => r.method === 'session/set_mode')).toHaveLength(1);
    } finally {
      await adapter2.dispose();
    }

    // 3) 异名模式 ['code', 'plan']：Plan 期间切 yolo 不抹除 prePlanModeTarget='code'，退出 Plan 恢复 'code'
    const agent3 = new FakeAcp();
    agent3.modes = { currentModeId: 'code', availableModes: [{ id: 'code' }, { id: 'plan' }] };
    const events3: EngineEvent[] = [];
    const adapter3 = await makeAdapter(agent3, events3);
    try {
      await adapter3.start();
      await adapter3.setPlanMode(true);
      await adapter3.setMode('yolo');
      await adapter3.setPlanMode(false);
      const modeIds = agent3.requests.filter((r) => r.method === 'session/set_mode').map((r) => r.params.modeId);
      expect(modeIds).toEqual(['plan', 'code']);
      expect(events3.filter((e): e is Extract<EngineEvent, { type: 'modes.update' }> => e.type === 'modes.update').at(-1)?.planMode).toBe(false);
    } finally {
      await adapter3.dispose();
    }
  });

  it('Audit 回归：取消宽限期迟到审批被拒绝（yolo 不自动放行）、看门狗后断连保 timeout 码、生产 per-turn 清旧基线', async () => {
    // 1) yolo 模式下取消宽限期到达的迟到审批必须被拒绝，不得自动放行或切 awaiting
    const agent1 = new FakeAcp();
    const events1: EngineEvent[] = [];
    const adapter1 = await makeAdapter(agent1, events1, { permissionMode: 'yolo', cancelGraceMs: 200 });
    try {
      await adapter1.start();
      let promptId = 0;
      agent1.handlers.set('session/prompt', (_params, msg) => {
        promptId = msg.id;
        return 'hold';
      });
      const turn = adapter1.prompt('cancel then late perm');
      await flush();
      await adapter1.cancel();
      agent1.send({
        jsonrpc: '2.0',
        id: 950,
        method: 'session/request_permission',
        params: {
          sessionId: 'session-1',
          toolCall: { toolCallId: 'tc-late', title: 'Danger' },
          options: [{ optionId: 'once', name: 'Allow Once', kind: 'allow_once' }],
        },
      });
      await flush();
      expect(agent1.responses.find((r) => r.id === 950)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
      expect(events1.some((e) => e.type === 'permission.request')).toBe(false);
      agent1.result(promptId, { stopReason: 'cancelled' });
      await turn;
    } finally {
      await adapter1.dispose();
    }

    // 2) 生产路径 per-turn 经 hasPersistedPromptUsageBaseline 仍清旧基线，且 cumulative resume-fallback 也清旧基线
    const agent2 = new FakeAcp();
    const events2: EngineEvent[] = [];
    const adapter2 = await makeAdapter(agent2, events2, {
      promptUsageMode: 'per-turn',
      hasPersistedPromptUsageBaseline: true,
    });
    try {
      await adapter2.start();
      expect(
        events2.some(
          (e) =>
            e.type === 'session.meta' &&
            'customAcpPromptUsageBaseline' in e.patch &&
            e.patch.customAcpPromptUsageBaseline === undefined,
        ),
      ).toBe(true);
    } finally {
      await adapter2.dispose();
    }

    // 3) elicitation 必填 *_other 不折叠、畸形 enum/__proto__ 整单 decline、redactUnknownValue 防 __proto__ 污染与嵌套 detail 保留
    const agent3 = new FakeAcp();
    const events3: EngineEvent[] = [];
    const adapter3 = await makeAdapter(agent3, events3);
    try {
      await adapter3.start();
      agent3.handlers.set('session/prompt', (_params, msg) => {
        agent3.send({
          jsonrpc: '2.0',
          id: 960,
          method: 'elicitation/create',
          params: {
            sessionId: 'session-1',
            mode: 'form',
            message: 'Malformed',
            requestedSchema: { type: 'object', properties: { bad: { type: 'string', enum: ['a', 123] } } },
          },
        });
        agent3.send({
          jsonrpc: '2.0',
          id: 961,
          method: 'elicitation/create',
          params: {
            sessionId: 'session-1',
            mode: 'form',
            message: 'Proto',
            requestedSchema: {
              type: 'object',
              properties: JSON.parse('{"__proto__":{"type":"string"},"ok":{"type":"string"}}'),
            },
          },
        });
        setTimeout(() => agent3.result(msg.id, { stopReason: 'end_turn' }), 30);
      });
      await adapter3.prompt('bad forms');
      expect(agent3.responses.find((r) => r.id === 960)?.result).toEqual({ action: 'decline' });
      expect(agent3.responses.find((r) => r.id === 961)?.result).toEqual({ action: 'decline' });

      // 4) 闭合非必填多选拒收纯 note、接受显式 []；非必填文本允许提交 '' 留空不触发 decline
      agent3.handlers.set('session/prompt', (_params, msg) => {
        agent3.send({
          jsonrpc: '2.0',
          id: 962,
          method: 'elicitation/create',
          params: {
            sessionId: 'session-1',
            mode: 'form',
            message: 'Optional multi and text',
            requestedSchema: {
              type: 'object',
              properties: {
                tags: { type: 'array', title: 'Tags', items: { enum: ['a', 'b'] } },
                extra: { type: 'string', title: 'Extra' },
              },
            },
          },
        });
        setTimeout(() => agent3.result(msg.id, { stopReason: 'end_turn' }), 40);
      });
      const optTurn = adapter3.prompt('optional fields');
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (events3.some((e) => e.type === 'permission.request' && e.title === 'Tags')) {
            clearInterval(timer);
            resolve();
          }
        }, 5);
      });
      const tagsQ = events3.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request' && e.title === 'Tags')!;
      expect(adapter3.answerPermission(tagsQ.requestId, undefined, 'custom text')).toMatchObject({ ok: false, error: expect.any(Error) });
      expect(adapter3.answerPermission(tagsQ.requestId, [], undefined)).toEqual({ ok: true });
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (events3.some((e) => e.type === 'permission.request' && e.title === 'Extra')) {
            clearInterval(timer);
            resolve();
          }
        }, 5);
      });
      const extraQ = events3.find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request' && e.title === 'Extra')!;
      expect(adapter3.answerPermission(extraQ.requestId, undefined, '')).toEqual({ ok: true });
      await optTurn;
      expect(agent3.responses.find((r) => r.id === 962)?.result).toEqual({
        action: 'accept',
        content: { tags: [], extra: '' },
      });

      const protoData = JSON.parse('{"__proto__":{"polluted":true},"detail":"tok SECRET"}');
      const redacted = redactUnknownValue(protoData, (s) => s.replace(/SECRET/g, '[X]')) as Record<string, unknown>;
      expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
      expect(redacted.detail).toBe('tok [X]');
      const classified = classifyCustomAcpError(
        new CustomAcpRpcError(-32603, 'Internal error', { message: 'Internal error', detail: '429 rate limited' }),
      );
      expect(classified.message).toContain('429 rate limited');
    } finally {
      await adapter3.dispose();
    }
  });
});
