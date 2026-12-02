/**
 * ChangeTracker 的**空域短路**（touched 全在根外）：
 * diffScopeFor 用空数组表达「本根无物可比」，而 diffStatShared/diffStat 的契约是
 * 「未传或空数组 = 整树口径」——两者语义撞车，一旦透传就是一次注定零条目的整树扫描
 * （线上实测：`entries:0` 却耗时 10.6s；影子库实测冷索引整树 16.9s）。
 * 这里锁住：空域不跑 diffStat；同时留一条对照，防止上一条退化成「什么都没跑」的假绿。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || process.cwd();
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-empty-scope-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ChangeTracker } from './changeTracker';
import { ShadowGit } from './shadowGit';
import { changeTrackerSeam } from '../../../test/helpers/engineCompatibility/adapterTestSeams';

describe('ChangeTracker 空域短路', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });
  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('touched 全在根外 → 一次 diffStat 都不跑', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('foreign', root);
    const outsideDir = join(userData, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outside = join(outsideDir, 'x.txt');
    writeFileSync(outside, 'hi\n');
    tracker.noteEdit('foreign', outside, root);

    const spy = vi.spyOn(ShadowGit.prototype, 'diffStat');
    try {
      await expect(tracker.list('foreign', root)).resolves.toBeInstanceOf(Array);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('跨盘符路径不得进入 pathspec（否则 git fatal 会把根内条目一起清空）', async () => {
    // `path.relative` 跨盘符时返回**绝对路径**而非 `../`：只判 `..` 会放行它，
    // git 随即 `fatal: '<abs>' is outside repository` —— 而 add/name-status 共用同一份
    // spec，会一起失败 → diffStat 空 map → **根内的文件也从变更面板消失**。
    // 实测（2026-09-25 引入该过滤后）：每天 200+ 次 numstat failed、52 个会话受影响。
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('cross-drive', root);
    const inside = join(root, 'keep.txt');
    writeFileSync(inside, 'base\n');
    tracker.noteEdit('cross-drive', inside, root);
    // 另一盘符（Z: 是否存在无所谓：path.relative 是纯字符串运算）
    tracker.noteEdit('cross-drive', 'Z:\\nope\\stray.txt', root);
    writeFileSync(inside, 'base\nmore\n');

    const spy = vi.spyOn(ShadowGit.prototype, 'diffStat');
    try {
      const entries = await tracker.list('cross-drive', root);
      // 送进 git 的 pathspec 只能是根内相对路径，绝不能含跨盘符绝对路径
      const passed = spy.mock.calls.map((c) => c[2] as readonly string[] | undefined);
      for (const p of passed) {
        if (!p) continue;
        for (const spec of p) expect(spec.startsWith('..')).toBe(false);
        for (const spec of p) expect(spec).not.toMatch(/^[A-Za-z]:/);
      }
      // 根内条目照常可见（锁住「静默清空」这个真实后果）
      expect(entries.some((e) => e.path === inside)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('对照：根内 touched 照常跑 diffStat（防上一条变成空转假绿）', async () => {
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('inside', root);
    const inside = join(root, 'y.txt');
    writeFileSync(inside, 'base\n');
    tracker.noteEdit('inside', inside, root);
    writeFileSync(inside, 'base\nmore\n');

    const spy = vi.spyOn(ShadowGit.prototype, 'diffStat');
    try {
      const entries = await tracker.list('inside', root);
      expect(spy).toHaveBeenCalled();
      expect(entries.some((e) => e.path === inside)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('根外 E2 文件保留在变更清单（tracked:false 且不标 gitState:ignored），不触发 checkIgnored 且不受 revert 破坏', async () => {
    const tracker = new ChangeTracker();
    const sid = 'outside-visible-e2';
    const outsideDir = join(userData, 'outside-e2-plan');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, 'plan.md');
    writeFileSync(outsideFile, 'original external plan\n');

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, outsideFile, root, { toolCallId: 'e-out-1', status: 'in_progress' });
    writeFileSync(outsideFile, 'updated external plan\n');
    tracker.noteEdit(sid, outsideFile, root, { toolCallId: 'e-out-1', status: 'completed' });

    const checkIgnoredSpy = vi.spyOn(ShadowGit.prototype, 'checkIgnored');
    try {
      await tracker.scanTurnEnd(sid, root);
      const listAfterTurn = await tracker.list(sid, root);
      const entry = listAfterTurn.find((e) => e.path === outsideFile);
      expect(entry).toMatchObject({ path: outsideFile, tracked: false });
      expect(entry?.gitState).toBeUndefined();
      expect(checkIgnoredSpy).not.toHaveBeenCalled();

      // 即使历史遗留台账中 protectedUntracked 误含该根外路径，list / accept 后也绝不伪装为 gitState:'ignored'
      changeTrackerSeam(tracker).sessions.get(sid)?.protectedUntracked.add(outsideFile);
      const listWithLegacyProtected = await tracker.list(sid, root);
      expect(listWithLegacyProtected.find((e) => e.path === outsideFile)?.gitState).toBeUndefined();

      const rev = await tracker.revert(sid, root, outsideFile, true);
      expect(rev.reverted).toEqual([]);
      expect(readFileSync(outsideFile, 'utf8')).toBe('updated external plan\n');

      await tracker.accept(sid, root, outsideFile);
      const listAfterAccept = await tracker.list(sid, root);
      const acceptedEntry = listAfterAccept.find((e) => e.path === outsideFile);
      expect(acceptedEntry).toMatchObject({ path: outsideFile, status: 'accepted', tracked: false });
      expect(acceptedEntry?.gitState).toBeUndefined();
    } finally {
      checkIgnoredSpy.mockRestore();
    }
  }, 60000);
});
