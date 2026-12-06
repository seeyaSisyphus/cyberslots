/**
 * 生产装配冒烟测试（`driverType: 'production-composition'`）：
 *
 * 覆盖 **全部 9 引擎** 经过真实 `SessionManager` 构造、`create()`、`warmUp()`
 * （内部触发真实 `SessionManager.buildAdapter`）、`prompt()`、`answerPermission()`、
 * `close()` 与 `subscribe()`，接入共享 `EngineTestDriver` 校验回合不变量与消息折叠。
 *
 * 边界纪律：
 *   1. 只在外部传输 / 宿主进程边界（`node:child_process`、本机 loopback HTTP/WS、
 *      宿主 ensure/catalog/subscribe 桩）做替身，绝不绕过 `SessionManager.buildAdapter`；
 *   2. 每个引擎跑 **2 个场景**：`basic-turn` 与 **1 个交互场景**（`approval` 或 `pi` UI confirm）；
 *   3. 零 `as never` / `as any` / `as unknown as` / 私有成员访问。
 */

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  DshCatalog,
  DshConnection,
  EngineAdapter,
  EngineEvent,
  EngineEventEnvelope,
  EngineId,
  PermissionMode,
  SessionMeta,
  UnifiedMessage,
} from '../../src/shared/types';
import { IPC } from '../../src/shared/ipc';
import { CANCELLED_INTERACTION_OPTION_ID } from '../../src/shared/interactionPolicy';
import { recoverInterruptedMessages } from '../../src/main/engine/historyRecovery';
import { buildRenderItems } from '../../src/shared/streamItems';
import { SettingsStore } from '../../src/main/config/settings';
import { disposeAntigravityAccountPool } from '../../src/main/providers/antigravity/accountPool';
import { DshCatalogService } from '../../src/main/engine/dsh/DshCatalog';
import { DshServerHost } from '../../src/main/engine/dsh/DshServerHost';
import { normalizeFollowItem, type DshNormalizedEvent } from '../../src/main/engine/dsh/protocol';
import { KapServerHost } from '../../src/main/engine/kimi/KapServerHost';
import { OpencodeEventHub, type OpencodeSseEvent } from '../../src/main/engine/opencode/OpencodeEventHub';
import { OpencodeServerHost } from '../../src/main/engine/opencode/OpencodeServerHost';
import { SessionManager } from '../../src/main/engine/SessionManager';
import { initNotificationCenter, notificationCenter } from '../../src/main/notify/NotificationCenter';
import { DirectUsageRecorder } from '../../src/main/usage/directUsage';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import type { EngineInvariantReport } from '../helpers/engineCompatibility/invariantMonitor';
import { FakeKapServer, sanitizeRecordedKimiConvFrame } from '../helpers/engineCompatibility/kimiDriver';
import { PI_TEST_SESSION_ID } from '../helpers/engineCompatibility/piDriver';
import {
  assertAdapterEquivalent,
  inferDriverType,
  readMeta,
  readWireFrames,
  type ReplayDriverType,
} from './replay';
import {
  assertNoOrphanEcho,
  assertTurnStatsOwnership,
  assertUserEchoPlacement,
} from './streamShape';

export const PRODUCTION_COMPOSITION_DRIVER_TYPE: ReplayDriverType = 'production-composition';

const ALL_ENGINES: readonly EngineId[] = [
  'kimi',
  'codex',
  'opencode',
  'omp',
  'antigravity',
  'claude',
  'dsh',
  'pi',
];

type SmokeMode = 'basic' | 'interactive' | 'fixture-basic-turn' | 'question-background' | 'question-background-abandoned' | 'steer-split' | 'steer-in-turn' | 'fixture-steer';

/** 录制了 steer 场景、且本文件用真实 wire 回放覆盖的引擎（antigravity 不支持 steer）。 */
type RecordedSteerEngine = 'claude' | 'codex' | 'opencode' | 'dsh' | 'omp' | 'pi';

const RECORDED_STEER_ENGINES: readonly RecordedSteerEngine[] = ['claude', 'codex', 'opencode', 'dsh', 'omp', 'pi'];

/** G1 交互生命周期四码（定义见 src/main/engine/turnInvariantLedger.ts:80-83）。 */
const G1_PERMISSION_CODES: ReadonlySet<string> = new Set([
  'permission.tombstone-replay-conflict',
  'permission.blocking-mismatch',
  'permission.premature-cancel-on-turn-end',
  'permission.foreground-unsettled-at-turn-end',
]);

function g1PermissionViolationCodes(violations: readonly { code: string }[]): string[] {
  return violations.map((violation) => violation.code).filter((code) => G1_PERMISSION_CODES.has(code));
}

interface RecordedEnvelope {
  channel: string;
  direction: 'in' | 'out';
  payload: Record<string, unknown>;
}

function asJsonObj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function replaceCwdPlaceholders(value: unknown, cwd: string): unknown {
  if (typeof value === 'string') return value.split('<cwd>').join(cwd);
  if (Array.isArray(value)) return value.map((item) => replaceCwdPlaceholders(item, cwd));
  const obj = asJsonObj(value);
  if (!obj) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = replaceCwdPlaceholders(v, cwd);
  return out;
}

function loadBasicTurnEnvelopes(engine: EngineId, cwd: string): RecordedEnvelope[] {
  const out: RecordedEnvelope[] = [];
  for (const raw of readWireFrames({ engine, scenario: 'basic-turn' })) {
    const env = asJsonObj(raw);
    if (!env) continue;
    const direction = env.direction;
    if (direction !== 'in' && direction !== 'out') continue;
    const payload = asJsonObj(replaceCwdPlaceholders(env.payload, cwd));
    if (!payload) continue;
    out.push({ channel: String(env.channel ?? ''), direction, payload });
  }
  return out;
}

function replaceStringValue(value: unknown, before: string, after: string): unknown {
  if (typeof value === 'string') return value.split(before).join(after);
  if (Array.isArray(value)) return value.map((item) => replaceStringValue(item, before, after));
  const obj = asJsonObj(value);
  if (!obj) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(obj)) out[key] = replaceStringValue(item, before, after);
  return out;
}

function loadSteerEnvelopes(cwd: string): RecordedEnvelope[] {
  const raw = readWireFrames({ engine: 'kimi', scenario: 'steer' });
  const promptIds = raw.flatMap((entry) => {
    const envelope = asJsonObj(entry);
    const payload = asJsonObj(envelope?.payload);
    if (envelope?.channel !== 'http' || envelope.direction !== 'in') return [];
    if (!String(payload?.url ?? '').endsWith('/prompts')) return [];
    const promptId = asJsonObj(asJsonObj(payload?.body)?.data)?.prompt_id;
    return typeof promptId === 'string' && promptId.length > 0 ? [promptId] : [];
  });
  const firstPromptId = promptIds[0];
  const secondPromptId = promptIds[1];
  if (!firstPromptId || !secondPromptId) throw new Error('kimi/steer recording must contain two prompt ids');
  const out: RecordedEnvelope[] = [];
  for (const entry of raw) {
    const env = asJsonObj(replaceCwdPlaceholders(entry, cwd));
    if (!env) continue;
    const direction = env.direction;
    if (direction !== 'in' && direction !== 'out') continue;
    const payload = asJsonObj(replaceStringValue(env.payload, secondPromptId, `${firstPromptId}-2`));
    if (!payload) continue;
    out.push({ channel: String(env.channel ?? ''), direction, payload });
  }
  return out;
}

/** 读 `<engine>/steer` 的真实录制 wire（源=recorded，非手写合成）。 */
function loadRecordedSteerFrames(engine: RecordedSteerEngine, cwd: string): RecordedEnvelope[] {
  const out: RecordedEnvelope[] = [];
  for (const raw of readWireFrames({ engine, scenario: 'steer' })) {
    const env = asJsonObj(raw);
    if (!env) continue;
    const direction = env.direction;
    if (direction !== 'in' && direction !== 'out') continue;
    const payload = asJsonObj(replaceCwdPlaceholders(env.payload, cwd));
    if (!payload) continue;
    out.push({ channel: String(env.channel ?? ''), direction, payload });
  }
  return out;
}

interface RecordedSteerPlan {
  engine: RecordedSteerEngine;
  frames: readonly RecordedEnvelope[];
  promptOutIndex: number;
  steerOutIndex: number;
  /** prompt 已发出、steer 尚未发出之前的入站帧。 */
  groupA: RecordedEnvelope[];
  /** steer 已发出之后的入站帧；由用例在 `sm.steer` 返回后释放，避免与边界排队抢跑。 */
  groupB: RecordedEnvelope[];
  /** codex：录制里的 thread/turn id（回放帧必须挂在同一组 id 上）。 */
  threadId?: string;
  turnId?: string;
  /** codex / opencode：录制里的消费确认锚点（回放前重写为测试固定 messageId）。 */
  engineMessageAnchor?: string;
  /** claude：steer user 帧的 uuid（command_lifecycle.command_uuid 必须与它对齐）。 */
  commandUuid?: string;
  /** omp：录制 prompt 帧的 id（prompt_result.id 必须与本次实际 prompt id 对齐）。 */
  recordedPromptId?: string;
  /** dsh：录制里 prompt / steer 的 requestId（回放前重写为本次实际请求 id）。 */
  promptRpcId?: string;
  steerRpcId?: string;
  /** opencode：录制会话 id（loopback 必须返回同一个 id，SSE 帧才会被适配器接纳）。 */
  sessionId?: string;
}

function isRecordedSteerReplayable(engine: RecordedSteerEngine, env: RecordedEnvelope): boolean {
  if (env.direction !== 'in') return false;
  switch (engine) {
    case 'claude':
      return env.channel === 'proc';
    case 'codex':
      // `{id, result}` 是对出站 RPC 的传输层回执：由本文件的 fake 按实际 id 重造。
      return env.channel === 'proc' && !('result' in env.payload);
    case 'omp':
    case 'pi':
      // `response` 同上；`ready` 是握手首帧，由 fake 在 spawn 时发出。
      return env.channel === 'rpc' && env.payload.type !== 'response' && env.payload.type !== 'ready';
    case 'opencode':
    case 'dsh':
      return env.channel === 'ws';
  }
}

function firstUserRpcId(frames: readonly RecordedEnvelope[], fromIndex: number): string | undefined {
  for (let index = fromIndex; index < frames.length; index += 1) {
    const env = frames[index]!;
    if (env.channel !== 'ws' || env.direction !== 'in') continue;
    const value = asJsonObj(env.payload.value);
    const event = asJsonObj(value?.event);
    const data = asJsonObj(event?.data);
    const inserted = data?.inserted;
    if (Array.isArray(inserted)) {
      for (const item of inserted) {
        const source = asJsonObj(asJsonObj(item)?.source);
        if (source?.kind === 'user' && typeof source.rpcId === 'string' && source.rpcId) return source.rpcId;
      }
    }
    const source = asJsonObj(data?.source);
    if (source?.kind === 'user' && typeof source.rpcId === 'string' && source.rpcId) return source.rpcId;
  }
  return undefined;
}

/**
 * 把一份真实 steer 录制切成「prompt 后 / steer 后」两组，并抽出回放必须对齐的引擎
 * 锚点（thread/turn/uuid/inbox/requestId）。只做**传输层 id 对齐**，不改帧语义。
 */
