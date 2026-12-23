import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  // 回退到系统临时目录而不是 process.cwd()：TEMP/TMP 未设置时（CI/Linux），
  // cwd 回退会把测试目录建在仓库根，进程被强杀时留下未跟踪垃圾。
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-change-tracker-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

const pathIndexProbe = vi.hoisted(() => ({ count: 0 }));
vi.mock('./changeTrackerHistorical', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./changeTrackerHistorical')>();
  return {
    ...actual,
    buildPathIndex: (...args: Parameters<typeof actual.buildPathIndex>): ReturnType<typeof actual.buildPathIndex> => {
      pathIndexProbe.count += 1;
      return actual.buildPathIndex(...args);
    },
  };
});

import type { EngineEvent, EngineId } from '@shared/types';
import { ChangeTracker, diagnoseSessionBaseline } from './changeTracker';
import { editReceiptsFor, trackToolUpsertAttribution } from './fileMutationRisk';
import { ShadowGit, gitBlobHashHex } from './shadowGit';
import { shadowEventBus } from './shadowGitObserver';
import type { ShadowGitAllEvent } from './shadowGitObserver';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
// 顶层清理：本文件有 17 个 describe，清理挂在第一个 describe 内会在后续
// describe 继续写 userData 之前就删掉目录，进程结束时留下未跟踪残留。
afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe('ChangeTracker unattributed diff gating', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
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

  it('shell/execute 工具窗口内写入的无事件 diff 只有具名路径才可归因（E3）', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('shell-session', root);

    tracker.noteFileCapable('shell-session', 'cmd-1', 'in_progress', 'shell');
    // 精度优先：窗口内 diff 必须命中 shell 输出里具名的路径（E3）；
    // 没有具名的窗口内写入只进疑似轨（E4，见「疑似分轨」用例）。
    tracker.noteShellPaths('shell-session', [join(root, 'shell-written.txt')], root);
    writeFileSync(join(root, 'shell-written.txt'), 'shell\n');
    tracker.noteFileCapable('shell-session', 'cmd-1', 'completed', 'shell');

    await tracker.scanTurnEnd('shell-session', root);
    const entries = await tracker.list('shell-session', root);
    expect(entries.map((e) => e.path)).toContain(join(root, 'shell-written.txt'));
  });

  it('★ rebindRoot：回合中换根后，新根上的编辑仍可归属（移动后不回退失明）', async () => {
    const newRoot = join(userData, 'work-new');
    mkdirSync(newRoot, { recursive: true });
    writeFileSync(join(newRoot, 'after-move.txt'), 'base\n');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('rebind-session', root);
    // 引擎在回合安全边界把会话搬到新根：重建基线 + pending 回合。
    await tracker.rebindRoot('rebind-session', newRoot, true);

    // 移动后的编辑（事件直报）必须仍能归到当前回合并出现在变更清单。
    tracker.noteEdit('rebind-session', join(newRoot, 'after-move.txt'), newRoot);
    writeFileSync(join(newRoot, 'after-move.txt'), 'changed\n');
    await tracker.scanTurnEnd('rebind-session', newRoot);

    const entries = await tracker.list('rebind-session', newRoot);
    expect(entries.map((e) => e.path)).toContain(join(newRoot, 'after-move.txt'));
  });

  it('★ rebindRoot(running)：换根后失败终态的 E2 回收与跨会话写窗口仍生效', async () => {
    const movedRoot = join(userData, 'work-rebind-fail');
    mkdirSync(movedRoot, { recursive: true });
    const failedPath = join(movedRoot, 'rebind-failed-edit.txt');
    writeFileSync(failedPath, 'base\n');

    const tracker = new ChangeTracker();
    const sid = 'rebind-fail-s';
    await tracker.onTurnStart(sid, root);
    await tracker.rebindRoot(sid, movedRoot, true);

    // in_progress 乐观记下 E2；通用终态帧（不带 toolKind/command）随后失败。
    // 回收动作只认 sessionRoots —— 换根后若没重建，失败编辑会被冻结进清单。
    tracker.noteEdit(sid, failedPath, movedRoot, { toolCallId: 'e1', status: 'in_progress' });
    writeFileSync(failedPath, 'external write\n');
    tracker.noteToolTerminal(sid, 'e1', 'failed');
    await tracker.scanTurnEnd(sid, movedRoot);
    await expect(tracker.list(sid, movedRoot)).resolves.toEqual([]);

    // 换根后 shell 工具的跨会话写窗口也必须登记（同根并发会话据此避让）。
    const livePath = join(movedRoot, 'rebind-window.txt');
    writeFileSync(livePath, 'base\n');
    tracker.noteFileCapable(sid, 'e2', 'in_progress', 'shell');

    const otherId = 'rebind-fail-other';
    await tracker.onTurnStart(otherId, movedRoot);
    tracker.noteFileCapable(otherId, 'o1', 'in_progress', 'shell');
    tracker.noteShellPaths(otherId, [livePath], movedRoot);
    writeFileSync(livePath, 'written while other window open\n');
    await tracker.scanTurnEnd(otherId, movedRoot);

    await expect(tracker.list(otherId, movedRoot)).resolves.toEqual([]);
    // 仍进审计宽召回（E4），证明这次写入确实被看见、只是没挂给 other。
    const audited = await tracker.auditList(otherId, movedRoot);
    expect(audited.entries.map((e) => e.path)).toContain(livePath);
  }, 60000);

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

  it('★ 长回合在途（本会话尚无回合记录）+ 别会话已收尾同文件 → 本会话编辑仍进清单（行条消失回归）', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'mid-turn-shared.txt');
    writeFileSync(path, 'base\n');

    // 并行会话先收尾一个改同一文件的回合（共享 cwd 共编，真机 2026-10-28）。
    await tracker.onTurnStart('closed-other', root);
    writeFileSync(path, 'other\n');
    tracker.noteEdit('closed-other', path, root);
    await tracker.scanTurnEnd('closed-other', root);

    // 本会话长回合仍在跑：编辑事件直报（E2）已落账，`turn.ended` 还没到 →
    // 本会话 `turns` 里没有这一回合的记录。旧实现据此把 E2 文件判成「历史错挂」
    // 整条剔除 → 输入框上方「N 个文件变更」行条在回合中途消失。
    await tracker.onTurnStart('mid-turn', root);
    writeFileSync(path, 'mine\n');
    tracker.noteEdit('mid-turn', path, root);

    const entries = await tracker.list('mid-turn', root);
    expect(entries.map((e) => e.path)).toContain(path);

    // 回退轨仍保守：别会话持有 + 本会话无回合归因 → 整文件还原会抹掉别人的
    // 内容，必须拒动（展示放行不等于允许回退）。
    const reverted = await tracker.revert('mid-turn', root, path);
    expect(reverted.reverted).toEqual([]);
    expect(reverted.conflicts).toEqual([path]);
    expect(readFileSync(path, 'utf8')).toBe('mine\n');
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

    // B 会话先经工具窗口 + shell 具名路径认领（E3；此刻 A 尚未持有）。
    await tracker.onTurnStart('guard-b', root);
    tracker.noteFileCapable('guard-b', 'cmd-1', 'in_progress', 'shell');
    tracker.noteShellPaths('guard-b', [path], root);
    writeFileSync(path, 'v2-external\n');
    tracker.noteFileCapable('guard-b', 'cmd-1', 'completed', 'shell');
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

  it('★ 回退 hash 闸门：无回合归因时外部改写 → blocked=external-after-claim，磁盘不动', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'hash-gate-revert.txt');
    writeFileSync(path, 'base\n');

    await tracker.onTurnStart('gate-r', root);
    writeFileSync(path, 'mine-A\n');
    tracker.noteEdit('gate-r', path, root);
    await tracker.scanTurnEnd('gate-r', root);

    // 第一轮回退走回合合并（合法），随后撤销回退重新挂账：此刻该文件已无
    // 回合归因（dropTurnFiles 摘掉），但 lastWriteHash 仍记着回合末内容。
    expect((await tracker.revert('gate-r', root, path)).reverted).toContain(path);
    expect((await tracker.undoLastRevert('gate-r', root)).length).toBeGreaterThan(0);

    // 回合外外部改写：现态 blob hash 已不是台账记的回合末 hash。
    writeFileSync(path, 'external-B\n');
    const result = await tracker.revert('gate-r', root, path);

    expect(result.reverted).not.toContain(path);
    expect(result.conflicts).toContain(path);
    expect(result.blocked?.[path]).toBe('external-after-claim');
    expect(readFileSync(path, 'utf8')).toBe('external-B\n');
    // 文件仍挂账（未被闸门误摘）。
    expect((await tracker.list('gate-r', root)).map((e) => e.path)).toContain(path);
  }, 60000);

  it('★ 撤销提问的 hash 闸门：无回合归因文件被外部改写 → skipped=external-after-claim', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'hash-gate-undo.txt');
    writeFileSync(path, 'base\n');

    await tracker.markPrompt('gate-u', root, 'uq-gate');
    await tracker.onTurnStart('gate-u', root);
    writeFileSync(path, 'mine-A\n');
    tracker.noteEdit('gate-u', path, root);
    await tracker.scanTurnEnd('gate-u', root);

    // 接受摘掉回合归因（lastWriteHash 保留），文件转入 accepted 台账。
    await tracker.accept('gate-u', root, path);
    writeFileSync(path, 'external-B\n');

    const preview = await tracker.undoPreview('gate-u', root, 'uq-gate');
    expect(preview?.files).toEqual([]);
    // 静默跳过升级为逐文件原因：既解释「为什么不会回退」，也不与
    // unattributed 双计（退化实现会给出 skipped 缺失 + unattributed=1）。
    expect(preview?.skipped?.[path]).toBe('external-after-claim');
    expect(preview?.unattributed).toBe(0);

    await tracker.undoRevert('gate-u', root, 'uq-gate');
    expect(readFileSync(path, 'utf8')).toBe('external-B\n');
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
    type GitCall = (gitdir: string, wt: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
    const rawGit = Reflect.get(sg, 'git') as GitCall;
    const orig = rawGit.bind(sg);
    const spyFn = vi.fn<GitCall>(async (gitdir, wt, args) => {
      if (args.includes('--ignore-cr-at-eol')) {
        return { code: 129, stdout: '', stderr: "error: unknown option `ignore-cr-at-eol'\nusage: git diff [<options>]" };
      }
      return orig(gitdir, wt, args);
    });
    Reflect.set(sg, 'git', spyFn);
    const spy = { mockRestore: () => Reflect.set(sg, 'git', rawGit) };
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

  // 该用例是大规模索引结构锚点，只在无插桩的 test lane 运行，coverage lane 用环境变量跳过。
  it.skipIf(process.env.CS_SKIP_PERF_TESTS === '1')('大规模台账下 list() 不退化为 O(文件数 × 台账规模)', async () => {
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

    pathIndexProbe.count = 0;
    const entries = await big.list('bulk-owner', root);
    expect(entries.length).toBe(3000);
    // 判据与机器速度无关：一次清单调用只建一次索引，索引未脏时重复查询不得重建。
    // 在 turnsFor 强制逐文件置脏可制造 O(文件数 × 台账规模) 退化，此断言必须随之变红。
    expect(pathIndexProbe.count).toBe(1);
    await big.list('bulk-owner', root);
    expect(pathIndexProbe.count).toBe(1);
  }, 300000);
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

    // B 会话（Builder 角色）在其 shell 工具窗口内写 shared，另写自己的 own
    //（own 具名 → E3 进保守口径；shared 被 A 持有 → 只进审计口径）。
    await tracker.onTurnStart('audit-builder', root);
    tracker.noteFileCapable('audit-builder', 'cmd-1', 'in_progress', 'shell');
    tracker.noteShellPaths('audit-builder', [own], root);
    writeFileSync(shared, 'v3-by-b\n');
    writeFileSync(own, 'b-own\n');
    tracker.noteFileCapable('audit-builder', 'cmd-1', 'completed', 'shell');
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

describe('ChangeTracker 精度优先归因（E2/E3/E4）', () => {
  const root = join(userData, 'work-attribution');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('failed 编辑事件不归因：回合内外部写入也不进清单', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'failed-edit.txt');
    writeFileSync(path, 'base\n');
    await tracker.onTurnStart('failed-edit-s', root);

    writeFileSync(path, 'changed\n');
    tracker.noteEdit('failed-edit-s', path, root, { toolCallId: 't1', status: 'failed' });
    await tracker.scanTurnEnd('failed-edit-s', root);

    await expect(tracker.list('failed-edit-s', root)).resolves.toEqual([]);
  }, 60000);

  it('touched 修剪：回合内还原到基线后不再常驻清单（回合后外部写入也不归因）', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'prune-touched.txt');
    writeFileSync(path, 'base\n');
    await tracker.onTurnStart('prune-s', root);

    writeFileSync(path, 'changed\n');
    tracker.noteEdit('prune-s', path, root);
    // 扫描前又改回基线（AI 自己撤回编辑）。
    writeFileSync(path, 'base\n');
    await tracker.scanTurnEnd('prune-s', root);

    // 回合结束后的外部写入：touched/evidence 已被修剪，不得再冒出来。
    writeFileSync(path, 'external-after\n');
    await expect(tracker.list('prune-s', root)).resolves.toEqual([]);
  }, 60000);

  it('疑似分轨（E4）：窗口内无具名路径的写入不进 list，只进 auditList', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'suspect-window.txt');
    await tracker.onTurnStart('suspect-s', root);

    tracker.noteFileCapable('suspect-s', 'cmd-1', 'in_progress', 'shell');
    writeFileSync(path, 'shell write\n');
    tracker.noteFileCapable('suspect-s', 'cmd-1', 'completed', 'shell');
    await tracker.scanTurnEnd('suspect-s', root);

    expect((await tracker.list('suspect-s', root)).map((e) => e.path)).not.toContain(path);
    const audited = await tracker.auditList('suspect-s', root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
    expect(audited.widened).toBeGreaterThanOrEqual(1);
    // E4 条目应带 confidence='suspected'（新增字段）
    expect(audited.entries.find((e) => e.path === path)?.confidence).toBe('suspected');
    const visible = await tracker.listMerged('suspect-s', root, { includeSuspects: true });
    expect(visible.find((e) => e.path === path)?.confidence).toBe('suspected');
    expect((await tracker.listMerged('suspect-s', root)).map((e) => e.path)).not.toContain(path);
  }, 60000);

  it('shell 具名路径（E3）：窗口内写具名文件进清单', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'shell-named.txt');
    await tracker.onTurnStart('named-s', root);

    tracker.noteFileCapable('named-s', 'cmd-1', 'in_progress', 'shell');
    tracker.noteShellPaths('named-s', [path], root);
    writeFileSync(path, 'named write\n');
    tracker.noteFileCapable('named-s', 'cmd-1', 'completed', 'shell');
    await tracker.scanTurnEnd('named-s', root);

    const entries = await tracker.list('named-s', root);
    expect(entries.map((e) => e.path)).toContain(path);
    // 有回合归因 → confirmed（E3），行数来自回合 stats。
    expect(entries.find((e) => e.path === path)?.confidence).toBe('confirmed');
  }, 60000);

  it('shell 具名目录（E3）：递归删除目录下的每个文件都进清单', async () => {
    const tracker = new ChangeTracker();
    const dir = join(root, 'removed-tree');
    const first = join(dir, 'a.ts');
    const nested = join(dir, 'nested', 'b.ts');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    writeFileSync(first, 'a\n');
    writeFileSync(nested, 'b\n');
    await tracker.onTurnStart('named-tree-s', root);

    tracker.noteFileCapable('named-tree-s', 'cmd-tree', 'in_progress', 'shell');
    tracker.noteShellPaths('named-tree-s', ['removed-tree'], root);
    rmSync(dir, { recursive: true, force: true });
    tracker.noteFileCapable('named-tree-s', 'cmd-tree', 'completed', 'shell');
    await tracker.scanTurnEnd('named-tree-s', root);

    const entries = await tracker.list('named-tree-s', root);
    expect(new Set(entries.map((e) => e.path))).toEqual(new Set([first, nested]));
    expect(entries.every((e) => e.status === 'deleted' && e.confidence === 'confirmed')).toBe(true);
  }, 60000);

  it('跨会话窗口：别会话 shell 窗口覆盖的写入不被本会话认领', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'cross-window.txt');
    writeFileSync(path, 'base\n');

    await tracker.onTurnStart('xwin-a', root);
    tracker.noteFileCapable('xwin-a', 'a1', 'in_progress', 'shell');

    await tracker.onTurnStart('xwin-b', root);
    tracker.noteFileCapable('xwin-b', 'b1', 'in_progress', 'shell');

    // B 的 shell 写入落在 A 的窗口区间内；A 不得认领。
    writeFileSync(path, 'b write\n');
    await tracker.scanTurnEnd('xwin-a', root);

    await expect(tracker.list('xwin-a', root)).resolves.toEqual([]);
    // 但不能从审计口径消失：被别会话窗口否决的文件降级进 E4 疑似轨，
    // auditList 仍能宽召回（否则并行写入在审计摘要里静默丢失）。
    const audited = await tracker.auditList('xwin-a', root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
  }, 60000);

  it('跨会话窗口 mtime/ctime 对称：保留 mtime 的改写也按 ctime 否决', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'ctime-window.txt');
    writeFileSync(path, 'base\n');

    // A 的 shell 窗口 + 具名路径：若无跨会话否决，A 会以 E3 认领。
    await tracker.onTurnStart('ctime-a', root);
    tracker.noteFileCapable('ctime-a', 'a1', 'in_progress', 'shell');
    tracker.noteShellPaths('ctime-a', [path], root);

    // B 的并行 shell 窗口（end=null 的在途窗口）。
    await tracker.onTurnStart('ctime-b', root);
    tracker.noteFileCapable('ctime-b', 'b1', 'in_progress', 'shell');

    // B 的写入：把 mtime 退回 60s（保留 mtime 的原地改写），ctime 仍为当前。
    // 只比 mtime 的旧口径会漏过 B 的窗口，把这次外部写入错挂给 A。
    writeFileSync(path, 'b write\n');
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(path, oldTime, oldTime);

    await tracker.scanTurnEnd('ctime-a', root);

    expect(await tracker.list('ctime-a', root)).toEqual([]);
    // 但仍要进审计宽召回（降级 E4，只否决不正向认领）。
    const audited = await tracker.auditList('ctime-a', root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
  }, 60000);

  it('★ 失败 shell 终态闭合（而非删除）跨会话窗口：执行期间的写入不被别会话认领', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'fail-window.txt');
    writeFileSync(path, 'base\n');

    // A 的 shell 在途窗口打开后写入；随后命令以非零退出（失败 ≠ 没写过）。
    await tracker.onTurnStart('failwin-a', root);
    tracker.noteFileCapable('failwin-a', 'a1', 'in_progress', 'shell');
    // B 的窗口与 A 重叠，且把该文件当成自己的 shell 具名路径。
    await tracker.onTurnStart('failwin-b', root);
    tracker.noteFileCapable('failwin-b', 'b1', 'in_progress', 'shell');
    tracker.noteShellPaths('failwin-b', [path], root);
    writeFileSync(path, 'a writes then exits non-zero\n');
    // 写与「失败终态」之间留一个调度拍：Windows 的 Date.now() 粒度约 15.6ms，而 NTFS mtime
    // 带亚毫秒精度 —— 同一拍内先写后失败时 mtime 会落在失败时刻之后，跨会话否决窗口
    // [start, failure+PAD] 覆盖不到，B 会误认领（CI windows-latest 实测）。真实命令从写完到
    // 退出本来就有延迟，这里显式化该延迟而不是放宽断言。
    await new Promise((resolve) => setTimeout(resolve, 25));
    tracker.noteFileCapable('failwin-a', 'a1', 'failed', 'shell');

    await tracker.scanTurnEnd('failwin-b', root);
    // A 的失败区间 [start, failure] 必须仍是否决证据：B 不得认领。
    await expect(tracker.list('failwin-b', root)).resolves.toEqual([]);
    const audited = await tracker.auditList('failwin-b', root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
  }, 60000);

  it('★ 回合末扫描在途（快照挂起）时，并发会话不得认领本会话的 shell 写入', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'inflight-scan-race.txt');
    writeFileSync(path, 'base\n');

    // A / B 同根并行，窗口重叠；A 先写并收尾。
    await tracker.onTurnStart('inflight-a', root);
    await tracker.onTurnStart('inflight-b', root);
    tracker.noteFileCapable('inflight-a', 'a1', 'in_progress', 'shell');
    tracker.noteShellPaths('inflight-a', [path], root);
    tracker.noteFileCapable('inflight-b', 'b1', 'in_progress', 'shell');
    tracker.noteShellPaths('inflight-b', [path], root);
    writeFileSync(path, 'a shell write\n');
    tracker.noteFileCapable('inflight-a', 'a1', 'completed', 'shell');

    // 把 A 的回合后快照挂起，模拟大根 add -A 的真实耗时窗口。
    const originalSnapshot = ShadowGit.prototype.snapshot;
    let releaseSnapshot!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    let gateReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      gateReached = resolve;
    });
    let gated = false;
    const spy = vi
      .spyOn(ShadowGit.prototype, 'snapshot')
      .mockImplementation(function (this: ShadowGit, snapRoot: string): Promise<string | null> {
        if (!gated) {
          gated = true;
          gateReached();
          return gate.then(() => originalSnapshot.call(this, snapRoot));
        }
        return originalSnapshot.call(this, snapRoot);
      });

    let aScan: Promise<void> | undefined;
    try {
      aScan = tracker.scanTurnEnd('inflight-a', root);
      await reached;
      // A 仍在本回合扫描中（台账尚未落账）：B 的同步仲裁必须仍能看到 A 的
      // 在途窗口与 pending，不能把 A 的写入挂进自己的清单。
      await tracker.scanTurnEnd('inflight-b', root);
      await expect(tracker.list('inflight-b', root)).resolves.toEqual([]);
      const audited = await tracker.auditList('inflight-b', root);
      expect(audited.entries.map((e) => e.path)).toContain(path);
    } finally {
      releaseSnapshot();
      await aScan;
      spy.mockRestore();
    }
  }, 60000);

  it('回合 stats 冻结：回合外编辑不增加本对话报告的 adds/dels', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'stats.ts');
    writeFileSync(path, 'line1\n');
    await tracker.onTurnStart('stats-s', root);

    writeFileSync(path, 'line1\nline2\n');
    tracker.noteEdit('stats-s', path, root);
    await tracker.scanTurnEnd('stats-s', root);

    const first = (await tracker.list('stats-s', root)).find((e) => e.path === path);
    expect(first?.adds).toBe(1);
    expect(first?.dels).toBe(0);
    expect(first?.confidence).toBe('confirmed');

    // 回合外外部编辑：现态 +2 行，但本对话报告仍应冻结在回合口径。
    writeFileSync(path, 'line1\nline2\nline3\nline4\n');
    const second = (await tracker.list('stats-s', root)).find((e) => e.path === path);
    expect(second?.adds).toBe(1);
    expect(second?.dels).toBe(0);
  }, 60000);

  it('externalModified：回合落账后的外部编辑被如实标记', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'external-modified.ts');
    writeFileSync(path, 'alpha\n');
    await tracker.onTurnStart('extmod-s', root);

    writeFileSync(path, 'alpha-ai\n');
    tracker.noteEdit('extmod-s', path, root);
    await tracker.scanTurnEnd('extmod-s', root);
    expect((await tracker.list('extmod-s', root)).find((e) => e.path === path)?.externalModified).toBe(false);

    writeFileSync(path, 'alpha-external\n');
    const after = (await tracker.list('extmod-s', root)).find((e) => e.path === path);
    expect(after?.externalModified).toBe(true);
  }, 60000);

  it('failed 编辑 + 回合内外部写入：文件不因失败编辑进入清单', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'failed-plus-external.txt');
    writeFileSync(path, 'base\n');
    await tracker.onTurnStart('failed-ext-s', root);

    tracker.noteEdit('failed-ext-s', path, root, { toolCallId: 't9', status: 'failed' });
    writeFileSync(path, 'external\n');
    await tracker.scanTurnEnd('failed-ext-s', root);

    await expect(tracker.list('failed-ext-s', root)).resolves.toEqual([]);
  }, 60000);

  it('★ 非 ASCII 路径：E2 直报文件的清单/统计/归因全链路成立', async () => {
    const tracker = new ChangeTracker();
    const session = 'unicode-path-s';
    const path = join(root, '中文变更.ts');
    writeFileSync(path, 'const a = 1;\n');
    await tracker.onTurnStart(session, root);
    // 固定被验证的 git 配置（契约 203）：退化实现（无 -z）在 quotePath=true 下
    // 用 C-style 引号串做键 —— diffNames 命中失败 → 回合不落账 → touched 被
    // 当作「已还原」修剪 → list 里整条消失。宿主若全局 quotePath=false 会假绿。
    execFileSync('git', [
      '--git-dir',
      join(userData, 'shadow-git', ShadowGit.repoNameFor(root)),
      'config',
      'core.quotePath',
      'true',
    ]);

    writeFileSync(path, 'const a = 1;\nconst b = 2;\n');
    tracker.noteEdit(session, path, root);
    await tracker.scanTurnEnd(session, root);

    const entry = (await tracker.list(session, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    expect(entry?.confidence).toBe('confirmed');
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(0);
  }, 60000);
});

