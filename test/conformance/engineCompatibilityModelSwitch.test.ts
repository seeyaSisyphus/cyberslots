/**
 * 引擎兼容性 · 模型 / 模式热切（公开管线）。
 *
 * 只经 `EngineTestDriver.setModel/setMode/setPlanMode` 与各引擎公开帧注入驱动真适配器；
 * 生效时机以 `@shared/modelSwitchEffect` 的 `MODEL_SWITCH_EFFECT` 为唯一真源，
 * 逐引擎分档断言：
 *
 *   · dsh      — `next-turn`（文案口径）：`session/selectModel` 先下发、成功后才翻本地；
 *                失败上抛且不广播；model 走会话端点而非 prompt 载荷；
 *   · omp      — `hot`：`set_model` 会话级 RPC，有回执即刷目录/上下文水位；
 *   · opencode — `next-turn`：本地立刻翻，会话级 `POST …/model` 与 `…/agent` 推迟到下一条 prompt；
 *   · kimi     — `hot`：profile 写 model / permission_mode / plan_mode；
 *   · pi       — `hot`：会话级 `set_model`；无权限/plan 面时显式失败（不伪造）；
 *   · qoder    — `hot`：ACP `session/set_model` / `session/set_mode`；失败回滚本地档；
 *   · antigravity — `hot`：`session/set_model` / `setSessionConfigOption`；失败回滚并广播旧档；
 *   · claude   — `hot`：运行中 `control_request{set_model|set_permission_mode}`；模式被拒回滚；
 *   · codex    — `next-turn`：session settings + 下一条 `turn/start` 携带新模型；
 *                `thread/settings/update` 被拒时保持乐观档（回合 turn/start 兜底）。
 *
 * 模式轴：permission 轴与 plan 轴互不覆写（契约 494：切 auto/yolo 放行在途审批）；
 * 逐引擎按真实失败语义登记（回滚 vs 乐观兜底），不做统一断言。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MODEL_SWITCH_EFFECT } from '@shared/modelSwitchEffect';
import type { EngineEvent } from '@shared/types';

const state = vi.hoisted(() => ({ userData: '', failSelectModel: false }));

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
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { createAntigravityHarness } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import { bashApprovalSelect } from '../../src/main/engine/omp/fixtures/rpcSamples';
import {
  createEngineEventSource,
  EngineTestDriver,
} from '../helpers/engineCompatibility/driver';
import { writeClaudeControlFakeCli, readClaudeControlInbound } from '../helpers/engineCompatibility/claudeControlFakeCli';
import { writeCodexFakeAppServer, readCodexInbound } from '../helpers/engineCompatibility/codexFakeAppServer';
import { DshTestDriver } from '../helpers/engineCompatibility/dshDriver';
import { startKimiPublicPipeline } from '../helpers/engineCompatibility/kimiDriver';
import {
  createOmpTestHarness,
  type OmpTestHarness,
} from '../helpers/engineCompatibility/ompDriver';
import {
  OPENCODE_TEST_SESSION_ID,
  OpencodeTestDriver,
} from '../helpers/engineCompatibility/opencodeDriver';
import { PiTestDriver } from '../helpers/engineCompatibility/piDriver';
import { QoderTestDriver } from '../helpers/engineCompatibility/qoderDriver';

const SESSION_ID = 'dsh-switch-session';
const roots: string[] = [];
const drivers: EngineTestDriver[] = [];
const harnesses: OmpTestHarness[] = [];
const opencodeDrivers: OpencodeTestDriver[] = [];
const rpcCalls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];

let cwd = '';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestOf(args: Record<string, unknown>): Record<string, unknown> {
  const request = args.request;
  if (!isRecord(request)) throw new Error(`args 缺 request: ${JSON.stringify(args)}`);
  return request;
}

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

async function waitForTurnStarted(driver: EngineTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
  }, { timeout: 15_000 });
}

function commandLines(): string[] {
  return rpcCalls
    .filter((call) => call.endpoint === 'commands/execute')
    .map((call) => {
      const line = call.args['line'];
      return typeof line === 'string' ? line : '';
    });
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-model-switch-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  state.failSelectModel = false;
  cwd = join(root, 'work');
  mkdirSync(state.userData, { recursive: true });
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
      case 'session/selectModel':
        if (state.failSelectModel) {
          return {
            ok: false,
            error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'budget cannot be lowered' },
          };
        }
        return { ok: true, value: undefined };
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
  for (const harness of harnesses.splice(0)) {
    await harness.driver.settleChanges().catch(() => undefined);
    await harness.driver.dispose().catch(() => undefined);
  }
  for (const driver of opencodeDrivers.splice(0)) {
    await driver.settleChanges().catch(() => undefined);
    await driver.dispose().catch(() => undefined);
  }
  for (const driver of drivers.splice(0)) {
    try {
      await driver.dispose();
    } catch {
      // 清理失败不改变断言结论
    }
    try {
      await driver.settleChanges();
    } catch {
      // 同上
    }
  }
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.mocked(dshRpc).mockReset();
  state.failSelectModel = false;
});

function makeDshDriver(): DshTestDriver {
  const driver = new DshTestDriver({ sessionId: SESSION_ID, cwd });
  drivers.push(driver);
  return driver;
}

describe('dsh 模型热切（公开管线）', () => {
  it('setModel 先下发 session/selectModel，成功后才广播 models.update', async () => {
    const driver = makeDshDriver();
    await driver.start();
    const before = eventsOf(driver.events, 'models.update').length;

    await driver.setModel('provider-b/model-b');

    const call = rpcCalls.findLast((entry) => entry.endpoint === 'session/selectModel');
    expect(call).toBeDefined();
    expect(requestOf(call!.args)).toMatchObject({
      sessionId: SESSION_ID,
      provider: 'provider-b',
      model: 'model-b',
    });
    const updates = eventsOf(driver.events, 'models.update');
    expect(updates.length).toBeGreaterThan(before);
    expect(updates.at(-1)?.current).toBe('provider-b/model-b');
    expect(driver.finalize().violations).toEqual([]);
  });

  it('next-turn（顺序断言）：session/selectModel 先落会话，下一条 session/prompt 不带模型字段', async () => {
    const driver = makeDshDriver();
    await driver.start();
    await driver.setModel('provider-b/model-b');
    const selectCall = rpcCalls.findLast((entry) => entry.endpoint === 'session/selectModel');
    expect(requestOf(selectCall!.args)).toMatchObject({
      sessionId: SESSION_ID,
      provider: 'provider-b',
      model: 'model-b',
    });
    expect(eventsOf(driver.events, 'models.update').at(-1)?.current).toBe('provider-b/model-b');
    const selectIndex = rpcCalls.findLastIndex((entry) => entry.endpoint === 'session/selectModel');

    const prompt = driver.prompt('用新模型回答');
    await vi.waitFor(() => {
      expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
    }, { timeout: 15_000 });
    const promptIndex = rpcCalls.findLastIndex((entry) => entry.endpoint === 'session/prompt');
    expect(promptIndex).toBeGreaterThan(selectIndex);

    // dsh 的模型是**会话级**状态（session/selectModel），prompt 载荷没有 model 字段
    // —— 这是本用例能证明的天花板：顺序 + 会话级下发 + 出站载荷形状。引擎是否在
    // 下一次模型调用采用新路由只能由真机/上游验证，这里明确降级为顺序断言。
    const promptRequest = requestOf(rpcCalls[promptIndex]!.args);
    expect(Object.keys(promptRequest).sort()).toEqual(['content', 'mode', 'requestId', 'sessionId']);
    expect(promptRequest.mode).toBe('queue');

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('setModel 失败：错误上抛、本地不翻（不广播任何 models.update）', async () => {
    const driver = makeDshDriver();
    await driver.start();
    const before = eventsOf(driver.events, 'models.update').length;
    state.failSelectModel = true;

    await expect(driver.setModel('provider-b/model-b')).rejects.toThrow(/切换模型失败/);

    // 本地态无公开 getter：翻转的唯一公开证据是成功路径必然补发的 models.update。
    expect(eventsOf(driver.events, 'models.update')).toHaveLength(before);
    expect(
      eventsOf(driver.events, 'models.update').some((event) => event.current === 'provider-b/model-b'),
    ).toBe(false);
    const call = rpcCalls.findLast((entry) => entry.endpoint === 'session/selectModel');
    expect(call?.args).toMatchObject({ request: { provider: 'provider-b', model: 'model-b' } });
    expect(driver.finalize().violations).toEqual([]);
  });
});

describe('omp 模型热切（公开管线）', () => {
  it('setModel 立即下发 set_model（hot），有回执即广播 models.update', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-omp-'));
    roots.push(root);
    const ompCwd = join(root, 'work');
    const sessionDir = join(root, 'sessions');
    state.userData = join(root, 'userData');
    mkdirSync(ompCwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const harness = createOmpTestHarness({ cwd: ompCwd, sessionDir });
    harnesses.push(harness);
    await harness.start();

    expect(MODEL_SWITCH_EFFECT.omp).toBe('hot');
    await harness.driver.setModel('wb/model-b');

    // hot = 会话级 RPC 立即下发，不等下一条 prompt。
    const frame = harness.fake.requests.findLast((request) => request.type === 'set_model');
    expect(frame).toMatchObject({ type: 'set_model', provider: 'wb', modelId: 'model-b' });
    const updates = eventsOf(harness.driver.events, 'models.update');
    expect(updates.at(-1)?.current).toBe('wb/model-b');
    expect(
      harness.fake.requests.some((request) => request.type === 'prompt'),
    ).toBe(false);
    expect(harness.driver.finalize().violations).toEqual([]);
  });
});

describe('opencode 模型热切（公开管线）', () => {
  it('next-turn：本地立即翻，会话级 POST …/model 推迟到下一条 prompt', async () => {
    const driver = new OpencodeTestDriver({ cwd });
    opencodeDrivers.push(driver);
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();

    expect(MODEL_SWITCH_EFFECT.opencode).toBe('next-turn');
    await driver.setModel('fake/model-b');
    // 本地选择器立刻显示新模型……
    expect(eventsOf(driver.events, 'models.update').at(-1)?.current).toBe('fake/model-b');
    // ……但引擎侧尚未收到会话级选择：next-turn 的公开证据。
    expect(driver.http.calls.some((call) => call.path.endsWith('/model'))).toBe(false);

    // plan 轴同为 next-turn：agent 选择推迟到下一条 prompt（modes.update 立即回）。
    await driver.setPlanMode(true);
    expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({ planMode: true });
    expect(driver.http.calls.some((call) => call.path.endsWith('/agent'))).toBe(false);

    const prompt = driver.prompt('用新模型回答');
    await vi.waitFor(() => {
      expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
    }, { timeout: 15_000 });

    const modelSync = driver.http.calls.findLast(
      (call) => call.method === 'POST' && call.path === `/api/session/${OPENCODE_TEST_SESSION_ID}/model`,
    );
    expect(modelSync?.body).toEqual({ model: { id: 'model-b', providerID: 'fake' } });
    const agentSync = driver.http.calls.findLast(
      (call) => call.method === 'POST' && call.path === `/api/session/${OPENCODE_TEST_SESSION_ID}/agent`,
    );
    expect(agentSync?.body).toEqual({ agent: 'plan' });

    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });

  it('模式：切 auto 一次性放行在途权限请求（reply 回执 + modes.update）', async () => {
    const driver = new OpencodeTestDriver({ cwd });
    opencodeDrivers.push(driver);
    vi.stubGlobal('fetch', driver.http.fetch);
    await driver.start();
    const prompt = driver.prompt('等待权限');
    await vi.waitFor(() => {
      expect(driver.events.some((event) => event.type === 'turn.started')).toBe(true);
    }, { timeout: 15_000 });

    driver.permissionAsked('oc-perm-1', 'edit', ['src/a.ts']);
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });

    await driver.setMode('auto');
    expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
      current: 'auto',
      planMode: false,
    });
    const reply = driver.http.calls.findLast(
      (call) =>
        call.method === 'POST' &&
        call.path === `/api/session/${OPENCODE_TEST_SESSION_ID}/permission/oc-perm-1/reply`,
    );
    expect(reply?.body).toEqual({ decision: 'once' });
    expect(eventsOf(driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'oc-perm-1',
      optionId: 'once',
    });

    driver.succeedTurn();
    await prompt;
    await driver.settleChanges();
    expect(eventsOf(driver.events, 'turn.ended')).toHaveLength(1);
    expect(driver.finalize().violations).toEqual([]);
  });
});

describe('dsh 模式热切（公开管线）', () => {
  it('setMode / setPlanMode 都发 modes.update 与出站请求，permission 与 plan 两轴互不覆写', async () => {
    const driver = makeDshDriver();
    await driver.start();

    const latestModes = () => eventsOf(driver.events, 'modes.update').at(-1);

    await driver.setMode('auto');
    expect(latestModes()).toMatchObject({ current: 'auto', planMode: false });
    expect(commandLines()).toContain('/permission workspace-write');

    await driver.setPlanMode(true);
    // plan 轴上翻，权限档保持 auto（未被覆写回 default）。
    expect(latestModes()).toMatchObject({ current: 'auto', planMode: true });
    expect(commandLines()).toContain('/plan');

    await driver.setMode('default');
    // 权限轴上翻，plan 保持 true（未被权限切换熄灭）。
    expect(latestModes()).toMatchObject({ current: 'default', planMode: true });
    expect(commandLines().filter((line) => line === '/permission workspace-write').length).toBeGreaterThanOrEqual(2);

    await driver.setMode('yolo');
    expect(latestModes()).toMatchObject({ current: 'yolo', planMode: true });
    expect(commandLines()).toContain('/permission danger-full-access');

    expect(driver.finalize().violations).toEqual([]);
  });

  it('切 auto 放行在途审批（契约 494），plan 轴保持原值', async () => {
    const driver = makeDshDriver();
    await driver.start();
    const prompt = driver.prompt('等待审批');
    await waitForTurnStarted(driver);

    driver.pushEventWire({
      type: 'waterfall',
      event: 'approval/request',
      eventId: 'approval-auto-1',
      agentId: SESSION_ID,
      request: { toolName: 'bash', callId: 'call-auto-1', reason: '需要写盘' },
    });
    await vi.waitFor(() => {
      expect(eventsOf(driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });
    expect(eventsOf(driver.events, 'permission.request')[0]).toMatchObject({
      requestId: 'approval-auto-1',
      isQuestion: false,
    });

    await driver.setMode('auto');

    expect(eventsOf(driver.events, 'permission.resolved').at(-1)).toMatchObject({
      requestId: 'approval-auto-1',
      optionId: 'once',
    });
    // 引擎侧收到的放行载荷 = allowed-once，而不是静默丢弃。
    expect(driver.host.responds.at(-1)).toEqual({
      eventId: 'approval-auto-1',
      outcome: { kind: 'result', value: 'allowed-once' },
    });
    expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
      current: 'auto',
      planMode: false,
    });

    driver.pushTurnEnd('completed');
    await prompt;
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
    expect(driver.finalize().unsettledPermissions).toEqual([]);
  });
});

// ------------------------------------------------------- omp（hot + 模式）

describe('omp 模型/模式热切（公开管线）', () => {
  it('hot：set_model 回执后同步目录与上下文水位（不靠下一条 prompt）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-omp-extra-'));
    roots.push(root);
    const ompCwd = join(root, 'work');
    const sessionDir = join(root, 'sessions');
    state.userData = join(root, 'userData');
    mkdirSync(ompCwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const harness = createOmpTestHarness({ cwd: ompCwd, sessionDir });
    harnesses.push(harness);
    await harness.start();

    await harness.driver.setModel('wb/model-b');
    await vi.waitFor(() => {
      const types = harness.fake.requests.map((request) => request.type);
      expect(types).toContain('set_model');
      expect(types).toContain('get_available_models');
      expect(types).toContain('get_session_stats');
    }, { timeout: 15_000 });

    // 全部在会话级 RPC 上完成：没有为了“生效”而先发 prompt。
    expect(harness.fake.requests.some((request) => request.type === 'prompt')).toBe(false);
    expect(eventsOf(harness.driver.events, 'models.update').at(-1)?.current).toBe('wb/model-b');
    expect(eventsOf(harness.driver.events, 'usage.update').length).toBeGreaterThan(0);
    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('模式：在途回合切 yolo 只广播 + 一次性放行挂起审批（不中止回合）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-omp-mode-'));
    roots.push(root);
    const ompCwd = join(root, 'work');
    const sessionDir = join(root, 'sessions');
    state.userData = join(root, 'userData');
    mkdirSync(ompCwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const harness = createOmpTestHarness({ cwd: ompCwd, sessionDir, autoCompletePrompts: false });
    harnesses.push(harness);
    await harness.start();

    const prompt = harness.driver.prompt('等待审批');
    await waitForTurnStarted(harness.driver);
    harness.fake.emitLate(bashApprovalSelect('omp-approval-1', 'echo hi'));
    await vi.waitFor(() => {
      expect(eventsOf(harness.driver.events, 'permission.request')).toHaveLength(1);
    }, { timeout: 15_000 });

    await harness.driver.setMode('yolo');
    expect(eventsOf(harness.driver.events, 'modes.update').at(-1)).toMatchObject({
      current: 'yolo',
      planMode: false,
    });
    expect(
      harness.fake.outbound.find(
        (frame) => frame.type === 'extension_ui_response' && frame.id === 'omp-approval-1',
      ),
    ).toMatchObject({ value: 'Approve' });
    // 审批放行不等于中止：回合仍开着，turn.ended 尚未出现。
    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(0);

    await harness.driver.cancel();
    await prompt;
    await harness.driver.settleChanges();
    expect(eventsOf(harness.driver.events, 'turn.ended')).toHaveLength(1);
    expect(harness.driver.finalize().violations).toEqual([]);
  });

  it('plan 轴：omp 无原生 plan，setPlanMode(true) 只如实回 false（不伪造）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-omp-plan-'));
    roots.push(root);
    const ompCwd = join(root, 'work');
    const sessionDir = join(root, 'sessions');
    state.userData = join(root, 'userData');
    mkdirSync(ompCwd, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const harness = createOmpTestHarness({ cwd: ompCwd, sessionDir });
    harnesses.push(harness);
    await harness.start();
    const before = harness.fake.requests.length;

    await harness.driver.setPlanMode(true);
    expect(eventsOf(harness.driver.events, 'modes.update').at(-1)).toMatchObject({
      current: 'default',
      planMode: false,
    });
    // 没有任何引擎动作（RPC 面完全不可达 plan）。
    expect(harness.fake.requests).toHaveLength(before);
    expect(harness.driver.finalize().violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- kimi（hot）

describe('kimi 模型/模式热切（公开管线，会话级 profile）', () => {
  it('hot：setModel / setMode / setPlanMode 都写 profile 并回 models/modes.update', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-kimi-'));
    roots.push(root);
    const kimiCwd = join(root, 'work');
    state.userData = join(root, 'userData');
    mkdirSync(kimiCwd, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const rig = await startKimiPublicPipeline({ cwd: kimiCwd });
    try {
      await rig.start();
      await rig.server.waitForSubscription();
      rig.server.sendReset();

      expect(MODEL_SWITCH_EFFECT.kimi).toBe('hot');
      await rig.driver.setModel('kimi-fake-2');
      const modelPost = await rig.server.waitForRequest(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/v1/sessions/${rig.sessionId}/profile` &&
          JSON.stringify(request.body).includes('kimi-fake-2'),
        'kimi setModel profile',
      );
      expect(modelPost.body).toMatchObject({ agent_config: { model: 'kimi-fake-2' } });
      expect(eventsOf(rig.driver.events, 'models.update').at(-1)?.current).toBe('kimi-fake-2');

      await rig.driver.setMode('auto');
      const modePost = await rig.server.waitForRequest(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/v1/sessions/${rig.sessionId}/profile` &&
          JSON.stringify(request.body).includes('"permission_mode":"auto"'),
        'kimi setMode profile',
      );
      expect(modePost.body).toMatchObject({ agent_config: { permission_mode: 'auto' } });
      expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'auto',
        planMode: false,
      });

      await rig.driver.setPlanMode(true);
      const planPost = await rig.server.waitForRequest(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/v1/sessions/${rig.sessionId}/profile` &&
          JSON.stringify(request.body).includes('"plan_mode":true'),
        'kimi setPlanMode profile',
      );
      expect(planPost.body).toMatchObject({ agent_config: { plan_mode: true } });
      // 两轴正交：plan 上翻不覆写权限档。
      expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'auto',
        planMode: true,
      });
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.teardown();
    }
  });

  it('切 auto 一次性放行在途审批（interaction 回执），不中止回合', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-kimi-approval-'));
    roots.push(root);
    const kimiCwd = join(root, 'work');
    state.userData = join(root, 'userData');
    mkdirSync(kimiCwd, { recursive: true });
    mkdirSync(join(state.userData, 'logs'), { recursive: true });
    initLogger();

    const rig = await startKimiPublicPipeline({ cwd: kimiCwd });
    try {
      await rig.start();
      await rig.server.waitForSubscription();
      rig.server.sendReset();

      rig.server.sendInteraction({
        interactionId: 'kimi-approval-1',
        kind: 'approval',
        request: {
          tool_name: 'Bash',
          action: 'echo KIMI_APPROVAL',
          tool_input_display: { kind: 'command', command: 'echo KIMI_APPROVAL' },
        },
      });
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'permission.request')).toHaveLength(1);
      }, { timeout: 15_000 });

      await rig.driver.setMode('auto');
      const answer = await rig.server.waitForRequest(
        (request) =>
          request.method === 'POST' &&
          request.path === `/api/v1/sessions/${rig.sessionId}/interactions/kimi-approval-1`,
        'kimi auto approval answer',
      );
      // 完整应答体：一次审批放行（不是 session 级 always，也不是拒绝）。
      expect(answer.path).toBe(`/api/v1/sessions/${rig.sessionId}/interactions/kimi-approval-1`);
      expect(answer.body).toEqual({ kind: 'approval', decision: 'approved' });
      expect(eventsOf(rig.driver.events, 'permission.resolved').at(-1)).toMatchObject({
        requestId: 'kimi-approval-1',
      });
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.teardown();
    }
  });
});

// ------------------------------------------------------------------ pi（hot）

describe('pi 模型/模式热切（公开管线，诚实失败）', () => {
  it('hot：set_model 会话级 RPC + models/usage(model-switch) 回执', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-pi-'));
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
      expect(MODEL_SWITCH_EFFECT.pi).toBe('hot');
      await driver.setModel('anthropic/claude-haiku-4');

      expect(driver.channel.last('set_model')).toMatchObject({
        type: 'set_model',
        provider: 'anthropic',
        modelId: 'claude-haiku-4',
      });
      expect(eventsOf(driver.events, 'models.update').at(-1)?.current).toBe('anthropic/claude-haiku-4');
      const usage = eventsOf(driver.events, 'usage.update').at(-1);
      expect(usage?.origin).toBe('model-switch');
      // hot = 不靠下一条 prompt 生效：此路径没有发 prompt。
      expect(driver.channel.sent.some((command) => command.type === 'prompt')).toBe(false);
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
    }
  });

  it('模式失败：没有权限面/plan 通道时显式失败，不广播假的 modes.update', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-switch-pi-mode-'));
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
      const before = eventsOf(driver.events, 'modes.update').length;
      await expect(driver.setMode('auto')).rejects.toThrow(/没有权限模式/);
      await expect(driver.setMode('yolo')).rejects.toThrow(/没有权限模式/);
      await expect(driver.setPlanMode(true)).rejects.toThrow(/没有计划模式/);
      expect(eventsOf(driver.events, 'modes.update')).toHaveLength(before);
      await driver.setMode('default');
      await driver.setPlanMode(false);
      expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'default',
        planMode: false,
        available: ['default'],
      });
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
    }
  });
});

// --------------------------------------------------------------- qoder（hot）

describe('qoder 模型/模式热切（公开 ACP 会话方法）', () => {
  it('hot：set_model / session/set_mode 即时下发并回 models/modes.update', async () => {
    const driver = new QoderTestDriver({ cwd });
    try {
      await driver.start();
      expect(MODEL_SWITCH_EFFECT.qoder).toBe('hot');

      await driver.setModel('qwen3-max');
      expect(
        driver.channel.calls.find((call) => call.method === 'session/set_model')?.params,
      ).toEqual({ sessionId: 'qoder-public-pipeline', modelId: 'qwen3-max' });
      expect(eventsOf(driver.events, 'models.update').at(-1)?.current).toBe('qwen3-max');

      await driver.setMode('yolo');
      expect(
        driver.channel.calls.findLast((call) => call.method === 'session/set_mode')?.params,
      ).toEqual({ sessionId: 'qoder-public-pipeline', modeId: 'bypass_permissions' });
      expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'yolo',
        planMode: false,
      });

      await driver.setPlanMode(true);
      expect(
        driver.channel.calls.findLast((call) => call.method === 'session/set_mode')?.params,
      ).toEqual({ sessionId: 'qoder-public-pipeline', modeId: 'plan' });
      // 两轴正交：进 plan 不覆写权限档。
      expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'yolo',
        planMode: true,
      });
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
    }
  });

  it('失败语义：session/set_mode 拒绝时回滚本地档（后续 plan 退出按 default 下发）', async () => {
    const driver = new QoderTestDriver({ cwd });
    try {
      await driver.start();
      let failOnce = true;
      driver.channel.setResponder((method) => {
        if (method === 'session/set_mode' && failOnce) {
          failOnce = false;
          return Promise.reject(new Error('mode disabled'));
        }
        return {};
      });
      const before = eventsOf(driver.events, 'modes.update').length;
      await expect(driver.setMode('yolo')).rejects.toThrow(/mode disabled/);
      // 失败不广播假成功（本地已回滚；UI 由 reject 回滚）。
      expect(eventsOf(driver.events, 'modes.update')).toHaveLength(before);

      // 回滚证据：plan 退出时下发的权限档必须是 default，而不是失败前的 bypass。
      await driver.setPlanMode(true);
      await driver.setPlanMode(false);
      expect(
        driver.channel.calls.findLast((call) => call.method === 'session/set_mode')?.params,
      ).toEqual({ sessionId: 'qoder-public-pipeline', modeId: 'default' });
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
    }
  });
});

// --------------------------------------------------------- antigravity（hot）

describe('antigravity 模型/模式热切（真实 ACP 子进程）', () => {
  it('hot：session/set_model + mode configOption 即时下发，两轴正交', async () => {
    const source = createEngineEventSource();
    const harness = createAntigravityHarness({
      eventSink: source.emit,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
    });
    const driver = new EngineTestDriver({
      adapter: harness.adapter,
      engine: 'antigravity',
      sessionId: 'agy-switch-control',
      cwd: harness.dir,
      eventSource: source,
      modelId: 'gemini-4-argon-medium',
    });
    try {
      await driver.start();
      expect(MODEL_SWITCH_EFFECT.antigravity).toBe('hot');

      await driver.setModel('gemini-3.8-flash-low');
      const setModel = harness.requests().find((message) => message.method === 'session/set_model');
      expect(setModel?.params).toMatchObject({
        sessionId: 'session-new',
        modelId: expect.stringContaining('gemini-3.8-flash'),
      });
      expect(eventsOf(driver.events, 'models.update').at(-1)?.current).toContain('gemini-3.8-flash');

      await driver.setMode('yolo');
      const modeCall = harness
        .requests()
        .findLast(
          (message) =>
            message.method === 'session/set_config_option' &&
            (message.params as Record<string, unknown> | undefined)?.['configId'] === 'mode',
        );
      expect((modeCall?.params as Record<string, unknown> | undefined)?.['value']).toBe('accept-edits');
      expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'yolo',
        planMode: false,
      });

      await driver.setPlanMode(true);
      const planCall = harness
        .requests()
        .findLast(
          (message) =>
            message.method === 'session/set_config_option' &&
            (message.params as Record<string, unknown> | undefined)?.['configId'] === 'mode',
        );
      expect((planCall?.params as Record<string, unknown> | undefined)?.['value']).toBe('plan');
      expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'yolo',
        planMode: true,
      });
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
      await harness.cleanup();
    }
  });

  it('失败语义：mode configOption 被拒 → 回滚并广播旧档（不乐观假成功）', async () => {
    const source = createEngineEventSource();
    const harness = createAntigravityHarness({
      eventSink: source.emit,
      promptHandler: `result(message.id, { stopReason: 'end_turn' });`,
      responseHandler: `
        if (
          message.method === 'session/set_config_option' &&
          message.params &&
          message.params.configId === 'mode' &&
          message.params.value === 'plan'
        ) {
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'plan disabled' } });
          continue;
        }
      `,
    });
    const driver = new EngineTestDriver({
      adapter: harness.adapter,
      engine: 'antigravity',
      sessionId: 'agy-switch-failure',
      cwd: harness.dir,
      eventSource: source,
      modelId: 'gemini-4-argon-medium',
    });
    try {
      await driver.start();
      await driver.setMode('auto');
      await expect(driver.setPlanMode(true)).rejects.toThrow(/plan disabled/);
      expect(eventsOf(driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'auto',
        planMode: false,
      });
      expect(driver.finalize().violations).toEqual([]);
    } finally {
      await driver.dispose().catch(() => undefined);
      await driver.settleChanges().catch(() => undefined);
      await harness.cleanup();
    }
  });
});

// --------------------------------------------------------------- claude（hot）

interface ClaudeSwitchRig {
  fake: ReturnType<typeof writeClaudeControlFakeCli>;
  adapter: ClaudeAdapter;
  driver: EngineTestDriver;
}

function makeClaudeSwitchRig(): ClaudeSwitchRig {
  const dir = mkdtempSync(join(tmpdir(), 'cs-switch-claude-'));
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
    sessionId: 'claude-switch-control',
    cwd: dir,
    eventSource: source,
    modelId: 'claude-fake-a',
  });
  return { fake, adapter, driver };
}

async function waitForClaudeSwitchInit(driver: EngineTestDriver): Promise<void> {
  await vi.waitFor(() => {
    expect(driver.events.some((event) => event.type === 'session.meta')).toBe(true);
  }, { timeout: 15_000 });
}

describe('claude 模型/模式热切（真实子进程 → 公开管线）', () => {
  it('hot：运行中 set_model 走 control_request，models.update 立即回执', async () => {
    const rig = makeClaudeSwitchRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeSwitchInit(rig.driver);
      expect(MODEL_SWITCH_EFFECT.claude).toBe('hot');

      await rig.driver.setModel('claude-fake-b');
      await vi.waitFor(() => {
        const frames = readClaudeControlInbound(rig.fake.inboundPath);
        expect(
          frames.some(
            (frame) =>
              frame.type === 'control_request' && frame.request?.['subtype'] === 'set_model',
          ),
        ).toBe(true);
      }, { timeout: 15_000 });
      const setModel = readClaudeControlInbound(rig.fake.inboundPath).find(
        (frame) => frame.type === 'control_request' && frame.request?.['subtype'] === 'set_model',
      );
      expect(setModel?.request?.model).toBe('claude-fake-b');
      expect(eventsOf(rig.driver.events, 'models.update').at(-1)?.current).toBe('claude-fake-b');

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

  it('模式：set_permission_mode 成功即回执；被拒时回滚并公告（不静默停在假档）', async () => {
    const rig = makeClaudeSwitchRig();
    try {
      await rig.driver.start();
      const prompt = rig.driver.prompt('开始');
      await waitForTurnStarted(rig.driver);
      await waitForClaudeSwitchInit(rig.driver);

      await rig.driver.setMode('auto');
      expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'auto',
        planMode: false,
      });
      await vi.waitFor(() => {
        const frames = readClaudeControlInbound(rig.fake.inboundPath);
        expect(
          frames.some(
            (frame) =>
              frame.type === 'control_request' &&
              frame.request?.['subtype'] === 'set_permission_mode' &&
              frame.request?.mode === 'acceptEdits',
          ),
        ).toBe(true);
      }, { timeout: 15_000 });

      // 假 CLI 对 bypassPermissions 回 error（与真实 CLI 的组织策略拒绝同形）。
      await rig.driver.setMode('yolo');
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
          current: 'auto',
          planMode: false,
        });
        expect(
          eventsOf(rig.driver.events, 'system.notice').some((event) =>
            /回退|reverted/i.test(event.text),
          ),
        ).toBe(true);
      }, { timeout: 15_000 });

      await rig.driver.setPlanMode(true);
      await vi.waitFor(() => {
        expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
          current: 'auto',
          planMode: true,
        });
      }, { timeout: 15_000 });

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

// ---------------------------------------------------------------- codex

interface CodexSwitchRig {
  fake: ReturnType<typeof writeCodexFakeAppServer>;
  adapter: CodexAdapter;
  driver: EngineTestDriver;
}

function makeCodexSwitchRig(): CodexSwitchRig {
  const dir = mkdtempSync(join(tmpdir(), 'cs-switch-codex-'));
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
    sessionId: 'codex-switch-control',
    cwd: dir,
    eventSource: source,
    modelId: 'gpt-fake-a',
  });
  return { fake, adapter, driver };
}

describe('codex 模型/模式热切（真实 app-server 子进程）', () => {
  it('next-turn：session 级 settings 下发新模型，下一条 turn/start 实际携带', async () => {
    const rig = makeCodexSwitchRig();
    try {
      await rig.driver.start();
      expect(MODEL_SWITCH_EFFECT.codex).toBe('next-turn');
      await rig.driver.setModel('gpt-fake-b');
      expect(eventsOf(rig.driver.events, 'models.update').at(-1)?.current).toBe('gpt-fake-b');
      const settings = readCodexInbound(rig.fake.inboundPath).find(
        (frame) => frame.method === 'thread/settings/update',
      );
      expect(settings?.params).toMatchObject({ threadId: 'thread-fake-codex', model: 'gpt-fake-b' });

      const prompt = rig.driver.prompt('用新模型回答');
      await waitForTurnStarted(rig.driver);
      await vi.waitFor(() => {
        const turnStart = readCodexInbound(rig.fake.inboundPath).find(
          (frame) => frame.method === 'turn/start',
        );
        expect(turnStart?.params).toMatchObject({ model: 'gpt-fake-b' });
      }, { timeout: 15_000 });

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

  it('模式：thread/settings/update 同步 approvalPolicy/sandboxPolicy/collaborationMode，两轴正交', async () => {
    const rig = makeCodexSwitchRig();
    try {
      await rig.driver.start();
      await rig.driver.setMode('auto');
      const modeSettings = readCodexInbound(rig.fake.inboundPath).findLast(
        (frame) => frame.method === 'thread/settings/update',
      );
      expect(modeSettings?.params).toMatchObject({
        threadId: 'thread-fake-codex',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'workspaceWrite' },
      });
      expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'auto',
        planMode: false,
      });

      await rig.driver.setPlanMode(true);
      const planSettings = readCodexInbound(rig.fake.inboundPath).findLast(
        (frame) => frame.method === 'thread/settings/update',
      );
      expect(planSettings?.params).toMatchObject({
        sandboxPolicy: { type: 'readOnly' },
        collaborationMode: { mode: 'plan' },
      });
      // plan 轴不覆写权限档。
      expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'auto',
        planMode: true,
      });
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });

  it('失败语义（旧版 -32601）：线程热同步被拒仍乐观广播，由下一回合 turn/start 兜底', async () => {
    const rig = makeCodexSwitchRig();
    try {
      await rig.driver.start();
      writeFileSync(rig.fake.failSettingsPath, '1', 'utf8');
      await rig.driver.setMode('yolo');
      // codex 的既有语义：settings 热同步失败静默（旧版无该方法），
      // 但 turn/start 每回合仍带 approvalPolicy，故 UI 档位保持新值。
      expect(eventsOf(rig.driver.events, 'modes.update').at(-1)).toMatchObject({
        current: 'yolo',
        planMode: false,
      });
      const prompt = rig.driver.prompt('兜底回合');
      await waitForTurnStarted(rig.driver);
      await vi.waitFor(() => {
        const turnStart = readCodexInbound(rig.fake.inboundPath).find(
          (frame) => frame.method === 'turn/start',
        );
        expect(turnStart?.params).toMatchObject({ approvalPolicy: 'never' });
      }, { timeout: 15_000 });
      writeFileSync(rig.fake.finishPath, '1', 'utf8');
      await prompt;
      await rig.driver.settleChanges();
      expect(rig.driver.finalize().violations).toEqual([]);
    } finally {
      await rig.driver.dispose().catch(() => undefined);
      await rig.driver.settleChanges().catch(() => undefined);
    }
  });
});
