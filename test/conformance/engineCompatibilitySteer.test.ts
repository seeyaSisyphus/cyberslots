/**
 * 引擎兼容性 · steer 全生命周期（公开管线）。
 *
 * 只经公开入口（`EngineTestDriver.steer/cancelSteer/cancel/prompt` + 各引擎公开
 * 帧注入）驱动真适配器，下游仍是真实 `foldMessages` / `ChangeTracker` /
 * `toRemoteMessages`。能力位以 `@shared/engineCapabilities` 的
 * `steer` / `steerCancel` / `steerAck` 为准，逐引擎分档断言，不统一假设：
 *
 *   · dsh      — steer N / cancel N / ack N：回显 `rpcId` → `steer.confirmed`；
 *                取消收尾在 `turn.ended` 前逐条 `steer.cancelled`(engine)；
 *                `cancelSteer` 按 `agent/inbox/spliced` 的 itemId 撤回(reason:user)；
 *   · opencode — steer N / cancel N / ack N：`session.inbox.*` 对账确认/撤回；
 *   · claude   — steer N / cancel N / ack N：`command_lifecycle{started}` → confirmed
 *                （重复命运帧幂等）、`cancel_async_message` → cancelled(user)；
 *   · codex    — steer N / cancel U / ack N：`item/started userMessage.clientId` → confirmed；
 *                `turn.completed` 后清账，迟到的 pending input 不再确认；
 *   · kimi/omp/pi/antigravity — steer N / cancel U / ack E：受理即 true，不产
 *                `steer.confirmed`，`cancelSteer` 返回 `'unsupported'`；
 *   · qoder    — steer U / cancel U：公开接口不存在（负锚点）。
 *
 * 契约：504（未消费 steer 在 `turn.ended` 前逐条 `steer.cancelled`）、
 *       BP-ENG-006（撤回后再引导 409 必须返回未投递）。
 *
 * 管线边界：`EngineTestDriver` **不拉 SessionManager**，故 `user.echo` 的延迟/去重
 * 不在本文件断言范围 —— 这里钉死适配器侧的 `steer.confirmed` / `steer.cancelled`
 * 时序与去重；SessionManager 的 echo 语义见其自身单测。
 * electron / dshRpc 只做传输边界替身；fold / ChangeTracker / 投影全部真实。
 */
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { capabilityOf } from '@shared/engineCapabilities';
import type { EngineEvent } from '@shared/types';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

vi.mock('../../src/main/engine/dsh/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/protocol')>();
  return { ...actual, dshRpc: vi.fn() };
});

vi.mock('../../src/main/engine/dsh/resolveDsh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/engine/dsh/resolveDsh')>();
  return { ...actual, warmDshProbe: () => undefined };
});

import {
  dshRpc,
  type DshRpcCall,
} from '../../src/main/engine/dsh/protocol';
import { initLogger } from '../../src/main/log/logger';
import type { EngineAdapter } from '../../src/main/engine/EngineAdapter';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { createAntigravityHarness } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import {
  createEngineEventSource,
  EngineTestDriver,
} from '../helpers/engineCompatibility/driver';
import { writeClaudeControlFakeCli, readClaudeControlInbound } from '../helpers/engineCompatibility/claudeControlFakeCli';
import { writeCodexFakeAppServer, readCodexInbound } from '../helpers/engineCompatibility/codexFakeAppServer';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import { startKimiPublicPipeline, type KimiPublicPipeline } from '../helpers/engineCompatibility/kimiDriver';
import { OpencodeTestDriver } from '../helpers/engineCompatibility/opencodeDriver';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';
import { QoderTestDriver } from '../helpers/engineCompatibility/qoderDriver';

const SESSION_ID = 'dsh-steer-session';
const roots: string[] = [];
const drivers: DshTestDriver[] = [];
const harnesses: OmpTestHarness[] = [];
const opencodeDrivers: OpencodeTestDriver[] = [];
const kimiRigs: KimiPublicPipeline[] = [];
const rpcCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];

let cwd = '';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从 `session/prompt` 的公开出站 args 里读客户端铸造的 requestId。 */
function promptRequestId(args: Record<string, unknown>): string {
  const request = args.request;
  if (!isRecord(request) || typeof request['requestId'] !== 'string') {
    throw new Error(`session/prompt args 缺 request.requestId: ${JSON.stringify(args)}`);
  }
  return request['requestId'];
}

