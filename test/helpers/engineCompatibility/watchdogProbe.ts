/**
 * Watchdog 探针（仅测试基建）：为每个引擎构造**真实适配器 + 小超时看门狗**的公开管线。
 *
 * 为什么不复用 `*Driver`：既有 driver 为避开长定时器统一写死 `turnTimeoutMin: 0`，
 * 无法驱动火灾。本文件只替换进程/传输边界（与各自 driver 同款 fake），
 * `turnTimeoutMin` 走生产公开选项，不读/写适配器私有字段。
 *
 * 假时钟由消费测试负责（`vi.useFakeTimers({ toFake: ['setTimeout','clearTimeout'] })`）。
 */
import { join } from 'node:path';

import type { EngineEvent } from '@shared/types';

import { ClaudeAdapter } from '../../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../../src/main/engine/codex/CodexAdapter';
import { DshAdapter } from '../../../src/main/engine/dsh/DshAdapter';
import { KimiKapAdapter } from '../../../src/main/engine/kimi/KimiKapAdapter';
import { OmpAdapter } from '../../../src/main/engine/omp/OmpAdapter';
import { OpencodeAdapter } from '../../../src/main/engine/opencode/OpencodeAdapter';
import { OpencodeEventHub } from '../../../src/main/engine/opencode/OpencodeEventHub';
import { PiAdapter, type PiAdapterOptions } from '../../../src/main/engine/pi/PiAdapter';
import { QoderAdapter, type QoderAdapterOptions } from '../../../src/main/engine/qoder/QoderAdapter';
import { FakePiChannel } from '../../../src/main/engine/pi/fixtures/fakeChannel';
import { FakeQoderChannel } from '../../../src/main/engine/qoder/fixtures/fakeChannel';
import type { JsonRpcMessage } from '../../../src/main/engine/qoder/qoderProtocol';
import type { PiFrame } from '../../../src/main/engine/pi/piProtocol';
import type { OmpFrame } from '../../../src/main/engine/omp/rpcTransport';
import {
  createAntigravityHarness,
  type AntigravityHarness,
} from '../../../src/main/engine/antigravity/fixtures/fakeAgent';

import { createClaudeFakeAgent, type ClaudeFakeAgent, type ClaudeFakeAgentOptions, type ClaudeFakeRequest } from './claudeFakeAgent';
import { writeCodexFakeAgent, type CodexFakeAgent, type CodexFakeRequestFrame } from './codexFakeAgent';
import { FakeDshHost } from './dshDriver';
import { createEngineEventSource, EngineTestDriver } from './driver';
import { FakeKapServer, FakeKimiKapHost } from './kimiDriver';
import { FakeOmpTransport } from './ompDriver';
import { FakeOpencodeHost, FakeOpencodeHttp } from './opencodeDriver';

/** 1 分钟：假时钟推进 61s 即火灾，远短于生产默认 30 分钟。 */
export const PROBE_TURN_TIMEOUT_MIN = 1;
/** 与 `TURN_WATCHDOG_KILL_GRACE_MS` 对齐（测试不 import 生产常量以保持黑盒）。 */
export const FIRE_WINDOW_MS = PROBE_TURN_TIMEOUT_MIN * 60_000;
export const KILL_GRACE_MS = 15_000;

export interface WatchdogPipeline {
  readonly driver: EngineTestDriver;
  dispose(): Promise<void>;
}

export interface DshWatchdogPipeline extends WatchdogPipeline {
  readonly host: FakeDshHost;
  readonly sessionId: string;
  prompt(text: string): Promise<void>;
  pushTurnEnd(reason: string): void;
  pushWire(frame: unknown): void;
  pushEventWire(frame: unknown): void;
}

export function createDshWatchdogPipeline(options: {
  cwd: string;
  sessionId: string;
  promptCount: { value: number };
}): DshWatchdogPipeline {
  const source = createEngineEventSource();
  const host = new FakeDshHost(options.sessionId);
  const adapter = new DshAdapter(
    {
      cwd: options.cwd,
      sessionId: options.sessionId,
      permissionMode: 'default',
      turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
    },
    host,
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'dsh',
    sessionId: options.sessionId,
    cwd: options.cwd,
    eventSource: source,
  });
  // 远高于消费测试手写的 wire seq：dsh 用 seq 单调闸门，低号帧会被静默丢弃。
  let seq = 1_000_000;
  return {
    driver,
    host,
    sessionId: options.sessionId,
    prompt: (text) => driver.prompt(text),
    pushTurnEnd(reason) {
      options.promptCount.value += 1;
      seq += 1;
      host.pushWire({
        type: 'event',
        event: {
          type: 'turn/end',
          seq,
          time: seq,
          data: { turn: options.promptCount.value, reason: { kind: reason } },
        },
      });
    },
    pushWire(frame) {
      host.pushWire(frame);
    },
    pushEventWire(frame) {
      host.pushEventWire(frame);
    },
    async dispose() {
      await driver.dispose();
      host.stop();
      await driver.settleChanges().catch(() => undefined);
    },
  };
}

