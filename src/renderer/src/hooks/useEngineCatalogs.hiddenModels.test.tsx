// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * `useEngineCatalogs`（引擎模型目录数据源）的 omp 黑名单/默认模型口径。
 *
 * oh-my-pi 只剩 `omp` 一个引擎（2026-10-21 由 `omp-rpc` 正名），模型目录只有一份
 * `ompCatalog`，展示黑名单为 `ompHiddenModels`。本文件钉住：
 *
 *   ① `modelOptions('omp')` 必须用 `ompHiddenModels` 过滤；
 *   ② `defaultModel('omp')` 必须取**同一份可见集**的首项（不再与别的引擎共用
 *      `ompVisible[0]` 那支旧口径 —— 「隐藏了目录首项却默认到它」就是一个静默错值）；
 *   ③ 未知引擎返回空集，绝不回退到 opencode 目录。
 *
 * 快照来源是 `store/engineConfigsSnapshot` 单槽（不是 hook 自己的请求结果）——
 * 用例直接种入单槽，模拟「胜出请求已写入」的生产路径。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineConfigsSnapshot, OmpCatalog, PiConfigModelView } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { resetEngineConfigsSnapshotForTest, setEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import {
  resetCodexProviderCatalogsCacheForTest,
  useCodexProviderCatalogs,
  useEngineCatalogs,
  useEngineModelLabel,
  type EngineCatalogs,
} from './useEngineCatalogs';

/** 目录首项是 p/x —— 「默认模型取可见集首项」的判据全靠这个顺序。 */
const OMP_CATALOG: OmpCatalog = {
  models: [
    { slug: 'p/x', provider: 'p', providerName: 'Pprov', modelID: 'x', displayName: 'p/x' },
    { slug: 'p/y', provider: 'p', providerName: 'Pprov', modelID: 'y', displayName: 'p/y' },
  ],
};

const PI_MODELS: PiConfigModelView[] = [
  { slug: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelID: 'claude-sonnet-4', displayName: 'Claude Sonnet 4', efforts: ['off', 'max'] },
  { slug: 'deepseek/deepseek-chat', provider: 'deepseek', modelID: 'deepseek-chat', displayName: 'DeepSeek Chat', efforts: ['off'] },
];

const roots: Root[] = [];
/** 渲染期回填最新一次 hook 返回值（宿主组件本身不渲染 DOM）。 */
const holder: { current: EngineCatalogs | null } = { current: null };

/** 配置快照的最小真实形态（空目录）。`refreshEngineConfigsTracked` 的真实返回是
 *  `{ snap, stale }`，hook 只在非 stale 时 setSnap —— 测试替身必须同型；否则真实
 *  action 会拿假 `window.cyberslots`（Proxy 一律返回 undefined）去跑，快照为空
 *  时既炸 `snap.pi` 又留下未捕获 rejection。 */
const CONFIG_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  omp: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: true },
} as unknown as EngineConfigsSnapshot;

function Host(): null {
  holder.current = useEngineCatalogs(true);
  return null;
}

async function mountHost(): Promise<void> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<Host />);
  });
}

/** 目录/hook 只依赖这几项 store 状态：直接置入，避免真实 IPC 与懒加载副作用。 */
function seedStore(settings: Record<string, unknown>): void {
  setEngineConfigsSnapshot(CONFIG_SNAPSHOT);
  useChatStore.setState({
    settings: { language: 'zh', ...settings } as never,
    ompCatalog: OMP_CATALOG,
    piModels: PI_MODELS,
    opencodeCatalog: null,
    dshCatalog: null,
    // hook 激活期的四个拉取动作：桩掉，只测目录 → 列表/默认值的纯投影口径。
    // 真实 hook 调的是 **tracked** 版本（返回 `{snap, stale}`），替身按真实返回型
    // 给非 stale 快照 —— 不 stub 会让真实 action 打到 Proxy 假 API 上。
    refreshEngineConfigsTracked: vi.fn(async () => ({ snap: CONFIG_SNAPSHOT, stale: false })) as never,
    loadOpencodeCatalog: vi.fn(async () => undefined) as never,
    loadOmpCatalog: vi.fn(async () => undefined) as never,
    loadDshCatalog: vi.fn(async () => undefined) as never,
    loadPiCatalog: vi.fn(async () => undefined) as never,
    loadKimiCatalog: vi.fn(async () => undefined) as never,
    loadAntigravityCatalog: vi.fn(async () => undefined) as never,
  } as never);
}