function promptMode(args: Record<string, unknown>): unknown {
  const request = args.request;
  return isRecord(request) ? request.mode : undefined;
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-steer-lifecycle-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  cwd = join(root, 'work');
  mkdirSync(state.userData, { recursive: true });
  // logger 的 dirReady 是模块级单例；跨测试换 userData 后它不会再 mkdir。
  mkdirSync(join(state.userData, 'logs'), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  initLogger();

  rpcCalls.length = 0;
  vi.mocked(dshRpc).mockReset();
  vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint, args): Promise<DshRpcCall> => {
    rpcCalls.push({ endpoint, args });
    switch (endpoint) {
      case 'session/create':
        return { ok: true, value: { sessionId: SESSION_ID } };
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
  for (const driver of drivers.splice(0)) {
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
  for (const harness of harnesses.splice(0)) {
    await harness.driver.settleChanges().catch(() => undefined);
    await harness.driver.dispose().catch(() => undefined);
  }
  for (const driver of opencodeDrivers.splice(0)) {
    await driver.settleChanges().catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
  for (const rig of kimiRigs.splice(0)) {
    await rig.teardown().catch(() => undefined);
  }
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.mocked(dshRpc).mockReset();
});

function makeDriver(): DshTestDriver {
  const driver = new DshTestDriver({ sessionId: SESSION_ID, cwd });
  drivers.push(driver);
  return driver;
}

async function waitForTurnStarted(driver: EngineTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
  }, { timeout: 15_000 });
}

/** `user/message` 的 wire 形状：source.rpcId = session/prompt 的 requestId（消费确认锚点）。 */
function pushUserMessageWire(
  driver: DshTestDriver,
  input: { rpcId?: string; messageId: string; text: string },
): void {
  driver.pushWire({
    type: 'event',
    event: {
      type: 'user/message',
      seq: 900,
      time: 900,
      data: {
        turn: 1,
        step: 1,
        id: input.messageId,
        role: 'user',
        source: {
          kind: 'user',
          ...(input.rpcId === undefined ? {} : { rpcId: input.rpcId }),
        },
        content: [{ type: 'text', text: input.text }],
      },
    },
  });
}

describe('dsh steer 生命周期（公开管线）', () => {
  it('活跃回合内 steer 返回 true', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('开始');
    await waitForTurnStarted(driver);

    const accepted = await driver.steer('换个方向', undefined, 'msg-steer-1');
    expect(accepted).toBe(true);
    const steerCall = rpcCalls.findLast((call) => call.endpoint === 'session/prompt');
    expect(steerCall).toBeDefined();
    expect(promptMode(steerCall!.args)).toBe('steer');

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('user/message 回显 rpcId → steer.confirmed 恰一条且 messageId 对齐', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('开始');
    await waitForTurnStarted(driver);

    expect(await driver.steer('确认这条', undefined, 'msg-steer-ack-1')).toBe(true);
    const steerCall = rpcCalls.findLast((call) => call.endpoint === 'session/prompt')!;
    const requestId = promptRequestId(steerCall.args);
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(0);

    // 引擎真正消费（落库）该注入：user/message 带 source.rpcId 回显。
    pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-ack-1',
      text: '确认这条',
    });

    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);
    }, { timeout: 15_000 });
    expect(eventsOf(driver.events, 'steer.confirmed')[0]).toMatchObject({
      turnId: 1,
      messageId: 'msg-steer-ack-1',
    });

    // 同一条注入再回显一次也不得重复确认（台账已释放）。
    pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-ack-1',
      text: '确认这条',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('无活跃回合时 steer 返回 false，且不下发 session/prompt', async () => {
    const driver = makeDriver();
    await driver.start();
    expect(await driver.steer('空闲引导', undefined, 'msg-idle-1')).toBe(false);
    expect(rpcCalls.some((call) => call.endpoint === 'session/prompt')).toBe(false);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('取消收尾：未消费 steer 在 turn.ended 前逐条 steer.cancelled(engine)', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('取消这个回合');
    await waitForTurnStarted(driver);

    expect(await driver.steer('第一条引导', undefined, 'msg-cancel-a')).toBe(true);
    expect(await driver.steer('第二条引导', undefined, 'msg-cancel-b')).toBe(true);
    expect(
      rpcCalls.filter(
        (call) => call.endpoint === 'session/prompt' && promptMode(call.args) === 'steer',
      ),
    ).toHaveLength(2);

    await driver.cancel();
    driver.pushTurnEnd('aborted');
    await prompt;
    await driver.settleChanges();

    const cancelled = eventsOf(driver.events, 'steer.cancelled');
    expect(cancelled).toHaveLength(2);
    expect(cancelled.map((event) => event.messageId)).toEqual(['msg-cancel-a', 'msg-cancel-b']);
    expect(cancelled.every((event) => event.reason === 'engine')).toBe(true);

    // 契约 504：逐条撤回必须发生在唯一 turn.ended 之前。
    const endIndex = driver.events.findIndex((event) => event.type === 'turn.ended');
    expect(endIndex).toBeGreaterThanOrEqual(0);
    for (const event of cancelled) {
      expect(driver.events.indexOf(event)).toBeLessThan(endIndex);
    }
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(eventsOf(driver.events, 'turn.ended')[0]).toMatchObject({ stopReason: 'cancelled' });
    expect(driver.finalize().violations).toEqual([]);
  });

  it('迟到确认：turn.ended 后的 rpcId 回显不复活回合、不补发 steer.confirmed', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('收尾');
    await waitForTurnStarted(driver);

    expect(await driver.steer('迟到确认', undefined, 'msg-late-1')).toBe(true);
    const requestId = promptRequestId(
      rpcCalls.findLast((call) => call.endpoint === 'session/prompt')!.args,
    );

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    const eventsAtEnd = driver.events.length;
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);

    pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-late-1',
      text: '迟到确认',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(0);
    expect(eventsOf(driver.events, 'turn.started')).toHaveLength(1);
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.events.length).toBe(eventsAtEnd);
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().openTurns).toEqual([]);
  });

  it('cancelSteer 走 updateQueue remove：user 撤回后迟到消费回显不得再确认', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('取消引导');
    await waitForTurnStarted(driver);

    expect(await driver.steer('要撤回', undefined, 'msg-user-cancel')).toBe(true);
    const steerCall = rpcCalls.findLast(
      (call) => call.endpoint === 'session/prompt' && promptMode(call.args) === 'steer',
    )!;
    const requestId = promptRequestId(steerCall.args);
    // 引擎受理后把消息插入 next-step：itemId 才是 updateQueue 的撤回坐标。
    driver.pushWire({
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 901,
        time: 901,
        data: {
          target: 'next-step',
          start: 0,
          inserted: [
            {
              id: 'dsh-inbox-1',
              role: 'user',
              content: [{ type: 'text', text: '要撤回' }],
              source: { kind: 'user', rpcId: requestId },
            },
          ],
        },
      },
    });

    await expect(driver.cancelSteer('msg-user-cancel')).resolves.toBe('cancelled');
    const remove = rpcCalls.findLast((call) => call.endpoint === 'session/updateQueue');
    expect(remove?.args).toEqual({
      request: { sessionId: SESSION_ID, itemId: 'dsh-inbox-1', action: { kind: 'remove' } },
    });
    const cancelled = eventsOf(driver.events, 'steer.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ messageId: 'msg-user-cancel', reason: 'user' });

    // 撤回已清账：同 rpcId 的迟到消费回显不得补确认。
    pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-cancelled-1',
      text: '要撤回',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(eventsOf(driver.events, 'steer.confirmed')).toEqual([]);

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('native cancelSteer：spliced 回填 itemId → session/updateQueue remove，steer.cancelled(user) 一条', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('撤回引导');
    await waitForTurnStarted(driver);

    expect(await driver.steer('待撤回的引导', undefined, 'msg-native-cancel')).toBe(true);
    const steerCall = rpcCalls.findLast(
      (call) => call.endpoint === 'session/prompt' && promptMode(call.args) === 'steer',
    )!;
    const requestId = promptRequestId(steerCall.args);

    // 引擎受理 steer 后把消息插入 next-step，回显 `inserted[].id`(= updateQueue 的
    // itemId) 与 `source.rpcId`(= prompt requestId) —— 撤回的唯一坐标。
    driver.pushWire({
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 950,
        time: 950,
        data: {
          target: 'next-step',
          start: 0,
          inserted: [
            {
              id: 'item-native-cancel-1',
              role: 'user',
              content: [{ type: 'text', text: '待撤回的引导' }],
              source: { kind: 'user', rpcId: requestId },
            },
          ],
        },
      },
    });

    await expect(driver.cancelSteer('msg-native-cancel')).resolves.toBe('cancelled');
    const update = rpcCalls.findLast((call) => call.endpoint === 'session/updateQueue');
    expect(update?.args).toMatchObject({
      request: {
        sessionId: SESSION_ID,
        itemId: 'item-native-cancel-1',
        action: { kind: 'remove' },
      },
    });
    const cancelled = eventsOf(driver.events, 'steer.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ messageId: 'msg-native-cancel', reason: 'user' });
    // 撤回单条 steer 不中止回合。
    expect(eventsOf(driver.events, 'turn.ended')).toEqual([]);

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('native cancelSteer：引擎报 queue-item-not-found → consumed，不假装已撤回', async () => {
    vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint, args): Promise<DshRpcCall> => {
      rpcCalls.push({ endpoint, args });
      if (endpoint === 'session/updateQueue') {
        return { ok: false, error: { code: 'session/queue-item-not-found', message: 'already consumed' } };
      }
      switch (endpoint) {
        case 'session/create':
          return { ok: true, value: { sessionId: SESSION_ID } };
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

    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('已被取走的引导');
    await waitForTurnStarted(driver);

    expect(await driver.steer('已被取走的引导', undefined, 'msg-native-consumed')).toBe(true);
    const steerCall = rpcCalls.findLast(
      (call) => call.endpoint === 'session/prompt' && promptMode(call.args) === 'steer',
    )!;
    const requestId = promptRequestId(steerCall.args);
    driver.pushWire({
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: 951,
        time: 951,
        data: {
          target: 'next-step',
          start: 0,
          inserted: [
            {
              id: 'item-native-consumed-1',
              role: 'user',
              content: [{ type: 'text', text: '已被取走的引导' }],
              source: { kind: 'user', rpcId: requestId },
            },
          ],
        },
      },
    });

    await expect(driver.cancelSteer('msg-native-consumed')).resolves.toBe('consumed');
    // 撤回失败必须如实报「已被回合取走」，不得伪造 steer.cancelled。
    expect(eventsOf(driver.events, 'steer.cancelled')).toEqual([]);
    expect(eventsOf(driver.events, 'turn.ended')).toEqual([]);

    pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-consumed-1',
      text: '已被取走的引导',
    });
    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });
});

