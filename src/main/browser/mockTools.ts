import { lstatSync, readFileSync } from "node:fs";

import type { Page, Route } from "playwright-core";

import { log } from "../log/logger";
import { L } from "../i18n";
import { sleep, withTimeout } from "../util/async";
import { redactUrlForTool } from "../util/urlRedact";
import { hostOf } from "./snapshotWire";
import { textResult, type PageToolResult } from "./toolResult";
import {
  detectShadowedMockRules,
  filterActiveMethodMismatches,
  findMethodMismatchRules,
  recordBoundedRing,
  shouldBlockUnmatchedRequest,
} from "./mockSafety";
import {
  formatMockPattern,
  isMockToolName,
  matchesMockRequest,
  MOCK_ROUTE_LIMITS,
  mockResponseBodyBytes,
  mockRuleSpecificity,
  parseMockRouteArgs,
  validateMockRouteArgs,
  type MockAbortReason,
  type MockPageRuntime,
  type MockRequestHit,
  type MockResponseStep,
  type MockRouteBucket,
  type MockRouteEntry,
} from "./mockRouteSpec";


const UNROUTE_TIMEOUT_MS = MOCK_ROUTE_LIMITS.unrouteTimeoutMs;
const FETCH_REAL_TIMEOUT_MS = MOCK_ROUTE_LIMITS.fetchRealTimeoutMs;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mockToolErrorText(result: PageToolResult): string | undefined {
  if (!result.isError) return undefined;
  const first = result.content[0];
  return first?.type === "text" ? first.text : L("执行失败", "Execution failed");
}

/** 可早退的 mock 工具（不建页、不 ensure、不弹审批）：`list_mocks` / 空清除 / 未命中规则。 */
export function earlyMockToolResult(
  tool: string,
  ref: MockRouteBucket | undefined,
  args: Record<string, unknown>,
): PageToolResult | undefined {
  if (tool === "list_mocks") return listMockRoutes(ref);
  const known = ref?.mockRoutes ?? [];
  if (tool === "clear_mocks") {
    if (args.ruleId && !known.some((entry) => entry.id === args.ruleId)) {
      return textResult(
        L(`未找到 Mock 规则：${String(args.ruleId)}`, `Mock rule not found: ${String(args.ruleId)}`),
        true,
      );
    }
    if (
      !args.ruleId &&
      known.length === 0 &&
      !ref?.mockUnmatchedPolicy &&
      !ref?.mockRuntimes?.size &&
      !(ref?.droppedPageMockIds?.length) &&
      !(ref?.expiredPageMocks?.length) &&
      !(ref?.mockBlockedRequests?.length) &&
      !(ref?.mockMethodMismatches?.length) &&
      !ref?.mockUnmatchedPassthroughCount
    ) {
      return textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules"));
    }
    return undefined;
  }
  if (
    tool === "set_mock_enabled" &&
    !known.some((entry) => entry.id === args.ruleId && (entry.scope === "session" || !entry.page.isClosed()))
  ) {
    return textResult(
      L(`未找到 Mock 规则：${String(args.ruleId ?? "")}`, `Mock rule not found: ${String(args.ruleId ?? "")}`),
      true,
    );
  }
  return undefined;
}

/**
 * 桶级重置（换页/关页/断连/会话回收）：**同步**摘除视图，再 best-effort 反注册 dispatcher。
 *
 * 同步性是硬要求：dispatcher handler 每次请求都重读 `ref.mockRoutes`，摘除后即便
 * Playwright 侧 handler 还在（unroute 超时/失败），它也只会 `fallback()` 放行 ——
 * 因此不存在「看不见却还在拦」的幽灵规则，也**绝不把失败项写回**（历史实现
 * 回写 active=true 会造出「列表可见、实际不拦」的幽灵条目）。
 */
const runtimeCloseCleanup = new WeakMap<MockPageRuntime, () => void>();
const holdOwnerPage = new WeakMap<(deliverMock: boolean) => void, Page>();

function detachRuntimeClose(runtime: MockPageRuntime | undefined): void {
  if (!runtime) return;
  const off = runtimeCloseCleanup.get(runtime);
  if (off) {
    runtimeCloseCleanup.delete(runtime);
    off();
  }
}

function releasePendingHolds(entry: MockRouteEntry, deliverMock = false): number {
  const holds = entry.pendingHolds;
  if (!holds?.size) return 0;
  const count = holds.size;
  for (const release of [...holds]) release(deliverMock);
  holds.clear();
  return count;
}

function wakeHitWaiters(
  entry: MockRouteEntry,
  reason: "hit" | "disabled" | "closed" | "replaced" = "closed",
): void {
  if (reason !== "hit") releasePendingHolds(entry);
  if (!entry.hitWaiters?.size) return;
  for (const wake of [...entry.hitWaiters]) wake(reason);
  entry.hitWaiters.clear();
}

function appendDroppedPageMocks(
  ref: MockRouteBucket,
  entries: readonly MockRouteEntry[],
  reason = "page-changed",
): void {
  if (entries.length === 0) return;
  const now = Date.now();
  const prevIds = ref.droppedPageMockIds ?? [];
  const newIds: string[] = [];
  for (const e of entries) {
    if (!prevIds.includes(e.id) && !newIds.includes(e.id)) {
      newIds.push(e.id);
    }
    ref.expiredPageMocks = recordBoundedRing(
      ref.expiredPageMocks,
      {
        ruleId: e.id,
        urlPattern: formatMockPattern(e.urlPattern),
        scope: "page",
        expiredAt: now,
        reason,
      },
      50,
    );
  }
  if (newIds.length === 0) return;
  ref.droppedPageMockCount = (ref.droppedPageMockCount ?? 0) + newIds.length;
  ref.droppedPageMockIds = [...prevIds, ...newIds];
}

function releaseSessionHoldsForPage(ref: MockRouteBucket, page: Page): void {
  for (const entry of ref.mockRoutes ?? []) {
    if (entry.scope === "session" && entry.pendingHolds?.size) {
      for (const release of [...entry.pendingHolds]) {
        if (holdOwnerPage.get(release) === page) release(false);
      }
    }
  }
}

export function resetMockState(ref: MockRouteBucket): void {
  ref.mockResetEpoch = (ref.mockResetEpoch ?? 0) + 1;
  for (const entry of ref.mockRoutes ?? []) {
    entry.active = false;
    wakeHitWaiters(entry, "closed");
  }
  ref.mockRoutes = undefined;
  ref.mockHits = undefined;
  ref.droppedPageMockCount = undefined;
  ref.droppedPageMockIds = undefined;
  ref.expiredPageMocks = undefined;
  ref.mockUnmatchedPolicy = undefined;
  ref.mockUnmatchedPolicyExplicit = undefined;
  ref.mockMethodMismatches = undefined;
  ref.mockBlockedRequests = undefined;
  ref.mockUnmatchedPassthroughCount = undefined;
  const runtimes = ref.mockRuntimes;
  ref.mockRuntimes = undefined;
  if (runtimes) {
    for (const runtime of runtimes.values()) detachRuntimeClose(runtime);
    void unrouteRuntimes(runtimes);
  }
}

