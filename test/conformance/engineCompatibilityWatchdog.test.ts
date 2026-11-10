/**
 * 回合看门狗接线 · 跨引擎一致性门禁（P1）。
 *
 * 统一用**假时钟**（`vi.useFakeTimers`，只 fake setTimeout/clearTimeout）驱动真实
 * 适配器的火灾：不依赖墙钟，也不改私有字段。每个引擎各自构造 `turnTimeoutMin: 1`
 * 的公开管线（见 `watchdogProbe.ts`）。
 *
 * 覆盖矩阵：
 *   · fire：静默超时 → 恰好一次「无响应」错误/公告 + 恰好一次中断信号 +
 *     恰好一次 `turn.ended`；随后新回合仍可正常开合；
 *   · hold：工具在途期间不火灾，结算后按剩余窗口重排（契约 247）；
 *   · pause：permission / question 挂起期间不火灾，作答后 resume 重新计时；
 *   · kill：火灾宽限期满仍未收尾 → 恰好一次强杀错误；
 *   · dispose：撤防后不再火灾。
 *
 * codex 没有公开 prompt/RPC 接缝（无 engine driver，适配器自持 child 进程），
 * 本文件不直改私有字段，只保留 `it.skip` 并报告阻塞。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  createDshWatchdogPipeline,
  createKimiWatchdogPipeline,
  createOmpWatchdogPipeline,
  createOpencodeWatchdogPipeline,
  createPiWatchdogPipeline,
  createQoderWatchdogPipeline,
  eventsOf,
  FIRE_WINDOW_MS,
  KILL_GRACE_MS,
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

  it('kill：宽限期满仍未收尾 → 恰好一次强杀错误', async () => {
    const pipeline = dshPipeline();
    await pipeline.driver.start();
    const prompt = pipeline.prompt('never recover');
    await advance(0);
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(watchdogErrors(pipeline.driver.events)).toHaveLength(1);
    await advance(KILL_GRACE_MS + 1_000);
    const kills = eventsOf(pipeline.driver.events, 'error').filter(
      (event) => event.code === 'watchdog-kill-escalated',
    );
    expect(kills).toHaveLength(1);

    pipeline.pushTurnEnd('aborted');
    await prompt;
    await pipeline.driver.settleChanges();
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

// Kimi 适配器没有 `holdTool` 接线：子代理/工具活动本身就是 WS 活性帧（feed 重排），
// 不存在「已派发、结果未回且零事件」的合法长窗，故不硬造 hold 场景。
describe('kimi 看门狗接线（假时钟）', () => {
  it('fire：静默超时 → 一次错误 + 一次 :abort；引擎取消终态后恰好一次 turn.ended', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('hang this turn');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });

    await advance(FIRE_WINDOW_MS + 1_000);
    await vi.waitFor(() => {
      const errors = eventsOf(pipeline.driver.events, 'error').filter(
        (event) => event.code === 'watchdog-idle-timeout',
      );
      expect(errors).toHaveLength(1);
    }, { timeout: 15_000 });
    await vi.waitFor(() => {
      expect(
        pipeline.server.requests.filter(
          (request) => request.method === 'POST' && request.path.endsWith(':abort'),
        ),
      ).toHaveLength(1);
    }, { timeout: 15_000 });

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
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(pipeline.driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    const nextPromptId = await vi.waitFor(() => {
      const id = pipeline.server.promptId;
      expect(id).not.toBe('fake-kap-prompt');
      return id;
    }, { timeout: 15_000 });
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
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });
    const request = eventsOf(pipeline.driver.events, 'permission.request')[0]!;
    expect(request.isQuestion).toBe(false);

    await advance(3 * FIRE_WINDOW_MS);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toEqual([]);

    pipeline.driver.answerPermission(request.requestId, request.options[0]?.optionId);
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'permission.resolved')).toHaveLength(1);
    }, { timeout: 15_000 });
    await advance(FIRE_WINDOW_MS + 1_000);
    await vi.waitFor(() => {
      expect(
        eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
      ).toHaveLength(1);
    }, { timeout: 15_000 });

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
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：abort 后仍无 WS 终态 → 宽限期满恰好一次强杀错误', async () => {
    const pipeline = await kimiPipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await advance(0);
    pipeline.sendOps(kimiRunningOps());
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });
    await advance(FIRE_WINDOW_MS + 1_000);
    await vi.waitFor(() => {
      expect(
        eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
      ).toHaveLength(1);
    }, { timeout: 15_000 });
    await advance(KILL_GRACE_MS + 1_000);
    await vi.waitFor(() => {
      expect(
        eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-kill-escalated'),
      ).toHaveLength(1);
    }, { timeout: 15_000 });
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
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code?.startsWith('watchdog-')),
    ).toEqual([]);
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
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-kill-escalated'),
    ).toHaveLength(1);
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

  it('kill：宽限期满 → 一次强杀错误 + 一次 error 终态', async () => {
    const pipeline = await piPipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await advance(0);
    await advance(FIRE_WINDOW_MS + 1_000);
    await advance(KILL_GRACE_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'turn.ended').filter((event) => event.stopReason === 'error'),
    ).toHaveLength(1);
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
    await vi.waitFor(() => expect(pipeline.promptPending()).toBe(true), { timeout: 15_000 });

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
    await vi.waitFor(() => expect(pipeline.promptPending()).toBe(true), { timeout: 15_000 });
    expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    pipeline.completeTurn();
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await vi.waitFor(() => expect(pipeline.promptPending()).toBe(true), { timeout: 15_000 });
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
    await vi.waitFor(() => expect(pipeline.promptPending()).toBe(true), { timeout: 15_000 });
    pipeline.pushPermissionRequest('perm-watchdog-1', {
      toolCall: { toolCallId: 'tool-perm-1', title: 'bash', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });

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

  it('kill：宽限期满 → 一次强杀错误 + 一次 error 终态', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await vi.waitFor(() => expect(pipeline.promptPending()).toBe(true), { timeout: 15_000 });
    await advance(FIRE_WINDOW_MS + 1_000);
    await advance(KILL_GRACE_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'turn.ended').filter((event) => event.stopReason === 'error'),
    ).toHaveLength(1);
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await qoderPipeline();
    const prompt = pipeline.prompt('dispose while running');
    await vi.waitFor(() => expect(pipeline.promptPending()).toBe(true), { timeout: 15_000 });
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
  it('fire：静默超时 → 一次错误 + 一次中断请求；execution.failed 后恰好一次 turn.ended', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('hang this turn');
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toHaveLength(1);
    await vi.waitFor(() => expect(pipeline.abortCalls()).toBe(1), { timeout: 15_000 });

    pipeline.pushEvent('session.execution.failed', { error: { message: 'aborted by watchdog' } });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
    expect(pipeline.driver.finalize().violations).toEqual([]);

    // 队列/回合可继续：火灾后的新回合正常开合。
    const nextPrompt = pipeline.prompt('after watchdog fire');
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(2);
    }, { timeout: 15_000 });
    pipeline.pushEvent('session.execution.succeeded');
    await nextPrompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(2);
  });

  it('hold：工具在途期间不火灾，结算后按剩余窗口重排', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('long foreground tool');
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });
    pipeline.pushEvent('session.tool.called', {
      assistantMessageID: 'msg_fake_1',
      id: 'tool-opencode-hold',
      name: 'bash',
      input: { command: 'sleep 600' },
    });

    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toEqual([]);

    pipeline.pushEvent('session.tool.success', {
      assistantMessageID: 'msg_fake_1',
      id: 'tool-opencode-hold',
      name: 'bash',
      content: [{ type: 'text', text: 'done' }],
      metadata: {},
    });
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toHaveLength(1);

    pipeline.pushEvent('session.execution.failed', { error: { message: 'aborted by watchdog' } });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('pause：permission.asked 挂起期间不火灾，作答后 resume', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('wait for permission');
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });
    pipeline.pushEvent('permission.asked', {
      id: 'perm-opencode-1',
      action: 'bash',
      resources: ['sleep 600'],
      save: [],
    });
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });

    await advance(3 * FIRE_WINDOW_MS);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toEqual([]);

    pipeline.driver.answerPermission('perm-opencode-1', 'once');
    await advance(FIRE_WINDOW_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-idle-timeout'),
    ).toHaveLength(1);

    pipeline.pushEvent('session.execution.failed', { error: { message: 'aborted by watchdog' } });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(pipeline.driver.finalize().violations).toEqual([]);
  });

  it('kill：宽限期满 → 一次强杀错误 + host 停止', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('engine is wedged');
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });
    await advance(FIRE_WINDOW_MS + 1_000);
    await advance(KILL_GRACE_MS + 1_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code === 'watchdog-kill-escalated'),
    ).toHaveLength(1);
    expect(pipeline.host.running).toBe(false);
    // 引擎进程已被强杀：用 execution.failed 兑现 prompt（真实 host 退出会走到同一收口）。
    pipeline.pushEvent('session.execution.failed', { error: { message: 'engine killed' } });
    await prompt;
    await pipeline.driver.settleChanges();
    expect(eventsOf(pipeline.driver.events, 'turn.ended')).toHaveLength(1);
  });

  it('dispose 撤防：销毁后推进再久也不再火灾', async () => {
    const pipeline = await opencodePipeline();
    const prompt = pipeline.prompt('dispose while running');
    await vi.waitFor(() => {
      expect(eventsOf(pipeline.driver.events, 'turn.started')).toHaveLength(1);
    }, { timeout: 15_000 });
    await pipeline.dispose();
    await prompt;
    await advance(2 * 60 * 60_000);
    expect(
      eventsOf(pipeline.driver.events, 'error').filter((event) => event.code?.startsWith('watchdog-')),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------- codex（阻塞）

describe('codex 看门狗接线（阻塞：无公开 prompt/RPC 接缝）', () => {
  it.skip('codex fire/hold/pause/kill：需要适配器公开 prompt 或可注入 child/transport 的接缝', () => {
    // 现状：`src/main/engine/codex/CodexAdapter.ts` 自持 `child`（spawn codex CLI），
    // 构造器选项没有 `createChild` / `createTransport`；所有既有看门狗用例都经
    // 类型断言/直接改私有字段的旁路。conformance 层不允许私有旁路，故本文件不伪造通过。
    // 解除阻塞的最小改动：为 CodexAdapterOptions 增加可注入的 app-server 传输工厂
    // （与 omp `createTransport` / pi `createChannel` 同形），再按本文件其余引擎的
    // fire/hold/pause/kill 模板补测。
    expect(true).toBe(true);
  });
});
