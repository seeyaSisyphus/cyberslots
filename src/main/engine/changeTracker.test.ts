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
import { ShadowGit } from './shadowGit';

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

  it('别会话台账（回合记录）已持有的文件不做 shell 兜底归因', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'shared-owned.txt');
    writeFileSync(path, 'base\n');

    // A 会话先经编辑事件认领并落账回合记录。
    await tracker.onTurnStart('owner-session', root);
    writeFileSync(path, 'owned-by-a\n');
    tracker.noteEdit('owner-session', path, root);
    await tracker.scanTurnEnd('owner-session', root);
    expect((await tracker.list('owner-session', root)).map((e) => e.path)).toContain(path);

    // B 会话晚于 A 的认领开始回合；回合内 shell 工具窗口覆盖该文件的
    // 又一次写入 —— 旧口径（只挡本回合窗口内认领）会错挂给 B，新口径不抢。
    await tracker.onTurnStart('late-session', root);
    tracker.noteFileCapable('late-session', 'cmd-1', 'in_progress');
    writeFileSync(path, 'changed-again\n');
    tracker.noteFileCapable('late-session', 'cmd-1', 'completed');
    await tracker.scanTurnEnd('late-session', root);

    expect(await tracker.list('late-session', root)).toEqual([]);
  }, 20000);

  it('别会话仅 touched（无回合记录）持有的文件同样不被兜底认领', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'touch-only.txt');
    writeFileSync(path, 'base\n');

    // A 会话事件直报但内容与基线无差异 → 只有 touched，无 turns。
    await tracker.onTurnStart('touch-owner', root);
    tracker.noteEdit('touch-owner', path, root);
    await tracker.scanTurnEnd('touch-owner', root);

    await tracker.onTurnStart('touch-late', root);
    tracker.noteFileCapable('touch-late', 'cmd-1', 'in_progress');
    writeFileSync(path, 'external\n');
    tracker.noteFileCapable('touch-late', 'cmd-1', 'completed');
    await tracker.scanTurnEnd('touch-late', root);

    expect(await tracker.list('touch-late', root)).toEqual([]);
  }, 20000);

  it('别会话已持有的文件，本会话事件直报仍归自己（共编两账）', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'co-edit.txt');
    writeFileSync(path, 'base\n');

    await tracker.onTurnStart('co-a', root);
    writeFileSync(path, 'a\n');
    tracker.noteEdit('co-a', path, root);
    await tracker.scanTurnEnd('co-a', root);

    await tracker.onTurnStart('co-b', root);
    writeFileSync(path, 'b\n');
    tracker.noteEdit('co-b', path, root);
    await tracker.scanTurnEnd('co-b', root);

    expect((await tracker.list('co-b', root)).map((e) => e.path)).toContain(path);
  }, 20000);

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
  }, 20000);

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
  }, 20000);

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
  }, 20000);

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
  }, 20000);
});