/** 切页/建页时的 Mock 同步：page 作用域规则按既有语义清掉，session 作用域规则与会话级未命中防护保留并安装到新页。 */
export async function rebindMockStateOnPageChange(
  ref: MockRouteBucket,
  nextPage: Page | undefined,
): Promise<void> {
  const entries = ref.mockRoutes ?? [];
  const droppedEntries = entries.filter((e) => e.scope !== "session" && e.active !== false && e.enabled);
  appendDroppedPageMocks(ref, droppedEntries, "page-changed");
  const savedDroppedCount = ref.droppedPageMockCount ?? 0;
  const savedDroppedIds = ref.droppedPageMockIds ? [...ref.droppedPageMockIds] : [];
  const savedExpired = ref.expiredPageMocks ? [...ref.expiredPageMocks] : [];
  const savedPassthroughCount = ref.mockUnmatchedPassthroughCount ?? 0;
  const sessionEntries = entries.filter((e) => e.scope === "session" && e.active);
  const preserveExplicitPassthrough =
    ref.mockUnmatchedPolicyExplicit === true && ref.mockUnmatchedPolicy === undefined;
  const keepGuard =
    Boolean(ref.mockUnmatchedPolicy && ref.mockUnmatchedPolicy !== "passthrough") &&
    (sessionEntries.length > 0 || ref.mockUnmatchedPolicyExplicit === true || nextPage === undefined);
  if (sessionEntries.length === 0 && !keepGuard) {
    resetMockState(ref);
    if (preserveExplicitPassthrough) {
      ref.mockUnmatchedPolicyExplicit = true;
    }
    if (savedDroppedCount > 0) {
      ref.droppedPageMockCount = savedDroppedCount;
      if (savedDroppedIds.length > 0) ref.droppedPageMockIds = savedDroppedIds;
    }
    if (savedExpired.length > 0) ref.expiredPageMocks = savedExpired;
    if (savedPassthroughCount > 0) ref.mockUnmatchedPassthroughCount = savedPassthroughCount;
    return;
  }
  for (const entry of entries) {
    if (entry.scope !== "session") {
      entry.active = false;
      wakeHitWaiters(entry, "closed");
    }
  }
  ref.mockRoutes = sessionEntries.length > 0 ? sessionEntries : undefined;
  ref.mockHits = undefined;
  ref.mockBlockedRequests = undefined;
  ref.mockMethodMismatches = undefined;
  if (savedDroppedCount > 0) {
    ref.droppedPageMockCount = savedDroppedCount;
    if (savedDroppedIds.length > 0) ref.droppedPageMockIds = savedDroppedIds;
  }
  if (savedExpired.length > 0) ref.expiredPageMocks = savedExpired;
  if (savedPassthroughCount > 0) ref.mockUnmatchedPassthroughCount = savedPassthroughCount;
  const runtimes = ref.mockRuntimes;
  if (runtimes) {
    for (const [page, runtime] of [...runtimes]) {
      if (page === nextPage || !page.isClosed()) continue;
      detachRuntimeClose(runtime);
      runtimes.delete(page);
      releaseSessionHoldsForPage(ref, page);
      void drainRuntime(runtime);
    }
    if (runtimes.size === 0) ref.mockRuntimes = undefined;
  }
  if (nextPage && !nextPage.isClosed()) {
    await installRuntime(ref, nextPage);
  }
}

/** 新页/popup 出现时确保 session 作用域 Mock 与未命中防护立即挂上拦截器。 */
export async function syncSessionMockRoutesToPage(
  ref: MockRouteBucket,
  page: Page | undefined,
): Promise<void> {
  if (!page || page.isClosed()) return;
  const hasSessionRule = (ref.mockRoutes ?? []).some((e) => e.scope === "session" && e.active);
  const hasGuard = Boolean(ref.mockUnmatchedPolicy && ref.mockUnmatchedPolicy !== "passthrough");
  if (hasSessionRule || hasGuard) await installRuntime(ref, page);
}

async function unrouteRuntimes(runtimes: Map<Page, MockPageRuntime>): Promise<void> {
  await Promise.all(
    [...runtimes].map(async ([page, runtime]) => {
      detachRuntimeClose(runtime);
      if (page.isClosed()) return;
      try {
        // 必须先等在途 handler 收尾：Playwright 移除当前 interceptor 会把在途
        // 请求直接放行到真实网络，与 handler 里已发出的 route.fetch 叠加就是
        // 二次真实请求（fetchReal 场景下会有重复副作用）。
        await drainRuntime(runtime);
        await withTimeout(
          page.unroute(runtime.target, runtime.handler),
          UNROUTE_TIMEOUT_MS,
          "mock route unroute timed out",
        );
      } catch (error) {
        // handler 已惰性化（规则数组已空），反注册失败不影响正确性，只留日志。
        log.warn("browser", "mock dispatcher unroute failed", { reason: errorText(error) });
      }
    }),
  );
}

/** 等在途 handler 收尾（上限 drainTimeoutMs），再摘路由 —— 否则真实请求会被重放第二次。 */
async function drainRuntime(runtime: MockPageRuntime): Promise<void> {
  const deadline = Date.now() + MOCK_ROUTE_LIMITS.drainTimeoutMs;
  while (runtime.inFlight > 0 && Date.now() < deadline) await sleep(20);
}

function pruneClosedRoutes(ref: MockRouteBucket): MockRouteEntry[] {
  const current = ref.mockRoutes ?? [];
  const live = current.filter((entry) => {
    const keep = entry.scope === "session" || !entry.page.isClosed();
    if (!keep) {
      entry.active = false;
      wakeHitWaiters(entry);
    }
    return keep;
  });
  if (live.length !== current.length) ref.mockRoutes = live.length > 0 ? live : undefined;
  const runtimes = ref.mockRuntimes;
  if (runtimes) {
    for (const [page, runtime] of [...runtimes]) {
      if (page.isClosed()) {
        detachRuntimeClose(runtime);
        runtimes.delete(page);
        releaseSessionHoldsForPage(ref, page);
      }
    }
    if (runtimes.size === 0) ref.mockRuntimes = undefined;
  }
  return live;
}

