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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CAPABILITY_FACE_IDS, SUBAGENT_STATS_FIELD_IDS } from '../src/shared/engineCapabilities';

const ROOT = process.cwd();
const FAKE = 'fakeengine';

/** 从真源 `src/shared/domain/engine.ts` 抽取 `EngineId` 联合正文（新增引擎自动跟随，无需手改本文件）。 */
function realEngineIdUnion(): string {
  const src = readFileSync(join(ROOT, 'src/shared/domain/engine.ts'), 'utf8');
  const m = /export type EngineId = ([^;]+);/.exec(src);
  if (!m) throw new Error('无法从 src/shared/domain/engine.ts 提取 EngineId 联合');
  return m[1]!.trim();
}

/** 把真实 8 引擎声明模块搬进临时目录并按指定变异函数改写（不注入 fakeengine，不加 extra 包装）。 */
function stageStatsMutation(dir: string, mutateSection: (statsBlock: string) => string): string {
  const src = readFileSync(join(ROOT, 'src/shared/engineCapabilities.ts'), 'utf8').replace(
    "import type { EngineId } from './types';",
    `type EngineId = ${realEngineIdUnion()};`,
  );
  const startMarker = 'export const SUBAGENT_STATS_CAPABILITIES = {';
  const endMarker =
    '} satisfies Record<CapabilityEngineId, Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>>;';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker, startIdx);
  if (startIdx < 0 || endIdx < 0) {
    throw new Error('无法定位 SUBAGENT_STATS_CAPABILITIES 声明区间');
  }
  const fullEnd = endIdx + endMarker.length;
  const section = src.slice(startIdx, fullEnd);
  const mutatedSection = mutateSection(section);
  expect(mutatedSection, 'stats 变异未命中目标源码').not.toBe(section);
  const file = join(dir, 'engineCapabilities.ts');
  writeFileSync(file, `${src.slice(0, startIdx)}${mutatedSection}${src.slice(fullEnd)}`);
  return file;
}
function stageDecl(dir: string, extra: string): string {
  const src = readFileSync(join(ROOT, 'src/shared/engineCapabilities.ts'), 'utf8');
  // staged `EngineId` 是**真实 `EngineId` 的真源派生** + 假引擎（引擎联合单点维护在
  // `src/shared/domain/engine.ts`，新增引擎自动跟随，不会退化成多余的 TS2353）。
  const patched = src.replace(
    "import type { EngineId } from './types';",
    `type EngineId = ${realEngineIdUnion()} | '${FAKE}';`,
  );
  const file = join(dir, 'engineCapabilities.ts');
  writeFileSync(file, extra ? `${patched}\n${extra}\n` : patched);
  return file;
}

