import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    omp: { installed: true },
    antigravity: { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
    routeSupport: { kimi: { ok: true }, codex: { ok: true } },
  })),
}));

import { CronService } from './CronService';
import { readEngineConfigs } from '../config/engineConfigs';
import { notifyWithSession } from '../notify';

const readEngineConfigsMock = vi.mocked(readEngineConfigs);
const notifyMock = vi.mocked(notifyWithSession);
const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-multi-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
  readEngineConfigsMock.mockClear();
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

/** 任务夹具：默认多绑 s1+s2（cron 计划存在与否不影响 runNow 手动路径）。 */
function task(over: Partial<CronTask>): CronTask {
  return {
    id: 't1',
    name: '批量',
    cron: '0 9 * * *',
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionIds: ['s1', 's2'],
    ...over,
  };
}

function makeService(opts?: {
  metas?: SessionMeta[];
  busy?: (id: string) => boolean;
  promptImpl?: (id: string) => Promise<void>;
  notificationsError?: boolean;
  parallelConcurrency?: number;
}) {
  const metas = opts?.metas ?? [meta('s1'), meta('s2')];
  const listeners = new Map<string, Set<(e: EngineEvent) => void>>();
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => false),
    hasSession: vi.fn((id: string) => metas.some((m) => m.id === id)),
    isSessionBusy: vi.fn((id: string) => opts?.busy?.(id) ?? false),
    enqueueCron: vi.fn(),
    announceUser: vi.fn(),
    prompt: vi.fn((id: string) => opts?.promptImpl?.(id) ?? Promise.resolve()),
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
    forkToEngine: vi.fn(async (id: string) => metas.find((m) => m.id === id)),
    setModel: vi.fn(async () => undefined),
  };
  const settings = {
    get: vi.fn(() => ({ titleGen: { mode: 'program' }, notifications: { taskComplete: false, error: opts?.notificationsError === true }, cronParallelConcurrency: opts?.parallelConcurrency })),
  };
  const svc = new CronService(sessions as never, settings as never);
  return {
    svc,
    sessions,
    emit: (id: string, e: EngineEvent): void => {
      for (const cb of [...(listeners.get(id) ?? [])]) cb(e);
    },
  };
}

