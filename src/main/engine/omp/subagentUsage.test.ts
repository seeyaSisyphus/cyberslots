/**
 * subagentUsage 单测：omp **异步** task 子代理用量的采集口径 + 生成活跃时长钟。
 *
 * 回归锚点（每条都对应一个真实缺口/踩坑）：
 *  ① 逐行解析口径 —— 归一后的 `inputTokens` = input + cacheRead + cacheWrite、
 *     `cachedInputTokens` = cacheRead（与 `turnUsage.bucketsToBreakdown` 同源），
 *     实测数据逐位对账（`12731 + 246 + 1536 = 14513` = 该行自报 totalTokens）；
 *  ② **增量语义**：同一文件连采两次，第二次不重复报（按字节 offset 推进）；
 *  ③ 半个 JSON 行绝不能当数据（引擎边写边采的常态）—— 残行留到下次补齐；
 *  ④ 「引擎已折过」的同步子集**不许采**：帧里出现 `results[]` 即整批拉黑 ——
 *     双计比漏计更坏（引擎的折叠会经 `res.usage` 落进正式回合行）；
 *  ⑤ 无 `async.state === 'running'` 的帧不登记（`async.enabled=false` / 无 job
 *     manager 的形态，那两类引擎也已折过）；
 *  ⑥ 首见文件基线：实例启动前出生的文件从 EOF 采（重启不重吞），启动后出生的从 0 采；
 *  ⑦ 生成活跃时长（契约 412）：相邻用量行区间 ≤ 阈值计入、超阈值 gap 剔除、
 *     时钟回退跳过且锚点不前进；时长与 token 同批次同入口（latch 差额），
 *     重启基线外存量由读侧回算通道补（`subagentGenMsFromFiles` 同一把尺）。
 *
 * 全部用临时目录 + 真实 JSONL 行（形状取自本机真实 store，不 mock 文件系统）。
 */
