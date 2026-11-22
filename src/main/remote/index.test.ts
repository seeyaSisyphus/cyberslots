/**
 * initRemoteSafely — 远程子系统容错组装（桌面启动链不被远程失败拖垮）。
 *
 * 契约（本任务定稿）：
 *  - 远程只是可选能力：任何装配阶段失败都不得向启动链抛出，失败返回 undefined；
 *  - LanRelay 阶段失败必须 dispose 已构造的 RemoteService（摘除 terminal tap /
 *    cron 订阅 / 设备监控 / powerMonitor / hub 定时器）；
 *  - RemoteService 构造中途抛错时没有可 dispose 的实例（有界泄漏，如实记录）；
 *  - onError 自身抛错被吞掉，不影响返回值；
 *  - initRemoteService 保留「失败即抛」的严格语义（供需要显式感知失败的调用方）。
 *
 * 测试替身只替换 RemoteService / LanRelayService 两个类（本文件测的是编排），
 * 不触网、不读盘、不启动 Electron。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  remoteCtor: vi.fn(),
  lanCtor: vi.fn(),
  lanSync: vi.fn(),
  lanDispose: vi.fn(),
  tsCtor: vi.fn(),
  tsSync: vi.fn(),
  tsDispose: vi.fn(),
  dispose: vi.fn(),
  syncLegs: vi.fn(),
  registerProvider: vi.fn(),
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./remoteService', () => {
  class RemoteService {
    dispose = h.dispose;
    syncLegs = h.syncLegs;
    registerProvider = h.registerProvider;
    constructor(...args: unknown[]) {
      h.remoteCtor(...args);
    }
  }
  return { RemoteService };
});

vi.mock('./lanRelay', () => {
  class LanRelayService {
    sync = h.lanSync;
    dispose = h.lanDispose;
    constructor(...args: unknown[]) {
      h.lanCtor(...args);
    }
  }
  return { LanRelayService };
});

vi.mock('./tailscaleRelay', () => {
  class TailscaleRelayService {
    sync = h.tsSync;
    dispose = h.tsDispose;
    constructor(...args: unknown[]) {
      h.tsCtor(...args);
    }
  }
  return { TailscaleRelayService };
});

// index.ts 的两个 re-export 会拉进 electron 依赖；本文件只关心组装工厂。
vi.mock('./remoteIpc', () => ({ registerRemoteIpc: vi.fn() }));
vi.mock('./secretStore', () => ({ isSecretStorageAvailable: () => true }));

import { log } from '../log/logger';
import { LanRelayService } from './lanRelay';
import { TailscaleRelayService } from './tailscaleRelay';
import { initRemoteSafely, initRemoteService } from './index';

function makeDeps(): Parameters<typeof initRemoteSafely>[0] {
  return { getMainWindow: () => undefined } as unknown as Parameters<typeof initRemoteSafely>[0];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('initRemoteSafely — 成功路径', () => {
  it('返回已接线的 service：注入 LanRelay、调用 sync，且不触发 onError', () => {
    const deps = makeDeps();
    const onError = vi.fn();

    const service = initRemoteSafely(deps, onError);

    expect(service).toBeDefined();
    expect(h.remoteCtor).toHaveBeenCalledTimes(1);
    // 第二个构造参数必须是 deps.getMainWindow（状态推送依赖它）。
    expect(h.remoteCtor.mock.calls[0]?.[1]).toBe(deps.getMainWindow);
    expect(h.lanCtor).toHaveBeenCalledTimes(1);
    expect(h.tsCtor).toHaveBeenCalledTimes(1);
    expect(h.registerProvider).toHaveBeenCalledTimes(2);
    expect(h.registerProvider.mock.calls[0]?.[0]).toBeInstanceOf(LanRelayService);
    expect(h.lanSync).toHaveBeenCalledTimes(1);
    expect(h.registerProvider.mock.calls[1]?.[0]).toBeInstanceOf(TailscaleRelayService);
    expect(h.tsSync).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(h.dispose).not.toHaveBeenCalled();
  });
});

describe('initRemoteSafely — 失败路径永不抛出', () => {
  it('RemoteService 构造抛错：返回 undefined、onError 一次、无实例可 dispose', () => {
    const err = new Error('remote ctor boom');
    h.remoteCtor.mockImplementationOnce(() => {
      throw err;
    });
    const onError = vi.fn();

    expect(initRemoteSafely(makeDeps(), onError)).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);
    expect(h.dispose).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalled();
  });

  it('RemoteService 构造抛错：幂等清理可能已注册的 terminal tap', () => {
    h.remoteCtor.mockImplementationOnce(() => {
      throw new Error('remote ctor boom');
    });
    const setRemoteTap = vi.fn();
    const deps = { ...makeDeps(), terminal: { setRemoteTap } } as unknown as Parameters<typeof initRemoteSafely>[0];

    expect(initRemoteSafely(deps, vi.fn())).toBeUndefined();
    expect(setRemoteTap).toHaveBeenCalledWith(undefined);
  });

  it('LanRelay 构造抛错：先 dispose 已构造的 service，再返回 undefined', () => {
    const err = new Error('lan ctor boom');
    h.lanCtor.mockImplementationOnce(() => {
      throw err;
    });
    const onError = vi.fn();

    expect(initRemoteSafely(makeDeps(), onError)).toBeUndefined();
    expect(h.dispose).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);
  });

  it('lanRelay.sync 抛错：同样 dispose 已构造的 service 并返回 undefined', () => {
    const err = new Error('lan sync boom');
    h.lanSync.mockImplementationOnce(() => {
      throw err;
    });
    const onError = vi.fn();

    expect(initRemoteSafely(makeDeps(), onError)).toBeUndefined();
    expect(h.dispose).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);
  });

  it('TailscaleRelay 构造或 sync 抛错：dispose 已构造的 service 并返回 undefined', () => {
    const err = new Error('ts sync boom');
    h.tsSync.mockImplementationOnce(() => {
      throw err;
    });
    const onError = vi.fn();

    expect(initRemoteSafely(makeDeps(), onError)).toBeUndefined();
    expect(h.dispose).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(err);
  });

  it('dispose 自身抛错被吞掉：onError 仍被调用、函数仍返回 undefined', () => {
    h.lanSync.mockImplementationOnce(() => {
      throw new Error('lan sync boom');
    });
    h.dispose.mockImplementationOnce(() => {
      throw new Error('dispose boom');
    });
    const onError = vi.fn();

    expect(initRemoteSafely(makeDeps(), onError)).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('onError 自身抛错被吞掉：函数不向上抛，返回值不变', () => {
    h.remoteCtor.mockImplementationOnce(() => {
      throw new Error('remote ctor boom');
    });
    const onError = vi.fn(() => {
      throw new Error('onError boom');
    });

    let result: unknown = 'unset';
    expect(() => {
      result = initRemoteSafely(makeDeps(), onError);
    }).not.toThrow();
    expect(result).toBeUndefined();
    // 一次记录 init 失败，一次记录 onError 回调自身抛错。
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe('LanRelay onStateChange — 异步失败链不逃逸', () => {
  it('initRemoteSafely：syncLegs 抛错被吞掉并记录 warn', () => {
    const service = initRemoteSafely(makeDeps(), vi.fn());
    expect(service).toBeDefined();
    const onStateChange = h.lanCtor.mock.calls[0]?.[0]?.onStateChange as (() => void) | undefined;
    expect(onStateChange).toBeTypeOf('function');
    h.syncLegs.mockImplementationOnce(() => {
      throw new Error('sync boom');
    });
    expect(() => onStateChange?.()).not.toThrow();
    expect(log.warn).toHaveBeenCalled();
  });

  it('initRemoteService：同样不向调用方抛出', () => {
    const service = initRemoteService(makeDeps());
    expect(service).toBeDefined();
    const onStateChange = h.lanCtor.mock.calls[0]?.[0]?.onStateChange as (() => void) | undefined;
    h.syncLegs.mockImplementationOnce(() => {
      throw new Error('sync boom');
    });
    expect(() => onStateChange?.()).not.toThrow();
  });
});

describe('initRemoteService — 原语义保留', () => {
  it('成功返回实例并注册默认通道', () => {
    const service = initRemoteService(makeDeps());
    expect(service).toBeDefined();
    expect(h.registerProvider).toHaveBeenCalledTimes(2);
    expect(h.registerProvider.mock.calls[0]?.[0]).toBeInstanceOf(LanRelayService);
    expect(h.registerProvider.mock.calls[1]?.[0]).toBeInstanceOf(TailscaleRelayService);
    expect(h.lanSync).toHaveBeenCalledTimes(1);
    expect(h.tsSync).toHaveBeenCalledTimes(1);
  });

  it('构造失败仍向上抛（严格契约不变）', () => {
    const err = new Error('strict boom');
    h.remoteCtor.mockImplementationOnce(() => {
      throw err;
    });
    expect(() => initRemoteService(makeDeps())).toThrow(err);
  });
});
