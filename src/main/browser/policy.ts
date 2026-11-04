/**
 * browser use 工具策略层 —— 纯函数、无 electron/playwright 依赖（vitest 直测）。
 *
 * 设计要点（对应方案 Phase 1/2 + 性能/省 token 升级）：
 * - 工具原语 schema 对齐 chrome-devtools-mcp / playwright-mcp（navigate_page /
 *   snapshot / find / click / fill / fill_form / scroll_page / take_screenshot /
 *   evaluate_script / list_pages）；
 * - 动作分级以本文件的 schema 元数据（tier 字段）声明，不在事件流上做
 *   toolName 字符串匹配；
 * - 上下文预算硬约束集中在 BUDGET 常量：eval 结果截断、截图压缩参数、
 *   确认文本长度上限、snapshot 40000 字符硬上限、find 结果上限；
 *   页面正文只经 snapshot（压缩可访问性树，属性白名单 + 单值截断 +
 *   password value 剥离）有限下发，find 引导大页面免整份回灌。
 */

import type { BrowserToolTier, PermissionMode } from "@shared/types";
import { GrantMemory, GRANT_MEMORY_MAX, isAutoApproveMode } from "../infra/approvalGate";
// 展示基名单一真源（契约 185）：审批卡里的 upload basename 不得手写 split/pop。
import { pathBaseName } from "@shared/remote";
import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { redactTextUrls, redactUrlForTool, stripUrlSensitive } from '../util/urlRedact';
import { cutText, truncate } from "@shared/text";
import {
  formatMockPattern,
  MOCK_ABORT_REASONS,
  MOCK_METHODS,
  MOCK_ROUTE_LIMITS,
  mockRouteRequiresApprovalAnyTier,
  mockRouteSetsCookieHeader,
  validateMockClearArgs,
  validateMockEnabledArgs,
  validateMockListArgs,
  validateMockRouteArgs,
} from "./mockRouteSpec";

// 审批闸口原语与文本截断的实现已下沉（GrantMemory / GRANT_MEMORY_MAX /
// isAutoApproveMode → main/infra/approvalGate，truncate → @shared/text），
// 本文件保留同名 re-export，既有导入点（BrowserService 的 20 处调用）零改动。
export { GrantMemory, GRANT_MEMORY_MAX, cutText, isAutoApproveMode, truncate };
// URL 策略在 main/util/urlRedact；行内敏感值掩码在 @shared/sensitiveText。
export { maskSensitiveInlineText, redactTextUrls, redactUrlForTool, stripUrlSensitive };

// ---------------------------------------------------------- 上下文预算

export const BUDGET = {
  /** evaluate_script 返回值的字符上限（超出截断并标注）。 */
  evalResultMaxChars: 4000,
  /** 单条工具确认文本（navigate/click/fill/scroll 回执）的字符上限。 */
  confirmMaxChars: 200,
  /** 截图视口（受管页固定视口，兼作降分辨率手段）。 */
  viewport: { width: 1280, height: 800 },
  /** 截图 JPEG 质量（截图一律 jpeg，不进 png）。 */
  screenshotQuality: 50,
  /** 面板/卡片里的截图 data URL 字符上限（超出丢弃并记 warn）。 */
  screenshotDataUrlMaxChars: 600_000,
  /** snapshot 工具输出的字符硬上限（超限截断并附 page_info 提示）。 */
  snapshotMaxChars: 40_000,
  /** snapshot 单属性值字符上限（超出截断）。 */
  snapshotValueMaxChars: 100,
  /** find 工具返回的字符上限（匹配行 ±3 行上下文的总量）。 */
  findResultMaxChars: 4_000,
  /** extract_content（read 级正文抽取）返回的字符上限。 */
  extractMaxChars: 20_000,
  /** get_console/get_network 单工具默认条数。 */
  devtoolsDefaultLimit: 100,
  /** get_console/get_network 条数上限（对齐既有缓冲容量）。 */
  devtoolsMaxLimit: 300,
  /** get_network(includeBody=true) 单条 body 返回字符上限。 */
  networkBodyMaxChars: 4_000,
  /** get_console_errors/get_network_errors 单条错误摘要字符上限。 */
  errorEntryMaxChars: 500,
  /** 大载荷落盘阈值：extract_content/get_console/get_network 输出超过该字符数时
   *  完整内容写文件、结果只回头部摘录+路径（明显高于各工具现有截断预算；
   *  未超阈值的行为不变，写文件失败时回落既有截断兜底）。 */
  payloadSpillMinChars: 60_000,
  /** 落盘模式下结果内联的头部摘录字符上限。 */
  payloadHeadMaxChars: 4_000,
} as const;

// ---------------------------------------------------------- 工具清单

export interface BrowserToolDef {
  /** MCP 工具名（chrome-devtools-mcp 风格）。 */
  name: string;
  /** 动作分级元数据 —— 审批分级的唯一依据。 */
  tier: BrowserToolTier;
  description: string;
  /** JSON Schema（MCP inputSchema 原样下发）。 */
  inputSchema: Record<string, unknown>;
}

/** includeSnapshot 可选参数（动作类工具共用：默认 false，不回灌快照）。 */
const INCLUDE_SNAPSHOT_PROP = {
  type: "boolean",
  description:
    "Append a fresh accessibility snapshot of the page to the result (default false).",
} as const;

/** uid 可选参数（click/fill/fill_form 共用：snapshot 分配的元素编号，优先于 selector）。 */
const UID_PROP = {
  type: "number",
  description:
    "uid of the element from the latest snapshot; takes precedence over selector. Fails with a re-snapshot hint when stale.",
} as const;

const MOCK_RESPONSE_STEP_PROPERTIES = {
  statusCode: {
    type: "integer",
    minimum: 200,
    maximum: 599,
    description: "HTTP status code (default 200, or the real response status with fetchReal).",
  },
  headers: {
    type: "object",
    additionalProperties: { type: "string" },
    maxProperties: MOCK_ROUTE_LIMITS.headerMaxCount,
    description: "Response headers as string key/value pairs; merged with real headers when fetchReal is true.",
  },
  body: {
    type: "string",
    maxLength: MOCK_ROUTE_LIMITS.bodyMaxChars,
    description: "Text response body; set content-type explicitly when needed.",
  },
  bodyBase64: {
    type: "string",
    maxLength: MOCK_ROUTE_LIMITS.bodyMaxChars * 2,
    description: "Base64-encoded binary response body; mutually exclusive with body.",
  },
  delayMs: {
    type: "integer",
    minimum: 0,
    maximum: MOCK_ROUTE_LIMITS.delayMaxMs,
    description: "Response delay in milliseconds (default 0).",
  },
  fail: {
    type: "string",
    enum: [...MOCK_ABORT_REASONS],
    description: "Abort with this Playwright error code; mutually exclusive with response fields.",
  },
} as const;

