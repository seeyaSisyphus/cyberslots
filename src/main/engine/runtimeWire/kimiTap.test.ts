import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { RuntimeWireRecorder } from './recorder';
import { createKimiRuntimeTap } from './kimiTap';

function recorder(): RuntimeWireRecorder {
  return new RuntimeWireRecorder({ engine: 'kimi', maxFrames: 50, now: () => 0 });
}

/** 最小 ws 替身：只实现适配器实际用到的 on/send/close。 */
class FakeSocket extends EventEmitter {
  readyState = 1;
  readonly sent: string[] = [];
  send(data: unknown): void {
    this.sent.push(String(data));
  }
  close(): void {
    this.emit('close');
  }
  deliver(payload: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(payload), 'utf8'));
  }
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createKimiRuntimeTap · fetch', () => {
  it('请求/响应各记一帧，正文脱敏且原响应仍可读', async () => {
    const rec = recorder();
    const tap = createKimiRuntimeTap(rec, {
      fetchImpl: (async () => response({ code: 0, data: { token: 'SECRET_TOKEN', text: 'SECRET_TEXT' } })) as typeof fetch,
    });

    const res = await tap.fetchImpl('http://127.0.0.1:9/api/v1/sessions/s1/prompts', {
      method: 'POST',
      body: JSON.stringify({ prompt: 'SECRET_PROMPT' }),
    });
    await tick();

    // 原响应字节未被消耗（调用方仍能读）
    expect(await res.json()).toMatchObject({ code: 0 });

    const frames = rec.snapshot();
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ channel: 'http', direction: 'out' });
    expect(frames[1]).toMatchObject({ channel: 'http', direction: 'in' });
    // 请求体与响应体都不许带原文
    const serialized = JSON.stringify(frames);
    expect(serialized).not.toContain('SECRET_PROMPT');
    expect(serialized).not.toContain('SECRET_TEXT');
    expect(serialized).not.toContain('SECRET_TOKEN');
    // 结构仍保留（status / method）
    expect(frames[0]!.payload.method).toBe('POST');
    expect(frames[1]!.payload.status).toBe(200);
  });

  it('非 JSON 响应只记长度（不落原文）', async () => {
    const rec = recorder();
    const tap = createKimiRuntimeTap(rec, {
      fetchImpl: (async () => new Response('not json, mentions /home/alice/.kimi', { status: 502 })) as typeof fetch,
    });
    await tap.fetchImpl('http://127.0.0.1:9/api/v1/healthz');
    await tick();
    const frames = rec.snapshot();
    expect(frames).toHaveLength(2);
    expect((frames[1]!.payload.body as Record<string, unknown>).__non_json__).toBe(true);
    expect(JSON.stringify(frames)).not.toContain('/home/alice');
  });

  it('真实 fetch 抛错时原样上抛，且不留半帧', async () => {
    const rec = recorder();
    const tap = createKimiRuntimeTap(rec, {
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    await expect(tap.fetchImpl('http://127.0.0.1:9/api/v1/healthz')).rejects.toThrow('ECONNREFUSED');
    // 出站帧已记（请求确实发出过），入站帧没有
    expect(rec.snapshot()).toHaveLength(1);
    expect(rec.snapshot()[0]!.direction).toBe('out');
  });
});

describe('createKimiRuntimeTap · WebSocket', () => {
  it('send 记 out、message 记 in，且原 send/监听行为不变', () => {
    const rec = recorder();
    let created: FakeSocket | undefined;
    const tap = createKimiRuntimeTap(rec, {
      WebSocketCtor: class extends FakeSocket {
        constructor() {
          super();
          created = this;
        }
      },
    });

    const ws = tap.createWebSocket('ws://127.0.0.1:9/api/v1/ws', ['kimi-code.bearer.t']);
    const received: unknown[] = [];
    ws.on('message', (data: unknown) => received.push(data));

    ws.send(JSON.stringify({ type: 'client_hello', payload: { client_id: 'c1' } }));
    created!.deliver({ type: 'server_hello', payload: { session_id: 's1' } });

    // 原链路：真的发给了 socket、真的把消息交给监听器
    expect(created!.sent).toHaveLength(1);
    expect(received).toHaveLength(1);

    const frames = rec.snapshot();
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ channel: 'ws', direction: 'out', payload: { type: 'client_hello' } });
    expect(frames[1]).toMatchObject({ channel: 'ws', direction: 'in', payload: { type: 'server_hello' } });
  });
});
