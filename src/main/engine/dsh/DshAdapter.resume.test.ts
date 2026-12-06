/**
 * DshAdapter 恢复路径回归：
 *  - 已有 engineSessionId → start 只走 `session/projections` + follow，不做 create；
 *  - server 换代后同一会话仍存在 → ensureLive 只重订阅，不做 create；
 *  - 恢复目标确实缺失 → 换**全新 id** 建替代会话（让 SessionManager 能识别降级并补种）；
 *  - 探测失败 → start 拒绝，绝不误判为不存在去 create。
 *
 * 这些用例钉住 2026-10 线上事故的根因：把 session/create 当 resume 用会让 DSH
 * 给已启动会话 mint 新 id，既有上下文不会续接，上层却可能把新 id 当成正常恢复。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { DshAdapter } from './DshAdapter';
import { FakeDshHost, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
interface WireCall {
  method: string;
  sessionId?: string;
  agentPreset?: string;
}

interface StubOptions {
  existingIds?: Set<string>;
  /** 命中后 projections 直接 500。 */
  lookupBrokenIds?: Set<string>;
  /** `session/selectModel` 以 MODEL_SWITCH_COMPACTION_FAILED 业务错误拒绝。 */
  selectModelFails?: boolean;
}

function ok(req: { rpcId: string }, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), { status: 200 });
}

function stubFetch(opts: StubOptions = {}): { calls: WireCall[]; creates: () => WireCall[] } {
  const calls: WireCall[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String((init as { body: string }).body)) as {
      rpcId: string;
      method: string;
      payload: { args: Record<string, unknown> };
    };
    if (req.method === 'session/projections') {
      const request = req.payload.args.request as { sessionId: string };
      calls.push({ method: req.method, sessionId: request.sessionId });
      if (opts.lookupBrokenIds?.has(request.sessionId)) return new Response('boom', { status: 500 });
      if (opts.existingIds?.has(request.sessionId)) {
        return ok(req, { kind: 'sequenced', asOfSeq: 3, values: {} });
      }
      return ok(req, null);
    }
    if (req.method === 'session/create') {
      const request = req.payload.args.request as { sessionId: string; agentPreset?: string };
      calls.push({ method: req.method, sessionId: request.sessionId, agentPreset: request.agentPreset });
      return ok(req, { sessionId: request.sessionId, agentPreset: request.agentPreset ?? 'standard' });
    }
    if (req.method === 'session/selectModel' && opts.selectModelFails) {
      calls.push({ method: req.method });
      return new Response(JSON.stringify({
        type: 'server-response',
        rpcId: req.rpcId,
        result: {
          ok: false,
          error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'target pressure unavailable' },
        },
      }), { status: 200 });
    }
    calls.push({ method: req.method });
    switch (req.method) {
      case 'session/modelCatalog':
        return ok(req, { groups: [] });
      case 'agentPresets/list':
        return ok(req, { presets: [{ id: 'standard' }] });
      case 'commands/list':
        return ok(req, []);
      case 'pluginManager/listBundles':
        return ok(req, []);
      case 'commands/execute':
        return ok(req, { commandId: 'c1', result: { kind: 'success', text: 'ok' } });
      default:
        return ok(req, {});
    }
  });
  return { calls, creates: () => calls.filter((c) => c.method === 'session/create') };
}

function makeAdapter(opts: { sessionId?: string; resumeSessionId?: string } = {}): {
  adapter: DshAdapter;
  events: EngineEvent[];
  serverGen: { value: number };
} {
  const events: EngineEvent[] = [];
  const host = new FakeDshHost();
  const serverGen = {
    get value() {
      return host.gen;
    },
    set value(v: number) {
      host.setGen(v);
    },
  };
  const adapter = new DshAdapter(
    {
      sessionId: opts.sessionId ?? 'app-ses1',
      ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      cwd: '/tmp/work',
      permissionMode: 'default',
    },
    host,
    (e) => events.push(e),
  );
  return { adapter, events, serverGen };
}

afterEach(() => vi.unstubAllGlobals());