export const BROWSER_TOOLS: BrowserToolDef[] = [
  {
    name: "navigate_page",
    tier: "navigate",
    description: "Navigate the managed browser tab to a URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute URL to navigate to." },
      },
      required: ["url"],
    },
  },
  {
    name: "snapshot",
    tier: "read",
    description:
      'Capture a compressed accessibility-tree snapshot of the current page: indented lines of `uid=N role "name" attr=...`. ' +
      "uids stay stable across snapshots and can be passed to click/fill/fill_form. Large pages are truncated at 40000 chars — " +
      "scroll and re-snapshot, use find on the latest snapshot, or pass target (uid) to snapshot a subtree only.",
    inputSchema: {
      type: "object",
      properties: {
        depth: {
          type: "number",
          description: "Max rendered tree depth (indent levels).",
        },
        target: {
          type: "number",
          description: "uid of a subtree root; snapshot only that subtree.",
        },
        interestingOnly: {
          type: "boolean",
          description: "Omit non-informative container nodes (default true).",
        },
      },
    },
  },
  {
    name: "extract_content",
    tier: "read",
    description:
      "Extract visible text content of the current page or a CSS selector subtree as plain text. " +
      "Use for reading long articles/tables without requiring evaluate_script approval. Truncated at 20000 chars; " +
      "oversized results are written to a local file and returned as a head excerpt plus the file path (read the file in pages for more).",
    inputSchema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description:
            "Optional CSS selector; default extracts the whole body text.",
        },
        maxChars: {
          type: "number",
          description: "Maximum characters to return (default 20000).",
        },
      },
    },
  },
  {
    name: "find",
    tier: "read",
    description:
      "Search the latest snapshot text by case-insensitive substring or regex and return only matching lines with ±3 lines of context, " +
      "each cluster prefixed by a `path:` ancestor breadcrumb (root > ... > parent). " +
      "PREFER this over fetching a fresh full snapshot when locating something on a large page. Requires a prior snapshot call.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Text or regex pattern to search for.",
        },
        regex: {
          type: "boolean",
          description: "Treat query as a regular expression (default false).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "click",
    tier: "write",
    description:
      "Click an element located by uid (from snapshot, preferred) or CSS selector.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: {
          type: "string",
          description: "CSS selector of the element to click.",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "fill",
    tier: "write",
    description:
      "Type text into an input/textarea located by uid (from snapshot, preferred) or CSS selector (replaces existing value).",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: {
          type: "string",
          description: "CSS selector of the input element.",
        },
        value: { type: "string", description: "Text to enter." },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["value"],
    },
  },
  {
    name: "fill_form",
    tier: "write",
    description:
      "Fill multiple form fields in a single call (each field: uid or selector + value). " +
      "PREFER this over multiple separate fill calls when several fields must be filled.",
    inputSchema: {
      type: "object",
      properties: {
        fields: {
          type: "array",
          description: "Fields to fill, in order.",
          items: {
            type: "object",
            properties: {
              uid: UID_PROP,
              selector: {
                type: "string",
                description: "CSS selector of the input element.",
              },
              value: { type: "string", description: "Text to enter." },
            },
            required: ["value"],
          },
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["fields"],
    },
  },
  {
    name: "scroll_page",
    tier: "write",
    description: "Scroll the page in a direction by a pixel amount.",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: {
          type: "number",
          description: "Pixels to scroll (default 600).",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["direction"],
    },
  },
  {
    name: "go_back",
    tier: "write",
    description: "Navigate back in the current page history.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "go_forward",
    tier: "write",
    description: "Navigate forward in the current page history.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "reload",
    tier: "write",
    description: "Reload the current page (waits for DOM content loaded).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "new_page",
    tier: "write",
    description:
      "Open a new page. Managed mode: new managed-browser tab. Builtin mode (agentTabs on): creates a background agent tab without stealing the user-visible tab. Optional url: load after creation.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Optional absolute http(s) URL to load in the new tab.",
        },
      },
    },
  },
  {
    name: "close_page",
    tier: "write",
    description:
      "Close a page by pageId from list_pages. Managed mode: any page claimed by this session (the session's last page cannot be closed). Everyday mode: only tabs created by this session; user tabs are protected. Builtin mode: only agent tabs. CDP app-takeover sessions cannot close pages.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: {
          type: "string",
          description: "Stable opaque page id from list_pages.",
        },
      },
      required: ["pageId"],
    },
  },
  {
    name: "wait_for",
    tier: "read",
    description:
      "Wait until the given text or CSS selector is visible on the current page. Use after clicks/navigation instead of repeatedly taking snapshots. " +
      "Either text or selector is required. Timeout defaults to 10000ms.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Case-sensitive substring to wait for in the page text.",
        },
        selector: {
          type: "string",
          description: "CSS selector to wait for (visible state).",
        },
        timeoutMs: {
          type: "number",
          description: "Maximum wait in milliseconds (default 10000).",
        },
      },
    },
  },
  {
    name: "click_at",
    tier: "write",
    description:
      "Click at page coordinates (CSS pixels, the coordinate space of take_screenshot). " +
      "PREFER uid from snapshot when available; use this for visual grounding or canvas/custom-drawn UI.",
    inputSchema: {
      type: "object",
      properties: {
        x: {
          type: "number",
          description:
            "X coordinate. Default space: latest screenshot pixels (auto-scaled back to CSS viewport).",
        },
        y: {
          type: "number",
          description:
            "Y coordinate. Default space: latest screenshot pixels (auto-scaled back to CSS viewport).",
        },
        space: {
          type: "string",
          enum: ["shot", "css"],
          description:
            "Coordinate space: 'shot' = latest screenshot pixels (default, auto-scaled); 'css' = page CSS/viewport pixels.",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["x", "y"],
    },
  },
  {
    name: "hover",
    tier: "read",
    description:
      "Hover the mouse over an element (uid/selector) or page coordinates without clicking. " +
      "Use to reveal menus/tooltips before snapshot or click.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: {
          type: "string",
          description: "CSS selector of the element to hover.",
        },
        x: {
          type: "number",
          description: "X coordinate (same shot/css space rules as click_at).",
        },
        y: {
          type: "number",
          description: "Y coordinate (same shot/css space rules as click_at).",
        },
        space: {
          type: "string",
          enum: ["shot", "css"],
          description:
            "Coordinate space: 'shot' = latest screenshot pixels (default, auto-scaled); 'css' = page CSS/viewport pixels.",
        },
      },
    },
  },
  {
    name: "upload_file",
    tier: "write",
    description:
      "Upload a local file into a file input located by CSS selector. " +
      "Only regular files (no directories, no symbolic links) inside the session workspace " +
      "or the app downloads directory are accepted; any other path is rejected.",
    inputSchema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description: "CSS selector of the file input.",
        },
        path: {
          type: "string",
          description:
            "Absolute local path of the file to upload (must resolve inside the session workspace or the app downloads directory; regular files only).",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["selector", "path"],
    },
  },
  {
    name: "press_key",
    tier: "write",
    description:
      "Press a key or key combination (e.g. Enter, Tab, Control+A, F5, ArrowDown).",
    inputSchema: {
      type: "object",
      properties: {
        keys: { type: "string", description: "Key or combination to press." },
      },
      required: ["keys"],
    },
  },
  {
    name: "scroll_to_text",
    tier: "write",
    description:
      "Scroll the first element containing the given text into view.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to scroll to." },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["text"],
    },
  },
  {
    name: "take_screenshot",
    tier: "read",
    description:
      "Capture a compressed JPEG screenshot of the current page (viewport-sized).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "evaluate_script",
    tier: "write",
    description:
      "Evaluate a JavaScript expression in the page and return its (truncated) result.",
    inputSchema: {
      type: "object",
      properties: {
        script: {
          type: "string",
          description: "JavaScript expression to evaluate.",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["script"],
    },
  },
  {
    name: "get_console_errors",
    tier: "read",
    description:
      "Read recent console error entries from the builtin browser tab. URLs are stripped of query/hash and stack text is truncated. " +
      "Safe summary export; does not require approval.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_network_errors",
    tier: "read",
    description:
      "Read recent network error entries (4xx/5xx/connection failures) from the builtin browser tab. URLs are stripped of query/hash. " +
      "Safe summary export; does not require approval.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_console",
    tier: "inspect",
    description:
      "Read the builtin browser tab console ring buffer (up to 300 entries). Inspect-tier: default asks approval; auto/yolo approve. " +
      "Sensitive URL query params and auth headers are masked before returning. " +
      "Oversized results are written to a local file and returned as a head excerpt plus the file path.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum entries to return (default 100, max 300).",
        },
      },
    },
  },
  {
    name: "get_network",
    tier: "inspect",
    description:
      "Read the builtin browser tab network ring buffer (up to 100 entries). Inspect-tier: default asks approval; auto/yolo approve. " +
      "Set includeBody=true to fetch response bodies still available in the buffer via CDP Network.getResponseBody. " +
      "Sites in the user's devtools whitelist (settings) skip approval, including includeBody. " +
      "Sensitive URL query params and Authorization/Cookie/Set-Cookie headers are masked. " +
      "Oversized results are written to a local file and returned as a head excerpt plus the file path.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum entries to return (default 100, max 100).",
        },
        includeBody: {
          type: "boolean",
          description:
            "Fetch response bodies for buffered requests (default false).",
        },
      },
    },
  },
  {
    name: "get_storage",
    tier: "inspect",
    description:
      "Read localStorage data of the current builtin browser tab via CDP DOMStorage. " +
      "Default returns key names and sizes only. Pass keys[] to select explicit keys. " +
      "values=true requires non-empty keys[] and is ALWAYS approved per call unless the site is in the user's devtools whitelist (settings). " +
      "Whitelisted-site approved key values are returned unmasked.",
    inputSchema: {
      type: "object",
      properties: {
        keys: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional explicit localStorage key names to read. Required when values=true.",
        },
        values: {
          type: "boolean",
          description:
            "Also return values (default false). values=true requires keys[]; per-call approval in every permission mode unless the site is in the user's devtools whitelist.",
        },
      },
    },
  },
  {
    name: "list_pages",
    tier: "read",
    description:
      'List pages of this session by pageId (url, title, active, owned, origin, owner): managed browser tabs (origin="browser", owner="self"|"unclaimed"), ' +
      'CDP-attached desktop app windows (origin="app", with app label), or builtin tabs (origin="builtin", with tabId/ready). No global index.',
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "select_page",
    tier: "read",
    description:
      "Select a page by pageId from list_pages as the target of subsequent tools. " +
      "Managed/everyday: adopts the page (adopted pages are never closed on session release; pages created by this session are). " +
      "Builtin: switches the CDP action target only, never the user-visible tab.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: {
          type: "string",
          description: "Stable opaque page id from list_pages.",
        },
      },
      required: ["pageId"],
    },
  },
  {
    name: "mock_route",
    tier: "write",
    description:
      "Intercept matching HTTP requests and return static, sequenced, binary, or real-response-patched data. " +
      "Matches URL/path/wildcard plus optional method, request headers/body and resource type. " +
      "Returns a ruleId for list_mocks, set_mock_enabled and clear_mocks; rules survive in-page navigation and are removed on active-tab change, page close, or session release. " +
      "Static responses apply without approval in auto/yolo; rules using fetchReal (credential-bearing replay) or a Set-Cookie response header always require per-call approval. " +
      "While any rule exists the page is routed through one interceptor handler: non-matching requests pass through, HTTP cache for the page is disabled, and each request costs about 1-2ms extra.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.ruleIdMaxChars,
          description: "Optional stable rule id (letters, digits, '_' and '-'). Reusing it replaces that rule.",
        },
        urlPattern: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.urlPatternMaxChars,
          description:
            "Absolute http(s) URL, path starting with /, or wildcard pattern starting with *. " +
            "'*' matches any characters including '/'; consecutive '*s' are equivalent to one. " +
            "A path containing '?' also matches the query string. Regex (/.../) is no longer supported. " +
            "Patterns that are neither absolute URLs, nor /paths, nor *-wildcards are rejected.",
        },
        method: {
          type: "string",
          enum: [...MOCK_METHODS],
          description: "Optional HTTP method filter.",
        },
        requestHeaders: {
          type: "object",
          additionalProperties: { type: "string" },
          maxProperties: MOCK_ROUTE_LIMITS.headerMaxCount,
          description: "Optional exact request-header filters (names are case-insensitive).",
        },
        requestBody: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars,
          description: "Optional exact request-body filter.",
        },
        requestBodyContains: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars,
          description: "Optional request-body substring, e.g. a GraphQL operationName.",
        },
        resourceType: {
          type: "string",
          maxLength: 32,
          description: "Optional Playwright resource type such as document, xhr, fetch, image.",
        },
        ...MOCK_RESPONSE_STEP_PROPERTIES,
        fetchReal: {
          type: "boolean",
          description:
            "Fetch the real response and patch only supplied status/header/body fields. " +
            "The real request is re-sent once per matched request (any method). " +
            "Responses above 8MB with a content-length header, and event-stream responses, are rejected.",
        },
        times: {
          type: "integer",
          minimum: 1,
          maximum: MOCK_ROUTE_LIMITS.timesMax,
          description: "Disable automatically after this many matched requests.",
        },
        sequence: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.sequenceMaxLength,
          description: "Ordered responses; the last step repeats when exhausted. Cannot be combined with single-step response fields.",
          items: { type: "object", additionalProperties: false, properties: MOCK_RESPONSE_STEP_PROPERTIES },
        },
      },
      required: ["urlPattern"],
    },
  },
  {
    name: "list_mocks",
    tier: "read",
    description:
      "List this session's live mock rules with match/response configuration, enabled state, sequence progress and hit counts. Does not read page data.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "set_mock_enabled",
    tier: "write",
    description: "Pause or resume one mock rule by ruleId without deleting its configuration or hit history.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", description: "Rule id returned by mock_route/list_mocks." },
        enabled: { type: "boolean", description: "true to resume, false to pause and pass requests through." },
      },
      required: ["ruleId", "enabled"],
    },
  },
  {
    name: "clear_mocks",
    tier: "write",
    description:
      "Remove all mock routes registered by this session, or only the rule identified by ruleId. Uses the original page and handler and reports failures.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", description: "Optional rule id to remove; omit to clear all session rules." },
      },
    },
  },
];

