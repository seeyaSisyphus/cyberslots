/**
 * captureDebugger 契约（§5.6 / I12 / I13）：
 *   1. 阶段顺序固定：attach → net(enable) → frame(getFrameTree) → layer(binding/注入)；
 *      captureReady 只在 net 阶段结束置真，frameReady 只在 frame tree 落盘后置真；
 *   2. Network / Target 域失败**静默降级**（旧版无这些域时批注主链路仍要能用）；
 *   3. frame 失败/超时保留 dbg 与已完成的阶段，下次只续跑 frame（不重复 attach/enable）；
 *   4. 目标暴露 = frameReady && mainFrameId（只有 id 的陈旧残留不算）。
 *
 * 变异点（改坏这里会红）：
 *   - 把 captureReady 提前到 attach 后、或把 frameReady 在 getFrameTree 之前置真 → 第 1 组红；
 *   - 删掉 Network.enable / Target.setAutoAttach 的 try → 第 2 组红；
 *   - 用 captureReady 当唯一早退位（frame 失败后直接 return）→ 第 3 组 attempts 仍为 1；
 *   - 去掉 frame 阶段的 withDeadline → 第 4 组 race 得到 'pending'（不靠测试超时变红）；
 *   - isTargetExposed 只判 mainFrameId → 第 5 组第一条红；
 *   - 吞掉 layer 阶段的错误 → 第 6 组 rejects 断言红。
 */
import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { setMainLang } from '../i18n';
import type { WebNetworkEntry } from '@shared/webBrowser';

import {
  CAPTURE_INIT_STAGE_BUDGET_MS,
  CAPTURE_INIT_TOTAL_MS,
  CAPTURE_STAGE_TIMEOUT_MS,
  agentNetworkEntries,
  captureFlagsOf,
  clearedCaptureState,
  createCaptureInitDriver,
  ensureCaptureInit,
  initCaptureForTab,
  invalidateCaptureInit,
  isCaptureReady,
  isCurrentCaptureWarmup,
  isTargetExposed,
  runCaptureInit,
  type CaptureDebugger,
  type CaptureFlags,
  type CaptureInitHost,
  type CaptureInitState,
  type CaptureStageHooks,
} from './captureDebugger';

/** 假 debugger：记录命令序列，可注入 frame tree / 各域失败。 */
class FakeDebugger implements CaptureDebugger {
  attached = false;
  readonly calls: string[] = [];
  readonly params: Array<Record<string, unknown> | undefined> = [];
  failPageEnable = false;
  failNetwork = false;
  failAutoAttach = false;
  failLayer = false;
  /** layer 重试时 CDP 对重复 binding/脚本的真实报错（应视为幂等成功）。 */
  duplicateLayer = false;
  private frameTree: (() => Promise<unknown>) | null = null;

  isAttached(): boolean {
    return this.attached;
  }

  attach(): void {
    if (this.attached) throw new Error('Already attached');
    this.attached = true;
    this.calls.push('attach');
  }

  detach(): void {
    this.attached = false;
    this.calls.push('detach');
  }

  async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.calls.push(method);
    this.params.push(params);
    switch (method) {
      case 'Page.enable':
        if (this.failPageEnable) throw new Error('Page domain unavailable');
        return undefined;
      case 'Runtime.enable':
      case 'DOM.enable':
        return undefined;
      case 'Network.enable':
        if (this.failNetwork) throw new Error('Network domain unavailable');
        return undefined;
      case 'Target.setAutoAttach':
        if (this.failAutoAttach) throw new Error('Target domain unavailable');
        return undefined;
      case 'Page.getFrameTree':
        return this.frameTree ? this.frameTree() : { frameTree: { frame: { id: 'F1' } } };
      case 'Runtime.addBinding':
        if (this.failLayer && params?.name === '__cyberAnnotateSend') throw new Error('binding failed');
        if (this.duplicateLayer && params?.name === '__cyberAnnotateSend')
          throw new Error('Runtime.addBinding: binding name already exists');
        return undefined;
      case 'Page.addScriptToEvaluateOnNewDocument':
        if (this.duplicateLayer)
          throw new Error('Page.addScriptToEvaluateOnNewDocument: script has already been added');
        return undefined;
      default:
        return undefined;
    }
  }

  setFrameTree(fn: (() => Promise<unknown>) | null): void {
    this.frameTree = fn;
  }
}

function emptyFlags(): CaptureFlags {
  return { dbgAttached: false, captureReady: false, frameReady: false, layerReady: false, mainFrameId: null };
}

function makeHooks(over: Partial<CaptureStageHooks> = {}): {
  hooks: CaptureStageHooks;
  frames: string[];
  errors: Array<{ stage: string; err: unknown }>;
  counts: { bound: number };
} {
  const frames: string[] = [];
  const errors: Array<{ stage: string; err: unknown }> = [];
  const counts = { bound: 0 };
  const hooks: CaptureStageHooks = {
    bindEvents: () => {
      counts.bound++;
    },
    onFrameReady: (id) => frames.push(id),
    onStageError: (stage, err) => errors.push({ stage, err }),
    stageTimeoutMs: CAPTURE_STAGE_TIMEOUT_MS,
    ...over,
  };
  return { hooks, frames, errors, counts };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runCaptureInit · 全序列', () => {
  it('attach → enable → frame → layer 顺序固定，四标志只在对应阶段置真', async () => {
    const dbg = new FakeDebugger();
    const flags = emptyFlags();
    const { hooks, frames, counts } = makeHooks();

    await runCaptureInit(dbg, flags, hooks);

    expect(dbg.calls).toEqual([
      'attach',
      'Page.enable',
      'Runtime.enable',
      'DOM.enable',
      'Network.enable',
      'Log.enable',
      'Target.setAutoAttach',
      'Page.getFrameTree',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
      'Runtime.addBinding',
      'Page.addScriptToEvaluateOnNewDocument',
    ]);
    expect(flags).toEqual({
      dbgAttached: true,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
    });
    expect(isCaptureReady(flags)).toBe(true);
    expect(isTargetExposed(flags)).toBe(true);
    expect(frames).toEqual(['F1']);
    expect(counts.bound).toBe(1);
  });

  it('已就绪（四真）时不发任何命令、不重复绑监听', async () => {
    const dbg = new FakeDebugger();
    const flags: CaptureFlags = {
      dbgAttached: true,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
    };
    const { hooks, counts } = makeHooks();

    await runCaptureInit(dbg, flags, hooks);

    expect(dbg.calls).toEqual([]);
    expect(counts.bound).toBe(0);
  });
});

