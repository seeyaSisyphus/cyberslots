/** 核心内置工具的静态 Schema 与审计面摘要（参数校验统一收口在 policyValidation.ts）。 */

import type { BrowserToolTier } from "@shared/types";
import { truncate } from "@shared/text";

import { BUDGET } from "./budget";
import {
  MOCK_ABORT_REASONS,
  MOCK_METHODS,
  MOCK_ROUTE_LIMITS,
} from "./mockRouteSpec";
import { NAV_WAIT_UNTIL_PROP, STATIC_HTML_PROP } from "./navArgs";
import { L, mainLang } from "../i18n";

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
        url: { type: "string", description: "http(s)/about:blank/data:text/html URL (optional with html)." },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: { type: "boolean", description: "Bypass cache." },
        initScript: { type: "string", description: "One-shot JS before this nav." },
        ...DIALOG_ACTION_PROPS,
      },
      anyOf: [{ required: ["url"] }, { required: ["html"] }],
    },
  },
  {
    name: "snapshot",
    tier: "read",
    description:
      'AX snapshot (`uid=N role "name"`), 40k chars (max 120k); supports offset/maxChars/target/boxes; find searches full tree.',
    inputSchema: {
      type: "object",
      properties: {
        depth: { type: "number" },
        target: { type: "number" },
        offset: { type: "integer", minimum: 0, description: "Line offset." },
        maxChars: { type: "integer", minimum: 1000, maximum: 120000, description: "Max chars (1000-120000)." },
        interestingOnly: { type: "boolean", description: "Omit empty containers (default true)." },
        boxes: { type: "boolean", description: "Per-uid [box=x,y,w,h] + [offscreen]." },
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
        trusted: { type: "boolean", description: "Use trusted mouse wheel on selector." },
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
    description: "Reload page (default waitUntil='domcontentloaded').",
    inputSchema: {
      type: "object",
      properties: {
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: { type: "boolean", description: "Bypass cache." },
        initScript: { type: "string", description: "One-shot JS before reload." },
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
    description: "Set layout viewport (width, height, deviceScaleFactor, mobile), incl. 0x0 builtin tabs.",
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
    description: "Close agent/owned page by pageId (user tabs protected).",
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
      "Capture page/element/clip screenshot (with surface diagnostics; optional filePath).",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["png", "jpeg", "webp"], description: "Format (default jpeg)." },
        quality: { type: "number", description: "Quality 0-100 (jpeg/webp)." },
        fullPage: { type: "boolean", description: "Full page." },
        uid: UID_PROP,
        filePath: { type: "string", description: "Authorized save path." },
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
        captureBeyondViewport: { type: "boolean", description: "Capture beyond viewport." },
        fromSurface: { type: "boolean", description: "Default true; hidden tabs forbid false." },
      },
    },
  },
  {
    name: "visual_compare",
    tier: "read",
    description: "Pixel diff vs baseline (YIQ, AA filter, masks, Top-5 diff regions).",
    inputSchema: {
      type: "object",
      properties: {
        baselinePath: { type: "string", description: "Baseline image path." },
        filePath: { type: "string" },
        threshold: { type: "number", minimum: 0, maximum: 1, description: "YIQ 0..1 (default 0.1)." },
        maxDiffRatio: { type: "number", minimum: 0, maximum: 1, description: "Max diff 0..1 (default 0)." },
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
        fullPage: { type: "boolean", description: "Full page." },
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
        fromSurface: { type: "boolean", description: "Default true; hidden tabs forbid false." },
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
          description: "DOM/layout diagnostic (no script/args).",
        },
        selector: { type: "string", description: "dom-probe: CSS selector." },
        maxElements: { type: "integer", minimum: 1, maximum: 200, description: "dom-probe max els (20)." },
        maxTextChars: { type: "integer", minimum: 40, maximum: 2000, description: "dom-probe max text/el (160)." },
        script: { type: "string" },
        allowNavigation: { type: "boolean", description: "Return {navigated:true} on nav." },
        timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, description: "Timeout ms (30000)." },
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
    description: "Read console error summary (no approval).",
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
    description: "Read 4xx/5xx/network error summary (no approval).",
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
        limit: { type: "number", description: "Max entries (100/1000)." },
        since: { type: "number", description: "Epoch ms filter." },
        method: { type: "string", description: "HTTP method filter." },
        urlPattern: { type: "string", description: "URL substring/*-wildcard." },
        resourceTypes: { type: "array", items: { type: "string" }, description: "Types (xhr, fetch, ...)." },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        includeBody: {
          type: "boolean",
          description: "Include bodies (default false; needs approval/whitelist).",
        },
        clear: { type: "boolean", description: "Clear after read." },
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
        values: { type: "boolean", description: "Return values (approval unless whitelisted)." },
      },
    },
  },
  {
    name: "list_pages",
    tier: "read",
    description: "List session pages by pageId (url, title, active, owned, origin, owner). No global index.",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string", enum: ["agent", "user", "all"] },
      },
    },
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
      "Intercept HTTP (priority/specificity/LIFO; static/seq/hold/fetchReal; <=1MiB/step, 8MiB/session).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", maxLength: MOCK_ROUTE_LIMITS.ruleIdMaxChars },
        urlPattern: {
          type: "string",
          maxLength: MOCK_ROUTE_LIMITS.urlPatternMaxChars,
          description: "URL, /path, or wildcard starting with * (regex no longer supported; invalid rejected).",
        },
        method: { type: "string", enum: [...MOCK_METHODS] },
        requestHeaders: HEADER_MAP_SCHEMA,
        requestBody: { type: "string", maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars },
        requestBodyContains: { type: "string", maxLength: MOCK_ROUTE_LIMITS.requestBodyMaxChars },
        resourceType: { type: "string", maxLength: 32 },
        statusCode: MOCK_SEQUENCE_STEP_PROPERTIES.statusCode,
        headers: { ...MOCK_SEQUENCE_STEP_PROPERTIES.headers, description: "Headers." },
        body: MOCK_SEQUENCE_STEP_PROPERTIES.body,
        bodyBase64: MOCK_SEQUENCE_STEP_PROPERTIES.bodyBase64,
        bodyPath: { type: "string", description: "Local fixture path." },
        delayMs: MOCK_SEQUENCE_STEP_PROPERTIES.delayMs,
        hold: MOCK_SEQUENCE_STEP_PROPERTIES.hold,
        fail: MOCK_SEQUENCE_STEP_PROPERTIES.fail,
        fetchReal: { type: "boolean", description: "Replay real request + cookies (<=8MB)." },
        times: { type: "integer", minimum: 1, maximum: MOCK_ROUTE_LIMITS.timesMax },
        priority: { type: "integer", minimum: -100, maximum: 100 },
        sequence: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.sequenceMaxLength,
          description: "Steps (last repeats).",
          items: { type: "object", additionalProperties: false, properties: MOCK_SEQUENCE_STEP_PROPERTIES },
        },
        batch: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.batchMaxLength,
          description: "Rules list (no batch/waitForHit/top fields).",
          items: {
            oneOf: [{ type: "object", properties: { urlPattern: { type: "string" } }, required: ["urlPattern"] }],
          },
        },
        scope: { type: "string", enum: ["page", "session"] },
        unmatchedPolicy: {
          type: "string",
          enum: ["passthrough", "block-writes", "block-api"],
          description: "Unmatched guard.",
        },
        waitForHit: { type: "boolean", description: "Wait 1st hit." },
        timeoutMs: { type: "integer", minimum: 1, maximum: 60000, description: "waitForHit ms (10000)." },
      },
      anyOf: [{ required: ["urlPattern"] }, { required: ["batch"] }, { required: ["unmatchedPolicy"] }],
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

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
export function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === "number") return `uid=${args.uid}`;
  if (typeof args.selector === "string" && args.selector) return args.selector;
  return L("(无目标)", "(no target)");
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
      if (typeof args.offset === "number" && args.offset > 0)
        bits.push(`offset=${args.offset}`);
      if (typeof args.maxChars === "number")
        bits.push(`maxChars=${args.maxChars}`);
      if (args.interestingOnly === false) bits.push(L("全量", "full"));
      if (args.boxes === true) bits.push("boxes");
      const joined = bits.join(" ");
      return L(
        `快照${bits.length ? `（${joined}）` : ""}`,
        `Snapshot${bits.length ? ` (${joined})` : ""}`,
      );
    }
    case "find": {
      const len = typeof args.query === "string" ? args.query.length : 0;
      return L(
        `查找${args.regex === true ? "正则" : "文本"}（${len} 字符）`,
        `Find ${args.regex === true ? "regex" : "text"} (${len} chars)`,
      );
    }
    case "extract_content":
      return typeof args.selector === "string" && args.selector
        ? L(
            `抽取正文（selector ${truncate(args.selector, 120, mainLang())}）`,
            `Extract content (selector ${truncate(args.selector, 120, mainLang())})`,
          )
        : L("抽取页面正文", "Extract page content");
    case "click":
      return L(`点击 ${target}`, `Click ${target}`);
    case "fill": {
      const len = typeof args.value === "string" ? args.value.length : 0;
      return L(`输入 ${target}（${len} 字符）`, `Fill ${target} (${len} chars)`);
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const targets = fields
        .slice(0, 3)
        .map((f) => formatTarget((f ?? {}) as Record<string, unknown>))
        .join(", ");
      const more = fields.length > 3 ? L(" 等", ", ...") : "";
      return L(
        `批量填写 ${fields.length} 个字段（${targets}${more}）`,
        `Fill form (${fields.length} fields: ${targets}${more})`,
      );
    }
    case "scroll_page": {
      const dir = String(args.direction ?? "down");
      const amt = typeof args.amount === "number" ? args.amount : 600;
      return typeof args.selector === "string" && args.selector.trim()
        ? L(
            `滚动内层容器 ${truncate(args.selector, 80, mainLang())} ${dir} ${amt}px`,
            `Scroll container ${truncate(args.selector, 80, mainLang())} ${dir} ${amt}px`,
          )
        : L(`滚动 ${dir} ${amt}px`, `Scroll ${dir} ${amt}px`);
    }
    case "go_back":
      return L("后退", "Go back");
    case "go_forward":
      return L("前进", "Go forward");
    case "show_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`置前台标签页 pageId=${pid}`, `Focus tab pageId=${pid}`);
    }
    case "set_viewport":
      return L(
        `设置视口 ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`,
        `Set viewport ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`,
      );
    case "close_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`关闭标签页 pageId=${pid}`, `Close tab pageId=${pid}`);
    }
    case "wait_for": {
      const waitTarget =
        typeof args.selector === "string" && args.selector
          ? args.selector
          : typeof args.text === "string"
            ? L(`文本（${args.text.length} 字符）`, `text (${args.text.length} chars)`)
            : L("(无目标)", "(no target)");
      const st = typeof args.state === "string" ? args.state : "visible";
      return L(`等待 ${waitTarget} (${st})`, `Wait for ${waitTarget} (${st})`);
    }
    case "click_at":
      return typeof args.selector === "string" && args.selector
        ? L(`元素坐标点击 ${args.selector}`, `Click at element ${args.selector}`)
        : L(
            `坐标点击 (${typeof args.x === "number" ? args.x : "?"},${typeof args.y === "number" ? args.y : "?"})`,
            `Click at (${typeof args.x === "number" ? args.x : "?"},${typeof args.y === "number" ? args.y : "?"})`,
          );
    case "hover":
      return L(`悬停 ${target}`, `Hover ${target}`);
    case "press_key": {
      const k = typeof args.keys === "string" ? args.keys : L("(无按键)", "(no key)");
      return L(`按键 ${k}`, `Press key ${k}`);
    }
    case "upload_file": {
      const len = typeof args.path === "string" ? args.path.length : 0;
      return L(
        `上传文件（${len} 字符路径）→ ${formatTarget(args)}`,
        `Upload file (${len}-char path) -> ${formatTarget(args)}`,
      );
    }
    case "scroll_to_text": {
      const len = typeof args.text === "string" ? args.text.length : 0;
      return L(`滚动到文本（${len} 字符）`, `Scroll to text (${len} chars)`);
    }
    case "evaluate_script": {
      const len = typeof args.script === "string" ? args.script.length : 0;
      return L(`执行脚本（${len} 字符）`, `Evaluate script (${len} chars)`);
    }
    case "get_console_errors":
      return L("读取 console 错误摘要", "Read console error summary");
    case "get_network_errors":
      return L("读取网络错误摘要", "Read network error summary");
    case "clear_console":
      return L(
        `清空调试缓冲（${typeof args.target === "string" ? args.target : "all"}）`,
        `Clear debug buffer (${typeof args.target === "string" ? args.target : "all"})`,
      );
    case "get_console": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      return L(
        `读取 console 缓冲（最近 ${limit} 条）`,
        `Read console buffer (last ${limit})`,
      );
    }
    case "get_network": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      return L(
        `读取 network 缓冲（最近 ${limit} 条${args.includeBody === true ? "，含 body" : ""}）`,
        `Read network buffer (last ${limit}${args.includeBody === true ? ", with body" : ""})`,
      );
    }
    case "list_mocks":
      return L("列出 Mock 路由", "List mock routes");
    case "set_mock_enabled": {
      const id = String(args.ruleId ?? L("(无效)", "(invalid)"));
      return args.releasePending === true && args.enabled === undefined
        ? L(`放行挂起的 Mock 响应 ${id}`, `Release pending mock responses ${id}`)
        : args.enabled === true
          ? L(`启用 Mock 规则 ${id}`, `Enable mock rule ${id}`)
          : L(`暂停 Mock 规则 ${id}`, `Pause mock rule ${id}`);
    }
    case "clear_mocks":
      return args.ruleId
        ? L(`删除 Mock 规则 ${String(args.ruleId)}`, `Remove mock rule ${String(args.ruleId)}`)
        : L("清除全部 Mock 路由", "Clear all mock routes");
    case "list_pages":
      return L("列出标签页", "List tabs");
    case "select_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`切换标签页 pageId=${pid}`, `Select tab pageId=${pid}`);
    }
    default:
      return undefined;
  }
}
