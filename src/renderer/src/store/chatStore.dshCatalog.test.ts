// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DshCatalog } from '@shared/types';
import { useChatStore } from './chatStore';
import { resetDshCatalogLoaderForTest } from './chatStoreCatalogInit';

const COMPLETE: DshCatalog = {
  models: [{ slug: 'deepseek/chat', provider: 'deepseek', model: 'chat', displayName: 'DeepSeek Chat' }],
  presets: [{ id: 'standard' }],
};

let prevCyberslots: unknown;

beforeEach(() => {
  prevCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
  resetDshCatalogLoaderForTest();
  useChatStore.setState({
    dshCatalog: null,
    dshCatalogLoading: false,
  });
});

afterEach(() => {
  resetDshCatalogLoaderForTest();
  (window as unknown as { cyberslots?: unknown }).cyberslots = prevCyberslots;
  useChatStore.setState({
    dshCatalog: null,
    dshCatalogLoading: false,
    sessions: [],
    compatAudit: undefined,
  });
  vi.restoreAllMocks();
});

describe('loadDshCatalog & onDshCatalogUpdated', () => {
  it('维护 dshCatalogLoading、在途去重、错误兜底与缺失 presets 防护', async () => {
    let resolveFirst!: (c: DshCatalog) => void;
    const dshCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => new Promise<DshCatalog>((r) => { resolveFirst = r; }))
      .mockRejectedValueOnce(new Error('dsh down'))
      .mockResolvedValueOnce(COMPLETE);
    (window as unknown as { cyberslots: unknown }).cyberslots = { dshCatalogGet };

    const p1 = useChatStore.getState().loadDshCatalog(false);
    const p2 = useChatStore.getState().loadDshCatalog(false);
    expect(dshCatalogGet).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().dshCatalogLoading).toBe(true);

    resolveFirst(COMPLETE);
    await Promise.all([p1, p2]);
    expect(useChatStore.getState().dshCatalog).toEqual(COMPLETE);
    expect(useChatStore.getState().dshCatalogLoading).toBe(false);

    // 已有完整缓存时非 force 短路
    await useChatStore.getState().loadDshCatalog(false);
    expect(dshCatalogGet).toHaveBeenCalledTimes(1);

    // 缺失 presets 的残缺缓存不抛错且不短路重拉
    useChatStore.setState({
      dshCatalog: { models: COMPLETE.models } as unknown as DshCatalog,
    });
    await useChatStore.getState().loadDshCatalog(false);
    expect(dshCatalogGet).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().dshCatalog?.error).toContain('dsh down');
    expect(useChatStore.getState().dshCatalog?.presets.map((p) => p.id)).toEqual(['standard', 'minimal']);
    expect(useChatStore.getState().dshCatalogLoading).toBe(false);

    // 失败兜底后下次非 force 可自愈
    await useChatStore.getState().loadDshCatalog(false);
    expect(dshCatalogGet).toHaveBeenCalledTimes(3);
    expect(useChatStore.getState().dshCatalog).toEqual(COMPLETE);
  });

  it('桥缺失或同步抛错不得污染 dshCatalogInFlight 导致后续非 force 死锁', async () => {
    (window as unknown as { cyberslots: unknown }).cyberslots = {};
    await useChatStore.getState().loadDshCatalog(false);
    expect(useChatStore.getState().dshCatalogLoading).toBe(false);

    const loadingHistory: boolean[] = [];
    const transitions: Array<{ loading: boolean; hasError: boolean }> = [];
    const unsub = useChatStore.subscribe((s, prev) => {
      if (s.dshCatalogLoading !== prev.dshCatalogLoading) {
        loadingHistory.push(Boolean(s.dshCatalogLoading));
      }
      if (s.dshCatalogLoading !== prev.dshCatalogLoading || Boolean(s.dshCatalog?.error) !== Boolean(prev.dshCatalog?.error)) {
        transitions.push({ loading: Boolean(s.dshCatalogLoading), hasError: Boolean(s.dshCatalog?.error) });
      }
    });
    const dshCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockResolvedValueOnce(undefined as unknown as DshCatalog)
      .mockResolvedValueOnce(COMPLETE);
    (window as unknown as { cyberslots: unknown }).cyberslots = { dshCatalogGet };

    try {
      await useChatStore.getState().loadDshCatalog(false);
      expect(useChatStore.getState().dshCatalog?.error).toContain('sync boom');
      expect(useChatStore.getState().dshCatalogLoading).toBe(false);
      expect(loadingHistory).toEqual([true, false]);
      // 先置 loading:true 再调用 fn，同步抛错不会出现「先写 error (loading:false) 再闪回 loading:true」。
      expect(transitions).toEqual([
        { loading: true, hasError: false },
        { loading: true, hasError: true },
        { loading: false, hasError: true },
      ]);

      // 返回 undefined/null 视作错误兜底，不短路后续重试
      await useChatStore.getState().loadDshCatalog(false);
      expect(useChatStore.getState().dshCatalog?.error).toContain('empty dsh catalog');
      expect(useChatStore.getState().dshCatalogLoading).toBe(false);

      await useChatStore.getState().loadDshCatalog(false);
      expect(dshCatalogGet).toHaveBeenCalledTimes(3);
      expect(useChatStore.getState().dshCatalog).toEqual(COMPLETE);
    } finally {
      unsub();
    }
  });

  it('并发 force 抢占在途非 force 请求时旧响应不得覆盖新目录或提前清零 loading', async () => {
    let resolveOld!: (c: DshCatalog) => void;
    let resolveNew!: (c: DshCatalog) => void;
    const dshCatalogGet = vi
      .fn()
      .mockImplementationOnce(() => new Promise<DshCatalog>((r) => { resolveOld = r; }))
      .mockImplementationOnce(() => new Promise<DshCatalog>((r) => { resolveNew = r; }));
    (window as unknown as { cyberslots: unknown }).cyberslots = { dshCatalogGet };

    const pOld = useChatStore.getState().loadDshCatalog(false);
    const pNew = useChatStore.getState().loadDshCatalog(true);
    expect(useChatStore.getState().dshCatalogLoading).toBe(true);

    resolveOld({ models: [{ slug: 'deepseek/stale', provider: 'deepseek', model: 'stale' }], presets: [{ id: 'standard' }] });
    await pOld;
    expect(useChatStore.getState().dshCatalogLoading).toBe(true);
    expect(useChatStore.getState().dshCatalog).toBeNull();

    resolveNew(COMPLETE);
    await pNew;
    expect(useChatStore.getState().dshCatalog).toEqual(COMPLETE);
    expect(useChatStore.getState().dshCatalogLoading).toBe(false);
  });

  it('onDshCatalogUpdated 在途推送会收口 loading 并作废旧响应；忽略空/错/缺 presets 推送', async () => {
    let onDshUpdated: ((c: DshCatalog) => void) | undefined;
    let resolveInflight!: (c: DshCatalog) => void;
    const dshCatalogGet = vi.fn(() => new Promise<DshCatalog>((r) => { resolveInflight = r; }));

    const explicit: Record<string, unknown> = {
      dshCatalogGet,
      onDshCatalogUpdated: (cb: (c: DshCatalog) => void) => {
        onDshUpdated = cb;
        return () => undefined;
      },
      sessionList: async () => [],
      settingsGet: async () => ({ browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      worktreePendingList: async () => [],
      engineConfigsGet: async () => ({}),
      compatAuditGet: async () => ({ entries: [] }),
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(explicit, {
      get(target, prop: string | symbol) {
        if (typeof prop === 'string' && prop in target) return target[prop];
        if (typeof prop === 'string' && prop.startsWith('on')) return () => () => undefined;
        return async () => undefined;
      },
    });

    await useChatStore.getState().init();
    const p = useChatStore.getState().loadDshCatalog(true);
    expect(useChatStore.getState().dshCatalogLoading).toBe(true);

    // 残缺/错误/空推送必须被忽略，不得打断在途请求或关闭 loading
    onDshUpdated?.({ models: [], presets: [{ id: 'standard' }] });
    onDshUpdated?.({ models: COMPLETE.models, presets: [] });
    onDshUpdated?.({ models: COMPLETE.models, presets: COMPLETE.presets, error: 'bad' });
    expect(useChatStore.getState().dshCatalogLoading).toBe(true);
    expect(useChatStore.getState().dshCatalog).toBeNull();

    // 有效推送立即落盘、清零 loading，并作废滞后旧响应
    const pushed: DshCatalog = {
      models: [{ slug: 'deepseek/reasoner', provider: 'deepseek', model: 'reasoner', displayName: 'Reasoner' }],
      presets: [{ id: 'standard' }],
    };
    onDshUpdated?.(pushed);
    expect(useChatStore.getState().dshCatalog).toEqual(pushed);
    expect(useChatStore.getState().dshCatalogLoading).toBe(false);

    resolveInflight(COMPLETE);
    await p;
    expect(useChatStore.getState().dshCatalog).toEqual(pushed);
    expect(useChatStore.getState().dshCatalogLoading).toBe(false);
  });

  it('onDshCatalogUpdated 收到 fallback/降级推送时保留既有健康 live presets 并剔除 presetsDegraded', async () => {
    let onDshUpdated: ((c: DshCatalog) => void) | undefined;
    const explicit: Record<string, unknown> = {
      dshCatalogGet: vi.fn(),
      onDshCatalogUpdated: (cb: (c: DshCatalog) => void) => {
        onDshUpdated = cb;
        return () => undefined;
      },
      sessionList: async () => [],
      settingsGet: async () => ({ browserUse: { enabled: false }, computerUse: false }),
      outboxLoad: async () => ({}),
      worktreePendingList: async () => [],
      engineConfigsGet: async () => ({}),
      compatAuditGet: async () => ({ entries: [] }),
    };
    (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(explicit, {
      get(target, prop: string | symbol) {
        if (typeof prop === 'string' && prop in target) return target[prop];
        if (typeof prop === 'string' && prop.startsWith('on')) return () => () => undefined;
        return async () => undefined;
      },
    });

    await useChatStore.getState().init();
    const healthyLive: DshCatalog = {
      models: COMPLETE.models,
      presets: [{ id: 'standard', isDefault: true }, { id: 'ptc' }],
      presetsSource: 'live',
    };
    useChatStore.setState({ dshCatalog: healthyLive });

    const newModels = [{ slug: 'deepseek/v4', provider: 'deepseek', model: 'v4' }];
    onDshUpdated?.({
      models: newModels,
      presets: [{ id: 'standard' }, { id: 'minimal' }],
      presetsSource: 'fallback',
      presetsDegraded: 'HTTP 500',
    });

    expect(useChatStore.getState().dshCatalog).toEqual({
      models: newModels,
      presets: healthyLive.presets,
      presetsSource: 'live',
    });
  });
});