export async function clearMockRoutes(
  ref: MockRouteBucket | undefined,
  options: { ruleId?: string } = {},
): Promise<{ cleared: number; failed: number; skippedClosed: number; releasedPendingToNetwork?: number }> {
  if (!ref) return { cleared: 0, failed: 0, skippedClosed: 0 };
  const hadPolicy = Boolean(ref.mockUnmatchedPolicy);
  if (!options.ruleId) {
    ref.mockResetEpoch = (ref.mockResetEpoch ?? 0) + 1;
    ref.mockUnmatchedPolicy = undefined;
    ref.mockUnmatchedPolicyExplicit = undefined;
    ref.mockMethodMismatches = undefined;
    ref.mockBlockedRequests = undefined;
    ref.droppedPageMockIds = undefined;
    ref.droppedPageMockCount = undefined;
    ref.expiredPageMocks = undefined;
    ref.mockUnmatchedPassthroughCount = undefined;
    const inFlight = inFlightRuntimeInstalls.get(ref);
    if (inFlight?.size) {
      await Promise.all([...inFlight.values()].map((item) => item.promise.catch(() => undefined)));
    }
  }
  const entries = ref.mockRoutes ?? [];
  const targets = options.ruleId ? entries.filter((entry) => entry.id === options.ruleId) : entries;
  if (targets.length === 0 && (options.ruleId || (!hadPolicy && !ref.mockRuntimes?.size))) {
    return { cleared: 0, failed: 0, skippedClosed: 0 };
  }
  const removed = new Set(targets);
  let releasedPendingToNetwork = 0;
  for (const entry of targets) {
    releasedPendingToNetwork += entry.pendingHolds?.size ?? 0;
    entry.active = false;
    wakeHitWaiters(entry);
  }
  const kept = entries.filter((entry) => !removed.has(entry));
  ref.mockRoutes = kept.length > 0 ? kept : undefined;
  if (options.ruleId && ref.mockMethodMismatches?.length) {
    const rest = ref.mockMethodMismatches.filter((m) => m.ruleId !== options.ruleId);
    ref.mockMethodMismatches = rest.length > 0 ? rest : undefined;
  }
  const keepGuard = Boolean(ref.mockUnmatchedPolicy && ref.mockUnmatchedPolicy !== "passthrough");
  const runtimes = ref.mockRuntimes;
  let failed = 0;
  let skippedClosed = 0;
  for (const [page, runtime] of [...(runtimes ?? [])]) {
    if (keepGuard || kept.some((entry) => entry.scope === "session" || entry.page === page)) continue;
    if (page.isClosed()) {
      detachRuntimeClose(runtime);
      runtimes?.delete(page);
      skippedClosed++;
      continue;
    }
    try {
      await drainRuntime(runtime);
      await withTimeout(
        page.unroute(runtime.target, runtime.handler),
        UNROUTE_TIMEOUT_MS,
        "mock route unroute timed out",
      );
      // 只有真正摘掉才从表里删；失败保留 runtime，后续 reset/再清理还能重试。
      detachRuntimeClose(runtime);
      runtimes?.delete(page);
    } catch (error) {
      failed++;
      log.warn("browser", "mock dispatcher unroute failed", { reason: errorText(error) });
    }
  }
  if (runtimes && runtimes.size === 0) ref.mockRuntimes = undefined;
  return {
    cleared: targets.length,
    failed,
    skippedClosed,
    ...(releasedPendingToNetwork > 0 ? { releasedPendingToNetwork } : {}),
  };
}

export function listMockRoutes(ref: MockRouteBucket | undefined): PageToolResult {
  const entries = (ref?.mockRoutes ?? []).filter((entry) => entry.scope === "session" || !entry.page.isClosed());
  const shadows = detectShadowedMockRules(entries, mockRuleSpecificity);
  const mismatches = filterActiveMethodMismatches(ref?.mockMethodMismatches, entries);
  const mocks = entries.map((entry) => {
    const shadow = shadows.get(entry.id);
    const mismatchSamples =
      entry.hitCount === 0 ? mismatches.filter((m) => m.ruleId === entry.id).slice(-5) : [];
    const targetPage = entry.scope === "session" ? ref?.page : entry.page;
    const runtimeAttached = Boolean(targetPage && !targetPage.isClosed() && ref?.mockRuntimes?.has(targetPage));
    const currentPage =
      entry.scope === "session" ? Boolean(ref?.page && !ref.page.isClosed()) : ref?.page === entry.page;
    const active = Boolean(entry.active && entry.enabled && runtimeAttached && currentPage);
    return {
      ruleId: entry.id,
      scope: entry.scope ?? "page",
      scopeExpiresOn: entry.scope === "session" ? "session" : "tab-switch-or-process-swap",
      priority: entry.config.priority ?? 0,
      urlPattern: formatMockPattern(entry.urlPattern),
      method: entry.config.match.method,
      requestHeaderNames: Object.keys(entry.config.match.headers),
      requestBodyChars: entry.config.match.body?.length,
      requestBodyContainsChars: entry.config.match.bodyContains?.length,
      resourceType: entry.config.match.resourceType,
      steps: entry.config.steps.map((step) => ({
        statusCode: step.fail ? undefined : step.statusCode ?? (entry.config.fetchReal ? undefined : 200),
        fail: step.fail,
        headerNames: Object.keys(step.headers),
        bodyBytes: mockResponseBodyBytes(step),
        delayMs: step.delayMs,
        hold: step.hold === true,
      })),
      sequenceIndex: entry.sequenceIndex,
      times: entry.config.times,
      remainingTimes: entry.remainingTimes,
      specificity: mockRuleSpecificity(entry),
      fetchReal: entry.config.fetchReal,
      enabled: entry.enabled,
      active,
      runtimeAttached,
      currentPage,
      status: active ? "active" : !entry.enabled ? "disabled" : !currentPage ? "inactive-page" : "detached",
      hitCount: entry.hitCount,
      lastHitAt: entry.lastHitAt,
      pendingHoldCount: entry.pendingHolds?.size ?? 0,
      ...(shadow
        ? { shadowedBy: shadow.shadowedBy, likelyShadowed: true, shadowReason: shadow.reason }
        : {}),
      ...(mismatchSamples.length > 0
        ? { likelyMethodMismatch: true, unmatchedMethodSamples: mismatchSamples }
        : {}),
    };
  });
  const policy = ref?.mockUnmatchedPolicy ?? "passthrough";
  const blocked = ref?.mockBlockedRequests ?? [];
  const expired = ref?.expiredPageMocks ?? [];
  // 紧凑 JSON（无缩进）：最坏 50 规则 × 10 步 ≈ 25KB，不值得为只读列举走落盘。
  return textResult(
    JSON.stringify({
      mocks,
      count: mocks.length,
      unmatchedPolicy: policy,
      ...(blocked.length > 0 ? { blockedCount: blocked.length, blockedRequests: blocked.slice(-20) } : {}),
      ...(ref?.mockUnmatchedPassthroughCount ? { unmatchedPassthroughCount: ref.mockUnmatchedPassthroughCount } : {}),
      ...(mismatches.length > 0 ? { unmatchedMethodWarnings: mismatches.slice(-20) } : {}),
      ...(ref?.droppedPageMockIds?.length ? { mocksLost: ref.droppedPageMockIds } : {}),
      ...(expired.length > 0 ? { expiredMocks: expired.slice(-20) } : {}),
    }),
  );
}

function responseBody(step: MockResponseStep): string | Buffer | undefined {
  if (step.bodyBase64 !== undefined) return Buffer.from(step.bodyBase64, "base64");
  return step.body;
}

/**
 * 真实响应是否可安全改写（fetchReal 的硬闸）。
 *
 * 诚实口径：`route.fetch()` 在 Playwright 侧**必然整包缓冲**，没有大小上限选项，
 * 所以这里只能在 fetch resolve 之后判 —— 8MB 闸省掉的是「我们这层再复制一份」，
 * 不是「完全不驻留」。真的 SSE/长连接会在 fetch 阶段挂到超时（→ abort failed），
 * 走不到这里；本函数只兜「响应头声明 text/event-stream 但已经结束」的形态。
 */
function realResponseRejection(headers: Record<string, string>): string | undefined {
  const type = (headers["content-type"] ?? "").toLowerCase();
  if (type.includes("text/event-stream")) return "event-stream";
  const length = Number(headers["content-length"]);
  if (Number.isFinite(length) && length > MOCK_ROUTE_LIMITS.fetchRealMaxBytes) return "too-large";
  return undefined;
}

