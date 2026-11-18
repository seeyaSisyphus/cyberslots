import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BackgroundTaskView } from '@shared/backgroundTask';
import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { BackgroundTaskRegistry } from '../backgroundTaskRegistry';
import {
  BackgroundLivenessReconciler,
  ENGINE_PROCESS_OWNERSHIP,
  reconcileEngineExited,
} from './backgroundLivenessReconciler';
import type { LiveSession } from './sessionTypes';

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSession(
  id: string,
  engine: EngineId,
  opts?: {
    adapter?: FacetedEngineAdapter;
    starting?: Promise<void>;
    bgAlive?: number;
    bgPending?: number;
    tasks?: BackgroundTaskView[];
  },
): { session: LiveSession; forwarded: EngineEvent[] } {
  const forwarded: EngineEvent[] = [];
  const meta: SessionMeta = {
    id,
    title: id,
    engine,
    chatMode: 'work',
    modelId: 'm',
    planMode: false,
    pinned: false,
    cwd: '/repo',
    createdAt: 1000,
    updatedAt: 1000,
    status: 'idle',
    permissionMode: 'default',
  };
  const bgTasks = opts?.tasks
    ? new BackgroundTaskRegistry(id, (snapshot) => forwarded.push({ type: 'background.tasks', snapshot }))
    : undefined;
  if (bgTasks && opts?.tasks) {
    for (const t of opts.tasks) bgTasks.upsert(t);
    forwarded.length = 0;
  }
  const session: LiveSession = {
    meta,
    adapter: opts?.adapter,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    starting: opts?.starting,
    bgAlive: opts?.bgAlive ?? 0,
    bgPending: opts?.bgPending ?? 0,
    bgTasks,
  };
  return { session, forwarded };
}

function makeFakeAdapter(): FacetedEngineAdapter {
  return {
    start: async () => ({ engineSessionId: 'fake' }),
    prompt: async () => undefined,
    cancel: async () => undefined,
    setModel: async () => undefined,
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    answerPermission: () => undefined,
    dispose: async () => undefined,
  };
}

function task(id: string, owner: 'engine' | 'host' = 'engine', kind: BackgroundTaskView['kind'] = 'shell'): BackgroundTaskView {
  return {
    id,
    engine: 'kimi',
    kind,
    status: 'running',
    title: id,
    updatedAt: 1000,
    cancellable: true,
    tracking: 'live',
    owner,
    source: owner === 'host' ? 'derived' : 'engine',
  };
}

