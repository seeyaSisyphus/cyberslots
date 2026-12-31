/**
 * `mockRouteSpec.ts`（纯函数叶子）单测：URL 文法/匹配有界性/参数校验/请求匹配。
 *
 * 断言语义：每条用例都对应一处**删掉或改坏就红**的实现。期望值一律写死字面量
 * （上限钉 50/32/2048/8MB，不读 MOCK_ROUTE_LIMITS 反推），避免「实现和期望一起漂移
 * 还全绿」。
 *
 * 本文件不碰 Page / Route（执行面在 mockTools.test.ts、BrowserService.test.ts）。
 */

import { describe, expect, it } from "vitest";

import {
  formatMockPattern,
  matchesMockRequest,
  MOCK_METHODS,
  MOCK_ROUTE_LIMITS,
  mockRouteGateReason,
  mockRouteRequiresApprovalAnyTier,
  mockRouteSetsCookieHeader,
  parseMockRouteArgs,
  summarizeMockRouteArgs,
  validateMockClearArgs,
  validateMockEnabledArgs,
  validateMockListArgs,
  validateMockRouteArgs,
  type MockRequestLike,
} from "./mockRouteSpec";

function matcherFor(pattern: string): (url: URL) => boolean {
  const parsed = parseMockRouteArgs({ urlPattern: pattern });
  expect(parsed.ok, `pattern 应可注册：${pattern}`).toBe(true);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value.matcher;
}

function expectMatches(pattern: string, cases: ReadonlyArray<readonly [string, boolean]>): void {
  const matcher = matcherFor(pattern);
  for (const [url, expected] of cases) {
    expect(matcher(new URL(url)), `${pattern} vs ${url}`).toBe(expected);
  }
}

function parseError(pattern: string): string {
  const parsed = parseMockRouteArgs({ urlPattern: pattern });
  expect(parsed.ok, `pattern 应被拒绝：${pattern}`).toBe(false);
  return parsed.ok ? "" : parsed.error;
}

