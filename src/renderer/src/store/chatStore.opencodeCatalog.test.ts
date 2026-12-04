// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

/**
 * `loadOpencodeCatalog` 就绪判据回归（契约 173）。
 *
 * 背景（2026-10-07 用户报障「opencode 自加模型选不了思考深度」）：opencode v2 的
 * provider 注册分两阶段 —— 内置 models.dev 在 `pre`、**用户配置的 provider 在 `post`**。
 * 故 `/api/model` 会先给**只有内置 provider 的残缺集**（实测 83 条），1.6~2.1s 后才给
 * 完整集（442 条，含用户自加的 `wb`/`qoder`）。
 *
 * 旧实现 `if (!force && (get().opencodeCatalog || …)) return;` 把**首个非空**结果当就绪
 * 缓存 → 渲染层永久持有残缺副本 → `effort.ts` 按目录条目取 `efforts` 查不到 →
 * **思考深度控件整块消失且永不恢复**。
 *
 * 本册钉两件事：
 *   1) `settled:false`（未就绪）的非空目录**不得**短路后续拉取；
 *   2) `settled:true` / 未知（`undefined`，旧数据兼容）的非空目录**照旧**短路（防请求风暴）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OpencodeCatalog, OpencodeIntegrationsSnapshot } from '@shared/types';

import { useChatStore } from './chatStore';

/** 残缺目录：只有内置 provider（用户自加模型缺席）。 */
const PARTIAL: OpencodeCatalog = {
  models: [
    { slug: 'opencode/fledge-alpha-free', providerID: 'opencode', providerName: 'opencode', modelID: 'fledge-alpha-free' },
  ],
  defaults: {},
  settled: false,
};

/** 完整目录：含用户自加 provider。 */
const COMPLETE: OpencodeCatalog = {
  models: [
    { slug: 'opencode/fledge-alpha-free', providerID: 'opencode', providerName: 'opencode', modelID: 'fledge-alpha-free' },
    { slug: 'wb/global:deepseek-flash', providerID: 'wb', providerName: 'wb', modelID: 'global:deepseek-flash', efforts: ['low', 'high', 'max'] },
  ],
  defaults: {},
  settled: true,
};

let getCalls: Array<boolean | undefined>;

function stubIpc(result: OpencodeCatalog | (() => OpencodeCatalog)): void {
  getCalls = [];
  (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
    opencodeCatalogGet: (force?: boolean) => {
      getCalls.push(force);
      return Promise.resolve(typeof result === 'function' ? result() : result);
    },
  };
}

beforeEach(() => {
  useChatStore.setState({ opencodeCatalog: null, opencodeIntegrations: null });
});

afterEach(() => {
  useChatStore.setState({ opencodeCatalog: null, opencodeIntegrations: null });
  vi.restoreAllMocks();
});