function buildRecordedSteerPlan(engine: RecordedSteerEngine, cwd: string): RecordedSteerPlan {
  const frames = loadRecordedSteerFrames(engine, cwd);
  const isOut = (env: RecordedEnvelope): boolean => env.direction === 'out';
  const httpPost = (env: RecordedEnvelope): boolean =>
    env.channel === 'http' && isOut(env) && String(env.payload.method ?? '') === 'POST';
  let promptOutIndex = -1;
  let steerOutIndex = -1;

  if (engine === 'claude') {
    const userFrames = frames
      .map((env, index) => ({ env, index }))
      .filter(({ env }) => isOut(env) && env.payload.type === 'user');
    promptOutIndex = userFrames[0]?.index ?? -1;
    steerOutIndex = userFrames[1]?.index ?? -1;
  } else if (engine === 'codex') {
    promptOutIndex = frames.findIndex((env) => isOut(env) && env.payload.method === 'turn/start');
    steerOutIndex = frames.findIndex((env) => isOut(env) && env.payload.method === 'turn/steer');
  } else if (engine === 'omp' || engine === 'pi') {
    promptOutIndex = frames.findIndex((env) => isOut(env) && env.payload.type === 'prompt');
    steerOutIndex = frames.findIndex((env) => isOut(env) && env.payload.type === 'steer');
  } else if (engine === 'opencode') {
    // 录制的 steer 请求 body 已被脱敏（delivery 值是占位串），只按「第二次 POST /prompt」定位。
    const promptPosts = frames
      .map((env, index) => ({ env, index }))
      .filter(({ env }) => httpPost(env) && String(env.payload.url ?? '').endsWith('/prompt'));
    promptOutIndex = promptPosts[0]?.index ?? -1;
    steerOutIndex = promptPosts[promptPosts.length - 1]?.index ?? -1;
  } else {
    // dsh 的录制 prompt 走 `commands/execute`（探针用斜杠命令发起）；steer 才是首个 session/prompt。
    promptOutIndex = frames.findIndex(
      (env) => httpPost(env) && asJsonObj(env.payload.body)?.method === 'commands/execute',
    );
    if (promptOutIndex < 0) {
      promptOutIndex = frames.findIndex(
        (env) => httpPost(env) && asJsonObj(env.payload.body)?.method === 'session/prompt',
      );
    }
    steerOutIndex = frames.findIndex(
      (env) => httpPost(env) && asJsonObj(env.payload.body)?.method === 'session/prompt',
    );
  }

  if (promptOutIndex < 0 || steerOutIndex <= promptOutIndex) {
    throw new Error(
      `${engine}/steer 录制缺少 prompt→steer 边界：prompt=${promptOutIndex} steer=${steerOutIndex}`,
    );
  }

  const plan: RecordedSteerPlan = {
    engine,
    frames,
    promptOutIndex,
    steerOutIndex,
    groupA: frames
      .slice(promptOutIndex + 1, steerOutIndex)
      .filter((env) => isRecordedSteerReplayable(engine, env)),
    groupB: frames
      .slice(steerOutIndex + 1)
      .filter((env) => isRecordedSteerReplayable(engine, env)),
  };

  if (engine === 'codex') {
    const threadStarted = frames.find(
      (env) => env.direction === 'in' && env.payload.method === 'thread/started',
    );
    const threadId = asJsonObj(asJsonObj(threadStarted?.payload.params)?.thread)?.id;
    if (typeof threadId === 'string') plan.threadId = threadId;
    const turnStarted = frames.find(
      (env) => env.direction === 'in' && env.payload.method === 'turn/started',
    );
    const turnId = asJsonObj(asJsonObj(turnStarted?.payload.params)?.turn)?.id;
    if (typeof turnId === 'string') plan.turnId = turnId;
    const anchor = asJsonObj(frames[steerOutIndex]!.payload.params)?.clientUserMessageId;
    if (typeof anchor === 'string' && anchor) plan.engineMessageAnchor = anchor;
  } else if (engine === 'claude') {
    // 确认锚点是 `command_lifecycle.command_uuid`（录制里成对的 uuid 字段已被独立脱敏，
    // 不能拿 user 帧的 uuid 当替身）；取 steer 之后第一条 started 的 command_uuid。
    const lifecycle = frames.find(
      (env, index) =>
        index > steerOutIndex &&
        env.direction === 'in' &&
        env.payload.type === 'command_lifecycle' &&
        env.payload.state === 'started' &&
        typeof env.payload.command_uuid === 'string',
    );
    const commandUuid = lifecycle?.payload.command_uuid;
    if (typeof commandUuid === 'string' && commandUuid) plan.commandUuid = commandUuid;
  } else if (engine === 'omp') {
    const promptId = frames[promptOutIndex]!.payload.id;
    if (typeof promptId === 'string') plan.recordedPromptId = promptId;
  } else if (engine === 'opencode') {
    const firstEvent = frames.find((env) => env.channel === 'ws' && env.direction === 'in');
    const sessionId = asJsonObj(firstEvent?.payload.data)?.sessionID;
    if (typeof sessionId === 'string') plan.sessionId = sessionId;
    const delivery = frames.find(
      (env, index) =>
        index > steerOutIndex &&
        env.channel === 'ws' &&
        env.direction === 'in' &&
        env.payload.type === 'session.inbox.delivered',
    );
    const inboxId = asJsonObj(delivery?.payload.data)?.inboxID;
    if (typeof inboxId === 'string' && inboxId) plan.engineMessageAnchor = inboxId;
  } else {
    const steerBody = asJsonObj(frames[steerOutIndex]!.payload.body);
    const steerRequest = asJsonObj(asJsonObj(asJsonObj(steerBody?.payload)?.args)?.request);
    const steerRpcId = steerRequest?.requestId;
    if (typeof steerRpcId === 'string') plan.steerRpcId = steerRpcId;
    plan.promptRpcId = firstUserRpcId(frames, promptOutIndex + 1);
    const createRequest = frames
      .filter((env) => env.channel === 'http' && env.direction === 'out')
      .map((env) => asJsonObj(asJsonObj(asJsonObj(env.payload.body)?.payload)?.args)?.request)
      .map((request) => asJsonObj(request)?.sessionId)
      .find((sessionId): sessionId is string => typeof sessionId === 'string' && sessionId.length > 0);
    if (createRequest) plan.sessionId = createRequest;
  }

  return plan;
}

/** 字符串级 id 重写：空 id 直接原样返回，避免 `split('')` 把整段正文拆碎。 */
function replaceStringId(value: unknown, before: string | undefined, after: string | undefined): unknown {
  if (!before || !after || before === after) return value;
  return replaceStringValue(value, before, after);
}

function armRecordedSteerGate(): void {
  harness.releaseSteer = undefined;
  harness.steerGate = new Promise<void>((resolve) => {
    harness.resolveSteerGate = resolve;
  });
}

/** 等适配器真正发出 steer 请求（fake 已握紧其后帧），再让用例放行。 */
async function waitForRecordedSteerBoundary(): Promise<void> {
  const gate = harness.steerGate;
  if (!gate) throw new Error('recorded steer gate 未初始化');
  await Promise.race([
    gate,
    new Promise<never>((_resolve, reject) => {
      setTimeout(
        () => reject(new Error('recorded steer 边界帧未到达（适配器没有发出 steer 请求）')),
        5_000,
      );
    }),
  ]);
}

function releaseRecordedSteerFrames(): void {
  const release = harness.releaseSteer;
  if (!release) throw new Error('recorded steer 后续帧尚未挂起');
  harness.releaseSteer = undefined;
  release();
}

function recordedHttpFrom(envelopes: readonly RecordedEnvelope[]): Array<{
  method: string;
  path: string;
  status: number;
  body: unknown;
}> {
  const pending = new Map<string, Array<{ method: string; url: string }>>();
  const out: Array<{ method: string; path: string; status: number; body: unknown }> = [];
  for (const envelope of envelopes) {
    if (envelope.channel !== 'http') continue;
    const url = typeof envelope.payload.url === 'string' ? envelope.payload.url : undefined;
    if (!url) continue;
    if (envelope.direction === 'out') {
      const list = pending.get(url) ?? [];
      list.push({ method: String(envelope.payload.method ?? 'GET'), url });
      pending.set(url, list);
      continue;
    }
    const request = pending.get(url)?.shift();
    if (!request) continue;
    out.push({
      method: request.method,
      path: new URL(url).pathname,
      status: Number(envelope.payload.status ?? 200),
      body: envelope.payload.body,
    });
  }
  return out;
}

function sanitizeKimiRecordedFrame(frame: Record<string, unknown>): Record<string, unknown> | undefined {
  return sanitizeRecordedKimiConvFrame(frame);
}

interface SpawnBehavior {
  mode: SmokeMode;
  cwd: string;
}

const harness = vi.hoisted(() => ({
  userDataDir: '',
  mode: 'basic' as SmokeMode,
  cwd: '',
  nextPid: 91000,
  children: [] as Array<{ cleanup: () => void }>,
  prevPiNode: undefined as string | undefined,
  kapServer: undefined as FakeKapServer | undefined,
  /** 录制 steer 回放：用例在 `sm.steer` 返回、边界已排队后才放行 steer 之后的帧。 */
  steerMessageId: '',
  steerGate: undefined as Promise<void> | undefined,
  resolveSteerGate: undefined as (() => void) | undefined,
  releaseSteer: undefined as (() => void) | undefined,
}));

vi.mock('electron', () => {
  class MockBrowserWindow {
    static getAllWindows(): MockBrowserWindow[] {
      return [];
    }
    static getFocusedWindow(): MockBrowserWindow {
      return new MockBrowserWindow();
    }
    webContents = {
      send: vi.fn(),
      once: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
    };
    isDestroyed(): boolean {
      return false;
    }
    isFocused(): boolean {
      return true;
    }
    isMinimized(): boolean {
      return false;
    }
    isVisible(): boolean {
      return true;
    }
    restore(): void {}
    show(): void {}
    focus(): void {}
    showInactive(): void {}
    setPosition(): void {}
    close(): void {}
    once(): void {}
    on(): void {}
    loadFile(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      getPath: () => harness.userDataDir,
      getName: () => 'CyberSlots',
      getVersion: () => '0.1.0',
    },
    BrowserWindow: MockBrowserWindow,
    ipcMain: { on: vi.fn(), off: vi.fn(), handle: vi.fn() },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
    },
    powerMonitor: { on: vi.fn(), off: vi.fn() },
    safeStorage: { isEncryptionAvailable: () => false },
  };
});

vi.mock('../../src/renderer/src/log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), flush: vi.fn() },
}));

