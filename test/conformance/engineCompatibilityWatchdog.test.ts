/**
 * 回合看门狗接线 · 跨引擎一致性门禁（P1）。
 *
 * 统一用**假时钟**（`vi.useFakeTimers`，只 fake setTimeout/clearTimeout）驱动真实
 * 适配器的火灾：不依赖墙钟，也不改私有字段。每个引擎各自构造 `turnTimeoutMin: 1`
 * 的公开管线（见 `watchdogProbe.ts`）。
 *
 * 覆盖矩阵（九个引擎 × fire/hold/pause/kill/dispose）：
 *   · fire：静默超时 → 恰好一次「无响应」错误/公告 + 恰好一次中断信号 +
 *     恰好一次 `turn.ended`；随后新回合仍可正常开合；
 *   · hold：工具在途期间不火灾，结算后按剩余窗口重排（契约 247）；
 *   · pause：permission / question 挂起期间不火灾，作答后 resume 重新计时；
 *   · kill：火灾宽限期满仍未收尾 → 恰好一次强杀错误；进程/宿主 exit 是**唯一**
 *     收尾点（契约 303）—— kill 派单本身不产终态，旧代帧不改变已定终态；
 *   · dispose：撤防后不再火灾。
 *
 * 进程边界全部走生产公开接缝（codex `createProcess` + `cliEntry`、claude 同款、
 * antigravity 真实 ACP fake agent、dsh/opencode fake host），不碰适配器私有字段。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => electronState.userData } }));

vi.mock('../../src/main/engine/dsh/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/protocol')>();
  return { ...actual, dshRpc: vi.fn() };
});

vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import type { EngineEvent } from '@shared/types';

import { dshRpc, type DshRpcCall } from '../../src/main/engine/dsh/protocol';
import { FakeOpencodeHttp } from '../helpers/engineCompatibility/opencodeDriver';
import {
  createAntigravityWatchdogPipeline,
  createClaudeWatchdogPipeline,
  createCodexWatchdogPipeline,
  createDshWatchdogPipeline,
  createKimiWatchdogPipeline,
  createOmpWatchdogPipeline,
  createOpencodeWatchdogPipeline,
  createPiWatchdogPipeline,
  createQoderWatchdogPipeline,
  eventsOf,
  FIRE_WINDOW_MS,
  KILL_GRACE_MS,
  type AntigravityWatchdogPipeline,
  type ClaudeWatchdogPipeline,
  type CodexWatchdogPipeline,
  type DshWatchdogPipeline,
  type KimiWatchdogPipeline,
  type OmpWatchdogPipeline,
  type OpencodeWatchdogPipeline,
  type PiWatchdogPipeline,
  type QoderWatchdogPipeline,
  type WatchdogPipeline,
} from '../helpers/engineCompatibility/watchdogProbe';

const roots: string[] = [];
const pipelines: WatchdogPipeline[] = [];
let cwd = '';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const root = mkdtempSync(join(tmpdir(), 'cs-watchdog-'));
  roots.push(root);
  electronState.userData = join(root, 'userData');
  cwd = join(root, 'work');
  mkdirSync(join(electronState.userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  vi.mocked(dshRpc).mockReset();
  vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint): Promise<DshRpcCall> => {
    switch (endpoint) {
      case 'session/create':
        return { ok: true, value: { sessionId: 'dsh-watchdog-session' } };
      case 'session/modelCatalog':
        return { ok: true, value: { groups: [] } };
      case 'agentPresets/list':
        return { ok: true, value: { presets: [] } };
      case 'commands/list':
      case 'pluginManager/listBundles':
        return { ok: true, value: [] };
      default:
        return { ok: true, value: undefined };
    }
  });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const pipeline of pipelines.splice(0)) {
    try {
      await pipeline.dispose();
    } catch {
      // 清理失败不改变断言结论
    }
  }
  vi.unstubAllGlobals();
  vi.mocked(dshRpc).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/**
 * 等真实进程/网络 I/O 落地（**不推进假时钟**）：逐个宏任务轮询事件断言。
 * 假时钟下不能用 `vi.waitFor`（它内部会推进定时器，火灾窗口边界会被悄悄推过），
 * 也不能用被 fake 的 setTimeout 睡眠 —— setImmediate 未被 fake，是本文件唯一的
 * 「等 I/O、不动时间」原语。
 */
async function pumpUntil(predicate: () => boolean, label: string, tries = 500_000): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`pumpUntil: ${label} never became true`);
}

/** `killEngineTree` 的 SIGTERM→SIGKILL 宽限（对齐 `platform/processTree.ts` 的 KILL_TREE_GRACE_MS）。 */
const KILL_TREE_ESCALATION_MS = 3_000;

/** 看门狗错误（结构化 code；公告类引擎用 notice 断言，不混进来）。 */
function watchdogErrorsOf(events: readonly EngineEvent[], code: string): Extract<EngineEvent, { type: 'error' }>[] {
  return eventsOf(events, 'error').filter((event) => event.code === code);
}

function watchdogErrors(events: readonly EngineEvent[]): EngineEvent[] {
  return events.filter(
    (event) =>
      (event.type === 'error' && event.code?.startsWith('watchdog-')) ||
      (event.type === 'system.notice' && /无进展|no progress|无响应|unresponsive/i.test(event.text)),
  );
}

