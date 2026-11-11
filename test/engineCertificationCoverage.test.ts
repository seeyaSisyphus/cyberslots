/**
 * 认证**覆盖**守恒：每个引擎要么有 recorded 证据，要么在缺口清单里写明理由。
 *
 * 背景：认证台账/快照测试只校验「台账 ↔ 磁盘」的双向一致，对**从未录制过**的引擎
 * 完全沉默 —— 新增一个引擎、或某引擎一直只有 legacy-unverified 夹具时，CI 全绿但
 * 覆盖为零。本用例把这条静默遗漏变成硬断言：
 *   1. `ENGINE_TIER` 里的每个引擎，必须出现在台账 entries ∪ `engine-coverage-gaps.json`；
 *   2. 缺口清单与「台账未覆盖」集合**完全相等**（多了/少了都红 —— 补录后忘删缺口同样红）；
 *   3. 缺口理由 ≥ 30 字符（禁止 `TODO` 式占位）；
 *   4. 缺口引擎不得有 `source: 'recorded'` 夹具（有就必须晋级进台账，不能挂着缺口）；
 *   5. 台账覆盖的引擎必须在 `test/snapshots/<engine>` 下真有 recorded 夹具。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ENGINE_TIER } from '../src/shared/engineTiers';

const ROOT = join(process.cwd(), 'test', 'snapshots');
const GAPS_FILE = join(process.cwd(), 'scripts', 'engine-coverage-gaps.json');
const LEDGER_FILE = join(process.cwd(), 'scripts', 'engine-certification-ledger.json');
const MIN_REASON = 30;

interface GapEntry {
  engine: string;
  reason: string;
}

function readGaps(): GapEntry[] {
  const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { gaps?: unknown };
  if (!Array.isArray(raw.gaps)) throw new Error('engine-coverage-gaps.json: gaps 必须是数组');
  return raw.gaps.map((item, index) => {
    const entry = item as { engine?: unknown; reason?: unknown };
    if (typeof entry.engine !== 'string' || typeof entry.reason !== 'string') {
      throw new Error(`engine-coverage-gaps.json: gaps[${index}] 需要 engine/reason 字符串`);
    }
    return { engine: entry.engine, reason: entry.reason };
  });
}

function ledgerEngines(): string[] {
  const raw = JSON.parse(readFileSync(LEDGER_FILE, 'utf8')) as { entries?: unknown };
  if (!Array.isArray(raw.entries)) throw new Error('认证台账 entries 必须是数组');
  return [
    ...new Set(
      raw.entries.map((item) => {
        const engine = (item as { engine?: unknown }).engine;
        if (typeof engine !== 'string') throw new Error('认证台账条目缺少 engine');
        return engine;
      }),
    ),
  ];
}

/** 某引擎在所有场景目录下是否有 `source: 'recorded'` 的夹具。 */
function hasRecordedFixtures(engine: string): boolean {
  const dir = join(ROOT, engine);
  if (!existsSync(dir)) return false;
  for (const scenario of readdirSync(dir, { withFileTypes: true })) {
    if (!scenario.isDirectory()) continue;
    const snapshot = join(dir, scenario.name, 'snapshot.json');
    if (!existsSync(snapshot)) continue;
    try {
      const meta = JSON.parse(readFileSync(snapshot, 'utf8')) as { source?: unknown };
      if (meta.source === 'recorded') return true;
    } catch {
      /* 坏夹具由认证快照测试报错；这里只管覆盖判定 */
    }
  }
  return false;
}

describe('认证覆盖守恒', () => {
  const allEngines = Object.keys(ENGINE_TIER).sort();
  const covered = ledgerEngines().sort();
  const gaps = readGaps();
  const gapEngines = gaps.map((gap) => gap.engine).sort();

  it('台账覆盖 + 缺口清单恰好等于全部引擎（新增引擎不录制就会红）', () => {
    const accounted = [...new Set([...covered, ...gapEngines])].sort();
    expect(accounted).toEqual(allEngines);
  });

  it('缺口清单与实际未覆盖集合完全相等（补录后忘删缺口也会红）', () => {
    const uncovered = allEngines.filter((engine) => !covered.includes(engine));
    expect(gapEngines).toEqual(uncovered);
  });

  it('缺口理由非占位（≥ 30 字符）且不重复登记', () => {
    for (const gap of gaps) {
      expect(gap.reason.length, `${gap.engine} 的缺口理由太短，无法追溯`).toBeGreaterThanOrEqual(
        MIN_REASON,
      );
    }
    expect(new Set(gapEngines).size).toBe(gapEngines.length);
  });

  it('缺口引擎不得已有 recorded 夹具（有证据就必须晋级进台账）', () => {
    for (const engine of gapEngines) {
      expect(hasRecordedFixtures(engine), `${engine} 已有 recorded 夹具，却仍挂在缺口清单里`).toBe(
        false,
      );
    }
  });

  it('台账覆盖的引擎必须真有 recorded 夹具（台账不许悬空）', () => {
    for (const engine of covered) {
      expect(hasRecordedFixtures(engine), `${engine} 在台账里但没有 recorded 夹具`).toBe(true);
    }
  });
});
