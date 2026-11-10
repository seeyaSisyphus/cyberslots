/**
 * 三引擎「断线重连 / 重复帧 / 乱序帧 / 旧代迟到帧」确定性韧性门禁。
 *
 * 与 engineCompatibilityFaults 的分工：那边只覆盖**缺失终态**；本文件覆盖
 * **传输层重复与乱序**。所有场景都经真实适配器公开面 + 真实
 * `foldMessages` → `ChangeTracker` → `toRemoteMessages`，并用
 * `EngineInvariantMonitor.finalize()` 收口（不允许 open turn / 悬挂工具 / 负计数）。
 *
 * kimi 的重连走真实 HTTP + WebSocket：本文件用新的 `SwitchableKimiKapHost`
 * （见 helpers/engineCompatibility/resilience.ts）把适配器在重连时切到另一个 fake
 * server 实例，从而真实验证「旧连接断开 → 重新握手 → subscribe_v2 携游标 → reset
 * + ops 续订」；dsh / omp 的传输没有连接级重连（dsh 靠 follow seq、omp 靠 prompt
 * 收据），按各自协议能力只注入重复/乱序/迟到帧。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

const electronState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => electronState.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logDir: () => electronState.userData,
  writeRendererLogs: vi.fn(),
  writeMobileLogs: vi.fn(),
  setLogRetentionDays: vi.fn(),
  sweepOldShards: vi.fn(),
  initLogger: vi.fn(),
}));

vi.mock('../../src/main/engine/dsh/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/protocol')>();
  return { ...actual, dshRpc: vi.fn() };
});

vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import { dshRpc, type DshRpcCall } from '../../src/main/engine/dsh/protocol';
import { promptResultOk } from '../../src/main/engine/omp/fixtures/rpcSamples';
import type {
  TranscriptOp,
  TranscriptStepState,
  TranscriptTurnState,
} from '../../src/main/engine/kimi/kapTranscriptTypes';
import type { EngineTestDriver } from '../helpers/engineCompatibility/driver';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import type { EngineInvariantReport } from '../helpers/engineCompatibility/invariantMonitor';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import {
  FAKE_KAP_PROMPT_ID,
  waitUntil,
  withDeadline,
} from '../helpers/engineCompatibility/kimiDriver';
import {
  kimiRunningMeta,
  kimiSnapshot,
  startKimiResilienceRig,
  type KimiResilienceRig,
} from '../helpers/engineCompatibility/resilience';

const roots: string[] = [];
const dshDrivers: DshTestDriver[] = [];
const ompHarnesses: OmpTestHarness[] = [];
const kimiRigs: KimiResilienceRig[] = [];
let root = '';

const DSH_SESSION_ID = 'dsh-resilience-session';
const TURN_ID = 't1';
const STEP_ID = 't1.0';
const TEXT_FRAME_ID = 't1.0.f1';
const TOOL_FRAME_ID = 't1.0.f2';
const TOOL_CALL_ID = 'tool-1';
const STARTED_AT = '2099-01-01T00:00:00.000Z';
const ENDED_AT = '2099-01-01T00:00:01.000Z';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-engine-resilience-'));
  roots.push(root);
  electronState.userData = join(root, 'user-data');
  mkdirSync(electronState.userData, { recursive: true });
  mkdirSync(join(electronState.userData, 'logs'), { recursive: true });

  vi.mocked(dshRpc).mockReset();
  vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint): Promise<DshRpcCall> => {
    switch (endpoint) {
      case 'session/create':
        return { ok: true, value: { sessionId: DSH_SESSION_ID } };
      case 'session/modelCatalog':
        return { ok: true, value: { groups: [] } };
      case 'agentPresets/list':
        return { ok: true, value: { presets: [] } };
      case 'commands/execute':
        return { ok: true, value: { result: { kind: 'success', text: 'ok' } } };
      case 'commands/list':
      case 'pluginManager/listBundles':
        return { ok: true, value: [] };
      default:
        return { ok: true, value: undefined };
    }
  });
});

afterEach(async () => {
  for (const driver of dshDrivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 清理失败不改变断言结论
    }
    driver.host.stop();
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  for (const harness of ompHarnesses.splice(0)) {
    try {
      await harness.driver.dispose();
    } catch {
      // 同上
    }
    try {
      await harness.driver.settleChanges();
    } catch {
      // 同上
    }
  }
  for (const rig of kimiRigs.splice(0)) {
    try {
      await rig.teardown();
    } catch {
      // 同上
    }
  }
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.mocked(dshRpc).mockReset();
});

// --------------------------------------------------------------- 断言小工具

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

function textOf(messages: readonly UnifiedMessage[]): string {
  return messages
    .filter((message): message is Extract<UnifiedMessage, { kind: 'text' }> => message.kind === 'text')
    .map((message) => message.text)
    .join('');
}

function toolCards(messages: readonly UnifiedMessage[], toolCallId: string): Extract<
  UnifiedMessage,
  { kind: 'tool_call' }
>[] {
  return messages.filter(
    (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
      message.kind === 'tool_call' && message.toolCallId === toolCallId,
  );
}

/** 真实 `toRemoteMessages` 投影：正文与工具卡必须与本地折叠逐条同源，且不重复。 */
function assertRemoteParity(driver: EngineTestDriver): void {
  const remote = driver.remoteMessages;
  const remoteText = remote
    .filter((message): message is Extract<(typeof remote)[number], { kind: 'text' }> => message.kind === 'text')
    .map((message) => message.text)
    .join('');
  expect(remoteText).toBe(textOf(driver.messages));
  for (const card of driver.messages) {
    if (card.kind !== 'tool_call') continue;
    const projected = remote.filter(
      (message) => message.kind === 'tool_call' && message.id === card.id,
    );
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ status: card.status });
  }
}