describe('ChangeTracker 台账持久化（evidence / suspectTurns / lastWriteHash）', () => {
  const root = join(userData, 'work-persist-fields');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('新实例装载台账后仍能看到归属证据、疑似轨与回合外改动判定', async () => {
    const path = join(root, 'persisted.ts');
    const suspect = join(root, 'persist-suspect.txt');
    writeFileSync(path, 'one\n');
    writeFileSync(suspect, 'base\n');

    const writer = new ChangeTracker();
    await writer.onTurnStart('persist-fields-s', root);
    writeFileSync(path, 'one\ntwo\n');
    writer.noteEdit('persist-fields-s', path, root);
    // E4 疑似轨：工具窗口内写入、但既无事件直报也无 shell 具名路径。
    writer.noteFileCapable('persist-fields-s', 'cmd-1', 'in_progress', 'shell');
    writeFileSync(suspect, 'suspect\n');
    writer.noteFileCapable('persist-fields-s', 'cmd-1', 'completed', 'shell');
    await writer.scanTurnEnd('persist-fields-s', root);

    // 落盘形态：三张新表都在（evidence / lastWriteHash / suspectTurns）。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', 'persist-fields-s.json'), 'utf8')) as {
      evidence?: Record<string, string>;
      lastWriteHash?: Record<string, string>;
      suspectTurns?: Array<{ files: string[] }>;
    };
    expect(ledger.evidence?.[path]).toBe('E2');
    expect(typeof ledger.lastWriteHash?.[path]).toBe('string');
    expect(ledger.suspectTurns?.some((t) => t.files.includes('persist-suspect.txt'))).toBe(true);

    // 换实例（模拟应用重启：内存态全丢，只能凭台账文件恢复）。
    const reader = new ChangeTracker();
    const entries = await reader.list('persist-fields-s', root);
    const entry = entries.find((e) => e.path === path);
    expect(entry?.confidence).toBe('confirmed');
    // 回合 stats/lastWriteHash 跨实例可用：落账后未再改 → false。
    expect(entry?.externalModified).toBe(false);
    // 疑似轨只进审计口径，保守口径跨实例同样不可见。
    expect(entries.map((e) => e.path)).not.toContain(suspect);
    const audited = await reader.auditList('persist-fields-s', root);
    expect(audited.entries.map((e) => e.path)).toContain(suspect);

    // 回合外外部编辑 → 新实例同样如实标记。
    writeFileSync(path, 'one\ntwo\nthree\n');
    const after = await reader.list('persist-fields-s', root);
    expect(after.find((e) => e.path === path)?.externalModified).toBe(true);

    // 再落盘（accept 会重写台账）：只有 ensureLoaded 真把 evidence/lastWriteHash
    // 读回了内存，这两个键在重写后才会继续存在（装载时丢弃 → 重写即消失）。
    await reader.accept('persist-fields-s', root);
    const rewritten = JSON.parse(readFileSync(join(userData, 'changes', 'persist-fields-s.json'), 'utf8')) as {
      evidence?: Record<string, string>;
      lastWriteHash?: Record<string, string>;
    };
    expect(rewritten.evidence?.[path]).toBe('E2');
    expect(typeof rewritten.lastWriteHash?.[path]).toBe('string');
  }, 60000);

  it('旧台账（无 evidence/lastWriteHash/suspectTurns/turns.stats）按缺省安全降级', async () => {
    const path = join(root, 'legacy.ts');
    writeFileSync(path, 'one\n');
    const writer = new ChangeTracker();
    await writer.onTurnStart('legacy-fields-s', root);
    writeFileSync(path, 'one\ntwo\n');
    writer.noteEdit('legacy-fields-s', path, root);
    await writer.scanTurnEnd('legacy-fields-s', root);

    // 模拟旧版本台账：保留 baseline/touched，剥掉新表与回合记录（stats 随 turns 一起消失）。
    const file = join(userData, 'changes', 'legacy-fields-s.json');
    const legacy = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete legacy.evidence;
    delete legacy.lastWriteHash;
    delete legacy.suspectTurns;
    delete legacy.turns;
    writeFileSync(file, JSON.stringify(legacy));

    const reader = new ChangeTracker();
    const entry = (await reader.list('legacy-fields-s', root)).find((e) => e.path === path);
    // 旧台账无回合证据：confidence=legacy，且不臆造 formatting / externalModified。
    expect(entry?.confidence).toBe('legacy');
    expect(entry?.formatting).toBeUndefined();
    expect(entry?.externalModified).toBeUndefined();
    // 审计宽召回也无从谈起（两条审计轨都缺省为空）。
    expect((await reader.auditList('legacy-fields-s', root)).widened).toBe(0);
  }, 60000);
});