describe('runCaptureInit · 域能力降级', () => {
  it('Network.enable / Target.setAutoAttach 失败静默降级，采集仍就绪', async () => {
    const dbg = new FakeDebugger();
    dbg.failNetwork = true;
    dbg.failAutoAttach = true;
    const flags = emptyFlags();
    const { hooks } = makeHooks();

    await expect(runCaptureInit(dbg, flags, hooks)).resolves.toBeUndefined();

    expect(dbg.calls).toContain('Network.enable');
    expect(dbg.calls).toContain('Target.setAutoAttach');
    expect(flags.captureReady).toBe(true);
    expect(flags.frameReady).toBe(true);
    expect(flags.layerReady).toBe(true);
  });

  it('Page.enable 失败必须抛错：captureReady 保持假、dbg 保留（下次重试）', async () => {
    const dbg = new FakeDebugger();
    dbg.failPageEnable = true;
    const flags = emptyFlags();
    const { hooks, errors } = makeHooks();

    await expect(runCaptureInit(dbg, flags, hooks)).rejects.toThrow('Page domain unavailable');

    expect(flags.captureReady).toBe(false);
    expect(flags.dbgAttached).toBe(true);
    expect(dbg.attached).toBe(true);
    expect(errors.map((e) => e.stage)).toEqual(['net']);
  });
});

describe('runCaptureInit · frame 阶段失败可续跑', () => {
  it('首次 getFrameTree 失败：保留 dbg/已完成阶段；第二次只续跑 frame 并成功', async () => {
    const dbg = new FakeDebugger();
    let attempts = 0;
    dbg.setFrameTree(async () => {
      attempts++;
      if (attempts === 1) throw new Error('frame tree boom');
      return { frameTree: { frame: { id: 'F2' } } };
    });
    const flags = emptyFlags();
    const { hooks, frames, errors, counts } = makeHooks();

    await expect(runCaptureInit(dbg, flags, hooks)).rejects.toThrow('frame tree boom');
    expect(flags.captureReady).toBe(true); // net 阶段已完成
    expect(flags.frameReady).toBe(false);
    expect(flags.mainFrameId).toBeNull();
    expect(isTargetExposed(flags)).toBe(false);
    expect(dbg.attached).toBe(true);
    expect(counts.bound).toBe(1);
    expect(errors.map((e) => e.stage)).toEqual(['frame']);

    await runCaptureInit(dbg, flags, hooks);

    expect(flags.frameReady).toBe(true);
    expect(flags.mainFrameId).toBe('F2');
    expect(isCaptureReady(flags)).toBe(true);
    expect(attempts).toBe(2);
    expect(dbg.calls.filter((c) => c === 'attach')).toHaveLength(1);
    expect(dbg.calls.filter((c) => c === 'Page.enable')).toHaveLength(1);
    expect(frames).toEqual(['F2']);
  });

  it('半初始化残留（已 attached 但 flags 说没挂）：先 detach 再 attach，不重复绑监听', async () => {
    const dbg = new FakeDebugger();
    dbg.attached = true;
    const flags = emptyFlags();
    const { hooks, counts } = makeHooks();

    await runCaptureInit(dbg, flags, hooks);

    expect(dbg.calls.slice(0, 2)).toEqual(['detach', 'attach']);
    expect(counts.bound).toBe(1);
    expect(flags.dbgAttached).toBe(true);
  });
});

describe('runCaptureInit · frame 阶段超时（假时钟）', () => {
  it('getFrameTree 永不 resolve → 到阶段上限即失败；dbg 仍 attached，下次续跑成功', async () => {
    vi.useFakeTimers();
    const dbg = new FakeDebugger();
    dbg.setFrameTree(() => new Promise(() => { /* 永不 settle */ }));
    const flags = emptyFlags();
    const { hooks, errors } = makeHooks({ stageTimeoutMs: 50 });

    const pending = runCaptureInit(dbg, flags, hooks);
    const settled = pending.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    );
    await vi.advanceTimersByTimeAsync(50);
    // 不用「测试超时」当红信号：没有 withDeadline 时这里会得到 'pending'。
    const verdict = await Promise.race([settled, Promise.resolve('pending' as const)]);
    expect(verdict).toBe('rejected');

    expect(flags.frameReady).toBe(false);
    expect(flags.captureReady).toBe(true);
    expect(dbg.attached).toBe(true);
    expect(errors.map((e) => e.stage)).toEqual(['frame']);
    expect(vi.getTimerCount()).toBe(0);

    dbg.setFrameTree(async () => ({ frameTree: { frame: { id: 'F3' } } }));
    await runCaptureInit(dbg, flags, hooks);
    expect(flags.frameReady).toBe(true);
    expect(flags.mainFrameId).toBe('F3');
  });
});

