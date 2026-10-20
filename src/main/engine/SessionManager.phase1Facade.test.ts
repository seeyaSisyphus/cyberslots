/**
 * Phase 1 四个叶子模块抽取后的门面 parity 守卫。
 *
 * 只防签名漂移（方法存在 + fn.length 不变）与空查询语义，不重复覆盖行为：
 * 行为接线由 SessionManager.remoteQueue.test.ts / turnClockDispose.test.ts /
 * steerEcho.test.ts / shadowGuard.test.ts 分别覆盖。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, ShadowRefusal } from '@shared/types';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-phase1-facade-'));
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

/** 公共入口 + 迁移前 fn.length（可选参数 `?` 计入，默认参数不计入）。 */
const PUBLIC_FACADES: Array<[name: string, arity: number]> = [
  ['ackRemoteQueueOp', 2],
  ['enqueueRemote', 5],
  ['steerRemoteQueued', 3],
  ['removeRemoteQueued', 2],
  ['moveRemoteQueued', 3],
  ['turnElapsedFor', 1],
  ['shadowRefusalFor', 1],
  ['shadowMaintenance', 1],
];

/** 私有委托：只断言存在（签名由各自集成/单测覆盖）。 */
const PRIVATE_DELEGATES = [
  'forwardRemoteQueueOp',
  'failDroppedRemoteOps',
  'stampTurnClock',
  'clearTurnClock',
  'trackPendingSteerEcho',
  'cancelPendingSteerEcho',
  'flushPendingSteerEcho',
  'clearPendingSteerEcho',
];

describe('Phase 1 门面 parity', () => {
  it('8 个公共入口存在且 fn.length 不变', () => {
    const sm = makeSM() as unknown as Record<string, unknown>;
    for (const [name, arity] of PUBLIC_FACADES) {
      expect(typeof sm[name], name).toBe('function');
      expect((sm[name] as (...args: unknown[]) => unknown).length, name).toBe(arity);
    }
  });

  it('8 个私有委托存在', () => {
    const sm = makeSM() as unknown as Record<string, unknown>;
    for (const name of PRIVATE_DELEGATES) {
      expect(typeof sm[name], name).toBe('function');
    }
  });

  it('空查询语义：turnElapsedFor 未知会话 undefined、shadowRefusalFor 未知会话 null', () => {
    const sm = makeSM();
    expect(sm.turnElapsedFor('nope')).toBeUndefined();
    expect(sm.shadowRefusalFor('nope')).toBeNull();
  });

  it('已知会话：shadowRefusalFor 按 sessionId → cwd 解析并返回判拒；空 cwd 返回 null', () => {
    const sm = makeSM();
    const internals = sm as unknown as {
      sessions: Map<
        string,
        { meta: SessionMeta; adapter: unknown; adapterLastUsedAt: number; bgAlive: number; bgPending: number }
      >;
      changes: { onShadowRefused?: (root: string, refusal: ShadowRefusal) => void };
    };
    const inject = (id: string, cwd: string): void => {
      const meta = {
        id,
        engine: 'claude',
        title: id,
        cwd,
        chatMode: 'chat',
        modelId: 'deepseek-chat',
        permissionMode: 'default',
        planMode: false,
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      } as SessionMeta;
      internals.sessions.set(id, {
        meta,
        adapter: { dispose: async () => undefined },
        adapterLastUsedAt: Date.now(),
        bgAlive: 0,
        bgPending: 0,
      });
    };
    inject('known', '/root-x');
    inject('empty', '');
    const refusal: ShadowRefusal = { reason: 'too-large', files: 1, bytes: 2 };
    internals.changes.onShadowRefused!('/root-x', refusal);

    expect(sm.shadowRefusalFor('known')).toEqual(refusal);
    expect(sm.shadowRefusalFor('empty')).toBeNull();
  });
});
