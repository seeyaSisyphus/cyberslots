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
