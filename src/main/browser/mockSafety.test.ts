/**
 * Mock 安全护栏与冲突诊断测试（S-2 P1）。
 * 复用共享 `__fixtures__/fakePage` + `__fixtures__/fakeRoute`（契约 204）。
 */

import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { FakePage } from "./__fixtures__/fakePage";
import { fakeRoute } from "./__fixtures__/fakeRoute";
import { validateMockRouteArgs, mockRuleSpecificity } from "./mockRouteSpec";
import { detectShadowedMockRules, isMockRuleActiveOnCurrentPage } from "./mockSafety";
import {
  clearMockRoutes,
  earlyMockToolResult,
  listMockRoutes,
  rebindMockStateOnPageChange,
  runMockTool,
} from "./mockTools";
import { runNetworkTool } from "./networkTool";
import type { PageRuntimeSession } from "./pageRuntimeSession";
import { createTestPageSession } from "./pageSessionTestHelpers";
import { resolveEffectiveUnmatchedPolicy, type SessionBucket } from "./sessionBucket";
import type { PageToolResult } from "./toolResult";

function harness(tag = "mock-safety"): { fake: FakePage; page: Page; ref: SessionBucket; ps: PageRuntimeSession } {
  const fake = new FakePage(tag);
  const page = fake as unknown as Page;
  const { bucket, session } = createTestPageSession(page);
  return { fake, page, ref: bucket, ps: session };
}

function textOf(result: PageToolResult | undefined): string {
  const first = result?.content[0];
  return first?.type === "text" ? first.text : "";
}

