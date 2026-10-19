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
    {
      conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
      onCatalogSignal: () => () => {},
      subscribeSubagent: () => () => undefined,
    } as never,
    (e) => events.push(e),
  );
  const create = (id: string, preset: boolean) =>
    (adapter as unknown as { createFreshSession: (id: string, preset: boolean) => Promise<string> }).createFreshSession(id, preset);
  const exists = (id: string) =>
    (adapter as unknown as { sessionExists: (id: string) => Promise<boolean> }).sessionExists(id);
  const replace = (preset: boolean) =>
    (adapter as unknown as { createReplacementSession: (preset: boolean) => Promise<string> }).createReplacementSession(preset);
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
