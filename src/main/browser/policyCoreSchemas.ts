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
  description:
    "Append a fresh accessibility snapshot (true), a compact delta/diff snapshot ('diff'), or none (false, default).",
} as const;

export const INCLUDE_PREVIOUS_DOCUMENT_PROP = {
  type: "boolean",
  description:
    "Include entries from earlier main-frame documents (default false = current document only; pass true for cross-navigation history). Entries carry navigationId/fromPreviousDocument.",
} as const;

/** uid 可选参数（click/fill/fill_form 共用：snapshot 分配的元素编号，优先于 selector）。 */
export const UID_PROP = {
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
    description:
      "Text response body (max 1MiB UTF-8 per step, 8MiB total per session); set content-type explicitly when needed.",
  },
  bodyBase64: {
    type: "string",
    maxLength: MOCK_ROUTE_LIMITS.bodyMaxBytes * 2,
    description: "Base64-encoded binary response body (max 1MiB decoded); mutually exclusive with body and bodyPath.",
  },
  bodyPath: {
    type: "string",
    description:
      "Authorized local fixture file path inside session workspace, downloads, or browser-payloads directory (max 1MiB); mutually exclusive with body and bodyBase64.",
  },
  delayMs: {
    type: "integer",
    minimum: 0,
    maximum: MOCK_ROUTE_LIMITS.delayMaxMs,
    description: "Response delay in milliseconds (0..30000, default 0).",
  },
  hold: {
    type: "boolean",
    description: "Hold this response until set_mock_enabled({ruleId, releasePending:true}); route handlers do not hold the tool session lock.",
  },
  fail: {
    type: "string",
    enum: [...MOCK_ABORT_REASONS],
    description: "Abort with this Playwright error code; mutually exclusive with response fields.",
  },
} as const;

export const DIALOG_ACTION_PROPS = {
  dialogAction: {
    type: "string",
    enum: ["accept", "dismiss"],
    description:
      "Optional inline handling if this action triggers a JS/beforeunload dialog ('accept' or 'dismiss').",
  },
  dialogPromptText: {
    type: "string",
    description: "Optional text to enter when dialogAction is 'accept' on a prompt.",
  },
} as const;

