import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, EngineEvent, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../titleGen', () => ({ generateTitle: vi.fn(async () => '') }));
vi.mock('../notify', () => ({ notifyWithSession: vi.fn() }));
vi.mock('../config/engineConfigs', () => ({
  readEngineConfigs: vi.fn(async () => ({
    kimi: { exists: true },
    codex: { exists: true },
    opencode: { installed: true },
    // ⚠ 夹具必须带 omp 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
    'omp': { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
  })),
}));

import { CronService } from './CronService';
import { notifyWithSession } from '../notify';

const notifyMock = vi.mocked(notifyWithSession);
const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-single-busy-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
  notifyMock.mockClear();
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function meta(id: string): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

/** 纯手动任务夹具：无 cron 无 onceAt，单绑 s1（save 与 runNow 的入口形态）。 */
function manualTask(over: Partial<CronTask> = {}): CronTask {
  return {
    id: 't1',
    name: '人工一把',
    cron: '',
    crons: [],
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionId: 's1',
    ...over,
  };
}

function makeService(opts?: { busy?: boolean; promptImpl?: () => Promise<void> }) {
  const metas = [meta('s1')];
  const listeners = new Map<string, Set<(e: EngineEvent) => void>>();
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => false),
    hasSession: vi.fn((id: string) => metas.some((m) => m.id === id)),
    isSessionBusy: vi.fn(() => opts?.busy === true),
    enqueueCron: vi.fn(),
    announceUser: vi.fn(),
    prompt: vi.fn(() => opts?.promptImpl?.() ?? Promise.resolve()),
    create: vi.fn(async () => metas[0]),
    rename: vi.fn(),
    subscribe: vi.fn((id: string, cb: (e: EngineEvent) => void) => {
      let set = listeners.get(id);
      if (!set) {
        set = new Set();
        listeners.set(id, set);
      }
      set.add(cb);
      return () => {
        set!.delete(cb);
      };
    }),
  };
  const settings = {
    get: vi.fn(() => ({ titleGen: { mode: 'program' }, notifications: { taskComplete: true, error: true } })),
  };
  const svc = new CronService(sessions as never, settings as never);
  return {
    svc,
    sessions,
    emit: (id: string, e: EngineEvent): void => {
      for (const cb of [...(listeners.get(id) ?? [])]) cb(e);
    },
    /** 排队回合正常收尾：先起后落（awaitQueuedTurn 要求先见到 turn.started）。 */
    settleQueued: (id = 's1'): void => {
      for (const cb of [...(listeners.get(id) ?? [])]) {
        cb({ type: 'turn.started', turnId: 7 } as EngineEvent);
        cb({ type: 'turn.ended', turnId: 7, stopReason: 'end_turn' } as EngineEvent);
      }
    },
  };
}

describe('CronService onceAfter 落库归一化', () => {
  it('纯手动任务 + onceAfter=delete 不再被归一化抹掉', () => {
    const { svc } = makeService();
    svc.save(manualTask({ onceAfter: 'delete' }));
    expect(svc.list()[0]!.onceAfter).toBe('delete');
  });

  it('重复任务（有 cron）不带 onceAfter 时不臆造字段', () => {
    const { svc } = makeService();
    svc.save(manualTask({ cron: '0 9 * * *', crons: ['0 9 * * *'] }));
    expect(svc.list()[0]!.onceAfter).toBeUndefined();
  });

  it('一次性任务缺省仍补 disable（旧落库形态不变）', () => {
    const { svc } = makeService();
    svc.save(manualTask({ onceAt: Date.now() + 3_600_000 }));
    expect(svc.list()[0]!.onceAfter).toBe('disable');
  });
});