function assertClean(driver: EngineTestDriver, report: EngineInvariantReport): void {
  assertRemoteParity(driver);
  expect(report.violations).toEqual([]);
  expect(report.openTurns).toEqual([]);
  expect(report.activeRetries).toEqual([]);
  expect(report.unsettledPermissions).toEqual([]);
  // 本文件场景都不涉及后台任务：计数必须精确归零（负数是账本回滚错误，
  // 正数是悬挂/未结算）。
  expect(report.background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });
  expect(report.ok).toBe(true);
}

// --------------------------------------------------------------- kimi 构造器

function kimiTurn(state: TranscriptTurnState): TranscriptOp {
  return {
    op: 'turn.upsert',
    turn: {
      kind: 'turn',
      turnId: TURN_ID,
      triggerPromptId: FAKE_KAP_PROMPT_ID,
      ordinal: 1,
      state,
      origin: { kind: 'user' },
      steps: [],
      startedAt: STARTED_AT,
      ...(state === 'running' || state === 'queued' ? {} : { endedAt: ENDED_AT }),
    },
  };
}

function kimiStep(state: TranscriptStepState): TranscriptOp {
  return {
    op: 'step.upsert',
    turnId: TURN_ID,
    step: { kind: 'step', stepId: STEP_ID, turnId: TURN_ID, ordinal: 0, state, frames: [] },
  };
}

function kimiTextOp(text: string, frameId = TEXT_FRAME_ID): TranscriptOp {
  return {
    op: 'frame.upsert',
    turnId: TURN_ID,
    stepId: STEP_ID,
    frame: { kind: 'text', frameId, text, role: 'assistant' },
  };
}

function kimiToolOp(state: 'running' | 'done', output?: string, frameId = TOOL_FRAME_ID): TranscriptOp {
  return {
    op: 'frame.upsert',
    turnId: TURN_ID,
    stepId: STEP_ID,
    frame: {
      kind: 'tool',
      frameId,
      toolCallId: TOOL_CALL_ID,
      name: 'read',
      state,
      ...(state === 'running'
        ? { input: { path: 'src/a.ts' }, display: { kind: 'read', title: 'src/a.ts' } }
        : { output }),
    },
  };
}

function kimiRunningOps(text: string): TranscriptOp[] {
  return [kimiTurn('running'), kimiStep('running'), kimiTextOp(text)];
}

function kimiCompletedOps(): TranscriptOp[] {
  return [kimiStep('completed'), kimiTurn('completed')];
}

async function startKimiRig(): Promise<KimiResilienceRig> {
  const cwd = join(root, `kimi-${kimiRigs.length}`);
  mkdirSync(cwd, { recursive: true });
  const rig = await startKimiResilienceRig({ cwd });
  kimiRigs.push(rig);
  await rig.start();
  await rig.server.waitForSubscription();
  rig.server.sendReset({ seq: 1 });
  return rig;
}

// --------------------------------------------------------------- dsh 构造器