describe('ChangeTracker 纯格式分解（formatting）', () => {
  const root = join(userData, 'work-formatting');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('安全语言（.ts）纯缩进改动给出 formatting 且语义行数为 0', async () => {
    const path = join(root, 'fmt.ts');
    writeFileSync(path, 'const a = 1;\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-ts', root);

    // 只改行首缩进：行级守卫（trim 后逐行相等）认证为纯格式。内部空白
    // 改动不再认证（见下方字符串字面量用例）——宁可漏报，不清零。
    writeFileSync(path, '    const a = 1;\n');
    tracker.noteEdit('fmt-ts', path, root);
    await tracker.scanTurnEnd('fmt-ts', root);

    const entry = (await tracker.list('fmt-ts', root)).find((e) => e.path === path);
    // B：纯格式回合按 0 计（原始 numstat 是 1/1），文件仍保留在清单里。
    expect(entry?.adds).toBe(0);
    expect(entry?.dels).toBe(0);
    expect(entry?.formatting).toEqual({ adds: 1, dels: 1, only: true });
  }, 60000);

  it('纯空行改动（--ignore-blank-lines）判定为纯格式且语义行数为 0', async () => {
    const path = join(root, 'fmt-blank.ts');
    writeFileSync(path, 'const a=1;\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-blank', root);

    // 只追加一个空行：plain numstat = 1/0，仅 -w 仍报 1/0（-w 不忽略空行），
    // 必须靠 --ignore-blank-lines 让整条记录缺席才能判成纯格式。
    writeFileSync(path, 'const a=1;\n\n');
    tracker.noteEdit('fmt-blank', path, root);
    await tracker.scanTurnEnd('fmt-blank', root);

    const entry = (await tracker.list('fmt-blank', root)).find((e) => e.path === path);
    expect(entry?.adds).toBe(0);
    expect(entry?.dels).toBe(0);
    expect(entry?.formatting).toEqual({ adds: 1, dels: 0, only: true });
  }, 60000);

  it('★ 字符串字面量内部空白不算纯格式（行级守卫不得清零语义改动）', async () => {
    const path = join(root, 'fmt-string.ts');
    writeFileSync(path, 'const a = "x y";\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-string', root);

    // -w 会忽略字符串字面量内部的空白（整条 numstat 缺席），但这是**语义**
    // 改动：行级守卫 trim 后不相等 → 必须保留原始行数且不给 formatting。
    writeFileSync(path, 'const a = "x  y";\n');
    tracker.noteEdit('fmt-string', path, root);
    await tracker.scanTurnEnd('fmt-string', root);

    const entry = (await tracker.list('fmt-string', root)).find((e) => e.path === path);
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(1);
    expect(entry?.formatting).toBeUndefined();
  }, 60000);

  it('★ 含引号的变更行即使只改缩进也不清零（行级 trim 无法证明空白不在字面量内）', async () => {
    const path = join(root, 'fmt-quote-indent.ts');
    writeFileSync(path, 'const a = "x";\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-quote-indent', root);

    // 只改行首缩进：trim 后完全相等，但该行含双引号 —— 守卫必须保守拒绝，
    // 否则字符串字面量内的空白规则会被「缩进恰好在外侧」的样本掩盖。
    writeFileSync(path, '    const a = "x";\n');
    tracker.noteEdit('fmt-quote-indent', path, root);
    await tracker.scanTurnEnd('fmt-quote-indent', root);

    const entry = (await tracker.list('fmt-quote-indent', root)).find((e) => e.path === path);
    // 退化实现（仅 trim 比较）会给出 0/0 + formatting；本用例必须红。
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(1);
    expect(entry?.formatting).toBeUndefined();
  }, 60000);

  it('★ 多回合混合：格式回合按 0 计、语义回合照算（不是简单求和）', async () => {
    const path = join(root, 'fmt-multi-turn.ts');
    writeFileSync(path, 'const a = 1;\n');
    const tracker = new ChangeTracker();
    const sid = 'fmt-multi-turn';

    // 回合1：纯格式（1/1，fmtOnly）
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, '    const a = 1;\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    // 回合2：新增一行语义内容（1/0）
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, '    const a = 1;\nconst b = 2;\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    // 旧实现直接求和 = 2/1；语义口径 = (0/0) + (1/0) = 1/0。
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(0);
    expect(entry?.formatting).toBeUndefined(); // 混入语义回合 → 不输出整体 fmt
  }, 60000);

  it('★ accept 后的已接受条目沿用语义行数（纯格式文件 = 0/0）', async () => {
    const path = join(root, 'fmt-accept.ts');
    writeFileSync(path, 'const a = 1;\n');
    const tracker = new ChangeTracker();
    const sid = 'fmt-accept';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, '    const a = 1;\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    await tracker.accept(sid, root, path);
    const accepted = (await tracker.list(sid, root)).find((e) => e.path === path);
    // 旧实现 accept 用基线 raw diff（1/1）；语义口径必须是 0/0。
    expect(accepted?.status).toBe('accepted');
    expect(accepted?.adds).toBe(0);
    expect(accepted?.dels).toBe(0);
  }, 60000);

  it('★ 回退预览沿用语义行数（纯格式文件 = 0/0）', async () => {
    const path = join(root, 'fmt-undo-preview.ts');
    writeFileSync(path, 'const a = 1;\n');
    const tracker = new ChangeTracker();
    const sid = 'fmt-undo-preview';
    // 真实提问顺序：mark 先于 turn.started 入账（两者都取 nextTurnSeq）。
    await tracker.markPrompt(sid, root, 'm1');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, '    const a = 1;\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    const preview = await tracker.undoPreview(sid, root, 'm1');
    const entry = preview?.files.find((e) => e.path === path);
    // 旧实现 undoPreview 直接用 mark→现态 raw diff（1/1）；语义口径必须是 0/0。
    expect(entry?.adds).toBe(0);
    expect(entry?.dels).toBe(0);
  }, 60000);

  it('★ 混合文件（格式行 + 语义行）不输出任何格式分解', async () => {
    const path = join(root, 'fmt-mixed.ts');
    writeFileSync(path, 'const a = 1;\nconst b = 2;\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-mixed', root);

    // 第 1 行纯缩进、第 2 行改内容。plain = 2/2，忽略类 numstat 仍报 1/1。
    // 旧实现用 2-1 合成出 fmtAdds=1/fmtDels=1（两次总数相减，不是可归因 hunk）。
    writeFileSync(path, 'const   a   =   1;\nconst b = 3;\n');
    tracker.noteEdit('fmt-mixed', path, root);
    await tracker.scanTurnEnd('fmt-mixed', root);

    const entry = (await tracker.list('fmt-mixed', root)).find((e) => e.path === path);
    expect(entry?.adds).toBe(2);
    expect(entry?.dels).toBe(2);
    expect(entry?.formatting).toBeUndefined();

    // 冻结口径同样不得出现合成值（缺省 = 未知，不是 0）。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', 'fmt-mixed.json'), 'utf8')) as {
      turns: { stats: Record<string, Record<string, unknown>> }[];
    };
    const stat = ledger.turns[0]!.stats['fmt-mixed.ts']!;
    expect(stat.fmtAdds).toBeUndefined();
    expect(stat.fmtDels).toBeUndefined();
    expect(stat.fmtOnly).toBeUndefined();
  }, 60000);

  it('不安全语言（.py）缩进改动不臆造 formatting（语言闸门）', async () => {
    const path = join(root, 'indent.py');
    writeFileSync(path, 'print(1)\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-py', root);

    writeFileSync(path, '    print(1)\n');
    tracker.noteEdit('fmt-py', path, root);
    await tracker.scanTurnEnd('fmt-py', root);

    const entry = (await tracker.list('fmt-py', root)).find((e) => e.path === path);
    // 改动本身被识别（1 add / 1 del），但语言不安全 → 不得给出 fmt 字段。
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(1);
    expect(entry?.formatting).toBeUndefined();
  }, 60000);

  it('★ `-w` numstat 调用失败（ok=false）时不得把 .ts 改动臆造成纯格式', async () => {
    const path = join(root, 'fmt-wfail.ts');
    writeFileSync(path, 'const a = 1;\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('fmt-wfail', root);

    writeFileSync(path, 'const b = 2;\n');
    tracker.noteEdit('fmt-wfail', path, root);

    // 非 -w 调用成功（1 增 1 删）证明 git 本身可用；-w 调用则**失败**（ok=false）。
    // 旧实现只看非 -w 是否非空（semanticKnown），会把失败后的空 sem 读成
    // 「语义无变化」→ 臆造 fmtOnly=true；修复后必须保持 fmt 缺省。
    const spy = vi.spyOn(ShadowGit.prototype, 'diffNumstatBetweenChecked').mockImplementation(async (...args) => {
      const opts = args[4];
      if (opts?.ignoreWhitespace) {
        return { ok: false, changes: new Map<string, { adds: number; dels: number }>() };
      }
      return { ok: true, changes: new Map([['fmt-wfail.ts', { adds: 1, dels: 1 }]]) };
    });
    try {
      await tracker.scanTurnEnd('fmt-wfail', root);
    } finally {
      spy.mockRestore();
    }

    const entry = (await tracker.list('fmt-wfail', root)).find((e) => e.path === path);
    // 改动本身照常可见（非 -w 统计可信），但 `-w` 结果不可知 → 零格式分解。
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(1);
    expect(entry?.formatting).toBeUndefined();

    // 落账的回合统计同样不得带 fmt 字段（视图层的 formatting 由它聚合而来）。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', 'fmt-wfail.json'), 'utf8')) as {
      turns: { stats: Record<string, Record<string, unknown>> }[];
    };
    const stat = ledger.turns[0]!.stats['fmt-wfail.ts']!;
    expect(stat.fmtAdds).toBeUndefined();
    expect(stat.fmtDels).toBeUndefined();
    expect(stat.fmtOnly).toBeUndefined();
  }, 60000);
});