const values = (engine: Parameters<EngineCatalogs['modelOptions']>[0]): string[] =>
  holder.current!.modelOptions(engine).map((o) => o.value);

beforeEach(() => {
  holder.current = null;
  resetEngineConfigsSnapshotForTest();
  resetCodexProviderCatalogsCacheForTest();
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    {},
    { get: () => () => Promise.resolve(undefined) },
  );
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  useChatStore.setState({ ompCatalog: null, piModels: [] } as never);
  resetEngineConfigsSnapshotForTest();
  vi.restoreAllMocks();
});

describe('useEngineCatalogs · omp 黑名单', () => {
  it('omp 列表按 omp 那一栏过滤', async () => {
    seedStore({ ompHiddenModels: ['p/x'] });
    await mountHost();

    expect(values('omp')).not.toContain('p/x');
    expect(values('omp')).toContain('p/y');
  });
});

describe('useEngineCatalogs · defaultModel 取 omp 可见集首项', () => {
  it('omp 栏隐藏首项时默认模型让位到下一可见项', async () => {
    seedStore({ ompHiddenModels: ['p/x'] });
    await mountHost();

    expect(holder.current!.defaultModel('omp')).toBe('p/y');
  });
});

describe('useEngineCatalogs · pi 黑名单与默认模型', () => {
  it('pi 列表按 piHiddenModels 过滤，隐藏首项时 defaultModel 让位到下一可见项', async () => {
    seedStore({ piHiddenModels: ['anthropic/claude-sonnet-4'] });
    await mountHost();

    expect(values('pi')).toEqual(['deepseek/deepseek-chat']);
    expect(holder.current!.defaultModel('pi')).toBe('deepseek/deepseek-chat');
  });
});

describe('useEngineCatalogs · 未知引擎不落别家目录', () => {
  it('已退役/未知引擎返回空集（绝不回退到 opencode 目录）', async () => {
    seedStore({});
    // 目录**非空**：若实现把 opencode 当 fallthrough，这里会当场返回 prov/x。
    useChatStore.setState({
      opencodeCatalog: {
        models: [{ slug: 'prov/x', providerID: 'prov', providerName: 'Prov', modelID: 'x' }],
        defaults: {},
      } as never,
    });
    await mountHost();
    expect(values('opencode')).toContain('prov/x');
    expect(values('retired-engine' as never)).toEqual([]);
    expect(holder.current!.defaultModel('retired-engine' as never)).toBe('');
  });
});

describe('useEngineCatalogs · Codex Provider 目录主进程缓存补齐', () => {
  it('主进程缓存的 Provider 目录进入模型面/管理面，且仍受 codexHiddenModels 过滤', async () => {
    seedStore({ codexHiddenModels: ['other/hidden'] });
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      {
        codexProviderCatalogsGet: async () => [
          {
            providerId: 'other',
            providerLabel: 'Other',
            models: [
              { slug: 'other/hidden', displayName: 'Hidden' },
              { slug: 'other/visible', displayName: 'Visible' },
            ],
            source: 'probe',
            ready: true,
          },
        ],
      },
      { get: (target, key) => (key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined)) },
    );
    await mountHost();
    await act(async () => {
      await Promise.resolve();
    });

    expect(values('codex')).toContain('other/visible');
    expect(values('codex')).not.toContain('other/hidden');
    expect(holder.current!.visibilityRows('codex').map((row) => row.slug)).toEqual(['other/hidden', 'other/visible']);
  });
});

