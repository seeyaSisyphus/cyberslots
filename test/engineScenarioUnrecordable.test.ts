/**
 * 「录不了」的格子必须被**机器登记**，而不是只在汇报里口头说。
 *
 * 背景：`omp/plan`（引擎无 plan 轴）、`omp/compact`（历史不足即 noop）、
 * `antigravity/compact`（适配器无通道）、`antigravity/background`（无后台事件）
 * 这几格永远不该有夹具。以前它们只是 prose 结论，覆盖表里表现为「压根不出现」，
 * 与「还没录」混在一起。现在 `scripts/engine-scenario-gaps.json` 的 `unrecordable`
 * 显式登记，覆盖表把它们标成 `n/a`。
 *
 * 四条纪律：
 *   1. 登记的格子**不许**有 recorded 夹具（有证据就必须晋级，不能继续挂 n/a）；
 *   2. 理由 ≥ 30 字符（禁止「不支持」三个字）；
 *   3. 不许与基线/extras 的**要求**重叠（要求一个录不了的场景 = 自相矛盾）；
 *   4. 引擎与场景必须真实存在（引擎在 ENGINE_TIER 里，场景在基线/extra/磁盘里）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ENGINE_TIER } from '../src/shared/engineTiers';

const ROOT = join(process.cwd(), 'test', 'snapshots');
const GAPS_FILE = join(process.cwd(), 'scripts', 'engine-scenario-gaps.json');
const EXTRAS_FILE = join(process.cwd(), 'scripts', 'engine-scenario-extras.json');
const MATRIX_TEST = join(process.cwd(), 'test', 'engineScenarioMatrix.test.ts');
const MIN_REASON = 30;

interface Unrecordable {
  engine: string;
  scenario: string;
  reason: string;
}

interface GlobalNotRecordable {
  scenario: string;
  reason: string;
}

/** 全局「不可录制」场景（引擎无关）：auto-retry 这类根本走不到录制链的行为。 */
function readGlobalNotRecordable(): GlobalNotRecordable[] {
  const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { notRecordable?: unknown };
  if (raw.notRecordable === undefined) return [];
  if (!Array.isArray(raw.notRecordable)) throw new Error('gaps.notRecordable 必须是数组');
  return raw.notRecordable.map((item, index) => {
    const entry = item as Record<string, unknown>;
    if (typeof entry.scenario !== 'string' || typeof entry.reason !== 'string') {
      throw new Error(`gaps.notRecordable[${index}] 字段不全`);
    }
    return { scenario: entry.scenario, reason: entry.reason };
  });
}

function readUnrecordable(): Unrecordable[] {
  const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { unrecordable?: unknown };
  if (raw.unrecordable === undefined) return [];
  if (!Array.isArray(raw.unrecordable)) throw new Error('gaps.unrecordable 必须是数组');
  return raw.unrecordable.map((item, index) => {
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.engine !== 'string' ||
      typeof entry.scenario !== 'string' ||
      typeof entry.reason !== 'string'
    ) {
      throw new Error(`gaps.unrecordable[${index}] 字段不全`);
    }
    return { engine: entry.engine, scenario: entry.scenario, reason: entry.reason };
  });
}

function baselineScenarios(): string[] {
  const source = readFileSync(MATRIX_TEST, 'utf8');
  const block = /const SCENARIOS = \[([\s\S]*?)\] as const;/.exec(source);
  if (!block) throw new Error('无法解析矩阵 SCENARIOS');
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]!);
}

function extras(): Record<string, string[]> {
  const raw = JSON.parse(readFileSync(EXTRAS_FILE, 'utf8')) as { extras?: Record<string, string[]> };
  return raw.extras ?? {};
}

function hasRecordedFixture(engine: string, scenario: string): boolean {
  const snapshot = join(ROOT, engine, scenario, 'snapshot.json');
  if (!existsSync(snapshot)) return false;
  try {
    return (JSON.parse(readFileSync(snapshot, 'utf8')) as { source?: string }).source === 'recorded';
  } catch {
    return false;
  }
}

