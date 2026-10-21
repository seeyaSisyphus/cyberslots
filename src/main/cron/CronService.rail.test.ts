import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../titleGen', () => ({ generateTitle: vi.fn(async () => '') }));

import { CronService } from './CronService';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-rail-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function meta(id: string, engine: SessionMeta['engine'], cwd: string, modelId: string): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd,
    chatMode: 'chat',
    modelId,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
  };
}

/** 任务夹具：默认绑定源会话 s1（codex）。 */
function task(over: Partial<CronTask>): CronTask {
  return {
    id: 't1',
    name: '日报',
    cron: '0 9 * * *',
    prompt: '整理今天的活动',
    engine: 'codex',
    cwd: 'C:/repo',
    enabled: true,
    createdAt: 1,
    sessionId: 's1',
    ...over,
  };
}

function makeService() {
  const metas = [meta('s1', 'codex', 'C:/repo', 'gpt-5'), meta('s2', 'omp-rpc', 'C:/other', 'omp-fast')];
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => false),
    hasSession: vi.fn(() => true),
    isSessionBusy: vi.fn(() => false),
    enqueueCron: vi.fn(),
    announceUser: vi.fn(),
    prompt: vi.fn(async () => undefined),
    create: vi.fn(async () => metas[0]),
    rename: vi.fn(),
  };
  const settings = {
    get: vi.fn(() => ({ titleGen: { mode: 'program' }, notifications: { taskComplete: false, error: false } })),
  };
  const svc = new CronService(sessions as never, settings as never);
  return { svc, sessions, settings };
}