describe('CronService 纯手动任务的「执行后删除」', () => {
  it('会话空闲直发：run 结束后任务被删除（连带台账）', async () => {
    const { svc, sessions } = makeService();
    svc.save(manualTask({ onceAfter: 'delete' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.prompt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(svc.list()).toHaveLength(0));
    expect(sessions.enqueueCron).not.toHaveBeenCalled();
  });

  it('onceAfter=disable：run 结束后任务保留并记 ok', async () => {
    const { svc } = makeService();
    svc.save(manualTask({ onceAfter: 'disable' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.list()[0]?.lastResult).toBe('ok'));
    expect(svc.list()).toHaveLength(1);
  });
});

describe('CronService 单目标会话忙碌排队（与多目标同口径）', () => {
  it('入队瞬间不写结果；排队回合收尾才回填 lastResult/lastSessionId', async () => {
    const { svc, sessions, settleQueued } = makeService({ busy: true });
    svc.save(manualTask());
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    expect(sessions.enqueueCron).toHaveBeenCalledWith('s1', '干活', undefined, '人工一把', { manual: true });
    expect(sessions.prompt).not.toHaveBeenCalled();
    // 排队不是结果：此刻不得留下“有时间戳没状态”的中间态。
    expect(svc.list()[0]!.lastResult).toBeUndefined();
    settleQueued();
    await vi.waitFor(() => expect(svc.list()[0]?.lastResult).toBe('ok'));
    expect(svc.list()[0]!.lastSessionId).toBe('s1');
    expect(svc.list()[0]!.lastRunAt).toBeTypeOf('number');
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it('排队回合出错 → lastResult error + 失败通知', async () => {
    const { svc, sessions, emit } = makeService({ busy: true });
    svc.save(manualTask());
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    emit('s1', { type: 'turn.started', turnId: 9 } as EngineEvent);
    emit('s1', { type: 'turn.ended', turnId: 9, stopReason: 'error' } as EngineEvent);
    await vi.waitFor(() => expect(svc.list()[0]?.lastResult).toBe('error'));
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it('会话忙碌时保留任务自带的 effort 传给 enqueueCron', async () => {
    const { svc, sessions, settleQueued } = makeService({ busy: true });
    svc.save(manualTask({ effort: 'high' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    expect(sessions.enqueueCron).toHaveBeenCalledWith('s1', '干活', undefined, '人工一把', { effort: 'high', manual: true });
    settleQueued();
    await vi.waitFor(() => expect(svc.list()[0]?.lastResult).toBe('ok'));
  });

  it('繁忙排队 + onceAfter=delete：任务活到排队回合结束才被删除', async () => {
    const { svc, sessions, settleQueued } = makeService({ busy: true });
    svc.save(manualTask({ onceAfter: 'delete' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    // 关键回归点：不得在“刚排上队”时就删除任务。
    expect(svc.list()).toHaveLength(1);
    settleQueued();
    await vi.waitFor(() => expect(svc.list()).toHaveLength(0));
  });

  it('排队期间任务被删除 → 不写回、不通知', async () => {
    const { svc, sessions, settleQueued } = makeService({ busy: true });
    svc.save(manualTask());
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    svc.delete('t1');
    settleQueued();
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.list()).toHaveLength(0);
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it('排队期间占用 running 槽：长会话忙碌期内不会按次重复入队', async () => {
    const { svc, sessions, settleQueued } = makeService({ busy: true });
    svc.save(manualTask());
    svc.runNow('t1');
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    svc.runNow('t1');
    svc.runNow('t1');
    await new Promise((r) => setTimeout(r, 20));
    expect(sessions.enqueueCron).toHaveBeenCalledTimes(1);
    settleQueued();
    await vi.waitFor(() => expect(svc.list()[0]?.lastResult).toBe('ok'));
  });
});

describe('CronService 调度触发的一次性任务在忙碌会话上排队（保持入队即消耗）', () => {
  /** 用真实 tick 触发（一次性任务到点即触发），断言消耗没被推迟到回合结束。 */
  async function fireOnce(over: Partial<CronTask>): Promise<{ svc: CronService; settle: () => void }> {
    vi.useFakeTimers();
    const { svc, sessions, settleQueued } = makeService({ busy: true });
    svc.save(manualTask({ onceAt: Date.now() - 1_000, ...over }));
    svc.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessions.enqueueCron).toHaveBeenCalledTimes(1);
    expect(sessions.prompt).not.toHaveBeenCalled();
    return { svc, settle: () => settleQueued('s1') };
  }

  /** 假时钟下推进 0ms 冲刷微任务链（run 的 await 续体全是微任务）。 */
  async function flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
  }

  it('onceAfter=disable：入队落点即停用并落盘；排队回合收尾再回填结果', async () => {
    try {
      const { svc, settle } = await fireOnce({ onceAfter: 'disable' });
      const t = svc.list()[0]!;
      // 消耗已落库 = 重启后 tick 不会因「enabled + onceAt 已过期」补触发
      // 第二次（排队项已由渲染层 outbox 恢复执行）。
      expect(t.enabled).toBe(false);
      expect(svc.list()).toHaveLength(1);
      // 停用只是消耗去程；任务还在，故仍然等待并把本次结果回填到卡片
      // （否则卡片会停在「有时间戳没状态」）。
      expect(t.lastResult).toBeUndefined();
      settle();
      await flush();
      expect(svc.list()[0]!.lastResult).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('onceAfter=delete：入队落点即删除，不留待补触发的一次性任务', async () => {
    try {
      const { svc } = await fireOnce({ onceAfter: 'delete' });
      expect(svc.list()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('重复任务不受影响：忙碌排队仍走等待路径（不误触发一次性消耗）', async () => {
    vi.useFakeTimers();
    try {
      const { svc, sessions } = makeService({ busy: true });
      // 每分钟都命中的计划：保证这条用例任何时刻跑都真的触发（用固定时刻的
      // 计划会在非该分钟静默空转，等于不设防）。
      svc.save(manualTask({ cron: '* * * * *', crons: ['* * * * *'], onceAfter: 'delete' }));
      svc.start();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(sessions.enqueueCron).toHaveBeenCalledTimes(1);
      // 重复任务不得被一次性消耗语义误删/误停用。
      expect(svc.list()).toHaveLength(1);
      expect(svc.list()[0]!.enabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('因果绑定 commandId：队列前方用户回合结束不提前触发 Cron 终态，仅目标 commandId 收口时结算', async () => {
    const metas = [meta('s1')];
    const listeners = new Map<string, Set<(e: EngineEvent) => void>>();
    const cmdListeners = new Map<string, (s: { commandId: string; sessionId: string; ok: boolean; reason: string; error?: string; settledAt: number }) => void>();
    const sessions = {
      list: vi.fn(() => metas),
      isArchived: vi.fn(() => false),
      hasSession: vi.fn((id: string) => metas.some((m) => m.id === id)),
      isSessionBusy: vi.fn(() => true),
      enqueueCron: vi.fn(() => 'cmd-cron-1'),
      onCommandSettled: vi.fn((cmdId: string, cb: (s: { commandId: string; sessionId: string; ok: boolean; reason: string; error?: string; settledAt: number }) => void) => {
        cmdListeners.set(cmdId, cb);
        return () => cmdListeners.delete(cmdId);
      }),
      announceUser: vi.fn(),
      prompt: vi.fn(async () => undefined),
      create: vi.fn(async () => metas[0]),
      rename: vi.fn(),
      subscribe: vi.fn((id: string, cb: (e: EngineEvent) => void) => {
        let set = listeners.get(id);
        if (!set) {
          set = new Set();
          listeners.set(id, set);
        }
        set.add(cb);
        return () => set!.delete(cb);
      }),
    };
    const settings = {
      get: vi.fn(() => ({ titleGen: { mode: 'program' }, notifications: { taskComplete: true, error: true } })),
    };
    const svc = new CronService(sessions as never, settings as never);
    svc.save(manualTask());
    svc.runNow('t1');

    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(sessions.onCommandSettled).toHaveBeenCalledWith('cmd-cron-1', expect.any(Function)));

    // Unrelated earlier turn starts & ends on the same session: Cron MUST NOT settle early.
    for (const cb of [...(listeners.get('s1') ?? [])]) {
      cb({ type: 'turn.started', turnId: 1 } as EngineEvent);
      cb({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } as EngineEvent);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.list()[0]!.lastResult).toBeUndefined();

    // Target commandId settles -> Cron records completion accurately.
    cmdListeners.get('cmd-cron-1')?.({
      commandId: 'cmd-cron-1',
      sessionId: 's1',
      ok: true,
      reason: 'completed',
      settledAt: Date.now(),
    });
    await vi.waitFor(() => expect(svc.list()[0]?.lastResult).toBe('ok'));
  });

  it('定时触发走 cron 来源（禁跨号轮换）；手动立即运行走 auto 来源（允许自动切号）', async () => {
    // 1) 单绑空闲直发：手动 runNow → 'auto'，定时 tick → 'cron'
    const manualBound = makeService();
    manualBound.svc.save(manualTask({ id: 'm-bound' }));
    manualBound.svc.runNow('m-bound');
    await vi.waitFor(() => expect(manualBound.sessions.prompt).toHaveBeenCalledTimes(1));
    expect(manualBound.sessions.prompt).toHaveBeenCalledWith('s1', '干活', undefined, undefined, undefined, 'auto');

    const schedBound = makeService();
    schedBound.svc.save(manualTask({ id: 's-bound', onceAt: Date.now() - 1_000 }));
    (schedBound.svc as unknown as { tick(): void }).tick();
    await vi.waitFor(() => expect(schedBound.sessions.prompt).toHaveBeenCalledTimes(1));
    expect(schedBound.sessions.prompt).toHaveBeenCalledWith('s1', '干活', undefined, undefined, undefined, 'cron');

    // 2) 独立无头会话：手动 runNow → 'auto'，定时 tick → 'cron'
    const manualStandalone = makeService();
    manualStandalone.svc.save(manualTask({ id: 'm-free', sessionId: undefined }));
    manualStandalone.svc.runNow('m-free');
    await vi.waitFor(() => expect(manualStandalone.sessions.prompt).toHaveBeenCalledTimes(1));
    expect(manualStandalone.sessions.prompt).toHaveBeenCalledWith('s1', '干活', undefined, undefined, undefined, 'auto');

    const schedStandalone = makeService();
    schedStandalone.svc.save(manualTask({ id: 's-free', sessionId: undefined, onceAt: Date.now() - 1_000 }));
    (schedStandalone.svc as unknown as { tick(): void }).tick();
    await vi.waitFor(() => expect(schedStandalone.sessions.prompt).toHaveBeenCalledTimes(1));
    expect(schedStandalone.sessions.prompt).toHaveBeenCalledWith('s1', '干活', undefined, undefined, undefined, 'cron');

    // 3) 单绑忙碌排队：定时 tick 不带 manual: true（保持无人值守）
    const schedBusy = makeService({ busy: true });
    schedBusy.svc.save(manualTask({ id: 's-busy', onceAt: Date.now() - 1_000, onceAfter: 'disable' }));
    (schedBusy.svc as unknown as { tick(): void }).tick();
    await vi.waitFor(() => expect(schedBusy.sessions.enqueueCron).toHaveBeenCalledTimes(1));
    expect(schedBusy.sessions.enqueueCron).toHaveBeenCalledWith('s1', '干活', undefined, '人工一把');
  });
});
