/**
 * 会话窗口下发接线（`EngineAdapter.setContextWindow`）回归锚点。
 *
 * 背景（2026-09-20 实测）：部分引擎的窗口只从协议帧里拿，而那条链路上反向代理会剥掉
 * 这些字段 → 适配器恒不知窗口 → ① 它自己的 `usage.update` 只能发 `size=0`（被下游当
 * 无数据丢弃，占用指示不动）；② 压缩卡片算不出百分比。
 * 主进程侧知道窗口（模型目录 / 习得表），故由 `syncContextWindowForModel` 下发。
 *
 * 本文件独立于 checkpoint 套件：那里的用例同样会走这条路径，共用 mock 会互相干扰。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '', resolved: 0 }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
// 只被 SessionManager 单点 import，整模块替换最省事。
vi.mock('./modelContextWindow', () => ({
  resolveModelContextWindow: async () => state.resolved,
}));

import type { EngineAdapter } from './EngineAdapter';
import type { EngineId, SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-ctxwin-'));
  dirs.push(state.dir);
  state.resolved = 0;
});

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
  } as unknown as SessionMeta;
}

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

/** 桩适配器：只记录窗口下发（其余成员本路径零调用）。 */
function stubAdapter(sink: number[]): EngineAdapter {
  return {
    setContextWindow: (size: number) => sink.push(size),
    dispose: async () => undefined,
  } as unknown as EngineAdapter;
}

function injectSession(sm: SessionManager, id: string, adapter: EngineAdapter): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, 'claude'),
    adapter,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

const seedUsage = (sm: SessionManager, id: string, used: number, size: number): void => {
  (sm as unknown as { lastUsageSnapshot: Map<string, { used: number; size: number }> }).lastUsageSnapshot.set(id, { used, size });
};

const syncWindow = (sm: SessionManager, id: string, modelId: string): void => {
  (sm as unknown as { syncContextWindowForModel: (s: string, m: string) => void }).syncContextWindowForModel(id, modelId);
};

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('上下文窗口下发到适配器', () => {
  it('★ 解析到窗口 → 下发给适配器（适配器据此发 size 与压缩卡百分比）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    seedUsage(sm, 's1', 794_600, 0);
    state.resolved = 1_000_000;
    syncWindow(sm, 's1', 'sonnet');
    await tick();
    expect(seen).toEqual([1_000_000]);
  });

  it('解析不到窗口 → 不下发（不拿 0 值污染适配器读数）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    seedUsage(sm, 's1', 794_600, 0);
    state.resolved = 0;
    syncWindow(sm, 's1', 'sonnet');
    await tick();
    expect(seen).toEqual([]);
  });

  it('★ 重复调用仍会再下发一次（适配器可能在首次之后重建，快照守卫不能挡住它）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    injectSession(sm, 's1', stubAdapter(seen));
    state.resolved = 1_000_000;
    // 第二条：快照里窗口已等于解析值 —— 快照分支会 `cur.size === size` 早退，
    // 但适配器下发必须排在那之前（否则重建后的适配器永远拿不到窗口）。
    seedUsage(sm, 's1', 794_600, 1_000_000);
    syncWindow(sm, 's1', 'sonnet');
    await tick();
    expect(seen).toEqual([1_000_000]);
  });

  it('适配器未实现该可选成员时不炸（多数引擎自报窗口，无需兜底）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', { dispose: async () => undefined } as unknown as EngineAdapter);
    seedUsage(sm, 's1', 1, 0);
    state.resolved = 500_000;
    expect(() => syncWindow(sm, 's1', 'sonnet')).not.toThrow();
    await tick();
  });
});

