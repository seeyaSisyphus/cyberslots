/**
 * OmpAdapter 后台自发回合用量开账单测（回归锚点）。
 *
 * 缺口实证（2026-09-26 用户实报「今天这统计对吗，这个没有这么多用量啊」）：
 * `ensureBackgroundTurn()` 此前**不开账** —— 而 `TurnUsageAccumulator.finish()`
 * 只 `takeHeld()` 清挂起池、**从不清 `acc`**（见 `../turnUsage`）。于是后台自发回合
 * 起跑时 `acc` 里仍是**上一个已结算回合**的账，`snapshotInFlightUsage()` 把它当
 * 「本回合在途量」返回 → `closeBackgroundTurn()` 的 `turn.ended(background)`（不带
 * usage）走快照兜底 → `SessionManager.trackUsageCheckpoint` 按 `turn:<新 turnId>`
 * 落检查点行。turnId 每次递增故键永不复用 → **每来一次后台回合就多一行同一份账的
 * 副本**。实测单会话 66 行 / 22.2 亿 token 虚增（占当日全局统计 59%）。
 *
 * 为什么既有用例没拦住：`SessionManager.checkpoint.test.ts` 的适配器是**静态 holder
 * stub**，快照值由测试者任意设定，与「`acc` 里残留了什么」零耦合 —— 它验证的是
 * 「SessionManager 忠实记录适配器给的快照」，病灶却在**适配器层**。分层 stub 边界
 * 恰好把病灶隔进盲区，故锚点必须落在本层。
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { OmpAdapter } from './OmpAdapter';
import { SubagentUsageTracker } from './subagentUsage';
import type { TurnUsageAccumulator } from '../turnUsage';

type Json = Record<string, unknown>;

type AdapterInternals = {
  promptActive: boolean;
  backgroundTurnId: number;
  sessionId: string;
  turnUsage: TurnUsageAccumulator;
  subagentUsage: SubagentUsageTracker;
  onSessionUpdate(n: { update: Json & { sessionUpdate: string } }): void;
};

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeAdapter(): Promise<{ adapter: OmpAdapter; as: AdapterInternals; root: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'omp-bg-usage-'));
  dirs.push(root);
  const events: EngineEvent[] = [];
  const adapter = new OmpAdapter({ cwd: '.' }, (e) => events.push(e));
  const as = adapter as unknown as AdapterInternals;
  as.sessionId = 'test-session';
  as.subagentUsage = new SubagentUsageTracker(() => root);
  as.subagentUsage.begin(Date.now() - 60_000);
  return { adapter, as, root };
}

/** 一帧 assistant 用量（形状取自真实子代理转写 store）。 */
function assistantLine(model: string, input: number, output: number, cacheRead = 0): string {
  return `${JSON.stringify({
    type: 'message',
    id: 'x',
    parentId: 'y',
    timestamp: '2026-09-26T08:40:31.000Z',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      provider: 'workbuddy',
      model,
      usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead },
    },
  })}\n`;
}

/** 喂一帧内容事件（`agent_message_chunk`）—— `!promptActive` 时它正是
 *  `ensureBackgroundTurn()` 的触发点（见 `onSessionUpdate`）。 */
function feedChunk(as: AdapterInternals, text = 'bg'): void {
  as.onSessionUpdate({
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
}

describe('OmpAdapter 后台自发回合用量开账', () => {
  it('后台自发回合不得复用上一回合的账（快照必须为空）', async () => {
    const { adapter, as } = await makeAdapter();

    // ① 模拟一个**已结算**的真实 prompt 回合：进账 + finish（结算行）。
    //    finish() 只清挂起池、不清 acc —— 这正是残留的来源。
    as.turnUsage.addRaw(
      { input: 33_660_844, output: 43_218, cacheRead: 31_667_584, cacheWrite: 0 },
      { calls: 60, model: 'deepseek-v4.1-flash' },
    );
    const settled = as.turnUsage.finish();
    expect(settled?.inputTokens).toBe(33_660_844 + 31_667_584);

    // ② 残留可见（复现病灶）：此时取快照仍会拿到上一回合的账。
    expect(adapter.snapshotInFlightUsage?.()?.inputTokens).toBe(33_660_844 + 31_667_584);

    // ③ 引擎自发回合到达（无活跃 prompt）→ ensureBackgroundTurn 开账。
    as.promptActive = false;
    feedChunk(as);
    expect(as.backgroundTurnId).toBeGreaterThan(0);

    // ④ 开账后快照必须为空 —— 后台回合没有属于自己的 token，绝不能再把
    //    上一回合的账当本回合在途量交出去（否则检查点台账会多一行副本）。
    expect(adapter.snapshotInFlightUsage?.()).toBeNull();

    await adapter.dispose();
  });

  it('开账不误伤后台窗口内真实采到的子代理增量', async () => {
    const { adapter, as, root } = await makeAdapter();

    // 上一回合已结算的残留账（同上）。
    as.turnUsage.addRaw({ input: 1_000_000, output: 5_000, cacheRead: 900_000, cacheWrite: 0 }, { calls: 10 });
    as.turnUsage.finish();

    // 后台自发回合开启（开账清零残留）。
    as.promptActive = false;
    feedChunk(as);
    expect(adapter.snapshotInFlightUsage?.()).toBeNull();

    // 该窗口内真实发生的异步子代理消耗：登记 + 转写文件增量 → 必须照常入账。
    as.onSessionUpdate({
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-bg',
        rawOutput: {
          details: {
            async: { state: 'running', type: 'task', jobId: 'BgWorker' },
            progress: [{ index: 0, id: 'BgWorker', status: 'running' }],
          },
        },
      },
    });
    await writeFile(path.join(root, 'BgWorker.jsonl'), assistantLine('deepseek-v4.1-flash', 82_106, 641_785, 3_205_888));

    const snap = adapter.snapshotInFlightUsage?.();
    // 只含本窗口新采增量，不含上一回合残留的 1,000,000/900,000。
    expect(snap?.inputTokens).toBe(82_106 + 3_205_888);
    expect(snap?.outputTokens).toBe(641_785);
    expect(snap?.byModel?.[0]?.model).toBe('deepseek-v4.1-flash');

    await adapter.dispose();
  });
});