export function toolDef(name: string): BrowserToolDef | undefined {
  return BROWSER_TOOLS.find((t) => t.name === name);
}

// ---------------------------------------------------------- 参数预校验

/**
 * 工具参数预校验（在 Chrome 启动前调用）：参数非法直接返回错误消息，
 * undefined 表示通过。集中所有"参数缺失/非法应直接拒绝、不应触发 Chrome
 * 启动"的校验，避免 agent 探测性调用（如空 URL 的 navigate_page）拉起
 * 空白 Chrome 后无后续动作。
 *
 * 设计取舍：只校验"参数缺失/类型非法"等硬错误；语义级校验（如 uid 是否
 * 有效、URL 是否在白名单）依赖页面状态或属审批分级，仍走 decideGate /
 * run() 内的运行时校验。run() 内的对应校验保留作防御性双保险。
 */
export function validateArgs(
  def: BrowserToolDef,
  args: Record<string, unknown>,
): string | undefined {
  switch (def.name) {
    case "navigate_page": {
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) return "navigate_page 需要 url 参数";
      if (!/^https?:\/\//i.test(url))
        return "仅允许 http(s) 导航（file:/javascript: 等被禁止）";
      return undefined;
    }
    case "find": {
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) return "find 需要 query 参数";
      return undefined;
    }
    case "extract_content":
      return undefined;
    case "click": {
      const hasUid = typeof args.uid === "number";
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      if (!hasUid && !hasSelector) return "click 需要 uid 或 selector 参数";
      return undefined;
    }
    case "fill": {
      const hasUid = typeof args.uid === "number";
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      if (!hasUid && !hasSelector) return "fill 需要 uid 或 selector 参数";
      return undefined;
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      if (!fields.length) return "fill_form 需要非空 fields 数组";
      return undefined;
    }
    case "select_page":
    case "close_page": {
      const pageId = args.pageId;
      if (typeof pageId !== "string" || !pageId.trim()) {
        return (
          def.name +
          " 需要 pageId 参数（先 list_pages 获取；index 已移除）"
        );
      }
      return undefined;
    }
    case "new_page": {
      const url = typeof args.url === "string" ? args.url : "";
      if (url && !/^https?:\/\//i.test(url))
        return "new_page 的 url 仅允许 http(s)";
      return undefined;
    }
    case "wait_for": {
      const hasText = typeof args.text === "string" && args.text.length > 0;
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      if (!hasText && !hasSelector)
        return "wait_for 需要 text 或 selector 参数";
      return undefined;
    }
    case "click_at": {
      if (
        typeof args.x !== "number" ||
        !Number.isFinite(args.x) ||
        typeof args.y !== "number" ||
        !Number.isFinite(args.y)
      ) {
        return "click_at 需要有效的 x/y 坐标";
      }
      return undefined;
    }
    case "hover": {
      const hasUid = typeof args.uid === "number";
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      const hasCoord = typeof args.x === "number" && typeof args.y === "number";
      if (!hasUid && !hasSelector && !hasCoord)
        return "hover 需要 uid、selector 或 x/y 之一";
      return undefined;
    }
    case "get_console":
    case "get_network": {
      if (
        args.limit !== undefined &&
        (typeof args.limit !== "number" ||
          !Number.isInteger(args.limit) ||
          args.limit < 1)
      ) {
        return def.name + " 的 limit 需要正整数";
      }
      if (
        def.name === "get_network" &&
        args.includeBody !== undefined &&
        typeof args.includeBody !== "boolean"
      ) {
        return "get_network 的 includeBody 需要布尔值";
      }
      return undefined;
    }
    case "mock_route":
      return validateMockRouteArgs(args);
    case "list_mocks":
      return validateMockListArgs(args);
    case "set_mock_enabled":
      return validateMockEnabledArgs(args);
    case "clear_mocks":
      return validateMockClearArgs(args);
    case "get_storage": {
      if (args.values !== undefined && typeof args.values !== "boolean")
        return "get_storage 的 values 需要布尔值";
      if (args.keys !== undefined) {
        if (
          !Array.isArray(args.keys) ||
          args.keys.length === 0 ||
          args.keys.some((k) => typeof k !== "string" || !k.trim())
        ) {
          return "get_storage 的 keys 需要非空字符串数组";
        }
      }
      if (
        args.values === true &&
        !(Array.isArray(args.keys) && args.keys.length > 0)
      ) {
        return "get_storage values=true 必须显式提供非空 keys（禁止无 keys 的全量 values 读取）";
      }
      return undefined;
    }
    case "press_key":
    case "scroll_to_text":
    case "upload_file": {
      if (def.name === "upload_file") {
        if (typeof args.selector !== "string" || !args.selector)
          return "upload_file 需要 selector 参数";
        if (typeof args.path !== "string" || !args.path)
          return "upload_file 需要 path 参数";
        return undefined;
      }
      const key = def.name === "press_key" ? "keys" : "text";
      if (typeof args[key] !== "string" || !String(args[key]).length)
        return def.name + " 需要 " + key + " 参数";
      return undefined;
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------- 域名白名单

/** navigate 白名单匹配：条目为小写主机名；`*.example.com` 匹配 example.com
 *  本身及其任意子域。 */
export function hostMatchesWhitelist(
  host: string,
  whitelist: string[],
): boolean {
  const h = host.toLowerCase();
  for (const entry of whitelist) {
    const e = entry.toLowerCase();
    if (e.startsWith("*.")) {
      const suffix = e.slice(2);
      if (h === suffix || h.endsWith(`.${suffix}`)) return true;
    } else if (h === e) {
      return true;
    }
  }
  return false;
}

/** 数据采集白名单命中判定：仅 get_network / get_storage 参与（get_console
 *  不参与——console 面板可能含任意站点的用户操作回显，不按域预授权）。 */
export function isDevtoolsWhitelisted(
  def: BrowserToolDef,
  host: string,
  whitelist: string[],
): boolean {
  if (def.tier !== "inspect") return false;
  if (def.name !== "get_network" && def.name !== "get_storage") return false;
  return !!host && hostMatchesWhitelist(host, whitelist);
}

// ---------------------------------------------------------- 审批分级

export type GateDecision =
  { decision: "allow" } | { decision: "approve"; reason: string };

/**
 * 「恒逐次审批、不吃会话记忆」的工具判定（调用方可省略 mode = 按默认档口径）。
 *
 * - `get_storage(values=true)`：读取用户真实登录态的 localStorage 值，属**读出**
 *   方向的数据外带，与信任档无关 —— 任何档位（含 yolo）都逐次确认。
 * - `mock_route`：**默认档**逐次审批且不提供记忆；**免审批档（auto/yolo）只放行
 *   静态改写**。带 `fetchReal` 或 `set-cookie` 的规则任何档位都逐次审批 ——
 *   前者由主进程携带浏览器 Cookie 重放真实请求、并被 Playwright 自动补
 *   `access-control-allow-origin`，后者可直接写 HttpOnly/兄弟域 Cookie，两者
 *   都超出 `evaluate_script` / `navigate_page` 的能力面（见
 *   `mockRouteSpec.mockRouteRequiresApprovalAnyTier`）。
 */
export function requiresPerCallApproval(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  mode?: PermissionMode,
  planMode?: boolean,
): boolean {
  if (def.name === "get_storage" && args.values === true) return true;
  if (def.name === "mock_route") {
    return !isAutoApproveMode(mode, planMode) || mockRouteRequiresApprovalAnyTier(args);
  }
  return false;
}

/** `mock_route` 审批理由：真实请求重放与 Set-Cookie 注入都必须让用户在审批面知情。 */
function mockGateReason(args: Record<string, unknown>): string {
  if (args.fetchReal === true) {
    const method = typeof args.method === "string" ? args.method.toUpperCase() : "(页面的任意方法)";
    const times = typeof args.times === "number" ? `${args.times} 次` : "不限次数";
    return `拦截并改写网络响应必须经用户逐次审批；fetchReal 将携带浏览器 Cookie 向真实服务器重发 ${method} 请求（${times}）并回传真实正文`;
  }
  if (mockRouteSetsCookieHeader(args)) {
    return "拦截并改写网络响应必须经用户逐次审批；响应头会写入 Set-Cookie（可覆盖真实站点的 Cookie，含 HttpOnly）";
  }
  return "拦截并改写网络响应必须经用户逐次审批";
}

/**
 * 动作出口闸口（纯判定，执行在 BrowserService）：
 * - read → 放行（只读动作在各 PermissionMode 下均无副作用）；
 * - navigate → 目标主机在白名单内放行，否则强制审批（导航改变页面状态
 *   且有钓鱼风险，不算只读）；
 * - write → 必须审批；`mock_route` 的**静态改写**在免审批档（auto/yolo）随档直通，
 *   其余档位恒逐次审批；带 `fetchReal` / `set-cookie` 的规则任何档位都逐次审批
 *   （见 `requiresPerCallApproval`）。
 *
 * 不变量：任何「与档位无关」的硬闸都必须写进 `requiresPerCallApproval` 而不是只
 * 写在这个函数里 —— 执行段（BrowserService）会用同一个谓词重算 `forcedApproval`
 * 决定是否吃免审批档，两处不同源会出现「gate 说必须审批、执行段却直通」的静默旁路。
 */
export function decideGate(
  def: BrowserToolDef,
  args: Record<string, unknown>,
  navWhitelist: string[],
  mode?: PermissionMode,
  planMode?: boolean,
): GateDecision {
  if (def.tier === "read") return { decision: "allow" };
  const autoMode = isAutoApproveMode(mode, planMode);

  if (def.tier === "inspect") {
    // localStorage values 逐次审批；network includeBody 恒审批不吃直通档，
    // 但可经「本会话允许」记忆放行（用户主动授权的会话级许可）。
    if (
      requiresPerCallApproval(def, args) ||
      (def.name === "get_network" && args.includeBody === true)
    ) {
      return {
        decision: "approve",
        reason:
          def.name === "get_storage"
            ? "localStorage 值读取必须经用户逐次审批"
            : "network 响应正文读取必须经用户逐次审批",
      };
    }
    if (autoMode) return { decision: "allow" };
    return {
      decision: "approve",
      reason:
        "数据读取（console/network 摘要或 localStorage 键清单）需要用户审批",
    };
  }

  if (def.tier === "navigate") {
    const url = typeof args.url === "string" ? args.url : "";
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      /* 非法 URL 按白名单外处理 → 审批 */
    }
    if (host && hostMatchesWhitelist(host, navWhitelist))
      return { decision: "allow" };
    // yolo 全放行；auto 白名单外放行（与 write 同口径）；plan 期间不直通。
    if (autoMode) return { decision: "allow" };
    return {
      decision: "approve",
      reason: host
        ? `导航目标 ${host} 不在域名白名单内`
        : `导航地址非法：${url}`,
    };
  }

  if (requiresPerCallApproval(def, args, mode, planMode)) {
    return {
      decision: "approve",
      // 理由按工具取：今后若有别的写工具进入该谓词，不得复用 Mock 的措辞。
      reason: def.name === "mock_route" ? mockGateReason(args) : "写动作必须经用户审批",
    };
  }
  if (autoMode) return { decision: "allow" };
  return { decision: "approve", reason: "写动作必须经用户审批" };
}

/**
 * 「本会话允许」授权记忆键（粒度决定放行范围）：
 * - write 工具：`${sessionId}|tool:${def.name}`（按工具粒度 —— 允许 click ≠
 *   允许 evaluate_script）；`mock_route` 默认档逐次审批、不提供记忆（免审批档
 *   本就不弹卡，故也无键可言）；
 * - navigate 白名单外：`${sessionId}|nav:${host}`（URL 取小写主机名；非法 URL
 *   不可归键，永远逐次审批）；
 * - inspect：`${sessionId}|inspect:${tool}:${host}`（同域单工具粒度）；
 *   get_network(includeBody) 单独归 `inspect:get_network_body:${host}`——
 *   允许正文 ≠ 允许其他数据类别，两键互不连带；
 * - read → undefined（本就不审批，无需记忆）。
 */
export function grantKey(
  sessionId: string,
  def: BrowserToolDef,
  args: Record<string, unknown>,
  contextHost?: string,
): string | undefined {
  if (def.name === "mock_route") return undefined;
  if (def.tier === "write") return `${sessionId}|tool:${def.name}`;
  if (def.tier === "navigate") {
    const url = typeof args.url === "string" ? args.url : "";
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host ? `${sessionId}|nav:${host}` : undefined;
    } catch {
      return undefined;
    }
  }
  if (def.tier === "inspect") {
    // localStorage values 恒审批，不提供会话记忆；get_network(includeBody)
    // 同 host 单独归键 —— 「本会话允许响应正文」只放行同域 network 正文读取，
    // 不连带摘要档与其他数据类别。
    if (def.name === "get_storage" && args.values === true) {
      return undefined;
    }
    if (def.name === "get_network" && args.includeBody === true) {
      const host = (contextHost ?? "").trim().toLowerCase();
      return host ? `${sessionId}|inspect:get_network_body:${host}` : undefined;
    }
    const host = (contextHost ?? "").trim().toLowerCase();
    return host ? `${sessionId}|inspect:${def.name}:${host}` : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------- 敏感字段

const SENSITIVE_RE =
  /pass(word)?|pwd|cvv|cvc|cc[-_]|credit|card|pay(ment)?|alipay|wechat|银行|支付|密码/i;

/** type 目标是否 password/支付类字段（审批卡片高亮警示用）。
 *  输入为目标元素的属性快照（type/name/id/autocomplete/aria-label/placeholder）。 */
export function isSensitiveTarget(
  attrs: Record<string, string | null | undefined>,
): boolean {
  if ((attrs.type ?? "").toLowerCase() === "password") return true;
  return ["name", "id", "autocomplete", "aria-label", "placeholder"].some((k) =>
    SENSITIVE_RE.test(attrs[k] ?? ""),
  );
}

// ---------------------------------------------------------- 数据出口脱敏（先于授权的硬约束）

/** localStorage 敏感键名（扩展版）：命中即自动掩码，作为 key-first 梯度的二级兜底。 */
const SENSITIVE_KEY_RE =
  /token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token|card|cc[-_]|cvv|cvc|iban|account|pay(ment)?/i;

export function isSensitiveStorageKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/** 敏感头名的**段**判据（按 `-` / `_` 切段后任一段命中）：
 *  `Authorization` / `Cookie` / `Set-Cookie` / `X-Api-Key` / `Proxy-Authorization` /
 *  `X-Auth-Token` / `X-CSRF-Token` / `X-Amz-Security-Token` / `X-Goog-Api-Key` …
 *
 *  ⚠ 只收「整段」形态：`Accept` / `Content-Type` / `Referer` / `X-Request-Id` 这些
 *  普通头里没有任何一段命中，因此不会被误伤。 */
const SENSITIVE_HEADER_SEGMENTS = new Set([
  "authorization",
  "auth",
  "cookie",
  "cookies",
  "token",
  "secret",
  "session",
  "key",
  "apikey",
  "password",
  "passwd",
  "pwd",
  "credential",
  "jwt",
  "csrf",
  "xsrf",
  "signature",
]);

/** 粘连形态兜底（`SetCookie` / `XApiKey` / `AuthToken` 这类没有分隔符的头名）。 */
const SENSITIVE_HEADER_SUBSTR_RE =
  /authorization|cookie|token|secret|credential|password|passwd|api[-_]?key|apikey|session[-_]?id|csrf|xsrf|jwt/i;

/** 名字里带敏感词但**不是凭据**的标准头：CORS 的 allow-credentials 只是布尔开关，
 *  整值打码会把普通响应头误伤成 `***`（信噪比下降且与真实脱敏混淆）。 */
const NON_SECRET_HEADER_NAMES = new Set(["access-control-allow-credentials"]);

/** 头名是否属于「值恒为凭据」的敏感头（get_network 出口打码判据）。 */
export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (NON_SECRET_HEADER_NAMES.has(lower)) return false;
  const segments = lower.split(/[^a-z0-9]+/).filter(Boolean);
  if (segments.some((s) => SENSITIVE_HEADER_SEGMENTS.has(s))) return true;
  return SENSITIVE_HEADER_SUBSTR_RE.test(lower);
}

/** 请求/响应头脱敏（get_network 出口的单一真源）：
 *  - 敏感头名**整值**打码（Authorization / Cookie / Set-Cookie / X-Api-Key /
 *    Proxy-Authorization / X-Auth-Token / X-CSRF-Token …）；
 *  - 其余头的值仍过一遍行内密钥掩码 + URL 敏感 query 脱敏 —— 凭据经常藏在
 *    自定义头（`X-Note: Authorization: Bearer …`）或 Referer 的 query 里，
 *    只按头名白名单会整条漏出；
 *  - 普通值（`application/json`、通配 `Accept`、`req-1`）原样保留，不误伤。 */
export function redactHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k] = isSensitiveHeaderName(k)
      ? "***"
      : typeof v === "string"
        ? redactTextUrls(maskSensitiveInlineText(v), "full")
        : "***";
  }
  return out;
}

