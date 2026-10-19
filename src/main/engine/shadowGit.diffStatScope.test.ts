/**
 * ShadowGit.diffStat 的**路径限定**口径。
 *
 * 起因（2026-09-25 线上实证）：手机端 `session.changesList` 单次耗时最高 15s —— 该会话
 * cwd 是 C:/Users/user/.omp（影子 index 1.39 万文件、影子库 674MB），而整树
 * `add -A` + 两次全树 diff 的代价随根规模线性上涨；ChangeTracker.list 其实只需要
 * 「本会话碰过的文件」那几条统计。故 diffStat 支持 paths 限定，这里锁住它的语义：
 *  1. 限定口径的结果 == 整树口径在同样路径上的结果（逐条相等）；
 *  2. 未跟踪新建文件仍计入（`add -A` 的语义不能被路径限定破坏 —— AI 新建文件的产出
 *     必须在变更面板里可见）；
 *  3. 删除同样计入，且限定只影响涉及路径。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-shadow-scope-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ShadowGit } from './shadowGit';

describe('ShadowGit.diffStat 路径限定', () => {
  const root = join(userData, 'work');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
  });
  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('限定口径与整树口径同一路径逐条相等；未跟踪新建与删除照常计入', async () => {
    const git = new ShadowGit();
    writeFileSync(join(root, 'a.txt'), 'one\n');
    writeFileSync(join(root, 'b.txt'), 'two\n');
    writeFileSync(join(root, 'gone.txt'), 'bye\n');
    const hash = await git.snapshot(root);
    expect(hash).toBeTruthy();

    // 基线之后：a 改内容、b 改内容（不在限定集里）、新建 d、删除 gone
    writeFileSync(join(root, 'a.txt'), 'one\nplus\n');
    writeFileSync(join(root, 'b.txt'), 'two\nplus\n');
    writeFileSync(join(root, 'd.txt'), 'brand new\n');
    rmSync(join(root, 'gone.txt'));

    // 先跑限定口径：此时 index 相对磁盘是陈旧的，正好验证限定调用**自己**会刷新
    // 涉及路径（不是靠上一次整树调用留下的新鲜索引）。
    const scoped = await git.diffStat(root, hash!, ['a.txt', 'd.txt', 'gone.txt']);
    const full = await git.diffStat(root, hash!);

    expect([...scoped.keys()].sort()).toEqual(['a.txt', 'd.txt', 'gone.txt']);
    for (const [k, v] of scoped) expect(v).toEqual(full.get(k));
    expect(scoped.get('a.txt')?.status).toBe('modified');
    expect(scoped.get('d.txt')?.status).toBe('added'); // 未跟踪新建仍计入
    expect(scoped.get('gone.txt')?.status).toBe('deleted');
    expect(scoped.get('a.txt')?.adds).toBe(1);
    // 限定之外的文件不进结果（b 改了但不属于本次查询）
    expect(full.get('b.txt')).toBeTruthy();
    expect(scoped.has('b.txt')).toBe(false);
  });

  it('空限定集 = 整树口径（向后兼容：调用方不传或传空都得到全量）', async () => {
    const git = new ShadowGit();
    // 重新拍基线：本次快照后的 a.txt 是上一用例留下的『one/plus』两行
    const hash = await git.snapshot(root);
    writeFileSync(join(root, 'a.txt'), 'one\nplus\nmore\n');
    const full = await git.diffStat(root, hash!);
    const empty = await git.diffStat(root, hash!, []);
    expect([...empty.keys()].sort()).toEqual([...full.keys()].sort());
    expect(empty.get('a.txt')?.adds).toBe(1); // 相对新基线只多出 more 一行
  });

  it('字面 pathspec：`[x].txt` 不把 `x.txt` 带进限定口径（glob 通配关闭）', async () => {
    const git = new ShadowGit();
    const globRoot = join(userData, 'glob');
    mkdirSync(globRoot, { recursive: true });
    writeFileSync(join(globRoot, 'x.txt'), 'x\n');
    writeFileSync(join(globRoot, '[x].txt'), 'y\n');
    const hash = await git.snapshot(globRoot);
    expect(hash).toBeTruthy();

    writeFileSync(join(globRoot, 'x.txt'), 'x\nchanged\n');
    writeFileSync(join(globRoot, '[x].txt'), 'y\nchanged\n');

    // 宿主若恰好设了 GIT_LITERAL_PATHSPECS=1，退化实现（依赖默认 glob）会假绿；
    // 显式置 0 后只有命令行 --literal-pathspecs 才能通过。
    vi.stubEnv('GIT_LITERAL_PATHSPECS', '0');
    try {
      const scoped = await git.diffStat(globRoot, hash!, ['[x].txt']);
      expect([...scoped.keys()]).toEqual(['[x].txt']);
      expect(scoped.has('x.txt')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