describe('CronService.migrateToSession（rail 表态的原子批处理）', () => {
  it('move：改绑到目标会话并同步兜底字段', () => {
    const { svc } = makeService();
    svc.save(task({}));
    const r = svc.migrateToSession('s1', 's2', 'move', ['t1']);
    expect(r.applied).toEqual(['t1']);
    expect(r.skipped).toEqual([]);
    const moved = svc.list().find((t) => t.id === 't1')!;
    expect(moved.sessionId).toBe('s2');
    // 绑定会话将来被删时的兜底字段要跟着目标会话（否则会以旧引擎复活）
    expect(moved.engine).toBe('omp-rpc');
    expect(moved.cwd).toBe('C:/other');
    expect(moved.modelId).toBe('omp-fast');
  });

  it('copy：新 id + 源任务保留；一次性任务不复制', () => {
    const { svc } = makeService();
    svc.save(task({}));
    const copied = svc.migrateToSession('s1', 's2', 'copy', ['t1']);
    expect(copied.applied).toHaveLength(1);
    expect(copied.applied[0]).not.toBe('t1');
    const all = svc.list();
    expect(all.filter((t) => t.sessionId === 's1')).toHaveLength(1);
    expect(all.filter((t) => t.sessionId === 's2')).toHaveLength(1);

    svc.save(task({ id: 't2', name: '上线提醒', cron: '', onceAt: Date.now() + 3_600_000 }));
    const once = svc.migrateToSession('s1', 's2', 'copy', ['t2']);
    expect(once.applied).toEqual([]);
    expect(once.skipped).toEqual([{ id: 't2', reason: 'onceCopy' }]);
  });

  it('归属校验：已被别的分支取走 / 已删除的任务直接出局（先到先得）', () => {
    const { svc } = makeService();
    svc.save(task({}));
    // 模拟另一个分支先表态：任务已改绑到 s2
    svc.save(task({ sessionId: 's2' }));
    const r = svc.migrateToSession('s1', 's2', 'move', ['t1']);
    expect(r.applied).toEqual([]);
    expect(r.skipped).toEqual([{ id: 't1', reason: 'notBound' }]);
    expect(svc.list().find((t) => t.id === 't1')!.sessionId).toBe('s2');

    const gone = svc.migrateToSession('s1', 's2', 'move', ['t-missing']);
    expect(gone.skipped).toEqual([{ id: 't-missing', reason: 'missing' }]);
  });

  it('执行中被 save 替换 → 收尾回查当前对象（一次性任务不会残留可触发）', async () => {
    vi.useFakeTimers();
    try {
      const { svc, sessions } = makeService();
      svc.save(task({ id: 't-once', name: '上线提醒', cron: '', onceAt: Date.now() - 1_000 }));
      // 引擎 prompt 在途时用户改了这条任务：save 会替换数组里的对象。旧实现把
      // enabled=false 写到被替换掉的旧对象上 → 任务仍可触发（迁移后会再跑一次）。
      sessions.prompt = vi.fn(async () => {
        const cur = svc.list().find((t) => t.id === 't-once')!;
        svc.save({ ...cur, prompt: '改过的内容' });
      });
      svc.start();
      await vi.advanceTimersByTimeAsync(20_000);
      svc.stop();
      const after = svc.list().find((t) => t.id === 't-once')!;
      expect(after.prompt).toBe('改过的内容');
      expect(after.enabled).toBe(false);
      expect(after.lastRunAt).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('move / copy：归档暂停的任务迁入未归档会话 → 恢复调度；用户自行关闭的保持关闭', () => {
    const { svc, sessions } = makeService();
    svc.save(task({}));
    // 源会话归档 → 任务被自动暂停并打上 pausedByArchive 标记
    sessions.isArchived = vi.fn((id?: string) => id === 's1') as unknown as typeof sessions.isArchived;
    svc.setSessionArchived('s1', true);
    expect(svc.list().find((t) => t.id === 't1')!.enabled).toBe(false);
    // 用户自行关闭的任务：迁移不应替用户重新打开
    svc.save(task({ id: 't2', name: '手动关掉的', enabled: false }));

    sessions.isArchived = vi.fn(() => false);
    const moved = svc.migrateToSession('s1', 's2', 'move', ['t1', 't2']);
    expect(moved.applied).toEqual(['t1', 't2']);
    const restored = svc.list().find((t) => t.id === 't1')!;
    expect(restored.enabled).toBe(true);
    expect(restored.pausedByArchive).toBeUndefined();
    expect(svc.list().find((t) => t.id === 't2')!.enabled).toBe(false);

    // copy 同口径：归档暂停的任务复制到未归档会话 → 副本可直接跑
    const second = makeService();
    second.svc.save(task({}));
    second.sessions.isArchived = vi.fn((id?: string) => id === 's1') as unknown as typeof second.sessions.isArchived;
    second.svc.setSessionArchived('s1', true);
    const copied = second.svc.migrateToSession('s1', 's2', 'copy', ['t1']);
    const copy = second.svc.list().find((t) => t.id === copied.applied[0])!;
    expect(copy.enabled).toBe(true);
    expect(copy.sessionId).toBe('s2');
    // 源任务保持归档暂停态（只有副本随新会话恢复调度）
    expect(second.svc.list().find((t) => t.id === 't1')!.enabled).toBe(false);
  });

});

describe('CronService 存量引擎迁移（omp → omp-rpc）', () => {
  it('旧 tasks.json 的 engine/switchEngine=omp 在 load 时归一为 omp-rpc 并落盘', () => {
    const legacy = task({
      id: 't-legacy',
      engine: 'omp' as never,
      switchEngine: 'omp' as never,
      sessionId: undefined,
      sessionIds: undefined,
      crons: [],
      cron: '',
    });
    writeFileSync(join(state.dir, 'cron-tasks.json'), JSON.stringify([legacy]), 'utf8');
    const { svc } = makeService();
    const loaded = svc.list().find((t) => t.id === 't-legacy')!;
    expect(loaded.engine).toBe('omp-rpc');
    expect(loaded.switchEngine).toBe('omp-rpc');
    // 迁移立即落盘（幂等）：磁盘上不再留已移除的引擎名
    const onDisk = JSON.parse(readFileSync(join(state.dir, 'cron-tasks.json'), 'utf8')) as CronTask[];
    expect(onDisk[0]!.engine).toBe('omp-rpc');
    expect(onDisk[0]!.switchEngine).toBe('omp-rpc');
  });

  it('旧 engine=omp 的独立任务触发时 create 收到 omp-rpc（不再「未知引擎」）', async () => {
    const legacy = task({
      id: 't-legacy',
      engine: 'omp' as never,
      sessionId: undefined,
      sessionIds: undefined,
      crons: [],
      cron: '',
    });
    writeFileSync(join(state.dir, 'cron-tasks.json'), JSON.stringify([legacy]), 'utf8');
    const { svc, sessions } = makeService();
    svc.runNow('t-legacy');
    await vi.waitFor(() => expect(sessions.create).toHaveBeenCalledTimes(1));
    expect(sessions.create).toHaveBeenCalledWith(expect.objectContaining({ engine: 'omp-rpc' }));
  });

  it('upsert 拒绝非法 engine（不静默跑错引擎）；omp 写入同样归一', () => {
    const { svc } = makeService();
    expect(() => svc.save(task({ id: 'bad', engine: 'bogus' as never }))).toThrow(/未知引擎|Unknown engine/);
    const saved = svc.save(task({ id: 'ok', engine: 'omp' as never }));
    expect(saved.find((t) => t.id === 'ok')!.engine).toBe('omp-rpc');
  });
});