describe('ChangeTracker 归因生命周期与台账卫生（P0 审核修复）', () => {
  const root = join(userData, 'work-attribution-lifecycle');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('in_progress 直报后工具失败：归属被回收，回合内外部写入不归因', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'revoke-failed.ts');
    writeFileSync(path, 'base\n');
    await tracker.onTurnStart('revoke-s', root);

    writeFileSync(path, 'ai write\n');
    tracker.noteEdit('revoke-s', path, root, { toolCallId: 't1', status: 'in_progress' });
    // 同一工具随后失败（upsert 生命周期）：乐观归属必须被精确回收。
    tracker.noteEdit('revoke-s', path, root, { toolCallId: 't1', status: 'failed' });
    await tracker.scanTurnEnd('revoke-s', root);

    await expect(tracker.list('revoke-s', root)).resolves.toEqual([]);
  }, 60000);

  it('多回合统计按本对话累计（不是只取最新回合）', async () => {
    const path = join(root, 'multi-turn.ts');
    writeFileSync(path, 'l1\n');
    const tracker = new ChangeTracker();

    await tracker.onTurnStart('multi-stats-s', root);
    writeFileSync(path, 'l1\nl2\n');
    tracker.noteEdit('multi-stats-s', path, root);
    await tracker.scanTurnEnd('multi-stats-s', root);

    await tracker.onTurnStart('multi-stats-s', root);
    writeFileSync(path, 'l1\nl2\nl3\nl4\n');
    tracker.noteEdit('multi-stats-s', path, root);
    await tracker.scanTurnEnd('multi-stats-s', root);

    // 回合1 +1、回合2 +2 → 本对话累计 +3（旧实现只报最新回合的 +2）。
    const entry = (await tracker.list('multi-stats-s', root)).find((e) => e.path === path);
    expect(entry?.adds).toBe(3);
    expect(entry?.dels).toBe(0);
  }, 60000);

  it('diffStat 不可信（基线悬空）时不修剪 touched：合法变更不被静默清账', async () => {
    const sid = 'untrusted-prune-s';
    const path = join(root, 'untrusted-prune.txt');
    writeFileSync(path, 'base\n');
    const writer = new ChangeTracker();
    await writer.onTurnStart(sid, root);
    writeFileSync(path, 'changed\n');
    writer.noteEdit(sid, path, root);
    await writer.scanTurnEnd(sid, root);

    // 模拟影子库被销毁：基线 hash 悬空，且去掉回合记录（touched-only 类，
    // 正是修剪会动的那一类）。
    const file = join(userData, 'changes', `${sid}.json`);
    const ledger = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    ledger.baselineHash = '0'.repeat(40);
    delete ledger.turns;
    writeFileSync(file, JSON.stringify(ledger));

    const reader = new ChangeTracker();
    await reader.scanTurnEnd(sid, root); // 无 pending，走基线扫描 + 修剪

    const after = JSON.parse(readFileSync(file, 'utf8')) as { touched?: Record<string, number> };
    expect(after.touched?.[path]).toBeTypeOf('number');
  }, 60000);

  it('丢失终态事件的跨会话窗口不跨回合永久压制归因', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'stale-window.txt');
    writeFileSync(path, 'base\n');

    // A 打开 shell 窗口但终态事件丢失（end=null），随后回合结束。
    await tracker.onTurnStart('stale-a', root);
    tracker.noteFileCapable('stale-a', 'a1', 'in_progress', 'shell');
    await tracker.scanTurnEnd('stale-a', root);

    // B 之后的 E3 写入：不该再被 A 的孤儿窗口压制。
    await tracker.onTurnStart('stale-b', root);
    tracker.noteFileCapable('stale-b', 'b1', 'in_progress', 'shell');
    tracker.noteShellPaths('stale-b', [path], root);
    writeFileSync(path, 'b write\n');
    tracker.noteFileCapable('stale-b', 'b1', 'completed', 'shell');
    await tracker.scanTurnEnd('stale-b', root);

    expect((await tracker.list('stale-b', root)).map((e) => e.path)).toContain(path);
  }, 60000);

  it('旧台账的非规范路径键在首次访问时归一：同一文件不产生双行', async () => {
    const sid = 'legacy-canon-s';
    const path = join(root, 'legacy-canon.txt');
    writeFileSync(path, 'base\n');
    const writer = new ChangeTracker();
    await writer.onTurnStart(sid, root);
    writeFileSync(path, 'changed\n');
    writer.noteEdit(sid, path, root);
    await writer.scanTurnEnd(sid, root);

    // 模拟旧台账里同一文件的两种等价形态（正斜杠 + `.` 段）。
    const file = join(userData, 'changes', `${sid}.json`);
    const ledger = JSON.parse(readFileSync(file, 'utf8')) as {
      touched: Record<string, number>;
      evidence?: Record<string, string>;
      lastWriteHash?: Record<string, string>;
    };
    const legacyKey = `${root}/./legacy-canon.txt`;
    ledger.touched[legacyKey] = ledger.touched[path] ?? Date.now();
    if (ledger.evidence?.[path]) ledger.evidence[legacyKey] = ledger.evidence[path];
    if (ledger.lastWriteHash?.[path]) ledger.lastWriteHash[legacyKey] = ledger.lastWriteHash[path];
    writeFileSync(file, JSON.stringify(ledger));

    const reader = new ChangeTracker();
    const entries = (await reader.list(sid, root)).filter((e) => e.path === path);
    expect(entries).toHaveLength(1);
  }, 60000);

  it('undoRevert 等待在途换根：不对即将清账的旧台账动手', async () => {
    const sid = 'undo-rebind-s';
    const path = join(root, 'undo-rebind.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sid, root);
    await tracker.markPrompt(sid, root, 'm1');
    writeFileSync(path, 'ai write\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    // 换根在途（running=false → clearState 后不重建）。
    const rebind = tracker.rebindRoot(sid, join(root, 'elsewhere'), false);
    // 不 await rebind：undoRevert 必须自己等在途链。
    const result = await tracker.undoRevert(sid, root, 'm1');
    await rebind;

    expect(result.reverted).toEqual([]);
    // 旧台账已被换根清掉，文件不应被回退。
    expect(readFileSync(path, 'utf8')).toBe('ai write\n');
  }, 60000);

  it('list() 的 detailed diff 走 5s 单飞缓存：连续轮询不重复 spawn', async () => {
    const sid = 'detailed-cache-s';
    const path = join(root, 'detailed-cache.ts');
    writeFileSync(path, 'a\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'a\nb\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    const spy = vi.spyOn(ShadowGit.prototype, 'diffStatDetailed');
    try {
      const first = await tracker.list(sid, root);
      const second = await tracker.list(sid, root);
      expect(first).toEqual(second);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  }, 60000);

  it('★ CRLF-only 改写：回合统计与 diffStat 同口径（忽略行尾 CR）', async () => {
    const sid = 'crlf-eol-s';
    const path = join(root, 'crlf-eol.txt');
    writeFileSync(path, 'line one\nline two\nline three\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sid, root);

    // 语义零变化，只把 LF 换成 CRLF（外部工具/autocrlf 的典型整文件翻转）。
    writeFileSync(path, 'line one\r\nline two\r\nline three\r\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    // 冻结回合统计必须为 0/0：去掉 --ignore-cr-at-eol 后这里会报 3/3。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      turns?: Array<{ stats?: Record<string, { adds: number; dels: number }> }>;
    };
    const frozen = ledger.turns?.[0]?.stats?.['crlf-eol.txt'];
    expect(frozen).toBeTruthy();
    expect(frozen?.adds).toBe(0);
    expect(frozen?.dels).toBe(0);

    // list() 若仍展示该文件（diffStat 通常已滤除纯 EOL 的 M），行数也必须为 0。
    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    if (entry) {
      expect(entry.adds).toBe(0);
      expect(entry.dels).toBe(0);
    }
  }, 60000);

  it('★ 回合末 raw diff 失败：afterHash 不可知，不臆造 externalModified', async () => {
    const sid = 'raw-fail-s';
    const path = join(root, 'raw-fail.txt');
    writeFileSync(path, 'alpha\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sid, root);

    writeFileSync(path, 'alpha\nbeta\n');
    tracker.noteEdit(sid, path, root);

    // 模拟回合末 `git diff --raw` 失败：没有任何 raw 条目（afterHash 未知）。
    const spy = vi.spyOn(ShadowGit.prototype, 'diffRawBetween').mockResolvedValue(new Map());
    try {
      await tracker.scanTurnEnd(sid, root);
    } finally {
      spy.mockRestore();
    }

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    // 旧行为会走 existsSync → 文件在 → 误报 true；不可知时必须留空。
    expect(entry?.externalModified).toBeUndefined();
  }, 60000);

  it('★ 失败的 shell 工具不留跨会话写窗口：别会话仍能认领', async () => {
    const tracker = new ChangeTracker();
    const path = join(root, 'failed-intent-shared.txt');
    writeFileSync(path, 'base\n');

    // A 的 shell 先进入在途、随后失败：在途 intent 必须被清掉。
    await tracker.onTurnStart('intent-a', root);
    tracker.noteFileCapable('intent-a', 'a1', 'in_progress', 'shell');
    tracker.noteFileCapable('intent-a', 'a1', 'failed', 'shell');

    // B 在同一时间窗口内成功写入并具名 → 必须归 B（A 的失败 intent 不得压制）。
    await tracker.onTurnStart('intent-b', root);
    tracker.noteFileCapable('intent-b', 'b1', 'in_progress', 'shell');
    tracker.noteShellPaths('intent-b', [path], root);
    writeFileSync(path, 'b write\n');
    tracker.noteFileCapable('intent-b', 'b1', 'completed', 'shell');
    await tracker.scanTurnEnd('intent-b', root);

    expect((await tracker.list('intent-b', root)).map((e) => e.path)).toContain(path);

    // A 自己的失败回合也不认领该文件。
    await tracker.scanTurnEnd('intent-a', root);
    expect(await tracker.list('intent-a', root)).toEqual([]);
  }, 60000);
});

/**
 * P4：失败与不可知状态不得留下/销毁归因证据。
 *
 * 真实引擎的通用收卡终态帧只有 {turnId,toolCallId,status,content}（Claude）
 * 或 {toolCallId,text}（Kimi）—— 没有 toolKind/toolName/title/command。旧实现
 * 把所有收口都挂在 windowKind/command/editish 门上，这些终态帧整段跳过：
 * in_progress 登记的 shell 具名路径与 E2 归属永久残留，同回合另一成功 shell
 * 打开 allowUnattributed 后，失败命令点名的文件会以 E3 错挂进清单。
 *
 * 下面的集成用例**走真实帧序**（SessionManager.onEngineEvent → tool.upsert），
 * 只驱动 changes 的回合生命周期，不启动适配器/渲染层。
 */
describe('ChangeTracker 终态收口（P4：失败与不可知不留下/销毁证据）', () => {
  const root = join(userData, 'work-terminal');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  /** 与 SessionManager.turnRetry.test.ts 同款最小桩；本路径只碰 changes/消息折叠。 */
  function makeSM(): SessionManager {
    return createTestSessionManager(userData, {
      shadowGit: {
        maxFiles: 200_000,
        maxBytes: 4 * 1024 ** 3,
        minFreeBytes: 0,
        maxRepoBytes: 2 * 1024 ** 3,
        allowDriveRoot: false,
      },
    }).sm;
  }

  function injectSession(sm: SessionManager, id: string, engine: EngineId, cwd: string): void {
    sessionManagerSeam(sm).sessions.set(
      id,
      createTestLiveSession(makeTestSessionMeta(id, engine, { cwd, modelId: 'glm' })),
    );
  }

  const emit = (sm: SessionManager, sessionId: string, event: EngineEvent): void =>
    sessionManagerSeam(sm).onEngineEvent(sessionId, event);

  const changesOf = (sm: SessionManager): ChangeTracker => sessionManagerSeam(sm).changes;
  it('noteToolTerminal 按 toolCallId 撤销具名 shell 路径：失败命令点名的文件不进 list', async () => {
    const sid = 'terminal-unit-e3';
    const path = join(root, 'terminal-e3.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sid, root);

    tracker.noteFileCapable(sid, 't1', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [path], root, { toolCallId: 't1' });
    writeFileSync(path, 'changed\n');
    // 真实终态帧等价调用：没有 kind/command，只有 toolCallId + status。
    tracker.noteToolTerminal(sid, 't1', 'failed');

    await tracker.scanTurnEnd(sid, root);
    expect(await tracker.list(sid, root)).toEqual([]);
    const audit = await tracker.auditList(sid, root);
    expect(audit.entries.map((e) => e.path)).toContain(path);
  }, 60000);

  it('真实帧序（Claude）：失败 shell 的终态帧无 toolKind/command 也能回收 E3', async () => {
    const sid = 'terminal-frame-e3';
    const path = join(root, 'g.txt');
    writeFileSync(path, 'x\n');
    const sm = makeSM();
    injectSession(sm, sid, 'claude', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);

    emit(sm, sid, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't1',
      toolKind: 'execute',
      status: 'in_progress',
      content: { command: "sed -i 's/x/y/' g.txt" },
    });
    writeFileSync(path, 'y\n');
    // 通用收卡终态帧：只有 toolCallId/status/content.text。
    emit(sm, sid, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't1',
      status: 'failed',
      content: { text: 'exit 1' },
    });
    await changes.scanTurnEnd(sid, root);
    expect(await changes.list(sid, root)).toEqual([]);
    const audit = await changes.auditList(sid, root);
    expect(audit.entries.map((e) => e.path)).toContain(path);
  }, 60000);

  it('真实帧序（Claude）：失败编辑的终态帧无 toolKind/title 也能回收 E2 归属', async () => {
    const sid = 'terminal-frame-e2';
    const path = join(root, 'e.ts');
    writeFileSync(path, 'base\n');
    const sm = makeSM();
    injectSession(sm, sid, 'claude', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);

    emit(sm, sid, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't2',
      toolKind: 'edit',
      title: 'Edit',
      status: 'in_progress',
      content: { diff: { path: 'e.ts' } },
    });
    writeFileSync(path, 'ai write\n');
    emit(sm, sid, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 't2',
      status: 'failed',
      content: { text: 'permission denied' },
    });
    await changes.scanTurnEnd(sid, root);
    expect(await changes.list(sid, root)).toEqual([]);
  }, 60000);

  it('真实帧序（Kimi 子代理）：父会话收全子代理与主代理编辑', async () => {
    const sid = 'terminal-subagent-all';
    const childA = join(root, 'subagent-a.ts');
    const childB = join(root, 'subagent-b.ts');
    const mainFile = join(root, 'main-edit.ts');
    writeFileSync(childA, 'a0\n');
    writeFileSync(childB, 'b0\n');
    writeFileSync(mainFile, 'm0\n');
    const sm = makeSM();
    injectSession(sm, sid, 'kimi', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);

    emit(sm, sid, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'parent-task', toolKind: 'task', status: 'in_progress',
      content: {
        progress: {
          transcript: [
            {
              kind: 'tool_call', seq: 1, ts: 1, toolCallId: 'child-a', toolKind: 'edit',
              input: JSON.stringify({ path: childA, old_string: 'a0\n', new_string: 'a1\n' }),
            },
            {
              kind: 'tool_call', seq: 2, ts: 2, toolCallId: 'child-b', toolKind: 'edit',
              input: JSON.stringify({ path: childB, old_string: 'b0\n', new_string: 'b1\n' }),
            },
          ],
        },
      },
    });
    writeFileSync(childA, 'a1\n');
    writeFileSync(childB, 'b1\n');
    writeFileSync(mainFile, 'm1\n');
    emit(sm, sid, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'parent-task', status: 'completed',
      content: {
        progress: {
          transcript: [
            { kind: 'tool_result', seq: 3, ts: 3, toolCallId: 'child-a', ok: true },
            { kind: 'tool_result', seq: 4, ts: 4, toolCallId: 'child-b', ok: true },
          ],
        },
      },
    });
    emit(sm, sid, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'main-edit', toolKind: 'edit', status: 'completed',
      locations: [mainFile],
    });
    await changes.scanTurnEnd(sid, root);
    const entries = await changes.list(sid, root);
    expect(new Set(entries.map((e) => e.path))).toEqual(new Set([childA, childB, mainFile]));
  }, 60000);

  it('真实帧序（Kimi 子代理）：失败编辑回收，成功 sibling 保留', async () => {
    const sid = 'terminal-subagent-failed';
    const good = join(root, 'subagent-good.ts');
    const bad = join(root, 'subagent-bad.ts');
    writeFileSync(good, 'good0\n');
    writeFileSync(bad, 'bad0\n');
    const sm = makeSM();
    injectSession(sm, sid, 'kimi', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);

    emit(sm, sid, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'parent-task', toolKind: 'task', status: 'in_progress',
      content: {
        progress: {
          transcript: [
            {
              kind: 'tool_call', seq: 1, ts: 1, toolCallId: 'child-good', toolKind: 'edit',
              input: JSON.stringify({ path: good, old_string: 'good0\n', new_string: 'good1\n' }),
            },
            {
              kind: 'tool_call', seq: 2, ts: 2, toolCallId: 'child-bad', toolKind: 'edit',
              input: JSON.stringify({ path: bad, old_string: 'bad0\n', new_string: 'bad1\n' }),
            },
          ],
        },
      },
    });
    writeFileSync(good, 'good1\n');
    writeFileSync(bad, 'bad1\n');
    emit(sm, sid, {
      type: 'tool.upsert', turnId: 1, toolCallId: 'parent-task', status: 'completed',
      content: {
        progress: {
          transcript: [
            { kind: 'tool_result', seq: 3, ts: 3, toolCallId: 'child-good', ok: true },
            { kind: 'tool_result', seq: 4, ts: 4, toolCallId: 'child-bad', ok: false },
          ],
        },
      },
    });
    await changes.scanTurnEnd(sid, root);
    expect((await changes.list(sid, root)).map((e) => e.path)).toEqual([good]);
  }, 60000);

  it('历史补账：空闲会话首次 changesList 只恢复成功子代理编辑且幂等', async () => {
    const sid = 'terminal-subagent-history';
    const good = join(root, 'history-good.ts');
    const bad = join(root, 'history-bad.ts');
    writeFileSync(good, 'good0\n');
    writeFileSync(bad, 'bad0\n');
    const sm = makeSM();
    injectSession(sm, sid, 'kimi', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);
    await changes.scanTurnEnd(sid, root);
    writeFileSync(good, 'good1\n');
    writeFileSync(bad, 'bad1\n');
    const history = vi.spyOn(sessionManagerSeam(sm).messageStore, 'getHydratedAsync').mockResolvedValue([{
      kind: 'tool_call', id: 'tc-h1', turnId: 1, toolCallId: 'history-parent', toolKind: 'task', title: 'task', status: 'completed', createdAt: 1,
      content: {
        progress: {
          transcript: [
            {
              kind: 'tool_call', seq: 1, ts: 1, toolCallId: 'history-good', toolKind: 'edit',
              input: JSON.stringify({ path: good, old_string: 'good0\n', new_string: 'good1\n' }),
            },
            {
              kind: 'tool_call', seq: 2, ts: 2, toolCallId: 'history-bad', toolKind: 'edit',
              input: JSON.stringify({ path: bad, old_string: 'bad0\n', new_string: 'bad1\n' }),
            },
            { kind: 'tool_result', seq: 3, ts: 3, toolCallId: 'history-good', ok: true },
            { kind: 'tool_result', seq: 4, ts: 4, toolCallId: 'history-bad', ok: false },
          ],
        },
      },
    }]);
    const live = sessionManagerSeam(sm).sessions.get(sid)!;
    live.meta.status = 'running';
    expect(await sm.changesList(sid)).toEqual([]);
    expect(history).not.toHaveBeenCalled();

    live.meta.status = 'idle';
    await sm.changesList(sid);
    await vi.waitFor(async () => {
      expect((await sm.changesList(sid)).map((e) => e.path)).toEqual([good]);
    }, { timeout: 10_000 });
    expect((await sm.changesList(sid)).map((e) => e.path)).toEqual([good]);
    expect(history).toHaveBeenCalledTimes(1);
  }, 60000);

  it('历史补账不把已接受文件重新打开为待接受', async () => {
    const sid = 'terminal-subagent-accepted';
    const path = join(root, 'history-accepted.ts');
    writeFileSync(path, 'accepted0\n');
    const sm = makeSM();
    injectSession(sm, sid, 'kimi', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);
    await changes.scanTurnEnd(sid, root);
    writeFileSync(path, 'accepted1\n');
    changes.noteEdit(sid, path, root);
    await changes.accept(sid, root, path);
    vi.spyOn(sessionManagerSeam(sm).messageStore, 'getHydratedAsync').mockResolvedValue([{
      kind: 'tool_call', id: 'tc-h2', turnId: 1, toolCallId: 'accepted-parent', toolKind: 'task', title: 'task', status: 'completed', createdAt: 1,
      content: {
        progress: {
          transcript: [
            {
              kind: 'tool_call', seq: 1, ts: 1, toolCallId: 'accepted-edit', toolKind: 'edit',
              input: JSON.stringify({ path, old_string: 'accepted0\n', new_string: 'accepted1\n' }),
            },
            { kind: 'tool_result', seq: 2, ts: 2, toolCallId: 'accepted-edit', ok: true },
          ],
        },
      },
    }]);
    const entries = await sm.changesList(sid);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.status).toBe('accepted');
  }, 60000);

  it('隔离工作区 changesList 显示 E4 suspected，普通会话保持保守', async () => {
    const sid = 'terminal-managed-suspect';
    const path = join(root, 'managed-suspect.txt');
    writeFileSync(path, 'base\n');
    const sm = makeSM();
    injectSession(sm, sid, 'dsh', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);
    changes.noteFileCapable(sid, 'managed-shell', 'in_progress', 'shell');
    writeFileSync(path, 'shell write\n');
    changes.noteFileCapable(sid, 'managed-shell', 'completed', 'shell');
    await changes.scanTurnEnd(sid, root);

    expect(await sm.changesList(sid)).toEqual([]);
    const live = sessionManagerSeam(sm).sessions.get(sid)!;
    live.meta.worktree = {
      branch: 'cs/test',
      entries: [{ sourceRepo: root, repoRoot: root, branch: 'cs/test', path: root, managed: true, baseCommit: '' }],
    };
    const entries = await sm.changesList(sid);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path, confidence: 'suspected' });
  }, 60000);

  it('历史 shell 补账：JSON 命令与 heredoc 后删除恢复为 E3', async () => {
    const sid = 'terminal-shell-history';
    const deleted = join(root, 'history-shell-deleted.ts');
    const modified = join(root, 'history-shell-modified.ts');
    writeFileSync(deleted, 'delete me\n');
    writeFileSync(modified, 'before\n');
    const sm = makeSM();
    injectSession(sm, sid, 'dsh', root);
    const changes = changesOf(sm);
    await changes.onTurnStart(sid, root);
    await changes.scanTurnEnd(sid, root);
    rmSync(deleted);
    writeFileSync(modified, 'after\n');
    const command = `python3 - <<'PY'\np='history-shell-modified.ts'\ns=open(p).read()\nopen(p,'w').write(s.replace('before','after'))\nPY\nrm -f history-shell-deleted.ts`;
    vi.spyOn(sessionManagerSeam(sm).messageStore, 'getHydratedAsync').mockResolvedValue([{
      kind: 'tool_call', id: 'tc-h3', turnId: 1, toolCallId: 'history-shell', toolKind: 'execute', title: 'shell', status: 'completed', createdAt: 1,
      content: { command: JSON.stringify({ command }) },
    }]);
    await sm.changesList(sid);
    await vi.waitFor(async () => {
      const entries = await sm.changesList(sid);
      expect(new Set(entries.map((e) => e.path))).toEqual(new Set([deleted, modified]));
      expect(entries.find((e) => e.path === deleted)?.status).toBe('deleted');
      expect(entries.find((e) => e.path === modified)?.status).toBe('modified');
    }, { timeout: 10_000 });
  }, 60000);

  it('匿名工具事件用稳定键：终态能关闭 in_progress 留下的开放 intent', async () => {
    const sid = 'terminal-anonymous';
    const tracker = new ChangeTracker();
    await tracker.onTurnStart(sid, root);

    tracker.noteFileCapable(sid, undefined, 'in_progress', 'shell');
    tracker.noteFileCapable(sid, undefined, 'completed', 'shell');

    const intents = Reflect.get(tracker, 'writeIntents') as Map<string, { sessionId: string; end: number | null }>;
    const mine = [...intents.values()].filter((i) => i.sessionId === sid);
    // 随机键会留下 2 条（其中 in_progress 那条 end=null 永不关闭）。
    expect(mine).toHaveLength(1);
    expect(mine[0]?.end).not.toBeNull();
  }, 60000);

  it('★ 回合末 raw diff 失败（afterHash 不可知）：保留上一条 lastWriteHash，不销毁回退闸门', async () => {
    const sid = 'terminal-hash-keep';
    const path = join(root, 'hash-keep.txt');
    writeFileSync(path, 'one\n');
    const tracker = new ChangeTracker();

    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'one\ntwo\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);
    const readHash = (): string | undefined =>
      (JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
        lastWriteHash?: Record<string, string>;
      }).lastWriteHash?.[path];
    const first = readHash();
    expect(typeof first).toBe('string');

    // 第二回合：raw diff 抖动（空 Map → afterHashKnown=false）。
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'one\ntwo\nthree\n');
    tracker.noteEdit(sid, path, root);
    const spy = vi.spyOn(ShadowGit.prototype, 'diffRawBetween').mockResolvedValue(new Map());
    try {
      await tracker.scanTurnEnd(sid, root);
    } finally {
      spy.mockRestore();
    }

    // 旧实现 delete → undefined；不可知时必须保留旧值（保守拦截）。
    expect(readHash()).toBe(first);
  }, 60000);
});