describe("URL 匹配文法（originPath / pathname(+search) / 绝对 URL 三条基准）", () => {
  it("`*` 与 `**` 匹配任意 origin+pathname（含 query/hash 的 URL 也命中）", () => {
    // 变异点：compileGlob 把空段数组当「永不命中」→ 本用例全红（`*` 是最常用写法）。
    for (const pattern of ["*", "**"]) {
      expectMatches(pattern, [
        ["https://h/api/v1/users?x=1#frag", true],
        ["http://localhost:3000/", true],
        ["https://h/", true],
      ]);
    }
  });

  it("`*b` / `*a*b` 后缀/中缀锚定：`*` 可跨 `/`，尾段必须落在末尾", () => {
    // 变异点：把尾段当「包含即可」（cursor 不校验 == text.length）→ false 用例红；
    // 变异点：`*` 退化成 `[^/]*` → 跨 `/` 的后缀命中（第一条）红。
    expectMatches("*b", [
      ["https://h/cab", true],
      // originPath 不含 query：query 里有 b 也不影响尾锚定
      ["https://h/cab?x=b", true],
      ["https://h/cab/x", false],
      ["https://h/ca", false],
    ]);
    expectMatches("*a*b", [
      ["https://h/xxayyb", true],
      ["https://h/axb", true],
      ["https://h/abx", false],
      ["https://h/bxa", false],
    ]);
  });

  it("`a*b` / `a*` 缺合法前缀 → 注册期报错（避免「注册成功但永不命中」）", () => {
    // 变异点：放开「非三种前缀」分支（例如把任意字符串当 glob）→ 本用例红。
    for (const pattern of ["a*b", "a*"]) {
      expect(parseError(pattern)).toContain("urlPattern");
    }
  });

  it("`**/api/*` 在 originPath 上任意位置命中 `/api/`（originPath 基准）", () => {
    // 变异点：target 退回 pathname（前缀锚定）→ `/v1/api/users` 不再命中 → 红。
    expectMatches("**/api/*", [
      ["https://h/api/v1", true],
      ["https://h/v1/api/users", true],
      ["https://h/apix/v1", false],
      ["https://h/API/v1", false],
      ["https://h/v1/api", false],
    ]);
  });

  it("`*.json` 只看 origin+pathname：带 query 仍命中（与绝对 URL 基准的差异）", () => {
    // 变异点：target 改用 href（含 search）→ 第一条 false → 红；
    // 变异点：尾段改 contains → data.jsonx 也命中 → 红。
    expectMatches("*.json", [
      ["https://h/data.json?v=1", true],
      ["https://h/data.json#frag", true],
      ["https://h/data.json/x", false],
      ["https://h/data.jsonx", false],
    ]);
  });

  it("绝对 URL 模式按去 hash 的 href 比较（query 参与、hash 不参与）", () => {
    // 变异点：不去 hash → `#frag` 用例红；变异点：target 改 pathname → query 差异用例红。
    expectMatches("https://h/p?x=1", [
      ["https://h/p?x=1", true],
      ["https://h/p?x=1#frag", true],
      ["https://h/p?x=2", false],
      ["https://h/p", false],
      ["https://h/p?x=1&y=2", false],
    ]);
    // pattern 里写 hash：注册期剥掉，仍按无 hash 的 href 比
    expectMatches("https://h/p#frag", [["https://h/p", true]]);
    // 同为「精确 URL」但带 query：query 不同即不命中（对照 *.json 的 originPath 基准）
    expectMatches("https://h/data.json", [["https://h/data.json?v=1", false]]);
  });

  it("`/api/*` 以 pathname 前缀锚定，不命中其它路径中段的 `/api/`", () => {
    // 变异点：路径模式也按 originPath/contains 比 → `https://h/other/api/x` 命中 → 红。
    expectMatches("/api/*", [
      ["https://h/api/v1/users", true],
      ["https://h/api/", true],
      ["https://h/api/v1?x=1", true],
      ["https://h/other/api/x", false],
      ["https://h/apix/v1", false],
    ]);
  });

  it("`/p?x=1`（含 `?`）连 query 比；`/p`（不含 `?`）只看 pathname", () => {
    // 变异点：含 `?` 时仍按 pathname 比 → `/p?x=2` 也命中 → 红；
    // 变异点：不含 `?` 时也拼 search → `/p` vs `/p?x=2` 红。
    expectMatches("/p?x=1", [
      ["https://h/p?x=1", true],
      ["https://h/p?x=2", false],
      ["https://h/p?x=1&y=2", false],
      ["https://h/p", false],
    ]);
    expectMatches("/p", [
      ["https://h/p?x=2", true],
      ["https://h/p/x", false],
    ]);
  });

  it("非 ASCII / 空格路径经 encodeURI 归一（与 URL.pathname 的百分号编码态对齐）", () => {
    // 变异点：去掉 encodeURI → 中文/空格 pattern 永不命中（pathname 是编码态）→ 红。
    expectMatches("/搜索", [
      ["https://h/搜索", true],
      ["https://h/%E6%90%9C%E7%B4%A2", true],
      ["https://h/search", false],
    ]);
    expectMatches("/a b", [
      ["https://h/a%20b", true],
      ["https://h/a b", true],
    ]);
  });

  it("`{}` / `()` 一律字面量（不再有 glob 分组 / 正则分组语义）", () => {
    // 变异点：把 pattern 编译成 RegExp → `{id}` 变量词 / `(1)` 变分组，两条 false 用例红。
    expectMatches("/api/{id}", [
      ["https://h/api/%7Bid%7D", true],
      ["https://h/api/{id}", true],
      ["https://h/api/123", false],
    ]);
    expectMatches("/a(1)", [
      ["https://h/a(1)", true],
      ["https://h/a1", false],
    ]);
  });

  it("`/regex/i` 按路径处理（不是带 flags 的正则）", () => {
    // 变异点：恢复 `/.../flags` 正则分支 → 第二条（大小写）与第三条（少了 /i 段）红。
    expectMatches("/regex/i", [
      ["https://h/regex/i", true],
      ["https://h/regex/i?x=1", true],
      ["https://h/REGEX/I", false],
      ["https://h/regex", false],
    ]);
  });

  it("非法 pattern 注册期报错（裸 glob / 相对地址 / 非 http(s) 协议）", () => {
    // 变异点：非法 pattern 放行 → 注册成功但永不命中（契约 I6）→ 红。
    for (const pattern of ["api*", "a*b", "a*", "example.com/api", "localhost:3000/api", "file://x"]) {
      expect(parseError(pattern)).toContain("urlPattern");
    }
  });

  it("段数上限钉字面 32：32 段可注册、33 段报错", () => {
    // 变异点：patternSegmentMax 被放宽/移除 → 33 段注册成功 → 红；收紧到 <32 → 32 段红。
    const atLimit = "*" + "a*".repeat(31) + "b"; // split('*') 后 32 个非空段
    const overLimit = "*" + "a*".repeat(32) + "b"; // 33 段
    expect(validateMockRouteArgs({ urlPattern: atLimit })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: overLimit })).toContain("32");
  });

  it("pattern 长度上限钉字面 2048：2048 可注册、2049 报错", () => {
    // 变异点：长度校验被删 → 2049 通过编译（若段数合规）→ 红。
    const atLimit = "*" + "x".repeat(2_047); // 长度 2048
    const overLimit = "*" + "x".repeat(2_048); // 长度 2049
    expect(validateMockRouteArgs({ urlPattern: atLimit })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: overLimit })).toContain("2048");
  });

  it("限值常量钉死字面值（防止上限被悄悄放宽）", () => {
    expect(MOCK_ROUTE_LIMITS.maxPerSession).toBe(50);
    expect(MOCK_ROUTE_LIMITS.patternSegmentMax).toBe(32);
    expect(MOCK_ROUTE_LIMITS.urlPatternMaxChars).toBe(2_048);
    expect(MOCK_ROUTE_LIMITS.fetchRealMaxBytes).toBe(8 * 1024 * 1024);
    expect([...MOCK_METHODS]).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  });

  it("解析结果是 matcher 谓词 + config，不再有 routeTarget / routeMatcher / handler", () => {
    // 变异点：退回「精确 URL 用 string target、正则用 RegExp」的旧结构 → 红。
    const parsed = parseMockRouteArgs({ urlPattern: "/api/*", body: "x" });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(typeof parsed.value.matcher).toBe("function");
    expect(parsed.value.matcher(new URL("https://h/api/x"))).toBe(true);
    expect(parsed.value.matcher(new URL("https://h/other"))).toBe(false);
    expect(parsed.value).not.toHaveProperty("routeTarget");
    expect(parsed.value).not.toHaveProperty("routeMatcher");
    expect(parsed.value.config).not.toHaveProperty("handler");
  });
});

