/**
 * G2 场景**覆盖守恒**：磁盘上每个 recorded 场景，要么在认证基线里，要么在缺口清单里。
 *
 * 背景：矩阵/台账只校验「基线 ↔ 台账 ↔ 磁盘」的一致性，对**基线之外**的 recorded 夹具
 * 完全沉默 —— `plan`（4 引擎）与 3 个 dsh 专有场景就这样漂在中间：它们不该冒充基线，
 * 但也不能「没人知道它们存在、没人引用、慢慢腐烂」。本用例把这条灰区变成硬断言：
 *   1. 磁盘 recorded 场景 − 基线 SCENARIOS = 缺口清单登记集合（多了/少了都红）；
 *   2. 缺口项不得与基线重名（补进基线后忘删缺口同样红）；
 *   3. 缺口项必须仍在磁盘上（stale 缺口红）；
 *   4. kind ∈ {deferred-baseline, extra-evidence} 必须给 `evidence[]`，每条路径存在
 *      且**真的提到该场景名**（防「随便填个测试文件骗过门禁」）；
 *   5. kind = orphan 必须给 ≥60 字符理由且不给 evidence（死夹具要说明处置意向）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(process.cwd(), 'test', 'snapshots');
const GAPS_FILE = join(process.cwd(), 'scripts', 'engine-scenario-gaps.json');
const MATRIX_TEST = join(process.cwd(), 'test', 'engineScenarioMatrix.test.ts');
const MIN_REASON = 30;
const MIN_ORPHAN_REASON = 60;

type GapKind = 'deferred-baseline' | 'extra-evidence' | 'orphan';

interface ScenarioGap {
  scenario: string;
  kind: GapKind;
  reason: string;
  evidence: string[];
  /** deferred-baseline 必填：这条场景被哪些引擎的 extras 强制要求（与 extras 文件对账）。 */
  requiredBy: string[];
}

const EXTRAS_FILE = join(process.cwd(), 'scripts', 'engine-scenario-extras.json');

/** 已登记但**尚未录制**的场景（方案里有、磁盘上没有）：必须真的不在磁盘上。 */
interface PlannedScenario {
  scenario: string;
  reason: string;
}

function readPlanned(): PlannedScenario[] {
  const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { planned?: unknown };
  if (raw.planned === undefined) return [];
  if (!Array.isArray(raw.planned)) throw new Error('engine-scenario-gaps.json: planned 必须是数组');
  return raw.planned.map((item, index) => {
    const entry = item as { scenario?: unknown; reason?: unknown };
    if (typeof entry.scenario !== 'string' || typeof entry.reason !== 'string') {
      throw new Error(`engine-scenario-gaps.json: planned[${index}] 字段不全`);
    }
    return { scenario: entry.scenario, reason: entry.reason };
  });
}

/** extras 文件里「哪些引擎要求了这条场景」。 */
function extrasEnginesFor(scenario: string): string[] {
  const raw = JSON.parse(readFileSync(EXTRAS_FILE, 'utf8')) as { extras?: Record<string, unknown> };
  const extras = raw.extras ?? {};
  const engines: string[] = [];
  for (const [engine, list] of Object.entries(extras)) {
    if (Array.isArray(list) && list.includes(scenario)) engines.push(engine);
  }
  return engines.sort();
}

