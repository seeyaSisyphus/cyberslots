import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronRailDecision, CronRailState, CronTask, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { CronMigrateOutcome } from './CronService';
import { actCronRail, attachCronRail } from './rail';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-rail-act-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function meta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: 'C:/repo',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function task(over: Partial<CronTask>): CronTask {
  return {
    id: 't1',
    name: '日报',
    cron: '0 9 * * *',
    prompt: '整理今天的动态',
    engine: 'codex',
    cwd: 'C:/repo',
    enabled: true,
    createdAt: 1,
    sessionId: 's-src',
    ...over,
  };
}

/** sessions 桩：list 返回真身数组（setCronRail / resolveCronRail 直接改写，模拟主进程台账）。 */
function makeSessions(metas: SessionMeta[]) {
  return {
    list: vi.fn(() => metas),
    setCronRail: vi.fn((id: string, rail: CronRailState) => {
      const m = metas.find((x) => x.id === id);
      if (m) m.cronRail = rail;
    }),
    resolveCronRail: vi.fn((id: string, decision: CronRailDecision) => {
      const m = metas.find((x) => x.id === id);
      if (m?.cronRail) m.cronRail = { ...m.cronRail, decision, at: 2 };
    }),
  };
}

/** cron 桩：list / boundTaskIds 读真身数组，migrateToSession 由用例注入行为。 */
function makeCron(tasks: CronTask[]) {
  return {
    list: vi.fn(() => tasks),
    boundTaskIds: vi.fn((sid: string) => tasks.filter((t) => t.sessionId === sid).map((t) => t.id)),
    migrateToSession: vi.fn(
      (_from: string, _to: string, _mode: 'move' | 'copy', _ids: string[]): CronMigrateOutcome => ({
        applied: [],
        skipped: [],
      }),
    ),
  };
}

describe('attachCronRail（fork / 切引擎挂 rail 的边界）', () => {
  it('源会话有绑定任务 → 子会话写入当时的任务 id 快照', () => {
    const child = meta('s-child');
    const sessions = makeSessions([meta('s-src'), child]);
    const cron = makeCron([task({ id: 't1' }), task({ id: 't2' }), task({ id: 't9', sessionId: 's-other' })]);
    attachCronRail(sessions as never, cron as never, child, 's-src');
    expect(sessions.setCronRail).toHaveBeenCalledWith('s-child', { from: 's-src', taskIds: ['t1', 't2'] });
  });

  it('源会话无任务 / 原地换引擎 / sidechat 临时分支 → 不挂 rail', () => {
    const sessions = makeSessions([meta('s-src')]);
    const cron = makeCron([task({})]);
    attachCronRail(sessions as never, cron as never, meta('s-src'), 's-src'); // 原地换引擎：同 id
    attachCronRail(sessions as never, cron as never, meta('s-side', { sidechat: true }), 's-src');
    const empty = makeCron([]);
    attachCronRail(sessions as never, empty as never, meta('s-child2'), 's-src');
    expect(sessions.setCronRail).not.toHaveBeenCalled();
  });
});

describe('actCronRail（表态 → 迁移 → 落定）', () => {
  const withRail = (over: Partial<CronRailState> = {}, childOver: Partial<SessionMeta> = {}) => {
    const child = meta('s-child', { cronRail: { from: 's-src', taskIds: ['t1', 't2'], ...over }, ...childOver });
    const sessions = makeSessions([meta('s-src'), child]);
    const tasks = [task({ id: 't1' }), task({ id: 't2' })];
    return { child, sessions, tasks, cron: makeCron(tasks) };
  };

  it('keep：不动任务，直接落定', () => {
    const { sessions, cron } = withRail();
    const r = actCronRail(sessions as never, cron as never, 's-child', 'keep');
    expect(cron.migrateToSession).not.toHaveBeenCalled();
    expect(r.resolved).toBe(true);
    expect(r.remaining).toEqual(['t1', 't2']);
    expect(sessions.resolveCronRail).toHaveBeenCalledWith('s-child', 'keep');
  });

  it('move：任务被别的分支取走的本轮出局，源会话清空即落定', () => {
    const { sessions, cron, tasks } = withRail();
    // t2 已被别的分支先到先得
    tasks[1]!.sessionId = 's-other';
    cron.migrateToSession.mockImplementation((_from: string, to: string, _mode: string, ids: string[]) => {
      const applied: string[] = [];
      for (const id of ids) {
        const t = tasks.find((x) => x.id === id)!;
        if (t.sessionId !== 's-src') continue;
        t.sessionId = to;
        applied.push(id);
      }
      return { applied, skipped: [] };
    });
    const r = actCronRail(sessions as never, cron as never, 's-child', 'move');
    expect(r.applied).toEqual(['t1']);
    expect(r.remaining).toEqual([]);
    expect(r.resolved).toBe(true);
    expect(sessions.resolveCronRail).toHaveBeenCalled();
  });

  it('move：有任务正在触发被跳过 → 保留 rail 不落定（下次再处理）', () => {
    const { sessions, cron, tasks } = withRail();
    cron.migrateToSession.mockImplementation(() => {
      tasks[0]!.sessionId = 's-child';
      return { applied: ['t1'], skipped: [{ id: 't2', reason: 'running' }] };
    });
    const r = actCronRail(sessions as never, cron as never, 's-child', 'move');
    expect(r.remaining).toEqual(['t2']);
    expect(r.resolved).toBe(false);
    expect(sessions.resolveCronRail).not.toHaveBeenCalled();
  });

  it('copy：源会话保留任务；只有「想复制却没复制成」才保留 rail', () => {
    // running 跳过 → 保留
    const running = withRail();
    running.cron.migrateToSession.mockReturnValue({ applied: [], skipped: [{ id: 't1', reason: 'running' }] });
    expect(actCronRail(running.sessions as never, running.cron as never, 's-child', 'copy').resolved).toBe(false);

    // 任务已被别的分支取走 → 无需重试，直接落定
    const taken = withRail();
    taken.cron.migrateToSession.mockReturnValue({ applied: [], skipped: [{ id: 't1', reason: 'notBound' }] });
    const r = actCronRail(taken.sessions as never, taken.cron as never, 's-child', 'copy');
    expect(r.resolved).toBe(true);
    expect(taken.sessions.resolveCronRail).toHaveBeenCalledWith('s-child', 'copy');
  });

  it('已表态 / 无 rail / 会话不存在 → 幂等 no-op', () => {
    const decided = withRail({ decision: 'keep', at: 1 });
    const r1 = actCronRail(decided.sessions as never, decided.cron as never, 's-child', 'move');
    expect(r1.resolved).toBe(true);
    expect(decided.cron.migrateToSession).not.toHaveBeenCalled();

    const plain = withRail({}, { cronRail: undefined });
    const r2 = actCronRail(plain.sessions as never, plain.cron as never, 's-child', 'move');
    expect(r2.resolved).toBe(true);
    expect(plain.cron.migrateToSession).not.toHaveBeenCalled();

    const r3 = actCronRail(plain.sessions as never, plain.cron as never, 's-missing', 'move');
    expect(r3).toEqual({ applied: [], skipped: [], remaining: [], resolved: true });
  });
});
