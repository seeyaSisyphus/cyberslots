/**
 * UsageLedger 单测 — 覆盖兜底台账（usage-checkpoint-ledger）依赖的两个语义：
 * append({merge:true}) 的「同 turnId 键取新值」（周期检查点/终账 upsert 的根基）
 * 与 removeTurns 的「正常收尾清理作废检查点」（no-op 不写盘、legacy 行不动）。
 * 直接以临时目录文件路径构造实例，不涉 electron。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { UsageLedger, type UsageLedgerEntry, type UsageRow } from './usageLedger';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeLedger(): { ledger: UsageLedger; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'));
  dirs.push(dir);
  const file = join(dir, 'usage-checkpoint-ledger.json');
  return { ledger: new UsageLedger(file), file };
}

function row(partial: Partial<UsageRow> & { turnId: number }): UsageRow {
  return { ts: 1_000, calls: 1, input: 0, output: 0, cached: 0, model: 'deepseek-chat', questions: 0, ...partial };
}

function readEntries(file: string): UsageLedgerEntry[] {
  return JSON.parse(readFileSync(file, 'utf8')) as UsageLedgerEntry[];
}

describe('UsageLedger', () => {
  it('merge:true 同 turnId 二次 append：替换为新值，其余 turn 行保留，按 ts 排序', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1, ts: 1_000, input: 10 }), row({ turnId: 2, ts: 2_000, input: 20 })], { merge: true });
    // 回合 1 的周期检查点被终账覆盖（累计值变大）。
    await ledger.append('s1', 'dsh', [row({ turnId: 1, ts: 3_000, input: 99, output: 5 })], { merge: true });
    const entry = ledger.entries().find((e) => e.sessionId === 's1')!;
    expect(entry.rows).toHaveLength(2);
    const [first, second] = entry.rows;
    // 按 ts 升序：回合 1 终账时 ts 已推进到 3_000，排到回合 2（ts=2_000）之后。
    expect(first!.turnId).toBe(2);
    expect(first!.input).toBe(20);
    expect(second!.turnId).toBe(1);
    expect(second!.input).toBe(99); // 同键取新值，不是叠加
    expect(second!.output).toBe(5);
    expect(entry.rows.map((r) => r.ts)).toEqual([2_000, 3_000]);
  });

  it('removeTurns 部分命中：只删对应行；全部命中：整个条目删除', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1 }), row({ turnId: 2 })], { merge: true });
    await ledger.append('s2', 'claude', [row({ turnId: 3 })], { merge: true });
    await ledger.removeTurns('s1', [1]);
    let entries = ledger.entries();
    expect(entries.find((e) => e.sessionId === 's1')!.rows.map((r) => r.turnId)).toEqual([2]);
    expect(entries.find((e) => e.sessionId === 's2')).toBeTruthy();
    await ledger.removeTurns('s1', [2]);
    entries = ledger.entries();
    expect(entries.find((e) => e.sessionId === 's1')).toBeUndefined();
    expect(entries.find((e) => e.sessionId === 's2')).toBeTruthy();
  });

  it('removeTurns 未命中（无条目/无该 turnId）：no-op 且不写盘', async () => {
    const { ledger, file } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1 })], { merge: true });
    const before = readFileSync(file, 'utf8');
    await ledger.removeTurns('ghost', [1]); // 条目不存在
    await ledger.removeTurns('s1', [99]); // 行不存在
    await ledger.removeTurns('s1', []); // 空列表短路
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('removeTurns 不碰无 turnId 的 legacy 行', async () => {
    const { ledger, file } = makeLedger();
    writeFileSync(
      file,
      JSON.stringify([{ sessionId: 's1', engine: 'dsh', rows: [{ ts: 500, calls: 1, input: 1, output: 2, cached: 0, model: 'x' }] }]),
      'utf8',
    );
    await ledger.removeTurns('s1', [1, 2, 3]);
    const entry = ledger.entries().find((e) => e.sessionId === 's1')!;
    expect(entry.rows).toHaveLength(1);
    expect(entry.rows[0]!.turnId).toBeUndefined();
  });

  it('文件损坏：entries() 按空表对待，后续 append 自愈', async () => {
    const { ledger, file } = makeLedger();
    writeFileSync(file, '{not json', 'utf8');
    expect(ledger.entries()).toEqual([]);
    await ledger.append('s1', 'dsh', [row({ turnId: 1 })], { merge: true });
    expect(ledger.entries()[0]!.rows[0]!.turnId).toBe(1);
    expect(existsSync(file)).toBe(true);
  });

  it('flush 吞吐：连续 append+removeTurns 后返回即全部可见', async () => {
    const { ledger } = makeLedger();
    await ledger.append('s1', 'dsh', [row({ turnId: 1 }), row({ turnId: 2 })], { merge: true });
    void ledger.append('s1', 'dsh', [row({ turnId: 3 })], { merge: true });
    void ledger.removeTurns('s1', [1, 2]);
    await ledger.flush();
    const ids = ledger.entries().find((e) => e.sessionId === 's1')!.rows.map((r) => r.turnId);
    expect(ids).toEqual([3]);
  });
});
