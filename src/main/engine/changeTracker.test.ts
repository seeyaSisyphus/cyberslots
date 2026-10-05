import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

  // ---- 2026-09-29 事故锚点：悬空 baseline 让变更摘要永久失明 ----
  //
  // 事故链：影子仓库被误销毁 → 台账里的 baselineHash 悬空 → diffStat 恒
  // `fatal: bad object` → changesDigest 恒返回空串 → 赛马审计拿到「（无文件改动）」
  // → 审计对空摘要判 FAIL、修复回环空转。旧实现只在 `!s.baselineHash` 时写基线，
  // 悬空引用**永远不自愈**。本锚点钉住「下一回合开始即重拍基线并恢复摘要」。
  it('★ 悬空 baseline 在下一回合自愈重拍，摘要恢复可见', async () => {
    const t1 = new ChangeTracker();
    const sid = 'dangling-baseline';
    await t1.onTurnStart(sid, root);
    t1.noteFileCapable(sid, 'c1', 'in_progress');
    writeFileSync(join(root, 'pre-heal.txt'), 'written before heal\n');
    t1.noteFileCapable(sid, 'c1', 'completed');
    await t1.scanTurnEnd(sid, root);
    // 正常状态下审计摘要能看到这个文件。
    expect((await t1.auditList(sid, root)).entries.length).toBeGreaterThan(0);

    // 把台账里的基线改成悬空引用（模拟快照对象被销毁），再持久化。
    const file = join(userData, 'changes', `${sid}.json`);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { baselineHash: string | null };
    raw.baselineHash = '0'.repeat(40);
    writeFileSync(file, JSON.stringify(raw));

    // 新实例（模拟重启后装载同一份台账）→ 下一回合开始应重拍基线。
    const t2 = new ChangeTracker();
    await t2.onTurnStart(sid, root);
    const healed = JSON.parse(readFileSync(file, 'utf8')) as { baselineHash: string | null };
    expect(healed.baselineHash).not.toBe('0'.repeat(40));
    expect(healed.baselineHash).toMatch(/^[0-9a-f]{40}$/);

    // 重拍后摘要必须重新可见（事故里这里恒为空）。
    t2.noteFileCapable(sid, 'c2', 'in_progress');
    writeFileSync(join(root, 'post-heal.txt'), 'written after heal\n');
    t2.noteFileCapable(sid, 'c2', 'completed');
    await t2.scanTurnEnd(sid, root);
    const after = await t2.auditList(sid, root);
    expect(after.entries.map((e) => e.path)).toContain(join(root, 'post-heal.txt'));
  }, 60000);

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
  }, 60000);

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
  }, 60000);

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
  }, 60000);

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
  }, 60000);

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
  }, 60000);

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
  }, 60000);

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
  }, 60000);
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
  }, 60000);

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
  }, 60000);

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
    // 真 git 子进程 + 满载抖动：全量并发实测打满 20s（隔离仅 ~3.7s）。
    // 放宽到 60s（与本文件既有先例同口径），退化的死循环仍会红。
  }, 60000);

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
  }, 60000);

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
  }, 60000);

  it('虚拟协议路径（agent://, artifact://, xd://）不进入变更台账与快照', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('virtual-uri-session', root);
    tracker.noteEdit('virtual-uri-session', 'agent://subagent-1/output', root);
    tracker.noteEdit('virtual-uri-session', 'artifact://art-123', root);
    tracker.noteEdit('virtual-uri-session', 'xd://report_issue', root);
    await tracker.scanTurnEnd('virtual-uri-session', root);

    const list = await tracker.list('virtual-uri-session', root);
    expect(list).toEqual([]);
  }, 60000);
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
  }, 60000);

  it('混合内容 + 全文件行尾翻转只记真实内容行', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'mixed.txt');
    writeFileSync(p, 'l1\nl2\nl3\nl4\nl5\nl6\n');
    const h = await sg.snapshot(root);
    writeFileSync(p, 'l1\r\nl2\r\nl3X\r\nl4\r\nl5\r\nl6\r\n');
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('mixed.txt')).toEqual({ adds: 1, dels: 1, status: 'modified' });
  }, 60000);

  it('空文件新增（A + 0/0）是真实变更，保留', async () => {
    const sg = new ShadowGit();
    const h = await sg.snapshot(root);
    writeFileSync(join(root, 'empty-new.txt'), '');
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('empty-new.txt')).toEqual({ adds: 0, dels: 0, status: 'added' });
  }, 60000);

  it('空文件删除（D + 0/0）是真实变更，保留', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'empty-gone.txt');
    writeFileSync(p, '');
    const h = await sg.snapshot(root);
    rmSync(p);
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('empty-gone.txt')).toEqual({ adds: 0, dels: 0, status: 'deleted' });
  }, 60000);

  it('二进制变更保持记账（-/-）', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'data.bin');
    writeFileSync(p, Buffer.from([0x00, 0x01, 0x02]));
    const h = await sg.snapshot(root);
    writeFileSync(p, Buffer.from([0x00, 0x01, 0x03]));
    const stat = await sg.diffStat(root, h!);
    expect(stat.get('data.bin')).toEqual({ adds: 0, dels: 0, status: 'modified' });
  }, 60000);

  it('仅补文件末尾换行（M + 0/0 连带范围）不计入', async () => {
    const sg = new ShadowGit();
    const p = join(root, 'nonl.txt');
    writeFileSync(p, 'abc');
    const h = await sg.snapshot(root);
    writeFileSync(p, 'abc\n');
    const stat = await sg.diffStat(root, h!);
    expect(stat.has('nonl.txt')).toBe(false);
  }, 60000);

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
  }, 60000);

  // ---- 2026-09-29 数据丢失锚点：悬空 hash 时 revertFile 会删用户文件 ----
  //
  // 事故链：影子仓库被误销毁（见 shadowGitGuard 的超时锚点）→ 台账里的
  // baselineHash 悬空 → 用户点「回退」→ checkout 与 ls-tree 都以 128 失败且
  // stdout 为空 → 旧实现判「文件不在快照里」→ rmSync 删掉磁盘上的真实文件。
  // 最小仓库已实测复现；本锚点钉住「不可解析的 hash = no-op，绝不删除」。
  it('★ 悬空 hash 回退不得删除用户文件（不可解析 = no-op）', async () => {
    const sg = new ShadowGit();
    const dir = join(root, 'dangling-revert');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'user-file.txt');
    writeFileSync(target, 'PRECIOUS USER DATA\n');
    await sg.snapshot(root);

    // 一个格式合法但库里不存在的 tree hash（模拟被销毁/gc 掉的快照）。
    const dangling = '0'.repeat(40);
    const moved = await sg.revertFile(root, dangling, target);

    // 文件必须原样还在 —— 这是本锚点的全部意义（旧实现这里被 rmSync 掉）。
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('PRECIOUS USER DATA\n');
    // 且必须**如实报告未动盘**：调用方按此决定是否记「已回退」，
    // 返回 void 会让 no-op 被计进 reverted（没回退却报成功）。
    expect(moved).toBe(false);
  }, 60000);
});

