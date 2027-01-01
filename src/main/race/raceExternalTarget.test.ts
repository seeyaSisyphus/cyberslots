import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { captureExternalTargetBaseline, verifyExternalTargetBaseline } from './raceExternalTarget';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makePair(): { cwd: string; extDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'race-ext-cwd-'));
  const extDir = mkdtempSync(join(tmpdir(), 'race-ext-out-'));
  dirs.push(cwd, extDir);
  return { cwd, extDir };
}

describe('raceExternalTarget', () => {
  it('verifies real external file creation, content change, and deletion; rejects touch-only mtime spoofing', async () => {
    const { cwd, extDir } = makePair();
    const outFile = join(extDir, 'hello.txt');

    // 1) 新建文件：基线不存在 → 创建后 verified
    const b1 = await captureExternalTargetBaseline(cwd, `请将结果写入 \`${outFile}\``);
    expect(b1?.targets).toHaveLength(1);
    expect(b1?.targets[0]?.exists).toBe(false);
    expect((await verifyExternalTargetBaseline(b1)).outcome).toBe('not_changed');
    writeFileSync(outFile, 'hello', 'utf8');
    expect((await verifyExternalTargetBaseline(b1)).outcome).toBe('verified');

    // 2) 仅 touch 改 mtime（内容未变）：not_changed
    const b2 = await captureExternalTargetBaseline(cwd, `请修改 \`${outFile}\``);
    const future = new Date(Date.now() + 60_000);
    utimesSync(outFile, future, future);
    expect((await verifyExternalTargetBaseline(b2)).outcome).toBe('not_changed');

    // 3) 真改内容：verified；删除文件：verified
    writeFileSync(outFile, 'hello-updated', 'utf8');
    expect((await verifyExternalTargetBaseline(b2)).outcome).toBe('verified');
    const b3 = await captureExternalTargetBaseline(cwd, `请删除 \`${outFile}\``);
    unlinkSync(outFile);
    expect((await verifyExternalTargetBaseline(b3)).outcome).toBe('verified');
  });

  it('ignores reference-only external files, blocks symlink escape back into cwd, and routes mixed/partial/unverifiable to needs_human', async () => {
    const { cwd, extDir } = makePair();
    const refFile = join(extDir, 'ref.log');
    const outFile = join(extDir, 'out.txt');
    const outFile2 = join(extDir, 'out2.txt');
    writeFileSync(refFile, 'v1', 'utf8');
    writeFileSync(outFile, 'old1', 'utf8');
    writeFileSync(outFile2, 'old2', 'utf8');

    // 参考文件变化不放行
    const bRef = await captureExternalTargetBaseline(cwd, `参考 \`${refFile}\` 并将结果写入 \`${outFile}\``);
    expect(bRef?.targets.map((t) => t.path)).toEqual([outFile]);
    writeFileSync(refFile, 'v2', 'utf8');
    expect((await verifyExternalTargetBaseline(bRef)).outcome).toBe('not_changed');

    // 部分目标变更 → needs_human
    const bMulti = await captureExternalTargetBaseline(cwd, `写入 \`${outFile}\` 并更新 \`${outFile2}\``);
    writeFileSync(outFile, 'new1', 'utf8');
    expect((await verifyExternalTargetBaseline(bMulti)).outcome).toBe('needs_human');

    // 混合任务（提及仓内文件） → needs_human
    const bMixed = await captureExternalTargetBaseline(cwd, `修改 src/main/index.ts 并导出到 \`${outFile}\``);
    expect(bMixed?.hasProjectPathMention).toBe(true);
    expect((await verifyExternalTargetBaseline(bMixed)).outcome).toBe('needs_human');

    // 仓根文件混合任务（package.json 无目录前缀） → needs_human
    const bRootMixed = await captureExternalTargetBaseline(cwd, `更新 package.json 并写入 \`${outFile}\``);
    expect(bRootMixed?.hasProjectPathMention).toBe(true);
    expect((await verifyExternalTargetBaseline(bRootMixed)).outcome).toBe('needs_human');

    // 结构化 verifiedExternalPaths 未覆盖全部变更路径 → needs_human
    const bCov = await captureExternalTargetBaseline(cwd, `写入 \`${outFile}\` 并更新 \`${outFile2}\``);
    writeFileSync(outFile, 'v2-a', 'utf8');
    writeFileSync(outFile2, 'v2-b', 'utf8');
    expect((await verifyExternalTargetBaseline(bCov, { verifiedExternalPaths: [outFile] })).outcome).toBe('needs_human');
    expect((await verifyExternalTargetBaseline(bCov, { verifiedExternalPaths: [outFile, outFile2] })).outcome).toBe('verified');

    // 无基线但审计员口头声称外部终态 → needs_human
    expect((await verifyExternalTargetBaseline(undefined, { auditorClaimedExternal: true })).outcome).toBe('needs_human');

    // 软链绕回 cwd 内被剔除（不视作外部目标）
    const insideTarget = join(cwd, 'inside.txt');
    writeFileSync(insideTarget, 'x', 'utf8');
    const symOutside = join(extDir, 'link-in.txt');
    symlinkSync(insideTarget, symOutside);
    const bSym = await captureExternalTargetBaseline(cwd, `写入 \`${symOutside}\``);
    expect(bSym).toBeUndefined();
  });
});