/** 错误摘要出口：先做行内敏感掩码，再剥 URL query/hash，最后堆栈截断。 */
export function redactErrorEntry(
  text: string,
  max = BUDGET.errorEntryMaxChars,
): string {
  return truncate(redactTextUrls(maskSensitiveInlineText(text), "error"), max);
}

/** localStorage value 自动掩码：保留长度 + 首四位（key-first 梯度的二级兜底）。 */
export function maskSensitiveStorageValue(key: string, value: string): string {
  if (!isSensitiveStorageKey(key)) return value;
  if (!value) return value;
  const prefix = value.slice(0, 4);
  return `${prefix}${"*".repeat(Math.max(0, value.length - prefix.length))}`;
}

/** urlencoded/JSON 常见敏感键值打码 + 行内凭据兜底（get_network postData 的脱敏）。
 *
 *  两段式：
 *  1. 结构化分支（JSON / urlencoded）按键名打码 —— 能保住载荷结构，便于 agent 读懂；
 *  2. 之后**一律**再走 `maskSensitiveInlineText` + `redactTextUrls` 兜底 ——
 *     裸 `Bearer …` / `sk-…` / `ghp_…` / `Authorization: …`、GraphQL 变量、上游回显
 *     这类「没有可识别键名」的凭据，以及正文里 URL 的敏感 query 都在这里收口。
 *     任何形态（结构化 / 纯文本 / multipart 片段）都不漏。
 *
 *  兜底不会破坏 JSON：结构化分支已把敏感键的值换成 `***`，行内规则对 `***`
 *  是幂等的（长度 ≤8 全遮仍是 `***`），数字值也不被 JSON 形态规则命中。 */