describe('omp steer 生命周期（公开管线）', () => {
  it('受理即 true（emulated ack）；cancelSteer 为 unsupported 且不产 steer.cancelled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-steer-omp-'));
    roots.push(root);
    const ompCwd = join(root, 'work');
    const sessionDir = join(root, 'sessions');
    state.userData = join(root, 'userData');
    mkdirSync(ompCwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    // autoCompletePrompts=false：回合保持开启，steer 的「在途」语义可被公开断言。
    const harness = createOmpTestHarness({ cwd: ompCwd, sessionDir, autoCompletePrompts: false });
    harnesses.push(harness);
    await harness.start();

    const prompt = harness.driver.prompt('开始');
    await waitForTurnStarted(harness.driver);

    expect(await harness.driver.steer('插一句话', undefined, 'msg-omp-steer-1')).toBe(true);
    expect(harness.fake.requests.filter((frame) => frame.type === 'steer')).toHaveLength(1);
    // omp 的 RPC 不回声任何 client id：本端刻意不产确认事件。
    expect(eventsOf(harness.driver.events, 'steer.confirmed')).toEqual([]);

    expect(await harness.driver.cancelSteer('msg-omp-steer-1')).toBe('unsupported');
    expect(eventsOf(harness.driver.events, 'steer.cancelled')).toEqual([]);

    await harness.driver.cancel();
    await prompt;
    await harness.driver.settleChanges();

    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(1);
    expect(harness.driver.finalize().violations).toEqual([]);
  });
});

