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
