import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import { ChangeTracker } from '../changeTracker';
import { ShadowGit } from '../shadowGit';

function mkWorkspace(name: string, files: Record<string, string>): string {
  const root = join(state.dir, name);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(root, rel), content, 'utf8');
  }
  return root;
}

describe('ChangeTracker.revertSessionsToBaseline 原子性与无基线守卫 (P1-1)', () => {
  beforeAll(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'cs-session-change-undo-'));
  });

  afterAll(() => {
    rmSync(state.dir, { recursive: true, force: true });
  });

  it('(a) 任一 touched 会话缺少 baselineHash 时返回 no-baseline 且绝不改盘/清账', async () => {
    const root = mkWorkspace('mixed-no-baseline', {
      'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 1;\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-mixed';
    await tracker.onTurnStart(hostId, root);

    // s1 拥有合法基线并修改 a.ts。
    await tracker.onTurnStart('s1-has-base', root);
    writeFileSync(join(root, 'a.ts'), 'export const a = 2;\n', 'utf8');
    tracker.noteEdit('s1-has-base', join(root, 'a.ts'), root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s1-has-base', root);

    // 用活跃 index.lock 阻断 s2 初始快照，使 s2 处于 touched 非空但 baselineHash=null 的故障态。
    const lockPath = join(state.dir, 'shadow-git', ShadowGit.repoNameFor(root), 'index.lock');
    writeFileSync(lockPath, '');
    await tracker.onTurnStart('s2-no-base', root);
    writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n', 'utf8');
    tracker.noteEdit('s2-no-base', join(root, 'b.ts'), root, { toolCallId: 'e2', status: 'completed' });
    await tracker.scanTurnEnd('s2-no-base', root);
    rmSync(lockPath, { force: true });

    const summary = tracker.touchedSummary(['s1-has-base', 's2-no-base'], root);
    expect(summary).toMatchObject({ fileCount: 2, canRollback: false, unavailableReason: 'no-baseline' });

    const res = await tracker.revertSessionsToBaseline(['s1-has-base', 's2-no-base'], root, hostId);
    expect(res).toEqual({ reverted: false, reason: 'no-baseline' });

    // 磁盘必须保持原样（连拥有基线的 s1 也不得被部分回退）。
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('export const b = 2;\n');

    // 台账与反悔快照不变（跨重启验证）。
    const reloaded = new ChangeTracker();
    expect((await reloaded.list('s1-has-base', root)).map((e) => e.path)).toEqual([join(root, 'a.ts')]);
    expect((await reloaded.list('s2-no-base', root)).map((e) => e.path)).toEqual([join(root, 'b.ts')]);
    expect(reloaded.revertSafety(hostId)).toBeNull();
  }, 60_000);

  it('无任何 touched 文件的缺基线会话不阻断其它已变动会话回退', async () => {
    const root = mkWorkspace('untouched-no-baseline', {
      'a.ts': 'export const a = 1;\n',
    });
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('s-valid', root);
    writeFileSync(join(root, 'a.ts'), 'export const a = 2;\n', 'utf8');
    tracker.noteEdit('s-valid', join(root, 'a.ts'), root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s-valid', root);

    // s-empty 从未触碰任何文件，baselineHash=null。
    const summary = tracker.touchedSummary(['s-empty', 's-valid'], root);
    expect(summary).toMatchObject({ fileCount: 1, canRollback: true });

    const res = await tracker.revertSessionsToBaseline(['s-empty', 's-valid'], root, 'host-untouched');
    expect(res).toEqual({ reverted: true, revertedFiles: [join(root, 'a.ts')] });
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
  }, 60_000);

  it('(b) 多会话倒序回退时后撤会话冲突：用 safetyHash 干净复原已撤改动与台账，不留半回退脏状态', async () => {
    const root = mkWorkspace('multi-conflict-rollback', {
      'f1.ts': 'l1\nl2\nl3\n',
      'f1_clean.ts': 'c0\n',
      'f2.ts': 'b0\n',
      'f2_del.ts': 'to-delete\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-multi-conflict';
    await tracker.onTurnStart(hostId, root);

    // 先行 builder s1：改 f1.ts（随后将被外部冲突改写）和 f1_clean.ts。
    await tracker.onTurnStart('s1-earlier', root);
    writeFileSync(join(root, 'f1.ts'), 's1-edit\nl2\nl3\n', 'utf8');
    writeFileSync(join(root, 'f1_clean.ts'), 'c1\n', 'utf8');
    tracker.noteEdit('s1-earlier', join(root, 'f1.ts'), root, { toolCallId: 'e1a', status: 'completed' });
    tracker.noteEdit('s1-earlier', join(root, 'f1_clean.ts'), root, { toolCallId: 'e1b', status: 'completed' });
    await tracker.scanTurnEnd('s1-earlier', root);

    // 后继 builder s2：改 f2.ts、新建 f2_new.ts、删除 f2_del.ts（自身均可干净回退）。
    await tracker.onTurnStart('s2-later', root);
    writeFileSync(join(root, 'f2.ts'), 'b1\n', 'utf8');
    writeFileSync(join(root, 'f2_new.ts'), 'created-by-s2\n', 'utf8');
    rmSync(join(root, 'f2_del.ts'), { force: true });
    tracker.noteEdit('s2-later', join(root, 'f2.ts'), root, { toolCallId: 'e2a', status: 'completed' });
    tracker.noteEdit('s2-later', join(root, 'f2_new.ts'), root, { toolCallId: 'e2b', status: 'completed' });
    tracker.noteEdit('s2-later', join(root, 'f2_del.ts'), root, { toolCallId: 'e2c', status: 'completed' });
    await tracker.scanTurnEnd('s2-later', root);

    // 外部在 f1.ts 同一行制造冲突。
    writeFileSync(join(root, 'f1.ts'), 'ext-conflict\nl2\nl3\n', 'utf8');

    const res = await tracker.revertSessionsToBaseline(['s1-earlier', 's2-later'], root, hostId);
    expect(res).toEqual({ reverted: false, reason: 'conflict', revertedFiles: [] });

    // 磁盘必须 100% 回到回退前现状（s2 的修改/新建/删除与 s1 的 f1_clean.ts 均未被半回退丢弃）。
    expect(readFileSync(join(root, 'f1.ts'), 'utf8')).toBe('ext-conflict\nl2\nl3\n');
    expect(readFileSync(join(root, 'f1_clean.ts'), 'utf8')).toBe('c1\n');
    expect(readFileSync(join(root, 'f2.ts'), 'utf8')).toBe('b1\n');
    expect(readFileSync(join(root, 'f2_new.ts'), 'utf8')).toBe('created-by-s2\n');
    expect(existsSync(join(root, 'f2_del.ts'))).toBe(false);

    // 历任 builder 台账必须完整恢复（含跨实例持久化），宿主不应写入无效 lastUndoSafety。
    const reloaded = new ChangeTracker();
    expect((await reloaded.list('s2-later', root)).map((e) => e.path).sort()).toEqual(
      [join(root, 'f2.ts'), join(root, 'f2_new.ts'), join(root, 'f2_del.ts')].sort(),
    );
    expect((await reloaded.list('s1-earlier', root)).map((e) => e.path).sort()).toEqual(
      [join(root, 'f1.ts'), join(root, 'f1_clean.ts')].sort(),
    );
    expect(reloaded.touchedSummary(['s1-earlier', 's2-later'], root)).toMatchObject({
      fileCount: 5,
      canRollback: true,
    });
    expect(reloaded.revertSafety(hostId)).toBeNull();
    expect(reloaded.revertSafety('s2-later')).toBeNull();
    expect(reloaded.revertSafety('s1-earlier')).toBeNull();

    // 用户解决冲突（恢复 f1.ts 为 s1-edit）后重试回退，必须能凭完整保留的 turns/touched 一次性干净回退全部 5 个文件。
    writeFileSync(join(root, 'f1.ts'), 's1-edit\nl2\nl3\n', 'utf8');
    const retryRes = await reloaded.revertSessionsToBaseline(['s1-earlier', 's2-later'], root, hostId);
    expect(retryRes.reverted).toBe(true);
    expect(retryRes.revertedFiles?.sort()).toEqual(
      [
        join(root, 'f1.ts'),
        join(root, 'f1_clean.ts'),
        join(root, 'f2.ts'),
        join(root, 'f2_new.ts'),
        join(root, 'f2_del.ts'),
      ].sort(),
    );
    expect(readFileSync(join(root, 'f1.ts'), 'utf8')).toBe('l1\nl2\nl3\n');
    expect(readFileSync(join(root, 'f1_clean.ts'), 'utf8')).toBe('c0\n');
    expect(readFileSync(join(root, 'f2.ts'), 'utf8')).toBe('b0\n');
    expect(existsSync(join(root, 'f2_new.ts'))).toBe(false);
    expect(readFileSync(join(root, 'f2_del.ts'), 'utf8')).toBe('to-delete\n');
  }, 60_000);

  it('多会话共编同一文件：后撤会话冲突时复原前驱会话的 3-way merge 局部撤销', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    const root = mkWorkspace('shared-file-conflict', {
      'shared.ts': lines.join('\n') + '\n',
    });
    const sharedAbs = join(root, 'shared.ts');
    const tracker = new ChangeTracker();
    const hostId = 'host-shared';
    await tracker.onTurnStart(hostId, root);

    // s1 改第 1 行和第 18 行。
    await tracker.onTurnStart('s1-shared', root);
    const afterS1 = [...lines];
    afterS1[0] = 's1-line1';
    afterS1[17] = 's1-line18';
    writeFileSync(sharedAbs, afterS1.join('\n') + '\n', 'utf8');
    tracker.noteEdit('s1-shared', sharedAbs, root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s1-shared', root);

    // s2 改第 10 行（不同位置）。
    await tracker.onTurnStart('s2-shared', root);
    const afterS2 = [...afterS1];
    afterS2[9] = 's2-line10';
    writeFileSync(sharedAbs, afterS2.join('\n') + '\n', 'utf8');
    tracker.noteEdit('s2-shared', sharedAbs, root, { toolCallId: 'e2', status: 'completed' });
    await tracker.scanTurnEnd('s2-shared', root);

    // 外部覆盖第 1 行，使 s1 冲突而 s2 原本可局部合并撤销。
    const withExternal = [...afterS2];
    withExternal[0] = 'ext-line1';
    const preRevertDisk = withExternal.join('\n') + '\n';
    writeFileSync(sharedAbs, preRevertDisk, 'utf8');

    const res = await tracker.revertSessionsToBaseline(['s1-shared', 's2-shared'], root, hostId);
    expect(res).toEqual({ reverted: false, reason: 'conflict', revertedFiles: [] });

    // s2 在第 10 行的修改不得被半回退抹掉。
    expect(readFileSync(sharedAbs, 'utf8')).toBe(preRevertDisk);
    expect((await tracker.list('s1-shared', root)).map((e) => e.path)).toEqual([sharedAbs]);
    expect((await tracker.list('s2-shared', root)).map((e) => e.path)).toEqual([sharedAbs]);
    expect(tracker.revertSafety(hostId)).toBeNull();
  }, 60_000);

  it('单会话内多文件部分成功部分冲突时也按 safetyHash 原子复原且不覆盖宿主已有 lastUndoSafety', async () => {
    const root = mkWorkspace('intra-session-conflict', {
      'ok.ts': 'ok0\n',
      'bad.ts': 'bad0\n',
      'prev.ts': 'prev0\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-preserve-safety';

    // 先让宿主有一份既有的 lastUndoSafety。
    await tracker.onTurnStart(hostId, root);
    writeFileSync(join(root, 'prev.ts'), 'prev1\n', 'utf8');
    tracker.noteEdit(hostId, join(root, 'prev.ts'), root, { toolCallId: 'eh', status: 'completed' });
    await tracker.scanTurnEnd(hostId, root);
    await tracker.revert(hostId, root, join(root, 'prev.ts'));
    const priorSafety = tracker.revertSafety(hostId);
    expect(priorSafety?.files).toEqual([join(root, 'prev.ts')]);

    // builder s1 修改 ok.ts 与 bad.ts，bad.ts 随后被外部改写同位置。
    await tracker.onTurnStart('s1-intra', root);
    writeFileSync(join(root, 'ok.ts'), 'ok1\n', 'utf8');
    writeFileSync(join(root, 'bad.ts'), 'bad1\n', 'utf8');
    tracker.noteEdit('s1-intra', join(root, 'ok.ts'), root, { toolCallId: 'eo', status: 'completed' });
    tracker.noteEdit('s1-intra', join(root, 'bad.ts'), root, { toolCallId: 'eb', status: 'completed' });
    await tracker.scanTurnEnd('s1-intra', root);
    writeFileSync(join(root, 'bad.ts'), 'bad-ext\n', 'utf8');

    const res = await tracker.revertSessionsToBaseline(['s1-intra'], root, hostId);
    expect(res).toEqual({ reverted: false, reason: 'conflict', revertedFiles: [] });
    expect(readFileSync(join(root, 'ok.ts'), 'utf8')).toBe('ok1\n');
    expect(readFileSync(join(root, 'bad.ts'), 'utf8')).toBe('bad-ext\n');
    expect((await tracker.list('s1-intra', root)).map((e) => e.path).sort()).toEqual(
      [join(root, 'ok.ts'), join(root, 'bad.ts')].sort(),
    );
    expect(tracker.revertSafety(hostId)).toEqual(priorSafety);
  }, 60_000);

  it('全量干净回退成功时托管 lastUndoSafety 到宿主且可 undoLastRevert 完整恢复', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `row${i + 1}`);
    const root = mkWorkspace('happy-path', {
      'a.ts': 'a0\n',
      'b.ts': 'b0\n',
      'shared.ts': lines.join('\n') + '\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-happy';
    await tracker.onTurnStart(hostId, root);

    await tracker.onTurnStart('b1', root);
    writeFileSync(join(root, 'a.ts'), 'a1\n', 'utf8');
    const s1Lines = [...lines];
    s1Lines[0] = 'b1-row1';
    writeFileSync(join(root, 'shared.ts'), s1Lines.join('\n') + '\n', 'utf8');
    tracker.noteEdit('b1', join(root, 'a.ts'), root, { toolCallId: 'ea', status: 'completed' });
    tracker.noteEdit('b1', join(root, 'shared.ts'), root, { toolCallId: 'es1', status: 'completed' });
    await tracker.scanTurnEnd('b1', root);

    await tracker.onTurnStart('b2', root);
    writeFileSync(join(root, 'b.ts'), 'b1\n', 'utf8');
    const s2Lines = [...s1Lines];
    s2Lines[18] = 'b2-row19';
    writeFileSync(join(root, 'shared.ts'), s2Lines.join('\n') + '\n', 'utf8');
    tracker.noteEdit('b2', join(root, 'b.ts'), root, { toolCallId: 'eb', status: 'completed' });
    tracker.noteEdit('b2', join(root, 'shared.ts'), root, { toolCallId: 'es2', status: 'completed' });
    await tracker.scanTurnEnd('b2', root);

    // 中间行外部手改：干净回退必须保留该手改。
    const withManual = [...s2Lines];
    withManual[9] = 'manual-row10';
    const beforeRevertShared = withManual.join('\n') + '\n';
    writeFileSync(join(root, 'shared.ts'), beforeRevertShared, 'utf8');

    const res = await tracker.revertSessionsToBaseline(['b1', 'b2'], root, hostId);
    expect(res.reverted).toBe(true);
    expect(res.revertedFiles?.sort()).toEqual(
      [join(root, 'a.ts'), join(root, 'b.ts'), join(root, 'shared.ts')].sort(),
    );
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('b0\n');
    const afterRevertShared = readFileSync(join(root, 'shared.ts'), 'utf8');
    expect(afterRevertShared).toContain('row1\n');
    expect(afterRevertShared).toContain('manual-row10\n');
    expect(afterRevertShared).toContain('row19\n');
    expect(afterRevertShared).not.toContain('b1-row1');
    expect(afterRevertShared).not.toContain('b2-row19');

    expect(await tracker.list('b1', root)).toEqual([]);
    expect(await tracker.list('b2', root)).toEqual([]);
    expect(tracker.revertSafety('b1')).toBeNull();
    expect(tracker.revertSafety('b2')).toBeNull();
    expect(tracker.revertSafety(hostId)?.files.sort()).toEqual(
      [join(root, 'a.ts'), join(root, 'b.ts'), join(root, 'shared.ts')].sort(),
    );

    const undone = await tracker.undoLastRevert(hostId, root);
    expect(undone.sort()).toEqual([join(root, 'a.ts'), join(root, 'b.ts'), join(root, 'shared.ts')].sort());
    expect(readFileSync(join(root, 'a.ts'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'b.ts'), 'utf8')).toBe('b1\n');
    expect(readFileSync(join(root, 'shared.ts'), 'utf8')).toBe(beforeRevertShared);
  }, 60_000);

  it('冲突复原时若个别文件 revertFile 失败：精确保留未复原文件于 revertedFiles 与宿主 lastUndoSafety', async () => {
    const root = mkWorkspace('partial-restore-failure', {
      'f2_a.ts': 'a0\n',
      'f2_b.ts': 'b0\n',
      'f1.ts': 'f0\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-partial-restore';
    await tracker.onTurnStart(hostId, root);

    await tracker.onTurnStart('s1-part', root);
    writeFileSync(join(root, 'f1.ts'), 'f1\n', 'utf8');
    tracker.noteEdit('s1-part', join(root, 'f1.ts'), root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s1-part', root);

    await tracker.onTurnStart('s2-part', root);
    writeFileSync(join(root, 'f2_a.ts'), 'a1\n', 'utf8');
    writeFileSync(join(root, 'f2_b.ts'), 'b1\n', 'utf8');
    tracker.noteEdit('s2-part', join(root, 'f2_a.ts'), root, { toolCallId: 'e2a', status: 'completed' });
    tracker.noteEdit('s2-part', join(root, 'f2_b.ts'), root, { toolCallId: 'e2b', status: 'completed' });
    await tracker.scanTurnEnd('s2-part', root);

    writeFileSync(join(root, 'f1.ts'), 'f-ext\n', 'utf8');

    const origRevertFile = ShadowGit.prototype.revertFile;
    const f2bAbs = join(root, 'f2_b.ts');
    const spy = vi
      .spyOn(ShadowGit.prototype, 'revertFile')
      .mockImplementation(async function (this: ShadowGit, r, hash, abs, ctx) {
        if (ctx?.caller === 'runRevertSessionsToBaseline:rollback' && abs === f2bAbs) {
          return false;
        }
        return origRevertFile.call(this, r, hash, abs, ctx);
      });
    let res;
    try {
      res = await tracker.revertSessionsToBaseline(['s1-part', 's2-part'], root, hostId);
    } finally {
      spy.mockRestore();
    }

    expect(res).toEqual({ reverted: false, reason: 'conflict', revertedFiles: [f2bAbs] });
    // f2_a.ts 已成功恢复到回退前且重新挂回 s2 台账；f2_b.ts 复原失败仍留在磁盘基线态并由宿主持有反悔快照。
    expect(readFileSync(join(root, 'f2_a.ts'), 'utf8')).toBe('a1\n');
    expect(readFileSync(f2bAbs, 'utf8')).toBe('b0\n');
    expect((await tracker.list('s2-part', root)).map((e) => e.path)).toEqual([join(root, 'f2_a.ts')]);
    expect((await tracker.list('s1-part', root)).map((e) => e.path)).toEqual([join(root, 'f1.ts')]);
    expect(tracker.revertSafety(hostId)?.files).toEqual([f2bAbs]);
  }, 60_000);

  it('先驱会话 baselineHash 悬空时触发冲突并干净复原后继会话改动', async () => {
    const root = mkWorkspace('dangling-baseline-rollback', {
      'f1.ts': 'a0\n',
      'f2.ts': 'b0\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-dangling';
    await tracker.onTurnStart(hostId, root);

    await tracker.onTurnStart('s1-dangling', root);
    writeFileSync(join(root, 'f1.ts'), 'a1\n', 'utf8');
    tracker.noteEdit('s1-dangling', join(root, 'f1.ts'), root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s1-dangling', root);

    await tracker.onTurnStart('s2-healthy', root);
    writeFileSync(join(root, 'f2.ts'), 'b1\n', 'utf8');
    tracker.noteEdit('s2-healthy', join(root, 'f2.ts'), root, { toolCallId: 'e2', status: 'completed' });
    await tracker.scanTurnEnd('s2-healthy', root);

    // 破坏 s1 的台账，使 baselineHash 与 turns 指向不存在的 tree hash。
    const s1LedgerPath = join(state.dir, 'changes', 's1-dangling.json');
    const s1Ledger = JSON.parse(readFileSync(s1LedgerPath, 'utf8')) as {
      baselineHash: string;
      turns: Array<{ before: string; after: string }>;
    };
    const badHash = '0'.repeat(40);
    s1Ledger.baselineHash = badHash;
    for (const t of s1Ledger.turns) {
      t.before = badHash;
      t.after = badHash;
    }
    writeFileSync(s1LedgerPath, JSON.stringify(s1Ledger), 'utf8');

    const fresh = new ChangeTracker();
    const res = await fresh.revertSessionsToBaseline(['s1-dangling', 's2-healthy'], root, hostId);
    expect(res).toEqual({ reverted: false, reason: 'conflict', revertedFiles: [] });
    expect(readFileSync(join(root, 'f1.ts'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'f2.ts'), 'utf8')).toBe('b1\n');
    expect((await fresh.list('s2-healthy', root)).map((e) => e.path)).toEqual([join(root, 'f2.ts')]);
    expect(fresh.revertSafety(hostId)).toBeNull();
  }, 60_000);

  it('回退中途抛异常时也通过 safetyHash 复原已改盘文件与台账后向上抛出', async () => {
    const root = mkWorkspace('throw-mid-loop', {
      'f1.ts': 'a0\n',
      'f2.ts': 'b0\n',
    });
    const tracker = new ChangeTracker();
    const hostId = 'host-throw';
    await tracker.onTurnStart(hostId, root);

    await tracker.onTurnStart('s1-throw', root);
    writeFileSync(join(root, 'f1.ts'), 'a1\n', 'utf8');
    tracker.noteEdit('s1-throw', join(root, 'f1.ts'), root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s1-throw', root);

    await tracker.onTurnStart('s2-ok', root);
    writeFileSync(join(root, 'f2.ts'), 'b1\n', 'utf8');
    tracker.noteEdit('s2-ok', join(root, 'f2.ts'), root, { toolCallId: 'e2', status: 'completed' });
    await tracker.scanTurnEnd('s2-ok', root);

    const origMerge3 = ShadowGit.prototype.merge3;
    let mergeCalls = 0;
    const spy = vi.spyOn(ShadowGit.prototype, 'merge3').mockImplementation(async function (this: ShadowGit, c, b, o) {
      mergeCalls += 1;
      if (mergeCalls === 2) {
        throw new Error('merge3 crashed');
      }
      return origMerge3.call(this, c, b, o);
    });
    try {
      await expect(tracker.revertSessionsToBaseline(['s1-throw', 's2-ok'], root, hostId)).rejects.toThrow(
        'merge3 crashed',
      );
    } finally {
      spy.mockRestore();
    }

    expect(readFileSync(join(root, 'f1.ts'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'f2.ts'), 'utf8')).toBe('b1\n');
    expect((await tracker.list('s2-ok', root)).map((e) => e.path)).toEqual([join(root, 'f2.ts')]);
    expect(tracker.revertSafety(hostId)).toBeNull();
  }, 60_000);

  it('NEW-P2-2 首个会话 0 文件即冲突时仍完整保留其既有 lastUndoSafety', async () => {
    const root = mkWorkspace('first-conflict-keep-safety', {
      'f1.ts': 'base\n',
    });
    const tracker = new ChangeTracker();
    await tracker.onTurnStart('s1-first-conflict', root);
    writeFileSync(join(root, 'f1.ts'), 'builder-v1\n', 'utf8');
    tracker.noteEdit('s1-first-conflict', join(root, 'f1.ts'), root, { toolCallId: 'e1', status: 'completed' });
    await tracker.scanTurnEnd('s1-first-conflict', root);

    // 人为制造不可自动合并冲突 + 在 s1 上预挂既有 lastUndoSafety
    writeFileSync(join(root, 'f1.ts'), 'manual-conflict\n', 'utf8');
    const ledgerPath = join(state.dir, 'changes', 's1-first-conflict.json');
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
    ledger.lastUndoSafety = { hash: 'a'.repeat(40), ts: 12345, files: [join(root, 'f1.ts')] };
    writeFileSync(ledgerPath, JSON.stringify(ledger), 'utf8');

    const fresh = new ChangeTracker();
    const res = await fresh.revertSessionsToBaseline(['s1-first-conflict'], root, 'host-keep');
    expect(res).toEqual({ reverted: false, reason: 'conflict', revertedFiles: [] });
    expect(fresh.revertSafety('s1-first-conflict')).toEqual({
      ts: 12345,
      files: [join(root, 'f1.ts')],
    });
    expect(readFileSync(join(root, 'f1.ts'), 'utf8')).toBe('manual-conflict\n');
  }, 60_000);
});