function dshPipeline(): DshWatchdogPipeline {
  const pipeline = createDshWatchdogPipeline({
    cwd,
    sessionId: 'dsh-watchdog-session',
    promptCount: { value: 0 },
  });
  pipelines.push(pipeline);
  return pipeline;
}

function dshToolCall(seq: number, callId: string): Record<string, unknown> {
  return {
    type: 'event',
    event: {
      type: 'tool/call',
      seq,
      time: seq,
      data: { turn: 1, step: 1, callId, name: 'bash', arguments: JSON.stringify({ command: 'sleep 600' }) },
    },
  };
}

function dshToolResult(seq: number, callId: string): Record<string, unknown> {
  return {
    type: 'event',
    event: {
      type: 'tool/result',
      seq,
      time: seq,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: `res-${seq}`,
          role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          content: [{ type: 'text', text: 'done' }],
        },
      },
    },
  };
}

function dshApproval(eventId: string): Record<string, unknown> {
  return {
    type: 'waterfall',
    event: 'approval/request',
    eventId,
    agentId: 'dsh-watchdog-session',
    request: { toolName: 'bash', callId: 'call-approval', reason: 'need write' },
  };
}

function dshQuestion(eventId: string): Record<string, unknown> {
  return {
    type: 'waterfall',
    event: 'user-questions/request',
    eventId,
    agentId: 'dsh-watchdog-session',
    request: {
      questions: [{ id: 'q1', header: '范围', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }],
    },
  };
}

