/**
 * SessionManager.cancelSteer 编排契约回归（「引导中可撤回」）。
 *
 * 适配器层（ClaudeAdapter.steer / OpencodeAdapter / DshAdapter.cancelSteer）与
 * 渲染层（chatStore.cancelSteer）各有单测，但中间这层编排没有任何测试锚定：
 *   · 无 `adapter.cancelSteer` → 'unsupported'（不冒充成功）；
 *   · 'cancelled' → 清 SteerEchoTracker 待回显登记（60s 兜底不得再补发
 *     user.echo）+ forward `steer.cancelled(reason:'user')`；
 *   · 'consumed' → **保留**登记（随后 steer.confirmed 仍要正常回显），不 forward；
 *   · adapter 自行 emit + 返回值双通道 → 同一撤回只下发一帧（去重）。
 *
 * 任何一条反向修改（例如把 'consumed' 也清登记）都会让被消费的 steer 永远
 * 收不到 user.echo —— 队列项残留「引导中」且消息静默丢失。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta, SteerCancelResult } from '@shared/types';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  vi.useFakeTimers();
  state.dir = mkdtempSync(join(tmpdir(), 'sm-cancel-steer-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const sm = new SessionManager(
    {
      get: () =>
        ({
          cnyRate: 7.2,
          workspaces: [],
          engineDefaults: {},
          browserUse: { enabled: false },
          vision: { enabled: false, targets: [] },
          mcpManager: false,
          mcpServers: [],
          errorRetry: { enabled: false },
          notifications: { taskComplete: false, error: false },
        }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

interface SmInternals {
  sessions: Map<string, { meta: SessionMeta; adapter: unknown; adapterLastUsedAt: number; bgAlive: number; bgPending: number }>;
  onEngineEvent: (sessionId: string, event: EngineEvent) => void;
  forward: (sessionId: string, event: EngineEvent) => void;
}

function internals(sm: SessionManager): SmInternals {
  return sm as unknown as SmInternals;
}

function injectSession(sm: SessionManager, id: string, adapter: Record<string, unknown>): void {
  internals(sm).sessions.set(id, {
    meta: metaOf(id, 'claude'),
    adapter,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

/** 捕获 forward **且保留原实现**：去重逻辑就在 forward 里，替换掉会让它失效。 */
function captureForward(sm: SessionManager): Array<{ sessionId: string; event: EngineEvent }> {
  const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
  const orig = internals(sm).forward.bind(sm);
  internals(sm).forward = (sessionId, event) => {
    forwarded.push({ sessionId, event });
    orig(sessionId, event);
  };
  return forwarded;
}

const cancelEvents = (forwarded: Array<{ event: EngineEvent }>): Extract<EngineEvent, { type: 'steer.cancelled' }>[] =>
  forwarded
    .map((f) => f.event)
    .filter((e): e is Extract<EngineEvent, { type: 'steer.cancelled' }> => e.type === 'steer.cancelled');