function makeFakeChildProcess(engine: 'codex' | 'claude' | 'pi' | 'omp' | 'antigravity', cfg: SpawnBehavior) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const pid = ++harness.nextPid;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;
  let closed = false;

  const sendLine = (msg: unknown): void => {
    if (closed) return;
    queueMicrotask(() => {
      if (!closed) stdout.push(`${JSON.stringify(msg)}\n`);
    });
  };

  const finish = (code = 0, signal: NodeJS.Signals | null = null): void => {
    if (closed) return;
    closed = true;
    exitCode = code;
    signalCode = signal;
    queueMicrotask(() => {
      stdout.push(null);
      stderr.push(null);
      emitter.emit('exit', code, signal);
      emitter.emit('close', code, signal);
    });
  };

  // 按引擎分支的最小入站→出站协议脚本（真实传输流走 PassThrough stdout/stdin）。
  const fixtureEnvelopes =
    cfg.mode === 'fixture-basic-turn' ? loadBasicTurnEnvelopes(engine, cfg.cwd) : [];
  // 真实录制的 steer 场景：只重放「入站帧」，出站请求与传输层回执由 fake 按实际 id 重造。
  const steerPlan =
    cfg.mode === 'fixture-steer' && (engine === 'claude' || engine === 'codex' || engine === 'omp' || engine === 'pi')
      ? buildRecordedSteerPlan(engine, cfg.cwd)
      : undefined;
  let replayPromptId: string | undefined;
  let replaySteerUuid: string | undefined;
  let claudePromptReplayed = false;
  const replayFramePayload = (env: RecordedEnvelope): Record<string, unknown> => {
    let value: unknown = env.payload;
    if (engine === 'claude') {
      value = replaceStringId(value, steerPlan?.commandUuid, replaySteerUuid);
    } else if (engine === 'codex') {
      value = replaceStringId(value, steerPlan?.engineMessageAnchor, harness.steerMessageId);
    } else if (engine === 'omp') {
      value = replaceStringId(value, steerPlan?.recordedPromptId, replayPromptId);
    }
    return asJsonObj(value) ?? env.payload;
  };
  const replayFrames = (frames: readonly RecordedEnvelope[]): void => {
    for (const env of frames) sendLine(replayFramePayload(env));
  };
  const holdSteerFrames = (): void => {
    if (!steerPlan) return;
    harness.releaseSteer = () => replayFrames(steerPlan.groupB);
    harness.resolveSteerGate?.();
  };
  let acpPromptId: string | number | undefined;
  const recordedAcpSessionId = fixtureEnvelopes
    .filter((env) => env.direction === 'in')
    .map((env) => asJsonObj(env.payload.result)?.sessionId)
    .find((val): val is string => typeof val === 'string' && val.length > 0);
  const acpSessionId = recordedAcpSessionId ?? `${engine}-prod-session`;
  const recordedCodexThreadId =
    fixtureEnvelopes
      .filter((env) => env.direction === 'in')
      .map((env) => asJsonObj(asJsonObj(env.payload.result)?.thread)?.id)
      .find((val): val is string => typeof val === 'string' && val.length > 0) ?? steerPlan?.threadId;
  let codexPendingApprovalResolve: ((decision: string) => void) | undefined;
  let claudePendingApprovalResolve: (() => void) | undefined;
  let piPendingConfirmResolve: (() => void) | undefined;
  let ompPendingSelectResolve: (() => void) | undefined;

  const onLine = (raw: string): void => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (engine === 'antigravity') {
      const id = msg.id as string | number | undefined;
      const method = typeof msg.method === 'string' ? msg.method : '';
      // Client response to session/request_permission
      if (id !== undefined && !method && 'result' in msg) {
        if (acpPromptId !== undefined) {
          const promptId = acpPromptId;
          acpPromptId = undefined;
          sendLine({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: acpSessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: `${engine}-tc-1`,
                status: 'completed',
                rawOutput: 'ok',
              },
            },
          });
          sendLine({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: acpSessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `${engine} interactive ok` },
              },
            },
          });
          sendLine({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        }
        return;
      }
      if (id === undefined) return;
      if (method === 'initialize') {
        sendLine({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: {
              name: 'antigravity',
              version: '1.5.8',
            },
          },
        });
        return;
      }
      if (method === 'session/new') {
        const model = 'gemini-3.8-flash';
        sendLine({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: acpSessionId,
            models: {
              currentModelId: model,
              availableModels: [{ modelId: model, name: model }],
            },
            modes: {
              currentModeId: 'default',
              availableModes: [{ id: 'default', name: 'Default' }],
            },
          },
        });
        return;
      }
      if (method === 'session/prompt') {
        if (cfg.mode === 'fixture-basic-turn') {
          const promptOutIdx = fixtureEnvelopes.findIndex(
            (env) => env.direction === 'out' && env.payload.method === 'session/prompt',
          );
          let promptResult: Record<string, unknown> = { stopReason: 'end_turn' };
          for (const env of fixtureEnvelopes.slice(Math.max(0, promptOutIdx + 1))) {
            if (env.direction !== 'in') continue;
            if (env.payload.method === 'session/update') {
              sendLine({ jsonrpc: '2.0', ...env.payload });
            } else if ('result' in env.payload && asJsonObj(env.payload.result)) {
              promptResult = asJsonObj(env.payload.result)!;
            }
          }
          sendLine({ jsonrpc: '2.0', id, result: promptResult });
          return;
        }
        if (cfg.mode === 'basic') {
          sendLine({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: acpSessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `${engine} basic ok` },
              },
            },
          });
          sendLine({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        } else {
          acpPromptId = id;
          sendLine({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: acpSessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: `${engine}-tc-1`,
                title: 'Run echo',
                kind: 'execute',
                status: 'pending',
                rawInput: { command: 'echo ok' },
              },
            },
          });
          sendLine({
            jsonrpc: '2.0',
            id: 7001,
            method: 'session/request_permission',
            params: {
              sessionId: acpSessionId,
              toolCall: {
                toolCallId: `${engine}-tc-1`,
                title: 'Run echo',
                kind: 'execute',
                rawInput: { command: 'echo ok' },
              },
              options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
              ],
            },
          });
        }
        return;
      }
      sendLine({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (engine === 'claude') {
      if (msg.type === 'control_request') {
        const reqId = String(msg.request_id ?? '');
        const req = (msg.request ?? {}) as Record<string, unknown>;
        const subtype = typeof req.subtype === 'string' ? req.subtype : '';
        sendLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: reqId,
            response:
              subtype === 'initialize'
                ? {
                    commands: [],
                    models: [{ value: 'sonnet', displayName: 'Sonnet' }],
                    available_output_styles: [],
                  }
                : {},
          },
        });
        return;
      }
      if (msg.type === 'control_response') {
        claudePendingApprovalResolve?.();
        claudePendingApprovalResolve = undefined;
        return;
      }
      if (msg.type === 'user') {
        if (cfg.mode === 'fixture-basic-turn') {
          for (const env of fixtureEnvelopes) {
            if (env.direction === 'in') sendLine(env.payload);
          }
          return;
        }
        if (cfg.mode === 'fixture-steer' && steerPlan) {
          if (!claudePromptReplayed) {
            claudePromptReplayed = true;
            replayFrames(steerPlan.groupA);
          } else {
            replaySteerUuid = String(msg.uuid ?? '');
            holdSteerFrames();
          }
          return;
        }
        sendLine({
          type: 'system',
          subtype: 'init',
          session_id: 'claude-prod-session',
          model: 'sonnet',
          permissionMode: 'default',
          tools: ['Bash'],
        });
        if (cfg.mode === 'basic') {
          sendLine({
            type: 'assistant',
            session_id: 'claude-prod-session',
            message: {
              id: 'msg-claude-1',
              role: 'assistant',
              model: 'sonnet',
              content: [{ type: 'text', text: 'claude basic ok' }],
            },
          });
          sendLine({
            type: 'result',
            subtype: 'success',
            session_id: 'claude-prod-session',
            is_error: false,
            duration_ms: 5,
            num_turns: 1,
            total_cost_usd: 0.001,
            usage: { input_tokens: 5, output_tokens: 3 },
          });
        } else {
          sendLine({
            type: 'control_request',
            request_id: 'cr-claude-1',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Bash',
              input: { command: 'echo ok' },
              tool_use_id: 'tu-claude-1',
            },
          });
          claudePendingApprovalResolve = () => {
            sendLine({
              type: 'assistant',
              session_id: 'claude-prod-session',
              message: {
                id: 'msg-claude-2',
                role: 'assistant',
                model: 'sonnet',
                content: [{ type: 'text', text: 'claude interactive ok' }],
              },
            });
            sendLine({
              type: 'result',
              subtype: 'success',
              session_id: 'claude-prod-session',
              is_error: false,
              duration_ms: 5,
              num_turns: 1,
              total_cost_usd: 0.001,
              usage: { input_tokens: 6, output_tokens: 4 },
            });
          };
        }
      }
      return;
    }

    if (engine === 'codex') {
      const id = msg.id as string | number | undefined;
      const method = typeof msg.method === 'string' ? msg.method : '';
      if (id !== undefined && !method && 'result' in msg) {
        const resObj = msg.result as Record<string, unknown>;
        const decision = typeof resObj.decision === 'string' ? resObj.decision : 'accept';
        codexPendingApprovalResolve?.(decision);
        codexPendingApprovalResolve = undefined;
        return;
      }
      if (id === undefined) return;
      if (method === 'initialize') {
        sendLine({ jsonrpc: '2.0', id, result: { userAgent: 'codex-cli/0.145.0' } });
        return;
      }
      if (method === 'model/list') {
        sendLine({
          jsonrpc: '2.0',
          id,
          result: { data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] },
        });
        return;
      }
      if (method === 'thread/start') {
        sendLine({
          jsonrpc: '2.0',
          id,
          result: {
            thread: { id: recordedCodexThreadId ?? 'codex-thread-1' },
            model: 'gpt-5-codex',
            cwd: cfg.cwd,
          },
        });
        return;
      }
      if (method === 'turn/start') {
        if (cfg.mode === 'fixture-steer' && steerPlan) {
          sendLine({
            jsonrpc: '2.0',
            id,
            result: { turn: { id: steerPlan.turnId ?? 'codex-turn-1', status: 'inProgress', items: [] } },
          });
          replayFrames(steerPlan.groupA);
          return;
        }
        if (cfg.mode === 'fixture-basic-turn') {
          const turnOutIdx = fixtureEnvelopes.findIndex(
            (env) => env.direction === 'out' && env.payload.method === 'turn/start',
          );
          const afterTurnOut = fixtureEnvelopes.slice(Math.max(0, turnOutIdx + 1));
          const recordedTurnResp = afterTurnOut.find(
            (env) => env.direction === 'in' && 'result' in env.payload && !('method' in env.payload),
          );
          sendLine({
            jsonrpc: '2.0',
            id,
            result: recordedTurnResp?.payload.result ?? { turn: { id: 'codex-turn-1', status: 'inProgress', items: [] } },
          });
          for (const env of afterTurnOut) {
            if (env.direction === 'in' && typeof env.payload.method === 'string') {
              sendLine(env.payload);
            }
          }
          return;
        }
        const turnId = 'codex-turn-1';
        sendLine({
          jsonrpc: '2.0',
          id,
          result: { turn: { id: turnId, status: 'inProgress', items: [] } },
        });
        sendLine({
          method: 'turn/started',
          params: { threadId: 'codex-thread-1', turn: { id: turnId } },
        });
        if (cfg.mode === 'basic') {
          sendLine({
            method: 'item/started',
            params: {
              threadId: 'codex-thread-1',
              turnId,
              item: { type: 'agentMessage', id: 'am-codex-1', text: '' },
            },
          });
          sendLine({
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'codex-thread-1',
              turnId,
              itemId: 'am-codex-1',
              delta: 'codex basic ok',
            },
          });
          sendLine({
            method: 'item/completed',
            params: {
              threadId: 'codex-thread-1',
              turnId,
              item: { type: 'agentMessage', id: 'am-codex-1', text: 'codex basic ok' },
            },
          });
          sendLine({
            method: 'turn/completed',
            params: {
              threadId: 'codex-thread-1',
              turn: { id: turnId, status: 'completed', items: [] },
            },
          });
        } else {
          sendLine({
            method: 'item/started',
            params: {
              threadId: 'codex-thread-1',
              turnId,
              item: {
                type: 'commandExecution',
                id: 'ce-codex-1',
                command: 'echo ok',
                cwd: cfg.cwd,
                status: 'inProgress',
              },
            },
          });
          codexPendingApprovalResolve = () => {
            sendLine({
              method: 'item/completed',
              params: {
                threadId: 'codex-thread-1',
                turnId,
                item: {
                  type: 'commandExecution',
                  id: 'ce-codex-1',
                  command: 'echo ok',
                  cwd: cfg.cwd,
                  status: 'completed',
                  exitCode: 0,
                  aggregatedOutput: 'ok\n',
                },
              },
            });
            sendLine({
              method: 'item/started',
              params: {
                threadId: 'codex-thread-1',
                turnId,
                item: { type: 'agentMessage', id: 'am-codex-2', text: '' },
              },
            });
            sendLine({
              method: 'item/agentMessage/delta',
              params: {
                threadId: 'codex-thread-1',
                turnId,
                itemId: 'am-codex-2',
                delta: 'codex interactive ok',
              },
            });
            sendLine({
              method: 'item/completed',
              params: {
                threadId: 'codex-thread-1',
                turnId,
                item: { type: 'agentMessage', id: 'am-codex-2', text: 'codex interactive ok' },
              },
            });
            sendLine({
              method: 'turn/completed',
              params: {
                threadId: 'codex-thread-1',
                turn: { id: turnId, status: 'completed', items: [] },
              },
            });
          };
          sendLine({
            method: 'item/commandExecution/requestApproval',
            id: 8001,
            params: {
              kind: 'command',
              threadId: 'codex-thread-1',
              turnId,
              itemId: 'ce-codex-1',
              command: 'echo ok',
              cwd: cfg.cwd,
            },
          });
        }
        return;
      }
      if (method === 'turn/steer') {
        sendLine({ jsonrpc: '2.0', id, result: { turnId: steerPlan?.turnId ?? '' } });
        holdSteerFrames();
        return;
      }
      sendLine({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (engine === 'pi') {
      const cmdType = typeof msg.type === 'string' ? msg.type : '';
      const id = msg.id;
      if (cmdType === 'extension_ui_response') {
        piPendingConfirmResolve?.();
        piPendingConfirmResolve = undefined;
        return;
      }
      if (cmdType === 'get_state') {
        sendLine({
          type: 'response',
          id,
          command: 'get_state',
          success: true,
          data: {
            sessionFile: join(harness.userDataDir, `${PI_TEST_SESSION_ID}.jsonl`),
            sessionId: PI_TEST_SESSION_ID,
            model: { provider: 'anthropic', id: 'claude-sonnet-4' },
            thinkingLevel: 'medium',
          },
        });
        return;
      }
      if (cmdType === 'get_available_models') {
        sendLine({
          type: 'response',
          id,
          command: 'get_available_models',
          success: true,
          data: {
            models: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200_000 }],
          },
        });
        return;
      }
      if (cmdType === 'get_commands') {
        sendLine({
          type: 'response',
          id,
          command: 'get_commands',
          success: true,
          data: { commands: [] },
        });
        return;
      }
      if (cmdType === 'prompt') {
        sendLine({ type: 'response', id, command: 'prompt', success: true });
        if (cfg.mode === 'fixture-steer' && steerPlan) {
          replayPromptId = typeof id === 'string' ? id : undefined;
          replayFrames(steerPlan.groupA);
          return;
        }
        if (cfg.mode === 'fixture-basic-turn') {
          const promptOutIdx = fixtureEnvelopes.findIndex(
            (env) => env.direction === 'out' && env.payload.type === 'prompt',
          );
          for (const env of fixtureEnvelopes.slice(Math.max(0, promptOutIdx + 1))) {
            if (env.direction === 'in') sendLine(env.payload);
          }
          return;
        }
        sendLine({ type: 'agent_start' });
        const text = cfg.mode === 'basic' ? 'pi basic ok' : 'pi interactive ok';
        const messageObj = {
          role: 'assistant',
          content: [{ type: 'text', text }],
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          usage: {
            input: 8,
            output: 4,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          durationMs: 25,
        };
        sendLine({ type: 'message_start', message: messageObj });
        sendLine({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
        });
        sendLine({ type: 'message_end', message: messageObj });
        if (cfg.mode === 'basic') {
          sendLine({ type: 'agent_settled', aborted: false });
        } else {
          piPendingConfirmResolve = () => {
            sendLine({ type: 'agent_settled', aborted: false });
          };
          sendLine({
            type: 'extension_ui_request',
            id: 'pi-ui-1',
            method: 'confirm',
            title: 'Confirm step',
            message: 'Allow this operation?',
          });
        }
        return;
      }
      if (cmdType === 'steer') {
        sendLine({ type: 'response', id, command: 'steer', success: true });
        holdSteerFrames();
        return;
      }
      sendLine({ type: 'response', id, command: cmdType, success: true, data: {} });
      return;
    }

    if (engine === 'omp') {
      const cmdType = typeof msg.type === 'string' ? msg.type : '';
      const id = typeof msg.id === 'string' ? msg.id : '';
      if (cmdType === 'extension_ui_response') {
        ompPendingSelectResolve?.();
        ompPendingSelectResolve = undefined;
        return;
      }
      if (cmdType === 'negotiate_protocol') {
        sendLine({ type: 'response', id, command: 'negotiate_protocol', success: true, data: { protocolVersion: 2 } });
        return;
      }
      if (cmdType === 'set_event_filter') {
        sendLine({ type: 'response', id, command: 'set_event_filter', success: true });
        return;
      }
      if (cmdType === 'get_state') {
        sendLine({
          type: 'response',
          id,
          command: 'get_state',
          success: true,
          data: {
            sessionFile: join(harness.userDataDir, 'omp-prod-session.jsonl'),
            model: { provider: 'wb', id: 'deepseek-v4.1-flash', contextWindow: 200_000 },
            permissionMode: 'default',
          },
        });
        return;
      }
      if (cmdType === 'get_available_models') {
        sendLine({
          type: 'response',
          id,
          command: 'get_available_models',
          success: true,
          data: {
            models: [{ provider: 'wb', id: 'deepseek-v4.1-flash', name: 'DeepSeek', contextWindow: 200_000 }],
          },
        });
        return;
      }
      if (cmdType === 'prompt') {
        sendLine({ type: 'response', id, command: 'prompt', success: true, data: { accepted: true } });
        if (cfg.mode === 'fixture-steer' && steerPlan) {
          replayPromptId = id || undefined;
          replayFrames(steerPlan.groupA);
          return;
        }
        if (cfg.mode === 'fixture-basic-turn') {
          const promptOutIdx = fixtureEnvelopes.findIndex(
            (env) => env.direction === 'out' && env.payload.type === 'prompt',
          );
          for (const env of fixtureEnvelopes.slice(Math.max(0, promptOutIdx + 1))) {
            if (env.direction !== 'in') continue;
            const pType = env.payload.type;
            if (pType === 'ready' || pType === 'response') continue;
            sendLine(pType === 'prompt_result' ? { ...env.payload, id } : env.payload);
          }
          return;
        }
        const text = cfg.mode === 'basic' ? 'omp basic ok' : 'omp interactive ok';
        const message = {
          role: 'assistant',
          content: [{ type: 'text', text }],
          duration: 25,
          usage: { input: 6, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 9 },
        };
        sendLine({ type: 'message_start', message });
        sendLine({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
        });
        sendLine({ type: 'message_end', message });
        if (cfg.mode === 'basic') {
          sendLine({ type: 'prompt_result', id, status: 'ok', message });
        } else {
          ompPendingSelectResolve = () => {
            sendLine({ type: 'prompt_result', id, status: 'ok', message });
          };
          sendLine({
            type: 'extension_ui_request',
            id: 'omp-ui-1',
            method: 'select',
            title: 'Allow Bash command: echo ok?',
            options: ['Approve', 'Deny'],
          });
        }
        return;
      }
      if (cmdType === 'steer') {
        sendLine({ type: 'response', id, command: 'steer', success: true });
        holdSteerFrames();
        return;
      }
      sendLine({ type: 'response', id, command: cmdType, success: true, data: {} });
    }
  };

  let buf = '';
  stdin.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
      nl = buf.indexOf('\n');
    }
  });

  if (engine === 'omp') {
    sendLine({
      type: 'ready',
      supportedProtocolVersions: [1, 2],
      maxFrameBytes: 1024 * 1024,
    });
  }

  const setEncoding = (stream: PassThrough) => {
    const origSetEncoding = stream.setEncoding.bind(stream);
    stream.setEncoding = (enc: BufferEncoding) => {
      origSetEncoding(enc);
      return stream;
    };
  };
  setEncoding(stdout);
  setEncoding(stderr);

  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, null, null] as const,
    pid,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    spawnfile: engine,
    spawnargs: [engine],
    kill: (signal?: NodeJS.Signals | number) => {
      killed = true;
      finish(0, typeof signal === 'string' ? signal : 'SIGTERM');
      return true;
    },
    ref: () => proc,
    unref: () => proc,
    connected: false,
    disconnect: () => undefined,
    send: () => false,
    channel: undefined,
  });

  harness.children.push({ cleanup: () => finish(0, 'SIGTERM') });
  return proc;
}

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const detectSpawnEngine = (
    command: string,
    args: readonly string[] = [],
  ): 'codex' | 'claude' | 'pi' | 'omp' | 'antigravity' | undefined => {
    const joined = `${command} ${args.join(' ')}`;
    if (args.includes('app-server') || /(?:^|[\\/ ])codex(?:\.js|\.cmd|\.exe)?\b/.test(joined)) return 'codex';
    if (args.includes('stream-json') || /fake-claude\.js/.test(joined)) return 'claude';
    if (args.includes('rpc-ui') || /\bomp\b/.test(joined)) return 'omp';
    if (args.includes('acp') || /fake-agy\.js/.test(joined)) return 'antigravity';
    if ((args.includes('--mode') && args.includes('rpc')) || /fake-pi\.js/.test(joined)) return 'pi';
    return undefined;
  };
  return {
    ...actual,
    spawn: (command: string, args: readonly string[] = [], options?: unknown) => {
      const detected = detectSpawnEngine(command, args);
      if (!detected) return actual.spawn(command, args, options as Parameters<typeof actual.spawn>[2]);
      return makeFakeChildProcess(detected, { mode: harness.mode, cwd: harness.cwd });
    },
    spawnSync: (command: string, args: readonly string[] = [], options?: unknown) => {
      const joined = `${command} ${args.join(' ')}`;
      if (args.includes('--version')) {
        if (/fake-pi\.js/.test(joined)) return { status: 0, stdout: '1.6.0\n', stderr: '', pid: 1, output: [] };
        if (/fake-agy\.js/.test(joined)) return { status: 0, stdout: '1.5.8\n', stderr: '', pid: 1, output: [] };
        if (/fake-claude\.js/.test(joined)) return { status: 0, stdout: '2.1.100 (Claude Code)\n', stderr: '', pid: 1, output: [] };
        if (/codex/.test(joined)) return { status: 0, stdout: 'codex-cli 0.145.0\n', stderr: '', pid: 1, output: [] };
        if (/\bomp\b/.test(joined)) return { status: 0, stdout: '0.68.0\n', stderr: '', pid: 1, output: [] };
      }
      return actual.spawnSync(command, args, options as Parameters<typeof actual.spawnSync>[2]);
    },
  };
});