describe('ChangeTracker E2 内容回执（预测-实际精确校验）', () => {
  const root = join(userData, 'work-receipts');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('★ 同回合同一文件多次编辑按事件顺序链式应用', async () => {
    const path = join(root, 'chain.txt');
    writeFileSync(path, 'a\nb\nc\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-chain';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'a\nX\nY\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'r1',
      status: 'completed',
      receipt: { path, toolCallId: 'r1', kind: 'replace', oldText: 'b', newText: 'X' },
    });
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'r2',
      status: 'completed',
      receipt: { path, toolCallId: 'r2', kind: 'replace', oldText: 'c', newText: 'Y' },
    });
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    // 链式实现：base(a/b/c) → b→X → c→Y = a/X/Y。只应用最后一条的实现会 mismatch。
    expect(entry?.verified).toBe(true);
  }, 60000);

  it('★ 同一工具后续终态帧不带 diff：不得把已绑定的回执链标成 receiptless', async () => {
    const path = join(root, 'terminal-no-diff.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-terminal-frame';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'written\n');
    // tool_use 帧：带内容回执。
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w1',
      status: 'in_progress',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'written\n' },
    });
    // tool_result 终态帧：只带 text（Claude 普通收卡不带 diff）。
    tracker.noteEdit(sid, path, root, { toolCallId: 'w1', status: 'completed' });
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry?.verified).toBe(true);
  }, 60000);

  it('★ 回执内容与实际写盘不符 → 降审计（不进主清单、不冒认 success）', async () => {
    const path = join(root, 'mismatch.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-mismatch';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'actual-written\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w1',
      status: 'completed',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'predicted-content\n' },
    });
    await tracker.scanTurnEnd(sid, root);

    const listed = await tracker.list(sid, root);
    expect(listed.map((e) => e.path)).not.toContain(path);
    const audited = await tracker.auditList(sid, root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
    expect(audited.widened).toBeGreaterThan(0);
    // 本回合新挂上的 touched/evidence 已被回收（文件不能继续留在回退轨）。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      touched?: Record<string, unknown>;
      evidence?: Record<string, unknown>;
    };
    expect(ledger.touched?.[path]).toBeUndefined();
    expect(ledger.evidence?.[path]).toBeUndefined();
  }, 60000);

  it('★ 回执只绑定 content.diff.path：locations 的其它路径不得被误判 mismatch', async () => {
    const a = join(root, 'bind-a.txt');
    const b = join(root, 'bind-b.txt');
    writeFileSync(a, 'a-base\n');
    writeFileSync(b, 'b-base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-bind';
    await tracker.onTurnStart(sid, root);
    writeFileSync(a, 'a-written\n');
    writeFileSync(b, 'b-written\n');
    // A 的回执正确；B 以 locations 上报，但 receipt.path 仍指向 A（不得绑定到 B）。
    tracker.noteEdit(sid, a, root, {
      toolCallId: 't1',
      status: 'completed',
      receipt: { path: a, toolCallId: 't1', kind: 'full', newText: 'a-written\n' },
    });
    tracker.noteEdit(sid, b, root, {
      toolCallId: 't1',
      status: 'completed',
      receipt: { path: a, toolCallId: 't1', kind: 'full', newText: 'a-written\n' },
    });
    await tracker.scanTurnEnd(sid, root);

    const entries = await tracker.list(sid, root);
    expect(entries.find((e) => e.path === a)?.verified).toBe(true);
    // B 无回执 → verified=false，但仍进主清单（不能因“回执指向别处”被丢弃）。
    expect(entries.find((e) => e.path === b)?.verified).toBe(false);
  }, 60000);

  it('无回执的引擎（opencode/codex/MultiEdit）保持可见但 verified=false', async () => {
    const path = join(root, 'no-receipt.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-none';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'changed\n');
    tracker.noteEdit(sid, path, root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    expect(entry?.verified).toBe(false);
  }, 60000);

  it('★ CRLF：回执 LF、磁盘写 CRLF 仍按原始字节候选精确匹配', async () => {
    const path = join(root, 'crlf.txt');
    writeFileSync(path, 'a\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-crlf';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'a\r\nX\r\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w1',
      status: 'completed',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'a\nX\n' },
    });
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry?.verified).toBe(true);
  }, 60000);

  it('★ 未具名 shell 窗口命中 → unknown（不降级、不 mismatch）', async () => {
    const path = join(root, 'unnamed-shell.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-unnamed-shell';
    await tracker.onTurnStart(sid, root);
    tracker.noteFileCapable(sid, 'sh1', 'in_progress', 'shell');
    writeFileSync(path, 'actual\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w1',
      status: 'completed',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'predicted\n' },
    });
    tracker.noteFileCapable(sid, 'sh1', 'completed', 'shell');
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    expect(entry?.verified).toBe(false);
    // 不降审计：没有其它具名证据，但未具名 shell 让校验只能 unknown。
    const audited = await tracker.auditList(sid, root);
    expect(audited.widened).toBe(0);
  }, 60000);

  it('★ 具名 shell 窗口命中 → mismatch 降级 E3 保留（不回退轨、不进 eventFiles）', async () => {
    const path = join(root, 'named-shell.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-named-shell';
    await tracker.onTurnStart(sid, root);
    tracker.noteFileCapable(sid, 'sh1', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [path], root, { toolCallId: 'sh1' });
    writeFileSync(path, 'actual\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w1',
      status: 'completed',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'predicted\n' },
    });
    tracker.noteFileCapable(sid, 'sh1', 'completed', 'shell');
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    expect(entry?.verified).toBe(false);
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      turns?: { files: string[]; eventFiles?: string[]; stats?: Record<string, { tier?: string }> }[];
    };
    expect(ledger.turns?.[0]?.files).toContain('named-shell.txt');
    expect(ledger.turns?.[0]?.eventFiles ?? []).not.toContain('named-shell.txt');
    expect(ledger.turns?.[0]?.stats?.['named-shell.txt']?.tier).toBe('E3');
  }, 60000);

  it('★ 具名 shell 但文件已被别会话台账持有 → 不进 mine', async () => {
    const root2 = join(userData, 'work-receipts-e3-other');
    mkdirSync(root2, { recursive: true });
    const path = join(root2, 'shared.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();

    // 另一会话先写并落账，持有该 rel。
    await tracker.onTurnStart('receipt-e3-other', root2);
    writeFileSync(path, 'other\n');
    tracker.noteEdit('receipt-e3-other', path, root2);
    await tracker.scanTurnEnd('receipt-e3-other', root2);

    const sid = 'receipt-e3-mine';
    await tracker.onTurnStart(sid, root2);
    tracker.noteFileCapable(sid, 'sh1', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [path], root2, { toolCallId: 'sh1' });
    writeFileSync(path, 'mine\n');
    tracker.noteEdit(sid, path, root2, {
      toolCallId: 'w1',
      status: 'completed',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'predicted\n' },
    });
    tracker.noteFileCapable(sid, 'sh1', 'completed', 'shell');
    await tracker.scanTurnEnd(sid, root2);

    // ledgeredByOther → mismatch 只能进审计，不得挂进本会话回退轨。
    expect((await tracker.list(sid, root2)).map((e) => e.path)).not.toContain(path);
    const audited = await tracker.auditList(sid, root2);
    expect(audited.entries.map((e) => e.path)).toContain(path);
  }, 60000);

  it('★ 链尾回执来自失败工具 → unknown（失败工具可能成功写过盘，不得 mismatch）', async () => {
    const path = join(root, 'failed-receipt.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-failed';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'right\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'b1',
      status: 'completed',
      receipt: { path, toolCallId: 'b1', kind: 'full', newText: 'right\n' },
    });
    writeFileSync(path, 'wrong\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'a1',
      status: 'in_progress',
      receipt: { path, toolCallId: 'a1', kind: 'full', newText: 'wrong\n' },
    });
    tracker.noteEdit(sid, path, root, { toolCallId: 'a1', status: 'failed' });
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    expect(entry?.verified).toBe(false);
  }, 60000);

  it('回执 + 无回执写者并存 / opaque 写者 → unknown 不降级', async () => {
    const path = join(root, 'receiptless.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'receipt-mixed';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'changed\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w1',
      status: 'completed',
      receipt: { path, toolCallId: 'w1', kind: 'full', newText: 'changed\n' },
    });
    // 同 rel 还有一个没有回执的成功写者（例如 MultiEdit）。
    tracker.noteEdit(sid, path, root, { toolCallId: 'e2', status: 'completed' });
    await tracker.scanTurnEnd(sid, root);
    let entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    expect(entry).toBeTruthy();
    expect(entry?.verified).toBe(false);

    const path2 = join(root, 'opaque.txt');
    writeFileSync(path2, 'base2\n');
    const sid2 = 'receipt-opaque';
    await tracker.onTurnStart(sid2, root);
    writeFileSync(path2, 'changed2\n');
    tracker.noteEdit(sid2, path2, root, {
      toolCallId: 'w2',
      status: 'completed',
      receipt: { path: path2, toolCallId: 'w2', kind: 'full', newText: 'changed2\n' },
    });
    // 子代理任务 / 无路径编辑：整回合 E2 回执链不可信。
    tracker.noteOpaqueWrite(sid2);
    await tracker.scanTurnEnd(sid2, root);
    entry = (await tracker.list(sid2, root)).find((e) => e.path === path2);
    expect(entry).toBeTruthy();
    expect(entry?.verified).toBe(false);
  }, 60000);
});

describe('gitBlobHashHex（按 afterHash 长度选算法）', () => {
  it('sha1 / sha256 已知向量', () => {
    const bytes = Buffer.from('hello\n', 'utf8');
    expect(gitBlobHashHex(bytes, 'sha1')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(gitBlobHashHex(bytes, 'sha256')).toBe('2cf8d83d9ee29543b34a87727421fdecb7e3f3a183d337639025de576db9ebb4');
  });
});

describe('ChangeTracker 回合序号（turnSeq）', () => {
  const root = join(userData, 'work-turn-seq');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  interface TurnSeqLedgerView {
    marks: { messageId: string; ts: number; turnSeq?: number }[];
    turns: { ts: number; turnSeq?: number; files: string[] }[];
    nextTurnSeq?: number;
    touched: Record<string, number>;
    lastWriteHash: Record<string, string>;
  }
  const readLedger = (sid: string): TurnSeqLedgerView =>
    JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as TurnSeqLedgerView;
  it('onTurnStart / markPrompt / scanTurnEnd 同步分配并持久化单调序号', async () => {
    const path = join(root, 'seq.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'turn-seq-basic';
    await tracker.markPrompt(sid, root, 'm1'); // 正常提问：mark 先于回合
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    let ledger = readLedger(sid);
    expect(ledger.marks?.[0]?.turnSeq).toBe(1);
    expect(ledger.turns?.[0]?.turnSeq).toBe(1);
    expect(ledger.nextTurnSeq).toBeGreaterThanOrEqual(2);

    // 新进程（重新载入台账）第二回合必须拿到 2（不得回到 1）。
    const reloaded = new ChangeTracker();
    await reloaded.onTurnStart(sid, root);
    writeFileSync(path, 'v2\n');
    reloaded.noteEdit(sid, path, root);
    await reloaded.scanTurnEnd(sid, root);
    ledger = readLedger(sid);
    expect(ledger.turns?.[1]?.turnSeq).toBe(2);
  }, 60000);

  it('★ 普通 markPrompt 永不借用运行中的 pending（即使 pending 未闭合）；steer 显式共享才借', async () => {
    const tracker = new ChangeTracker();
    const sid = 'turn-seq-normal-running';
    await tracker.onTurnStart(sid, root); // seq=1, next=2
    // 普通提问不传 shareRunningTurn：必须取 nextTurnSeq=2（借用 pending
    // 的实现会得 1 —— 若上一回合扫描在途，undo 会多撤一回合）。
    await tracker.markPrompt(sid, root, 'normal');
    expect(readLedger(sid).marks?.[0]?.turnSeq).toBe(2);

    const sid2 = 'turn-seq-steer-running';
    await tracker.onTurnStart(sid2, root); // seq=1
    // steer 显式共享运行回合：mark 属于当前运行回合。
    await tracker.markPrompt(sid2, root, 'steer', { shareRunningTurn: true });
    expect(readLedger(sid2).marks?.[0]?.turnSeq).toBe(1);
  }, 60000);

  it('★ noteTurnEnded 后 markPrompt 不复用已结束回合的 seq（普通/steer 一律取 nextTurnSeq）', async () => {
    const tracker = new ChangeTracker();
    const sid = 'turn-seq-closed';
    await tracker.onTurnStart(sid, root); // seq=1, next=2
    tracker.noteTurnEnded(sid);
    await tracker.markPrompt(sid, root, 'steer-after-end', { shareRunningTurn: true });
    expect(readLedger(sid).marks?.[0]?.turnSeq).toBe(2);

    const sid2 = 'turn-seq-closed-normal';
    await tracker.onTurnStart(sid2, root); // seq=1, next=2
    tracker.noteTurnEnded(sid2);
    // 普通提问（不传 shareRunningTurn）在 pending 闭合后同样取 nextTurnSeq。
    await tracker.markPrompt(sid2, root, 'normal-after-end');
    expect(readLedger(sid2).marks?.[0]?.turnSeq).toBe(2);
  }, 60000);

  it('★ undoRevert 优先按 turnSeq 选回合；旧台账无 seq 时回退 ts 比较', async () => {
    const mk = async (sid: string): Promise<{ path: string; file: string }> => {
      const path = join(root, `${sid}.txt`);
      writeFileSync(path, 'base\n');
      const tracker = new ChangeTracker();
      await tracker.markPrompt(sid, root, 'm1');
      await tracker.onTurnStart(sid, root);
      writeFileSync(path, 'changed\n');
      tracker.noteEdit(sid, path, root);
      await tracker.scanTurnEnd(sid, root);
      return { path, file: join(userData, 'changes', `${sid}.json`) };
    };

    // seq 口径：turn.turnSeq=2 >= mark.turnSeq=1（ts 关系故意反转）。
    const a = await mk('turn-seq-undo-a');
    let ledger = readLedger('turn-seq-undo-a');
    ledger.marks[0]!.ts = 1;
    ledger.marks[0]!.turnSeq = 1;
    ledger.turns[0]!.ts = 0;
    ledger.turns[0]!.turnSeq = 2;
    ledger.touched[a.path] = 0;
    writeFileSync(a.file, JSON.stringify(ledger));
    const t1 = new ChangeTracker();
    await t1.undoRevert('turn-seq-undo-a', root, 'm1');
    expect(readFileSync(a.path, 'utf8')).toBe('base\n');

    // 无 seq：ts 回退（turn.ts=0 < mark.ts=1 → 回合不被选中）。用错误的
    // lastWriteHash 卡住整文件还原分支，证明「不还原」而不是「回了但被拒」。
    const b = await mk('turn-seq-undo-b');
    ledger = readLedger('turn-seq-undo-b');
    delete ledger.marks[0]!.turnSeq;
    delete ledger.turns[0]!.turnSeq;
    ledger.marks[0]!.ts = 1;
    ledger.turns[0]!.ts = 0;
    ledger.touched[b.path] = 0;
    ledger.lastWriteHash[b.path] = '0000000000000000000000000000000000000000';
    writeFileSync(b.file, JSON.stringify(ledger));
    const t2 = new ChangeTracker();
    await t2.undoRevert('turn-seq-undo-b', root, 'm1');
    expect(readFileSync(b.path, 'utf8')).toBe('changed\n');
  }, 60000);

  it('旧台账/损坏序号：非正整数 turnSeq 被丢弃，nextTurnSeq 从 1 起且旧记录仍可加载', async () => {
    const sid = 'turn-seq-legacy';
    const dir = join(userData, 'changes');
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(dir, `${sid}.json`),
      JSON.stringify({
        baselineHash: null,
        touched: {},
        marks: [
          { messageId: 'corrupt-zero', hash: '0'.repeat(40), ts: now, turnSeq: 0 },
          { messageId: 'legacy', hash: '0'.repeat(40), ts: now },
        ],
        turns: [
          { before: '0'.repeat(40), after: '0'.repeat(40), files: [], ts: now, turnSeq: -2 },
          { before: '0'.repeat(40), after: '0'.repeat(40), files: [], ts: now, turnSeq: 1.5 },
        ],
        nextTurnSeq: 0,
      }),
    );
    const tracker = new ChangeTracker();
    await tracker.markPrompt(sid, root, 'new-mark');
    const ledger = readLedger(sid);
    // 0 / 负数 / 小数一律按损坏丢弃；旧台账无 seq 保持缺省。
    expect(ledger.marks?.[0]?.turnSeq).toBeUndefined();
    expect(ledger.marks?.[1]?.turnSeq).toBeUndefined();
    expect(ledger.turns?.[0]?.turnSeq).toBeUndefined();
    expect(ledger.turns?.[1]?.turnSeq).toBeUndefined();
    // 无任何合法序号 → nextTurnSeq 从 1 起（损坏的 0 不得当合法下界）。
    expect(ledger.nextTurnSeq).toBe(1);
    expect(ledger.marks?.[2]?.turnSeq).toBe(1);
  }, 60000);

  it('★ 同一 turnSeq 的两条 mark：undoRevert(m2) 后 m1 仍在、m2 已删（修剪仍按 ts）', async () => {
    const path = join(root, 'seq-prune.txt');
    writeFileSync(path, 'base\n');
    const sid = 'turn-seq-prune';
    const tracker = new ChangeTracker();
    await tracker.markPrompt(sid, root, 'm1');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'changed\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    const file = join(userData, 'changes', `${sid}.json`);
    const ledger = JSON.parse(readFileSync(file, 'utf8')) as {
      marks: { messageId: string; hash: string; ts: number; turnSeq?: number }[];
    };
    const hash = ledger.marks[0]!.hash;
    ledger.marks = [
      { messageId: 'm1', hash, ts: 1, turnSeq: 1 },
      { messageId: 'm2', hash, ts: 2, turnSeq: 1 },
    ];
    writeFileSync(file, JSON.stringify(ledger));

    const t2 = new ChangeTracker();
    await t2.undoRevert(sid, root, 'm2');
    const after = readLedger(sid);
    expect(after.marks?.map((m) => m.messageId)).toContain('m1');
    expect(after.marks?.map((m) => m.messageId)).not.toContain('m2');
  }, 60000);
});

describe('ChangeTracker undoPreview 外部改写提示（stale/unknown）', () => {
  const root = join(userData, 'work-undo-preview');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('★ 回合后外部改写 → stale；文件仍留在回退预览里（只提示不阻断）', async () => {
    const path = join(root, 'stale.txt');
    // 外部改写放在与回合编辑**不同**的行：同位置改写会被合并预检判成
    // merge-conflict 并移出 files（口径更准，不是回归）。
    writeFileSync(path, 'l1\nl2\nl3\n');
    const tracker = new ChangeTracker();
    const sid = 'undo-preview-stale';
    await tracker.markPrompt(sid, root, 'm1');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\nl2\nl3\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);
    // 回合后外部编辑（不同行）。
    writeFileSync(path, 'v1\nl2\nv3-external\n');

    const preview = await tracker.undoPreview(sid, root, 'm1');
    expect(preview?.files.map((f) => f.path)).toContain(path);
    expect(preview?.stale).toContain(path);
    expect(preview?.unknown ?? []).not.toContain(path);
    expect(preview?.skipped?.[path]).toBeUndefined();
  }, 60000);

  it('afterHashKnown=false → unknown（不得当成 stale）', async () => {
    const path = join(root, 'unknown.txt');
    writeFileSync(path, 'l1\nl2\nl3\n');
    const tracker = new ChangeTracker();
    const sid = 'undo-preview-unknown';
    await tracker.markPrompt(sid, root, 'm1');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\nl2\nl3\n');
    tracker.noteEdit(sid, path, root);
    const spy = vi.spyOn(ShadowGit.prototype, 'diffRawBetween').mockResolvedValue(new Map());
    try {
      await tracker.scanTurnEnd(sid, root);
    } finally {
      spy.mockRestore();
    }
    // 外部改写不同行，避免被合并预检移出 files。
    writeFileSync(path, 'v1\nl2\nv3-external\n');

    const preview = await tracker.undoPreview(sid, root, 'm1');
    expect(preview?.files.map((f) => f.path)).toContain(path);
    expect(preview?.unknown).toContain(path);
    expect(preview?.stale ?? []).not.toContain(path);
    expect(preview?.skipped?.[path]).toBeUndefined();
  }, 60000);

  it('diffStatDetailedChecked 失败 → unknown，不输出 stale', async () => {
    const path = join(root, 'checked-fail.txt');
    writeFileSync(path, 'l1\nl2\nl3\n');
    const tracker = new ChangeTracker();
    const sid = 'undo-preview-checked-fail';
    await tracker.markPrompt(sid, root, 'm1');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\nl2\nl3\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);
    writeFileSync(path, 'v1\nl2\nv3-external\n');

    const spy = vi
      .spyOn(ShadowGit.prototype, 'diffStatDetailedChecked')
      .mockResolvedValue({ ok: false, changes: new Map() });
    let preview;
    try {
      preview = await tracker.undoPreview(sid, root, 'm1');
    } finally {
      spy.mockRestore();
    }
    expect(preview?.unknown).toContain(path);
    expect(preview?.stale ?? []).not.toContain(path);
    expect(preview?.skipped?.[path]).toBeUndefined();
  }, 60000);

  it('旧台账 afterHashKnown 缺省 + afterHash=null → unknown（不得判 stale）', async () => {
    const path = join(root, 'legacy-unknown.txt');
    writeFileSync(path, 'l1\nl2\nl3\n');
    const tracker = new ChangeTracker();
    const sid = 'undo-preview-legacy-unknown';
    await tracker.markPrompt(sid, root, 'm1');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\nl2\nl3\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);
    writeFileSync(path, 'v1\nl2\nv3-external\n');

    // 旧台账：缺 afterHashKnown 且 afterHash=null（旧版无法区分「回合末删除」
    // 与「raw diff 不可知」）。
    const file = join(userData, 'changes', `${sid}.json`);
    const ledger = JSON.parse(readFileSync(file, 'utf8')) as {
      turns: { stats: Record<string, Record<string, unknown>> }[];
    };
    const stat = ledger.turns[0]!.stats['legacy-unknown.txt']!;
    delete stat.afterHashKnown;
    stat.afterHash = null;
    writeFileSync(file, JSON.stringify(ledger));

    const reloaded = new ChangeTracker();
    const preview = await reloaded.undoPreview(sid, root, 'm1');
    expect(preview?.files.map((f) => f.path)).toContain(path);
    expect(preview?.unknown).toContain(path);
    expect(preview?.stale ?? []).not.toContain(path);
  }, 60000);
});

