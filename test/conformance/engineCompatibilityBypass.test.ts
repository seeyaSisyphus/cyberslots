/**
 * 私有旁路守卫的元测试：合成源码自检 + 真实基线（外部 JSON，由 CLI 单一真源读取）。
 *
 * 真实基线只允许删除并同步收紧：新增身份、等量替换、共享驱动/publicPipeline 的
 * 任何旁路都会让本测试红。
 */
import { describe, expect, it } from 'vitest';

import {
  diffBypasses,
  evaluateBypassGuard,
  findBypasses,
  type BypassBaseline,
} from '../helpers/engineCompatibility/privateBypassGuard';

describe('engineCompatibility private-bypass guard', () => {
  it('selftest：AST 检出嵌套 cast，注释与普通 as 不误报', () => {
    const source = [
      '// const ignored = (value as unknown as { hidden: string }).hidden;',
      'const a = (value as unknown as { secret: string }).secret;',
      'const b = ((value as unknown)) as { other: number };',
      'const c = value as string;',
      'const d = (value as unknown as { deep: { x: number } }).deep;',
    ].join('\n');

    const found = findBypasses('synthetic.ts', source);
    expect(found).toHaveLength(3);
    expect(found.map((item) => item.line)).toEqual([2, 3, 5]);
  });

  it('selftest：同文件等量替换是新身份，删除旧身份允许', () => {
    const sourceA = 'const a = x as unknown as { a: string };';
    const sourceB = 'const b = y as unknown as { b: number };';
    const first = findBypasses('synthetic.ts', sourceA)[0];
    const replacement = findBypasses('synthetic.ts', sourceB)[0];
    if (!first || !replacement) throw new Error('selftest fixture did not produce a private cast');

    const baseline: BypassBaseline = {
      version: 1,
      identities: [{ file: first.file, hash: first.hash }],
    };
    expect(diffBypasses([first], baseline)).toMatchObject({
      baselineTotal: 1,
      stock: 1,
      added: [],
      removed: 0,
    });

    const replaced = diffBypasses([replacement], baseline);
    expect(replaced.added).toHaveLength(1);
    expect(replaced.added[0]?.hash).toBe(replacement.hash);

    const deleted = diffBypasses([], baseline);
    expect(deleted).toMatchObject({ stock: 0, added: [], removed: 1 });
  });

  it('真实扫描：外部 JSON 基线已同步收紧、零新增身份、共享驱动/publicPipeline 零旁路', () => {
    const report = evaluateBypassGuard();
    console.log(
      `[private-bypass] scannedFiles=${report.scannedFiles} stock=${report.stock} ` +
        `baseline=${report.baselineTotal} covered=${report.covered} ` +
        `added=${report.added.length} removed=${report.removed} ` +
        `zeroBypass=${report.zeroBypass.length} zeroBypassFiles=${report.zeroBypassFiles}`,
    );
    console.log(`[private-bypass] rules=${JSON.stringify(report.ruleCounts)}`);
    for (const item of report.added) {
      console.log(`[private-bypass] added ${item.file}:${item.line} ${item.expression}`);
    }
    for (const item of report.zeroBypass) {
      console.log(`[private-bypass] zero-bypass ${item.file}:${item.line} ${item.expression}`);
    }

    expect(report.baselineMissing).toBe(false);
    expect(report.baselineTotal).toBeGreaterThan(0);
    expect(report.stock).toBe(report.baselineTotal);
    expect(report.covered).toBe(report.baselineTotal);
    expect(report.added).toEqual([]);
    expect(report.removed).toBe(0);
    expect(report.zeroBypass).toEqual([]);
    expect(report.zeroBypassFiles).toBeGreaterThan(0);
    expect(report.ok).toBe(true);
  });
});