async function startLoopbackHttp(
  handler: (method: string, url: string, body: string, res: ServerResponse) => void,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const srv: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req.method ?? 'GET', req.url ?? '/', Buffer.concat(chunks).toString('utf8'), res);
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

function asEngineAdapterFacade(
  sm: SessionManager,
  sessionId: string,
  engine: EngineId,
): EngineAdapter {
  return {
    engine,
    start: async () => {
      await sm.warmUp(sessionId);
      const meta = sm.metaOf(sessionId);
      if (meta?.status === 'error') {
        throw new Error(meta.lastError ?? `${engine} warmUp failed`);
      }
      return { engineSessionId: meta?.engineSessionId ?? sessionId };
    },
    prompt: async (text: string, attachments?: string[], effort?: string) => {
      await sm.prompt(sessionId, text, attachments, effort);
    },
    steer: async (text: string, attachments?: string[], messageId?: string) =>
      sm.steer(sessionId, text, attachments, messageId),
    cancelSteer: async (messageId: string) => sm.cancelSteer(sessionId, messageId),
    answerPermission: (requestId: string, optionId?: string | string[], note?: string) => {
      // 与真实适配器同契约：SessionManager 的应答可能是 Promise（opencode 异步表单），
      // 原样交回给调用方，不在 facade 里丢弃。
      return sm.answerPermission(sessionId, requestId, optionId, note);
    },
    cancel: async () => {
      await sm.cancel(sessionId);
    },
    setModel: async (modelId: string) => {
      await sm.setModel(sessionId, modelId);
    },
    setMode: async (mode: PermissionMode) => {
      await sm.setMode(sessionId, mode);
    },
    setPlanMode: async (active: boolean) => {
      await sm.setPlanMode(sessionId, active);
    },
    dispose: async () => {
      await sm.close(sessionId);
    },
  };
}

const dirs: string[] = [];
const activeManagers: SessionManager[] = [];
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'cs-prod-comp-'));
  dirs.push(base);
  harness.prevPiNode = process.env.PI_NODE;
  process.env.PI_NODE = process.execPath;
  harness.userDataDir = join(base, 'userData');
  harness.cwd = join(base, 'workspace');
  mkdirSync(join(harness.userDataDir, 'logs'), { recursive: true });
  mkdirSync(harness.cwd, { recursive: true });
  for (const name of ['fake-claude.js', 'fake-pi.js', 'fake-agy.js']) {
    writeFileSync(join(base, name), '// fake cli\n', { mode: 0o755 });
  }
});

afterEach(async () => {
  if (harness.prevPiNode === undefined) delete process.env.PI_NODE;
  else process.env.PI_NODE = harness.prevPiNode;
  for (const ch of harness.children.splice(0)) ch.cleanup();
  for (const fn of cleanups.splice(0)) await fn().catch(() => undefined);
  for (const sm of activeManagers.splice(0)) await sm.disposeAll().catch(() => undefined);
  await disposeAntigravityAccountPool().catch(() => undefined);
  vi.restoreAllMocks();
});

