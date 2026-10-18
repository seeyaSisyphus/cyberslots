/**
 * OmpRpcSubagentUsage 单测：子代理转写文件的增量用量采集。
 *
 * 为什么必须有：`progress.tokens` **不含 cacheRead**（32 报告 §4 实测），计费读只能从
 * 子代理自己的转写文件取 —— 这条链是「子代理用量并入父回合」的唯一数据源，漏了就是
 * 系统性少计（样本里 cacheRead 可占一半）。锚点同时钉住「增量 offset」与「残行不外泄」。
 */
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OmpRpcSubagentUsage } from './subagentUsage';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omp-rpc-subusage-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 一条 assistant 用量行（子代理转写里的真实形态）。 */
function assistantLine(model: string, u: { input: number; output: number; cacheRead: number; cacheWrite: number }): string {
  return JSON.stringify({
    type: 'message',
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', model, usage: u },
  });
}

describe('OmpRpcSubagentUsage', () => {
  it('增量采集：只读新增字节，残行留到下次', () => {
    const tracker = new OmpRpcSubagentUsage();
    tracker.begin(Date.now() - 60_000); // 基线在文件诞生之前 → 文件按「本次新增」从 0 采
    const file = join(dir, 'Sub.jsonl');
    // 本次实例启动后出生的文件 → 从 0 起采（全新内容）。
    writeFileSync(file, assistantLine('m', { input: 10, output: 2, cacheRead: 4, cacheWrite: 1 }) + '\n');
    tracker.observe(file);

    const first = tracker.harvest();
    expect(first.samples.length).toBe(1);
    expect(first.samples[0]!.model).toBe('m');
    expect(first.samples[0]!.calls).toBe(1);

    // 幂等：无新增 = 空批。
    expect(tracker.harvest().samples.length).toBe(0);

    // 追加一整行 + 半行：只有整行进账，半行留到下次。
    appendFileSync(file, assistantLine('m', { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }) + '\n');
    appendFileSync(file, '{"type":"message","message":{"role":"assistant","usage":{"input":7');
    const second = tracker.harvest();
    expect(second.samples.length).toBe(1);

    // 补全残行后整行进账（carry 拼接，绝不丢）。
    appendFileSync(file, '}}}' + '\n');
    const third = tracker.harvest();
    expect(third.samples.length).toBe(1);
    expect(third.samples[0]!.breakdown.inputTokens).toBe(7);
  });

  it('cacheRead 计入（progress.tokens 不给的那一半）', () => {
    const tracker = new OmpRpcSubagentUsage();
    tracker.begin(Date.now() - 60_000);
    const file = join(dir, 'A.jsonl');
    writeFileSync(file, assistantLine('m', { input: 100, output: 20, cacheRead: 7552, cacheWrite: 0 }) + '\n');
    tracker.observe(file);
    const { samples } = tracker.harvest();
    expect(samples.length).toBe(1);
    // 三桶口径：inputTokens 是**计费上行**（= input + cacheRead + cacheWrite），
    // cachedInputTokens 是其中 cacheRead 子集 —— progress.tokens 缺的正是后者。
    const b = samples[0]!.breakdown;
    expect(b.inputTokens).toBe(100 + 7552);
    expect(b.cachedInputTokens).toBe(7552);
    expect(b.outputTokens).toBe(20);
  });

  it('未登记 sessionFile 时不采集，也不抛', () => {
    const tracker = new OmpRpcSubagentUsage();
    tracker.begin();
    tracker.observe(undefined);
    tracker.observe(join(dir, 'does-not-exist.jsonl'));
    const { samples } = tracker.harvest();
    expect(samples.length).toBe(0);
  });

  it('早于实例启动出生的文件从 EOF 起算（进程重启不重吞旧量）', () => {
    const file = join(dir, 'Old.jsonl');
    writeFileSync(file, assistantLine('m', { input: 999, output: 999, cacheRead: 0, cacheWrite: 0 }) + '\n');
    const tracker = new OmpRpcSubagentUsage();
    tracker.begin(Date.now() + 60_000); // 假装实例晚于文件诞生
    tracker.observe(file);
    expect(tracker.harvest().samples.length).toBe(0);
  });
});