describe("匹配器有界性（无回溯）", () => {
  it("25 段通配符 × 4096 字符非命中串毫秒级返回 false，同 pattern 正例必须命中", () => {
    // 旧实现把 glob 编译成 `[^/]*` / `.*` 量词链，同类语料实测 >60s 未返回（主进程卡死）；
    // 现实现是游标单调递增的 indexOf，成本 O(段数 × URL 长度)。2s 是宽预算而非性能目标。
    const pattern = "**/" + "a*".repeat(24) + "b";
    const matcher = matcherFor(pattern);
    const negative = "https://h/" + "a".repeat(2_000) + "b" + "a".repeat(2_084) + "c"; // 4096 字符，尾段不落在末尾
    const positive = "https://h/" + "a".repeat(24) + "b";
    expect(negative.length).toBe(4_096);
    expect(positive.length).toBe(35);

    const started = performance.now();
    const negativeHit = matcher(new URL(negative));
    const positiveHit = matcher(new URL(positive));
    const elapsed = performance.now() - started;

    expect(negativeHit).toBe(false);
    // 正例必须命中：防止「恒 false 的桩」靠非命中串白拿性能分
    expect(positiveHit).toBe(true);
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("mock_route 参数校验", () => {
  it("未知键 / urlPattern 缺失、非字符串、空白、超长", () => {
    expect(validateMockRouteArgs({ urlPattern: "/x", bogus: true })).toContain("未知 mock_route 参数");
    expect(validateMockRouteArgs({})).toContain("urlPattern");
    expect(validateMockRouteArgs({ urlPattern: "" })).toContain("urlPattern");
    expect(validateMockRouteArgs({ urlPattern: "   " })).toContain("urlPattern");
    expect(validateMockRouteArgs({ urlPattern: 42 })).toContain("urlPattern");
    expect(validateMockRouteArgs({ urlPattern: null })).toContain("urlPattern");
    expect(validateMockRouteArgs({ urlPattern: "*" + "x".repeat(2_048) })).toContain("2048");
  });

  it("body / bodyBase64 互斥；base64 合法性、解码字节上限钉 1048576", () => {
    expect(validateMockRouteArgs({ urlPattern: "/x", body: "a", bodyBase64: "YQ==" })).toContain("互斥");
    expect(validateMockRouteArgs({ urlPattern: "/x", bodyBase64: "not-base64" })).toContain("base64");
    expect(validateMockRouteArgs({ urlPattern: "/x", bodyBase64: "AAA" })).toContain("base64"); // 长度非 4 倍数
    const tooBig = Buffer.alloc(1_048_577, 0x41).toString("base64");
    expect(validateMockRouteArgs({ urlPattern: "/x", bodyBase64: tooBig })).toContain("1048576");
    const exact = Buffer.alloc(1_048_576, 0x41).toString("base64");
    expect(validateMockRouteArgs({ urlPattern: "/x", bodyBase64: exact })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/x", bodyBase64: "data:text/plain;base64,YQ==" })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/x", body: "x".repeat(1_048_577) })).toContain("1048576");
  });

  it("headers：非法头名 / __proto__ / 大小写重复 / 控制字符 / 数量与长度上限", () => {
    // 变异点：删掉原型链键判据 → JSON 里自带的 `__proto__` 被写进 headers → 红。
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: { "bad name": "v" } })).toContain("非法");
    expect(
      validateMockRouteArgs({ urlPattern: "/x", headers: JSON.parse('{"__proto__":"v"}') as Record<string, string> }),
    ).toContain("非法");
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: { "X-Test": "a", "x-test": "b" } })).toContain("重复");
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: { "x-test": 1 } })).toContain("字符串");
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: { "x-test": "bad\nvalue" } })).toContain("控制字符");
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: null })).toContain("对象");
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: [] })).toContain("对象");

    const tooMany = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`x-${i}`, "v"]));
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: tooMany })).toContain("20");
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: { "x-test": "v".repeat(4_097) } })).toContain("4096");
    const tooLongTotal = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`x-${i}`, "v".repeat(500)]));
    expect(validateMockRouteArgs({ urlPattern: "/x", headers: tooLongTotal })).toContain("8192");
  });

  it("sequence：步数 1-10、步骤必须是对象、未知步骤键、与单步响应字段互斥", () => {
    expect(validateMockRouteArgs({ urlPattern: "/x", sequence: [] })).toContain("1-10");
    expect(
      validateMockRouteArgs({ urlPattern: "/x", sequence: Array.from({ length: 11 }, () => ({ statusCode: 200 })) }),
    ).toContain("1-10");
    expect(validateMockRouteArgs({ urlPattern: "/x", sequence: ["oops"] })).toContain("对象");
    expect(validateMockRouteArgs({ urlPattern: "/x", sequence: [null] })).toContain("对象");
    expect(validateMockRouteArgs({ urlPattern: "/x", sequence: [{ statuscode: 200 }] })).toContain("未知响应步骤参数");
    expect(validateMockRouteArgs({ urlPattern: "/x", sequence: [{ statusCode: 200 }], body: "x" })).toContain(
      "不能与单步响应字段",
    );
    expect(validateMockRouteArgs({ urlPattern: "/x", sequence: [{ statusCode: 200 }], fetchReal: true, times: 2 }))
      .toBeUndefined();
  });

  it("times：1-1000 的整数边界（0 / 1001 / 小数 / 字符串全拒）", () => {
    for (const times of [0, 1_001, 1.5, "3"]) {
      expect(validateMockRouteArgs({ urlPattern: "/x", times }), String(times)).toContain("1-1000");
    }
    expect(validateMockRouteArgs({ urlPattern: "/x", times: 1 })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/x", times: 1_000 })).toBeUndefined();
  });

  it("fail：枚举收紧 + 不得与任何响应字段 / fetchReal 同时提供", () => {
    // 变异点：fail 与响应字段并存时先 fulfill 再 abort（或静默忽略 fail）→ 红。
    expect(validateMockRouteArgs({ urlPattern: "/x", fail: "cancelled" })).toContain("必须");
    for (const extra of [
      { statusCode: 200 },
      { headers: { a: "b" } },
      { body: "x" },
      { bodyBase64: "YQ==" },
      { delayMs: 1 },
    ]) {
      expect(validateMockRouteArgs({ urlPattern: "/x", fail: "failed", ...extra })).toContain("不能与响应字段");
    }
    expect(validateMockRouteArgs({ urlPattern: "/x", fail: "failed", fetchReal: true })).toContain("fetchReal 不能与 fail");
    expect(validateMockRouteArgs({ urlPattern: "/x", fail: "failed" })).toBeUndefined();
  });

  it("requestBody / requestBodyContains 互斥；resourceType trim 后落库小写", () => {
    expect(validateMockRouteArgs({ urlPattern: "/x", requestBody: "a", requestBodyContains: "b" })).toContain("互斥");
    expect(validateMockRouteArgs({ urlPattern: "/x", requestBody: "a".repeat(4_097) })).toContain("4096");
    expect(validateMockRouteArgs({ urlPattern: "/x", resourceType: "" })).toContain("resourceType");
    expect(validateMockRouteArgs({ urlPattern: "/x", resourceType: "   " })).toContain("resourceType");
    expect(validateMockRouteArgs({ urlPattern: "/x", resourceType: "x".repeat(33) })).toContain("resourceType");

    const parsed = parseMockRouteArgs({ urlPattern: "/x", method: "post", resourceType: "  XHR " });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.config.match.method).toBe("POST"); // method 也归一为大写
    expect(parsed.value.config.match.resourceType).toBe("xhr"); // trim + 小写
  });

  it("总配置超过 2113536 字符被拒（3 步 × 1000000 字符合法 body 仍会超总量）", () => {
    // 变异点：删掉总大小闸 → 该配置注册成功（主进程驻留 ~3MB×规则）→ 红。
    const huge = {
      urlPattern: "/x",
      sequence: Array.from({ length: 3 }, () => ({ body: "x".repeat(1_000_000) })),
    };
    expect(validateMockRouteArgs(huge)).toContain("2113536");
  });

  it("ruleId 形状（1-64 位字母数字下划线连字符）", () => {
    expect(validateMockRouteArgs({ urlPattern: "/x", ruleId: "ok_id-1" })).toBeUndefined();
    expect(validateMockRouteArgs({ urlPattern: "/x", ruleId: "bad id" })).toContain("ruleId");
    expect(validateMockRouteArgs({ urlPattern: "/x", ruleId: "x".repeat(65) })).toContain("ruleId");
  });
});