/** 覆盖头与真实头合并（统一小写键：`Content-Length` 一类大写写法也要能被删除）。 */
function mergeHeaders(
  real: Record<string, string>,
  override: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(real)) headers[key.toLowerCase()] = value;
  for (const [key, value] of Object.entries(override)) headers[key.toLowerCase()] = value;
  return headers;
}

/** 替换 body 时必须删掉长度/编码类头：Playwright 不会重算已存在的 content-length。 */
function stripLengthHeaders(headers: Record<string, string>): void {
  delete headers["content-length"];
  delete headers["content-encoding"];
  delete headers["transfer-encoding"];
}

async function abortQuietly(route: Route, reason: MockAbortReason): Promise<void> {
  try {
    await route.abort(reason);
  } catch {
    /* 页面已关闭或请求已结束 */
  }
}

/** 投递结果：`skipped` = 请求被放回真实网络（规则已失效/不适用），不计命中。 */
type MockDelivery = "delivered" | "aborted" | "skipped" | "failed";

async function deliverMockStep(
  route: Route,
  entry: MockRouteEntry,
  step: MockResponseStep,
  page: Page,
): Promise<MockDelivery> {
  if (step.hold) {
    if ((entry.pendingHolds?.size ?? 0) >= MOCK_ROUTE_LIMITS.holdMaxPending) {
      await route.abort("failed");
      return "failed";
    }
    const deliver = await new Promise<boolean>((resolve) => {
      const holds = (entry.pendingHolds ??= new Set());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = (deliverMock: boolean): void => {
        if (timer !== undefined) clearTimeout(timer);
        holds.delete(release);
        holdOwnerPage.delete(release);
        resolve(deliverMock);
      };
      holdOwnerPage.set(release, page);
      holds.add(release);
      timer = setTimeout(() => release(false), MOCK_ROUTE_LIMITS.holdTimeoutMs);
    });
    if (!deliver || !entry.active) {
      await route.fallback();
      return "skipped";
    }
  }
  if (step.fail) {
    await route.abort(step.fail);
    return "aborted";
  }
  if (step.delayMs > 0) await sleep(step.delayMs);
  if (!entry.active) {
    // 规则已被清除：把请求交回下一条规则/真实网络（abort 会让页面莫名失败）。
    await route.fallback();
    return "skipped";
  }
  const body = responseBody(step);
  const patched = body !== undefined || step.statusCode !== undefined || Object.keys(step.headers).length > 0;
  if (entry.config.fetchReal && !patched) {
    // 无任何覆盖：直接放行真实请求（零缓冲、零重放）。
    await route.continue();
    return "delivered";
  }
  if (!entry.config.fetchReal) {
    await route.fulfill({ status: step.statusCode ?? 200, headers: step.headers, body: body ?? "" });
    return "delivered";
  }
  const response = await route.fetch({ maxRedirects: 0, timeout: FETCH_REAL_TIMEOUT_MS });
  try {
    const rejection = realResponseRejection(response.headers());
    if (rejection) {
      log.warn("browser", "mock fetchReal rejected real response", { ruleId: entry.id, reason: rejection });
      await abortQuietly(route, "blockedbyresponse");
      return "aborted";
    }
    const headers = mergeHeaders(response.headers(), step.headers);
    if (body !== undefined) stripLengthHeaders(headers);
    await route.fulfill({
      response,
      status: step.statusCode ?? response.status(),
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    // 凭据级副作用留痕：fetchReal 会用浏览器 Cookie 重放真实请求，事后必须能从日志
    // 追到「哪条规则、哪个主机、什么方法/状态」。只记主机，不记 URL/正文/头值。
    log.info("browser", "mock route replayed real request", {
      ruleId: entry.id,
      method: route.request().method(),
      host: hostOf(route.request().url()),
      status: step.statusCode ?? response.status(),
    });
    return "delivered";
  } finally {
    // 不 dispose 会按响应体积线性驻留内存（实测 20MB×5 轮 +144MB）。
    await response.dispose().catch(() => undefined);
  }
}

function recordMockHit(
  ref: MockRouteBucket,
  entry: MockRouteEntry,
  route: Route,
  stepIndex: number,
  startedAt: number,
): void {
  const request = route.request();
  const hit: MockRequestHit = {
    ruleId: entry.id,
    method: request.method(),
    url: request.url(),
    // 与 WebNetworkEntry.ts（请求开始时刻）同源：用匹配时刻而不是投递完成时刻，
    // 否则 delayMs>1s / 慢 fetchReal 会让 get_network 的 1s 窗口漏标 mocked。
    ts: startedAt,
    hitCount: entry.hitCount,
    stepIndex,
  };
  const hits = ref.mockHits ?? [];
  hits.push(hit);
  if (hits.length > MOCK_ROUTE_LIMITS.hitHistoryMax) hits.splice(0, hits.length - MOCK_ROUTE_LIMITS.hitHistoryMax);
  ref.mockHits = hits;
}

async function matchEntry(entry: MockRouteEntry, route: Route): Promise<boolean> {
  try {
    const request = route.request();
    if (!entry.matcher(new URL(request.url()))) return false;
    const headers = Object.keys(entry.config.match.headers).length > 0
      ? await request.allHeaders()
      : request.headers();
    return matchesMockRequest(entry.config.match, {
      method: request.method(),
      headers,
      postData: request.postData() ?? "",
      resourceType: request.resourceType(),
    });
  } catch (error) {
    log.warn("browser", "mock route match failed", { ruleId: entry.id, reason: errorText(error) });
    return false;
  }
}

/**
 * dispatcher 主循环：按匹配具体度（specificity 降序，同分按后注册优先 LIFO）排序匹配；
 * 具体条件（requestBody/requestBodyContains/requestHeaders/method/resourceType/精确 URL）
 * 恒优先于同 URL 通用规则，无关请求 fallback 到网络。
 */
async function dispatchRoute(ref: MockRouteBucket, page: Page, route: Route): Promise<void> {
  const entries = ref.mockRoutes ?? [];
  const candidates: Array<{ entry: MockRouteEntry; specificity: number; order: number }> = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!entry || !entry.active) continue;
    if (entry.scope !== "session" && entry.page !== page) continue;
    if (!entry.enabled || entry.remainingTimes === 0) continue;
    candidates.push({
      entry,
      specificity: mockRuleSpecificity(entry),
      order: index,
    });
  }
  candidates.sort(
    (a, b) =>
      (b.entry.config.priority ?? 0) - (a.entry.config.priority ?? 0) ||
      b.specificity - a.specificity ||
      b.order - a.order,
  );
  for (const { entry } of candidates) {
    if (!entry.active || !entry.enabled || entry.remainingTimes === 0) continue;
    const startedAt = Date.now();
    if (!(await matchEntry(entry, route))) continue;
    // matchEntry 可能 await request.allHeaders()：预算判定与扣减必须回到同一同步块，
    // 否则并发请求会同时通过 remainingTimes 检查并把预算扣成负数。
    if (!entry.active || !entry.enabled || entry.remainingTimes === 0) continue;
    if (entry.remainingTimes !== undefined) {
      entry.remainingTimes = Math.max(0, entry.remainingTimes - 1);
      if (entry.remainingTimes === 0) entry.enabled = false;
    }
    const stepIndex = entry.sequenceIndex;
    const step = entry.config.steps[Math.min(stepIndex, entry.config.steps.length - 1)]!;
    entry.sequenceIndex = Math.min(stepIndex + 1, entry.config.steps.length - 1);
    let outcome: MockDelivery;
    try {
      outcome = await deliverMockStep(route, entry, step, page);
    } catch (error) {
      log.warn("browser", "mock route handler failed", { ruleId: entry.id, reason: errorText(error) });
      await abortQuietly(route, "failed");
      outcome = "failed";
    }
    if (outcome === "skipped" || outcome === "failed") return;
    entry.hitCount++;
    entry.lastHitAt = startedAt;
    recordMockHit(ref, entry, route, stepIndex, startedAt);
    wakeHitWaiters(entry, "hit");
    return;
  }
  await handleUnmatchedRoute(ref, candidates.map((c) => c.entry), route);
}

