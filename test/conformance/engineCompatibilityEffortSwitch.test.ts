/**
 * 引擎兼容性 · 思考深度（effort）编排层 + 全 8 引擎真实适配层契约（next-turn）。
 *
 * 1. 编排层（SessionManager）不变量：
 *   - 在途切换 `sm.setEffort` 更新 `meta.effort` / `runtimeSnaps` 并广播 `session.meta`，
 *     对在途回合**零线缆写帧**（不触发 `prompt` / `steer` / `setModel` / `setMode`）；
 *   - 回合内 `steer` 不经 `prompt` 重新下发 effort；
 *   - 回合结束出队排期消息（`outboxEnqueue` 不传 effort）与错误自动重试（`turnRetry`）
 *     均自动读取最新 `meta.effort`；
 * 2. 全 8 引擎真适配层一致性（`EFFORT_ADAPTER_CONFORMANCE: Record<EngineId, ...>`）：
 *   - codex (`turn/start` `effort` + `collaborationMode.settings.reasoning_effort`)
 *   - claude (`EffortSyncable.setEffort` 活进程零写帧 + 下一回合 `/effort high`)
 *   - kimi (`POST /sessions/.../prompts` `thinking`)
 *   - omp (`set_thinking_level` RPC)
 *   - opencode (`POST .../model` `variant`)
 *   - dsh (`session/selectModel` `reasoningEffort`)
 *   - pi (`set_thinking_level` RPC)
 *   - antigravity (`session/set_config_option` `thought_level`)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as realSetImmediate } from 'node:timers';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ENGINE_IDS, engineEffortStrategy } from '@shared/engines';
import { EFFORT_SWITCH_EFFECT_MAP, effortSwitchEffect } from '@shared/effortSwitchEffect';
import { resolveStaticSettingEffect } from '@shared/settingSwitchEffect';
import type { AppSettings, EngineEvent, EngineEventEnvelope, EngineId } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.dir,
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

import type { SessionManager } from '../../src/main/engine/SessionManager';
import { customAcpProfileStore } from '../../src/main/config/customAcpProfileStore';
import { asEffortSyncable, type EngineAdapter } from '../../src/main/engine/EngineAdapter';
import { ClaudeAdapter } from '../../src/main/engine/claude/ClaudeAdapter';
import { CodexAdapter } from '../../src/main/engine/codex/CodexAdapter';
import { DshAdapter } from '../../src/main/engine/dsh/DshAdapter';
import { dshRpc, type DshRpcCall } from '../../src/main/engine/dsh/protocol';
import { OpencodeAdapter } from '../../src/main/engine/opencode/OpencodeAdapter';
import { OpencodeEventHub } from '../../src/main/engine/opencode/OpencodeEventHub';
import { PiAdapter } from '../../src/main/engine/pi/PiAdapter';
import { FakePiChannel } from '../../src/main/engine/pi/fixtures/fakeChannel';
import { createAntigravityHarness } from '../../src/main/engine/antigravity/fixtures/fakeAgent';
import { initLogger } from '../../src/main/log/logger';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../helpers/engineCompatibility/adapterTestSeams';
import { writeCodexFakeAgent } from '../helpers/engineCompatibility/codexFakeAgent';
import { FakeDshHost } from '../helpers/engineCompatibility/dshDriver';
import { FAKE_KAP_SESSION_ID, startKimiPublicPipeline } from '../helpers/engineCompatibility/kimiDriver';
import { createOmpTestHarness } from '../helpers/engineCompatibility/ompDriver';
import { FakeOpencodeHost, FakeOpencodeHttp, OPENCODE_TEST_SESSION_ID } from '../helpers/engineCompatibility/opencodeDriver';

const dirs: string[] = [];
const managers: SessionManager[] = [];
const cleanups: Array<() => Promise<void>> = [];

const ERROR_RETRY: AppSettings['errorRetry'] = {
  enabled: true,
  maxAttempts: 3,
  initialDelayMs: 300,
  maxDelayMs: 1_000,
  jitterRatio: 0,
};

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function quiesce(sm: SessionManager): Promise<void> {
  const seam = sessionManagerSeam(sm);
  seam.clearPersistTimers();
  await seam.metaWriteChain.catch(() => undefined);
  await seam.persistUsageCacheChain.catch(() => undefined);
}

beforeEach(() => {
  state.dir = makeTempDir('sm-effort-compat-');
  mkdirSync(state.dir, { recursive: true });
  initLogger();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => undefined)));
  await Promise.all(managers.splice(0).map(quiesce));
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir, { errorRetry: ERROR_RETRY });
  managers.push(sm);
  return sm;
}

export const EXPECTED_EFFORT_EFFECT: Record<EngineId, 'hot' | 'next-turn'> = {
  omp: 'hot',
  pi: 'hot',
  opencode: 'hot',
  dsh: 'hot',
  claude: 'hot',
  codex: 'next-turn',
  kimi: 'next-turn',
  antigravity: 'next-turn',
  acp: 'next-turn',
};

interface ClaudeInboundFrame {
  type?: string;
  subtype?: string;
  request_id?: string;
  request?: Record<string, unknown>;
  uuid?: string;
  message?: Record<string, unknown>;
}

function readJsonlFrames<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function writeClaudeEffortFakeCli(dir: string): {
  cliEntry: string;
  inboundPath: string;
  actionDir: string;
  triggerTurn: (turnIndex: number, action: 'finish' | 'fail') => void;
  readInbound: () => ClaudeInboundFrame[];
} {
  const cliEntry = join(dir, 'fake-claude-effort.cjs');
  const inboundPath = join(dir, 'fake-claude-effort-inbound.jsonl');
  const actionDir = join(dir, 'claude-actions');
  mkdirSync(actionDir, { recursive: true });
  const script = String.raw`#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const INBOUND = ${JSON.stringify(inboundPath)};
const ACTION_DIR = ${JSON.stringify(actionDir)};
const SESSION_ID = 'fake-claude-effort-session';

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const log = (frame) => fs.appendFileSync(INBOUND, JSON.stringify(frame) + '\n');

let seeded = false;
let turnOpen = false;
let promptSeq = 0;
const settledTurns = new Set();

function emitInit() {
  send({
    type: 'system',
    subtype: 'init',
    session_id: SESSION_ID,
    model: 'claude-sonnet-4-5',
    capabilities: ['msg_lifecycle_v1'],
    slash_commands: ['compact', 'effort'],
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  log(message);

  if (message.type === 'user') {
    if (!seeded) {
      seeded = true;
      emitInit();
    }
    const text =
      Array.isArray(message.message?.content) && typeof message.message.content[0]?.text === 'string'
        ? message.message.content[0].text
        : '';
    if (message.uuid) {
      send({
        type: 'command_lifecycle',
        session_id: SESSION_ID,
        command_uuid: message.uuid,
        state: 'started',
      });
      return;
    }
    if (text.startsWith('/effort ')) {
      send({
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: { input_tokens: 1, output_tokens: 1 },
        duration_ms: 1,
      });
      return;
    }
    promptSeq += 1;
    turnOpen = true;
    send({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working-' + promptSeq } },
    });
    return;
  }

  if (message.type === 'control_request') {
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: message.request_id, response: {} },
    });
  }
});

const timer = setInterval(() => {
  if (!turnOpen || promptSeq === 0 || settledTurns.has(promptSeq)) return;
  const triggerFile = path.join(ACTION_DIR, 'turn-' + promptSeq);
  if (!fs.existsSync(triggerFile)) return;
  const action = fs.readFileSync(triggerFile, 'utf8').trim();
  turnOpen = false;
  settledTurns.add(promptSeq);
  if (action === 'fail') {
    send({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: '503 Service Unavailable',
      error: '503 Service Unavailable',
      usage: { input_tokens: 1, output_tokens: 1 },
      duration_ms: 2,
    });
  } else {
    send({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'OK-' + promptSeq }] },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 10, output_tokens: 2 },
      duration_ms: 5,
    });
  }
}, 15);
timer.unref?.();
`;
  writeFileSync(cliEntry, script, { encoding: 'utf8', mode: 0o644 });
  return {
    cliEntry,
    inboundPath,
    actionDir,
    triggerTurn: (turnIndex, action) => writeFileSync(join(actionDir, `turn-${turnIndex}`), action),
    readInbound: () => readJsonlFrames<ClaudeInboundFrame>(inboundPath),
  };
}

interface EffortConformanceSessionHooks {
  readonly engine: EngineId;
  readonly sessionId: string;
  readonly cwd: string;
  readonly modelId: string;
  readonly expectedMidTurnEffect: 'hot' | 'next-turn';
  readonly steerable?: boolean;
  setup: (emit: (event: EngineEvent) => void) => {
    adapter: EngineAdapter;
    start: () => Promise<void>;
    outboundCount: () => number;
    assertMidTurnSetEffort?: (expectedEffort: string, prevOutboundCount: number) => Promise<void>;
    waitForTurnPromptAndAssertEffort: (turnIndex: number, expectedEffort: string) => Promise<void>;
    assertSteerWirePayload: (steerText: string, prevOutboundCount: number) => Promise<void>;
    finishTurn: (turnIndex: number) => Promise<void> | void;
    failTurn3With503: () => Promise<void> | void;
    cleanup?: () => Promise<void>;
  };
}

async function verifyEngineEffortLifecycleWithSessionManager(spec: EffortConformanceSessionHooks): Promise<void> {
  const sm = makeSM();
  const seam = sessionManagerSeam(sm);
  const events: EngineEventEnvelope[] = [];
  sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));

  const runtime = spec.setup((event) => seam.onEngineEvent(spec.sessionId, event));
  cleanups.push(async () => {
    await runtime.adapter.dispose().catch(() => undefined);
    await runtime.cleanup?.();
  });

  const meta = makeTestSessionMeta(spec.sessionId, spec.engine, {
    cwd: spec.cwd,
    chatMode: 'chat',
    modelId: spec.modelId,
    effort: 'low',
    status: 'idle',
  });
  const live = createTestLiveSession(meta, {
    adapter: runtime.adapter,
    adapterLastUsedAt: Date.now(),
  });
  seam.sessions.set(spec.sessionId, live);

  await runtime.start();
  expect(live.meta.effort).toBe('low');

  // 1) Turn 1 以初始档位 low 起跑并保持在途
  const t1 = sm.prompt(spec.sessionId, 'turn-1 low', undefined, live.meta.effort);
  await runtime.waitForTurnPromptAndAssertEffort(1, 'low');
  await vi.waitFor(() => expect(live.meta.status).toBe('running'), { timeout: 15_000 });
  await pause(25);
  const outboundBeforeSetEffort = runtime.outboundCount();

  // 2) 回合进行中切换 high → 按引擎真实能力热切并回传实际 effect，或保持零线缆写帧并返回 next-turn
  const actualEffect = await sm.setEffort(spec.sessionId, 'high');
  expect(actualEffect, `${spec.engine}: 在途 setEffort 实际回执`).toBe(spec.expectedMidTurnEffect);
  expect(live.meta.effort).toBe('high');
  await pause(30);
  if (runtime.assertMidTurnSetEffort) {
    await runtime.assertMidTurnSetEffort('high', outboundBeforeSetEffort);
  } else {
    expect(runtime.outboundCount(), `${spec.engine}: 在途 setEffort 不得向线缆发帧`).toBe(outboundBeforeSetEffort);
  }
  seam.flushBatchNow();
  expect(
    events.some((e) => e.sessionId === spec.sessionId && e.event.type === 'session.meta' && e.event.patch.effort === 'high'),
    `${spec.engine}: 应广播 session.meta{effort:'high'}`,
  ).toBe(true);

  // 3) 回合进行中 steer → 7 个支持 steer 的引擎只走 steer 帧且不携带 effort；antigravity 返回 false 且零写帧
  const outboundBeforeSteer = runtime.outboundCount();
  const steered = await sm.steer(spec.sessionId, 'steer mid turn', undefined, `steer-${spec.engine}`);
  if (spec.steerable === false) {
    expect(steered, `${spec.engine}: 非 steerable 引擎应返回 false`).toBe(false);
    expect(runtime.outboundCount(), `${spec.engine}: 不支持 steer 时零写帧`).toBe(outboundBeforeSteer);
  } else {
    expect(steered, `${spec.engine}: 在途 steer 应返回 true`).toBe(true);
    await runtime.assertSteerWirePayload('steer mid turn', outboundBeforeSteer);
  }

  // 4) 回合进行中入队消息（不显式传 effort）→ 收尾后 outbox 自动读取 meta.effort('high')
  sm.outboxEnqueue({ sessionId: spec.sessionId, text: 'turn-2 queued' });
  await runtime.finishTurn(1);
  await t1;
  await runtime.waitForTurnPromptAndAssertEffort(2, 'high');
  await runtime.finishTurn(2);
  await vi.waitFor(
    () => {
      expect(live.meta.status).toBe('idle');
      expect(sm.outboxList(spec.sessionId)).toHaveLength(0);
    },
    { timeout: 15_000 },
  );

  // 5) Turn 3 报错 503 → retry 处于 waiting 时切 effort('medium') → turnRetry 自动带 medium 发起 Turn 4
  const t3 = sm.prompt(spec.sessionId, 'turn-3 fail', undefined, live.meta.effort);
  await runtime.waitForTurnPromptAndAssertEffort(3, 'high');
  await runtime.failTurn3With503();
  await t3;
  await vi.waitFor(() => expect(sm.retryChainFor(spec.sessionId)?.get()?.phase).toBe('waiting'), { timeout: 15_000 });

  await sm.setEffort(spec.sessionId, 'medium');
  expect(live.meta.effort).toBe('medium');

  await runtime.waitForTurnPromptAndAssertEffort(4, 'medium');
  await runtime.finishTurn(4);
  await vi.waitFor(
    () => {
      expect(sm.retryChainFor(spec.sessionId)?.get()).toBeUndefined();
      expect(live.meta.status).toBe('idle');
    },
    { timeout: 15_000 },
  );
}

const EFFORT_ADAPTER_CONFORMANCE: Record<EngineId, () => Promise<void>> = {
  codex: async () => {
    const dir = makeTempDir('effort-codex-');
    const agent = writeCodexFakeAgent(dir, { autoCompleteTurns: false });
    cleanups.push(async () => {
      agent.kill();
      // SIGKILL 后必须等子进程真正退出，否则 Windows 仍持有 cwd/日志句柄，afterEach 的 rmSync 会 EPERM。
      await agent.waitForExit().catch(() => undefined);
    });
    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'codex',
      sessionId: 'codex-effort-conf',
      cwd: dir,
      modelId: 'gpt-fake-a',
      expectedMidTurnEffect: 'next-turn',
      setup: (emit) => {
        const adapter = new CodexAdapter(
          {
            cwd: dir,
            cliEntry: agent.cliEntry,
            createProcess: agent.createProcess,
            modelId: 'gpt-fake-a',
            permissionMode: 'default',
            turnTimeoutMin: 0,
          },
          emit,
        );
        const turnStarts = () => agent.requests().filter((f) => f.method === 'turn/start');
        return {
          adapter,
          start: async () => {
            await adapter.start();
          },
          outboundCount: () => agent.requests().length,
          assertMidTurnSetEffort: async (expectedEffort, prevCount) => {
            const added = agent.requests().slice(prevCount);
            expect(added.some((f) => f.method === 'thread/settings/update' && f.params?.effort !== undefined)).toBe(false);
            expect(added.some((f) => f.method === 'turn/settings/update' && f.params?.effort === expectedEffort)).toBe(true);
          },
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            await vi.waitFor(() => expect(turnStarts().length).toBeGreaterThanOrEqual(turnIndex), { timeout: 15_000 });
            const frame = turnStarts()[turnIndex - 1];
            expect(frame?.params).toMatchObject({
              effort: expectedEffort,
              collaborationMode: { settings: { reasoning_effort: expectedEffort } },
            });
          },
          assertSteerWirePayload: async (_text, prevCount) => {
            const added = agent.requests().slice(prevCount);
            const steerReq = added.find((f) => f.method === 'turn/steer');
            expect(steerReq).toBeTruthy();
            expect(steerReq?.params?.effort).toBeUndefined();
            expect(steerReq?.params?.collaborationMode).toBeUndefined();
            expect(added.some((f) => f.method === 'turn/start' || f.method === 'thread/settings/update')).toBe(false);
          },
          finishTurn: () => {
            agent.finishTurn();
          },
          failTurn3With503: () => {
            agent.emit('error', {
              threadId: 'thread-1',
              turnId: 'turn-3',
              willRetry: false,
              error: { message: '503 Service Unavailable' },
            });
            agent.emit('turn/completed', {
              threadId: 'thread-1',
              turn: { id: 'turn-3', status: 'error' },
            });
          },
        };
      },
    });
  },

  claude: async () => {
    const dir = makeTempDir('effort-claude-');
    const fake = writeClaudeEffortFakeCli(dir);
    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'claude',
      sessionId: 'claude-effort-conf',
      cwd: dir,
      modelId: 'claude-sonnet-4-5',
      expectedMidTurnEffect: 'hot',
      setup: (emit) => {
        const adapter = new ClaudeAdapter(
          { cwd: dir, cliEntry: fake.cliEntry, permissionMode: 'default', turnTimeoutMin: 0 },
          emit,
        );
        const userText = (f: ClaudeInboundFrame): string => {
          const content = (f.message as { content?: Array<{ text?: string }> } | undefined)?.content;
          return typeof content?.[0]?.text === 'string' ? content[0].text : '';
        };
        const effortOfFrame = (f: ClaudeInboundFrame): string | undefined => {
          if (f.type === 'user' && userText(f).startsWith('/effort ')) {
            return userText(f).slice('/effort '.length).trim();
          }
          if (
            f.type === 'control_request' &&
            f.request?.subtype === 'apply_flag_settings' &&
            typeof (f.request.settings as Record<string, unknown> | undefined)?.effortLevel === 'string'
          ) {
            return String((f.request.settings as Record<string, unknown>).effortLevel);
          }
          return undefined;
        };
        const turnUserFrames = () =>
          fake.readInbound().filter((f) => f.type === 'user' && !f.uuid && !userText(f).startsWith('/effort '));
        const syncable = asEffortSyncable(adapter);
        expect(syncable).toBe(adapter);
        return {
          adapter,
          start: async () => {
            await adapter.start();
          },
          outboundCount: () => fake.readInbound().length,
          assertMidTurnSetEffort: async (expectedEffort, prevCount) => {
            const added = fake.readInbound().slice(prevCount);
            expect(
              added.some(
                (f) =>
                  f.type === 'control_request' &&
                  f.request?.subtype === 'apply_flag_settings' &&
                  (f.request.settings as Record<string, unknown> | undefined)?.effortLevel === expectedEffort,
              ),
            ).toBe(true);
          },
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            await vi.waitFor(() => expect(turnUserFrames().length).toBeGreaterThanOrEqual(turnIndex), { timeout: 15_000 });
            const inbound = fake.readInbound();
            const turns = inbound.filter((f) => f.type === 'user' && !f.uuid && !userText(f).startsWith('/effort '));
            const targetUser = turns[turnIndex - 1];
            const targetAt = targetUser ? inbound.indexOf(targetUser) : inbound.length;
            const efforts = inbound
              .slice(0, targetAt + 1)
              .map(effortOfFrame)
              .filter((e): e is string => Boolean(e));
            expect(efforts.at(-1)).toBe(expectedEffort);
          },
          assertSteerWirePayload: async (text, prevCount) => {
            // steer 帧是父进程写 stdin、子进程再落盘：两者天然有延迟，直接切片读会
            // 在满载时读到空窗口（假红）。先轮询到目标 steer 帧再断言窗口内容。
            const findSteer = () =>
              fake
                .readInbound()
                .slice(prevCount)
                .find((f) => f.type === 'user' && typeof f.uuid === 'string' && userText(f) === text);
            await vi.waitFor(() => expect(findSteer(), 'claude: steer 帧应带 uuid 落盘').toBeTruthy(), { timeout: 15_000 });
            const added = fake.readInbound().slice(prevCount);
            expect(added.some((f) => f.type === 'user' && userText(f).startsWith('/effort '))).toBe(false);
            expect(added.some((f) => f.type === 'user' && !f.uuid)).toBe(false);
          },
          finishTurn: (turnIndex) => {
            fake.triggerTurn(turnIndex, 'finish');
          },
          failTurn3With503: () => {
            fake.triggerTurn(3, 'fail');
          },
        };
      },
    });
  },

  kimi: async () => {
    const cwd = makeTempDir('effort-kimi-');
    const pipeline = await startKimiPublicPipeline({ cwd, modelId: 'kimi-fake-1' });
    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'kimi',
      sessionId: FAKE_KAP_SESSION_ID,
      cwd,
      modelId: 'kimi-fake-1',
      expectedMidTurnEffect: 'next-turn',
      setup: (emit) => {
        const unsub = pipeline.eventSource.subscribe(emit);
        let promptBaselineCount = 0;
        // Turn 1 在 index 0，steer 也会发一条无 thinking 的 POST /prompts（index 1），
        // Turn 2/3/4 分别为 index 2/3/4。
        const promptIndexByTurn: Record<number, number> = { 1: 0, 2: 2, 3: 3, 4: 4 };
        const postPrompts = () =>
          pipeline.server.requests
            .slice(promptBaselineCount)
            .filter((r) => r.method === 'POST' && r.path === `/api/v1/sessions/${FAKE_KAP_SESSION_ID}/prompts`);
        return {
          adapter: pipeline.adapter,
          start: async () => {
            await pipeline.start();
            promptBaselineCount = pipeline.server.requests.length;
          },
          outboundCount: () => pipeline.server.requests.length + pipeline.server.inboundFrames.length,
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            const expectedArrIdx = promptIndexByTurn[turnIndex]!;
            await vi.waitFor(() => expect(postPrompts().length).toBeGreaterThanOrEqual(expectedArrIdx + 1), {
              timeout: 15_000,
            });
            const req = postPrompts()[expectedArrIdx];
            expect(req?.body).toMatchObject({ thinking: expectedEffort });
            if (turnIndex === 1) {
              const startedAt = new Date().toISOString();
              pipeline.server.sendTurnStarted({
                turn_id: 'turn-kimi-effort-1',
                ordinal: 0,
                kind: 'agent',
                status: 'running',
                started_at: startedAt,
                steps: [],
              });
            }
          },
          assertSteerWirePayload: async (_text, prevCount) => {
            const addedPrompt = postPrompts().at(1);
            expect(addedPrompt).toBeTruthy();
            expect((addedPrompt?.body as Record<string, unknown> | undefined)?.thinking).toBeUndefined();
            expect(pipeline.server.requests.length + pipeline.server.inboundFrames.length).toBeGreaterThan(prevCount);
          },
          finishTurn: (turnIndex) => {
            const turnId = `turn-kimi-effort-${turnIndex}`;
            const startedAt = new Date().toISOString();
            if (turnIndex !== 1) {
              pipeline.server.sendTurnStarted({
                turn_id: turnId,
                ordinal: turnIndex - 1,
                kind: 'agent',
                status: 'running',
                started_at: startedAt,
                steps: [],
              });
            }
            pipeline.server.sendItemStarted(turnId, {
              item_id: `u-kimi-effort-${turnIndex}`,
              type: 'user_message',
              status: 'ended',
              placement: 'opener',
              prompt_ids: [pipeline.server.promptId],
              origin: { kind: 'user' },
              text: `turn-${turnIndex}`,
              created_at: startedAt,
            });
            pipeline.server.sendTurnEnded({
              turn_id: turnId,
              ordinal: turnIndex - 1,
              kind: 'agent',
              status: 'ended',
              outcome: 'completed',
              started_at: startedAt,
              ended_at: new Date().toISOString(),
              duration_ms: 5,
              steps: [],
            });
          },
          failTurn3With503: () => {
            const turnId = 'turn-kimi-effort-3';
            const startedAt = new Date().toISOString();
            pipeline.server.sendTurnStarted({
              turn_id: turnId,
              ordinal: 2,
              kind: 'agent',
              status: 'running',
              started_at: startedAt,
              steps: [],
            });
            pipeline.server.sendTurnEnded({
              turn_id: turnId,
              ordinal: 2,
              kind: 'agent',
              status: 'ended',
              outcome: 'failed',
              end_reason: 'error',
              error: {
                code: 'provider_error',
                message: '503 Service Unavailable',
                status_code: 503,
                retryable: true,
              },
              started_at: startedAt,
              ended_at: new Date().toISOString(),
              duration_ms: 5,
              steps: [],
            });
          },
          cleanup: async () => {
            unsub();
            await pipeline.teardown();
          },
        };
      },
    });
  },

  omp: async () => {
    const cwd = makeTempDir('effort-omp-');
    const sessionDir = join(cwd, '.omp-sessions');
    const harness = createOmpTestHarness({ cwd, sessionDir, autoCompletePrompts: false });
    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'omp',
      sessionId: 'omp-effort-conf',
      cwd,
      modelId: 'anthropic/claude-sonnet-4-5',
      expectedMidTurnEffect: 'hot',
      setup: (emit) => {
        const unsub = harness.eventSource.subscribe(emit);
        const promptReqs = () => harness.fake.requests.filter((r) => r.type === 'prompt');
        return {
          adapter: harness.adapter,
          start: async () => {
            await harness.start();
          },
          outboundCount: () => harness.fake.requests.length,
          assertMidTurnSetEffort: async (expectedEffort, prevCount) => {
            const added = harness.fake.requests.slice(prevCount);
            expect(added.some((r) => r.type === 'set_thinking_level' && r.level === expectedEffort)).toBe(true);
          },
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            await vi.waitFor(() => expect(promptReqs().length).toBeGreaterThanOrEqual(turnIndex), { timeout: 15_000 });
            const pReq = promptReqs()[turnIndex - 1];
            const pIdx = pReq ? harness.fake.requests.indexOf(pReq) : -1;
            const thinkingReq = harness.fake.requests
              .slice(0, pIdx)
              .findLast((r) => r.type === 'set_thinking_level');
            expect(thinkingReq).toMatchObject({ type: 'set_thinking_level', level: expectedEffort });
          },
          assertSteerWirePayload: async (_text, prevCount) => {
            const added = harness.fake.requests.slice(prevCount);
            expect(added.some((r) => r.type === 'steer')).toBe(true);
            expect(added.some((r) => r.type === 'set_thinking_level' || r.type === 'prompt')).toBe(false);
          },
          finishTurn: (turnIndex) => {
            const promptReq = promptReqs()[turnIndex - 1];
            const id = String(promptReq?.id ?? `omp-p-${turnIndex}`);
            harness.fake.emitLate({
              type: 'turn_end',
              message: { role: 'assistant', stopReason: 'stop', duration: 10 },
            });
            harness.fake.emitLate({ type: 'agent_end', isTerminal: true });
            harness.fake.emitLate({
              type: 'prompt_result',
              id,
              agentInvoked: true,
              status: 'completed',
              sessionSettled: true,
            });
          },
          failTurn3With503: () => {
            const promptReq = promptReqs()[2];
            const id = String(promptReq?.id ?? 'omp-p-3');
            harness.fake.emitLate({
              type: 'message_end',
              messageId: 'msg-omp-fail-3',
              message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '503 Service Unavailable' },
            });
            harness.fake.emitLate({
              type: 'turn_end',
              message: { role: 'assistant', stopReason: 'error', duration: 10 },
            });
            harness.fake.emitLate({ type: 'agent_end', isTerminal: true });
            harness.fake.emitLate({
              type: 'prompt_result',
              id,
              agentInvoked: true,
              status: 'error',
              sessionSettled: true,
              error: { message: '503 Service Unavailable', retryable: true },
            });
          },
          cleanup: async () => {
            unsub();
            await harness.driver.dispose();
          },
        };
      },
    });
  },

  opencode: async () => {
    const cwd = makeTempDir('effort-opencode-');
    const host = new FakeOpencodeHost();
    const hub = new OpencodeEventHub(host);
    const http = new FakeOpencodeHttp(cwd);
    vi.stubGlobal('fetch', http.fetch);
    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'opencode',
      sessionId: OPENCODE_TEST_SESSION_ID,
      cwd,
      modelId: 'fake/model-a',
      expectedMidTurnEffect: 'hot',
      setup: (emit) => {
        const adapter = new OpencodeAdapter(
          { cwd, modelId: 'fake/model-a', permissionMode: 'default', turnTimeoutMin: 0 },
          host,
          hub,
          emit,
        );
        let seq = 0;
        const pushSse = (type: string, data: Record<string, unknown> = {}) => {
          seq += 1;
          http.push({
            id: `evt_effort_${seq}`,
            type,
            data: { sessionID: OPENCODE_TEST_SESSION_ID, ...data },
            created: Date.now(),
          });
        };
        const promptIndices: Record<number, number> = { 1: 0, 2: 2, 3: 3, 4: 4 };
        const promptCalls = () => http.calls.filter((c) => c.path.endsWith('/prompt'));
        return {
          adapter,
          start: async () => {
            await adapter.start();
            await http.waitForEventStream();
          },
          outboundCount: () => http.calls.length,
          assertMidTurnSetEffort: async (expectedEffort, prevCount) => {
            const added = http.calls.slice(prevCount);
            expect(
              added.some(
                (c) =>
                  c.path.endsWith('/model') &&
                  (c.body as { model?: { variant?: string } } | undefined)?.model?.variant === expectedEffort,
              ),
            ).toBe(true);
          },
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            const idx = promptIndices[turnIndex]!;
            await vi.waitFor(() => expect(promptCalls().length).toBeGreaterThanOrEqual(idx + 1), { timeout: 15_000 });
            const pCall = promptCalls()[idx];
            const callPos = pCall ? http.calls.indexOf(pCall) : http.calls.length;
            const lastModel = http.calls
              .slice(0, callPos)
              .findLast((c) => c.path.endsWith('/model'));
            expect(lastModel?.body).toMatchObject({
              model: { id: 'model-a', providerID: 'fake', variant: expectedEffort },
            });
          },
          assertSteerWirePayload: async (_text, prevCount) => {
            const added = http.calls.slice(prevCount);
            expect(added.some((c) => c.path.endsWith('/prompt'))).toBe(true);
            expect(added.some((c) => c.path.endsWith('/model'))).toBe(false);
          },
          finishTurn: (turnIndex) => {
            pushSse('session.text.delta', { text: `ok-${turnIndex}` });
            pushSse('session.execution.succeeded', {});
          },
          failTurn3With503: () => {
            pushSse('session.execution.failed', {
              error: { type: 'provider.unavailable', message: '503 Service Unavailable', status: 503 },
            });
          },
        };
      },
    });
  },

  dsh: async () => {
    const cwd = makeTempDir('effort-dsh-');
    const sessionId = 'dsh-effort-conf';
    const rpcCalls: Array<{ endpoint: string; args: unknown }> = [];
    vi.mocked(dshRpc).mockReset();
    vi.mocked(dshRpc).mockImplementation(async (_conn, endpoint, args): Promise<DshRpcCall> => {
      rpcCalls.push({ endpoint, args });
      switch (endpoint) {
        case 'session/create':
          return { ok: true, value: { sessionId } };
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

    const host = new FakeDshHost(sessionId);
    let seq = 10_000;
    const allocSeq = () => {
      const n = seq;
      seq += 2;
      return n;
    };

    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'dsh',
      sessionId,
      cwd,
      modelId: 'provider-a/model-a',
      expectedMidTurnEffect: 'hot',
      setup: (emit) => {
        const adapter = new DshAdapter(
          { cwd, sessionId, modelId: 'provider-a/model-a', permissionMode: 'default', turnTimeoutMin: 0 },
          host,
          emit,
        );
        let baselineRpc = 0;
        const promptCalls = () => rpcCalls.slice(baselineRpc).filter((c) => c.endpoint === 'session/prompt');
        // steer 也会调用 session/prompt (mode: 'steer')，位于 Turn 1 与 Turn 2 之间。
        const turnPromptIndices: Record<number, number> = { 1: 0, 2: 2, 3: 3, 4: 4 };
        return {
          adapter,
          start: async () => {
            await adapter.start();
            baselineRpc = rpcCalls.length;
          },
          outboundCount: () => rpcCalls.length,
          assertMidTurnSetEffort: async (expectedEffort, prevCount) => {
            const added = rpcCalls.slice(prevCount);
            expect(
              added.some(
                (c) =>
                  c.endpoint === 'session/selectModel' &&
                  (c.args as { request?: { reasoningEffort?: string } } | undefined)?.request?.reasoningEffort === expectedEffort,
              ),
            ).toBe(true);
          },
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            const pIdx = turnPromptIndices[turnIndex]!;
            await vi.waitFor(() => expect(promptCalls().length).toBeGreaterThanOrEqual(pIdx + 1), { timeout: 15_000 });
            const call = promptCalls()[pIdx];
            const callPos = call ? rpcCalls.indexOf(call) : rpcCalls.length;
            const lastSelect = rpcCalls.slice(baselineRpc, callPos).findLast((c) => c.endpoint === 'session/selectModel');
            expect(lastSelect?.args).toMatchObject({
              request: {
                provider: 'provider-a',
                model: 'model-a',
                reasoningEffort: expectedEffort,
              },
            });
            if (turnIndex === 1) {
              const s = allocSeq();
              host.pushWire({ type: 'event', event: { type: 'turn/start', seq: s, time: s, data: { turn: 1 } } });
            }
          },
          assertSteerWirePayload: async (_text, prevCount) => {
            const added = rpcCalls.slice(prevCount);
            const steerRpc = added.find((c) => c.endpoint === 'session/prompt');
            expect(steerRpc).toBeTruthy();
            expect(added.some((c) => c.endpoint === 'session/selectModel')).toBe(false);
          },
          finishTurn: (turnIndex) => {
            const s = allocSeq();
            host.pushWire({
              type: 'event',
              event: { type: 'turn/end', seq: s, time: s, data: { turn: turnIndex, reason: { kind: 'completed' } } },
            });
          },
          failTurn3With503: () => {
            const s = allocSeq();
            host.pushWire({
              type: 'event',
              event: {
                type: 'turn/end',
                seq: s,
                time: s,
                data: { turn: 3, reason: { kind: 'error', error: { message: '503 Service Unavailable' } } },
              },
            });
          },
        };
      },
    });
  },

  pi: async () => {
    const cwd = makeTempDir('effort-pi-');
    const sessionDir = join(cwd, '.pi-sessions');
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, 'pi-effort-conf.jsonl');
    writeFileSync(sessionFile, '');
    const channel = new FakePiChannel();
    channel.stateOverride = { sessionFile };

    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'pi',
      sessionId: 'pi-effort-conf',
      cwd,
      modelId: 'anthropic/claude-sonnet-4',
      expectedMidTurnEffect: 'hot',
      setup: (emit) => {
        const adapter = new PiAdapter(
          {
            cwd,
            sessionDir,
            modelId: 'anthropic/claude-sonnet-4',
            permissionMode: 'default',
            turnTimeoutMin: 0,
            createChannel: (transport) => channel.attach(transport),
            probeVersion: () => '1.6.0',
            resolveSpawn: (args) => ({ command: 'pi', args }),
          },
          emit,
        );
        const promptCmds = () => channel.sent.filter((c) => c.type === 'prompt');
        return {
          adapter,
          start: async () => {
            await adapter.start();
          },
          outboundCount: () => channel.sent.length,
          assertMidTurnSetEffort: async (expectedEffort, prevCount) => {
            const added = channel.sent.slice(prevCount);
            expect(added.some((c) => c.type === 'set_thinking_level' && c.level === expectedEffort)).toBe(true);
          },
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            await vi.waitFor(() => expect(promptCmds().length).toBeGreaterThanOrEqual(turnIndex), { timeout: 15_000 });
            const pCmd = promptCmds()[turnIndex - 1];
            const pIdx = pCmd ? channel.sent.indexOf(pCmd) : channel.sent.length;
            const lastThinking = channel.sent.slice(0, pIdx).findLast((c) => c.type === 'set_thinking_level');
            expect(lastThinking).toMatchObject({ type: 'set_thinking_level', level: expectedEffort });
            if (turnIndex === 1) {
              channel.emit({ type: 'agent_start' });
            }
          },
          assertSteerWirePayload: async (_text, prevCount) => {
            const added = channel.sent.slice(prevCount);
            expect(added.some((c) => c.type === 'steer')).toBe(true);
            expect(added.some((c) => c.type === 'set_thinking_level' || c.type === 'prompt')).toBe(false);
          },
          finishTurn: () => {
            channel.emit({ type: 'agent_settled', aborted: false });
          },
          failTurn3With503: () => {
            channel.emit({
              type: 'message_end',
              message: {
                role: 'assistant',
                content: [],
                stopReason: 'error',
                errorMessage: '503 Service Unavailable',
              },
            });
            channel.emit({ type: 'agent_settled', aborted: false });
          },
        };
      },
    });
  },

  antigravity: async () => {
    const ctrlDir = makeTempDir('effort-agy-ctrl-');
    let harness!: ReturnType<typeof createAntigravityHarness>;
    await verifyEngineEffortLifecycleWithSessionManager({
      engine: 'antigravity',
      sessionId: 'agy-effort-conf',
      cwd: ctrlDir,
      modelId: 'gemini-4-argon-medium',
      expectedMidTurnEffect: 'next-turn',
      steerable: false,
      setup: (emit) => {
        harness = createAntigravityHarness({
          eventSink: emit,
          promptHandler: `
            const waitFile = ${JSON.stringify(ctrlDir)} + '/prompt-' + promptCount;
            const pid = message.id;
            const n = promptCount;
            const poll = setInterval(() => {
              if (!fs.existsSync(waitFile)) return;
              clearInterval(poll);
              if (n === 3) {
                send({ jsonrpc: '2.0', id: pid, error: { code: -32000, message: '503 Service Unavailable' } });
              } else {
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy-turn-' + n } });
                result(pid, { stopReason: 'end_turn' });
              }
            }, 10);
            poll.unref && poll.unref();
          `,
        });
        const promptReqs = () => harness.requests().filter((r) => r.method === 'session/prompt');
        return {
          adapter: harness.adapter,
          start: async () => {
            await harness.adapter.start();
          },
          outboundCount: () => harness.requests().length,
          waitForTurnPromptAndAssertEffort: async (turnIndex, expectedEffort) => {
            await vi.waitFor(() => expect(promptReqs().length).toBeGreaterThanOrEqual(turnIndex), { timeout: 15_000 });
            const allReqs = harness.requests();
            const allPrompts = allReqs.filter((r) => r.method === 'session/prompt');
            const pReq = allPrompts[turnIndex - 1];
            const pIdx = pReq ? allReqs.indexOf(pReq) : allReqs.length;
            const optReq = allReqs
              .slice(0, pIdx)
              .findLast(
                (r) =>
                  r.method === 'session/set_config_option' &&
                  (r.params as Record<string, unknown> | undefined)?.configId === 'thought_level',
              );
            expect(optReq?.params).toMatchObject({
              configId: 'thought_level',
              value: expectedEffort,
            });
          },
          assertSteerWirePayload: async () => undefined,
          finishTurn: (turnIndex) => {
            writeFileSync(join(ctrlDir, `prompt-${turnIndex}`), 'finish');
          },
          failTurn3With503: () => {
            writeFileSync(join(ctrlDir, 'prompt-3'), 'fail');
          },
          cleanup: () => harness.cleanup(),
        };
      },
    });
  },
  acp: async () => {
    // 自定义 ACP（T2）按 Agent 运行期声明动态提供思考深度（`configOptions[thought_level]`）。
    expect(engineEffortStrategy('acp')).toBe('acp-runtime-or-catalog');
  },
};

describe('思考深度（effort）全 8 引擎编排层契约与真实热切回执', () => {
  it('共享门面按 manifest 单源解析全 8 引擎 effort 默认生效时机', () => {
    expect(EFFORT_SWITCH_EFFECT_MAP).toEqual(EXPECTED_EFFORT_EFFECT);
    for (const engine of ENGINE_IDS) {
      expect(effortSwitchEffect(engine), engine).toBe(EXPECTED_EFFORT_EFFECT[engine]);
      expect(resolveStaticSettingEffect({ axis: 'effort', engine })).toEqual({
        axis: 'effort',
        timing: EXPECTED_EFFORT_EFFECT[engine],
      });
    }
  });

  it('★ 8 引擎全量（无 EffortSyncable 假适配器）：setEffort 只落 meta.effort 并返 next-turn → steer 不重发 → 出队排期与 turnRetry 自动读取 meta.effort', async () => {
    customAcpProfileStore.load();
    await customAcpProfileStore.upsert({
      id: 'effort-test-acp',
      label: 'Effort Test ACP',
      enabled: true,
      command: process.execPath,
      args: [],
    });
    vi.useFakeTimers();

    try {
      for (const engine of ENGINE_IDS) {
        const sm = makeSM();
        const sid = `s-${engine}`;
        const promptEfforts: Array<string | undefined> = [];
        const steerTexts: string[] = [];
        const controlCalls: string[] = [];
        const events: EngineEventEnvelope[] = [];
        sm.domainEvents.onEnvelopeBatch((batch) => events.push(...batch));

        const meta = makeTestSessionMeta(sid, engine, {
          cwd: '',
          chatMode: 'chat',
          modelId: 'default',
          effort: 'low',
          status: 'running',
          ...(engine === 'acp' ? { customAcpEngineId: 'effort-test-acp' } : {}),
        });
        const live = createTestLiveSession(meta, {
          adapter: makeFakeEngineAdapter({
            prompt: async (_text, _att, effort) => {
              promptEfforts.push(effort);
              live.meta.status = 'idle';
            },
            steer: async (text) => {
              steerTexts.push(text);
              return true;
            },
            setModel: async (modelId) => {
              controlCalls.push(`setModel:${modelId}`);
            },
            setMode: async (mode) => {
              controlCalls.push(`setMode:${mode}`);
            },
          }),
          adapterLastUsedAt: Date.now(),
        });
        sessionManagerSeam(sm).sessions.set(sid, live);
        sessionManagerSeam(sm).runtimeSnaps.set(sid, {
          thinking: { current: 'low', available: ['low', 'medium', 'high', 'max'] },
        });
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 1 });

        // 1) 回合进行中改 effort → 无 EffortSyncable 时只改 meta.effort 与 session.meta 广播，返 next-turn，零额外控制帧
        await expect(sm.setEffort(sid, 'high')).resolves.toBe('next-turn');
        expect(live.meta.effort).toBe('high');
        expect(promptEfforts, `${engine}: setEffort 不得立即触发 prompt`).toEqual([]);
        expect(controlCalls, `${engine}: setEffort 不得在途触发 setModel/setMode`).toEqual([]);
        sessionManagerSeam(sm).flushBatchNow();
        expect(
          events.some((e) => e.sessionId === sid && e.event.type === 'session.meta' && e.event.patch.effort === 'high'),
          engine,
        ).toBe(true);

        // 2) 回合进行中 steer → 只走 adapter.steer，不携带也不会重新派发 effort
        await expect(sm.setEffort(sid, 'max')).resolves.toBe('next-turn');
        const steered = await sm.steer(sid, 'keep going', undefined, `steer-${engine}`);
        expect(steered, engine).toBe(true);
        expect(steerTexts, engine).toEqual(['keep going']);
        expect(promptEfforts, `${engine}: steer 不得触发 prompt`).toEqual([]);
        expect(controlCalls, `${engine}: steer 不得触发 setModel/setMode`).toEqual([]);

        // 3) 运行中排队消息（不显式传 effort）→ 回合结束转 idle 后由 outbox 自动读取 meta.effort('max') 出队
        sm.outboxEnqueue({ sessionId: sid, text: 'queued next turn' });
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
        // 出队派发链路含真实 I/O（引擎配置 / 工作区探测）：固定轮询次数会在 Windows CI 慢盘上
        // 把「慢」误判成「没发生」。假定时器只接管定时器与 Date（见 vitest.config toFake），
        // `performance.now` 仍是真实时钟，故上界用真实耗时；每轮推进假时钟以唤醒排期定时器。
        const outboxDeadline = performance.now() + 10_000;
        while (promptEfforts.length === 0 && performance.now() < outboxDeadline) {
          await vi.advanceTimersByTimeAsync(600);
          await new Promise<void>((resolve) => realSetImmediate(resolve));
        }
        expect(promptEfforts, `${engine}: outbox 出队应自动读取 meta.effort`).toEqual(['max']);

        // 4) 回合出错挂起 turnRetry 后再切 effort('medium') → 自动重试读取最新 meta.effort
        sessionManagerSeam(sm).turnError.set(sid, {
          turnId: 2,
          source: 'provider',
          message: '503 Service Unavailable',
        });
        sessionManagerSeam(sm).handleTurnEndedRetry(sid, {
          type: 'turn.ended',
          turnId: 2,
          stopReason: 'error',
        });
        expect(sm.retryChainFor(sid)?.get()?.phase).toBe('waiting');
        await expect(sm.setEffort(sid, 'medium')).resolves.toBe('next-turn');
        const retryDeadline = performance.now() + 10_000;
        while (promptEfforts.length < 2 && performance.now() < retryDeadline) {
          await vi.advanceTimersByTimeAsync(1_100);
          await new Promise<void>((resolve) => realSetImmediate(resolve));
        }
        expect(promptEfforts, `${engine}: turnRetry 应读取最新 meta.effort`).toEqual(['max', 'medium']);
        sessionManagerSeam(sm).cancelTurnRetry(sid, 'user-cancel', false);
      }
    } finally {
      vi.useRealTimers();
      await customAcpProfileStore.delete('effort-test-acp').catch(() => undefined);
    }
  });
});

describe('思考深度（effort）全 8 引擎真适配层一致性契约（P1-8）', () => {
  it.each(ENGINE_IDS)(
    '真实 %s 适配层在途 setEffort 行为与 effortSwitchEffect 真源一致，且后续回合携带目标思考档位',
    async (engine) => {
      await EFFORT_ADAPTER_CONFORMANCE[engine]();
    },
    60_000,
  );
});