describe("list_mocks / set_mock_enabled / clear_mocks 参数校验", () => {
  it("list_mocks 拒绝任何未知参数", () => {
    // 变异点：validateMockListArgs 恒返回 undefined（schema additionalProperties=false 只是文档）→ 红。
    expect(validateMockListArgs({})).toBeUndefined();
    expect(validateMockListArgs({ limit: 1 })).toContain("未知 list_mocks");
    expect(validateMockListArgs({ ruleId: "x" })).toContain("未知 list_mocks");
  });

  it("set_mock_enabled：ruleId 必填且形状合法、enabled 必须布尔、未知键拒绝", () => {
    expect(validateMockEnabledArgs({ ruleId: "ok", enabled: true })).toBeUndefined();
    expect(validateMockEnabledArgs({ ruleId: "a".repeat(64), enabled: false })).toBeUndefined();
    expect(validateMockEnabledArgs({ enabled: true })).toContain("ruleId");
    expect(validateMockEnabledArgs({ ruleId: "bad id", enabled: true })).toContain("ruleId");
    expect(validateMockEnabledArgs({ ruleId: "x".repeat(65), enabled: true })).toContain("ruleId");
    expect(validateMockEnabledArgs({ ruleId: "ok", enabled: "yes" })).toContain("布尔");
    expect(validateMockEnabledArgs({ ruleId: "ok" })).toContain("布尔");
    expect(validateMockEnabledArgs({ ruleId: "ok", enabled: true, bogus: 1 })).toContain("未知");
  });

  it("clear_mocks：ruleId 可选但给就必须合法、未知键拒绝", () => {
    expect(validateMockClearArgs({})).toBeUndefined();
    expect(validateMockClearArgs({ ruleId: "ok" })).toBeUndefined();
    expect(validateMockClearArgs({ ruleId: "bad id" })).toContain("ruleId");
    expect(validateMockClearArgs({ ruleId: 7 })).toContain("ruleId");
    expect(validateMockClearArgs({ ruleId: "ok", keepFailures: true })).toContain("未知");
  });
});

