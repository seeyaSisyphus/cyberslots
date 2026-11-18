/**
 * browser use 核心内置工具静态 Schema、参数校验与摘要（从 policy.ts 拆出的纯叶子，契约 448/452）。
 *
 * 保持零 Electron / Playwright 依赖，供 policy.ts 与 schemaProfiles.ts 共用。
 */

import type { BrowserToolTier } from "@shared/types";
import { truncate } from "@shared/text";

import { BUDGET } from "./budget";
import {
  MOCK_ABORT_REASONS,
  MOCK_METHODS,
  MOCK_ROUTE_LIMITS,
} from "./mockRouteSpec";
import { NAV_WAIT_UNTIL_PROP, STATIC_HTML_PROP } from "./navArgs";

export interface BrowserToolDef {
  /** MCP 工具名（chrome-devtools-mcp 风格）。 */
  name: string;
  /** 动作分级元数据 —— 审批分级的唯一依据。 */
  tier: BrowserToolTier;
  description: string;
  /** JSON Schema（MCP inputSchema 原样下发）。 */
  inputSchema: Record<string, unknown>;
}

/** includeSnapshot 可选参数（动作类工具共用：默认 false，true 追加全量快照，'diff' 追加增量头与变更摘要）。 */
export const INCLUDE_SNAPSHOT_PROP = {
  anyOf: [
    { type: "boolean" },
    { type: "string", enum: ["diff"] },
  ],
  description: "Snapshot: true | 'diff' | false (default).",
} as const;

export const INCLUDE_PREVIOUS_DOCUMENT_PROP = {
  type: "boolean",
  description: "Include prior-doc history (default false).",
} as const;

/** uid 可选参数（click/fill/fill_form 共用：snapshot 分配的元素编号，优先于 selector）。 */
export const UID_PROP = {
  type: "number",
  description: "Snapshot element uid (preferred).",
} as const;

const HEADER_MAP_SCHEMA = {
  oneOf: [{ type: "object", additionalProperties: { type: "string" } }],
} as const;

const MOCK_SEQUENCE_STEP_PROPERTIES = {
  statusCode: { type: "integer", minimum: 200, maximum: 599 },
  headers: HEADER_MAP_SCHEMA,
  body: { type: "string" },
  bodyBase64: { type: "string", maxLength: MOCK_ROUTE_LIMITS.bodyMaxBytes * 2 },
  bodyPath: { type: "string" },
  delayMs: { type: "integer", minimum: 0, maximum: MOCK_ROUTE_LIMITS.delayMaxMs },
  hold: { type: "boolean" },
  fail: { type: "string", enum: [...MOCK_ABORT_REASONS] },
} as const;

const MOCK_RESPONSE_STEP_PROPERTIES = {
  statusCode: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.statusCode,
    description: "Status (200).",
  },
  headers: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.headers,
    description: "Headers.",
  },
  body: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.body,
    description: "Text body.",
  },
  bodyBase64: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.bodyBase64,
    description: "Base64 body.",
  },
  bodyPath: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.bodyPath,
    description: "Fixture path (workspace/downloads/browser-payloads).",
  },
  delayMs: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.delayMs,
    description: "Delay ms.",
  },
  hold: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.hold,
    description: "Hold until releasePending.",
  },
  fail: {
    ...MOCK_SEQUENCE_STEP_PROPERTIES.fail,
    description: "Abort.",
  },
} as const;

export const DIALOG_ACTION_PROPS = {
  dialogAction: {
    type: "string",
    enum: ["accept", "dismiss"],
    description: "Inline JS dialog action.",
  },
  dialogPromptText: {
    type: "string",
    description: "Prompt text if dialogAction='accept'.",
  },
} as const;

