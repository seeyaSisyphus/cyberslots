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
 *   · kimi/omp/pi — steer N / cancel U / ack E：受理即 true，不产
 *                `steer.confirmed`，`cancelSteer` 返回 `'unsupported'`；
 *   · antigravity — steer U / cancel U / ack U：公开接口不存在（负锚点）。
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
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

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
import { initLogger } from '../../src/main/log/logger';
import type { FacetedEngineAdapter } from '../../src/main/engine/EngineAdapter';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { createAntigravityHarness } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import {
  createEngineEventSource,
  EngineTestDriver,
} from '../helpers/engineCompatibility/driver';
import { writeClaudeControlFakeCli, readClaudeControlInbound, readClaudeControlSent, type ClaudeControlInboundFrame } from '../helpers/engineCompatibility/claudeControlFakeCli';
import { writeCodexFakeAppServer, readCodexInbound, readCodexOutbound, type CodexInboundFrame } from '../helpers/engineCompatibility/codexFakeAppServer';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import { FakeKapServer, startKimiPublicPipeline, type KimiPublicPipeline } from '../helpers/engineCompatibility/kimiDriver';
import { KAP_PROMPT_ID_PATTERN } from '../../src/main/engine/kimi/kapSteerSubmit';
import {
  OPENCODE_TEST_SESSION_ID,
  OpencodeTestDriver,
} from '../helpers/engineCompatibility/opencodeDriver';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';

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

