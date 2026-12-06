/**
 * 三引擎公开驱动的确定性故障注入（不 spawn 真 CLI、不随机）。
 *
 * 每个用例都先制造“缺失终态”，用 finalize 的 openTurns 证明监视器确实看见故障；
 * 再用公开 cancel / 明确终态帧收口，证明监视器归零。缺夹具/缺帧时会超时或断言红。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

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
  const dshRpcMock = vi.fn<typeof actual.dshRpc>();
  const mod = { ...actual, dshRpc: dshRpcMock };
  // 幂等控制面 RPC（session/create 等）走 protocol 内的超时重试封装；
  // 测试只桩传输层，封装必须同样落到桩上，否则会真发 fetch。
  mod.dshRpcWithTimeoutRetry = async (opts) => {
    const firstConn = opts.conn();
    if (!firstConn) return undefined;
    const firstCall = await dshRpcMock(firstConn, opts.endpoint, opts.args, opts.timeoutMs);
    if (firstCall.ok || !actual.isDshRpcTimeout(firstCall) || opts.isAborted?.()) return firstCall;
    opts.onTimeoutRetry?.(actual.dshRpcFailureDetail(firstCall));
    const retryConn = opts.conn();
    if (!retryConn) return firstCall;
    return dshRpcMock(retryConn, opts.endpoint, opts.args, opts.timeoutMs);
  };
  return mod;
});

vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import {
  dshRpc,
  type DshRpcCall,
} from '../../src/main/engine/dsh/protocol';
import { readWireFrames } from '../snapshot/replay';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import { promptResultOk } from '../../src/main/engine/omp/fixtures/rpcSamples';
import {
  FAKE_KAP_PROMPT_ID,
  FakeKapServer,
  startKimiPublicPipeline,
  waitUntil,
  withDeadline,
  type KimiPublicPipeline,
} from '../helpers/engineCompatibility/kimiDriver';
import type { ConversationOutcome } from '../../src/main/engine/kimi/kapTranscriptTypes';

const roots: string[] = [];
const dshDrivers: DshTestDriver[] = [];
const ompHarnesses: OmpTestHarness[] = [];
const kimiRigs: KimiPublicPipeline[] = [];
let root = '';

const DSH_SESSION_ID = 'dsh-fault-session';
const DSH_SNAPSHOT = { engine: 'dsh', scenario: 'assistant-stream-text' };
const TURN_ID = 't1';
const STEP_ID = 't1.0';
const FRAME_ID = 't1.0.f1';
const REPLY = 'fault injection reply';
/** 固定未来时间：既确定，又晚于 attachedAt，避免被判成冷启动 adopted turn。 */
const STARTED_AT = '2099-01-01T00:00:00.000Z';
const ENDED_AT = '2099-01-01T00:00:01.000Z';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-engine-faults-'));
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

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTurnEndFrame(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // wire 行是传输信封 { channel, direction, payload }；payload 里还可能是 dsh 的
  // item 包装（{ type:'item', value:{ type:'event', event } }）。逐层剥到事件本身，
  // 否则录制器一换包装（2026-11-11 起）就会把「有 turn/end」误判成「没有」。
  const payload = isRecord(value.payload) ? value.payload : value;
  const inner = isRecord(payload.value) ? payload.value : payload;
  const event = isRecord(inner.event) ? inner.event : inner;
  return event.type === 'turn/end';
}

function makeDshDriver(): DshTestDriver {
  const cwd = join(root, 'dsh-cwd');
  mkdirSync(cwd, { recursive: true });
  const driver = new DshTestDriver({ sessionId: DSH_SESSION_ID, cwd });
  dshDrivers.push(driver);
  return driver;
}

function makeOmpHarness(): OmpTestHarness {
  const cwd = join(root, 'omp-cwd');
  const sessionDir = join(root, 'omp-sessions');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const harness = createOmpTestHarness({
    cwd,
    sessionDir,
    omitPromptResult: true,
  });
  ompHarnesses.push(harness);
  return harness;
}

async function makeKimiRig(): Promise<KimiPublicPipeline> {
  const cwd = join(root, 'kimi-cwd');
  mkdirSync(cwd, { recursive: true });
  const rig = await startKimiPublicPipeline({ cwd });
  kimiRigs.push(rig);
  await rig.driver.start();
  await rig.server.waitForSubscription();
  return rig;
}