export const CORE_INLINE_TOOL_DEFS: BrowserToolDef[] = [
  {
    name: "navigate_page",
    tier: "navigate",
    description: "Navigate tab to URL or inject static HTML harness via html.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s)/about:blank/data:text/html URL (optional if html set)." },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: { type: "boolean", description: "Bypass cache (default false)." },
        initScript: { type: "string", description: "JS injected before page scripts run." },
        ...DIALOG_ACTION_PROPS,
      },
      anyOf: [{ required: ["url"] }, { required: ["html"] }],
    },
  },
  {
    name: "snapshot",
    tier: "read",
    description:
      'Accessibility snapshot (`uid=N role "name"`), max 40000 chars. Use find/target(uid) on large pages; boxes adds layout rects.',
    inputSchema: {
      type: "object",
      properties: {
        depth: { type: "number" },
        target: { type: "number" },
        interestingOnly: { type: "boolean", description: "Omit empty containers (default true)." },
        boxes: { type: "boolean", description: "Per-uid CSS-px boxes [box=x,y,w,h] + [offscreen] (default false)." },
      },
    },
  },
  {
    name: "extract_content",
    tier: "read",
    description:
      "Extract visible plain text of page or selector (read-tier; >20000 chars saved to file with head excerpt).",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        maxChars: { type: "number" },
      },
    },
  },
  {
    name: "find",
    tier: "read",
    description:
      "Search latest snapshot by substring/regex with ±3 lines context and path breadcrumbs. Prefer over full snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        regex: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "click",
    tier: "write",
    description: "Click element by uid (preferred) or CSS selector.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: { type: "string" },
        dblClick: { type: "boolean" },
        force: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "fill",
    tier: "write",
    description: "Fill input/textarea by uid (preferred) or selector (replaces value).",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: { type: "string" },
        value: { type: "string" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["value"],
    },
  },
  {
    name: "fill_form",
    tier: "write",
    description: "Fill multiple form fields in one call (prefer over repeated fill calls).",
    inputSchema: {
      type: "object",
      properties: {
        fields: {
          type: "array",
          description: "Ordered fields.",
          items: {
            type: "object",
            properties: {
              uid: UID_PROP,
              selector: { type: "string" },
              value: { type: "string" },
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
    description: "Scroll document or auto-detected SPA container; returns offsets and moved/atEdge.",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "number" },
        selector: { type: "string" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["direction"],
    },
  },
  {
    name: "go_back",
    tier: "write",
    description: "Navigate back in page history.",
    inputSchema: { type: "object", properties: { ...DIALOG_ACTION_PROPS } },
  },
  {
    name: "go_forward",
    tier: "write",
    description: "Navigate forward in page history.",
    inputSchema: { type: "object", properties: { ...DIALOG_ACTION_PROPS } },
  },
  {
    name: "reload",
    tier: "write",
    description: "Reload current page (default waitUntil='domcontentloaded').",
    inputSchema: {
      type: "object",
      properties: {
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: { type: "boolean", description: "Bypass cache (default false)." },
        ...DIALOG_ACTION_PROPS,
      },
    },
  },
  {
    name: "new_page",
    tier: "write",
    description:
      "Open new tab (builtin creates background agent tab unless foreground=true). Supports url, static html, waitUntil, viewport, and isolatedContext.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "http(s)/about:blank/data:text/html URL." },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        foreground: { type: "boolean" },
        isolatedContext: {
          oneOf: [{ type: "boolean" }, { type: "string" }],
          description: "Isolated context (true = anonymous, string = named).",
        },
        width: { type: "integer", minimum: 1, maximum: 4096 },
        height: { type: "integer", minimum: 1, maximum: 4096 },
        deviceScaleFactor: { type: "number", minimum: 0.25, maximum: 4 },
        mobile: { type: "boolean" },
      },
    },
  },
  {
    name: "show_page",
    tier: "read",
    description: "Bring page by pageId to foreground.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "pageId from list_pages." },
      },
      required: ["pageId"],
    },
  },
  {
    name: "set_viewport",
    tier: "read",
    description: "Set layout viewport (width, height, deviceScaleFactor, mobile), including 0x0 background builtin tabs.",
    inputSchema: {
      type: "object",
      properties: {
        width: { type: "integer", minimum: 1, maximum: 4096, description: "CSS width." },
        height: { type: "integer", minimum: 1, maximum: 4096, description: "CSS height." },
        deviceScaleFactor: { type: "number", minimum: 0.25, maximum: 4 },
        mobile: { type: "boolean" },
      },
      required: ["width", "height"],
    },
  },
  {
    name: "close_page",
    tier: "write",
    description: "Close agent/owned page by pageId (user tabs in everyday/builtin and app-takeover windows are protected).",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "pageId from list_pages." },
        ...DIALOG_ACTION_PROPS,
      },
      required: ["pageId"],
    },
  },
  {
    name: "wait_for",
    tier: "read",
    description: "Wait for text or selector to reach state (default timeout 10000ms).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Case-sensitive substring." },
        selector: { type: "string", description: "CSS selector." },
        state: {
          type: "string",
          enum: ["attached", "visible", "hidden", "detached", "stable"],
          description: "Target state (default 'visible'; 'attached' for 0-viewport pages).",
        },
        timeoutMs: { type: "number", description: "Timeout ms (default 10000)." },
      },
    },
  },
  {
    name: "click_at",
    tier: "write",
    description: "Click at coordinates (x/y) or selector + offsetX/offsetY (prefer uid when available).",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "X coordinate." },
        y: { type: "number", description: "Y coordinate." },
        selector: { type: "string", description: "Optional anchor CSS selector." },
        offsetX: { type: "number", description: "X offset from selector top-left." },
        offsetY: { type: "number", description: "Y offset from selector top-left." },
        space: { type: "string", enum: ["shot", "css"], description: "'shot' (default) or 'css'." },
        dblClick: { type: "boolean" },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "hover",
    tier: "read",
    description: "Hover element (uid/selector) or coordinates without clicking.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: { type: "string" },
        offsetX: { type: "number", description: "X offset (with selector)." },
        offsetY: { type: "number", description: "Y offset (with selector)." },
        x: { type: "number", description: "X coordinate." },
        y: { type: "number", description: "Y coordinate." },
        space: { type: "string", enum: ["shot", "css"], description: "'shot' (default) or 'css'." },
      },
    },
  },
  {
    name: "upload_file",
    tier: "write",
    description:
      "Upload local regular file (no symbolic links) inside session workspace or app downloads dir by uid or selector.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: { type: "string", description: "File input/button CSS selector." },
        path: { type: "string", description: "Absolute path inside session workspace or downloads." },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["path"],
    },
  },
  {
    name: "press_key",
    tier: "write",
    description: "Press key or combo (e.g. Enter, Control+A, F5).",
    inputSchema: {
      type: "object",
      properties: {
        keys: { type: "string", description: "Key or combo." },
      },
      required: ["keys"],
    },
  },
  {
    name: "scroll_to_text",
    tier: "write",
    description: "Scroll first element containing text into view.",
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
      "Capture target page/element/clip screenshot (returns surface=page/offscreen diagnostics; optionally save to authorized filePath).",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["png", "jpeg", "webp"], description: "Format (default jpeg)." },
        quality: { type: "number", description: "Quality 0-100 (jpeg/webp)." },
        fullPage: { type: "boolean", description: "Full scrollable page (default false)." },
        uid: UID_PROP,
        filePath: { type: "string", description: "Authorized path (workspace/downloads/browser-payloads)." },
        clip: {
          type: "object",
          description: "Clip rect (CSS px).",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            scale: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        captureBeyondViewport: { type: "boolean", description: "Capture beyond viewport via CDP." },
        fromSurface: { type: "boolean", description: "false = offscreen fallback." },
      },
    },
  },
  {
    name: "visual_compare",
    tier: "read",
    description:
      "Compare target page/element pixels with baseline (YIQ delta, optional AA filter, masks, Top-5 diff regions). Use take_screenshot(filePath) for baseline.",
    inputSchema: {
      type: "object",
      properties: {
        baselinePath: { type: "string", description: "Baseline image path (workspace/downloads/browser-payloads)." },
        filePath: { type: "string" },
        threshold: { type: "number", minimum: 0, maximum: 1, description: "YIQ tolerance 0..1 (default 0.1)." },
        maxDiffRatio: { type: "number", minimum: 0, maximum: 1, description: "Max diff ratio (default 0)." },
        uid: { type: "integer", minimum: 1 },
        selector: { type: "string" },
        ignoreAntialiasing: { type: "boolean" },
        mask: {
          type: "array",
          description: "Ignored regions (each: uid, selector, or clip).",
          items: {
            type: "object",
            properties: {
              uid: { type: "integer", minimum: 1 },
              selector: { type: "string" },
              clip: {
                type: "object",
                properties: {
                  x: { type: "number" },
                  y: { type: "number" },
                  width: { type: "number" },
                  height: { type: "number" },
                },
                required: ["x", "y", "width", "height"],
              },
            },
          },
        },
        stabilize: { type: "boolean" },
        fullPage: { type: "boolean", description: "Full page (default false)." },
        clip: {
          type: "object",
          description: "Clip rect matching baseline.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            scale: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        captureBeyondViewport: { type: "boolean" },
        fromSurface: { type: "boolean", description: "false = offscreen capture." },
      },
      required: ["baselinePath"],
    },
  },
  {
    name: "evaluate_script",
    tier: "write",
    description:
      "Evaluate JS, or mode:'dom-probe' for read-only DOM/layout JSON diagnostic. Results >4000 chars save to filePath.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["dom-probe"],
          description: "DOM/layout JSON diagnostic (mutually exclusive with script/args).",
        },
        selector: { type: "string", description: "dom-probe: CSS selector." },
        maxElements: { type: "integer", minimum: 1, maximum: 200, description: "dom-probe max elements (default 20)." },
        maxTextChars: { type: "integer", minimum: 40, maximum: 2000, description: "dom-probe max text/el (default 160)." },
        script: { type: "string" },
        allowNavigation: { type: "boolean", description: "Return {navigated:true,url,title} on nav (default false)." },
        args: {
          type: "array",
          description: "Function args; pass { uid } for snapshot DOM element.",
          items: {
            oneOf: [
              { type: "string" },
              { type: "number" },
              { type: "boolean" },
              { type: "null" },
              {
                type: "object",
                properties: { uid: { type: "number" } },
                required: ["uid"],
                additionalProperties: false,
              },
            ],
          },
        },
        ...DIALOG_ACTION_PROPS,
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      anyOf: [{ required: ["script"] }, { required: ["mode"] }],
    },
  },
  {
    name: "get_console_errors",
    tier: "read",
    description: "Read console error summary (strips query/hash; safe summary, no approval).",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "number", description: "Epoch ms filter." },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: { type: "boolean", description: "Clear buffer after reading (default false)." },
      },
    },
  },
  {
    name: "get_network_errors",
    tier: "read",
    description: "Read 4xx/5xx/network failure summary (strips query/hash; no approval).",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "number", description: "Epoch ms filter." },
        methodExclude: { type: "array", items: { type: "string" }, description: "Methods to exclude." },
        urlPattern: { type: "string", description: "URL substring/*-wildcard." },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: { type: "boolean", description: "Clear buffer after reading (default false)." },
      },
    },
  },
  {
    name: "clear_console",
    tier: "read",
    description: "Clear console/network capture buffers.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["console", "network", "all"], description: "Buffer to clear (default 'all')." },
      },
    },
  },
  {
    name: "get_console",
    tier: "inspect",
    description: "Read console logs (inspect-tier; masks secrets; oversized results save to file).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max entries (default 100, max 300)." },
        since: { type: "number", description: "Epoch ms filter." },
        level: { type: "string", enum: ["log", "info", "warn", "error", "debug"] },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: { type: "boolean", description: "Clear after reading (default false)." },
        resolveSourceMaps: { type: "boolean", description: "Resolve SourceMap v3 frames (default false)." },
      },
    },
  },
  {
    name: "get_network",
    tier: "inspect",
    description: "Read network log (default 100, max 1000).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max entries (default 100, max 1000)." },
        since: { type: "number", description: "Epoch ms filter." },
        method: { type: "string", description: "HTTP method filter." },
        urlPattern: { type: "string", description: "URL substring/*-wildcard." },
        resourceTypes: { type: "array", items: { type: "string" }, description: "Resource types (xhr, fetch, ...)." },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        includeBody: { type: "boolean", description: "Include buffered response bodies (default false)." },
        clear: { type: "boolean", description: "Clear after reading (default false)." },
      },
    },
  },
  {
    name: "get_storage",
    tier: "inspect",
    description:
      "Read localStorage/sessionStorage/cookies/IndexedDB keys & sizes; values=true requires keys[] or prefix (+dbName+storeName for indexeddb).",
    inputSchema: {
      type: "object",
      properties: {
        storageType: {
          type: "string",
          enum: ["local", "session", "cookies", "indexeddb"],
          description: "Backend (default 'local').",
        },
        dbName: { type: "string", description: "IndexedDB database." },
        storeName: { type: "string", description: "IndexedDB object store." },
        keys: { type: "array", items: { type: "string" }, description: "Explicit key names." },
        prefix: { type: "string", description: "Key prefix filter." },
        values: { type: "boolean", description: "Return values (default false; per-call approval unless whitelisted)." },
      },
    },
  },
  {
    name: "list_pages",
    tier: "read",
    description: "List session pages by pageId (url, title, active, owned, origin, owner). No global index.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "select_page",
    tier: "read",
    description: "Select target page by pageId from list_pages.",
    inputSchema: {
      type: "object",
      properties: {
        pageId: { type: "string", description: "pageId from list_pages." },
      },
      required: ["pageId"],
    },
  },
  {
    name: "mock_route",
    tier: "write",
    description:
      "Intercept HTTP (static/sequence/delay/hold/fetchReal; <=1MiB/step, 8MiB/session; default scope:'page').",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", maxLength: MOCK_ROUTE_LIMITS.ruleIdMaxChars },
        urlPattern: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.urlPatternMaxChars,
          description:
            "URL, /path, or wildcard starting with * (regex /.../ no longer supported; invalid patterns rejected).",
        },
        method: { type: "string", enum: [...MOCK_METHODS] },
        requestHeaders: HEADER_MAP_SCHEMA,
        requestBody: { type: "string", maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars },
        requestBodyContains: { type: "string", maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars },
        resourceType: { type: "string", maxLength: 32 },
        ...MOCK_RESPONSE_STEP_PROPERTIES,
        fetchReal: { type: "boolean", description: "Fetch real response with cookies (<=8MB, no SSE) and patch." },
        times: { type: "integer", minimum: 1, maximum: MOCK_ROUTE_LIMITS.timesMax },
        sequence: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.sequenceMaxLength,
          description: "Step list (last repeats; omit single-step response fields).",
          items: { type: "object", additionalProperties: false, properties: MOCK_SEQUENCE_STEP_PROPERTIES },
        },
        batch: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.batchMaxLength,
          description: "Multiple rules (no nested batch/waitForHit; omit top-level rule fields).",
          items: {
            oneOf: [{ type: "object", properties: { urlPattern: { type: "string" } }, required: ["urlPattern"] }],
          },
        },
        scope: { type: "string", enum: ["page", "session"] },
        waitForHit: { type: "boolean", description: "Wait for first hit (holds session lock)." },
        timeoutMs: { type: "integer", minimum: 1, maximum: 60000, description: "waitForHit timeout ms (default 10000)." },
      },
      anyOf: [{ required: ["urlPattern"] }, { required: ["batch"] }],
    },
  },
  {
    name: "list_mocks",
    tier: "read",
    description: "List active session mock rules and hit counts.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "set_mock_enabled",
    tier: "write",
    description: "Pause/resume mock rule or releasePending held responses.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string" },
        enabled: { type: "boolean", description: "Resume (true) or pause (false)." },
        releasePending: { type: "boolean", description: "Release held responses." },
      },
      required: ["ruleId"],
    },
  },
  {
    name: "clear_mocks",
    tier: "write",
    description: "Remove mock rule(s) registered by this session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", description: "Rule id (omit to clear all)." },
      },
    },
  },
];