/** codex `item/started` 通知里 userMessage 的 clientId（steer 确认锚点）。 */
function codexItemClientId(frame: CodexInboundFrame): string | undefined {
  const item = frame.params?.['item'];
  return isRecord(item) && typeof item['clientId'] === 'string' ? item['clientId'] : undefined;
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
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

/** `user/message` 的 wire 形状：source.rpcId = session/prompt 的 requestId（消费确认锚点）。
 *
 *  seq **必须由驱动单调分配**（与 `turn/end` 共用同一水位）：适配器有
 *  `seq <= lastSeq` 丢帧闸门，固定 900 会让「迟到/重复回显」在进入适配器前就被
 * 丢掉 —— 负例的「不确认」断言会空过（红队实证）。
 *  返回本帧的 seq，供 `assertWireEnteredAdapter` 反证它真的过了闸门。 */
function pushUserMessageWire(
  driver: DshTestDriver,
  input: { rpcId?: string; messageId: string; text: string },
): number {
  const seq = driver.allocSeq();
  driver.pushWire({
    type: 'event',
    event: {
      type: 'user/message',
      seq,
      time: seq,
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
  return seq;
}

/**
 * 反证 `seq` 这一帧真的进了适配器（而不是被 `seq <= lastSeq` 闸门静默丢弃）。
 *
 * 紧随其后推一帧 `seq - 1` 的 `plan/mode`：驱动按步长 2 发号，故 `seq - 1`
 * 一定高于此前任何一帧。若目标帧被接受，水位已到 `seq`，探针被丢弃（无事件）；
 * 若目标帧被丢弃，水位仍 < `seq - 1`，探针必被接受并广播 `modes.update`。
 */
function assertWireEnteredAdapter(driver: DshTestDriver, seq: number): void {
  const before = eventsOf(driver.events, 'modes.update').length;
  const planMode = eventsOf(driver.events, 'modes.update').at(-1)?.planMode ?? false;
  driver.pushWire({
    type: 'event',
    event: {
      type: 'plan/mode',
      seq: seq - 1,
      time: seq - 1,
      data: { active: !planMode },
    },
  });
  expect(eventsOf(driver.events, 'modes.update')).toHaveLength(before);
}

/** 探针图片：适配器只按扩展名判定可内联格式，字节内容不参与（antigravity 用 .webp
 *  避开 `nativeImage` 解码 —— conformance 的 electron mock 不提供该 API）。 */
function writeProbeImage(dir: string, name = 'probe.png'): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.from('89504e470d0a1a0a', 'hex'));
  return path;
}

/** 探针非图片附件（各引擎退化为路径注记 / resource_link / path note）。 */
function writeProbeFile(dir: string, name = 'blob.bin'): string {
  const path = join(dir, name);
  writeFileSync(path, 'probe');
  return path;
}

/** 最近一条 dsh steer 的 `session/prompt` 出站 content（真实载荷断言用）。 */
function dshSteerContent(): Array<Record<string, unknown>> {
  const call = rpcCalls.findLast(
    (entry) => entry.endpoint === 'session/prompt' && promptMode(entry.args) === 'steer',
  );
  if (!call) throw new Error('no steer session/prompt yet');
  const request = call.args.request;
  if (!isRecord(request) || !Array.isArray(request['content'])) {
    throw new Error(`session/prompt args 缺 request.content: ${JSON.stringify(call.args)}`);
  }
  return request['content'] as Array<Record<string, unknown>>;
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
    // 出站载荷 = 用户真实正文（不是空壳/占位）。
    expect(dshSteerContent()).toEqual([{ type: 'text', text: '换个方向' }]);

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('steer 出站载荷：request.content 携真实正文 / 图片 / 附件注记，空正文不造空 text 块', async () => {
    const driver = makeDriver();
    await driver.start();
    const prompt = driver.prompt('开始');
    await waitForTurnStarted(driver);

    const imagePath = writeProbeImage(cwd);
    const blobPath = writeProbeFile(cwd);

    expect(await driver.steer('真实引导正文', undefined, 'msg-payload-1')).toBe(true);
    expect(dshSteerContent()).toEqual([{ type: 'text', text: '真实引导正文' }]);

    // 空正文 + 图片：只有 image 块，不补一个空 text 块。
    expect(await driver.steer('', [imagePath], 'msg-payload-2')).toBe(true);
    const imageContent = dshSteerContent();
    expect(imageContent).toHaveLength(1);
    expect(imageContent[0]).toMatchObject({ type: 'image', mediaType: 'image/png', name: 'probe.png' });
    expect(imageContent.some((block) => block['type'] === 'text' && block['text'] === '')).toBe(false);

    // 非图片附件：退化为正文后的路径注记（dsh prompt 无 file part 形态）。
    expect(await driver.steer('带附件', [blobPath], 'msg-payload-3')).toBe(true);
    expect(dshSteerContent()).toEqual([{ type: 'text', text: `带附件\n[附件] ${blobPath}` }]);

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

    // 同一条注入再回显一次也不得重复确认（台账已释放）。用更大的 seq + 不同
    // messageId：a) 帧必须真的过 seq 闸门；b) 若错误地二次确认，事件里的
    // messageId 会暴露成另一条，而不是与第一条逐字相同而难以分辨。
    const duplicateSeq = pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-ack-1-duplicate',
      text: '确认这条',
    });
    assertWireEnteredAdapter(driver, duplicateSeq);
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);
    expect(eventsOf(driver.events, 'steer.confirmed')[0]?.messageId).toBe('msg-steer-ack-1');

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

    // 迟到回显必须排在 turn/end 之后（seq 更大）；先证明它真的进了适配器。
    const lateSeq = pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-late-1',
      text: '迟到确认',
    });
    assertWireEnteredAdapter(driver, lateSeq);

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
    const splicedSeq = driver.allocSeq();
    driver.pushWire({
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: splicedSeq,
        time: splicedSeq,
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

    // 撤回已清账：同 rpcId 的迟到消费回显不得补确认（seq 必须晚于 spliced）。
    const lateAfterCancelSeq = pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-cancelled-1',
      text: '要撤回',
    });
    assertWireEnteredAdapter(driver, lateAfterCancelSeq);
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
    const nativeSplicedSeq = driver.allocSeq();
    driver.pushWire({
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: nativeSplicedSeq,
        time: nativeSplicedSeq,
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
    const consumedSplicedSeq = driver.allocSeq();
    driver.pushWire({
      type: 'event',
      event: {
        type: 'agent/inbox/spliced',
        seq: consumedSplicedSeq,
        time: consumedSplicedSeq,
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

    // 'consumed' 保留登记等回显：迟到但真实的消费回显必须确认（不是吞掉）。
    const consumedEchoSeq = pushUserMessageWire(driver, {
      rpcId: requestId,
      messageId: 'engine-user-consumed-1',
      text: '已被取走的引导',
    });
    assertWireEnteredAdapter(driver, consumedEchoSeq);
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);
    expect(eventsOf(driver.events, 'steer.confirmed')[0]).toMatchObject({
      messageId: 'msg-native-consumed',
      turnId: 1,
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
    // 用哨兵事件证明 SSE FIFO 已越过这条迟到帧：给第三条 steer 发引擎取消，
    // 等它的 steer.cancelled —— 若迟到 delivered 被误确认，confirm 计数会先变 2。
    driver.pushEvent('session.inbox.delivered', { inboxID: 'msg_oc-steer-b' });
    expect(await driver.steer('哨兵引导', undefined, 'oc-steer-sentinel')).toBe(true);
    driver.pushEvent('session.inbox.cancelled', { inboxID: 'msg_oc-steer-sentinel' });
    await vi.waitFor(() => {
      expect(
        eventsOf(driver.events, 'steer.cancelled').some(
          (event) => event.messageId === 'oc-steer-sentinel',
        ),
      ).toBe(true);
    }, { timeout: 15_000 });
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);

    // 3) BP-ENG-006：撤回后同 id 重投落 409，必须按「未投递」返回 false（不谎报已入队）。
    expect(await driver.steer('撤回后重投', undefined, 'oc-steer-b')).toBe(false);
    expect(eventsOf(driver.events, 'steer.cancelled')).toHaveLength(2);
    expect(eventsOf(driver.events, 'steer.confirmed')).toHaveLength(1);

    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('steer 出站载荷：body.text 携真实正文；文件走 files、未知后缀走路径注记', async () => {
    const driver = new OpencodeTestDriver({ cwd });
    opencodeDrivers.push(driver);
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();
    const prompt = driver.prompt('开始');
    await waitForTurnStarted(driver);

    const lastSteerPost = () =>
      driver.http.calls.findLast(
        (call) =>
          call.method === 'POST' &&
          call.path === `/api/session/${OPENCODE_TEST_SESSION_ID}/prompt` &&
          isRecord(call.body) &&
          call.body['delivery'] === 'steer',
      );
    const imagePath = writeProbeImage(cwd);
    const blobPath = writeProbeFile(cwd);

    expect(await driver.steer('真实引导正文', undefined, 'oc-payload-1')).toBe(true);
    expect(lastSteerPost()?.body).toEqual({
      text: '真实引导正文',
      delivery: 'steer',
      id: 'msg_oc-payload-1',
    });

    // 空正文 + 图片：v2 body 的 text 是必填字段（不能省略），正文保持空串，
    // 图片只走 files —— 不把空串塞成“伪正文块”。
    expect(await driver.steer('', [imagePath], 'oc-payload-2')).toBe(true);
    expect(lastSteerPost()?.body).toEqual({
      text: '',
      delivery: 'steer',
      id: 'msg_oc-payload-2',
      files: [{ uri: pathToFileURL(imagePath).href, name: basename(imagePath) }],
    });

    // 未知后缀（非图片/非文本/非 pdf）退化为正文后的路径注记。
    expect(await driver.steer('带附件', [blobPath], 'oc-payload-3')).toBe(true);
    expect(lastSteerPost()?.body).toEqual({
      text: `带附件\n[附件] ${blobPath}`,
      delivery: 'steer',
      id: 'msg_oc-payload-3',
    });

    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });

  it('用户中止：未消费 steer 在唯一 turn.ended 前逐条 steer.cancelled(engine)（契约 504）', async () => {
    const driver = new OpencodeTestDriver({ cwd });
    opencodeDrivers.push(driver);
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();
    const prompt = driver.prompt('开始');
    await waitForTurnStarted(driver);

    expect(await driver.steer('中止前未消费 1', undefined, 'oc-steer-abort-1')).toBe(true);
    expect(await driver.steer('中止前未消费 2', undefined, 'oc-steer-abort-2')).toBe(true);

    await driver.cancel();
    driver.pushEvent('session.execution.interrupted', { reason: 'user' });
    await prompt;
    await driver.settleChanges();

    const ended = eventsOf(driver.events, 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ stopReason: 'cancelled' });
    const cancelled = eventsOf(driver.events, 'steer.cancelled');
    expect(cancelled.map((event) => event.messageId)).toEqual(['oc-steer-abort-1', 'oc-steer-abort-2']);
    expect(cancelled.every((event) => event.reason === 'engine')).toBe(true);
    const endIndex = driver.events.indexOf(ended[0]!);
    for (const event of cancelled) {
      expect(driver.events.indexOf(event)).toBeLessThan(endIndex);
    }
    expect(eventsOf(driver.events, 'steer.confirmed')).toEqual([]);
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

    const prompt = rig.driver.prompt('开始');
    await rig.server.waitForPrompt();
    // steer 会再 POST 一次 /prompts（引擎分配第二个 prompt id）：本回合归属必须钉在
    // 最初那次 prompt id 上，否则 completed 终态不落本回合、prompt 永不结算。
    const promptId = rig.server.promptId;

    const turnId = 'kimi-steer-turn-1';
    const startedAt = new Date().toISOString();
    rig.server.sendTurnStarted({
      turn_id: turnId,
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: startedAt,
      steps: [],
    });
    rig.server.sendItemStarted(turnId, {
      type: 'user_message',
      item_id: `${turnId}.um`,
      status: 'ended',
      created_at: startedAt,
      prompt_ids: [promptId],
      placement: 'opener',
      origin: { kind: 'user' },
      text: '开始',
    });
    rig.server.sendItemStarted(turnId, {
      type: 'assistant_message',
      item_id: `${turnId}.f1`,
      status: 'running',
      created_at: startedAt,
      text: '回复中',
    });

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

    rig.server.sendTurnEnded({
      turn_id: turnId,
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      steps: [],
    });
    await prompt;
    await rig.driver.settleChanges();

    expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
    expect(rig.driver.finalize().violations).toEqual([]);
  });

  it('KAP 2.7+ PUT /prompts/{id} 返回 accepted_as=steer 时不重发 POST /prompts 且正常确认', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-steer-kimi-put-'));
    roots.push(root);
    const kimiCwd = join(root, 'work');
    state.userData = join(root, 'userData');
    mkdirSync(kimiCwd, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const sessionId = 'kimi-put-session';
    const putCalls: Array<{ method: string; path: string; body: unknown }> = [];
    let capturedPromptId = '';
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const match = /^\/api\/v1\/sessions\/kimi-put-session\/prompts\/([^/]+)$/.exec(url.pathname);
      if (method === 'PUT' && match) {
        capturedPromptId = match[1]!;
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        putCalls.push({ method, path: url.pathname, body });
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              prompt_id: capturedPromptId,
              user_message_id: capturedPromptId,
              status: 'running',
              accepted_as: 'steer',
              content: [{ type: 'text', text: '新版插话' }],
              created_at: new Date().toISOString(),
            },
            request_id: 'fake-put-1',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return realFetch(input, init);
    });
    const server = await FakeKapServer.start({ sessionId });
    const rig = await startKimiPublicPipeline({ cwd: kimiCwd, server });
    kimiRigs.push(rig);
    try {
      await rig.start();
      await rig.server.waitForSubscription();

      const prompt = rig.driver.prompt('开始');
      await rig.server.waitForPrompt();
      const promptId = rig.server.promptId;
      const turnId = 'kimi-put-turn-1';
      const startedAt = new Date().toISOString();

      rig.server.sendTurnStarted({
        turn_id: turnId,
        ordinal: 1,
        kind: 'agent',
        status: 'running',
        started_at: startedAt,
        steps: [],
      });
      rig.server.sendItemStarted(turnId, {
        type: 'user_message',
        item_id: `${turnId}.um`,
        status: 'ended',
        created_at: startedAt,
        prompt_ids: [promptId],
        placement: 'opener',
        origin: { kind: 'user' },
        text: '开始',
      });

      const beforeCount = rig.server.requests.length;
      expect(await rig.driver.steer('新版插话', undefined, 'kimi-put-steer-1')).toBe(true);
      expect(capturedPromptId).toMatch(KAP_PROMPT_ID_PATTERN);
      expect(putCalls).toEqual([
        {
          method: 'PUT',
          path: `/api/v1/sessions/${sessionId}/prompts/${capturedPromptId}`,
          body: {
            content: [{ type: 'text', text: '新版插话' }],
            delivery: 'steer',
          },
        },
      ]);
      expect(rig.server.requests.slice(beforeCount)).toEqual([]);

      rig.server.sendItemEnded(turnId, {
        type: 'user_message',
        item_id: `${turnId}.steer`,
        status: 'ended',
        outcome: 'completed',
        created_at: startedAt,
        prompt_ids: [capturedPromptId],
        placement: 'steer',
        origin: { kind: 'user' },
        text: '新版插话',
      });
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([
          { type: 'steer.confirmed', turnId: 1, messageId: 'kimi-put-steer-1' },
        ]);
      });

      rig.server.sendTurnEnded({
        turn_id: turnId,
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'completed',
        started_at: startedAt,
        ended_at: new Date().toISOString(),
        steps: [],
      });
      await prompt;
      await rig.driver.settleChanges();

      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- claude

interface ClaudeControlRig {
  fake: ReturnType<typeof writeClaudeControlFakeCli>;
  adapter: ClaudeAdapter;
  driver: EngineTestDriver;
  dir: string;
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
  return { fake, adapter, driver, dir };
}

/** 等假 CLI 的 init（适配器回填 engineSessionId）—— steer 的 msg_lifecycle_v1 闸口在此之前不可用。 */
async function waitForClaudeInit(driver: EngineTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.some((event) => event.type === 'session.meta')).toBe(true);
  }, { timeout: 15_000 });
}