describe('ChangeTracker undoPreview 信任信息（skipped / sharedTurn）', () => {
  const root = join(userData, 'work-undo-trust');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('★ steer mark 记 sharedTurn 且跨重启保留；普通 mark 不带', async () => {
    const tracker = new ChangeTracker();
    const sid = 'undo-shared-turn';
    const path = join(root, 'shared-turn.txt');
    writeFileSync(path, 'base\n');
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\n');
    tracker.noteEdit(sid, path, root);
    await tracker.markPrompt(sid, root, 'steer-m', { shareRunningTurn: true });

    // 同一未闭合回合借用 seq → 预览提示「会连带回退本回合更早编辑」。
    expect((await tracker.undoPreview(sid, root, 'steer-m'))?.sharedTurn).toBe(true);
    // 跨重启（新实例从磁盘台账加载）仍保留。
    expect((await new ChangeTracker().undoPreview(sid, root, 'steer-m'))?.sharedTurn).toBe(true);

    // 普通 mark（不借 seq）不得带提示 —— 退化实现若对所有 mark 落标记会红。
    await tracker.markPrompt(sid, root, 'plain-m');
    expect((await tracker.undoPreview(sid, root, 'plain-m'))?.sharedTurn).toBeUndefined();
  }, 60000);

  it('★ shared-no-attribution：B 的 mark 后 A 继续落账，B 只 noteEdit 不启动回合', async () => {
    const tracker = new ChangeTracker();
    const sidA = 'undo-shared-a';
    const sidB = 'undo-shared-b';
    const path = join(root, 'shared-attr.txt');
    writeFileSync(path, 'base\n');
    // A 第一回合认领文件并落账。
    await tracker.onTurnStart(sidA, root);
    writeFileSync(path, 'A1\n');
    tracker.noteEdit(sidA, path, root);
    await tracker.scanTurnEnd(sidA, root);
    // B 在此之后拍 mark。
    await tracker.markPrompt(sidB, root, 'bm');
    // A 再改一回合（mark 之后的差异）。
    await tracker.onTurnStart(sidA, root);
    writeFileSync(path, 'A2\n');
    tracker.noteEdit(sidA, path, root);
    await tracker.scanTurnEnd(sidA, root);
    // B 不启动回合、仅 noteEdit：E2 铁证不会落入 pending，避免绕过
    // ledgeredByOther（正确实现下 B 必须被判共享归因）。
    tracker.noteEdit(sidB, path, root);

    const preview = await tracker.undoPreview(sidB, root, 'bm');
    expect(preview?.skipped?.[path]).toBe('shared-no-attribution');
    expect(preview?.files.some((f) => f.path === path)).toBe(false);
  }, 60000);

  it('★ isForeign 且与 mark 零差异 → 不进 skipped（不做 diff 门控会幻影刷屏）', async () => {
    const tracker = new ChangeTracker();
    const sidA = 'undo-foreign-ghost-a';
    const sidB = 'undo-foreign-ghost-b';
    const path = join(root, 'foreign-ghost.txt');
    writeFileSync(path, 'base\n');
    // A 回合认领该文件 → 对本会话 B 而言它是「历史错挂的别会话文件」。
    await tracker.onTurnStart(sidA, root);
    writeFileSync(path, 'A1\n');
    tracker.noteEdit(sidA, path, root);
    await tracker.scanTurnEnd(sidA, root);
    // B 在自己 mark 之后仅登记路径，磁盘相对 mark 快照零差异。
    await tracker.markPrompt(sidB, root, 'ghost-m');
    tracker.noteEdit(sidB, path, root);

    const preview = await tracker.undoPreview(sidB, root, 'ghost-m');
    // 退化实现（在 stat 之前无条件记因）会把该文件永久列进「不会回退的文件」。
    expect(preview?.skipped?.[path]).toBeUndefined();
    expect(preview?.files.some((f) => f.path === path)).toBe(false);
  }, 60000);

  it('★ git-invisible：mark 后编辑嵌套仓库文件 → skipped=git-invisible', async () => {
    const tracker = new ChangeTracker();
    const sid = 'undo-git-invisible';
    // 必须是**真实**嵌套仓库（有 HEAD 提交）：影子 git 的 add -A 只记 gitlink，
    // 不下钻其内文件；空 .git 目录仍会被当普通目录递归收录。
    const nested = join(root, 'nested');
    mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: nested });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: nested });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: nested });
    writeFileSync(join(nested, 'seed.txt'), 'seed\n');
    execFileSync('git', ['add', '-A'], { cwd: nested });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: nested });

    const path = join(nested, 'inside.txt');
    writeFileSync(path, 'base\n');
    await tracker.markPrompt(sid, root, 'm');
    writeFileSync(path, 'changed\n');
    tracker.noteEdit(sid, path, root);

    const preview = await tracker.undoPreview(sid, root, 'm');
    expect(preview?.skipped?.[path]).toBe('git-invisible');
    expect(preview?.files.some((f) => f.path === path)).toBe(false);
  }, 60000);

  it('★ suspect-only：工具窗口内无事件/无具名路径写入 → skipped=suspect-only', async () => {
    const tracker = new ChangeTracker();
    const sid = 'undo-suspect-only';
    const path = join(root, 'suspect-only.txt');
    writeFileSync(path, 'base\n');
    await tracker.markPrompt(sid, root, 'm');
    await tracker.onTurnStart(sid, root);
    tracker.noteFileCapable(sid, 'cmd-1', 'in_progress', 'shell');
    writeFileSync(path, 'suspect\n');
    tracker.noteFileCapable(sid, 'cmd-1', 'completed', 'shell');
    await tracker.scanTurnEnd(sid, root);

    const preview = await tracker.undoPreview(sid, root, 'm');
    // 疑似轨不进回退集，但比「未归属」更可解释。
    expect(preview?.skipped?.[path]).toBe('suspect-only');
    expect(preview?.unattributed).toBe(0);
  }, 60000);

  it('★ merge-conflict 预检：同位置外部改写 → 移出 files 并记 skipped', async () => {
    const tracker = new ChangeTracker();
    const sid = 'undo-merge-conflict';
    const path = join(root, 'conflict.txt');
    const base = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
    writeFileSync(path, base);
    await tracker.markPrompt(sid, root, 'm');
    await tracker.onTurnStart(sid, root);
    const mine = base.replace('l1\n', 'MINE\n');
    writeFileSync(path, mine);
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);
    // 回合外把同一行改成另一内容：执行时三方合并必冲突。
    writeFileSync(path, mine.replace('MINE\n', 'EXTERNAL\n'));

    const preview = await tracker.undoPreview(sid, root, 'm');
    expect(preview?.files.some((f) => f.path === path)).toBe(false);
    expect(preview?.skipped?.[path]).toBe('merge-conflict');
    expect(preview?.unattributed).toBe(0);
  }, 60000);
});

describe('ChangeTracker 补充审核修复（R1/R2/B1-B4/B6）', () => {
  const root = join(userData, 'work-fix-round');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });

  it('★ R1 多行模板字面量内部缩进不算纯格式（语义行数不得清零）', async () => {
    const path = join(root, 'multi-template.ts');
    // 模板字面量跨三行：变更行（第 2 行）自身既无引号也无反引号。
    writeFileSync(path, 'export const msg = `\n  Hello\n`;\n');
    const tracker = new ChangeTracker();
    const sid = 'fix-r1-multiline-template';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'export const msg = `\n    Hello\n`;\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);

    const entry = (await tracker.list(sid, root)).find((e) => e.path === path);
    // -w 会整条省略该文件（空白差异），但这是字符串值变更：不得清零。
    // 退化实现（只按变更行 trim 比较）会给出 0/0 + formatting —— 本用例必须红。
    expect(entry?.adds).toBe(1);
    expect(entry?.dels).toBe(1);
    expect(entry?.formatting).toBeUndefined();
  }, 60000);

  it('★ R2 mismatch 降级清掉旧 accepted 行，且审计宽召回仍可见', async () => {
    const path = join(root, 'accepted-then-mismatch.txt');
    writeFileSync(path, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'fix-r2-accepted-mismatch';
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v1\n');
    tracker.noteEdit(sid, path, root);
    await tracker.scanTurnEnd(sid, root);
    await tracker.accept(sid, root, path);
    expect((await tracker.list(sid, root)).find((e) => e.path === path)?.status).toBe('accepted');

    // 回合2：回执预测的内容与实际写盘不符。
    await tracker.onTurnStart(sid, root);
    writeFileSync(path, 'v2-actual\n');
    tracker.noteEdit(sid, path, root, {
      toolCallId: 'w2',
      status: 'completed',
      receipt: { path, toolCallId: 'w2', kind: 'full', newText: 'predicted\n' },
    });
    await tracker.scanTurnEnd(sid, root);

    // 退化实现：accepted 未清 → list() 复活旧 accepted 行、auditList 的
    // covered(touched ∪ accepted) 又把它挡在宽召回之外（两轨都不可见）。
    const listed = await tracker.list(sid, root);
    expect(listed.map((e) => e.path)).not.toContain(path);
    const audited = await tracker.auditList(sid, root);
    expect(audited.entries.map((e) => e.path)).toContain(path);
    expect(audited.widened).toBeGreaterThan(0);
  }, 60000);

  it('★ B1 steer mark 的快照期间回合结束 → 不得绑定已结束回合的 seq', async () => {
    const tracker = new ChangeTracker();
    const sid = 'fix-b1-steer-closed-during-snapshot';
    await tracker.onTurnStart(sid, root); // seq=1, next=2

    const orig = ShadowGit.prototype.snapshot;
    let enteredResolve!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    let armed = false;
    const spy = vi
      .spyOn(ShadowGit.prototype, 'snapshot')
      .mockImplementation(async function (this: ShadowGit, snapshotRoot: string) {
        calls += 1;
        if (armed) {
          armed = false;
          enteredResolve();
          await gate;
        }
        return orig.call(this, snapshotRoot);
      });
    try {
      armed = true;
      const marking = tracker.markPrompt(sid, root, 'steer', { shareRunningTurn: true });
      await entered;
      // 快照尚未返回时回合结束（scanTurnEnd 仍在排队）。
      tracker.noteTurnEnded(sid);
      release();
      await marking;
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBeGreaterThan(0);
    // 退化实现会写旧 pending.seq=1 → undo 把已结束回合判成「mark 之后」并多撤。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      marks?: { turnSeq?: number }[];
    };
    expect(ledger.marks?.[0]?.turnSeq).toBe(2);
  }, 60000);

  it('★ B2 onTurnStart 快照期间 rebind → 不得用旧 state 覆盖新根 pending', async () => {
    const rootA = join(root, 'b2-a');
    const rootB = join(root, 'b2-b');
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    writeFileSync(join(rootA, 'before.txt'), 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'fix-b2-rebind-during-start';
    await tracker.onTurnStart(sid, rootA);
    await tracker.scanTurnEnd(sid, rootA); // 首回合完成，台账序号推进

    const orig = ShadowGit.prototype.snapshot;
    let enteredResolve!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => {
      enteredResolve = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let armed = false;
    const spy = vi
      .spyOn(ShadowGit.prototype, 'snapshot')
      .mockImplementation(async function (this: ShadowGit, snapshotRoot: string) {
        if (armed) {
          armed = false;
          enteredResolve();
          await gate;
        }
        return orig.call(this, snapshotRoot);
      });
    try {
      armed = true;
      const starting = tracker.onTurnStart(sid, rootA);
      await entered;
      // 快照期间引擎把会话搬到新根（running=true：新根重建基线/pending）。
      await tracker.rebindRoot(sid, rootB, true);
      release();
      await starting;
    } finally {
      spy.mockRestore();
    }

    // 退化实现：旧 onTurnStart 恢复后把 pending 覆盖成旧根 hash，换根后本回合
    // 的编辑无法 diff → 无回合归因（confidence=legacy）。
    const pathB = join(rootB, 'after-rebind.ts');
    writeFileSync(pathB, 'v1\n');
    tracker.noteEdit(sid, pathB, rootB);
    await tracker.scanTurnEnd(sid, rootB);
    const entry = (await tracker.list(sid, rootB)).find((e) => e.path === pathB);
    expect(entry?.confidence).toBe('confirmed');
  }, 60000);

  it('★ B3 排队扫描消费 noteTurnEnded 的回合，不误扫下一回合', async () => {
    const r = join(root, 'b3');
    mkdirSync(r, { recursive: true });
    const first = join(r, 'first.txt');
    const second = join(r, 'second.txt');
    writeFileSync(first, 'base\n');
    const tracker = new ChangeTracker();
    const sid = 'fix-b3-queued-scan';

    await tracker.onTurnStart(sid, r); // 回合 N（seq=1）
    writeFileSync(first, 'turn1\n');
    tracker.noteEdit(sid, first, r);
    tracker.noteTurnEnded(sid); // N 的 scanTurnEnd 在串行链里排队，暂不执行

    await tracker.onTurnStart(sid, r); // 排队期间回合 N+1 已开始（seq=2）
    writeFileSync(second, 'turn2\n');
    tracker.noteEdit(sid, second, r);

    // 轮到 N 的扫描：必须消费 N 的 closed pending，而不是当前 N+1 的。
    await tracker.scanTurnEnd(sid, r);
    // 再轮到 N+1。
    await tracker.scanTurnEnd(sid, r);

    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      turns?: { turnSeq?: number; files: string[] }[];
    };
    expect(ledger.turns?.map((t) => t.turnSeq)).toEqual([1, 2]);
    expect(ledger.turns?.find((t) => t.turnSeq === 1)?.files).toContain('first.txt');
    expect(ledger.turns?.find((t) => t.turnSeq === 2)?.files).toContain('second.txt');
  }, 60000);

  it('★ B4 回退预览 batch 含已删除文件时，其余文件仍可判 stale', async () => {
    const r = join(root, 'b4');
    mkdirSync(r, { recursive: true });
    const a = join(r, 'a.txt');
    const b = join(r, 'b.txt');
    writeFileSync(a, 'l1\nl2\nl3\n');
    writeFileSync(b, 'l1\nl2\nl3\n');
    const tracker = new ChangeTracker();
    const sid = 'fix-b4-deleted-scope';
    await tracker.markPrompt(sid, r, 'm1');
    await tracker.onTurnStart(sid, r);
    writeFileSync(a, 'a1\nl2\nl3\n');
    // 本回合删除 b（仍是回退 target；b 不在磁盘 → 详细 diff 的 scope 不得
    // 包含它，否则整批 128 会让 a 的 stale 一起丢失）。
    rmSync(b, { force: true });
    tracker.noteEdit(sid, a, r);
    tracker.noteEdit(sid, b, r);
    await tracker.scanTurnEnd(sid, r);
    // 回合后：a 被外部改写（不同行，避免被合并预检判成 merge-conflict）。
    writeFileSync(a, 'a1\nl2\na3-external\n');

    const preview = await tracker.undoPreview(sid, r, 'm1');
    expect(preview?.files.map((f) => f.path)).toEqual(expect.arrayContaining([a, b]));
    // 退化实现：scope 含已删除 b → `git add -A -- a b` 128 → 整批 unknown，a 的
    // stale 也一起丢失。
    expect(preview?.stale).toContain(a);
    expect(preview?.unknown ?? []).not.toContain(a);
  }, 60000);

  it('★ B6 未结算回合在途时 stale 降级 unknown（不误报外部改写）', async () => {
    const r = join(root, 'b6');
    mkdirSync(r, { recursive: true });
    const path = join(r, 'unsettled.txt');
    writeFileSync(path, 'l1\nl2\nl3\n');
    const tracker = new ChangeTracker();
    const sid = 'fix-b6-unsettled';
    await tracker.markPrompt(sid, r, 'm1');
    await tracker.onTurnStart(sid, r);
    writeFileSync(path, 'turn1\nl2\nl3\n');
    tracker.noteEdit(sid, path, r);
    await tracker.scanTurnEnd(sid, r);

    // 下一回合已开始但尚未结算：磁盘差异可能来自本会话最新回合，不是外部。
    // 改不同行，避免被合并预检判成 merge-conflict（那会移出 files）。
    await tracker.onTurnStart(sid, r);
    writeFileSync(path, 'turn1\nl2\nlatest-turn-write\n');

    const preview = await tracker.undoPreview(sid, r, 'm1');
    expect(preview?.files.map((f) => f.path)).toContain(path);
    // 退化实现：拿旧回合 afterHash 与现状比较 → 误报 stale。
    expect(preview?.unknown).toContain(path);
    expect(preview?.stale ?? []).not.toContain(path);
  }, 60000);
});


