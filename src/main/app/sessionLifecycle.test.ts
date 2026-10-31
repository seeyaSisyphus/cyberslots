/**
 * SessionLifecycleService — 归档 / 删除级联单测。
 *
 * 桌面 IPC 与手机 RPC 现在共用这一份实现：这里的顺序断言就是双端的唯一口径
 * （cron 失败不得先消费通知、delete 任一步异常不得吞成成功）。
 */

import { describe, expect, it, vi } from 'vitest';
import type { SessionManager } from '../engine/SessionManager';
import type { CronService } from '../cron/CronService';
import type { RaceManager } from '../race/RaceManager';
import type { NotificationCenter } from '../notify/NotificationCenter';
import { SessionLifecycleService } from './sessionLifecycle';

/** 依赖只记录调用顺序与入参；service 本体必须真实执行。 */
function harness(opts: { withRace?: boolean } = {}) {
  const calls: string[] = [];
  const sessions = {
    setArchived: vi.fn((id: string, archived: boolean) => {
      calls.push(`sessions.setArchived(${id}, ${archived})`);
    }),
    delete: vi.fn(async (id: string, o?: { worktreeForce?: boolean }) => {
      calls.push(`sessions.delete(${id}, ${o?.worktreeForce ?? 'undefined'})`);
    }),
  };
  const cron = {
    setSessionArchived: vi.fn((id: string, archived: boolean) => {
      calls.push(`cron.setSessionArchived(${id}, ${archived})`);
    }),
    deleteBySession: vi.fn((id: string) => {
      calls.push(`cron.deleteBySession(${id})`);
    }),
  };
  const notifications = {
    markReadForSession: vi.fn((id: string) => {
      calls.push(`notifications.markReadForSession(${id})`);
    }),
  };
  const race = {
    onSessionDeleted: vi.fn((id: string) => {
      calls.push(`race.onSessionDeleted(${id})`);
    }),
  };
  const service = new SessionLifecycleService({
    sessions: sessions as unknown as SessionManager,
    cron: cron as unknown as CronService,
    ...(opts.withRace === false ? {} : { race: race as unknown as RaceManager }),
    notifications: notifications as unknown as NotificationCenter,
  });
  return { service, calls, sessions, cron, notifications, race };
}

describe('SessionLifecycleService.archive', () => {
  it('归档顺序：会话 → 定时任务 → 通知置已读', () => {
    const { service, calls, sessions, cron, notifications } = harness();
    service.archive('s1', true);

    expect(calls).toEqual([
      'sessions.setArchived(s1, true)',
      'cron.setSessionArchived(s1, true)',
      'notifications.markReadForSession(s1)',
    ]);
    expect(sessions.setArchived).toHaveBeenCalledWith('s1', true);
    expect(cron.setSessionArchived).toHaveBeenCalledWith('s1', true);
    expect(notifications.markReadForSession).toHaveBeenCalledWith('s1');
  });

  it('还原不消费通知：只恢复会话与定时任务调度', () => {
    const { service, calls, notifications } = harness();
    service.archive('s1', false);

    expect(calls).toEqual(['sessions.setArchived(s1, false)', 'cron.setSessionArchived(s1, false)']);
    expect(notifications.markReadForSession).not.toHaveBeenCalled();
  });

  it('cron 失败原样上抛，且不消费通知（不能出现「已读但任务仍悬着」）', () => {
    const { service, notifications, cron } = harness();
    cron.setSessionArchived.mockImplementation(() => {
      throw new Error('cron down');
    });

    expect(() => service.archive('s1', true)).toThrow('cron down');
    expect(notifications.markReadForSession).not.toHaveBeenCalled();
  });

  it('会话落库失败即中断：定时任务与通知都不动', () => {
    const { service, sessions, cron, notifications } = harness();
    sessions.setArchived.mockImplementation(() => {
      throw new Error('persist failed');
    });

    expect(() => service.archive('s1', true)).toThrow('persist failed');
    expect(cron.setSessionArchived).not.toHaveBeenCalled();
    expect(notifications.markReadForSession).not.toHaveBeenCalled();
  });
});

describe('SessionLifecycleService.delete', () => {
  it('删除级联顺序：通知 → 定时任务 → 赛马标记 → 会话本体', async () => {
    const { service, calls, sessions } = harness();
    await service.delete('s1');

    expect(calls).toEqual([
      'notifications.markReadForSession(s1)',
      'cron.deleteBySession(s1)',
      'race.onSessionDeleted(s1)',
      'sessions.delete(s1, undefined)',
    ]);
    // 远程/桌面不传 opts 时保持 undefined（SessionManager 走默认的未合流拦截）。
    expect(sessions.delete).toHaveBeenCalledWith('s1', undefined);
  });

  it('worktreeForce 原样透传给 SessionManager.delete', async () => {
    const { service, sessions } = harness();
    await service.delete('s1', { worktreeForce: true });
    expect(sessions.delete).toHaveBeenCalledWith('s1', { worktreeForce: true });
  });

  it('race 缺省（手机容错构造）时其余级联照常执行', async () => {
    const { service, calls, race } = harness({ withRace: false });
    await service.delete('s1');

    expect(calls).toEqual([
      'notifications.markReadForSession(s1)',
      'cron.deleteBySession(s1)',
      'sessions.delete(s1, undefined)',
    ]);
    expect(race.onSessionDeleted).not.toHaveBeenCalled();
  });

  it('前置级联抛错：后续步骤不执行，Promise 拒绝而非假成功', async () => {
    const { service, notifications, cron, sessions } = harness();
    notifications.markReadForSession.mockImplementation(() => {
      throw new Error('notify down');
    });

    await expect(service.delete('s1')).rejects.toThrow('notify down');
    expect(cron.deleteBySession).not.toHaveBeenCalled();
    expect(sessions.delete).not.toHaveBeenCalled();
  });

  it('会话本体删除失败：Promise 拒绝，绝不吞成成功', async () => {
    const { service, sessions, notifications, cron, race } = harness();
    sessions.delete.mockImplementation(async () => {
      throw new Error('worktree not merged');
    });

    await expect(service.delete('s1')).rejects.toThrow('worktree not merged');
    // 级联已执行到删除本体（与迁移前的部分执行语义一致），只是结果如实报错。
    expect(notifications.markReadForSession).toHaveBeenCalledWith('s1');
    expect(cron.deleteBySession).toHaveBeenCalledWith('s1');
    expect(race.onSessionDeleted).toHaveBeenCalledWith('s1');
  });
});
