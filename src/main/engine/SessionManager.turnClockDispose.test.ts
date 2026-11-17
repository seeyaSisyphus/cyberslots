/**
 * TurnClock 清理接线回归（Phase 1 抽取新增）。
 *
 * 既有 SessionManager.turnClock.test.ts 只覆盖 delete 的**行为结果**、不调用
 * disposeAll；本文件钉住两条清理路径确实走 TurnClock 的对应入口：
 *  - disposeAll → clearAll（只清起点，进程退出语义）
 *  - delete     → forgetSession（只删起点、保留已上屏台账）
 * 并断言 clearAll 不会在 delete 路径上被误调。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineId, SessionMeta } from '@shared/types';

import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-turnclock-dispose-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId = 'dsh'): SessionMeta {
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
  };
}

function injectSession(sm: SessionManager, id: string, metaPatch?: Partial<SessionMeta>): void {
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession({ ...metaOf(id), ...metaPatch }));
}

describe('SessionManager TurnClock 清理接线', () => {
  it('disposeAll 调用 clearAll 并让 turnElapsedFor 立即回落 undefined', async () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).dispatchingBegin('s1');
    expect(sm.turnElapsedFor('s1')).not.toBeUndefined();

    const clearAll = vi.spyOn(sessionManagerSeam(sm).turnClock, 'clearAll');
    await sm.disposeAll();

    expect(clearAll).toHaveBeenCalledTimes(1);
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
  });

  it('delete 调用 forgetSession 且不调用 clearAll', async () => {
    const sm = makeSM();
    injectSession(sm, 's1');
    sessionManagerSeam(sm).dispatchingBegin('s1');
    expect(sm.turnElapsedFor('s1')).not.toBeUndefined();

    const forgetSession = vi.spyOn(sessionManagerSeam(sm).turnClock, 'forgetSession');
    const clearAll = vi.spyOn(sessionManagerSeam(sm).turnClock, 'clearAll');
    await sm.delete('s1');

    expect(forgetSession).toHaveBeenCalledWith('s1');
    expect(clearAll).not.toHaveBeenCalled();
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
  });
});