describe("matchesMockRequest 全出口", () => {
  const request: MockRequestLike = {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Token": "abc" },
    postData: '{"operationName":"GetOrders"}',
    resourceType: "xhr",
  };

  it("空 match 恒命中（不设过滤条件 = 全部请求）", () => {
    expect(matchesMockRequest({ headers: {} }, request)).toBe(true);
  });

  it("method 命中/不命中", () => {
    // 变异点：去掉 method 判据 → GET 用例红；变异点：不 toUpperCase → POST 用例红。
    expect(matchesMockRequest({ method: "POST", headers: {} }, request)).toBe(true);
    expect(matchesMockRequest({ method: "GET", headers: {} }, request)).toBe(false);
  });

  it("resourceType 命中/不命中", () => {
    // 变异点：去掉 resourceType 判据 → document 用例红；变异点：不复用小写 → xhr 用例红。
    expect(matchesMockRequest({ headers: {}, resourceType: "xhr" }, request)).toBe(true);
    expect(matchesMockRequest({ headers: {}, resourceType: "document" }, request)).toBe(false);
  });

  it("headers 名字大小写不敏感、值必须精确；缺头不命中", () => {
    // 变异点：任一侧头名不做小写归一 → 大写 pattern 键（真实规则里常见）或实际头
    // `Content-Type` 就匹配不上 → 前两条红。
    expect(matchesMockRequest({ headers: { "Content-Type": "application/json" } }, request)).toBe(true);
    expect(matchesMockRequest({ headers: { "X-TOKEN": "abc" } }, request)).toBe(true);
    expect(matchesMockRequest({ headers: { "content-type": "application/json" } }, request)).toBe(true);
    expect(matchesMockRequest({ headers: { "content-type": "text/plain" } }, request)).toBe(false);
    expect(matchesMockRequest({ headers: { "x-missing": "abc" } }, request)).toBe(false);
  });

  it("body 精确命中/不命中", () => {
    // 变异点：body 判据改成 includes → 第二条（前缀相同但不同体）也命中 → 红。
    expect(matchesMockRequest({ headers: {}, body: '{"operationName":"GetOrders"}' }, request)).toBe(true);
    expect(matchesMockRequest({ headers: {}, body: '{"operationName":"GetOrders","x":1}' }, request)).toBe(false);
    expect(matchesMockRequest({ headers: {}, body: "" }, request)).toBe(false);
  });

  it("bodyContains 子串命中/不命中", () => {
    // 变异点：bodyContains 判据删掉 → 不命中用例红；变异点：大小写敏感比较被改成不敏感 → 最后一条红。
    expect(matchesMockRequest({ headers: {}, bodyContains: "GetOrders" }, request)).toBe(true);
    expect(matchesMockRequest({ headers: {}, bodyContains: "GetUsers" }, request)).toBe(false);
    expect(matchesMockRequest({ headers: {}, bodyContains: "getorders" }, request)).toBe(false);
  });

  it("多条件联合：任一条件不满足即不命中", () => {
    // 变异点：任一判据提前 return true / 漏 `return false` → 联合用例红。
    expect(
      matchesMockRequest(
        { method: "POST", headers: { "x-token": "abc" }, bodyContains: "GetOrders", resourceType: "xhr" },
        request,
      ),
    ).toBe(true);
    expect(
      matchesMockRequest(
        { method: "POST", headers: { "x-token": "abc" }, bodyContains: "GetOrders", resourceType: "document" },
        request,
      ),
    ).toBe(false);
  });
});

