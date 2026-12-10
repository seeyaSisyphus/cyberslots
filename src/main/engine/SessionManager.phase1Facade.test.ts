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

import type { ShadowRefusal } from '@shared/types';

import {
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { SessionManager } from './SessionManager';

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
  const { sm } = createTestSessionManager(state.dir, {
    engineDefaults: {},
    mcpServers: [],
    notifications: { taskComplete: false, question: false, error: false },
  });
  managers.push(sm);
  return sm;
}

/** 公共入口 + 迁移前 fn.length（可选参数 `?` 计入，默认参数不计入）。 */
const PUBLIC_FACADES: Array<[name: string, arity: number]> = [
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
  'stampTurnClock',
  'clearTurnClock',
  'trackPendingSteerEcho',
  'cancelPendingSteerEcho',
  'flushPendingSteerEcho',
  'clearPendingSteerEcho',
];

describe('Phase 1 门面 parity', () => {
  it('7 个公共入口存在且 fn.length 不变', () => {
    const sm = makeSM();
    for (const [name, arity] of PUBLIC_FACADES) {
      const fn = Reflect.get(sm, name);
      expect(typeof fn, name).toBe('function');
      expect((fn as (...args: unknown[]) => unknown).length, name).toBe(arity);
    }
  });

  it('6 个私有委托存在', () => {
    const sm = makeSM();
    for (const name of PRIVATE_DELEGATES) {
      expect(typeof Reflect.get(sm, name), name).toBe('function');
    }
  });

  it('空查询语义：turnElapsedFor 未知会话 undefined、shadowRefusalFor 未知会话 null', () => {
    const sm = makeSM();
    expect(sm.turnElapsedFor('nope')).toBeUndefined();
    expect(sm.shadowRefusalFor('nope')).toBeNull();
  });

  it('已知会话：shadowRefusalFor 按 sessionId → cwd 解析并返回判拒；空 cwd 返回 null', () => {
    const sm = makeSM();
    const seam = sessionManagerSeam(sm);
    const inject = (id: string, cwd: string): void => {
      const meta = makeTestSessionMeta(id, 'claude', { cwd, modelId: 'deepseek-chat' });
      seam.sessions.set(id, {
        meta,
        adapter: undefined,
        adapterEpoch: 0,
        adapterLastUsedAt: Date.now(),
        bgAlive: 0,
        bgPending: 0,
      });
    };
    inject('known', '/root-x');
    inject('empty', '');
    const refusal: ShadowRefusal = { reason: 'too-large', files: 1, bytes: 2 };
    seam.changes.onShadowRefused?.('/root-x', refusal);

    expect(sm.shadowRefusalFor('known')).toEqual(refusal);
    expect(sm.shadowRefusalFor('empty')).toBeNull();
  });

  it('私有门面 trackPendingSteerEcho 完整转发全部 9 个参数（含 webDebugCard 与 sessionLinks）', () => {
    const sm = makeSM();
    const promptCoordinator = Reflect.get(sm, 'promptCoordinator') as {
      trackPendingSteerEcho: (...args: unknown[]) => void;
    };
    const spy = vi.spyOn(promptCoordinator, 'trackPendingSteerEcho').mockImplementation(() => undefined);
    const fn = Reflect.get(sm, 'trackPendingSteerEcho') as (...args: unknown[]) => void;
    const card = { kind: 'network' as const, url: 'https://example.com', n: 2, prompt: 'check' };
    const xagent = { version: 1 as const, targets: [{ engine: 'kimi' as const }] };
    const links = [{ id: 'l1', targetSessionId: 'r1', mode: 'read' as const, readScope: 'last_turn' as const }];

    fn.call(sm, 's1', 'm1', 'hello', ['/tmp/a.png'], undefined, xagent, 'cmd-1', card, links);
    expect(spy).toHaveBeenCalledWith(
      's1',
      'm1',
      'hello',
      ['/tmp/a.png'],
      undefined,
      xagent,
      'cmd-1',
      card,
      links,
    );
  });
});
