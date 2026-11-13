import { describe, expect, it } from 'vitest';

import { ACP_METHOD, type AcpChannel } from './acpChannel';
import { acpInitialize, acpOpenSession, buildAcpInitializePayload } from './acpHandshake';

interface FakeCall {
  method: string;
  params: unknown;
}

function fakeChannel(respond: (method: string, params: unknown) => unknown): {
  channel: AcpChannel;
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  const channel: AcpChannel = {
    async request(method, params) {
      calls.push({ method, params });
      return respond(method, params);
    },
    notify() {},
    onRequest() {},
    async close() {},
  };
  return { channel, calls };
}

describe('AcpHandshake · initialize 载荷', () => {
  it('AG 形状：clientInfo + fs/terminal + elicitation.form（字段逐项对齐录制）', () => {
    expect(
      buildAcpInitializePayload({
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: true,
        },
      }),
    ).toEqual({
      protocolVersion: 1,
      clientInfo: { name: 'CyberSlots', version: '0.1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    });
  });

  it('不声明 elicitation 时出站帧不带该键（qoder 形态）', () => {
    const payload = buildAcpInitializePayload({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(payload).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect('clientInfo' in payload).toBe(false);
  });
});

describe('AcpHandshake · initialize 应答', () => {
  it('返回协议版本与原始能力，协议不符交给调用方回调（保留原值用于审计）', async () => {
    const { channel } = fakeChannel(() => ({
      protocolVersion: 2,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: 'fake', version: '1.0.0' },
    }));
    const actuals: unknown[] = [];
    await expect(
      acpInitialize(channel, {
        expectedProtocolVersion: 1,
        onProtocolMismatch: (actual) => {
          actuals.push(actual);
          return new Error(`mismatch:${String(actual)}`);
        },
      }),
    ).rejects.toThrow('mismatch:2');
    expect(actuals).toEqual([2]);
  });

  it('正常应答归一成 {protocolVersion, agentCapabilities, agentInfo}', async () => {
    const { channel } = fakeChannel(() => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: 'fake', version: '1.5.5' },
    }));
    const result = await acpInitialize(channel, { expectedProtocolVersion: 1 });
    expect(result.protocolVersion).toBe(1);
    expect(result.agentCapabilities).toEqual({ loadSession: true });
    expect(result.agentInfo).toEqual({ name: 'fake', version: '1.5.5' });
    expect(result.raw).toMatchObject({ protocolVersion: 1 });
  });

  it('protocolVersion 缺失：AG 原样校验失败；qoder 回落 1 不判错', async () => {
    const empty = (): unknown => ({});
    await expect(acpInitialize(fakeChannel(empty).channel, { expectedProtocolVersion: 1 })).rejects.toThrow(
      'Unsupported ACP protocol version: undefined',
    );
    const result = await acpInitialize(fakeChannel(empty).channel, { expectedProtocolVersion: 1, protocolVersionFallback: 1 });
    expect(result.protocolVersion).toBe(1);
  });

  it('超时走可定制的错误（AG 保留既有文案）', async () => {
    const { channel } = fakeChannel(() => new Promise(() => undefined));
    await expect(
      acpInitialize(channel, { timeoutMs: 5, timeoutError: () => new Error('Antigravity ACP initialize timed out') }),
    ).rejects.toThrow('Antigravity ACP initialize timed out');
  });
});