describe('dsh 看门狗接线（假时钟）', () => {
  it('fire：静默超时 → 恰好一次错误 + 一次 session/cancel + 一次终态；下一回合可继续', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const firstPrompt = pipeline.prompt('hang this turn');
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);
    expect(watchdogErrors(pipeline.driver.events)[0]).toMatchObject({
      type: 'error',
      code: 'watchdog-idle-timeout',
      source: 'client',
      transient: true,
    });
    expect(
      vi.mocked(dshRpc).mock.calls.filter(([, endpoint]) => endpoint === 'session/cancel'),
    ).toHaveLength(1);

    pipeline.pushTurnEnd('aborted');
    await firstPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：新回合正常开合。
    const secondPrompt = pipeline.prompt('after watchdog fire');
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    pipeline.pushTurnEnd('completed');
    await secondPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const prompt = pipeline.prompt('long foreground tool');
    await advance(0);
    pipeline.pushWire(dshToolCall(300, 'call-hold'));

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toEqual([]);

    pipeline.pushWire(dshToolResult(301, 'call-hold'));
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);

    pipeline.pushTurnEnd('aborted');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：审批挂起期间不火灾，作答后 resume 重新计时', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const prompt = pipeline.prompt('wait for approval');
    await advance(0);
    pipeline.pushEventWire(dshApproval('approval-watchdog-1'));
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'permission.request')).toHaveLength(1);

    await advance(3 * FIRE_WINDOW_MS);
    expect(watchdogErrors(pipeline.driver.events)).toEqual([]);

    pipeline.driver.answerPermission('approval-watchdog-1', 'once');
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toEqual([]);
    await advance(2_000);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);

    pipeline.pushTurnEnd('aborted');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：提问挂起期间不火灾，作答后 resume 重新计时', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const prompt = pipeline.prompt('wait for an answer');
    await advance(0);
    pipeline.pushEventWire(dshQuestion('question-watchdog-1'));
    await advance(0);
    const request = eventsOf(pipeline.driver.events, 'permission.request').at(-1);
    expect(request?.isQuestion).toBe(true);

    await advance(3 * FIRE_WINDOW_MS);
    expect(watchdogErrors(pipeline.driver.events)).toEqual([]);
    pipeline.driver.answerPermission(request!.requestId, 'A');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);

    pipeline.pushTurnEnd('aborted');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：宽限期满 → 强杀错误；host exit 是唯一收尾点，旧代帧不改变终态', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const prompt = pipeline.prompt('never recover');
    await advance(0);
    // 先把 follow seq 抬到高位：dsh 有 seq 单调闸门，低号帧 = 旧代帧，必须被丢弃。
    pipeline.pushWire(dshToolCall(1_000_000, 'call-prime'));
    pipeline.pushWire(dshToolResult(1_000_001, 'call-prime'));

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);
    // kill 计时器到点（同步推进，不跑宏任务 —— exit 尚未派发）。
    vi.advanceTimersByTime(KILL_GRACE_MS);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'client', transient: true });
    // kill 只是「杀进程派单」：exit 之前没有终态。
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(0);

    // 旧代跟随帧（低 seq 的 turn/end completed）在 exit 前到达：seq 闸门丢弃，不改终态。
    pipeline.pushWire({
      type: 'event',
      event: { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    });
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(0);

    // 假宿主进程真正退出 → 适配器 onExit 收尾（唯一收尾点）。
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length > 0, 'dsh turn.ended after host exit');
    await prompt;
    await pipeline.driver.settleChanges();
    const ends = eventsOf(pipeline.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
    expect(watchdogErrorsOf(pipeline.driver.events, 'server-exited')).toHaveLength(1);
    expect(watchdogErrorsOf(pipeline.driver.events, 'server-exited')[0]).toMatchObject({
      source: 'engine',
      transient: true,
    });

    // exit 之后旧代帧同样不得再产终态。
    pipeline.pushWire({
      type: 'event',
      event: { type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    });
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const prompt = pipeline.prompt('dispose while running');
    await advance(0);
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(watchdogErrors(pipeline.driver.events)).toEqual([]);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- kimi / omp

function kimiPipeline(): Promise<KimiWatchdogPipeline> {
  return createKimiWatchdogPipeline({ cwd }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

function kimiRunningOps(): Parameters<KimiWatchdogPipeline['sendOps']>[0] {
  return [
    {
      op: 'turn.upsert',
      turn: {
        kind: 'turn',
        turnId: 'w1',
        triggerPromptId: 'fake-kap-prompt',
        ordinal: 1,
        state: 'running',
        origin: { kind: 'user' },
        steps: [],
        startedAt: new Date().toISOString(),
      },
    },
    {
      op: 'step.upsert',
      turnId: 'w1',
      step: { kind: 'step', stepId: 'w1.0', turnId: 'w1', ordinal: 0, state: 'running', frames: [] },
    },
  ];
}

// Kimi 的 tool 帧（frame.upsert, kind:'tool'）从 started 到 result 之间同样零 WS 帧；
// 看门狗在 onEvent('tool.call.started'/'tool.result') 上记在途账（契约 247）。
describe('kimi 看门狗接线（假时钟）', () => {
  function kimiToolOps(state: 'running' | 'done'): Parameters<KimiWatchdogPipeline['sendOps']>[0] {
    return [
      {
        op: 'frame.upsert',
        turnId: 'w1',
        stepId: 'w1.0',
        frame: {
          kind: 'tool',
          frameId: 'w1.0.f1',
          toolCallId: 'tool-kimi-hold',
          name: 'Bash',
          state,
          input: { command: 'sleep 600' },
          ...(state === 'done' ? { output: 'done' } : {}),
        },
      },
    ];
  }

  async function kimiCancelOps(pipeline: KimiWatchdogPipeline): Promise<void> {
    pipeline.sendOps([
      {
        op: 'step.upsert',
        turnId: 'w1',
        step: { kind: 'step', stepId: 'w1.0', turnId: 'w1', ordinal: 0, state: 'interrupted', frames: [] },
      },
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId: 'w1',
          ordinal: 1,
          state: 'cancelled',
          origin: { kind: 'user' },
          steps: [],
          endedAt: new Date().toISOString(),
        },
      },
    ]);
  }

  it('fire：静默超时 → 一次错误 + 一次 :abort；引擎取消终态后恰好一次 turn.ended', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('hang this turn');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'kimi turn.started');

    await advance(FIRE_WINDOW_MS + 1_000);
    const fired = watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ source: 'client', transient: true });
    await pumpUntil(
      () =>
        pipeline.server.requests.filter(
          (request) => request.method === 'POST' && request.path.endsWith(':abort'),
        ).length === 1,
      'kimi :abort request',
    );

    await kimiCancelOps(pipeline);
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    // 5s = undici keep-alive 窗口：假时钟下真实 fetch 的连接池计时器也要推进，
    // 否则下一条 prompt 的 fetch 会卡在旧连接上。此刻回合已收尾、看门狗已撤防。
    await advance(5_000);
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await pumpUntil(() => pipeline.server.promptId !== 'fake-kap-prompt', 'kimi second prompt id');
    const nextPromptId = pipeline.server.promptId;
    pipeline.sendOps([
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId: 'w2',
          triggerPromptId: nextPromptId,
          ordinal: 2,
          state: 'running',
          origin: { kind: 'user' },
          steps: [],
          startedAt: new Date().toISOString(),
        },
      },
      {
        op: 'step.upsert',
        turnId: 'w2',
        step: { kind: 'step', stepId: 'w2.0', turnId: 'w2', ordinal: 0, state: 'running', frames: [] },
      },
    ]);
    pipeline.sendOps([
      {
        op: 'step.upsert',
        turnId: 'w2',
        step: { kind: 'step', stepId: 'w2.0', turnId: 'w2', ordinal: 0, state: 'completed', frames: [] },
      },
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId: 'w2',
          triggerPromptId: nextPromptId,
          ordinal: 2,
          state: 'completed',
          origin: { kind: 'user' },
          steps: [],
          endedAt: new Date().toISOString(),
        },
      },
    ]);
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：前台 Bash 工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'kimi turn.started');
    pipeline.sendOps(kimiToolOps('running'));
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'tool-kimi-hold' && event.status === 'in_progress',
        ),
      'kimi tool card in_progress',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);

    pipeline.sendOps(kimiToolOps('done'));
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'tool-kimi-hold' && event.status === 'completed',
        ),
      'kimi tool card completed',
    );
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);
    await advance(2_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toHaveLength(1);

    await kimiCancelOps(pipeline);
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：审批挂起期间不火灾，作答后 resume 重新计时', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('wait for approval');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    pipeline.server.sendInteraction({
      interactionId: 'interaction-watchdog-1',
      kind: 'approval',
      request: { tool: 'bash', description: 'need write' },
    });
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'permission.request').length === 1, 'kimi permission.request');
    const request = eventsOf(pipeline.driver.events, 'permission.request')[0]!;
    expect(request.isQuestion).toBe(false);

    await advance(3 * FIRE_WINDOW_MS);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);

    pipeline.driver.answerPermission(request.requestId, request.options[0]?.optionId);
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'permission.resolved').length === 1,
      'kimi permission.resolved',
    );
    await advance(FIRE_WINDOW_MS + 1_000);
    await pumpUntil(
      () => watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout').length === 1,
      'kimi watchdog fire after resume',
    );

    await kimiCancelOps(pipeline);
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：abort 后仍无 WS 终态 → 宽限期满恰好一次强杀错误', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'kimi turn.started');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toHaveLength(1);
    await advance(KILL_GRACE_MS + 1_000);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'client', transient: true });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]?.stopReason).toBe('cancelled');
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('dispose while running');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'kimi turn.started');
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated')).toEqual([]);
  });
});