describe('DshAdapter · 恢复已有 DSH 会话', () => {
  it('★ start 对已存在 resume 目标只探测 + 复用，绝不 session/create', async () => {
    const { calls, creates } = stubFetch({ existingIds: new Set(['engine-old']) });
    const { adapter } = makeAdapter({ resumeSessionId: 'engine-old' });

    await expect(adapter.start()).resolves.toEqual({ engineSessionId: 'engine-old' });
    expect(creates()).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'session/projections')).toEqual([
      { method: 'session/projections', sessionId: 'engine-old' },
    ]);
  });

  it('★ server 换代后同一会话仍存在：ensureLive 只重订阅，绝不 session/create', async () => {
    const { creates } = stubFetch({ existingIds: new Set(['engine-old']) });
    const { adapter, serverGen } = makeAdapter({ resumeSessionId: 'engine-old' });
    await adapter.start();
    expect(creates()).toHaveLength(0);

    serverGen.value = 2;
    await dshAdapterSeam(adapter).ensureLive();
    expect(creates()).toHaveLength(0);
  });

  it('★ server 换代后会话确实消失：换新 id 并置 resumeDowngraded 让主进程补种', async () => {
    const existingIds = new Set(['engine-old']);
    const { creates } = stubFetch({ existingIds });
    const { adapter, events, serverGen } = makeAdapter({ resumeSessionId: 'engine-old' });
    await adapter.start();
    expect(creates()).toHaveLength(0);

    // 模拟宿主数据目录被替换/清理后 server 重启：同一 id 已不存在。
    existingIds.delete('engine-old');
    serverGen.value = 2;
    await dshAdapterSeam(adapter).ensureLive();

    expect(creates()).toHaveLength(1);
    const replacement = creates()[0]!.sessionId!;
    expect(replacement).not.toBe('engine-old');
    expect(events.some((e) =>
      e.type === 'session.meta'
      && e.patch.engineSessionId === replacement
      && e.patch.resumeDowngraded === true
    )).toBe(true);
  });

  it('★ 恢复目标确实缺失：新建**不同 id**的替代会话并如实报错', async () => {
    const { creates } = stubFetch();
    const { adapter, events } = makeAdapter({ resumeSessionId: 'engine-gone' });

    const started = await adapter.start();
    expect(started.engineSessionId).not.toBe('engine-gone');
    expect(started.engineSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(creates()).toHaveLength(1);
    expect(creates()[0]!.sessionId).toBe(started.engineSessionId);
    expect(events.some((e) => e.type === 'error' && /会话恢复失败|Session resume failed/.test(e.message))).toBe(true);
  });

  it('★ 探测失败时 start 拒绝，且绝不 session/create', async () => {
    const { creates } = stubFetch({ lookupBrokenIds: new Set(['engine-old']) });
    const { adapter } = makeAdapter({ resumeSessionId: 'engine-old' });

    await expect(adapter.start()).rejects.toThrow(/会话状态探测失败|session lookup failed/);
    expect(creates()).toHaveLength(0);
  });

  it('★ selectModel 被引擎拒绝：setModel 上抛，本地模型态不翻（不留「界面新、引擎旧」）', async () => {
    stubFetch({ existingIds: new Set(['engine-old']), selectModelFails: true });
    const { adapter, events } = makeAdapter({ resumeSessionId: 'engine-old' });
    await adapter.start();

    const internals = dshAdapterSeam(adapter);
    const before = internals.modelId;
    const target = 'deepseek-official/deepseek-pro';

    // 0.2.1-alpha.4 起切换可能因压缩失败被拒；必须让用户看到失败（SessionManager /
    // 渲染层据此回滚并 Toast），而不是静默停在旧路由。
    await expect(adapter.setModel(target)).rejects.toThrow(/MODEL_SWITCH_COMPACTION_FAILED/);
    expect(internals.modelId).toBe(before);
    expect(internals.routed).toBeUndefined();
    expect(events.filter((e) => e.type === 'models.update' && e.current === target)).toEqual([]);
  });

  it('★ ensureLive 替代会话连续超时时上抛超时原因（同一替代 id 重试一次）', async () => {
    const existingIds = new Set(['engine-old']);
    stubFetch({ existingIds });
    const { adapter, serverGen } = makeAdapter({ resumeSessionId: 'engine-old' });
    await adapter.start();

    existingIds.delete('engine-old');
    serverGen.value = 2;

    const createIds: string[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        rpcId: string;
        method: string;
        payload: { args: Record<string, unknown> };
      };
      if (req.method === 'session/projections') {
        return ok(req, null);
      }
      if (req.method === 'session/create') {
        const request = req.payload.args.request as { sessionId: string };
        createIds.push(request.sessionId);
        throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      }
      return ok(req, {});
    });

    await expect(dshAdapterSeam(adapter).ensureLive()).rejects.toThrow(
      /(dsh 会话恢复失败且新建替代会话超时（请重试）：|dsh session resume failed and creating a replacement session timed out \(please retry\): )The operation was aborted due to timeout/,
    );
    expect(createIds).toHaveLength(2);
    expect(createIds[1]).toBe(createIds[0]);
  });

  it('★ ensureLive 替代会话遭遇非超时业务错误时不重试，且错误信息包含底层原因', async () => {
    const existingIds = new Set(['engine-old']);
    stubFetch({ existingIds });
    const { adapter, serverGen } = makeAdapter({ resumeSessionId: 'engine-old' });
    await adapter.start();

    existingIds.delete('engine-old');
    serverGen.value = 2;

    let createAttempts = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        rpcId: string;
        method: string;
      };
      if (req.method === 'session/projections') {
        return ok(req, null);
      }
      if (req.method === 'session/create') {
        createAttempts += 1;
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: req.rpcId,
          result: { ok: false, error: { code: 'io/disk-full', message: 'no space left' } },
        }), { status: 200 });
      }
      return ok(req, {});
    });

    await expect(dshAdapterSeam(adapter).ensureLive()).rejects.toThrow(
      /(dsh 会话恢复失败且无法新建替代会话：|dsh session resume failed and no replacement session could be created: ).*io\/disk-full: no space left/,
    );
    expect(createAttempts).toBe(1);
  });

  it('★ start 恢复目标缺失且新建替代会话失败时，抛出恢复失败详情', async () => {
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String((init as { body: string }).body)) as {
        rpcId: string;
        method: string;
      };
      if (req.method === 'session/projections') return ok(req, null);
      if (req.method === 'session/create') {
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: req.rpcId,
          result: { ok: false, error: { code: 'internal', message: 'create failed' } },
        }), { status: 200 });
      }
      if (req.method === 'session/modelCatalog') return ok(req, { groups: [] });
      if (req.method === 'agentPresets/list') return ok(req, { presets: [{ id: 'standard' }] });
      if (req.method === 'commands/list') return ok(req, []);
      if (req.method === 'pluginManager/listBundles') return ok(req, []);
      return ok(req, {});
    });
    const { adapter } = makeAdapter({ resumeSessionId: 'engine-gone' });

    await expect(adapter.start()).rejects.toThrow(
      /(dsh 会话恢复失败且无法新建替代会话：|dsh session resume failed and no replacement session could be created: ).*internal: create failed/,
    );
  });
});
