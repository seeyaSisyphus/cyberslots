/**
 * CronService 附件路径身份定向用例（安全边界回归）。
 *
 * 只走真实公开入口（save / list / delete），不导出也不绕过 private：
 *  - POSIX 上大小写不同的任务目录不是同一目录，materializeAttachments 不得把
 *    邻任务的附件直接当成本任务自有路径复用；
 *  - 删除侧的根坍缩/越界/前缀邻目录三道行为保持（rmSync(recursive) 是红线）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    'omp': { installed: true },
    claude: { installed: true },
    dsh: { installed: true },
  })),
}));

import { CronService } from './CronService';
import { pathVolumeCaseInsensitive } from '../util/pathIdentity';

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'cron-path-id-'));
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

function task(over: Partial<CronTask>): CronTask {
  return {
    id: 't1',
    name: '任务',
    cron: '0 9 * * *',
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    ...over,
  };
}

function makeService(metas: SessionMeta[]): CronService {
  const listeners = new Map<string, Set<(e: EngineEvent) => void>>();
  const sessions = {
    list: vi.fn(() => metas),
    isArchived: vi.fn(() => false),
    hasSession: vi.fn((id: string) => metas.some((m) => m.id === id)),
    isSessionBusy: vi.fn(() => false),
    enqueueCron: vi.fn(),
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
    usageStats: vi.fn(() => ({ buckets: [], byModel: [], byEngine: [] })),
    engineRef: vi.fn(() => undefined),
    changesDigest: vi.fn(async () => ''),
    forkToEngine: vi.fn(),
    getMessages: vi.fn(() => []),
  } as never;
  const settings = { get: () => ({ notifications: {}, cnyRate: 7.2 }) } as never;
  const directUsage = { record: vi.fn() } as never;
  return new CronService(sessions, settings, directUsage);
}

function makeAttachDir(taskId: string): string {
  const dir = join(state.dir, 'cron-attachments', taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.png'), 'x');
  return dir;
}

describe('CronService 附件路径身份', () => {
  it.skipIf(process.platform === 'win32' || pathVolumeCaseInsensitive(tmpdir()))('POSIX：大小写不同的邻任务目录不被当成本任务自有附件', () => {
    const neighbouring = join(state.dir, 'cron-attachments', 'casetask');
    mkdirSync(neighbouring, { recursive: true });
    const src = join(neighbouring, 'a.png');
    writeFileSync(src, 'x');

    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 'CaseTask', sessionId: 's1', attachments: [src] }));

    const stored = svc.list().find((t) => t.id === 'CaseTask');
    expect(stored?.attachments).toHaveLength(1);
    expect(stored?.attachments?.[0]).not.toBe(src);
    expect(stored?.attachments?.[0]).toBe(join(state.dir, 'cron-attachments', 'CaseTask', 'a.png'));
    // 邻任务的原件仍在（没有被误认领成自有路径后随本任务处理）。
    expect(existsSync(src)).toBe(true);
  });

  it('前缀邻目录（abcdef）不被本任务（abc）认领为自有附件', () => {
    const neighbouring = join(state.dir, 'cron-attachments', 'abcdef');
    mkdirSync(neighbouring, { recursive: true });
    const src = join(neighbouring, 'a.png');
    writeFileSync(src, 'x');

    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 'abc', sessionId: 's1', attachments: [src] }));

    const stored = svc.list().find((t) => t.id === 'abc');
    expect(stored?.attachments?.[0]).toBe(join(state.dir, 'cron-attachments', 'abc', 'a.png'));
    expect(stored?.attachments?.[0]).not.toBe(src);
  });

  it('删除任务时不因前缀相同误删邻任务目录（abc / abcdef）', () => {
    const svc = makeService([meta('s1')]);
    svc.save(task({ id: 'abc', sessionId: 's1' }));
    svc.save(task({ id: 'abcdef', sessionId: 's1' }));
    const abc = makeAttachDir('abc');
    const abcdef = makeAttachDir('abcdef');

    svc.delete('abc');

    expect(existsSync(abc)).toBe(false);
    expect(existsSync(abcdef)).toBe(true);
  });

  it('根坍缩值与越界值都被拒绝：托管根与旁路目录存活', () => {
    const svc = makeService([meta('s1')]);
    const root = join(state.dir, 'cron-attachments');
    const bystander = makeAttachDir('bystander');
    const outside = join(state.dir, 'outside-victim');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'keep.txt'), 'x');

    svc.delete('.');
    svc.delete('x/..');
    svc.delete('../outside-victim');

    expect(existsSync(root)).toBe(true);
    expect(existsSync(bystander)).toBe(true);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });
});