function ompPipeline(): Promise<OmpWatchdogPipeline> {
  const sessionDir = join(cwd, '.omp-watchdog-sessions');
  mkdirSync(sessionDir, { recursive: true });
  return createOmpWatchdogPipeline({ cwd, sessionDir }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

describe('omp 看门狗接线（假时钟）', () => {
  it('fire：静默超时 → 一次错误 + 一次 abort 请求；abort 收据后恰好一次 turn.ended', async () => {
    const pipeline = await ompPipeline();
    const prompt = pipeline.prompt('hang this turn');
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);

    await advance(FIRE_WINDOW_MS + 1_000);
    const errors = eventsOf(pipeline.driver.events, 'error').filter(
      (event) => event.code === 'watchdog-idle-timeout',
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ source: 'client', transient: true });
    expect(
      pipeline.fake.requests.filter((frame) => String(frame.type).startsWith('abort')),
    ).toHaveLength(1);

    pipeline.push({
      type: 'prompt_result',
      id: pipeline.promptRequestId(),
      agentInvoked: true,
      status: 'aborted',
      sessionSettled: true,
    });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    pipeline.push({
      type: 'prompt_result',
      id: pipeline.promptRequestId(),
      agentInvoked: true,
      status: 'completed',
      sessionSettled: true,
    });
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await ompPipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await advance(0);
    pipeline.push({ type: 'tool_execution_start', toolCallId: 'tool-omp-hold', toolName: 'bash', args: { command: 'sleep 600' } });

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toEqual([]);

    pipeline.push({
      type: 'tool_execution_end',
      toolCallId: 'tool-omp-hold',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'done' }] },
    });
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toHaveLength(1);

    pipeline.push({
      type: 'prompt_result',
      id: pipeline.promptRequestId(),
      agentInvoked: true,
      status: 'aborted',
      sessionSettled: true,
    });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：extension_ui_request 挂起期间不火灾，作答后 resume', async () => {
    const pipeline = await ompPipeline();
    const prompt = pipeline.prompt('wait for extension ui');
    await advance(0);
    pipeline.push({
      type: 'extension_ui_request',
      id: 'ui-watchdog-1',
      method: 'select',
      title: 'Pick one',
      options: ['A', 'B'],
    });
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'permission.request')).toHaveLength(1);

    await advance(3 * FIRE_WINDOW_MS);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toEqual([]);

    pipeline.driver.answerPermission('ui-watchdog-1', 'A');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toHaveLength(1);

    pipeline.push({
      type: 'prompt_result',
      id: pipeline.promptRequestId(),
      agentInvoked: true,
      status: 'aborted',
      sessionSettled: true,
    });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：abort 无回执（引擎不响应）→ 宽限期满恰好一次强杀错误', async () => {
    const pipeline = await ompPipeline();
    // 强杀按 error 收口：公开 prompt 以 reject 兑现（适配器红线：回合出口必须闭合）。
    const prompt = pipeline.prompt('engine is wedged').then(
      () => undefined,
      (error: unknown) => error,
    );
    await advance(0);
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toHaveLength(1);
    await advance(KILL_GRACE_MS + 1_000);
    const kills = eventsOf(pipeline.driver.events, 'error').filter(
      (event) => event.code === 'watchdog-kill-escalated',
    );
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'client', transient: true });
    expect(await prompt).toBeInstanceOf(Error);
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]?.stopReason).toBe('error');
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await ompPipeline();
    const prompt = pipeline.prompt('dispose while running');
    await advance(0);
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code?.startsWith('watchdog-')),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------- pi / qoder