export const CORE_INLINE_TOOL_DEFS: BrowserToolDef[] = [
  {
    name: "navigate_page",
    tier: "navigate",
    description:
      "Navigate the browser tab to a URL (http/https, about:blank, data:text/html) or inject a static HTML harness via html, with configurable waitUntil ('commit' for skeleton/loading states).",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Target http(s) URL, about:blank, or data:text/html,... (optional when html is set).",
        },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: {
          type: "boolean",
          description: "Bypass browser cache for this navigation (default false).",
        },
        initScript: {
          type: "string",
          description:
            "Optional JavaScript snippet evaluated before any page scripts run during this navigation (removed afterwards).",
        },
        ...DIALOG_ACTION_PROPS,
      },
      anyOf: [{ required: ["url"] }, { required: ["html"] }],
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
        boxes: {
          type: "boolean",
          description:
            "Include viewport CSS px bounding boxes [box=x,y,w,h] (and [offscreen]) per uid for layout debugging (default false).",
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
      "Click an element located by uid (from snapshot, preferred) or CSS selector (real hit-test click by default).",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: {
          type: "string",
          description: "CSS selector of the element to click.",
        },
        dblClick: {
          type: "boolean",
          description: "Double-click instead of single click (default false).",
        },
        force: {
          type: "boolean",
          description: "Bypass occlusion/visibility hit-test checks when true (default false).",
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
    description:
      "Scroll the document or inner SPA scroll container. When selector is omitted, dispatches wheel at viewport center and auto-detects inner overflow scroll containers, returning target, selector, before/after offsets, and moved/atEdge.",
    inputSchema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: {
          type: "number",
          description: "Pixels to scroll (default 600).",
        },
        selector: {
          type: "string",
          description: "Optional CSS selector of the inner scroll container (e.g. .app-main); auto-detected when omitted.",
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
    inputSchema: { type: "object", properties: { ...DIALOG_ACTION_PROPS } },
  },
  {
    name: "go_forward",
    tier: "write",
    description: "Navigate forward in the current page history.",
    inputSchema: { type: "object", properties: { ...DIALOG_ACTION_PROPS } },
  },
  {
    name: "reload",
    tier: "write",
    description:
      "Reload the current page (default waitUntil='domcontentloaded'; pass waitUntil='commit' to inspect initial loading/skeleton states before async requests complete).",
    inputSchema: {
      type: "object",
      properties: {
        waitUntil: NAV_WAIT_UNTIL_PROP,
        ignoreCache: {
          type: "boolean",
          description: "Bypass browser cache during reload (default false).",
        },
        ...DIALOG_ACTION_PROPS,
      },
    },
  },
  {
    name: "new_page",
    tier: "write",
    description:
      "Open a new page. Managed mode: new managed-browser tab (pass isolatedContext for an isolated session/incognito context). Builtin mode (agentTabs on): creates a background agent tab without stealing the user-visible tab (pass foreground=true to activate it; pass isolatedContext for an isolated partition). Supports url (http/https, about:blank, data:text/html), static html harness, waitUntil, and viewport.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Optional http(s) URL, about:blank, or data:text/html,... to load in the new tab.",
        },
        html: STATIC_HTML_PROP,
        waitUntil: NAV_WAIT_UNTIL_PROP,
        foreground: {
          type: "boolean",
          description: "Activate/bring the newly created page to foreground (default false).",
        },
        isolatedContext: {
          oneOf: [{ type: "boolean" }, { type: "string" }],
          description:
            "Run in an isolated browser context/session (true = anonymous one-off context, non-empty string = named isolated context shared within this session).",
        },
        width: {
          type: "integer",
          minimum: 1,
          maximum: 4096,
          description: "Optional viewport width in CSS pixels.",
        },
        height: {
          type: "integer",
          minimum: 1,
          maximum: 4096,
          description: "Optional viewport height in CSS pixels.",
        },
        deviceScaleFactor: {
          type: "number",
          minimum: 0.25,
          maximum: 4,
          description: "Optional device scale factor (default 1).",
        },
        mobile: {
          type: "boolean",
          description: "Optional mobile emulation flag (default false).",
        },
      },
    },
  },
  {
    name: "show_page",
    tier: "read",
    description:
      "Bring a page by pageId to foreground / activate its tab in the builtin browser panel or popup window.",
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
    name: "set_viewport",
    tier: "read",
    description:
      "Set virtual layout viewport metrics (width, height, deviceScaleFactor, mobile) for the current page, including background 0x0 builtin tabs via Emulation.setDeviceMetricsOverride.",
    inputSchema: {
      type: "object",
      properties: {
        width: {
          type: "integer",
          minimum: 1,
          maximum: 4096,
          description: "Viewport width in CSS pixels.",
        },
        height: {
          type: "integer",
          minimum: 1,
          maximum: 4096,
          description: "Viewport height in CSS pixels.",
        },
        deviceScaleFactor: {
          type: "number",
          minimum: 0.25,
          maximum: 4,
          description: "Device scale factor (default 1).",
        },
        mobile: {
          type: "boolean",
          description: "Whether to emulate a mobile viewport (default false).",
        },
      },
      required: ["width", "height"],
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
        ...DIALOG_ACTION_PROPS,
      },
      required: ["pageId"],
    },
  },
  {
    name: "wait_for",
    tier: "read",
    description:
      "Wait until the given text or CSS selector reaches the target state on the current page. Use after clicks/navigation instead of repeatedly taking snapshots. " +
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
          description: "CSS selector to wait for.",
        },
        state: {
          type: "string",
          enum: ["attached", "visible", "hidden", "detached", "stable"],
          description:
            "Target element state (default 'visible'; use 'attached' when checking DOM presence on 0-viewport pages).",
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
      "Click at page coordinates (x/y) or relative to an element (selector + optional offsetX/offsetY). " +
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
        selector: {
          type: "string",
          description: "Optional element CSS selector to anchor the click (defaults to element center unless offsetX/offsetY are provided).",
        },
        offsetX: {
          type: "number",
          description: "CSS pixel X offset from element top-left (requires selector).",
        },
        offsetY: {
          type: "number",
          description: "CSS pixel Y offset from element top-left (requires selector).",
        },
        space: {
          type: "string",
          enum: ["shot", "css"],
          description:
            "Coordinate space: 'shot' = latest screenshot pixels (default, auto-scaled); 'css' = page CSS/viewport pixels.",
        },
        dblClick: {
          type: "boolean",
          description: "Double-click instead of single click (default false).",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
    },
  },
  {
    name: "hover",
    tier: "read",
    description:
      "Hover the mouse over an element (uid/selector + optional offsetX/offsetY) or page coordinates without clicking. " +
      "Use to reveal menus/tooltips before snapshot or click.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: {
          type: "string",
          description: "CSS selector of the element to hover.",
        },
        offsetX: {
          type: "number",
          description: "CSS pixel X offset from element top-left (requires selector).",
        },
        offsetY: {
          type: "number",
          description: "CSS pixel Y offset from element top-left (requires selector).",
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
      "Upload a local file into a file input (or click-triggered filechooser) located by uid or CSS selector. " +
      "Only regular files (no directories, no symbolic links) inside the session workspace " +
      "or the app downloads directory are accepted; any other path is rejected.",
    inputSchema: {
      type: "object",
      properties: {
        uid: UID_PROP,
        selector: {
          type: "string",
          description: "CSS selector of the file input or upload button.",
        },
        path: {
          type: "string",
          description:
            "Absolute local path of the file to upload (must resolve inside the session workspace or the app downloads directory; regular files only).",
        },
        includeSnapshot: INCLUDE_SNAPSHOT_PROP,
      },
      required: ["path"],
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
      "Capture target-page visual evidence (png/jpeg/webp) of the current page, full scrollable page, element by uid, or clip region; optionally save to an authorized filePath. Returns surface=page/offscreen plus env visibility and viewport diagnostics; builtin never falls back to host-desktop capturePage.",
    inputSchema: {
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["png", "jpeg", "webp"],
          description: "Image format (default jpeg unless inferred from filePath extension).",
        },
        quality: {
          type: "number",
          description: "Compression quality 0-100 for jpeg/webp (not applicable to png).",
        },
        fullPage: {
          type: "boolean",
          description: "Capture the full scrollable page instead of viewport only (default false).",
        },
        uid: UID_PROP,
        filePath: {
          type: "string",
          description:
            "Optional local path inside session workspace, downloads, or browser-payloads directory to save the screenshot directly to disk.",
        },
        clip: {
          type: "object",
          description: "Optional clip region in CSS pixels.",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            scale: { type: "number" },
          },
          required: ["x", "y", "width", "height"],
        },
        captureBeyondViewport: {
          type: "boolean",
          description: "Capture beyond the visible viewport via CDP (default false).",
        },
        fromSurface: {
          type: "boolean",
          description: "Set false for offscreen surface capture fallback when occluded.",
        },
      },
    },
  },
  {
    name: "visual_compare",
    tier: "read",
    description:
      "Compare current target-page (or element by uid/selector) pixels with an authorized baseline image using YIQ perceptual delta & optional anti-aliasing filter. Supports mask regions, Top-5 diffRegions with snapshot element attribution, and opt-in safe CSS stabilize. Use take_screenshot(filePath) to create a baseline; dimensions are never silently resized.",
    inputSchema: {
      type: "object",
      properties: {
        baselinePath: {
          type: "string",
          description: "Existing baseline image inside session workspace, downloads, or browser-payloads directory.",
        },
        filePath: {
          type: "string",
          description: "Optional authorized path for the generated PNG diff image.",
        },
        threshold: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Perceptual YIQ tolerance from 0 to 1 (default 0.1).",
        },
        maxDiffRatio: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Maximum accepted differing-pixel ratio (default 0).",
        },
        uid: {
          type: "integer",
          minimum: 1,
          description: "Compare a single element from the latest snapshot (mutually exclusive with selector/clip/fullPage).",
        },
        selector: {
          type: "string",
          description: "Compare the first element matching a CSS selector (mutually exclusive with uid/clip/fullPage).",
        },
        ignoreAntialiasing: {
          type: "boolean",
          description: "Exclude 3x3 anti-aliased edge pixels from diffPixels (default true).",
        },
        mask: {
          type: "array",
          description: "Optional regions to ignore (each item: one of uid, selector, or clip).",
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
        stabilize: {
          type: "boolean",
          description: "Opt-in CSS animation/transition/caret stabilization during capture (default false).",
        },
        fullPage: { type: "boolean", description: "Compare a full-page capture (default false)." },
        clip: {
          type: "object",
          description: "Optional current-page clip region in CSS pixels; baseline must have the same dimensions.",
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
        fromSurface: { type: "boolean", description: "Set false for target-page offscreen capture when needed." },
      },
      required: ["baselinePath"],
    },
  },
  {
    name: "evaluate_script",
    tier: "write",
    description:
      "Evaluate JavaScript, or use mode:'dom-probe' for a bounded, valid-JSON read-only diagnostic of the main frame: visibleErrors, viewport, unique element selectors, rect/overflow matrix and key computed styles. dom-probe is mutually exclusive with custom script/args; custom scripts may pass args including { uid } DOM bindings. Oversized results (>4000 chars) are written to filePath and returned as structured {truncated:true, artifactId, filePath, preview}.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["dom-probe"],
          description: "Use the built-in structured DOM diagnostic instead of a custom script (script then becomes optional).",
        },
        selector: { type: "string", description: "dom-probe: optional CSS selector for the element geometry matrix." },
        maxElements: { type: "integer", minimum: 1, maximum: 200, description: "dom-probe: maximum measured elements before output-budget pruning (default 20)." },
        maxTextChars: { type: "integer", minimum: 40, maximum: 2000, description: "dom-probe: maximum text chars per element (default 160)." },
        script: {
          type: "string",
          description: "JavaScript expression or function to evaluate (optional when mode='dom-probe').",
        },
        allowNavigation: {
          type: "boolean",
          description:
            "When true, treat execution-context destruction caused by navigation/reload/micro-app remount as structured {navigated:true, url, title} instead of throwing (default false).",
        },
        args: {
          type: "array",
          description:
            "Optional arguments passed when script is a function; pass { uid: number } to inject live DOM elements resolved from the snapshot.",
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
    description:
      "Read recent console error entries from the current main-frame document by default (with navigationId/fromPreviousDocument markers). " +
      "Set includePreviousDocument=true for history; omitted-history counts are stated in evidenceWarnings. URLs are stripped of query/hash and stack text is truncated. Safe summary export; does not require approval.",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "number",
          description: "Only include entries with timestamp >= since (epoch ms).",
        },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: {
          type: "boolean",
          description: "Clear console error/log buffers after reading (default false).",
        },
      },
    },
  },
  {
    name: "get_network_errors",
    tier: "read",
    description:
      "Read recent network error entries (4xx/5xx/connection failures) from the builtin browser tab (with timestamps). URLs are stripped of query/hash. " +
      "Safe summary export; does not require approval.",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "number",
          description: "Only include entries with timestamp >= since (epoch ms).",
        },
        methodExclude: {
          type: "array",
          items: { type: "string" },
          description: "Optional HTTP methods to exclude (e.g. ['OPTIONS']).",
        },
        urlPattern: {
          type: "string",
          description: "Optional URL substring or *-wildcard filter.",
        },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: {
          type: "boolean",
          description: "Clear network error/log buffers after reading (default false).",
        },
      },
    },
  },
  {
    name: "clear_console",
    tier: "read",
    description:
      "Clear console and/or network capture buffers of the current builtin browser tab to establish a clean baseline before an interaction.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: ["console", "network", "all"],
          description: "Which buffer to clear (default 'all').",
        },
      },
    },
  },
  {
    name: "get_console",
    tier: "inspect",
    description:
      "Read the current document console by default; includePreviousDocument=true opts into history marked by navigationId/fromPreviousDocument. Inspect-tier: default asks approval; auto/yolo approve. " +
      "Sensitive URL query params and auth headers are masked before returning. " +
      "Oversized results are written to a local file and returned as a head excerpt plus the file path.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum entries to return (default 100, max 300).",
        },
        since: {
          type: "number",
          description: "Only include entries with timestamp >= since (epoch ms).",
        },
        level: {
          type: "string",
          enum: ["log", "info", "warn", "error", "debug"],
          description: "Optional console level filter.",
        },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        clear: {
          type: "boolean",
          description: "Clear console buffer after reading (default false).",
        },
        resolveSourceMaps: {
          type: "boolean",
          description: "Resolve minified JS stack frames/locations via same-origin or inline SourceMap v3 when available (default false).",
        },
      },
    },
  },
  {
    name: "get_network",
    tier: "inspect",
    description:
      "Read current main-frame document network evidence by default (latest 100 returned); pass includePreviousDocument=true for cross-navigation history (up to 1000 buffered entries, with navigationId/fromPreviousDocument markers and cross-origin filtering warnings). Inspect-tier: default asks approval; auto/yolo approve. " +
      "Set includeBody=true to fetch response bodies still available in the buffer via CDP Network.getResponseBody. " +
      "Sites in the user's devtools whitelist (settings) skip approval, including includeBody. " +
      "Sensitive URL query params and Authorization/Cookie/Set-Cookie headers are masked. " +
      "Oversized results are written to a local file and returned as a head excerpt plus the file path.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum entries to return (default 100, max 1000).",
        },
        since: {
          type: "number",
          description: "Only include requests with timestamp >= since (epoch ms).",
        },
        method: {
          type: "string",
          description: "Optional HTTP method filter (e.g. GET, POST).",
        },
        urlPattern: {
          type: "string",
          description: "Optional URL substring or *-wildcard filter.",
        },
        resourceTypes: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional resource types filter (e.g. ['xhr', 'fetch', 'document', 'script']).",
        },
        includePreviousDocument: INCLUDE_PREVIOUS_DOCUMENT_PROP,
        includeBody: {
          type: "boolean",
          description:
            "Fetch response bodies for buffered requests (default false).",
        },
        clear: {
          type: "boolean",
          description: "Clear network buffer after reading (default false).",
        },
      },
    },
  },
  {
    name: "get_storage",
    tier: "inspect",
    description:
      "Read localStorage, sessionStorage, cookies (including HttpOnly), or IndexedDB (databases/stores/keys, or record values) of the current page via CDP. " +
      "Default returns key names and sizes only. Pass keys[] or prefix to select keys. " +
      "values=true requires non-empty keys[] or prefix (and dbName+storeName for indexeddb) and is ALWAYS approved per call unless the site is in the user's devtools whitelist (settings). " +
      "Whitelisted-site approved key values are returned unmasked.",
    inputSchema: {
      type: "object",
      properties: {
        storageType: {
          type: "string",
          enum: ["local", "session", "cookies", "indexeddb"],
          description:
            "Storage backend: 'local' (localStorage, default), 'session' (sessionStorage), 'cookies' (includes HttpOnly cookies via CDP), or 'indexeddb' (CDP IndexedDB inspection).",
        },
        dbName: {
          type: "string",
          description: "IndexedDB database name (only for storageType='indexeddb'; omit to list databases & object stores).",
        },
        storeName: {
          type: "string",
          description: "IndexedDB object store name (only for storageType='indexeddb'; requires dbName).",
        },
        keys: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional explicit storage key names to read. Required (or prefix) when values=true.",
        },
        prefix: {
          type: "string",
          description:
            "Optional key prefix filter (e.g. 'pmd.'). When values=true, all matching keys are presented together in one approval.",
        },
        values: {
          type: "boolean",
          description:
            "Also return values (default false). values=true requires keys[] or prefix; per-call approval in every permission mode unless the site is in the user's devtools whitelist.",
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
      "Intercept matching HTTP requests with up to 1MiB static bodies (body/bodyBase64/bodyPath, 8MiB session cap), sequenced/delayed (0..30000ms)/held responses, binary, or real-response-patched data. Use batch:[...] for one-approval multi-rule setup and hold:true plus set_mock_enabled(releasePending:true) for deterministic loading-state tests. " +
      "Matches URL/path/wildcard plus optional method, request headers/body and resource type. " +
      "Returns a ruleId for list_mocks, set_mock_enabled and clear_mocks; scope defaults to 'page' (active tab only, NOT applied to tabs opened later via new_page — pass scope:'session' to apply across all tabs in this session). " +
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
        batch: {
          type: "array",
          minItems: 1,
          maxItems: MOCK_ROUTE_LIMITS.batchMaxLength,
          description: "Register multiple rules in one call/approval. Each item accepts the same fields as a single mock_route call (without batch/waitForHit).",
          items: { type: "object" },
        },
        scope: {
          type: "string",
          enum: ["page", "session"],
          description: "Rule lifetime scope: 'page' (default, cleared on tab switch) or 'session' (survives across tabs/popups in this session).",
        },
        waitForHit: {
          type: "boolean",
          description:
            "Wait for at least one matching request before returning (default false; holds session lock while waiting—only use for self-triggered/external traffic).",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1,
          maximum: 60000,
          description: "Timeout in ms when waitForHit=true (default 10000).",
        },
      },
      anyOf: [{ required: ["urlPattern"] }, { required: ["batch"] }],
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
    description: "Pause/resume one mock rule, or release hold:true responses with releasePending=true without changing enabled state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ruleId: { type: "string", description: "Rule id returned by mock_route/list_mocks." },
        enabled: { type: "boolean", description: "true to resume, false to pause and pass requests through." },
        releasePending: { type: "boolean", description: "Release all responses currently held by hold:true (default false)." },
      },
      required: ["ruleId"],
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