/**
 * 冷启动窗口下发（2026-09-27 实测事故）回归锚点。
 *
 * 现象：会话空闲被 idle-sweep 收口 → 重新唤醒 → **立刻** /compact，压缩卡片退化成
 * 「1020k → 10.0k tokens · 释放 1010k」，百分比整块消失（占用环随后自愈，只有这张
 * 卡永久缺）。
 *
 * 根因不是「没有窗口」，而是**时序**：适配器每次唤醒都重建，窗口字段（claude
 * `lastContextSize`）是实例内存、重建即 0；而卡片文案在 `compact_boundary` 处理器里
 * 当场用该字段算，比引擎自报 / `usage.update` 的 size=0 补齐回灌**早一个事件**。
 * 主进程一直知道窗口（内存快照 → 持久化 meta），只是没人在唤醒时推给新实例。
 *
 * 修法：`startRuntimeInner` 在 `adapter.start()`（下达通道开启）之前下发。
 */
describe('冷启动/唤醒后窗口下发（时序锚点）', () => {
  /** 直接驱动 startRuntime：走真实 startRuntimeInner（含 buildAdapter 接线）。 */
  async function runStart(sm: SessionManager, live: unknown): Promise<void> {
    await (sm as unknown as { startRuntime: (s: unknown) => Promise<void> }).startRuntime(live);
  }

  /** 假 buildAdapter：返回带 setContextWindow 探针的适配器。 */
  function stubBuildAdapter(sm: SessionManager, sink: number[]): void {
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: async () => ({ engineSessionId: 'eng-1' }),
      dispose: async () => undefined,
      setContextWindow: (size: number) => sink.push(size),
    }));
  }

  /** 会话 + 历史（chatMode:'chat' + cwd:'' → 自管 scratch 目录，跳过信任门）。 */
  function liveFor(sm: SessionManager, id: string, meta: Partial<SessionMeta>): unknown {
    const live = {
      meta: { ...metaOf(id, 'claude'), ...meta },
      adapter: undefined,
      adapterLastUsedAt: 0,
      bgAlive: 0,
      bgPending: 0,
      starting: false,
    };
    (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, live);
    return live;
  }

  it('★ 唤醒时内存快照有窗口 → start() 之前即下发（压缩卡片算得出百分比）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    const live = liveFor(sm, 'c1', {});
    seedUsage(sm, 'c1', 1_020_000, 1_000_000);
    await runStart(sm, live);
    expect(seen).toEqual([1_000_000]);
  });

  it('★ 内存快照为空（进程重启后首次唤醒）→ 回落持久化 meta.contextWindow 仍能下发', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    // 进程重启：lastUsageSnapshot 是内存 Map，重启即空；meta 是落盘真值。
    const live = liveFor(sm, 'c2', { contextWindow: 1_000_000 } as Partial<SessionMeta>);
    expect((sm as unknown as { lastUsageSnapshot: Map<string, unknown> }).lastUsageSnapshot.get('c2')).toBeUndefined();
    await runStart(sm, live);
    expect(seen).toEqual([1_000_000]);
  });

  it('两源都无窗口 → 不下发（不拿 0 值污染适配器，维持纯 token 降级）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    const live = liveFor(sm, 'c3', {});
    await runStart(sm, live);
    expect(seen).toEqual([]);
  });

  it('内存快照优先于持久化 meta（引擎实报值比落盘的旧值可信）', async () => {
    const sm = makeSM();
    const seen: number[] = [];
    stubBuildAdapter(sm, seen);
    // meta 是旧的 200k（历史残留），快照是本次引擎实报的 1M → 必须用快照。
    const live = liveFor(sm, 'c4', { contextWindow: 200_000 } as Partial<SessionMeta>);
    seedUsage(sm, 'c4', 5_000, 1_000_000);
    await runStart(sm, live);
    expect(seen).toEqual([1_000_000]);
  });

  it('适配器未实现该可选成员时不炸（多数引擎自报窗口，无需兜底）', async () => {
    const sm = makeSM();
    (sm as unknown as { buildAdapter: unknown }).buildAdapter = vi.fn(async () => ({
      start: async () => ({ engineSessionId: 'eng-1' }),
      dispose: async () => undefined,
    }));
    const live = liveFor(sm, 'c5', { contextWindow: 1_000_000 } as Partial<SessionMeta>);
    await expect(runStart(sm, live)).resolves.toBeUndefined();
  });
});