function piPipeline(): Promise<PiWatchdogPipeline> {
  const sessionDir = join(cwd, '.pi-watchdog-sessions');
  mkdirSync(sessionDir, { recursive: true });
  return createPiWatchdogPipeline({ cwd, sessionDir }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

describe('pi 看门狗接线（假时钟）', () => {
  it('fire：静默超时 → 一次公告 + 一次 abort；agent_settled 后恰好一次 turn.ended', async () => {
    const pipeline = await piPipeline();
    const prompt = pipeline.prompt('hang this turn');
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);
    expect(pipeline.channel.types().filter((type) => type === 'abort')).toHaveLength(1);

    pipeline.emit({ type: 'agent_settled', aborted: true });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    pipeline.emit({ type: 'agent_settled' });
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await piPipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await advance(0);
    pipeline.emit({ type: 'tool_execution_start', toolCallId: 'tool-pi-hold', toolName: 'bash', args: { command: 'sleep 600' } });

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);

    pipeline.emit({ type: 'tool_execution_end', toolCallId: 'tool-pi-hold', toolName: 'bash', result: { output: 'done' } });
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);

    pipeline.emit({ type: 'agent_settled', aborted: true });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：扩展 UI 挂起期间不火灾，作答后 resume', async () => {
    const pipeline = await piPipeline();
    const prompt = pipeline.prompt('wait for ui');
    await advance(0);
    pipeline.emit({
      type: 'extension_ui_request',
      id: 'pi-ui-watchdog-1',
      method: 'select',
      title: 'Pick one',
      options: ['A', 'B'],
    });
    await advance(0);
    expect(eventsOf(pipeline.driver.events, 'permission.request')).toHaveLength(1);

    await advance(3 * FIRE_WINDOW_MS);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);

    pipeline.answerPermission('pi-ui-watchdog-1', 'A');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);

    pipeline.emit({ type: 'agent_settled', aborted: true });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：宽限期满 → 一次强杀错误（pi-watchdog）+ 一次 error 终态 + closed', async () => {
    const pipeline = await piPipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await advance(0);
    await advance(FIRE_WINDOW_MS + 1_000);
    await advance(KILL_GRACE_MS + 1_000);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'pi-watchdog');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'provider', transient: true });
    expect(
      eventsOf(pipeline.driver.events, 'turn.ended').filter((event) => event.stopReason === 'error'),
    ).toHaveLength(1);
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'session.status').some(
          (event) => event.status === 'closed' && event.detail === 'engine-exited',
        ),
      'pi session.status closed',
    );
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await piPipeline();
    const prompt = pipeline.prompt('dispose while running');
    await advance(0);
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);
  });
});

function qoderPipeline(): Promise<QoderWatchdogPipeline> {
  return createQoderWatchdogPipeline({ cwd }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

describe('qoder 看门狗接线（假时钟，真实 createChannel）', () => {
  it('fire：静默超时 → 一次公告 + 一次 session/cancel；取消应答后恰好一次 turn.ended', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('hang this turn');
    await pumpUntil(() => pipeline.promptPending(), 'qoder prompt pending');

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);
    expect(pipeline.channel.notifications.filter((frame) => frame.method === 'session/cancel')).toHaveLength(1);

    pipeline.completeTurn('cancelled');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]?.stopReason).toBe('cancelled');
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await pumpUntil(() => pipeline.promptPending(), 'qoder prompt pending');
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    pipeline.completeTurn();
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await pumpUntil(() => pipeline.promptPending(), 'qoder prompt pending');
    pipeline.pushUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-qoder-hold',
      title: 'bash',
      kind: 'other',
      status: 'in_progress',
    });

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);

    pipeline.pushUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-qoder-hold',
      status: 'completed',
      content: [{ type: 'text', text: 'done' }],
    });
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);

    pipeline.completeTurn('cancelled');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：session/request_permission 挂起期间不火灾，作答后 resume', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('wait for permission');
    await pumpUntil(() => pipeline.promptPending(), 'qoder prompt pending');
    pipeline.pushPermissionRequest('perm-watchdog-1', {
      toolCall: { toolCallId: 'tool-perm-1', title: 'bash', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'permission.request').length === 1,
      'qoder permission.request',
    );

    await advance(3 * FIRE_WINDOW_MS);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);

    pipeline.answerPermission('perm-watchdog-1', 'once');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);

    pipeline.completeTurn('cancelled');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：宽限期满 → 一次强杀错误（qoder-watchdog）+ 一次 error 终态 + closed', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await pumpUntil(() => pipeline.promptPending(), 'qoder prompt pending');
    await advance(FIRE_WINDOW_MS + 1_000);
    await advance(KILL_GRACE_MS + 1_000);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'qoder-watchdog');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'provider', transient: true });
    expect(
      eventsOf(pipeline.driver.events, 'turn.ended').filter((event) => event.stopReason === 'error'),
    ).toHaveLength(1);
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'session.status').some(
          (event) => event.status === 'closed' && event.detail === 'engine-exited',
        ),
      'qoder session.status closed',
    );
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('dispose while running');
    await pumpUntil(() => pipeline.promptPending(), 'qoder prompt pending');
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------- opencode

async function opencodePipeline(): Promise<OpencodeWatchdogPipeline> {
  // fetch 必须在 start()（首次读 SSE）之前装好，否则真实 fetch 会打 DNS。
  const http = new FakeOpencodeHttp(cwd);
  vi.stubGlobal('fetch', http.fetch);
  const pipeline = await createOpencodeWatchdogPipeline({ cwd, http });
  pipelines.push(pipeline);
  return pipeline;
}

