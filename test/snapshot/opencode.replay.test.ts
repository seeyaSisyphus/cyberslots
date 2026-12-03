/**
 * OpenCode v2 快照回放（真实 OpencodeAdapter + EngineTestDriver 公共生命周期）。
 *
 * 边界（契约 520）：只替换进程与 HTTP/SSE I/O 边界：
 *   · Typed `FakeOpencodeServerHost implements OpencodeServerHostLike`（不 spawn 子进程）；
 *   · Typed `FakeOpencodeEventHub implements OpencodeEventHubLike`（按 sessionID / dir 派发录制的 SSE）；
 *   · `globalThis.fetch` stub（用真实 `Response` 应答会话控制面 HTTP）；
 *   · `electron.app.getPath('userData')` 指向临时目录（`CompatAudit` / `logger` 真实落盘）。
 * 全程不访问私有字段、不使用 `as never` / `as any`。
 * `EngineTestDriver` 自动覆盖 `TurnInvariantMonitor`、`foldMessages`、`toRemoteMessages`、
 * `ChangeTracker.settle`。同时把回合体事件投影与锁定的 `expected.json` 对齐。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '@shared/remote';
import type { EngineEvent, OpencodeCatalog, UnifiedMessage } from '@shared/types';
import {
  OpencodeAdapter,
  type OpencodeEventHubLike,
  type OpencodeServerHostLike,
} from '../../src/main/engine/opencode/OpencodeAdapter';
import type { OpencodeSseEvent } from '../../src/main/engine/opencode/OpencodeEventHub';
import { createEngineEventSource, EngineTestDriver } from '../helpers/engineCompatibility/driver';
import {
  assertRecordAllowed,
  assertBuildStreamProjection,
  inferDriverType,
  listScenarios,
  normalizeTokens,
  readExpected,
  readMeta,
  readWireFrames,
  snapshotMode,
  stableStringify,
  writeExpected,
} from './replay';
import {
  assertScenarioOutcome,
  backgroundLifecycleProblems,
} from '../../scripts/engine-recorders/observer.mjs';
const hoisted = vi.hoisted(() => {
  const nodePath = require('node:path') as typeof import('node:path');
  const nodeOs = require('node:os') as typeof import('node:os');
  const nodeFs = require('node:fs') as typeof import('node:fs');
  const userDataDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'cyberslots-opencode-replay-'));
  nodeFs.mkdirSync(nodePath.join(userDataDir, 'logs'), { recursive: true });
  return { userDataDir };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? hoisted.userDataDir : '/tmp'),
  },
}));

const EMPTY_CATALOG: OpencodeCatalog = {
  models: [],
  defaults: {},
  settled: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function cloneJsonObject(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

interface HttpCall {
  method: string;
  path: string;
}

interface ParsedOpencodeWire {
  baseUrl: string;
  sessionId: string;
  sessionGetBody: Record<string, unknown> | undefined;
  commandBody: Record<string, unknown> | undefined;
  sseEvents: OpencodeSseEvent[];
  turn1EndIndex: number;
  hasPermissionAsked: boolean;
}

function parseSseEnvelope(raw: unknown): OpencodeSseEvent | null {
  if (!isRecord(raw)) return null;
  // 录制格式：{ channel: 'ws', direction: 'in', payload: { type, data, ... } }
  if (raw.channel === 'ws' && raw.direction === 'in' && isRecord(raw.payload)) {
    const type = asString(raw.payload.type);
    if (!type) return null;
    const data = isRecord(raw.payload.data) ? raw.payload.data : {};
    return {
      id: asString(raw.payload.id),
      created: typeof raw.payload.created === 'number' ? raw.payload.created : undefined,
      type,
      data,
    };
  }
  // 早期纯 SSE 帧（todowrite）：{ type, data }
  if (!('channel' in raw)) {
    const type = asString(raw.type);
    if (!type) return null;
    const data = isRecord(raw.data) ? raw.data : {};
    return { type, data };
  }
  return null;
}

function parseOpencodeWire(frames: unknown[], fallbackCwd: string): ParsedOpencodeWire {
  let baseUrl = 'http://127.0.0.1:41199';
  let sessionId = '';
  let sessionGetBody: Record<string, unknown> | undefined;
  let commandBody: Record<string, unknown> | undefined;
  const sseEvents: OpencodeSseEvent[] = [];

  for (const frame of frames) {
    if (!isRecord(frame)) continue;
    if (frame.channel === 'http' && isRecord(frame.payload)) {
      const urlStr = asString(frame.payload.url);
      if (urlStr) {
        try {
          baseUrl = new URL(urlStr).origin;
        } catch {
          // 保留默认 origin
        }
      }
      if (frame.direction === 'in' && isRecord(frame.payload.body) && urlStr) {
        let pathname = '';
        try {
          pathname = new URL(urlStr).pathname;
        } catch {
          pathname = '';
        }
        if (pathname === '/api/session' && isRecord(frame.payload.body.data)) {
          sessionId ||= asString(frame.payload.body.data.id) ?? '';
        } else if (pathname === '/api/command') {
          commandBody ??= frame.payload.body;
        } else if (/^\/api\/session\/[^/]+$/.test(pathname)) {
          sessionGetBody ??= frame.payload.body;
        }
      }
      continue;
    }
    const sse = parseSseEnvelope(frame);
    if (!sse) continue;
    sseEvents.push(sse);
    if (!sessionId && isRecord(sse.data)) {
      const sid = asString(sse.data.sessionID);
      if (sid && sse.type !== 'session.created') sessionId = sid;
    }
  }

  if (!sessionId) sessionId = 'ses_opencode_replay';

  // 确保 GET /api/session/:id 回应里 location.directory 与测试 cwd 一致
  const normalizedGetBody = sessionGetBody ? cloneJsonObject(sessionGetBody) : { data: { id: sessionId } };
  const dataObj = isRecord(normalizedGetBody.data) ? cloneJsonObject(normalizedGetBody.data) : { id: sessionId };
  dataObj.location = { directory: fallbackCwd };
  normalizedGetBody.data = dataObj;

  let turn1EndIndex = -1;
  let hasPermissionAsked = false;
  for (let i = 0; i < sseEvents.length; i += 1) {
    const evt = sseEvents[i];
    if (evt.type === 'permission.asked') hasPermissionAsked = true;
    const evtSid = isRecord(evt.data) ? asString(evt.data.sessionID) : undefined;
    if (
      turn1EndIndex < 0 &&
      (evtSid === undefined || evtSid === sessionId) &&
      (evt.type === 'session.execution.succeeded' ||
        evt.type === 'session.execution.failed' ||
        evt.type === 'session.execution.interrupted')
    ) {
      turn1EndIndex = i;
    }
  }

  return {
    baseUrl,
    sessionId,
    sessionGetBody: normalizedGetBody,
    commandBody,
    sseEvents,
    turn1EndIndex,
    hasPermissionAsked,
  };
}

class FakeOpencodeServerHost implements OpencodeServerHostLike {
  readonly gen = 1;
  private readonly exitListeners = new Set<() => void>();

  constructor(private readonly baseUrl: string) {}

  get url(): string {
    return this.baseUrl;
  }

  headers(directory?: string): Record<string, string> {
    const out: Record<string, string> = { Authorization: 'Basic fake-replay' };
    if (directory) out['x-opencode-directory'] = directory;
    return out;
  }

  onExit(cb: () => void): () => void {
    this.exitListeners.add(cb);
    return () => this.exitListeners.delete(cb);
  }

  async ensure(): Promise<string> {
    return this.baseUrl;
  }

  async getCatalog(): Promise<OpencodeCatalog> {
    return EMPTY_CATALOG;
  }

  stop(): void {
    // 进程桩无需真实 kill
  }
}

class FakeOpencodeEventHub implements OpencodeEventHubLike {
  private readonly sessionListeners = new Map<string, Set<(evt: OpencodeSseEvent) => void>>();
  private readonly dirListeners = new Map<string, Set<(evt: OpencodeSseEvent) => void>>();

  subscribe(_dir: string, sessionId: string, cb: (evt: OpencodeSseEvent) => void): () => void {
    const set = this.sessionListeners.get(sessionId) ?? new Set();
    set.add(cb);
    this.sessionListeners.set(sessionId, set);
    return () => {
      set.delete(cb);
      if (set.size === 0) this.sessionListeners.delete(sessionId);
    };
  }

  subscribeDirectory(dir: string, cb: (evt: OpencodeSseEvent) => void): () => void {
    const set = this.dirListeners.get(dir) ?? new Set();
    set.add(cb);
    this.dirListeners.set(dir, set);
    return () => {
      set.delete(cb);
      if (set.size === 0) this.dirListeners.delete(dir);
    };
  }

  dispatch(evt: OpencodeSseEvent, defaultSessionId: string): void {
    const targetSessionId = isRecord(evt.data) ? asString(evt.data.sessionID) : undefined;
    // 子会话创建事件在生产 hub 中投递给目录级监听（由父会话按 parentID 过滤）
    if (
      evt.type === 'session.created' ||
      evt.type === 'command.updated' ||
      evt.type === 'model.updated' ||
      evt.type === 'provider.updated'
    ) {
      for (const listeners of this.dirListeners.values()) {
        for (const cb of [...listeners]) cb(evt);
      }
      if (evt.type === 'session.created' && targetSessionId && targetSessionId !== defaultSessionId) {
        for (const cb of [...(this.sessionListeners.get(targetSessionId) ?? [])]) cb(evt);
      }
      return;
    }
    const sid = targetSessionId ?? defaultSessionId;
    for (const cb of [...(this.sessionListeners.get(sid) ?? [])]) cb(evt);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: status === 204 ? {} : { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function stripTurn1DurationMs(event: EngineEvent, turnId: number): EngineEvent {
  if (event.type === 'turn.ended' && event.turnId === turnId && 'durationMs' in event) {
    const { durationMs: _dropped, ...rest } = event;
    return rest;
  }
  if (event.type === 'turn.started' && 'origin' in event) {
    const { origin: _origin, ...rest } = event;
    return rest;
  }
  return event;
}

interface ReplayResult {
  projectedForExpected: EngineEvent[];
  allEvents: EngineEvent[];
  httpCalls: HttpCall[];
  violations: ReturnType<EngineTestDriver['finalize']>['violations'];
  messageCount: number;
  remoteMessageCount: number;
  messages: UnifiedMessage[];
  remoteMessages: RemoteMessage[];
}

async function runOpencodeScenario(scenario: string, cwd: string): Promise<ReplayResult> {
  // 冻结回放期间的 Date.now()，消除同步 dispatch SSE 时 CPU 偶发 ≥1ms 抖动导致
  // addChildStepUsage() 随机触发/省略 usage.subagent-duration 与 subagentGenMs 的非确定性。
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_796_285_800_000);
  try {
    const frames = readWireFrames({ engine: 'opencode', scenario });
    const parsed = parseOpencodeWire(frames, cwd);
    const httpCalls: HttpCall[] = [];
    let resolvePromptHttp: (() => void) | undefined;
    const promptHttpPromise = new Promise<void>((resolve) => {
      resolvePromptHttp = resolve;
    });

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(urlStr).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      httpCalls.push({ method, path: pathname });

      if (pathname === '/api/session' && method === 'POST') {
        return jsonResponse({ data: { id: parsed.sessionId, location: { directory: cwd } } });
      }
      if (pathname === '/api/command') {
        return jsonResponse(parsed.commandBody ?? { data: [] });
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(pathname) && method === 'POST') {
        resolvePromptHttp?.();
        resolvePromptHttp = undefined;
        return jsonResponse({ data: { id: 'msg_replay_prompt' } });
      }
      if (/^\/api\/session\/[^/]+\/interrupt$/.test(pathname) && method === 'POST') {
        return jsonResponse({ interrupted: true });
      }
      if (/^\/api\/session\/[^/]+\/compact$/.test(pathname) && method === 'POST') {
        return jsonResponse({ data: { id: 'msg_replay_compact' } });
      }
      if (/^\/api\/session\/[^/]+\/permission\/[^/]+\/reply$/.test(pathname) && method === 'POST') {
        return jsonResponse(null, 204);
      }
      if (/^\/api\/session\/[^/]+\/form\/[^/]+\/reply$/.test(pathname) && method === 'POST') {
        return jsonResponse(null, 204);
      }
      if (/^\/api\/session\/[^/]+$/.test(pathname) && method === 'PATCH') {
        return jsonResponse({ data: {} });
      }
      if (/^\/api\/session\/[^/]+$/.test(pathname) && method === 'DELETE') {
        return jsonResponse(null, 204);
      }
      if (/^\/api\/session\/[^/]+$/.test(pathname) && method === 'GET') {
        return jsonResponse(parsed.sessionGetBody ?? { data: { id: parsed.sessionId, location: { directory: cwd } } });
      }
      if (/^\/api\/session\/[^/]+\/message$/.test(pathname) && method === 'GET') {
        return jsonResponse({ data: [] });
      }
      return jsonResponse({ data: {} });
    });

    const eventSource = createEngineEventSource();
    const captured: EngineEvent[] = [];
    const hubRef = new FakeOpencodeEventHub();
    const adapter = new OpencodeAdapter(
      { cwd, permissionMode: 'default', turnTimeoutMin: 0 },
      new FakeOpencodeServerHost(parsed.baseUrl),
      hubRef,
      (evt) => {
        captured.push(evt);
        eventSource.emit(evt);
      },
    );

    const driver = new EngineTestDriver({
      adapter,
      engine: 'opencode',
      sessionId: parsed.sessionId,
      cwd,
      eventSource,
    });

    await driver.start();
    await flushMicrotasks();

    const localPermissionAckIndices = new Set<number>();
    const turn1Promise = driver.prompt('replay scenario');
    await promptHttpPromise;
    await flushMicrotasks();

    const turn1EndIdx = parsed.turn1EndIndex >= 0 ? parsed.turn1EndIndex : parsed.sseEvents.length - 1;
    const turn1BodyStart = captured.length;
    let cancelCalled = false;

    for (let i = 0; i <= turn1EndIdx; i += 1) {
      const sse = parsed.sseEvents[i];
      const beforeLen = captured.length;
      hubRef.dispatch(sse, parsed.sessionId);

      if (scenario === 'cancel' && !cancelCalled && sse.type === 'session.step.streamed') {
        cancelCalled = true;
        await driver.cancel();
      }

      if (scenario === 'approval' && sse.type === 'permission.asked') {
        const reqEvt = captured
          .slice(beforeLen)
          .find((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');
        if (reqEvt) {
          const ackStart = captured.length;
          driver.answerPermission(reqEvt.requestId, 'once');
          for (let k = ackStart; k < captured.length; k += 1) {
            localPermissionAckIndices.add(k);
          }
        }
      }
    }

    await turn1Promise;
    await flushMicrotasks();

    // runTurn 的 finally 会在 turn1Promise 结束后发 session.status=idle（位于 Turn1 末尾）
    const turn1ExclusiveEnd =
      captured[captured.length - 1]?.type === 'session.status' &&
          (captured[captured.length - 1] as Extract<EngineEvent, { type: 'session.status' }>).status === 'idle'
        ? captured.length - 1
        : captured.length;

    const turn2Start = captured.length;
    for (let i = turn1EndIdx + 1; i < parsed.sseEvents.length; i += 1) {
      hubRef.dispatch(parsed.sseEvents[i], parsed.sessionId);
    }
    await flushMicrotasks();

    const projectedForExpected: EngineEvent[] = [];
    for (let i = turn1BodyStart; i < turn1ExclusiveEnd; i += 1) {
      if (localPermissionAckIndices.has(i)) continue;
      projectedForExpected.push(stripTurn1DurationMs(captured[i], 1));
    }
    for (let i = turn2Start; i < captured.length; i += 1) {
      projectedForExpected.push(stripTurn1DurationMs(captured[i], 1));
    }

    const preDisposeEvents = [...driver.events];
    await driver.dispose({ waitForSettle: true });
    await driver.settleChanges();
    const report = driver.finalize();

    return {
      projectedForExpected,
      allEvents: [...driver.events],
      preDisposeEvents,
      httpCalls,
      violations: report.violations,
      messageCount: driver.messages.length,
      remoteMessageCount: driver.remoteMessages.length,
      messages: [...driver.messages],
      remoteMessages: [...driver.remoteMessages],
    };
  } finally {
    nowSpy.mockRestore();
  }
}

describe('opencode snapshot replay (adapter + EngineTestDriver)', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cyberslots-oc-cwd-'));
  const scenarios = listScenarios('opencode');

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(hoisted.userDataDir, { recursive: true, force: true });
  });

  it('discovers all 14 opencode baseline scenarios with adapter-equivalent driverType', () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(14);
    for (const scenario of scenarios) {
      const meta = readMeta({ engine: 'opencode', scenario });
      expect(inferDriverType(meta)).toBe(
        scenario === 'basic-turn' ? 'production-composition' : 'adapter',
      );
    }
  });

  for (const scenario of scenarios) {
    it(`${scenario} matches expected events and passes EngineTestDriver invariants`, async () => {
      const result = await runOpencodeScenario(scenario, cwd);
      expect(result.violations).toEqual([]);
      expect(result.allEvents.length).toBeGreaterThan(0);

      expect(result.messageCount).toBeGreaterThan(0);
      expect(result.remoteMessageCount).toBeGreaterThan(0);
      expect(result.messages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      expect(result.remoteMessages.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      assertBuildStreamProjection(result.messages, result.remoteMessages, `opencode/${scenario}`);
      if (scenario === 'todowrite') {
        expect(
          result.allEvents.some((e) => e.type === 'plan.update' && e.entries.length > 0),
          'todowrite scenario must emit non-empty plan.update',
        ).toBe(true);
      }

      if (scenario === 'approval') {
        expect(result.allEvents.some((e) => e.type === 'permission.resolved')).toBe(true);
        expect(
          result.httpCalls.some((c) => c.method === 'POST' && /^\/api\/session\/[^/]+\/permission\/[^/]+\/reply$/.test(c.path)),
        ).toBe(true);
      }
      if (scenario === 'cancel') {
        expect(
          result.httpCalls.some((c) => c.method === 'POST' && /^\/api\/session\/[^/]+\/interrupt$/.test(c.path)),
        ).toBe(true);
      }
      if (scenario === 'shell-error') {
        expect(
          result.allEvents.some(
            (e) => e.type === 'tool.upsert' && e.toolKind === 'execute' && (e.status === 'failed' || e.status === 'canceled'),
          ),
        ).toBe(true);
      }

      const mode = snapshotMode();
      assertRecordAllowed(mode);
      if (scenario === 'background') {
        const startedCount = result.preDisposeEvents.filter((e) => e.type === 'turn.started').length;
        if (mode === 'eval' || startedCount > 1) {
          const activeBg = result.preDisposeEvents.filter(
            (e) => e.type === 'background.task.upsert' || (e.type === 'background.status' && e.alive > 0),
          );
          assertScenarioOutcome('background', {
            scenario: 'background',
            errors: 0,
            answerErrors: [],
            backgroundTasks: activeBg.length,
            backgroundActive: activeBg.length > 0 ? 1 : 0,
            lifecycleEvents: result.preDisposeEvents,
          }, cwd, 'opencode');
        } else {
          expect(backgroundLifecycleProblems('dispatch-pending', result.preDisposeEvents)).toEqual([]);
        }
      }
      const projected = normalizeTokens(result.projectedForExpected);
      if (mode === 'refresh') {
        writeExpected({ engine: 'opencode', scenario }, projected);
        return;
      }
      if (mode !== 'eval') {
        const actual = stableStringify(projected);
        const expected = stableStringify(readExpected({ engine: 'opencode', scenario }));
        expect(actual).toBe(expected);
      }
    });
  }

  it('resume session option probes existing session via GET /api/session/:id without POST /api/session', async () => {
    const httpCalls: HttpCall[] = [];
    const targetId = 'ses_resume_probe';
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(urlStr).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      httpCalls.push({ method, path: pathname });
      if (pathname === `/api/session/${targetId}` && method === 'GET') {
        return jsonResponse({ data: { id: targetId, location: { directory: cwd } } });
      }
      if (pathname === `/api/session/${targetId}` && method === 'DELETE') {
        return jsonResponse(null, 204);
      }
      if (pathname === `/api/session/${targetId}/message` && method === 'GET') {
        return jsonResponse({ data: [] });
      }
      if (pathname === '/api/command') return jsonResponse({ data: [] });
      return jsonResponse({ data: {} });
    });

    const source = createEngineEventSource();
    const adapter = new OpencodeAdapter(
      { cwd, resumeSessionId: targetId, permissionMode: 'default', turnTimeoutMin: 0 },
      new FakeOpencodeServerHost('http://127.0.0.1:41199'),
      new FakeOpencodeEventHub(),
      source.emit,
    );
    const driver = new EngineTestDriver({
      adapter,
      engine: 'opencode',
      sessionId: targetId,
      cwd,
      eventSource: source,
    });

    const started = await driver.start();
    expect(started.engineSessionId).toBe(targetId);
    expect(httpCalls.some((c) => c.method === 'POST' && c.path === '/api/session')).toBe(false);
    expect(httpCalls.some((c) => c.method === 'GET' && c.path === `/api/session/${targetId}`)).toBe(true);

    await driver.dispose({ waitForSettle: true });
    await driver.settleChanges();
    expect(driver.finalize().violations).toEqual([]);
  });
});