/**
 * 台账路径索引（回归：2026-09-24 手机端「一直重连/延迟高」的真因）。
 *
 * 旧实现里 `sessionCount` / `ledgeredByOther` 对**每个**清单文件遍历**全部**
 * 会话的全部 touched/accepted/turns 并逐条 normRel。真机台账 5,896 文件 × 若干
 * 会话时，单次 `list()` 外推 ≈ 96 s（20 会话 ≈ 340 s），全程同步跑在主进程事件
 * 循环上 —— 两条 `session.changesList` 轮询撞进来即 76.5 s 完全停摆（`device.ping`
 * 一并断供、r0/r1 两条中继腿同时心跳超时）。用户侧看到的就是「局域网和 VPS 都
 * 一直重连、延迟高」。
 *
 * 这组用例钉两件事：① 索引口径与旧的全表扫描**逐条等价**；② 查询代价不再随
 * 「文件数 × 台账规模」爆炸（用真实规模量级断言耗时上界）。
 */
describe('ChangeTracker 台账路径索引', () => {
  const root = join(userData, 'index-work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  /** 起一个会话、改一批文件、直报并收尾 —— 让该会话真正持有这些文件。 */
  const hold = async (tracker: ChangeTracker, sid: string, paths: string[]): Promise<void> => {
    await tracker.onTurnStart(sid, root);
    for (const p of paths) {
      writeFileSync(p, `${sid}\n`);
      tracker.noteEdit(sid, p, root);
    }
    await tracker.scanTurnEnd(sid, root);
  };

  it('多会话共编时 sessions 计数与「别会话持有」判定保持旧口径', async () => {
    const tracker = new ChangeTracker();
    const shared = join(root, 'index-shared.txt');
    const solo = join(root, 'index-solo.txt');
    writeFileSync(shared, 'v0\n');
    writeFileSync(solo, 'v0\n');

    await hold(tracker, 'idx-a', [shared, solo]);
    await hold(tracker, 'idx-b', [shared]);

    const byPath = new Map((await tracker.list('idx-a', root)).map((e) => [e.path, e]));
    expect(byPath.get(shared)?.sessions).toBe(2); // 两会话共编
    expect(byPath.get(solo)?.sessions).toBe(1);

    expect(new Map((await tracker.list('idx-b', root)).map((e) => [e.path, e])).get(shared)?.sessions).toBe(2);
    // 同 1a：满载下真 git 子进程会把 20s 打满（隔离 ~3.3s）。
  }, 60000);

  it('索引在台账结构变化后即时失效（不会返回陈旧计数）', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'index-stale.txt');
    writeFileSync(path, 'v0\n');

    await hold(tracker, 'stale-a', [path]);
    // 先查一次把索引建出来（此时只有 A 持有）。
    expect(new Map((await tracker.list('stale-a', root)).map((e) => [e.path, e])).get(path)?.sessions).toBe(1);

    // 之后 B 才持有同一文件 —— 索引必须重建，不能沿用刚才的 1。
    await hold(tracker, 'stale-b', [path]);
    expect(new Map((await tracker.list('stale-a', root)).map((e) => [e.path, e])).get(path)?.sessions).toBe(2);
  }, 60000);

  it('跨实例持久化后索引照常可用（装入即失效重建）', async () => {
    const path = join(root, 'index-persist.txt');
    writeFileSync(path, 'v0\n');
    const writer = new ChangeTracker();
    await hold(writer, 'persist-a', [path]);

    const reader = new ChangeTracker();
    const hit = (await reader.list('persist-a', root)).find((e) => e.path === path);
    expect(hit).toBeDefined();
    expect(hit?.sessions).toBe(1);
  }, 60000);

  // 注：曾计划为「revert 循环内不逐文件重建索引」单设锚点（数 `pathIndexFor`
  // 调用次数），但实测该退化点在当前实现下**不可达**：`revert` 循环开头已取
  // 索引快照（`revertIndex`），循环内唯一会求默认参数的 `ledgeredByOther` 仅在
  // `!force && !eventful`（纯兜底归因）时被调用，而构造该前置条件的成本与脆弱度
  // 远超收益（多轮尝试均只能得到恒真断言）。按「测试必须能红」纪律**不保留
  // 假绿用例**；防退化的真实保障由下面的规模用例（`list()` 复杂度）与
  // `revertIndex` 快照的实现注释共同承担。

  it('大规模台账下 list() 不退化为 O(文件数 × 台账规模)', async () => {
    // 真机实测规模量级：单台账 5,896 文件 / 全部台账 touched 合计 ~14k。
    // 造数据的 I/O 与被测逻辑无关（那 36M 次比较才是），故只落盘 owner 的文件、
    // 其余会话仅 noteEdit 挂账（计数只看 touched），把用例耗时压回逻辑本身。
    const big = new ChangeTracker();
    await big.onTurnStart('bulk-owner', root); // 先拍基线，之后新建的文件都会进 diffStat
    for (let i = 0; i < 3000; i++) {
      const p = join(root, `bulk-${i}.txt`);
      writeFileSync(p, 'v\n');
      big.noteEdit('bulk-owner', p, root);
    }
    // 另 8 个会话各持 1,500 个**不重叠**文件：旧实现让每个文件的计数都要过一遍
    // 这 8 × 1,500 条路径（= 3,000 × 12,000 ≈ 3,600 万次 normRel+比较）。
    for (let k = 0; k < 8; k++) {
      for (let i = 0; i < 1500; i++) big.noteEdit(`bulk-other-${k}`, join(root, `other-${k}-${i}.txt`), root);
    }

    const t0 = Date.now();
    const entries = await big.list('bulk-owner', root);
    const ms = Date.now() - t0;
    expect(entries.length).toBe(3000);
    // 三组实测（同一台机器，2026-09-29）：
    //   · 退化实现（旧版逐文件重建索引，O(文件数 × 台账规模)）= 179,950ms（反例自检）
    //   · 健康实现 + 隔离运行 = 26,400ms
    //   · 健康实现 + 全量满载（~650 文件并发）= 58,470ms
    // 阈值取 120,000：离退化基线仍有 1.5 倍余量（退化必红），离健康最坏值有 2 倍余量
    // （不再把「机器忙」误判成「算法退化」）。原值 5000 在满载下必假红。
    // ⚠️ 已知妥协：这是墙钟绝对阈值，跨机器性能差异仍需人工判断。若日后还要更稳，
    //    应改为**比值断言**（同一实现跑 N 与 2N，O(n) 增长 ~2x / O(n²) 增长 ~4x），
    //    那样与机器无关；本轮未做，避免把用例规模再翻倍。
    expect(ms).toBeLessThan(120000);
  }, 180000);
});