describe('opencode 看门狗接线（假时钟，真实 SSE hub）', () => {
  function opencodeFireErrors(pipeline: OpencodeWatchdogPipeline): Extract<EngineEvent, { type: 'error' }>[] {
    return watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout');
  }

  it('fire：静默超时 → 一次错误 + 一次中断请求；引擎回 interrupted 后恰好一次 turn.ended', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('hang this turn');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'opencode turn.started');

    await advance(FIRE_WINDOW_MS + 1_000);
    const fired = opencodeFireErrors(pipeline);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ source: 'client', transient: true });
    await pumpUntil(() => pipeline.abortCalls() === 1, 'opencode interrupt request');

    pipeline.pushEvent('session.execution.interrupted', { reason: 'user' });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 2, 'opencode second turn.started');
    pipeline.pushEvent('session.execution.succeeded');
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'opencode turn.started');
    pipeline.pushEvent('session.tool.called', {
      assistantMessageID: 'msg_fake_1',
      id: 'tool-opencode-hold',
      name: 'bash',
      input: { command: 'sleep 600' },
    });
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'tool.upsert').some((event) => event.toolCallId === 'tool-opencode-hold'),
      'opencode tool card',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(opencodeFireErrors(pipeline)).toEqual([]);

    pipeline.pushEvent('session.tool.success', {
      assistantMessageID: 'msg_fake_1',
      id: 'tool-opencode-hold',
      name: 'bash',
      content: [{ type: 'text', text: 'done' }],
      metadata: {},
    });
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'tool-opencode-hold' && event.status === 'completed',
        ),
      'opencode tool completed',
    );
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(opencodeFireErrors(pipeline)).toEqual([]);
    await advance(2_000);
    expect(opencodeFireErrors(pipeline)).toHaveLength(1);

    pipeline.pushEvent('session.execution.interrupted', { reason: 'user' });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：permission.asked 挂起期间不火灾，作答后 resume', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('wait for permission');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'opencode turn.started');
    pipeline.pushEvent('permission.asked', {
      id: 'perm-opencode-1',
      action: 'bash',
      resources: ['sleep 600'],
      save: [],
    });
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'permission.request').length === 1, 'opencode permission.request');

    await advance(3 * FIRE_WINDOW_MS);
    expect(opencodeFireErrors(pipeline)).toEqual([]);

    pipeline.driver.answerPermission('perm-opencode-1', 'once');
    expect(eventsOf(pipeline.driver.events, 'permission.resolved')).toHaveLength(1);
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(opencodeFireErrors(pipeline)).toEqual([]);
    await advance(2_000);
    expect(opencodeFireErrors(pipeline)).toHaveLength(1);

    pipeline.pushEvent('session.execution.interrupted', { reason: 'user' });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：宽限期满 → 强杀错误；host exit 是唯一收尾点，旧代帧不改终态', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'opencode turn.started');
    // 先投一帧旧代事件并让它被消费（id 固定），供 exit 前的重放去重断言使用。
    pipeline.http.push({
      id: 'opencode-old-gen-1',
      created: Date.now(),
      type: 'session.text.delta',
      data: { sessionID: 'ses_public_pipeline', assistantMessageID: 'msg_fake_1', ordinal: 0, delta: 'old' },
    });
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'text.delta').length === 1, 'opencode old-gen delta');

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(opencodeFireErrors(pipeline)).toHaveLength(1);
    await pumpUntil(() => pipeline.abortCalls() === 1, 'opencode interrupt request');
    // kill 计时器到点（同步推进，不跑宏任务 —— host exit 尚未派发）。
    vi.advanceTimersByTime(KILL_GRACE_MS);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'client', transient: true });
    expect(pipeline.host.running).toBe(false);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(0);

    // 旧代重放帧（同一 SSE id，内容换成终态）：hub 按 id 去重丢弃，不得提前收尾。
    pipeline.http.push({
      id: 'opencode-old-gen-1',
      created: Date.now(),
      type: 'session.execution.succeeded',
      data: { sessionID: 'ses_public_pipeline' },
    });
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(0);

    // 假 server 进程真正退出 → handleHostExit 收尾（唯一收尾点）。
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length > 0, 'opencode turn.ended after exit');
    await prompt;
    await pipeline.driver.settleChanges();
    const ends = eventsOf(pipeline.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
    const exited = watchdogErrorsOf(pipeline.driver.events, 'server-exited');
    expect(exited).toHaveLength(1);
    expect(exited[0]).toMatchObject({ source: 'engine', transient: true });

    // exit 后连接已断：新的迟到终态帧不得再产终态。
    pipeline.pushEvent('session.execution.succeeded');
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('dispose while running');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'opencode turn.started');
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated')).toEqual([]);
  });
});

// ---------------------------------------------------------------- codex