afterAll(async () => {
  // 让 SessionManager 200ms 防抖 persistMetas 自然落地后统一清理临时目录。
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function createProductionHarness(mode: SmokeMode) {
  harness.mode = mode;
  if (mode === 'fixture-steer') armRecordedSteerGate();
  const base = join(harness.userDataDir, '..');
  const settings = new SettingsStore(harness.userDataDir);
  initNotificationCenter(settings);
  settings.set({
    workspaceAutoTrust: true,
    claudeCliPath: join(base, 'fake-claude.js'),
    piCliPath: join(base, 'fake-pi.js'),
    antigravityCliPath: join(base, 'fake-agy.js'),
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 1, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
  });
  const opencodeHost = new OpencodeServerHost();
  const opencodeHub = new OpencodeEventHub(opencodeHost);
  const kapHost = new KapServerHost({ adoptExternal: false });
  const dshHost = new DshServerHost({}, undefined);
  const dshCatalog = new DshCatalogService(dshHost);
  const directUsage = new DirectUsageRecorder(join(harness.userDataDir, 'usage-direct-ledger.json'));
  const sm = new SessionManager(
    settings,
    opencodeHost,
    opencodeHub,
    kapHost,
    dshHost,
    dshCatalog,
    directUsage,
  );
  activeManagers.push(sm);
  return { sm, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog };
}

async function sendKimiBackgroundQuestionFrames(
  kapServer: FakeKapServer,
  waitForAnswers: boolean,
): Promise<void> {
  const turnId = 't_qbg_prod';
  const startedAt = new Date().toISOString();
  const now = (): string => new Date().toISOString();
  const questions = (label: string): Record<string, unknown> => ({
    questions: [
      {
        id: 'q_0',
        question: label,
        options: [
          { id: 'opt_0_0', label: '继续', description: '继续执行' },
          { id: 'opt_0_1', label: '停止', description: '停止执行' },
        ],
        header: label,
        multi_select: false,
        allow_other: true,
      },
    ],
  });
  const interaction = (id: string, status: 'pending' | 'ended', label: string): Record<string, unknown> => ({
    type: 'interaction',
    interaction_id: id,
    status,
    tool_call_id: id === 'question_qbg_a' ? 'call_qbg_a' : 'call_qbg_b',
    kind: 'question',
    request: questions(label),
    ...(status === 'ended'
      ? { outcome: 'answered', ended_at: now(), response: { answers: { q_0: 'opt_0_0' } } }
      : {}),
  });
  const toolItem = (id: 'a' | 'b', ended: boolean): Record<string, unknown> => ({
    type: 'tool_call',
    item_id: `call_qbg_${id}`,
    status: ended ? 'ended' : 'running',
    outcome: ended ? 'completed' : undefined,
    created_at: startedAt,
    started_at: startedAt,
    ...(ended ? { ended_at: now() } : {}),
    name: 'AskUserQuestion',
    input: { background: true, ...questions(`后台提问 ${id.toUpperCase()}`) },
    ...(ended
      ? {
          interaction_id: `question_qbg_${id}`,
          task_id: `askuserquestion-qbg-${id}`,
          output: `task_id: askuserquestion-qbg-${id}\nstatus: running\nnext_step: Continue your work.`,
        }
      : {}),
  });

  kapServer.sendConvFrame({
    type: 'turn.started',
    turn: { turn_id: turnId, ordinal: 0, kind: 'agent', status: 'running', started_at: startedAt, steps: [] },
  });
  kapServer.sendConvFrame({
    type: 'item.started',
    turn_id: turnId,
    item: {
      type: 'user_message',
      item_id: 'u_qbg_prod',
      status: 'ended',
      outcome: 'completed',
      created_at: startedAt,
      prompt_ids: [kapServer.promptId],
      placement: 'opener',
      origin: { kind: 'user' },
      text: 'smoke prompt',
    },
  });
  // Order A：pending → tool ended → pending 重推；Order B：tool ended → pending → 重推。
  kapServer.sendConvFrame({ type: 'item.started', turn_id: turnId, item: toolItem('a', false) });
  kapServer.sendConvFrame(interaction('question_qbg_a', 'pending', '后台提问 A'));
  kapServer.sendConvFrame({ type: 'item.ended', turn_id: turnId, item: toolItem('a', true) });
  kapServer.sendConvFrame(interaction('question_qbg_a', 'pending', '后台提问 A'));
  kapServer.sendConvFrame({ type: 'item.started', turn_id: turnId, item: toolItem('b', false) });
  kapServer.sendConvFrame({ type: 'item.ended', turn_id: turnId, item: toolItem('b', true) });
  kapServer.sendConvFrame(interaction('question_qbg_b', 'pending', '后台提问 B'));
  kapServer.sendConvFrame(interaction('question_qbg_b', 'pending', '后台提问 B'));
  kapServer.sendConvFrame({
    type: 'turn.ended',
    turn: {
      turn_id: turnId,
      ordinal: 0,
      kind: 'agent',
      status: 'ended',
      outcome: 'completed',
      started_at: startedAt,
      ended_at: now(),
      steps: [],
    },
  });
  if (!waitForAnswers) return;
  await kapServer.waitForRequest(
    (r) => r.method === 'POST' && r.path.includes('/interactions/question_qbg_a'),
    'kimi answer A',
  );
  await kapServer.waitForRequest(
    (r) => r.method === 'POST' && r.path.includes('/interactions/question_qbg_b'),
    'kimi answer B',
  );
  kapServer.sendConvFrame(interaction('question_qbg_a', 'ended', '后台提问 A'));
  kapServer.sendConvFrame(interaction('question_qbg_b', 'ended', '后台提问 B'));
}

async function wireHttpEngineBoundary(
  engine: 'kimi' | 'opencode' | 'dsh',
  mode: SmokeMode,
  deps: ReturnType<typeof createProductionHarness>,
): Promise<void> {
  if (engine === 'kimi') {
    const fixtureEnvelopes =
      mode === 'fixture-basic-turn'
        ? loadBasicTurnEnvelopes('kimi', harness.cwd)
        : mode === 'steer-split'
          ? loadSteerEnvelopes(harness.cwd)
          : [];
    const recordedSub = fixtureEnvelopes.find(
      (env) =>
        env.channel === 'ws' &&
        (env.payload.type === 'subscribe' || env.payload.type === 'subscribe_v2'),
    );
    const recordedSessionId =
      recordedSub?.payload.session_id ?? asJsonObj(recordedSub?.payload.payload)?.session_id;
    let recordedPromptId: unknown;
    for (const env of fixtureEnvelopes) {
      if (env.channel !== 'ws' || env.direction !== 'in') continue;
      if (env.payload.type === 'transcript.reset') {
        const prompts = asJsonObj(asJsonObj(env.payload.payload)?.snapshot)?.prompts;
        if (Array.isArray(prompts) && asJsonObj(prompts[0])?.promptId) {
          recordedPromptId = asJsonObj(prompts[0])?.promptId;
          break;
        }
      }
      if (env.payload.type === 'item.started') {
        const item = asJsonObj(env.payload.item);
        const promptIds = item?.prompt_ids;
        if (item?.type === 'user_message' && Array.isArray(promptIds) && typeof promptIds[0] === 'string') {
          recordedPromptId = promptIds[0];
          break;
        }
      }
      if (env.payload.type === 'turns' && Array.isArray(env.payload.turns)) {
        for (const t of env.payload.turns) {
          const items = asJsonObj(t)?.items;
          if (!Array.isArray(items)) continue;
          for (const it of items) {
            const promptIds = asJsonObj(it)?.prompt_ids;
            if (asJsonObj(it)?.type === 'user_message' && Array.isArray(promptIds) && typeof promptIds[0] === 'string') {
              recordedPromptId = promptIds[0];
              break;
            }
          }
          if (recordedPromptId) break;
        }
        if (recordedPromptId) break;
      }
    }

    const kapServer = await FakeKapServer.start({
      ...(typeof recordedSessionId === 'string' && recordedSessionId ? { sessionId: recordedSessionId } : {}),
      ...(typeof recordedPromptId === 'string' && recordedPromptId ? { promptId: recordedPromptId } : {}),
      recordedHttp: [
        ...recordedHttpFrom(fixtureEnvelopes),
        ...(mode === 'steer-in-turn'
          ? [
              {
                method: 'POST',
                path: '/api/v1/sessions/fake-kap-session/prompts',
                status: 200,
                body: { code: 0, msg: 'ok', data: { prompt_id: 'fake-kap-prompt', status: 'running' } },
              },
              {
                method: 'POST',
                path: '/api/v1/sessions/fake-kap-session/prompts',
                status: 200,
                body: { code: 0, msg: 'ok', data: { prompt_id: 'fake-kap-prompt-2', status: 'queued' } },
              },
            ]
          : []),
        {
          method: 'GET',
          path: '/api/v1/workspaces',
          status: 200,
          body: { code: 0, data: { items: [{ id: 'ws-1', root: harness.cwd }] } },
        },
        {
          method: 'GET',
          path: '/api/v1/workspaces/ws-1/trust',
          status: 200,
          body: { code: 0, data: { trusted: true } },
        },
      ],
    });
    cleanups.push(() => kapServer.close());
    harness.kapServer = kapServer;
    vi.spyOn(deps.kapHost, 'ensure').mockResolvedValue(kapServer.info);
    vi.spyOn(deps.kapHost, 'fetchServerMeta').mockResolvedValue({
      serverVersion: '2.7.2',
      serverId: 'fake-kap-server',
      startedAt: '2026-01-01T00:00:00.000Z',
      capabilities: { websocket: true, file_upload: true, fs_query: true, mcp: true, tasks: true },
      fetchedAt: Date.now(),
    });
    vi.spyOn(deps.kapHost, 'fetchModelCatalog').mockResolvedValue(kapServer.catalog);
    vi.spyOn(deps.kapHost, 'stop').mockImplementation(() => undefined);

    // 监听 prompt 发出後推进真实 KAP WS Conversation v1 帧。
    const poll = setInterval(() => {
      const promptReq = kapServer.requests.find(
        (r) => r.method === 'POST' && r.path === `/api/v1/sessions/${kapServer.sessionId}/prompts`,
      );
      if (!promptReq) return;
      clearInterval(poll);
      void (async () => {
        await kapServer.waitForSubscription();
        if (mode === 'question-background' || mode === 'question-background-abandoned') {
          await sendKimiBackgroundQuestionFrames(kapServer, mode === 'question-background');
          return;
        }
        if (mode === 'fixture-basic-turn') {
          const promptOutIdx = fixtureEnvelopes.findIndex(
            (env) =>
              env.channel === 'http' &&
              env.direction === 'out' &&
              String(env.payload.url ?? '').endsWith('/prompts'),
          );
          for (const env of fixtureEnvelopes.slice(Math.max(0, promptOutIdx + 1))) {
            if (env.channel !== 'ws' || env.direction !== 'in') continue;
            const frameType = String(env.payload.type ?? '');
            if (frameType === 'server_hello' || frameType === 'ack' || frameType === 'response' || frameType === 'ping') continue;
            const sanitized = sanitizeKimiRecordedFrame(env.payload);
            if (sanitized) kapServer.sendRecordedFrame(sanitized);
          }
          return;
        }
        if (mode === 'steer-split') {
          const promptOutIdx = fixtureEnvelopes.findIndex(
            (env) =>
              env.channel === 'http' &&
              env.direction === 'out' &&
              String(env.payload.url ?? '').endsWith('/prompts'),
          );
          let cursor = Math.max(0, promptOutIdx + 1);
          const sendRecorded = (env: RecordedEnvelope | undefined): string => {
            if (!env || env.channel !== 'ws' || env.direction !== 'in') return '';
            const frameType = String(env.payload.type ?? '');
            if (frameType === 'server_hello' || frameType === 'ack' || frameType === 'response' || frameType === 'ping') return '';
            const sanitized = sanitizeKimiRecordedFrame(env.payload);
            if (sanitized) kapServer.sendRecordedFrame(sanitized);
            return frameType;
          };
          for (; cursor < fixtureEnvelopes.length; cursor += 1) {
            if (sendRecorded(fixtureEnvelopes[cursor]) === 'turn.started') {
              cursor += 1;
              break;
            }
          }
          await kapServer.waitForRequest(
            (request) => request.method === 'POST' && request.path.endsWith('/prompts:steer'),
            'kimi recorded production steer boundary',
          );
          for (; cursor < fixtureEnvelopes.length; cursor += 1) sendRecorded(fixtureEnvelopes[cursor]);
          return;
        }
        const promptId = kapServer.promptId;
        const turnId = 't0';
        const startedAt = new Date().toISOString();
        kapServer.sendTurnStarted({
          turn_id: turnId,
          ordinal: 0,
          kind: 'agent',
          status: 'running',
          started_at: startedAt,
          steps: [],
        });
        kapServer.sendItemStarted(turnId, {
          type: 'user_message',
          item_id: `${turnId}.um`,
          status: 'ended',
          created_at: startedAt,
          prompt_ids: [promptId],
          placement: 'opener',
          origin: { kind: 'user' },
          text: 'smoke prompt',
        });
        if (mode === 'steer-in-turn') {
            kapServer.sendItemStarted(turnId, {
              type: 'tool_call',
              item_id: 'call_steer_boundary',
              status: 'running',
              created_at: startedAt,
              name: 'Bash',
              input: { command: 'echo steer-boundary' },
            });
            kapServer.sendItemEnded(turnId, {
              type: 'tool_call',
              item_id: 'call_steer_boundary',
              status: 'ended',
              outcome: 'completed',
              created_at: startedAt,
              ended_at: new Date().toISOString(),
              name: 'Bash',
              input: { command: 'echo steer-boundary' },
              output: 'steer-boundary',
            });
          await kapServer.waitForRequest(
            (request) => request.method === 'POST' && request.path.endsWith('/prompts:steer'),
            'kimi production steer boundary',
          );
          const steerPromptId = 'fake-kap-prompt-2';
          const consumedTurnId = turnId;
          kapServer.sendItemEnded(consumedTurnId, {
            type: 'user_message',
            item_id: steerPromptId,
            status: 'ended',
            outcome: 'completed',
            created_at: new Date().toISOString(),
            prompt_ids: [steerPromptId],
            placement: 'steer',
            origin: { kind: 'user' },
            text: 'production steer',
          });
          kapServer.sendItemEnded(consumedTurnId, {
            type: 'assistant_message',
            item_id: `${consumedTurnId}.assistant`,
            status: 'ended',
            outcome: 'completed',
            created_at: startedAt,
            ended_at: new Date().toISOString(),
            text: `kimi ${mode} ok`,
          });
          kapServer.sendTurnUpdated(consumedTurnId, {
            step: {
              index: 1,
              outcome: 'completed',
              started_at: startedAt,
              ended_at: new Date().toISOString(),
              usage: { input_other: 10, output: 5, input_cache_read: 0, input_cache_creation: 0 },
            },
          });
          kapServer.sendTurnEnded({
            turn_id: consumedTurnId,
            ordinal: 0,
            kind: 'agent',
            status: 'ended',
            outcome: 'completed',
            started_at: startedAt,
            ended_at: new Date().toISOString(),
            duration_ms: 8,
            steps: [],
          });
          return;
        }
        if (mode === 'interactive') {
          kapServer.sendInteraction({
            interactionId: 'kimi-ap-1',
            kind: 'approval',
            status: 'pending',
            request: {
              tool_name: 'Bash',
              action: 'run command',
              tool_input_display: { kind: 'command', command: 'echo ok', cwd: harness.cwd },
            },
          });
          await kapServer.waitForRequest(
            (r) => r.method === 'POST' && r.path.includes('/interactions/kimi-ap-1'),
            'kimi interaction approval',
          );
          kapServer.sendInteraction({
            interactionId: 'kimi-ap-1',
            kind: 'approval',
            status: 'ended',
            outcome: 'approved',
            request: {
              tool_name: 'Bash',
              action: 'run command',
              tool_input_display: { kind: 'command', command: 'echo ok', cwd: harness.cwd },
            },
          });
        }
        kapServer.sendItemStarted(turnId, {
          type: 'assistant_message',
          item_id: `${turnId}.1.f1`,
          status: 'running',
          created_at: startedAt,
          text: `kimi ${mode} ok`,
        });
        const endedAt = new Date().toISOString();
        kapServer.sendTurnUpdated(turnId, {
          step: {
            index: 1,
            outcome: 'completed',
            started_at: startedAt,
            ended_at: endedAt,
            usage: { input_other: 10, output: 5, input_cache_read: 0, input_cache_creation: 0 },
          },
        });
        kapServer.sendTurnEnded({
          turn_id: turnId,
          ordinal: 0,
          kind: 'agent',
          status: 'ended',
          outcome: 'completed',
          started_at: startedAt,
          ended_at: endedAt,
          steps: [],
        });
      })();
    }, 10);
    cleanups.push(async () => clearInterval(poll));
    return;
  }

  if (engine === 'opencode') {
    const fixtureEnvelopes =
      mode === 'fixture-basic-turn' ? loadBasicTurnEnvelopes('opencode', harness.cwd) : [];
    const steerPlan = mode === 'fixture-steer' ? buildRecordedSteerPlan('opencode', harness.cwd) : undefined;
    const recordedOcSession = fixtureEnvelopes
      .filter((env) => env.channel === 'ws' && env.direction === 'in')
      .map((env) => asJsonObj(env.payload.data)?.sessionID)
      .find((val): val is string => typeof val === 'string' && val.length > 0);
    let ocListener: ((ev: OpencodeSseEvent) => void) | undefined;
    const ocSessionId = steerPlan?.sessionId ?? recordedOcSession ?? 'oc-prod-session';
    let replyCount = 0;
    let ocSeq = 0;
    const pushOcEvent = (type: string, data: Record<string, unknown> = {}): void => {
      ocSeq += 1;
      ocListener?.({
        id: `evt_oc_${ocSeq}`,
        created: Date.now(),
        type,
        data: { sessionID: ocSessionId, ...data },
      });
    };
    /** 回放录制 SSE 帧；只重写消费确认锚点（inboxID），不改事件语义。 */
    const pushRecordedOc = (frames: readonly RecordedEnvelope[]): void => {
      for (const env of frames) {
        if (env.channel !== 'ws' || env.direction !== 'in') continue;
        const type = typeof env.payload.type === 'string' ? env.payload.type : '';
        if (!type) continue;
        const data =
          asJsonObj(
            replaceStringId(env.payload.data ?? {}, steerPlan?.engineMessageAnchor, harness.steerMessageId),
          ) ?? {};
        pushOcEvent(type, data);
      }
    };
    /** 适配器可能晚于 prompt POST 才挂上 SSE 订阅：帧必须等订阅就绪再灌，不能静默丢。 */
    const pushRecordedOcWhenLive = (frames: readonly RecordedEnvelope[]): void => {
      const deadline = Date.now() + 5_000;
      const attempt = (): void => {
        if (ocListener) {
          pushRecordedOc(frames);
          return;
        }
        if (Date.now() > deadline) return;
        setTimeout(attempt, 5);
      };
      attempt();
    };
    const srv = await startLoopbackHttp((method, rawUrl, rawBody, res) => {
      const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
      res.setHeader('content-type', 'application/json');
      if (method === 'POST' && pathname === '/api/session') {
        res.end(JSON.stringify({ data: { id: ocSessionId, location: { directory: harness.cwd } } }));
        return;
      }
      if (method === 'GET' && pathname === `/api/session/${ocSessionId}`) {
        res.end(JSON.stringify({ data: { id: ocSessionId, location: { directory: harness.cwd } } }));
        return;
      }
      if (method === 'GET' && pathname.startsWith('/api/command')) {
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (method === 'POST' && pathname.includes('/permission/')) {
        replyCount += 1;
        res.end(JSON.stringify({ data: true }));
        queueMicrotask(() => {
          pushOcEvent('session.text.delta', {
            assistantMessageID: 'oc-msg-1',
            ordinal: 0,
            delta: `opencode ${mode} ok`,
          });
          pushOcEvent('session.step.ended', {
            tokens: { input: 5, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0,
          });
          pushOcEvent('session.execution.succeeded');
        });
        return;
      }
      if (
        method === 'POST' &&
        (pathname === `/api/session/${ocSessionId}/prompt` ||
          pathname.endsWith('/message') ||
          pathname.endsWith('/prompt_async') ||
          pathname.endsWith('/send'))
      ) {
        let echoedId = 'msg_fake_prompt';
        let posted: Record<string, unknown> = {};
        try {
          posted = asJsonObj(JSON.parse(rawBody)) ?? {};
          if (typeof posted.id === 'string' && posted.id.length > 0) echoedId = posted.id;
        } catch {
          // ignore non-json request body
        }
        if (mode === 'fixture-steer' && steerPlan) {
          const isSteer = posted.delivery === 'steer';
          res.end(
            JSON.stringify({
              data: isSteer
                ? { id: harness.steerMessageId, delivery: 'steer' }
                : { id: echoedId },
            }),
          );
          if (isSteer) {
            harness.releaseSteer = () => pushRecordedOcWhenLive(steerPlan.groupB);
            harness.resolveSteerGate?.();
          } else {
            queueMicrotask(() => pushRecordedOcWhenLive(steerPlan.groupA));
          }
          return;
        }
        res.end(JSON.stringify({ data: { id: echoedId } }));
        queueMicrotask(() => {
          if (mode === 'fixture-basic-turn') {
            const startIdx = fixtureEnvelopes.findIndex(
              (env) =>
                env.channel === 'ws' &&
                env.direction === 'in' &&
                env.payload.type === 'session.execution.started',
            );
            for (const env of fixtureEnvelopes.slice(Math.max(0, startIdx))) {
              if (env.channel !== 'ws' || env.direction !== 'in') continue;
              const evType = typeof env.payload.type === 'string' ? env.payload.type : '';
              const evData = asJsonObj(env.payload.data) ?? {};
              if (evType) pushOcEvent(evType, evData);
            }
            return;
          }
          if (mode === 'basic') {
            pushOcEvent('session.text.delta', {
              assistantMessageID: 'oc-msg-1',
              ordinal: 0,
              delta: `opencode ${mode} ok`,
            });
            pushOcEvent('session.step.ended', {
              tokens: { input: 5, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
              cost: 0,
            });
            pushOcEvent('session.execution.succeeded');
          } else {
            pushOcEvent('permission.asked', {
              id: 'oc-perm-1',
              action: 'bash',
              resources: ['echo ok'],
              save: [],
            });
          }
        });
        return;
      }
      res.end(JSON.stringify({ data: {} }));
    });
    cleanups.push(() => srv.close());
    vi.spyOn(deps.opencodeHost, 'ensure').mockResolvedValue(srv.origin);
    vi.spyOn(deps.opencodeHost, 'url', 'get').mockReturnValue(srv.origin);
    vi.spyOn(deps.opencodeHost, 'headers').mockImplementation((dir: string) => ({
      'x-opencode-directory': dir,
    }));
    vi.spyOn(deps.opencodeHost, 'getCatalog').mockResolvedValue({
      models: [
        {
          slug: 'opencode/grok-code',
          providerID: 'opencode',
          modelID: 'grok-code',
          name: 'Grok',
          costInput: 0,
        },
      ],
      defaults: {},
      settled: true,
    });
    vi.spyOn(deps.opencodeHost, 'stop').mockImplementation(() => undefined);
    vi.spyOn(deps.opencodeHub, 'subscribe').mockImplementation((_dir, _sid, cb) => {
      ocListener = cb;
      return () => {
        if (ocListener === cb) ocListener = undefined;
      };
    });
    void replyCount;
    return;
  }

  // dsh
  const fixtureEnvelopes =
    mode === 'fixture-basic-turn' ? loadBasicTurnEnvelopes('dsh', harness.cwd) : [];
  const steerPlan = mode === 'fixture-steer' ? buildRecordedSteerPlan('dsh', harness.cwd) : undefined;
  const recordedDshSession = fixtureEnvelopes
    .filter((env) => env.channel === 'http' && env.direction === 'out')
    .map((env) =>
      asJsonObj(asJsonObj(asJsonObj(env.payload.body)?.payload)?.args)?.request,
    )
    .map((req) => asJsonObj(req)?.sessionId)
    .find((val): val is string => typeof val === 'string' && val.length > 0);
  let dshListener: ((ev: DshNormalizedEvent) => void) | undefined;
  let dshSessionId = '';
  const pushDshFollow = (frame: unknown): void => {
    const evt = normalizeFollowItem(dshSessionId, frame);
    if (evt) dshListener?.(evt);
  };
  /** 回放录制 follow 帧；只重写 prompt / steer 的 rpcId，不改事件语义。 */
  const pushRecordedDsh = (
    frames: readonly RecordedEnvelope[],
    before: string | undefined,
    after: string | undefined,
  ): void => {
    for (const env of frames) {
      if (env.channel !== 'ws' || env.direction !== 'in' || env.payload.type !== 'item') continue;
      pushDshFollow(replaceStringId(env.payload.value, before, after));
    }
  };
  const catalog: DshCatalog = {
    models: [{ id: 'gpt-5', name: 'GPT-5', default: true }],
    presets: [],
    commands: [],
  };
  const srv = await startLoopbackHttp((_method, rawUrl, body, res) => {
    const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
    res.setHeader('content-type', 'application/json');
    let parsed: { rpcId?: string; method?: string; payload?: { args?: Record<string, unknown> } } = {};
    try {
      parsed = JSON.parse(body);
    } catch {
      /* ignore */
    }
    const rpcId = parsed.rpcId ?? 'rpc-1';
    const endpoint = parsed.method ?? pathname.replace(/^\/api\//, '');
    if (endpoint === 'session/create') {
      dshSessionId =
        steerPlan?.sessionId ?? recordedDshSession ?? String(parsed.payload?.args?.sessionId ?? 'dsh-prod-session');
      res.end(JSON.stringify({
        type: 'server-response',
        rpcId,
        result: { ok: true, value: { sessionId: dshSessionId, modelId: 'gpt-5', modeId: 'default' } },
      }));
      return;
    }
    if (endpoint === 'session/prompt') {
      res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: {} } }));
      if (mode === 'fixture-steer' && steerPlan) {
        const request = asJsonObj(asJsonObj(parsed.payload?.args)?.request) ?? {};
        const requestId = typeof request.requestId === 'string' ? request.requestId : undefined;
        if (request.mode === 'steer') {
          harness.releaseSteer = () =>
            pushRecordedDsh(steerPlan.groupB, steerPlan.steerRpcId, requestId);
          harness.resolveSteerGate?.();
        } else {
          queueMicrotask(() =>
            pushRecordedDsh(steerPlan.groupA, steerPlan.promptRpcId, requestId),
          );
        }
        return;
      }
      queueMicrotask(() => {
        if (mode === 'fixture-basic-turn') {
          const followPrefix = `follow:${dshSessionId}`;
          for (const env of fixtureEnvelopes) {
            if (env.channel !== 'ws' || env.direction !== 'in') continue;
            if (env.payload.type !== 'item' || env.payload.streamId !== followPrefix) continue;
            pushDshFollow(env.payload.value);
          }
          return;
        }
        pushDshFollow({
          type: 'event',
          event: { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
        });
        if (mode === 'basic') {
          pushDshFollow({
            type: 'assistant-stream',
            frame: {
              type: 'chunk',
              attemptId: 'att-1',
              chunk: { type: 'text-delta', text: 'dsh basic ok' },
            },
          });
          pushDshFollow({
            type: 'event',
            event: { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
          });
        } else {
          dshListener?.({
            kind: 'approvalRequested',
            sessionId: dshSessionId,
            eventId: 'dsh-ev-1',
            toolName: 'bash',
            reason: 'echo ok',
          });
        }
      });
      return;
    }
    res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: {} } }));
  });
  cleanups.push(() => srv.close());
  const conn: DshConnection = { origin: srv.origin, token: 'dsh-test-token' };
  vi.spyOn(deps.dshHost, 'ensure').mockResolvedValue();
  vi.spyOn(deps.dshHost, 'conn').mockReturnValue(conn);
  vi.spyOn(deps.dshHost, 'stop').mockImplementation(() => undefined);
  vi.spyOn(deps.dshHost, 'subscribeSession').mockImplementation((_sid, cb) => {
    dshListener = cb;
    return () => {
      if (dshListener === cb) dshListener = undefined;
    };
  });
  vi.spyOn(deps.dshHost, 'respondEvent').mockImplementation(async () => {
    queueMicrotask(() => {
      pushDshFollow({
        type: 'assistant-stream',
        frame: {
          type: 'chunk',
          attemptId: 'att-2',
          chunk: { type: 'text-delta', text: 'dsh interactive ok' },
        },
      });
      pushDshFollow({
        type: 'event',
        event: { type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
      });
    });
    return { ok: true };
  });
  vi.spyOn(deps.dshCatalog, 'get').mockResolvedValue(catalog);
}

async function pollUntil(
  predicate: () => boolean,
  timeoutMs: number,
  onTimeout: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(onTimeout());
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
}

async function runProductionCompositionSmoke(engine: EngineId, mode: SmokeMode): Promise<void> {
  const deps = createProductionHarness(mode);
  if (engine === 'kimi' || engine === 'opencode' || engine === 'dsh') {
    await wireHttpEngineBoundary(engine, mode, deps);
  }

  const meta: SessionMeta = await deps.sm.create({
    engine,
    cwd: harness.cwd,
    title: `prod-comp-${engine}-${mode}`,
    permissionMode: 'default',
  });

  const eventSource = createEngineEventSource();
  const unsub = deps.sm.subscribe(meta.id, (ev: EngineEvent) => eventSource.emit(ev));

  let answered = false;
  const driver = new EngineTestDriver({
    adapter: asEngineAdapterFacade(deps.sm, meta.id, engine),
    engine,
    sessionId: meta.id,
    cwd: harness.cwd,
    eventSource,
    modelId: meta.modelId,
    skipTimingConservation: mode.startsWith('fixture-'),
  });

  const autoAnswerUnsub = eventSource.subscribe((ev) => {
    if (mode !== 'interactive' || answered) return;
    if (ev.type === 'permission.request') {
      answered = true;
      const allow =
        ev.options?.find((o) => o.kind === 'allow_once' || /allow|approve|confirm|yes/i.test(o.optionId)) ??
        ev.options?.[0];
      const pick = allow?.optionId ?? (engine === 'pi' ? 'confirm' : 'allow');
      queueMicrotask(() => driver.answerPermission(ev.requestId, pick));
    }
  });

  try {
    await driver.start();
    // 确认 SessionManager 确实在热启动中通过真实 buildAdapter 装配了真实适配器，而非空壳。
    expect(deps.sm.metaOf(meta.id)?.status).toBe('idle');

    await Promise.race([
      driver.prompt(`smoke test ${engine} ${mode}`),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => {
          reject(
            new Error(
              `${engine} (${mode}) prompt() hung >5000ms; events=${driver.events.map((e) => e.type).join(',')}`,
            ),
          );
        }, 5_000);
      }),
    ]);

    // 等待回合落出 turn.ended（含异步 WS / SSE 推送）。
    await pollUntil(
      () => driver.events.some((ev) => ev.type === 'turn.ended'),
      5_000,
      () => `${engine} (${mode}) timed out waiting for turn.ended; events=${driver.events.map((e) => e.type).join(',')}`,
    );

    if (mode === 'interactive') {
      expect(answered).toBe(true);
      expect(driver.events.some((ev) => ev.type === 'permission.resolved')).toBe(true);
    }

    // G4：dispose() 之前确认宿主 SessionManager 状态真实落回 idle（防 dispose 掩盖）。
    await pollUntil(
      () => deps.sm.metaOf(meta.id)?.status === 'idle',
      2_000,
      () =>
        `${engine} (${mode}) status stayed ${String(deps.sm.metaOf(meta.id)?.status)} after turn.ended (expected idle); events=${driver.events.map((e) => e.type).join(',')}`,
    );
    expect(deps.sm.metaOf(meta.id)?.status).toBe('idle');

    await driver.dispose({ waitForSettle: true });
    await driver.settleChanges();

    const report = driver.finalize();
    expect(report.violations).toEqual([]);
    expect(driver.errors).toEqual([]);
    expect(driver.messages.length).toBeGreaterThan(0);
  } finally {
    autoAnswerUnsub();
    unsub();
  }
}

