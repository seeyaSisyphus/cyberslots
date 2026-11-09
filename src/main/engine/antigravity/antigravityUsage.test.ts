import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { AntigravityAdapter, type AntigravityAdapterOptions } from './AntigravityAdapter';
import type { AntigravityAcpProcess } from './AntigravityAcpProcess';
import { createAntigravityHarness, waitFor, type AntigravityHarnessOptions } from './fixtures/fakeAgent';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

type HarnessOptions = AntigravityHarnessOptions & Partial<AntigravityAdapterOptions>;

function harness(options: HarnessOptions) {
  const { promptHandler, responseHandler, loadError, replayOnLoad, omitMode, adapter, ...adapterOptions } = options;
  const h = createAntigravityHarness({
    promptHandler,
    responseHandler,
    loadError,
    replayOnLoad,
    omitMode,
    adapter: { ...adapterOptions, ...adapter },
  });
  cleanups.push(h.cleanup);
  return h;
}

const of = <T extends EngineEvent['type']>(events: EngineEvent[], type: T) =>
  events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);

const initializeResponse = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
  },
  agentInfo: { name: 'fake agy', version: '1.5.3' },
  authMethods: [],
};

const baseSession = (withThoughtLevel: boolean, thoughtValues: string[] = ['low', 'medium', 'high']) => ({
  sessionId: 'session-usage',
  configOptions: [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3.8-flash',
      options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
    },
    ...(withThoughtLevel
      ? [{
        id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: thoughtValues[0],
        options: thoughtValues.map((value) => ({ value, name: value })),
      }]
      : []),
    {
      id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }],
    },
  ],
  models: {
    currentModelId: 'gemini-3.8-flash',
    availableModels: [{ modelId: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
  },
});

/** 手写 connection：只覆盖 start / prompt 用到的 ACP 方法，用于构造「缺配置域」的会话。 */
function fakeProcess(session: ReturnType<typeof baseSession>, configCalls: Array<Record<string, unknown>>): AntigravityAcpProcess {
  const connection = {
    initialize: async () => initializeResponse,
    newSession: async () => session,
    unstable_setSessionModel: async () => ({}),
    setSessionConfigOption: async (params: Record<string, unknown>) => {
      configCalls.push(params);
      // 复刻真实 ACP 的拒绝面：不支持的思考档位会抛错。守卫缺失时 start 会因此失败。
      if (params.configId === 'thought_level') {
        const option = (session.configOptions as Array<{ id: string; options?: Array<{ value: string }> }>)
          .find((item) => item.id === 'thought_level');
        const values = option?.options?.map((item) => item.value) ?? [];
        if (!values.includes(String(params.value))) throw new Error(`unsupported thought_level: ${String(params.value)}`);
      }
      return { configOptions: session.configOptions };
    },
    prompt: async () => ({ stopReason: 'end_turn' }),
    cancel: async () => undefined,
  };
  return { connection, pid: 1, stderrTail: [], dispose: async () => undefined } as unknown as AntigravityAcpProcess;
}

function adapterWithSession(session: ReturnType<typeof baseSession>, effort: string) {
  const configCalls: Array<Record<string, unknown>> = [];
  const events: EngineEvent[] = [];
  const adapter = new AntigravityAdapter({
    cwd: process.cwd(),
    modelId: 'gemini-3.8-flash',
    effort,
    probeVersion: () => '1.5.3',
    resolveSpawn: () => ({ command: process.execPath, args: [], label: 'fake agy', installType: 'native' }),
    createProcess: () => fakeProcess(session, configCalls),
  }, (event) => events.push(event));
  cleanups.push(() => adapter.dispose());
  return { adapter, configCalls, events };
}

describe('Antigravity 用量口径（实测：PromptResponse.usage 是逐回合值）', () => {
  it('同进程三轮 inputTokens 7009 → 12153 → 12235 每轮整份入账，不做累计差分', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) {
          result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 7009, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 7012 } });
          continue;
        }
        if (promptCount === 2) {
          result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 12153, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 12156 } });
          continue;
        }
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 12235, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 12238 } });
      `,
    });
    await h.adapter.start();
    await h.adapter.prompt('Reply with exactly USAGE_ONE. Do not use tools.');
    await h.adapter.prompt(`${'harmless context '.repeat(1_200)}\nReply with exactly USAGE_TWO. Do not use tools.`);
    await h.adapter.prompt('Reply with exactly USAGE_THREE. Do not use tools.');
    const ended = of(h.events, 'turn.ended');
    expect(ended.map((event) => event.usage?.inputTokens)).toEqual([7009, 12153, 12235]);
    // 差分口径会得到 7009 / 5144 / 82（把重复携带的上下文系统性漏记）。
    expect(ended.map((event) => event.usage?.totalTokens)).toEqual([7012, 12156, 12238]);
    expect(ended.map((event) => event.usage?.contextUsed)).toEqual([7009, 12153, 12235]);
  });

  it('steer：旧 prompt 空回执不结算，最新 prompt 的整份用量只结算一次', async () => {
    const h = harness({
      promptHandler: `
        if (promptCount === 1) continue;
        result(message.id - 1, { stopReason: 'end_turn' });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEER_OK' } });
        result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 2050, outputTokens: 12, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 2062 } });
      `,
    });
    await h.adapter.start();
    const turn = h.adapter.prompt('write a long answer');
    await waitFor(() => h.requests().some((message) => message.method === 'session/prompt'));
    await expect(h.adapter.steer('replace with STEER_OK')).resolves.toBe(true);
    await turn;
    expect(of(h.events, 'turn.ended')).toHaveLength(1);
    expect(of(h.events, 'turn.ended')[0]).toMatchObject({
      stopReason: 'end_turn',
      usage: { inputTokens: 2050, outputTokens: 12, totalTokens: 2062, contextUsed: 2050 },
    });
  });

  it('模型不支持目标思考档位时 start 不失败，也不下发 set_config_option', async () => {
    const session = baseSession(true, ['low', 'medium']);
    const { adapter, configCalls, events } = adapterWithSession(session, 'high');
    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'session-usage' });
    await expect(adapter.prompt('hello', undefined, 'high')).resolves.toBeUndefined();
    expect(configCalls.filter((call) => call.configId === 'thought_level')).toEqual([]);
    expect(of(events, 'thinking.update').at(-1)).toMatchObject({ available: ['low', 'medium'] });
    expect(of(events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');
  });

  it('会话没有 thought_level 域时 effort 参数降级为无操作，回合照常完成', async () => {
    const session = baseSession(false);
    const { adapter, configCalls, events } = adapterWithSession(session, 'high');
    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'session-usage' });
    await expect(adapter.prompt('hello', undefined, 'high')).resolves.toBeUndefined();
    expect(configCalls.filter((call) => call.configId === 'thought_level')).toEqual([]);
    expect(of(events, 'thinking.update')).toEqual([]);
    expect(of(events, 'turn.ended').at(-1)?.stopReason).toBe('end_turn');
  });

  it('目标档位存在时仍照常下发，不被守卫误伤', async () => {
    const session = baseSession(true, ['low', 'medium']);
    const { adapter, configCalls } = adapterWithSession(session, 'medium');
    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'session-usage' });
    expect(configCalls.filter((call) => call.configId === 'thought_level').map((call) => call.value)).toEqual(['medium']);
  });
});