function codexPipeline(options: { ignoreInterrupt?: boolean; ignoreSigterm?: boolean } = {}): Promise<CodexWatchdogPipeline> {
  return createCodexWatchdogPipeline({
    cwd,
    fakeDir: join(cwd, '..', 'codex-watchdog-fake'),
    ...options,
  }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

describe('codex 看门狗接线（假时钟，真实 app-server 子进程）', () => {
  it('fire：静默超时 → 一次错误 + 一次 turn/interrupt；interrupted 终态后恰好一次 turn.ended', async () => {
    const pipeline = await codexPipeline();
    const prompt = pipeline.prompt('hang this turn');
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'turn.started').length === 1 &&
        pipeline.frames('turn/start').length === 1,
      'codex turn/start',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    const fired = watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ source: 'client', transient: true });
    await pumpUntil(() => pipeline.frames('turn/interrupt').length === 1, 'codex turn/interrupt');

    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'codex turn.ended');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'interrupted' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'turn.started').length === 2 &&
        pipeline.frames('turn/start').length === 2,
      'codex second turn/start',
    );
    pipeline.fake.finishTurn();
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：commandExecution 在途期间不火灾，item/completed 结算后按剩余窗口重排', async () => {
    const pipeline = await codexPipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'turn.started').length === 1 && pipeline.frames('turn/start').length === 1,
      'codex turn/start',
    );
    pipeline.emit('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'commandExecution', id: 'exec-hold-1', command: 'sleep 600', status: 'inProgress' },
    });
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'exec-hold-1' && event.status === 'in_progress',
        ),
      'codex tool card in_progress',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);

    pipeline.emit('item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'commandExecution', id: 'exec-hold-1', command: 'sleep 600', status: 'completed' },
    });
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'exec-hold-1' && event.status === 'completed',
        ),
      'codex tool card completed',
    );
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);
    await advance(2_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toHaveLength(1);

    await pumpUntil(() => pipeline.frames('turn/interrupt').length === 1, 'codex turn/interrupt');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'codex turn.ended');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：ignored interrupt/SIGTERM → 强杀错误；进程 exit 是唯一收尾点，恰好一次 error 终态', async () => {
    const pipeline = await codexPipeline({ ignoreInterrupt: true, ignoreSigterm: true });
    const prompt = pipeline.prompt('engine is wedged');
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'turn.started').length === 1 && pipeline.frames('turn/start').length === 1,
      'codex turn/start',
    );
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toHaveLength(1);
    await pumpUntil(() => pipeline.frames('turn/interrupt').length === 1, 'codex turn/interrupt');

    // kill 计时器到点（SIGTERM 被忽略、exit 尚未发生；SIGKILL 升级计时尚在窗口外）。
    await advance(KILL_GRACE_MS);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'client', transient: true });
    // kill 只是派单：exit 之前不得有终态（契约 303）。
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(0);

    // killTree 宽限到期升级 SIGKILL（SIGTERM 按 ignoreSigterm 被忽略，exit 尚未发生）。
    await advance(KILL_TREE_ESCALATION_MS + 1_000);
    // 先明确等子进程真的退出（真实 macrotask 短轮询，不推进假时钟），再断言收尾：
    // 负载下 SIGKILL 投递/回收可能晚于假时钟推进，靠时间窗口猜 exit 会假红。
    const exit = await pipeline.fake.waitForExit();
    if (process.platform !== 'win32') expect(exit.signal).toBe('SIGKILL');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'codex turn.ended after exit');
    await prompt;
    await pipeline.driver.settleChanges();
    const ends = eventsOf(pipeline.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
    expect(
      eventsOf(pipeline.driver.events, 'session.status').filter(
        (event) => event.status === 'error' && event.detail === 'engine-exited',
      ),
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- claude

function claudePipeline(
  fakeOptions: NonNullable<Parameters<typeof createClaudeWatchdogPipeline>[0]['fakeOptions']>,
): Promise<ClaudeWatchdogPipeline> {
  return createClaudeWatchdogPipeline({ cwd, fakeOptions }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

describe('claude 看门狗接线（假时钟，真实 stream-json 子进程）', () => {
  it('fire：静默超时 → 一次错误 + 一次 interrupt；result 后恰好一次 turn.ended', async () => {
    const pipeline = await claudePipeline({ holdTurnUntilSteer: true });
    const prompt = pipeline.prompt('hang this turn');
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'text.delta').length === 1,
      'claude assistant text (fake CLI alive)',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    const fired = watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout');
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ source: 'client', transient: true });
    await pumpUntil(() => pipeline.interrupts() === 1, 'claude interrupt control frame');

    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'claude turn.ended');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：can_use_tool 挂起期间不火灾，作答后 resume 重新计时', async () => {
    const pipeline = await claudePipeline({ holdTurnUntilSteer: true, permissionTool: 'Bash' });
    const prompt = pipeline.prompt('wait for permission');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'permission.request').length === 1, 'claude permission.request');
    const request = eventsOf(pipeline.driver.events, 'permission.request')[0]!;
    expect(request.isQuestion).toBe(false);

    await advance(3 * FIRE_WINDOW_MS);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);

    pipeline.driver.answerPermission(request.requestId, 'allow_once');
    expect(eventsOf(pipeline.driver.events, 'permission.resolved')).toHaveLength(1);
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toEqual([]);
    await advance(2_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toHaveLength(1);

    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'claude turn.ended');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：interrupt/SIGTERM 均无效 → 强杀错误；进程 exit 是唯一收尾点，恰好一次 error 终态', async () => {
    const pipeline = await claudePipeline({
      holdTurnUntilSteer: true,
      ignoreInterrupt: true,
      ignoreSigterm: true,
    });
    const prompt = pipeline.prompt('engine is wedged');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'text.delta').length === 1, 'claude fake CLI alive');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrorsOf(pipeline.driver.events, 'watchdog-idle-timeout')).toHaveLength(1);
    await pumpUntil(() => pipeline.interrupts() === 1, 'claude interrupt control frame');

    vi.advanceTimersByTime(KILL_GRACE_MS);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'watchdog-kill-escalated');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'client', transient: true });
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(0);

    await advance(4_000);
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'claude turn.ended after exit');
    await prompt;
    await pipeline.driver.settleChanges();
    const ends = eventsOf(pipeline.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ stopReason: 'error' });
  });
});