/** 适配器写进 stdin 的、带 uuid 的 user 帧（= steer 注入，`prompt` 帧不带 uuid）。 */
function claudeSteerFrames(rig: ClaudeControlRig): ClaudeControlInboundFrame[] {
  return readClaudeControlInbound(rig.fake.inboundPath).filter(
    (frame): frame is ClaudeControlInboundFrame & { uuid: string } =>
      frame.type === 'user' && typeof frame.uuid === 'string',
  );
}

async function waitForClaudeSteerWritten(rig: ClaudeControlRig, count = 1): Promise<void> {
  await vi.waitFor(() => {
    expect(claudeSteerFrames(rig).length).toBeGreaterThanOrEqual(count);
  }, { timeout: 15_000 });
}

/** 等假 CLI **确实写到 stdout** 了满足条件的帧（负例不能只靠固定 sleep 空等）。 */
async function waitForClaudeSent(
  rig: ClaudeControlRig,
  predicate: (frame: ClaudeControlInboundFrame) => boolean,
  label: string,
  count = 1,
): Promise<void> {
  await vi.waitFor(() => {
    expect(
      readClaudeControlSent(rig.fake.sentPath).filter(predicate).length,
      `fake claude never emitted ${label}`,
    ).toBeGreaterThanOrEqual(count);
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
      const uuid = claudeSteerFrames(rig)[0]!.uuid;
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

      // 重复 started（重连重放/上游重发）不得再发第二条确认。先证明假引擎真的
      // 发出了第二条 started（同一 uuid），再断言确认数不变。
      writeFileSync(rig.fake.duplicateConfirmPath, '1', 'utf8');
      await waitForClaudeSent(
        rig,
        (frame) =>
          frame.type === 'command_lifecycle' && frame.state === 'started' && frame.command_uuid === uuid,
        'duplicate command_lifecycle started',
        2,
      );
      unlinkSync(rig.fake.duplicateConfirmPath);
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toHaveLength(1);

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      // 收尾后再核一次：重复命运帧即使在收尾窗口才被处理，也不得补第二条确认。
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toHaveLength(1);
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
      const uuid = claudeSteerFrames(rig)[0]!.uuid;

      await expect(rig.driver.cancelSteer('claude-steer-cancel')).resolves.toBe('cancelled');
      const cancelled = eventsOf(rig.driver.events, 'steer.cancelled');
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({ messageId: 'claude-steer-cancel', reason: 'user' });

      // 撤回成功的 uuid 已清账：迟到的“已消费”命运帧不得补确认。假 CLI 对已撤回
      // 命令不会再发 confirm，故用 lateConfirm 触发器强制发出 started —— 先证明
      // 帧确实发出，再断言不补确认（否则断言在没发帧时会空过）。
      writeFileSync(rig.fake.lateConfirmPath, '1', 'utf8');
      await waitForClaudeSent(
        rig,
        (frame) =>
          frame.type === 'command_lifecycle' && frame.state === 'started' && frame.command_uuid === uuid,
        'late command_lifecycle started for cancelled steer',
      );
      unlinkSync(rig.fake.lateConfirmPath);
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      // 收尾后再核一次：迟到命运帧即使在收尾窗口才被处理，也不得补确认。
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);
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
      const uuid = claudeSteerFrames(rig)[0]!.uuid;

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      const messagesAtEnd = JSON.stringify(rig.driver.messages);
      const remoteAtEnd = JSON.stringify(rig.driver.remoteMessages);
      const eventCountAtEnd = rig.driver.events.length;
      expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);

      // 先证明假引擎真的发出了迟到的 started，再断言适配器不复活回合。
      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await waitForClaudeSent(
        rig,
        (frame) =>
          frame.type === 'command_lifecycle' && frame.state === 'started' && frame.command_uuid === uuid,
        'late command_lifecycle started after turn.ended',
      );

      // 回合不再起：没有新的 turn.started/turn.ended，也没有新的折叠/投影产物。
      expect(eventsOf(rig.driver.events, 'turn.started')).toHaveLength(1);
      expect(eventsOf(rig.driver.events, 'turn.ended')).toHaveLength(1);
      expect(JSON.stringify(rig.driver.messages)).toBe(messagesAtEnd);
      expect(JSON.stringify(rig.driver.remoteMessages)).toBe(remoteAtEnd);
      // 纯文本竞态下适配器会发一条 turnId=0 的确认哨兵（见 handleCommandLifecycle
      // 注释）；它不产生消息、不复活回合、也不落在旧回合上。帧已证明确实发出，
      // 故这里钉死恰一条哨兵而不是「至多一条」（后者在假引擎没发帧时也会通过）。
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'steer.confirmed')).toHaveLength(1);
      }, { timeout: 15_000 });
      expect(eventsOf(rig.driver.events, 'steer.confirmed')[0]?.turnId).toBe(0);
      expect(rig.driver.events.length).toBeGreaterThanOrEqual(eventCountAtEnd);
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });

  it('steer 出站载荷：user 帧 message.content 携真实正文 / 图片，uuid 与文本一一对应', async () => {
    const rig = makeClaudeControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeInit(rig.driver);

      expect(await rig.driver.steer('真实引导正文', undefined, 'claude-payload-1')).toBe(true);
      await waitForClaudeSteerWritten(rig, 1);
      const first = claudeSteerFrames(rig)[0]!;
      expect(first.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(first.message).toEqual({
        role: 'user',
        content: [{ type: 'text', text: '真实引导正文' }],
      });

      const imagePath = writeProbeImage(rig.dir);
      expect(await rig.driver.steer('', [imagePath], 'claude-payload-2')).toBe(true);
      await waitForClaudeSteerWritten(rig, 2);
      const second = claudeSteerFrames(rig)[1]!;
      expect(second.uuid).not.toBe(first.uuid);
      const secondContent = second.message?.['content'] as Array<Record<string, unknown>>;
      expect(secondContent).toHaveLength(1);
      expect(secondContent[0]).toMatchObject({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png' },
      });
      expect(secondContent.some((block) => block['type'] === 'text' && block['text'] === '')).toBe(false);

      const blobPath = writeProbeFile(rig.dir);
      expect(await rig.driver.steer('带附件', [blobPath], 'claude-payload-3')).toBe(true);
      await waitForClaudeSteerWritten(rig, 3);
      expect(claudeSteerFrames(rig)[2]!.message).toEqual({
        role: 'user',
        content: [{ type: 'text', text: `带附件\n[附件] ${blobPath}` }],
      });

      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });

  it('用户中止：未消费 steer 在唯一 turn.ended 前逐条 steer.cancelled(engine)（契约 504）', async () => {
    const rig = makeClaudeControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeInit(rig.driver);

      expect(await rig.driver.steer('中止前未消费 1', undefined, 'claude-steer-abort-1')).toBe(true);
      expect(await rig.driver.steer('中止前未消费 2', undefined, 'claude-steer-abort-2')).toBe(true);
      await waitForClaudeSteerWritten(rig, 2);

      await rig.driver.cancel();
      writeFileSync(rig.fake.abortPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();

      const ended = eventsOf(rig.driver.events, 'turn.ended');
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ stopReason: 'interrupted' });
      const cancelled = eventsOf(rig.driver.events, 'steer.cancelled');
      expect(cancelled.map((event) => event.messageId)).toEqual([
        'claude-steer-abort-1',
        'claude-steer-abort-2',
      ]);
      expect(cancelled.every((event) => event.reason === 'engine')).toBe(true);
      const endIndex = rig.driver.events.indexOf(ended[0]!);
      for (const event of cancelled) {
        expect(rig.driver.events.indexOf(event)).toBeLessThan(endIndex);
      }
      expect(eventsOf(rig.driver.events, 'steer.confirmed')).toEqual([]);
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
  dir: string;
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
  return { fake, adapter, driver, dir };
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

      // 先证明假 app-server 真的发出了迟到的 item/started（clientId 对上这条 steer），
      // 再断言适配器不确认 —— 固定 sleep 在满载下可能在帧发出前就结束，断言空过。
      writeFileSync(rig.fake.confirmPath, '1', 'utf8');
      await vi.waitFor(() => {
        expect(
          readCodexOutbound(rig.fake.outboundPath).some(
            (frame) =>
              frame.method === 'item/started' &&
              codexItemClientId(frame) === 'codex-steer-late',
          ),
          'fake codex never emitted the late item/started',
        ).toBe(true);
      }, { timeout: 15_000 });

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

  it('steer 出站载荷：turn/steer.params.input 携真实正文 / 图片 / 路径注记，空正文不造空 text 块', async () => {
    const rig = makeCodexControlRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await steerCodex(rig, 'codex-payload-1');

      const lastSteerInput = (): unknown =>
        readCodexInbound(rig.fake.inboundPath).findLast((frame) => frame.method === 'turn/steer')
          ?.params?.['input'];

      expect(lastSteerInput()).toEqual([{ type: 'text', text: 'codex 引导' }]);

      const imagePath = writeProbeImage(rig.dir);
      await expect(rig.driver.steer('', [imagePath], 'codex-payload-2')).resolves.toBe(true);
      expect(lastSteerInput()).toEqual([{ type: 'localImage', path: imagePath }]);

      const blobPath = writeProbeFile(rig.dir);
      await expect(rig.driver.steer('带附件', [blobPath], 'codex-payload-3')).resolves.toBe(true);
      expect(lastSteerInput()).toEqual([
        { type: 'text', text: '带附件' },
        { type: 'text', text: `[附件] ${blobPath}` },
      ]);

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
      const publicAdapter: FacetedEngineAdapter = driver.adapter;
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

describe('antigravity steer 负锚点（真实 ACP 子进程 → 公开管线）', () => {
  it('能力面 unsupported；不并发第二个 prompt，普通回合仍可完成', async () => {
    const source = createEngineEventSource();
    const harness = createAntigravityHarness({
      eventSink: source.emit,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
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
        const publicAdapter: FacetedEngineAdapter = harness.adapter;
        expect(capabilityOf('antigravity', 'steer')).toMatchObject({ state: 'unsupported' });
        expect(capabilityOf('antigravity', 'steerAck')).toMatchObject({ state: 'unsupported' });
        expect(publicAdapter.steer).toBeUndefined();
        expect(publicAdapter.steerConfirmable).toBeUndefined();
        await expect(driver.steer('不该并发注入', undefined, 'agy-steer-1')).rejects.toThrow(/does not implement steer/);
        await expect(driver.cancelSteer('agy-steer-1')).resolves.toBe('unsupported');
        expect(eventsOf(driver.events, 'steer.confirmed')).toEqual([]);
        expect(eventsOf(driver.events, 'steer.cancelled')).toEqual([]);

        await driver.prompt('普通提问');
        await driver.settleChanges();
        expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
        expect(harness.requests().filter((message) => message.method === 'session/prompt')).toHaveLength(1);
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

