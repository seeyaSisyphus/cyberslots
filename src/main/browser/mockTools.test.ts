/**
 * Mock 网络拦截全量出口测试（结构性重写后版本）。
 *
 * 替身口径（契约 204）：Route 一律用共享的有状态 `__fixtures__/fakeRoute`（二次处理抛
 * already handled、fetch 独立计次、dispose 后不可取体），Page 用共享 `FakePage`
 * （每页一条 dispatcher，`dispatchRoute` 派发到最近注册的存活 handler）。本文件不再手抄
 * 任何 route/page 替身。
 *
 * 断言纪律（契约 203）：每条用例都写明「改坏哪一处实现会红」；容量上限钉字面 50；
 * 性能类用 2s 宽预算并同时断言正例命中，不做墙钟紧阈值断言。
 */

import type { Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { FakePage } from "./__fixtures__/fakePage";
import { fakeRoute, type FakeRouteOptions } from "./__fixtures__/fakeRoute";
import {
  clearMockRoutes,
  earlyMockToolResult,
  listMockRoutes,
  rebindMockStateOnPageChange,
  resetMockState,
  runMockTool,
} from "./mockTools";
import {
  MOCK_ROUTE_LIMITS,
  mockRouteGateReason,
  parseMockRouteArgs,
  summarizeMockRouteArgs,
  validateMockRouteArgs,
  type MockRouteBucket,
} from "./mockRouteSpec";
import type { PageToolResult } from "./toolResult";

function harness(tag = "mock"): { fake: FakePage; page: Page; ref: MockRouteBucket } {
  const fake = new FakePage(tag);
  const page = fake as unknown as Page;
  return { fake, page, ref: { page } };
}

function textOf(result: PageToolResult | undefined): string {
  const first = result?.content[0];
  return first?.type === "text" ? first.text : "";
}

async function register(
  page: Page,
  ref: MockRouteBucket,
  args: Record<string, unknown>,
  isCurrent: () => boolean = () => true,
): Promise<PageToolResult> {
  return runMockTool("s1", ref, page, "mock_route", args, isCurrent);
}

/** 派发一次请求到页面 dispatcher，返回可断言的调用记录。 */
async function dispatch(fake: FakePage, options: FakeRouteOptions = {}) {
  const fakeRequest = fakeRoute(options);
  await fake.dispatchRoute(fakeRequest.route);
  return fakeRequest;
}

/** 解析并返回 matcher；文法用例只关心匹配结果，不关心注册副作用。 */
function parsedPattern(pattern: string) {
  const parsed = parseMockRouteArgs({ urlPattern: pattern });
  if (!parsed.ok) throw new Error(`pattern 被拒绝：${pattern}（${parsed.error}）`);
  return parsed.value;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("A. urlPattern 匹配文法", () => {
  it("* 匹配任意 URL（含 query、跨段路径与非 ASCII）", () => {
    // 改坏 matchSegments 的空段分支（比如要求 segments 非空才返回 true）→ 全红。
    const { matcher } = parsedPattern("*");
    for (const url of [
      "https://a.example/x/y?q=1",
      "http://localhost:3000/",
      "https://h/api/%E4%BD%A0",
    ]) {
      expect(matcher(new URL(url)), url).toBe(true);
    }
  });

  it("*.json 按 originPath 后缀命中，.json 之后还有字符则不命中", () => {
    // 改坏「`*` 结尾/起始」的锚定分支（例如把 starEnd 当成恒 true）→ 后两条变 true，红。
    const { matcher } = parsedPattern("*.json");
    expect(matcher(new URL("https://example.com/data.json"))).toBe(true);
    expect(matcher(new URL("https://example.com/data.json?v=1"))).toBe(true);
    expect(matcher(new URL("https://example.com/data.jsonx"))).toBe(false);
    expect(matcher(new URL("https://example.com/a.json/b"))).toBe(false);
  });

  it("/api/* 是路径通配且 * 能跨段", () => {
    // 把 `*` 改成不跨 `/`（旧 glob 语义）→ `/api/v1/users` 变 false，红。
    const { matcher } = parsedPattern("/api/*");
    expect(matcher(new URL("https://example.com/api/v1/users"))).toBe(true);
    expect(matcher(new URL("https://example.com/api/"))).toBe(true);
    expect(matcher(new URL("https://example.com/apix"))).toBe(false);
  });

  it("绝对 URL 模式按 href 比较（协议/主机参与）", () => {
    // 把绝对 URL 分支误编译成 originPath 通配（丢掉 scheme）→ http 那条变 true，红。
    const { matcher } = parsedPattern("https://api.example.com/v1/*");
    expect(matcher(new URL("https://api.example.com/v1/users?x=1"))).toBe(true);
    expect(matcher(new URL("https://api.example.com/v2/users"))).toBe(false);
    expect(matcher(new URL("http://api.example.com/v1/users"))).toBe(false);
  });

  it("**/api/users 对 origin+pathname 通配且可跨段，但不命中更长路径", () => {
    // 把 `**` 当作「不跨段」→ 第二条变 false；把 target 换成含 query 的 href → 第三条变 false，红。
    const { matcher } = parsedPattern("**/api/users");
    expect(matcher(new URL("https://a.example.com/api/users"))).toBe(true);
    expect(matcher(new URL("https://a.example.com/v1/api/users"))).toBe(true);
    expect(matcher(new URL("https://a.example.com/v1/api/users?x=1"))).toBe(true);
    expect(matcher(new URL("https://a.example.com/api/users/1"))).toBe(false);
  });

  it("/api/users?page=2 连 query 比：page=3 与无 query 都不命中", () => {
    // 路径模式只要含 `?` 就必须切到 pathQuery；改回只看 pathname → 后两条变 true，红。
    const { matcher } = parsedPattern("/api/users?page=2");
    expect(matcher(new URL("https://h/api/users?page=2"))).toBe(true);
    expect(matcher(new URL("https://h/api/users?page=3"))).toBe(false);
    expect(matcher(new URL("https://h/api/users"))).toBe(false);
  });

  it("/api/users 是 pathname 模式：带 query 的请求仍然命中", () => {
    // 把无 `?` 的路径模式改成 pathQuery 比较 → 带 query 那条变 false，红。
    const { matcher } = parsedPattern("/api/users");
    expect(matcher(new URL("https://h/api/users"))).toBe(true);
    expect(matcher(new URL("https://h/api/users?page=3"))).toBe(true);
  });

  it("非 ASCII 路径经 encodeURI 归一后命中百分号编码请求", () => {
    // 删掉 compilePattern 里的 encodeURI（直接用原串比）→ 编码态 URL 变 false，红。
    const { matcher } = parsedPattern("/api/你好");
    expect(matcher(new URL("https://h/api/%E4%BD%A0%E5%A5%BD"))).toBe(true);
    expect(matcher(new URL("https://h/api/你好"))).toBe(true);
    expect(matcher(new URL("https://h/api/%E4%BD%A0%E5%A5%BD/x"))).toBe(false);
  });

  it("含 {} 的精确 URL 按字面量命中（不被当成分组）", () => {
    // 回退到 Playwright glob（`{id}` 当分组）或额外解码百分号 → 两条正例变 false，红。
    const { matcher } = parsedPattern("https://h/api/users/%7Bid%7D/profile");
    expect(matcher(new URL("https://h/api/users/%7Bid%7D/profile"))).toBe(true);
    expect(matcher(new URL("https://h/api/users/{id}/profile"))).toBe(true);
    expect(matcher(new URL("https://h/api/users/42/profile"))).toBe(false);
  });

  it("example.com/api 与 api* 在注册期报错（不留永不命中的规则）", () => {
    // 放宽 compilePattern 的第四档（return 一个永不命中 matcher）→ parse.ok 变 true，红。
    for (const pattern of ["example.com/api", "api*"]) {
      const parsed = parseMockRouteArgs({ urlPattern: pattern });
      expect(parsed.ok, pattern).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("urlPattern");
      expect(validateMockRouteArgs({ urlPattern: pattern }), pattern).toBeTypeOf("string");
    }
  });

  it("/regex/i 形状按路径处理，不再走用户正则", () => {
    // 恢复 `/regex/flags` 分支 → 该 pattern 会按正则匹配 /API/123/items，第二条变 true，红。
    const { matcher } = parsedPattern("/regex/i");
    expect(matcher(new URL("https://h/regex/i"))).toBe(true);
    expect(matcher(new URL("https://h/API/123/items"))).toBe(false);
  });

  it("通配符段数 32 是硬上界：32 段通过、33 段注册期报错", () => {
    // 去掉 compileGlob 的 patternSegmentMax 检查 → 33 段会 parse.ok，红。
    expect(validateMockRouteArgs({ urlPattern: "/" + "s*".repeat(32) })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/" + "s*".repeat(33) })).toContain("32");
  });

  it("16 段通配符对 2KB 非命中语料有界（2s 宽预算 + 正例必须命中）", () => {
    // 退回 RegExp/回溯实现 → 该语料旧实现实测 60s 未返回，2s 预算必红；正例保证不是「全都 false」。
    const { matcher } = parsedPattern("*" + "a*".repeat(15) + "b");
    expect(matcher(new URL("https://h/" + "a".repeat(16) + "b"))).toBe(true);
    const miss = new URL("https://h/" + "x".repeat(2_000));
    const started = Date.now();
    for (let index = 0; index < 50; index++) {
      expect(matcher(miss)).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("B. dispatcher 派发与优先级", () => {
  it("会话容量上限钉字面 50：第 50 条成功、第 51 条拒绝", async () => {
    // 改大 maxPerSession（或删容量检查）→ 第 51 条不再报错/常量 pin 变红。
    expect(MOCK_ROUTE_LIMITS.maxPerSession).toBe(50);
    const { page, ref } = harness();
    for (let index = 0; index < 50; index++) {
      const result = await register(page, ref, { urlPattern: `/r${index}` });
      expect(result.isError, `第 ${index + 1} 条`).toBeUndefined();
    }
    const overflow = await register(page, ref, { urlPattern: "/overflow" });
    expect(overflow.isError).toBe(true);
    expect(textOf(overflow)).toContain("50");
    expect(ref.mockRoutes).toHaveLength(50);
  });

  it("同页多条规则后注册优先", async () => {
    // dispatchRoute 改成正序遍历（从 0 开始）→ 命中 "first"，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { ruleId: "first", urlPattern: "/api", body: "first" });
    await register(page, ref, { ruleId: "second", urlPattern: "/api", body: "second" });
    const hit = await dispatch(fake, { url: "https://example.com/api" });
    expect(hit.calls.fulfill).toHaveLength(1);
    expect(hit.calls.fulfill[0]?.body).toBe("second");
    expect(ref.mockRoutes?.find((entry) => entry.id === "first")?.hitCount).toBe(0);
    expect(ref.mockRoutes?.find((entry) => entry.id === "second")?.hitCount).toBe(1);
  });

  it("不匹配任何规则时 fallback，不产生 fulfill/abort/命中", async () => {
    // dispatchRoute 末尾把 fallback 删掉（或误 fulfill 200）→ 计数断言红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", body: "ok" });
    const miss = await dispatch(fake, { url: "https://example.com/other" });
    expect(miss.calls.fallback).toBe(1);
    expect(miss.calls.fulfill).toHaveLength(0);
    expect(miss.calls.abort).toHaveLength(0);
    expect(ref.mockRoutes?.[0]?.hitCount).toBe(0);
    expect(ref.mockHits).toBeUndefined();
  });

  it("paused（enabled=false）规则被跳过并 fallthrough 到上一条", async () => {
    // 去掉 dispatchRoute 的 `!entry.enabled` 早退 → 会命中 paused 的 "second"，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { ruleId: "first", urlPattern: "/api", body: "first" });
    await register(page, ref, { ruleId: "second", urlPattern: "/api", body: "second" });
    await runMockTool("s1", ref, page, "set_mock_enabled", { ruleId: "second", enabled: false }, () => true);
    const hit = await dispatch(fake, { url: "https://example.com/api" });
    expect(hit.calls.fulfill[0]?.body).toBe("first");
    expect(ref.mockRoutes?.find((entry) => entry.id === "second")?.hitCount).toBe(0);
  });

  it("times 用尽后不再拦截，落到 fallback", async () => {
    // 去掉 `remainingTimes === 0` 判定（或耗尽后不置 enabled=false）→ 第二次会 fulfill，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", times: 1, body: "once" });
    const first = await dispatch(fake, { url: "https://example.com/api" });
    expect(first.calls.fulfill).toHaveLength(1);
    expect(ref.mockRoutes?.[0]).toMatchObject({ enabled: false, remainingTimes: 0 });
    const second = await dispatch(fake, { url: "https://example.com/api" });
    expect(second.calls.fallback).toBe(1);
    expect(second.calls.fulfill).toHaveLength(0);
  });
});

describe("C. 响应动作与序列", () => {
  it("静态步骤 fulfill 使用 statusCode/headers/body", async () => {
    // fulfill 参数丢掉 status/headers/body 任一 → 对捕获参数的 toEqual 红。
    const { fake, page, ref } = harness();
    await register(page, ref, {
      urlPattern: "/api",
      statusCode: 201,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    const hit = await dispatch(fake, { url: "https://example.com/api" });
    expect(hit.calls.fulfill[0]).toEqual({
      status: 201,
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    expect(ref.mockHits?.[0]).toMatchObject({ ruleId: "mock-1", stepIndex: 0, hitCount: 1 });
  });

  it("fail 步骤走 abort，成功 abort 后才记账", async () => {
    // fail 分支误 fulfill / 把 recordMockHit 放在 abort 之前但在 fail 分支 return 之后 → 红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", fail: "timedout" });
    const hit = await dispatch(fake, { url: "https://example.com/api" });
    expect(hit.calls.abort).toEqual(["timedout"]);
    expect(hit.calls.fulfill).toHaveLength(0);
    expect(ref.mockHits).toHaveLength(1);
    expect(ref.mockHits?.[0]?.ruleId).toBe("mock-1");
  });

  it("delayMs 到期后才 fulfill（24ms 不兑现、25ms 兑现）", async () => {
    // 删掉 fulfillMockStep 里的 sleep（立即 fulfill）→ 24ms 处断言红；把 delay 清零同样红。
    vi.useFakeTimers();
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", body: "late", delayMs: 25 });
    const fakeRequest = fakeRoute({ url: "https://example.com/api" });
    const pending = fake.dispatchRoute(fakeRequest.route);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(24);
    expect(fakeRequest.calls.fulfill).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fakeRequest.calls.fulfill).toHaveLength(1);
    expect(fakeRequest.calls.fulfill[0]?.body).toBe("late");
  });

  it("times:1 + delayMs:50 必须真的 fulfill 一次（回归「预算先扣成 0 再自废」）", async () => {
    // 把 enabled/remainingTimes 放进 fulfillMockStep 的在途判据 → 这次请求 fallback，fulfill 为 0，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", times: 1, delayMs: 50, body: "only-once" });
    const hit = await dispatch(fake, { url: "https://example.com/api" });
    expect(hit.calls.fulfill).toHaveLength(1);
    expect(hit.calls.fulfill[0]?.body).toBe("only-once");
    expect(hit.calls.abort).toHaveLength(0);
    expect(ref.mockRoutes?.[0]).toMatchObject({ enabled: false, remainingTimes: 0, hitCount: 1 });
  });

  it("sequence 逐步推进，最后一步重复", async () => {
    // sequenceIndex 不推进（恒 0）→ 后三次 body 全为 "one"；推进后不夹到末步 → 第四次越界/undefined，红。
    const { fake, page, ref } = harness();
    await register(page, ref, {
      urlPattern: "/seq",
      sequence: [{ body: "one" }, { body: "two" }, { body: "three" }],
    });
    const bodies: unknown[] = [];
    for (let index = 0; index < 4; index++) {
      const hit = await dispatch(fake, { url: "https://example.com/seq" });
      bodies.push(hit.calls.fulfill[0]?.body);
    }
    expect(bodies).toEqual(["one", "two", "three", "three"]);
    expect(ref.mockRoutes?.[0]?.sequenceIndex).toBe(2);
    expect(ref.mockRoutes?.[0]?.hitCount).toBe(4);
  });

  it("times:2 耗尽自动禁用；resume 后 sequence 从头开始", async () => {
    // set_mock_enabled(true) 不重置 sequenceIndex（或 remainingTimes 只加 1）→ 恢复后 body 变 "b"，红。
    const { fake, page, ref } = harness();
    await register(page, ref, {
      ruleId: "resume",
      urlPattern: "/seq",
      sequence: [{ body: "a" }, { body: "b" }],
      times: 2,
    });
    expect((await dispatch(fake, { url: "https://example.com/seq" })).calls.fulfill[0]?.body).toBe("a");
    expect((await dispatch(fake, { url: "https://example.com/seq" })).calls.fulfill[0]?.body).toBe("b");
    expect(ref.mockRoutes?.[0]).toMatchObject({ enabled: false, remainingTimes: 0, sequenceIndex: 1 });

    await runMockTool("s1", ref, page, "set_mock_enabled", { ruleId: "resume", enabled: true }, () => true);
    expect(ref.mockRoutes?.[0]).toMatchObject({ enabled: true, remainingTimes: 2, sequenceIndex: 0 });
    const resumed = await dispatch(fake, { url: "https://example.com/seq" });
    expect(resumed.calls.fulfill[0]?.body).toBe("a");
  });
});

describe("D. fetchReal", () => {
  it("无 status/headers/body 覆盖时 continue，不发真实 fetch", async () => {
    // 把 `patched` 判据删掉（一律 route.fetch）→ fetch 计数 1，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", fetchReal: true });
    const hit = await dispatch(fake, { url: "https://example.com/api" });
    expect(hit.calls.continue).toBe(1);
    expect(hit.calls.fetch).toBe(0);
    expect(hit.calls.fulfill).toHaveLength(0);
  });

  it("status+body 覆盖：一次 fetch + fulfill，body 覆盖时删旧 content-length/content-encoding/transfer-encoding", async () => {
    // stripLengthHeaders 失效（或大小写处理错）→ 三个 header 断言红；fetch 次数断言守住「只重发一次」。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", fetchReal: true, statusCode: 201, body: "patched" });
    const hit = await dispatch(fake, {
      url: "https://example.com/api",
      response: {
        status: 202,
        headers: {
          "x-real": "ok",
          "content-type": "application/json",
          "content-length": "123",
          "content-encoding": "gzip",
          "transfer-encoding": "chunked",
        },
        body: "real-body",
      },
    });
    expect(hit.calls.fetch).toBe(1);
    expect(hit.calls.fulfill).toHaveLength(1);
    const options = hit.calls.fulfill[0]!;
    expect(options.response).toBe(hit.response);
    expect(options.status).toBe(201);
    expect(options.body).toBe("patched");
    expect(options.headers).toMatchObject({ "x-real": "ok", "content-type": "application/json" });
    expect(options.headers).not.toHaveProperty("content-length");
    expect(options.headers).not.toHaveProperty("content-encoding");
    expect(options.headers).not.toHaveProperty("transfer-encoding");
    // dispose 必须发生，否则真实响应按体积驻留内存。
    expect(hit.response.disposed).toBe(true);
  });

  it("用户写大写的 Content-Length 覆盖也要被剔除", async () => {
    // mergeHeaders 不再小写化覆盖键 → 大写 "Content-Length" 幸存，缺键/大写断言红。
    const { fake, page, ref } = harness();
    await register(page, ref, {
      urlPattern: "/api",
      fetchReal: true,
      body: "patched",
      headers: { "Content-Length": "999" },
    });
    const hit = await dispatch(fake, {
      url: "https://example.com/api",
      response: { status: 200, headers: { "content-type": "application/json" }, body: "real" },
    });
    const headers = hit.calls.fulfill[0]?.headers as Record<string, string>;
    // 真实头仍在（防「把 headers 整个丢光」也能骗过下面两条否命题）。
    expect(headers["content-type"]).toBe("application/json");
    expect(Object.keys(headers).every((key) => key === key.toLowerCase())).toBe(true);
    expect(headers).not.toHaveProperty("content-length");
  });

  it("真实 content-length 超过 8MB → abort blockedbyresponse 且 dispose", async () => {
    // 删掉 realResponseRejection 的 too-large 分支 → 会 fulfill 9MB 响应，abort 为空，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/big", fetchReal: true, headers: { "x-mock": "1" } });
    const hit = await dispatch(fake, {
      url: "https://example.com/big",
      response: { status: 200, headers: { "content-length": "9000000", "content-type": "application/octet-stream" } },
    });
    expect(hit.calls.abort).toEqual(["blockedbyresponse"]);
    expect(hit.calls.fulfill).toHaveLength(0);
    expect(hit.response.disposed).toBe(true);
  });

  it("真实响应头声明 text/event-stream（已结束的响应）→ abort blockedbyresponse 且 dispose", async () => {
    // 删掉 realResponseRejection 的 SSE 分支 → 流式响应会走 fetch/fulfill，abort 为空，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/sse", fetchReal: true, headers: { "x-mock": "1" } });
    const hit = await dispatch(fake, {
      url: "https://example.com/sse",
      response: { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
    });
    expect(hit.calls.abort).toEqual(["blockedbyresponse"]);
    expect(hit.calls.fulfill).toHaveLength(0);
    expect(hit.response.disposed).toBe(true);
  });

  it("fetch 抛错 → abort failed，且不记录命中历史", async () => {
    // 把 recordMockHit 移回 try 之前（或失败分支也记账）→ mockHits 不再是 undefined，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/api", fetchReal: true, headers: { "x-mock": "1" } });
    const hit = await dispatch(fake, {
      url: "https://example.com/api",
      fetchError: new Error("network down"),
    });
    expect(hit.calls.fetch).toBe(1);
    expect(hit.calls.abort).toEqual(["failed"]);
    expect(hit.calls.fulfill).toHaveLength(0);
    expect(ref.mockHits).toBeUndefined();
  });

  it("body 覆盖时 fulfill 带 body，不覆盖时 fulfillment 不带 body 字段", async () => {
    // 不覆盖也硬塞 body:"" / 覆盖时漏传 body → Object.hasOwn 断言红。
    const withBody = harness();
    await register(withBody.page, withBody.ref, {
      urlPattern: "/api",
      fetchReal: true,
      statusCode: 201,
      body: "patched",
    });
    const bodyHit = await dispatch(withBody.fake, { url: "https://example.com/api" });
    expect(bodyHit.calls.fulfill[0]?.body).toBe("patched");

    const withoutBody = harness();
    await register(withoutBody.page, withoutBody.ref, {
      urlPattern: "/api",
      fetchReal: true,
      statusCode: 201,
    });
    const plainHit = await dispatch(withoutBody.fake, {
      url: "https://example.com/api",
      response: { status: 200, headers: { "content-type": "application/json" }, body: "real" },
    });
    const options = plainHit.calls.fulfill[0]!;
    expect(options.status).toBe(201);
    expect(Object.hasOwn(options, "body")).toBe(false);
    expect(plainHit.response.disposed).toBe(true);
  });
});

describe("E. 生命周期与清理", () => {
  it("clear_mocks 按 ruleId 清、未知 ruleId 报错、全清后 liveRoutes 为空且 dispatcher 惰性放行", async () => {
    // 清理后 dispatcher 仍读旧数组（或 clear 不 unroute）→ liveRoutes/fallback 断言红。
    const { fake, page, ref } = harness();
    await register(page, ref, { ruleId: "one", urlPattern: "/one" });
    await register(page, ref, { ruleId: "two", urlPattern: "/two" });
    const runtime = ref.mockRuntimes!.get(page)!;

    const one = await runMockTool("s1", ref, page, "clear_mocks", { ruleId: "one" }, () => true);
    expect(one.isError).toBeUndefined();
    expect(textOf(one)).toBe("已清除 1 个 Mock 规则");
    expect(ref.mockRoutes?.map((entry) => entry.id)).toEqual(["two"]);
    // "two" 仍需要 dispatcher，故不能反注册。
    expect(fake.liveRoutes).toHaveLength(1);

    const unknown = await runMockTool("s1", ref, page, "clear_mocks", { ruleId: "nope" }, () => true);
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toBe("未找到 Mock 规则：nope");
    expect(ref.mockRoutes?.map((entry) => entry.id)).toEqual(["two"]);

    const all = await runMockTool("s1", ref, page, "clear_mocks", {}, () => true);
    expect(all.isError).toBeUndefined();
    expect(textOf(all)).toBe("已清除 1 个 Mock 规则");
    expect(ref.mockRoutes).toBeUndefined();
    expect(fake.liveRoutes).toHaveLength(0);
    expect(fake.unrouteCalls).toHaveLength(1);

    // 即便 Playwright 侧 handler 还没真正摘掉，重读活数组也只会 fallback。
    const lingering = fakeRoute({ url: "https://example.com/two" });
    await runtime.handler(lingering.route);
    expect(lingering.calls.fallback).toBe(1);
    expect(lingering.calls.fulfill).toHaveLength(0);
  });

  it("清空前 drain 在途 handler，unroute 发生在 handler 结束之后", async () => {
    // 删掉 drainRuntime（直接 unroute）→ 59ms 处 unrouteCalls 已变 1，红；同时证明在途请求走 fallback 不双发。
    vi.useFakeTimers();
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/slow", body: "late", delayMs: 60 });
    const runtime = ref.mockRuntimes!.get(page)!;

    const pending = dispatch(fake, { url: "https://example.com/slow" });
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.inFlight).toBe(1);
    const clearing = clearMockRoutes(ref);
    expect(runtime.inFlight).toBe(1);
    expect(fake.unrouteCalls).toHaveLength(0);

    // 59ms：请求本身的 60ms 延迟还没到，drain 仍在等 → 绝不能先 unroute。
    await vi.advanceTimersByTimeAsync(59);
    expect(runtime.inFlight).toBe(1);
    expect(fake.unrouteCalls).toHaveLength(0);

    // 越过 60ms（+一个 drain 轮询周期，避免同刻计时器顺序影响判定）。
    await vi.advanceTimersByTimeAsync(21);
    const result = await clearing;
    expect(result).toEqual({ cleared: 1, failed: 0, skippedClosed: 0 });
    expect(runtime.inFlight).toBe(0);
    expect(fake.unrouteCalls).toHaveLength(1);

    const hit = await pending;
    // 清理时 entry.active 已被置 false：在途延迟响应必须交回网络，不能偷偷兑现。
    expect(hit.calls.fallback).toBe(1);
    expect(hit.calls.fulfill).toHaveLength(0);
  });

  it("resetMockState 同步清空：reset 后立刻 dispatch 就是 fallback", async () => {
    // resetMockState 改成 async/await 后再摘数组（或保留 mockRoutes）→ 同步断言与 fallback 红。
    const { page, ref } = harness();
    await register(page, ref, { ruleId: "reset-me", urlPattern: "*", body: "ok" });
    const runtime = ref.mockRuntimes!.get(page)!;
    const entry = ref.mockRoutes![0]!;

    resetMockState(ref);
    expect(ref.mockRoutes).toBeUndefined();
    expect(ref.mockHits).toBeUndefined();
    expect(ref.mockRuntimes).toBeUndefined();
    expect(entry.active).toBe(false);

    const hit = fakeRoute();
    await runtime.handler(hit.route);
    expect(hit.calls.fallback).toBe(1);
    expect(hit.calls.fulfill).toHaveLength(0);
  });

  it("换页（不同 Page 对象）后旧页 dispatcher 被 unroute", async () => {
    // resetMockState 不再反注册 runtimes（丢掉 unrouteRuntimes）→ 旧页 unrouteCalls 为 0，红。
    const first = harness("p1");
    const second = harness("p2");
    const ref = first.ref;
    await register(first.page, ref, { ruleId: "old", urlPattern: "*", body: "old" });
    expect(first.fake.liveRoutes).toHaveLength(1);

    ref.page = second.page;
    resetMockState(ref);
    await Promise.resolve();

    expect(first.fake.liveRoutes).toHaveLength(0);
    expect(first.fake.unrouteCalls).toHaveLength(1);
    expect(ref.mockRoutes).toBeUndefined();
    expect(ref.mockRuntimes).toBeUndefined();

    // 新页仍能正常安装与派发。
    await register(second.page, ref, { ruleId: "new", urlPattern: "*", body: "new" });
    const hit = await dispatch(second.fake);
    expect(hit.calls.fulfill[0]?.body).toBe("new");
  });

  it("关闭页规则在下次注册时被 prune，且不报错", async () => {
    // pruneClosedRoutes 不剔除 isClosed 的条目 → ids 里残留 "a"，或 active 仍 true，红。
    const first = harness("p1");
    const second = harness("p2");
    const ref = first.ref;
    await register(first.page, ref, { ruleId: "a", urlPattern: "/a" });
    const entryA = ref.mockRoutes![0]!;
    ref.page = second.page;
    await register(second.page, ref, { ruleId: "b", urlPattern: "/b" });
    expect(ref.mockRoutes?.map((entry) => entry.id)).toEqual(["a", "b"]);

    first.fake.closed = true;
    const result = await register(second.page, ref, { ruleId: "c", urlPattern: "/c" });
    expect(result.isError).toBeUndefined();
    expect(entryA.active).toBe(false);
    expect(ref.mockRoutes?.map((entry) => entry.id)).toEqual(["b", "c"]);
    expect(ref.mockRuntimes?.has(first.page)).toBe(false);
    expect(ref.mockRuntimes?.has(second.page)).toBe(true);
  });

  it("FakePage.route 抛错 → 返回错误且不留规则/不留 liveRoutes", async () => {
    // installRuntime 失败后不回滚数组 → ref.mockRoutes 非空，红；不回滚 handler → liveRoutes 非空，红。
    const { fake, page, ref } = harness();
    fake.route = (async () => {
      throw new Error("route failed");
    }) as unknown as Page["route"];

    const result = await register(page, ref, { urlPattern: "*" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("注册 Mock 路由失败");
    expect(ref.mockRoutes).toBeUndefined();
    expect(ref.mockRuntimes).toBeUndefined();
    expect(fake.liveRoutes).toHaveLength(0);
  });

  it("安装后 isCurrent=false → 回滚新规则并 unroute", async () => {
    // 删掉 runMockTool 的 isCurrent 检查 → 规则被保留，isError 为 undefined，红。
    const { fake, page, ref } = harness();
    let current = true;
    const pending = register(page, ref, { urlPattern: "*" }, () => current);
    current = false;
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("会话或页面已变化");
    expect(ref.mockRoutes).toBeUndefined();
    expect(ref.mockRuntimes).toBeUndefined();
    expect(fake.liveRoutes).toHaveLength(0);
    expect(fake.unrouteCalls).toHaveLength(1);
  });
});

describe("F. list_mocks 清单", () => {
  it("紧凑 JSON 可解析：fail 步骤无 statusCode，times 未设置时无 remainingTimes", async () => {
    // 恢复缩进 JSON / 给 fail 步骤补默认 200 / 给未设置 times 补 remainingTimes → 三条断言各自红。
    const { page, ref } = harness();
    await register(page, ref, { ruleId: "boom", urlPattern: "/boom", fail: "timedout" });
    await register(page, ref, { ruleId: "plain", urlPattern: "/plain", body: "ok" });
    const text = textOf(listMockRoutes(ref));
    expect(text).not.toContain("\n");
    const listed = JSON.parse(text) as {
      count: number;
      mocks: Array<{
        ruleId: string;
        steps: Array<Record<string, unknown>>;
        remainingTimes?: number;
      }>;
    };
    expect(listed.count).toBe(2);
    const boom = listed.mocks.find((mock) => mock.ruleId === "boom")!;
    const plain = listed.mocks.find((mock) => mock.ruleId === "plain")!;
    expect(boom.steps[0]).not.toHaveProperty("statusCode");
    expect(boom.steps[0]?.fail).toBe("timedout");
    expect(boom).not.toHaveProperty("remainingTimes");
    expect(plain.steps[0]?.statusCode).toBe(200);
  });

  it("命中后 hitCount/lastHitAt/sequenceIndex 如实反映", async () => {
    // 三个字段任一不更新（或 list 投影错位）→ 本用例红。
    const { fake, page, ref } = harness();
    await register(page, ref, {
      ruleId: "seq",
      urlPattern: "/seq",
      sequence: [{ body: "a" }, { body: "b" }],
    });
    await dispatch(fake, { url: "https://example.com/seq" });
    const listed = JSON.parse(textOf(listMockRoutes(ref))) as {
      mocks: Array<{ hitCount: number; lastHitAt?: number; sequenceIndex: number; currentPage: boolean }>;
    };
    const mock = listed.mocks[0]!;
    expect(mock.hitCount).toBe(1);
    expect(mock.sequenceIndex).toBe(1);
    expect(typeof mock.lastHitAt).toBe("number");
    expect(mock.lastHitAt).toBeGreaterThan(0);
    expect(mock.currentPage).toBe(true);
  });

  it("命中历史上限 200：滑窗保留最新计数", async () => {
    // 删掉 hitHistoryMax 的 splice（或改成保留最旧）→ 长度 201 / 首个 hitCount 变 1，红。
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "*" });
    for (let index = 0; index < 201; index++) {
      await dispatch(fake);
    }
    expect(ref.mockHits).toHaveLength(200);
    expect(ref.mockHits?.[0]?.hitCount).toBe(2);
    expect(ref.mockHits?.at(-1)?.hitCount).toBe(201);
  });
});

describe("G. earlyMockToolResult 早退", () => {
  it("list_mocks 恒早退（无规则时也直接给清单）", () => {
    // 删掉 list_mocks 分支 → 返回 undefined，红。
    const result = earlyMockToolResult("list_mocks", undefined, {});
    expect(result).toBeDefined();
    const listed = JSON.parse(textOf(result)) as { count: number; mocks: unknown[] };
    expect(listed.count).toBe(0);
    expect(listed.mocks).toEqual([]);
  });

  it("空清除返回「已清除 0 个 Mock 规则」且不是错误", () => {
    // 删掉空清除早退（交给主流程建页）→ 返回值变 undefined，红。
    const { ref } = harness();
    const result = earlyMockToolResult("clear_mocks", ref, {});
    expect(result).toBeDefined();
    expect(result?.isError).toBeUndefined();
    expect(textOf(result)).toBe("已清除 0 个 Mock 规则");
  });

  it("未知 ruleId 清除在早退阶段报错", () => {
    // 删掉 clear_mocks 的未知 ruleId 检查 → 返回 undefined（先弹审批），红。
    const { ref } = harness();
    const result = earlyMockToolResult("clear_mocks", ref, { ruleId: "missing" });
    expect(result?.isError).toBe(true);
    expect(textOf(result)).toBe("未找到 Mock 规则：missing");
  });

  it("set_mock_enabled 未知 ruleId 在早退阶段报错", () => {
    // 删掉 set_mock_enabled 分支 → 返回 undefined，红。
    const { ref } = harness();
    const result = earlyMockToolResult("set_mock_enabled", ref, { ruleId: "missing", enabled: true });
    expect(result?.isError).toBe(true);
    expect(textOf(result)).toContain("未找到 Mock 规则");
  });

  it("有规则/有目标时清空与启停都交回主流程", async () => {
    // 让「有规则」也早退（clear/set 提前返回结果）→ 对应 toBeUndefined 断言变红。
    const { page, ref } = harness();
    await register(page, ref, { ruleId: "one", urlPattern: "*", body: "ok" });
    expect(earlyMockToolResult("clear_mocks", ref, {})).toBeUndefined();
    expect(earlyMockToolResult("set_mock_enabled", ref, { ruleId: "one", enabled: false })).toBeUndefined();
    expect(earlyMockToolResult("mock_route", ref, { urlPattern: "*" })).toBeUndefined();
    // list_mocks 与「规则不存在」仍然早退。
    expect(earlyMockToolResult("list_mocks", ref, {})).toBeDefined();
    expect(earlyMockToolResult("set_mock_enabled", ref, { ruleId: "other", enabled: true })?.isError).toBe(true);
  });
});

describe("H. 红队回归项（并发预算 / reset drain / 命中记账 / upsert / 失败出口）", () => {
  it("times:1 + requestHeaders 并发：只兑现一次、预算不为负、resume 归零", async () => {
    // 把预算判定/扣减排在 await matchEntry 之后会重新引入竞态；扣减改回
    // `remainingTimes--`（允许负数）或去掉 resume 的归零，都会红。
    const { fake, page, ref } = harness();
    await register(page, ref, {
      urlPattern: "/race",
      times: 1,
      requestHeaders: { "x-a": "1" },
      body: "ok",
    });
    const first = fakeRoute({ url: "https://h/race", headers: { "x-a": "1" } });
    const second = fakeRoute({ url: "https://h/race", headers: { "x-a": "1" } });
    await Promise.all([fake.dispatchRoute(first.route), fake.dispatchRoute(second.route)]);
    const delivered = first.calls.fulfill.length + second.calls.fulfill.length;
    const passed = first.calls.fallback + second.calls.fallback;
    expect(delivered).toBe(1);
    expect(passed).toBe(1);
    const entry = ref.mockRoutes![0]!;
    expect(entry.remainingTimes).toBe(0);
    expect(entry.hitCount).toBe(1);

    await runMockTool("s1", ref, page, "set_mock_enabled", { ruleId: entry.id, enabled: true }, () => true);
    expect(entry.remainingTimes).toBe(1);
    const resumed = await dispatch(fake, { url: "https://h/race", headers: { "x-a": "1" } });
    expect(resumed.calls.fulfill).toHaveLength(1);
  });

  it("resetMockState 也 drain 在途 handler 后才 unroute（否则 fetchReal 会双发真实请求）", async () => {
    // 把 unrouteRuntimes 改回「直接 unroute，不 drain」→ 59ms 处就会见到 unrouteCalls=1，红。
    vi.useFakeTimers();
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/slow", body: "late", delayMs: 60 });
    const runtime = ref.mockRuntimes!.get(page)!;
    const pending = dispatch(fake, { url: "https://example.com/slow" });
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.inFlight).toBe(1);

    resetMockState(ref);
    expect(ref.mockRuntimes).toBeUndefined();
    await vi.advanceTimersByTimeAsync(59);
    expect(fake.unrouteCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(61);
    const hit = await pending;
    expect(fake.unrouteCalls).toHaveLength(1);
    expect(hit.calls.fallback).toBe(1);
    expect(hit.calls.fulfill).toHaveLength(0);
  });

  it("清理期间 fallback 的请求不写命中历史（get_network 不会误标 mocked）", async () => {
    // 命中记账移回「投递之前」或删掉 outcome 判定 → ref.mockHits 会多出一条，红。
    vi.useFakeTimers();
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/x", body: "late", delayMs: 40 });
    const pending = dispatch(fake, { url: "https://example.com/x" });
    await vi.advanceTimersByTimeAsync(0);
    const clearing = clearMockRoutes(ref);
    await vi.advanceTimersByTimeAsync(61);
    await clearing;
    const hit = await pending;
    expect(hit.calls.fallback).toBe(1);
    expect(hit.calls.fulfill).toHaveLength(0);
    expect(ref.mockHits).toBeUndefined();
  });

  it("同 ruleId 再注册 = 原地替换：仍只有一条 dispatcher，只看到新配置", async () => {
    const { fake, page, ref } = harness();
    await register(page, ref, { ruleId: "r1", urlPattern: "/u", body: "one" });
    const oldEntry = ref.mockRoutes![0]!;
    await register(page, ref, { ruleId: "r1", urlPattern: "/u", body: "two" });
    expect(fake.routeCalls).toHaveLength(1);
    expect(ref.mockRoutes).toHaveLength(1);
    expect(oldEntry.active).toBe(false);
    const hit = await dispatch(fake, { url: "https://h/u" });
    expect(String(hit.calls.fulfill[0]!.body)).toBe("two");
  });

  it("反注册失败如实报错，规则仍被清除（不可见即不拦）", async () => {
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "*", body: "x" });
    fake.unroute = async () => {
      throw new Error("unroute boom");
    };
    const cleared = await runMockTool("s1", ref, page, "clear_mocks", {}, () => true);
    expect(cleared.isError).toBe(true);
    expect(textOf(cleared)).toContain("反注册失败");
    expect(ref.mockRoutes).toBeUndefined();
  });

  it("mock_route 无活动页时直接报错", async () => {
    const result = await runMockTool("s1", { page: undefined }, undefined, "mock_route", { urlPattern: "*" }, () => true);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("需要活动页面");
  });

  it("times × fetchReal：预算耗尽后不再重发真实请求", async () => {
    const { fake, page, ref } = harness();
    await register(page, ref, { urlPattern: "/f", times: 1, fetchReal: true, statusCode: 201 });
    const first = await dispatch(fake, {
      url: "https://h/f",
      response: { status: 200, headers: { "content-type": "application/json" }, body: "real" },
    });
    expect(first.calls.fetch).toBe(1);
    expect(first.calls.fulfill[0]!.status).toBe(201);
    const second = await dispatch(fake, { url: "https://h/f" });
    expect(second.calls.fetch).toBe(0);
    expect(second.calls.fallback).toBe(1);
  });

  it("mock_route 返回命中回执并支持 waitForHit / scope='session' 跨页存活（P2-7）", async () => {
    vi.useFakeTimers();
    const { fake, page, ref } = harness();
    // 1. waitForHit 超时：明确返回 matched:false, timedOut:true
    const timedOutPending = runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { urlPattern: "/api/miss", body: "{}", waitForHit: true, timeoutMs: 50 },
      () => true,
    );
    await vi.advanceTimersByTimeAsync(51);
    const timedOutParsed = JSON.parse(textOf(await timedOutPending)) as { matched: boolean; timedOut?: boolean };
    expect(timedOutParsed.matched).toBe(false);
    expect(timedOutParsed.timedOut).toBe(true);

    // 2. waitForHit 命中 + scope:'session' 跨页存活
    const pendingHit = runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "sess-1", urlPattern: "/api/orders", body: "ok", scope: "session", waitForHit: true, timeoutMs: 200 },
      () => true,
    );
    await vi.advanceTimersByTimeAsync(0);
    await dispatch(fake, { url: "https://example.com/api/orders" });
    const hitParsed = JSON.parse(textOf(await pendingHit)) as { ruleId: string; scope: string; matched: boolean; hitCount: number; timedOut?: boolean };
    expect(hitParsed).toMatchObject({
      ruleId: "sess-1",
      scope: "session",
      matched: true,
      hitCount: 1,
      timedOut: false,
    });

    // 切到新页后 session 级规则自动挂到 page2，page 级规则被清除
    await register(page, ref, { ruleId: "page-only", urlPattern: "/only", body: "x" });
    const fake2 = new FakePage("mock-2");
    const page2 = fake2 as unknown as Page;
    (ref as { page: Page }).page = page2;
    await rebindMockStateOnPageChange(ref, page2);
    expect(ref.mockRoutes?.map((e) => e.id)).toEqual(["sess-1"]);
    const hitOnPage2 = await dispatch(fake2, { url: "https://example.com/api/orders" });
    expect(String(hitOnPage2.calls.fulfill[0]!.body)).toBe("ok");

    // 禁用规则立即唤醒 waitForHit 并返回 cancelledReason="disabled"，不等满超时
    const pendingDisabled = runMockTool(
      "s1",
      ref,
      page2,
      "mock_route",
      { ruleId: "to-disable", urlPattern: "/api/wait", body: "ok", waitForHit: true, timeoutMs: 60_000 },
      () => true,
    );
    await vi.advanceTimersByTimeAsync(0);
    await runMockTool("s1", ref, page2, "set_mock_enabled", { ruleId: "to-disable", enabled: false }, () => true);
    const disabledParsed = JSON.parse(textOf(await pendingDisabled)) as { matched: boolean; cancelledReason?: string };
    expect(disabledParsed.matched).toBe(false);
    expect(disabledParsed.cancelledReason).toBe("disabled");
  });
});


describe("可视化测试增强：大响应、挂起放行与批量注册", () => {
  it("body 支持超过旧 16KiB 上限的大列表，1MiB 以上仍明确拒绝", () => {
    expect(validateMockRouteArgs({ urlPattern: "/large", body: "x".repeat(20_000) })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/large", body: "x".repeat(MOCK_ROUTE_LIMITS.bodyMaxBytes + 1) })).toContain("body");
  });

  it("hold:true 在路由层等待而不持工具锁，releasePending 后才 fulfill", async () => {
    const { fake, page, ref } = harness("hold");
    await register(page, ref, { ruleId: "loading", urlPattern: "/api/loading", hold: true, body: "done" });
    const pending = dispatch(fake, { url: "https://example.com/api/loading" });
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.waitFor(() => expect(ref.mockRoutes?.[0]?.pendingHolds?.size).toBe(1));
    expect(settled).toBe(false);
    const released = await runMockTool("s1", ref, page, "set_mock_enabled", { ruleId: "loading", releasePending: true }, () => true);
    expect(JSON.parse(textOf(released))).toMatchObject({ releasedPending: 1, enabled: true });
    const hit = await pending;
    expect(hit.calls.fulfill).toHaveLength(1);
    expect(hit.calls.fulfill[0]?.body).toBe("done");
  });

  it("batch 一次注册多规则并复用 dispatcher；预校验失败不产生半批规则", async () => {
    const { fake, page, ref } = harness("batch");
    const result = await register(page, ref, {
      batch: [
        { ruleId: "a", urlPattern: "/api/a", body: "A" },
        { ruleId: "b", urlPattern: "/api/b", body: "B" },
      ],
    });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(textOf(result))).toMatchObject({ completed: 2, failed: 0, ruleIds: ["a", "b"] });
    expect(ref.mockRoutes).toHaveLength(2);
    expect((await dispatch(fake, { url: "https://example.com/api/a" })).calls.fulfill[0]?.body).toBe("A");
    expect((await dispatch(fake, { url: "https://example.com/api/b" })).calls.fulfill[0]?.body).toBe("B");

    const before = ref.mockRoutes?.length;
    const invalid = await register(page, ref, {
      batch: [
        { ruleId: "valid", urlPattern: "/api/valid", body: "ok" },
        { ruleId: "invalid", urlPattern: "not-a-pattern", body: "bad" },
      ],
    });
    expect(invalid.isError).toBe(true);
    expect(ref.mockRoutes).toHaveLength(before!);
    expect(ref.mockRoutes?.some((entry) => entry.id === "valid")).toBe(false);
  });

  it("hold + times=1 放行仍兑现 Mock，绝不因预算耗尽放回真实网络", async () => {
    const { fake, page, ref } = harness("hold-times");
    await register(page, ref, { ruleId: "once", urlPattern: "/api/once", hold: true, body: "mock-once", times: 1 });
    const pending = dispatch(fake, { url: "https://example.com/api/once", method: "POST" });
    await vi.waitFor(() => expect(ref.mockRoutes?.[0]?.pendingHolds?.size).toBe(1));
    const released = await runMockTool("s1", ref, page, "set_mock_enabled", { ruleId: "once", releasePending: true }, () => true);
    expect(JSON.parse(textOf(released))).toMatchObject({ releasedPending: 1, releasedPendingTo: "mock", remainingTimes: 0 });
    const hit = await pending;
    expect(hit.calls.fulfill[0]?.body).toBe("mock-once");
    expect(hit.calls.fallback).toBe(0);
  });

  it("sequence 的正常后续命中不提前释放其他 hold；releasePending 才放行", async () => {
    const { fake, page, ref } = harness("hold-sequence");
    await register(page, ref, {
      ruleId: "seq",
      urlPattern: "/api/seq",
      sequence: [{ hold: true, body: "loading" }, { body: "done" }],
    });
    const first = dispatch(fake, { url: "https://example.com/api/seq" });
    await vi.waitFor(() => expect(ref.mockRoutes?.[0]?.pendingHolds?.size).toBe(1));
    const second = await dispatch(fake, { url: "https://example.com/api/seq" });
    expect(second.calls.fulfill[0]?.body).toBe("done");
    expect(ref.mockRoutes?.[0]?.pendingHolds?.size).toBe(1);
    await runMockTool("s1", ref, page, "set_mock_enabled", { ruleId: "seq", releasePending: true }, () => true);
    expect((await first).calls.fulfill[0]?.body).toBe("loading");
  });

  it("session 规则在来源 tab 关闭时释放 hold；第 33 个并发 hold 有界失败而非无界堆积", async () => {
    const { fake, page, ref } = harness("hold-close");
    await register(page, ref, { ruleId: "session-hold", scope: "session", urlPattern: "/api/session", hold: true, body: "held" });
    const pending = dispatch(fake, { url: "https://example.com/api/session" });
    await vi.waitFor(() => expect(ref.mockRoutes?.[0]?.pendingHolds?.size).toBe(1));
    await page.close();
    expect((await pending).calls.fallback).toBe(1);
    expect(ref.mockRoutes?.[0]?.pendingHolds?.size ?? 0).toBe(0);

    const { fake: busyFake, page: busyPage, ref: busyRef } = harness("hold-cap");
    await register(busyPage, busyRef, { ruleId: "cap", urlPattern: "/api/cap", hold: true, body: "held" });
    const waits = Array.from({ length: MOCK_ROUTE_LIMITS.holdMaxPending }, (_, index) => dispatch(busyFake, { url: `https://example.com/api/cap?i=${index}` }));
    await vi.waitFor(() => expect(busyRef.mockRoutes?.[0]?.pendingHolds?.size).toBe(MOCK_ROUTE_LIMITS.holdMaxPending));
    const overflow = await dispatch(busyFake, { url: "https://example.com/api/cap?i=overflow" });
    expect(overflow.calls.abort).toEqual(["failed"]);
    expect(overflow.calls.fallback).toBe(0);
    await runMockTool("s1", busyRef, busyPage, "set_mock_enabled", { ruleId: "cap", releasePending: true }, () => true);
    await Promise.all(waits);
  });

  it("body 按 UTF-8 字节计量，且会话级正文总预算超限明确拒绝", async () => {
    expect(validateMockRouteArgs({ urlPattern: "/cjk", body: "中".repeat(MOCK_ROUTE_LIMITS.bodyMaxBytes) })).toContain("字节");
    const { page, ref } = harness("body-total");
    for (let index = 0; index < 8; index++) {
      const ok = await register(page, ref, { ruleId: `large-${index}`, urlPattern: `/large/${index}`, body: "x".repeat(MOCK_ROUTE_LIMITS.bodyMaxBytes) });
      expect(ok.isError).toBeUndefined();
    }
    const rejected = await register(page, ref, { ruleId: "overflow", urlPattern: "/large/overflow", body: "x" });
    expect(rejected.isError).toBe(true);
    expect(textOf(rejected)).toContain("正文总量");
    expect(ref.mockRoutes?.some((entry) => entry.id === "overflow")).toBe(false);
  });

  it("batch 拒绝顶层规则字段，并准确报告第 0/1 条运行期失败", async () => {
    expect(validateMockRouteArgs({ batch: [{ urlPattern: "/a" }], body: "ignored" })).toContain("顶层规则字段");
    const { page, ref } = harness("batch-runtime");
    for (let index = 0; index < MOCK_ROUTE_LIMITS.maxPerSession; index++) {
      await register(page, ref, { ruleId: `seed-${index}`, urlPattern: `/seed/${index}`, body: "x" });
    }
    const firstFailure = await register(page, ref, { batch: [{ ruleId: "no-room", urlPattern: "/no-room" }] });
    expect(JSON.parse(textOf(firstFailure))).toMatchObject({ completed: 0, failed: 1, failedIndex: 0, unattempted: 0, partialFailure: false, registeredRuleIds: [] });

    const { page: page2, ref: ref2 } = harness("batch-runtime-second");
    for (let index = 0; index < MOCK_ROUTE_LIMITS.maxPerSession - 1; index++) {
      await register(page2, ref2, { ruleId: `seed-${index}`, urlPattern: `/seed/${index}`, body: "x" });
    }
    const secondFailure = await register(page2, ref2, {
      batch: [
        { ruleId: "accepted", urlPattern: "/accepted", body: "ok" },
        { ruleId: "no-room", urlPattern: "/no-room", body: "bad" },
      ],
    });
    expect(JSON.parse(textOf(secondFailure))).toMatchObject({ completed: 1, failed: 1, failedIndex: 1, unattempted: 0, partialFailure: true, registeredRuleIds: ["accepted"] });
  });

  it("BVT #9/#12：支持 delayMs>5000（最高 30000ms）、bodyPath 本地大文件加载与越界拦截，且未传 waitForHit 时不返回歧义 matched:false", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { admitSavePath } = await import("./screenshotTool");
    const { createMockBodyPathReader } = await import("./mockTools");

    expect(validateMockRouteArgs({ urlPattern: "/slow", delayMs: 10_000, body: "ok" })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/too-slow", delayMs: 30_001, body: "ok" })).toContain("delayMs");
    expect(validateMockRouteArgs({ urlPattern: "/conflict", body: "a", bodyPath: "fixture.json" })).toContain("互斥");

    const ws = mkdtempSync(join(tmpdir(), "cs-mock-bvt-"));
    const outside = mkdtempSync(join(tmpdir(), "cs-mock-outside-"));
    try {
      const bigPayload = JSON.stringify({ rows: Array.from({ length: 1600 }, (_, i) => ({ id: i, label: `item-${i}-padding-text` })) });
      expect(bigPayload.length).toBeGreaterThan(64 * 1024);
      const fixturePath = join(ws, "big-list.json");
      writeFileSync(fixturePath, bigPayload, "utf8");
      const outsidePath = join(outside, "secret.json");
      writeFileSync(outsidePath, "{}", "utf8");

      const reader = createMockBodyPathReader((raw) => admitSavePath(raw, { roots: [ws] }));
      const { fake, page, ref } = harness("bvt-body-path");
      const denied = await runMockTool("s1", ref, page, "mock_route", { urlPattern: "/api/rows", bodyPath: outsidePath }, () => true, reader);
      expect(denied.isError).toBe(true);
      expect(textOf(denied)).toContain("outside-roots");

      const registered = await runMockTool(
        "s1",
        ref,
        page,
        "mock_route",
        { ruleId: "rows-1600", urlPattern: "/api/rows", bodyPath: "big-list.json", headers: { "content-type": "application/json" } },
        () => true,
        reader,
      );
      expect(registered.isError).toBeUndefined();
      const regJson = JSON.parse(textOf(registered)) as Record<string, unknown>;
      // #12: 未传 waitForHit 时绝不返回误导性的 matched:false / timedOut:true
      expect("matched" in regJson).toBe(false);
      expect("timedOut" in regJson).toBe(false);
      expect(String(regJson.scopeNote ?? "")).toContain("scope:'session'");

      const hit = await dispatch(fake, { url: "https://example.com/api/rows" });
      expect(Buffer.isBuffer(hit.calls.fulfill[0]?.body)).toBe(true);
      expect((hit.calls.fulfill[0]?.body as Buffer).toString("utf8")).toBe(bigPayload);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("Windows 反馈 #3：同 URL 下带 requestBodyContains 的具体规则恒优先于通用规则（含 batch 顺序与覆盖重注册），且 batch 中 times 生效并回显", async () => {
    const { fake, page, ref } = harness("specificity-and-batch-times");

    // 1) batch 中先放具体规则（times:1 + requestBodyContains），后放同 URL 通用规则：
    //    具体规则必须优先命中 1 次并扣减 remainingTimes→0，第二次同请求再落回通用规则！
    const batchRes = await register(page, ref, {
      batch: [
        {
          ruleId: "detail-once",
          urlPattern: "/api/schedule/rpc",
          requestBodyContains: '"action":"getDetail"',
          times: 1,
          body: '{"kind":"detail-once"}',
        },
        {
          ruleId: "calendar-generic",
          urlPattern: "/api/schedule/rpc",
          body: '{"kind":"calendar-stats"}',
        },
      ],
    });
    expect(batchRes.isError).toBeUndefined();
    const batchJson = JSON.parse(textOf(batchRes)) as {
      completed: number;
      results: Array<{ ruleId: string; times?: number; remainingTimes?: number; specificity: number }>;
    };
    expect(batchJson.completed).toBe(2);
    expect(batchJson.results[0]).toMatchObject({ ruleId: "detail-once", times: 1, remainingTimes: 1 });
    expect(batchJson.results[0]!.specificity).toBeGreaterThan(batchJson.results[1]!.specificity);

    // 首次详情请求：命中更具体的 detail-once（而非后注册的 calendar-generic）
    const firstDetail = await dispatch(fake, {
      url: "https://example.com/api/schedule/rpc",
      method: "POST",
      postData: '{"action":"getDetail","id":42}',
    });
    expect(firstDetail.calls.fulfill[0]?.body).toBe('{"kind":"detail-once"}');
    expect(ref.mockHits?.at(-1)?.ruleId).toBe("detail-once");

    // 统计请求：不满足 detail-once 的 bodyContains → 命中 calendar-generic
    const stats = await dispatch(fake, {
      url: "https://example.com/api/schedule/rpc",
      method: "POST",
      postData: '{"action":"getStats"}',
    });
    expect(stats.calls.fulfill[0]?.body).toBe('{"kind":"calendar-stats"}');
    expect(ref.mockHits?.at(-1)?.ruleId).toBe("calendar-generic");

    // 第二次详情请求：detail-once 的 times:1 已用尽并自动禁用 → 落回 calendar-generic
    const secondDetail = await dispatch(fake, {
      url: "https://example.com/api/schedule/rpc",
      method: "POST",
      postData: '{"action":"getDetail","id":42}',
    });
    expect(secondDetail.calls.fulfill[0]?.body).toBe('{"kind":"calendar-stats"}');
    expect(ref.mockHits?.at(-1)?.ruleId).toBe("calendar-generic");

    // 2) 先注册具体规则再覆盖重注册通用规则（或单独后注册通用规则）：具体规则依然胜出
    await register(page, ref, {
      ruleId: "detail-always",
      urlPattern: "/api/schedule/rpc",
      requestBodyContains: '"action":"getDetail"',
      body: '{"kind":"detail-always"}',
    });
    await register(page, ref, {
      ruleId: "calendar-generic",
      urlPattern: "/api/schedule/rpc",
      body: '{"kind":"calendar-stats-v2"}',
    });
    const detailAgain = await dispatch(fake, {
      url: "https://example.com/api/schedule/rpc",
      method: "POST",
      postData: '{"action":"getDetail","id":99}',
    });
    expect(detailAgain.calls.fulfill[0]?.body).toBe('{"kind":"detail-always"}');

    // list_mocks 回显 specificity
    const listed = JSON.parse(textOf(await runMockTool("s1", ref, page, "list_mocks", {}, () => true))) as {
      mocks: Array<{ ruleId: string; specificity: number }>;
    };
    const detailEntry = listed.mocks.find((m) => m.ruleId === "detail-always")!;
    const genericEntry = listed.mocks.find((m) => m.ruleId === "calendar-generic")!;
    expect(detailEntry.specificity).toBeGreaterThan(genericEntry.specificity);

    // Review 回归：batch > 5 摘要与门禁不再截断第 6 条起的 pattern / fetchReal / Set-Cookie 披露
    const sixBatch = {
      batch: [
        { urlPattern: "/r1", method: "GET", fetchReal: true, body: "1" },
        { urlPattern: "/r2", body: "2" },
        { urlPattern: "/r3", body: "3" },
        { urlPattern: "/r4", body: "4" },
        { urlPattern: "/r5", body: "5" },
        { urlPattern: "/r6", method: "POST", fetchReal: true, headers: { "Set-Cookie": "sid=abc" }, body: "6" },
      ],
    };
    const sum = summarizeMockRouteArgs(sixBatch);
    expect(sum).toContain("/r1");
    expect(sum).toContain("/r6");
    const reason = mockRouteGateReason(sixBatch);
    expect(reason).toContain("第 1 条");
    expect(reason).toContain("第 6 条");
    expect(reason).toContain("Set-Cookie");
  });
});