describe('opencode steer 生命周期（公开管线）', () => {
  it('delivered 对账确认、cancelSteer 事件裁决撤回；撤回后 409 重投必须返回未投递', async () => {
    const driver = new OpencodeTestDriver({ cwd });
    opencodeDrivers.push(driver);
    // 只对「已撤回的 steer id 重投」注入 409（BP-ENG-006），其余请求照旧走假 HTTP。
    let afterCancel = false;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url).pathname;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (
        afterCancel &&
        init?.method === 'POST' &&
        /^\/api\/session\/[^/]+\/prompt$/.test(path) &&
        isRecord(body) &&
        body['id'] === 'msg_oc-steer-b'
      ) {
        return new Response(
          JSON.stringify({
            _tag: 'ConflictError',
            message: 'Prompt message ID conflicts with an existing durable record: msg_oc-steer-b',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return driver.http.fetch(input, init);
    });

    await driver.start();
    const prompt = driver.prompt('开始');
    await waitForTurnStarted(driver);

    // 1) delivered = 引擎真正消费 → steer.confirmed（openCode steerAck = N）。
    expect(await driver.steer('第一条引导', undefined, 'oc-steer-a')).toBe(true);
    const firstPost = driver.http.calls.findLast(
      (call) =>
        call.method === 'POST' &&
        call.path.endsWith('/prompt') &&
        isRecord(call.body) &&
        call.body['delivery'] === 'steer',
    );
    expect(firstPost?.body).toMatchObject({ delivery: 'steer', id: 'msg_oc-steer-a' });

    driver.pushEvent('session.inbox.delivered', { inboxID: 'msg_oc-steer-a' });
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);
    }, { timeout: 15_000 });
    expect(eventsOf(driver.events, 'steer.confirmed')[0]).toMatchObject({
      turnId: 1,
      messageId: 'oc-steer-a',
    });

    // 2) cancelled = 引擎对账撤回成功（SSE 才是裁决，DELETE 的 2xx 不作数）。
    expect(await driver.steer('第二条引导', undefined, 'oc-steer-b')).toBe(true);
    const cancellation = driver.cancelSteer('oc-steer-b');
    await vi.waitFor(() => {
      expect(
        driver.http.calls.some(
          (call) => call.method === 'DELETE' && call.path.endsWith('/inbox/msg_oc-steer-b'),
        ),
      ).toBe(true);
    }, { timeout: 15_000 });
    driver.pushEvent('session.inbox.cancelled', { inboxID: 'msg_oc-steer-b' });

    await expect(cancellation).resolves.toBe('cancelled');
    afterCancel = true;
    const cancelled = eventsOf(driver.events, 'steer.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ messageId: 'oc-steer-b', reason: 'user' });

    // 撤回已清待确认登记：引擎迟到的 delivered 不得反悔成确认。
    driver.pushEvent('session.inbox.delivered', { inboxID: 'msg_oc-steer-b' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);

    // 3) BP-ENG-006：撤回后同 id 重投落 409，必须按「未投递」返回 false（不谎报已入队）。
    expect(await driver.steer('撤回后重投', undefined, 'oc-steer-b')).toBe(false);
    expect(eventsOf(driver.events, 'steer.cancelled')).toHaveLength(1);
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);

    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });
});