describe('BackgroundLivenessReconciler', () => {
  it('ENGINE_PROCESS_OWNERSHIP 覆盖全部 8 个引擎且仅 opencode 为 shared-server', () => {
    const engines: EngineId[] = ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];
    for (const eng of engines) {
      expect(ENGINE_PROCESS_OWNERSHIP[eng]).toBe(eng === 'opencode' ? 'shared-server' : 'local-child');
    }
  });

  it('local-child engine-exited 按任务 ID 置 lost 并清零孤儿计数，且绝不误杀 owner=host 任务', () => {
    const { session, forwarded } = makeSession('s1', 'kimi', {
      bgAlive: 2,
      bgPending: 1,
      tasks: [task('eng-1', 'engine'), task('xagent:host-1', 'host', 'subagent')],
    });
    const cleared: string[] = [];
    reconcileEngineExited(session, {
      forward: (_sid, ev) => forwarded.push(ev),
      onBackgroundCleared: (sid) => cleared.push(sid),
    });

    expect(session.bgAlive).toBe(0);
    expect(session.bgPending).toBe(0);
    const snap = session.bgTasks!.snapshot();
    expect(snap.tasks.find((t) => t.id === 'eng-1')?.status).toBe('lost');
    expect(snap.tasks.find((t) => t.id === 'xagent:host-1')?.status).toBe('running');
    expect(forwarded.some((e) => e.type === 'background.status' && e.alive === 0 && e.pending === 0 && e.change === 'reset')).toBe(true);
    expect(cleared).toEqual(['s1']);
  });

  it('shared-server (opencode) 断连时不把活跃后台任务置 lost 并记 SharedServerDisconnect 警告，保留恢复资格', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const { session, forwarded } = makeSession('oc-1', 'opencode', {
      bgAlive: 1,
      bgPending: 0,
      tasks: [task('oc-t1', 'engine')],
    });
    const cleared = vi.fn();
    reconcileEngineExited(session, {
      forward: (_sid, ev) => forwarded.push(ev),
      onBackgroundCleared: cleared,
    });

    expect(session.bgAlive).toBe(1);
    expect(session.bgTasks!.snapshot().tasks[0]?.status).toBe('running');
    expect(cleared).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      'session',
      'reconcile.SharedServerDisconnect',
      expect.objectContaining({ sessionId: 'oc-1', engine: 'opencode', activeTasks: 1 }),
    );
  });

  it('周期巡检：无 adapter 的 local-child 在连续 2 拍后清理孤儿，存活会话出现计数背离只读告警不强杀', () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const reconciler = new BackgroundLivenessReconciler();
    const { session: dead, forwarded: deadFwd } = makeSession('dead-1', 'codex', {
      bgAlive: 1,
      bgPending: 1,
      tasks: [task('c-1', 'engine')],
    });
    const { session: liveMismatch, forwarded: liveFwd } = makeSession('live-1', 'omp', {
      adapter: makeFakeAdapter(),
      bgAlive: 0,
      bgPending: 0,
      tasks: [task('o-1', 'engine')],
    });
    const { session: liveMonitorOnly, forwarded: monFwd } = makeSession('mon-1', 'claude', {
      adapter: makeFakeAdapter(),
      bgAlive: 1,
      bgPending: 0,
      tasks: [task('m-1', 'engine', 'monitor')],
    });

    const cleared: string[] = [];
    const sweepOnce = () =>
      reconciler.reconcilePeriodicSweep([dead, liveMismatch, liveMonitorOnly], {
        forward: (sid, ev) => (sid === 'dead-1' ? deadFwd : sid === 'live-1' ? liveFwd : monFwd).push(ev),
        onBackgroundCleared: (sid) => cleared.push(sid),
      });

    // 第 1 拍：容忍窗口内不立即清理 dead-1，也尚未触发 2 拍背离告警
    sweepOnce();
    expect(dead.bgAlive).toBe(1);
    expect(cleared).toEqual([]);
    expect(auditSpy).not.toHaveBeenCalledWith('omp', 'protocol-mismatch', 'reconcile.CounterMismatch', expect.anything());

    // 第 2 拍：dead-1 被清理；live-1 真触发只读 CounterMismatch 告警但不强杀；mon-1（活跃 monitor）不误报
    sweepOnce();
    expect(dead.bgAlive).toBe(0);
    expect(dead.bgPending).toBe(0);
    expect(dead.bgTasks!.snapshot().tasks[0]?.status).toBe('lost');
    expect(cleared).toEqual(['dead-1']);
    expect(liveMismatch.bgTasks!.snapshot().tasks[0]?.status).toBe('running');
    expect(warnSpy).toHaveBeenCalledWith(
      'session',
      'reconcile.CounterMismatch',
      expect.objectContaining({ sessionId: 'live-1', engine: 'omp', bgAlive: 0, activeEngineTasks: 1 }),
    );
    expect(auditSpy).toHaveBeenCalledWith(
      'omp',
      'protocol-mismatch',
      'reconcile.CounterMismatch',
      expect.objectContaining({ sessionId: 'live-1', bgAlive: 0, activeEngineTasks: 1 }),
    );
    expect(auditSpy).not.toHaveBeenCalledWith('claude', 'protocol-mismatch', 'reconcile.CounterMismatch', expect.anything());
  });
});