/** 矩阵基线场景：从矩阵测试源码里解析 `const SCENARIOS = [ ... ]`（单一真源，不复制清单）。 */
function baselineScenarios(): string[] {
  const source = readFileSync(MATRIX_TEST, 'utf8');
  const block = /const SCENARIOS = \[([\s\S]*?)\] as const;/.exec(source);
  if (!block) throw new Error('无法从 engineScenarioMatrix.test.ts 解析 SCENARIOS');
  return [...block[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
}

/** 磁盘上真的有 recorded 夹具的场景（任引擎）。 */
function recordedScenariosOnDisk(): string[] {
  const out = new Set<string>();
  for (const engine of readdirSync(ROOT, { withFileTypes: true })) {
    if (!engine.isDirectory()) continue;
    for (const scenario of readdirSync(join(ROOT, engine.name), { withFileTypes: true })) {
      if (!scenario.isDirectory()) continue;
      const snapshot = join(ROOT, engine.name, scenario.name, 'snapshot.json');
      if (!existsSync(snapshot)) continue;
      try {
        const meta = JSON.parse(readFileSync(snapshot, 'utf8')) as { source?: unknown };
        if (meta.source === 'recorded') out.add(scenario.name);
      } catch {
        /* 坏夹具由认证快照测试报错 */
      }
    }
  }
  return [...out].sort();
}

function readGaps(): ScenarioGap[] {
  const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { scenarios?: unknown };
  if (!Array.isArray(raw.scenarios)) throw new Error('engine-scenario-gaps.json: scenarios 必须是数组');
  return raw.scenarios.map((item, index) => {
    const entry = item as Record<string, unknown>;
    const scenario = entry.scenario;
    const kind = entry.kind;
    const reason = entry.reason;
    if (typeof scenario !== 'string' || typeof kind !== 'string' || typeof reason !== 'string') {
      throw new Error(`engine-scenario-gaps.json: scenarios[${index}] 字段不全`);
    }
    if (kind !== 'deferred-baseline' && kind !== 'extra-evidence' && kind !== 'orphan') {
      throw new Error(`engine-scenario-gaps.json: scenarios[${index}] kind 非法：${kind}`);
    }
    const evidence = Array.isArray(entry.evidence)
      ? entry.evidence.map((path) => {
          if (typeof path !== 'string') throw new Error(`scenarios[${index}].evidence 必须是字符串数组`);
          return path;
        })
      : [];
    const requiredBy = Array.isArray(entry.requiredBy)
      ? entry.requiredBy.map((engine) => {
          if (typeof engine !== 'string') throw new Error(`scenarios[${index}].requiredBy 必须是字符串数组`);
          return engine;
        })
      : [];
    return { scenario, kind, reason, evidence, requiredBy };
  });
}

describe('场景覆盖守恒', () => {
  const baseline = baselineScenarios().sort();
  const onDisk = recordedScenariosOnDisk();
  const gaps = readGaps();
  const gapNames = gaps.map((gap) => gap.scenario).sort();
  const outside = onDisk.filter((scenario) => !baseline.includes(scenario));

  it('基线场景都在磁盘上（矩阵不许指向空气）', () => {
    for (const scenario of baseline) expect(onDisk).toContain(scenario);
  });

  it('基线之外的 recorded 场景恰好等于缺口登记集合', () => {
    expect(gapNames).toEqual(outside);
  });

  it('缺口项不得与基线重名（补进基线后忘删缺口会红）', () => {
    for (const gap of gaps) expect(baseline).not.toContain(gap.scenario);
  });

  it('缺口项必须仍在磁盘上 recorded（stale 缺口红）', () => {
    for (const gap of gaps) expect(onDisk).toContain(gap.scenario);
  });

  it('deferred-baseline / extra-evidence 必须给真实证据（路径存在且提到场景名）', () => {
    for (const gap of gaps) {
      if (gap.kind === 'orphan') continue;
      expect(gap.reason.length, `${gap.scenario} 缺口理由太短`).toBeGreaterThanOrEqual(MIN_REASON);
      expect(gap.evidence.length, `${gap.scenario} 缺少 evidence`).toBeGreaterThan(0);
      for (const path of gap.evidence) {
        expect(existsSync(join(process.cwd(), path)), `${gap.scenario} 的 evidence 不存在：${path}`).toBe(
          true,
        );
        const content = readFileSync(join(process.cwd(), path), 'utf8');
        // 两种「被引用」形态都认：
        //   ① 名字被字面提及（列进 SCENARIOS / 用例名）；
        //   ② 该文件用 `listScenarios(` **动态发现**——但必须是「真的会看到这个场景」
        //      的引擎回放文件（同引擎目录下确实有该场景），否则等于随便填个动态文件。
        if (content.includes(gap.scenario)) continue;
        const dynamicEngine = /snapshot\/([a-z-]+)\.replay\.test\.ts$/.exec(path)?.[1];
        const dynamicOk =
          content.includes('listScenarios(') &&
          dynamicEngine !== undefined &&
          existsSync(join(ROOT, dynamicEngine, gap.scenario, 'wire.jsonl'));
        expect(dynamicOk, `${path} 既没提到 ${gap.scenario}，也不是会覆盖它的动态回放文件`).toBe(true);
      }
    }
  });

  it('planned 场景必须真的还没录制（录了就得登记进缺口或基线，不能两头挂着）', () => {
    const planned = readPlanned();
    const names = planned.map((item) => item.scenario);
    expect(new Set(names).size, 'planned 里不许重复登记').toBe(names.length);
    for (const item of planned) {
      expect(item.reason.length, `${item.scenario} 的计划理由太短`).toBeGreaterThanOrEqual(MIN_REASON);
      expect(onDisk, `${item.scenario} 已登记为 planned，但磁盘上已有 recorded 夹具`).not.toContain(
        item.scenario,
      );
      expect(gapNames, `${item.scenario} 同时出现在 planned 与缺口清单`).not.toContain(item.scenario);
    }
  });

  it('deferred-baseline 的 requiredBy 必须与 extras 文件一致（删 extras 会红，不会静默掉出体检面）', () => {
    for (const gap of gaps) {
      if (gap.kind !== 'deferred-baseline') continue;
      expect(gap.requiredBy.length, `${gap.scenario} 是 deferred-baseline 却没写 requiredBy`).toBeGreaterThan(0);
      expect(
        [...gap.requiredBy].sort(),
        `${gap.scenario} 的 requiredBy 与 engine-scenario-extras.json 不一致`,
      ).toEqual(extrasEnginesFor(gap.scenario));
    }
  });

  it('orphan 必须说明处置意向（理由 ≥ 60 字符）且不硬凑 evidence', () => {
    for (const gap of gaps) {
      if (gap.kind !== 'orphan') continue;
      expect(gap.reason.length, `${gap.scenario} 的 orphan 理由太短，无法追溯处置意向`).toBeGreaterThanOrEqual(
        MIN_ORPHAN_REASON,
      );
      expect(gap.evidence, `${gap.scenario} 是 orphan 却给了 evidence`).toEqual([]);
    }
  });
});