async function handleUnmatchedRoute(
  ref: MockRouteBucket,
  candidates: readonly MockRouteEntry[],
  route: Route,
): Promise<void> {
  const req = route.request();
  const method = req.method().toUpperCase();
  const resourceType = req.resourceType();
  const rawUrl = req.url();
  let parsedUrl: URL | undefined;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    parsedUrl = undefined;
  }
  if (parsedUrl) {
    const mismatches = findMethodMismatchRules(candidates, parsedUrl, method, resourceType);
    for (const m of mismatches) {
      ref.mockMethodMismatches = recordBoundedRing(ref.mockMethodMismatches, m, 50);
      log.warn("browser", "mock unmatched method mismatch", {
        ruleId: m.ruleId,
        expectedMethod: m.expectedMethod,
        actualMethod: m.actualMethod,
      });
    }
  }
  if (shouldBlockUnmatchedRequest(ref.mockUnmatchedPolicy, method, resourceType)) {
    const cleanUrl = redactUrlForTool(rawUrl);
    ref.mockBlockedRequests = recordBoundedRing(
      ref.mockBlockedRequests,
      { method, url: cleanUrl, resourceType, policy: ref.mockUnmatchedPolicy!, ts: Date.now() },
      50,
    );
    log.warn("browser", "mock unmatched request blocked", {
      method,
      resourceType,
      policy: ref.mockUnmatchedPolicy,
    });
    await route
      .fulfill({
        status: 499,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: "MOCK_UNMATCHED_BLOCKED",
          policy: ref.mockUnmatchedPolicy,
          method,
          resourceType,
          url: cleanUrl,
          hint: L(
            "未命中 Mock 规则的请求已被 unmatchedPolicy 本地拦截，未发往真实后端。",
            "Unmatched request was blocked locally by unmatchedPolicy and did not reach the backend.",
          ),
        }),
      })
      .catch(() => undefined);
    return;
  }
  ref.mockUnmatchedPassthroughCount = (ref.mockUnmatchedPassthroughCount ?? 0) + 1;
  await route.fallback().catch((error: unknown) => {
    log.warn("browser", "mock dispatcher fallback failed", { reason: errorText(error) });
  });
}

const inFlightRuntimeInstalls = new WeakMap<
  MockRouteBucket,
  Map<Page, { epoch: number; promise: Promise<MockPageRuntime | undefined> }>
>();

/** 页面惰性安装 dispatcher：单飞去重 + reset 代次校对 + 单页唯一可解绑 close 监听，杜绝重复 page.route()/close 泄漏。 */
async function installRuntime(ref: MockRouteBucket, page: Page): Promise<MockPageRuntime | undefined> {
  const existing = ref.mockRuntimes?.get(page);
  if (existing) return existing;
  let perPage = inFlightRuntimeInstalls.get(ref);
  if (!perPage) {
    perPage = new Map();
    inFlightRuntimeInstalls.set(ref, perPage);
  }
  while (true) {
    const currentEpoch = ref.mockResetEpoch ?? 0;
    const pending = perPage.get(page);
    if (!pending) break;
    if (pending.epoch === currentEpoch) return pending.promise;
    await pending.promise.catch(() => undefined);
    if ((ref.mockResetEpoch ?? 0) !== currentEpoch || page.isClosed()) return undefined;
    const afterWait = ref.mockRuntimes?.get(page);
    if (afterWait) return afterWait;
  }

  const epochBefore = ref.mockResetEpoch ?? 0;
  const task = (async (): Promise<MockPageRuntime | undefined> => {
    const runtime: MockPageRuntime = {
      target: () => true,
      inFlight: 0,
      handler: async (route) => {
        runtime.inFlight++;
        try {
          await dispatchRoute(ref, page, route);
        } finally {
          runtime.inFlight--;
        }
      },
    };
    try {
      await withTimeout(
        page.route(runtime.target, runtime.handler),
        MOCK_ROUTE_LIMITS.routeInstallTimeoutMs,
        "mock route install timed out",
      );
    } catch (error) {
      log.warn("browser", "mock dispatcher install failed", { reason: errorText(error) });
      // Playwright 先入表再 await 通道：超时也可能已挂上 handler，补偿反注册。
      await page.unroute(runtime.target, runtime.handler).catch(() => undefined);
      return undefined;
    }
    if ((ref.mockResetEpoch ?? 0) !== epochBefore || page.isClosed()) {
      await page.unroute(runtime.target, runtime.handler).catch(() => undefined);
      return undefined;
    }
    const onPageClose = (): void => {
      detachRuntimeClose(runtime);
      if (ref.mockRuntimes?.get(page) === runtime) {
        ref.mockRuntimes.delete(page);
        if (ref.mockRuntimes.size === 0) ref.mockRuntimes = undefined;
      }
      const closedDropped: MockRouteEntry[] = [];
      for (const entry of ref.mockRoutes ?? []) {
        if (entry.scope !== "session" && entry.page === page) {
          if (entry.active !== false && entry.enabled) closedDropped.push(entry);
          entry.active = false;
          wakeHitWaiters(entry, "closed");
        }
      }
      appendDroppedPageMocks(ref, closedDropped, "page-closed");
      releaseSessionHoldsForPage(ref, page);
    };
    page.on?.("close", onPageClose);
    runtimeCloseCleanup.set(runtime, () => page.off?.("close", onPageClose));
    const runtimes = ref.mockRuntimes ?? new Map<Page, MockPageRuntime>();
    ref.mockRuntimes = runtimes;
    runtimes.set(page, runtime);
    return runtime;
  })().finally(() => {
    if (perPage.get(page)?.promise === task) perPage.delete(page);
  });
  perPage.set(page, { epoch: epochBefore, promise: task });
  return task;
}

