import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import { ChangeTracker } from './changeTracker';
import { ShadowGit } from './shadowGit';

function mkWorkspace(name: string, files: Record<string, string>): string {
  const root = join(state.dir, name);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(root, rel), content);
  }
  return root;
}

describe('ChangeTracker 无基线 / 影子 git 不可用时的变更清单降级展示', () => {
  beforeAll(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'cs-ct-fallback-'));
  });

  afterAll(() => {
    rmSync(state.dir, { recursive: true, force: true });
  });

  it('★ baselineHash=null 时仍展示 E2/E3 文件（tracked:false），且可 accept、安全拒 revert', async () => {
    const root = mkWorkspace('no-baseline-lock', { 'app.ts': 'export const a = 1;\n', 'note.md': 'v1\n' });
    // 预建影子仓库并用活跃 index.lock 阻断初始快照，稳定复现 180cde5d 故障态（baselineHash=null）。
    const seed = new ShadowGit();
    expect(await seed.snapshot(root)).toMatch(/^[0-9a-f]{40}$/);
    const lockPath = join(state.dir, 'shadow-git', ShadowGit.repoNameFor(root), 'index.lock');
    writeFileSync(lockPath, '');

    const tracker = new ChangeTracker();
    await tracker.onTurnStart('s-lock', root);
    writeFileSync(join(root, 'app.ts'), 'export const a = 2;\n');
    tracker.noteEdit('s-lock', join(root, 'app.ts'), root, { toolCallId: 'tc-1', status: 'completed' });
    tracker.noteShellEvidence('s-lock', 'note.md', root, ['note.md']);
    await tracker.scanTurnEnd('s-lock', root);

    const listed = await tracker.list('s-lock', root);
    expect(listed.map((e) => e.path).sort()).toEqual([join(root, 'app.ts'), join(root, 'note.md')].sort());
    for (const entry of listed) {
      expect(entry.tracked).toBe(false);
      expect(entry.adds).toBe(0);
      expect(entry.dels).toBe(0);
      expect(entry.status).toBe('modified');
    }

    // revert 在无基线时安全 no-op（不破坏磁盘）。
    const reverted = await tracker.revert('s-lock', root);
    expect(reverted).toEqual({ reverted: [], conflicts: [] });
    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe('export const a = 2;\n');

    // accept 在无基线时也能确认接受并落盘持久化，不让条目永久卡在待接受态。
    await tracker.accept('s-lock', root, join(root, 'app.ts'));
    const reloaded = new ChangeTracker();
    const afterAccept = await reloaded.list('s-lock', root);
    const appEntry = afterAccept.find((e) => e.path === join(root, 'app.ts'));
    expect(appEntry?.status).toBe('accepted');
    const noteEntry = afterAccept.find((e) => e.path === join(root, 'note.md'));
    expect(noteEntry?.tracked).toBe(false);
  });

  it('重载已落盘的 baselineHash:null + E2 台账（如历史阻塞会话）直接可见', async () => {
    const root = mkWorkspace('persisted-null-baseline', { 'foo.ts': 'console.log(1);\n' });
    const changesDir = join(state.dir, 'changes');
    mkdirSync(changesDir, { recursive: true });
    const abs = join(root, 'foo.ts');
    writeFileSync(
      join(changesDir, 'legacy-blocked.json'),
      JSON.stringify({
        root,
        baselineHash: null,
        touched: { [abs]: Date.now() },
        evidence: { [abs]: 'E2' },
        accepted: [],
        turns: [],
      }),
    );

    const tracker = new ChangeTracker();
    const entries = await tracker.list('legacy-blocked', root);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ path: abs, adds: 0, dels: 0, status: 'modified', tracked: false });
  });

  it('baselineHash=null 时不误放行 E4 疑似记录或其它会话独占文件', async () => {
    const root = mkWorkspace('foreign-filter', { 'other.ts': 'v1\n', 'suspect.ts': 'v1\n' });
    const changesDir = join(state.dir, 'changes');
    mkdirSync(changesDir, { recursive: true });
    const otherAbs = join(root, 'other.ts');
    const suspectAbs = join(root, 'suspect.ts');

    writeFileSync(
      join(changesDir, 'owner-s.json'),
      JSON.stringify({
        root,
        baselineHash: null,
        touched: { [otherAbs]: Date.now() },
        evidence: { [otherAbs]: 'E2' },
        accepted: [],
        turns: [{ before: 'a', after: 'b', files: ['other.ts'], eventFiles: ['other.ts'], ts: Date.now() }],
      }),
    );
    writeFileSync(
      join(changesDir, 'viewer-s.json'),
      JSON.stringify({
        root,
        baselineHash: null,
        touched: {
          [otherAbs]: Date.now(),
          [suspectAbs]: Date.now(),
        },
        evidence: { [suspectAbs]: 'E4' },
        accepted: [],
        turns: [],
      }),
    );

    const tracker = new ChangeTracker();
    await tracker.list('owner-s', root); // 预热 pathIndex 使 viewer 能看到他方认领
    const viewerList = await tracker.list('viewer-s', root);
    expect(viewerList).toEqual([]);
  });

  it('已有 baselineHash 但运行期 diffStat 因锁失败 → 新改文件仍降级保留可见（不因旧索引非空而漏报），解锁后恢复精确行数', async () => {
    const root = mkWorkspace('mid-session-lock', { 'm.ts': 'line1\n', 'm2.ts': 'a\n' });
    const t1 = new ChangeTracker();
    await t1.onTurnStart('s-mid', root);
    writeFileSync(join(root, 'm.ts'), 'line1\nline2\n');
    t1.noteEdit('s-mid', join(root, 'm.ts'), root, { toolCallId: 'tc-1', status: 'completed' });
    await t1.scanTurnEnd('s-mid', root);
    const initial = await t1.list('s-mid', root);
    expect(initial).toHaveLength(1);
    expect(initial[0]?.adds).toBe(1);
    expect(initial[0]?.tracked).not.toBe(false);

    // 运行期突然出现外部锁：m.ts 仍命中旧索引、但本回合新改的 m2.ts 不在旧索引中 ——
    // stat.size > 0 也必须识别 diffFailure，绝不能漏掉 m2.ts。
    const lockPath = join(state.dir, 'shadow-git', ShadowGit.repoNameFor(root), 'index.lock');
    writeFileSync(lockPath, '');
    const tBlocked = new ChangeTracker();
    await tBlocked.onTurnStart('s-mid', root);
    writeFileSync(join(root, 'm2.ts'), 'a\nb\nc\n');
    tBlocked.noteEdit('s-mid', join(root, 'm2.ts'), root, { toolCallId: 'tc-2', status: 'completed' });
    await tBlocked.scanTurnEnd('s-mid', root);
    const fallbackEntries = await tBlocked.list('s-mid', root);
    expect(fallbackEntries.map((e) => e.path).sort()).toEqual([join(root, 'm.ts'), join(root, 'm2.ts')].sort());
    expect(fallbackEntries.find((e) => e.path === join(root, 'm2.ts'))).toMatchObject({
      tracked: false,
      adds: 0,
      dels: 0,
    });

    // 解锁后重新查询立刻恢复 m2.ts 的精确统计。
    rmSync(lockPath, { force: true });
    expect(existsSync(lockPath)).toBe(false);
    const tRecovered = new ChangeTracker();
    const okEntries = await tRecovered.list('s-mid', root);
    expect(okEntries).toHaveLength(2);
    const m2Ok = okEntries.find((e) => e.path === join(root, 'm2.ts'));
    expect(m2Ok?.tracked).not.toBe(false);
    expect(m2Ok?.adds).toBe(2);
  });

  it('健康工作区下文件已被手动还原到基线（stat=0 且 diff 正常）仍正常返回空列表', async () => {
    const root = mkWorkspace('true-revert', { 'r.ts': 'orig\n' });
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('s-rev', root);
    writeFileSync(join(root, 'r.ts'), 'orig\nchanged\n');
    tracker.noteEdit('s-rev', join(root, 'r.ts'), root, { toolCallId: 'tc-1', status: 'completed' });
    await tracker.scanTurnEnd('s-rev', root);
    expect(await tracker.list('s-rev', root)).toHaveLength(1);

    // 还原到基线内容并查列表，不应被降级逻辑误保留为 tracked:false。
    writeFileSync(join(root, 'r.ts'), 'orig\n');
    const fresh = new ChangeTracker();
    expect(await fresh.list('s-rev', root)).toEqual([]);
  });
});