describe('kimi steer 生命周期（公开管线）', () => {
  it('受理即 true（emulated ack）；cancelSteer 为 unsupported 且不产 steer.cancelled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-steer-kimi-'));
    roots.push(root);
    const kimiCwd = join(root, 'work');
    state.userData = join(root, 'userData');
    mkdirSync(kimiCwd, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const rig = await startKimiPublicPipeline({ cwd: kimiCwd });
    kimiRigs.push(rig);
    await rig.start();
    await rig.server.waitForSubscription();
    rig.server.sendReset();

    const prompt = rig.driver.prompt('开始');
    await rig.server.waitForPrompt();
    // steer 会再 POST 一次 /prompts（引擎分配第二个 prompt id）：本回合归属必须钉在
    // 最初那次 prompt id 上，否则 completed 终态不落本回合、prompt 永不结算。
    const promptId = rig.server.promptId;

    const turnId = 'kimi-steer-turn-1';
    const stepId = 'kimi-steer-turn-1.0';
    const startedAt = new Date().toISOString();
    rig.server.sendOps([
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId,
          triggerPromptId: promptId,
          ordinal: 1,
          state: 'running',
          origin: { kind: 'user' },
          steps: [],
          startedAt,
        },
      },
      {
        op: 'step.upsert',
        turnId,
        step: { kind: 'step', stepId, turnId, ordinal: 0, state: 'running', frames: [] },
      },
      {
        op: 'frame.upsert',
        turnId,
        stepId,
        frame: { kind: 'text', frameId: `${stepId}.f1`, text: '回复中', role: 'assistant' },
      },
    ]);

    expect(await rig.driver.steer('插一句话', undefined, 'kimi-steer-1')).toBe(true);
    const steerPost = await rig.server.waitForRequest(
      (request) =>
        request.method === 'POST' &&
        request.path === `/api/v1/sessions/${rig.sessionId}/prompts` &&
        JSON.stringify(request.body).includes('插一句话'),
      'steer POST /prompts',
    );
    expect(steerPost.body).toMatchObject({
      content: [{ type: 'text', text: '插一句话' }],
    });
    // KAP 的 steer 不回声 client id，本端刻意不产确认事件。
    expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);

    expect(await rig.driver.cancelSteer('kimi-steer-1')).toBe('unsupported');
    expect(eventsOf(rig.driver.events, 'steer.cancelled')).toEqual([]);

    rig.server.sendOps([
      {
        op: 'step.upsert',
        turnId,
        step: {
          kind: 'step',
          stepId,
          turnId,
          ordinal: 0,
          state: 'completed',
          frames: [],
        },
      },
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId,
          triggerPromptId: promptId,
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          steps: [],
          startedAt,
          endedAt: new Date().toISOString(),
        },
      },
    ]);
    await prompt;
    await rig.driver.settleChanges();

    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
    expect(rig.driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- claude

interface ClaudeControlRig {
  fake: ReturnType<typeof writeClaudeControlFakeCli>;
  adapter: ClaudeAdapter;
  driver: EngineTestDriver;
}

function makeClaudeControlRig(): ClaudeControlRig {
  const dir = mkdtempSync(join(tmpdir(), 'cs-steer-claude-'));
  roots.push(dir);
  const fake = writeClaudeControlFakeCli(dir);
  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter(
    { cwd: dir, cliEntry: fake.cliEntry, permissionMode: 'default', turnTimeoutMin: 0 },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'claude',
    sessionId: 'claude-steer-control',
    cwd: dir,
    eventSource: source,
    modelId: 'claude-fake-a',
  });
  return { fake, adapter, driver };
}