/**
 * 赛马审计口径（auditList）—— 2026-08-19 事故回归。
 *
 * 事故：一场赛马四轮审计拿到的【改动摘要】逐字节相同、恒为 2 个文件，而
 * Builder 实际写了 +791 行（含一个 700 行新测试）。机制是共享 cwd 下 Builder
 * 的写入被并发会话台账先持有（ledgeredByOther），保守口径恒不认领 → 摘要
 * 残缺 → 审计对缺失主体的证据判 FAIL → 修复回环空转至配额耗尽、终止未交付。
 *
 * 本组锁住「审计要全、回退要准」的分账：auditList 补召回，list/revert 不变。
 */
describe('ChangeTracker 赛马审计口径（auditList）', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('T1 被别会话台账持有的文件：进审计口径，但不进保守口径、revert 也不动它', async () => {
    const tracker = new ChangeTracker();
    const shared = join(root, 'audit-shared.txt');
    const own = join(root, 'audit-own.txt');
    writeFileSync(shared, 'v1\n');

    // A 会话先经编辑事件认领 shared（真正的归属方）。
    await tracker.onTurnStart('audit-owner', root);
    writeFileSync(shared, 'v2-by-a\n');
    tracker.noteEdit('audit-owner', shared, root);
    await tracker.scanTurnEnd('audit-owner', root);

    // B 会话（Builder 角色）在其 shell 工具窗口内写 shared，另写自己的 own。
    await tracker.onTurnStart('audit-builder', root);
    tracker.noteFileCapable('audit-builder', 'cmd-1', 'in_progress');
    writeFileSync(shared, 'v3-by-b\n');
    writeFileSync(own, 'b-own\n');
    tracker.noteFileCapable('audit-builder', 'cmd-1', 'completed');
    await tracker.scanTurnEnd('audit-builder', root);

    // 保守口径（变更面板/回退）不变：只认自己的文件，不抢 A 的。
    const conservative = (await tracker.list('audit-builder', root)).map((e) => e.path);
    expect(conservative).toContain(own);
    expect(conservative).not.toContain(shared);

    // 审计口径：补上被 A 持有的 shared。
    const audited = await tracker.auditList('audit-builder', root);
    const auditedPaths = audited.entries.map((e) => e.path);
    expect(auditedPaths).toContain(own);
    expect(auditedPaths).toContain(shared);
    expect(audited.widened).toBe(1);

    // 回退轨零变化：审计口径的补召回**没有**渗进归属（shared 未进 B 的回合
    // 记录），故 B 的整仓回退只动自己的文件、不碰 A 的。这正是本次改动的
    // 核心不变式：auditTurns 与 turns 物理隔离。
    const reverted = await tracker.revert('audit-builder', root);
    expect(reverted.reverted).toContain(own);
    expect(reverted.reverted).not.toContain(shared);
    expect(readFileSync(shared, 'utf8')).toBe('v3-by-b\n');
    expect(existsSync(own)).toBe(false); // own 是 B 本回合新建 → 回退即删除
  }, 60000);

  it('T2 回合进行中已被别会话认领的文件：审计口径也不认（窗口否决保留）', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'audit-inflight.txt');
    writeFileSync(path, 'v1\n');

    // C 会话回合**进行中**（已 noteEdit 但未 scanTurnEnd）→ claimedByOther 命中。
    await tracker.onTurnStart('audit-inflight-c', root);
    writeFileSync(path, 'v2-by-c\n');
    tracker.noteEdit('audit-inflight-c', path, root);

    await tracker.onTurnStart('audit-inflight-b', root);
    tracker.noteFileCapable('audit-inflight-b', 'cmd-1', 'in_progress');
    writeFileSync(path, 'v3-by-b\n');
    tracker.noteFileCapable('audit-inflight-b', 'cmd-1', 'completed');
    await tracker.scanTurnEnd('audit-inflight-b', root);

    // 两条轨都不认领：本回合窗口内的并发认领否决在候选链里就生效了。
    expect((await tracker.list('audit-inflight-b', root)).map((e) => e.path)).not.toContain(path);
    expect((await tracker.auditList('audit-inflight-b', root)).entries.map((e) => e.path)).not.toContain(path);
  }, 60000);

  it('T3 审计口径候选跨实例持久化恢复（persist/ensureLoaded 双侧闭环）', async () => {
    const writer = new ChangeTracker();
    const path = join(root, 'audit-persist.txt');
    writeFileSync(path, 'v1\n');

    await writer.onTurnStart('audit-persist-owner', root);
    writeFileSync(path, 'v2-owner\n');
    writer.noteEdit('audit-persist-owner', path, root);
    await writer.scanTurnEnd('audit-persist-owner', root);

    await writer.onTurnStart('audit-persist-builder', root);
    writer.noteFileCapable('audit-persist-builder', 'cmd-1', 'in_progress');
    writeFileSync(path, 'v3-builder\n');
    writer.noteFileCapable('audit-persist-builder', 'cmd-1', 'completed');
    await writer.scanTurnEnd('audit-persist-builder', root);

    // 换实例（模拟应用重启：内存态全丢，只能从台账文件恢复）。
    const reader = new ChangeTracker();
    const audited = await reader.auditList('audit-persist-builder', root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
    expect(audited.widened).toBe(1);
  }, 60000);

  it('T4 归属被全盘否决的回合仍落审计记录（否则摘要只剩兜底空表）', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'audit-only-turn.txt');
    writeFileSync(path, 'v1\n');

    await tracker.onTurnStart('audit-only-owner', root);
    writeFileSync(path, 'v2-owner\n');
    tracker.noteEdit('audit-only-owner', path, root);
    await tracker.scanTurnEnd('audit-only-owner', root);

    // Builder 本回合**只**写了被别会话持有的文件 → 保守口径 mine 为空，
    // 旧实现的 `if (mine.length > 0)` 会让整个回合记录丢失，事后无从补。
    await tracker.onTurnStart('audit-only-builder', root);
    tracker.noteFileCapable('audit-only-builder', 'cmd-1', 'in_progress');
    writeFileSync(path, 'v3-builder\n');
    tracker.noteFileCapable('audit-only-builder', 'cmd-1', 'completed');
    await tracker.scanTurnEnd('audit-only-builder', root);

    // 审计口径仍有证据（跨重启也在，见 T3）；保守口径仍为空。
    const audited = await tracker.auditList('audit-only-builder', root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
    await expect(tracker.list('audit-only-builder', root)).resolves.toEqual([]);
  }, 60000);

  it('T5 auditList 打底行格式与 list 一致（含已接受的 ✓ 冻结统计）', async () => {
    const tracker = new ChangeTracker();
    const accepted = join(root, 'audit-accepted.txt');
    writeFileSync(accepted, 'v1\n');

    await tracker.onTurnStart('audit-fmt', root);
    writeFileSync(accepted, 'v2\n');
    tracker.noteEdit('audit-fmt', accepted, root);
    await tracker.scanTurnEnd('audit-fmt', root);
    await tracker.accept('audit-fmt', root, accepted);

    const listed = await tracker.list('audit-fmt', root);
    const audited = await tracker.auditList('audit-fmt', root);
    // 打底保证逐项一致：accepted 的冻结统计与状态不被现态重算改写。
    expect(audited.entries).toEqual(listed);
    expect(audited.entries.find((e) => e.path === accepted)?.status).toBe('accepted');
    expect(audited.widened).toBe(0);
  }, 60000);
});
