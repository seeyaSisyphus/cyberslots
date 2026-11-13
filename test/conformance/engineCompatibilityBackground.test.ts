/**
 * 后台任务全生命周期 · 跨引擎一致性门禁（P1）。
 *
 * 断言对象是**公开管线**：真实适配器 → 真实 `foldMessages` → 真实 `ChangeTracker`
 * → 真实 `toRemoteMessages`。不读适配器私有字段、不重造折叠/归因/投影。
 *
 * 覆盖的生命周期（寄存器 → 广播 → 卡面 → 跨回合 → 终态 → 归零 → 投影保留）：
 *   · dsh：`tool/call(subagent)` → `subagent/catalog` → 派发回执 → `turn/end`
 *     （backgroundPending）→ 次回合存活 → `subagent-settled` 结算；
 *   · kimi：transcript `frame(tool Agent)` + `task.upsert(running, detached)` →
 *     `subagent.spawned` + `background.task.started` → 次回合存活 →
 *     `task.upsert(completed)`；
 *   · omp：`subagent_lifecycle{started, detached}` → 卡/rail 入账 → `prompt_result`
 *     （backgroundPending）→ 次回合存活 → `subagent_lifecycle{completed}`；
 *   · opencode：`session.tool.called{subagent, background:true}` →
 *     `execution.succeeded`（backgroundPending）→ 次回合存活 →
 *     `session.tool.success{metadata.status=completed}`。
 *
 * 负例/不变量（在各自用例内逐条钉住）：
 *   · 重复终态不双计（折叠层 / 账本 / rail 均只出一次）；
 *   · 无 started 的终态不下溢（不产生负计数、不伪造广播）；
 *   · 终态后迟到的 started 不复活计数；
 *   · `finalize()` 无 runtime 违例（含 `background.status.negative`）。
 *
 * pi / qoder 结构上没有后台台账（`engineCapabilities.backgroundLedger`
 * 显式为 unsupported，见 `src/shared/engineCapabilities.ts`）——本文件写负锚点，
 * 只证明「后台事件确实不存在」，不硬造账本。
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

import type { EngineEvent, UnifiedMessage } from '@shared/types';
import { capabilityOf } from '@shared/engineCapabilities';

import { dshRpc, type DshRpcCall } from '../../src/main/engine/dsh/protocol';
import {
  FAKE_KAP_PROMPT_ID,
  startKimiPublicPipeline,
  withDeadline,
  type KimiPublicPipeline,
} from '../helpers/engineCompatibility/kimiDriver';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import { createOmpTestHarness, type OmpTestHarness } from '../helpers/engineCompatibility/ompDriver';
import { writeFakeClaudeCli } from '../helpers/engineCompatibility/claudeFakeCli';
import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';
import { QoderTestDriver } from '../helpers/engineCompatibility/qoderDriver';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import { createAntigravityHarness } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { asyncResultEnvelope, promptResultOk } from '../../src/main/engine/omp/fixtures/rpcSamples';
import { OpencodeTestDriver } from '../helpers/engineCompatibility/opencodeDriver';
import type {
  TranscriptFrame,
  TranscriptOp,
  TranscriptStep,
  TranscriptTask,
  TranscriptTurn,
} from '../../src/main/engine/kimi/kapTranscriptTypes';

const roots: string[] = [];
const dshDrivers: DshTestDriver[] = [];
const kimiRigs: KimiPublicPipeline[] = [];
const ompHarnesses: OmpTestHarness[] = [];
const opencodeDrivers: OpencodeTestDriver[] = [];
const piDrivers: PiTestDriver[] = [];
const qoderDrivers: QoderTestDriver[] = [];

let cwd = '';

const DSH_SESSION_ID = 'dsh-background-session';

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-engine-background-'));
  roots.push(root);
  electronState.userData = join(root, 'userData');
  cwd = join(root, 'work');
  // logger 的 dirReady 是模块级单例；跨测试换 userData 后它不会再 mkdir。
  mkdirSync(join(electronState.userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  vi.mocked(dshRpc).mockReset();
  vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint): Promise<DshRpcCall> => {
    switch (endpoint) {
      case 'session/create':
        return { ok: true, value: { sessionId: DSH_SESSION_ID } };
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
  for (const rig of kimiRigs.splice(0)) await rig.teardown();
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
  for (const driver of opencodeDrivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 同上
    }
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  for (const driver of piDrivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 同上
    }
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  for (const driver of qoderDrivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 同上
    }
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  vi.unstubAllGlobals();
  vi.mocked(dshRpc).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

function backgroundStatus(events: readonly EngineEvent[]) {
  return eventsOf(events, 'background.status').map((event) => ({
    change: event.change,
    alive: event.alive,
    pending: event.pending,
  }));
}

function taskCard(messages: readonly UnifiedMessage[], toolCallId: string) {
  return messages.find(
    (message): message is Extract<UnifiedMessage, { kind: 'tool_call' }> =>
      message.kind === 'tool_call' && message.toolCallId === toolCallId,
  );
}

async function waitForEvent(
  driver: { readonly events: readonly EngineEvent[] },
  type: EngineEvent['type'],
  count = 1,
): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.filter((event) => event.type === type)).toHaveLength(count);
  }, { timeout: 15_000 });
}

// ------------------------------------------------------------------------ omp

const OMP_SUB_FILE = '/tmp/omp-background-fixture/BgSub.jsonl';
const OMP_SUB_TASK_ID = 'subagent:call_bg:BgSub';

function ompLifecycle(status: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'subagent_lifecycle',
    payload: {
      id: 'BgSub',
      agent: 'task',
      parentToolCallId: 'call_bg',
      detached: true,
      agentSource: 'bundled',
      status,
      sessionFile: OMP_SUB_FILE,
      index: 0,
      ...over,
    },
  };
}

describe('omp 后台任务生命周期（真实 RPC 帧 → fold → ChangeTracker → 远程投影）', () => {
  it('detached lifecycle → 卡/rail 入账 → agent_end 挂起 → 跨回合 → async-result 结算', async () => {
    const sessionDir = join(cwd, '.omp-sessions');
    mkdirSync(sessionDir, { recursive: true });
    const harness = createOmpTestHarness({ cwd, sessionDir, autoCompletePrompts: false });
    ompHarnesses.push(harness);
    await harness.start();

    const firstPrompt = harness.driver.prompt('dispatch a detached subagent');
    await waitForEvent(harness.driver, 'turn.started');
    // 让 fake 的 partial-turn 帧（setTimeout 0）先落地，避免回合结算后迟到的
    // agent_start 被适配器当成引擎自发回合重新开络。
    await waitForEvent(harness.driver, 'text.delta');

    harness.fake.emitLate(ompLifecycle('started'));
    const openCard = taskCard(harness.driver.messages, 'call_bg');
    expect(openCard).toMatchObject({
      status: 'in_progress',
      toolKind: 'task',
      content: { background: true },
    });
    expect(eventsOf(harness.driver.events, 'background.task.upsert').map((event) => event.task.id)).toContain(
      OMP_SUB_TASK_ID,
    );

    // omp 的计数登记源是 agent_end{awaitingAsyncWork}（lifecycle 只进 rail 明细）。
    harness.fake.emitLate({ type: 'agent_end', awaitingAsyncWork: true });
    expect(backgroundStatus(harness.driver.events).filter((event) => event.change !== 'reset')).toEqual([
      { change: 'started', alive: 1, pending: 0 },
    ]);

    const firstPromptId = harness.fake.promptRequestId;
    expect(firstPromptId).toBeDefined();
    harness.fake.emitLate(promptResultOk(firstPromptId!));
    await withDeadline(firstPrompt, 'omp first prompt settle');
    await harness.driver.settleChanges();
    const firstEnds = eventsOf(harness.driver.events, 'turn.ended');
    expect(firstEnds).toHaveLength(1);
    expect(firstEnds[0]).toMatchObject({
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    expect(taskCard(harness.driver.messages, 'call_bg')?.status).toBe('in_progress');

    // 第二个用户回合：后台任务仍在跑，回合照常开合。
    const secondPrompt = harness.driver.prompt('second user turn');
    await waitForEvent(harness.driver, 'turn.started', 2);
    await waitForEvent(harness.driver, 'text.delta', 2);
    expect(taskCard(harness.driver.messages, 'call_bg')?.status).toBe('in_progress');
    expect(backgroundStatus(harness.driver.events).filter((event) => event.change !== 'reset')).toHaveLength(1);

    // 先在后台上仍存活时结算第二用户回合：完成语义必须继续挂起。
    const secondPromptId = harness.fake.promptRequestId;
    expect(secondPromptId).toBeDefined();
    harness.fake.emitLate(promptResultOk(secondPromptId!));
    await withDeadline(secondPrompt, 'omp second prompt settle');
    await harness.driver.settleChanges();
    const secondEnds = eventsOf(harness.driver.events, 'turn.ended');
    // 第二用户回合：后台仍存活 → 本回合恰好一条终态，且完成语义继续挂起。
    expect(secondEnds).toHaveLength(2);
    expect(secondEnds.at(-1)).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    expect(taskCard(harness.driver.messages, 'call_bg')?.status).toBe('in_progress');

    // 第三用户回合：后台仍在跑时回合照常开合；async-result 在本回合内投递
    //（回合外的 message_end 会被适配器的 frame-after-settle 守卫丢弃，真实
    // 引擎也是在接续回合里消费异步结果）。
    const thirdPrompt = harness.driver.prompt('third user turn');
    await waitForEvent(harness.driver, 'turn.started', 3);
    await waitForEvent(harness.driver, 'text.delta', 3);
    harness.fake.emitLate(asyncResultEnvelope('BgSub', 'background result body'));
    const doneCard = taskCard(harness.driver.messages, 'call_bg');
    expect(doneCard).toMatchObject({
      status: 'completed',
      content: { background: false, text: 'background result body' },
    });
    harness.fake.emitLate({ type: 'agent_end', isTerminal: true });
    expect(backgroundStatus(harness.driver.events).at(-1)).toEqual({
      change: 'terminated',
      alive: 0,
      pending: 0,
    });

    const thirdPromptId = harness.fake.promptRequestId;
    expect(thirdPromptId).toBeDefined();
    harness.fake.emitLate(promptResultOk(thirdPromptId!));
    await withDeadline(thirdPrompt, 'omp third prompt settle');
    await harness.driver.settleChanges();
    const thirdEnds = eventsOf(harness.driver.events, 'turn.ended');
    // 第三回合内已收到后台终态：本回合恰好一条终态，pending 已归零。
    expect(thirdEnds).toHaveLength(3);
    expect(thirdEnds.at(-1)).toMatchObject({ stopReason: 'end_turn' });
    expect(thirdEnds.at(-1)?.backgroundPending).not.toBe(true);

    // 重复终态不双计。
    // 注：同 id 的 `started` 在 omp 是**合法再派发**（模型自选 name 可重复，
    // `ensureSubagent` 会重建视图）；这里不把它当迟到残帧，故不覆盖。
    const statusesAfterSettle = backgroundStatus(harness.driver.events).length;
    harness.fake.emitLate(asyncResultEnvelope('BgSub', 'background result body'));
    expect(eventsOf(harness.driver.events, 'background.task.settled')).toHaveLength(1);
    expect(backgroundStatus(harness.driver.events)).toHaveLength(statusesAfterSettle);

    // 无 started 的终态不下溢。
    harness.fake.emitLate(asyncResultEnvelope('ghost-job-never-started', 'orphan output'));
    expect(backgroundStatus(harness.driver.events)).toHaveLength(statusesAfterSettle);
    expect(backgroundStatus(harness.driver.events).every((event) => event.alive >= 0 && event.pending >= 0)).toBe(true);

    await harness.driver.settleChanges();
    const report = harness.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });
    expect(report.openTurns).toEqual([]);
    expect(harness.driver.errors).toEqual([]);

    const remoteCard = harness.driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.toolKind === 'task',
    );
    expect(remoteCard).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      background: false,
      detail: 'background result body',
      task: { subagent: { transcriptIds: ['BgSub'] } },
    });
  });
});

// ------------------------------------------------- 无后台台账引擎（负锚点）

describe('pi / qoder：结构上无后台台账（不硬造）', () => {
  it('能力表显式 unsupported（机制级理由：无 task/background 事件族）', () => {
    // antigravity 已不在列：它的 execute 卡后台回执与 turn-end 晋升都会进 BackgroundLedger，
    // 能力表声明 native（positive 证据见 capability.conformance 后台账本面）。
    for (const engine of ['pi', 'qoder'] as const) {
      const declaration = capabilityOf(engine, 'backgroundLedger');
      expect(declaration?.state).toBe('unsupported');
      if (declaration?.state !== 'unsupported') throw new Error(`${engine} backgroundLedger 声明形态不符`);
      expect(declaration.reason.length).toBeGreaterThan(15);
    }
  });

  it('pi：普通回合（含前台工具）不产 background.*，回合终态不挂 backgroundPending', async () => {
    const sessionDir = join(cwd, '.pi-sessions');
    mkdirSync(sessionDir, { recursive: true });
    const driver = new PiTestDriver({ cwd, sessionDir });
    piDrivers.push(driver);
    await driver.start();
    const prompt = driver.prompt('run a foreground tool');
    await waitForEvent(driver, 'turn.started');
    driver.emitAssistantText('working', { deltas: ['working'] });
    driver.emitToolStart('tool-pi-1', 'bash', { command: 'true' });
    driver.emitToolEnd('tool-pi-1', 'bash', { output: 'ok' });
    driver.settleTurn();
    await prompt;
    await driver.settleChanges();

    expect(driver.events.filter((event) => event.type.startsWith('background.'))).toEqual([]);
    const ends = eventsOf(driver.events, 'turn.ended');
    // 先钉住「确实有终态」：否则 at(-1) 为空时 backgroundPending 断言会假通过。
    expect(ends).toHaveLength(1);
    expect(ends[0]?.backgroundPending).not.toBe(true);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('qoder：普通回合不产 background.*，回合终态不挂 backgroundPending', async () => {
    const driver = new QoderTestDriver({ cwd });
    qoderDrivers.push(driver);
    await driver.start();
    const prompt = driver.prompt('run a foreground tool');
    await vi.waitFor(() => expect(driver.promptPending).toBe(true), { timeout: 15_000 });
    driver.pushText('working');
    driver.pushToolCall({ toolCallId: 'tool-qoder-1', title: 'bash', kind: 'other', status: 'in_progress' });
    driver.pushToolUpdate({ toolCallId: 'tool-qoder-1', status: 'completed', content: [{ type: 'text', text: 'ok' }] });
    driver.completeTurn();
    await prompt;
    await driver.settleChanges();

    expect(driver.events.filter((event) => event.type.startsWith('background.'))).toEqual([]);
    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.backgroundPending).not.toBe(true);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('antigravity：普通 ACP 回合不产 background.*，回合终态不挂 backgroundPending', async () => {
    const source = createEngineEventSource();
    const harness = createAntigravityHarness({
      eventSink: source.emit,
      promptHandler: `result(message.id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });`,
    });
    const driver = new EngineTestDriver({
      adapter: harness.adapter,
      engine: 'antigravity',
      sessionId: 'agy-background-negative',
      cwd: harness.dir,
      eventSource: source,
      modelId: 'gemini-4-argon-medium',
    });
    try {
      await driver.start();
      await driver.prompt('run a foreground ACP turn');
      await driver.settleChanges();

      expect(driver.events.filter((event) => event.type.startsWith('background.'))).toEqual([]);
      const ends = eventsOf(driver.events, 'turn.ended');
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({ stopReason: 'end_turn' });
      expect(ends[0]?.backgroundPending).not.toBe(true);
      expect(driver.finalize().violations).toEqual([]);
      expect(driver.finalize().openTurns).toEqual([]);
    } finally {
      await driver.dispose();
      await driver.settleChanges().catch(() => undefined);
      await harness.cleanup();
    }
  });
});

// --------------------------------------------------------------------- claude

describe('claude 后台任务生命周期（真实子进程 → fold → ChangeTracker → 远程投影）', () => {
  it('run_in_background 嗅探 → 主 result 挂起 → task_notification 收卡 → 注入回合收尾', async () => {
    const fakeCli = writeFakeClaudeCli(cwd);
    const source = createEngineEventSource();
    const adapter = new ClaudeAdapter(
      { cwd, cliEntry: fakeCli.cliEntry, permissionMode: 'default', turnTimeoutMin: 0 },
      source.emit,
    );
    const driver = new EngineTestDriver({
      adapter,
      engine: 'claude',
      sessionId: 'claude-background-session',
      cwd,
      eventSource: source,
      modelId: 'claude-sonnet-4',
    });

    try {
      await driver.start();
      const prompt = driver.prompt('start a background agent');
      await waitForEvent(driver, 'turn.started');
      await vi.waitFor(() => {
        expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toEqual([
          { change: 'started', alive: 1, pending: 0 },
        ]);
        expect(taskCard(driver.messages, 'agent-bg-1')?.content?.background).toBe(true);
      }, { timeout: 15_000 });

      // 主 result 已到但后台任务仍存活：回合必须挂起（不提前 turn.ended）。
      expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(0);
      writeFileSync(fakeCli.triggerPath, 'finish', 'utf8');
      await withDeadline(prompt, 'claude background turn');

      const statuses = backgroundStatus(driver.events);
      const card = taskCard(driver.messages, 'agent-bg-1');
      expect(card).toMatchObject({
        status: 'completed',
        toolKind: 'task',
        content: { background: false, text: 'background research complete' },
      });

      const ends = eventsOf(driver.events, 'turn.ended');
      expect(ends).toHaveLength(1);
      expect(ends[0]?.stopReason).toBe('end_turn');
      expect(ends[0]?.backgroundPending).not.toBe(true);

      // 后台终态 → pending 1 → 注入回合认领 → reset 0。
      // 收尾前的 reset 是适配器 start 时的账本自愈点，不属于本次后台生命周期。
      expect(statuses.map((event) => event.change)).toEqual([
        'reset',
        'started',
        'terminated',
        'reset',
      ]);
      expect(statuses[2]).toEqual({ change: 'terminated', alive: 0, pending: 1 });
      expect(statuses.at(-1)).toEqual({ change: 'reset', alive: 0, pending: 0 });

      await driver.settleChanges();
      const report = driver.finalize();
      expect(report.violations).toEqual([]);
      expect(report.background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });
      expect(report.openTurns).toEqual([]);
      expect(driver.errors).toEqual([]);

      const remoteCard = driver.remoteMessages.find(
        (message) => message.kind === 'tool_call' && message.title === 'background research',
      );
      expect(remoteCard).toMatchObject({
        kind: 'tool_call',
        status: 'completed',
        detail: 'background research complete',
      });
    } finally {
      await driver.dispose();
      await driver.settleChanges().catch(() => undefined);
    }
  });
});

// ------------------------------------------------------------------- opencode

describe('opencode 后台任务生命周期（真实 v2 SSE → fold → ChangeTracker → 远程投影）', () => {
  it('background 派发 → 卡/计数 → 自发接续回合存活 → tool.success 结算，结果保留', async () => {
    const driver = new OpencodeTestDriver({ cwd });
    vi.stubGlobal('fetch', driver.http.fetch);
    opencodeDrivers.push(driver);
    await driver.start();

    const callId = 'call_bg_1';
    const title = 'background research';
    const firstPrompt = driver.prompt('dispatch a background subagent');
    await waitForEvent(driver, 'turn.started');
    driver.toolStarted(callId, 'subagent');
    driver.toolCalled(callId, 'subagent', {
      description: title,
      prompt: 'read the repo',
      background: true,
      agent: 'explore',
    });

    await vi.waitFor(() => {
      expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toEqual([
        { change: 'started', alive: 1, pending: 0 },
      ]);
    }, { timeout: 15_000 });
    const openCard = taskCard(driver.messages, callId);
    expect(openCard).toMatchObject({
      status: 'in_progress',
      toolKind: 'task',
      content: { background: true, receipt: true },
    });

    driver.succeedTurn();
    await firstPrompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended').at(-1)).toMatchObject({
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    expect(taskCard(driver.messages, callId)?.status).toBe('in_progress');

    // 引擎自起接续回合（后台子代理结束后的自动续跑）：不 drain 后台账。
    driver.pushEvent('session.execution.started');
    await waitForEvent(driver, 'turn.started', 2);
    expect(taskCard(driver.messages, callId)?.status).toBe('in_progress');
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toHaveLength(1);

    // tool.success 携带子代理终态：收卡 + 账本减记。
    driver.pushEvent('session.tool.success', {
      assistantMessageID: 'msg_fake_1',
      id: callId,
      name: 'subagent',
      content: [
        {
          type: 'text',
          text: '<subagent sessionID="ses_child_1" state="completed">\nbackground result body\n</subagent>',
        },
      ],
      metadata: { sessionID: 'ses_child_1', status: 'completed' },
    });
    await vi.waitFor(() => {
      expect(backgroundStatus(driver.events).at(-1)).toEqual({
        change: 'terminated',
        alive: 0,
        pending: 0,
      });
    }, { timeout: 15_000 });
    const doneCard = taskCard(driver.messages, callId);
    expect(doneCard).toMatchObject({
      status: 'completed',
      content: { text: 'background result body' },
    });

    driver.succeedTurn();
    await driver.settleChanges();
    const resumeEnd = eventsOf(driver.events, 'turn.ended').at(-1);
    expect(resumeEnd).toMatchObject({
      stopReason: 'background',
      backgroundKind: 'task',
    });
    expect(resumeEnd?.backgroundPending).not.toBe(true);

    // 重复终态不双计；终态后迟到的 background 派发不复活计数。
    const statusesAfterSettle = backgroundStatus(driver.events).length;
    const successFrame = {
      assistantMessageID: 'msg_fake_1',
      id: callId,
      name: 'subagent',
      content: [
        {
          type: 'text',
          text: '<subagent sessionID="ses_child_1" state="completed">\nbackground result body\n</subagent>',
        },
      ],
      metadata: { sessionID: 'ses_child_1', status: 'completed' },
    };
    driver.pushEvent('session.tool.success', successFrame);
    driver.toolCalled(callId, 'subagent', {
      description: title,
      prompt: 'read the repo again',
      background: true,
      agent: 'explore',
    });
    expect(backgroundStatus(driver.events)).toHaveLength(statusesAfterSettle);
    expect(backgroundStatus(driver.events).every((event) => event.alive >= 0 && event.pending >= 0)).toBe(true);

    await driver.settleChanges();
    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.background.alive).toBe(0);
    expect(report.background.pending).toBe(0);
    expect(report.openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);

    const remoteCard = driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.title === title,
    );
    expect(remoteCard).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      detail: 'background result body',
    });
  });
});

// ----------------------------------------------------------------------- kimi

function kimiTurn(
  state: 'running' | 'completed',
  wire: { turnId: string; stepId: string },
  promptId?: string,
  origin: TranscriptTurn['origin'] = { kind: 'user' },
): TranscriptTurn {
  return {
    kind: 'turn',
    turnId: wire.turnId,
    ...(promptId === undefined ? {} : { triggerPromptId: promptId }),
    ordinal: 1,
    state,
    origin,
    steps: [],
    startedAt: new Date().toISOString(),
    ...(state === 'completed' ? { endedAt: new Date().toISOString() } : {}),
  };
}

function kimiStep(state: 'running' | 'completed', wire: { turnId: string; stepId: string }): TranscriptStep {
  return {
    kind: 'step',
    stepId: wire.stepId,
    turnId: wire.turnId,
    ordinal: 0,
    state,
    frames: [],
  };
}

function kimiRunningOps(wire: { turnId: string; stepId: string; frameId: string }, promptId?: string): TranscriptOp[] {
  return [
    { op: 'turn.upsert', turn: kimiTurn('running', wire, promptId) },
    { op: 'step.upsert', turnId: wire.turnId, step: kimiStep('running', wire) },
    {
      op: 'frame.upsert',
      turnId: wire.turnId,
      stepId: wire.stepId,
      frame: {
        kind: 'text',
        frameId: wire.frameId,
        text: 'working',
        role: 'assistant',
      },
    },
  ];
}

function kimiCompletedOps(wire: { turnId: string; stepId: string }, promptId?: string): TranscriptOp[] {
  return [
    { op: 'step.upsert', turnId: wire.turnId, step: kimiStep('completed', wire) },
    { op: 'turn.upsert', turn: kimiTurn('completed', wire, promptId) },
  ];
}

function kimiBackgroundFrames(): { tool: TranscriptFrame; task: TranscriptTask } {
  return {
    tool: {
      kind: 'tool',
      frameId: 't1.0.agent-bg',
      toolCallId: 'call-agent-bg',
      name: 'Agent',
      state: 'running',
      input: { description: 'background research', prompt: 'read the repo' },
      display: { kind: 'agent_call', agent_name: 'explore' },
      agentRefs: [{ agentId: 'sa-bg', role: 'child' }],
    },
    task: {
      taskId: 'task-bg-1',
      kind: 'subagent',
      state: 'running',
      detached: true,
      description: 'background research',
      agentId: 'sa-bg',
      parentToolCallId: 'call-agent-bg',
      outputTail: '',
    },
  };
}

const KIMI_WIRE_1 = { turnId: 't1', stepId: 't1.0', frameId: 't1.0.f1' };
const KIMI_WIRE_2 = { turnId: 't2', stepId: 't2.0', frameId: 't2.0.f1' };
const KIMI_WIRE_3 = { turnId: 't3', stepId: 't3.0', frameId: 't3.0.f1' };

describe('kimi 后台任务生命周期（真实 KAP transcript → fold → ChangeTracker → 远程投影）', () => {
  it('detached task → 卡/计数 → 跨回合 → task 终态 → 自发接续认领 pending，卡与结果保留', async () => {
    const rig = await startKimiPublicPipeline({ cwd });
    kimiRigs.push(rig);
    await rig.driver.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const firstPrompt = rig.driver.prompt('dispatch background subagent');
    const firstPromptRequest = await withDeadline(rig.server.waitForPrompt(), 'first prompt');
    expect(firstPromptRequest.body).toMatchObject({ content: [{ type: 'text', text: 'dispatch background subagent' }] });
    const firstPromptId = FAKE_KAP_PROMPT_ID;
    rig.server.sendOps(kimiRunningOps(KIMI_WIRE_1, firstPromptId));
    const bg = kimiBackgroundFrames();
    rig.server.sendOps([
      { op: 'frame.upsert', turnId: KIMI_WIRE_1.turnId, stepId: KIMI_WIRE_1.stepId, frame: bg.tool },
    ]);
    rig.server.sendOps([{ op: 'task.upsert', task: bg.task }]);

    await vi.waitFor(() => {
      expect(backgroundStatus(rig.driver.events).map((event) => event.change)).toContain('started');
    }, { timeout: 15_000 });
    expect(backgroundStatus(rig.driver.events).at(-1)).toEqual({ change: 'started', alive: 1, pending: 0 });

    // 后台任务卡：detached 子代理按 agentRefs 归并到父 Agent 调用卡，
    // background 徽标 + in_progress（跨回合存活）。
    const openCard = taskCard(rig.driver.messages, 'call-agent-bg');
    expect(openCard).toMatchObject({
      status: 'in_progress',
      toolKind: 'task',
      content: { background: true, subagent: { transcriptIds: ['sa-bg'] } },
    });
    expect(eventsOf(rig.driver.events, 'background.task.upsert')).toHaveLength(1);

    rig.server.sendOps(kimiCompletedOps(KIMI_WIRE_1, firstPromptId));
    await withDeadline(firstPrompt, 'first prompt settle');
    await rig.driver.settleChanges();

    const firstEnds = eventsOf(rig.driver.events, 'turn.ended');
    expect(firstEnds).toHaveLength(1);
    expect(firstEnds[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    expect(taskCard(rig.driver.messages, 'call-agent-bg')?.status).toBe('in_progress');
    expect(backgroundStatus(rig.driver.events)).toHaveLength(1);

    // 第二个用户回合：后台任务仍在跑，回合照常开合，卡不消失。
    const secondPrompt = rig.driver.prompt('second user turn');
    await withDeadline(rig.server.waitForPrompt(), 'second prompt');
    const secondPromptId = await vi.waitFor(() => {
      const id = rig.server.promptId;
      expect(id).not.toBe(firstPromptId);
      return id;
    }, { timeout: 15_000 });
    rig.server.sendOps(kimiRunningOps(KIMI_WIRE_2, secondPromptId));
    rig.server.sendOps(kimiCompletedOps(KIMI_WIRE_2, secondPromptId));
    await withDeadline(secondPrompt, 'second prompt settle');
    await rig.driver.settleChanges();
    const secondEnds = eventsOf(rig.driver.events, 'turn.ended');
    // 第二用户回合：后台仍存活 → 本回合恰好一条终态，完成语义继续挂起。
    expect(secondEnds).toHaveLength(2);
    expect(secondEnds.at(-1)).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    expect(taskCard(rig.driver.messages, 'call-agent-bg')?.status).toBe('in_progress');
    expect(backgroundStatus(rig.driver.events)).toHaveLength(1);

    // task 终态：alive 0 / pending 1（agent 结束会自起接续回合）。
    rig.server.sendOps([
      {
        op: 'task.upsert',
        task: { ...bg.task, state: 'completed', resultSummary: 'background research complete', outputTail: '' },
      },
    ]);
    await vi.waitFor(() => {
      expect(backgroundStatus(rig.driver.events).at(-1)).toEqual({
        change: 'terminated',
        alive: 0,
        pending: 1,
      });
    }, { timeout: 15_000 });
    const doneCard = taskCard(rig.driver.messages, 'call-agent-bg');
    expect(doneCard).toMatchObject({
      status: 'completed',
      content: { background: false, text: 'background research complete' },
    });

    // 引擎自起接续回合：认领 pending → reset 0；回合以 background/task 收尾。
    rig.server.sendOps([
      {
        op: 'turn.upsert',
        turn: kimiTurn('running', KIMI_WIRE_3, undefined, { kind: 'task', taskId: 'task-bg-1' }),
      },
      { op: 'step.upsert', turnId: KIMI_WIRE_3.turnId, step: kimiStep('running', KIMI_WIRE_3) },
    ]);
    await vi.waitFor(() => {
      expect(backgroundStatus(rig.driver.events).at(-1)).toEqual({ change: 'reset', alive: 0, pending: 0 });
    }, { timeout: 15_000 });
    rig.server.sendOps(kimiCompletedOps(KIMI_WIRE_3));
    await vi.waitFor(() => {
      const ends = eventsOf(rig.driver.events, 'turn.ended');
      // 接续回合（第三回合）已有终态，且 pending 已由引擎自己的续跑认领。
      expect(ends).toHaveLength(3);
      expect(ends.at(-1)).toMatchObject({
        stopReason: 'background',
        backgroundPending: false,
      });
    }, { timeout: 15_000 });

    // 重复终态不双计；迟到的 started 不复活。
    rig.server.sendOps([
      {
        op: 'task.upsert',
        task: { ...bg.task, state: 'completed', resultSummary: 'background research complete', outputTail: '' },
      },
    ]);
    rig.server.sendOps([{ op: 'task.upsert', task: bg.task }]);
    expect(eventsOf(rig.driver.events, 'background.task.settled')).toHaveLength(1);
    expect(backgroundStatus(rig.driver.events).filter((event) => event.change === 'started')).toHaveLength(1);

    await rig.driver.settleChanges();
    const report = rig.driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);
    expect(report.background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });
    expect(rig.driver.errors).toEqual([]);

    // 远程投影：task 视图 + 结果正文（手机端同源）。
    const remoteCard = rig.driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.title === 'explore · background research',
    );
    expect(remoteCard).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      background: false,
      task: { subagent: { transcriptIds: ['sa-bg'] } },
      detail: 'background research complete',
    });
  });
});


function dshWire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

function dshDispatch(seq: number, callId: string, description: string): Record<string, unknown> {
  return dshWire('tool/call', seq, {
    turn: 1,
    step: 1,
    callId,
    name: 'subagent',
    arguments: JSON.stringify({ description, prompt: 'do the background work' }),
  });
}

function dshCatalog(seq: number, childId: string, label: string): Record<string, unknown> {
  return dshWire('subagent/catalog', seq, {
    version: 0,
    childId,
    childCreatedAt: 1_790_752_580_562,
    mode: 'continuable',
    label,
  });
}

function dshResult(seq: number, callId: string, text: string): Record<string, unknown> {
  return dshWire('tool/result', seq, {
    turn: 1,
    step: 1,
    message: {
      id: `result-${seq}`,
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
    },
  });
}

function dshSettled(seq: number, childId: string, summary: string): Record<string, unknown> {
  return dshWire('user/message', seq, {
    id: `msg-${seq}`,
    role: 'user',
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text: 'background work done' },
    ],
    source: { kind: 'subagent-settled', form: 'notice', summary, senderSessionId: childId },
  });
}

function dshTurnEnd(seq: number, turn: number): Record<string, unknown> {
  return dshWire('turn/end', seq, { turn, reason: { kind: 'completed' } });
}

describe('dsh 后台任务生命周期（真实 wire → fold → ChangeTracker → 远程投影）', () => {
  it('register → started → 卡存活 → 跨回合 → settle → 归零，结果留在消息与远程投影', async () => {
    const driver = new DshTestDriver({ sessionId: DSH_SESSION_ID, cwd });
    dshDrivers.push(driver);
    await driver.start();

    const childId = 'f200d790-af06-4bf0-9b67-5b968b903f79';
    const callId = 'call-bg-1';
    const title = 'Map background task';
    const summary = `Background subagent ${childId} finished and will do no further work unless you send it more.`;

    const firstPrompt = driver.prompt('dispatch a background subagent');
    await waitForEvent(driver, 'turn.started');
    driver.pushWire(dshDispatch(10, callId, title));
    driver.pushWire(dshCatalog(11, childId, title));
    driver.pushWire(dshResult(12, callId, `started subagent ${childId}`));

    // register：子代理卡已开、打 background 徽标（跨回合存活），计数 1。
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toEqual([
      { change: 'started', alive: 1, pending: 0 },
    ]);
    const openCard = taskCard(driver.messages, callId);
    expect(openCard).toMatchObject({ status: 'in_progress', toolKind: 'task', content: { background: true } });

    driver.pushWire(dshTurnEnd(13, 1));
    await firstPrompt;
    await driver.settleChanges();

    const firstEnds = eventsOf(driver.events, 'turn.ended');
    expect(firstEnds).toHaveLength(1);
    expect(firstEnds[0]).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    // 后台卡跨回合存活：回合结算不把它收成 Done/canceled。
    expect(taskCard(driver.messages, callId)?.status).toBe('in_progress');

    // 第二个用户回合：后台任务仍在跑，回合照常开合。
    const secondPrompt = driver.prompt('second turn while background runs');
    await waitForEvent(driver, 'turn.started', 2);
    driver.pushWire(dshTurnEnd(14, 2));
    await secondPrompt;
    await driver.settleChanges();
    const secondEnds = eventsOf(driver.events, 'turn.ended');
    // 第二用户回合：后台仍存活 → 本回合恰好一条终态，且完成语义继续挂起。
    expect(secondEnds).toHaveLength(2);
    expect(secondEnds.at(-1)).toMatchObject({ stopReason: 'end_turn', backgroundPending: true });
    expect(taskCard(driver.messages, callId)?.status).toBe('in_progress');
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toHaveLength(1);

    // settle：账本归零，卡收终态并落结果正文。
    driver.pushWire(dshSettled(20, childId, summary));
    expect(backgroundStatus(driver.events).at(-1)).toEqual({ change: 'terminated', alive: 0, pending: 0 });
    const doneCard = taskCard(driver.messages, callId);
    expect(doneCard).toMatchObject({
      status: 'completed',
      content: { background: false, text: 'background work done' },
    });
    expect(doneCard?.content?.text).toContain('background work done');

    // 重复终态：只出一次 terminated / 一次 background.task.settled（不双计）。
    driver.pushWire(dshSettled(21, childId, summary));
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toHaveLength(2);
    expect(eventsOf(driver.events, 'background.task.settled')).toHaveLength(1);

    // 终态后迟到的 started（catalog 重申）不复活计数。
    driver.pushWire(dshCatalog(22, childId, title));
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toHaveLength(2);

    // 无 started 的终态不下溢：未知 child 的结算不产生负计数/广播。
    driver.pushWire(dshSettled(23, 'ghost-child-never-started', 'Background subagent ghost finished.'));
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toHaveLength(2);
    expect(backgroundStatus(driver.events).every((event) => event.alive >= 0 && event.pending >= 0)).toBe(true);

    await driver.settleChanges();
    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(report.background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });

    // 折叠消息与远程投影都保留结果（远程卡 = 手机端同源投影）。
    const remoteCard = driver.remoteMessages.find(
      (message) => message.kind === 'tool_call' && message.title === title,
    );
    expect(remoteCard).toMatchObject({
      kind: 'tool_call',
      status: 'completed',
      background: false,
      detail: 'background work done',
    });
    expect(driver.finalize().openTurns).toEqual([]);
    expect(driver.errors).toEqual([]);
    await expect(driver.changes()).resolves.toEqual([]);
  });

  it('一次性后台作业：派发回执登记 → 作业完成公告结算（不依赖 catalog）', async () => {
    const driver = new DshTestDriver({ sessionId: DSH_SESSION_ID, cwd });
    dshDrivers.push(driver);
    await driver.start();

    const callId = 'call-job-1';
    const jobId = 'subagent-job-1';
    const prompt = driver.prompt('start a one-shot background job');
    await waitForEvent(driver, 'turn.started');
    driver.pushWire(dshDispatch(30, callId, 'one shot job'));
    // 一次性后台作业的派发结果不是子代理 UUID，走结果文本正则登记。
    driver.pushWire(dshResult(31, callId, `started background subagent job ${jobId}`));
    expect(backgroundStatus(driver.events).filter((event) => event.change !== 'reset')).toEqual([
      { change: 'started', alive: 1, pending: 0 },
    ]);

    driver.pushWire(dshTurnEnd(32, 1));
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({ backgroundPending: true });

    // 作业完成公告：结果文本是唯一终态信号。
    const jobNotice = `background job ${jobId} (subagent: One shot job) finished [status: completed]. Read its output with job_output.`;
    driver.pushWire(
      dshWire('user/message', 33, {
        id: 'msg-job-done',
        role: 'user',
        content: [{ type: 'text', text: jobNotice }],
        source: { kind: 'tool-jobs', summary: jobNotice },
      }),
    );
    expect(backgroundStatus(driver.events).at(-1)).toEqual({ change: 'terminated', alive: 0, pending: 0 });
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });
  });
});