describe("A6. 凭据级子能力判定（任何档位都逐次审批）", () => {
  it("fetchReal 恒命中；纯静态响应不命中", () => {
    // 变异点：漏掉 fetchReal 分支 → 第一条红。
    expect(mockRouteRequiresApprovalAnyTier({ urlPattern: "*", fetchReal: true })).toBe(true);
    expect(mockRouteRequiresApprovalAnyTier({ urlPattern: "*", fetchReal: false })).toBe(false);
    expect(mockRouteRequiresApprovalAnyTier({ urlPattern: "*", body: "ok", statusCode: 500 })).toBe(
      false,
    );
  });

  it("Set-Cookie：单步、sequence 步、大小写都能识别；其它头不算", () => {
    // 变异点：漏 sequence 分支 / 只匹配小写字面 → 对应用例红。
    expect(mockRouteSetsCookieHeader({ headers: { "set-cookie": "a=1" } })).toBe(true);
    expect(mockRouteSetsCookieHeader({ headers: { "Set-Cookie": "a=1" } })).toBe(true);
    expect(
      mockRouteSetsCookieHeader({ sequence: [{ statusCode: 200 }, { headers: { "SET-COOKIE": "a=1" } }] }),
    ).toBe(true);
    expect(mockRouteSetsCookieHeader({ headers: { "x-mock": "1" } })).toBe(false);
    expect(mockRouteSetsCookieHeader({ sequence: [{ statusCode: 401 }] })).toBe(false);
    // 非法/缺省形态不得抛异常（预校验之前就会被拒绝，这里只要求判定是全域函数）
    expect(mockRouteSetsCookieHeader({})).toBe(false);
    expect(mockRouteSetsCookieHeader({ headers: ["set-cookie"] })).toBe(false);
    expect(mockRouteSetsCookieHeader({ sequence: "not-an-array", headers: { "set-cookie": "a=1" } })).toBe(
      true,
    );
  });
});

