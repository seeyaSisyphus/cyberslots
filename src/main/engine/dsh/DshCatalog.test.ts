import { afterEach, describe, expect, it, vi } from 'vitest';

import { EngineStartError } from '../engineError';
import { DshCatalogService, type DshCatalogHostLike } from './DshCatalog';

function makeHost(): DshCatalogHostLike {
  return {
    gen: 1,
    conn: () => ({ origin: 'http://127.0.0.1:43111', cookie: 'dsh-auth=test' }),
    ensure: async () => ({ origin: 'http://127.0.0.1:43111', gen: 1 }),
    onCatalogSignal: () => () => undefined,
  };
}

function endpointOf(url: unknown): string {
  return String(url).split('/api/')[1] ?? '';
}

function rpcOk(value: unknown): Response {
  return new Response(
    JSON.stringify({ type: 'server-response', rpcId: 'r-test', result: { ok: true, value } }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('DshCatalogService（models/catalog 主通道与 HTTP 404 回退）', () => {
  it('优先调用 0.3.0 的 models/catalog 与 agentPresets/list 并归一化模型与内置 preset', async () => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      const endpoint = endpointOf(url);
      methods.push(endpoint);
      if (endpoint === 'models/catalog') {
        return rpcOk({
          default: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'low' },
          routableProviders: ['deepseek-official'],
          groups: [
            {
              id: 'deepseek-official',
              name: 'DeepSeek',
              models: [
                {
                  id: 'deepseek-chat',
                  name: 'DeepSeek Chat',
                  reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
                },
              ],
            },
          ],
          failures: [],
        });
      }
      if (endpoint === 'agentPresets/list') {
        return rpcOk({
          presets: [{ id: 'standard', isDefault: true }, { id: 'chat' }, { id: 'minimal' }],
        });
      }
      return new Response('unexpected endpoint', { status: 500 });
    });

    const service = new DshCatalogService(makeHost());
    const catalog = await service.get();

    expect(methods).toEqual(['models/catalog', 'agentPresets/list']);
    expect(catalog.error).toBeUndefined();
    expect(catalog.models).toEqual([
      {
        slug: 'deepseek-official/deepseek-chat',
        provider: 'deepseek-official',
        model: 'deepseek-chat',
        displayName: 'DeepSeek Chat',
        efforts: ['low'],
        defaultEffort: 'low',
      },
    ]);
    expect(catalog.presets.map((p) => p.id)).toEqual(['standard', 'chat', 'minimal']);
    expect(catalog.presetsSource).toBe('live');
    expect(catalog.defaultSelection).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      reasoningEffort: 'low',
    });
  });

  it('0.2.x 运行时 models/catalog 返回 HTTP 404 时，回退旧端点 session/modelCatalog', async () => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      const endpoint = endpointOf(url);
      methods.push(endpoint);
      if (endpoint === 'models/catalog') {
        return new Response('Not Found', { status: 404 });
      }
      if (endpoint === 'session/modelCatalog') {
        return rpcOk({
          routableProviders: ['deepseek-official'],
          groups: [
            {
              id: 'deepseek-official',
              name: 'DeepSeek',
              models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
            },
          ],
        });
      }
      if (endpoint === 'agentPresets/list') {
        return rpcOk({ presets: [{ id: 'standard', isDefault: true }] });
      }
      return new Response('unexpected', { status: 500 });
    });

    const service = new DshCatalogService(makeHost());
    const catalog = await service.get();

    expect(methods).toEqual(['models/catalog', 'agentPresets/list', 'session/modelCatalog']);
    expect(catalog.error).toBeUndefined();
    expect(catalog.models.map((m) => m.slug)).toEqual(['deepseek-official/deepseek-chat']);
  });

  it('models/catalog 非 404 失败（如 HTTP 500）不回退旧端点，直接返回 error 与 presets', async () => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', async (url: unknown) => {
      const endpoint = endpointOf(url);
      methods.push(endpoint);
      if (endpoint === 'models/catalog') {
        return new Response('Internal Server Error', { status: 500 });
      }
      if (endpoint === 'agentPresets/list') {
        return rpcOk({ presets: [{ id: 'standard', isDefault: true }] });
      }
      return new Response('unexpected', { status: 500 });
    });

    const service = new DshCatalogService(makeHost());
    const catalog = await service.get();

    expect(methods).toEqual(['models/catalog', 'agentPresets/list']);
    expect(catalog.models).toEqual([]);
    expect(catalog.presets.map((p) => p.id)).toEqual(['standard']);
    expect(catalog.presetsSource).toBe('live');
    expect(catalog.error).toBe('HTTP 500');
  });

  it('空模型或降级 presets 结果不写入 gen 缓存，下次 get() 会重试自愈', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async (url: unknown) => {
      const endpoint = endpointOf(url);
      if (endpoint === 'models/catalog') {
        calls += 1;
        return rpcOk({
          routableProviders: ['deepseek-official'],
          groups: [
            {
              id: 'deepseek-official',
              name: 'DeepSeek',
              models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
            },
          ],
        });
      }
      if (endpoint === 'agentPresets/list') {
        if (calls === 1) return new Response('boom', { status: 500 });
        return rpcOk({ presets: [{ id: 'standard', isDefault: true }] });
      }
      return new Response('unexpected', { status: 500 });
    });

    const service = new DshCatalogService(makeHost());
    const degraded = await service.get();
    expect(degraded.presetsDegraded).toBeTruthy();
    expect(degraded.presetsSource).toBe('fallback');
    expect(calls).toBe(1);

    const healthy = await service.get();
    expect(healthy.presetsDegraded).toBeUndefined();
    expect(healthy.presetsSource).toBe('live');
    expect(calls).toBe(2);

    // 健康完整目录命中 gen 缓存
    const cached = await service.get();
    expect(cached).toBe(healthy);
    expect(calls).toBe(2);
  });

  it('同代并发请求：慢旧 get(false) 晚于快新 get(true) 返回时不得覆盖缓存', async () => {
    let resolveSlow!: (res: Response) => void;
    let resolveFast!: (res: Response) => void;
    let modelCalls = 0;
    vi.stubGlobal('fetch', (url: unknown) => {
      const endpoint = endpointOf(url);
      if (endpoint === 'models/catalog') {
        modelCalls += 1;
        if (modelCalls === 1) return new Promise<Response>((r) => { resolveSlow = r; });
        return new Promise<Response>((r) => { resolveFast = r; });
      }
      return Promise.resolve(rpcOk({ presets: [{ id: 'standard', isDefault: true }] }));
    });

    const service = new DshCatalogService(makeHost());
    const pSlow = service.get(false);
    await Promise.resolve();
    const pFast = service.get(true);
    await Promise.resolve();

    resolveFast(rpcOk({
      groups: [{ id: 'p', name: 'P', models: [{ id: 'fresh', name: 'Fresh' }] }],
    }));
    await pFast;

    resolveSlow(rpcOk({
      groups: [{ id: 'p', name: 'P', models: [{ id: 'stale', name: 'Stale' }] }],
    }));
    await pSlow;

    const cached = await service.get(false);
    expect(cached.models.map((m) => m.model)).toEqual(['fresh']);
  });

  it('server 未连接时返回静态兜底并标记 presetsSource 为 fallback', async () => {
    const service = new DshCatalogService({
      ...makeHost(),
      conn: () => undefined,
    });
    const catalog = await service.get();
    expect(catalog.models).toEqual([]);
    expect(catalog.presets.map((p) => p.id)).toEqual(['standard', 'minimal']);
    expect(catalog.presetsSource).toBe('fallback');
    expect(catalog.error).toBe('dsh server not ready');
  });

  it('cli.not-found 时返回静态兜底并标记 presetsSource 为 fallback', async () => {
    const service = new DshCatalogService({
      ...makeHost(),
      ensure: async () => {
        throw new EngineStartError(
          { source: 'client', cause: 'environment', phase: 'spawn', code: 'cli.not-found' },
          'dsh cli missing',
        );
      },
    });
    const catalog = await service.get();
    expect(catalog.models).toEqual([]);
    expect(catalog.presets.map((p) => p.id)).toEqual(['standard', 'minimal']);
    expect(catalog.presetsSource).toBe('fallback');
    expect(catalog.error).toBe('dsh cli missing');
  });

  it('信号重拉遇到降级/fallback presets（无 error）时不广播覆盖旧视图', async () => {
    vi.useFakeTimers();
    let emitSignal: ((event: string) => void) | undefined;
    let presetFail = false;
    vi.stubGlobal('fetch', async (url: unknown) => {
      const endpoint = endpointOf(url);
      if (endpoint === 'models/catalog') {
        return rpcOk({
          groups: [{ id: 'p', name: 'P', models: [{ id: 'm1', name: 'M1' }] }],
        });
      }
      if (presetFail) return new Response('boom', { status: 500 });
      return rpcOk({ presets: [{ id: 'standard', isDefault: true }, { id: 'ptc' }] });
    });

    const service = new DshCatalogService({
      ...makeHost(),
      onCatalogSignal: (fn) => {
        emitSignal = fn;
        return () => undefined;
      },
    });
    const updates: Array<{ presetsSource?: string; presets: Array<{ id: string }> }> = [];
    service.onUpdated((c) => updates.push(c));

    presetFail = true;
    emitSignal?.('llm/adapters-updated');
    await vi.runAllTimersAsync();
    expect(updates).toEqual([]);

    presetFail = false;
    emitSignal?.('llm/adapters-updated');
    await vi.runAllTimersAsync();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.presetsSource).toBe('live');
    expect(updates[0]?.presets.map((p) => p.id)).toEqual(['standard', 'ptc']);
  });

  it('get() 持 acquireDesktopHold 租约覆盖 ensure 与 fetch，结束后释放；空闲停机后滞后信号不得唤醒宿主', async () => {
    vi.useFakeTimers();
    let emitSignal: ((event: string) => void) | undefined;
    let activeHolds = 0;
    let peakHolds = 0;
    let holdsDuringFetch = 0;
    let ensureCalls = 0;
    let hostRunning = true;
    let hostGen = 1;
    const host: DshCatalogHostLike = {
      get gen() {
        return hostGen;
      },
      get running() {
        return hostRunning;
      },
      conn: () => ({ origin: 'http://127.0.0.1:43111', cookie: 'dsh-auth=test' }),
      ensure: async () => {
        ensureCalls += 1;
        return { origin: 'http://127.0.0.1:43111', gen: hostGen };
      },
      acquireDesktopHold: () => {
        activeHolds += 1;
        peakHolds = Math.max(peakHolds, activeHolds);
        return () => {
          activeHolds -= 1;
        };
      },
      onCatalogSignal: (fn) => {
        emitSignal = fn;
        return () => undefined;
      },
    };
    vi.stubGlobal('fetch', async (url: unknown) => {
      holdsDuringFetch = activeHolds;
      const endpoint = endpointOf(url);
      if (endpoint === 'models/catalog') {
        return rpcOk({ groups: [{ id: 'p', name: 'P', models: [{ id: 'm1', name: 'M1' }] }] });
      }
      return rpcOk({ presets: [{ id: 'standard', isDefault: true }] });
    });

    const service = new DshCatalogService(host);
    await service.get();
    expect(ensureCalls).toBe(1);
    expect(peakHolds).toBe(1);
    expect(holdsDuringFetch).toBe(1);
    expect(activeHolds).toBe(0);

    // 1) 信号到达后宿主在 300ms 去抖窗口内被停机（running=false, gen 仍为 1）：不得唤醒宿主
    emitSignal?.('llm/adapters-updated');
    hostRunning = false;
    await vi.runAllTimersAsync();
    expect(ensureCalls).toBe(1);

    // 2) 宿主仍在运行但已换代（running=true, gen 1 -> 2）：滞后旧代信号亦不得重拉
    hostRunning = true;
    emitSignal?.('llm/adapters-updated');
    hostGen = 2;
    await vi.runAllTimersAsync();
    expect(ensureCalls).toBe(1);

    // 3) 并发 get() 共享同一次 inflight fetch，且在途期间保持租约、完成后归零
    let catalogCalls = 0;
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    vi.stubGlobal('fetch', async (url: unknown) => {
      const endpoint = endpointOf(url);
      if (endpoint === 'models/catalog') {
        catalogCalls += 1;
        await catalogGate;
        return rpcOk({ groups: [{ id: 'p', name: 'P', models: [{ id: 'm1', name: 'M1' }] }] });
      }
      return rpcOk({ presets: [{ id: 'standard', isDefault: true }] });
    });
    hostRunning = true;
    const pA = service.get(true);
    const pB = service.get();
    await vi.waitFor(() => expect(catalogCalls).toBe(1));
    expect(activeHolds).toBeGreaterThanOrEqual(1);
    releaseCatalog();
    const [a, b] = await Promise.all([pA, pB]);
    expect(a).toBe(b);
    expect(catalogCalls).toBe(1);
    expect(a.models.length).toBe(1);
    expect(activeHolds).toBe(0);

    // 4) ensure() 抛 cli.not-found 或普通错误时均释放租约
    let ensureErr: Error = new EngineStartError(
      { source: 'client', cause: 'environment', phase: 'spawn', code: 'cli.not-found' },
      'dsh cli missing',
    );
    const errHost: DshCatalogHostLike = {
      ...host,
      ensure: async () => {
        throw ensureErr;
      },
    };
    const errService = new DshCatalogService(errHost);
    const resNotFound = await errService.get();
    expect(resNotFound.presetsSource).toBe('fallback');
    expect(activeHolds).toBe(0);
    ensureErr = new Error('boom');
    await expect(errService.get()).rejects.toThrow('boom');
    expect(activeHolds).toBe(0);
  });
});
