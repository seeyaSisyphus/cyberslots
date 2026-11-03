// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * `useRoleCatalogs`（赛马角色目录数据源）的 omp 黑名单/默认模型口径。
 *
 * oh-my-pi 只剩 `omp` 一个引擎（2026-10-21 由 `omp-rpc` 正名），模型目录只有一份
 * `ompCatalog`，展示黑名单为 `ompHiddenModels`。本文件钉住：
 *
 *   ① `modelOptions('omp')` 必须用 `ompHiddenModels` 过滤；
 *   ② `defaultModel('omp')` 必须取**同一份可见集**的首项（不再与别的引擎共用
 *      `ompVisible[0]` 那支旧口径 —— 「隐藏了目录首项却默认到它」就是一个静默错值）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineConfigsSnapshot, OmpCatalog } from '@shared/types';

import { useChatStore } from '../../store/chatStore';
import { useRoleCatalogs, type RoleCatalogs } from './modelCatalogs';

/** 目录首项是 p/x —— 「默认模型取可见集首项」的判据全靠这个顺序。 */
const OMP_CATALOG: OmpCatalog = {
  models: [
    { slug: 'p/x', provider: 'p', providerName: 'Pprov', modelID: 'x', displayName: 'p/x' },
    { slug: 'p/y', provider: 'p', providerName: 'Pprov', modelID: 'y', displayName: 'p/y' },
  ],
};

const roots: Root[] = [];
/** 渲染期回填最新一次 hook 返回值（宿主组件本身不渲染 DOM）。 */
const holder: { current: RoleCatalogs | null } = { current: null };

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
  holder.current = useRoleCatalogs(true);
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
  useChatStore.setState({
    settings: { language: 'zh', ...settings } as never,
    ompCatalog: OMP_CATALOG,
    opencodeCatalog: null,
    dshCatalog: null,
    // hook 激活期的四个拉取动作：桩掉，只测目录 → 列表/默认值的纯投影口径。
    // 真实 hook 调的是 **tracked** 版本（返回 `{snap, stale}`），替身按真实返回型
    // 给非 stale 快照 —— 不 stub 会让真实 action 打到 Proxy 假 API 上。
    refreshEngineConfigsTracked: vi.fn(async () => ({ snap: CONFIG_SNAPSHOT, stale: false })) as never,
    loadOpencodeCatalog: vi.fn(async () => undefined) as never,
    loadOmpCatalog: vi.fn(async () => undefined) as never,
    loadDshCatalog: vi.fn(async () => undefined) as never,
  } as never);
}

const values = (engine: Parameters<RoleCatalogs['modelOptions']>[0]): string[] =>
  holder.current!.modelOptions(engine).map((o) => o.value);

beforeEach(() => {
  holder.current = null;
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
  useChatStore.setState({ ompCatalog: null } as never);
  vi.restoreAllMocks();
});

describe('useRoleCatalogs · omp 黑名单', () => {
  it('omp 列表按 omp 那一栏过滤', async () => {
    seedStore({ ompHiddenModels: ['p/x'] });
    await mountHost();

    expect(values('omp')).not.toContain('p/x');
    expect(values('omp')).toContain('p/y');
  });
});

describe('useRoleCatalogs · defaultModel 取 omp 可见集首项', () => {
  it('omp 栏隐藏首项时默认模型让位到下一可见项', async () => {
    seedStore({ ompHiddenModels: ['p/x'] });
    await mountHost();

    expect(holder.current!.defaultModel('omp')).toBe('p/y');
  });
});
describe('useRoleCatalogs · 未知引擎不落别家目录', () => {
  it('已退役/未知引擎返回空集（绝不回退到 opencode 目录）', async () => {
    seedStore({});
    await mountHost();
    expect(values('antigravity' as never)).toEqual([]);
  });
});