describe('AcpHandshake · openSession', () => {
  it('无恢复 id：直接 session/new，load 钩子不触发', async () => {
    const { channel, calls } = fakeChannel(() => ({ sessionId: 'fresh' }));
    const hooks: string[] = [];
    const session = await acpOpenSession<{ sessionId: string }>(channel, {
      params: { cwd: '/tmp/ws', mcpServers: [] },
      onResumeStart: () => hooks.push('start'),
      onResumeEnd: () => hooks.push('end'),
    });
    expect(calls).toEqual([{ method: ACP_METHOD.sessionNew, params: { cwd: '/tmp/ws', mcpServers: [] } }]);
    expect(session.sessionId).toBe('fresh');
    expect(hooks).toEqual([]);
  });

  it('恢复成功：session/load 参数带 sessionId，恢复抑制窗口前后成对', async () => {
    const { channel, calls } = fakeChannel(() => ({ sessionId: 'resumed' }));
    const hooks: string[] = [];
    await acpOpenSession(channel, {
      params: { cwd: '/tmp/ws', mcpServers: [], _meta: { antigravity: { systemPrompt: { append: 'x' } } } },
      resumeSessionId: 'old',
      onResumeStart: () => hooks.push('start'),
      onResumeEnd: () => hooks.push('end'),
    });
    expect(calls).toEqual([
      {
        method: ACP_METHOD.sessionLoad,
        params: {
          cwd: '/tmp/ws',
          mcpServers: [],
          _meta: { antigravity: { systemPrompt: { append: 'x' } } },
          sessionId: 'old',
        },
      },
    ]);
    expect(hooks).toEqual(['start', 'end']);
  });

  it('恢复失败：shouldFallback 过滤错误，降级钩子先审计再新建（事件顺序归调用方）', async () => {
    const order: string[] = [];
    const { channel, calls } = fakeChannel((method) => {
      if (method === ACP_METHOD.sessionLoad) throw new Error('conversation not found');
      return { sessionId: 'fresh' };
    });
    const session = await acpOpenSession<{ sessionId: string }>(channel, {
      params: { cwd: '/tmp/ws', mcpServers: [] },
      resumeSessionId: 'stale',
      shouldFallback: (error) => (error as Error).message === 'conversation not found',
      onFallback: async (error, createFresh) => {
        order.push(`audit:${(error as Error).message}`);
        const fresh = await createFresh();
        order.push('events');
        return fresh;
      },
    });
    expect(session.sessionId).toBe('fresh');
    expect(order).toEqual(['audit:conversation not found', 'events']);
    expect(calls.map((call) => call.method)).toEqual([ACP_METHOD.sessionLoad, ACP_METHOD.sessionNew]);
  });

  it('原生 resume 优先且不回放；失败时先回退 load，再按原规则降级', async () => {
    const { channel, calls } = fakeChannel((method) => {
      if (method === ACP_METHOD.sessionResume) throw new Error('resume rejected');
      if (method === ACP_METHOD.sessionLoad) return { sessionId: 'loaded' };
      return { sessionId: 'fresh' };
    });
    const session = await acpOpenSession<{ sessionId: string }>(channel, {
      params: { cwd: '/tmp/ws', mcpServers: [] },
      resumeSessionId: 'old',
      preferNativeResume: true,
      shouldFallback: () => true,
    });
    expect(session.sessionId).toBe('loaded');
    expect(calls.map((call) => call.method)).toEqual([ACP_METHOD.sessionResume, ACP_METHOD.sessionLoad]);
  });

  it('原生 resume 成功时不得再发 load/new', async () => {
    const { channel, calls } = fakeChannel(() => ({ sessionId: 'resumed' }));
    const session = await acpOpenSession<{ sessionId: string }>(channel, {
      params: { cwd: '/tmp/ws', mcpServers: [] },
      resumeSessionId: 'old',
      preferNativeResume: true,
    });
    expect(session.sessionId).toBe('resumed');
    expect(calls.map((call) => call.method)).toEqual([ACP_METHOD.sessionResume]);
  });

  it('shouldFallback 拒绝时不新建、原样抛出', async () => {
    const { channel, calls } = fakeChannel((method) => {
      if (method === ACP_METHOD.sessionLoad) throw new Error('auth required');
      return { sessionId: 'fresh' };
    });
    await expect(
      acpOpenSession(channel, {
        params: { cwd: '/tmp/ws', mcpServers: [] },
        resumeSessionId: 'stale',
        shouldFallback: () => false,
      }),
    ).rejects.toThrow('auth required');
    expect(calls.map((call) => call.method)).toEqual([ACP_METHOD.sessionLoad]);
  });
});