/** 等假 CLI 的 init（适配器回填 engineSessionId）—— steer 的 msg_lifecycle_v1 闸口在此之前不可用。 */
async function waitForClaudeInit(driver: EngineTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.some((event) => event.type === 'session.meta')).toBe(true);
  }, { timeout: 15_000 });
}

async function waitForClaudeSteerWritten(rig: ClaudeControlRig): Promise<void> {
  await vi.waitFor(() => {
    const frames = readClaudeControlInbound(rig.fake.inboundPath);
    expect(frames.some((frame) => frame.type === 'user' && typeof frame.uuid === 'string')).toBe(true);
  }, { timeout: 15_000 });
}

describe('claude steer 生命周期（真实子进程 → 公开管线）', () => {
  it('command_lifecycle started → steer.confirmed 恰一次（重复命运帧不重复确认）', async () => {
    const rig = makeClaudeControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeInit(rig.driver);

      expect(await rig.driver.steer('第一条引导', undefined, 'claude-steer-1')).toBe(true);
      await waitForClaudeSteerWritten(rig);
      // 写入成功 ≠ 已消费：确认只由命运帧承载。
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);

      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'steer.confirmed')).toHaveLength(1);
      }, { timeout: 15_000 });
      expect(eventsOf(rig.driver.events, 'steer.confirmed')[0]).toMatchObject({
        turnId: 1,
        messageId: 'claude-steer-1',
      });

      // 重复 started（重连重放/上游重发）不得再发第二条确认。
      writeFileSync(rig.fake.duplicateConfirmPath, '1', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 120));
      unlinkSync(rig.fake.duplicateConfirmPath);
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toHaveLength(1);

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });

  it('cancelSteer 走 cancel_async_message：cancelled(user) 后命运帧不得再确认', async () => {
    const rig = makeClaudeControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeInit(rig.driver);

      expect(await rig.driver.steer('要撤回的引导', undefined, 'claude-steer-cancel')).toBe(true);
      await waitForClaudeSteerWritten(rig);

      await expect(rig.driver.cancelSteer('claude-steer-cancel')).resolves.toBe('cancelled');
      const cancelled = eventsOf(rig.driver.events, 'steer.cancelled');
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({ messageId: 'claude-steer-cancel', reason: 'user' });

      // 撤回成功的 uuid 已清账：迟到的“已消费”命运帧不得补确认。
      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });

  it('turn.ended 后的迟到命运帧不复活回合、不改变消息/远程投影', async () => {
    const rig = makeClaudeControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('收尾');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeInit(rig.driver);

      expect(await rig.driver.steer('迟到确认', undefined, 'claude-steer-late')).toBe(true);
      await waitForClaudeSteerWritten(rig);

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      const messagesAtEnd = JSON.stringify(rig.driver.messages);
      const remoteAtEnd = JSON.stringify(rig.driver.remoteMessages);
      const eventCountAtEnd = rig.driver.events.length;
      expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);

      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 150));

      // 回合不再起：没有新的 turn.started/turn.ended，也没有新的折叠/投影产物。
      expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(JSON.stringify(rig.driver.messages)).toBe(messagesAtEnd);
      expect(JSON.stringify(rig.driver.remoteMessages)).toBe(remoteAtEnd);
      // 适配器可能按「纯文本竞态」发一条 turnId=0 的确认哨兵（见 handleCommandLifecycle
      // 注释）；它不产生消息、不复活回合。这里钉死「至多一条、且不落在旧回合上」。
      const lateConfirmed = eventsOf(rig.driver.events, 'steer.confirmed');
      expect(lateConfirmed.length).toBeLessThanOrEqual(1);
      if (lateConfirmed.length === 1) expect(lateConfirmed[0]?.turnId).toBe(0);
      expect(rig.driver.events.length).toBeGreaterThanOrEqual(eventCountAtEnd);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });
});

