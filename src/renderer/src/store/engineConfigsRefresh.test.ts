// @vitest-environment jsdom
/**
 * 配置快照 × Pi 目录的顺序回归（M5 R4）。
 *
 * 事故背景：`refreshEngineConfigsTracked` 只按请求代际防「更老请求迟到」，
 * 但「最新请求 + 探针前的旧内容」仍会无条件 `piModels: snap.pi?.models ?? []`，
 * 把已独立加载成功的目录清空。这里钉住两条真实顺序：
 *  ① 非 force 配置空目录 → 目录探针成功 → 再次配置刷新（探针前缓存快照）；
 *  ② 并行发起 config/catalog，catalog 先成功、config 后带空 Pi 段落定。
 * 空目录的生命周期由目录加载/路径变更拥有，快照只按 revision 采纳非空目录。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineConfigsSnapshot, PiConfigModelView } from '@shared/types';
import { useChatStore } from './chatStore';
import { piModelsPatchFromSnapshot, resetEngineConfigsRequestStateForTest } from './engineConfigsRefresh';
import { resetPiCatalogLoaderForTest } from './piCatalogLoader';
import { getPiCatalogRevision, resetPiCatalogRevision } from './piCatalogRevision';

const modelB: PiConfigModelView = {
  slug: 'anthropic/faux-b',
  provider: 'anthropic',
  modelID: 'faux-b',
  displayName: 'Faux B',
  efforts: ['off', 'max'],
  defaultEffort: 'max',
};

const modelOld: PiConfigModelView = {
  slug: 'anthropic/faux-old',
  provider: 'anthropic',
  modelID: 'faux-old',
  displayName: 'Faux Old',
  efforts: ['off'],
  defaultEffort: 'off',
};

function engineSnapshot(pi: EngineConfigsSnapshot['pi']): EngineConfigsSnapshot {
  return {
    kimi: { exists: true, providers: [] },
    codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
    opencode: { installed: true },
    omp: { installed: true },
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
    pi,
  } as never;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function installApi(api: { engineConfigsGet?: unknown; piCatalogGet?: unknown }): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = api;
}

beforeEach(() => {
  resetEngineConfigsRequestStateForTest();
  resetPiCatalogLoaderForTest();
  resetPiCatalogRevision();
  useChatStore.setState({ piModels: [] });
  installApi({});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetEngineConfigsRequestStateForTest();
  resetPiCatalogLoaderForTest();
  resetPiCatalogRevision();
});

describe('refreshEngineConfigsTracked × Pi 目录', () => {
  it('★ 配置空目录先落 → B 目录成功 → 探针前缓存快照（空 Pi 段）不得清空 B', async () => {
    const empty = engineSnapshot({ installed: true, version: '1.4.0' });
    installApi({
      engineConfigsGet: vi.fn().mockResolvedValue(empty),
      piCatalogGet: vi.fn().mockResolvedValue({ models: [modelB], cliIdentity: '/opt/pi-b', revision: 2 }),
    });
    await useChatStore.getState().refreshEngineConfigsTracked(false);
    expect(useChatStore.getState().piModels).toEqual([]);

    await useChatStore.getState().loadPiCatalog(true);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(2);

    // 主进程合法的探针前缓存快照再次落定：空 Pi 段没有清空权。
    await useChatStore.getState().refreshEngineConfigsTracked(false);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(2);
  });

  it('★ 旧 revision 的非空快照不得覆盖更新的目录（最新请求但内容已旧）', async () => {
    installApi({
      engineConfigsGet: vi.fn().mockResolvedValue(engineSnapshot({ installed: true, models: [modelOld], modelsRevision: 1 })),
      piCatalogGet: vi.fn().mockResolvedValue({ models: [modelB], cliIdentity: '/opt/pi-b', revision: 5 }),
    });
    await useChatStore.getState().loadPiCatalog(true);
    expect(getPiCatalogRevision()).toBe(5);

    await useChatStore.getState().refreshEngineConfigsTracked(false);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(5);
  });

  it('★ 并行 B config/catalog：catalog 先成功，config 后带空 Pi 段落定不得清空', async () => {
    const config = deferred<EngineConfigsSnapshot>();
    const catalog = deferred<{ models: PiConfigModelView[]; cliIdentity: string; revision: number }>();
    installApi({
      engineConfigsGet: vi.fn().mockReturnValue(config.promise),
      piCatalogGet: vi.fn().mockReturnValue(catalog.promise),
    });
    const refreshing = useChatStore.getState().refreshEngineConfigsTracked(true);
    const loading = useChatStore.getState().loadPiCatalog(true);

    catalog.resolve({ models: [modelB], cliIdentity: '/opt/pi-b', revision: 2 });
    await loading;
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);

    config.resolve(engineSnapshot({ installed: true, version: '1.5.0', cliPath: '/opt/pi-b' }));
    await refreshing;
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(2);
  });

  it('★ 同 revision/更新的非空快照照常生效（目录来源仍是主进程缓存）', async () => {
    installApi({
      engineConfigsGet: vi.fn().mockResolvedValue(engineSnapshot({ installed: true, models: [modelB], modelsRevision: 9 })),
    });
    await useChatStore.getState().refreshEngineConfigsTracked(false);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(9);
  });

  it('★ 快照缺失（IPC 返回 undefined）→ 空补丁，不抛也不推进 revision', () => {
    // 真实场景：主进程/旧代理在异常路径上可能回 undefined；此前直接 `snap.pi`
    // 抛 TypeError，把刷新打成未捕获 rejection。缺失 ≠ 空目录，故不写补丁。
    expect(piModelsPatchFromSnapshot(undefined)).toEqual({});
    expect(getPiCatalogRevision()).toBe(0);
  });

  it('★ 公开 tracked 刷新遇 undefined 快照 → no-op（不 apply、不清目录、不推进 revision、不 rejection）', async () => {
    // 经**公开 store action**（真实 action + 生产 apply）走一遍：engineConfigsGet
    // resolve undefined。生产 apply 会读满快照结构（`snap.codex.*`），一旦被调用
    // 这里就会 reject；同时用「已加载的 Pi 目录 + 哨兵 codexCatalog」证明 no-op
    // 不清目录、不写任何字段。
    installApi({
      engineConfigsGet: vi.fn().mockResolvedValue(undefined),
      piCatalogGet: vi.fn().mockResolvedValue({ models: [modelB], cliIdentity: '/opt/pi-b', revision: 2 }),
    });
    await useChatStore.getState().loadPiCatalog(true);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(2);
    const sentinel = [{ slug: 'sentinel/model', displayName: 'Sentinel' }];
    useChatStore.setState({ codexCatalog: sentinel } as never);

    const result = await useChatStore.getState().refreshEngineConfigsTracked(false);

    // stale 语义保持：没有被更新请求超越。
    expect(result.stale).toBe(false);
    // 快照原样为 undefined（no-op 的如实结果），不是编造的空快照。
    expect(result.snap).toBeUndefined();
    // apply 未被调用：哨兵字段与 Pi 目录/revision 全部原样。
    expect(useChatStore.getState().codexCatalog).toBe(sentinel);
    expect(useChatStore.getState().piModels.map((m) => m.slug)).toEqual(['anthropic/faux-b']);
    expect(getPiCatalogRevision()).toBe(2);
    // 不 rejection：能走到这里即已 resolve；再显式确认 Promise 状态。
    await expect(useChatStore.getState().refreshEngineConfigsTracked(false)).resolves.toMatchObject({ stale: false });
  });
});
