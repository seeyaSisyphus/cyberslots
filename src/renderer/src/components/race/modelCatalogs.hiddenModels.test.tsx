// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * `useRoleCatalogs`（赛马角色目录数据源）的 omp-rpc 黑名单/默认模型口径。
 *
 * 两个引擎 omp 与 omp-rpc **同二进制同目录**，但设置页给的是两栏各自独立的展示
 * 黑名单（`ompHiddenModels` / `ompRpcHiddenModels`），互不套用。本文件钉住：
 *
 *   ① `modelOptions('omp-rpc')` 必须用 **omp-rpc 自己那一栏**的黑名单；
 *   ② `defaultModel('omp-rpc')` 必须取 **omp-rpc 可见集首项**。
 *      ② 专门钉住一处刚修正的既有不一致：旧实现把 omp / omp-rpc 的默认模型合并成
 *      一支（都取 `ompVisible[0]`），于是「omp 栏隐藏了目录首项」时，omp-rpc 会
 *      默认到一个「在 omp-rpc 里可见、却被 omp 黑名单挡住」的错值 —— 表面看不出，
 *      一提交就换成了用户并不期待的那个模型。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OmpCatalog } from '@shared/types';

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
    refreshEngineConfigs: vi.fn(async () => null) as never,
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

describe('useRoleCatalogs · omp-rpc 与 omp 的黑名单互不套用', () => {
  it('omp-rpc 列表按 omp-rpc 那一栏过滤；omp 那一栏不影响它', async () => {
    seedStore({ ompHiddenModels: [], ompRpcHiddenModels: ['p/x'] });
    await mountHost();

    expect(values('omp-rpc')).not.toContain('p/x');
    expect(values('omp-rpc')).toContain('p/y');
    // omp 自己那一栏没隐藏，列表照旧完整。
    expect(values('omp')).toContain('p/x');
  });

  it('★ 交叉：omp 那一栏隐藏的项，在 omp-rpc 列表里照常可见', async () => {
    seedStore({ ompHiddenModels: ['p/x'], ompRpcHiddenModels: [] });
    await mountHost();

    expect(values('omp')).not.toContain('p/x');
    expect(values('omp-rpc')).toContain('p/x');
  });

  it('omp-rpc 那一栏隐藏的项，在 omp 列表里照常可见', async () => {
    seedStore({ ompHiddenModels: [], ompRpcHiddenModels: ['p/x'] });
    await mountHost();

    expect(values('omp-rpc')).not.toContain('p/x');
    expect(values('omp')).toContain('p/x');
  });
});

describe('useRoleCatalogs · defaultModel 各取自己那一栏的可见集首项', () => {
  it('★ omp 栏隐藏目录首项时，omp-rpc 默认模型仍是 omp-rpc 可见集首项（p/x）', async () => {
    // 旧实现：omp / omp-rpc 合并成一支都取 ompVisible[0] → omp-rpc 会拿到 p/y
    // （一个「被 omp 黑名单挡住」的错值，用户并未在 omp-rpc 栏隐藏过它）。
    seedStore({ ompHiddenModels: ['p/x'], ompRpcHiddenModels: [] });
    await mountHost();

    expect(holder.current!.defaultModel('omp-rpc')).toBe('p/x');
    // 同时确认 omp 自己的默认值确实受自己那一栏影响（两支各自独立，不是都取 p/x）。
    expect(holder.current!.defaultModel('omp')).toBe('p/y');
  });

  it('omp-rpc 栏隐藏首项时，只有 omp-rpc 的默认模型让位（omp 不受影响）', async () => {
    seedStore({ ompHiddenModels: [], ompRpcHiddenModels: ['p/x'] });
    await mountHost();

    expect(holder.current!.defaultModel('omp-rpc')).toBe('p/y');
    expect(holder.current!.defaultModel('omp')).toBe('p/x');
  });
});
