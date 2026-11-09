/**
 * 假引擎演练（方案 §验收 1）：**用真 tsc 实证编译期穷举**。
 *
 * 两条断言，分别对应穷举的两个方向：
 *  ① **引擎维**：新增 `EngineId` 而不填 `ENGINE_CAPABILITIES` → tsc 报
 *     `Property 'fakeengine' is missing`（新引擎必须表态）。
 *  ② **面维**：给该引擎填一个**空行** → tsc 报
 *     `is missing the following properties from type 'Record<CapabilityFaceId, …>': …`
 *     且**缺失面数 == 面总数**（证明逐面穷举，不是「存在某个报错」）。
 *
 * 为什么必须真跑 tsc：这是「新增引擎/新增面必须逐面表态」这条强制的**唯一**证据源
 * （运行时判据只能证明等价命题）。
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CAPABILITY_FACE_IDS } from '../src/shared/engineCapabilities';

const ROOT = process.cwd();
const FAKE = 'fakeengine';

/** 把声明模块搬进临时目录并注入假引擎（`extra` 控制它有没有格子）。 */
function stageDecl(dir: string, extra: string): string {
  const src = readFileSync(join(ROOT, 'src/shared/engineCapabilities.ts'), 'utf8');
  // staged `EngineId` 是**真实 `EngineId` 的手写镜像** + 假引擎（新增引擎加入联合时
  // 必须同步这里，否则声明表按新引擎填的格会变成多余的 TS2353 而非缺格断言）。
  const patched = src.replace(
    "import type { EngineId } from './types';",
    `type EngineId = 'kimi' | 'codex' | 'opencode' | 'omp' | 'antigravity' | 'claude' | 'dsh' | 'pi' | 'qoder' | '${FAKE}';`,
  );
  const file = join(dir, 'engineCapabilities.ts');
  writeFileSync(file, extra ? `${patched}\n${extra}\n` : patched);
  return file;
}

function runTsc(file: string, extraArgs: string[] = []): string {
  try {
    execFileSync(
      'node',
      ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', ...extraArgs, file],
      {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    );
    return '';
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return `${e.stdout ?? ''}${e.stderr ?? ''}`;
  }
}

describe('假引擎演练 · 编译期穷举（真 tsc）', () => {
  it('★ 引擎维：新增 EngineId 不填表 → tsc 报该引擎缺格', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-fake-engine-a-'));
    try {
      const out = runTsc(stageDecl(dir, ''));
      expect(out, 'tsc 未报错 —— 引擎维穷举失效').toMatch(/error TS\d+/);
      expect(out).toContain(`Property '${FAKE}' is missing`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('★ 面维：假引擎填空行 → tsc 报缺失面数 == 面总数', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-fake-engine-b-'));
    try {
      // 用 `satisfies` 把空行塞进表（模拟「新引擎漏填所有面」）。
      const extra = [
        `const __fake: Record<CapabilityFaceId, CapabilityDeclaration> = {};`,
        `void __fake;`,
      ].join('\n');
      const out = runTsc(stageDecl(dir, extra));
      expect(out, 'tsc 未报错 —— 面维穷举失效').toMatch(/error TS\d+/);
      // 空行触发的是 TS2739（缺属性清单）—— 其枚举项 + "and N more" 必须等于面总数。
      const m = /is missing the following properties from type 'Record<CapabilityFaceId, CapabilityDeclaration>': ([^.]+)\./.exec(out);
      expect(m, `未匹配到缺失面清单：\n${out.slice(0, 900)}`).toBeTruthy();
      const list = m![1]!.trim();
      const andMore = /and (\d+) more/.exec(list);
      const named = list
        .replace(/and \d+ more\.?/, '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      const total = named.length + (andMore ? Number(andMore[1]) : 0);
      expect(total, `缺失面数 ${total} != 面总数 ${CAPABILITY_FACE_IDS.length}\n${out.slice(0, 600)}`).toBe(
        CAPABILITY_FACE_IDS.length,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * `planModeSupported(engine, agentPreset)` 的**签名收紧**用真 tsc 实证。
 *
 * 为什么必须编译期证明：运行时测试无法区分「漏传第二参」——`planModeSupported('dsh')`
 * 在 JS 里等于 `agentPreset === undefined`，行为与显式 `undefined` 相同，**测试永远绿**；
 * 而漏传会让 dsh minimal 会话静默按 standard 判支持（漏闸）。故由类型层强制调用方表态，
 * 并用真 tsc 证明漏传确实报错。
 */
describe('planModeSupported 签名收紧（真 tsc fixture）', () => {
  /** 从临时目录指向真实 `src/shared/types.ts` 的相对模块说明符（跨平台正斜杠）。 */
  function typesSpecifier(dir: string): string {
    const rel = relative(dir, join(ROOT, 'src/shared/types')).replace(/\\/g, '/');
    return rel.startsWith('.') ? rel : `./${rel}`;
  }

  /** 编译 `src/shared/types.ts` 整条依赖链所需的最小选项（与仓库 tsconfig 口径一致）。 */
  const FLAGS = ['--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler'];

  it('★ 负样本：planModeSupported 漏传 agentPreset → TS2554', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-planmode-bad-'));
    try {
      const file = join(dir, 'bad.ts');
      writeFileSync(
        file,
        [
          `import { planModeSupported } from '${typesSpecifier(dir)}';`,
          `void planModeSupported('dsh');`,
        ].join('\n'),
      );
      const out = runTsc(file, FLAGS);
      expect(out, 'tsc 未报错 —— 签名收紧失效（漏传会被静默当成 undefined）').toMatch(/error TS2554/);
      expect(out).toContain('Expected 2 arguments, but got 1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('★ 正样本：显式 undefined 与 planModeEngineSupported 单参均编译通过', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-planmode-good-'));
    try {
      const file = join(dir, 'good.ts');
      writeFileSync(
        file,
        [
          `import { planModeEngineSupported, planModeSupported } from '${typesSpecifier(dir)}';`,
          `void planModeSupported('dsh', undefined);`,
          `void planModeEngineSupported('dsh');`,
        ].join('\n'),
      );
      const out = runTsc(file, FLAGS);
      expect(out, `正样本不应报错：\n${out.slice(0, 900)}`).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