describe('useEngineCatalogs · Codex 主缓存为空后新发现', () => {
  it('主缓存先返回 [] 后，store 新发现 Provider 会触发重拉并出现在模型/管理面', async () => {
    const discovered = {
      providerId: 'other',
      providerLabel: 'Other',
      models: [{ slug: 'other/visible', displayName: 'Visible' }],
      source: 'probe' as const,
      ready: true,
    };
    const getCatalogs = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([discovered]);
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      { codexProviderCatalogsGet: getCatalogs },
      { get: (target, key) => (key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined)) },
    );
    seedStore({ codexHiddenModels: [] });
    useChatStore.setState({ codexProviderCatalogs: {} });
    await mountHost();
    await act(async () => {
      await Promise.resolve();
    });
    expect(values('codex')).not.toContain('other/visible');

    await act(async () => {
      useChatStore.setState({ codexProviderCatalogs: { other: discovered } });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getCatalogs).toHaveBeenCalledTimes(2);
    expect(values('codex')).toContain('other/visible');
    expect(holder.current!.visibilityRows('codex').map((row) => row.slug)).toEqual(['other/visible']);
    await act(async () => {
      useChatStore.setState({ codexProviderCatalogs: {} });
    });
  });
});

describe('useEngineCatalogs · 主缓存过期/为空不遮蔽本地 Provider', () => {
  it('store 已有目录时主缓存返回 [] 仍保留该目录，主缓存其它 Provider 可补齐', async () => {
    const discovered = {
      providerId: 'other',
      providerLabel: 'Other',
      models: [{ slug: 'other/visible', displayName: 'Visible' }],
      source: 'probe' as const,
      ready: true,
    };
    const remoteOnly = {
      providerId: 'remote-only',
      providerLabel: 'Remote Only',
      models: [{ slug: 'remote/model', displayName: 'Remote Model' }],
      source: 'probe' as const,
      ready: true,
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      { codexProviderCatalogsGet: async () => [remoteOnly] },
      { get: (target, key) => (key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined)) },
    );
    seedStore({ codexHiddenModels: [] });
    useChatStore.setState({ codexProviderCatalogs: { other: discovered } });
    await mountHost();
    await act(async () => {
      await Promise.resolve();
    });

    expect(values('codex')).toEqual(expect.arrayContaining(['other/visible', 'remote/model']));
    useChatStore.setState({ codexProviderCatalogs: {} });
  });
});

