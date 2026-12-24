import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, EngineEvent, EngineSwitchPlan, SessionMeta } from '@shared/types';
import type { EngineHandoverReceipt } from '../engine/SessionManager';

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
import { readEngineConfigs } from '../config/engineConfigs';
import { engineProbeStore } from '../config/engineProbeStore';
import { notifyWithSession } from '../notify';

const readEngineConfigsMock = vi.mocked(readEngineConfigs);
const notifyMock = vi.mocked(notifyWithSession);
const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-multi-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
  readEngineConfigsMock.mockClear();
  engineProbeStore.resetForTest();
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
  /** 切引擎预检的桩（缺省 undefined = 引擎窗口未知，计划按全量档走）。 */
  plan?: EngineSwitchPlan;
  /** 主进程交接瞬时回执的桩（缺省 undefined = 回执缺席 → 回落 plan 推算路径）。 */
  receipt?: EngineHandoverReceipt;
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
    planEngineSwitch: vi.fn(async () => opts?.plan),
    handoverReceipt: vi.fn(() => opts?.receipt),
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
    expect(sessions.enqueueCron).toHaveBeenCalledWith('s2', '干活', undefined, '批量', { manual: true });
    emit('s2', { type: 'turn.started', turnId: 2 } as EngineEvent);
    emit('s2', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' } as EngineEvent);
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
  });

  it('并行 busy + switchEngine 同引擎目标 → 不中途 setModel，将 modelId 与 effort 随 enqueueCron 延后到出队', async () => {
    const metas = [meta('s1'), { ...meta('s2'), engine: 'kimi' as const, modelId: 'old-model' }];
    const { svc, sessions, emit } = makeService({ metas, busy: (id) => id === 's2' });
    sessions.setModel = vi.fn(async () => undefined);
    svc.save(task({ switchEngine: 'kimi', modelId: 'kimi-k2', effort: 'high' }));
    svc.runNow('t1');
    await vi.waitFor(() =>
      expect(svc.listRuns('t1')[0]?.items.find((i) => i.sessionId === 's2')?.status).toBe('dispatching'),
    );
    expect(sessions.setModel).not.toHaveBeenCalled();
    expect(sessions.enqueueCron).toHaveBeenCalledWith('s2', '干活', undefined, '批量', {
      modelId: 'kimi-k2',
      effort: 'high',
      manual: true,
    });
    emit('s2', { type: 'turn.started', turnId: 3 } as EngineEvent);
    emit('s2', { type: 'turn.ended', turnId: 3, stopReason: 'end_turn' } as EngineEvent);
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

  it('switchEngine 同引擎会话 setModel 失败时记录 error 并阻断下发 prompt', async () => {
    const metas = [{ ...meta('s1'), engine: 'kimi' as const, modelId: 'old-model' }];
    const { svc, sessions } = makeService({ metas });
    sessions.setModel = vi.fn(async () => {
      throw new Error('unsupported model');
    });
    svc.save(task({ sessionIds: ['s1'], switchEngine: 'kimi', modelId: 'kimi-k2', effort: 'high' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    const run = svc.listRuns('t1')[0]!;
    expect(run.items[0]?.status).toBe('error');
    expect(run.items[0]?.error).toContain('kimi-k2');
    expect(run.items[0]?.error).toContain('unsupported model');
    expect(sessions.prompt).not.toHaveBeenCalled();
  });

  it('save 归一化 handover：已删除的 {recent:N} 落库前归一为 auto', () => {
    const { svc } = makeService();
    // 2026-09-27：{recent:N} 档已删除（整轮丢弃正文，与「最大可能保留信息」口径冲突）
    // → 旧任务文件里的该形状必须在 upsert 归一化处被归一为 auto，绝不落库为脏值。
    svc.save(task({ switchEngine: 'kimi', handover: { recent: 1e9 } as never }));
    expect(svc.list()[0]!.handover).toBeUndefined();
    // 非法字面量 → 缺省 auto（undefined），任务本身不丢。
    svc.save(task({ switchEngine: 'kimi', handover: 'bogus' as never }));
    expect(svc.list()[0]!.handover).toBeUndefined();
    expect(svc.list()).toHaveLength(1);
  });

  /** 交接记账的公共桩：假分支带 120 个汉字种子（按 0.9 token/汉字估算 = 108 tokens）。 */
  function handoverService(plan?: EngineSwitchPlan, receipt?: EngineHandoverReceipt) {
    const metas = [meta('s1'), meta('s2')];
    const svcBundle = makeService({ metas, plan, receipt });
    const branch = { ...meta('s1-fork'), engine: 'kimi' as const, contextSeed: '种'.repeat(120) };
    svcBundle.sessions.forkToEngine = vi.fn(
      async (id: string, _engine?: string, _opts?: { handover?: unknown }) =>
        id === 's1' ? branch : metas.find((m) => m.id === id),
    );
    // calls 元组按**声明**签名推断（桩对象里只声明 1 参），故显式放宽到 unknown[] 再取第 3 参。
    const handoverArgOf = (): unknown =>
      (vi.mocked(svcBundle.sessions.forkToEngine).mock.calls[0] as unknown[] | undefined)?.[2];
    const itemOf = (): NonNullable<ReturnType<typeof svcBundle.svc.listRuns>[0]>['items'][number] => {
      const items = svcBundle.svc.listRuns('t1')[0]!.items;
      // fork 成功 = 换了新 id；被闸门拦下 = 仍是 s1。
      return (items.find((i) => i.sessionId === 's1-fork') ?? items.find((i) => i.sessionId === 's1'))!;
    };
    return { ...svcBundle, branch, handoverArgOf, itemOf };
  }

  it('switchEngine auto 档（缺省）：全量装得下 → 全量档 + item.handover 记全量账', async () => {
    const { svc, sessions, handoverArgOf, itemOf } = handoverService({
      tier: 'ok',
      seedChars: 1_000,
      estTokens: 1_000,
      window: 200_000,
      turns: 4,
      targetModelId: 'kimi-k2',
    });
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    // 全量档不传 handover（缺省即全量）：入参形状与改造前一致。
    expect(handoverArgOf()).not.toHaveProperty('handover');
    // 第 4 参 needProseFit=false：cron 侧不消费「正文全留」档的取舍测算（台账读的是
    // handoverReceipt），降级档的取舍由 fork 内部按同一预算自算 —— 传 true 等于每个
    // item 白付一次整份序列化。
    expect(sessions.planEngineSwitch).toHaveBeenCalledWith('s1', 'kimi', { modelId: undefined, effort: undefined }, false);
    expect(itemOf().handover).toEqual({ mode: 'full', turns: 4, droppedTurns: 0, estTokens: 108, window: 200_000 });
  });

  it('switchEngine auto 档：全量 over → 降级「正文全留」，条目如实记账（正文一轮不丢）', async () => {
    const { svc, handoverArgOf, itemOf } = handoverService({
      tier: 'over',
      seedChars: 900_000,
      estTokens: 900_000,
      window: 200_000,
      turns: 9,
      targetModelId: 'kimi-k2',
      ratio: 4.5,
    });
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    // auto 的运行时不决策：降级到配置时已声明的缺省有损档（2026-09-27 起 = 正文全留，
    // 不再是整轮丢正文的「只带最近 N 轮」）。
    expect(handoverArgOf()).toMatchObject({ handover: { mode: 'keep-prose' } });
    // 该档不按轮数裁剪 → droppedTurns=0（丢的是工具输出原文，非本用例的桩回执可表；
    // 真账由 SessionManager 的 handoverReceipt 提供，见 engineSwitch 套件）。
    expect(itemOf().handover).toEqual({ mode: 'keep-prose', turns: 9, droppedTurns: 0, estTokens: 108, window: 200_000 });
  });

  it('switchEngine full-or-fail 档：全量 over → item 记 error 且不降级重试', async () => {
    const { svc, sessions, itemOf } = handoverService({
      tier: 'over',
      seedChars: 900_000,
      estTokens: 900_000,
      window: 200_000,
      turns: 9,
      targetModelId: 'kimi-k2',
      ratio: 4.5,
    });
    svc.save(task({ switchEngine: 'kimi', handover: 'full-or-fail' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(sessions.forkToEngine).not.toHaveBeenCalled(); // 完整性优先：不降级、不重试
    const item = itemOf();
    expect(item.status).toBe('error');
    expect(item.error).toContain('装不下目标窗口');
    expect(item.error).toContain('历史 9 轮');
    expect(item.error).toContain('≈900000 tokens');
    expect(item.error).toContain('≈200000 tokens');
    expect(item.handover).toBeUndefined();
  });

  it('switchEngine full-or-fail 档：窗口未知 + 超可投递上限 → 文案不含 undefined', async () => {
    // over 的第二支来源：窗口解析不到（antigravity 恒此态）但种子超绝对上限。
    // 此时 plan.window 为 undefined，旧文案会写出「窗口 ≈undefined tokens」。
    const { svc, sessions, itemOf } = handoverService({
      tier: 'over',
      seedChars: 1_500_000,
      estTokens: 1_500_000,
      window: undefined,
      turns: 12,
      targetModelId: 'agy-default',
    });
    svc.save(task({ switchEngine: 'kimi', handover: 'full-or-fail' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(sessions.forkToEngine).not.toHaveBeenCalled();
    const item = itemOf();
    expect(item.status).toBe('error');
    expect(item.error).toContain('无法投递');
    expect(item.error).toContain('窗口未知');
    expect(item.error).not.toContain('undefined');
    expect(item.handover).toBeUndefined();
  });

  it('switchEngine auto 档：nativeCapable=true 的 over 仍降级 keep-prose（cron 不看 nativeCapable）', async () => {
    // A5 的机械锚点：交互端 native over 放行后，无人值守的 auto 档必须仍按 tier
    // 降级（若有人把 CronService 判据改成 `over && !nativeCapable`，本用例即红）。
    const { svc, handoverArgOf } = handoverService({
      tier: 'over',
      seedChars: 900_000,
      estTokens: 900_000,
      window: 200_000,
      turns: 9,
      targetModelId: 'kimi-k2',
      ratio: 4.5,
      nativeCapable: true,
    });
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(handoverArgOf()).toMatchObject({ handover: { mode: 'keep-prose' } });
  });

  it('switchEngine full-or-fail 档：nativeCapable=true 的 over 仍 item error（不静默切）', async () => {
    const { svc, sessions, itemOf } = handoverService({
      tier: 'over',
      seedChars: 900_000,
      estTokens: 900_000,
      window: 200_000,
      turns: 9,
      targetModelId: 'kimi-k2',
      ratio: 4.5,
      nativeCapable: true,
    });
    svc.save(task({ switchEngine: 'kimi', handover: 'full-or-fail' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(sessions.forkToEngine).not.toHaveBeenCalled();
    expect(itemOf().error).toContain('装不下目标窗口');
  });

  it('switchEngine full-or-fail 档：预检失败（plan 缺席）→ item error，不按全量档硬切', async () => {
    // HEAD 时 SessionManager 硬闸会拒绝装不下的全量档，所以「plan 缺席按全量走」安全；
    // native over 放行后这条兜底消失，cron 必须自己兑现「装不下即失败」。
    const { svc, sessions, itemOf } = handoverService(undefined);
    svc.save(task({ switchEngine: 'kimi', handover: 'full-or-fail' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('error'));
    expect(sessions.forkToEngine).not.toHaveBeenCalled();
    expect(itemOf().error).toContain('无法测量');
  });

  it('switchEngine 历史 { recent: N } 旧档 → 归一化为 auto（装得下即全量，不写 handover）', async () => {
    const { svc, handoverArgOf, itemOf } = handoverService({
      tier: 'ok',
      seedChars: 100,
      estTokens: 100,
      window: 200_000,
      turns: 9,
      targetModelId: 'kimi-k2',
    });
    // 磁盘上的旧任务可能仍写着 `{recent:N}`（该档 2026-09-27 下线）：必须按 auto 处理 ——
    // 全量装得下就全量交接，而不是继续按 N 砍正文（信息量只多不少）。
    svc.save(task({ switchEngine: 'kimi', handover: { recent: 6 } as never }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(handoverArgOf()).not.toHaveProperty('handover');
    expect(itemOf().handover).toEqual({ mode: 'full', turns: 9, droppedTurns: 0, estTokens: 108, window: 200_000 });
  });

  it('switchEngine 预检缺席（窗口未知）→ 按全量档走，不误判 over，且不留半真交接账', async () => {
    const { svc, handoverArgOf, itemOf } = handoverService(undefined);
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(handoverArgOf()).not.toHaveProperty('handover');
    // 没有预检就没有「交接了几轮」可言：不记 handover —— 否则台账会出现
    // 「全量交接 0 轮 ≈X tokens」这种半真账（turns 是编的、estTokens 是真的）。
    expect(itemOf().handover).toBeUndefined();
  });

  it('switchEngine 原地换引擎（空白会话无历史可迁）→ 不记交接账', async () => {
    const metas = [meta('s1'), meta('s2')];
    const svcBundle = makeService({
      metas,
      plan: { tier: 'ok', seedChars: 0, estTokens: 0, window: 200_000, turns: 5, targetModelId: 'kimi-k2' },
    });
    // 原地换引擎：forkToEngine 返回同 id（空白会话路径），没有新会话可挂交接账。
    svcBundle.sessions.forkToEngine = vi.fn(async (id: string) => metas.find((m) => m.id === id));
    svcBundle.svc.save(task({ switchEngine: 'kimi' }));
    svcBundle.svc.runNow('t1');
    await vi.waitFor(() => expect(svcBundle.svc.listRuns('t1')[0]?.status).toBe('done'));
    const items = svcBundle.svc.listRuns('t1')[0]!.items;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.handover === undefined)).toBe(true);
  });

  it('★ 优先用主进程交接回执记账：truncated 如实落账（plan 推算不出这一项）', async () => {
    // keep-prose：回执说实带 9 轮 / 整轮省略 4 轮 / **轮内另有硬截断** + 工具输出取舍真账
    //（plan 推算给不出 truncated，更给不出 kept/droppedToolOutputs）。
    const { svc, sessions, itemOf } = handoverService(
      { tier: 'ok', seedChars: 100, estTokens: 100, window: 200_000, turns: 9, targetModelId: 'kimi-k2' },
      { mode: 'keep-prose', turns: 9, droppedTurns: 4, truncated: true, seedChars: 900, native: false, keptToolOutputs: 12, droppedToolOutputs: 30, keptSubagentOutputs: 2 },
    );
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(sessions.handoverReceipt).toHaveBeenCalledWith('s1-fork');
    expect(itemOf().handover).toEqual({
      mode: 'keep-prose',
      turns: 9,
      droppedTurns: 4,
      keptToolOutputs: 12,
      droppedToolOutputs: 30,
      keptSubagentOutputs: 2,
      estTokens: 900, // 回执的真实种子长度，不是假分支 contextSeed 的 120
      truncated: true,
      window: 200_000, // 窗口仍取预检值（回执不含窗口）
    });
  });

  it('回执未截断 → truncated 显式落 false（台账自证「查过，没截断」）', async () => {
    const { svc, itemOf } = handoverService(
      { tier: 'ok', seedChars: 100, estTokens: 100, window: 200_000, turns: 9, targetModelId: 'kimi-k2' },
      { mode: 'full', turns: 9, droppedTurns: 0, truncated: false, seedChars: 321, native: false },
    );
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(itemOf().handover).toEqual({
      mode: 'full',
      turns: 9,
      droppedTurns: 0,
      estTokens: 321,
      truncated: false,
      window: 200_000,
    });
  });

  it('★ 原生档回执（native=true）→ 台账**不写 estTokens**，改写真值件数', async () => {
    // 原生档 seedChars 是落盘 JSONL 字符数（含 base64 图片，一张 4MB 截图 ≈ 5.6M 字符），
    // 按 1 token/字符 换算会得到「≈17,000,000 tokens vs 窗口 ≈200,000」这种自相矛盾的台账，
    // 故原生档一律不写 estTokens，改以件数如实披露。
    const { svc, itemOf } = handoverService(
      { tier: 'ok', seedChars: 100, estTokens: 100, window: 200_000, turns: 9, targetModelId: 'kimi-k2' },
      {
        mode: 'full',
        turns: 9,
        droppedTurns: 0,
        truncated: false,
        seedChars: 17_000_000,
        native: true,
        nativeStats: { toolCalls: 42, images: 3, imagesSkipped: 1 },
      },
    );
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    const h = itemOf().handover!;
    expect(h).toEqual({
      mode: 'full',
      turns: 9,
      droppedTurns: 0,
      truncated: false,
      native: true,
      toolCalls: 42,
      images: 3,
      imagesSkipped: 1,
      window: 200_000,
    });
    // 纪要：夸大数个数量级的 estTokens 一个字节都不许落账。
    expect('estTokens' in h).toBe(false);
  });

  it('原生档回执缺 nativeStats → 件数按 0 落账（消费端不必再兜 undefined）', async () => {
    const { svc, itemOf } = handoverService(
      { tier: 'ok', seedChars: 100, estTokens: 100, window: 200_000, turns: 9, targetModelId: 'kimi-k2' },
      { mode: 'keep-prose', turns: 9, droppedTurns: 7, truncated: true, seedChars: 6_000_000, native: true },
    );
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(itemOf().handover).toEqual({
      mode: 'keep-prose',
      turns: 9,
      droppedTurns: 7,
      truncated: true,
      native: true,
      toolCalls: 0,
      images: 0,
      imagesSkipped: 0,
      window: 200_000,
    });
  });

  it('文本档回执（native=false）仍写 estTokens —— 本次改动未波及', async () => {
    const { svc, itemOf } = handoverService(
      { tier: 'ok', seedChars: 100, estTokens: 100, window: 200_000, turns: 9, targetModelId: 'kimi-k2' },
      { mode: 'full', turns: 5, droppedTurns: 4, truncated: false, seedChars: 4_321, native: false },
    );
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    const h = itemOf().handover!;
    expect(h.estTokens).toBe(4_321);
    expect('native' in h).toBe(false);
  });

  it('回执缺席（旧路径）→ 回落 plan 推算，且不带 truncated 字段', async () => {
    const { svc, sessions, itemOf } = handoverService({
      tier: 'ok',
      seedChars: 1_000,
      estTokens: 1_000,
      window: 200_000,
      turns: 4,
      targetModelId: 'kimi-k2',
    });
    svc.save(task({ switchEngine: 'kimi' }));
    svc.runNow('t1');
    await vi.waitFor(() => expect(svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(sessions.handoverReceipt).toHaveBeenCalledWith('s1-fork');
    const h = itemOf().handover!;
    expect(h).toEqual({ mode: 'full', turns: 4, droppedTurns: 0, estTokens: 108, window: 200_000 });
    // 兜底路径算不出轮内截断 → 不写该字段（写 false 会谎称「查过」）。
    expect('truncated' in h).toBe(false);
  });

  it('回执只认新会话 id：原地换引擎（id 未变）不查回执、不记账', async () => {
    const metas = [meta('s1'), meta('s2')];
    const svcBundle = makeService({
      metas,
      plan: { tier: 'ok', seedChars: 0, estTokens: 0, window: 200_000, turns: 5, targetModelId: 'kimi-k2' },
      receipt: { mode: 'full', turns: 5, droppedTurns: 0, truncated: false, seedChars: 0, native: false },
    });
    svcBundle.sessions.forkToEngine = vi.fn(async (id: string) => metas.find((m) => m.id === id));
    svcBundle.svc.save(task({ switchEngine: 'kimi' }));
    svcBundle.svc.runNow('t1');
    await vi.waitFor(() => expect(svcBundle.svc.listRuns('t1')[0]?.status).toBe('done'));
    expect(svcBundle.sessions.handoverReceipt).not.toHaveBeenCalled();
    expect(svcBundle.svc.listRuns('t1')[0]!.items.every((i) => i.handover === undefined)).toBe(true);
  });

  it('switchEngine 引擎不可用 → item 记 error（原因注明），run 不崩', async () => {
    readEngineConfigsMock.mockResolvedValueOnce({
      kimi: { exists: false },
      codex: { exists: true },
      opencode: { installed: true },
      // ⚠ 夹具必须带 omp 段：`availabilityFromSnap` / `probeEngineUsable` 逐引擎读快照
      'omp': { installed: true },
      claude: { installed: true },
      dsh: { installed: true },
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

  it('多目标定时触发：空闲目标直发 origin=cron、忙碌目标 enqueueCron 不带 manual:true；手动失败重跑走 origin=auto', async () => {
    const { svc, sessions, emit } = makeService({ busy: (id) => id === 's2' });
    svc.save(task({ id: 't-sched', onceAt: Date.now() - 1_000, onceAfter: 'disable' }));
    (svc as unknown as { tick(): void }).tick();
    await vi.waitFor(() => expect(sessions.prompt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(sessions.enqueueCron).toHaveBeenCalledTimes(1));

    expect(sessions.prompt).toHaveBeenCalledWith('s1', '干活', undefined, undefined, undefined, 'cron');
    expect(sessions.enqueueCron).toHaveBeenCalledWith('s2', '干活', undefined, '批量');

    emit('s2', { type: 'turn.started', turnId: 4 } as EngineEvent);
    emit('s2', { type: 'turn.ended', turnId: 4, stopReason: 'end_turn' } as EngineEvent);
    await vi.waitFor(() => expect(svc.listRuns('t-sched')[0]?.status).toBe('done'));

    // 手动针对单个目标重跑：trigger=manual → origin='auto'
    sessions.prompt.mockClear();
    svc.runNow('t-sched', ['s1']);
    await vi.waitFor(() => expect(sessions.prompt).toHaveBeenCalledTimes(1));
    expect(sessions.prompt).toHaveBeenCalledWith('s1', '干活', undefined, undefined, undefined, 'auto');
  });

  it('无头自动任务新建 Antigravity 会话时显式开启开局账号调度（scheduleAntigravitySlot: true）', async () => {
    const agyMeta = { ...meta('s-agy-cron'), engine: 'antigravity' as const, modelId: 'claude-opus-4-6' };
    const { svc, sessions } = makeService({ metas: [agyMeta] });
    sessions.create.mockResolvedValueOnce(agyMeta);
    svc.save(
      task({
        id: 't-agy-headless',
        name: 'Agy 无头任务',
        engine: 'antigravity',
        modelId: 'claude-opus-4-6',
        sessionIds: undefined,
        sessionId: undefined,
      }),
    );
    svc.runNow('t-agy-headless');
    await vi.waitFor(() => expect(sessions.create).toHaveBeenCalledTimes(1));
    expect(sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: 'antigravity',
        modelId: 'claude-opus-4-6',
        scheduleAntigravitySlot: true,
      }),
    );
  });

  it('绑定同引擎定时任务即使 meta.modelId 已等于 task.modelId，也必须调用 rehomeAntigravitySlotForModel 以避开降级槽', async () => {
    const agyMeta = {
      ...meta('s-agy-bound'),
      engine: 'antigravity' as const,
      modelId: 'claude-opus-4-6',
      antigravityAccountSlot: 1,
    };
    const { svc, sessions } = makeService({ metas: [agyMeta] });
    const rehomeSpy = vi.fn(async () => true);
    (sessions as Record<string, unknown>).rehomeAntigravitySlotForModel = rehomeSpy;
    svc.save(
      task({
        id: 't-agy-rehome-same-model',
        name: '同模型换槽',
        switchEngine: 'antigravity',
        modelId: 'claude-opus-4-6',
        effort: 'xhigh',
        sessionIds: ['s-agy-bound'],
      }),
    );
    svc.runNow('t-agy-rehome-same-model');
    await vi.waitFor(() => expect(svc.listRuns('t-agy-rehome-same-model')[0]?.status).toBe('done'));
    expect(rehomeSpy).toHaveBeenCalledWith('s-agy-bound', 'claude-opus-4-6', 'xhigh');
    expect(sessions.setModel).not.toHaveBeenCalled();
  });
});