/** 核心内置工具的参数预校验。 */
export function validateCoreToolArgs(
  def: BrowserToolDef,
  args: Record<string, unknown>,
): string | undefined {
  switch (def.name) {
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
    case "show_page":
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
    case "set_viewport": {
      if (
        typeof args.width !== "number" || !Number.isFinite(args.width) || args.width < 1 || args.width > 4096 ||
        typeof args.height !== "number" || !Number.isFinite(args.height) || args.height < 1 || args.height > 4096
      ) {
        return "set_viewport 需要有效 width/height（1-4096）";
      }
      if (
        args.deviceScaleFactor !== undefined &&
        (typeof args.deviceScaleFactor !== "number" || !Number.isFinite(args.deviceScaleFactor) || args.deviceScaleFactor < 0.25 || args.deviceScaleFactor > 4)
      ) {
        return "set_viewport 的 deviceScaleFactor 需在 0.25-4 之间";
      }
      if (args.mobile !== undefined && typeof args.mobile !== "boolean") {
        return "set_viewport 的 mobile 需要布尔值";
      }
      return undefined;
    }
    case "wait_for": {
      const hasText = typeof args.text === "string" && args.text.length > 0;
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      if (!hasText && !hasSelector)
        return "wait_for 需要 text 或 selector 参数";
      if (
        args.state !== undefined &&
        !["attached", "visible", "hidden", "detached", "stable"].includes(String(args.state))
      ) {
        return "wait_for 的 state 仅支持 attached/visible/hidden/detached/stable";
      }
      return undefined;
    }
    case "snapshot": {
      if (args.boxes !== undefined && typeof args.boxes !== "boolean") {
        return "snapshot 的 boxes 需要布尔值";
      }
      if (args.interestingOnly !== undefined && typeof args.interestingOnly !== "boolean") {
        return "snapshot 的 interestingOnly 需要布尔值";
      }
      if (args.depth !== undefined && (typeof args.depth !== "number" || !Number.isInteger(args.depth) || args.depth < 0)) {
        return "snapshot 的 depth 需要非负整数";
      }
      if (args.target !== undefined && (typeof args.target !== "number" || !Number.isInteger(args.target) || args.target < 1)) {
        return "snapshot 的 target 需要正整数 uid";
      }
      return undefined;
    }
    case "click_at": {
      const hasSelector = typeof args.selector === "string" && args.selector.trim().length > 0;
      const hasCoord =
        typeof args.x === "number" && Number.isFinite(args.x) &&
        typeof args.y === "number" && Number.isFinite(args.y);
      if ((args.offsetX !== undefined || args.offsetY !== undefined) && !hasSelector) {
        return "click_at 的 offsetX/offsetY 需要配合 selector 使用";
      }
      if (args.offsetX !== undefined && (typeof args.offsetX !== "number" || !Number.isFinite(args.offsetX))) {
        return "click_at 的 offsetX 需要有限数值";
      }
      if (args.offsetY !== undefined && (typeof args.offsetY !== "number" || !Number.isFinite(args.offsetY))) {
        return "click_at 的 offsetY 需要有限数值";
      }
      if (!hasSelector && !hasCoord) {
        return "click_at 需要有效的 x/y 坐标或 selector 参数";
      }
      return undefined;
    }
    case "clear_console": {
      if (args.target !== undefined && !["console", "network", "all"].includes(String(args.target))) {
        return "clear_console 的 target 仅支持 console/network/all";
      }
      return undefined;
    }
    case "hover": {
      const hasUid = typeof args.uid === "number";
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      const hasCoord = typeof args.x === "number" && Number.isFinite(args.x) && typeof args.y === "number" && Number.isFinite(args.y);
      if ((args.offsetX !== undefined || args.offsetY !== undefined) && !hasSelector) {
        return "hover 的 offsetX/offsetY 需要配合 selector 使用";
      }
      if (!hasUid && !hasSelector && !hasCoord)
        return "hover 需要 uid、selector 或 x/y 之一";
      return undefined;
    }
    case "get_console_errors":
    case "get_network_errors": {
      if (args.includePreviousDocument !== undefined && typeof args.includePreviousDocument !== "boolean") {
        return `${def.name} 的 includePreviousDocument 需要布尔值`;
      }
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
        def.name === "get_console" &&
        args.resolveSourceMaps !== undefined &&
        typeof args.resolveSourceMaps !== "boolean"
      ) {
        return "get_console 的 resolveSourceMaps 需要布尔值";
      }
      if (
        def.name === "get_network" &&
        args.includeBody !== undefined &&
        typeof args.includeBody !== "boolean"
      ) {
        return "get_network 的 includeBody 需要布尔值";
      }
      if (args.includePreviousDocument !== undefined && typeof args.includePreviousDocument !== "boolean") {
        return `${def.name} 的 includePreviousDocument 需要布尔值`;
      }
      if (def.name === "get_network" && args.resourceTypes !== undefined) {
        if (
          !Array.isArray(args.resourceTypes) ||
          args.resourceTypes.length === 0 ||
          args.resourceTypes.some((t) => typeof t !== "string" || !t.trim())
        ) {
          return "get_network 的 resourceTypes 需要非空字符串数组";
        }
      }
      return undefined;
    }
    case "evaluate_script": {
      if (args.mode !== undefined && args.mode !== "dom-probe") return "evaluate_script 的 mode 仅支持 dom-probe";
      if (args.mode === undefined && (typeof args.script !== "string" || !args.script.trim())) return "evaluate_script 需要 script，或 mode='dom-probe'";
      if (args.mode === "dom-probe" && typeof args.script === "string" && args.script.trim()) return "mode='dom-probe' 不能与自定义 script 同时提供";
      if (args.mode === "dom-probe" && args.args !== undefined) return "mode='dom-probe' 不支持 args 参数";
      if (args.allowNavigation !== undefined && typeof args.allowNavigation !== "boolean") {
        return "evaluate_script 的 allowNavigation 需要布尔值";
      }
      if (args.args !== undefined) {
        if (!Array.isArray(args.args)) {
          return "evaluate_script 的 args 需要数组";
        }
        for (const item of args.args) {
          const validPrimitive =
            item === null ||
            typeof item === "string" ||
            typeof item === "boolean" ||
            (typeof item === "number" && Number.isFinite(item));
          const validUidObj =
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            Object.keys(item).length === 1 &&
            typeof (item as { uid?: unknown }).uid === "number" &&
            Number.isInteger((item as { uid: number }).uid) &&
            (item as { uid: number }).uid >= 1;
          if (!validPrimitive && !validUidObj) {
            return "evaluate_script 的 args 元素仅允许原始值（string/number/boolean/null）或 { uid: 正整数 }";
          }
        }
      }
      return undefined;
    }
    case "scroll_page": {
      if (args.direction !== undefined && !["up", "down", "left", "right"].includes(String(args.direction))) {
        return "scroll_page 的 direction 仅支持 up/down/left/right";
      }
      if (args.amount !== undefined && (typeof args.amount !== "number" || !Number.isFinite(args.amount) || args.amount <= 0 || args.amount > 100_000)) {
        return "scroll_page 的 amount 需为 0-100000 之间的正数";
      }
      if (args.selector !== undefined && (typeof args.selector !== "string" || !args.selector.trim())) {
        return "scroll_page 的 selector 需为非空字符串";
      }
      return undefined;
    }
    case "press_key":
    case "scroll_to_text": {
      const key = def.name === "press_key" ? "keys" : "text";
      if (typeof args[key] !== "string" || !String(args[key]).length)
        return def.name + " 需要 " + key + " 参数";
      return undefined;
    }
    default:
      return undefined;
  }
}

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
export function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === "number") return `uid=${args.uid}`;
  if (typeof args.selector === "string" && args.selector) return args.selector;
  return "(无目标)";
}