function makeDshDriver(): DshTestDriver {
  const cwd = join(root, `dsh-${dshDrivers.length}`);
  mkdirSync(cwd, { recursive: true });
  const driver = new DshTestDriver({ sessionId: DSH_SESSION_ID, cwd });
  dshDrivers.push(driver);
  return driver;
}

function dshTextFrame(
  text: string,
  over: { attemptId?: string; revision?: number; index?: number; time?: number } = {},
): Record<string, unknown> {
  return {
    type: 'assistant-stream',
    frame: {
      type: 'chunk',
      attemptId: over.attemptId ?? 'a1',
      revision: over.revision ?? 2,
      index: over.index ?? 0,
      time: over.time ?? 2,
      chunk: { type: 'text-delta', text },
    },
  };
}

function dshUsageFrame(input: number, output: number): Record<string, unknown> {
  return {
    type: 'assistant-stream',
    frame: {
      type: 'chunk',
      attemptId: 'a1',
      revision: 2,
      index: 3,
      time: 5,
      chunk: {
        type: 'usage',
        usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      },
    },
  };
}

function dshToolCall(seq: number, callId = TOOL_CALL_ID): Record<string, unknown> {
  return {
    type: 'event',
    event: {
      type: 'tool/call',
      seq,
      time: seq,
      data: {
        turn: 1,
        step: 1,
        callId,
        name: 'bash',
        arguments: JSON.stringify({ command: 'printf hi' }),
      },
    },
  };
}

function dshToolResult(seq: number, text: string, callId = TOOL_CALL_ID): Record<string, unknown> {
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
          id: `result-${callId}`,
          role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          content: [{ type: 'text', text }],
        },
      },
    },
  };
}

async function waitDshTurnStarted(driver: DshTestDriver): Promise<void> {
  await waitUntil(
    () => driver.events.some((event) => event.type === 'turn.started'),
    'dsh turn.started',
  );
}

// --------------------------------------------------------------- omp 构造器

function makeOmpHarness(options: { autoCompletePrompts?: boolean } = {}): OmpTestHarness {
  const cwd = join(root, `omp-${ompHarnesses.length}`);
  const sessionDir = join(root, `omp-sessions-${ompHarnesses.length}`);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const harness = createOmpTestHarness({
    cwd,
    sessionDir,
    autoCompletePrompts: options.autoCompletePrompts ?? false,
  });
  ompHarnesses.push(harness);
  return harness;
}

function ompToolStart(callId = TOOL_CALL_ID): Record<string, unknown> {
  return {
    type: 'tool_execution_start',
    toolCallId: callId,
    toolName: 'bash',
    args: { command: 'printf hi' },
    intent: 'Run printf hi',
  };
}

function ompToolEnd(callId = TOOL_CALL_ID, text = 'hi'): Record<string, unknown> {
  return {
    type: 'tool_execution_end',
    toolCallId: callId,
    toolName: 'bash',
    isError: false,
    result: { content: [{ type: 'text', text }] },
  };
}

async function waitOmpAgentStart(harness: OmpTestHarness): Promise<void> {
  await vi.waitFor(
    () => expect(harness.fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true),
    { timeout: 15_000 },
  );
}