import { mkdir, mkdtemp, rm, appendFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ompSessionSlug } from '../codec/ompCodec';
import {
  SUBAGENT_GEN_GAP_THRESHOLD_MS,
  SubagentGenClock,
  SubagentUsageTracker,
  ompSubagentRoot,
  subagentFilesFingerprint,
  subagentGenMsFromFiles,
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

/** 异步派发回执（帧里带 async.running + progress 槽位）。 */
const asyncReceipt = (ids: string[]): Record<string, unknown> => ({
  async: { state: 'running', type: 'task', jobId: ids[0] },
  progress: ids.map((id) => ({ id })),
});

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

describe('SubagentUsageTracker（增量 / 防双计 / 基线）', () => {
  it('增量采集：连采两次不重复计，新增行只报新的那份', async () => {
    const root = await makeDir();
    const file = path.join(root, 'Review.jsonl');
    await writeFile(file, assistantLine({ input: 12731, output: 246, cacheRead: 1536 }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-1', asyncReceipt(['Review']), true);

    const first = tracker.harvest().samples;
    expect(first).toHaveLength(1);
    expect(first[0]?.breakdown.inputTokens).toBe(12731 + 1536);
    // 无新增 → 空（offset 已推进；重复采集会让同一批 token 入两次账）
    expect(tracker.harvest().samples).toEqual([]);

    await appendFile(file, assistantLine({ input: 1665, output: 151, cacheRead: 14208 }));
    const second = tracker.harvest().samples;
    expect(second).toHaveLength(1);
    expect(second[0]?.breakdown).toEqual({ inputTokens: 1665 + 14208, cachedInputTokens: 14208, outputTokens: 151 });
    tracker.clear();
  });

  it('半个 JSON 行不当数据：残行留到补齐后才计', async () => {
    const root = await makeDir();
    const file = path.join(root, 'Review.jsonl');
    const full = assistantLine({ input: 100, output: 10 });
    await writeFile(file, full.slice(0, Math.floor(full.length / 2)));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-1', asyncReceipt(['Review']), true);
    expect(tracker.harvest().samples).toEqual([]); // 半行不是数据

    await writeFile(file, full); // 引擎把这一行写完了
    const after = tracker.harvest().samples;
    expect(after).toHaveLength(1);
    expect(after[0]?.breakdown).toEqual({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 });
    tracker.clear();
  });

  it('同步子集绝不采（防双计）：帧里出现 results[] 即整批撤销登记', async () => {
    const root = await makeDir();
    await writeFile(path.join(root, 'Blocking.jsonl'), assistantLine({ input: 500, output: 50 }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    // 首帧：看起来像后台派发（有 async.running 与 progress）
    tracker.observe('tc-sync', asyncReceipt(['Blocking']), true);
    // 终帧：带 results[] = 同步子集，其 usage 已被引擎折进父会话 → 整批拉黑
    tracker.observe('tc-sync', { results: [{ id: 'Blocking' }], progress: [{ id: 'Blocking' }] }, false);
    // 拉黑是**永久**的：此后任何迟到的 running/空 results 帧都不得把它招回来
    // （同步半程返回后，同一调用的后续帧仍可能带 async.running）。
    tracker.observe('tc-sync', asyncReceipt(['Blocking']), true);
    expect(tracker.harvest().samples).toEqual([]);
    tracker.clear();
  });

  it('无 async.running 的帧不登记（async.enabled=false / 无 job manager 的形态）', async () => {
    const root = await makeDir();
    await writeFile(path.join(root, 'Inline.jsonl'), assistantLine({ input: 700, output: 70 }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-inline', { progress: [{ id: 'Inline' }] }, false);
    expect(tracker.harvest().samples).toEqual([]);
    tracker.clear();
  });

  it('首见基线：启动前出生的文件从 EOF 采（重启不重吞），其后新增仍采', async () => {
    const root = await makeDir();
    const file = path.join(root, 'Old.jsonl');
    await writeFile(file, assistantLine({ input: 900, output: 90 }));

    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() + 60_000); // 基线晚于文件出生 → 既有内容不计
    tracker.observe('tc-1', asyncReceipt(['Old']), true);
    expect(tracker.harvest().samples).toEqual([]);
    await appendFile(file, assistantLine({ input: 30, output: 3 }));
    expect(tracker.harvest().samples[0]?.breakdown).toEqual({ inputTokens: 30, cachedInputTokens: 0, outputTokens: 3 });
    tracker.clear();
  });

  it('启动后出生的文件从 0 全采', async () => {
    const root = await makeDir();
    await writeFile(path.join(root, 'New.jsonl'), assistantLine({ input: 55, output: 5 }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-2', asyncReceipt(['New']), true);
    expect(tracker.harvest().samples[0]?.breakdown).toEqual({ inputTokens: 55, cachedInputTokens: 0, outputTokens: 5 });
    tracker.clear();
  });

  it('未登记子代理时采集退化为零成本（连目录都不解析）', async () => {
    const root = await makeDir();
    let resolved = 0;
    const tracker = new SubagentUsageTracker(() => {
      resolved += 1;
      return root;
    });
    tracker.begin();
    expect(tracker.harvest().samples).toEqual([]);
    expect(resolved).toBe(0);
    tracker.clear();
  });

  it('孙代（子代理再派子代理）的转写一并采集', async () => {
    const root = await makeDir();
    const nested = path.join(root, 'Parent', 'sub');
    await writeFile(path.join(root, 'Parent.jsonl'), assistantLine({ input: 10, output: 1 }));
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'Grandchild.jsonl'), assistantLine({ input: 20, output: 2 }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-1', asyncReceipt(['Parent']), true);
    const samples = tracker.harvest().samples;
    expect(samples).toHaveLength(2);
    expect(samples.reduce((n, s) => n + s.breakdown.inputTokens, 0)).toBe(30);
    tracker.clear();
  });
});

describe('ompSubagentRoot（会话 artifacts 目录定位）', () => {
  it('目录不存在时返回 undefined（会话文件惰性落盘）—— 绝不缓存否定结果', () => {
    // 不存在的 agentDir → 认不到 slug 目录 → undefined（调用方下次再试）
    expect(ompSubagentRoot('D:\\nope', 'deadbeef-0000-7000-8000-000000000000', { PI_CODING_AGENT_DIR: '/nonexistent-omp-xyz' })).toBeUndefined();
    expect(ompSubagentRoot('', 'x', {})).toBeUndefined();
    expect(ompSubagentRoot('D:\\nope', '', {})).toBeUndefined();
  });

  it('按 <stamp>_<sessionId> 后缀认目录（时间戳只有引擎知道，不自己拼）', async () => {
    const agentDir = await makeDir();
    const sessionId = '01a0cbd6-b9ef-7214-9471-e076413070a5';
    // 真实布局：<agentDir>/sessions/<slug>/<stamp>_<sessionId>/。
    // slug 由 ompSessionSlug 按平台规则产出（'D:\fake' 这类 Windows 式盘符路径只在
    // Windows 上才编码成 '--D--fake--'；Linux 上它是相对路径、走另一分支）—— 本用例
    // 锚的是「后缀认目录」而不是 slug 文本，故与生产同源计算，不手拼平台相关字面量。
    const cwd = 'D:\\fake';
    const slugDir = path.join(agentDir, 'sessions', ompSessionSlug(cwd, homedir(), tmpdir()));
    await mkdir(path.join(slugDir, `2026-09-23T01-17-22-287Z_${sessionId}`), { recursive: true });
    expect(ompSubagentRoot(cwd, sessionId, { PI_CODING_AGENT_DIR: agentDir })).toBe(
      path.join(slugDir, `2026-09-23T01-17-22-287Z_${sessionId}`),
    );
    // 别的会话 id 认不到本目录
    expect(ompSubagentRoot(cwd, '00000000-0000-7000-8000-000000000000', { PI_CODING_AGENT_DIR: agentDir })).toBeUndefined();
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

describe('SubagentUsageTracker（时长与 token 同批次同入口）', () => {
  const T0 = Date.parse('2026-09-23T03:00:00.000Z');
  const iso = (ms: number): string => new Date(T0 + ms).toISOString();

  it('时长随 token 同批次返回；连采两次时长不重复（latch），增量只报新区间', async () => {
    const root = await makeDir();
    const file = path.join(root, 'Bg.jsonl');
    await writeFile(file, assistantLine({ input: 10, output: 1, ts: iso(0) }) + assistantLine({ input: 10, output: 1, ts: iso(8_000) }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-1', asyncReceipt(['Bg']), true);
    const first = tracker.harvest();
    expect(first.samples).toHaveLength(2);
    expect(first.durationMs).toBe(8_000);
    // 无新增 → token 与时长同为空（latch：重复采集会把同一段时长入两次账）
    const again = tracker.harvest();
    expect(again.samples).toEqual([]);
    expect(again.durationMs).toBe(0);
    await appendFile(file, assistantLine({ input: 10, output: 1, ts: iso(20_000) }));
    const more = tracker.harvest();
    expect(more.samples).toHaveLength(1);
    expect(more.durationMs).toBe(12_000); // 20s − 8s
    tracker.clear();
  });

  it('重启基线：启动前出生的文件其存量区间不重吞（存量由读侧回算通道补）', async () => {
    const root = await makeDir();
    const file = path.join(root, 'Old.jsonl');
    await writeFile(file, assistantLine({ input: 10, output: 1, ts: iso(0) }) + assistantLine({ input: 10, output: 1, ts: iso(8_000) }));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() + 60_000); // 基线晚于文件出生 → 既有内容与存量区间都不计
    tracker.observe('tc-1', asyncReceipt(['Old']), true);
    const first = tracker.harvest();
    expect(first.samples).toEqual([]);
    expect(first.durationMs).toBe(0);
    // 新行落盘：钟从首个新时间戳起锚（不产横跨基线的伪区间）
    await appendFile(file, assistantLine({ input: 10, output: 1, ts: iso(100_000) }));
    await appendFile(file, assistantLine({ input: 10, output: 1, ts: iso(103_000) }));
    const more = tracker.harvest();
    expect(more.samples).toHaveLength(2);
    expect(more.durationMs).toBe(3_000);
    tracker.clear();
  });

  it('残行不产时长：半行挂着时只认已收完整的行，补齐后区间到账', async () => {
    const root = await makeDir();
    const file = path.join(root, 'Frag.jsonl');
    const l1 = assistantLine({ input: 10, output: 1, ts: iso(0) });
    const l2 = assistantLine({ input: 10, output: 1, ts: iso(8_000) });
    await writeFile(file, l1 + l2.slice(0, Math.floor(l2.length / 2)));
    const tracker = new SubagentUsageTracker(() => root);
    tracker.begin(Date.now() - 60_000);
    tracker.observe('tc-1', asyncReceipt(['Frag']), true);
    const first = tracker.harvest();
    expect(first.samples).toHaveLength(1);
    expect(first.durationMs).toBe(0); // 单点时间戳 span = 0
    await appendFile(file, l2.slice(Math.floor(l2.length / 2)));
    const second = tracker.harvest();
    expect(second.samples).toHaveLength(1);
    expect(second.durationMs).toBe(8_000);
    tracker.clear();
  });
});

describe('subagentGenMsFromFiles / subagentFilesFingerprint（存量回算，与发射端同一把尺）', () => {
  const T0 = Date.parse('2026-09-23T03:00:00.000Z');
  const iso = (ms: number): string => new Date(T0 + ms).toISOString();

  it('目录缺失/空目录 = 0 且指纹 undefined（不造假）', async () => {
    const root = await makeDir();
    expect(subagentGenMsFromFiles(root)).toBe(0);
    expect(subagentFilesFingerprint(root)).toBeUndefined();
    expect(subagentGenMsFromFiles(path.join(root, 'nope'))).toBe(0);
    expect(subagentFilesFingerprint(path.join(root, 'nope'))).toBeUndefined();
  });

  it('全量求和 = 同口径逐文件钟之和（含孙代目录与超阈值剔除）', async () => {
    const root = await makeDir();
    await writeFile(
      path.join(root, 'A.jsonl'),
      assistantLine({ input: 10, output: 1, ts: iso(0) }) +
        assistantLine({ input: 10, output: 1, ts: iso(8_000) }) +
        // 超阈值 gap 剔除（与发射端同一把尺：同样剔除）
        assistantLine({ input: 10, output: 1, ts: iso(8_000 + SUBAGENT_GEN_GAP_THRESHOLD_MS + 60_000) }),
    );
    const sub = path.join(root, 'A', 'sub');
    await mkdir(sub, { recursive: true });
    // B：仅 1 个用量时间戳 → span 回退（30s − 0s）
    await writeFile(path.join(sub, 'B.jsonl'), userLine(iso(0)) + assistantLine({ input: 5, output: 1, ts: iso(30_000) }));
    expect(subagentGenMsFromFiles(root)).toBe(8_000 + 30_000);
  });

  it('指纹随内容增长变化、不变则稳定（回算缓存判据）', async () => {
    const root = await makeDir();
    const file = path.join(root, 'A.jsonl');
    await writeFile(file, assistantLine({ input: 10, output: 1, ts: iso(0) }));
    const fp1 = subagentFilesFingerprint(root);
    expect(fp1).toBeDefined();
    expect(subagentFilesFingerprint(root)).toBe(fp1);
    await appendFile(file, assistantLine({ input: 10, output: 1, ts: iso(5_000) }));
    expect(subagentFilesFingerprint(root)).not.toBe(fp1);
  });
});
