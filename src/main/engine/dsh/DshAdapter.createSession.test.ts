/**
 * DshAdapter 会话创建/探测契约单测：
 *  - 全新会话路径直接 create（不拿存在性探针去复用旧会话）；
 *  - 存在性探针只在恢复路径使用：仅明确 null 算不存在，任何失败都抛错；
 *  - create 的 preset 冲突降级、session/conflict 换新 id 与响应 preset 回写不变；
 *  - 恢复降级必须新建**不同 id** 的替代会话（供 SessionManager 补种历史）。
 *
 * fetch 全程打桩（dshRpc 的 wire 面 = {type:'server-response'} 信封），不起进程。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';
import { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import { DshAdapter } from './DshAdapter';
import { createDshFreshSession, formatDshCreateSessionError } from './dshSessionCreate';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
interface RpcCall {
  method: string;
  sessionId?: string;
  cwd?: string;
  agentPreset?: string;
}

interface StubOptions {
  /** 已存在（projections 返回 sequenced）的 id。其余 id 默认 missing。 */
  existingIds?: Set<string>;
  /** projections 失败的 id → 失败形态。 */
  lookupFailures?: Map<string, 'transport' | 'business' | 'malformed'>;
  /** create 报 session/conflict 的 id。 */
  boundIds?: Set<string>;
  presetConflictIds?: Set<string>;
  presetNotFoundIds?: Set<string>;
  brokenIds?: Set<string>;
  echoPresetOnBareRetry?: boolean;
  bareRetryPreset?: string;
}

function ok(req: { rpcId: string }, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), { status: 200 });
}

function fail(req: { rpcId: string }, code: string, message: string): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: false, error: { code, message } } }), { status: 200 });
}

/** 按 method 路由应答的 fetch 桩：projections 决定存在性，create 回显/报错。 */
function stubFetch(opts: StubOptions = {}): { calls: RpcCall[] } {
  const calls: RpcCall[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String((init as { body: string }).body)) as {
      rpcId: string;
      method: string;
      payload: { args: Record<string, unknown> };
    };
    if (req.method === 'session/projections') {
      const request = req.payload.args.request as { sessionId: string };
      calls.push({ method: req.method, sessionId: request.sessionId });
      const failure = opts.lookupFailures?.get(request.sessionId);
      if (failure === 'transport') return new Response('boom', { status: 500 });
      if (failure === 'business') return fail(req, 'gateway/internal', 'projection read failed');
      if (failure === 'malformed') return ok(req, { nonsense: true });
      if (opts.existingIds?.has(request.sessionId)) {
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: {} });
      }
      return ok(req, null);
    }

    const request = req.payload.args.request as { sessionId: string; cwd: string; agentPreset?: string };
    calls.push({ method: req.method, sessionId: request.sessionId, cwd: request.cwd, agentPreset: request.agentPreset });
    if (req.method !== 'session/create') {
      return ok(req, {});
    }
    const error =
      opts.boundIds?.has(request.sessionId)
        ? { code: 'session/conflict', message: `session "${request.sessionId}" belongs to elsewhere` }
        : opts.brokenIds?.has(request.sessionId)
          ? { code: 'internal', message: 'boom' }
          : opts.presetConflictIds?.has(request.sessionId) && request.agentPreset
            ? { code: 'agent-preset/conflict', message: 'preset mismatch' }
            : opts.presetNotFoundIds?.has(request.sessionId) && request.agentPreset
              ? { code: 'agent-preset/not-found', message: 'unknown agent preset' }
              : undefined;
    // 响应回显 agentPreset（**服务端真实行为**）：roster 在场时 `session/create`
    // 恒回显解析后的实跑值 —— 即使请求**不带** preset（降级重试路径），服务端也会
    // 把 roster 默认解析进 header 并回显。
    const echoedPreset = opts.echoPresetOnBareRetry ? (request.agentPreset ?? opts.bareRetryPreset) : request.agentPreset;
    if (error) return fail(req, error.code, error.message);
    return ok(req, { sessionId: request.sessionId, ...(echoedPreset ? { agentPreset: echoedPreset } : {}) });
  });
  return { calls };
}

function makeAdapter(opts?: { agentPreset?: string }): {
  adapter: DshAdapter;
  events: EngineEvent[];
  create: (id: string, preset: boolean) => Promise<string>;
  exists: (id: string) => Promise<boolean>;
  replace: (preset: boolean) => Promise<string>;
} {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: 'D:\\src', modelId: 'deepseek-chat', ...opts },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  const seam = dshAdapterSeam(adapter);
  const create = (id: string, preset: boolean) => seam.createFreshSession(id, preset);
  const exists = (id: string) => seam.sessionExists(id);
  const replace = (preset: boolean) => seam.createReplacementSession(preset);
  return { adapter, events, create, exists, replace };
}

afterEach(() => vi.unstubAllGlobals());

describe('DshAdapter.sessionExists（恢复路径探针）', () => {
  it('已有会话：projections 返回 sequenced → true', async () => {
    const { calls } = stubFetch({ existingIds: new Set(['app-ses1']) });
    const { exists } = makeAdapter();

    await expect(exists('app-ses1')).resolves.toBe(true);
    expect(calls).toEqual([{ method: 'session/projections', sessionId: 'app-ses1' }]);
  });

  it('明确不存在：projections 返回 null → false', async () => {
    const { calls } = stubFetch();
    const { exists } = makeAdapter();

    await expect(exists('app-ses1')).resolves.toBe(false);
    expect(calls).toEqual([{ method: 'session/projections', sessionId: 'app-ses1' }]);
  });

  it('transport 失败：抛错且不 create', async () => {
    const { calls } = stubFetch({ lookupFailures: new Map([['app-ses1', 'transport']]) });
    const { exists } = makeAdapter();

    await expect(exists('app-ses1')).rejects.toThrow(/会话状态探测失败|session lookup failed/);
    expect(calls).toEqual([{ method: 'session/projections', sessionId: 'app-ses1' }]);
  });

  it('业务失败：抛错且不 create', async () => {
    const { calls } = stubFetch({ lookupFailures: new Map([['app-ses1', 'business']]) });
    const { exists } = makeAdapter();

    await expect(exists('app-ses1')).rejects.toThrow(/projection read failed/);
    expect(calls).toEqual([{ method: 'session/projections', sessionId: 'app-ses1' }]);
  });

  it('畸形载荷：抛错且不 create', async () => {
    const { calls } = stubFetch({ lookupFailures: new Map([['app-ses1', 'malformed']]) });
    const { exists } = makeAdapter();

    await expect(exists('app-ses1')).rejects.toThrow(/无法识别|unrecognized/);
    expect(calls).toEqual([{ method: 'session/projections', sessionId: 'app-ses1' }]);
  });
});