async function waitOmpPromptId(harness: OmpTestHarness): Promise<string> {
  await vi.waitFor(
    () => expect(harness.fake.requests.some((frame) => frame.type === 'prompt')).toBe(true),
    { timeout: 15_000 },
  );
  return String(harness.fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
}

async function settleQuietly(driver: { settleChanges(): Promise<void> }): Promise<void> {
  await driver.settleChanges();
}

describe('engine resilience — kimi', () => {
  it('断线重连：subscribe_v2 携游标，reset + ops 续订不得二次开卡/二次正文，恰好一条 turn.ended', async () => {
    const rig = await startKimiRig();
    const pending = rig.driver.prompt('kimi reconnect');
    pending.catch(() => undefined);
    await rig.server.waitForPrompt();
    rig.server.sendOps([...kimiRunningOps('hello'), kimiToolOp('running')], { seq: 2 });
    await waitUntil(() => textOf(rig.driver.messages) === 'hello', 'kimi live text');
    expect(textOf(rig.driver.messages)).toBe('hello');
    const firstServer = rig.server;

    const next = await rig.reconnect();
    await next.waitForSubscription();
    // 游标语义：重连订阅必须从当前 watermark（seq=2）续订，而不是从头重放。
    expect(next.subscribeRequests.at(-1)?.payload).toMatchObject({
      transcript_since: { main: 2 },
    });
    expect(firstServer.openClientCount).toBe(0);

    // 同代重连：服务端以 reset（当前活跃回合仍在跑）+ 游标后的 ops 重建投影。
    next.sendReset({ seq: 3, snapshot: kimiSnapshot(kimiRunningMeta(1)) });
    next.sendOps(
      [
        kimiTurn('running'),
        kimiStep('running'),
        kimiTextOp('hello world'),
        kimiToolOp('running'),
      ],
      { seq: 4 },
    );
    next.sendOps([kimiToolOp('done', 'tool output')], { seq: 5 });
    next.sendOps(kimiCompletedOps(), { seq: 6 });
    await withDeadline(pending, 'kimi reconnected turn', 20_000);
    await rig.driver.settleChanges();

    expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
    expect(textOf(rig.driver.messages)).toBe('hello world');
    const toolStarts = rig.driver.events.filter(
      (event) => event.type === 'tool.upsert' && event.toolCallId === TOOL_CALL_ID,
    );
    expect(toolStarts).toHaveLength(2); // running + terminal；重放的 running 不再开一次
    expect(toolCards(rig.driver.messages, TOOL_CALL_ID)).toHaveLength(1);
    expect(toolCards(rig.driver.messages, TOOL_CALL_ID)[0]?.status).toBe('completed');
    assertClean(rig.driver, rig.driver.finalize());
    expect(rig.driver.errors).toEqual([]);
  });

  it('重复 transcript op seq 连发两次 + 同内容新 seq：不重复正文/工具卡/终态', async () => {
    const rig = await startKimiRig();
    const pending = rig.driver.prompt('kimi duplicate ops');
    pending.catch(() => undefined);
    await rig.server.waitForPrompt();

    rig.server.sendOps([...kimiRunningOps('dup'), kimiToolOp('running')], { seq: 2 });
    await waitUntil(() => textOf(rig.driver.messages) === 'dup', 'kimi live text');
    const beforeDuplicate = rig.driver.events.length;
    const beforeMessages = JSON.stringify(rig.driver.messages);

    // 同一 seq 整批重放：store 按 watermark 整批丢弃。
    rig.server.sendOps([...kimiRunningOps('dup'), kimiToolOp('running')], { seq: 2 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.driver.events).toHaveLength(beforeDuplicate);
    expect(JSON.stringify(rig.driver.messages)).toBe(beforeMessages);

    // 同内容、新 seq：逐帧水位（frameEmitted / toolOpened / toolClosed）必须幂等。
    rig.server.sendOps([kimiTextOp('dup'), kimiToolOp('running')], { seq: 3 });
    rig.server.sendOps([kimiToolOp('done', 'tool output')], { seq: 4 });
    rig.server.sendOps([kimiToolOp('done', 'tool output')], { seq: 5 });
    rig.server.sendOps(kimiCompletedOps(), { seq: 6 });
    rig.server.sendOps(kimiCompletedOps(), { seq: 7 });
    await withDeadline(pending, 'kimi duplicate turn', 15_000);
    await rig.driver.settleChanges();

    expect(textOf(rig.driver.messages)).toBe('dup');
    expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
    expect(toolCards(rig.driver.messages, TOOL_CALL_ID)).toHaveLength(1);
    expect(toolCards(rig.driver.messages, TOOL_CALL_ID)[0]?.status).toBe('completed');
    assertClean(rig.driver, rig.driver.finalize());
    expect(rig.driver.errors).toEqual([]);
  });

  it('乱序帧：tool end 先于 tool start、turn.ended 后迟到 delta 都不得复活回合/工具', async () => {
    const rig = await startKimiRig();
    const pending = rig.driver.prompt('kimi out of order');
    pending.catch(() => undefined);
    await rig.server.waitForPrompt();

    rig.server.sendOps([kimiTurn('running'), kimiStep('running')], { seq: 2 });
    // 终态先到：工具已关闭。
    rig.server.sendOps([kimiToolOp('done', 'tool output')], { seq: 3 });
    await waitUntil(
      () =>
        rig.driver.events.some(
          (event) => event.type === 'tool.upsert' && event.toolCallId === TOOL_CALL_ID,
        ),
      'kimi tool terminal',
    );
    // 中期帧迟到（同一 toolCallId、不同 frameId）：不得重新打开已结算的卡。
    rig.server.sendOps([kimiToolOp('running', undefined, 't1.0.f2.late')], { seq: 4 });
    rig.server.sendOps(kimiCompletedOps(), { seq: 5 });
    // 回合终态之后的迟到正文：不得复活回合或污染下一条消息。
    rig.server.sendOps([kimiTextOp('late text', 't1.0.late')], { seq: 6 });
    await withDeadline(pending, 'kimi out-of-order turn', 15_000);
    await rig.driver.settleChanges();

    const toolStarts = rig.driver.events.filter(
      (event) => event.type === 'tool.upsert' && event.toolCallId === TOOL_CALL_ID,
    );
    expect(toolStarts.map((event) => (event.type === 'tool.upsert' ? event.status : ''))).toEqual([
      'completed',
    ]);
    expect(textOf(rig.driver.messages)).toBe('');
    expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
    assertClean(rig.driver, rig.driver.finalize());
    expect(rig.driver.errors).toEqual([]);
  });

  it('旧代迟到帧：reset 后旧 seq 帧整批丢弃，不二次开卡/二次正文', async () => {
    const rig = await startKimiRig();
    const pending = rig.driver.prompt('kimi old generation');
    pending.catch(() => undefined);
    await rig.server.waitForPrompt();
    rig.server.sendOps([...kimiRunningOps('live text'), kimiToolOp('running')], { seq: 2 });
    await waitUntil(() => textOf(rig.driver.messages) === 'live text', 'kimi live text');

    // reset 把 watermark 推到 3；旧代 seq=2 的帧（含不同正文）必须整批丢弃。
    // 注意 seq 必须连续：跳号会触发 catchup/resync 的合法 notice，污染事件基线。
    rig.server.sendReset({ seq: 3, snapshot: kimiSnapshot(kimiRunningMeta(1)) });
    // 用一条**新 seq 的新帧**确认 reset 已经处理完（WS 消息按序；这是确定性同步点，
    // 不靠固定 sleep），再捕获基线。
    rig.server.sendOps([kimiTextOp('sync', 't1.0.sync')], { seq: 4 });
    await waitUntil(() => textOf(rig.driver.messages) === 'live textsync', 'kimi reset settled');
    const beforeOld = rig.driver.events.length;
    const beforeOldMessages = JSON.stringify(rig.driver.messages);
    rig.server.sendOps([kimiTextOp('POISON'), kimiToolOp('running')], { seq: 2 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(rig.driver.events).toHaveLength(beforeOld);
    expect(JSON.stringify(rig.driver.messages)).toBe(beforeOldMessages);

    rig.server.sendOps([kimiToolOp('done', 'tool output')], { seq: 5 });
    rig.server.sendOps([kimiTurn('running'), kimiStep('running')], { seq: 6 });
    rig.server.sendOps(kimiCompletedOps(), { seq: 7 });
    await withDeadline(pending, 'kimi old-generation turn', 15_000);
    await rig.driver.settleChanges();

    expect(textOf(rig.driver.messages)).toBe('live textsync');
    expect(textOf(rig.driver.messages)).not.toContain('POISON');
    expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
    assertClean(rig.driver, rig.driver.finalize());
    expect(rig.driver.errors).toEqual([]);
  });

  it('seal 之后的迟到 EngineEvent 只记 event.after-seal，不进折叠', async () => {
    const rig = await startKimiRig();
    const pending = rig.driver.prompt('kimi after seal');
    await rig.server.waitForPrompt();
    rig.server.sendOps(kimiRunningOps('sealed'), { seq: 2 });
    await waitUntil(() => textOf(rig.driver.messages) === 'sealed', 'kimi live text');
    rig.server.sendOps(kimiCompletedOps(), { seq: 3 });
    await withDeadline(pending, 'kimi sealed turn', 15_000);
    await rig.driver.settleChanges();
    await rig.driver.dispose();
    await rig.driver.settleChanges();
    const beforeMessages = JSON.stringify(rig.driver.messages);
    const beforeEvents = rig.driver.events.length;
    assertRemoteParity(rig.driver);

    rig.eventSource.emit({ type: 'text.delta', turnId: 1, text: 'after seal' });
    expect(rig.driver.events).toHaveLength(beforeEvents + 1);
    expect(JSON.stringify(rig.driver.messages)).toBe(beforeMessages);
    const report = rig.driver.finalize();
    expect(report.violations.map((violation) => violation.code)).toEqual(['event.after-seal']);
    expect(report.openTurns).toEqual([]);
  });
});

describe('engine resilience — dsh', () => {
  it('同一 follow item 重放（同 seq 事件 + 同一 assistant-stream chunk）：正文与工具卡不重复', async () => {
    const driver = makeDshDriver();
    await driver.start();
    const pending = driver.prompt('dsh duplicate follow item');
    pending.catch(() => undefined);
    await waitDshTurnStarted(driver);

    driver.pushWire(dshTextFrame('alpha'));
    driver.pushWire(dshTextFrame('alpha')); // 同一 follow item 重放（wire 上无 seq）
    driver.pushWire(dshUsageFrame(100, 20));
    driver.pushWire(dshUsageFrame(100, 20)); // usage chunk 重放不得双计
    driver.pushWire(dshToolCall(101));
    driver.pushWire(dshToolResult(102, 'tool output'));
    driver.pushTurnEnd('completed');
    await withDeadline(pending, 'dsh duplicate turn', 15_000);
    await driver.settleChanges();

    expect(textOf(driver.messages)).toBe('alpha');
    expect(eventsOf(driver.events, 'text.delta')).toHaveLength(1);
    expect(eventsOf(driver.events, 'usage.update')).toHaveLength(1);
    expect(toolCards(driver.messages, TOOL_CALL_ID)).toHaveLength(1);
    expect(toolCards(driver.messages, TOOL_CALL_ID)[0]?.status).toBe('completed');
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);

    // 终态之后再整批重放：seq 闸门 + turnDone 闸门都必须挡住。
    const beforeReplayEvents = driver.events.length;
    const beforeReplayMessages = JSON.stringify(driver.messages);
    driver.pushWire(dshTextFrame('alpha'));
    driver.pushWire(dshToolCall(101));
    driver.pushWire(dshToolResult(102, 'tool output'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(driver.events).toHaveLength(beforeReplayEvents);
    expect(JSON.stringify(driver.messages)).toBe(beforeReplayMessages);
    await settleQuietly(driver);
    assertClean(driver, driver.finalize());
    expect(driver.errors).toEqual([]);
  });

  it('乱序帧：tool result 先于 tool call、turn.ended 后迟到 delta 都不得复活工具/回合', async () => {
    const driver = makeDshDriver();
    await driver.start();
    const pending = driver.prompt('dsh out of order');
    pending.catch(() => undefined);
    await waitDshTurnStarted(driver);

    driver.pushWire(dshToolResult(201, 'tool output'));
    driver.pushWire(dshToolCall(202));
    driver.pushTurnEnd('completed');
    await withDeadline(pending, 'dsh out-of-order turn', 15_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    driver.pushWire(dshTextFrame('late text', { index: 2, time: 9 }));

    await driver.settleChanges();
    const cards = driver.events.filter(
      (event) => event.type === 'tool.upsert' && event.toolCallId === TOOL_CALL_ID,
    );
    expect(cards.map((event) => (event.type === 'tool.upsert' ? event.status : ''))).toEqual([
      'completed',
    ]);
    expect(textOf(driver.messages)).toBe('');
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    assertClean(driver, driver.finalize());
    expect(driver.errors).toEqual([]);
  });

  it('dispose 后迟到帧不产生事件；直接迟到 EngineEvent 只记 after-seal 且不改消息', async () => {
    const driver = makeDshDriver();
    await driver.start();
    const pending = driver.prompt('dsh after seal');
    pending.catch(() => undefined);
    await waitDshTurnStarted(driver);
    driver.pushTurnEnd('completed');
    await withDeadline(pending, 'dsh sealed turn', 15_000);
    await driver.settleChanges();
    await driver.dispose();
    await driver.settleChanges();
    const beforeMessages = JSON.stringify(driver.messages);
    const beforeEvents = driver.events.length;
    assertRemoteParity(driver);

    expect(driver.pushLateWire(dshTextFrame('late wire'))).toMatchObject({ kind: 'textDelta' });
    expect(driver.events).toHaveLength(beforeEvents);
    expect(JSON.stringify(driver.messages)).toBe(beforeMessages);

    driver.emitLateEvent({ type: 'text.delta', turnId: 1, text: 'late event' });
    expect(driver.events).toHaveLength(beforeEvents + 1);
    expect(JSON.stringify(driver.messages)).toBe(beforeMessages);
    const report = driver.finalize();
    expect(report.violations.map((violation) => violation.code)).toEqual(['event.after-seal']);
    expect(report.openTurns).toEqual([]);
  });
});

describe('engine resilience — omp', () => {
  it('同一 prompt_result / tool_execution_end 重放：恰好一条 turn.ended，工具卡不重复', async () => {
    const harness = makeOmpHarness();
    await harness.start();
    const pending = harness.driver.prompt('omp duplicate terminal');
    pending.catch(() => undefined);
    await waitOmpAgentStart(harness);
    const promptId = await waitOmpPromptId(harness);

    harness.fake.emitLate(ompToolStart());
    harness.fake.emitLate(ompToolEnd());
    harness.fake.emitLate(ompToolEnd()); // 重复终态帧
    harness.fake.emitLate(promptResultOk(promptId));
    harness.fake.emitLate(promptResultOk(promptId)); // 重复 prompt_result
    await withDeadline(pending, 'omp duplicate turn', 15_000);
    await harness.driver.settleChanges();

    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(1);
    expect(textOf(harness.driver.messages)).toBe('partial answer');
    expect(toolCards(harness.driver.messages, TOOL_CALL_ID)).toHaveLength(1);
    expect(toolCards(harness.driver.messages, TOOL_CALL_ID)[0]?.status).toBe('completed');
    assertClean(harness.driver, harness.driver.finalize());
    expect(harness.driver.errors).toEqual([]);
  });

  it('乱序帧：tool_execution_end 先于 start、prompt_result 后迟到 delta 都不得复活工具/回合', async () => {
    const harness = makeOmpHarness();
    await harness.start();
    const pending = harness.driver.prompt('omp out of order');
    pending.catch(() => undefined);
    await waitOmpAgentStart(harness);
    const promptId = await waitOmpPromptId(harness);

    // omp 已有共享 `SettledTools` 终态锁（engine/toolCard.ts）：迟到 start 的
    // in_progress 会被 guard 改回已锁终态。本用例钉住该既有不变量（不是本轮新增修复）。
    harness.fake.emitLate(ompToolEnd());
    harness.fake.emitLate(ompToolStart());
    harness.fake.emitLate(promptResultOk(promptId));
    await withDeadline(pending, 'omp out-of-order turn', 15_000);
    await harness.driver.settleChanges();
    const beforeLate = harness.driver.events.length;
    const beforeLateMessages = JSON.stringify(harness.driver.messages);

    harness.fake.emitLate({
      type: 'message_update',
      messageId: 'msg-late',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'late text' },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(harness.driver.events).toHaveLength(beforeLate);
    expect(JSON.stringify(harness.driver.messages)).toBe(beforeLateMessages);

    expect(textOf(harness.driver.messages)).toBe('partial answer');
    expect(toolCards(harness.driver.messages, TOOL_CALL_ID)).toHaveLength(1);
    expect(toolCards(harness.driver.messages, TOOL_CALL_ID)[0]?.status).toBe('completed');
    expect(eventsOf(harness.driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(1);
    assertClean(harness.driver, harness.driver.finalize());
    expect(harness.driver.errors).toEqual([]);
  });

  it('dispose 后迟到帧不产生事件；直接迟到 EngineEvent 只记 after-seal 且不改消息', async () => {
    const harness = makeOmpHarness({ autoCompletePrompts: true });
    await harness.start();
    const pending = harness.driver.prompt('omp after seal');
    await withDeadline(pending, 'omp sealed turn', 15_000);
    await harness.driver.settleChanges();
    await harness.driver.dispose();
    await harness.driver.settleChanges();
    const beforeMessages = JSON.stringify(harness.driver.messages);
    const beforeEvents = harness.driver.events.length;
    assertRemoteParity(harness.driver);

    harness.fake.emitLate({
      type: 'message_update',
      messageId: 'msg-late',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'late wire' },
    });
    expect(harness.driver.events).toHaveLength(beforeEvents);
    expect(JSON.stringify(harness.driver.messages)).toBe(beforeMessages);

    harness.eventSource.emit({ type: 'text.delta', turnId: 1, text: 'late event' });
    expect(harness.driver.events).toHaveLength(beforeEvents + 1);
    expect(JSON.stringify(harness.driver.messages)).toBe(beforeMessages);
    const report = harness.driver.finalize();
    expect(report.violations.map((violation) => violation.code)).toEqual(['event.after-seal']);
    expect(report.openTurns).toEqual([]);
  });
});
