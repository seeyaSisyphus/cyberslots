/**
 * Pi · steer 降级路径（契约 446 / 能力面 steerAck 的 emulated pathAnchor）。
 *
 * Pi 1.4.0 的 `steer` 不回声 per-message id，且官方在 user `message_start` **之前**
 * 就移出队列并发 `queue_update`（core/agent-session.ts）—— 文本匹配必然晚一拍。
 * 适配器不设 `steerConfirmable`，客户端走 SessionManager 的干净边界回显分支：
 * steer 返回 true 后登记边界挂起，在工具终态与下段输出之间（无输出则在回合
 * 页脚前）发 `user.echo`，**不**伪造确认、不产生 60s 超时审计或二次派发。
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
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  onEngineEvent: (sessionId: string, event: EngineEvent) => void;
}

function internals(sm: SessionManager): SmInternals {
  return sm as unknown as SmInternals;
}

describe('SessionManager · Pi steer 降级（无 steerConfirmable → 干净边界回显）', () => {
  it('pi 降级路径：工具终态后、下段输出前回显，不伪造确认也不重复派发', async () => {
    const sm = makeSM();
    const adapter = { steer: vi.fn(async () => true), prompt: vi.fn(async () => undefined), dispose: async () => undefined };
    internals(sm).sessions.set('s-pi', {
      meta: metaOf('s-pi'),
      adapter,
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
    internals(sm).forward = (sessionId, event) => {
      forwarded.push({ sessionId, event });
    };
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    internals(sm).onEngineEvent('s-pi', { type: 'turn.started', turnId: 1 });
    internals(sm).onEngineEvent('s-pi', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'in_progress' });

    const echoes = () => forwarded.filter((entry) => entry.event.type === 'user.echo');
    await expect(sm.steer('s-pi', 'hi', undefined, 'm-pi')).resolves.toBe(true);
    expect(echoes()).toHaveLength(0);
    internals(sm).onEngineEvent('s-pi', { type: 'tool.upsert', turnId: 1, toolCallId: 't1', status: 'completed' });
    internals(sm).onEngineEvent('s-pi', { type: 'text.delta', turnId: 1, text: 'next' });
    expect(echoes()).toEqual([
      { sessionId: 's-pi', event: { type: 'user.echo', turnId: 1, text: 'hi', attachments: undefined, messageId: 'm-pi' } },
    ]);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(echoes()).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
    expect(adapter.steer).toHaveBeenCalledTimes(1);
    expect(adapter.prompt).not.toHaveBeenCalled();
  });
});