describe('runCaptureInit · layer 阶段', () => {
  it('批注 binding 失败必须抛错：layerReady 假，已完成阶段保留', async () => {
    const dbg = new FakeDebugger();
    dbg.failLayer = true;
    const flags = emptyFlags();
    const { hooks, errors } = makeHooks();

    await expect(runCaptureInit(dbg, flags, hooks)).rejects.toThrow('binding failed');

    expect(flags.captureReady).toBe(true);
    expect(flags.frameReady).toBe(true);
    expect(flags.layerReady).toBe(false);
    expect(dbg.attached).toBe(true);
    expect(errors.map((e) => e.stage)).toEqual(['layer']);
  });

  it('重复 binding / 重复注入脚本（already exists/duplicate）视为幂等成功：layerReady 置真', async () => {
    // 变异点：把「已存在」当失败（旧实现一律抛）→ layerReady 永久假、isCaptureReady
    // 四真不成立、每次 ensureDebugger 都抛「debugger 未就绪」（builtin 批注链路降级）。
    const dbg = new FakeDebugger();
    dbg.duplicateLayer = true;
    const flags = emptyFlags();
    const { hooks, errors } = makeHooks();

    await expect(runCaptureInit(dbg, flags, hooks)).resolves.toBeUndefined();

    expect(flags.layerReady).toBe(true);
    expect(isCaptureReady(flags)).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe('capture 状态收口叶子', () => {
  it('capture.detach-clears：detach 后四标志与 mainFrameId 同清（只清 captureReady 即红）', () => {
    // 变异点：clearedCaptureState 少清 frameReady/layerReady/mainFrameId →
    // isTargetExposed 仍为真、目标继续暴露。
    const flags: CaptureFlags = {
      dbgAttached: true,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
    };
    Object.assign(flags, clearedCaptureState());

    expect(isCaptureReady(flags)).toBe(false);
    expect(isTargetExposed(flags)).toBe(false);
    expect(flags.frameReady).toBe(false);
    expect(flags.layerReady).toBe(false);
    expect(flags.mainFrameId).toBeNull();
  });

  it('capture.warmup-retry：旧 warm 迟到不得清新缓存（身份比对）', () => {
    // 变异点：isCurrentCaptureWarmup 恒 true（旧实现直接清）→ 旧 warm 迟到清掉新缓存，
    // 同 tab 再起第二条预热（并发预热）。
    const oldRaced = { id: 'old' };
    const newRaced = { id: 'new' };
    expect(isCurrentCaptureWarmup(newRaced, oldRaced)).toBe(false);
    expect(isCurrentCaptureWarmup(oldRaced, oldRaced)).toBe(true);
    expect(isCurrentCaptureWarmup(null, oldRaced)).toBe(false);
  });
});

describe('isTargetExposed / isCaptureReady', () => {
  it('目标暴露必须同时 frameReady 与 mainFrameId', () => {
    const base: CaptureFlags = {
      dbgAttached: true,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
    };
    expect(isTargetExposed(base)).toBe(true);
    expect(isTargetExposed({ ...base, frameReady: false })).toBe(false);
    expect(isTargetExposed({ ...base, mainFrameId: null })).toBe(false);
  });

  it('四真才算采集就绪（任一为假都不算）', () => {
    const base: CaptureFlags = {
      dbgAttached: true,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
    };
    expect(isCaptureReady(base)).toBe(true);
    expect(isCaptureReady({ ...base, dbgAttached: false })).toBe(false);
    expect(isCaptureReady({ ...base, captureReady: false })).toBe(false);
    expect(isCaptureReady({ ...base, frameReady: false })).toBe(false);
    expect(isCaptureReady({ ...base, layerReady: false })).toBe(false);
  });
});

describe('runCaptureInit · 阶段超时档位回落（S3-WC 补）', () => {
  it('stageTimeoutMs<=0 回落到 CAPTURE_STAGE_TIMEOUT_MS：2999ms 仍在途，3000ms 才失败', async () => {
    vi.useFakeTimers();
    const dbg = new FakeDebugger();
    dbg.setFrameTree(() => new Promise(() => { /* 永不 settle */ }));
    const flags = emptyFlags();
    const { hooks, errors } = makeHooks({ stageTimeoutMs: 0 });

    const pending = runCaptureInit(dbg, flags, hooks);
    const settled = pending.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    );
    // 变异点：把 `hooks.stageTimeoutMs > 0 ? ... : CAPTURE_STAGE_TIMEOUT_MS` 改成直接用
    // 入参 → 0ms 立刻失败，这里会得到 'rejected'（不是 'pending'）。
    await vi.advanceTimersByTimeAsync(CAPTURE_STAGE_TIMEOUT_MS - 1);
    expect(await Promise.race([settled, Promise.resolve('pending' as const)])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.race([settled, Promise.resolve('pending' as const)])).toBe('rejected');
    expect(errors.map((e) => e.stage)).toEqual(['frame']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

/**
 * 集成级续跑用例（契约 203 假绿修复）：**直接调用生产 seam** `initCaptureForTab`
 * （WebBrowserService.initDebugger 用的同一函数），不再手工复刻派生。
 *
 * 变异点：seam 内把第三参写死 false（或派生前置空 tab.dbg）→ 已挂且监听已绑的
 * 续跑被误判成新会话：第二次 run detach+attach、net 阶段被跳过；
 * 下面的 attach/detach/Page.enable/Network.enable 计数与 isCaptureReady 断言同时红。
 */
describe('capture.continuation · initCaptureForTab（生产 seam）', () => {
  interface TabState {
    dbg: FakeDebugger | null;
    captureReady: boolean;
    frameReady: boolean;
    layerReady: boolean;
    mainFrameId: string | null;
  }

  function tabState(): TabState {
    return { dbg: null, captureReady: false, frameReady: false, layerReady: false, mainFrameId: null };
  }

  /** 生产 seam：派生 → run → 按 tab.dbg 身份回写（与 WebBrowserService 同一实现）。 */
  async function runTabInit(
    dbg: FakeDebugger,
    tab: TabState,
    hooks: CaptureStageHooks,
  ): Promise<void> {
    await initCaptureForTab(dbg, tab, hooks);
  }

  it('frame 首次失败后第二次续跑：不 detach/attach，Page/Network enable 各保持 1 次', async () => {
    const dbg = new FakeDebugger();
    let attempts = 0;
    dbg.setFrameTree(async () => {
      attempts++;
      if (attempts === 1) throw new Error('frame boom');
      return { frameTree: { frame: { id: 'F2' } } };
    });
    const tab = tabState();
    const { hooks } = makeHooks({
      bindEvents: (d) => {
        tab.dbg = d as FakeDebugger;
      },
    });

    await expect(runTabInit(dbg, tab, hooks)).rejects.toThrow('frame boom');
    expect(tab.captureReady).toBe(true); // net 阶段已完成
    expect(tab.frameReady).toBe(false);

    await runTabInit(dbg, tab, hooks);

    expect(tab.frameReady).toBe(true);
    expect(tab.mainFrameId).toBe('F2');
    expect(
      isCaptureReady({
        dbgAttached: !!tab.dbg?.isAttached(),
        captureReady: tab.captureReady,
        frameReady: tab.frameReady,
        layerReady: tab.layerReady,
        mainFrameId: tab.mainFrameId,
      }),
    ).toBe(true);
    expect(dbg.calls.filter((c) => c === 'attach')).toHaveLength(1);
    expect(dbg.calls.filter((c) => c === 'detach')).toHaveLength(0);
    expect(dbg.calls.filter((c) => c === 'Page.enable')).toHaveLength(1);
    expect(dbg.calls.filter((c) => c === 'Network.enable')).toHaveLength(1);
    expect(attempts).toBe(2);
  });

  it('半初始化残留（已挂但监听未绑）：重挂时清零三标志，net 阶段重发 enable', async () => {
    const dbg = new FakeDebugger();
    dbg.attached = true; // 已挂但 tab.dbg 未落库 = 上次 bindEvents 前抛错
    const tab: TabState = {
      dbg: null,
      captureReady: true, // 旧会话残留的就绪态，不得让新会话跳过 net
      frameReady: true,
      layerReady: true,
      mainFrameId: 'OLD',
    };
    const { hooks } = makeHooks({
      bindEvents: (d) => {
        tab.dbg = d as FakeDebugger;
      },
    });

    await runTabInit(dbg, tab, hooks);

    expect(dbg.calls.filter((c) => c === 'detach')).toHaveLength(1);
    expect(dbg.calls.filter((c) => c === 'attach')).toHaveLength(1);
    expect(dbg.calls.filter((c) => c === 'Page.enable')).toHaveLength(1);
    expect(dbg.calls.filter((c) => c === 'Network.enable')).toHaveLength(1);
    expect(tab.mainFrameId).toBe('F1');
    expect(tab.captureReady && tab.frameReady && tab.layerReady).toBe(true);
  });

  it('旧 init 迟到：frame 通知、onFlags 与全部 tab flags 均受 isCurrent 拦截', async () => {
    const dbg = new FakeDebugger();
    let releaseFrame!: (value: unknown) => void;
    dbg.setFrameTree(() => new Promise((resolve) => {
      releaseFrame = resolve;
    }));
    const tab = tabState();
    let current = true;
    const onFlags = vi.fn();
    const { hooks, frames } = makeHooks({
      bindEvents: (d) => {
        tab.dbg = d as FakeDebugger;
      },
    });

    const pending = initCaptureForTab(dbg, tab, hooks, onFlags, () => current);
    await vi.waitFor(() => expect(dbg.calls).toContain('Page.getFrameTree'));
    current = false;
    releaseFrame({ frameTree: { frame: { id: 'STALE' } } });
    await pending;

    expect(frames).toEqual([]);
    expect(onFlags).not.toHaveBeenCalled();
    expect(tab.captureReady).toBe(false);
    expect(tab.frameReady).toBe(false);
    expect(tab.layerReady).toBe(false);
    expect(tab.mainFrameId).toBeNull();
  });
});

describe('capture timeout 代次失效', () => {
  it('只作废匹配 epoch+init 的当前代；旧 timeout 不清新代，匹配时 best-effort detach', () => {
    const oldInit = Promise.resolve();
    const newInit = Promise.resolve();
    const dbg = new FakeDebugger();
    dbg.attached = true;
    const tab = {
      dbg,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
      captureEpoch: 4,
      initPromise: oldInit as Promise<void> | null,
      captureWarmup: oldInit as Promise<void> | null,
    };
    const detach = vi.fn();

    expect(invalidateCaptureInit(tab, 3, oldInit, detach)).toBe(false);
    expect(invalidateCaptureInit(tab, 4, newInit, detach)).toBe(false);
    expect(tab.captureEpoch).toBe(4);
    expect(tab.initPromise).toBe(oldInit);
    expect(tab.captureReady).toBe(true);
    expect(detach).not.toHaveBeenCalled();

    expect(invalidateCaptureInit(tab, 4, oldInit, detach)).toBe(true);
    expect(tab.captureEpoch).toBe(5);
    expect(tab.initPromise).toBeNull();
    expect(tab.captureWarmup).toBeNull();
    expect(tab.dbg).toBeNull();
    expect(tab.captureReady || tab.frameReady || tab.layerReady).toBe(false);
    expect(tab.mainFrameId).toBeNull();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('detach 抛错也不撤销已完成的代次与 flags 失效', () => {
    const init = Promise.resolve();
    const tab = {
      dbg: null,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
      captureEpoch: 1,
      initPromise: init as Promise<void> | null,
      captureWarmup: null as Promise<void> | null,
    };
    expect(invalidateCaptureInit(tab, 1, init, () => {
      throw new Error('detach failed');
    })).toBe(true);
    expect(tab.captureEpoch).toBe(2);
    expect(tab.captureReady).toBe(false);
  });
});

/** 每条命令都在 `delayMs` 后才回包（假时钟下 = 「慢成功」）；`delays` 可按方法覆盖。 */
class TimedDebugger implements CaptureDebugger {
  attached = false;
  readonly calls: string[] = [];
  private readonly delays: Record<string, number>;
  private readonly defaultDelay: number;

  constructor(delays: Record<string, number> = {}, defaultDelay = 0) {
    this.delays = delays;
    this.defaultDelay = defaultDelay;
  }

  isAttached(): boolean {
    return this.attached;
  }

  attach(): void {
    this.attached = true;
    this.calls.push('attach');
  }

  detach(): void {
    this.attached = false;
    this.calls.push('detach');
  }

  sendCommand(method: string): Promise<unknown> {
    this.calls.push(method);
    const delay = this.delays[method] ?? this.defaultDelay;
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve(method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'F1' } } } : undefined);
      }, delay);
    });
  }
}

/** init 单飞槽位（生产里是 WebTab 的 captureEpoch / initPromise）。 */
function makeSlot(): { captureEpoch: number; initPromise: Promise<void> | null } {
  return { captureEpoch: 0, initPromise: null };
}

describe('capture init 总预算口径', () => {
  it('CAPTURE_INIT_TOTAL_MS ≥ 串行阶段预算和（旧 12s 会让慢成功整代失败）', () => {
    // 变异点：把总预算改回 12_000（或删掉阶段预算和的下限）→ 本条红。
    // 11 = net 6 条 + frame 1 条 + layer 4 条（runCaptureInit 的最坏串行命令数）。
    expect(CAPTURE_INIT_STAGE_BUDGET_MS).toBe(CAPTURE_STAGE_TIMEOUT_MS * 11);
    expect(CAPTURE_INIT_TOTAL_MS).toBeGreaterThanOrEqual(CAPTURE_INIT_STAGE_BUDGET_MS);
  });

  it('慢成功：11 条命令各 2.5s（都在阶段上限内）整代成功，不被总预算判死', async () => {
    vi.useFakeTimers();
    const dbg = new TimedDebugger({}, 2_500);
    const flags = emptyFlags();
    const { hooks, errors } = makeHooks({ totalTimeoutMs: CAPTURE_INIT_TOTAL_MS });

    const pending = runCaptureInit(dbg, flags, hooks);
    await vi.advanceTimersByTimeAsync(CAPTURE_INIT_STAGE_BUDGET_MS);
    await expect(pending).resolves.toBeUndefined();

    // attach 也记在 calls 里：11 条 CDP 命令 + 1 次 attach。
    expect(dbg.calls.filter((c) => c !== 'attach')).toHaveLength(11);
    expect(isCaptureReady(flags)).toBe(true);
    expect(errors).toEqual([]);
  });

  it('总预算真的封顶：同样的慢成功在 12s 预算下被拦在「预算耗尽」（min(阶段上限, 剩余) 生效）', async () => {
    // 变异点：把 send 的 deadline 改回只用阶段上限（忽略 totalTimeoutMs）→ 这里会 resolve（红）。
    vi.useFakeTimers();
    const dbg = new TimedDebugger({}, 2_500);
    const flags = emptyFlags();
    const { hooks } = makeHooks({ totalTimeoutMs: 12_000 });

    const outcome = runCaptureInit(dbg, flags, hooks).then(
      () => null,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(12_001);
    const err = await outcome;

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/total budget/);
    expect(dbg.calls.length).toBeLessThan(11);
    expect(flags.frameReady).toBe(false);
  });
});

describe('ensureCaptureInit · 多等待者单飞', () => {
  it('三等待者共享一代：只 start 一次，慢成功三方都成功', async () => {
    // 变异点：等待后不重读当前 attempt、各自起新代 → starts 变 3（红）。
    vi.useFakeTimers();
    const slot = makeSlot();
    let ready = false;
    let starts = 0;
    let dbg: TimedDebugger | null = null;
    const invalidate = vi.fn();
    const driver = {
      isReady: () => ready,
      start: () => {
        starts++;
        dbg = new TimedDebugger({}, 2_500);
        const flags = emptyFlags();
        return runCaptureInit(dbg, flags, makeHooks({ totalTimeoutMs: CAPTURE_INIT_TOTAL_MS }).hooks)
          .then(() => { ready = true; });
      },
      invalidate,
    };

    const waiters = [0, 1, 2].map(() => ensureCaptureInit(slot, driver));
    await vi.advanceTimersByTimeAsync(CAPTURE_INIT_STAGE_BUDGET_MS);
    await Promise.all(waiters);

    expect(starts).toBe(1);
    expect(invalidate).not.toHaveBeenCalled();
    expect(ready).toBe(true);
    expect(slot.captureEpoch).toBe(1);
    expect(dbg!.calls.filter((c) => c !== 'attach')).toHaveLength(11);
  });

  it('共享一代确定性拒绝：三等待者拿同一个错误对象，不各自起新代', async () => {
    // 变异点：等待时 .catch(() => undefined) 吞掉错误再各自重试 → starts 变 3、错误不再同一。
    const slot = makeSlot();
    let starts = 0;
    const failure = new Error('Page domain unavailable');
    const invalidate = vi.fn();
    const driver = {
      isReady: () => false,
      start: () => {
        starts++;
        return Promise.reject(failure);
      },
      invalidate,
    };

    const results = await Promise.all(
      [0, 1, 2].map(() => ensureCaptureInit(slot, driver).then(() => null, (err: unknown) => err)),
    );

    expect(starts).toBe(1);
    expect(invalidate).not.toHaveBeenCalled();
    expect(results.every((r) => r === failure)).toBe(true);
  });

  it('超时只由赢家换代：三等待者共起 2 代，旧代在下个 await 边界停住', async () => {
    // 变异点：超时后无条件起新代（不 compare-and-invalidate）→ starts 变 3/4（红）；
    // 旧代不做 isCurrent 检查 → first.calls 继续长出 Runtime.enable/DOM.enable（红）。
    vi.useFakeTimers();
    const slot = makeSlot();
    let ready = false;
    let starts = 0;
    const first = new TimedDebugger({ 'Page.enable': 5_000 }, 0);
    const invalidations: number[] = [];
    const driver = {
      isReady: () => ready,
      start: (epoch: number) => {
        starts++;
        if (starts === 1) {
          const flags = emptyFlags();
          return runCaptureInit(
            first,
            flags,
            makeHooks({ stageTimeoutMs: 10_000, totalTimeoutMs: 60_000 }).hooks,
            () => slot.captureEpoch === epoch,
          );
        }
        ready = true;
        return Promise.resolve();
      },
      invalidate: (epoch: number, pending: Promise<void>) => {
        if (slot.captureEpoch !== epoch || slot.initPromise !== pending) return;
        slot.captureEpoch++;
        slot.initPromise = null;
        invalidations.push(epoch);
      },
    };

    const waiters = [0, 1, 2].map(() => ensureCaptureInit(slot, driver, { waitTimeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(waiters);

    expect(starts).toBe(2);
    expect(invalidations).toEqual([1]);
    expect(ready).toBe(true);

    // 旧代的 Page.enable 在 5s 后才回包：此时代次已失效 → 必须停住，不再发后续阶段。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.calls).toEqual(['attach', 'Page.enable']);
  });

  it('detach（代次失效）让等待者结算：旧代超时不当确定性失败，等待者换代成功', async () => {
    // 变异点：旧 promise 悬挂 + 等待者只 await 不重读 → 这里等到自己的 waitTimeout（红/超时）。
    vi.useFakeTimers();
    const slot = makeSlot();
    let ready = false;
    let starts = 0;
    const first = new TimedDebugger({ 'Page.enable': 5_000 }, 0);
    const invalidate = vi.fn();
    const driver = {
      isReady: () => ready,
      start: (epoch: number) => {
        starts++;
        if (starts === 1) {
          const flags = emptyFlags();
          return runCaptureInit(
            first,
            flags,
            makeHooks({ stageTimeoutMs: 3_000, totalTimeoutMs: 60_000 }).hooks,
            () => slot.captureEpoch === epoch,
          );
        }
        ready = true;
        return Promise.resolve();
      },
      invalidate,
    };

    const waiters = [0, 1, 2].map(() => ensureCaptureInit(slot, driver, { waitTimeoutMs: 60_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    slot.captureEpoch++; // detach / destroyView：代次作废（旧实现会一直 await 死 promise）
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(waiters);

    expect(starts).toBe(2);
    expect(ready).toBe(true);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

/**
 * 生产接线负例（契约 203）：`WebBrowserService.ensureDebugger` 的 isReady/start/invalidate
 * 组装已抽成 {@link createCaptureInitDriver}，下面**直接驱动这个生产函数**（宿主只替换
 * 「起一代 / 取 debugger / 通知」三个真外部依赖），不再手抄一份 driver。
 *
 * 变异点（改坏接线会红）：
 *   - isReady 去掉 `tab.dbg?.isAttached()` → 陈旧 flags（detach 后）被认成就绪，第 1 条红；
 *   - isReady 只看 attached 不看四真 → 四真负例红；
 *   - invalidate 不做 compare-and-invalidate（无条件作废）→ 不匹配 epoch/pending 的负例红；
 *   - invalidate 漏 detach 或漏 onInvalidated → 命中代负例红；
 *   - start 吞掉 epoch / 另起 promise → 单飞用例与 E2E 的 starts/epoch 断言红。
 */
describe('createCaptureInitDriver · 生产接线（ensureDebugger 的 isReady/start/invalidate）', () => {
  /** 四真 + mainFrameId 的 tab 状态（CaptureInitState = 生产 WebTab 的最小同构面）。 */
  function readyTab(dbg: CaptureDebugger | null): CaptureInitState {
    return {
      dbg,
      captureReady: true,
      frameReady: true,
      layerReady: true,
      mainFrameId: 'F1',
      captureEpoch: 1,
      initPromise: null,
      captureWarmup: null,
    };
  }

  const ALL_TRUE_FLAGS: CaptureFlags = {
    dbgAttached: true,
    captureReady: true,
    frameReady: true,
    layerReady: true,
    mainFrameId: 'F1',
  };

  /** 生产口径：flags 视图读时从 tab 派生（与 WebBrowserService.captureFlags 同一函数）。 */
  function makeHost(over: Partial<CaptureInitHost> = {}): CaptureInitHost {
    return { flags: () => ALL_TRUE_FLAGS, init: () => Promise.resolve(), debugger: () => null, ...over };
  }

  it('isReady 同时要求 debugger 仍 attached 与四真（陈旧 flags 不得越过 attached 判据）', () => {
    const dbg = new FakeDebugger();
    dbg.attached = true;
    const liveHost = makeHost({ flags: () => captureFlagsOf(tab) });
    let tab = readyTab(dbg);
    expect(createCaptureInitDriver(tab, liveHost).isReady()).toBe(true);

    for (const key of ['captureReady', 'frameReady', 'layerReady'] as const) {
      tab = readyTab(dbg);
      tab[key] = false;
      expect(createCaptureInitDriver(tab, liveHost).isReady()).toBe(false);
    }
    // mainFrameId 只影响 isTargetExposed，不参与四真就绪。
    tab = readyTab(dbg);
    tab.mainFrameId = null;
    expect(createCaptureInitDriver(tab, liveHost).isReady()).toBe(true);

    // 关键负例：宿主给的 flags 快照仍是全真，但 debugger 已摘（DevTools 抢占 / detach 事件）
    // → 必须由 isReady 自己的 attached 判据拦住，不能只看 flags。
    dbg.attached = false;
    expect(createCaptureInitDriver(readyTab(dbg), makeHost()).isReady()).toBe(false);
    // tab.dbg 已被 detach 事件清空 → 同样不得认。
    expect(createCaptureInitDriver(readyTab(null), makeHost()).isReady()).toBe(false);
    // 反证：同样的全真 flags + 真 attached → 就绪（负例不是靠 flags 恒假变绿的）。
    dbg.attached = true;
    expect(createCaptureInitDriver(readyTab(dbg), makeHost()).isReady()).toBe(true);
  });

  it('start 把 epoch 原样交给宿主并返回同一条 promise（单飞共享一代）', () => {
    const started: Promise<void> = Promise.resolve();
    const inits: number[] = [];
    const driver = createCaptureInitDriver(readyTab(null), {
      flags: () => ALL_TRUE_FLAGS,
      init: (epoch) => {
        inits.push(epoch);
        return started;
      },
      debugger: () => null,
    });

    expect(driver.start(7)).toBe(started);
    expect(inits).toEqual([7]);
  });

  it('invalidate 不匹配 epoch/pending 时零副作用（旧超时不得摘新代）', () => {
    const dbg = new FakeDebugger();
    dbg.attached = true;
    const tab = readyTab(dbg);
    tab.captureEpoch = 4;
    const oldInit = Promise.resolve();
    tab.initPromise = oldInit;
    const onInvalidated = vi.fn();
    const driver = createCaptureInitDriver(tab, {
      flags: () => captureFlagsOf(tab),
      init: () => Promise.resolve(),
      debugger: () => dbg,
      onInvalidated,
    });

    driver.invalidate(3, oldInit); // 上一代的超时迟到
    driver.invalidate(4, Promise.resolve()); // 同代但 pending 已换

    expect(dbg.calls).toEqual([]); // 没有 detach
    expect(onInvalidated).not.toHaveBeenCalled();
    expect(tab.captureEpoch).toBe(4);
    expect(tab.initPromise).toBe(oldInit);
    expect(tab.dbg).toBe(dbg);
    expect(tab.captureReady && tab.frameReady && tab.layerReady).toBe(true);
  });

  it('invalidate 命中当前代：detach + 四标志/mainFrameId 清零 + 通知一次', () => {
    const dbg = new FakeDebugger();
    dbg.attached = true;
    const tab = readyTab(dbg);
    tab.captureEpoch = 4;
    const init = Promise.resolve();
    tab.initPromise = init;
    tab.captureWarmup = init;
    const onInvalidated = vi.fn();
    const driver = createCaptureInitDriver(tab, {
      flags: () => captureFlagsOf(tab),
      init: () => Promise.resolve(),
      debugger: () => dbg,
      onInvalidated,
    });

    driver.invalidate(4, init);

    expect(dbg.calls).toEqual(['detach']);
    expect(dbg.attached).toBe(false);
    expect(onInvalidated).toHaveBeenCalledTimes(1);
    expect(tab.captureEpoch).toBe(5);
    expect(tab.initPromise).toBeNull();
    expect(tab.captureWarmup).toBeNull();
    expect(tab.dbg).toBeNull();
    expect(tab.captureReady || tab.frameReady || tab.layerReady).toBe(false);
    expect(tab.mainFrameId).toBeNull();
    expect(driver.isReady()).toBe(false);
  });

  it('invalidate 时 debugger 已摘 / 取不到：不重复 detach，但仍作废并通知', () => {
    const detached = new FakeDebugger(); // attached=false
    const tab = readyTab(detached);
    tab.captureEpoch = 2;
    const init = Promise.resolve();
    tab.initPromise = init;
    const onInvalidated = vi.fn();
    createCaptureInitDriver(tab, {
      flags: () => captureFlagsOf(tab),
      init: () => Promise.resolve(),
      debugger: () => detached,
      onInvalidated,
    }).invalidate(2, init);

    expect(detached.calls).toEqual([]);
    expect(tab.captureEpoch).toBe(3);
    expect(onInvalidated).toHaveBeenCalledTimes(1);

    const noDbgTab = readyTab(null);
    noDbgTab.captureEpoch = 1;
    const noDbgInit = Promise.resolve();
    noDbgTab.initPromise = noDbgInit;
    const notify = vi.fn();
    createCaptureInitDriver(noDbgTab, {
      flags: () => captureFlagsOf(noDbgTab),
      init: () => Promise.resolve(),
      debugger: () => null,
      onInvalidated: notify,
    }).invalidate(1, noDbgInit);

    expect(noDbgTab.captureEpoch).toBe(2);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('ensureCaptureInit 超时经 driver 真实换代：detach + 通知各一次，旧代在迟到回包处停住', async () => {
    vi.useFakeTimers();
    const first = new TimedDebugger({ 'Page.enable': 60_000 }, 0);
    const second = new TimedDebugger({}, 0);
    const tab: CaptureInitState = {
      dbg: null,
      captureReady: false,
      frameReady: false,
      layerReady: false,
      mainFrameId: null,
      captureEpoch: 0,
      initPromise: null,
      captureWarmup: null,
    };
    const onInvalidated = vi.fn();
    const epochs: number[] = [];
    const driver = createCaptureInitDriver(tab, {
      flags: () => captureFlagsOf(tab),
      // 生产 initDebugger 的等价接线：真 initCaptureForTab + 总预算 + 代次 isCurrent。
      init: (epoch) => {
        epochs.push(epoch);
        const dbg = epochs.length === 1 ? first : second;
        return initCaptureForTab(
          dbg,
          tab,
          {
            bindEvents: (d) => {
              tab.dbg = d;
            },
            onFrameReady: (mainFrameId) => {
              if (tab.captureEpoch !== epoch) return;
              Object.assign(tab, { mainFrameId, frameReady: true });
            },
            stageTimeoutMs: 10_000,
            totalTimeoutMs: CAPTURE_INIT_TOTAL_MS,
          },
          undefined,
          () => tab.captureEpoch === epoch,
        );
      },
      debugger: () => tab.dbg,
      onInvalidated,
    });

    const waiters = [0, 1, 2].map(() => ensureCaptureInit(tab, driver, { waitTimeoutMs: 1_000 }));
    // 第一拍：三等待者超时，赢家经 driver.invalidate 换代（第二代的 0ms 命令在换代后才排队）。
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(CAPTURE_INIT_STAGE_BUDGET_MS);
    await Promise.all(waiters);

    expect(epochs).toEqual([1, 3]); // 三等待者只由赢家换代一次；epoch 原样交给 init（isCurrent 判据）
    expect(onInvalidated).toHaveBeenCalledTimes(1);
    expect(first.calls).toContain('detach');
    expect(tab.captureEpoch).toBe(3);
    expect(tab.dbg).toBe(second);
    expect(driver.isReady()).toBe(true);

    // 旧代的 Page.enable 迟到回包：代次已失效 → 不得继续发后续阶段命令
    // （detach 来自第 1 拍的真实作废；迟到回包不得再追加 Runtime/DOM enable）。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.calls).toEqual(['attach', 'Page.enable', 'detach']);
  });
});

/**
 * 生产接线锚点：上面所有负例都跑在 `createCaptureInitDriver` 上，这里守住
 * **生产真的用了它**（否则 driver 测试再绿也证明不了 ensureDebugger 的接线）。
 * 变异点：把 driver 内联回 ensureDebugger（重新手写第二份接线）→ 第 1 条红；
 * 删掉 initDebugger 的总预算 / 代次 isCurrent → 第 2 条红。
 */
describe('生产接线锚点 · WebBrowserService.ensureDebugger / initDebugger', () => {
  const SERVICE_SRC = readFileSync(new URL('./WebBrowserService.ts', import.meta.url), 'utf8');

  function methodBody(signature: string): string {
    const start = SERVICE_SRC.indexOf(signature);
    if (start < 0) return '';
    const end = SERVICE_SRC.indexOf('\n  }\n', start);
    return end < 0 ? '' : SERVICE_SRC.slice(start, end);
  }

  it('ensureDebugger 只经 createCaptureInitDriver 组装（禁止内联 driver）', () => {
    const body = methodBody('private async ensureDebugger');
    expect(body).toContain('createCaptureInitDriver(tab');
    expect(body).toContain('ensureCaptureInit(tab, driver)');
    expect(body).toContain('init: (epoch) => this.initDebugger(g, tab, epoch)');
    expect(body).toContain('onInvalidated: () => this.agentTargetsNotify?.()');
    // 内联 driver = 又一份手写接线，本文件的负例就失去生产意义。
    expect(body).not.toMatch(/isReady:\s*\(/);
    expect(body).not.toMatch(/invalidate:\s*\(/);
  });

  it('initDebugger 仍用真 initCaptureForTab + 总预算 + 代次 isCurrent', () => {
    const body = methodBody('private async initDebugger');
    expect(body).toContain('initCaptureForTab(');
    expect(body).toContain('totalTimeoutMs: CAPTURE_INIT_TOTAL_MS');
    expect(body).toContain('() => tab.captureEpoch === epoch');
  });
});

describe('agent 快照 network 投影', () => {
  it('剔除 body、保留 bodyTruncated 等元数据，且不改真 tab 缓冲', () => {
    // 变异点：直接 {...entry}（不删 body）→ 第一条 toHaveProperty('body') 红；
    // 若顺手删了 bodyTruncated → 第二条红（agent 看不出正文被截断）。
    const netLog: WebNetworkEntry[] = [
      {
        id: 'n1', method: 'GET', url: 'https://a.example/', type: 'xhr', status: 200,
        reqHeaders: { accept: '*/*' }, resHeaders: { 'content-type': 'application/json' },
        body: 'x'.repeat(32), bodyTruncated: true, ts: 1,
      },
      { id: 'n2', method: 'POST', url: 'https://b.example/', type: 'fetch', reqHeaders: {}, postData: 'p=1', ts: 2 },
    ];

    const projected = agentNetworkEntries(netLog);
    const first = projected[0]!;
    const second = projected[1]!;

    expect(first).not.toHaveProperty('body');
    expect(first.bodyTruncated).toBe(true);
    expect(first.status).toBe(200);
    expect(first.url).toBe('https://a.example/');
    expect(first.resHeaders).toEqual({ 'content-type': 'application/json' });
    expect(second.postData).toBe('p=1');
    expect(first).not.toBe(netLog[0]);
    // 真 tab 缓冲原样保留正文：agentNetworkBodies 仍从这里取体。
    expect(netLog[0]!.body).toHaveLength(32);
  });
});

describe('captureDebugger (English localization)', () => {
  afterEach(() => {
    setMainLang('zh');
  });

  it('mainLang=en 时 ensureCaptureInit 初始化失败抛出英文错误', async () => {
    setMainLang('en');
    const slot = { captureEpoch: 0, initPromise: null };
    const driver = {
      isReady: () => false,
      start: vi.fn(async () => undefined),
      invalidate: vi.fn(),
    };
    await expect(ensureCaptureInit(slot, driver, { maxGenerations: 1 })).rejects.toThrow(
      'Debugger initialization failed',
    );
  });
});