export interface KimiWatchdogPipeline extends WatchdogPipeline {
  readonly server: FakeKapServer;
  prompt(text: string): Promise<void>;
  /** 发送当前主回合的 transcript ops（wire turn/step 由调用方给）。 */
  sendOps(ops: Parameters<FakeKapServer['sendOps']>[0]): void;
  sendSessionEvent(type: string, payload?: Record<string, unknown>): void;
}

export async function createKimiWatchdogPipeline(options: { cwd: string }): Promise<KimiWatchdogPipeline> {
  const server = await FakeKapServer.start();
  const host = new FakeKimiKapHost(server);
  const source = createEngineEventSource();
  const adapter = new KimiKapAdapter(
    { host, cwd: options.cwd, modelId: 'kimi-fake-1', turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'kimi',
    sessionId: server.sessionId,
    cwd: options.cwd,
    eventSource: source,
    modelId: 'kimi-fake-1',
  });
  await driver.start();
  await server.waitForSubscription();
  server.sendReset();
  return {
    driver,
    server,
    prompt: (text) => driver.prompt(text),
    sendOps: (ops) => server.sendOps(ops),
    sendSessionEvent: (type, payload = {}) => server.sendSessionEvent(type, payload),
    async dispose() {
      try {
        await driver.dispose();
      } finally {
        await driver.settleChanges().catch(() => undefined);
        await server.close();
      }
    },
  };
}

/**
 * abort 永不回放的 omp 传输：用于「火灾后引擎不响应 → 宽限期满强杀」场景。
 * 其余请求原样交给真实 FakeOmpTransport（同一条 `onFrame` 入口）。
 */
class AbortSilentOmpTransport extends FakeOmpTransport {
  override request(command: OmpFrame, opts?: { timeoutMs?: number | null }): Promise<OmpFrame> {
    const type = String(command.type ?? '');
    if (type === 'abort' || type === 'abort_and_restore_queue' || type === 'session/cancel') {
      const id = String(command.id ?? super.newId());
      // 记录出站中断（消费测试据此断言「恰好一次 abort」），但不回放 aborted 收据。
      this.requests.push({ ...command, id });
      return Promise.resolve({ id, type: 'response', command: type, success: true });
    }
    return super.request(command, opts);
  }
}

export interface OmpWatchdogPipeline extends WatchdogPipeline {
  readonly fake: FakeOmpTransport;
  prompt(text: string): Promise<void>;
  push(frame: OmpFrame): void;
  promptRequestId(): string | undefined;
}

export async function createOmpWatchdogPipeline(options: {
  cwd: string;
  sessionDir: string;
}): Promise<OmpWatchdogPipeline> {
  const source = createEngineEventSource();
  const sessionFile = join(options.sessionDir, 'omp-watchdog-session.jsonl');
  let fake: FakeOmpTransport | undefined;
  const adapter = new OmpAdapter(
    {
      cwd: options.cwd,
      sessionDir: options.sessionDir,
      turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
      createTransport: (transportOptions) => {
        fake = new AbortSilentOmpTransport(transportOptions, {
          sessionFile,
          autoCompletePrompts: false,
        });
        return fake;
      },
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'omp',
    sessionId: 'omp-watchdog',
    cwd: options.cwd,
    eventSource: source,
  });
  await driver.start();
  return {
    driver,
    get fake() {
      if (!fake) throw new Error('omp watchdog: fake transport not created yet');
      return fake;
    },
    prompt: (text) => driver.prompt(text),
    push: (frame) => {
      if (!fake) throw new Error('omp watchdog: fake transport not created yet');
      fake.emitLate(frame);
    },
    promptRequestId: () => fake?.promptRequestId,
    async dispose() {
      await driver.dispose();
      await driver.settleChanges().catch(() => undefined);
    },
  };
}

export interface PiWatchdogPipeline extends WatchdogPipeline {
  readonly channel: FakePiChannel;
  prompt(text: string): Promise<void>;
  emit(frame: PiFrame): void;
  answerPermission(id: string, optionId?: string): void;
}