async function runKimiSteerComposition(mode: 'steer-split' | 'steer-in-turn'): Promise<void> {
  const deps = createProductionHarness(mode);
  await wireHttpEngineBoundary('kimi', mode, deps);
  const meta = await deps.sm.create({
    engine: 'kimi',
    cwd: harness.cwd,
    title: `prod-comp-kimi-${mode}`,
    permissionMode: 'default',
  });
  const eventSource = createEngineEventSource();
  const unsub = deps.sm.subscribe(meta.id, (event: EngineEvent) => eventSource.emit(event));
  const driver = new EngineTestDriver({
    adapter: asEngineAdapterFacade(deps.sm, meta.id, 'kimi'),
    engine: 'kimi',
    sessionId: meta.id,
    cwd: harness.cwd,
    eventSource,
    modelId: meta.modelId,
  });
  const capture = attachEnvelopeCapture(deps.sm, meta.id);
  const messageId = `steer-${mode}`;
  const expectedTurnId = mode === 'steer-split' ? 2 : 1;
  let disposed = false;
  try {
    await driver.start();
    const promptPromise = driver.prompt('kimi production steer prompt');
    const startDeadline = Date.now() + 5_000;
    while (!driver.events.some((event) => event.type === 'turn.started')) {
      if (Date.now() > startDeadline) throw new Error(`${mode}: timed out waiting for turn.started`);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    await expect(driver.steer('production steer', undefined, messageId)).resolves.toBe(true);
    await Promise.race([
      promptPromise,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error(`${mode}: prompt did not settle`)), 5_000);
      }),
    ]);
    const expectedEndCount = mode === 'steer-split' ? 2 : 1;
    const endDeadline = Date.now() + 5_000;
    while (driver.events.filter((event) => event.type === 'turn.ended').length < expectedEndCount) {
      if (Date.now() > endDeadline) throw new Error(`${mode}: missing expected turn.ended events`);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    await driver.settleChanges();

    const ends = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
    );
    expect(
      ends.map((event) => ({ turnId: event.turnId, stopReason: event.stopReason })),
      'main turn completion must be monotonic and the steer continuation must remain user-driven',
    ).toEqual(
      mode === 'steer-split'
        ? [
            { turnId: 1, stopReason: 'end_turn' },
            { turnId: 2, stopReason: 'end_turn' },
          ]
        : [{ turnId: 1, stopReason: 'end_turn' }],
    );
    const messages = deps.sm.getMessages(meta.id);
    expect(messages.filter((message) => message.kind === 'user' && message.id === messageId)).toHaveLength(1);
    assertUserEchoPlacement(messages, mode === 'steer-split' ? 'split' : 'in-turn', expectedTurnId, messageId);
    assertNoOrphanEcho(messages);
    assertTurnStatsOwnership(messages);
    expect(buildRenderItems(messages).length).toBeGreaterThan(0);
    expect(driver.errors).toEqual([]);
    await capture.settled(`kimi/${mode}`);
    await expectSteerProductionParity(capture, {
      engine: 'kimi',
      scenario: `${mode}-production`,
      messageId,
      acceptedTurnId: 1,
      steerText: 'production steer',
    });
    await driver.dispose({ waitForSettle: true });
    disposed = true;
  } finally {
    unsub();
    if (!disposed) await driver.dispose({ waitForSettle: true }).catch(() => undefined);
  }
}