describe('不可录制格子的登记纪律', () => {
  const declared = readUnrecordable();
  const baseline = baselineScenarios();
  const extraMap = extras();
  const engines = new Set(Object.keys(ENGINE_TIER));
  const knownScenarios = new Set([...baseline, ...Object.values(extraMap).flat()]);

  it('引擎与场景必须真实存在（错别字会被抓住）', () => {
    for (const item of declared) {
      expect(engines.has(item.engine), `未知引擎：${item.engine}`).toBe(true);
      expect(knownScenarios.has(item.scenario), `未知场景：${item.scenario}`).toBe(true);
    }
  });

  it('理由不许是占位（≥ 30 字符）', () => {
    for (const item of declared) {
      expect(item.reason.length, `${item.engine}/${item.scenario} 理由太短`).toBeGreaterThanOrEqual(
        MIN_REASON,
      );
    }
  });

  it('登记为 n/a 的格子不许已有 recorded 夹具（有证据就必须晋级）', () => {
    for (const item of declared) {
      expect(
        hasRecordedFixture(item.engine, item.scenario),
        `${item.engine}/${item.scenario} 已有 recorded 夹具，却仍登记为不可录制`,
      ).toBe(false);
    }
  });

  it('不许把「要求覆盖」的格子标成不可录制（要求一个录不了的场景=自相矛盾）', () => {
    for (const item of declared) {
      // 基线场景只对 **T1** 引擎构成要求（G2 矩阵的引擎集合），T2 引擎的要求只来自 extras。
      const isTier1 = ENGINE_TIER[item.engine as keyof typeof ENGINE_TIER] === 1;
      const required =
        (isTier1 && baseline.includes(item.scenario)) ||
        (extraMap[item.engine] ?? []).includes(item.scenario);
      expect(required, `${item.engine}/${item.scenario} 在要求集合里却被登记为不可录制`).toBe(false);
    }
  });

  it('不许重复登记同一格', () => {
    const keys = declared.map((item) => `${item.engine}/${item.scenario}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('环境阻塞：理由够长、确实没夹具、且必须真的出现在覆盖表的 blocked 行', () => {
    const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { environmentBlocked?: unknown };
    const declaredBlocked = Array.isArray(raw.environmentBlocked) ? raw.environmentBlocked : [];
    const table = JSON.parse(
      readFileSync(join(process.cwd(), 'scripts', 'engine-scenario-coverage.json'), 'utf8'),
    ) as { rows?: Array<{ engine: string; scenario: string; status: string }> };
    const blockedRows = new Set(
      (table.rows ?? []).filter((row) => row.status === 'blocked').map((row) => `${row.engine}/${row.scenario}`),
    );
    for (const item of declaredBlocked) {
      const entry = item as Record<string, unknown>;
      const engine = entry.engine;
      const scenario = entry.scenario;
      const reason = entry.reason;
      if (typeof engine !== 'string' || typeof scenario !== 'string' || typeof reason !== 'string') {
        throw new Error('environmentBlocked 条目字段不全');
      }
      expect(engines.has(engine), `未知引擎：${engine}`).toBe(true);
      expect(knownScenarios.has(scenario), `未知场景：${scenario}`).toBe(true);
      expect(reason.length, `${engine}/${scenario} 环境阻塞理由太短`).toBeGreaterThanOrEqual(MIN_REASON);
      // 环境阻塞 ≠ 已经有夹具：有 recorded 夹具就不该再挂 blocked（那是「已解决」）。
      expect(hasRecordedFixture(engine, scenario), `${engine}/${scenario} 已有 recorded 夹具`).toBe(false);
      // 必须真的出现在覆盖表里（否则声明形同虚设）。
      expect(blockedRows.has(`${engine}/${scenario}`), `${engine}/${scenario} 未出现在 blocked 行`).toBe(
        true,
      );
    }
    // 反向：覆盖表里每个 blocked 行都必须有登记（不许有「无解释的阻塞」）。
    for (const key of blockedRows) {
      const found = declaredBlocked.some(
        (item) => `${(item as { engine: string }).engine}/${(item as { scenario: string }).scenario}` === key,
      );
      expect(found, `blocked 行 ${key} 没有登记`).toBe(true);
    }
  });

  it('全局 notRecordable：理由够长、不许有夹具、不许被任何引擎要求', () => {
    const global = readGlobalNotRecordable();
    const requiredByAnyEngine = new Set([...baseline, ...Object.values(extraMap).flat()]);
    for (const item of global) {
      expect(item.reason.length, `${item.scenario} 全局不可录理由太短`).toBeGreaterThanOrEqual(MIN_REASON);
      expect(requiredByAnyEngine.has(item.scenario), `${item.scenario} 被要求覆盖却登记为不可录`).toBe(false);
      const withFixture = [...engines].filter((engine) => hasRecordedFixture(engine, item.scenario));
      expect(withFixture, `${item.scenario} 在 ${withFixture.join('/')} 已有 recorded 夹具`).toEqual([]);
    }
    const keys = global.map((item) => item.scenario);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