describe('loadOpencodeCatalog 就绪判据（契约 173）', () => {
  it('★ settled:false 的非空目录**不**短路：下次调用仍真拉（残缺副本不钉死）', async () => {
    stubIpc(PARTIAL);
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(1);
    expect(useChatStore.getState().opencodeCatalog?.settled).toBe(false);

    // 关键：残缺目录不得被当成已就绪缓存 —— 必须再拉一次（否则永远停在残缺态）。
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(2);
  });

  it('★ settled:false → 后续拉到完整目录后覆盖（思考深度档位恢复可见）', async () => {
    let current: OpencodeCatalog = PARTIAL;
    stubIpc(() => current);
    await useChatStore.getState().loadOpencodeCatalog();
    expect(useChatStore.getState().opencodeCatalog?.models).toHaveLength(1);

    current = COMPLETE; // 引擎侧 provider 注册完成
    await useChatStore.getState().loadOpencodeCatalog();

    const cat = useChatStore.getState().opencodeCatalog;
    expect(cat?.settled).toBe(true);
    expect(cat?.models.find((m) => m.slug === 'wb/global:deepseek-flash')?.efforts).toEqual(['low', 'high', 'max']);
  });

  it('★ settled:true 的非空目录短路（不产生请求风暴）', async () => {
    stubIpc(COMPLETE);
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(1);

    await useChatStore.getState().loadOpencodeCatalog();
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(1); // 已就绪 → 不再拉
  });

  it('★ settled 缺失（undefined，旧数据/旧主进程）按「可用」处理 → 短路（兼容不回归）', async () => {
    stubIpc({ models: COMPLETE.models, defaults: {} }); // 无 settled 字段
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(1);

    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(1);
  });

  it('★ 空目录 / 失败结果照旧不短路（既有纪律不回退）', async () => {
    stubIpc({ models: [], defaults: {}, error: 'boom' });
    await useChatStore.getState().loadOpencodeCatalog();
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(2);
  });

  it('★ force 恒穿透（设置页 ↻ 强制重拉不受就绪判据阻挡）', async () => {
    stubIpc(COMPLETE);
    await useChatStore.getState().loadOpencodeCatalog();
    expect(getCalls).toHaveLength(1);

    await useChatStore.getState().loadOpencodeCatalog(true);
    expect(getCalls).toHaveLength(2);
    expect(getCalls[1]).toBe(true);
  });

  it('onOpencodeCatalogUpdated 推送可覆写既有 settled:true 目录，onOpencodeIntegrationsUpdated 同步集成快照', async () => {
    let onCatalogCb: ((c: OpencodeCatalog) => void) | undefined;
    let onIntegrationsCb: ((s: OpencodeIntegrationsSnapshot) => void) | undefined;
    const unsubSpy = vi.fn();
    const integrationsCalls: Array<boolean | undefined> = [];

    const explicit: Record<string, unknown> = {
      opencodeCatalogGet: async () => COMPLETE,
      opencodeIntegrationsGet: async (refresh?: boolean) => {
        integrationsCalls.push(refresh);
        return { integrations: [] };
      },
      onOpencodeCatalogUpdated: (cb: (c: OpencodeCatalog) => void) => {
        onCatalogCb = cb;
        return unsubSpy;
      },
      onOpencodeIntegrationsUpdated: (cb: (s: OpencodeIntegrationsSnapshot) => void) => {
        onIntegrationsCb = cb;
        return unsubSpy;
      },
      sessionList: async () => [],
      settingsGet: async () => ({ browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      worktreePendingList: async () => [],
      engineConfigsGet: async () => ({}),
      ompCatalogGet: async () => ({ models: [], defaults: {} }),
      dshCatalogGet: async () => ({ models: [], defaults: {} }),
      openersDetect: async () => [],
    };
    const proxy = new Proxy(explicit, {
      get(target, prop: string | symbol) {
        if (typeof prop === 'string' && prop in target) return target[prop];
        if (typeof prop === 'string' && prop.startsWith('on')) return () => () => undefined;
        return async () => undefined;
      },
    });
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = proxy;

    await useChatStore.getState().init();
    await useChatStore.getState().loadOpencodeCatalog();
    expect(useChatStore.getState().opencodeCatalog).toEqual(COMPLETE);
    expect(integrationsCalls).toEqual([false]);

    const updated: OpencodeCatalog = {
      models: [
        ...COMPLETE.models,
        { slug: 'openai/gpt-5.4', providerID: 'openai', providerName: 'ChatGPT', modelID: 'gpt-5.4' },
      ],
      defaults: { openai: 'gpt-5.4' },
      settled: true,
    };
    onCatalogCb?.(updated);
    expect(useChatStore.getState().opencodeCatalog).toEqual(updated);

    const snap: OpencodeIntegrationsSnapshot = {
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'c1', label: 'u@example.com', method: 'oauth' }],
        },
      ],
    };
    onIntegrationsCb?.(snap);
    expect(useChatStore.getState().opencodeIntegrations).toEqual(snap);

    await useChatStore.getState().loadOpencodeCatalog(true);
    expect(integrationsCalls).toEqual([false, true]);

    // 再次 init() 会先调用上一批退订函数
    await useChatStore.getState().init();
    expect(unsubSpy).toHaveBeenCalledTimes(2);
  });

  it('★ loadOpencodeIntegrations 刷新失败时保留既有已连接快照并写出 error，乱序旧失败不得覆写新快照', async () => {
    const initialSnap: OpencodeIntegrationsSnapshot = {
      integrations: [
        {
          id: 'openai',
          name: 'ChatGPT',
          supportsOAuth: true,
          connections: [{ type: 'credential', id: 'c1', label: 'u@example.com', method: 'oauth' }],
        },
      ],
    };
    let rejectStale!: (e: Error) => void;
    let call = 0;
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      opencodeIntegrationsGet: async () => {
        call += 1;
        if (call === 1) return initialSnap;
        if (call === 2) throw new Error('refresh timeout');
        return new Promise<OpencodeIntegrationsSnapshot>((_res, rej) => {
          rejectStale = rej;
        });
      },
    };

    await useChatStore.getState().loadOpencodeIntegrations(false);
    expect(useChatStore.getState().opencodeIntegrations).toEqual(initialSnap);

    // 1) 刷新失败：必须保留原 integrations 列表并同时写入 error
    await useChatStore.getState().loadOpencodeIntegrations(true);
    expect(useChatStore.getState().opencodeIntegrations).toEqual({
      integrations: initialSnap.integrations,
      error: 'refresh timeout',
    });

    // 2) 乱序竞态：先发出的失败晚于后发的成功（或 SSE），不得覆盖后者
    const pStale = useChatStore.getState().loadOpencodeIntegrations(true);
    call = 0;
    const pFresh = useChatStore.getState().loadOpencodeIntegrations(false);
    await pFresh;
    expect(useChatStore.getState().opencodeIntegrations).toEqual(initialSnap);

    rejectStale(new Error('late stale failure'));
    await pStale;
    expect(useChatStore.getState().opencodeIntegrations).toEqual(initialSnap);
  });
});
