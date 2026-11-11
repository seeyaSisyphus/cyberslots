/**
 * 引擎错误码 → 重试判定：**跨引擎真值表冻结**。
 *
 * 为什么需要：`auto-retry` 是 SessionManager 层的行为，**不是引擎场景**——录制器直连适配器
 * 根本走不到重试链（这也解释了为什么 `auto-retry` 一直留在 planned 里）。它的真值只能靠
 * 「错误码 → 是否重试」这张表来守：适配器新增一个瞬时码、或有人改了文本表把某个码判反，
 * 都必须在评审里被看见，而不是等线上「该重试的没重试 / 不该重试的狂烧 token」。
 *
 * 做法：扫适配器源码里 `code: '...'` 与邻近的 `transient: true/false` / `quotaExhausted`
 * 提示，按适配器**实际给出的 hints** 调 `classifyTurnError` 得到判定，再与冻结的
 * `scripts/engine-retry-codes.json` 对账：
 *   · 新码没登记 → 红（要求显式确认它是瞬时还是终态）；
 *   · 已有码判定翻转 → 红（文本表/优先级被改动）；
 *   · 同一码在不同适配器给出相反 hint → 红（产出点自相矛盾）。
 *
 * 刷新（确实要改语义时）：`CS_RETRY_CODES=refresh npx vitest run src/main/engine/turnRetry.engineCodes.test.ts`。
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { classifyTurnError } from './turnRetry';

const ENGINE_ROOT = join(process.cwd(), 'src', 'main', 'engine');
const TABLE_FILE = join(process.cwd(), 'scripts', 'engine-retry-codes.json');
/** hint 窗口：`code:` 前后这么多行内出现的 transient/quota 视为同一产出行。 */
const HINT_WINDOW = 6;

type Hint = 'transient-true' | 'transient-false' | 'quota' | 'none';

interface CodeRow {
  code: string;
  hints: Hint[];
  retryable: boolean;
  reason: string;
  files: string[];
}

function isTestFile(name: string): boolean {
  return name.includes('.test.') || name.includes('.spec.');
}

/** 收集适配器源码里的 (code, hint) 组合。 */
function scanSources(): Map<string, { hints: Set<Hint>; files: Set<string> }> {
  const out = new Map<string, { hints: Set<Hint>; files: Set<string> }>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || isTestFile(entry.name)) continue;
      const lines = readFileSync(full, 'utf8').split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!;
        const match = /code:\s*'([a-z0-9-]+)'/.exec(line);
        if (!match) continue;
        const code = match[1]!;
        const window = lines.slice(Math.max(0, index - HINT_WINDOW), index + HINT_WINDOW + 1).join('\n');
        const hints = out.get(code) ?? { hints: new Set<Hint>(), files: new Set<string>() };
        if (/transient:\s*true/.test(window)) hints.hints.add('transient-true');
        if (/transient:\s*false/.test(window)) hints.hints.add('transient-false');
        if (/quotaExhausted:\s*true/.test(window)) hints.hints.add('quota');
        if (hints.hints.size === 0) hints.hints.add('none');
        hints.files.add(full.slice(process.cwd().length + 1));
        out.set(code, hints);
      }
    }
  };
  walk(ENGINE_ROOT);
  return out;
}

/** 按 hint 调真实分类器（与 SessionManager 走同一入口）。 */
function decide(code: string, hint: Hint): { retryable: boolean; reason: string } {
  const hints =
    hint === 'transient-true'
      ? { code, transient: true as const }
      : hint === 'transient-false'
        ? { code, transient: false as const }
        : hint === 'quota'
          ? { code, quotaExhausted: true }
          : { code };
  const decision = classifyTurnError('engine', code, hints);
  return { retryable: decision.retryable, reason: decision.reason };
}

function buildRows(): CodeRow[] {
  const scanned = scanSources();
  const rows: CodeRow[] = [];
  for (const [code, info] of [...scanned.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const hints = [...info.hints].sort() as Hint[];
    for (const hint of hints) {
      const decision = decide(code, hint);
      rows.push({ code, hints: [hint], ...decision, files: [...info.files].sort() });
    }
  }
  return rows;
}

function readTable(): CodeRow[] {
  const raw = JSON.parse(readFileSync(TABLE_FILE, 'utf8')) as { rows?: unknown };
  if (!Array.isArray(raw.rows)) throw new Error('engine-retry-codes.json: rows 必须是数组');
  return raw.rows as CodeRow[];
}

describe('引擎错误码 → 重试判定（冻结表）', () => {
  const rows = buildRows();

  it('新出现的 (code, hint) 组合必须登记（红了就确认它是瞬时还是终态）', () => {
    const known = new Set(readTable().map((row) => `${row.code}|${row.hints.join(',')}`));
    const current = rows.map((row) => `${row.code}|${row.hints.join(',')}`);
    const missing = current.filter((key) => !known.has(key));
    expect(
      missing,
      `未登记的错误码组合（确认后跑 CS_RETRY_CODES=refresh 更新表）：\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('判定不得翻转（文本表/优先级被改动会让既有码换边）', () => {
    const table = new Map(readTable().map((row) => [`${row.code}|${row.hints.join(',')}`, row]));
    const flips = rows
      .filter((row) => {
        const known = table.get(`${row.code}|${row.hints.join(',')}`);
        return known !== undefined && (known.retryable !== row.retryable || known.reason !== row.reason);
      })
      .map((row) => {
        const known = table.get(`${row.code}|${row.hints.join(',')}`)!;
        return `${row.code}(${row.hints.join(',')}): ${known.reason} → ${row.reason}`;
      });
    expect(flips, `重试判定翻转（要么改回实现，要么显式刷新表并评审）：\n${flips.join('\n')}`).toEqual([]);
  });

  it('同一错误码不得在不同产出点给出相反 hint（瞬时/终态自相矛盾）', () => {
    const conflicting = rows
      .filter((row) => row.hints.includes('transient-true') || row.hints.includes('transient-false'))
      .reduce<string[]>((acc, row) => {
        const code = row.code;
        const all = rows.filter((item) => item.code === code).flatMap((item) => item.hints);
        if (all.includes('transient-true') && all.includes('transient-false')) acc.push(code);
        return acc;
      }, []);
    expect([...new Set(conflicting)], '同一码既声明 transient:true 又声明 transient:false').toEqual([]);
  });

  it('表与源码同步（登记了但源码已删的码要清掉）', () => {
    const current = new Set(rows.map((row) => `${row.code}|${row.hints.join(',')}`));
    const stale = readTable()
      .map((row) => `${row.code}|${row.hints.join(',')}`)
      .filter((key) => !current.has(key));
    expect(stale, `表里残留已不存在的码（确认后刷新表）：\n${stale.join('\n')}`).toEqual([]);
  });
});

/** 显式刷新入口：只在确认语义变更时跑（默认不清表，避免测试悄悄改真值）。 */
if (process.env.CS_RETRY_CODES === 'refresh') {
  const rows = buildRows();
  writeFileSync(
    TABLE_FILE,
    `${JSON.stringify(
      {
        note: '引擎错误码 → 重试判定冻结表（由 turnRetry.engineCodes.test.ts 生成）。改语义需显式 refresh 并评审 diff。',
        generatedAt: new Date().toISOString(),
        rows,
      },
      null,
      2,
    )}\n`,
  );
}
