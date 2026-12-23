/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KimiCatalogModel } from '@shared/types';
import { useChatStore } from './chatStore';
import { kimiRuntimeCatalogRevision, syncKimiRuntimeCatalog } from './kimiCatalogSync';

describe('Kimi KAP catalog loader', () => {
  beforeEach(() => {
    useChatStore.setState({ kimiCatalog: [], kimiCatalogLoading: false, kimiCatalogError: undefined });
  });

  it('相同运行时目录是 no-op，不作废在途强制刷新或改写加载状态', () => {
    const before = kimiRuntimeCatalogRevision();
    useChatStore.setState({
      kimiCatalog: [{ model: 'same', displayName: 'Same' }],
      kimiCatalogLoading: true,
      kimiCatalogError: 'previous failure',
    });
    syncKimiRuntimeCatalog((fn) => useChatStore.setState(fn), [{ model: 'same', displayName: 'Same' }]);
    expect(kimiRuntimeCatalogRevision()).toBe(before);
    expect(useChatStore.getState().kimiCatalogLoading).toBe(true);
    expect(useChatStore.getState().kimiCatalogError).toBe('previous failure');
  });

  it('懒加载单飞、强制刷新与失败保留旧目录', async () => {
    const models: KimiCatalogModel[] = [{ model: 'kap-only', displayName: 'KAP Only', provider: 'kimi' }];
    let resolve!: (value: KimiCatalogModel[]) => void;
    const pending = new Promise<KimiCatalogModel[]>((r) => { resolve = r; });
    const getCatalog = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(models)
      .mockRejectedValueOnce(new Error('kap unavailable'));
    Object.defineProperty(window, 'cyberslots', { value: { kimiCatalogGet: getCatalog }, configurable: true });

    const state = useChatStore.getState();
    const first = state.loadKimiCatalog();
    const coalesced = state.loadKimiCatalog();
    expect(getCatalog).toHaveBeenCalledTimes(1);
    resolve(models);
    await Promise.all([first, coalesced]);
    expect(useChatStore.getState().kimiCatalog).toEqual(models);

    await state.loadKimiCatalog();
    expect(getCatalog).toHaveBeenCalledTimes(1);
    await state.loadKimiCatalog(true);
    expect(getCatalog).toHaveBeenCalledTimes(2);
    expect(getCatalog).toHaveBeenLastCalledWith(true);

    await state.loadKimiCatalog(true);
    expect(useChatStore.getState().kimiCatalog).toEqual(models);
    expect(useChatStore.getState().kimiCatalogError).toBe('kap unavailable');
    expect(useChatStore.getState().kimiCatalogLoading).toBe(false);
  });

  it('运行时目录到达后，旧加载结果与迟到错误都不得回写', async () => {
    const pending = Promise.withResolvers<KimiCatalogModel[]>();
    Object.defineProperty(window, 'cyberslots', { value: { kimiCatalogGet: vi.fn(() => pending.promise) }, configurable: true });
    const loading = useChatStore.getState().loadKimiCatalog(true);
    syncKimiRuntimeCatalog((fn) => useChatStore.setState(fn), [{ model: 'runtime-new', displayName: 'Runtime New' }]);
    expect(useChatStore.getState().kimiCatalogLoading).toBe(false);
    pending.reject(new Error('late failure'));
    await loading;
    expect(useChatStore.getState().kimiCatalog).toEqual([{ model: 'runtime-new', displayName: 'Runtime New' }]);
    expect(useChatStore.getState().kimiCatalogError).toBeUndefined();
  });

  it('并发 force 交错返回时旧代际不得覆盖新目录或提前清 loading', async () => {
    const older: KimiCatalogModel[] = [{ model: 'older', provider: 'kimi' }];
    const newer: KimiCatalogModel[] = [{ model: 'newer', provider: 'kimi' }];
    const first = Promise.withResolvers<KimiCatalogModel[]>();
    const second = Promise.withResolvers<KimiCatalogModel[]>();
    const getCatalog = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    Object.defineProperty(window, 'cyberslots', { value: { kimiCatalogGet: getCatalog }, configurable: true });
    const state = useChatStore.getState();

    const olderRun = state.loadKimiCatalog(true);
    const newerRun = state.loadKimiCatalog(true);
    first.resolve(older);
    await Promise.resolve();
    expect(useChatStore.getState().kimiCatalog).toEqual([]);
    expect(useChatStore.getState().kimiCatalogLoading).toBe(true);
    second.resolve(newer);
    await Promise.all([olderRun, newerRun]);

    expect(useChatStore.getState().kimiCatalog).toEqual(newer);
    expect(useChatStore.getState().kimiCatalogLoading).toBe(false);
  });
});