function sendKimiRunning(server: FakeKapServer): void {
  server.sendTurnStarted({
    turn_id: TURN_ID,
    ordinal: 1,
    kind: 'agent',
    status: 'running',
    started_at: STARTED_AT,
    steps: [],
  });
  server.sendItemStarted(TURN_ID, {
    type: 'user_message',
    item_id: `${TURN_ID}.um`,
    status: 'ended',
    created_at: STARTED_AT,
    prompt_ids: [FAKE_KAP_PROMPT_ID],
    placement: 'opener',
    origin: { kind: 'user' },
    text: 'prompt',
  });
  server.sendItemStarted(TURN_ID, {
    type: 'assistant_message',
    item_id: FRAME_ID,
    status: 'running',
    created_at: STARTED_AT,
    text: REPLY,
  });
}

function sendKimiEnded(server: FakeKapServer, outcome: ConversationOutcome): void {
  server.sendTurnEnded({
    turn_id: TURN_ID,
    ordinal: 1,
    kind: 'agent',
    status: 'ended',
    outcome,
    started_at: STARTED_AT,
    ended_at: ENDED_AT,
    steps: [],
  });
}

describe('engine compatibility deterministic faults', () => {
  it('dsh：删掉 turn/end 后 finalize 先见 open turn，cancel+aborted 终态结清', async () => {
    const driver = makeDshDriver();
    await driver.start();

    const pending = driver.prompt('dsh fault: missing turn/end');
    pending.catch(() => undefined);
    await waitUntil(
      () => driver.events.some((event) => event.type === 'turn.started'),
      'dsh turn.started',
    );

    // 录制器自 2026-11-11 起按**传输信封**落 wire（{ channel, direction, payload }）；
    // 回放要喂给 host 的是 payload 本身（dsh 的 item 帧），不是信封。
    const frames = readWireFrames(DSH_SNAPSHOT).flatMap((frame) => {
      if (!isRecord(frame) || !('channel' in frame)) return [frame];
      if (frame.channel !== 'ws' || frame.direction !== 'in' || !isRecord(frame.payload)) return [];
      return ['value' in frame.payload ? frame.payload.value : frame.payload];
    });
    const withoutTurnEnd = frames.filter((frame) => !isTurnEndFrame(frame));
    expect(frames.length - withoutTurnEnd.length).toBe(1);
    expect(withoutTurnEnd.length).toBeGreaterThan(0);
    driver.replaySnapshot(withoutTurnEnd);

    expect(
      // 录制夹具经脱敏器处理（正文替换成 `<text:length=N>` 占位），不能断言真实措辞；
      // 这里只证明「重放确实产出了助手正文」，正文保真由 dsh 回放/快照用例守。
      driver.remoteMessages.some((message) => message.kind === 'text' && message.text.length > 0),
    ).toBe(true);

    const before = driver.finalize();
    expect(before.openTurns).toEqual([1]);
    expect(before.ok).toBe(false);

    await driver.cancel();
    const terminal = driver.pushTurnEnd('aborted');
    expect(terminal).toMatchObject({ kind: 'turnEnd' });
    await withDeadline(pending, 'dsh aborted terminal', 15_000);
    await driver.settleChanges();

    const ends = eventsOf(driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('cancelled');

    const after = driver.finalize();
    expect(after.openTurns).toEqual([]);
    expect(after.activeRetries).toEqual([]);
    expect(after.unsettledPermissions).toEqual([]);
    expect(after.violations).toEqual([]);
    expect(after.ok).toBe(true);
    expect(driver.errors).toEqual([]);
  });

  it('omp：删掉 prompt_result 后 finalize 先见 open turn，cancel 后 aborted 收口', async () => {
    const harness = makeOmpHarness();
    await harness.start();
    const fake = harness.fake;

    const pending = harness.driver.prompt('omp fault: missing prompt_result');
    pending.catch(() => undefined);
    await vi.waitFor(
      () => {
        expect(fake.requests.some((frame) => frame.type === 'prompt')).toBe(true);
        expect(fake.inbound.some((frame) => frame.type === 'agent_end')).toBe(true);
      },
      { timeout: 15_000 },
    );
    expect(fake.inbound.some((frame) => frame.type === 'prompt_result')).toBe(false);

    const before = harness.driver.finalize();
    expect(before.openTurns).toEqual([1]);
    expect(before.ok).toBe(false);

    await harness.driver.cancel();
    await withDeadline(pending, 'omp aborted prompt_result', 15_000);
    expect(fake.inbound.find((frame) => frame.type === 'prompt_result')).toMatchObject({
      status: 'aborted',
    });

    const ends = eventsOf(harness.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('cancelled');

    await harness.driver.settleChanges();
    expect(harness.driver.errors).toEqual([]);
    const after = harness.driver.finalize();
    expect(after.openTurns).toEqual([]);
    expect(after.activeRetries).toEqual([]);
    expect(after.unsettledPermissions).toEqual([]);
    expect(after.violations).toEqual([]);
    expect(after.ok).toBe(true);
  });

  it('kimi：删掉 turn.completed 后先见 open turn，cancelled 终态结清', async () => {
    const rig = await makeKimiRig();
    const pending = rig.driver.prompt('kimi fault: missing turn.completed');
    pending.catch(() => undefined);
    await rig.server.waitForPrompt();
    sendKimiRunning(rig.server);
    await waitUntil(
      () => rig.driver.events.some((event) => event.type === 'turn.started'),
      'kimi turn.started',
    );

    const before = rig.driver.finalize();
    expect(before.openTurns).toEqual([1]);
    expect(before.ok).toBe(false);

    const cancellation = rig.driver.cancel();
    await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path.endsWith(':abort') &&
        request.path.includes('/prompts/'),
      'kimi prompt :abort',
    );
    await cancellation;
    sendKimiEnded(rig.server, 'interrupted');
    await withDeadline(pending, 'kimi cancelled turn', 15_000);
    await rig.driver.settleChanges();

    const ends = eventsOf(rig.driver.events, 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.stopReason).toBe('cancelled');

    const after = rig.driver.finalize();
    expect(after.openTurns).toEqual([]);
    expect(after.activeRetries).toEqual([]);
    expect(after.unsettledPermissions).toEqual([]);
    expect(after.violations).toEqual([]);
    expect(after.ok).toBe(true);
    expect(rig.driver.errors).toEqual([]);
  });

  it('kimi 6836ecee：retrying 后缺 step.completed 但 turn.completed，recovered 必须先于 turn.ended', async () => {
    const rig = await makeKimiRig();
    const pending = rig.driver.prompt('kimi retry regression');
    pending.catch(() => undefined);
    await rig.server.waitForPrompt();
    sendKimiRunning(rig.server);
    await waitUntil(
      () => rig.driver.events.some((event) => event.type === 'turn.started'),
      'kimi turn.started',
    );

    rig.server.sendTurnUpdated(TURN_ID, {
      retry: {
        attempt: 0,
        next_attempt: 1,
        max_attempts: 3,
        delay_ms: 500,
        error: { name: 'rate_limit', message: 'rate limit' },
      },
    });
    await waitUntil(
      () => rig.driver.events.some((event) => event.type === 'turn.retry.scheduled'),
      'kimi retry scheduled',
    );

    // 关键故障：只发 turn.ended，不发 step.completed。
    sendKimiEnded(rig.server, 'completed');
    await withDeadline(pending, 'kimi completed turn', 15_000);

    const events = rig.driver.events;
    const recoveredIndex = events.findIndex((event) => event.type === 'turn.retry.recovered');
    const endedIndex = events.findIndex((event) => event.type === 'turn.ended');
    expect(recoveredIndex).toBeGreaterThanOrEqual(0);
    expect(endedIndex).toBeGreaterThan(recoveredIndex);
    expect(eventsOf(events, 'turn.retry.recovered')).toHaveLength(1);

    const report = rig.driver.finalize();
    expect(report.activeRetries).toEqual([]);
    expect(report.violations).toEqual([]);
    expect(report.openTurns).toEqual([]);

    await rig.driver.settleChanges();
    expect(rig.driver.errors).toEqual([]);
  });

  it('重复终态帧：三引擎都只收一条 turn.ended，消息不重复', async () => {
    const dsh = makeDshDriver();
    await dsh.start();
    const dshPrompt = dsh.prompt('dsh duplicate terminal');
    await waitUntil(
      () => dsh.events.some((event) => event.type === 'turn.started'),
      'dsh turn.started',
    );
    dsh.pushTurnEnd('completed');
    await dshPrompt;
    dsh.pushTurnEnd('completed');
    await dsh.settleChanges();
    expect(eventsOf(dsh.events, 'turn.ended')).toHaveLength(1);
    expect(dsh.messages.filter((message) => message.kind === 'text')).toHaveLength(0);
    expect(dsh.finalize().violations).toEqual([]);

    const omp = makeOmpHarness();
    await omp.start();
    const ompPrompt = omp.driver.prompt('omp duplicate terminal');
    await vi.waitFor(
      () =>
        expect(
          omp.fake.inbound.some((frame) => frame.type === 'agent_end'),
        ).toBe(true),
      { timeout: 15_000 },
    );
    const ompPromptId = String(omp.fake.requests.findLast((frame) => frame.type === 'prompt')!.id);
    omp.fake.emitLate(promptResultOk(ompPromptId));
    await ompPrompt;
    omp.fake.emitLate(promptResultOk(ompPromptId));
    await omp.driver.settleChanges();
    expect(eventsOf(omp.driver.events, 'turn.ended')).toHaveLength(1);
    expect(omp.driver.finalize().violations).toEqual([]);

    const kimi = await makeKimiRig();
    const kimiPrompt = kimi.driver.prompt('kimi duplicate terminal');
    await kimi.server.waitForPrompt();
    sendKimiRunning(kimi.server);
    sendKimiEnded(kimi.server, 'completed');
    await withDeadline(kimiPrompt, 'kimi completed turn', 15_000);
    sendKimiEnded(kimi.server, 'completed');
    await kimi.driver.settleChanges();
    expect(eventsOf(kimi.driver.events, 'turn.ended')).toHaveLength(1);
    expect(kimi.driver.finalize().violations).toEqual([]);
  });

  it('取消后的迟到帧：三引擎都不得再产出新事件或污染消息', async () => {
    const dsh = makeDshDriver();
    await dsh.start();
    const dshPrompt = dsh.prompt('dsh late frame after cancel');
    await waitUntil(
      () => dsh.events.some((event) => event.type === 'turn.started'),
      'dsh turn.started',
    );
    await dsh.cancel();
    dsh.pushTurnEnd('aborted');
    await withDeadline(dshPrompt, 'dsh cancelled turn', 15_000);
    await dsh.settleChanges();
    const dshEvents = dsh.events.length;
    const dshMessages = JSON.stringify(dsh.messages);
    dsh.pushWire({
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: 'late-attempt',
        revision: 1,
        index: 0,
        time: 9,
        chunk: { type: 'text-delta', text: '迟到正文' },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dsh.events).toHaveLength(dshEvents);
    expect(JSON.stringify(dsh.messages)).toBe(dshMessages);

    const omp = makeOmpHarness();
    await omp.start();
    const ompPrompt = omp.driver.prompt('omp late frame after cancel');
    await vi.waitFor(
      () => expect(omp.fake.inbound.some((frame) => frame.type === 'agent_start')).toBe(true),
      { timeout: 15_000 },
    );
    await omp.driver.cancel();
    await withDeadline(ompPrompt, 'omp cancelled turn', 15_000);
    await omp.driver.settleChanges();
    const ompEvents = omp.driver.events.length;
    const ompMessages = JSON.stringify(omp.driver.messages);
    omp.fake.emitLate({
      type: 'message_update',
      messageId: 'msg-late',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'late text' },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(omp.driver.events).toHaveLength(ompEvents);
    expect(JSON.stringify(omp.driver.messages)).toBe(ompMessages);

    const kimi = await makeKimiRig();
    const kimiPrompt = kimi.driver.prompt('kimi late frame after cancel');
    await kimi.server.waitForPrompt();
    sendKimiRunning(kimi.server);
    await waitUntil(
      () => kimi.driver.events.some((event) => event.type === 'turn.started'),
      'kimi turn.started',
    );
    const cancellation = kimi.driver.cancel();
    await kimi.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path.endsWith(':abort') &&
        request.path.includes('/prompts/'),
      'kimi prompt :abort',
    );
    await cancellation;
    sendKimiEnded(kimi.server, 'interrupted');
    await withDeadline(kimiPrompt, 'kimi cancelled turn', 15_000);
    await kimi.driver.settleChanges();
    const kimiEvents = kimi.driver.events.length;
    const kimiMessages = JSON.stringify(kimi.driver.messages);
    kimi.server.sendItemStarted(TURN_ID, {
      type: 'assistant_message',
      item_id: `${STEP_ID}.late`,
      status: 'running',
      created_at: ENDED_AT,
      text: '迟到正文',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(kimi.driver.events).toHaveLength(kimiEvents);
    expect(JSON.stringify(kimi.driver.messages)).toBe(kimiMessages);
  });
});