describe('ChangeTracker shadow maintenance safety', () => {
  it('非删除模式保留整个影子仓库，显式清理才删除并点名仓库', async () => {
    const root = join(userData, 'sweep-safety');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'before\n');
    const shadow = new ShadowGit();
    expect(await shadow.snapshot(root)).toBeTruthy();
    const repoName = ShadowGit.repoNameFor(root);
    expect(await shadow.listRepos()).toContain(repoName);

    const tracker = new ChangeTracker();
    const preserved = await tracker.sweepShadow(new Set(), { removeOrphans: false });
    expect(preserved.removedRepos).toBe(0);
    expect(preserved.removedRepoNames).toEqual([]);
    expect(await shadow.listRepos()).toContain(repoName);

    const removed = await tracker.sweepShadow(new Set(), { removeOrphans: true });
    expect(removed.removedRepos).toBeGreaterThanOrEqual(1);
    expect(removed.removedRepoNames).toContain(repoName);
    expect(await shadow.listRepos()).not.toContain(repoName);
  });
});

describe('ShadowGit + ChangeTracker 安全性与精度闭环加固 (Items 1-7)', () => {
  const secRoot = join(userData, 'security-precision');

  beforeAll(() => {
    mkdirSync(secRoot, { recursive: true });
  });

  it('Item 1: mergeTurnsOut / revert / undoRevert 遇到悬空历史快照时转冲突拒改磁盘（绝不删文件或置空）', async () => {
    const r = join(secRoot, 'item1-merge-dangling');
    mkdirSync(r, { recursive: true });
    const target = join(r, 'important.txt');
    const helper = join(r, 'helper.txt');
    writeFileSync(target, 'line1\nline2\nline3\nline4\n');
    writeFileSync(helper, 'h0\n');

    const tracker = new ChangeTracker();
    const sid = 'item1-dangling';
    await tracker.markPrompt(sid, r, 'm1');
    // Turn 1 改 helper，使 Turn 2 的 before 与 baselineHash 不重合。
    await tracker.onTurnStart(sid, r);
    writeFileSync(helper, 'h1\n');
    tracker.noteEdit(sid, helper, r);
    await tracker.scanTurnEnd(sid, r);

    // Turn 2 改 target 第 2 行。
    await tracker.onTurnStart(sid, r);
    writeFileSync(target, 'line1\nsession-edit\nline3\nline4\n');
    tracker.noteEdit(sid, target, r);
    await tracker.scanTurnEnd(sid, r);

    // 回合外有并发修改在第 4 行：促使 revert/undoRevert 进入 mergeTurnsOut 三方合并通道。
    const diskLatest = 'line1\nsession-edit\nline3\nexternal-keep\n';
    writeFileSync(target, diskLatest);

    const ledgerPath = join(userData, 'changes', `${sid}.json`);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { turns: Array<{ before: string; after: string }> };
    const t2Before = ledger.turns[1]!.before;
    expect(t2Before).toBeTruthy();

    // 破坏 Turn 2 的 before 快照树对象，模拟历史快照丢失。
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(r));
    rmSync(join(gitdir, 'objects', t2Before.slice(0, 2), t2Before.slice(2)), { force: true });
    const shadow = new ShadowGit();
    expect(await shadow.hasSnapshot(r, t2Before)).toBe(false);

    const revRes = await tracker.revert(sid, r, target);
    expect(revRes.reverted).toEqual([]);
    expect(revRes.conflicts).toContain(target);
    expect(readFileSync(target, 'utf8')).toBe(diskLatest);

    const undoRes = await tracker.undoRevert(sid, r, 'm1');
    expect(undoRes.reverted).not.toContain(target);
    expect(undoRes.conflicts).toContain(target);
    expect(readFileSync(target, 'utf8')).toBe(diskLatest);
  }, 60000);

  it('Item 2: keepHashes 保活进行中 pendingTurns、closedPendings 与同根 linked 子会话（排除跨根 linked）', async () => {
    const rMain = join(secRoot, 'item2-main');
    const rOther = join(secRoot, 'item2-other');
    mkdirSync(rMain, { recursive: true });
    mkdirSync(rOther, { recursive: true });
    const mainFile = join(rMain, 'work.txt');
    const childFile = join(rMain, 'child.txt');
    const otherFile = join(rOther, 'other.txt');
    writeFileSync(mainFile, 'v0\n');
    writeFileSync(childFile, 'c0\n');
    writeFileSync(otherFile, 'o0\n');

    const tracker = new ChangeTracker();
    const shadow = new ShadowGit();

    // 同根挂接子会话 s-child + 跨根挂接子会话 s-cross
    await tracker.onTurnStart('s-child', rMain);
    writeFileSync(childFile, 'c1\n');
    tracker.noteEdit('s-child', childFile, rMain);
    await tracker.scanTurnEnd('s-child', rMain);

    await tracker.onTurnStart('s-cross', rOther);
    writeFileSync(otherFile, 'o1\n');
    tracker.noteEdit('s-cross', otherFile, rOther);
    await tracker.scanTurnEnd('s-cross', rOther);

    // 主会话先开 Turn 1，改盘后调用 noteTurnEnded 进入 closedPendings（未 scanTurnEnd），再开 Turn 2 拍下新 pending
    await tracker.onTurnStart('s-host', rMain); // Turn 1 baseline + pending1
    writeFileSync(mainFile, 'v1-for-closed-pending\n');
    tracker.noteEdit('s-host', mainFile, rMain);
    tracker.noteTurnEnded('s-host');
    const preTurn2Hashes = tracker.keepHashes('s-host', { root: rMain });
    expect(preTurn2Hashes.length).toBeGreaterThanOrEqual(1);
    const closedHash = preTurn2Hashes[0];
    await tracker.onTurnStart('s-host', rMain); // pending1 进入 closedPendings，pending2 拍下 v1-for-closed-pending
    const postTurn2Hashes = tracker.keepHashes('s-host', { root: rMain });
    const inflightHash = postTurn2Hashes.find((h) => !preTurn2Hashes.includes(h));
    expect(closedHash).toBeTruthy();
    expect(inflightHash).toBeTruthy();
    expect(inflightHash).not.toBe(closedHash);

    tracker.link('s-host', 's-child', rMain);
    tracker.link('s-host', 's-cross', rOther);

    const sameRootHashes = tracker.keepHashes('s-host', { root: rMain });
    const crossHashes = tracker.keepHashes('s-cross', { root: rOther });
    expect(sameRootHashes).toContain(closedHash!);
    expect(sameRootHashes).toContain(inflightHash!);
    for (const ch of tracker.keepHashes('s-child', { root: rMain })) {
      expect(sameRootHashes).toContain(ch);
    }
    for (const oh of crossHashes) {
      expect(sameRootHashes).not.toContain(oh);
    }

    // 仅传入 ['s-host'] 执行真实 git gc --prune=now：进行中/已关闭未扫/子会话快照全数存活，不会被误剪。
    await tracker.gcShadow(rMain, ['s-host']);
    expect(await shadow.hasSnapshot(rMain, closedHash!)).toBe(true);
    expect(await shadow.hasSnapshot(rMain, inflightHash!)).toBe(true);
    for (const ch of tracker.keepHashes('s-child', { root: rMain })) {
      expect(await shadow.hasSnapshot(rMain, ch)).toBe(true);
    }
  }, 60000);

  it('Item 3: 台账 JSON 损坏时保留 *.corrupt.bak 备份并抛出 ledger/load 错误事件', async () => {
    const r = join(secRoot, 'item3-corrupt');
    mkdirSync(r, { recursive: true });
    const changesDir = join(userData, 'changes');
    mkdirSync(changesDir, { recursive: true });
    const sid = 'corrupt-ledger-session';
    writeFileSync(join(changesDir, `${sid}.json`), '{"baselineHash":"abcd", invalid_json', 'utf8');

    const tracker = new ChangeTracker();
    const events: Array<Extract<ShadowGitAllEvent, { scope: 'ledger' }>> = [];
    const onEv = (e: ShadowGitAllEvent): void => {
      if (e.scope === 'ledger') events.push(e);
    };
    shadowEventBus.on('shadow-git-event', onEv);
    try {
      await tracker.list(sid, r);
    } finally {
      shadowEventBus.off('shadow-git-event', onEv);
    }

    const backups = readdirSync(changesDir).filter((name) => name.startsWith(`${sid}.json.corrupt-`));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    const loadErr = events.find((e) => e.phase === 'load' && e.status === 'error' && e.sessionId === sid);
    expect(loadErr).toBeDefined();
    expect(loadErr?.backup).toContain('.corrupt-');
  });

  it('Item 5: diagnoseSessionBaseline 验证全链路引用与深层 subtree/blob 对象缺失', async () => {
    const r = join(secRoot, 'item5-diagnose');
    mkdirSync(join(r, 'sub'), { recursive: true });
    const f = join(r, 'sub', 'deep.ts');
    writeFileSync(f, 'export const deep = 1;\n');

    const tracker = new ChangeTracker();
    const sid = 'diag-s1';
    await tracker.markPrompt(sid, r, 'm1');
    await tracker.onTurnStart(sid, r);
    writeFileSync(f, 'export const deep = 2;\n');
    tracker.noteEdit(sid, f, r);
    await tracker.scanTurnEnd(sid, r);

    const healthy = await diagnoseSessionBaseline(tracker, sid, r);
    expect(healthy.baselineAlive).toBe(true);
    expect(healthy.connectivityOk).toBe(true);
    expect(healthy.missingObjects).toEqual([]);
    expect(healthy.invariantIssues).toEqual([]);
    expect(healthy.allRefsCount).toBeGreaterThanOrEqual(2);

    // 破坏 turns[0].after 树下的深层 blob：顶层 baselineHash 仍存在，diagnoseSessionBaseline 必须报 connectivityOk=false。
    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      turns: Array<{ after: string }>;
    };
    const afterTree = ledger.turns[0]!.after;
    const gitdir = join(userData, 'shadow-git', ShadowGit.repoNameFor(r));
    const deepBlob = execFileSync('git', ['--git-dir', gitdir, 'rev-parse', `${afterTree}:sub/deep.ts`], {
      encoding: 'utf8',
    }).trim();
    rmSync(join(gitdir, 'objects', deepBlob.slice(0, 2), deepBlob.slice(2)), { force: true });

    const broken = await diagnoseSessionBaseline(tracker, sid, r);
    expect(broken.baselineAlive).toBe(true);
    expect(broken.connectivityOk).toBe(false);
    expect(broken.missingObjects).toContain(deepBlob);
  }, 60000);

  it('Item 6 & 7: replaceAll / apply_patch / 只读子代理并行归因全部 E2 verified=true，并发回 VerifyEvent 与 sessionId/caller', async () => {
    const r = join(secRoot, 'item6-7-verify');
    mkdirSync(join(r, 'src'), { recursive: true });
    const allFile = join(r, 'src', 'replace-all.ts');
    const patchFile = join(r, 'src', 'patched.ts');
    const mismatchFile = join(r, 'src', 'mismatch.ts');
    const unknownFile = join(r, 'src', 'unknown.ts');
    writeFileSync(allFile, 'const x = foo + foo;\n');
    writeFileSync(patchFile, 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    writeFileSync(mismatchFile, 'const z = 1;\n');
    writeFileSync(unknownFile, 'const u = 1;\n');

    const tracker = new ChangeTracker();
    const sid = 'verify-e2-s1';
    const captured: ShadowGitAllEvent[] = [];
    const onEv = (e: ShadowGitAllEvent): void => {
      if (e.sessionId === sid) captured.push(e);
    };
    shadowEventBus.on('shadow-git-event', onEv);

    try {
      await tracker.onTurnStart(sid, r);

      // 1. replace（多次出现 replace_all 启发式）+ 链式 replaceAll 编辑均能字节级通过
      writeFileSync(allFile, 'const x = bar + bar;\n');
      tracker.noteEdit(sid, allFile, r, {
        toolCallId: 'tc-all',
        status: 'completed',
        receipt: { path: allFile, toolCallId: 'tc-all', kind: 'replace', oldText: 'foo', newText: 'bar' },
      });
      writeFileSync(allFile, 'const x = baz + baz;\n');
      tracker.noteEdit(sid, allFile, r, {
        toolCallId: 'tc-all-2',
        status: 'completed',
        receipt: { path: allFile, toolCallId: 'tc-all-2', kind: 'replaceAll', oldText: 'bar', newText: 'baz' },
      });

      // 2. apply_patch (*** Begin Patch) 编辑
      const patchText = [
        '*** Begin Patch',
        '*** Update File: src/patched.ts',
        '@@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 20;',
        ' const c = 3;',
        '*** End Patch',
      ].join('\n');
      const receipts = editReceiptsFor({
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-patch',
        toolKind: 'edit',
        toolName: 'apply_patch',
        status: 'completed',
        content: { text: JSON.stringify({ input: patchText }) },
      });
      expect(receipts).toHaveLength(1);
      writeFileSync(patchFile, 'const a = 1;\nconst b = 20;\nconst c = 3;\n');
      tracker.noteEdit(sid, patchFile, r, {
        toolCallId: 'tc-patch',
        status: 'completed',
        receipt: receipts[0],
      });

      // 3. 回执声明 old=1->new=2，但磁盘实际写入 999（并发篡改），mismatch 应拦截出 turns 落入 suspectTurns
      writeFileSync(mismatchFile, 'const z = 999;\n');
      tracker.noteEdit(sid, mismatchFile, r, {
        toolCallId: 'tc-mismatch',
        status: 'completed',
        receipt: { path: mismatchFile, toolCallId: 'tc-mismatch', kind: 'replace', oldText: '1', newText: '2' },
      });

      // 4. 无回执编辑（如 MultiEdit）：应保留归因但标 verified=false (unknown)
      writeFileSync(unknownFile, 'const u = 2;\n');
      tracker.noteEdit(sid, unknownFile, r, {
        toolCallId: 'tc-no-receipt',
        status: 'completed',
      });

      // 5. 同回合穿插只读子代理（Explore/research）：不得调用 noteOpaqueWrite 废掉本回合 E2 回执！
      trackToolUpsertAttribution(tracker, sid, r, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-ro-subagent',
        toolKind: 'task',
        status: 'completed',
        content: { subagent: { agentType: 'Explore' } },
      });

      await tracker.scanTurnEnd(sid, r);
    } finally {
      shadowEventBus.off('shadow-git-event', onEv);
    }

    const ledger = JSON.parse(readFileSync(join(userData, 'changes', `${sid}.json`), 'utf8')) as {
      turns: Array<{ stats?: Record<string, { tier?: string; verified?: boolean }> }>;
      suspectTurns?: Array<{ files: string[] }>;
    };
    const stats = ledger.turns[0]?.stats ?? {};
    expect(stats['src/replace-all.ts']?.tier).toBe('E2');
    expect(stats['src/replace-all.ts']?.verified).toBe(true);
    expect(stats['src/patched.ts']?.tier).toBe('E2');
    expect(stats['src/patched.ts']?.verified).toBe(true);
    // 无回执未知项留在 turns 且标 verified=false；不匹配的 mismatch 且无 E3 佐证则从 turns 摘除并落入 suspectTurns
    expect(stats['src/unknown.ts']?.verified).toBe(false);
    expect(stats['src/mismatch.ts']).toBeUndefined();
    expect(ledger.suspectTurns?.[0]?.files).toContain('src/mismatch.ts');

    const verifyEvent = captured.find((e) => e.scope === 'verify' && e.phase === 'turnScan');
    expect(verifyEvent).toMatchObject({
      scope: 'verify',
      phase: 'turnScan',
      status: 'warn',
      sessionId: sid,
      caller: 'scanTurnEnd',
      verifiedCount: 2,
      mismatchCount: 1,
      unknownCount: 1,
    });
    expect(captured.some((e) => e.scope === 'snapshot' && e.caller === 'onTurnStart')).toBe(true);
    expect(captured.some((e) => e.scope === 'snapshot' && e.caller === 'scanTurnEnd')).toBe(true);
  }, 60000);

  it('★ 契约 738 & 737：预存超大文件基线被跳过后，即使缩小进 after 也不得在 revert/force 下误删；E2 编辑超大文件降级 tracked:false 且不伪造 gitState:ignored', async () => {
    const r = join(secRoot, 'oversized-shrink-protect');
    mkdirSync(r, { recursive: true });
    const big = join(r, 'existing.log');
    const keepBig = join(r, 'still-big.bin');
    writeFileSync(big, 'A'.repeat(8192));
    writeFileSync(keepBig, 'B'.repeat(8192));

    const tracker = new ChangeTracker();
    tracker.setLimits({
      maxFiles: 1000,
      maxBytes: 1024 ** 3,
      minFreeBytes: 0,
      maxRepoBytes: 0,
      maxFileBytes: 4096,
      allowDriveRoot: true,
    });
    const sid = 'oversized-protect-s1';

    await tracker.onTurnStart(sid, r);
    // 1. existing.log 原本 >4096 被跳过，本回合被截断缩到 12 字节并 E2 编辑 → 进入 after 快照
    writeFileSync(big, 'short-after\n');
    tracker.noteEdit(sid, big, r, { toolCallId: 'tc-shrink', status: 'completed' });
    // 2. still-big.bin 保持 >4096，但经 E2 编辑
    writeFileSync(keepBig, 'C'.repeat(8192));
    tracker.noteEdit(sid, keepBig, r, { toolCallId: 'tc-big', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, r);

    // 清单中 still-big.bin 必须降级展示 tracked:false 且严禁伪造 gitState:'ignored'（契约 737）
    const list = await tracker.list(sid, r);
    const bigEntry = list.find((e) => e.path === keepBig);
    expect(bigEntry).toBeDefined();
    expect(bigEntry?.tracked).toBe(false);
    expect(bigEntry?.gitState).toBeUndefined();

    // 无论普通回退还是 force=true，均必须拦截删除预存缩小的 existing.log（契约 738）
    const revNormal = await tracker.revert(sid, r, big, false);
    expect(revNormal.reverted).toEqual([]);
    expect(revNormal.conflicts).toContain(big);
    expect(readFileSync(big, 'utf8')).toBe('short-after\n');

    const revForce = await tracker.revert(sid, r, big, true);
    expect(revForce.reverted).toEqual([]);
    expect(revForce.conflicts).toContain(big);
    expect(readFileSync(big, 'utf8')).toBe('short-after\n');

    // 契约 737：预存超大文件接受后不得挂 gitState:'ignored'；新建超大/媒体文件接受后不得静默蒸发
    const createdMedia = join(r, 'created-clip.mp4');
    await tracker.onTurnStart(sid, r);
    await tracker.markPrompt(sid, r, 'msg-m1');
    writeFileSync(createdMedia, Buffer.alloc(128, 0x33));
    tracker.noteEdit(sid, createdMedia, r, { toolCallId: 'tc-media', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, r);

    // undoPreview 必须把未进快照的新建媒体归入 skipped:'git-invisible'
    const preview = await tracker.undoPreview(sid, r, 'msg-m1');
    expect(preview?.skipped?.[createdMedia]).toBe('git-invisible');

    // accept 预存超大文件与新建媒体文件
    await tracker.accept(sid, r, keepBig);
    await tracker.accept(sid, r, createdMedia);
    const listAfterAccept = await tracker.list(sid, r);
    const accBig = listAfterAccept.find((e) => e.path === keepBig);
    const accMedia = listAfterAccept.find((e) => e.path === createdMedia);
    expect(accBig).toMatchObject({ status: 'accepted', tracked: false });
    expect(accBig?.gitState).toBeUndefined();
    expect(accMedia).toMatchObject({ status: 'accepted', tracked: false });
    expect(accMedia?.gitState).toBeUndefined();
  }, 60000);

  it('★ 真实 gcShadow：baseline-only 保留只读基线并裁剪中间 turns；活跃 pendingTurns 即使 keepSessionIds=[] 也不被清索引销毁；在途回合拦阻 destroyShadowRepo', async () => {
    const r = join(secRoot, 'gc-modes-and-active-pin');
    mkdirSync(r, { recursive: true });
    const f = join(r, 'app.ts');
    writeFileSync(f, 'v0\n');

    const tracker = new ChangeTracker();
    tracker.setLimits({
      maxFiles: 1000,
      maxBytes: 1024 ** 3,
      minFreeBytes: 0,
      maxRepoBytes: 0,
      maxFileBytes: 10 * 1024 * 1024,
      allowDriveRoot: true,
    });

    // 会话 A：跑 2 回合，随后按 baseline-only 跑真实 gcShadow → baselineHash 仍可 diff，但中间 turn 树可裁剪
    await tracker.onTurnStart('s-archived', r);
    writeFileSync(f, 'v1\n');
    tracker.noteEdit('s-archived', f, r, { toolCallId: 'tc1', status: 'completed' });
    tracker.noteTurnEnded('s-archived');
    await tracker.scanTurnEnd('s-archived', r);

    await tracker.onTurnStart('s-archived', r);
    writeFileSync(f, 'v2\n');
    tracker.noteEdit('s-archived', f, r, { toolCallId: 'tc2', status: 'completed' });
    tracker.noteTurnEnded('s-archived');
    await tracker.scanTurnEnd('s-archived', r);

    const baselineOnlyHashes = tracker.keepHashes('s-archived', { root: r, mode: 'baseline-only' });
    expect(baselineOnlyHashes).toHaveLength(1);
    const fullHashes = tracker.keepHashes('s-archived', { root: r, mode: 'full' });
    expect(fullHashes.length).toBeGreaterThan(1);

    await tracker.gcShadow(r, ['s-archived'], { modes: new Map([['s-archived', 'baseline-only']]) });
    // 真实断言：baseline-only 后 refs/shadow/ 仅保留 baselineHash，中间 turn 树对象已被 gc 裁剪
    const shadowDir = join(userData, 'shadow-git', ShadowGit.repoNameFor(r));
    const refsOut = execFileSync('git', ['--git-dir', shadowDir, 'for-each-ref', '--format=%(objectname)', 'refs/shadow/'], {
      cwd: shadowDir,
      encoding: 'utf8',
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(refsOut).toEqual([baselineOnlyHashes[0]]);
    const droppedTurnHash = fullHashes.find((h) => h !== baselineOnlyHashes[0])!;
    expect(await (Reflect.get(tracker, 'shadow') as ShadowGit).hasSnapshot(r, droppedTurnHash)).toBe(false);

    const diffAfterBaselineOnly = await tracker.diff('s-archived', r, f);
    expect(diffAfterBaselineOnly?.before).toBe('v0\n');
    expect(diffAfterBaselineOnly?.after).toBe('v2\n');

    // 会话 B：处于活跃 pendingTurns 中，此时即使 gcShadow 传入 keepSessionIds=[]，锁内补采必须保住其基线且不清空 index
    await tracker.onTurnStart('s-active', r);
    await expect(tracker.destroyShadowRepo(ShadowGit.repoNameFor(r))).rejects.toThrow();

    await tracker.gcShadow(r, []);
    writeFileSync(f, 'v3\n');
    tracker.noteEdit('s-active', f, r, { toolCallId: 'tc3', status: 'completed' });
    tracker.noteTurnEnded('s-active');
    await tracker.scanTurnEnd('s-active', r);

    const diffB = await tracker.diff('s-active', r, f);
    expect(diffB?.before).toBe('v2\n');
    expect(diffB?.after).toBe('v3\n');

    // 会话 C（锁内 gcLiveSessionIdsForRoot）：即便已完成短回合移出 pendingTurns 且不在 keepSessionIds 中，仍须在锁内全量保活
    tracker.gcLiveSessionIdsForRoot = (rootArg) => (rootArg === r ? ['s-active'] : []);
    const activeFullBefore = tracker.keepHashes('s-active', { root: r, mode: 'full' });
    expect(activeFullBefore.length).toBeGreaterThanOrEqual(2);
    await tracker.gcShadow(r, []);
    const refsAfterLive = execFileSync('git', ['--git-dir', shadowDir, 'for-each-ref', '--format=%(objectname)', 'refs/shadow/'], {
      cwd: shadowDir,
      encoding: 'utf8',
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    for (const h of activeFullBefore) expect(refsAfterLive).toContain(h);
  }, 60000);

  it('★ P0-1 原地冻结防截断：已跟踪文件涨超 maxFileBytes 后不绕过 externalModified/stale/lastWriteHash，且 undoLastRevert 绝不覆写大文件、赛马多任回退拒动', async () => {
    const r = join(secRoot, 'frozen-oversize-revert-safety');
    mkdirSync(r, { recursive: true });
    const notes = join(r, 'notes.txt');
    const legacy = join(r, 'legacy.txt');
    writeFileSync(notes, 'line1\nline2\nline3\n');
    writeFileSync(legacy, 'base-legacy\n');

    const tracker = new ChangeTracker();
    tracker.setLimits({
      maxFiles: 1000,
      maxBytes: 1024 ** 3,
      minFreeBytes: 0,
      maxRepoBytes: 0,
      maxFileBytes: 4096,
      allowDriveRoot: true,
    });

    // 1. 回合内 AI 修改 notes.txt 第 1 行并落账
    const sid = 'frozen-s1';
    await tracker.markPrompt(sid, r, 'm-frozen');
    await tracker.onTurnStart(sid, r);
    writeFileSync(notes, 'AI-line1\nline2\nline3\n');
    tracker.noteEdit(sid, notes, r, { toolCallId: 'tc-n1', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, r);

    // 用户随后追加 >4096 字节（触发影子索引原地冻结）
    const bigTail = 'USER_PAYLOAD_'.repeat(500);
    writeFileSync(notes, `AI-line1\nline2\nline3\n${bigTail}`);

    // list() 必须识别 externalModified: true；undoPreview() 必须标 stale
    const listed = await tracker.list(sid, r);
    expect(listed.find((e) => e.path === notes)?.externalModified).toBe(true);
    const preview = await tracker.undoPreview(sid, r, 'm-frozen');
    expect(preview?.stale).toContain(notes);

    // 赛马多任基线回退：因目标含当前超限大文件无法靠 safetyHash 原子回滚，必须动手前直接拒动
    const raceRes = await tracker.revertSessionsToBaseline([sid], r, 'host-race');
    expect(raceRes.reverted).toBe(false);
    expect(readFileSync(notes, 'utf8')).toContain(bigTail);

    // 普通 revert（mergeTurnsOut）：干净撤掉第 1 行并保留大段用户内容；
    // 更关键：notes.txt 被排除在 lastUndoSafety 之外，随后 undoLastRevert 绝不会用冻结的旧 1KB blob 截断它！
    const rev = await tracker.revert(sid, r, notes, false);
    expect(rev.reverted).toContain(notes);
    expect(readFileSync(notes, 'utf8')).toBe(`line1\nline2\nline3\n${bigTail}`);
    const undone = await tracker.undoLastRevert(sid, r);
    expect(undone).toEqual([]);
    expect(readFileSync(notes, 'utf8')).toBe(`line1\nline2\nline3\n${bigTail}`);

    // 2. 无 turns 仅 lastWriteHash 路径：文件涨超 maxFileBytes 后非 force revert 必须拦截为 external-after-claim，不覆写回旧基线
    const sid2 = 'frozen-legacy-s2';
    await tracker.onTurnStart(sid2, r);
    writeFileSync(legacy, 'ai-small\n');
    tracker.noteEdit(sid2, legacy, r, { toolCallId: 'tc-l1', status: 'completed' });
    tracker.noteTurnEnded(sid2);
    await tracker.scanTurnEnd(sid2, r);
    // 模拟历史无 turns 台账（保留 lastWriteHash + touched）
    const s2 = (Reflect.get(tracker, 'sessions') as Map<string, { turns: unknown[] }>).get(sid2)!;
    s2.turns = [];
    // 用户外部追加 >4096 字节
    const bigLegacy = `ai-small\n${'L'.repeat(6000)}`;
    writeFileSync(legacy, bigLegacy);

    const revLegacy = await tracker.revert(sid2, r, legacy, false);
    expect(revLegacy.reverted).toEqual([]);
    expect(revLegacy.conflicts).toContain(legacy);
    expect(revLegacy.blocked?.[legacy]).toBe('external-after-claim');
    expect(readFileSync(legacy, 'utf8')).toBe(bigLegacy);

    // 3. P1-2：先回退小文件写入 lastUndoSafety，随后修改小文件再回退涨超冻结大文件 → 必须清空旧 lastUndoSafety，
    // undoLastRevert 绝不能把旧快照覆写到小文件上！
    const small = join(r, 'small-guard.txt');
    const frozen2 = join(r, 'frozen-guard.txt');
    writeFileSync(small, 'small-v0\n');
    writeFileSync(frozen2, 'f-line1\nf-line2\n');
    const sid3 = 'safety-clear-s3';
    await tracker.onTurnStart(sid3, r);
    writeFileSync(small, 'small-v1\n');
    writeFileSync(frozen2, 'f-AI1\nf-line2\n');
    tracker.noteEdit(sid3, small, r, { toolCallId: 'tc-s1', status: 'completed' });
    tracker.noteEdit(sid3, frozen2, r, { toolCallId: 'tc-f1', status: 'completed' });
    tracker.noteTurnEnded(sid3);
    await tracker.scanTurnEnd(sid3, r);

    // 3a. 回退 small-guard.txt，填入 lastUndoSafety=[small]
    const revSmall = await tracker.revert(sid3, r, small, false);
    expect(revSmall.reverted).toContain(small);
    // 用户后续修改 small-guard.txt
    writeFileSync(small, 'small-user-new\n');
    // 3b. frozen-guard.txt 涨超 maxFileBytes 后回退它（全目标被 buildFilteredUndoSafety 滤空）
    const tail2 = 'Z'.repeat(5000);
    writeFileSync(frozen2, `f-AI1\nf-line2\n${tail2}`);
    const revFrozen2 = await tracker.revert(sid3, r, frozen2, false);
    expect(revFrozen2.reverted).toContain(frozen2);
    // 3c. 此时 undoLastRevert 必须返回空，绝不覆写 small-guard.txt 的新内容
    expect(await tracker.undoLastRevert(sid3, r)).toEqual([]);
    expect(readFileSync(small, 'utf8')).toBe('small-user-new\n');

    // 4. P1-1 & P2-1：markPrompt / revert / undoRevert 同步入口即持 beginActiveOp，并发 destroyShadowRepo 绝不穿透删仓
    const repoHash = ShadowGit.repoNameFor(r);
    const pMark = tracker.markPrompt(sid3, r, 'm-race-destroy');
    const pDestroy1 = tracker.destroyShadowRepo(repoHash);
    await expect(pDestroy1).rejects.toThrow(/执行|active turn/i);
    await pMark;

    // 4b. revert 入口前置异步（findCurrentlyShadowSkipped）期间，并发 destroyShadowRepo 仍被同步租约拦阻
    const raceFile = join(r, 'race-revert.txt');
    writeFileSync(raceFile, 'rv-v0\n');
    const sid4 = 'race-revert-s4';
    await tracker.markPrompt(sid4, r, 'm-rv4');
    await tracker.onTurnStart(sid4, r);
    writeFileSync(raceFile, 'rv-v1\n');
    tracker.noteEdit(sid4, raceFile, r, { toolCallId: 'tc-rv4', status: 'completed' });
    tracker.noteTurnEnded(sid4);
    await tracker.scanTurnEnd(sid4, r);

    const pRev = tracker.revert(sid4, r, raceFile, false);
    const pDestroy2 = tracker.destroyShadowRepo(repoHash);
    await expect(pDestroy2).rejects.toThrow(/执行|active turn/i);
    const rev4 = await pRev;
    expect(rev4.reverted).toContain(raceFile);

    // 4c. undoRevert 入口（computeUndoSet 多轮 git 子进程）期间，并发 destroyShadowRepo 同样被同步租约拦阻
    await tracker.onTurnStart(sid4, r);
    writeFileSync(raceFile, 'rv-v2\n');
    tracker.noteEdit(sid4, raceFile, r, { toolCallId: 'tc-rv4b', status: 'completed' });
    tracker.noteTurnEnded(sid4);
    await tracker.scanTurnEnd(sid4, r);

    const pUndo = tracker.undoRevert(sid4, r, 'm-rv4');
    const pDestroy3 = tracker.destroyShadowRepo(repoHash);
    await expect(pDestroy3).rejects.toThrow(/执行|active turn/i);
    const undo4 = await pUndo;
    expect(undo4.reverted).toContain(raceFile);
  }, 60000);
});