async function dropRuntimeIfUnused(ref: MockRouteBucket, page: Page): Promise<void> {
  const keepGuard = Boolean(ref.mockUnmatchedPolicy && ref.mockUnmatchedPolicy !== "passthrough");
  if (keepGuard || (ref.mockRoutes ?? []).some((entry) => entry.scope === "session" || entry.page === page)) return;
  const runtimes = ref.mockRuntimes;
  const runtime = runtimes?.get(page);
  if (!runtimes || !runtime) return;
  if (page.isClosed()) {
    detachRuntimeClose(runtime);
    runtimes.delete(page);
    if (runtimes.size === 0) ref.mockRuntimes = undefined;
    return;
  }
  try {
    await drainRuntime(runtime);
    await withTimeout(
      page.unroute(runtime.target, runtime.handler),
      UNROUTE_TIMEOUT_MS,
      "mock route unroute timed out",
    );
    detachRuntimeClose(runtime);
    runtimes.delete(page);
    if (runtimes.size === 0) ref.mockRuntimes = undefined;
  } catch (error) {
    log.warn("browser", "mock dispatcher unroute failed", { reason: errorText(error) });
  }
}

function mockConfigBodyBytes(config: MockRouteEntry["config"]): number {
  return config.steps.reduce((sum, step) => sum + mockResponseBodyBytes(step), 0);
}

function mockEntriesBodyBytes(entries: readonly MockRouteEntry[]): number {
  return entries.reduce((sum, entry) => sum + (entry.bodyBytes ?? mockConfigBodyBytes(entry.config)), 0);
}

export type MockBodyPathReader = (
  rawPath: string,
) => { ok: true; buffer: Buffer } | { ok: false; error: string };

export function createMockBodyPathReader(
  admitPath?: (rawPath: string) => { ok: true; realPath: string } | { ok: false; reason: string },
): MockBodyPathReader | undefined {
  if (!admitPath) return undefined;
  return (rawPath: string) => {
    const verdict = admitPath(rawPath);
    if (!verdict.ok) {
      return {
        ok: false,
        error: L(
          `读取 Mock 本地文件被拒绝（${verdict.reason}）：仅允许会话工作区、下载或浏览器载荷目录内的普通文件`,
          `Mock local file read denied (${verdict.reason}): only regular files inside the session workspace, downloads, or browser payloads dir are allowed`,
        ),
      };
    }
    try {
      const st = lstatSync(verdict.realPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return {
          ok: false,
          error: L("读取 Mock 本地文件失败：目标不是普通文件", "Failed to read mock local file: target is not a regular file"),
        };
      }
      if (st.size > MOCK_ROUTE_LIMITS.bodyMaxBytes) {
        return {
          ok: false,
          error: L(
            `读取 Mock 本地文件失败：文件大小（${st.size} 字节）超过上限 ${MOCK_ROUTE_LIMITS.bodyMaxBytes} 字节`,
            `Failed to read mock local file: size (${st.size} bytes) exceeds limit ${MOCK_ROUTE_LIMITS.bodyMaxBytes} bytes`,
          ),
        };
      }
      return { ok: true, buffer: readFileSync(verdict.realPath) };
    } catch (err) {
      return {
        ok: false,
        error: L(`读取 Mock 本地文件失败：${errorText(err)}`, `Failed to read mock local file: ${errorText(err)}`),
      };
    }
  };
}

