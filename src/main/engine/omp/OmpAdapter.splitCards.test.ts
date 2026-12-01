/**
 * OmpAdapter 拆卡（N>1 批量 task → 每成员一张卡）与逐成员结果回填回归。
 *
 * 真机依据（2026-10-21 会话 06150c42）：一次 task 调用 `arguments.tasks` 带两个
 * scout；引擎回执 `details.progress[]` 列出两个成员；结果经 wait 的
 * `details.jobs[].resultText`（`<preview full-output=…>`）回到时间线。旧实现把
 * 两个成员聚合进一张卡（标题/进度/结果 last-writer-wins），本套件钉住拆卡后的
 * 「每卡独立任务书 / 进度 / 结果 / 模型 / 取消 id」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import {
  createFakeOmpSession,
  type FakeOmpSession,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

import { parseOmpDurationMs } from './OmpAdapter';

type Json = Record<string, unknown>;

const sessions: FakeOmpSession[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const s of sessions.splice(0)) await s.dispose();
});

async function makeAdapter() {
  const session = createFakeOmpSession();
  sessions.push(session);
  await session.start();
  return {
    adapter: session.adapter,
    as: { handleFrame: (frame: Json) => session.emitFrame(frame) },
    events: session.events,
  };
}

const upserts = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
const cardsFor = (events: EngineEvent[], id: string) => upserts(events).filter((e) => e.toolCallId === id);
const lastCard = (events: EngineEvent[], id: string) => cardsFor(events, id).at(-1);

const SPLIT = 'call_split';
const CARD_A = 'subagent-card:call_split:0';
const CARD_B = 'subagent-card:call_split:1';

function startSplit(toolCallId = SPLIT): Json {
  return {
    type: 'tool_execution_start',
    toolCallId,
    toolName: 'task',
    intent: 'Dispatch two scouts',
    args: {
      tasks: [
        { name: 'A', agent: 'scout', task: 'TASK_A' },
        { name: 'B', agent: 'scout', task: 'TASK_B' },
      ],
    },
  };
}

function ackSplit(toolCallId = SPLIT, over: Json = {}): Json {
  return {
    type: 'tool_execution_end',
    toolCallId,
    toolName: 'task',
    result: {
      content: [{ type: 'text', text: 'Spawned 2 background agents using scout.' }],
      details: {
        async: { state: 'running', jobId: 'A', type: 'task' },
        progress: [
          { index: 0, id: 'A', agent: 'scout', status: 'pending', assignment: 'TASK_A', tokens: 0, cost: 0, durationMs: 0 },
          { index: 1, id: 'B', agent: 'scout', status: 'pending', assignment: 'TASK_B', tokens: 0, cost: 0, durationMs: 0 },
        ],
        ...over,
      },
    },
  };
}

function progressFrame(id: string, index: number, line: string, over: Json = {}): Json {
  return {
    type: 'subagent_progress',
    payload: {
      id,
      parentToolCallId: SPLIT,
      index,
      detached: true,
      progress: {
        id,
        status: 'running',
        lastIntent: line,
        tokens: 10,
        durationMs: 100,
        toolCount: 1,
        ...over,
      },
    },
  };
}

function lifecycleFrame(id: string, index: number, status: string, detached = true): Json {
  return {
    type: 'subagent_lifecycle',
    payload: { id, parentToolCallId: SPLIT, index, detached, status },
  };
}

function asyncResult(id: string, output: string, status = 'completed', at = Date.now() + 60_000): Json {
  return {
    type: 'message_end',
    message: {
      role: 'custom',
      customType: 'async-result',
      timestamp: at,
      content:
        `<task-result id="${id}" agent="scout" status="${status}" duration="0s">` +
        `<output>${output}</output></task-result>`,
    },
  };
}

function waitWithJob(job: Json): Json {
  return {
    type: 'tool_execution_end',
    toolCallId: 'call_wait',
    toolName: 'wait',
    result: {
      content: [{ type: 'text', text: '## Completed (1)' }],
      details: { jobs: [job] },
    },
  };
}

describe('omp 批量 task 拆卡（N>1）', () => {
  it('start 即发每成员 receipt 卡，父派发卡抑制；ack 升级为运行态', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    // 父 task 卡不存在（用户裁定：正文只显示子代理卡）。
    expect(cardsFor(events, SPLIT)).toHaveLength(0);
    const a = lastCard(events, CARD_A)!;
    const b = lastCard(events, CARD_B)!;
    expect(a.title).toBe('A');
    expect(b.title).toBe('B');
    expect(a.content?.taskPrompt).toBe('TASK_A');
    expect(b.content?.taskPrompt).toBe('TASK_B');
    expect(a.content?.receipt).toBe(true);
    // 未确认前不写 ids/transcriptIds（⤢/停止不拿占位 id 寻址）。
    expect(a.content?.subagent?.ids).toBeUndefined();
    expect(a.content?.subagent?.transcriptIds).toBeUndefined();

    as.handleFrame(ackSplit());
    const a2 = lastCard(events, CARD_A)!;
    const b2 = lastCard(events, CARD_B)!;
    expect(a2.content?.subagent?.ids).toEqual(['A']);
    expect(a2.content?.subagent?.transcriptIds).toEqual(['A']);
    expect(a2.content?.background).toBe(true);
    expect(a2.content?.receipt).toBe(false);
    expect(a2.status).toBe('in_progress');
    expect(b2.content?.subagent?.ids).toEqual(['B']);
    expect(cardsFor(events, SPLIT)).toHaveLength(0);
    void adapter.dispose();
  });

  it('成员进度与结果互不串台', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(progressFrame('A', 0, 'A-working'));
    expect(lastCard(events, CARD_A)!.content?.progress?.line).toBe('A-working');
    expect(lastCard(events, CARD_B)!.content?.progress?.line).toBeUndefined();

    as.handleFrame(asyncResult('A', 'RESULT_A'));
    const aDone = lastCard(events, CARD_A)!;
    expect(aDone.content?.text).toBe('RESULT_A');
    expect(aDone.status).toBe('completed');
    expect(aDone.content?.background).toBe(false);
    // B 仍在跑，且没有拿到 A 的结果。
    const bStill = lastCard(events, CARD_B)!;
    expect(bStill.content?.text).toBeUndefined();
    expect(bStill.status).toBe('in_progress');
    void adapter.dispose();
  });

  it('wait 的 details.jobs[] 回填 preview 结果与 resolvedModel（只回填、不串卡）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(
      waitWithJob({
        id: 'A',
        type: 'task',
        status: 'completed',
        durationMs: 0,
        resolvedModel: 'wb/deepseek-v4.1-flash',
        resultText:
          '<task-result id="A" agent="scout" status="completed" duration="0s">' +
          '<preview full-output="agent://A">PREVIEW_A</preview></task-result>',
      }),
    );
    const a = lastCard(events, CARD_A)!;
    expect(a.content?.text).toBe('PREVIEW_A');
    expect(a.content?.subagent?.resultSource).toBe('preview');
    expect(a.content?.subagent?.model).toBe('wb/deepseek-v4.1-flash');
    expect(lastCard(events, CARD_B)!.content?.text).toBeUndefined();
    void adapter.dispose();
  });

  it('同名再派发：短旧 run + 延迟 wait 的旧 completed job 被拒；当前 run 同长结果正常落卡', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    // 旧 A 跑 2s 后 completed（真实推进假时钟，不手改私有 startedAt）。
    vi.advanceTimersByTime(2_000);
    as.handleFrame(progressFrame('A', 0, 'old-A', { durationMs: 2_000 }));
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));

    // 同名第二次派发（新父调用、新卡号）：延迟 10s 才到 wait → 旧 completed job 必须被拒。
    as.handleFrame(startSplit('call_split2'));
    as.handleFrame(ackSplit('call_split2'));
    vi.advanceTimersByTime(10_000);
    as.handleFrame(
      waitWithJob({
        id: 'A',
        type: 'task',
        status: 'completed',
        durationMs: 2_000,
        resolvedModel: 'old/model',
        resultText:
          '<task-result id="A" agent="scout" status="completed" duration="2s">' +
          '<output>OLD_RESULT</output></task-result>',
      }),
    );
    expect(lastCard(events, 'subagent-card:call_split2:0')!.content?.text).toBeUndefined();
    expect(lastCard(events, 'subagent-card:call_split2:0')!.content?.subagent?.model).toBeUndefined();

    // 当前 run 在合理耗时期收到同长结果（elapsed≈duration=2s）→ 必须落卡，不得被同名守卫误杀。
    const { as: as2, events: events2 } = await makeAdapter();
    vi.setSystemTime(2_000_000);
    as2.handleFrame(startSplit());
    as2.handleFrame(ackSplit());
    vi.advanceTimersByTime(2_000);
    as2.handleFrame(progressFrame('A', 0, 'old-A', { durationMs: 2_000 }));
    as2.handleFrame(lifecycleFrame('A', 0, 'completed'));
    as2.handleFrame(startSplit('call_split2'));
    as2.handleFrame(ackSplit('call_split2'));
    vi.advanceTimersByTime(2_100);
    as2.handleFrame(
      waitWithJob({
        id: 'A',
        type: 'task',
        status: 'completed',
        durationMs: 2_000,
        resolvedModel: 'new/model',
        resultText:
          '<task-result id="A" agent="scout" status="completed" duration="2s">' +
          '<output>NEW_RESULT</output></task-result>',
      }),
    );
    const newA = lastCard(events2, 'subagent-card:call_split2:0')!;
    expect(newA.content?.text).toBe('NEW_RESULT');
    expect(newA.content?.subagent?.model).toBe('new/model');
  });

  it('空正文终态信封仍收卡（不挂 in_progress）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(asyncResult('A', '', 'cancelled'));
    const a = lastCard(events, CARD_A)!;
    expect(a.status).toBe('canceled');
    expect(a.content?.background).toBe(false);
    expect(a.content?.text).toBeUndefined();
    // B 不受影响。
    expect(lastCard(events, CARD_B)!.status).toBe('in_progress');
    void adapter.dispose();
  });

  it('同槽位重试（started→completed→started）：卡回 in_progress、runEpoch++、新进度不被旧终态锁死', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(progressFrame('A', 0, 'first-run'));
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));
    expect(lastCard(events, CARD_A)!.status).toBe('completed');

    // 同一槽位的新 started（引擎内部重试）。
    as.handleFrame(lifecycleFrame('A', 0, 'started'));
    const restarted = lastCard(events, CARD_A)!;
    expect(restarted.status).toBe('in_progress');
    expect(restarted.content?.subagent?.runEpoch).toBe(2);
    // 新 run 的 progress 必须被接受（旧终态守卫已释放）。
    as.handleFrame(progressFrame('A', 0, 'second-run'));
    expect(lastCard(events, CARD_A)!.content?.progress?.line).toBe('second-run');
    // 新 run 可再次收口。
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));
    expect(lastCard(events, CARD_A)!.status).toBe('completed');
    void adapter.dispose();
  });

  it('★ 同槽位重试同 line/stats：_emitSig 必须重置，新 run 首帧不被旧签名吞掉', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(progressFrame('A', 0, 'same-line'));
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));

    as.handleFrame(lifecycleFrame('A', 0, 'started'));
    as.handleFrame(progressFrame('A', 0, 'same-line'));
    const card = lastCard(events, CARD_A)!;
    expect(card.content?.progress?.line).toBe('same-line');
    expect(card.content?.subagent?.stats?.totalTokens).toBe(10);
    void adapter.dispose();
  });

  it('结果回填后同槽位重试：清旧结果/resultSettled，新 run 可重新落结果', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(asyncResult('A', 'FIRST_RESULT'));
    expect(lastCard(events, CARD_A)!.content?.text).toBe('FIRST_RESULT');
    expect(lastCard(events, CARD_A)!.status).toBe('completed');

    as.handleFrame(lifecycleFrame('A', 0, 'started'));
    const restarted = lastCard(events, CARD_A)!;
    expect(restarted.status).toBe('in_progress');
    expect(restarted.content?.text).toBeUndefined();
    expect(restarted.content?.subagent?.runEpoch).toBe(2);

    // 新 run 的结果（时间接近新起点，elapsed≈duration）必须落卡。
    as.handleFrame(asyncResult('A', 'SECOND_RESULT', 'completed', Date.now() + 1_000));
    expect(lastCard(events, CARD_A)!.content?.text).toBe('SECOND_RESULT');
    expect(lastCard(events, CARD_A)!.status).toBe('completed');
    void adapter.dispose();
  });

  it('重建后 session_settled：in_progress 卡收 canceled，不留永久转圈', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));
    as.handleFrame(lifecycleFrame('A', 0, 'started'));
    expect(lastCard(events, CARD_A)!.status).toBe('in_progress');
    as.handleFrame({ type: 'session_settled' });
    expect(lastCard(events, CARD_A)!.status).toBe('canceled');
    void adapter.dispose();
  });

  it('前台拆卡（detached:false）在 session_settled 也收 canceled（不留 in_progress）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    // 前台批次：ack 不带 details.async。
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: SPLIT,
      toolName: 'task',
      result: {
        content: [{ type: 'text', text: 'Spawned 2 agents' }],
        details: {
          progress: [
            { index: 0, id: 'A', agent: 'scout', status: 'pending', assignment: 'TASK_A' },
            { index: 1, id: 'B', agent: 'scout', status: 'pending', assignment: 'TASK_B' },
          ],
        },
      },
    });
    as.handleFrame(lifecycleFrame('A', 0, 'started', false));
    expect(lastCard(events, CARD_A)!.status).toBe('in_progress');
    expect(lastCard(events, CARD_A)!.content?.background).toBe(false);
    as.handleFrame({ type: 'session_settled' });
    expect(lastCard(events, CARD_A)!.status).toBe('canceled');
    void adapter.dispose();
  });

  it('backfill 旧 run 的空终态信封不得收口新卡（stale 守卫先于空体分支）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    vi.advanceTimersByTime(2_000);
    as.handleFrame(progressFrame('A', 0, 'old-A', { durationMs: 2_000 }));
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));

    as.handleFrame(startSplit('call_split2'));
    as.handleFrame(ackSplit('call_split2'));
    // 任意工具文本里的旧空信封（backfill 路径，没有 messageTs）。
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: 'call_read',
      toolName: 'read',
      result: {
        content: [
          {
            type: 'text',
            text: '<task-result id="A" status="cancelled" duration="2s"><output></output></task-result>',
          },
        ],
      },
    });
    const newA = lastCard(events, 'subagent-card:call_split2:0')!;
    expect(newA.status).toBe('in_progress');
    expect(newA.content?.text).toBeUndefined();
  });

  it('拆卡无 timestamp + 短旧 run：迟到结果仍被拒（Date.now 反推起点）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    vi.advanceTimersByTime(2_000);
    as.handleFrame(progressFrame('A', 0, 'old-A', { durationMs: 2_000 }));
    as.handleFrame(lifecycleFrame('A', 0, 'completed'));

    as.handleFrame(startSplit('call_split2'));
    as.handleFrame(ackSplit('call_split2'));
    as.handleFrame({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'async-result',
        // 无 timestamp：拆卡用 Date.now() 反推起点，短旧 run 仍应被拒。
        content:
          '<task-result id="A" status="completed" duration="2s">' +
          '<output>OLD_RESULT</output></task-result>',
      },
    });
    const newA = lastCard(events, 'subagent-card:call_split2:0')!;
    expect(newA.content?.text).toBeUndefined();
    expect(newA.status).toBe('in_progress');
  });

  it('ack 失败且无 progress：receipt 卡收 failed，不留 in_progress', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: SPLIT,
      toolName: 'task',
      isError: true,
      result: { content: [{ type: 'text', text: 'spawn failed' }] },
    });
    expect(lastCard(events, CARD_A)!.status).toBe('failed');
    expect(lastCard(events, CARD_B)!.status).toBe('failed');
    expect(lastCard(events, CARD_A)!.content?.text).toBe('spawn failed');
    expect(cardsFor(events, SPLIT)).toHaveLength(0);
    void adapter.dispose();
  });

  it('N=1 仍走父卡路径（不拆卡）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: 'call_single',
      toolName: 'task',
      intent: 'Dispatch one',
      args: { tasks: [{ name: 'Only', task: 'ONLY' }] },
    });
    expect(cardsFor(events, 'call_single').length).toBeGreaterThan(0);
    expect(cardsFor(events, 'call_single').at(-1)!.title).toBe('Dispatch one');
    expect(upserts(events).some((e) => e.toolCallId.startsWith('subagent-card:'))).toBe(false);
    void adapter.dispose();
  });

  it('无 parent 的 subagent_event 仍落对应拆卡视图（不新建第二张卡）', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame(startSplit());
    as.handleFrame(ackSplit());
    const before = new Set(upserts(events).map((e) => e.toolCallId));
    as.handleFrame({
      type: 'subagent_event',
      payload: {
        id: 'A',
        event: { type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/a.ts' } },
      },
    });
    const a = lastCard(events, CARD_A)!;
    expect(a.content?.progress?.transcript?.some((e) => e.toolCallId === 't1')).toBe(true);
    expect(lastCard(events, CARD_B)!.content?.progress?.transcript?.some((e) => e.toolCallId === 't1')).toBeFalsy();
    // 只更新 A 的卡，不得新建第二张卡（卡 id 集合不变）。
    expect([...new Set(upserts(events).map((e) => e.toolCallId))].sort()).toEqual([...before].sort());
    void adapter.dispose();
  });

  it('★ lifecycle → progress → lifecycle 交替：首次拿到 assignment 后标题锁定，后续 lifecycle/event 不得再用 id 覆盖', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: SPLIT,
      toolName: 'task',
      args: {
        tasks: [
          { id: 'ReviewBackend-2', agent: 'task' },
          { id: 'ReviewCli', agent: 'task' },
        ],
      },
    });
    expect(lastCard(events, CARD_A)!.title).toBe('ReviewBackend-2');
    expect(lastCard(events, CARD_B)!.title).toBe('ReviewCli');

    // ① lifecycle(started) 无描述，仍按 id 兜底
    as.handleFrame(lifecycleFrame('ReviewBackend-2', 0, 'started'));
    expect(lastCard(events, CARD_A)!.title).toBe('ReviewBackend-2');

    // ② progress 带 assignment（id 在 progress.id），升级为人类可读中文标题
    as.handleFrame({
      type: 'subagent_progress',
      payload: {
        index: 0,
        parentToolCallId: SPLIT,
        detached: true,
        assignment: '# 你的审核切片：后端 app-api\n逐条核查接口',
        task: 'Complete assignment thoroughly:\n\n# 你的审核切片：后端 app-api',
        progress: {
          index: 0,
          id: 'ReviewBackend-2',
          status: 'running',
          lastIntent: 'Reading backend handlers',
          tokens: 120,
          durationMs: 200,
          toolCount: 1,
        },
      },
    });
    expect(lastCard(events, CARD_A)!.title).toBe('# 你的审核切片：后端 app-api');

    // ③ 后续 lifecycle / subagent_event / progress 反复交替到达，标题始终保持不变
    as.handleFrame(lifecycleFrame('ReviewBackend-2', 0, 'running'));
    as.handleFrame({
      type: 'subagent_event',
      payload: {
        id: 'ReviewBackend-2',
        event: { type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'src/srv.ts' } },
      },
    });
    as.handleFrame({
      type: 'subagent_progress',
      payload: {
        index: 0,
        parentToolCallId: SPLIT,
        detached: true,
        assignment: '# 你的审核切片：后端 app-api\n逐条核查接口',
        progress: {
          index: 0,
          id: 'ReviewBackend-2',
          status: 'running',
          lastIntent: 'Checking auth middleware',
          tokens: 240,
          durationMs: 400,
          toolCount: 2,
        },
      },
    });
    as.handleFrame(lifecycleFrame('ReviewBackend-2', 0, 'completed'));

    // 从首次拿到 assignment 起，之后每一帧卡标题全部一致（绝不回退成 ReviewBackend-2）
    const titlesAfterProgress = cardsFor(events, CARD_A)
      .slice(2)
      .map((c) => c.title);
    expect(titlesAfterProgress.length).toBeGreaterThanOrEqual(4);
    expect(new Set(titlesAfterProgress)).toEqual(new Set(['# 你的审核切片：后端 app-api']));
    void adapter.dispose();
  });

  it('★ start 带 name + task，ack/lifecycle → progress → lifecycle 全链路标题稳定为中文切片标题', async () => {
    const { adapter, as, events } = await makeAdapter();
    as.handleFrame({
      type: 'tool_execution_start',
      toolCallId: SPLIT,
      toolName: 'task',
      args: {
        tasks: [
          { name: 'ReviewCli', agent: 'task', task: '# 你的审核切片：CLI 工具\n检查参数解析' },
          { name: 'ReviewWeb', agent: 'task', task: '# 你的审核切片：前端视图\n检查渲染状态' },
        ],
      },
    });
    as.handleFrame({
      type: 'tool_execution_end',
      toolCallId: SPLIT,
      toolName: 'task',
      result: {
        content: [{ type: 'text', text: 'Spawned 2 background agents.' }],
        details: {
          async: { state: 'running', jobId: 'ReviewCli', type: 'task' },
          progress: [
            { index: 0, id: 'ReviewCli', agent: 'task', status: 'pending', assignment: '# 你的审核切片：CLI 工具\n检查参数解析' },
            { index: 1, id: 'ReviewWeb', agent: 'task', status: 'pending', assignment: '# 你的审核切片：前端视图\n检查渲染状态' },
          ],
        },
      },
    });
    as.handleFrame(lifecycleFrame('ReviewCli', 0, 'started'));
    as.handleFrame({
      type: 'subagent_progress',
      payload: {
        index: 0,
        parentToolCallId: SPLIT,
        detached: true,
        assignment: '# 你的审核切片：CLI 工具\n检查参数解析',
        progress: { index: 0, id: 'ReviewCli', status: 'running', lastIntent: 'Reading cli.ts', tokens: 100, durationMs: 100, toolCount: 1 },
      },
    });
    as.handleFrame(lifecycleFrame('ReviewCli', 0, 'completed'));

    // ack 之后（含 lifecycle → progress → lifecycle），CLI 卡标题始终稳定，不被 ReviewCli 覆盖
    const postAckTitles = cardsFor(events, CARD_A)
      .slice(1)
      .map((c) => c.title);
    expect(postAckTitles.length).toBeGreaterThanOrEqual(4);
    expect(new Set(postAckTitles)).toEqual(new Set(['# 你的审核切片：CLI 工具']));
    void adapter.dispose();
  });
});

describe('parseOmpDurationMs（真实信封 duration 字符串）', () => {
  it('覆盖 5m22s / 15.6s / 1h2m3s / 1.5m / 0s / ms / 纯数字 / 非法', () => {
    expect(parseOmpDurationMs('5m22s')).toBe(322_000);
    expect(parseOmpDurationMs('15.6s')).toBe(15_600);
    expect(parseOmpDurationMs('1h2m3s')).toBe(3_723_000);
    expect(parseOmpDurationMs('1.5m')).toBe(90_000);
    expect(parseOmpDurationMs('0s')).toBe(0);
    expect(parseOmpDurationMs('322ms')).toBe(322);
    expect(parseOmpDurationMs('42')).toBe(42);
    expect(parseOmpDurationMs('nope')).toBeUndefined();
    expect(parseOmpDurationMs(undefined)).toBeUndefined();
  });
});