describe('ChangeTracker scoped revert safety', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('纯兜底误挂且别会话台账持有的文件，revert 拒动（conflicts），force 仍可恢复', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'guard-held.txt');
    writeFileSync(path, 'v1\n');

    // B 会话先经工具窗口兜底认领（此刻 A 尚未持有）。
    await tracker.onTurnStart('guard-b', root);
    tracker.noteFileCapable('guard-b', 'cmd-1', 'in_progress');
    writeFileSync(path, 'v2-external\n');
    tracker.noteFileCapable('guard-b', 'cmd-1', 'completed');
    await tracker.scanTurnEnd('guard-b', root);
    expect((await tracker.list('guard-b', root)).map((e) => e.path)).toContain(path);

    // A 会话后经编辑事件直报持有（真正的归属方）。
    await tracker.onTurnStart('guard-a', root);
    writeFileSync(path, 'v3-by-a\n');
    tracker.noteEdit('guard-a', path, root);
    await tracker.scanTurnEnd('guard-a', root);

    // B 回退 → 守卫拒动：conflicts，磁盘保持 A 的内容原样。
    const result = await tracker.revert('guard-b', root, path);
    expect(result.conflicts).toContain(path);
    expect(result.reverted).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe('v3-by-a\n');

    // force 逃生门：整文件恢复到 B 的基线。
    const forced = await tracker.revert('guard-b', root, path, true);
    expect(forced.reverted).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe('v1\n');
  }, 20000);

  it('多会话共编不同位置：revert 只撤本会话 hunk，保留别会话编辑', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'co-locations.txt');
    const base = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    writeFileSync(path, base.join('\n') + '\n');

    // A 会话改第 1 行（事件直报）。
    await tracker.onTurnStart('loc-a', root);
    writeFileSync(path, ['line1-A', ...base.slice(1)].join('\n') + '\n');
    tracker.noteEdit('loc-a', path, root);
    await tracker.scanTurnEnd('loc-a', root);

    // B 会话改第 15 行（事件直报）。
    await tracker.onTurnStart('loc-b', root);
    const withB = ['line1-A', ...base.slice(1)];
    withB[14] = 'line15-B';
    writeFileSync(path, withB.join('\n') + '\n');
    tracker.noteEdit('loc-b', path, root);
    await tracker.scanTurnEnd('loc-b', root);

    // A 回退：合并只撤第 1 行，B 的第 15 行原样保留。
    const result = await tracker.revert('loc-a', root, path);
    expect(result.conflicts).toEqual([]);
    expect(result.reverted).toContain(path);
    const content = readFileSync(path, 'utf8');
    expect(content).toContain('line1\n');
    expect(content).toContain('line15-B');
    expect(content).not.toContain('line1-A');
  }, 20000);

  it('位置交叉（回合后同位置被外部改写）：单会话也 conflicts，磁盘不动', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'cross-overlap.txt');
    writeFileSync(path, 'alpha\nbeta\ngamma\n');

    await tracker.onTurnStart('cross-s', root);
    writeFileSync(path, 'alpha-A\nbeta\ngamma\n');
    tracker.noteEdit('cross-s', path, root);
    await tracker.scanTurnEnd('cross-s', root);

    // 回合后外部同位置手改（模拟编辑器/其他工具）。
    writeFileSync(path, 'alpha-external\nbeta\ngamma\n');

    const result = await tracker.revert('cross-s', root, path);
    expect(result.conflicts).toContain(path);
    expect(result.reverted).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe('alpha-external\nbeta\ngamma\n');
    // 未回退成功 → 台账保留，仍显示在变更清单。
    expect((await tracker.list('cross-s', root)).map((e) => e.path)).toContain(path);
  }, 20000);

  it('undoRevert 走逐回合合并：只撤 mark 后本会话 hunk，保留外部不同位置编辑', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'undo-merge.txt');
    const base = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    writeFileSync(path, base.join('\n') + '\n');

    await tracker.markPrompt('undo-a', root, 'uq1');
    await tracker.onTurnStart('undo-a', root);
    writeFileSync(path, ['line1-A', ...base.slice(1)].join('\n') + '\n');
    tracker.noteEdit('undo-a', path, root);
    await tracker.scanTurnEnd('undo-a', root);

    // mark 之后外部在不同位置（第 15 行）再改。
    const external = ['line1-A', ...base.slice(1)];
    external[14] = 'line15-X';
    writeFileSync(path, external.join('\n') + '\n');

    const preview = await tracker.undoPreview('undo-a', root, 'uq1');
    expect(preview?.files.map((f) => f.path)).toContain(path);

    await tracker.undoRevert('undo-a', root, 'uq1');
    const content = readFileSync(path, 'utf8');
    expect(content).toContain('line1\n');
    expect(content).toContain('line15-X');
    expect(content).not.toContain('line1-A');
  }, 20000);

  it('undoLastRevert 恢复上次回退的文件并重新挂账，单槽消费、跨重启可读', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'undo-last.txt');
    writeFileSync(path, 'base\n');

    await tracker.onTurnStart('undo-last', root);
    writeFileSync(path, 'changed\n');
    tracker.noteEdit('undo-last', path, root);
    await tracker.scanTurnEnd('undo-last', root);

    const r = await tracker.revert('undo-last', root, path);
    expect(r.reverted).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe('base\n');
    expect(await tracker.list('undo-last', root)).toEqual([]);
    expect(tracker.revertSafety('undo-last')?.files).toContain(path);
    // 跨重启（新实例从磁盘台账加载）仍可撤销。
    expect(new ChangeTracker().revertSafety('undo-last')?.files).toContain(path);

    const restored = await tracker.undoLastRevert('undo-last', root);
    expect(restored).toContain(path);
    expect(readFileSync(path, 'utf8')).toBe('changed\n');
    // 重新挂账 → 回到变更清单。
    expect((await tracker.list('undo-last', root)).map((e) => e.path)).toContain(path);
    // 单槽消费：再用即空。
    expect(tracker.revertSafety('undo-last')).toBeNull();
    expect(await tracker.undoLastRevert('undo-last', root)).toEqual([]);
  }, 20000);

  it('虚拟协议路径（agent://, artifact://, xd://）不进入变更台账与快照', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('virtual-uri-session', root);
    tracker.noteEdit('virtual-uri-session', 'agent://subagent-1/output', root);
    tracker.noteEdit('virtual-uri-session', 'artifact://art-123', root);
    tracker.noteEdit('virtual-uri-session', 'xd://report_issue', root);
    await tracker.scanTurnEnd('virtual-uri-session', root);

    const list = await tracker.list('virtual-uri-session', root);
    expect(list).toEqual([]);
  }, 20000);
});

