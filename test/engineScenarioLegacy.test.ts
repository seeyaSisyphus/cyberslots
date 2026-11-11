/**
 * `legacy-unverified` 夹具必须被**逐格解释**，不能只是「覆盖率表里那 5 个灰格」。
 *
 * 背景：`legacy` 状态的夹具（codex 旧 onNotification 三件套、opencode/todowrite、
 * pi/basic-turn）不是「懒得重录」，而是**当前录制器产不出那种帧**（旧协议通道 / 引擎
 * 没有传输接缝）。以前它们只在覆盖表里安静地存在，没人知道为什么还留着。
 *
 * 三条纪律：
 *   1. 覆盖表里每个 `legacy` 行都必须有 `legacyAccepted` 登记（理由 ≥ 30 字）；
 *   2. 登记的格子必须**确实还是 legacy**（已是 recorded 就该删登记；已删夹具也该删登记）；
 *   3. 登记不许重复。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = join(process.cwd(), 'test', 'snapshots');
const GAPS_FILE = join(process.cwd(), 'scripts', 'engine-scenario-gaps.json');
const TABLE_FILE = join(process.cwd(), 'scripts', 'engine-scenario-coverage.json');
const MIN_REASON = 30;

interface LegacyEntry {
  engine: string;
  scenario: string;
  reason: string;
}

interface CoverageRow {
  engine: string;
  scenario: string;
  status: string;
}

function readAccepted(): LegacyEntry[] {
  const raw = JSON.parse(readFileSync(GAPS_FILE, 'utf8')) as { legacyAccepted?: unknown };
  if (raw.legacyAccepted === undefined) return [];
  if (!Array.isArray(raw.legacyAccepted)) throw new Error('gaps.legacyAccepted 必须是数组');
  return raw.legacyAccepted.map((item, index) => {
    const entry = item as Record<string, unknown>;
    if (typeof entry.engine !== 'string' || typeof entry.scenario !== 'string' || typeof entry.reason !== 'string') {
      throw new Error(`gaps.legacyAccepted[${index}] 字段不全`);
    }
    return { engine: entry.engine, scenario: entry.scenario, reason: entry.reason };
  });
}

function readLegacyRows(): CoverageRow[] {
  const table = JSON.parse(readFileSync(TABLE_FILE, 'utf8')) as { rows?: CoverageRow[] };
  return (table.rows ?? []).filter((row) => row.status === 'legacy');
}

/** 该格是否仍是 legacy-unverified（与覆盖表的判定同源）。 */
function isLegacyFixture(engine: string, scenario: string): boolean {
  const snapshot = join(ROOT, engine, scenario, 'snapshot.json');
  if (!existsSync(snapshot)) return false;
  try {
    const source = (JSON.parse(readFileSync(snapshot, 'utf8')) as { source?: string }).source;
    return source !== undefined && source !== 'recorded';
  } catch {
    return false;
  }
}

describe('legacy 夹具的登记纪律', () => {
  const accepted = readAccepted();
  const legacyRows = readLegacyRows();
  const acceptedKeys = new Set(accepted.map((item) => `${item.engine}/${item.scenario}`));
  const legacyKeys = new Set(legacyRows.map((row) => `${row.engine}/${row.scenario}`));

  it('覆盖表里每个 legacy 行都必须登记（不许有「无解释的灰格」）', () => {
    const unexplained = [...legacyKeys].filter((key) => !acceptedKeys.has(key));
    expect(unexplained, `未登记的 legacy 夹具：${unexplained.join(', ')}`).toEqual([]);
  });

  it('登记必须仍然对应 legacy 夹具（重录取代后要删登记）', () => {
    for (const item of accepted) {
      expect(
        isLegacyFixture(item.engine, item.scenario),
        `${item.engine}/${item.scenario} 已不是 legacy 夹具，登记该删`,
      ).toBe(true);
      expect(legacyKeys.has(`${item.engine}/${item.scenario}`)).toBe(true);
    }
  });

  it('理由不许占位（≥ 30 字符）且不许重复登记', () => {
    for (const item of accepted) {
      expect(item.reason.length, `${item.engine}/${item.scenario} 理由太短`).toBeGreaterThanOrEqual(MIN_REASON);
    }
    expect(acceptedKeys.size).toBe(accepted.length);
  });
});