export async function runMockTool(
  sessionId: string,
  ref: MockRouteBucket,
  page: Page | undefined,
  tool: string,
  args: Record<string, unknown>,
  isCurrent: () => boolean,
  readBodyPath?: MockBodyPathReader,
): Promise<PageToolResult> {
  if (!isMockToolName(tool)) return textResult(L(`未实现的工具：${tool}`, `Unimplemented tool: ${tool}`), true);
  if (tool === "mock_route" && args.batch !== undefined) {
    return runMockBatchTool(sessionId, ref, page, args, isCurrent, readBodyPath);
  }
  if (tool === "list_mocks") return listMockRoutes(ref);
  if (tool === "set_mock_enabled") {
    const entry = ref.mockRoutes?.find((item) => item.id === args.ruleId && (item.scope === "session" || !item.page.isClosed()));
    if (!entry) {
      return textResult(
        L(`未找到 Mock 规则：${String(args.ruleId ?? "")}`, `Mock rule not found: ${String(args.ruleId ?? "")}`),
        true,
      );
    }
    if (typeof args.enabled === "boolean") entry.enabled = args.enabled;
    const releasedPending = args.releasePending === true ? releasePendingHolds(entry, args.enabled !== false) : 0;
    if (!entry.enabled) {
      wakeHitWaiters(entry, "disabled");
    } else if (entry.remainingTimes === 0 && typeof args.enabled === "boolean") {
      entry.remainingTimes = entry.config.times;
      entry.sequenceIndex = 0;
    }
    return textResult(
      JSON.stringify({
        ruleId: entry.id,
        enabled: entry.enabled,
        remainingTimes: entry.remainingTimes,
        releasedPending,
        ...(releasedPending > 0 ? { releasedPendingTo: args.enabled === false ? "network" : "mock" } : {}),
      }),
    );
  }
  if (tool === "clear_mocks") {
    const hadPolicy = Boolean(ref.mockUnmatchedPolicy);
    const hadDiagnostics = Boolean(
      ref.droppedPageMockIds?.length ||
      ref.expiredPageMocks?.length ||
      ref.mockBlockedRequests?.length ||
      ref.mockMethodMismatches?.length ||
      ref.mockUnmatchedPassthroughCount,
    );
    ref.droppedPageMockCount = undefined;
    ref.droppedPageMockIds = undefined;
    if (!args.ruleId) {
      ref.expiredPageMocks = undefined;
      ref.mockUnmatchedPassthroughCount = undefined;
    }
    const result = await clearMockRoutes(ref, {
      ...(typeof args.ruleId === "string" ? { ruleId: args.ruleId } : {}),
    });
    log.info("browser", "mock routes cleared", { sessionId, ...result });
    if (result.cleared === 0) {
      if (!args.ruleId && hadPolicy) {
        return textResult(
          JSON.stringify({
            cleared: 0,
            unmatchedPolicy: "passthrough",
            message: L("已重置 Mock 未命中防护策略（0 条规则）", "Reset mock unmatched guard (0 rules)"),
          }),
        );
      }
      if (!args.ruleId && hadDiagnostics) {
        return textResult(L("已清除 0 个 Mock 规则", "Cleared 0 mock rules"));
      }
      return textResult(
        L(`未找到 Mock 规则：${String(args.ruleId ?? "")}`, `Mock rule not found: ${String(args.ruleId ?? "")}`),
        true,
      );
    }
    const skipped = result.skippedClosed > 0
      ? L(`，${result.skippedClosed} 个页面已关闭`, `, ${result.skippedClosed} page(s) closed`)
      : "";
    const released = (result.releasedPendingToNetwork ?? 0) > 0
      ? L(
          `，${result.releasedPendingToNetwork} 个挂起请求已放回真实网络`,
          `, ${result.releasedPendingToNetwork} pending request(s) released to real network`,
        )
      : "";
    if (result.failed > 0) {
      return textResult(
        L(
          `已清除 ${result.cleared} 个 Mock 规则，${result.failed} 个页面路由反注册失败（规则已失效，可重试）${skipped}${released}`,
          `Cleared ${result.cleared} mock rule(s); ${result.failed} page route unregistrations failed (rules disabled, retryable)${skipped}${released}`,
        ),
        true,
      );
    }
    return textResult(
      L(
        `已清除 ${result.cleared} 个 Mock 规则${skipped}${released}`,
        `Cleared ${result.cleared} mock rule(s)${skipped}${released}`,
      ),
    );
  }

  const parsed = parseMockRouteArgs(args);
  if (!parsed.ok) return textResult(parsed.error, true);
  if (!page) return textResult(L("mock_route 需要活动页面", "mock_route requires an active page"), true);
  const prevPolicy = ref.mockUnmatchedPolicy;
  if (parsed.value.policyOnly && parsed.value.unmatchedPolicy !== undefined) {
    const nextPolicy = parsed.value.unmatchedPolicy;
    if (nextPolicy !== "passthrough") {
      const epochBefore = ref.mockResetEpoch ?? 0;
      const rt = await installRuntime(ref, page);
      if (
        !rt ||
        (ref.mockResetEpoch ?? 0) !== epochBefore ||
        ref.mockRuntimes?.get(page) !== rt ||
        ref.page !== page ||
        page.isClosed() ||
        !isCurrent()
      ) {
        if ((ref.mockResetEpoch ?? 0) === epochBefore) {
          ref.mockUnmatchedPolicy = prevPolicy;
        }
        await dropRuntimeIfUnused(ref, page);
        return textResult(
          L("设置 Mock 未命中防护失败：页面已关闭、已切换或路由注册被拒绝", "Failed to enable unmatched mock guard: page closed, switched, or route install rejected"),
          true,
        );
      }
      ref.mockUnmatchedPolicy = nextPolicy;
      ref.mockUnmatchedPolicyExplicit = true;
    } else {
      ref.mockUnmatchedPolicy = undefined;
      ref.mockUnmatchedPolicyExplicit = true;
      for (const [p] of [...(ref.mockRuntimes ?? [])]) {
        await dropRuntimeIfUnused(ref, p);
      }
    }
    return textResult(
      JSON.stringify({
        ok: true,
        unmatchedPolicy: nextPolicy,
        message: L(
          `已更新 Mock 未命中防护策略：${nextPolicy}`,
          `Updated mock unmatched guard: ${nextPolicy}`,
        ),
      }),
    );
  }
  const { urlPattern, matcher, config, scope, waitForHit, timeoutMs } = parsed.value;
  for (const step of config.steps) {
    if (!step.bodyPath) continue;
    if (!readBodyPath) {
      return textResult(
        L("当前宿主未配置本地 Mock 文件读取准入，无法使用 bodyPath", "Local mock file admission is not configured on this host; bodyPath is unavailable"),
        true,
      );
    }
    const loaded = readBodyPath(step.bodyPath);
    if (!loaded.ok) return textResult(loaded.error, true);
    if (loaded.buffer.byteLength > MOCK_ROUTE_LIMITS.bodyMaxBytes) {
      return textResult(
        L(
          `bodyPath 文件大小（${loaded.buffer.byteLength} 字节）超过上限 ${MOCK_ROUTE_LIMITS.bodyMaxBytes} 字节`,
          `bodyPath file size (${loaded.buffer.byteLength} bytes) exceeds limit ${MOCK_ROUTE_LIMITS.bodyMaxBytes} bytes`,
        ),
        true,
      );
    }
    step.bodyBase64 = loaded.buffer.toString("base64");
    delete step.bodyPath;
  }
  const bucket = pruneClosedRoutes(ref);
  ref.mockRoutes = bucket;
  const previousIndex = parsed.value.ruleId ? bucket.findIndex((entry) => entry.id === parsed.value.ruleId) : -1;
  const previous = previousIndex >= 0 ? bucket[previousIndex] : undefined;
  if (!previous && bucket.length >= MOCK_ROUTE_LIMITS.maxPerSession) {
    if (bucket.length === 0) ref.mockRoutes = undefined;
    return textResult(
      L(
        `每个会话最多注册 ${MOCK_ROUTE_LIMITS.maxPerSession} 个 Mock 路由`,
        `At most ${MOCK_ROUTE_LIMITS.maxPerSession} mock routes per session`,
      ),
      true,
    );
  }
  const bodyBytes = mockConfigBodyBytes(config);
  const retainedBodyBytes = mockEntriesBodyBytes(bucket.filter((entry) => entry !== previous));
  if (retainedBodyBytes + bodyBytes > MOCK_ROUTE_LIMITS.sessionBodyMaxBytes) {
    return textResult(
      L(
        `Mock 正文总量超过 ${MOCK_ROUTE_LIMITS.sessionBodyMaxBytes} 字节：当前 ${retainedBodyBytes}，新增 ${bodyBytes}；请先 clear_mocks 或减小响应体`,
        `Total mock body bytes exceed ${MOCK_ROUTE_LIMITS.sessionBodyMaxBytes}: current ${retainedBodyBytes}, added ${bodyBytes}; run clear_mocks or reduce response size`,
      ),
      true,
    );
  }
  const epochBefore = ref.mockResetEpoch ?? 0;
  const runtime = await installRuntime(ref, page);
  if (!runtime) {
    if (bucket.length === 0 && ref.mockRoutes === bucket) ref.mockRoutes = undefined;
    return textResult(
      L(
        "注册 Mock 路由失败：页面已关闭或路由注册被拒绝；原规则未改动",
        "Failed to register mock route: page closed or registration rejected; existing rules unchanged",
      ),
      true,
    );
  }
  if (
    (ref.mockResetEpoch ?? 0) !== epochBefore ||
    ref.mockRuntimes?.get(page) !== runtime ||
    ref.page !== page ||
    page.isClosed() ||
    !isCurrent()
  ) {
    await dropRuntimeIfUnused(ref, page);
    if (bucket.length === 0 && ref.mockRoutes === bucket) ref.mockRoutes = undefined;
    return textResult(
      L("会话或页面已变化，新 Mock 路由未保留", "Session or page changed; new mock route not kept"),
      true,
    );
  }

  // installRuntime 最多等 5s：期间 resetMockState/clearMockRoutes/并发注册可能已变更桶。
  // 绝不能把 await 前的快照写回，并按 live 状态复核容量与正文总额上限。
  const live = pruneClosedRoutes(ref);
  const stalePrevious = parsed.value.ruleId
    ? live.findIndex((item) => item.id === parsed.value.ruleId)
    : -1;
  const livePrevious = stalePrevious >= 0 ? live[stalePrevious] : undefined;
  if (!livePrevious && live.length >= MOCK_ROUTE_LIMITS.maxPerSession) {
    if (live.length === 0) ref.mockRoutes = undefined;
    await dropRuntimeIfUnused(ref, page);
    return textResult(
      L(
        `每个会话最多注册 ${MOCK_ROUTE_LIMITS.maxPerSession} 个 Mock 路由`,
        `At most ${MOCK_ROUTE_LIMITS.maxPerSession} mock routes per session`,
      ),
      true,
    );
  }
  const liveRetainedBytes = mockEntriesBodyBytes(live.filter((entry) => entry !== livePrevious));
  if (liveRetainedBytes + bodyBytes > MOCK_ROUTE_LIMITS.sessionBodyMaxBytes) {
    if (live.length === 0) ref.mockRoutes = undefined;
    await dropRuntimeIfUnused(ref, page);
    return textResult(
      L(
        `Mock 正文总量超过 ${MOCK_ROUTE_LIMITS.sessionBodyMaxBytes} 字节：当前 ${liveRetainedBytes}，新增 ${bodyBytes}；请先 clear_mocks 或减小响应体`,
        `Total mock body bytes exceed ${MOCK_ROUTE_LIMITS.sessionBodyMaxBytes}: current ${liveRetainedBytes}, added ${bodyBytes}; run clear_mocks or reduce response size`,
      ),
      true,
    );
  }
  let id = parsed.value.ruleId ?? "";
  if (!id) {
    do {
      id = `mock-${(ref.nextMockRouteId = (ref.nextMockRouteId ?? 0) + 1)}`;
    } while (live.some((entry) => entry.id === id));
  }
  if (stalePrevious >= 0) {
    live[stalePrevious]!.active = false;
    wakeHitWaiters(live[stalePrevious]!, "replaced");
    live.splice(stalePrevious, 1);
    if (ref.mockMethodMismatches?.length) {
      const rest = ref.mockMethodMismatches.filter((m) => m.ruleId !== id);
      ref.mockMethodMismatches = rest.length > 0 ? rest : undefined;
    }
  }
  const entry: MockRouteEntry = {
    id,
    page,
    scope,
    urlPattern,
    matcher,
    config,
    active: true,
    enabled: true,
    hitCount: 0,
    sequenceIndex: 0,
    bodyBytes,
    ...(config.times !== undefined ? { remainingTimes: config.times } : {}),
  };
  live.push(entry);
  ref.mockRoutes = live;
  ref.droppedPageMockCount = undefined;
  ref.droppedPageMockIds = undefined;
  ref.expiredPageMocks = undefined;
  if (parsed.value.unmatchedPolicy !== undefined) {
    ref.mockUnmatchedPolicyExplicit = true;
    ref.mockUnmatchedPolicy = parsed.value.unmatchedPolicy === "passthrough" ? undefined : parsed.value.unmatchedPolicy;
    if (ref.mockUnmatchedPolicy === undefined) {
      for (const [p] of [...(ref.mockRuntimes ?? [])]) {
        await dropRuntimeIfUnused(ref, p);
      }
    }
  } else if (ref.mockUnmatchedPolicy === undefined && !ref.mockUnmatchedPolicyExplicit) {
    ref.mockUnmatchedPolicy = "block-writes";
  }
  log.info("browser", "mock route registered", {
    sessionId,
    ruleId: entry.id,
    scope,
    patternChars: urlPattern.length,
    steps: config.steps.length,
    fetchReal: config.fetchReal,
    times: config.times,
  });
  let timedOut = false;
  let cancelledReason: string | undefined;
  if (waitForHit) {
    const budget = timeoutMs ?? 10_000;
    if (entry.hitCount === 0 && entry.active && entry.enabled) {
      await new Promise<void>((resolve) => {
        const waiters = (entry.hitWaiters ??= new Set());
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (reason: "hit" | "disabled" | "closed" | "replaced"): void => {
          waiters.delete(done);
          if (timer !== undefined) clearTimeout(timer);
          if (reason !== "hit" && entry.hitCount === 0) cancelledReason = reason;
          resolve();
        };
        timer = setTimeout(() => {
          waiters.delete(done);
          timedOut = entry.hitCount === 0;
          resolve();
        }, budget);
        waiters.add(done);
      });
    }
  }
  const shadows = detectShadowedMockRules(live, mockRuleSpecificity);
  const selfShadow = shadows.get(entry.id);
  const shadowedOthers = [...shadows.values()].filter((w) => w.shadowedBy === entry.id);
  const warnings = [...(selfShadow ? [selfShadow] : []), ...shadowedOthers];
  return textResult(
    JSON.stringify({
      ruleId: entry.id,
      urlPattern: formatMockPattern(urlPattern),
      scope,
      scopeExpiresOn: scope === "session" ? "session" : "tab-switch-or-process-swap",
      priority: config.priority ?? 0,
      unmatchedPolicy: ref.mockUnmatchedPolicy ?? "passthrough",
      steps: config.steps.length,
      specificity: mockRuleSpecificity(entry),
      ...(config.times !== undefined ? { times: config.times, remainingTimes: entry.remainingTimes } : {}),
      hitCount: entry.hitCount,
      ...(waitForHit ? { matched: entry.hitCount > 0, timedOut } : {}),
      ...(cancelledReason ? { cancelledReason } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(scope === "page"
        ? {
            scopeNote: L(
              "默认 scope='page' 仅对当前标签页生效（新建或切换标签页后自动失效）；跨标签页拦截请传 scope:'session'",
              "Default scope='page' applies only to the current tab (resets on new/switched tab); pass scope:'session' for cross-tab mocking",
            ),
          }
        : {}),
      message: L(
        `已注册 Mock 规则 ${entry.id}：${formatMockPattern(urlPattern)}（steps: ${config.steps.length}，scope: ${scope}）`,
        `Registered mock rule ${entry.id}: ${formatMockPattern(urlPattern)} (steps: ${config.steps.length}, scope: ${scope})`,
      ),
    }),
  );
}


async function runMockBatchTool(
  sessionId: string,
  ref: MockRouteBucket,
  page: Page | undefined,
  args: Record<string, unknown>,
  isCurrent: () => boolean,
  readBodyPath?: MockBodyPathReader,
): Promise<PageToolResult> {
  const invalid = validateMockRouteArgs(args);
  if (invalid) return textResult(invalid, true);
  if (!page) return textResult(L("mock_route 需要活动页面", "mock_route requires an active page"), true);
  const batch = args.batch as Record<string, unknown>[];
  const results: Array<Record<string, unknown>> = [];
  let completed = 0;
  let failure: string | undefined;
  for (let index = 0; index < batch.length; index++) {
    if (!isCurrent()) {
      failure = L("会话或页面已变化，剩余 Mock 规则未注册", "Session or page changed; remaining mock rules were not registered");
      break;
    }
    const result = await runMockTool(sessionId, ref, page, "mock_route", batch[index]!, isCurrent, readBodyPath);
    const first = result.content.find((item) => item.type === "text");
    const text = first?.type === "text" ? first.text : L("执行失败", "Execution failed");
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : { message: text };
    } catch {
      payload = { message: text };
    }
    results.push({ index, ok: !result.isError, ...payload });
    if (result.isError) {
      failure = L(`batch[${index}] 注册失败：${text}`, `batch[${index}] registration failed: ${text}`);
      break;
    }
    completed++;
  }
  const unattempted = batch.length - results.length;
  const registeredRuleIds = results.filter((entry) => entry.ok === true && typeof entry.ruleId === "string").map((entry) => entry.ruleId);
  if (failure) {
    const failedIndex = results.findIndex((entry) => entry.ok === false);
    return textResult(JSON.stringify({
      batchCount: batch.length,
      completed,
      failed: 1,
      ...(failedIndex >= 0 ? { failedIndex } : {}),
      unattempted,
      partialFailure: completed > 0,
      registeredRuleIds,
      results,
      error: failure,
    }, null, 2), true);
  }
  return textResult(JSON.stringify({
    batchCount: batch.length,
    completed,
    failed: 0,
    unattempted: 0,
    unmatchedPolicy: ref.mockUnmatchedPolicy ?? "passthrough",
    ruleIds: registeredRuleIds,
    results,
    message: L(`已批量注册 ${completed} 个 Mock 规则`, `Batch registered ${completed} mock rule(s)`),
  }, null, 2));
}
