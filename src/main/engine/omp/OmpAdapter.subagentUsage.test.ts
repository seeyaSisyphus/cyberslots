/**
 * OmpAdapter 子代理用量接线单测（端到端，直驱真实适配器 + 真实临时目录）。
 *
 * 回归锚点（本仓 2026-09-23 缺口实证，用户报告「子代理消耗没进对话/总统计」）：
 *  ① async task 派发后的子代理 token 必须进**在途快照 / 回合出账**并归到子代理
 *     **自己的模型名**（分账段里出现 `deepseek-v4.1-flash`，而不是被并进主模型）；
 *  ② `Σ byModel ≡ 快照总量` 恒成立（分账与总量同源）；
 *  ③ 同步子集（`results[]`，引擎已折进父会话）一律不采 —— 双计比漏计更坏。
 *
 * 缺口成因（父会话 JSONL 一个字节都没有子代理 token，见 `./subagentUsage` 注释）：
 * 引擎只在**同步** spawn 时折叠 `toolResult.details.usage`，异步 spawn 的消耗只能
 * 从子代理转写文件采集 —— 本文件验证那条链在适配器里真的接上了。
 *
 * 目录定位本身（slug / `<stamp>_<id>` 寻址）由 `./subagentUsage.test.ts` 覆盖；
 * 这里把采集根注入为临时目录，专注验证适配器侧的帧观测 → 采集 → 入账接线。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OmpAdapter } from './OmpAdapter';
import { SubagentUsageTracker } from './subagentUsage';

type Json = Record<string, unknown>;

type AdapterInternals = {
  promptActive: boolean;
  turnId: number;
  sessionId: string;
  subagentUsage: SubagentUsageTracker;
  observeSubagentUsageFrame(u: Json & { sessionUpdate: string }): void;
};

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** 一行 assistant 用量（形状取自真实 store）。 */
function assistantLine(model: string, input: number, output: number, cacheRead = 0): string {
  return `${JSON.stringify({
    type: 'message',
    id: 'x',
    parentId: 'y',
    timestamp: '2026-09-23T03:04:30.124Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      provider: 'workbuddy',
      model,
      usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead },
    },
  })}\n`;
}

async function makeAdapter(): Promise<{ adapter: OmpAdapter; as: AdapterInternals; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'omp-adapter-usage-'));
  dirs.push(root);
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as AdapterInternals;
  as.promptActive = true;
  as.sessionId = 'test-session';
  // 采集根注入为临时目录（目录定位另有专测），基线立在此刻之前 → 全新文件全采。
  as.subagentUsage = new SubagentUsageTracker(() => root);
  as.subagentUsage.begin(Date.now() - 60_000);
  return { adapter, as, root };
}

describe('OmpAdapter 子代理用量接线（端到端）', () => {
  it('异步 task 的子代理 token 进快照并按子代理自己的模型分账', async () => {
    const { adapter, as, root } = await makeAdapter();
    // 真实的异步派发回执（实证形态：async.running + progress[].id = agentId）
    as.observeSubagentUsageFrame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      rawOutput: {
        details: {
          async: { state: 'running', type: 'task', jobId: 'ScheduledViewReview' },
          progress: [{ index: 0, id: 'ScheduledViewReview', status: 'running' }],
        },
      },
    });
    // 子代理转写（实测数据：3,929,779 total across 68 calls）
    await writeFile(
      path.join(root, 'ScheduledViewReview.jsonl'),
      assistantLine('deepseek-v4.1-flash', 82106, 641785, 3205888),
    );

    const snapshot = adapter.snapshotInFlightUsage?.();
    const seg = snapshot?.byModel?.[0];
    expect(seg?.model).toBe('deepseek-v4.1-flash');
    expect(seg?.inputTokens).toBe(82106 + 3205888);
    expect(seg?.outputTokens).toBe(641785);
    // Σ段 ≡ 快照总量（分账与总量同源，不是各算一遍）
    expect(snapshot?.inputTokens).toBe(seg?.inputTokens);
    expect(snapshot?.outputTokens).toBe(seg?.outputTokens);
    // 采集是增量语义：再快照不重复计（同一批 token 只入账一次）
    const again = adapter.snapshotInFlightUsage?.();
    expect(again?.inputTokens).toBe(snapshot?.inputTokens);
    await adapter.dispose();
  });

  it('同步子集（results[]）不采：不产生分账段也不动总量', async () => {
    const { adapter, as, root } = await makeAdapter();
    // 同步形态：帧里带 results[] = 引擎已把这些 token 折进父会话的回合行
    as.observeSubagentUsageFrame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-sync',
      rawOutput: { details: { results: [{ id: 'Blocking', usage: { input: 1, output: 1 } }] } },
    });
    await writeFile(path.join(root, 'Blocking.jsonl'), assistantLine('some-model', 999, 99));
    expect(adapter.snapshotInFlightUsage?.()).toBeNull();
    await adapter.dispose();
  });

  it('非 task 帧（bash 作业）不进采集台账，采集退化为零成本', async () => {
    const { adapter, as, root } = await makeAdapter();
    as.observeSubagentUsageFrame({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-bash',
      rawOutput: { details: { async: { state: 'running', type: 'bash', jobId: 'bg_7' } } },
    });
    // 即便磁盘上有同名文件也不会被采（该 id 从未登记）
    await writeFile(path.join(root, 'bg_7.jsonl'), assistantLine('some-model', 500, 50));
    expect(adapter.snapshotInFlightUsage?.()).toBeNull();
    await adapter.dispose();
  });
});
