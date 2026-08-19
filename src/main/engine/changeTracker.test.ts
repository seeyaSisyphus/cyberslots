import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

  it('外部 git 元数据写入（.gitattributes/.gitignore）不做 shell 兜底归因', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('bookkeeping-session', root);

    tracker.noteFileCapable('bookkeeping-session', 'cmd-1', 'in_progress');
    writeFileSync(join(root, '.gitattributes'), '* text=auto\n');
    writeFileSync(join(root, '.gitignore'), 'out/\n');
    tracker.noteFileCapable('bookkeeping-session', 'cmd-1', 'completed');

    await tracker.scanTurnEnd('bookkeeping-session', root);
    const entries = await tracker.list('bookkeeping-session', root);
    const paths = entries.map((e) => e.path);
    expect(paths).not.toContain(join(root, '.gitattributes'));
    expect(paths).not.toContain(join(root, '.gitignore'));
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

describe('ChangeTracker race builder linking', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('主对话归并显示 Builder 变更，diff/接受/回退都解析到 Builder 台账', async () => {
    const tracker = new ChangeTracker();
    const hostId = 'race-host';
    const builderId = 'race-builder';
    const path = join(root, 'race-adopt.txt');
    writeFileSync(path, 'before\n');

    // 主对话与 Builder 同 root、同基线；只有 Builder 编辑文件。
    await tracker.onTurnStart(hostId, root);
    await tracker.onTurnStart(builderId, root);
    writeFileSync(path, 'after\n');
    tracker.noteEdit(builderId, path, root);
    await tracker.scanTurnEnd(builderId, root);
    tracker.link(hostId, builderId, root);

    const entries = await tracker.listMerged(hostId, root);
    expect(entries.map((e) => e.path)).toContain(path);
    expect(entries.find((e) => e.path === path)?.status).toBe('modified');

    const diff = await tracker.diffMerged(hostId, root, path);
    expect(diff.before).toBe('before\n');
    expect(diff.after).toBe('after\n');

    await tracker.acceptMerged(hostId, root, path);
    expect((await tracker.listMerged(hostId, root)).find((e) => e.path === path)?.status).toBe('accepted');
    expect((await tracker.list(builderId, root)).find((e) => e.path === path)?.status).toBe('accepted');
  });

  it('主对话可回退 Builder 变更，且 Builder 台账同步不再待处理', async () => {
    const tracker = new ChangeTracker();
    const hostId = 'race-host-revert';
    const builderId = 'race-builder-revert';
    const path = join(root, 'race-revert.txt');
    writeFileSync(path, 'base\n');

    await tracker.onTurnStart(hostId, root);
    await tracker.onTurnStart(builderId, root);
    writeFileSync(path, 'changed\n');
    tracker.noteEdit(builderId, path, root);
    await tracker.scanTurnEnd(builderId, root);
    tracker.link(hostId, builderId, root);

    const result = await tracker.revertMerged(hostId, root, path);
    expect(result.reverted).toContain(path);
    expect(await tracker.listMerged(hostId, root)).toEqual([]);
    expect(await tracker.list(builderId, root)).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe('base\n');
  });

  it('link 幂等，不产生重复条目', async () => {
    const tracker = new ChangeTracker();
    const hostId = 'race-host-idempotent';
    const builderId = 'race-builder-idempotent';
    const path = join(root, 'race-idempotent.txt');
    writeFileSync(path, 'old\n');

    await tracker.onTurnStart(hostId, root);
    await tracker.onTurnStart(builderId, root);
    writeFileSync(path, 'new\n');
    tracker.noteEdit(builderId, path, root);
    await tracker.scanTurnEnd(builderId, root);
    tracker.link(hostId, builderId, root);
    tracker.link(hostId, builderId, root);

    const entries = await tracker.listMerged(hostId, root);
    expect(entries.filter((e) => e.path === path)).toHaveLength(1);
  });

  it('仅含 link 引用的主对话台账可跨实例持久化恢复', async () => {
    const hostId = 'race-host-link-only';
    const builderId = 'race-builder-link-only';
    const path = join(root, 'race-link-persisted.txt');

    const linker = new ChangeTracker();
    linker.link(hostId, builderId, root);

    // 用新实例写 Builder 台账，模拟重启后的主进程重新加载。
    const builderWriter = new ChangeTracker();
    writeFileSync(path, 'before\n');
    await builderWriter.onTurnStart(builderId, root);
    writeFileSync(path, 'after\n');
    builderWriter.noteEdit(builderId, path, root);
    await builderWriter.scanTurnEnd(builderId, root);

    const reader = new ChangeTracker();
    const entries = await reader.listMerged(hostId, root);
    expect(entries.map((e) => e.path)).toContain(path);
  });
});
