import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || process.cwd();
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-change-tracker-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ChangeTracker } from './changeTracker';

describe('ChangeTracker unattributed diff gating', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('纯只读回合不把窗口内并发 diff 归因给会话', async () => {
    writeFileSync(join(root, 'readonly-turn.txt'), 'base\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('readonly-session', root);

    // 回合窗口内磁盘被并发改动；本会话没有出现任何可写文件工具。
    writeFileSync(join(root, 'readonly-turn.txt'), 'concurrent\n');

    await tracker.scanTurnEnd('readonly-session', root);
    await expect(tracker.list('readonly-session', root)).resolves.toEqual([]);
  });

  it('shell/execute 工具窗口内写入的无事件 diff 仍可归因', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('shell-session', root);

    tracker.noteFileCapable('shell-session', 'cmd-1', 'in_progress');
    writeFileSync(join(root, 'shell-written.txt'), 'shell\n');
    tracker.noteFileCapable('shell-session', 'cmd-1', 'completed');

    await tracker.scanTurnEnd('shell-session', root);
    const entries = await tracker.list('shell-session', root);
    expect(entries.map((e) => e.path)).toContain(join(root, 'shell-written.txt'));
  });

  it('可写文件工具窗口之外的外部并发写入不归因', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('outside-session', root);

    // 外部写入早于本会话 shell 工具开始（用旧 mtime 模拟更早的并发写入）。
    const outside = join(root, 'outside-written.txt');
    writeFileSync(outside, 'external\n');
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(outside, oldTime, oldTime);

    tracker.noteFileCapable('outside-session', 'cmd-1', 'in_progress');
    tracker.noteFileCapable('outside-session', 'cmd-1', 'completed');

    await tracker.scanTurnEnd('outside-session', root);
    await expect(tracker.list('outside-session', root)).resolves.toEqual([]);
  });

  it('edit 事件直报不依赖无事件归因开关', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'direct-edit.txt');
    writeFileSync(path, 'before\n');
    await tracker.onTurnStart('edit-session', root);

    writeFileSync(path, 'after\n');
    tracker.noteEdit('edit-session', path, root);

    await tracker.scanTurnEnd('edit-session', root);
    const entries = await tracker.list('edit-session', root);
    expect(entries.map((e) => e.path)).toContain(path);
  });

  it('markPrompt 正常写入提问还原点', async () => {
    const tracker = new ChangeTracker();
    writeFileSync(join(root, 'mark-ok.txt'), 'mark-ok\n');
    await tracker.markPrompt('mark-ok-session', root, 'q-ok');
    await expect(tracker.undoPreview('mark-ok-session', root, 'q-ok')).resolves.not.toBeNull();
  });

  it('markPrompt 取消/提问已移除时不写孤儿 mark', async () => {
    const tracker = new ChangeTracker();
    writeFileSync(join(root, 'mark-gone.txt'), 'mark-gone\n');

    const cancelled = new AbortController();
    cancelled.abort();
    await tracker.markPrompt('mark-gone-1', root, 'q-gone-1', { signal: cancelled.signal });
    await expect(tracker.undoPreview('mark-gone-1', root, 'q-gone-1')).resolves.toBeNull();

    await tracker.markPrompt('mark-gone-2', root, 'q-gone-2', { isMessageAlive: () => false });
    await expect(tracker.undoPreview('mark-gone-2', root, 'q-gone-2')).resolves.toBeNull();
  });
});