describe('useEngineCatalogs · 快照竞态（设置页 claude 模型列表）', () => {
  it('挂载后胜出快照写入单槽 → 订阅触发重渲染，列表不退化成静态别名', async () => {
    const snap = {
      ...CONFIG_SNAPSHOT,
      claude: { installed: true, modelLabels: { sonnet: 'wb/g:deepseek-flash' } },
    } as unknown as EngineConfigsSnapshot;
    // 生产路径：胜出的是 EnginePane 的 force 请求（写入单槽），而本 hook 自己的
    // 非 force 请求返回 stale=true。旧实现 `if (!next.stale) setSnap(...)` 会把它
    // 丢掉 → 模型列表只剩内置别名（用户看到的「Claude Sonnet」）。
    // 刻意**不在挂载前**种快照：必须验证「挂载后写入单槽 → useSyncExternalStore
    // 订阅重渲染」这条真实路径（一次性 getSnapshot 的退化实现会漏过）。
    useChatStore.setState({
      settings: { language: 'zh' } as never,
      ompCatalog: null,
      opencodeCatalog: null,
      dshCatalog: null,
      refreshEngineConfigsTracked: vi.fn(async () => ({ snap, stale: true })) as never,
      loadOpencodeCatalog: vi.fn(async () => undefined) as never,
      loadOmpCatalog: vi.fn(async () => undefined) as never,
      loadDshCatalog: vi.fn(async () => undefined) as never,
      loadPiCatalog: vi.fn(async () => undefined) as never,
      loadKimiCatalog: vi.fn(async () => undefined) as never,
      loadAntigravityCatalog: vi.fn(async () => undefined) as never,
    } as never);

    await mountHost();
    // 快照未到：内置别名（旧行为）。
    expect(holder.current!.modelOptions('claude').find((o) => o.value === 'sonnet')?.label).toBe('Claude Sonnet');

    await act(async () => {
      setEngineConfigsSnapshot(snap);
    });

    const opts = holder.current!.modelOptions('claude');
    expect(opts.find((o) => o.value === 'sonnet')?.label).toBe('wb/g:deepseek-flash（Sonnet）');
    // value 仍是别名槽位（CLI `--model` 的下发真值），不是实际模型 id。
    expect(opts.map((o) => o.value)).toContain('sonnet');
  });

  it('useEngineCatalogs 按 engines 过滤懒加载 pi；useCodexProviderCatalogs 多组件并发挂载只发 1 次 IPC', async () => {
    const loadPi = vi.fn(async () => undefined);
    const getCatalogs = vi.fn(async () => []);
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
      { codexProviderCatalogsGet: getCatalogs },
      { get: (target, key) => (key in target ? (target as Record<PropertyKey, unknown>)[key] : () => Promise.resolve(undefined)) },
    );
    seedStore({});
    useChatStore.setState({ loadPiCatalog: loadPi as never, codexProviderCatalogs: {} });

    const el = document.createElement('div');
    document.body.appendChild(el);
    const localRoot = createRoot(el);
    function MultiConsumer(): null {
      useEngineCatalogs(true, ['dsh']);
      useCodexProviderCatalogs();
      useCodexProviderCatalogs();
      useCodexProviderCatalogs();
      return null;
    }
    await act(async () => {
      localRoot.render(<MultiConsumer />);
      await Promise.resolve();
    });
    expect(loadPi).not.toHaveBeenCalled();
    expect(getCatalogs).toHaveBeenCalledTimes(1);

    function PiConsumer(): null {
      useEngineCatalogs(true, ['pi']);
      return null;
    }
    await act(async () => {
      localRoot.render(<PiConsumer />);
      await Promise.resolve();
    });
    expect(loadPi).toHaveBeenCalledTimes(1);
    expect(getCatalogs).toHaveBeenCalledTimes(1);
    await act(async () => {
      localRoot.unmount();
    });
    el.remove();
  });

  it('useEngineModelLabel：多斜杠 ID 回落 projectedLabel、本地真实 displayName 覆盖陈旧预投影、Claude 冷启动保留真实别名但拦中文内置名', async () => {
    seedStore({ language: 'en' });
    useChatStore.setState({
      opencodeCatalog: null,
      dshCatalog: {
        models: [
          { slug: 'deepseek/deepseek-v4.1-flash', provider: 'deepseek', model: 'deepseek-v4.1-flash', displayName: 'deepseek-v4.1-flash' },
          { slug: 'common-agent', provider: 'deepseek', model: 'deepseek-v4.1-flash', displayName: undefined },
        ],
        presets: [],
      },
      claudeModelLabels: null,
      codexProviderCatalogs: {},
    });
    setEngineConfigsSnapshot({
      ...CONFIG_SNAPSHOT,
      kimi: {
        exists: true,
        providers: [{ id: 'moonshot', type: 'openai', baseUrl: '', hasKey: false, models: [{ alias: 'kimi-user-alias', model: 'upstream-id', efforts: ['high'] }] }],
      },
    } as unknown as EngineConfigsSnapshot);
    let labelFn: ReturnType<typeof useEngineModelLabel> | null = null;
    const el = document.createElement('div');
    document.body.appendChild(el);
    const localRoot = createRoot(el);
    function Probe(): null {
      labelFn = useEngineModelLabel();
      return null;
    }
    await act(async () => {
      localRoot.render(<Probe />);
    });
    expect(labelFn!('opencode', 'openrouter/anthropic/claude-3.5-sonnet', 'Claude 3.5 Sonnet')).toBe('Claude 3.5 Sonnet');
    expect(labelFn!('dsh', 'deepseek/deepseek-v4.1-flash', 'Stale Old Label')).toBe('deepseek-v4.1-flash');
    expect(labelFn!('dsh', 'common-agent', 'Stale Old Label')).toBe('common-agent');
    expect(labelFn!('kimi', 'kimi-user-alias', 'upstream-id')).toBe('kimi-user-alias');
    expect(labelFn!('claude', 'sonnet', 'deepseek-v4-pro')).toBe('deepseek-v4-pro');
    expect(labelFn!('claude', 'default', 'Default（跟随登录）')).toBe('Default (follows login)');
    await act(async () => {
      localRoot.unmount();
    });
    el.remove();
  });
});