interface RecordedSteerExpectation {
  /** 引擎真实消费该 steer 的回合号（回显必须挂在这里，不能停在 turnId 0）。 */
  turnId: number;
  starts: number;
  ends: number;
  /** 边界模拟型（omp/pi）：无 steer.confirmed，回显由 TurnOrdering 在干净边界兑现。 */
  boundary: boolean;
}

const RECORDED_STEER_EXPECTATIONS: Record<RecordedSteerEngine, RecordedSteerExpectation> = {
  // claude 的注入消息在首个 result 之后才被消费 → 引擎另起回合 2；回显必须跟上该回合。
  claude: { turnId: 2, starts: 2, ends: 2, boundary: false },
  codex: { turnId: 1, starts: 1, ends: 1, boundary: false },
  opencode: { turnId: 1, starts: 1, ends: 1, boundary: false },
  dsh: { turnId: 1, starts: 1, ends: 1, boundary: false },
  omp: { turnId: 1, starts: 1, ends: 1, boundary: true },
  pi: { turnId: 1, starts: 1, ends: 1, boundary: true },
};

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface EnvelopeCapture {
  readonly events: EngineEvent[];
  /** 等 SessionManager 的 16ms 合批窗口把最后一批 envelope 冲刷到 RenderTarget。 */
  settled: (label: string) => Promise<void>;
}

function isEngineEventEnvelope(value: unknown): value is EngineEventEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const event = (value as { event?: unknown }).event;
  return (
    typeof event === 'object' &&
    event !== null &&
    typeof (event as { type?: unknown }).type === 'string'
  );
}

/**
 * 接上真实 `SessionManager.attach(RenderTarget)`：收集主进程真正广播给渲染端的
 * `EngineEventEnvelope`（含宿主合成的 `user.echo` / `steer.cancelled`），而不是只用
 * 适配器原始 `driver.events`。
 */
function attachEnvelopeCapture(sm: SessionManager, sessionId: string): EnvelopeCapture {
  const events: EngineEvent[] = [];
  const target = {
    isDestroyed: () => false,
    send: (channel: string, ...args: unknown[]) => {
      if (channel !== IPC.engineEvent) return;
      // 生产两条出口形态：批处理 flushBatch 发数组，emitExternalEnvelope 发单条。
      const payload = args[0];
      const batch = Array.isArray(payload) ? payload : [payload];
      for (const item of batch) {
        if (!isEngineEventEnvelope(item) || item.sessionId !== sessionId) continue;
        events.push(item.event);
      }
    },
  };
  // RenderTarget 的结构契约（`isDestroyed` / `send`）与 WebContents 兼容；`attach` 的形参
  // 是 Electron 完整类型，故用 Reflect.apply 传结构替身，不把测试替身伪装成 WebContents。
  Reflect.apply(sm.attach, sm, [target]);
  const settled = async (label: string): Promise<void> => {
    let observed = -1;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await sleep(16);
      if (events.length > 0 && events.length === observed) return;
      observed = events.length;
    }
    throw new Error(`${label}: EngineEventEnvelope 未在合批窗口后稳定（count=${events.length}）`);
  };
  return { events, settled };
}

/**
 * `projectionParity` 会装配真实渲染层 store（chatStore / desktopEventProjector）——这些模块
 * 在导入期就会读 `localStorage`。本文件默认跑 node 环境（`vi.mock('node:child_process')`
 * 依赖 node 环境才能拦到适配器 spawn），故只补最小浏览器存储垫片，不切 jsdom。
 */
function installParityDomShim(): void {
  const g = globalThis as typeof globalThis & {
    window?: Record<string, unknown>;
    localStorage?: Storage;
    sessionStorage?: Storage;
  };
  const makeStorage = (): Storage => {
    const map = new Map<string, string>();
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(String(key), String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => map.clear(),
      key: (index) => [...map.keys()][index] ?? null,
      get length() {
        return map.size;
      },
    };
  };
  if (!g.localStorage) g.localStorage = makeStorage();
  if (!g.sessionStorage) g.sessionStorage = makeStorage();
  g.window ??= {
    location: { protocol: 'file:' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    cyberslots: {
      sessionMarkRead: async () => undefined,
      worktreePendingSummary: async () => [],
      sessionMessagesGet: async () => [],
    },
  };
}

async function loadSteerParity(): Promise<typeof import('./projectionParity')> {
  installParityDomShim();
  return import('./projectionParity');
}

/**
 * 把真实主进程 envelope 流接入共享 steer parity：消息 / 渲染项 / 在途位 / 形态 /
 * outbox / digest / 因果在「主 ≡ 桌面 ≡ 移动 ≡ 重启重水合」四方逐项一致。
 */
async function expectSteerProductionParity(
  capture: EnvelopeCapture,
  input: {
    engine: EngineId;
    scenario: string;
    messageId: string;
    acceptedTurnId: number;
    steerText: string;
  },
): Promise<void> {
  const { assertSteerProjectionParity } = await loadSteerParity();
  const { engine, scenario, messageId, acceptedTurnId } = input;
  const echoed = capture.events.filter(
    (event): event is Extract<EngineEvent, { type: 'user.echo' }> =>
      event.type === 'user.echo' && event.messageId === messageId,
  );
  expect(echoed, `${engine}/${scenario}: 宿主必须合成 steer user.echo（不能只靠适配器事件）`).toHaveLength(1);
  expect(echoed[0]!.text, `${engine}/${scenario}: 宿主回显正文`).toBe(input.steerText);
  expect(
    capture.events.some((event) => event.type === 'steer.cancelled' && event.messageId === messageId),
    `${engine}/${scenario}: 成功 steer 不得落 steer.cancelled`,
  ).toBe(false);

  const parity = assertSteerProjectionParity({
    engine,
    scenario,
    events: capture.events,
    messageId,
    acceptedTurnId,
  });
  expect(parity.messagesEqual, `${engine}/${scenario}: 主≡桌面≡移动≡重启消息不一致`).toBe(true);
  expect(parity.renderItemsEqual, `${engine}/${scenario}: buildRenderItems 不一致`).toBe(true);
  expect(parity.hasInFlightTurn, `${engine}/${scenario}: 回合并未在四方同等收口`).toEqual({
    main: false,
    desktop: false,
    mobile: false,
    restarted: false,
  });
  expect(parity.morphology, `${engine}/${scenario}: steer 形态异常`).toEqual({
    main: [],
    desktop: [],
    mobile: [],
    restarted: [],
  });
  expect(parity.outbox.expected, `${engine}/${scenario}: outbox 期望口径`).toEqual({
    kept: false,
    steering: false,
  });
  expect(parity.outbox.equal, `${engine}/${scenario}: outbox 主/重启/桌面不一致`).toBe(true);
  expect(parity.digestEqual, `${engine}/${scenario}: digest 不一致`).toBe(true);
  expect(parity.causality.equal, `${engine}/${scenario}: 因果可观测状态重放不一致`).toBe(true);
  expect(parity.status.main).toBe(parity.status.desktop);
  expect(parity.status.main).toBe(parity.status.mobile);
}


async function waitForRecordedSteerEnds(
  driver: EngineTestDriver,
  count: number,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (driver.events.filter((event) => event.type === 'turn.ended').length < count) {
    if (Date.now() > deadline) {
      throw new Error(
        `${label} timed out waiting for ${count} turn.ended; events=${driver.events.map((event) => event.type).join(',')}`,
      );
    }
    await sleep(10);
  }
}

/**
 * 六引擎 steer 生产组合：真实 `<engine>/steer` 录制 wire 回放 → 真实 `SessionManager`
 * → `TurnOrdering` → `foldMessages` → `buildRenderItems`。
 *
 * 传输层只做「入站帧喂入 + 出站请求的实际 id 对齐」；SessionManager / 消息折叠 /
 * 渲染项构建全部真实。steer 之后的帧在 `sm.steer` 返回后才放行（边界排队不与回放抢跑）。
 */
async function runRecordedSteerComposition(engine: RecordedSteerEngine): Promise<void> {
  const expected = RECORDED_STEER_EXPECTATIONS[engine];
  const deps = createProductionHarness('fixture-steer');
  if (engine === 'opencode' || engine === 'dsh') {
    await wireHttpEngineBoundary(engine, 'fixture-steer', deps);
  }
  const meta: SessionMeta = await deps.sm.create({
    engine,
    cwd: harness.cwd,
    title: `prod-comp-${engine}-steer-recorded`,
    permissionMode: 'default',
  });
  const messageId = `steer-${engine}-recorded`;
  harness.steerMessageId = messageId;
  const steerText = `recorded production steer ${engine}`;
  const eventSource = createEngineEventSource();
  const unsub = deps.sm.subscribe(meta.id, (event: EngineEvent) => eventSource.emit(event));
  const driver = new EngineTestDriver({
    adapter: asEngineAdapterFacade(deps.sm, meta.id, engine),
    engine,
    sessionId: meta.id,
    cwd: harness.cwd,
    eventSource,
    modelId: meta.modelId,
    skipTimingConservation: true,
  });
  const capture = attachEnvelopeCapture(deps.sm, meta.id);
  let disposed = false;
  try {
    await driver.start();
    // warmUp 返回与 status→idle 的落地存在一个微任务窗口；立刻 prompt 会被当成
    // 「启动中再启动」而触发一次多余的重启。等会话真正 idle 再发，才是用户可复现的起点。
    const readyDeadline = Date.now() + 5_000;
    while (deps.sm.metaOf(meta.id)?.status !== 'idle') {
      const status = deps.sm.metaOf(meta.id)?.status;
      if (status === 'error') throw new Error(`${engine}/steer: session failed to warm up`);
      if (Date.now() > readyDeadline) {
        throw new Error(`${engine}/steer: session stuck in status=${String(status)}`);
      }
      await sleep(10);
    }
    // prompt 的拒绝必须被观察：否则真正的失败会被后面的未处理拒绝掩盖。
    const promptOutcome = driver.prompt(`recorded production prompt ${engine}`).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let promptSettled: { ok: true } | { ok: false; error: unknown } | undefined;
    void promptOutcome.then((outcome) => {
      promptSettled = outcome;
    });
    const startDeadline = Date.now() + 5_000;
    while (!driver.events.some((event) => event.type === 'turn.started')) {
      if (promptSettled && !promptSettled.ok) throw promptSettled.error;
      if (Date.now() > startDeadline) {
        throw new Error(
          `${engine}/steer turn.started timed out; prompt=${promptSettled ? (promptSettled.ok ? 'settled' : 'rejected') : 'pending'}`,
        );
      }
      await sleep(10);
    }
    await expect(driver.steer(steerText, undefined, messageId)).resolves.toBe(true);
    await waitForRecordedSteerBoundary();
    releaseRecordedSteerFrames();
    const settled = await Promise.race([
      promptOutcome,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error(`${engine}/steer prompt did not settle`)), 10_000);
      }),
    ]);
    if (!settled.ok) throw settled.error;
    await waitForRecordedSteerEnds(driver, expected.ends, `${engine}/steer`);
    await driver.settleChanges();

    // 无二次 prompt：回合启动次数必须与录制一致（claude 的 steer 另起回合 2）。
    expect(
      driver.events.filter((event) => event.type === 'turn.started'),
      `${engine}: steer 不得触发第二次 prompt`,
    ).toHaveLength(expected.starts);
    const ends = driver.events.filter(
      (event): event is Extract<EngineEvent, { type: 'turn.ended' }> => event.type === 'turn.ended',
    );
    expect(ends.map((event) => event.turnId)).toEqual(
      Array.from({ length: expected.ends }, (_unused, index) => index + 1),
    );

    // `steer.confirmed` 在 SessionManager 里是内部控制事件（stop:true，只触发回显，
    // 不进 local listener/UI）；`user.echo` 也由 forward 直发 fold。故回显以消息库为权威：
    // 精确一次、turnId 与引擎真实消费回合一致、正文不串行。
    const messages = deps.sm.getMessages(meta.id);
    const echoes = messages.filter(
      (message): message is Extract<UnifiedMessage, { kind: 'user' }> =>
        message.kind === 'user' && message.id === messageId,
    );
    expect(echoes, `${engine}: 消息库必须只有一条 steer 气泡`).toHaveLength(1);
    expect(echoes[0]!.turnId, `${engine}: 不得残留 turnId 0 的 steer 气泡`).toBe(expected.turnId);
    expect(echoes[0]!.text).toBe(steerText);
    expect(
      messages.filter((message) => message.kind === 'user' && message.text === steerText),
      `${engine}: 不得重复 echo`,
    ).toHaveLength(1);
    expect(
      messages.filter((message) => message.kind === 'user' && message.turnId === 0),
      `${engine}: 不得有任何 turnId 0 的滞留用户气泡`,
    ).toEqual([]);

    const isOutput = (message: UnifiedMessage): boolean =>
      message.kind === 'text' || message.kind === 'thinking' || message.kind === 'tool_call';
    const echoIndex = messages.findIndex((message) => message.kind === 'user' && message.id === messageId);
    expect(echoIndex, `${engine}: 消息库缺少 steer 气泡`).toBeGreaterThanOrEqual(0);
    if (expected.boundary) {
      const priorOutput = messages.findLastIndex(
        (message, index) => index < echoIndex && message.turnId === expected.turnId && isOutput(message),
      );
      expect(
        priorOutput,
        `${engine}: 边界回显必须排在既有输出终态之后（不得悬在回合开头）`,
      ).toBeGreaterThanOrEqual(0);
    }
    const nextOutput = messages.findIndex(
      (message, index) => index > echoIndex && message.turnId === expected.turnId && isOutput(message),
    );
    expect(nextOutput, `${engine}: 边界回显必须排在后续引擎输出之前`).toBeGreaterThan(echoIndex);
    const turnEndIndex = messages.findIndex(
      (message) => message.kind === 'turn_end' && message.turnId === expected.turnId,
    );
    expect(turnEndIndex, `${engine}: 消费回合必须有 turn_end`).toBeGreaterThan(echoIndex);

    assertNoOrphanEcho(messages);
    assertTurnStatsOwnership(messages);
    expect(buildRenderItems(messages).length, `${engine}: buildRenderItems 必须可消费`).toBeGreaterThan(0);
    expect(driver.errors).toEqual([]);
    expect(deps.sm.metaOf(meta.id)?.status).not.toBe('error');

    await capture.settled(`${engine}/steer`);
    await expectSteerProductionParity(capture, {
      engine,
      scenario: 'recorded-steer-production',
      messageId,
      acceptedTurnId: 1,
      steerText,
    });

    await driver.dispose({ waitForSettle: true });
    disposed = true;
  } finally {
    unsub();
    if (!disposed) await driver.dispose({ waitForSettle: true }).catch(() => undefined);
  }
}

