import { afterEach, describe, expect, it, vi } from 'vitest';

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
    expect(catalog.error).toBe('HTTP 500');
  });
});