describe("mockSafety — 未命中写保护 / method 偏差 / priority / 规则遮蔽 / mocksLost", () => {
  it("unmatchedPolicy='block-writes' 阻断未命中写请求（绝不 fallback 真实后端）并放行 GET 与已命中 Mock", async () => {
    const { fake, page, ref } = harness("block-writes");

    // 1) 先启用未命中写保护，再注册一个 POST /api/allowed 的 mock 规则
    const guardRes = await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { unmatchedPolicy: "block-writes" },
      () => true,
    );
    expect(guardRes.isError).toBeUndefined();
    expect(JSON.parse(textOf(guardRes))).toMatchObject({ ok: true, unmatchedPolicy: "block-writes" });

    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "post-save", urlPattern: "*/api/allowed", method: "POST", statusCode: 200, body: '{"mocked":true}' },
      () => true,
    );

    // 2) 未命中写请求 DELETE /api/del?id=60 → 本地 499 拦截，fallback 0 次
    const unmatchedDel = fakeRoute({ url: "https://sit.example/api/del?id=60", method: "DELETE" });
    await fake.dispatchRoute(unmatchedDel.route);
    expect(unmatchedDel.calls.fallback).toBe(0);
    expect(unmatchedDel.calls.fulfill).toHaveLength(1);
    expect(unmatchedDel.calls.fulfill[0]?.status).toBe(499);
    expect(String(unmatchedDel.calls.fulfill[0]?.body)).toContain("MOCK_UNMATCHED_BLOCKED");

    // 3) 未命中只读 GET 请求正常透传 fallback
    const unmatchedGet = fakeRoute({ url: "https://sit.example/api/list", method: "GET" });
    await fake.dispatchRoute(unmatchedGet.route);
    expect(unmatchedGet.calls.fallback).toBe(1);

    // 4) 已命中 POST /api/allowed 正常返回 mock 响应
    const matchedPost = fakeRoute({ url: "https://sit.example/api/allowed", method: "POST" });
    await fake.dispatchRoute(matchedPost.route);
    expect(matchedPost.calls.fulfill[0]?.body).toBe('{"mocked":true}');

    // 5) list_mocks 暴露 blockedCount 与 blockedRequests
    const listJson = JSON.parse(textOf(listMockRoutes(ref))) as {
      unmatchedPolicy: string;
      blockedCount: number;
      blockedRequests: Array<{ method: string; url: string }>;
    };
    expect(listJson.unmatchedPolicy).toBe("block-writes");
    expect(listJson.blockedCount).toBe(1);
    expect(listJson.blockedRequests[0]?.method).toBe("DELETE");
  });

  it("unmatchedPolicy='block-api' 拦截未命中 GET fetch/xhr 但放行 document/script", async () => {
    const { fake, page, ref } = harness("block-api");
    await runMockTool("s1", ref, page, "mock_route", { unmatchedPolicy: "block-api" }, () => true);

    const apiGet = fakeRoute({ url: "https://sit.example/api/items", method: "GET", resourceType: "xhr" });
    await fake.dispatchRoute(apiGet.route);
    expect(apiGet.calls.fallback).toBe(0);
    expect(apiGet.calls.fulfill[0]?.status).toBe(499);

    const assetGet = fakeRoute({ url: "https://sit.example/app.js", method: "GET", resourceType: "script" });
    await fake.dispatchRoute(assetGet.route);
    expect(assetGet.calls.fallback).toBe(1);
  });

  it("URL 命中但 HTTP method 不符时记录告警并在 list_mocks 标 likelyMethodMismatch:true", async () => {
    const { fake, page, ref } = harness("method-mismatch");
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "wrong-method", urlPattern: "*product-zh-ext/del-by-id*", method: "POST", statusCode: 200, body: "ok" },
      () => true,
    );

    const actualDel = fakeRoute({ url: "https://sit.example/product-zh-ext/del-by-id?id=60", method: "DELETE" });
    await fake.dispatchRoute(actualDel.route);

    const listJson = JSON.parse(textOf(listMockRoutes(ref))) as {
      mocks: Array<{ ruleId: string; hitCount: number; likelyMethodMismatch?: boolean; unmatchedMethodSamples?: Array<{ expectedMethod: string; actualMethod: string }> }>;
      unmatchedMethodWarnings?: Array<{ ruleId: string }>;
    };
    expect(listJson.unmatchedMethodWarnings?.some((w) => w.ruleId === "wrong-method")).toBe(true);
    const rule = listJson.mocks.find((m) => m.ruleId === "wrong-method")!;
    expect(rule.hitCount).toBe(0);
    expect(rule.likelyMethodMismatch).toBe(true);
    expect(rule.unmatchedMethodSamples?.[0]).toMatchObject({ expectedMethod: "POST", actualMethod: "DELETE" });
  });

  it("priority 排序高于 specificity，且 detectShadowedMockRules 准确标记永久遮蔽而不误杀 times:1", async () => {
    const { fake, page, ref } = harness("priority-shadow");

    // 1) 注册具体度高的低 priority 规则 + 高 priority 通用规则
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "narrow-low", urlPattern: "/api/item", requestBodyContains: "id=1", body: "narrow" },
      () => true,
    );
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "broad-high", urlPattern: "/api/item", priority: 10, body: "broad-winner" },
      () => true,
    );
    // 2) 同 URL 有限次 times:1 规则不会被误判为永久遮蔽同 URL 兜底
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "fallback-other", urlPattern: "/api/other", body: "fallback" },
      () => true,
    );
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "once-other", urlPattern: "/api/other", times: 1, statusCode: 500, body: "err" },
      () => true,
    );

    const reqItem = fakeRoute({ url: "https://sit.example/api/item", method: "POST", postData: "id=1" });
    await fake.dispatchRoute(reqItem.route);
    expect(reqItem.calls.fulfill[0]?.body).toBe("broad-winner");

    const listJson = JSON.parse(textOf(listMockRoutes(ref))) as {
      mocks: Array<{ ruleId: string; shadowedBy?: string; likelyShadowed?: boolean }>;
    };
    expect(listJson.mocks.find((m) => m.ruleId === "narrow-low")).toMatchObject({
      shadowedBy: "broad-high",
      likelyShadowed: true,
    });
    expect(listJson.mocks.find((m) => m.ruleId === "fallback-other")?.shadowedBy).toBeUndefined();
  });

  it("P1-3：负 priority 规则单独生效且排序恒为 priority DESC（10 > 0 > -10）", async () => {
    const { fake, page, ref } = harness("negative-priority");
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "neg-only", urlPattern: "/api/neg", priority: -10, body: "neg-winner" },
      () => true,
    );
    const reqNeg = fakeRoute({ url: "https://sit.example/api/neg", method: "GET" });
    await fake.dispatchRoute(reqNeg.route);
    expect(reqNeg.calls.fulfill[0]?.body).toBe("neg-winner");

    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "zero-rule", urlPattern: "/api/neg", priority: 0, body: "zero-winner" },
      () => true,
    );
    const reqZero = fakeRoute({ url: "https://sit.example/api/neg", method: "GET" });
    await fake.dispatchRoute(reqZero.route);
    expect(reqZero.calls.fulfill[0]?.body).toBe("zero-winner");

    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "pos-rule", urlPattern: "/api/neg", priority: 10, body: "pos-winner" },
      () => true,
    );
    const reqPos = fakeRoute({ url: "https://sit.example/api/neg", method: "GET" });
    await fake.dispatchRoute(reqPos.route);
    expect(reqPos.calls.fulfill[0]?.body).toBe("pos-winner");
  });

  it("活跃判定严格要求 active===true + enabled + runtimeAttached + currentPage", async () => {
    // 变异点：恢复 active!==false / 不查 runtime → detached 与 active=undefined 会误判 true，断言红。
    const { page, ref, ps } = harness("active-helper");
    await runMockTool("s1", ref, page, "mock_route", { ruleId: "active", urlPattern: "/api", body: "ok" }, () => true);
    const entry = ps.pageMocks[0]!;
    expect(isMockRuleActiveOnCurrentPage(ref, entry, page)).toBe(true);
    entry.enabled = false;
    expect(isMockRuleActiveOnCurrentPage(ref, entry, page)).toBe(false);
    entry.enabled = true;
    entry.active = undefined as unknown as boolean;
    expect(isMockRuleActiveOnCurrentPage(ref, entry, page)).toBe(false);
    entry.active = true;
    ps.mockRuntime = undefined;
    expect(isMockRuleActiveOnCurrentPage(ref, entry, page)).toBe(false);
    expect(detectShadowedMockRules([entry], mockRuleSpecificity, ref, page).size).toBe(0);
  });

  it("networkTool 与 list_mocks 共用 runtimeAttached 活跃判定", async () => {
    // 变异点：networkTool 恢复只看 active/enabled/scope → 摘掉 runtime 后第二条仍误报 unmatched。
    const { page, ref, ps } = harness("network-active-helper");
    await runMockTool("s1", ref, page, "mock_route", { ruleId: "active", urlPattern: "/api", body: "ok" }, () => true);
    // 隔离 activeMock 判定与 unmatchedPolicy 标记：本例只让“存在生效规则”驱动 unmatched。
    ref.sessionUnmatchedPolicy = undefined;
    ref.sessionUnmatchedPolicyExplicit = undefined;
    ps.pageUnmatchedPolicyOverride = undefined;
    ps.pageUnmatchedPolicyExplicit = undefined;
    const host = {
      payloadSpill: { spillPayloadResult: (_sid: string, _tool: string, text: string) => text } as never,
      builtinWebBrowser: () => ({
        agentDebugSnapshot: async () => ({
          url: "https://example.com/",
          title: "t",
          navigationId: 1,
          network: [{ id: "n1", method: "GET", url: "https://example.com/other", type: "XHR", status: 200, reqHeaders: {}, resHeaders: {}, ts: 1, navigationId: 1 }],
          netErrors: [],
        }),
      }) as never,
      builtinTabIdForPage: async () => "tab-1",
    };
    const attached = JSON.parse(textOf(await runNetworkTool(host, "s1", ps, page, {}))) as {
      entries: Array<{ unmatched?: boolean }>;
    };
    expect(attached.entries[0]?.unmatched).toBe(true);
    expect(JSON.parse(textOf(listMockRoutes(ref))).mocks[0].active).toBe(true);

    ps.mockRuntime = undefined;
    const detached = JSON.parse(textOf(await runNetworkTool(host, "s1", ps, page, {}))) as {
      entries: Array<{ unmatched?: boolean }>;
    };
    expect(detached.entries[0]?.unmatched).toBeUndefined();
    expect(JSON.parse(textOf(listMockRoutes(ref))).mocks[0].active).toBe(false);
  });

  it("page winner 可在当前页遮蔽 session loser，warnings 明确 page scope；detached 规则不参与", async () => {
    // 变异点：scopeOverlap 仍要求 loser.scope!=='session' → session-low 不会出现 shadow 警告；
    // 不校验 runtime → 最后的 detached detect 会错误返回 1 条。
    const { page, ref } = harness("page-shadows-session");
    await runMockTool(
      "s1", ref, page, "mock_route",
      { ruleId: "session-low", scope: "session", urlPattern: "/api/*", priority: 0, body: "session" },
      () => true,
    );
    const registered = await runMockTool(
      "s1", ref, page, "mock_route",
      { ruleId: "page-high", scope: "page", urlPattern: "/api/*", priority: 10, body: "page" },
      () => true,
    );
    const receipt = JSON.parse(textOf(registered)) as {
      warnings?: Array<{ ruleId: string; shadowedBy: string; scope: string; reason: string }>;
    };
    expect(receipt.warnings).toContainEqual(expect.objectContaining({
      ruleId: "session-low",
      shadowedBy: "page-high",
      scope: "page",
    }));
    expect(receipt.warnings?.[0]?.reason).toContain("scope='page'");
    const listed = JSON.parse(textOf(listMockRoutes(ref))) as {
      mocks: Array<{ ruleId: string; shadowedBy?: string; shadowReason?: string }>;
    };
    expect(listed.mocks.find((mock) => mock.ruleId === "session-low")).toMatchObject({ shadowedBy: "page-high" });
    expect(detectShadowedMockRules(ref.allMockEntries(page), mockRuleSpecificity, {}, page).size).toBe(0);
  });

  it("切页保留 unmatchedPolicy、通过 mocksLost 回报失效页级规则，且 clear_mocks 全清可复位防护", async () => {
    const { page, ref } = harness("rebind-guard");
    const nextFake = new FakePage("next-page");
    const nextPage = nextFake as unknown as Page;

    await runMockTool("s1", ref, page, "mock_route", { unmatchedPolicy: "block-writes" }, () => true);
    await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "page-only", urlPattern: "/api/temp", body: "1" },
      () => true,
    );

    await rebindMockStateOnPageChange(ref, nextPage);
    ref.setActivePage(nextPage);
    const afterRebind = JSON.parse(textOf(listMockRoutes(ref))) as {
      unmatchedPolicy: string;
      mocksLost?: string[];
      count: number;
    };
    expect(afterRebind.count).toBe(0);
    expect(afterRebind.mocksLost).toEqual(["page-only"]);
    expect(afterRebind.unmatchedPolicy).toBe("block-writes");

    // 换页后 unmatchedPolicy 在新页仍生效
    const blockedOnNew = fakeRoute({ url: "https://sit.example/api/save", method: "POST" });
    await nextFake.dispatchRoute(blockedOnNew.route);
    expect(blockedOnNew.calls.fallback).toBe(0);
    expect(blockedOnNew.calls.fulfill[0]?.status).toBe(499);

    // 规则数组虽空但存在 unmatchedPolicy 时 earlyMockToolResult 不应误短路 clear_mocks({})
    expect(earlyMockToolResult("clear_mocks", ref, {})).toBeUndefined();
    const cleared = await runMockTool("s1", ref, nextPage, "clear_mocks", {}, () => true);
    expect(cleared.isError).toBeUndefined();
    expect(ref.sessionUnmatchedPolicy).toBeUndefined();
    await clearMockRoutes(ref);
  });

  it("batch 仍拒绝顶层规则字段并给出可执行改写指引（契约 596）", () => {
    const msg = validateMockRouteArgs({ batch: [{ urlPattern: "/a" }], scope: "session" });
    expect(msg).toContain("顶层规则字段");
    expect(msg).toMatch(/batch/);
  });

  it("CORS OPTIONS 预检不受 block-api / method 偏差误伤，且并发 installRuntime 与 passthrough/失败回滚一致", async () => {
    const { fake, page, ref, ps } = harness("cors-and-concurrency");

    // 1) block-api 下仅注册 POST mock，OPTIONS 预检必须直通 fallback，且不记 method mismatch
    const rPost = await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "only-post", urlPattern: "/api/submit", method: "POST", body: "ok", unmatchedPolicy: "block-api" },
      () => true,
    );
    expect(rPost.isError).toBeUndefined();
    const optReq = fakeRoute({ url: "https://sit.example/api/submit", method: "OPTIONS" });
    await fake.dispatchRoute(optReq.route);
    expect(optReq.calls.fallback).toBe(1);
    expect(optReq.calls.fulfill).toHaveLength(0);
    const listedAfterOpt = JSON.parse(textOf(listMockRoutes(ref))) as {
      unmatchedMethodWarnings?: unknown[];
      mocks?: Array<{ likelyMethodMismatch?: boolean; unmatchedMethodSamples?: unknown[] }>;
    };
    expect(listedAfterOpt.unmatchedMethodWarnings ?? []).toHaveLength(0);
    expect(listedAfterOpt.mocks?.[0]?.likelyMethodMismatch).toBeUndefined();
    expect(listedAfterOpt.mocks?.[0]?.unmatchedMethodSamples).toBeUndefined();
    expect(ps.mockMethodMismatches ?? []).toHaveLength(0);

    // 2) unmatchedPolicy='passthrough' 归一清除策略并撤回运行时，失败安装回滚策略
    const passRes = await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { unmatchedPolicy: "passthrough" },
      () => true,
    );
    expect(passRes.isError).toBeUndefined();
    expect(ref.sessionUnmatchedPolicy).toBeUndefined();

    const failFake = new FakePage("fail-route");
    let routeAttachCount = 0;
    let rejectNext = true;
    const origRoute = failFake.route.bind(failFake);
    (failFake as unknown as { route: typeof failFake.route }).route = async (pattern, handler) => {
      routeAttachCount++;
      if (rejectNext) throw new Error("route attach failed");
      return origRoute(pattern, handler);
    };
    const failPage = failFake as unknown as Page;
    const { bucket: failRef, session: failPs } = createTestPageSession(failPage);
    const failedGuard = await runMockTool(
      "s1",
      failRef,
      failPage,
      "mock_route",
      { unmatchedPolicy: "block-api" },
      () => true,
    );
    expect(failedGuard.isError).toBe(true);
    expect(failRef.sessionUnmatchedPolicy).toBeUndefined();

    // 3) 并发 mock_route 单飞去重 + in-flight 期间 clearMockRoutes 通过 epoch 撤销
    rejectNext = false;
    let releaseFirstRoute!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirstRoute = r;
    });
    routeAttachCount = 0;
    (failFake as unknown as { route: typeof failFake.route }).route = async (pattern, handler) => {
      routeAttachCount++;
      await firstGate;
      return origRoute(pattern, handler);
    };
    const p1 = runMockTool("s1", failRef, failPage, "mock_route", { ruleId: "c1", urlPattern: "/a", body: "1" }, () => true);
    const p2 = runMockTool("s1", failRef, failPage, "mock_route", { ruleId: "c2", urlPattern: "/b", body: "2" }, () => true);
    await Promise.resolve();
    const clearing = clearMockRoutes(failRef);
    releaseFirstRoute();
    await Promise.all([p1, p2, clearing]);
    expect(routeAttachCount).toBe(1);
    expect(failPs.mockRuntime).toBeUndefined();
  });

  it("Review 回归：clear_mocks 不跳过残留诊断；同 ruleId 改 method 立刻消警告；rebind 保留 mocksLost 并释放 closed 页 session hold", async () => {
    const { fake, page, ref, ps } = harness("mock-reg");

    // 1) 同 ruleId 换 method 修正 mismatch 后，list_mocks 立刻消除 likelyMethodMismatch
    await runMockTool("s1", ref, page, "mock_route", { ruleId: "r-fix", urlPattern: "/api/item", method: "POST", body: "ok" }, () => true);
    const delReq = fakeRoute({ url: "https://example.com/api/item", method: "DELETE" });
    await fake.dispatchRoute(delReq.route);
    const warnBefore = JSON.parse(textOf(listMockRoutes(ref))) as {
      unmatchedMethodWarnings?: unknown[];
      mocks?: Array<{ likelyMethodMismatch?: boolean }>;
    };
    expect(warnBefore.unmatchedMethodWarnings).toHaveLength(1);
    expect(warnBefore.mocks?.[0]?.likelyMethodMismatch).toBe(true);

    await runMockTool("s1", ref, page, "mock_route", { ruleId: "r-fix", urlPattern: "/api/item", method: "DELETE", body: "ok" }, () => true);
    const warnAfter = JSON.parse(textOf(listMockRoutes(ref))) as {
      unmatchedMethodWarnings?: unknown[];
      mocks?: Array<{ likelyMethodMismatch?: boolean }>;
    };
    expect(warnAfter.unmatchedMethodWarnings ?? []).toHaveLength(0);
    expect(warnAfter.mocks?.[0]?.likelyMethodMismatch).toBeUndefined();

    // 2) unmatchedPolicy 先设 block-api 拦截一次，再切回 passthrough：get_network 保留真实 block-api 策略标签且 clear_mocks({}) 不提前短路
    await runMockTool("s1", ref, page, "mock_route", { unmatchedPolicy: "block-api" }, () => true);
    const blockedReq = fakeRoute({ url: "https://example.com/api/unmatched", method: "POST" });
    await fake.dispatchRoute(blockedReq.route);
    expect(blockedReq.calls.fulfill[0]?.status).toBe(499);
    await runMockTool("s1", ref, page, "mock_route", { unmatchedPolicy: "passthrough" }, () => true);
    await clearMockRoutes(ref, { ruleId: "r-fix" });
    expect(earlyMockToolResult("clear_mocks", ref, {})).toBeUndefined();
    const netRes = await runNetworkTool(
      {
        payloadSpill: { spillPayloadResult: (_sid: string, _tool: string, text: string) => text } as never,
        builtinWebBrowser: () => ({ agentDebugSnapshot: async () => ({ url: "https://example.com/", title: "t", network: [], navigationId: 1 }) }) as never,
        builtinTabIdForPage: async () => "t1",
      },
      "s1",
      ps,
      page,
      { includePreviousDocument: true },
    );
    const netText = textOf(netRes);
    expect(netText).toContain("unmatchedPolicy (block-api)");
    const clearedRes = await runMockTool("s1", ref, page, "clear_mocks", {}, () => true);
    expect(clearedRes.isError).toBeUndefined();
    expect(ps.mockBlockedRequests).toBeUndefined();

    // 3) rebindMockStateOnPageChange：先失活旧页放行 session hold + 保留 mocksLost 跨越后续 nextPage 绑定 + 清空 mockRuntime
    const p1 = new FakePage("hold-old");
    const page1 = p1 as unknown as Page;
    const { bucket: ref2, session: ps1 } = createTestPageSession(page1);
    await runMockTool("s1", ref2, page1, "mock_route", { ruleId: "p-lost", urlPattern: "/only-p1", body: "1" }, () => true);
    await runMockTool("s1", ref2, page1, "mock_route", { ruleId: "s-hold", urlPattern: "/api/hold", scope: "session", hold: true, body: "held" }, () => true);
    const holdReq = fakeRoute({ url: "https://example.com/api/hold", method: "GET" });
    const holdDispatch = p1.dispatchRoute(holdReq.route);
    await Promise.resolve();
    p1.closed = true;
    await rebindMockStateOnPageChange(ref2, undefined);
    await holdDispatch;
    expect(holdReq.calls.fallback).toBe(1);
    expect(ps1.mockRuntime).toBeUndefined();
    expect(ps1.droppedPageMockIds).toEqual(["p-lost"]);

    const page2 = new FakePage("hold-new") as unknown as Page;
    await rebindMockStateOnPageChange(ref2, page2);
    ref2.setActivePage(page2);
    expect(ref2.sessionFor(page2)?.droppedPageMockIds).toEqual(["p-lost"]);

    // 4) earlyMockToolResult("set_mock_enabled") 对已关闭 page 作用域规则直接报错
    await runMockTool("s1", ref2, page2, "mock_route", { ruleId: "dead-p", urlPattern: "/dead", body: "x" }, () => true);
    (page2 as unknown as FakePage).closed = true;
    expect(earlyMockToolResult("set_mock_enabled", ref2, { ruleId: "dead-p", enabled: false })?.isError).toBe(true);

    // 5) dot-segment URL 不误触发规则遮蔽
    const { fake: sFake, page: sPage, ref: sRef } = harness("shadow-norm");
    await runMockTool("s1", sRef, sPage, "mock_route", { ruleId: "win", urlPattern: "/api/*", body: "w" }, () => true);
    const dotRes = await runMockTool("s1", sRef, sPage, "mock_route", { ruleId: "lose-norm", urlPattern: "/api/users/../admin", body: "a" }, () => true);
    expect(sFake.closed).toBe(false);
    expect(JSON.parse(textOf(dotRes)).shadowedBy).toBeUndefined();
  });

  it("Minor #1（Step 2.1 MockLedger 隔离语义）：scope='page' 的 passthrough 仅限本页；scope='session'/policyOnly 的 passthrough 跨页保留", async () => {
    // 1) scope:'page' + unmatchedPolicy:'passthrough' 仅写目标页 P，不污染切页后的新页
    const { page, ref, ps } = harness("pass-page-only");
    const rPassPage = await runMockTool(
      "s1",
      ref,
      page,
      "mock_route",
      { ruleId: "p-1", urlPattern: "/api/a", scope: "page", unmatchedPolicy: "passthrough", body: "ok" },
      () => true,
    );
    expect(rPassPage.isError).toBeUndefined();
    expect(ps.pageUnmatchedPolicyExplicit).toBe(true);
    expect(ps.pageUnmatchedPolicyOverride).toBeUndefined();
    expect(ref.sessionUnmatchedPolicyExplicit).toBeUndefined();
    expect(resolveEffectiveUnmatchedPolicy(ref, ps)).toBe("passthrough");

    const nextPage = new FakePage("pass-next") as unknown as Page;
    await rebindMockStateOnPageChange(ref, nextPage);
    const nextPs = ref.setActivePage(nextPage)!;
    expect(nextPs.pageUnmatchedPolicyExplicit).toBeUndefined();
    expect(ref.sessionUnmatchedPolicyExplicit).toBeUndefined();

    const rNext = await runMockTool(
      "s1",
      ref,
      nextPage,
      "mock_route",
      { ruleId: "p-2", urlPattern: "/api/b", body: "ok" },
      () => true,
    );
    expect(rNext.isError).toBeUndefined();
    // 新页无显式覆盖，注册普通规则后走默认隐式 block-writes（绝不继承旧页页级 passthrough）
    expect(resolveEffectiveUnmatchedPolicy(ref, nextPs)).toBe("block-writes");

    // 2) scope:'session'（或无 pageId 的 policyOnly）显式 passthrough 跨页保留，不被新页普通规则翻回 block-writes
    const { page: sPage, ref: sRef } = harness("pass-session-keep");
    const rPassSess = await runMockTool(
      "s1",
      sRef,
      sPage,
      "mock_route",
      { ruleId: "s-1", urlPattern: "/api/a", scope: "session", unmatchedPolicy: "passthrough", body: "ok" },
      () => true,
    );
    expect(rPassSess.isError).toBeUndefined();
    expect(sRef.sessionUnmatchedPolicyExplicit).toBe(true);
    expect(sRef.sessionUnmatchedPolicy).toBeUndefined();

    const sNextPage = new FakePage("pass-session-next") as unknown as Page;
    await rebindMockStateOnPageChange(sRef, sNextPage);
    const sNextPs = sRef.setActivePage(sNextPage)!;
    expect(sRef.sessionUnmatchedPolicyExplicit).toBe(true);

    const rSessNext = await runMockTool(
      "s1",
      sRef,
      sNextPage,
      "mock_route",
      { ruleId: "p-on-next", urlPattern: "/api/b", body: "ok" },
      () => true,
    );
    expect(rSessNext.isError).toBeUndefined();
    expect(resolveEffectiveUnmatchedPolicy(sRef, sNextPs)).toBe("passthrough");
  });
});