describe('ShadowGit diffStat 行尾内容口径', () => {
  const root = join(userData, 'eol-ws');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('纯行尾翻转（M + 0/0）不进变更统计', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'flip-only.txt');
    writeFileSync(p, 'a\nb\nc\n');
    const h = await sg.snapshot(root);
    writeFileSync(p, 'a\r\nb\r\nc\r\n');
    const stat = await sg.diffStat(root, h!);
    expect(stat.has('flip-only.txt')).toBe(false);
  }, 20000);

  it('混合内容 + 全文件行尾翻转只记真实内容行', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'mixed.txt');
    writeFileSync(p, 'l1\nl2\nl3\nl4\nl5\nl6\n');
    const h = await sg.snapshot(root);
    writeFileSync(p, 'l1\r\nl2\r\nl3X\r\nl4\r\nl5\r\nl6\r\n');
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('mixed.txt')).toEqual({ adds: 1, dels: 1, status: 'modified' });
  }, 20000);

  it('空文件新增（A + 0/0）是真实变更，保留', async () => {
    const sg = new ShadowGit();
    const h = await sg.snapshot(root);
    writeFileSync(join(root, 'empty-new.txt'), '');
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('empty-new.txt')).toEqual({ adds: 0, dels: 0, status: 'added' });
  }, 20000);

  it('空文件删除（D + 0/0）是真实变更，保留', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'empty-gone.txt');
    writeFileSync(p, '');
    const h = await sg.snapshot(root);
    rmSync(p);
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('empty-gone.txt')).toEqual({ adds: 0, dels: 0, status: 'deleted' });
  }, 20000);

  it('二进制变更保持记账（-/-）', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'data.bin');
    writeFileSync(p, Buffer.from([0x00, 0x01, 0x02]));
    const h = await sg.snapshot(root);
    writeFileSync(p, Buffer.from([0x00, 0x01, 0x03]));
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('data.bin')).toEqual({ adds: 0, dels: 0, status: 'modified' });
  }, 20000);

  it('仅补文件末尾换行（M + 0/0 连带范围）不计入', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'nonl.txt');
    writeFileSync(p, 'abc');
    const h = await sg.snapshot(root);
    writeFileSync(p, 'abc\n');
    const stat = await sg.diffStat(root, h!);
    expect(stat.has('nonl.txt')).toBe(false);
  }, 20000);

  it('旧 git 不识别 flag 时降级裸口径，真实变更仍可见', async () => {
    const sg = new ShadowGit();
    const flip = join(root, 'degraded-flip.txt');
    const real = join(root, 'degraded-real.txt');
    writeFileSync(flip, 'x\n');
    writeFileSync(real, 'old\n');
    const h = await sg.snapshot(root);
    writeFileSync(flip, 'x\r\n');
    writeFileSync(real, 'new\n');

    // 模拟 git <2.14：带 flag 的 numstat 报 usage 错误，其余命令照常透传。
    const inner = sg as unknown as {
      git: (gitdir: string, wt: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
    };
    const orig = inner.git.bind(sg);
    const spy = vi.spyOn(inner, 'git').mockImplementation(async (gitdir, wt, args) => {
      if (args.includes('--ignore-cr-at-eol')) {
        return { code: 129, stdout: '', stderr: "error: unknown option `ignore-cr-at-eol'\nusage: git diff [<options>]" };
      }
      return orig(gitdir, wt, args);
    });

    try {
      const stat = await sg.diffStat(root, h!);
      // 降级 = 回到补丁前口径：纯行尾翻转重新可见（可接受的多报），真实变更绝不丢。
      expect(stat.get('degraded-real.txt')).toMatchObject({ adds: 1, dels: 1, status: 'modified' });
      expect(stat.has('degraded-flip.txt')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }, 20000);
});