describe('DshAdapter.createFreshSession（仅全新会话）', () => {
  it('直接 create，不先探测；返回同名 id 且带 minimal preset', async () => {
    const { calls } = stubFetch();
    const { create } = makeAdapter({ agentPreset: 'minimal' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toEqual([
      { method: 'session/create', sessionId: 'app-ses1', cwd: 'D:\\src', agentPreset: 'minimal' },
    ]);
  });

  it('opts 无 agentPreset：create 请求不带该字段（由 dsh 侧默认兜底）', async () => {
    const { calls } = stubFetch();
    const { create } = makeAdapter();

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls[0]).toEqual({ method: 'session/create', sessionId: 'app-ses1', cwd: 'D:\\src', agentPreset: undefined });
  });

  it('session/conflict：换全新 UUID 重建（preset 保留），返回新 id', async () => {
    const { calls } = stubFetch({ boundIds: new Set(['app-ses1']) });
    const { create } = makeAdapter({ agentPreset: 'minimal' });

    const sid = await create('app-ses1', true);
    expect(sid).not.toBe('');
    expect(sid).not.toBe('app-ses1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sessionId).toBe('app-ses1');
    expect(calls[1]!.sessionId).toBe(sid);
    expect(calls[1]!.agentPreset).toBe('minimal');
  });

  it('非 conflict 错误：不换新 id（返回空串走既有降级），调用不增殖', async () => {
    const { calls } = stubFetch({ brokenIds: new Set(['app-ses1']) });
    const { create } = makeAdapter();

    await expect(create('app-ses1', false)).resolves.toBe('');
    expect(calls).toHaveLength(1);
  });

  it('agent-preset/conflict 既有行为不变：去 preset 重试一次后返回同名 id', async () => {
    const { calls } = stubFetch({ presetConflictIds: new Set(['app-ses1']) });
    const { create } = makeAdapter({ agentPreset: 'minimal' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.agentPreset).toBe('minimal');
    expect(calls[1]!.agentPreset).toBeUndefined();
  });

  it('agent-preset/not-found 也降级重建（preset 值失效时不卡住建会话）', async () => {
    const { calls } = stubFetch({ presetNotFoundIds: new Set(['app-ses1']) });
    const { create } = makeAdapter({ agentPreset: 'ghost-preset' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.agentPreset).toBe('ghost-preset');
    expect(calls[1]!.agentPreset).toBeUndefined();
  });
});

describe('DshAdapter.createReplacementSession（恢复降级）', () => {
  it('新建替代会话使用全新 id，而不是拿旧 id 重新 create', async () => {
    const { calls } = stubFetch();
    const { replace } = makeAdapter({ agentPreset: 'minimal' });

    const sid = await replace(true);
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    expect(sid).not.toBe('app-ses1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'session/create', sessionId: sid, cwd: 'D:\\src', agentPreset: 'minimal' });
  });
});

/**
 * 响应实值回写 meta —— 本任务「UI 显示 = 实跑值」的唯一保证点。
 * 三例分别钉住：同值不回写、异值回写、降级后按服务端实值翻正。
 * 删掉 createSessionOnce 里的回写分支，本组必红。
 */
describe('DshAdapter.createFreshSession（响应 preset 回写 meta）', () => {
  it('请求值与服务端实值相同：不回写（不产生多余 meta 事件）', async () => {
    stubFetch();
    const { events, create } = makeAdapter({ agentPreset: 'standard' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    expect(events.filter((e) => e.type === 'session.meta')).toHaveLength(0);
  });

  it('服务端实值异于请求值：回写 meta（UI 跟随实跑值，不撒谎）', async () => {
    // 请求 standard，降级收养后服务端回显 minimal（引擎侧 roster 默认被改的情形）。
    stubFetch({ presetConflictIds: new Set(['app-ses1']), echoPresetOnBareRetry: true, bareRetryPreset: 'minimal' });
    const { events, create } = makeAdapter({ agentPreset: 'standard' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    const patches = events.filter((e) => e.type === 'session.meta');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ type: 'session.meta', patch: { agentPreset: 'minimal' } });
  });

  it('conflict 降级后：按服务端实值回写 meta（不残留用户所选值）', async () => {
    // 用户选 minimal，但既有会话实跑 standard → 降级收养后服务端回显 standard。
    stubFetch({
      presetConflictIds: new Set(['app-ses1']),
      echoPresetOnBareRetry: true,
      bareRetryPreset: 'standard',
    });
    const { events, create } = makeAdapter({ agentPreset: 'minimal' });

    await expect(create('app-ses1', true)).resolves.toBe('app-ses1');
    const patches = events.filter((e) => e.type === 'session.meta');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ type: 'session.meta', patch: { agentPreset: 'standard' } });
  });
});

describe('DshAdapter 会话创建超时重试与错误详情透传', () => {
  const okEnv = (rpcId: string, value: unknown) =>
    new Response(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const rpcErrEnv = (rpcId: string, code: string, message: string, status = 200) =>
    new Response(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { code, message } } }), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  interface ParsedRpcReq {
    rpcId: string;
    method: string;
    payload: { args: Record<string, unknown> };
  }

  async function withFetchStub<T>(
    onRpc: (
      req: ParsedRpcReq,
      request: Record<string, unknown>,
      init?: RequestInit,
    ) => Promise<Response> | Response,
    run: () => Promise<T>,
  ): Promise<T> {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String((init as { body: string }).body)) as ParsedRpcReq;
      switch (req.method) {
        case 'session/modelCatalog':
          return okEnv(req.rpcId, { groups: [] });
        case 'agentPresets/list':
          return okEnv(req.rpcId, { presets: [{ id: 'standard' }] });
        case 'commands/list':
          return okEnv(req.rpcId, []);
        case 'pluginManager/listBundles':
          return okEnv(req.rpcId, []);
        case 'commands/execute':
          return okEnv(req.rpcId, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
        case 'session/close':
          return okEnv(req.rpcId, {});
        default: {
          const request = (req.payload.args.request ?? {}) as Record<string, unknown>;
          return await onRpc(req, request, init);
        }
      }
    }) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = prevFetch;
    }
  }

  async function withRecordedTimeouts<T>(run: (timeouts: number[]) => Promise<T>): Promise<T> {
    const origTimeout = AbortSignal.timeout;
    const timeouts: number[] = [];
    AbortSignal.timeout = ((ms: number) => {
      timeouts.push(ms);
      return origTimeout(ms);
    }) as typeof AbortSignal.timeout;
    try {
      return await run(timeouts);
    } finally {
      AbortSignal.timeout = origTimeout;
    }
  }

  it('session/create 首次 TimeoutError 时使用 30_000ms 预算并以同一 sessionId 重试成功', async () => {
    const createIds: string[] = [];
    await withRecordedTimeouts((timeouts) =>
      withFetchStub(
        (req, request) => {
          if (req.method === 'session/create') {
            createIds.push(String(request.sessionId));
            if (createIds.length === 1) {
              throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
            }
            return okEnv(req.rpcId, { sessionId: request.sessionId });
          }
          return okEnv(req.rpcId, {});
        },
        async () => {
          const { create } = makeAdapter();
          await expect(create('app-ses1', false)).resolves.toBe('app-ses1');
          expect(createIds).toEqual(['app-ses1', 'app-ses1']);
          expect(timeouts).toEqual([30_000, 30_000]);
        },
      ),
    );
  });

  it('createReplacementSession 首次 HTTP 504 超时后复用同一 UUID 重试并成功', async () => {
    const createIds: string[] = [];
    await withFetchStub(
      (req, request) => {
        if (req.method === 'session/create') {
          createIds.push(String(request.sessionId));
          if (createIds.length === 1) {
            return new Response('gateway timeout', { status: 504, statusText: 'Gateway Timeout' });
          }
          return okEnv(req.rpcId, { sessionId: request.sessionId });
        }
        return okEnv(req.rpcId, {});
      },
      async () => {
        const { replace } = makeAdapter();
        const sid = await replace(false);
        expect(createIds).toHaveLength(2);
        expect(createIds[0]).toMatch(/^[0-9a-f-]{36}$/i);
        expect(createIds[1]).toBe(createIds[0]);
        expect(sid).toBe(createIds[0]);
      },
    );
  });

  it('session/create 连续两次超时时 createFreshSession 返回空串，start() 透传超时原因', async () => {
    let createAttempts = 0;
    await withFetchStub(
      (req) => {
        if (req.method === 'session/create') {
          createAttempts += 1;
          throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        }
        return okEnv(req.rpcId, {});
      },
      async () => {
        const { create } = makeAdapter();
        await expect(create('app-ses1', false)).resolves.toBe('');
        expect(createAttempts).toBe(2);

        createAttempts = 0;
        const { adapter } = makeAdapter();
        await expect(adapter.start()).rejects.toThrow(
          /(dsh 建会话失败（请求超时，请重试）：|dsh session creation failed \(timed out — please retry\): )The operation was aborted due to timeout/,
        );
        expect(createAttempts).toBe(2);
      },
    );
  });

  it('session/create 非超时业务错误不重试，且 start() 透传底层错误详情', async () => {
    let createAttempts = 0;
    await withFetchStub(
      (req) => {
        if (req.method === 'session/create') {
          createAttempts += 1;
          return rpcErrEnv(req.rpcId, 'internal', 'boom');
        }
        return okEnv(req.rpcId, {});
      },
      async () => {
        const { adapter } = makeAdapter();
        await expect(adapter.start()).rejects.toThrow(
          /(dsh 建会话失败：|dsh session creation failed: ).*internal: boom/,
        );
        expect(createAttempts).toBe(1);
      },
    );
  });

  it('host.conn() 未连接时返回明确未连接错误详情', async () => {
    const outcome = await createDshFreshSession(
      {
        conn: () => undefined,
        isDisposed: () => false,
        cwd: 'D:\\src',
        timeoutMs: 30_000,
        getAgentPreset: () => undefined,
        clearAgentPreset: () => {},
        applyResolvedPreset: () => {},
      },
      'app-ses1',
      false,
    );
    expect(outcome.sid).toBe('');
    expect(outcome.timedOut).toBe(false);
    expect(formatDshCreateSessionError('fresh', outcome).message).toMatch(
      /^(dsh 建会话失败：dsh 未连接|dsh session creation failed: dsh is not connected)$/,
    );
  });

  it('第一次 session/create 超时期间 adapter 已 dispose 时不再发起第二次重试', async () => {
    let createAttempts = 0;
    const { adapter, create } = makeAdapter();
    await withFetchStub(
      (req) => {
        if (req.method === 'session/create') {
          createAttempts += 1;
          void adapter.dispose();
          throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        }
        return okEnv(req.rpcId, {});
      },
      async () => {
        await expect(create('app-ses1', false)).resolves.toBe('');
        expect(createAttempts).toBe(1);
      },
    );
  });

  it('sessionExists 使用 30_000ms 超时预算重试一次后成功；连续两次超时上抛且绝不调用 session/create', async () => {
    let projAttempts = 0;
    let createAttempts = 0;
    await withRecordedTimeouts((timeouts) =>
      withFetchStub(
        (req) => {
          if (req.method === 'session/projections') {
            projAttempts += 1;
            if (projAttempts === 1) {
              throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
            }
            return okEnv(req.rpcId, { kind: 'sequenced', asOfSeq: 1, values: {} });
          }
          if (req.method === 'session/create') {
            createAttempts += 1;
          }
          return okEnv(req.rpcId, {});
        },
        async () => {
          const { exists } = makeAdapter();
          await expect(exists('engine-old')).resolves.toBe(true);
          expect(projAttempts).toBe(2);
          expect(createAttempts).toBe(0);
          expect(timeouts).toEqual([30_000, 30_000]);
        },
      ),
    );

    projAttempts = 0;
    createAttempts = 0;
    await withFetchStub(
      (req) => {
        if (req.method === 'session/projections') {
          projAttempts += 1;
          throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        }
        if (req.method === 'session/create') {
          createAttempts += 1;
        }
        return okEnv(req.rpcId, {});
      },
      async () => {
        const { exists } = makeAdapter();
        await expect(exists('engine-old')).rejects.toThrow(/timed?\s*out|aborted due to timeout/i);
        expect(projAttempts).toBe(2);
        expect(createAttempts).toBe(0);
      },
    );
  });
});

describe('DshAdapter 共享 MCP 生命周期（conflict 清理、热同步、cancel 撤在途保绑定、dispose 退役）', () => {
  it('session/conflict 换 UUID 时清理旧候选并绑定新会话，cancel 仅撤在途保绑定，setMode 热同步，dispose 退役', async () => {
    const syncCalls: Array<{ sessionId: string; servers: Array<{ serverName: string; approvalMode?: string }> }> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        rpcId: string;
        method: string;
        payload: { args: Record<string, unknown> };
      };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        if (request.sessionId === 'app-ses-conflict') {
          return fail(req, 'session/conflict', 'belongs elsewhere');
        }
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      if (req.method === 'csMcp/syncSession') {
        const args = req.payload.args as {
          sessionId: string;
          servers: Array<{ serverName: string; approvalMode?: string }>;
        };
        syncCalls.push({ sessionId: args.sessionId, servers: args.servers });
        return ok(req, {
          ok: true,
          deferred: false,
          revision: 'r',
          mounted: args.servers.map((s) => s.serverName),
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: { managedCount: args.servers.length, mountedServers: args.servers.map((s) => s.serverName), isEngineChild: false },
        });
      }
      if (req.method === 'commands/execute') {
        return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      }
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'standard' }] });
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });

    const router = new SessionMcpRouter();
    const host = new FakeDshHost();
    const token = router.issueHostToken('dsh', host.gen);
    const events: EngineEvent[] = [];
    const adapter = new DshAdapter(
      {
        sessionId: 'app-ses-conflict',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-dsh-1',
          adapterEpoch: 0,
          router,
          gateway: {
            origin: 'http://127.0.0.1:41234',
            ensure: async () => 'http://127.0.0.1:41234',
            listRegisteredServers: () => [
              {
                id: 'browser',
                serverName: BUILTIN_MCP_SERVER_NAMES.browser,
                scope: 'browser',
                callTimeoutMs: 120_000,
                maxBodyBytes: 1024 * 1024,
                listTools: () => [],
                execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
              },
            ],
          },
          resolveAccess: () => ({
            role: 'root',
            readOnly: false,
            allowedBuiltinIds: new Set(['browser']),
            allowedBuiltinServers: new Set([BUILTIN_MCP_SERVER_NAMES.browser]),
            externalEntries: [
              {
                id: 'ext1',
                name: 'my-ext',
                transport: { type: 'stdio', command: 'npx', args: [], env: {} },
                engines: { dsh: true },
              },
            ],
            language: 'zh',
            revision: 'rev-1',
          }),
          isBridgeReady: () => true,
        },
      },
      host,
      (e) => events.push(e),
    );

    const started = await adapter.start();
    expect(started.engineSessionId).not.toBe('app-ses-conflict');
    // 旧冲突候选必须已从 Router 撤除，新 UUID 已权威登记
    expect(router.bindingFor('dsh', host.gen, 'app-ses-conflict')).toBeUndefined();
    expect(router.bindingFor('dsh', host.gen, started.engineSessionId)?.cyberslotsSessionId).toBe('cs-dsh-1');

    // cancel() 仅 abort 在途调用、保留绑定（后续回合可继续调用内置 MCP）
    const call = router.beginCall({
      engine: 'dsh',
      token,
      claimedEngineSessionId: started.engineSessionId,
      serverName: BUILTIN_MCP_SERVER_NAMES.browser,
    });
    expect(call.ok).toBe(true);
    await adapter.cancel();
    expect(call.ok && call.controller.signal.aborted).toBe(true);
    expect(router.bindingFor('dsh', host.gen, started.engineSessionId)).toBeDefined();

    // setMode('yolo') 同步等待热同步完成，外部服务器 approvalMode 更新为 allow
    await adapter.setMode('yolo');
    const lastSync = syncCalls.at(-1);
    expect(lastSync?.sessionId).toBe(started.engineSessionId);
    expect(lastSync?.servers.find((s) => s.serverName === 'my-ext')?.approvalMode).toBe('allow');

    await adapter.dispose();
    expect(router.bindingFor('dsh', host.gen, started.engineSessionId)).toBeUndefined();
    await vi.waitFor(() => {
      expect(syncCalls.at(-1)).toEqual({ sessionId: started.engineSessionId, servers: [] });
    });
  });

  it('只读 DSH 会话在宿主换代（gen 1→2）后调用 prompt()：先 ensureLive 刷新 boundGen，再用 gen=2 通过负向断言并正常发送', async () => {
    const syncGens: number[] = [];
    let promptSent = false;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        rpcId: string;
        method: string;
        payload: { args: Record<string, unknown> };
      };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'read-only' });
      }
      if (req.method === 'session/projections') {
        return ok(req, {
          kind: 'sequenced',
          asOfSeq: 1,
          values: {
            permissions: { currentValue: 'read-only' },
            plan: { active: false },
          },
        });
      }
      if (req.method === 'csMcp/syncSession') {
        const args = req.payload.args as { hostGen: number; revision: string; servers: unknown[] };
        syncGens.push(args.hostGen);
        if (args.hostGen !== host.gen) {
          return ok(req, {
            ok: false,
            error: 'host-gen-mismatch',
            deferred: false,
            revision: args.revision,
            mounted: [],
            pending: [],
            failed: [],
            conflicts: [],
            negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
          });
        }
        return ok(req, {
          ok: true,
          deferred: false,
          revision: args.revision,
          mounted: [],
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
        });
      }
      if (req.method === 'commands/execute') {
        return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      }
      if (req.method === 'session/prompt') {
        promptSent = true;
        return ok(req, { accepted: true });
      }
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'read-only' }] });
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });

    const router = new SessionMcpRouter();
    const host = new FakeDshHost();
    host.setGen(1);
    const adapter = new DshAdapter(
      {
        sessionId: 'ro-gen-test',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        readOnly: true,
        mcpSession: {
          cyberslotsSessionId: 'cs-dsh-ro',
          adapterEpoch: 0,
          router,
          gateway: {
            origin: 'http://127.0.0.1:41234',
            ensure: async () => 'http://127.0.0.1:41234',
            listRegisteredServers: () => [],
          },
          resolveAccess: () => ({
            role: 'sidechat',
            readOnly: true,
            allowedBuiltinIds: new Set(),
            allowedBuiltinServers: new Set(),
            externalEntries: [],
            language: 'zh',
            revision: 'ro-rev',
          }),
          isBridgeReady: () => true,
        },
      },
      host,
      () => undefined,
    );

    const started = await adapter.start();
    expect(started.engineSessionId).toBe('ro-gen-test');
    syncGens.length = 0;

    // 模拟宿主重启换代 1→2，旧代曾完成只读断言且随后出现 readOnlyDriftSeen，旧代路由绑定已被 onHostRetired(1) 清除
    Reflect.set(adapter, 'readOnlyAttestedOnce', true);
    Reflect.set(adapter, 'readOnlyDriftSeen', true);
    Reflect.set(adapter, 'readOnlyDriftReason', 'permission-preset-drift');
    host.setGen(2);
    router.retireHost('dsh', 1);

    // 并发两条 prompt()：p2 在 gen-2 syncMcpBeforeSubscribe 期间（boundGen 已为 2）发起，
    // 直接验证 ensureLiveInner() 已提前清除旧代 drift/attested 标记且不会误报 stale drift
    let p2: Promise<void> | undefined;
    let midSyncChecked = false;
    const origSyncFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        method: string;
        payload: { args: Record<string, unknown> };
      };
      if (req.method === 'csMcp/syncSession' && req.payload.args.hostGen === 2 && !midSyncChecked) {
        midSyncChecked = true;
        expect(Reflect.get(adapter, 'boundGen')).toBe(2);
        expect(Reflect.get(adapter, 'readOnlyDriftSeen')).toBe(false);
        expect(Reflect.get(adapter, 'readOnlyAttestedOnce')).toBe(false);
        p2 = adapter.prompt('read-only check 2');
      }
      return origSyncFetch(url as Parameters<typeof fetch>[0], init as Parameters<typeof fetch>[1]);
    });
    const p1 = adapter.prompt('read-only check 1');
    await vi.waitFor(() => {
      expect(promptSent).toBe(true);
    });
    expect(midSyncChecked).toBe(true);
    expect(p2).toBeDefined();
    expect(syncGens.length).toBeGreaterThan(0);
    expect(syncGens.every((g) => g === 2)).toBe(true);
    await Promise.all([p1, p2!]);
    await adapter.dispose();
  });

  it('只读 DSH 会话在终态 disposed 下 prompt()/continueTurn() 立即拒绝且不调用 ensureLive/RPC；verifyReadOnlyZeroManaged 失败时不置 readOnlyAttestedOnce', async () => {
    let rpcCount = 0;
    vi.stubGlobal('fetch', async () => {
      rpcCount += 1;
      return new Response('{}', { status: 200 });
    });
    const host = new FakeDshHost();
    const ensureSpy = vi.spyOn(host, 'ensure');
    const adapter = new DshAdapter(
      { sessionId: 'ro-term', cwd: '/repo', modelId: 'deepseek/chat', readOnly: true },
      host,
      () => undefined,
    );
    await adapter.dispose();
    await expect(adapter.prompt('should fail')).rejects.toThrow(/not-live/);
    await expect(adapter.continueTurn()).rejects.toThrow(/not-live/);
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(rpcCount).toBe(0);

    // P1-6: MCP 负向断言失败不得提前把 readOnlyAttestedOnce 置真
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'read-only' });
      }
      if (req.method === 'session/projections') {
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: { permissions: { currentValue: 'read-only' }, plan: { active: false } } });
      }
      if (req.method === 'csMcp/syncSession') {
        return ok(req, { ok: true, deferred: false, revision: 'read-only-assert', mounted: ['leak'], pending: [], failed: [], conflicts: [], negativeAssertions: { managedCount: 1, mountedServers: ['leak'], isEngineChild: false } });
      }
      if (req.method === 'commands/execute') return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'read-only' }] });
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });
    const host2 = new FakeDshHost();
    host2.setGen(1);
    const router2 = new SessionMcpRouter();
    const adapter2 = new DshAdapter(
      {
        sessionId: 'ro-mcp-fail',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        readOnly: true,
        mcpSession: {
          cyberslotsSessionId: 'cs-ro-fail',
          adapterEpoch: 0,
          router: router2,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'sidechat', readOnly: true, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'ro' }),
          isBridgeReady: () => true,
        },
      },
      host2,
      () => undefined,
    );
    await adapter2.start();
    const att = await adapter2.assertReadOnlyEnforced();
    expect(att.active).toBe(false);
    expect(Reflect.get(adapter2, 'readOnlyAttestedOnce')).toBe(false);
    await adapter2.dispose();

    // P1-1: assertReadOnlyEnforced() 等待 projections/MCP 期间 readOnlySettlementFailed 置真时必须 fail-closed
    let blockProjections = false;
    let releaseProj!: () => void;
    let markProjStarted!: () => void;
    const projStarted = new Promise<void>((resolve) => {
      markProjStarted = resolve;
    });
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'read-only' });
      }
      if (req.method === 'session/projections') {
        if (blockProjections) {
          blockProjections = false;
          markProjStarted();
          await new Promise<void>((r) => {
            releaseProj = r;
          });
        }
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: { permissions: { currentValue: 'read-only' }, plan: { active: false } } });
      }
      if (req.method === 'commands/execute') return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'read-only' }] });
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });
    const host3 = new FakeDshHost();
    host3.setGen(1);
    const adapter3 = new DshAdapter(
      { sessionId: 'ro-toctou', cwd: '/repo', modelId: 'deepseek/chat', readOnly: true },
      host3,
      () => undefined,
    );
    await adapter3.start();
    blockProjections = true;
    const attP = adapter3.assertReadOnlyEnforced();
    await projStarted;
    Reflect.set(adapter3, 'readOnlySettlementFailed', true);
    releaseProj();
    await expect(attP).resolves.toMatchObject({ active: false, detail: 'interaction-settlement-failed' });
    await adapter3.dispose();
  });

  it('Kimi P1-1/P1-2/P1-3：只读启动与跨代恢复严格先锁只读再订阅/选模型；断言后 effort 或 continuation 等待期换代阻断发往新代；外部 MCP 同步失败阻断 prompt', async () => {
    const order: string[] = [];
    let holdEffort = false;
    let effortStarted!: () => void;
    const effortStartedP = new Promise<void>((r) => {
      effortStarted = r;
    });
    let releaseEffort!: () => void;
    let armContinuationHold = false;
    let holdContinuationProj = false;
    let contProjStarted!: () => void;
    const contProjStartedP = new Promise<void>((r) => {
      contProjStarted = r;
    });
    let releaseContProj!: () => void;
    let promptCalls = 0;

    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        rpcId: string;
        method: string;
        payload: { args: Record<string, unknown> };
      };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'read-only' });
      }
      if (req.method === 'commands/execute') {
        const cmd = String(req.payload.args.line ?? req.payload.args.command ?? req.payload.args.input ?? '');
        order.push(`cmd:${cmd}`);
        return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      }
      if (req.method === 'session/selectModel') {
        order.push('selectModel');
        if (holdEffort) {
          holdEffort = false;
          effortStarted();
          await new Promise<void>((r) => {
            releaseEffort = r;
          });
        }
        return ok(req, {});
      }
      if (req.method === 'session/projections') {
        if (holdContinuationProj) {
          holdContinuationProj = false;
          contProjStarted();
          await new Promise<void>((r) => {
            releaseContProj = r;
          });
          return ok(req, { kind: 'sequenced', asOfSeq: 1, values: { permissions: { currentValue: 'read-only' }, plan: { active: false }, conversationContinuation: 1 } });
        }
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: { permissions: { currentValue: 'read-only' }, plan: { active: false }, conversationContinuation: 1 } });
      }
      if (req.method === 'csMcp/syncSession') {
        order.push('mcpSync');
        const rev = String(req.payload.args.revision ?? '');
        if (armContinuationHold && rev === 'read-only-assert') {
          armContinuationHold = false;
          holdContinuationProj = true;
        }
        return ok(req, {
          ok: true,
          deferred: false,
          revision: rev,
          mounted: [],
          pending: [],
          failed: [],
          conflicts: [],
          negativeAssertions: { managedCount: 0, mountedServers: [], isEngineChild: false },
        });
      }
      if (req.method === 'session/prompt') {
        promptCalls += 1;
        return ok(req, { accepted: true });
      }
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'read-only' }] });
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });

    const host = new FakeDshHost();
    host.setGen(1);
    const origSubscribe = host.subscribeSession.bind(host);
    vi.spyOn(host, 'subscribeSession').mockImplementation((sid, fn) => {
      order.push('subscribe');
      return origSubscribe(sid, fn);
    });

    const router = new SessionMcpRouter();
    const adapter = new DshAdapter(
      {
        sessionId: 'ro-lock-order',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        readOnly: true,
        mcpSession: {
          cyberslotsSessionId: 'cs-ro-order',
          adapterEpoch: 0,
          router,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'sidechat', readOnly: true, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'ro' }),
          isBridgeReady: () => true,
        },
      },
      host,
      () => undefined,
    );

    // 1) 首启动锁序：/permission read-only 与 /plan off 必须严格早于 subscribe 与 selectModel
    await adapter.start();
    const permIdx = order.indexOf('cmd:/permission read-only');
    const planIdx = order.indexOf('cmd:/plan off');
    const subIdx = order.indexOf('subscribe');
    const modelIdx = order.indexOf('selectModel');
    expect(permIdx).toBeGreaterThanOrEqual(0);
    expect(planIdx).toBeGreaterThan(permIdx);
    expect(subIdx).toBeGreaterThan(planIdx);
    expect(modelIdx).toBeGreaterThan(subIdx);

    // 2) 断言后 applyEffort 等待期宿主换代 1 → 2 → 阻断发往 gen 2
    holdEffort = true;
    const pEffort = adapter.prompt('hi', undefined, 'high');
    await effortStartedP;
    host.setGen(2);
    releaseEffort();
    await expect(pEffort).rejects.toThrow(/stale-attestation|断言失败|attestation failed/i);
    expect(promptCalls).toBe(0);

    // 3) 跨代恢复锁序：再次验证 /permission read-only 与 /plan off 严格早于 subscribe 与 selectModel，
    // 且等到 assertReadOnlyEnforced 的 read-only-assert 完成后才拦住 requestDshContinuation 的 session/projections
    order.length = 0;
    armContinuationHold = true;
    const pCont = adapter.continueTurn();
    await contProjStartedP;
    // 在 continuation 投影等待期间换代 2 → 3 → 阻断续跑并返 false
    host.setGen(3);
    releaseContProj();
    await expect(pCont).resolves.toBe(false);
    expect(promptCalls).toBe(0);
    const rPermIdx = order.indexOf('cmd:/permission read-only');
    const rPlanIdx = order.indexOf('cmd:/plan off');
    const rSubIdx = order.indexOf('subscribe');
    const rModelIdx = order.indexOf('selectModel');
    expect(rPermIdx).toBeGreaterThanOrEqual(0);
    expect(rPlanIdx).toBeGreaterThan(rPermIdx);
    expect(rSubIdx).toBeGreaterThan(rPlanIdx);
    expect(rModelIdx).toBeGreaterThan(rSubIdx);
    await adapter.dispose();

    // 4) P1-1: 非只读会话有 pendingLiveSync 且桥接活跃时，sync RPC 失败必须阻断 prompt()
    let extPrompts = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      if (req.method === 'csMcp/syncSession') {
        return new Response(
          JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: false, error: { code: 'internal', message: 'bridge down' } } }),
          { status: 200 },
        );
      }
      if (req.method === 'session/prompt') {
        extPrompts += 1;
        return ok(req, { accepted: true });
      }
      if (req.method === 'commands/execute') return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'standard' }] });
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });
    const hostExt = new FakeDshHost();
    hostExt.setGen(1);
    const routerExt = new SessionMcpRouter();
    const adapterExt = new DshAdapter(
      {
        sessionId: 'rw-ext-fail',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-rw-ext',
          adapterEpoch: 0,
          router: routerExt,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      hostExt,
      () => undefined,
    );
    await adapterExt.start();
    await expect(adapterExt.prompt('must be blocked')).rejects.toThrow(/bridge down|csMcp\/syncSession/i);
    expect(extPrompts).toBe(0);
    await adapterExt.dispose();
  });

  it('start() 期间持有 acquireDesktopHold 直到订阅完成，且初始化期宿主退出时抛错而不误报 idle', async () => {
    let activeHolds = 0;
    let holdsDuringCreate = 0;
    let resolveCreate!: () => void;
    const createStarted = new Promise<void>((r) => { resolveCreate = r; });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => { releaseCreate = r; });
    let catalogDone = false;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        resolveCreate();
        await createGate;
        holdsDuringCreate = activeHolds;
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      if (req.method === 'commands/execute') return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      if (req.method === 'models/catalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') {
        catalogDone = true;
        return ok(req, { presets: [{ id: 'standard' }] });
      }
      if (req.method === 'commands/list' || req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });

    const events: EngineEvent[] = [];
    const baseHost = new FakeDshHost();
    baseHost.setGen(1);
    const host = Object.assign(baseHost, {
      acquireDesktopHold: () => {
        activeHolds += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeHolds -= 1;
        };
      },
    });
    const adapter = new DshAdapter(
      { sessionId: 'hold-ses', cwd: '/repo', modelId: 'deepseek/chat' },
      host,
      (e) => events.push(e),
    );
    const startP = adapter.start();
    try {
      await createStarted;
      // 等后台 catalog.get() 完成并释放其自己的租约后，startInner() 仍必须独立持有 1 个租约
      await vi.waitFor(() => expect(catalogDone).toBe(true));
      await vi.waitFor(() => expect(activeHolds).toBe(1));
    } finally {
      releaseCreate();
      await startP.catch(() => undefined);
      await adapter.dispose();
    }
    expect(holdsDuringCreate).toBe(1);
    expect(activeHolds).toBe(0);

    // 若宿主在 syncMcpBeforeSubscribe 期间被杀（conn 消失），start() 必须抛错而不得发射 session.status('idle')
    const events2: EngineEvent[] = [];
    const host2 = new FakeDshHost();
    host2.setGen(1);
    const router2 = new SessionMcpRouter();
    const adapter2 = new DshAdapter(
      {
        sessionId: 'dead-during-sync',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-dead-sync',
          adapterEpoch: 0,
          router: router2,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host2, {
        acquireDesktopHold: host.acquireDesktopHold,
      }),
      (e) => events2.push(e),
    );
    // 让 host2.setReady(false) 在 syncMcp 触发时生效
    const origConn = host2.conn.bind(host2);
    let dead = false;
    let sessionCreated = false;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        sessionCreated = true;
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      if (req.method === 'csMcp/syncSession' && sessionCreated) {
        dead = true;
        return new Response('gone', { status: 500 });
      }
      return ok(req, {});
    });
    host2.conn = () => (dead ? undefined : origConn());
    try {
      await expect(adapter2.start()).rejects.toThrow(/退出|exited/);
      expect(events2.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
      expect(router2.bindingFor('dsh', 1, 'dead-during-sync')).toBeUndefined();
      expect(Reflect.get(adapter2, 'boundGen')).toBe(-1);
      expect(activeHolds).toBe(0);
    } finally {
      await adapter2.dispose();
    }

    // 宿主在 subscribe() 前重启换代（gen 1 → gen 2，conn 仍 truthy）：start() 必须抛错，且不得在新代注册 SessionMcpRouter 绑定
    const events3: EngineEvent[] = [];
    const host3 = new FakeDshHost();
    host3.setGen(1);
    const router3 = new SessionMcpRouter();
    const adapter3 = new DshAdapter(
      {
        sessionId: 'restarted-before-sub',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-restarted-sub',
          adapterEpoch: 0,
          router: router3,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host3, { acquireDesktopHold: host.acquireDesktopHold }),
      (e) => events3.push(e),
    );
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        host3.setGen(2);
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      return ok(req, {});
    });
    try {
      await expect(adapter3.start()).rejects.toThrow(/退出|exited/);
      expect(events3.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
      expect(router3.bindingFor('dsh', 2, 'restarted-before-sub')).toBeUndefined();
      expect(activeHolds).toBe(0);
    } finally {
      await adapter3.dispose();
    }

    // 宿主在 subscribe() 之后、startSignals() 期间退出（在 awaited 的 pluginManager/listBundles 触发）：必须抛错而不得以 idle 覆盖 closed
    const events4: EngineEvent[] = [];
    const host4 = new FakeDshHost();
    host4.setGen(1);
    const origConn4 = host4.conn.bind(host4);
    let deadAfterSub = false;
    host4.conn = () => (deadAfterSub ? undefined : origConn4());
    const adapter4 = new DshAdapter(
      { sessionId: 'dead-after-sub', cwd: '/repo', modelId: 'deepseek/chat' },
      Object.assign(host4, { acquireDesktopHold: host.acquireDesktopHold }),
      (e) => events4.push(e),
    );
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      if (req.method === 'pluginManager/listBundles') {
        deadAfterSub = true;
        return new Response('gone', { status: 500 });
      }
      if (req.method === 'commands/execute') return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      if (req.method === 'models/catalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'standard' }] });
      return ok(req, {});
    });
    try {
      await expect(adapter4.start()).rejects.toThrow(/退出|exited/);
      expect(events4.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
      expect(activeHolds).toBe(0);
    } finally {
      await adapter4.dispose();
    }

    // 宿主在 subscribe() 后、adoptCurrentModel() 前退出（无显式 modelId）：不得再调 catalog.get() / host.ensure() 静默复活宿主
    const eventsAdopt: EngineEvent[] = [];
    const hostAdopt = new FakeDshHost();
    hostAdopt.setGen(1);
    const origConnAdopt = hostAdopt.conn.bind(hostAdopt);
    let deadBeforeAdopt = false;
    let ensureAfterCreate = 0;
    let createdAdopt = false;
    hostAdopt.conn = () => (deadBeforeAdopt ? undefined : origConnAdopt());
    const origEnsureAdopt = hostAdopt.ensure.bind(hostAdopt);
    hostAdopt.ensure = async () => {
      if (createdAdopt) ensureAfterCreate += 1;
      return origEnsureAdopt();
    };
    const adapterAdopt = new DshAdapter(
      { sessionId: 'dead-before-adopt', cwd: '/repo', modelId: '' },
      Object.assign(hostAdopt, { acquireDesktopHold: host.acquireDesktopHold }),
      (e) => eventsAdopt.push(e),
    );
    const origSubAdopt = hostAdopt.subscribeSession.bind(hostAdopt);
    hostAdopt.subscribeSession = (sid, fn) => {
      const unsub = origSubAdopt(sid, fn);
      deadBeforeAdopt = true;
      return unsub;
    };
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/create') {
        createdAdopt = true;
        const request = req.payload.args.request as { sessionId: string };
        return ok(req, { sessionId: request.sessionId, agentPreset: 'standard' });
      }
      return ok(req, {});
    });
    try {
      await expect(adapterAdopt.start()).rejects.toThrow(/退出|exited/);
      expect(ensureAfterCreate).toBe(0);
      expect(eventsAdopt.some((e) => e.type === 'session.status' && e.status === 'idle')).toBe(false);
    } finally {
      await adapterAdopt.dispose();
    }

    // ensureLiveInner() 在 syncMcpBeforeSubscribe() 后宿主退出（未递增 gen）：必须退役 initGen 绑定、恢复 boundGen 并抛错
    const host5 = new FakeDshHost();
    host5.setGen(1);
    const origConn5 = host5.conn.bind(host5);
    let dead5 = false;
    host5.conn = () => (dead5 ? undefined : origConn5());
    const router5 = new SessionMcpRouter();
    const adapter5 = new DshAdapter(
      {
        sessionId: 'ensure-live-dead-sync',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-ensure-dead',
          adapterEpoch: 0,
          router: router5,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host5, { acquireDesktopHold: host.acquireDesktopHold }),
      () => undefined,
    );
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/projections') {
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: {} });
      }
      if (req.method === 'csMcp/syncSession') {
        dead5 = true;
        return ok(req, { ok: true });
      }
      return ok(req, {});
    });
    Reflect.set(adapter5, 'sessionID', 'ensure-live-dead-sync');
    try {
      const ensureLive = Reflect.get(adapter5, 'ensureLiveInner') as () => Promise<void>;
      await expect(Reflect.apply(ensureLive, adapter5, [])).rejects.toThrow(/退出|exited/);
      expect(Reflect.get(adapter5, 'boundGen')).toBe(-1);
      expect(router5.bindingFor('dsh', 1, 'ensure-live-dead-sync')).toBeUndefined();
      expect(activeHolds).toBe(0);
    } finally {
      await adapter5.dispose();
    }

    // ensureLiveInner() 在 sessionExists() 期间宿主从 gen 2 重启到 gen 3：不得在 gen 3 注册 SessionMcpRouter 绑定
    const host6 = new FakeDshHost();
    host6.setGen(2);
    const router6 = new SessionMcpRouter();
    const adapter6 = new DshAdapter(
      {
        sessionId: 'ensure-live-restart',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-ensure-restart',
          adapterEpoch: 0,
          router: router6,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host6, { acquireDesktopHold: host.acquireDesktopHold }),
      () => undefined,
    );
    Reflect.set(adapter6, 'sessionID', 'ensure-live-restart');
    Reflect.set(adapter6, 'boundGen', 1);
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/projections') {
        host6.setGen(3);
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: {} });
      }
      return ok(req, {});
    });
    try {
      const ensureLive6 = Reflect.get(adapter6, 'ensureLiveInner') as () => Promise<void>;
      await expect(Reflect.apply(ensureLive6, adapter6, [])).rejects.toThrow(/退出|exited/);
      expect(Reflect.get(adapter6, 'boundGen')).toBe(1);
      expect(router6.bindingFor('dsh', 3, 'ensure-live-restart')).toBeUndefined();
      expect(activeHolds).toBe(0);
    } finally {
      await adapter6.dispose();
    }

    // ensureLiveInner() 在 exists=false 新建替代会话后、lockReadOnlyBeforeSubscribe() 期间重启（gen 2 → gen 3）：
    // 候选绑定必须在 gen 2 被清理且 gen 3 不得注册，且清理不依赖 dispose()
    const host7 = new FakeDshHost();
    host7.setGen(2);
    const router7 = new SessionMcpRouter();
    let replacementSid = '';
    const adapter7 = new DshAdapter(
      {
        sessionId: 'ensure-live-cand-leak',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        readOnly: true,
        mcpSession: {
          cyberslotsSessionId: 'cs-ensure-cand',
          adapterEpoch: 0,
          router: router7,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: true, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'ro' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host7, { acquireDesktopHold: host.acquireDesktopHold }),
      () => undefined,
    );
    Reflect.set(adapter7, 'sessionID', 'ensure-live-cand-leak');
    Reflect.set(adapter7, 'boundGen', 1);
    let projCalls7 = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/projections') {
        projCalls7 += 1;
        if (projCalls7 === 1) return ok(req, null);
        return ok(req, { kind: 'sequenced', asOfSeq: 1, values: { permissions: { currentValue: 'read-only' }, plan: { active: false } } });
      }
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        replacementSid = request.sessionId;
        return ok(req, { sessionId: replacementSid, agentPreset: 'read-only' });
      }
      if (req.method === 'commands/execute') {
        host7.setGen(3);
        return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      }
      return ok(req, {});
    });
    try {
      const ensureLive7 = Reflect.get(adapter7, 'ensureLiveInner') as () => Promise<void>;
      await expect(Reflect.apply(ensureLive7, adapter7, [])).rejects.toThrow(/退出|exited/);
      expect(replacementSid).not.toBe('');
      expect(Reflect.get(adapter7, 'boundGen')).toBe(1);
      expect(router7.bindingFor('dsh', 2, replacementSid)).toBeUndefined();
      expect(router7.bindingFor('dsh', 3, replacementSid)).toBeUndefined();
      expect(activeHolds).toBe(0);
    } finally {
      await adapter7.dispose();
    }

    // ensureLiveInner() 在 sessionExists() 期间重启（gen 2 → gen 3）且 exists=false：
    // onAttempt 必须在 gen 3 prebind 与 session/create 前拦截
    const host8 = new FakeDshHost();
    host8.setGen(2);
    const router8 = new SessionMcpRouter();
    let createCalled8 = false;
    const adapter8 = new DshAdapter(
      {
        sessionId: 'ensure-live-prebind-block',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-ensure-prebind',
          adapterEpoch: 0,
          router: router8,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host8, { acquireDesktopHold: host.acquireDesktopHold }),
      () => undefined,
    );
    Reflect.set(adapter8, 'sessionID', 'ensure-live-prebind-block');
    Reflect.set(adapter8, 'boundGen', 1);
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/projections') {
        host8.setGen(3);
        return ok(req, null);
      }
      if (req.method === 'session/create') {
        createCalled8 = true;
        return ok(req, { sessionId: 'should-not-create', agentPreset: 'standard' });
      }
      return ok(req, {});
    });
    try {
      const ensureLive8 = Reflect.get(adapter8, 'ensureLiveInner') as () => Promise<void>;
      await expect(Reflect.apply(ensureLive8, adapter8, [])).rejects.toThrow(/退出|exited/);
      expect(createCalled8).toBe(false);
      expect(Reflect.get(adapter8, 'sessionID')).toBe('ensure-live-prebind-block');
      expect(Reflect.get(adapter8, 'boundGen')).toBe(1);
      expect(activeHolds).toBe(0);
    } finally {
      await adapter8.dispose();
    }

    // ensureLiveInner() 在 session/create 期间重启（gen 2 → gen 3）：
    // 清理候选绑定且不得改写 this.sessionID 或发射 resumeDowngraded
    const events9: EngineEvent[] = [];
    const host9 = new FakeDshHost();
    host9.setGen(2);
    const router9 = new SessionMcpRouter();
    let createdSid9 = '';
    const adapter9 = new DshAdapter(
      {
        sessionId: 'ensure-live-create-restart',
        cwd: '/repo',
        modelId: 'deepseek/chat',
        mcpSession: {
          cyberslotsSessionId: 'cs-ensure-create-restart',
          adapterEpoch: 0,
          router: router9,
          gateway: { origin: 'http://127.0.0.1:41234', ensure: async () => 'http://127.0.0.1:41234', listRegisteredServers: () => [] },
          resolveAccess: () => ({ role: 'root', readOnly: false, allowedBuiltinIds: new Set(), allowedBuiltinServers: new Set(), externalEntries: [], revision: 'rw' }),
          isBridgeReady: () => true,
        },
      },
      Object.assign(host9, { acquireDesktopHold: host.acquireDesktopHold }),
      (e) => events9.push(e),
    );
    Reflect.set(adapter9, 'sessionID', 'ensure-live-create-restart');
    Reflect.set(adapter9, 'boundGen', 1);
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as { rpcId: string; method: string; payload: { args: Record<string, unknown> } };
      if (req.method === 'session/projections') return ok(req, null);
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        createdSid9 = request.sessionId;
        host9.setGen(3);
        return ok(req, { sessionId: createdSid9, agentPreset: 'standard' });
      }
      return ok(req, {});
    });
    try {
      const ensureLive9 = Reflect.get(adapter9, 'ensureLiveInner') as () => Promise<void>;
      await expect(Reflect.apply(ensureLive9, adapter9, [])).rejects.toThrow(/退出|exited/);
      expect(Reflect.get(adapter9, 'sessionID')).toBe('ensure-live-create-restart');
      expect(Reflect.get(adapter9, 'boundGen')).toBe(1);
      expect(events9.some((e) => e.type === 'session.meta' && 'resumeDowngraded' in e && Boolean(e.resumeDowngraded))).toBe(false);
      expect(router9.bindingFor('dsh', 2, createdSid9)).toBeUndefined();
      expect(router9.bindingFor('dsh', 3, createdSid9)).toBeUndefined();
      expect(activeHolds).toBe(0);
    } finally {
      await adapter9.dispose();
    }
  });
});
