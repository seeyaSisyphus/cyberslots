/**
 * 单独取消后台子代理的编排层回归（2026-10-17 后台子代理停止按钮）。
 *
 * 语义（与设计裁决一致）：
 *  · 只取消**后台**子代理，不打断主回合 —— 与 `cancel()` 是两条独立通道；
 *  · 引擎对已结束/未知 id 返回 no-op（false）→ 计入 noop，不报错；
 *  · 批量卡一次传多个 id：单个失败不拖累其余，三类计数如实回传；
 *  · 适配器没有 `cancelSubagent`（引擎无此通道）→ 明确拒绝，不静默空转。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 1_000_000 }));

import type { SessionMeta } from '@shared/types';
import { SessionManager } from './SessionManager';

const dirs: string[] = [];
const managers: SessionManager[] = [];

async function quiesce(sm: SessionManager): Promise<void> {
  const priv = sm as unknown as {
    persistMetasTimer: ReturnType<typeof setTimeout> | null;
    persistUsageCacheTimer: ReturnType<typeof setTimeout> | null;
    warmupUsageRowCacheTimer: ReturnType<typeof setTimeout> | null;
    metaWriteChain: Promise<void>;
    persistUsageCacheChain: Promise<void>;
  };
  for (const key of ['persistMetasTimer', 'persistUsageCacheTimer', 'warmupUsageRowCacheTimer'] as const) {
    if (priv[key]) {
      clearTimeout(priv[key]!);
      priv[key] = null;
    }
  }
  await priv.metaWriteChain.catch(() => undefined);
  await priv.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-cancel-sub-'));
  dirs.push(state.dir);
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map(quiesce));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSM(): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    vision: { enabled: false, targets: [] },
    mcpManager: false,
    mcpServers: [],
  };
  const sm = new SessionManager(
    { get: () => settings } as never,
    {} as never,
    {} as never,
    {} as never,
    { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'omp-rpc',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'wb/g:deepseek-flash',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
}

function injectSession(sm: SessionManager, meta: SessionMeta, adapter?: unknown): Live {
  const live: Live = { meta, adapter, adapterLastUsedAt: 0, bgAlive: 0, bgPending: 0 };
  (sm as unknown as { sessions: Map<string, Live> }).sessions.set(meta.id, live);
  return live;
}

describe('SessionManager.cancelSubagents', () => {
  it('★ 批量取消：true=已停 / false=no-op / 抛错=失败；重复 id 去重且互不拖累', async () => {
    const sm = makeSM();
    const calls: string[] = [];
    injectSession(sm, metaOf('s1'), {
      cancelSubagent: async (id: string) => {
        calls.push(id);
        if (id === 'b') return false; // 已结束/未知：引擎按 no-op 成功返回
        if (id === 'c') throw new Error('boom');
        return true;
      },
    });

    await expect(sm.cancelSubagents('s1', ['a', 'b', 'c', 'a', ''])).resolves.toEqual({
      cancelled: 1,
      noop: 1,
      failed: 1,
    });
    expect(calls).toEqual(['a', 'b', 'c']); // 去重 + 空串剔除
  });

  it('适配器没有取消通道 → 明确拒绝（不静默空转）', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1'), { setModel: async () => undefined });
    await expect(sm.cancelSubagents('s1', ['a'])).rejects.toThrow('不支持单独取消子代理');
  });

  it('会话未启动引擎（adapter 缺席）→ 同样明确拒绝', async () => {
    const sm = makeSM();
    injectSession(sm, metaOf('s1'));
    await expect(sm.cancelSubagents('s1', ['a'])).rejects.toThrow('不支持单独取消子代理');
  });
});
