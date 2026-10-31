/**
 * SteerEchoTracker 接线回归（Phase 1 抽取新增）。
 *
 * 既有 SessionManager.displayText.test.ts 只覆盖 kimi（无 steerConfirmable）的
 * 立即回显、SessionManager.messageStore.test.ts 只手工 fire user.echo 的折叠落库、
 * ClaudeAdapter.steer.test.ts 只覆盖适配器侧时间线 —— 三者都不经过
 * `track → steer.confirmed → flush(confirmed=true)` 与 60s 超时兜底的生产路径。
 * 本文件钉住这两条路径，以及 close / 会话已删两条清理路径确实走 SteerEchoTracker：
 *  - steer.confirmed：恰好一条 user.echo，compatAudit.record 零调用；
 *  - 60s 超时：一条 user.echo + 恰好一次 steer-unconfirmed 审计；
 *  - close：清定时器后推进时钟不回显不审计；
 *  - 会话已删：到点只清登记，不回显不审计。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';

import { compatAudit } from './compatAudit';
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
  state.dir = mkdtempSync(join(tmpdir(), 'sm-steer-echo-'));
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

/** 注入 claude 会话：steerConfirmable + steer 成功（cwd='' 跳过 markPrompt）。 */
function injectConfirmableSession(sm: SessionManager, id: string): void {
  internals(sm).sessions.set(id, {
    meta: metaOf(id, 'claude'),
    adapter: {
      steer: vi.fn(async () => true),
      steerConfirmable: true,
      dispose: async () => undefined,
    },
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

/** 捕获 forward 的下发事件（tracker 的 host.forward 是晚绑定，替换即生效）。 */
function captureForward(sm: SessionManager): Array<{ sessionId: string; event: EngineEvent }> {
  const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
  internals(sm).forward = (sessionId, event) => {
    forwarded.push({ sessionId, event });
  };
  return forwarded;
}

describe('SessionManager SteerEchoTracker 接线', () => {
  it('steer.confirmed：恰好一条 user.echo，compatAudit.record 零调用', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    expect(forwarded).toHaveLength(0); // 确认前不得提前回显

    internals(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: 'm1', turnId: 1 });

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toEqual({
      sessionId: 's1',
      event: { type: 'user.echo', turnId: 1, text: 'hi', attachments: undefined, messageId: 'm1' },
    });
    expect(record).not.toHaveBeenCalled();
  });

  it('60s 超时：一条 user.echo + 恰好一次 steer-unconfirmed 审计', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    expect(forwarded).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(60_100);

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toMatchObject({
      sessionId: 's1',
      event: { type: 'user.echo', turnId: 0, text: 'hi', messageId: 'm1' },
    });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('claude', 'steer-unconfirmed', 'steer', expect.stringContaining('60s'));
  });

  it('steer.cancelled：清待回显登记，60s 后不再补 user.echo 或误报已送达', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    internals(sm).onEngineEvent('s1', { type: 'steer.cancelled', messageId: 'm1', reason: 'engine' });

    expect(forwarded).toEqual([
      { sessionId: 's1', event: { type: 'steer.cancelled', messageId: 'm1', reason: 'engine' } },
    ]);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(forwarded).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
    expect((sm as unknown as { steerEcho: { hasPending(id: string): boolean } }).steerEcho.hasPending('s1')).toBe(false);
  });

  it('pi 降级路径：适配器无 steerConfirmable → steer 受理后立即 user.echo（不等引擎确认）', async () => {
    const sm = makeSM();
    internals(sm).sessions.set('s-pi', {
      meta: metaOf('s-pi', 'pi'),
      // Pi 1.4.0 的 steer 不回声 per-message id（官方在 message_start 前移出队列），
      // 适配器不设 steerConfirmable —— 客户端必须走「受理即回显」的诚实降级。
      adapter: { steer: vi.fn(async () => true), dispose: async () => undefined },
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s-pi', 'hi', undefined, 'm-pi')).resolves.toBe(true);
    expect(forwarded).toEqual([
      { sessionId: 's-pi', event: { type: 'user.echo', turnId: 0, text: 'hi', attachments: undefined, messageId: 'm-pi' } },
    ]);
    // 不登记待确认：60s 后不得再补发、也不得产生 steer-unconfirmed 审计。
    await vi.advanceTimersByTimeAsync(60_100);
    expect(forwarded).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('close 清定时器：再推进 60s 不回显不审计', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await sm.close('s1');
    await vi.advanceTimersByTimeAsync(60_100);

    expect(forwarded).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
  });

  it('会话已删除：到点只清登记，不回显不审计', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    internals(sm).sessions.delete('s1');
    await vi.advanceTimersByTimeAsync(60_100);

    expect(forwarded).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
    expect((sm as unknown as { steerEcho: { hasPending(id: string): boolean } }).steerEcho.hasPending('s1')).toBe(false);
  });
});