describe('SessionManager.cancelSteer 编排', () => {
  it("无 adapter.cancelSteer → 'unsupported'（能力位与实际实现一致）", async () => {
    const sm = makeSM();
    injectSession(sm, 's1', { steer: vi.fn(async () => true), steerConfirmable: true });

    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('unsupported');
  });

  it("'cancelled' → 清待回显登记（60s 不再补发 user.echo）+ forward reason:'user'", async () => {
    const sm = makeSM();
    const cancel = vi.fn(async (): Promise<SteerCancelResult> => 'cancelled');
    injectSession(sm, 's1', { steer: vi.fn(async () => true), steerConfirmable: true, cancelSteer: cancel });
    const forwarded = captureForward(sm);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    expect(forwarded).toHaveLength(0); // 确认前不回显

    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('cancelled');
    expect(cancel).toHaveBeenCalledWith('m1');
    expect(cancelEvents(forwarded)).toEqual([
      { type: 'steer.cancelled', messageId: 'm1', reason: 'user' },
    ]);

    // 登记已清：60s 兜底不得把一条已撤回的 steer 冒充「已送达」回显。
    await vi.advanceTimersByTimeAsync(60_100);
    expect(forwarded.filter((f) => f.event.type === 'user.echo')).toHaveLength(0);
  });

  it("'consumed' → 保留登记（steer.confirmed 仍补发 user.echo），且不 forward 撤回", async () => {
    const sm = makeSM();
    injectSession(sm, 's1', {
      steer: vi.fn(async () => true),
      steerConfirmable: true,
      cancelSteer: vi.fn(async (): Promise<SteerCancelResult> => 'consumed'),
    });
    const forwarded = captureForward(sm);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('consumed');
    expect(cancelEvents(forwarded)).toHaveLength(0);

    // 关键反向断言：登记若被误清，这条 user.echo 不会出现（消息静默丢失）。
    internals(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: 'm1', turnId: 3 });
    expect(forwarded.filter((f) => f.event.type === 'user.echo')).toEqual([
      {
        sessionId: 's1',
        event: { type: 'user.echo', turnId: 3, text: 'hi', attachments: undefined, messageId: 'm1' },
      },
    ]);
  });

  it('adapter 自行 emit + 返回 cancelled：同一撤回只下发一帧（去重）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', {
      steer: vi.fn(async () => true),
      steerConfirmable: true,
      cancelSteer: vi.fn(async (): Promise<SteerCancelResult> => {
        // 成功路径：适配器先 emit（reason:'user'），SessionManager 再按返回值
        // forward 一次 —— 两条互补通道重叠，渲染层/远程只应看到一帧。
        internals(sm).onEngineEvent('s1', { type: 'steer.cancelled', messageId: 'm1', reason: 'user' });
        return 'cancelled';
      }),
    });
    captureForward(sm);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('cancelled');

    // 去重发生在 forward 内部：直接看真正入批的事件（captureForward 会在去重前
    // 记录两次调用，不能作为下发帧计数）。
    const batch = (sm as unknown as { batchQueue: Array<{ event: EngineEvent }> }).batchQueue;
    expect(batch.filter((b) => b.event.type === 'steer.cancelled')).toHaveLength(1);
  });

  it('同一 messageId 撤回后再次 steer/撤回：两次各下发一帧（不做跨次去重）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', {
      steer: vi.fn(async () => true),
      steerConfirmable: true,
      cancelSteer: vi.fn(async (): Promise<SteerCancelResult> => 'cancelled'),
    });
    const forwarded = captureForward(sm);

    // 撤回成功后队列项留在原位（id 不变），用户可以再次引导同一条。
    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('cancelled');
    await expect(sm.steer('s1', 'hi again', undefined, 'm1')).resolves.toBe(true);
    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('cancelled');

    expect(cancelEvents(forwarded)).toHaveLength(2);
  });

  it("adapter 抛错 → 'unknown'（不静默成功、不清登记）", async () => {
    const sm = makeSM();
    injectSession(sm, 's1', {
      steer: vi.fn(async () => true),
      steerConfirmable: true,
      cancelSteer: vi.fn(async () => {
        throw new Error('stdin closed');
      }),
    });
    const forwarded = captureForward(sm);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('unknown');
    expect(cancelEvents(forwarded)).toHaveLength(0);

    // 登记仍在：确认到达时照常回显（不因一次撤回失败丢掉这条 steer）。
    internals(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: 'm1', turnId: 4 });
    expect(forwarded.filter((f) => f.event.type === 'user.echo')).toHaveLength(1);
  });

  it("会话无 adapter（已关闭/未运行）→ 'unknown'（不误报「不支持」）", async () => {
    const sm = makeSM();
    internals(sm).sessions.set('s1', {
      meta: metaOf('s1', 'claude'),
      adapter: undefined,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    await expect(sm.cancelSteer('s1', 'm1')).resolves.toBe('unknown');
  });

  it('并发两次撤回同一 messageId：共享在途 marker，只下发一帧', async () => {
    const sm = makeSM();
    const deferred = Promise.withResolvers<SteerCancelResult>();
    const cancel = vi.fn(() => deferred.promise);
    injectSession(sm, 's1', { steer: vi.fn(async () => true), steerConfirmable: true, cancelSteer: cancel });
    captureForward(sm);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    const first = sm.cancelSteer('s1', 'm1');
    const second = sm.cancelSteer('s1', 'm1');
    // 真实适配器会在 Promise 兑现前同步 emit；共享 marker 必须只放行一帧。
    internals(sm).onEngineEvent('s1', { type: 'steer.cancelled', messageId: 'm1', reason: 'user' });
    deferred.resolve('cancelled');

    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('cancelled');
    const batch = (sm as unknown as { batchQueue: Array<{ event: EngineEvent }> }).batchQueue;
    expect(batch.filter((b) => b.event.type === 'steer.cancelled')).toHaveLength(1);
  });
});