export function redactPostDataLike(
  text: string | undefined,
): string | undefined {
  if (typeof text !== "string" || !text) return text;
  return redactTextUrls(
    maskSensitiveInlineText(redactStructuredPostData(text) ?? text),
    "full",
  );
}

/** postData 结构化分支：按键名打码（识别不出结构返回 undefined，交给行内兜底）。 */
function redactStructuredPostData(text: string): string | undefined {
  const mask = (key: string, value: unknown): string =>
    isSensitiveStorageKey(key) ? "***" : String(value);
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") {
      const walk = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === "object") {
          const out: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            out[k] =
              (typeof val === "string" ||
                typeof val === "number" ||
                typeof val === "boolean") &&
              isSensitiveStorageKey(k)
                ? mask(k, val)
                : walk(val);
          }
          return out;
        }
        return v;
      };
      return JSON.stringify(walk(parsed));
    }
  } catch {
    /* 非 JSON 走 urlencoded */
  }
  // urlencoded 体里不可能出现**裸空白**（空格会被编码成 `+` / `%20`）：带空白的自由文本
  // 若也丢进 URLSearchParams，会把 `Bearer abc` 这类行内凭据编码成 `Bearer+abc`
  // （后续行内掩码的 `\s+` 规则再也匹配不到），属于「脱敏把凭据弄成难辨但可还原」的坑。
  if (/\s/.test(text)) return undefined;
  try {
    const params = new URLSearchParams(text);
    let changed = false;
    for (const key of [...params.keys()]) {
      const v = params.get(key) ?? "";
      if (isSensitiveStorageKey(key)) {
        params.set(key, mask(key, v));
        changed = true;
      }
    }
    if (changed) return params.toString();
  } catch {
    /* 原样返回 */
  }
  return undefined;
}

