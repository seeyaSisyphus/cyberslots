/**
 * Pi · steer 降级路径（契约 446 / 能力面 steerAck 的 emulated pathAnchor）。
 *
 * Pi 1.4.0 的 `steer` 不回声 per-message id，且官方在 user `message_start` **之前**
 * 就移出队列并发 `queue_update`（core/agent-session.ts）—— 文本匹配必然晚一拍。
 * 适配器不设 `steerConfirmable`，客户端必须走 SessionManager 的「受理即回显」分支：
 * steer 返回 true 后立刻发 `user.echo`，**不**登记待确认、不产生 60s 超时审计。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';

import { compatAudit } from '../src/main/engine/compatAudit';
import { SessionManager } from '../src/main/engine/SessionManager';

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
  state.dir = mkdtempSync(join(tmpdir(), 'sm-pi-steer-echo-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const sm = new SessionManager(
    {
      get: () => ({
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

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'pi',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'anthropic/claude-sonnet-4',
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
  forward: (sessionId: string, event: EngineEvent) => void;
}

function internals(sm: SessionManager): SmInternals {
  return sm as unknown as SmInternals;
}

describe('SessionManager · Pi steer 降级（无 steerConfirmable → 受理即回显）', () => {
  it('pi 降级路径：适配器无 steerConfirmable → steer 受理后立即 user.echo（不等引擎确认）', async () => {
    const sm = makeSM();
    internals(sm).sessions.set('s-pi', {
      meta: metaOf('s-pi'),
      // Pi 1.4.0 的 steer 不回声 per-message id（官方在 message_start 前移出队列），
      // 适配器不设 steerConfirmable —— 客户端必须走「受理即回显」的诚实降级。
      adapter: { steer: vi.fn(async () => true), dispose: async () => undefined },
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
    internals(sm).forward = (sessionId, event) => {
      forwarded.push({ sessionId, event });
    };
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
});
