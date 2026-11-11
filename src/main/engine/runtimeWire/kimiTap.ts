/**
 * kimiTap — kimi-code（KAP）的运行期 wire 采集。
 *
 * kimi 适配器不走进程 stdio，而是 **REST(fetch) + WS** 两条链路，且两者都集中在
 * `KimiKapAdapter` 的两个私有出口（`api()` / `connectWs()`）。所以采集靠两个构造期接缝：
 *   · `fetchImpl`  —— 包一层记录请求/响应（响应经 `clone()` 读，不消耗原流）；
 *   · `createWebSocket` —— 构造后 patch `send`（out）+ 挂 `message` 监听（in）。
 *
 * 方向约定：`out` = 适配器→引擎，`in` = 引擎→适配器。与脚本录制器的 kimi 通道枚举
 * （`http:out|in` / `ws:out|in`）一致。
 */
import WebSocket from 'ws';

import type { KimiWireSocket, KimiWireSocketCtor, KimiWireSocketFactory } from '../kimi/wireSocket';

import type { RuntimeWireRecorder } from './recorder';

const MAX_BODY_CHARS = 1_000_000;

/** 响应/请求体：能解析成 JSON 就按对象记（脱敏后仍有结构），否则只记长度。 */
function parseBody(text: string): Record<string, unknown> {
  if (text.length === 0) return { __empty__: true };
  if (text.length > MAX_BODY_CHARS) return { __non_json__: true, chars: text.length };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { __non_object__: true, kind: Array.isArray(parsed) ? 'array' : typeof parsed };
  } catch {
    return { __non_json__: true, chars: text.length };
  }
}

export interface KimiRuntimeTap {
  fetchImpl: typeof fetch;
  createWebSocket: KimiWireSocketFactory;
}

/**
 * 生成 kimi 采集接缝。默认实现全部透传真实行为：
 *   · fetch：先记账（方法/URL/请求体），成功后 `clone()` 读响应记账，再原样返回；
 *   · WS：用真实构造器建连，之后只 patch 该**实例**的 send 并追加 message 监听。
 * 采集任何一步抛错都只丢该帧，不影响链路。
 */
export interface KimiTapDeps {
  /** 真实 fetch（默认全局）；测试注入替身。 */
  fetchImpl?: typeof fetch;
  /** 真实 ws 构造器（默认 `ws` 包）；测试注入替身。 */
  WebSocketCtor?: KimiWireSocketCtor;
}

export function createKimiRuntimeTap(
  recorder: RuntimeWireRecorder,
  deps: KimiTapDeps = {},
): KimiRuntimeTap {
  const realFetch = deps.fetchImpl ?? fetch;
  const RealWebSocket = deps.WebSocketCtor ?? WebSocket;
  const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? (typeof input === 'string' ? 'GET' : 'GET')).toUpperCase();
    const url = typeof input === 'string' ? input : String((input as Request)?.url ?? '');
    try {
      recorder.record('http', 'out', {
        method,
        url,
        ...(typeof init?.body === 'string' ? { body: parseBody(init.body) } : {}),
      });
    } catch {
      /* 采集旁路 */
    }
    const response = await realFetch(input as Parameters<typeof fetch>[0], init);
    try {
      const clone = response.clone();
      void clone
        .text()
        .then((text) => {
          recorder.record('http', 'in', { status: response.status, body: parseBody(text) });
        })
        .catch(() => undefined);
    } catch {
      /* 采集旁路 */
    }
    return response;
  }) as typeof fetch;

  const createWebSocket = (url: string, protocols: string[]): KimiWireSocket => {
    const ws = new RealWebSocket(url, protocols);
    try {
      const originalSend = ws.send.bind(ws);
      (ws as unknown as { send: (...args: unknown[]) => unknown }).send = (
        data: unknown,
        ...rest: unknown[]
      ): unknown => {
        try {
          recorder.record('ws', 'out', parseBody(typeof data === 'string' ? data : String(data)));
        } catch {
          /* 采集旁路 */
        }
        return (originalSend as (...args: unknown[]) => unknown)(data, ...rest);
      };
      ws.on('message', (data: unknown) => {
        try {
          const text =
            typeof data === 'string'
              ? data
              : Buffer.isBuffer(data)
                ? data.toString('utf8')
                : String(data);
          recorder.record('ws', 'in', parseBody(text));
        } catch {
          /* 采集旁路 */
        }
      });
    } catch {
      /* 采集旁路 */
    }
    return ws;
  };

  return { fetchImpl, createWebSocket };
}