// ---------------------------------------------------------- 摘要（审计面 / 审批面）

/** 动作的人类可读摘要（**审计面**：日志/面板/动作历史）—— 输入文本只给长度，
 *  绝不携带内容，天然满足「正文不落盘」；upload 的路径同样只给字符数。
 *  审批面用 `approvalSummary`（唯一差异：upload 多一个 basename）。 */
export function summarizeArgs(
  tool: string,
  args: Record<string, unknown>,
): string {
  const target = formatTarget(args);
  switch (tool) {
    case "navigate_page":
      return `导航 → ${typeof args.url === "string" ? args.url : "(无效 URL)"}`;
    case "snapshot": {
      const bits: string[] = [];
      if (typeof args.depth === "number") bits.push(`depth=${args.depth}`);
      if (typeof args.target === "number")
        bits.push(`target=uid${args.target}`);
      if (args.interestingOnly === false) bits.push("全量");
      return `快照${bits.length ? `（${bits.join(" ")}）` : ""}`;
    }
    case "find": {
      const len = typeof args.query === "string" ? args.query.length : 0;
      return `查找${args.regex === true ? "正则" : "文本"}（${len} 字符）`;
    }
    case "extract_content":
      return typeof args.selector === "string" && args.selector
        ? `抽取正文（selector ${truncate(args.selector, 120)}）`
        : "抽取页面正文";
    case "click":
      return `点击 ${target}`;
    case "fill": {
      const len = typeof args.value === "string" ? args.value.length : 0;
      return `输入 ${target}（${len} 字符）`;
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const targets = fields
        .slice(0, 3)
        .map((f) => formatTarget((f ?? {}) as Record<string, unknown>))
        .join(", ");
      const more = fields.length > 3 ? ` 等` : "";
      return `批量填写 ${fields.length} 个字段（${targets}${more}）`;
    }
    case "scroll_page":
      return `滚动 ${String(args.direction ?? "down")} ${typeof args.amount === "number" ? args.amount : 600}px`;
    case "go_back":
      return "后退";
    case "go_forward":
      return "前进";
    case "reload":
      return "刷新页面";
    case "new_page":
      return typeof args.url === "string" && args.url
        ? `新建标签页并导航 ${args.url}`
        : "新建标签页";
    case "close_page":
      return `关闭标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    case "wait_for": {
      const target =
        typeof args.selector === "string" && args.selector
          ? args.selector
          : typeof args.text === "string"
            ? `文本（${args.text.length} 字符）`
            : "(无目标)";
      return `等待 ${target} 可见`;
    }
    case "click_at":
      return `坐标点击 (${typeof args.x === "number" ? args.x : "?"},${typeof args.y === "number" ? args.y : "?"})`;
    case "hover":
      return `悬停 ${target}`;
    case "press_key":
      return `按键 ${typeof args.keys === "string" ? args.keys : "(无按键)"}`;
    case "upload_file": {
      // 审计面：只给路径字符数，完整路径不进日志/面板/回执（spec §5.8）。
      const len = typeof args.path === "string" ? args.path.length : 0;
      return `上传文件（${len} 字符路径）→ ${formatTarget(args)}`;
    }
    case "scroll_to_text": {
      const len = typeof args.text === "string" ? args.text.length : 0;
      return `滚动到文本（${len} 字符）`;
    }
    case "take_screenshot":
      return "截图（jpeg 压缩）";
    case "evaluate_script": {
      const len = typeof args.script === "string" ? args.script.length : 0;
      return `执行脚本（${len} 字符）`;
    }
    case "get_console_errors":
      return "读取 console 错误摘要";
    case "get_network_errors":
      return "读取网络错误摘要";
    case "get_console": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      return `读取 console 缓冲（最近 ${limit} 条）`;
    }
    case "get_network": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      return `读取 network 缓冲（最近 ${limit} 条${args.includeBody === true ? "，含 body" : ""}）`;
    }
    case "get_storage": {
      const n = Array.isArray(args.keys) ? args.keys.length : 0;
      return args.values === true
        ? `读取 localStorage 指定 ${n} 个键值`
        : "读取 localStorage 键清单";
    }
    case "mock_route": {
      const raw = typeof args.urlPattern === "string" ? args.urlPattern : "(无效规则)";
      const pattern = formatMockPattern(raw);
      const method = typeof args.method === "string" ? `${args.method.toUpperCase()} ` : "";
      const real = args.fetchReal === true ? "，真实响应改写（每次命中重发一次真实请求）" : "";
      if (Array.isArray(args.sequence)) {
        const fails = args.sequence.filter(
          (step) => !!step && typeof step === "object" && "fail" in step,
        ).length;
        const failText = fails > 0 ? `，其中 ${fails} 步为失败` : "";
        return `拦截 ${method}${pattern} → ${args.sequence.length} 步响应${failText}${real}`;
      }
      if (typeof args.fail === "string") return `拦截 ${method}${pattern} → 失败 ${args.fail}`;
      const headerEntries = args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
        ? Object.entries(args.headers as Record<string, unknown>)
        : [];
      const rawType = headerEntries.find(([key]) => key.toLowerCase() === "content-type")?.[1];
      const contentType = typeof rawType === "string" ? rawType.toLowerCase() : "";
      // fetchReal 未指定状态码时真实状态在审批时尚未知，不能假装是 200。
      const status = typeof args.statusCode === "number"
        ? String(args.statusCode)
        : args.fetchReal === true
          ? "真实状态"
          : "200";
      const bodyChars = typeof args.body === "string"
        ? `${args.body.length} 字符`
        : typeof args.bodyBase64 === "string"
          ? `base64 ${args.bodyBase64.length} 字符`
          : args.fetchReal === true
            ? "真实正文"
            : "0 字符";
      const scriptable = /html|javascript|ecmascript/.test(contentType) ? "，正文可被页面当脚本执行" : "";
      const headerNames = headerEntries.map(([key]) => key);
      const headers = headerNames.length > 0
        ? `，headers: ${headerNames.slice(0, 5).join(",")}${headerNames.length > 5 ? "…" : ""}`
        : "";
      const delay = typeof args.delayMs === "number" && args.delayMs > 0 ? `，延迟 ${args.delayMs}ms` : "";
      return `拦截 ${method}${pattern} → ${status}（body ${bodyChars}${scriptable}${headers}${delay}${real}）`;
    }
    case "list_mocks":
      return "列出 Mock 路由";
    case "set_mock_enabled":
      return `${args.enabled === true ? "启用" : "暂停"} Mock 规则 ${String(args.ruleId ?? "(无效)")}`;
    case "clear_mocks":
      return args.ruleId ? `删除 Mock 规则 ${String(args.ruleId)}` : "清除全部 Mock 路由";
    case "list_pages":
      return "列出标签页";
    case "select_page":
      return `切换标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    default:
      return tool;
  }
}

/**
 * 审批面摘要（spec §5.8）：与 `summarizeArgs`（审计面）同源，唯一差异是
 * `upload_file` 多给一个 basename —— 审批卡需要「传的是哪个文件」的知情同意，
 * 但完整路径仍不出主进程（手机端 `browserAction.summary` 是第二条外发通道，
 * 因此这里与 title 用同一个值）。其余工具两个面完全相同。
 *
 * basename 走 `pathBaseName`（契约 185）而不是 `path.basename`：审批面不依赖
 * 宿主平台分隔符（`C:\a\b.pdf` 在 POSIX 侧也要只露 `b.pdf`），且盘根/尾分隔符
 * 不会退化成空串。
 */
export function approvalSummary(
  tool: string,
  args: Record<string, unknown>,
): string {
  if (tool !== "upload_file") return summarizeArgs(tool, args);
  const rawPath = typeof args.path === "string" ? args.path : "";
  const name = rawPath ? pathBaseName(rawPath) : "(无路径)";
  return `上传文件 ${name}（${rawPath.length} 字符路径）→ ${formatTarget(args)}`;
}

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === "number") return `uid=${args.uid}`;
  if (typeof args.selector === "string" && args.selector) return args.selector;
  return "(无目标)";
}
