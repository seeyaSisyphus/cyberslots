/**
 * engine-compatibility-guard 的回归：规则识别、基线更新拒绝上调、扫描面与 selftest。
 *
 * 判据只来自 scripts/engine-compatibility-guard.mjs；本测试不复制扫描逻辑。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  collectAdapterPrivateNames,
  diffBypasses,
  evaluateBypassGuard,
  findBypasses,
  planBaselineFromFindings,
  runSelftest,
  scanRepository,
  scanTargets,
  type BypassBaseline,
} from '../test/helpers/engineCompatibility/privateBypassGuard';

const GUARD_PATH = fileURLToPath(new URL('./engine-compatibility-guard.mjs', import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(prefix = 'cs-engine-compat-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(root);
  return root;
}

function runGuard(root: string, baselinePath: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [GUARD_PATH, ...args, '--root', root, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
}

describe('engine-compatibility-guard', () => {
  it('识别全部规则：nested / as any / as never / ts 指令 / private element access', () => {
    const source = [
      '// @ts-ignore',
      'const a = value as any;',
      'const b = value as never;',
      'const c = (value as unknown) as { secret: string };',
      'const d = adapter["pendingApprovals"];',
      'const quoted = "// @ts-expect-error";',
      '// @ts-expect-error',
      '// const ignored = value as unknown as Secret;',
      'const e = value as string;',
    ].join('\n');

    const findings = findBypasses('synthetic.ts', source, new Set(['pendingApprovals']));
    expect(findings).toHaveLength(6);
    const rules = findings.flatMap((finding) => finding.rules);
    for (const rule of [
      'nested-unknown-as',
      'as-any',
      'as-never',
      'ts-ignore',
      'ts-expect-error',
      'private-member-access',
    ]) {
      expect(rules.filter((item) => item === rule)).toHaveLength(1);
    }

    const multi = findBypasses('synthetic.ts', 'const x = value as unknown as any;');
    expect(multi).toHaveLength(1);
    expect(new Set(multi[0]?.rules)).toEqual(new Set(['nested-unknown-as', 'as-any']));
  });

  it('先从适配器 AST 收集 private 成员名，再识别字符串 element access', () => {
    const names = collectAdapterPrivateNames(
      join(process.cwd(), 'src/main/engine/kimi/KimiKapAdapter.ts'),
    );
    expect(names.has('pendingApprovals')).toBe(true);
    expect(names.has('turnId')).toBe(true);

    const findings = findBypasses('synthetic.ts', 'adapter["pendingApprovals"];', names);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rules).toEqual(['private-member-access']);
  });

  it('基线更新拒绝新增/等量替换，删除时收紧', () => {
    const first = findBypasses('synthetic.ts', 'const a = x as unknown as { a: string };')[0];
    const replacement = findBypasses('synthetic.ts', 'const b = y as unknown as { b: number };')[0];
    if (!first || !replacement) throw new Error('selftest fixture did not produce a private cast');

    const baseline: BypassBaseline = {
      version: 1,
      identities: [{ file: first.file, hash: first.hash }],
    };
    expect(diffBypasses([first], baseline)).toMatchObject({
      baselineTotal: 1,
      stock: 1,
      covered: 1,
      removed: 0,
      added: [],
    });

    const replaced = diffBypasses([replacement], baseline);
    expect(replaced.added).toHaveLength(1);
    expect(replaced.removed).toBe(1);

    const raise = planBaselineFromFindings(baseline, [first, replacement]);
    expect(raise.ok).toBe(false);
    expect(raise.reason).toContain('拒绝');

    const tighten = planBaselineFromFindings(baseline, []);
    expect(tighten.ok).toBe(true);
    expect(tighten.next?.identities).toEqual([]);
    expect(tighten.diff.removed).toBe(1);

    const zero = planBaselineFromFindings(null, [], 1);
    expect(zero.ok).toBe(false);
  });

  it('扫描面包含 conformance + 全量 engine 单测 + 顶层 replay，且共享驱动/publicPipeline 零旁路', () => {
    // 门面类型目前只声明了聚合后的 stockFiles；扩容面字段在运行时确实存在
    // （scanTargets 返回），这里按实际形状收窄，避免用 `as any` 绕过类型检查。
    const targets = scanTargets() as ReturnType<typeof scanTargets> & {
      engineTestFiles: string[];
      snapshotFiles: string[];
    };
    const posix = (p: string): string => p.replace(/\\/g, '/');
    expect(targets.stockFiles.some((file) => posix(file).includes('/src/main/engine/kimi/'))).toBe(true);
    expect(targets.stockFiles.some((file) => posix(file).includes('/test/conformance/'))).toBe(true);
    // 扩容面必须真的在 scanTargets 里：只断言「目录存在」是恒真摆设。
    expect(
      targets.engineTestFiles.length,
      'src/main/engine/**/*.test.ts 未进入扫描面',
    ).toBeGreaterThan(0);
    expect(
      targets.engineTestFiles.some(
        (file) => posix(file).includes('/src/main/engine/') && file.endsWith('.test.ts'),
      ),
    ).toBe(true);
    // 递归扫描的实证：嵌套引擎目录里的单测也在面内。
    expect(
      targets.engineTestFiles.some((file) =>
        posix(file).endsWith('/src/main/engine/kimi/KimiKapAdapter.test.ts'),
      ),
    ).toBe(true);
    expect(
      targets.snapshotFiles.some((file) => posix(file).endsWith('/test/piSnapshot.replay.test.ts')),
      'test/piSnapshot.replay.test.ts 未进入 replay 扫描面',
    ).toBe(true);
    expect(targets.zeroBypassFiles.some((file) => posix(file).includes('/test/helpers/engineCompatibility/'))).toBe(true);
    expect(targets.zeroBypassFiles.some((file) => /publicPipeline\..*\.test\.ts$/u.test(file))).toBe(true);

    const scan = scanRepository();
    expect(scan.zeroBypass).toEqual([]);
    expect(scan.ruleCounts['nested-unknown-as']).toBeGreaterThan(0);
    expect(scan.ruleCounts['as-never']).toBeGreaterThan(0);
  });

  it('扩容扫描面：engine 单测 / 顶层 replay 里新增 as any 必红', () => {
    const root = tempRoot('cs-engine-compat-surface-');
    const scriptsDir = join(root, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    for (const baseline of [
      'engine-compatibility-baseline.json',
      'engine-compatibility-engine-tests-baseline.json',
      'engine-compatibility-snapshot-baseline.json',
    ]) {
      writeFileSync(
        join(scriptsDir, baseline),
        `${JSON.stringify({ version: 1, identities: [] }, null, 2)}\n`,
      );
    }

    const engineRel = 'src/main/engine/__probe__/surface-probe.test.ts';
    const engineAbs = join(root, engineRel);
    mkdirSync(dirname(engineAbs), { recursive: true });
    writeFileSync(engineAbs, 'const parsed = value as any;\n');
    const engineRed = evaluateBypassGuard(root);
    expect(engineRed.ok).toBe(false);
    expect(engineRed.added.map((finding) => finding.file)).toContain(engineRel);
    rmSync(engineAbs);
    expect(evaluateBypassGuard(root).ok).toBe(true);

    const replayRel = 'test/piSnapshot.replay.test.ts';
    const replayAbs = join(root, replayRel);
    mkdirSync(dirname(replayAbs), { recursive: true });
    writeFileSync(replayAbs, 'const parsed = value as any;\n');
    const replayRed = evaluateBypassGuard(root);
    expect(replayRed.ok).toBe(false);
    expect(replayRed.added.map((finding) => finding.file)).toContain(replayRel);
    rmSync(replayAbs);
    expect(evaluateBypassGuard(root).ok).toBe(true);
  });

  it('selftest 合成反例全绿', () => {
    const result = runSelftest();
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.findings).toBeGreaterThan(0);
    expect(result.ruleCounts['private-member-access']).toBe(1);
  });

  it('CLI --update-baseline 拒绝新增；删除后同步收紧', () => {
    const root = tempRoot();
    const sourceDir = join(root, 'test/conformance');
    mkdirSync(sourceDir, { recursive: true });
    const sourcePath = join(sourceDir, 'sample.test.ts');
    const baselinePath = join(root, 'scripts/engine-compatibility-baseline.json');
    writeFileSync(sourcePath, 'const a = value as unknown as { secret: string };\n');

    const seed = runGuard(root, baselinePath, '--update-baseline');
    expect(seed.status).toBe(0);
    const seededText = readFileSync(baselinePath, 'utf8');
    const seeded = JSON.parse(seededText) as { identities: unknown[] };
    expect(seeded.identities).toHaveLength(1);

    writeFileSync(
      sourcePath,
      'const a = value as unknown as { secret: string };\nconst b = value as any;\n',
    );
    const rejected = runGuard(root, baselinePath, '--update-baseline');
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('拒绝更新基线');
    expect(readFileSync(baselinePath, 'utf8')).toBe(seededText);

    writeFileSync(sourcePath, 'const c = 1;\n');
    const stale = runGuard(root, baselinePath);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('删除未同步收紧');

    const tightened = runGuard(root, baselinePath, '--update-baseline');
    expect(tightened.status).toBe(0);
    const after = JSON.parse(readFileSync(baselinePath, 'utf8')) as { identities: unknown[] };
    expect(after.identities).toEqual([]);
  });
});
