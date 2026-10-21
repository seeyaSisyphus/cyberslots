// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * `useRoleCatalogs`（赛马角色目录数据源）的 omp-rpc 黑名单/默认模型口径。
 *
 * omp-rpc 与旧 ACP 的 omp 共用同一份 `ompCatalog`；ACP 引擎移除后只剩 omp-rpc
 * 一栏，黑名单为 `ompRpcHiddenModels`。本文件钉住：
 *
 *   ① `modelOptions('omp-rpc')` 必须用 omp-rpc 的黑名单；
 *   ② `defaultModel('omp-rpc')` 必须取 omp-rpc 可见集首项。
 *      ② 专门钉住一处既有不一致：旧实现把 omp / omp-rpc 的默认模型合并成一支
 *      （都取 `ompVisible[0]`），于是「omp 栏隐藏了目录首项」时，omp-rpc 会默认到
 *      一个「在 omp-rpc 里可见、却被 omp 黑名单挡住」的错值 —— 表面看不出，
 *      一提交就换成了用户并不期待的那个模型。ACP 移除后这条历史回归仍按单栏
 *      可见集首项语义守住。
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

describe('useRoleCatalogs · omp-rpc 黑名单', () => {
  it('omp-rpc 列表按 omp-rpc 那一栏过滤', async () => {
    seedStore({ ompRpcHiddenModels: ['p/x'] });
    await mountHost();

    expect(values('omp-rpc')).not.toContain('p/x');
    expect(values('omp-rpc')).toContain('p/y');
  });
});

describe('useRoleCatalogs · defaultModel 取 omp-rpc 可见集首项', () => {
  it('omp-rpc 栏隐藏首项时默认模型让位到下一可见项', async () => {
    seedStore({ ompRpcHiddenModels: ['p/x'] });
    await mountHost();

    expect(holder.current!.defaultModel('omp-rpc')).toBe('p/y');
  });
});