/** 核心内置工具的审计面摘要。 */
export function summarizeCoreToolArgs(
  tool: string,
  args: Record<string, unknown>,
): string | undefined {
  const target = formatTarget(args);
  switch (tool) {
    case "snapshot": {
      const bits: string[] = [];
      if (typeof args.depth === "number") bits.push(`depth=${args.depth}`);
      if (typeof args.target === "number")
        bits.push(`target=uid${args.target}`);
      if (args.interestingOnly === false) bits.push("全量");
      if (args.boxes === true) bits.push("boxes");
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
      return typeof args.selector === "string" && args.selector.trim()
        ? `滚动内层容器 ${truncate(args.selector, 80)} ${String(args.direction ?? "down")} ${typeof args.amount === "number" ? args.amount : 600}px`
        : `滚动 ${String(args.direction ?? "down")} ${typeof args.amount === "number" ? args.amount : 600}px`;
    case "go_back":
      return "后退";
    case "go_forward":
      return "前进";
    case "show_page":
      return `置前台标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    case "set_viewport":
      return `设置视口 ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`;
    case "close_page":
      return `关闭标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    case "wait_for": {
      const waitTarget =
        typeof args.selector === "string" && args.selector
          ? args.selector
          : typeof args.text === "string"
            ? `文本（${args.text.length} 字符）`
            : "(无目标)";
      const st = typeof args.state === "string" ? args.state : "visible";
      return `等待 ${waitTarget} (${st})`;
    }
    case "click_at":
      return typeof args.selector === "string" && args.selector
        ? `元素坐标点击 ${args.selector}`
        : `坐标点击 (${typeof args.x === "number" ? args.x : "?"},${typeof args.y === "number" ? args.y : "?"})`;
    case "hover":
      return `悬停 ${target}`;
    case "press_key":
      return `按键 ${typeof args.keys === "string" ? args.keys : "(无按键)"}`;
    case "upload_file": {
      const len = typeof args.path === "string" ? args.path.length : 0;
      return `上传文件（${len} 字符路径）→ ${formatTarget(args)}`;
    }
    case "scroll_to_text": {
      const len = typeof args.text === "string" ? args.text.length : 0;
      return `滚动到文本（${len} 字符）`;
    }
    case "evaluate_script": {
      const len = typeof args.script === "string" ? args.script.length : 0;
      return `执行脚本（${len} 字符）`;
    }
    case "get_console_errors":
      return "读取 console 错误摘要";
    case "get_network_errors":
      return "读取网络错误摘要";
    case "clear_console":
      return `清空调试缓冲（${typeof args.target === "string" ? args.target : "all"}）`;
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
    case "list_mocks":
      return "列出 Mock 路由";
    case "set_mock_enabled":
      return args.releasePending === true && args.enabled === undefined
        ? `放行挂起的 Mock 响应 ${String(args.ruleId ?? "(无效)")}`
        : `${args.enabled === true ? "启用" : "暂停"} Mock 规则 ${String(args.ruleId ?? "(无效)")}`;
    case "clear_mocks":
      return args.ruleId ? `删除 Mock 规则 ${String(args.ruleId)}` : "清除全部 Mock 路由";
    case "list_pages":
      return "列出标签页";
    case "select_page":
      return `切换标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    default:
      return undefined;
  }
}