export async function createPiWatchdogPipeline(options: {
  cwd: string;
  sessionDir: string;
}): Promise<PiWatchdogPipeline> {
  const source = createEngineEventSource();
  const channel = new FakePiChannel();
  const adapterOptions: PiAdapterOptions = {
    cwd: options.cwd,
    sessionDir: options.sessionDir,
    permissionMode: 'default',
    turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
    createChannel: (transport) => channel.attach(transport),
    probeVersion: () => '1.4.0',
    resolveSpawn: (args) => ({ command: 'pi', args }),
  };
  const adapter = new PiAdapter(adapterOptions, source.emit);
  const driver = new EngineTestDriver({
    adapter,
    engine: 'pi',
    sessionId: 'pi-watchdog',
    cwd: options.cwd,
    eventSource: source,
  });
  await driver.start();
  return {
    driver,
    channel,
    prompt: (text) => driver.prompt(text),
    emit: (frame) => channel.emit(frame),
    answerPermission: (id, optionId) => driver.answerPermission(id, optionId),
    async dispose() {
      await driver.dispose();
      await driver.settleChanges().catch(() => undefined);
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 真实 ACP 通道 dispose 会拒绝所有待回执；fake 默认只置 disposed，需补同语义，
 *  否则强杀后的 `session/prompt` 永远悬空（公开 prompt 无法兑现）。 */
class DisposeRejectsQoderChannel extends FakeQoderChannel {
  onDispose: (() => void) | undefined;

  override async dispose(): Promise<void> {
    this.onDispose?.();
    await super.dispose();
  }
}

export interface QoderWatchdogPipeline extends WatchdogPipeline {
  readonly channel: FakeQoderChannel;
  prompt(text: string): Promise<void>;
  promptPending(): boolean;
  pushUpdate(update: Record<string, unknown>): void;
  pushPermissionRequest(id: number | string, params: Record<string, unknown>): void;
  completeTurn(stopReason?: string): void;
  answerPermission(id: string, optionId?: string): void;
}

const QODER_TEST_MODELS = {
  currentModelId: 'qwen3-coder',
  availableModels: [{ modelId: 'qwen3-coder', name: 'Qwen3 Coder' }],
};
const QODER_TEST_MODES = {
  currentModeId: 'default',
  availableModes: [
    { id: 'default', name: 'Default' },
    { id: 'auto', name: 'Auto' },
    { id: 'bypass_permissions', name: 'Bypass' },
    { id: 'plan', name: 'Plan' },
  ],
};

export async function createQoderWatchdogPipeline(options: { cwd: string }): Promise<QoderWatchdogPipeline> {
  const source = createEngineEventSource();
  const sessionId = 'qoder-watchdog';
  let channel: FakeQoderChannel | undefined;
  let pendingPrompt: Deferred<unknown> | undefined;
  const adapterOptions: QoderAdapterOptions = {
    cwd: options.cwd,
    permissionMode: 'default',
    turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
    probeVersion: () => '1.1.82',
    resolveSpawn: (args) => ({ command: 'qodercli', args, label: 'qodercli', installType: 'native' }),
    createChannel: (transport) =>
      {
        const created = new DisposeRejectsQoderChannel({
          onMessage: (message: JsonRpcMessage) => transport.onMessage(message),
          onExit: (info) => transport.onExit(info),
          respond: (method) => {
            switch (method) {
              case 'initialize':
                return { protocolVersion: 1, agentInfo: { name: 'qoder-cli', version: '1.1.82' } };
              case 'session/new':
                return { sessionId, models: QODER_TEST_MODELS, modes: QODER_TEST_MODES };
              case 'session/prompt': {
                const pending = deferred<unknown>();
                pendingPrompt = pending;
                return pending.promise;
              }
              default:
                return {};
            }
          },
        });
        created.onDispose = () => {
          pendingPrompt?.reject(new Error('qoder channel disposed'));
          pendingPrompt = undefined;
        };
        channel = created;
        return created;
      },
  };
  const adapter = new QoderAdapter(adapterOptions, source.emit);
  const driver = new EngineTestDriver({
    adapter,
    engine: 'qoder',
    sessionId,
    cwd: options.cwd,
    eventSource: source,
    modelId: 'qwen3-coder',
  });
  await driver.start();
  return {
    driver,
    get channel() {
      if (!channel) throw new Error('qoder watchdog: channel not created yet');
      return channel;
    },
    prompt: (text) => driver.prompt(text),
    promptPending: () => pendingPrompt !== undefined,
    pushUpdate(update) {
      if (!channel) throw new Error('qoder watchdog: channel not created yet');
      channel.push({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
      });
    },
    pushPermissionRequest(id, params) {
      if (!channel) throw new Error('qoder watchdog: channel not created yet');
      channel.push({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: { sessionId, ...params },
      });
    },
    completeTurn(stopReason = 'end_turn') {
      const pending = pendingPrompt;
      if (!pending) throw new Error('qoder watchdog: no in-flight session/prompt');
      pendingPrompt = undefined;
      pending.resolve({
        stopReason,
        usage: { inputTokens: 12, outputTokens: 5, cachedReadTokens: 0, totalTokens: 17 },
      });
    },
    answerPermission: (id, optionId) => driver.answerPermission(id, optionId),
    async dispose() {
      await driver.dispose();
      await driver.settleChanges().catch(() => undefined);
    },
  };
}

export interface OpencodeWatchdogPipeline extends WatchdogPipeline {
  readonly http: FakeOpencodeHttp;
  readonly host: FakeOpencodeHost;
  prompt(text: string): Promise<void>;
  pushEvent(type: string, data?: Record<string, unknown>): void;
  abortCalls(): number;
}

export async function createOpencodeWatchdogPipeline(options: {
  cwd: string;
  /** 复用调用方已创建、并在 `driver.start()` 前装到 `globalThis.fetch` 的假 HTTP:
   *  适配器 start 时就会读 SSE 流，工厂内再 stub 已经太晚（2026-11-10）。 */
  http?: FakeOpencodeHttp;
}): Promise<OpencodeWatchdogPipeline> {
  const source = createEngineEventSource();
  const host = new FakeOpencodeHost();
  const hub = new OpencodeEventHub(host);
  const http = options.http ?? new FakeOpencodeHttp(options.cwd);
  const adapter = new OpencodeAdapter(
    {
      cwd: options.cwd,
      modelId: 'fake/model-a',
      permissionMode: 'default',
      turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
    },
    host,
    hub,
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'opencode',
    sessionId: 'ses_public_pipeline',
    cwd: options.cwd,
    eventSource: source,
    modelId: 'fake/model-a',
  });
  await driver.start();
  await http.waitForEventStream();
  let eventSeq = 0;
  return {
    driver,
    http,
    host,
    prompt: (text) => driver.prompt(text),
    pushEvent(type, data = {}) {
      eventSeq += 1;
      http.push({
        id: `watchdog_${type}_${eventSeq}`,
        created: Date.now(),
        type,
        data: { sessionID: 'ses_public_pipeline', ...data },
        durable: undefined,
      });
    },
    abortCalls: () =>
      http.calls.filter(
        (call) =>
          call.method === 'POST' &&
          (call.path.endsWith('/interrupt') || call.path.endsWith('/abort') || call.path.endsWith(':abort')),
      ).length,
    async dispose() {
      await driver.dispose();
      await driver.settleChanges().catch(() => undefined);
    },
  };
}

/** 供消费测试断言事件序列（类型窄化便利）。 */
export function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

// --------------------------------------------------------------- codex / claude / antigravity

export interface CodexWatchdogPipeline extends WatchdogPipeline {
  readonly fake: CodexFakeAgent;
  prompt(text: string): Promise<void>;
  /** 让假 app-server 主动补发一条协议通知（item/started、item/completed 等）。 */
  emit(method: string, params: Record<string, unknown>): void;
  /** 适配器真实写进 stdin 的帧（看门狗 kill 断言 turn/interrupt 出站）。 */
  frames(method: string): CodexFakeRequestFrame[];
}

/**
 * codex 有自己的 app-server 接缝（`CodexAdapterOptions.createProcess` / `cliEntry`）：
 * 用**真实 Node 子进程**跑假 app-server，回合起跑后挂起，由用例控制 item 生命周期与
 * interrupt 行为。不碰适配器私有字段。
 */
export async function createCodexWatchdogPipeline(options: {
  cwd: string;
  fakeDir: string;
  /** `turn/interrupt` 不回 turn/completed（强杀场景：interrupt 唤不回）。 */
  ignoreInterrupt?: boolean;
  /** 忽略 SIGTERM（观察「kill 派单已发、exit 未到」的窗口）。 */
  ignoreSigterm?: boolean;
}): Promise<CodexWatchdogPipeline> {
  const fake = writeCodexFakeAgent(options.fakeDir, {
    autoCompleteTurns: false,
    ignoreInterrupt: options.ignoreInterrupt,
    ignoreSigterm: options.ignoreSigterm,
    // turn/started 会 feed 并重排看门狗；其到达时点相对假时钟不确定，可能把已排定的
    // 强杀计时清掉（本文件断言的是「静默窗口 + kill grace」本身，不依赖这一帧）。
    emitTurnStarted: false,
  });
  const source = createEngineEventSource();
  const adapter = new CodexAdapter(
    {
      cwd: options.cwd,
      cliEntry: fake.cliEntry,
      createProcess: fake.createProcess,
      turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'codex',
    sessionId: 'codex-watchdog',
    cwd: options.cwd,
    eventSource: source,
  });
  await driver.start();
  // 排空启动期通知：`thread/started` 与 `thread/start` 的回执共用同一条 stdout
  // 字节流，但假时钟推进不等待真实 I/O。负载下该通知可能晚于火灾到达，`feed()`
  // 会按「火灾后活性恢复」取消刚排定的强杀计时（2026-11-11 并行回归实锤：kill
  // 计时器被清掉 → watchdog-kill-escalated 缺失）。再发一次真实的 settings 往返
  // 并等回执：回执在字节流里位于这些通知之后，到达即证明它们已经 dispatch。
  await driver.setPlanMode(false);
  return {
    driver,
    fake,
    prompt: (text) => driver.prompt(text),
    emit: (method, params) => fake.emit(method, params),
    frames: (method) => fake.requests().filter((frame) => frame.method === method),
    async dispose() {
      try {
        await driver.dispose();
      } finally {
        await driver.settleChanges().catch(() => undefined);
        fake.kill();
      }
    },
  };
}

export interface ClaudeWatchdogPipeline extends WatchdogPipeline {
  readonly fake: ClaudeFakeAgent;
  prompt(text: string): Promise<void>;
  requests(): ClaudeFakeRequest[];
  /** 出站 interrupt 帧数（看门狗火灾必须恰好一次）。 */
  interrupts(): number;
}

/** claude 的 `cliEntry` / `createProcess` 接缝 + 真实 stream-json 子进程。 */
export async function createClaudeWatchdogPipeline(options: {
  cwd: string;
  fakeOptions?: ClaudeFakeAgentOptions;
}): Promise<ClaudeWatchdogPipeline> {
  const fake = createClaudeFakeAgent(options.fakeOptions);
  const source = createEngineEventSource();
  const adapter = new ClaudeAdapter(
    {
      cwd: options.cwd,
      cliEntry: fake.cliEntry,
      createProcess: fake.createProcess,
      turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN,
    },
    source.emit,
  );
  const driver = new EngineTestDriver({
    adapter,
    engine: 'claude',
    sessionId: 'claude-watchdog',
    cwd: options.cwd,
    eventSource: source,
  });
  await driver.start();
  return {
    driver,
    fake,
    prompt: (text) => driver.prompt(text),
    requests: () => fake.requests(),
    interrupts: () =>
      fake
        .requests()
        .filter((request) => request.type === 'control_request' && request.request?.subtype === 'interrupt').length,
    async dispose() {
      try {
        await driver.dispose();
      } finally {
        await driver.settleChanges().catch(() => undefined);
        fake.cleanup();
      }
    },
  };
}

export interface AntigravityWatchdogPipeline extends WatchdogPipeline {
  readonly harness: AntigravityHarness;
  prompt(text: string): Promise<void>;
  /** 假 ACP agent 收到的入站请求（fire 断言 session/cancel 用）。 */
  requests(): Array<Record<string, unknown>>;
}

/** antigravity = 真实 ACP stdio fake agent（`createAntigravityHarness`）+ 真实适配器。 */
export async function createAntigravityWatchdogPipeline(options: {
  cwd: string;
  promptHandler: string;
  responseHandler?: string;
}): Promise<AntigravityWatchdogPipeline> {
  const source = createEngineEventSource();
  const harness = createAntigravityHarness({
    eventSink: source.emit,
    promptHandler: options.promptHandler,
    ...(options.responseHandler === undefined ? {} : { responseHandler: options.responseHandler }),
    adapter: { cwd: options.cwd, turnTimeoutMin: PROBE_TURN_TIMEOUT_MIN },
  });
  const driver = new EngineTestDriver({
    adapter: harness.adapter,
    engine: 'antigravity',
    sessionId: 'antigravity-watchdog',
    cwd: options.cwd,
    eventSource: source,
  });
  await driver.start();
  return {
    driver,
    harness,
    prompt: (text) => driver.prompt(text),
    requests: () => harness.requests(),
    async dispose() {
      try {
        await driver.dispose();
      } finally {
        await driver.settleChanges().catch(() => undefined);
        await harness.cleanup();
      }
    },
  };
}
