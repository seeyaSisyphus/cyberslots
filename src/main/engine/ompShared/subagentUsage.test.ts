/**
 * subagentUsage 单测：omp 家族共享解析件（逐行用量口径 + 生成活跃时长钟）。
 *
 * 回归锚点：
 *  ① 逐行解析口径 —— 归一后的 `inputTokens` = input + cacheRead + cacheWrite、
 *     `cachedInputTokens` = cacheRead（与 `turnUsage.bucketsToBreakdown` 同源），
 *     实测数据逐位对账（`12731 + 246 + 1536 = 14513` = 该行自报 totalTokens）；
 *  ② 生成活跃时长（契约 412）：相邻用量行区间 ≤ 阈值计入、超阈值 gap 剔除、
 *     时钟回退跳过且锚点不前进；非用量行只作 span 回退池。
 *
 * 采集策略（增量游标 / 防双计）的测试在 omp-rpc 侧（`ompRpc/subagentUsage.test.ts`）。
 * 全部用临时目录 + 真实 JSONL 行（形状取自本机真实 store，不 mock 文件系统）。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  SUBAGENT_GEN_GAP_THRESHOLD_MS,
  SubagentGenClock,
  usageSampleFromLine,
} from './subagentUsage';

const dirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'omp-subusage-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** 一行 assistant 用量（形状取自真实 store：本机 `~/.omp/agent/sessions/**`）。 */
function assistantLine(opts: {
  model?: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** 覆盖行时间戳（ISO 串；默认固定值）。时长用例靠它排区间。 */
  ts?: string;
}): string {
  const cacheRead = opts.cacheRead ?? 0;
  const cacheWrite = opts.cacheWrite ?? 0;
  return `${JSON.stringify({
    type: 'message',
    id: 'x',
    parentId: 'y',
    timestamp: opts.ts ?? '2026-09-23T03:04:30.124Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      provider: 'workbuddy',
      model: opts.model ?? 'deepseek-v4.1-flash',
      usage: {
        input: opts.input,
        output: opts.output,
        cacheRead,
        cacheWrite,
        totalTokens: opts.input + opts.output + cacheRead + cacheWrite,
      },
    },
  })}\n`;
}

/** 一条**非用量**但带时间戳的转写行（span 回退池成员；用量行计数不含它）。 */
function userLine(ts: string): string {
  return `${JSON.stringify({
    type: 'message',
    id: 'u',
    parentId: 'x',
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
  })}\n`;
}