describe("A7. formatMockPattern 截断必须留痕", () => {
  it("超上限加省略号，未超上限原样返回（含脱敏后仍保留省略标记）", () => {
    // 变异点：退回 cutText 直切（无 …）→ 第一条红；无条件加 … → 第二条红。
    const long = `https://example.com/${"a".repeat(300)}`;
    const cut = formatMockPattern(long, 80);
    expect(cut.length).toBeLessThanOrEqual(81);
    expect(cut.endsWith("…")).toBe(true);
    expect(formatMockPattern("https://example.com/api", 80)).toBe("https://example.com/api");
    // 敏感 query 仍被脱敏，且脱敏后长度未超限时不需要省略号
    const redacted = formatMockPattern("https://example.com/api?token=secret-token", 80);
    expect(redacted).not.toContain("secret-token");
    expect(redacted.endsWith("…")).toBe(false);
  });
});

describe("A5. 尾段字面量在 URL 中重复出现仍必须命中（回归末段锚定缺陷）", () => {
  // 旧实现末段用「最左 indexOf + 游标必须落尾」冒充后缀锚定：末段在 URL 里
  // 先出现过一次就会把游标推过真正的后缀，导致合法规则**静默永不命中**。
  // 把 matchSegments 的 isLast 分支改回 `text.indexOf(segment, cursor) ... cursor = found + len`
  // 后，本组前四条会红。
  it("后缀 / 中间段 / 多段尾重复都命中，真正的非后缀仍不命中", () => {
    expectMatches("*/users", [
      ["https://h/api/users/list/users", true],
      ["https://h/api/users/list/user", false],
      ["https://h/users", true],
    ]);
    expectMatches("*.json", [
      ["https://h/a.json/b.json", true],
      ["https://h/a.json/b.jsonx", false],
    ]);
    expectMatches("*min.js", [
      ["https://h/a.min.js/b.min.js", true],
      ["https://h/a.min.js/b.min.css", false],
    ]);
    expectMatches("/api/*/users", [
      ["https://h/api/x/users/users", true],
      ["https://h/api/x/users/list", false],
    ]);
    expectMatches("/api/[id]", [
      ["https://h/api/[id]", true],
      ["https://h/api/7", false],
    ]);
  });
});