describe('CronService 多目标批量任务', () => {
  it('并行：全部目标完成 → run done + 任务 lastResult ok + lastSessionId 取首个 done', async () => {
    const { svc, sessions } = makeService();
    svc.save(task({}));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(sessions.prompt).toHaveBeenCalledTimes(2);
    const runRec = svc.listRuns('t1')[0]!;
    expect(runRec.trigger).toBe('manual');
    expect(runRec.items.map((i) => i.status)).toEqual(['done', 'done']);
    expect(runRec.endedAt).toBeTypeOf('number');
    const t = svc.list().find((x) => x.id === 't1')!;
    expect(t.lastResult).toBe('ok');
    expect(t.lastSessionId).toBe('s1');
  });

  it('并行：目标已删除 → skipped；有成功有失败 → partial + lastResult error', async () => {
    const { svc } = makeService({ metas: [meta('s1')] });
    svc.save(task({}));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('partial'));
    const items = svc.listRuns('t1')[0]!.items;
    expect(items.find((i) => i.sessionId === 's1')?.status).toBe('done');
    expect(items.find((i) => i.sessionId === 's2')?.status).toBe('skipped');
    expect(svc.list().find((x) => x.id === 't1')!.lastResult).toBe('error');
  });

  it('并行并发窗口：7 个目标最多 5 个在途，槽位空出才派下一个，全部跑完', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `s${i + 1}`);
    let inflight = 0;
    let maxInflight = 0;
    const { svc, sessions } = makeService({
      metas: ids.map((id) => meta(id)),
      promptImpl: async () => {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((r) => setTimeout(r, 15));
        inflight -= 1;
      },
    });
    svc.save(task({ sessionIds: ids }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(maxInflight).toBeLessThanOrEqual(5);
    expect(sessions.prompt).toHaveBeenCalledTimes(7);
    expect(svc.listRuns('t1')[0]!.items.every((i) => i.status === 'done')).toBe(true);
  });

  it('并行并发窗口尊重设置值：cronParallelConcurrency=3 时在途峰值 ≤3', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `s${i + 1}`);
    let inflight = 0;
    let maxInflight = 0;
    const { svc } = makeService({
      metas: ids.map((id) => meta(id)),
      parallelConcurrency: 3,
      promptImpl: async () => {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise((r) => setTimeout(r, 15));
        inflight -= 1;
      },
    });
    svc.save(task({ sessionIds: ids }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(maxInflight).toBeLessThanOrEqual(3);
    expect(svc.listRuns('t1')[0]!.items.every((i) => i.status === 'done')).toBe(true);
  });

  it('串行 + stopOnError：首个出错 → 剩余 pending 记 canceled，run 记 error', async () => {
    const { svc, sessions } = makeService({
      metas: [meta('s1'), meta('s2'), meta('s3')],
      promptImpl: (id) => (id === 's1' ? Promise.reject(new Error('boom')) : Promise.resolve()),
    });
    svc.save(task({ sessionIds: ['s1', 's2', 's3'], serial: true, stopOnError: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(svc.listRuns('t1')[0]!.items.map((i) => i.status)).toEqual(['error', 'canceled', 'canceled']);
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
  });

  it('cancelRun：未派发项记 canceled、在途回合不杀，run 收尾记 canceled', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { svc } = makeService({
      promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()),
    });
    svc.save(task({ serial: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items[0]?.status).toBe('running'));
    svc.cancelRun(svc.listRuns('t1')[0]!.id);
    expect(svc.listRuns('t1')[0]!.items[1]!.status).toBe('canceled');
    release();
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('canceled'));
    expect(svc.listRuns('t1')[0]!.items[0]!.status).toBe('done');
  });

  it('runNow 带 onlySessionIds 只重跑指定目标（失败重试入口）', async () => {
    const { svc, sessions } = makeService();
    svc.save(task({}));
    svc.runNow('t1', ['s2']);
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(svc.listRuns('t1')[0]!.items).toHaveLength(1);
    expect(svc.listRuns('t1')[0]!.items[0]!.sessionId).toBe('s2');
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
  });

  it('并行 busy 目标 → enqueueCron 排队记 dispatching，排队回合收尾回填 done', async () => {
    const { svc, sessions, emit } = makeService({ busy: (id) => id === 's2' });
    svc.save(task({}));
    svc.runNow('t1');
    await vi.waitFor(() =>
      expect(svc.listRuns('t1')[0]?.items.find((i) => i.sessionId === 's2')?.status).toBe('dispatching'),
    );
    expect(sessions.enqueueCron).toHaveBeenCalledWith('s2', '干活', undefined, '批量');
    emit('s2', { type: 'turn.started', turnId: 2 } as EngineEvent);
    emit('s2', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' } as EngineEvent);
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
  });

  it('switchEngine：lazy fork 后 item 记 originSessionId，任务绑定旧 id 原子替换', async () => {
    const metas = [meta('s1'), meta('s2')];
    const { svc, sessions } = makeService({ metas });
    const branch = { ...meta('s1-fork'), engine: 'kimi' as const };
    sessions.forkToEngine = vi.fn(async (id: string) => (id === 's1' ? branch : metas.find((m) => m.id === id)));
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    const forked = svc.listRuns('t1')[0]!.items.find((i) => i.originSessionId === 's1');
    expect(forked?.sessionId).toBe('s1-fork');
    const t = svc.list().find((x) => x.id === 't1')!;
    expect([t.sessionId, ...(t.sessionIds ?? [])].sort()).toEqual(['s1-fork', 's2'].sort());
  });
  it('switchEngine 携带 modelId 与 effort 时透传给 forkToEngine，同引擎会话同步调用 setModel', async () => {
    const metas = [meta('s1'), { ...meta('s2'), engine: 'kimi' as const, modelId: 'old-model' }];
    const { svc, sessions } = makeService({ metas });
    const branch = { ...meta('s1-fork'), engine: 'kimi' as const, modelId: 'kimi-k2' };
    sessions.forkToEngine = vi.fn(async (_id: string, _engine?: string, _opts?: { modelId?: string; effort?: string }) => branch);
    sessions.setModel = vi.fn(async () => undefined);
    svc.save(task({ switchEngine: 'kimi', modelId: 'kimi-k2', effort: 'high' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(sessions.forkToEngine).toHaveBeenCalledWith('s1', 'kimi', { modelId: 'kimi-k2', effort: 'high' });
    expect(sessions.setModel).toHaveBeenCalledWith('s2', 'kimi-k2');
  });

  it('switchEngine 引擎不可用 → item 记 error（原因注明），run 不崩', async () => {
    readEngineConfigsMock.mockResolvedValueOnce({
      kimi: { exists: false },
      codex: { exists: true },
      opencode: { installed: true },
      omp: { installed: true },
      antigravity: { installed: true },
      claude: { installed: true },
      dsh: { installed: true },
      routeSupport: { kimi: { ok: false }, codex: { ok: true } },
    } as never);
    const { svc, sessions } = makeService();
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(svc.listRuns('t1')[0]!.items.every((i) => i.status === 'error' && i.error?.includes('引擎不可用'))).toBe(true);
    expect(sessions.forkToEngine).not.toHaveBeenCalled();
  });

  it('纯手动任务（无 crons 无 onceAt）save 合法且 tick 永不触发', () => {
    const { svc, sessions } = makeService();
    const saved = svc.save(task({ cron: '', crons: [], onceAt: undefined }));
    expect(saved[0]!.crons).toEqual([]);
    (svc as unknown as { tick(): void }).tick();
    expect(svc.listRuns()).toHaveLength(0);
    expect(sessions.prompt).not.toHaveBeenCalled();
  });

  it('绑定数不设限：串行/并行 60 个目标均全量保留（机器负载由并发窗口保护）', () => {
    const { svc } = makeService();
    const ids60 = Array.from({ length: 60 }, (_, i) => `s${i + 1}`);
    const bound = (t: CronTask): string[] => [t.sessionId, ...(t.sessionIds ?? [])].filter((x): x is string => !!x);

    const serial = svc.save(task({ serial: true, sessionIds: ids60 }));
    expect(bound(serial[0]!)).toHaveLength(60);

    const parallel = svc.save(task({ serial: undefined, sessionIds: ids60 }));
    expect(bound(parallel[0]!)).toHaveLength(60);
  });

  it('启动自愈中断 run：start() 阶段补发中断通知（含已完成计数）', () => {
    writeFileSync(
      join(state.dir, 'cron-runs.json'),
      JSON.stringify([
        {
          id: 'r-zombie',
          taskId: 't1',
          firedAt: 1,
          trigger: 'schedule',
          status: 'running',
          items: [
            { sessionId: 's1', status: 'done' },
            { sessionId: 's2', status: 'running' },
          ],
        },
      ]),
    );
    const { svc } = makeService({ notificationsError: true });
    svc.save(task({}));
    svc.start();
    expect(notifyMock).toHaveBeenCalledTimes(1);
    const arg = notifyMock.mock.calls[0]![0] as { title: string; body: string; kind: string; sessionId?: string };
    expect(arg.kind).toBe('error');
    expect(arg.title).toContain('批量');
    expect(arg.body).toContain('1/2');
    expect(arg.sessionId).toBe('s1');
    svc.stop();
  });

  it('台账持久化：上次退出时 running 的 zombie run 按中断自愈为 error', () => {
    writeFileSync(
      join(state.dir, 'cron-runs.json'),
      JSON.stringify([
        {
          id: 'r-zombie',
          taskId: 't1',
          firedAt: 1,
          trigger: 'schedule',
          status: 'running',
          items: [{ sessionId: 's1', status: 'running' }],
        },
      ]),
    );
    const { svc } = makeService();
    const runRec = svc.listRuns()[0]!;
    expect(runRec.status).toBe('error');
    expect(runRec.interrupted).toBe(true);
    expect(runRec.items[0]!.status).toBe('error');
    expect(runRec.endedAt).toBeTypeOf('number');
  });

  it('删除任务级联删其运行台账', async () => {
    const { svc } = makeService();
    svc.save(task({}));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    svc.delete('t1');
    expect(svc.listRuns()).toHaveLength(0);
  });

  it('执行中追加目标：串行轮到即跑，总数实时增长', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { svc, sessions } = makeService({
      metas: [meta('s1'), meta('s2'), meta('s3')],
      promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()),
    });
    svc.save(task({ serial: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items[0]?.status).toBe('running'));
    svc.save(task({ serial: true, sessionIds: ['s1', 's2', 's3'] }));
    expect(svc.listRuns('t1')[0]!.items).toHaveLength(3);
    expect(svc.listRuns('t1')[0]!.items[2]!.status).toBe('pending');
    release();
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(svc.listRuns('t1')[0]!.items.map((i) => i.status)).toEqual(['done', 'done', 'done']);
    expect(sessions.prompt).toHaveBeenCalledTimes(3);
  });

  it('执行中追加目标：并行下一轮 drain 捞起', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { svc, sessions } = makeService({
      metas: [meta('s1'), meta('s2'), meta('s3')],
      promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()),
    });
    svc.save(task({}));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items.find((i) => i.sessionId === 's1')?.status).toBe('running'));
    svc.save(task({ sessionIds: ['s1', 's2', 's3'] }));
    release();
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(svc.listRuns('t1')[0]!.items.map((i) => i.status)).toEqual(['done', 'done', 'done']);
    expect(sessions.prompt).toHaveBeenCalledTimes(3);
  });

  it('执行中移除目标：pending 项记 canceled（已从任务移除），在途项继续', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { svc } = makeService({ promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()) });
    svc.save(task({ serial: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items[0]?.status).toBe('running'));
    svc.save(task({ serial: true, sessionIds: ['s1'] }));
    const removed = svc.listRuns('t1')[0]!.items.find((i) => i.sessionId === 's2');
    expect(removed?.status).toBe('canceled');
    expect(removed?.error).toContain('已从任务移除');
    release();
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('partial'));
  });

  it('执行中保存同目标集：不重复追加；prompt 改动不影响当前 run（快照语义）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { svc, sessions } = makeService({ promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()) });
    svc.save(task({ serial: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items[0]?.status).toBe('running'));
    svc.save(task({ serial: true, prompt: '改 prompt' }));
    expect(svc.listRuns('t1')[0]!.items).toHaveLength(2);
    release();
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    // 后派发的 s2 仍用起跑时快照的 prompt，编辑下次触发才生效。
    expect(sessions.prompt).toHaveBeenNthCalledWith(2, 's2', '干活', undefined, undefined, undefined, 'auto');
  });

  it('stopOnError 中止后：执行中追加的 pending 项同样不再派发', async () => {
    let reject!: (e: Error) => void;
    const gate = new Promise<void>((_, rej) => {
      reject = rej;
    });
    const { svc, sessions } = makeService({
      metas: [meta('s1'), meta('s2'), meta('s3')],
      promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()),
    });
    svc.save(task({ sessionIds: ['s1', 's2'], serial: true, stopOnError: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items[0]?.status).toBe('running'));
    svc.save(task({ sessionIds: ['s1', 's2', 's3'], serial: true, stopOnError: true }));
    expect(svc.listRuns('t1')[0]!.items).toHaveLength(3);
    reject(new Error('boom'));
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(svc.listRuns('t1')[0]!.items.map((i) => i.status)).toEqual(['error', 'canceled', 'canceled']);
    expect(sessions.prompt).toHaveBeenCalledTimes(1);
  });

  it('执行中删除任务：收尾不崩、不回写任务字段、台账不复活', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { svc } = makeService({ promptImpl: (id) => (id === 's1' ? gate : Promise.resolve()) });
    svc.save(task({ serial: true }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.items[0]?.status).toBe('running'));
    svc.delete('t1');
    expect(svc.listRuns()).toHaveLength(0);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.list()).toHaveLength(0);
    expect(svc.listRuns()).toHaveLength(0);
  });
});