describe('usageSampleFromLine（逐行解析口径）', () => {
  it('omp 原生三桶 → 归一三元组（input 含缓存、cached 是命中子集）', () => {
    // 真实数据：本机子代理首行 `{"input":12731,"output":246,"cacheRead":1536,…totalTokens:14513}`
    const sample = usageSampleFromLine(assistantLine({ input: 12731, output: 246, cacheRead: 1536 }).trim());
    expect(sample?.breakdown).toEqual({ inputTokens: 12731 + 1536, cachedInputTokens: 1536, outputTokens: 246 });
    expect(sample?.model).toBe('deepseek-v4.1-flash');
    expect(sample?.calls).toBe(1);
  });

  it('非用量行与坏行一律丢弃，绝不让整份采集失败', () => {
    expect(usageSampleFromLine('')).toBeUndefined();
    expect(usageSampleFromLine('{"type":"title","title":""}')).toBeUndefined();
    expect(usageSampleFromLine('{"type":"message","message":{"role":"user","content":[]}}')).toBeUndefined();
    expect(usageSampleFromLine('{"broken json')).toBeUndefined();
  });

  it('全零用量行只计请求、不建三元组（实测 = stopReason:"error" 的失败调用）', () => {
    // 真实数据：本机子代理文件里 13 行 `{input:0,output:0,cacheRead:0,cacheWrite:0}`
    // 且 `stopReason:'error'` —— 请求发出但没产生 token。引擎自己的 requests 计数
    // 含它们，故我们只补 calls（零三元组不进分账段，Σ段 ≡ 总量 不破）。
    const sample = usageSampleFromLine(assistantLine({ input: 0, output: 0 }).trim());
    expect(sample?.calls).toBe(1);
    expect(sample?.breakdown).toEqual({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
  });

  it('model_usage 行（会话内非对话调用）同样采集', () => {
    const line = JSON.stringify({
      type: 'model_usage',
      id: 'm',
      timestamp: '2026-09-23T03:04:30.124Z',
      purpose: 'compaction',
      api: 'openai-completions',
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
      stopReason: 'end_turn',
    });
    expect(usageSampleFromLine(line)?.breakdown).toEqual({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 });
  });
});

describe('SubagentGenClock（生成活跃时长：主口径 + span 回退）', () => {
  const T0 = Date.parse('2026-09-23T03:00:00.000Z');
  const iso = (ms: number): string => new Date(T0 + ms).toISOString();

  it('时间戳解析：用量行带 ts；无 timestamp 的用量行样本在、ts 缺省', () => {
    expect(usageSampleFromLine(assistantLine({ input: 1, output: 1 }).trim())?.ts).toBe(
      Date.parse('2026-09-23T03:04:30.124Z'),
    );
    const noTs = JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 1, output: 1 } } });
    const s = usageSampleFromLine(noTs);
    expect(s?.calls).toBe(1);
    expect(s?.ts).toBeUndefined();
  });

  it('主口径：相邻用量行区间累加，超阈值 gap 剔除（阈值两侧一进一出）', () => {
    const clock = new SubagentGenClock();
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(0) }));
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(5_000) })); // +5s 计
    // gap = 阈值 + 1ms：判为等待/工具窗口，剔除
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(5_000 + SUBAGENT_GEN_GAP_THRESHOLD_MS + 1) }));
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(5_000 + SUBAGENT_GEN_GAP_THRESHOLD_MS + 1 + 10_000) })); // +10s 计
    expect(clock.totalMs()).toBe(15_000);
  });

  it('阈值边界逐毫秒：gap == 阈值计入、gap == 阈值 + 1 剔除', () => {
    const inside = new SubagentGenClock();
    inside.observeLine(assistantLine({ input: 1, output: 1, ts: iso(0) }));
    inside.observeLine(assistantLine({ input: 1, output: 1, ts: iso(SUBAGENT_GEN_GAP_THRESHOLD_MS) }));
    expect(inside.totalMs()).toBe(SUBAGENT_GEN_GAP_THRESHOLD_MS);
    const outside = new SubagentGenClock();
    outside.observeLine(assistantLine({ input: 1, output: 1, ts: iso(0) }));
    outside.observeLine(assistantLine({ input: 1, output: 1, ts: iso(SUBAGENT_GEN_GAP_THRESHOLD_MS + 1) }));
    expect(outside.totalMs()).toBe(0);
  });

  it('时钟回退（d ≤ 0）：跳过且锚点不前进，后续正区间仍按旧锚点计', () => {
    const clock = new SubagentGenClock();
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(10_000) }));
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(4_000) })); // 回退：跳过
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(12_000) })); // 锚点仍是 10s → +2s
    expect(clock.totalMs()).toBe(2_000);
  });

  it('span 回退：可用用量时间戳不足 2 个时取一切带时间戳行的 max(0, last − first)', () => {
    const clock = new SubagentGenClock();
    clock.observeLine(userLine(iso(0)));
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(30_000) })); // 唯一用量行
    clock.observeLine(userLine(iso(45_000)));
    expect(clock.totalMs()).toBe(45_000);
    // 主口径一旦可用（≥2 个用量时间戳），span 让位（30s → 50s = 20s）
    clock.observeLine(assistantLine({ input: 1, output: 1, ts: iso(50_000) }));
    expect(clock.totalMs()).toBe(20_000);
  });

  it('全文件无时间戳 = undefined（调用方不上报，回落现状）', () => {
    const clock = new SubagentGenClock();
    clock.observeLine('{"type":"message","message":{"role":"assistant","usage":{"input":1,"output":1}}}');
    clock.observeLine('{"type":"message","message":{"role":"user","content":[]}}');
    expect(clock.totalMs()).toBeUndefined();
  });
});