describe("隐式未命中写保护的审批披露", () => {
  it("普通注册与 fetchReal 的 summary/gate reason 都明确 implicit block-writes", () => {
    // 变异点：只在默认 return 补文案 → fetchReal 早退分支不含隐式策略，断言红。
    const args = { urlPattern: "/api/save", method: "POST", fetchReal: true };
    expect(summarizeMockRouteArgs(args)).toContain("隐式 block-writes");
    const reason = mockRouteGateReason(args);
    expect(reason).toContain("fetchReal");
    expect(reason).toContain("隐式 block-writes");
    expect(reason).toContain("499");
    expect(summarizeMockRouteArgs({ ...args, unmatchedPolicy: "passthrough" })).not.toContain("隐式 block-writes");
  });

  it("混合 batch 按执行顺序展示最终 passthrough，而非误报隐式 block-writes", () => {
    // 变异点：任一省略项就泛化追加隐式 block-writes → 本用例红。
    const args = { batch: [{ urlPattern: "/a", unmatchedPolicy: "passthrough" }, { urlPattern: "/b" }] };
    expect(summarizeMockRouteArgs(args)).toContain("最终 unmatchedPolicy=passthrough");
    expect(summarizeMockRouteArgs(args)).not.toContain("隐式 block-writes");
    expect(mockRouteGateReason(args)).toContain("最终 unmatchedPolicy=passthrough");
    expect(mockRouteGateReason(args)).not.toContain("隐式 block-writes");
  });

  it("混合 batch 的显式 block-api 不被后续省略项改写为隐式策略", () => {
    const args = { batch: [{ urlPattern: "/a", unmatchedPolicy: "block-api" }, { urlPattern: "/b" }] };
    expect(summarizeMockRouteArgs(args)).toContain("最终 unmatchedPolicy=block-api");
    expect(summarizeMockRouteArgs(args)).not.toContain("隐式 block-writes");
    expect(mockRouteGateReason(args)).toContain("最终 unmatchedPolicy=block-api");
    expect(mockRouteGateReason(args)).not.toContain("隐式 block-writes");
  });

  it("Step 2.2: 4 个 Mock 校验器支持非空 pageId，policyOnly+pageId 落页级，batch 顶层允 pageId 但禁 batch[i].pageId", () => {
    // 1. policyOnly + pageId => scope:"page" 且保留 pageId
    const policyOnlyPage = parseMockRouteArgs({ pageId: "p1-1", unmatchedPolicy: "block-api" });
    expect(policyOnlyPage.ok).toBe(true);
    if (policyOnlyPage.ok) {
      expect(policyOnlyPage.value.policyOnly).toBe(true);
      expect(policyOnlyPage.value.scope).toBe("page");
      expect(policyOnlyPage.value.pageId).toBe("p1-1");
    }
    const policyOnlySession = parseMockRouteArgs({ unmatchedPolicy: "block-api" });
    expect(policyOnlySession.ok).toBe(true);
    if (policyOnlySession.ok) {
      expect(policyOnlySession.value.policyOnly).toBe(true);
      expect(policyOnlySession.value.scope).toBe("session");
      expect(policyOnlySession.value.pageId).toBeUndefined();
    }

    // 2. batch 顶层允 pageId，但 batch[i].pageId 拒绝，其他顶层字段仍拒绝
    expect(
      validateMockRouteArgs({ pageId: "p1-2", batch: [{ urlPattern: "/api/a" }, { urlPattern: "/api/b", scope: "session" }] }),
    ).toBeUndefined();
    expect(
      validateMockRouteArgs({ pageId: "  ", batch: [{ urlPattern: "/api/a" }] }),
    ).toContain("pageId");
    expect(
      validateMockRouteArgs({ batch: [{ urlPattern: "/api/a", pageId: "p1-2" }] }),
    ).toContain("pageId");
    expect(
      validateMockRouteArgs({ pageId: "p1-2", scope: "page", batch: [{ urlPattern: "/api/a" }] }),
    ).toContain("scope");

    // 3. list_mocks / set_mock_enabled / clear_mocks 均允许并校验非空 pageId
    expect(validateMockListArgs({ pageId: "p1-1" })).toBeUndefined();
    expect(validateMockListArgs({ pageId: "" })).toContain("pageId");
    expect(validateMockEnabledArgs({ pageId: "p1-1", ruleId: "r1", enabled: false })).toBeUndefined();
    expect(validateMockEnabledArgs({ pageId: 123, ruleId: "r1", enabled: false })).toContain("pageId");
    expect(validateMockClearArgs({ pageId: "p1-1" })).toBeUndefined();
    expect(validateMockClearArgs({ pageId: "p1-1", ruleId: "r1" })).toBeUndefined();
    expect(validateMockClearArgs({ pageId: "   " })).toContain("pageId");

    // 4. summarizeMockRouteArgs 明示页级（含 pageId）与会话级归属
    expect(summarizeMockRouteArgs({ pageId: "p1-9", urlPattern: "/api/x" })).toContain("p1-9");
    expect(summarizeMockRouteArgs({ urlPattern: "/api/x", scope: "session" })).toContain("scope=session");
    expect(summarizeMockRouteArgs({ pageId: "p1-9", unmatchedPolicy: "passthrough" })).toContain("p1-9");
    expect(summarizeMockRouteArgs({ unmatchedPolicy: "passthrough" })).toContain("scope=session");
    expect(
      summarizeMockRouteArgs({ pageId: "p1-9", batch: [{ urlPattern: "/a" }, { urlPattern: "/b", scope: "session" }] }),
    ).toContain("p1-9");
  });

  it("N-01: 以 * 开头且含 ? 的 urlPattern 连 query 一起匹配，不剥离 search", () => {
    const matcher = matcherFor("*/api/list?second=1");
    expect(matcher(new URL("http://localhost:3000/api/list?second=1"))).toBe(true);
    expect(matcher(new URL("http://localhost:3000/api/list?second=2"))).toBe(false);
    expect(matcher(new URL("http://localhost:3000/api/list"))).toBe(false);
    // 无 ? 的 * 模式仍忽略 query
    const noQueryMatcher = matcherFor("*/api/list");
    expect(noQueryMatcher(new URL("http://localhost:3000/api/list?second=1"))).toBe(true);
  });
});
