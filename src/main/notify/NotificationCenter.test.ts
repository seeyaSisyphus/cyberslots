import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userDataDir: '',
  sendSpy: vi.fn(),
  writeJsonAtomicSyncSpy: null as ReturnType<typeof vi.fn> | null,
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? state.userDataDir : '/tmp'),
  },
  BrowserWindow: class {
    static getFocusedWindow(): unknown {
      return {};
    }
    static getAllWindows(): unknown[] {
      return [
        {
          isDestroyed: () => false,
          webContents: {
            isLoading: () => false,
            send: state.sendSpy,
          },
        },
      ];
    }
  },
}));

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./NotifyPopupWindow', () => ({
  NotifyPopupWindow: class {
    show = vi.fn();
    setTheme = vi.fn();
  },
}));

vi.mock('../util/atomicFile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../util/atomicFile')>();
  const spy = vi.fn((file: string, value: unknown) => actual.writeJsonAtomicSync(file, value));
  state.writeJsonAtomicSyncSpy = spy;
  return {
    ...actual,
    writeJsonAtomicSync: spy,
  };
});

import { IPC } from '@shared/ipc';
import type { NotificationCenterItem } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { NotificationCenter } from './NotificationCenter';

const dirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-notify-test-'));
  dirs.push(dir);
  state.userDataDir = dir;
  state.sendSpy.mockClear();
  state.writeJsonAtomicSyncSpy?.mockClear();
});

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('NotificationCenter.markReadForSessionKinds', () => {
  it('单次遍历仅落盘与推送一次，清完成态通知同时保留 pending question 与 error', () => {
    const nc = new NotificationCenter({} as SettingsStore);
    const onChanged = vi.fn();
    nc.setOnChanged(onChanged);

    nc.record({ kind: 'taskComplete', title: 'done-1', body: 'b1', sessionId: 's1' });
    nc.record({ kind: 'goal', title: 'goal-1', body: 'b2', sessionId: 's1' });
    nc.record({ kind: 'cron', title: 'cron-2', body: 'b3', sessionId: 's2' });
    nc.record({ kind: 'question', title: 'q-1', body: 'b4', sessionId: 's1', requestId: 'req-1' });
    nc.record({ kind: 'error', title: 'err-2', body: 'b5', sessionId: 's2' });
    nc.record({ kind: 'taskComplete', title: 'done-other', body: 'b6', sessionId: 's3' });

    state.writeJsonAtomicSyncSpy?.mockClear();
    state.sendSpy.mockClear();
    onChanged.mockClear();

    const items = nc.markReadForSessionKinds(['s1', '', 's2', 's1'], ['taskComplete', 'goal', 'cron']);

    expect(state.writeJsonAtomicSyncSpy).toHaveBeenCalledTimes(1);
    expect(state.sendSpy).toHaveBeenCalledTimes(1);
    expect(state.sendSpy).toHaveBeenCalledWith(IPC.notificationCenterPush, items);
    expect(onChanged).toHaveBeenCalledTimes(1);

    const byTitle = new Map(items.map((it) => [it.title, it]));
    expect(byTitle.get('done-1')?.read).toBe(true);
    expect(byTitle.get('goal-1')?.read).toBe(true);
    expect(byTitle.get('cron-2')?.read).toBe(true);
    expect(byTitle.get('q-1')?.read).toBe(false);
    expect(byTitle.get('err-2')?.read).toBe(false);
    expect(byTitle.get('done-other')?.read).toBe(false);

    const persisted = JSON.parse(readFileSync(join(state.userDataDir, 'notifications.json'), 'utf8')) as NotificationCenterItem[];
    const persistedByTitle = new Map(persisted.map((it) => [it.title, it]));
    expect(persistedByTitle.get('done-1')?.read).toBe(true);
    expect(persistedByTitle.get('q-1')?.read).toBe(false);
    expect(persistedByTitle.get('err-2')?.read).toBe(false);
  });

  it('无匹配未读项或参数为空时不落盘也不推送', () => {
    const nc = new NotificationCenter({} as SettingsStore);
    const onChanged = vi.fn();
    nc.setOnChanged(onChanged);

    nc.record({ kind: 'question', title: 'q-only', body: 'b', sessionId: 's1', requestId: 'req-1' });
    nc.record({ kind: 'taskComplete', title: 'done-already', body: 'b', sessionId: 's2' });
    nc.markReadForSession('s2');

    state.writeJsonAtomicSyncSpy?.mockClear();
    state.sendSpy.mockClear();
    onChanged.mockClear();

    nc.markReadForSessionKinds([], ['taskComplete', 'goal', 'cron']);
    nc.markReadForSessionKinds([''], ['taskComplete']);
    nc.markReadForSessionKinds(['s1'], []);
    nc.markReadForSessionKinds(['s1', 's2', 'missing'], ['taskComplete', 'goal', 'cron']);

    expect(state.writeJsonAtomicSyncSpy).not.toHaveBeenCalled();
    expect(state.sendSpy).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(nc.list().find((it) => it.title === 'q-only')?.read).toBe(false);
  });
});