// ---------------------------------------------------------------- codex

interface CodexControlRig {
  fake: ReturnType<typeof writeCodexFakeAppServer>;
  adapter: CodexAdapter;
  driver: EngineTestDriver;
}

function makeCodexControlRig(): CodexControlRig {
  const dir = mkdtempSync(join(tmpdir(), 'cs-steer-codex-'));
  roots.push(dir);
  const fake = writeCodexFakeAppServer(dir);
  const source = createEngineEventSource();
  const adapter = new CodexAdapter(
    {
      cwd: dir,
      cliEntry: fake.cliEntry,
      modelId: 'gpt-fake-a',
      permissionMode: 'default',
      turnTimeoutMin: 0,
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'codex',
    sessionId: 'codex-steer-control',
    cwd: dir,
    eventSource: source,
    modelId: 'gpt-fake-a',
  });
  return { fake, adapter, driver };
}

/** codex 的 activeCodexTurnId 由 turn/start 响应回填；等到 steer 真正被受理再继续。 */
async function steerCodex(rig: CodexControlRig, messageId: string): Promise<void> {
  await vi.waitFor(async () => {
    await expect(rig.driver.steer('codex 引导', undefined, messageId)).resolves.toBe(true);
  }, { timeout: 15_000 });
}

describe('codex steer 生命周期（真实 app-server 子进程 → 公开管线）', () => {
  it('item/started userMessage.clientId → steer.confirmed 恰一次；cancelSteer 为 unsupported', async () => {
    const rig = makeCodexControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await steerCodex(rig, 'codex-steer-1');

      const steerFrame = readCodexInbound(rig.fake.inboundPath).find(
        (frame) => frame.method === 'turn/steer',
      );
      expect(steerFrame?.params).toMatchObject({
        threadId: 'thread-fake-codex',
        clientUserMessageId: 'codex-steer-1',
      });
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);

      await expect(rig.driver.cancelSteer('codex-steer-1')).resolves.toBe('unsupported');
      expect(eventsOf(rig.driver.events, 'steer.cancelled')).toEqual([]);

      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'steer.confirmed')).toHaveLength(1);
      }, { timeout: 15_000 });
      expect(eventsOf(rig.driver.events, 'steer.confirmed')[0]).toMatchObject({
        turnId: 1,
        messageId: 'codex-steer-1',
      });

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });

  it('turn.completed 后迟到的 pending input 不得再确认/复活回合', async () => {
    const rig = makeCodexControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('收尾');
      await waitForTurnStarted(rig.driver);
      await steerCodex(rig, 'codex-steer-late');

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      const messagesAtEnd = JSON.stringify(rig.driver.messages);
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);

      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);
      expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(JSON.stringify(rig.driver.messages)).toBe(messagesAtEnd);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });
});

// ---------------------------------------------------------------- pi

