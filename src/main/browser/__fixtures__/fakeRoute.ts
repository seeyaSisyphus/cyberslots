/**
 * 共享 Route 替身（契约 204：共享测试替身 + 「真实类公开面」parity）。
 *
 * 动机：mock 相关用例此前在 `mockTools.test.ts` 与 `BrowserService.test.ts` 里各手抄
 * 一份 fake route，默认值已经漂移（一份有 `fetch`/`allHeaders`，另一份没有），且两份
 * 都恒 resolve —— 真实 Playwright 的关键语义（二次处理抛 `Route is already handled!`、
 * `dispose()` 后不可再取体、`fallback()` 之后不能再 fulfill）在假世界里根本不成立，
 * 于是「清理后不再兑现旧响应」这类用例可以假绿。
 *
 * 因此本替身是**有状态**的，锁住三条实测语义（playwright-core 1.62.1 + Chrome 155）：
 * 1. `fulfill`/`abort`/`continue`/`fallback` 任一发生后再调用 → 抛 `Route is already handled!`；
 * 2. `fetch()` 独立计一次真实请求，返回的 APIResponse 可 `status/headers/body/dispose`，
 *    `dispose()` 之后再读 body → 抛 `Fetch response has been disposed`；
 * 3. `fallback()` 视为已交回（后续 fulfill 同样报 already handled）。
 *
 * 零 vitest 依赖（纯对象），可被任何测试文件复用。
 */

import type { APIResponse, Request, Route } from "playwright-core";

export interface FakeRouteCalls {
  fulfill: Array<Record<string, unknown>>;
  abort: string[];
  fallback: number;
  continue: number;
  fetch: number;
}

export interface FakeRequestInit {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  allHeaders?: Record<string, string>;
  postData?: string | null;
  resourceType?: string;
}

export interface FakeApiResponseInit {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface FakeRouteOptions extends FakeRequestInit {
  response?: FakeApiResponseInit;
  /** `route.fetch()` 抛错（模拟真实网络失败）。 */
  fetchError?: Error;
  /** `route.fulfill()` 抛错（模拟页面关闭/请求已结束）。 */
  fulfillError?: Error;
}

export interface FakeApiResponse {
  disposed: boolean;
  status: () => number;
  headers: () => Record<string, string>;
  body: () => Promise<Buffer>;
  dispose: () => Promise<void>;
}

export interface FakeRoute {
  route: Route;
  request: Request;
  response: FakeApiResponse;
  calls: FakeRouteCalls;
  /** 是否已交回（fulfill/abort/continue/fallback 任一发生）。 */
  handled: () => boolean;
}

const ALREADY_HANDLED = "route.fulfill: Route is already handled!";

export function fakeRoute(options: FakeRouteOptions = {}): FakeRoute {
  const calls: FakeRouteCalls = { fulfill: [], abort: [], fallback: 0, continue: 0, fetch: 0 };
  let handled = false;
  const headers = { ...(options.headers ?? {}) };
  const allHeaders = { ...(options.allHeaders ?? options.headers ?? {}) };
  const request = {
    url: () => options.url ?? "https://example.com/api",
    method: () => options.method ?? "GET",
    headers: () => ({ ...headers }),
    allHeaders: async () => ({ ...allHeaders }),
    postData: () => options.postData ?? null,
    resourceType: () => options.resourceType ?? "fetch",
  } as unknown as Request;

  const responseInit = options.response ?? { status: 200, headers: {}, body: "real-body" };
  let disposed = false;
  const response: FakeApiResponse = {
    get disposed() {
      return disposed;
    },
    status: () => responseInit.status ?? 200,
    headers: () => ({ ...(responseInit.headers ?? {}) }),
    body: async () => {
      if (disposed) throw new Error("Fetch response has been disposed");
      return Buffer.from(responseInit.body ?? "", "utf8");
    },
    dispose: async () => {
      disposed = true;
    },
  };

  const assertLive = (): void => {
    if (handled) throw new Error(ALREADY_HANDLED);
  };

  const route = {
    request: () => request,
    fallback: async () => {
      assertLive();
      handled = true;
      calls.fallback++;
      return {} as never;
    },
    continue: async () => {
      assertLive();
      handled = true;
      calls.continue++;
      return {} as never;
    },
    abort: async (reason: string) => {
      assertLive();
      handled = true;
      calls.abort.push(reason);
      return {} as never;
    },
    fulfill: async (fulfillOptions: Record<string, unknown>) => {
      assertLive();
      if (options.fulfillError) throw options.fulfillError;
      handled = true;
      calls.fulfill.push(fulfillOptions);
      return {} as never;
    },
    fetch: async () => {
      calls.fetch++;
      if (options.fetchError) throw options.fetchError;
      return response as unknown as APIResponse;
    },
  } as unknown as Route;

  return { route, request, response, calls, handled: () => handled };
}
