import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userData,
    getVersion: () => 'test',
    isPackaged: false,
  },
}));

import { initLogger } from '../../log/logger';
import { KapApiError } from './kapCommon';
import { KAP_INLINE_BUDGET } from './kapAttachments';
import {
  buildKapSteerContentKey,
  buildKapSteerPromptId,
  classifyKapPutSteerResponse,
  isKapOutcomeUnknownError,
  isKapPutSteerUnsupportedError,
  KAP_PROMPT_ID_CONFLICT,
  KAP_PROMPT_ID_PATTERN,
} from './kapSteerSubmit';
import { KimiKapAdapter, type KimiKapAdapterOptions } from './KimiKapAdapter';
import type { EngineEvent } from '@shared/types';
import { createFakeKimiSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';

type Json = Record<string, unknown>;

/** 直调适配器私有事件入口（驱动 prompt.aborted 时序）；走 Reflect 避免新增私有旁路基线身份。 */
function emitAdapterEvent(adapter: KimiKapAdapter, type: string, payload: Json): void {
  const onEvent = Reflect.get(adapter, 'onEvent') as (this: KimiKapAdapter, type: string, p: Json) => void;
  onEvent.call(adapter, type, payload);
}

const roots: string[] = [];

function errResponse(status: number, code: number, msg: string): Response {
  return new Response(JSON.stringify({ code, msg, request_id: 'req-err' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function okResponse(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, msg: 'ok', data, request_id: 'req-ok' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function extractPutPromptId(path: string): string {
  const m = /\/prompts\/([^/]+)$/.exec(path);
  return m?.[1] ?? '';
}

class InMemoryWs {
  readyState = 1;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, fn: (...args: unknown[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(fn);
    this.listeners.set(event, arr);
    return this;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(...args);
  }

  send(raw: string): void {
    const frame = JSON.parse(raw) as Json;
    if (frame.type === 'subscribe') {
      queueMicrotask(() => {
        this.emit(
          'message',
          JSON.stringify({ type: 'response', request_id: String(frame.request_id ?? ''), code: 0, msg: 'ok' }),
        );
      });
    }
  }

  pushJson(frame: unknown): void {
    this.emit('message', JSON.stringify(frame));
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', 1000, Buffer.from(''));
  }

  terminate(): void {
    this.close();
  }
}

async function createHttpAdapter(
  handler: (method: string, path: string, body?: Json) => Response | Promise<Response>,
) {
  const sessionId = 'sess-put-1';
  const calls: Array<{ method: string; path: string; body?: Json }> = [];
  const events: EngineEvent[] = [];
  let ws: InMemoryWs | undefined;
  let promptCounter = 0;

  const opts: KimiKapAdapterOptions = {
    cwd: state.userData,
    turnTimeoutMin: 0,
    host: {
      ensure: async () => ({ origin: 'http://127.0.0.1:1', token: 'tok', gen: 1 }),
      fetchServerMeta: async () => ({ serverVersion: '2.10.1', capabilities: {}, fetchedAt: Date.now() }),
      fetchModelCatalog: async () => [
        { model: 'kimi-test', provider: 'fake', displayName: 'Kimi Test', maxContextSize: 128_000 },
      ],
      stop: () => undefined,
    } as KimiKapAdapterOptions['host'],
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const path = url.pathname.replace(/^\/api\/v1/, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : undefined;
      calls.push({ method, path, body });
      const custom = await handler(method, path, body);
      if (custom.status !== 204) return custom;
      if (method === 'POST' && path === '/sessions') return okResponse({ id: sessionId });
      if (method === 'GET' && path === `/sessions/${sessionId}`) {
        return okResponse({
          id: sessionId,
          agent_config: { model: 'kimi-test', permission_mode: 'manual', plan_mode: false },
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            context_tokens: 0,
            context_limit: 0,
          },
        });
      }
      if (method === 'GET' && path === `/sessions/${sessionId}/skills`) return okResponse({ skills: [] });
      if (method === 'GET' && path === `/sessions/${sessionId}/goal`) return okResponse(null);
      if (method === 'GET' && path.endsWith('/turns')) return okResponse({ turns: [], has_more: false });
      if (method === 'POST' && path === `/sessions/${sessionId}/prompts`) {
        promptCounter += 1;
        return okResponse({ prompt_id: `legacy-${promptCounter}`, status: promptCounter === 1 ? 'running' : 'queued' });
      }
      return okResponse({});
    }) as typeof fetch,
    createWebSocket: () => {
      ws = new InMemoryWs();
      queueMicrotask(() => ws?.emit('open'));
      return ws;
    },
  };

  const adapter = new KimiKapAdapter(opts, (e) => events.push(e));
  await adapter.start();
  events.length = 0;
  calls.length = 0;

  const pushFrame = async (frame: Json): Promise<void> => {
    ws!.pushJson({ session_id: sessionId, agent_id: 'main', event_created_at: new Date().toISOString(), ...frame });
    await new Promise<void>((r) => setImmediate(r));
  };

  return {
    sessionId,
    adapter,
    events,
    calls,
    pushFrame,
    dispose: () => adapter.dispose(),
  };
}

const pass = (): Response => new Response(null, { status: 204 });

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'cs-kimi-put-steer-'));
  roots.push(root);
  state.userData = join(root, 'userData');
  mkdirSync(join(state.userData, 'logs'), { recursive: true });
  initLogger();
});

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('kapSteerSubmit pure helpers', () => {
  it('buildKapSteerPromptId 满足 schema、同 attemptId 稳定、新 attemptId/改稿/特殊字符不碰撞', () => {
    const a1 = buildKapSteerPromptId('msg:1/a', '你好', ['/a.png'], 'deadbeef');
    const a2 = buildKapSteerPromptId('msg:1/a', '你好', ['/a.png'], 'deadbeef');
    const aRetryNext = buildKapSteerPromptId('msg:1/a', '你好', ['/a.png'], 'cafebabe');
    const aEdited = buildKapSteerPromptId('msg:1/a', '你好改稿', ['/a.png'], 'deadbeef');
    const b = buildKapSteerPromptId('msg_1_a', '你好', ['/a.png'], 'deadbeef');
    const longId = buildKapSteerPromptId('x'.repeat(200), 'body', undefined, '12345678');
    const anon = buildKapSteerPromptId();

    for (const id of [a1, aRetryNext, aEdited, b, longId, anon]) {
      expect(id).toMatch(KAP_PROMPT_ID_PATTERN);
    }
    expect(a1).toBe(a2);
    expect(a1).not.toBe(aRetryNext);
    expect(a1).not.toBe(aEdited);
    expect(a1).not.toBe(b);
  });

  it('buildKapSteerContentKey 感知同路径附件内容替换', () => {
    const file = join(state.userData, 'shot.png');
    writeFileSync(file, 'v1');
    const k1 = buildKapSteerContentKey('看图', [file]);
    writeFileSync(file, 'v2-longer-content');
    const k2 = buildKapSteerContentKey('看图', [file]);
    expect(k1).not.toBe(k2);
  });

  it('isKapPutSteerUnsupportedError 仅放行明确的 JSON 路由/字段不支持', () => {
    expect(isKapPutSteerUnsupportedError(new KapApiError(405, 'Method Not Allowed', 'PUT', '/p', 405))).toBe(true);
    expect(isKapPutSteerUnsupportedError(new KapApiError(404, 'Route PUT:/p not found', 'PUT', '/p', 404))).toBe(true);
    expect(
      isKapPutSteerUnsupportedError(new KapApiError(40401, 'fake KAP has no route for PUT /p', 'PUT', '/p', 404)),
    ).toBe(true);
    expect(
      isKapPutSteerUnsupportedError(new KapApiError(40001, 'Unrecognized key: "delivery"', 'PUT', '/p', 400)),
    ).toBe(true);
    expect(
      isKapPutSteerUnsupportedError(new KapApiError(40001, 'property "delivery" is not allowed', 'PUT', '/p', 400)),
    ).toBe(true);

    // 严禁把业务错误/代理 HTML 404/冲突/网络错误判为可降级
    expect(
      isKapPutSteerUnsupportedError(new KapApiError(404, 'HTTP 404（非 JSON 响应）', 'PUT', '/p', 404)),
    ).toBe(false);
    expect(isKapPutSteerUnsupportedError(new KapApiError(40401, 'session not found', 'PUT', '/p', 404))).toBe(false);
    expect(isKapPutSteerUnsupportedError(new KapApiError(40001, 'content must not be empty', 'PUT', '/p', 400))).toBe(false);
    expect(isKapPutSteerUnsupportedError(new KapApiError(40001, 'delivery note must not be blank', 'PUT', '/p', 400))).toBe(false);
    expect(isKapPutSteerUnsupportedError(new KapApiError(KAP_PROMPT_ID_CONFLICT, 'prompt_id conflict', 'PUT', '/p', 409))).toBe(false);
    expect(isKapPutSteerUnsupportedError(new KapApiError(40901, 'session busy', 'PUT', '/p', 409))).toBe(false);
    expect(isKapPutSteerUnsupportedError(new KapApiError(500, 'server error', 'PUT', '/p', 500))).toBe(false);
    expect(isKapPutSteerUnsupportedError(new TypeError('fetch failed'))).toBe(false);
  });

  it('isKapOutcomeUnknownError 只将网络/超时（含 408）/5xx 归为结果未知', () => {
    expect(isKapOutcomeUnknownError(new TypeError('fetch failed'))).toBe(true);
    expect(isKapOutcomeUnknownError(new KapApiError(408, 'request timeout', 'PUT', '/p', 408))).toBe(true);
    expect(isKapOutcomeUnknownError(new KapApiError(502, 'bad gateway', 'PUT', '/p', 502))).toBe(true);
    expect(isKapOutcomeUnknownError(new KapApiError(50001, 'boom', 'PUT', '/p', 400))).toBe(true);
    expect(isKapOutcomeUnknownError(new KapApiError(40001, 'invalid', 'PUT', '/p', 400))).toBe(false);
    expect(isKapOutcomeUnknownError(new KapApiError(40401, 'session not found', 'PUT', '/p', 404))).toBe(false);
    expect(isKapOutcomeUnknownError(new KapApiError(40901, 'busy', 'PUT', '/p', 409))).toBe(false);
  });

  it('classifyKapPutSteerResponse 不再对空 {}/null 返回降级，且兜底判 blocked/failed', () => {
    expect(classifyKapPutSteerResponse({}, 'c1')).toEqual({
      kind: 'accepted',
      promptId: 'c1',
      acceptedAs: 'unknown',
      status: '',
    });
    expect(classifyKapPutSteerResponse(null, 'c1')).toEqual({
      kind: 'accepted',
      promptId: 'c1',
      acceptedAs: 'unknown',
      status: '',
    });
    expect(classifyKapPutSteerResponse({ status: 'blocked' }, 'c1')).toEqual({
      kind: 'terminal-rejected',
      promptId: 'c1',
      status: 'blocked',
    });
    expect(classifyKapPutSteerResponse({ status: 'failed' }, 'c1')).toEqual({
      kind: 'terminal-rejected',
      promptId: 'c1',
      status: 'failed',
    });
    expect(classifyKapPutSteerResponse({ prompt_id: 's1', status: 'queued' }, 'c1')).toEqual({
      kind: 'legacy-admitted',
      promptId: 's1',
      status: 'queued',
    });
    expect(classifyKapPutSteerResponse({ prompt_id: 'c1', accepted_as: 'turn', status: 'running', turn_id: 't2' }, 'c1')).toEqual({
      kind: 'accepted',
      promptId: 'c1',
      acceptedAs: 'turn',
      status: 'running',
      turnId: 't2',
    });
  });
});

describe('KimiKapAdapter PUT /prompts/{id} steer 迁移与对抗性竞态', () => {
  it('accepted_as=steer/queue/turn 均不再补发 POST /prompts 或 prompts:steer', async () => {
    for (const acceptedAs of ['steer', 'queue', 'turn'] as const) {
      let capturedId = '';
      const rig = await createHttpAdapter((method, path) => {
        if (method === 'PUT' && path.includes('/prompts/')) {
          capturedId = extractPutPromptId(path);
          return okResponse({
            prompt_id: capturedId,
            status: acceptedAs === 'queue' ? 'queued' : 'running',
            accepted_as: acceptedAs,
            ...(acceptedAs === 'turn' ? { turn_id: 'turn-2' } : {}),
          });
        }
        return pass();
      });
      try {
        const turnTask = rig.adapter.prompt('main');
        await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
        rig.calls.length = 0;

        await expect(rig.adapter.steer(`msg-${acceptedAs}`, undefined, `m-${acceptedAs}`)).resolves.toBe(true);
        expect(capturedId).toMatch(KAP_PROMPT_ID_PATTERN);
        expect(rig.calls).toEqual([
          {
            method: 'PUT',
            path: `/sessions/sess-put-1/prompts/${capturedId}`,
            body: { content: [{ type: 'text', text: `msg-${acceptedAs}` }], delivery: 'steer' },
          },
        ]);

        const now = new Date().toISOString();
        await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
        await rig.pushFrame({
          type: 'item.ended',
          turn_id: 't1',
          item: { type: 'user_message', item_id: 'u1', status: 'ended', created_at: now, prompt_ids: ['legacy-1'], placement: 'opener', origin: { kind: 'user' }, text: 'main' },
        });
        await rig.pushFrame({
          type: 'item.ended',
          turn_id: 't1',
          item: {
            type: 'user_message',
            item_id: 'u2',
            status: 'ended',
            created_at: now,
            prompt_ids: [capturedId],
            placement: acceptedAs === 'steer' ? 'steer' : 'opener',
            origin: { kind: 'user' },
            text: `msg-${acceptedAs}`,
          },
        });
        expect(rig.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
          { type: 'steer.confirmed', turnId: 1, messageId: `m-${acceptedAs}` },
        ]);

        await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
        await turnTask;
      } finally {
        await rig.dispose();
      }
    }
  });

  it('中止后不改稿重发同一排队项必须生成新 prompt_id（防撞 promptAttempts 旧回放）', async () => {
    const seenIds: string[] = [];
    const rig = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        const id = extractPutPromptId(path);
        seenIds.push(id);
        return okResponse({ prompt_id: id, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t1 = rig.adapter.prompt('main-1');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      await expect(rig.adapter.steer('同一条消息', undefined, 'm-repeat')).resolves.toBe(true);
      await rig.adapter.cancel();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t1;

      const t2 = rig.adapter.prompt('main-2');
      await vi.waitFor(() => expect(rig.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/prompts')).length).toBeGreaterThanOrEqual(2));
      await expect(rig.adapter.steer('同一条消息', undefined, 'm-repeat')).resolves.toBe(true);
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t2;

      expect(seenIds).toHaveLength(2);
      expect(seenIds[0]).not.toBe(seenIds[1]);
    } finally {
      await rig.dispose();
    }
  });

  it('同回合网络超时/5xx 立即重试复用同一 prompt_id（含 >900KB 超长文本落盘路径）', async () => {
    const bigText = 'A'.repeat(KAP_INLINE_BUDGET + 2048);
    const putAttempts: Array<{ id: string; body?: Json }> = [];
    const rig = await createHttpAdapter((method, path, body) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        const id = extractPutPromptId(path);
        putAttempts.push({ id, body });
        if (putAttempts.length === 1) throw new TypeError('fetch failed');
        return okResponse({ prompt_id: id, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    const spilledPaths: string[] = [];
    try {
      const now = new Date().toISOString();
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));

      await expect(rig.adapter.steer(bigText, undefined, 'm-timeout')).rejects.toThrow('fetch failed');
      expect(rig.events.filter((e) => e.type === 'steer.cancelled' && e.messageId === 'm-timeout')).toHaveLength(1);

      // 无迟到消费/取消介入时，同回合立即重试必须复用完全相同的 prompt_id 与超长文本落盘路径。
      await expect(rig.adapter.steer(bigText, undefined, 'm-timeout')).resolves.toBe(true);
      expect(putAttempts).toHaveLength(2);
      expect(putAttempts[1]!.id).toBe(putAttempts[0]!.id);
      expect(putAttempts[1]!.body).toEqual(putAttempts[0]!.body);

      const spilledMatch = /prompt-\d+-[a-f0-9]{8}\.txt/.exec(JSON.stringify(putAttempts[0]!.body));
      if (spilledMatch) spilledPaths.push(join(tmpdir(), 'cyberslots-kap-payloads', spilledMatch[0]));

      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      for (const p of spilledPaths) rmSync(p, { force: true });
      await rig.dispose();
    }
  });

  it('200 空 {} 或 null 响应不再重发 POST /prompts 且不锁定 putSteerUnsupported', async () => {
    let putCount = 0;
    const rig = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        putCount += 1;
        return putCount === 1 ? okResponse({}) : okResponse(null);
      }
      return pass();
    });
    try {
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      rig.calls.length = 0;

      await expect(rig.adapter.steer('s1', undefined, 'm-empty-1')).resolves.toBe(true);
      await expect(rig.adapter.steer('s2', undefined, 'm-empty-2')).resolves.toBe(true);
      expect(rig.calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
      expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(false);

      const now = new Date().toISOString();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rig.dispose();
    }
  });

  it('PUT 响应前先到达 WS user_message 仍确认且不重复确认', async () => {
    let releasePut!: () => void;
    let putId = '';
    const putGate = new Promise<void>((r) => {
      releasePut = r;
    });
    const rig = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        putId = extractPutPromptId(path);
        await putGate;
        return okResponse({ prompt_id: putId, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const turnTask = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));

      const steerTask = rig.adapter.steer('早到消息', undefined, 'm-early');
      await vi.waitFor(() => expect(putId).not.toBe(''));

      const now = new Date().toISOString();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({
        type: 'item.ended',
        turn_id: 't1',
        item: { type: 'user_message', item_id: 'u-early', status: 'ended', created_at: now, prompt_ids: [putId], placement: 'steer', origin: { kind: 'user' }, text: '早到消息' },
      });
      expect(rig.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
        { type: 'steer.confirmed', turnId: 1, messageId: 'm-early' },
      ]);

      releasePut();
      await expect(steerTask).resolves.toBe(true);
      expect(rig.events.filter((e) => e.type === 'steer.confirmed')).toHaveLength(1);

      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await turnTask;
    } finally {
      await rig.dispose();
    }
  });

  it('prompt.aborted 先于 PUT 返回（同 id / 不同 serverPromptId）均返回 false 且不泄漏别名', async () => {
    let releasePut2!: () => void;
    const putGate2 = new Promise<void>((r) => {
      releasePut2 = r;
    });
    let putId2 = '';
    const rig2 = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        putId2 = extractPutPromptId(path);
        await putGate2;
        return okResponse({ prompt_id: putId2, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t2 = rig2.adapter.prompt('main2');
      await vi.waitFor(() => expect(rig2.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const steer2 = rig2.adapter.steer('将被撤回', undefined, 'm-aborted-early');
      await vi.waitFor(() => expect(putId2).not.toBe(''));
      emitAdapterEvent(rig2.adapter, 'prompt.aborted', {
        promptId: putId2,
      });
      releasePut2();
      await expect(steer2).resolves.toBe(false);
      expect(rig2.events.filter((e) => e.type === 'steer.cancelled' && e.messageId === 'm-aborted-early')).toHaveLength(1);
      await rig2.pushFrame({ type: 'turn.started', turn: { turn_id: 't2', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig2.pushFrame({ type: 'turn.ended', turn: { turn_id: 't2', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t2;
    } finally {
      await rig2.dispose();
    }

    let releasePut3!: () => void;
    const putGate3 = new Promise<void>((r) => {
      releasePut3 = r;
    });
    let putId3 = '';
    const rig3 = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        putId3 = extractPutPromptId(path);
        await putGate3;
        return okResponse({ prompt_id: 'srv-aborted-3', status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t3 = rig3.adapter.prompt('main3');
      await vi.waitFor(() => expect(rig3.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const steer3 = rig3.adapter.steer('将被撤回别名', undefined, 'm-aborted-alias');
      await vi.waitFor(() => expect(putId3).not.toBe(''));
      emitAdapterEvent(rig3.adapter, 'prompt.aborted', {
        promptId: putId3,
      });
      releasePut3();
      await expect(steer3).resolves.toBe(false);
      rig3.calls.length = 0;
      await rig3.adapter.cancel();
      expect(rig3.calls.some((c) => c.path.endsWith('/srv-aborted-3:abort'))).toBe(false);
      await rig3.pushFrame({ type: 'turn.started', turn: { turn_id: 't3', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig3.pushFrame({ type: 'turn.ended', turn: { turn_id: 't3', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t3;
    } finally {
      await rig3.dispose();
    }
  });

  it('PUT 飞行期间 cancel()：terminal-rejected 不发 :abort；不同 serverPromptId 仍保留双别名并补 :abort', async () => {
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((r) => {
      releaseBlocked = r;
    });
    let blockedId = '';
    const rig = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        blockedId = extractPutPromptId(path);
        await blockedGate;
        return okResponse({ prompt_id: blockedId, status: 'blocked', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const s1 = rig.adapter.steer('blocked-during-cancel', undefined, 'm-blk');
      await vi.waitFor(() => expect(blockedId).not.toBe(''));
      rig.calls.length = 0;
      await rig.adapter.cancel();
      rig.calls.length = 0;
      releaseBlocked();
      await expect(s1).resolves.toBe(false);
      await new Promise<void>((r) => setImmediate(r));
      expect(rig.calls.some((c) => c.path.endsWith(':abort'))).toBe(false);

      const now = new Date().toISOString();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rig.dispose();
    }

    let releaseAlias!: () => void;
    const aliasGate = new Promise<void>((r) => {
      releaseAlias = r;
    });
    let aliasClientId = '';
    const rigAlias = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        aliasClientId = extractPutPromptId(path);
        await aliasGate;
        return okResponse({ prompt_id: 'srv-cancel-alias', status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const t1 = rigAlias.adapter.prompt('main');
      await vi.waitFor(() => expect(rigAlias.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const s1 = rigAlias.adapter.steer('cancel-alias', undefined, 'm-cancel-alias');
      await vi.waitFor(() => expect(aliasClientId).not.toBe(''));
      await rigAlias.adapter.cancel();
      rigAlias.calls.length = 0;
      releaseAlias();
      await expect(s1).resolves.toBe(false);
      await vi.waitFor(() =>
        expect(rigAlias.calls.some((c) => c.path.endsWith('/srv-cancel-alias:abort'))).toBe(true),
      );
      const now = new Date().toISOString();
      await rigAlias.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rigAlias.pushFrame({
        type: 'item.ended',
        turn_id: 't1',
        item: { type: 'user_message', item_id: 'u-ca', status: 'ended', created_at: now, prompt_ids: [aliasClientId], placement: 'steer', origin: { kind: 'user' }, text: 'cancel-alias' },
      });
      // 同 allowLateConfirm=true 语义：迟到确认仍可穿透。
      expect(rigAlias.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
        { type: 'steer.confirmed', turnId: 1, messageId: 'm-cancel-alias' },
      ]);
      await rigAlias.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rigAlias.dispose();
    }
  });

  it('serverPromptId !== clientPromptId 时双别名均可确认且置位 steerContinuation', async () => {
    for (const emitOldKey of [true, false]) {
      let clientId = '';
      const rig = await createHttpAdapter((method, path) => {
        if (method === 'PUT' && path.includes('/prompts/')) {
          clientId = extractPutPromptId(path);
          return okResponse({ prompt_id: 'srv-alias-1', status: 'queued', accepted_as: 'queue' });
        }
        return pass();
      });
      try {
        const t1 = rig.adapter.prompt('main');
        await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
        await expect(rig.adapter.steer('alias-msg', undefined, 'm-alias')).resolves.toBe(true);

        const now = new Date().toISOString();
        await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
        await rig.pushFrame({
          type: 'item.ended',
          turn_id: 't1',
          item: { type: 'user_message', item_id: 'u-main', status: 'ended', created_at: now, prompt_ids: ['legacy-1'], placement: 'opener', origin: { kind: 'user' }, text: 'main' },
        });
        await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
        await t1;

        await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'running', started_at: now, steps: [] } });
        await rig.pushFrame({
          type: 'item.ended',
          turn_id: 't2',
          item: {
            type: 'user_message',
            item_id: 'u-alias',
            status: 'ended',
            created_at: now,
            prompt_ids: [emitOldKey ? clientId : 'srv-alias-1'],
            placement: 'opener',
            origin: { kind: 'user' },
            text: 'alias-msg',
          },
        });
        expect(rig.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
          { type: 'steer.confirmed', turnId: 2, messageId: 'm-alias' },
        ]);
        await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
        const lastEnd = rig.events.filter((e) => e.type === 'turn.ended').at(-1);
        expect(lastEnd?.type === 'turn.ended' ? lastEnd.stopReason : undefined).toBe('end_turn');
      } finally {
        await rig.dispose();
      }
    }
  });

  it('PUT 返回 404/405/40001(delivery) 降级旧路径；业务 40401 不降级不重投', async () => {
    for (const [status, code, msg] of [
      [404, 404, 'Route PUT:/api/v1/sessions/sess-put-1/prompts/x not found'],
      [405, 405, 'Method Not Allowed'],
      [400, 40001, 'Unrecognized key: "delivery"'],
    ] as const) {
      const rig = await createHttpAdapter((method, path) => {
        if (method === 'PUT' && path.includes('/prompts/')) return errResponse(status, code, msg);
        return pass();
      });
      try {
        const t1 = rig.adapter.prompt('main');
        await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
        rig.calls.length = 0;

        await expect(rig.adapter.steer('old-1', undefined, 'm-old-1')).resolves.toBe(true);
        expect(rig.calls.map((c) => `${c.method} ${c.path.replace(/\/prompts\/[^/]+$/, '/prompts/:id')}`)).toEqual([
          'PUT /sessions/sess-put-1/prompts/:id',
          'POST /sessions/sess-put-1/prompts',
          'POST /sessions/sess-put-1/prompts:steer',
        ]);

        rig.calls.length = 0;
        await expect(rig.adapter.steer('old-2', undefined, 'm-old-2')).resolves.toBe(true);
        expect(rig.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
          'POST /sessions/sess-put-1/prompts',
          'POST /sessions/sess-put-1/prompts:steer',
        ]);

        const now = new Date().toISOString();
        await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
        await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
        await t1;
      } finally {
        await rig.dispose();
      }
    }

    // 业务 40401 session not found：严禁降级重发 POST /prompts
    const rig40401 = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) return errResponse(404, 40401, 'session not found');
      return pass();
    });
    try {
      const t1 = rig40401.adapter.prompt('main');
      await vi.waitFor(() => expect(rig40401.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      rig40401.calls.length = 0;
      await expect(rig40401.adapter.steer('no-fallback', undefined, 'm-40401')).rejects.toMatchObject({ code: 40401 });
      expect(rig40401.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(false);
      const now = new Date().toISOString();
      await rig40401.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig40401.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rig40401.dispose();
    }
  });

  it('PUT 返回 40927 不降级不误撤；legacy 响应缺 prompt_id 不先发 steer.cancelled 再返回 true', async () => {
    let conflictId = '';
    const rig = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        conflictId = extractPutPromptId(path);
        return errResponse(409, KAP_PROMPT_ID_CONFLICT, 'prompt_id already used');
      }
      return pass();
    });
    try {
      const turnTask = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      rig.calls.length = 0;

      await expect(rig.adapter.steer('冲突', undefined, 'm-conflict')).rejects.toMatchObject({ code: KAP_PROMPT_ID_CONFLICT });
      expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(false);
      await rig.adapter.cancel();
      expect(rig.calls.some((c) => c.path.endsWith(`/${conflictId}:abort`))).toBe(false);

      const now = new Date().toISOString();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await turnTask;
    } finally {
      await rig.dispose();
    }

    let postCount = 0;
    const rigNoId = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) return errResponse(405, 405, 'Method Not Allowed');
      if (method === 'POST' && path === '/sessions/sess-put-1/prompts') {
        postCount += 1;
        return postCount === 1 ? okResponse({ prompt_id: 'legacy-main', status: 'running' }) : okResponse({ status: 'queued' });
      }
      return pass();
    });
    try {
      const t1 = rigNoId.adapter.prompt('main');
      await vi.waitFor(() => expect(postCount).toBe(1));
      await expect(rigNoId.adapter.steer('no-id', undefined, 'm-noid')).resolves.toBe(true);
      expect(rigNoId.events.filter((e) => e.type === 'steer.cancelled' && e.messageId === 'm-noid')).toHaveLength(0);
      const now = new Date().toISOString();
      await rigNoId.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rigNoId.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rigNoId.dispose();
    }
  });

  it('PUT 返回 200 含 prompt_id 但缺 accepted_as 时只 promote、不重发 POST /prompts', async () => {
    const rig = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        return okResponse({ prompt_id: 'srv-rebound-1', status: 'queued' });
      }
      return pass();
    });
    try {
      const turnTask = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      rig.calls.length = 0;

      await expect(rig.adapter.steer('compat', undefined, 'm-no-accepted-as')).resolves.toBe(true);
      expect(rig.calls.map((c) => `${c.method} ${c.path.replace(/\/prompts\/[^/]+$/, '/prompts/:id')}`)).toEqual([
        'PUT /sessions/sess-put-1/prompts/:id',
        'POST /sessions/sess-put-1/prompts:steer',
      ]);
      expect(rig.calls[1]?.body).toEqual({ prompt_ids: ['srv-rebound-1'] });

      const now = new Date().toISOString();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({
        type: 'item.ended',
        turn_id: 't1',
        item: { type: 'user_message', item_id: 'u-rb', status: 'ended', created_at: now, prompt_ids: ['srv-rebound-1'], placement: 'steer', origin: { kind: 'user' }, text: 'compat' },
      });
      expect(rig.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
        { type: 'steer.confirmed', turnId: 1, messageId: 'm-no-accepted-as' },
      ]);

      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await turnTask;
    } finally {
      await rig.dispose();
    }
  });

  it('buildContent 抛错或期间 cancel 时不登记 pending、不发 PUT', async () => {
    const rig = await createHttpAdapter(() => pass());
    let restoreBuildContent = (): void => undefined;
    try {
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      rig.calls.length = 0;

      const spy = vi.spyOn(Object.getPrototypeOf(rig.adapter), 'buildContent');
      restoreBuildContent = () => spy.mockRestore();
      spy.mockRejectedValueOnce(new Error('disk boom'));
      await expect(rig.adapter.steer('boom', undefined, 'm-boom')).rejects.toThrow('disk boom');
      expect(rig.calls.some((c) => c.method === 'PUT')).toBe(false);
      expect(rig.events.filter((e) => e.type === 'steer.cancelled')).toEqual([]);

      let releaseBuild!: () => void;
      spy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseBuild = () => resolve([{ type: 'text', text: 'late' }]);
          }),
      );
      const s2 = rig.adapter.steer('late', undefined, 'm-build-cancel');
      await vi.waitFor(() => expect(releaseBuild).toBeDefined());
      await rig.adapter.cancel();
      releaseBuild();
      await expect(s2).resolves.toBe(false);
      expect(rig.calls.some((c) => c.method === 'PUT')).toBe(false);

      const now = new Date().toISOString();
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      restoreBuildContent();
      await rig.dispose();
    }
  });

  it('超时（preserveRetry）后同回合收到 prompt.aborted 再重发必须铸造新 prompt_id', async () => {
    const seenIds: string[] = [];
    const rig = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        const id = extractPutPromptId(path);
        seenIds.push(id);
        if (seenIds.length === 1) throw new TypeError('network timeout');
        return okResponse({ prompt_id: id, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      await expect(rig.adapter.steer('retry-after-abort', undefined, 'm-pres-abort')).rejects.toThrow('network timeout');
      emitAdapterEvent(rig.adapter, 'prompt.aborted', {
        promptId: seenIds[0]!,
      });
      await expect(rig.adapter.steer('retry-after-abort', undefined, 'm-pres-abort')).resolves.toBe(true);
      expect(seenIds).toHaveLength(2);
      expect(seenIds[1]).not.toBe(seenIds[0]);
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rig.dispose();
    }
  });

  it('超时（preserveRetry）后同回合迟到 user_message 再重发也必须铸造新 prompt_id', async () => {
    const seenIds: string[] = [];
    const rig = await createHttpAdapter((method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        const id = extractPutPromptId(path);
        seenIds.push(id);
        if (seenIds.length === 1) throw new TypeError('network timeout');
        return okResponse({ prompt_id: id, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      await expect(rig.adapter.steer('retry-after-late-msg', undefined, 'm-pres-msg')).rejects.toThrow('network timeout');
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({
        type: 'item.ended',
        turn_id: 't1',
        item: { type: 'user_message', item_id: 'u-late', status: 'ended', created_at: now, prompt_ids: [seenIds[0]!], placement: 'steer', origin: { kind: 'user' }, text: 'retry-after-late-msg' },
      });
      // 内核与宿主同步 allowLateConfirm=false：迟到确认不补发 steer.confirmed，但仍释放 retries。
      expect(rig.events.filter((e) => e.type === 'steer.confirmed')).toEqual([]);
      await expect(rig.adapter.steer('retry-after-late-msg', undefined, 'm-pres-msg')).resolves.toBe(true);
      expect(seenIds).toHaveLength(2);
      expect(seenIds[1]).not.toBe(seenIds[0]);
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rig.dispose();
    }
  });

  it('PUT 飞行中引擎主动 turn.ended(cancelled) 与 turn.ended(error) 竞态状态一致', async () => {
    // 1. 引擎侧 turn.ended(cancelled)（未调 adapter.cancel()）先于 PUT 返回 → steer() 返回 false
    let release1!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    let id1 = '';
    const rig1 = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        id1 = extractPutPromptId(path);
        await gate1;
        return okResponse({ prompt_id: id1, status: 'running', accepted_as: 'steer' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t1 = rig1.adapter.prompt('main');
      await vi.waitFor(() => expect(rig1.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const s1 = rig1.adapter.steer('engine-cancel', undefined, 'm-eng-cancel');
      await vi.waitFor(() => expect(id1).not.toBe(''));
      emitAdapterEvent(rig1.adapter, 'prompt.aborted', { promptId: id1 });
      await rig1.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig1.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t1;
      release1();
      await expect(s1).resolves.toBe(false);
    } finally {
      await rig1.dispose();
    }

    // 2. turn.ended(error) 先于 PUT 返回 accepted_as='queue' → 返回 true 且续跑 opener 仍能 late-confirm 并置 steerContinuation
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });
    let id2 = '';
    const rig2 = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        id2 = extractPutPromptId(path);
        await gate2;
        return okResponse({ prompt_id: id2, status: 'queued', accepted_as: 'queue' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t2 = rig2.adapter.prompt('main');
      await vi.waitFor(() => expect(rig2.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const s2 = rig2.adapter.steer('error-queue', undefined, 'm-err-queue');
      await vi.waitFor(() => expect(id2).not.toBe(''));
      await rig2.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig2.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'failed', started_at: now, ended_at: now, steps: [] } });
      await t2;
      release2();
      await expect(s2).resolves.toBe(true);
      await rig2.pushFrame({ type: 'turn.started', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig2.pushFrame({
        type: 'item.ended',
        turn_id: 't2',
        item: { type: 'user_message', item_id: 'u-eq', status: 'ended', created_at: now, prompt_ids: [id2], placement: 'opener', origin: { kind: 'user' }, text: 'error-queue' },
      });
      expect(rig2.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
        { type: 'steer.confirmed', turnId: 2, messageId: 'm-err-queue' },
      ]);
      await rig2.pushFrame({ type: 'turn.ended', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      const lastEnd = rig2.events.filter((e) => e.type === 'turn.ended').at(-1);
      expect(lastEnd?.type === 'turn.ended' ? lastEnd.stopReason : undefined).toBe('end_turn');
    } finally {
      await rig2.dispose();
    }

    // 3. turn.ended(error) 先于 PUT 返回不同 serverPromptId + accepted_as='queue' → opener 仅带 serverPromptId 仍 late-confirm
    let release3!: () => void;
    const gate3 = new Promise<void>((r) => {
      release3 = r;
    });
    let id3 = '';
    const rig3 = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) {
        id3 = extractPutPromptId(path);
        await gate3;
        return okResponse({ prompt_id: 'srv-err-queue-3', status: 'queued', accepted_as: 'queue' });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t3 = rig3.adapter.prompt('main');
      await vi.waitFor(() => expect(rig3.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const s3 = rig3.adapter.steer('error-queue-alias', undefined, 'm-err-queue-alias');
      await vi.waitFor(() => expect(id3).not.toBe(''));
      await rig3.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig3.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'failed', started_at: now, ended_at: now, steps: [] } });
      await t3;
      release3();
      await expect(s3).resolves.toBe(true);
      await rig3.pushFrame({ type: 'turn.started', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig3.pushFrame({
        type: 'item.ended',
        turn_id: 't2',
        item: { type: 'user_message', item_id: 'u-eqa', status: 'ended', created_at: now, prompt_ids: ['srv-err-queue-3'], placement: 'opener', origin: { kind: 'user' }, text: 'error-queue-alias' },
      });
      expect(rig3.events.filter((e) => e.type === 'steer.confirmed')).toEqual([
        { type: 'steer.confirmed', turnId: 2, messageId: 'm-err-queue-alias' },
      ]);
      await rig3.pushFrame({ type: 'turn.ended', turn: { turn_id: 't2', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] } });
      const lastEnd3 = rig3.events.filter((e) => e.type === 'turn.ended').at(-1);
      expect(lastEnd3?.type === 'turn.ended' ? lastEnd3.stopReason : undefined).toBe('end_turn');
    } finally {
      await rig3.dispose();
    }
  });

  it('promoteLegacyQueuedSteer 飞行期间 cancel() 返回 false', async () => {
    let releasePromote!: () => void;
    const promoteGate = new Promise<void>((r) => {
      releasePromote = r;
    });
    let promoteEntered = false;
    const rig = await createHttpAdapter(async (method, path) => {
      if (method === 'PUT' && path.includes('/prompts/')) return errResponse(405, 405, 'Method Not Allowed');
      if (method === 'POST' && path.endsWith('/prompts:steer')) {
        promoteEntered = true;
        await promoteGate;
        return okResponse({ steered: true, prompt_ids: ['legacy-2'] });
      }
      return pass();
    });
    try {
      const now = new Date().toISOString();
      const t1 = rig.adapter.prompt('main');
      await vi.waitFor(() => expect(rig.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      const s1 = rig.adapter.steer('legacy-cancel', undefined, 'm-leg-cancel');
      await vi.waitFor(() => expect(promoteEntered).toBe(true));
      await rig.adapter.cancel();
      releasePromote();
      await expect(s1).resolves.toBe(false);
      await rig.pushFrame({ type: 'turn.started', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] } });
      await rig.pushFrame({ type: 'turn.ended', turn: { turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'cancelled', started_at: now, ended_at: now, steps: [] } });
      await t1;
    } finally {
      await rig.dispose();
    }
  });

  it('createFakeKimiSession 默认 404 PUT 桩平滑降级旧路径且不报 empty payload 警告', async () => {
    const fake = createFakeKimiSession({ sessionId: 'sess-fake-fallback', cwd: state.userData });
    try {
      await fake.start();
      const turnTask = fake.adapter.prompt('main');
      await vi.waitFor(() => expect(fake.calls.some((c) => c.method === 'POST' && c.path.endsWith('/prompts'))).toBe(true));
      fake.calls.length = 0;
      await expect(fake.adapter.steer('hi', undefined, 'm-fake')).resolves.toBe(true);
      expect(fake.calls.map((c) => `${c.method} ${c.path.replace(/\/prompts\/[^/]+$/, '/prompts/:id')}`)).toEqual([
        'PUT /sessions/sess-fake-fallback/prompts/:id',
        'POST /sessions/sess-fake-fallback/prompts',
      ]);
      const now = new Date().toISOString();
      await fake.pushTurnStarted({ turn_id: 't1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] });
      await fake.pushTurnEnded({ turn_id: 't1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] });
      await turnTask;
    } finally {
      await fake.dispose();
    }
  });
});
