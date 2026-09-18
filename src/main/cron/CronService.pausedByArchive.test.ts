import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  state.dir = mkdtempSync(join(tmpdir(), 'cron-paused-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  dirs.push(state.dir);
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function meta(id: string): SessionMeta {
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

function makeService(isArchived: boolean) {
  const metas = [meta('s1')];
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => isArchived),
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

describe('CronService.save — pausedByArchive 标记保留', () => {
  // 回归：手机端 cron.save 白名单重建任务对象（不含 pausedByArchive），编辑归档
  // 暂停任务时必须继承旧标记，否则还原归档后无法自动恢复调度。
  it('重建对象缺字段时继承旧值（手机 RPC 白名单路径）', () => {
    const { svc } = makeService(true);
    svc.save(task({ enabled: false, pausedByArchive: true }));
    const rebuilt = task({ enabled: true });
    delete (rebuilt as Partial<CronTask>).pausedByArchive;
    svc.save(rebuilt);
    const cur = svc.list().find((t) => t.id === 't1')!;
    expect(cur.pausedByArchive).toBe(true);
    // 全绑定归档：无论传入什么，调度开关强制关闭
    expect(cur.enabled).toBe(false);
  });

  it('调用方显式携带时尊重传入值（桌面全量回传路径）', () => {
    const { svc } = makeService(false);
    svc.save(task({}));
    expect(svc.list()[0]!.pausedByArchive).toBeUndefined();
    svc.save(task({ enabled: false, pausedByArchive: true }));
    expect(svc.list()[0]!.pausedByArchive).toBe(true);
  });

  it('归档暂停 → 手机端编辑（白名单重建）→ 还原归档：调度自动恢复', () => {
    const { svc, sessions } = makeService(false);
    svc.save(task({}));
    // 会话归档 → 任务自动暂停并打标（save 时全归档会强制 enabled=false，须先存后归档）
    sessions.isArchived.mockReturnValue(true);
    svc.setSessionArchived('s1', true);
    let cur = svc.list()[0]!;
    expect(cur.enabled).toBe(false);
    expect(cur.pausedByArchive).toBe(true);
    // 手机端编辑保存：白名单重建对象无 pausedByArchive 字段，enabled 传什么都应被压制
    const rebuilt = task({ name: '日报（改）' });
    delete (rebuilt as Partial<CronTask>).pausedByArchive;
    svc.save(rebuilt);
    cur = svc.list()[0]!;
    expect(cur.name).toBe('日报（改）');
    expect(cur.pausedByArchive).toBe(true);
    expect(cur.enabled).toBe(false);
    // 还原归档 → 精准恢复调度（丢标记则此处无法复活）
    sessions.isArchived.mockReturnValue(false);
    svc.setSessionArchived('s1', false);
    cur = svc.list()[0]!;
    expect(cur.enabled).toBe(true);
    expect(cur.pausedByArchive).toBe(false);
  });
});