function runTsc(file: string, extraArgs: string[] = []): string {
  try {
    execFileSync(
      'node',
      // `--target es2022` 与仓库 tsconfig 的 lib 口径对齐（源模块用 `Object.hasOwn` 等 ES2022 成员）。
      ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'es2022', ...extraArgs, file],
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

  it('★ stats 子键维：SUBAGENT_STATS_CAPABILITIES 同样逐引擎、逐子键编译期穷举', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-fake-stats-'));
    try {
      // 1) 引擎维：直接在 stageDecl(dir, '') 上跑 tsc（不注入任何 extra 包装），
      // 报错必须明确命中 SUBAGENT_STATS_CAPABILITIES 所在行号段或 Record<CapabilityEngineId, Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>>
      const out = runTsc(stageDecl(dir, ''));
      expect(out, 'tsc 未报错 —— stats 引擎维穷举失效').toMatch(/error TS\d+/);
      expect(out).toMatch(
        new RegExp(
          `error TS1360:[^\\n]*does not satisfy the expected type 'Record<(?:Capability)?EngineId, Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>>'[\\s\\S]*?Property '${FAKE}' is missing`,
        ),
      );

      const lines = readFileSync(join(dir, 'engineCapabilities.ts'), 'utf8').split('\n');
      const statsStartLine = lines.findIndex((l) => l.includes('export const SUBAGENT_STATS_CAPABILITIES = {')) + 1;
      const statsEndLine =
        lines.findIndex(
          (l, idx) =>
            idx >= statsStartLine - 1 &&
            l.includes('satisfies Record<CapabilityEngineId, Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>>'),
        ) + 1;
      expect(statsStartLine).toBeGreaterThan(0);
      expect(statsEndLine).toBeGreaterThan(statsStartLine);
      const lineHits = [...out.matchAll(/engineCapabilities\.ts\((\d+),\d+\):\s*error TS\d+/g)].map((m) =>
        Number(m[1]),
      );
      expect(
        lineHits.some((ln) => ln >= statsStartLine && ln <= statsEndLine),
        `SUBAGENT_STATS_CAPABILITIES 行号段 [${statsStartLine}, ${statsEndLine}] 未触发 tsc 报错：\n${out.slice(0, 1200)}`,
      ).toBe(true);

      // 2) 空行子键维：把 fakeengine: {} 直接塞进 SUBAGENT_STATS_CAPABILITIES 本体（不手写本地 Record<...> 包装）
      const emptyStatsDir = mkdtempSync(join(tmpdir(), 'cs-stats-empty-row-'));
      try {
        const src = readFileSync(join(ROOT, 'src/shared/engineCapabilities.ts'), 'utf8').replace(
          "import type { EngineId } from './types';",
          `type EngineId = ${realEngineIdUnion()} | '${FAKE}';`,
        );
        const endMarker =
          '} satisfies Record<CapabilityEngineId, Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>>;';
        const withEmptyFake = src.replace(endMarker, `  ${FAKE}: {},\n${endMarker}`);
        expect(withEmptyFake).not.toBe(src);
        const emptyFile = join(emptyStatsDir, 'engineCapabilities.ts');
        writeFileSync(emptyFile, withEmptyFake);
        const emptyOut = runTsc(emptyFile);
        expect(emptyOut, 'tsc 未报错 —— stats 空行子键维穷举失效').toMatch(/error TS\d+/);
        const m =
          /is missing the following properties from type 'Record<SubagentStatsFieldId, SubagentStatsMemberDeclaration>': ([^\n.]+)/.exec(
            emptyOut,
          );
        expect(m, `未匹配到 stats 缺失子键清单：\n${emptyOut.slice(0, 1800)}`).toBeTruthy();
        const list = m![1]!.trim();
        const andMore = /and (\d+) more/.exec(list);
        const named = list
          .replace(/and \d+ more\.?/, '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        const total = named.length + (andMore ? Number(andMore[1]) : 0);
        expect(total).toBe(SUBAGENT_STATS_FIELD_IDS.length);
      } finally {
        rmSync(emptyStatsDir, { recursive: true, force: true });
      }

      // 3) 单引擎缺失维（不注入 fakeengine、不加任何 extra 包装）：删掉 SUBAGENT_STATS_CAPABILITIES.kimi
      //    若源码删掉 satisfies，本条用例必红（契约 203 真变异）。
      const dropEngineDir = mkdtempSync(join(tmpdir(), 'cs-stats-drop-eng-'));
      try {
        const dropEngFile = stageStatsMutation(dropEngineDir, (section) =>
          section.replace(/\n  kimi:\s*\{[\s\S]*?\n  \},\n/, '\n'),
        );
        const dropEngOut = runTsc(dropEngFile);
        expect(dropEngOut, '删掉 SUBAGENT_STATS_CAPABILITIES.kimi 后 tsc 必须报错（删 satisfies 必红）').toMatch(
          /error TS\d+/,
        );
        expect(dropEngOut).toContain("Property 'kimi' is missing");
      } finally {
        rmSync(dropEngineDir, { recursive: true, force: true });
      }

      // 4) 子键缺失维（不注入 fakeengine、不加任何 extra 包装）：删掉 SUBAGENT_STATS_CAPABILITIES.codex.totalDurationMs
      //    若源码删掉 satisfies，本条用例必红（契约 203 真变异）。
      const dropFieldDir = mkdtempSync(join(tmpdir(), 'cs-stats-drop-field-'));
      try {
        const dropFieldFile = stageStatsMutation(dropFieldDir, (section) =>
          section.replace(
            /(  codex:\s*\{[\s\S]*?\n)    totalDurationMs:\s*\{[\s\S]*?\n    \},\n/,
            '$1',
          ),
        );
        const dropFieldOut = runTsc(dropFieldFile);
        expect(
          dropFieldOut,
          '删掉 SUBAGENT_STATS_CAPABILITIES.codex.totalDurationMs 后 tsc 必须报错（删 satisfies 必红）',
        ).toMatch(/error TS\d+/);
        expect(dropFieldOut).toContain("Property 'totalDurationMs' is missing");
      } finally {
        rmSync(dropFieldDir, { recursive: true, force: true });
      }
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
  /** 创建与 ROOT 同盘符的临时目录（Windows 下 os.tmpdir() 常在 C: 而仓库在 D:，relative 会退回绝对盘符）。 */
  function makeSameDriveTmpDir(prefix: string): string {
    const repoRootDrive = parse(ROOT).root.toLowerCase();
    for (const candidate of [tmpdir(), process.env.RUNNER_TEMP]) {
      if (candidate && parse(candidate).root.toLowerCase() === repoRootDrive) {
        return mkdtempSync(join(candidate, prefix));
      }
    }
    const base = join(ROOT, 'node_modules', '.tsout');
    mkdirSync(base, { recursive: true });
    return mkdtempSync(join(base, prefix));
  }

  /** 从临时目录指向真实 `src/shared/types.ts` 的相对模块说明符（跨平台正斜杠）。 */
  function typesSpecifier(dir: string): string {
    const rel = relative(dir, join(ROOT, 'src/shared/types')).replace(/\\/g, '/');
    return rel.startsWith('.') ? rel : `./${rel}`;
  }

  /** 编译 `src/shared/types.ts` 整条依赖链所需的最小选项（target 由 `runTsc` 基线统一给）。 */
  const FLAGS = ['--module', 'esnext', '--moduleResolution', 'bundler'];

  it('★ 负样本：planModeSupported 漏传 agentPreset → TS2554', () => {
    const dir = makeSameDriveTmpDir('cs-planmode-bad-');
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
    const dir = makeSameDriveTmpDir('cs-planmode-good-');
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
