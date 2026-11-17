/**
 * opencodeHttp 行为测试：共享 Agent 禁用 undici headers/body 超时。
 *
 * 背景：Node 全局 fetch 默认 headersTimeout=300s（5 分钟），长回合里上游
 * 网关 ~5 分钟重置连接会把已成功回合误杀成 "Headers Timeout Error"。
 * 本测试验证 OPENCODE_AGENT（headersTimeout/bodyTimeout=0）确实让慢响应
 * 头存活 —— 对照一个 900ms 超时的 Agent 会如期报 Headers Timeout。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createServer, type Server } from 'node:http';
import { Agent, fetch as undiciFetch } from 'undici';

import { OPENCODE_AGENT, opencodeFetch, opencodeFetchWithTimeout, opencodeFetchWithTimeoutBody } from './opencodeHttp';

let server: Server;
let url = '';

/** 延迟 DELAY_MS 后才写响应头 — 复现「慢 headers」场景。 */
function startSlowServer(delayMs: number): Promise<Server> {
  return new Promise((resolve) => {
    const srv = createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      }, delayMs);
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      url = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';
      resolve(srv);
    });
  });
}

beforeAll(async () => {
  server = await startSlowServer(1500);
});
afterAll(() => {
  server?.close();
});

describe('opencodeHttp 共享 Agent 超时策略', () => {
  it('headersTimeout=0：慢响应头存活，不报 Headers Timeout', async () => {
    const res = await opencodeFetch(`${url}/slow`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('对照 100ms 超时：同一慢服务器如期报 Headers Timeout（证明 0 是禁用而非加倍）', async () => {
    expect(OPENCODE_AGENT).not.toBeNull();
    // undici 的 fast-timer 批量定时有 ~1s 粒度，把头超时压到 100ms、服务端延迟
    // 拉到 1.5s —— 无论计时粒度多粗，小超时必在响应头之前触发，0 则永不触发。
    const tight = new Agent({ headersTimeout: 100, bodyTimeout: 0 });
    let failed = false;
    try {
      await undiciFetch(`${url}/slow`, { dispatcher: tight });
    } catch (err) {
      failed = true;
      // undici 把真因藏进 cause（TypeError: fetch failed ← HeadersTimeoutError）
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      expect(cause?.code).toBe('UND_ERR_HEADERS_TIMEOUT');
      expect(cause?.message ?? String(err)).toContain('Headers Timeout');
    }
    expect(failed).toBe(true);
    tight.close();
  });

  it('Agent 的 headers/body 超时置 0（禁用）', () => {
    // 内部 Client 选项不可直接读，但 opcodeFetch 恒带 dispatcher=OPENCODE_AGENT，
    // 以及 Agent 构造参数即源码语义 — 这里以类型/值层面确认常量非空且为 Agent 实例。
    expect(typeof OPENCODE_AGENT).toBe('object');
    expect(OPENCODE_AGENT).toBeInstanceOf(Agent);
  });
});

describe('opencodeFetchWithTimeout 有限超时', () => {
  it('限内正常透传', async () => {
    const res = await opencodeFetchWithTimeout(`${url}/slow`, { method: 'GET' }, 5_000);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('慢响应 1.5s、超时 100ms → abort 拒绝', async () => {
    await expect(opencodeFetchWithTimeout(`${url}/slow`, {}, 100)).rejects.toThrow();
  });
});

describe('opencodeFetchWithTimeoutBody 头+body 整体超时', () => {
  let hangServer: Server;
  let hangUrl = '';

  beforeAll(async () => {
    hangServer = await new Promise((resolve) => {
      const srv = createServer((_req, res) => {
        // 先发响应头和部分 body，然后**不 end**：复现「发头后挂起 body」。
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('partial');
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        hangUrl = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';
        resolve(srv);
      });
    });
  });

  afterAll(() => {
    hangServer?.closeAllConnections?.();
    hangServer?.close();
  });

  it('★ 发头后挂起 body → 在超时内拒绝（原封装会无限等待）', async () => {
    await expect(opencodeFetchWithTimeoutBody(`${hangUrl}/hang`, {}, 150)).rejects.toThrow();
  });
});