describe('pi steer 生命周期（公开管线，诚实降级）', () => {
  it('受理即 true；不产 steer.confirmed；cancelSteer 为 unsupported 且不产 steer.cancelled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-steer-pi-'));
    roots.push(root);
    const piCwd = join(root, 'work');
    const sessionDir = join(root, 'sessions');
    state.userData = join(root, 'userData');
    mkdirSync(piCwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const driver = new PiTestDriver({ cwd: piCwd, sessionDir });
    try {
      await driver.start();
      const prompt = driver.prompt('开始');
      await waitForTurnStarted(driver);

      expect(await driver.steer('插一句话', undefined, 'pi-steer-1')).toBe(true);
      expect(driver.channel.last('steer')).toMatchObject({ type: 'steer', message: '插一句话' });
      // Pi 1.4.0 不回声 per-message id：能力面 steerAck=emulated，适配器不产确认事件。
      const publicAdapter: EngineAdapter = driver.adapter;
      expect(publicAdapter.steerConfirmable).toBeUndefined();
      expect(eventsOf(driver.events, 'steer.confirmed')).toEqual([]);

      await expect(driver.cancelSteer('pi-steer-1')).resolves.toBe('unsupported');
      expect(eventsOf(driver.events, 'steer.cancelled')).toEqual([]);

      driver.emitAssistantText('回复');
      driver.settleTurn(false);
      await prompt;
      await driver.settleChanges();
      expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
    }
  });
});

// ------------------------------------------------------- antigravity（agy）

describe('antigravity steer 生命周期（真实 ACP 子进程 → 公开管线）', () => {
  it('受理即 true；不产 steer.confirmed；cancelSteer 为 unsupported 且不回合中止', async () => {
    const source = createEngineEventSource();
    const triggerPath = join(cwd, 'agy-steer-finish-turn');
    const harness = createAntigravityHarness({
      eventSink: source.emit,
      promptHandler: `
        const myId = message.id;
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } });
        const trigger = ${JSON.stringify(triggerPath)};
        const timer = setInterval(() => {
          if (!fs.existsSync(trigger)) return;
          clearInterval(timer);
          result(myId, { stopReason: 'end_turn' });
        }, 20);
        timer.unref?.();
      `,
    });
    try {
      const driver = new EngineTestDriver({
        adapter: harness.adapter,
        engine: 'antigravity',
        sessionId: 'agy-steer-control',
        cwd: harness.dir,
        eventSource: source,
        modelId: 'gemini-4-argon-medium',
      });
      try {
        await driver.start();
        const prompt = driver.prompt('开始');
        await waitForTurnStarted(driver);

        expect(await driver.steer('插一句话', undefined, 'agy-steer-1')).toBe(true);
        await vi.waitFor(() => {
          const promptCalls = harness.requests().filter((message) => message.method === 'session/prompt');
          expect(promptCalls.length).toBeGreaterThanOrEqual(2);
        }, { timeout: 15_000 });
        const publicAdapter: EngineAdapter = harness.adapter;
        expect(publicAdapter.steerConfirmable).toBeUndefined();
        expect(eventsOf(driver.events, 'steer.confirmed')).toEqual([]);

        await expect(driver.cancelSteer('agy-steer-1')).resolves.toBe('unsupported');
        expect(eventsOf(driver.events, 'steer.cancelled')).toEqual([]);

        writeFileSync(triggerPath, '1', 'utf8');
        await prompt;
        await driver.settleChanges();
        expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
        expect(driver.finalize().violations).toEqual([]);
      } finally {
        await driver.dispose().catch(() => undefined);
        await driver.settleChanges().catch(() => undefined);
      }
    } finally {
      await harness.cleanup();
    }
  });
});

// ---------------------------------------------------------------- qoder

describe('qoder steer 负锚点', () => {
  it('能力面 unsupported，适配器没有 steer/cancelSteer（公开接口不存在）', async () => {
    const driver = new QoderTestDriver({ cwd });
    const publicAdapter: EngineAdapter = driver.adapter;
    expect(capabilityOf('qoder', 'steer')).toMatchObject({ state: 'unsupported' });
    expect(capabilityOf('qoder', 'steerCancel')).toMatchObject({ state: 'unsupported' });
    expect(publicAdapter.steer).toBeUndefined();
    await expect(driver.steer('不该投递', undefined, 'qoder-steer-1')).rejects.toThrow(
      /does not implement steer/,
    );
  });
});