async function runKimiBackgroundQuestionComposition(
  mode: 'question-background' | 'question-background-abandoned',
): Promise<{
  openMessages: UnifiedMessage[];
  answeredMessages: UnifiedMessage[];
  sessionStatus: SessionMeta['status'] | undefined;
  questionNotificationRequestIds: string[];
  /** 该用例整段事件经真实 EngineTestDriver 监视后的终局报告（含 G1 四码）。 */
  report: EngineInvariantReport;
}> {
  const deps = createProductionHarness(mode);
  await wireHttpEngineBoundary('kimi', mode, deps);
  const meta: SessionMeta = await deps.sm.create({
    engine: 'kimi',
    cwd: harness.cwd,
    title: `prod-comp-kimi-${mode}`,
    permissionMode: 'default',
  });
  const eventSource = createEngineEventSource();
  const unsub = deps.sm.subscribe(meta.id, (ev: EngineEvent) => eventSource.emit(ev));
  const driver = new EngineTestDriver({
    adapter: asEngineAdapterFacade(deps.sm, meta.id, 'kimi'),
    engine: 'kimi',
    sessionId: meta.id,
    cwd: harness.cwd,
    eventSource,
    modelId: meta.modelId,
  });

  const answered = new Set<string>();
  const answerOrder: string[] = [];
  const answerOnce = (requestId: string, optionId: string): void => {
    if (answered.has(requestId)) return;
    answered.add(requestId);
    answerOrder.push(requestId);
    queueMicrotask(() => driver.answerPermission(requestId, optionId));
  };
  const answerUnsub = eventSource.subscribe((ev) => {
    if (mode !== 'question-background') return;
    // Order A：工具卡收终态后才作答（after-tool-end）；Order B：turn.ended 之后才作答
    // （after-turn-end）—— 两者都不得被提前取消。
    if (ev.type === 'tool.upsert' && ev.toolCallId === 'call_qbg_a' && ev.status === 'completed') {
      answerOnce('question_qbg_a#0', 'opt_0_0');
    } else if (ev.type === 'turn.ended') {
      answerOnce('question_qbg_b#0', 'opt_0_0');
    }
  });

  let openMessages: UnifiedMessage[] = [];
  let closed = false;
  try {
    await driver.start();
    await Promise.race([
      driver.prompt('kimi background question probe'),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('kimi question-background prompt hung')), 5_000);
      }),
    ]);
    const deadline = Date.now() + 5_000;
    while (!driver.events.some((ev) => ev.type === 'turn.ended')) {
      if (Date.now() > deadline) {
        throw new Error(
          `kimi question-background timed out waiting for turn.ended; events=${driver.events.map((e) => e.type).join(',')}`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
    }

    if (mode === 'question-background') {
      const resolvedDeadline = Date.now() + 5_000;
      const resolved = (): Array<Extract<EngineEvent, { type: 'permission.resolved' }>> =>
        driver.events.filter(
          (ev): ev is Extract<EngineEvent, { type: 'permission.resolved' }> =>
            ev.type === 'permission.resolved',
        );
      while (resolved().length < 2) {
        if (Date.now() > resolvedDeadline) {
          throw new Error(
            `kimi question-background missing permission.resolved; events=${driver.events.map((e) => e.type).join(',')}`,
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
      }
      expect(answerOrder).toEqual(['question_qbg_a#0', 'question_qbg_b#0']);
      const cards = driver.messages.filter(
        (m): m is Extract<UnifiedMessage, { kind: 'ask_user' }> => m.kind === 'ask_user',
      );
      expect(cards).toHaveLength(2);
      expect(cards.map((c) => c.requestId).sort()).toEqual(['question_qbg_a#0', 'question_qbg_b#0']);
      expect(cards.every((c) => c.answeredOptionId === 'opt_0_0')).toBe(true);
      expect(cards.some((c) => c.answeredOptionId === CANCELLED_INTERACTION_OPTION_ID)).toBe(false);

      const endIdx = driver.events.findIndex((ev) => ev.type === 'turn.ended');
      const resolvedBIdx = driver.events.findIndex(
        (ev) => ev.type === 'permission.resolved' && ev.requestId === 'question_qbg_b#0',
      );
      expect(resolvedBIdx, 'after-turn-end 的作答必须晚于 turn.ended').toBeGreaterThan(endIdx);
      expect(
        resolved().filter((ev) => ev.requestId === 'question_qbg_a#0'),
        'A 只允许一次 resolved',
      ).toHaveLength(1);
      expect(
        resolved().filter((ev) => ev.requestId === 'question_qbg_b#0'),
        'B 只允许一次 resolved（延迟作答不得重复）',
      ).toHaveLength(1);
      expect(
        driver.events.some((ev) => ev.type === 'session.status' && ev.status === 'awaiting'),
        '后台提问不得把会话推进 awaiting',
      ).toBe(false);

      const posts = harness.kapServer?.requests.filter((r) => r.method === 'POST') ?? [];
      expect(posts.filter((r) => r.path.includes('/interactions/question_qbg_a'))).toHaveLength(1);
      expect(posts.filter((r) => r.path.includes('/interactions/question_qbg_b'))).toHaveLength(1);
      const questionNotificationRequestIds = notificationCenter()
        .list()
        .filter((it) => it.kind === 'question')
        .map((it) => it.requestId ?? '');
      expect(questionNotificationRequestIds.sort()).toEqual(
        ['question_qbg_a#0', 'question_qbg_b#0'],
      );
      await driver.dispose({ waitForSettle: true });
      closed = true;
      return {
        openMessages: [],
        answeredMessages: driver.messages,
        sessionStatus: deps.sm.metaOf(meta.id)?.status,
        questionNotificationRequestIds,
        report: driver.finalize(),
      };
    }

    // abandoned：turn.ended 后仍开着后台提问（无应答、无取消），用于恢复诚实性断言。
    const openB = driver.messages.find(
      (m): m is Extract<UnifiedMessage, { kind: 'ask_user' }> =>
        m.kind === 'ask_user' && m.requestId === 'question_qbg_b#0',
    );
    expect(openB?.answeredOptionId).toBeUndefined();
    expect(
      driver.events.some(
        (ev) => ev.type === 'permission.resolved' && ev.requestId === 'question_qbg_b#0',
      ),
    ).toBe(false);
    openMessages = driver.messages;
    await deps.sm.close(meta.id);
    closed = true;
    return {
      openMessages,
      answeredMessages: [],
      sessionStatus: deps.sm.metaOf(meta.id)?.status,
      questionNotificationRequestIds: notificationCenter()
        .list()
        .filter((it) => it.kind === 'question')
        .map((it) => it.requestId ?? ''),
      report: driver.finalize(),
    };
  } finally {
    answerUnsub();
    unsub();
    if (!closed) {
      if (mode === 'question-background') await driver.dispose({ waitForSettle: true }).catch(() => undefined);
      else await deps.sm.close(meta.id).catch(() => undefined);
    }
  }
}

describe(`生产装配全链路冒烟（driverType=${PRODUCTION_COMPOSITION_DRIVER_TYPE}）`, () => {
  for (const engine of ALL_ENGINES) {
    it(`${engine} · basic-turn：经 SessionManager.buildAdapter 装配 + EngineTestDriver 不变量零违例`, async () => {
      await runProductionCompositionSmoke(engine, 'basic');
    }, 60_000);

    it(`${engine} · interactive：经 SessionManager.buildAdapter 装配 + 交互审批往返 + 不变量零违例`, async () => {
      await runProductionCompositionSmoke(engine, 'interactive');
    }, 60_000);
  }
});

describe(`生产装配真实快照回放（driverType=${PRODUCTION_COMPOSITION_DRIVER_TYPE}）`, () => {
  for (const engine of ALL_ENGINES) {
    it(`${engine}/basic-turn：经 SessionManager.buildAdapter 回放真实录制 wire.jsonl`, async () => {
      const meta = readMeta({ engine, scenario: 'basic-turn' });
      assertAdapterEquivalent(meta, `${engine}/basic-turn`);
      expect(inferDriverType(meta)).toBe(PRODUCTION_COMPOSITION_DRIVER_TYPE);
      await runProductionCompositionSmoke(engine, 'fixture-basic-turn');
    }, 60_000);
  }
});

describe('P1.6 生产组合 steer 安全网（真实 SessionManager → TurnOrdering → foldMessages → buildRenderItems）', () => {
  it('kimi · steer-split：真实录制 opener 消费，主回合顺序与回显落位正确', async () => {
    await runKimiSteerComposition('steer-split');
  }, 60_000);

  it('kimi · steer-in-turn：source=synthesized，placement=steer 在工具终态后、后续输出前确认', async () => {
    await runKimiSteerComposition('steer-in-turn');
  }, 60_000);
});

describe('P1.6 生产组合 steer 六引擎真实录制回放（真实 SessionManager → TurnOrdering → foldMessages → buildRenderItems）', () => {
  for (const engine of RECORDED_STEER_ENGINES) {
    const expected = RECORDED_STEER_EXPECTATIONS[engine];
    const kind = expected.boundary ? 'boundary-emulated' : 'confirmed';
    it(`${engine} · steer ${kind}：source=recorded 真实 wire 回放，精确一次回显且 turnId=${expected.turnId}`, async () => {
      await runRecordedSteerComposition(engine);
    }, 60_000);
  }
});

describe('P1.6 生产装配补充：kimi 后台提问跨 turn.ended（八引擎 basic/interactive 见上方 describe）', () => {
  it('后台提问存活 → 公开 answerPermission 延迟作答：各一次 POST / 一次 resolved，无提前取消，G1 四码=0', async () => {
    const result = await runKimiBackgroundQuestionComposition('question-background');
    expect(result.sessionStatus).toBe('closed');
    const cards = result.answeredMessages.filter(
      (m): m is Extract<UnifiedMessage, { kind: 'ask_user' }> => m.kind === 'ask_user',
    );
    expect(cards.map((c) => c.answeredOptionId)).toEqual(['opt_0_0', 'opt_0_0']);
    expect(cards.some((c) => c.answeredOptionId === CANCELLED_INTERACTION_OPTION_ID)).toBe(false);
    expect(
      g1PermissionViolationCodes(result.report.violations),
      'Kimi 后台提问延迟作答全程不得命中 G1 四码',
    ).toEqual([]);
    // 本用例所有交互都已作答且适配器已 dispose：允许并要求整份报告静默。
    expect(result.report.violations, '合法 dispose 后不得漏报或残留不变量').toEqual([]);
  }, 60_000);

  it('无活适配器 / 无权威 pending：restart 与 handover 都诚实 __cancelled__ 收口，不留可点击假卡', async () => {
    const result = await runKimiBackgroundQuestionComposition('question-background-abandoned');
    expect(result.sessionStatus).toBe('closed');
    // abandoned 场景 turn.ended 后仍开着提问卡、会话被 close：finalize 只会报
    // 「未决权限」这类预期内的 ci-only 码；G1 四码必须为 0（不得提前取消/误判 blocking）。
    expect(
      g1PermissionViolationCodes(result.report.violations),
      'abandoned 收口不得命中 G1 四码',
    ).toEqual([]);
    const open = result.openMessages.filter(
      (m): m is Extract<UnifiedMessage, { kind: 'ask_user' }> => m.kind === 'ask_user',
    );
    expect(open.map((c) => c.requestId)).toContain('question_qbg_b#0');
    expect(open.every((c) => c.answeredOptionId === undefined)).toBe(true);

    for (const mode of ['restart', 'handover'] as const) {
      const recovered = recoverInterruptedMessages(result.openMessages, { mode });
      const recoveredCards = recovered.filter(
        (m): m is Extract<UnifiedMessage, { kind: 'ask_user' | 'permission' }> =>
          m.kind === 'ask_user' || m.kind === 'permission',
      );
      expect(recoveredCards.length).toBeGreaterThan(0);
      expect(recoveredCards.every((c) => c.answeredOptionId === CANCELLED_INTERACTION_OPTION_ID)).toBe(true);
      expect(
        recovered.filter(
          (m) => (m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined,
        ),
      ).toEqual([]);
    }
  }, 60_000);
});