// ---------------------------------------------------------------- antigravity

function antigravityPipeline(options: {
  promptHandler: string;
  responseHandler?: string;
}): Promise<AntigravityWatchdogPipeline> {
  return createAntigravityWatchdogPipeline({ cwd, ...options }).then((pipeline) => {
    pipelines.push(pipeline);
    return pipeline;
  });
}

/** 假 ACP agent 的 `session/cancel` 入站请求（fire 的「恰好一次中断」证据）。 */
function antigravityCancels(pipeline: AntigravityWatchdogPipeline): Array<Record<string, unknown>> {
  return pipeline.requests().filter((request) => request.method === 'session/cancel');
}

const AGY_CANCEL_ENDS_TURN = `
  if (message.method === 'session/cancel') {
    result(message.id, {});
    if (lastPromptId) result(lastPromptId, { stopReason: 'cancelled' });
  }
`;

describe('antigravity 看门狗接线（假时钟，真实 ACP fake agent）', () => {
  it('fire：静默超时 → 一次公告 + 一次 session/cancel；取消应答后恰好一次 turn.ended', async () => {
    const pipeline = await antigravityPipeline({
      promptHandler: `const myId = message.id; update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });`,
      responseHandler: AGY_CANCEL_ENDS_TURN,
    });
    const prompt = pipeline.prompt('hang this turn');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.started').length === 1, 'agy turn.started');
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'text.delta').some((event) => event.text === 'working'),
      'agy assistant frame (agent alive)',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    const notices = eventsOf(pipeline.driver.events, 'system.notice').filter((event) =>
      /无进展|no progress/i.test(event.text),
    );
    expect(notices).toHaveLength(1);
    await pumpUntil(() => antigravityCancels(pipeline).length === 1, 'agy session/cancel');

    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('hold：tool_call 在途期间不火灾，完成帧结算后按剩余窗口重排', async () => {
    const releasePath = join(cwd, '.agy-hold-release');
    const pipeline = await antigravityPipeline({
      promptHandler: `
        const myId = message.id;
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-agy-hold',
          title: 'Bash',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'sleep 600' },
        });
        const release = ${JSON.stringify(releasePath)};
        const timer = setInterval(() => {
          if (!fs.existsSync(release)) return;
          clearInterval(timer);
          update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-agy-hold',
            status: 'completed',
            rawOutput: { output: 'done' },
          });
        }, 1);
        timer.unref?.();
        // 回合保持挂起，由看门狗/取消收尾。
      `,
      responseHandler: AGY_CANCEL_ENDS_TURN,
    });
    const prompt = pipeline.prompt('long foreground tool');
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'tool-agy-hold' && event.status === 'in_progress',
        ),
      'agy tool in_progress',
    );

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);

    writeFileSync(releasePath, '1', 'utf8');
    await pumpUntil(
      () =>
        eventsOf(pipeline.driver.events, 'tool.upsert').some(
          (event) => event.toolCallId === 'tool-agy-hold' && event.status === 'completed',
        ),
      'agy tool completed',
    );
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);
    await advance(2_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);
    await pumpUntil(() => antigravityCancels(pipeline).length === 1, 'agy session/cancel');

    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：request_permission 挂起期间不火灾，作答后 resume 重新计时', async () => {
    const pipeline = await antigravityPipeline({
      promptHandler: `
        const myId = message.id;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
        send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'session/request_permission',
          params: {
            sessionId: state.sessionId,
            toolCall: { toolCallId: 'tool-agy-perm', title: 'Bash', kind: 'execute', status: 'pending' },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
      `,
      responseHandler: AGY_CANCEL_ENDS_TURN,
    });
    const prompt = pipeline.prompt('wait for permission');
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'permission.request').length === 1, 'agy permission.request');
    const request = eventsOf(pipeline.driver.events, 'permission.request')[0]!;

    await advance(3 * FIRE_WINDOW_MS);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);

    pipeline.driver.answerPermission(request.requestId, 'allow');
    expect(eventsOf(pipeline.driver.events, 'permission.resolved')).toHaveLength(1);
    await advance(FIRE_WINDOW_MS - 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toEqual([]);
    await advance(2_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);

    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'agy turn.ended');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：宽限期满 → 一次强杀错误（antigravity-watchdog）+ 一次 error 终态', async () => {
    const pipeline = await antigravityPipeline({
      promptHandler: `const myId = message.id; update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });`,
    });
    const prompt = pipeline.prompt('engine is wedged');
    await pumpUntil(
      () => eventsOf(pipeline.driver.events, 'text.delta').some((event) => event.text === 'working'),
      'agy assistant frame (agent alive)',
    );
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'system.notice').filter((event) => /无进展|no progress/i.test(event.text)),
    ).toHaveLength(1);
    await pumpUntil(() => antigravityCancels(pipeline).length === 1, 'agy session/cancel');

    await advance(KILL_GRACE_MS + 1_000);
    const kills = watchdogErrorsOf(pipeline.driver.events, 'antigravity-watchdog');
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({ source: 'provider', transient: true });
    await pumpUntil(() => eventsOf(pipeline.driver.events, 'turn.ended').length === 1, 'agy turn.ended');
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'error' });
  });
});
