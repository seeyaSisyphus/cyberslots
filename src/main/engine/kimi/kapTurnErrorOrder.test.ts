/**
 * 端到端回归测试：Kimi KAP 回合失败错误事件序 + TurnOrdering + SessionManager 消息落库。
 *
 * 覆盖真实故障链路：
 *  1. 上游 `kimi-code` 失败时先推 `turn.ended(outcome:'failed', error)`、再推重复的 `notice(level:'error')`；
 *     适配器必须在 `turn.ended` 之前发射 `error`，不得在退休回合后再发导致被 `TurnOrdering` 丢弃。
 *  2. 紧跟 `turn.ended` 的同文 `notice(level:'error')` 必须被去重，不重复产卡也不触发
 *     `retired turn event dropped` 警告。
 *  3. 回合已退休后到达的独立 `notice(level:'error')`（无所属回合）不借用已退休 `turnId`，能够顺利到达订阅方与消息库。
 *  4. 同一 live 会话随后再起下一回合再次命中相同 429 配额错误时，去重缓存在新主回合启动时清零，错误继续透出。
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { log } from '../../log/logger';
import { KimiKapAdapter, type KapServerHostLike } from './KimiKapAdapter';
import {
  createFakeKimiSession,
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'kap-turn-error-order-'));
  dirs.push(state.dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Kimi KAP 错误事件先于 turn.ended 透出（全链路）', () => {
  it('失败回合在 turn.ended 前送达 quotaExhausted 错误、不触发自动重试、去重尾随 notice、独立 post-turn notice 不丢、同会话下轮仍透出', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const { sm } = createTestSessionManager(state.dir, {
      errorRetry: {
        enabled: true,
        maxAttempts: 5,
        initialDelayMs: 5_000,
        maxDelayMs: 300_000,
        jitterRatio: 0,
      },
    });
    const sid = 'child-kimi-1';
    const meta = makeTestSessionMeta(sid, 'kimi', {
      chatMode: 'chat',
      modelId: 'kimi-k3.1-pro',
      createdAt: 1,
      updatedAt: 1,
    });
    const fake = createFakeKimiSession({ sessionId: 'kap-sess-1', cwd: state.dir });
    sessionManagerSeam(sm).sessions.set(
      sid,
      createTestLiveSession(meta, { adapter: fake.adapter, adapterLastUsedAt: Date.now() }),
    );

    const delivered: EngineEvent[] = [];
    let lastError: string | undefined;
    const unsub = sm.subscribe(sid, (event) => {
      delivered.push(event);
      if (event.type === 'error') {
        lastError = event.message;
      }
    });

    await fake.start();
    fake.events.length = 0;

    let forwarded = 0;
    const drainToSessionManager = (): void => {
      while (forwarded < fake.events.length) {
        sessionManagerSeam(sm).onEngineEvent(sid, fake.events[forwarded++]!);
      }
    };

    const quotaMsg = "You've reached your monthly usage limit.";
    const now = new Date().toISOString();

    // 回合 1：prompt 在飞期间，上游先发 turn.ended(failed)，紧接着补发一条同文 error notice。
    const prompt1 = fake.adapter.prompt('Run subagent review');
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.method === 'POST' && c.path.includes('/prompts'))).toBe(true);
    });

    await fake.pushTurnStarted({
      turn_id: 't_1',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await fake.pushItemStarted('t_1', {
      type: 'user_message',
      item_id: 'um-1',
      status: 'ended',
      created_at: now,
      prompt_ids: ['prompt-1'],
      placement: 'opener',
      origin: { kind: 'user' },
      text: 'Run subagent review',
    });
    await fake.pushTurnEnded({
      turn_id: 't_1',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'failed',
      started_at: now,
      ended_at: now,
      steps: [],
      error: {
        code: 'provider.api_error',
        name: 'APIProviderQuotaExhaustedError',
        status_code: 429,
        retryable: false,
        message: quotaMsg,
      },
    });
    await prompt1;

    await fake.pushConv({
      type: 'notice',
      session_id: 'kap-sess-1',
      agent_id: 'main',
      event_created_at: now,
      level: 'error',
      code: 'provider.api_error',
      title: quotaMsg,
      detail: JSON.stringify({
        name: 'APIProviderQuotaExhaustedError',
        retryable: false,
        details: { statusCode: 429 },
      }),
    });

    drainToSessionManager();

    const firstErrIdx = delivered.findIndex((e) => e.type === 'error');
    const firstEndedIdx = delivered.findIndex((e) => e.type === 'turn.ended');
    expect(firstErrIdx).toBeGreaterThan(-1);
    expect(firstEndedIdx).toBeGreaterThan(firstErrIdx);
    expect(delivered[firstErrIdx]).toMatchObject({
      type: 'error',
      source: 'provider',
      quotaExhausted: true,
      status: 429,
      transient: false,
      message: quotaMsg,
    });
    expect(delivered[firstEndedIdx]).toMatchObject({
      type: 'turn.ended',
      stopReason: 'error',
      quotaExhausted: true,
    });
    expect(delivered.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(lastError).toBe(quotaMsg);

    // 独立 post-turn notice（不同错误文案）在回合已退休后到达，也不得借用已退休 turnId 被丢弃。
    const postTurnMsg = 'Upstream socket dropped after turn';
    await fake.pushConv({
      type: 'notice',
      session_id: 'kap-sess-1',
      agent_id: 'main',
      event_created_at: now,
      level: 'error',
      code: 'provider.connection_error',
      title: postTurnMsg,
    });
    drainToSessionManager();

    const errorsAfterPostTurn = delivered.filter((e) => e.type === 'error');
    expect(errorsAfterPostTurn).toHaveLength(2);
    expect(errorsAfterPostTurn[1]).toMatchObject({
      type: 'error',
      source: 'provider',
      message: postTurnMsg,
    });
    expect(errorsAfterPostTurn[1]?.turnId).toBeUndefined();

    // 回合 2：同一会话下一回合再次命中相同 429 配额错误，不得被上一轮去重缓存吞掉。
    const prompt2 = fake.adapter.prompt('Retry subagent review');
    await vi.waitFor(() => {
      expect(fake.calls.filter((c) => c.method === 'POST' && c.path.includes('/prompts'))).toHaveLength(2);
    });

    await fake.pushTurnStarted({
      turn_id: 't_2',
      ordinal: 2,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await fake.pushItemStarted('t_2', {
      type: 'user_message',
      item_id: 'um-2',
      status: 'ended',
      created_at: now,
      prompt_ids: ['prompt-2'],
      placement: 'opener',
      origin: { kind: 'user' },
      text: 'Retry subagent review',
    });
    await fake.pushTurnEnded({
      turn_id: 't_2',
      ordinal: 2,
      kind: 'agent',
      status: 'ended',
      outcome: 'failed',
      started_at: now,
      ended_at: now,
      steps: [],
      error: {
        code: 'provider.api_error',
        name: 'APIProviderQuotaExhaustedError',
        status_code: 429,
        retryable: false,
        message: quotaMsg,
      },
    });
    await prompt2;
    drainToSessionManager();

    const errorsAfterRetryTurn = delivered.filter((e) => e.type === 'error');
    const lastErrIdx = delivered.map((e) => e.type).lastIndexOf('error');
    const lastEndedIdx = delivered.map((e) => e.type).lastIndexOf('turn.ended');
    expect(errorsAfterRetryTurn).toHaveLength(3);
    expect(lastEndedIdx).toBeGreaterThan(lastErrIdx);
    expect(errorsAfterRetryTurn[2]).toMatchObject({
      type: 'error',
      source: 'provider',
      quotaExhausted: true,
      status: 429,
      message: quotaMsg,
    });

    const retiredDropWarns = warnSpy.mock.calls.filter(
      (call) => typeof call[1] === 'string' && call[1].includes('retired turn event dropped'),
    );
    expect(retiredDropWarns).toHaveLength(0);

    const storedErrors = sessionManagerSeam(sm)
      .messageStore.get(sid)
      .filter((m) => m.kind === 'error');
    expect(storedErrors.map((m) => m.message)).toEqual([quotaMsg, postTurnMsg, quotaMsg]);
    expect(sm.retryChainFor(sid)?.get()).toBeUndefined();

    unsub();
    await fake.dispose();
  });

  it('skill: 激活回合配额失败时 error 先于 turn.ended 到达且 turn.ended 保留 quotaExhausted=true', async () => {
    const { sm } = createTestSessionManager(state.dir);
    const sid = 'child-kimi-skill';
    const meta = makeTestSessionMeta(sid, 'kimi', {
      chatMode: 'chat',
      modelId: 'kimi-k3.1-pro',
      createdAt: 1,
      updatedAt: 1,
    });
    const fake = createFakeKimiSession({
      sessionId: 'kap-sess-skill',
      cwd: state.dir,
      onRest: (method, path) =>
        method === 'GET' && path === '/sessions/kap-sess-skill/skills'
          ? { skills: [{ name: 'demo', description: 'Demo skill' }] }
          : undefined,
    });
    sessionManagerSeam(sm).sessions.set(
      sid,
      createTestLiveSession(meta, { adapter: fake.adapter, adapterLastUsedAt: Date.now() }),
    );

    const delivered: EngineEvent[] = [];
    const unsub = sm.subscribe(sid, (event) => delivered.push(event));

    await fake.start();
    fake.events.length = 0;

    let forwarded = 0;
    const drain = (): void => {
      while (forwarded < fake.events.length) {
        sessionManagerSeam(sm).onEngineEvent(sid, fake.events[forwarded++]!);
      }
    };

    const quotaMsg = "You've reached your monthly usage limit.";
    const now = new Date().toISOString();
    const skillPrompt = fake.adapter.prompt('/skill:demo');
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.path.includes('/skills/demo:activate'))).toBe(true);
    });

    await fake.pushTurnStarted({
      turn_id: 't_skill_1',
      ordinal: 1,
      kind: 'agent',
      status: 'running',
      started_at: now,
      steps: [],
    });
    await fake.pushTurnEnded({
      turn_id: 't_skill_1',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'failed',
      started_at: now,
      ended_at: now,
      steps: [],
      error: {
        code: 'provider.api_error',
        name: 'APIProviderQuotaExhaustedError',
        status_code: 429,
        retryable: false,
        message: quotaMsg,
      },
    });
    await skillPrompt;
    drain();

    const errIdx = delivered.findIndex((e) => e.type === 'error');
    const endedIdx = delivered.findIndex((e) => e.type === 'turn.ended');
    expect(errIdx).toBeGreaterThan(-1);
    expect(endedIdx).toBeGreaterThan(errIdx);
    expect(delivered[errIdx]).toMatchObject({
      type: 'error',
      source: 'provider',
      quotaExhausted: true,
      status: 429,
      message: quotaMsg,
    });
    expect(delivered[endedIdx]).toMatchObject({
      type: 'turn.ended',
      stopReason: 'error',
      quotaExhausted: true,
    });
    const storedErrors = sessionManagerSeam(sm)
      .messageStore.get(sid)
      .filter((m) => m.kind === 'error');
    expect(storedErrors.map((m) => m.message)).toEqual([quotaMsg]);
    expect(sm.retryChainFor(sid)?.get()).toBeUndefined();

    unsub();
    await fake.dispose();
  });

  it('skill: 激活回合丢失 turn.started 时 turn.ended 仍绑定并先发 error 再发 quotaExhausted=true', async () => {
    const { sm } = createTestSessionManager(state.dir);
    const sid = 'child-kimi-skill-drop';
    const meta = makeTestSessionMeta(sid, 'kimi', {
      chatMode: 'chat',
      modelId: 'kimi-k3.1-pro',
      createdAt: 1,
      updatedAt: 1,
    });
    const fake = createFakeKimiSession({
      sessionId: 'kap-sess-skill-drop',
      cwd: state.dir,
      onRest: (method, path) => {
        if (method === 'GET' && path === '/sessions/kap-sess-skill-drop/skills') {
          return { skills: [{ name: 'demo', description: 'Demo skill' }] };
        }
        return undefined;
      },
    });
    sessionManagerSeam(sm).sessions.set(
      sid,
      createTestLiveSession(meta, { adapter: fake.adapter, adapterLastUsedAt: Date.now() }),
    );

    const delivered: EngineEvent[] = [];
    const unsub = sm.subscribe(sid, (event) => delivered.push(event));
    await fake.start();
    fake.events.length = 0;

    let forwarded = 0;
    const drain = (): void => {
      while (forwarded < fake.events.length) {
        sessionManagerSeam(sm).onEngineEvent(sid, fake.events[forwarded++]!);
      }
    };

    const quotaMsg = "You've reached your monthly usage limit.";
    const now = new Date().toISOString();
    const skillPrompt = fake.adapter.prompt('/skill:demo');
    await vi.waitFor(() => {
      expect(fake.calls.some((c) => c.path.includes('/skills/demo:activate'))).toBe(true);
    });

    // turn.started 丢帧，仅收到 post-attach turn.ended(failed, quotaExhausted)
    await fake.pushTurnEnded({
      turn_id: 't_skill_drop',
      ordinal: 1,
      kind: 'agent',
      status: 'ended',
      outcome: 'failed',
      started_at: now,
      ended_at: now,
      steps: [],
      error: {
        code: 'provider.api_error',
        name: 'APIProviderQuotaExhaustedError',
        status_code: 429,
        retryable: false,
        message: quotaMsg,
      },
    });
    await skillPrompt;
    drain();

    const endedEvents = delivered.filter((e) => e.type === 'turn.ended');
    expect(endedEvents).toHaveLength(1);
    expect(endedEvents[0]).toMatchObject({
      type: 'turn.ended',
      stopReason: 'error',
      quotaExhausted: true,
    });
    const errIdx = delivered.findIndex((e) => e.type === 'error' && e.message === quotaMsg);
    const endedIdx = delivered.findIndex((e) => e.type === 'turn.ended');
    expect(errIdx).toBeGreaterThan(-1);
    expect(endedIdx).toBeGreaterThan(errIdx);
    expect(sm.retryChainFor(sid)?.get()).toBeUndefined();

    unsub();
    await fake.dispose();
  });

  it('skill: :activate HTTP 在 turn.ended(quotaExhausted) 后失败抛错时 catch 分支仍保留 quotaExhausted=true', async () => {
    const events: EngineEvent[] = [];
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1,
      send(raw: string): void {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.type === 'subscribe') {
          queueMicrotask(() => {
            ws.pushJson({ type: 'response', request_id: String(parsed.request_id ?? ''), code: 0, msg: 'ok' });
          });
        }
      },
      close(): void {
        ws.readyState = 3;
        ws.emit('close');
      },
      pushJson(frame: unknown): void {
        ws.emit('message', JSON.stringify(frame));
      },
    });
    let rejectActivate: ((err: Error) => void) | undefined;
    const sessionId = 'kap-sess-skill-catch';

    const host: KapServerHostLike = {
      ensure: async () => ({ origin: 'http://127.0.0.1:1', token: 'fake-token', gen: 1 }),
      fetchServerMeta: async () => ({ serverVersion: '2.7.2', capabilities: {}, fetchedAt: Date.now() }),
      fetchModelCatalog: async () => [],
      stop: () => undefined,
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const path = url.pathname.replace(/^\/api\/v1/, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && path.includes('/skills/demo:activate')) {
        return new Promise<Response>((_, reject) => {
          rejectActivate = reject;
        });
      }
      const data =
        method === 'POST' && path === '/sessions'
          ? { id: sessionId }
          : method === 'GET' && path === `/sessions/${sessionId}`
            ? { id: sessionId, agent_config: { model: 'kimi-fake-1', permission_mode: 'manual', plan_mode: false } }
            : method === 'GET' && path === `/sessions/${sessionId}/skills`
              ? { skills: [{ name: 'demo', description: 'Demo skill' }] }
              : method === 'GET' && path.endsWith('/turns')
                ? { turns: [], has_more: false }
                : {};
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const adapter = new KimiKapAdapter(
      {
        cwd: state.dir,
        turnTimeoutMin: 0,
        host,
        fetchImpl,
        createWebSocket: () => {
          queueMicrotask(() => ws.emit('open'));
          return ws;
        },
      },
      (e) => events.push(e),
    );

    await adapter.start();
    events.length = 0;

    const now = new Date().toISOString();
    const skillPrompt = adapter.prompt('/skill:demo');
    await vi.waitFor(() => {
      expect(rejectActivate).toBeTypeOf('function');
    });

    ws.pushJson({
      type: 'turn.started',
      session_id: sessionId,
      agent_id: 'main',
      event_created_at: now,
      turn: { turn_id: 't_skill_catch', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] },
    });
    ws.pushJson({
      type: 'turn.ended',
      session_id: sessionId,
      agent_id: 'main',
      event_created_at: now,
      turn: {
        turn_id: 't_skill_catch',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        outcome: 'failed',
        started_at: now,
        ended_at: now,
        steps: [],
        error: {
          code: 'provider.api_error',
          name: 'APIProviderQuotaExhaustedError',
          status_code: 429,
          retryable: false,
          message: "You've reached your monthly usage limit.",
        },
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    rejectActivate!(new Error('activate transport closed'));
    await skillPrompt;

    const ended = events.filter((e) => e.type === 'turn.ended');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      type: 'turn.ended',
      stopReason: 'error',
      quotaExhausted: true,
    });
    const errIdx = events.findIndex((e) => e.type === 'error' && e.quotaExhausted === true);
    const endedIdx = events.findIndex((e) => e.type === 'turn.ended');
    expect(errIdx).toBeGreaterThan(-1);
    expect(endedIdx).toBeGreaterThan(errIdx);

    await adapter.dispose();
  });
});
