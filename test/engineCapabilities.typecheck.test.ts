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
import { join } from 'node:path';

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
    `type EngineId = 'kimi' | 'codex' | 'opencode' | 'omp' | 'omp-rpc' | 'antigravity' | 'claude' | 'dsh' | '${FAKE}';`,
  );
  const file = join(dir, 'engineCapabilities.ts');
  writeFileSync(file, extra ? `${patched}\n${extra}\n` : patched);
  return file;
}

function runTsc(file: string): string {
  try {
    execFileSync('node', ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', file], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: 'pipe',
    });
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
