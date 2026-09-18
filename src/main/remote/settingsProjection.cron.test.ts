import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { CronTask, SessionMeta } from '@shared/types';

vi.mock('electron', () => ({ app: { getPath: () => join(tmpdir(), 'cs-projection-test') } }));

import { toRemoteCronTask } from './settingsProjection';

function meta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: id,
    cwd: 'C:/repo',
    chatMode: 'chat',
    modelId: 'm',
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
    prompt: '整理今天的活动',
    engine: 'codex',
    cwd: 'C:/repo',
    enabled: true,
    createdAt: 1,
    sessionId: 's1',
    ...over,
  };
}

describe('toRemoteCronTask', () => {
  it('passes unbound tasks through', () => {
    expect(toRemoteCronTask(task({ sessionId: undefined }), [])).toBeDefined();
  });

  it('passes tasks bound to a visible session', () => {
    expect(toRemoteCronTask(task({ sessionId: 's1' }), [meta('s1')])).toBeDefined();
  });

  // 回归：绑定会话全部归档的任务必须放行（此前被整任务过滤导致手机端列表空，
  // 而桌面 ScheduledView 正常展示），并透出 pausedByArchive 暂停标记。
  it('keeps tasks whose bound sessions are all archived, surfacing pausedByArchive', () => {
    const out = toRemoteCronTask(task({ sessionId: 's1', sessionIds: ['s2'], enabled: false, pausedByArchive: true }), [
      meta('s1', { archived: true }),
      meta('s2', { archived: true }),
    ]);
    expect(out).toBeDefined();
    expect(out?.pausedByArchive).toBe(true);
  });

  // 绑定会话已删除：桌面照常展示（触发时兜底降级为独立任务），手机端同口径放行。
  it('keeps tasks whose bound session was deleted', () => {
    expect(toRemoteCronTask(task({ sessionId: 'gone' }), [])).toBeDefined();
  });

  it('drops tasks bound only to sidechat branches', () => {
    expect(toRemoteCronTask(task({ sessionId: 's1' }), [meta('s1', { sidechat: true })])).toBeUndefined();
  });

  it('drops tasks bound only to race role sessions', () => {
    expect(toRemoteCronTask(task({ sessionId: 's1' }), [meta('s1', { raceId: 'r1' })])).toBeUndefined();
  });

  it('keeps multi-bound tasks when any target is reachable', () => {
    const out = toRemoteCronTask(task({ sessionId: 's1', sessionIds: ['s2'] }), [
      meta('s1', { archived: true }),
      meta('s2', { raceId: 'r1' }),
    ]);
    expect(out).toBeDefined();
  });

  it('strips lastSessionId when it is not remote-visible', () => {
    const out = toRemoteCronTask(task({ sessionId: 's1', lastSessionId: 's1' }), [meta('s1', { archived: true })]);
    expect(out?.lastSessionId).toBeUndefined();
  });
});
