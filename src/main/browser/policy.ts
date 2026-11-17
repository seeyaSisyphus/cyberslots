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
  GET_CSS_STYLES_TOOL_DEF,
  summarizeCssStylesArgs,
  validateCssStylesArgs,
} from "./cssStylesTool";
import {
  EMULATE_TOOL_DEF,
  summarizeEmulateArgs,
  validateEmulateArgs,
} from "./emulateTool";
import {
  DRAG_TOOL_DEF,
  HANDLE_DIALOG_TOOL_DEF,
  summarizeDragArgs,
  summarizeHandleDialogArgs,
  validateDragArgs,
  validateHandleDialogArgs,
  validateUploadFileArgs,
} from "./inputTools";
import {
  summarizeTakeScreenshotArgs,
  validateTakeScreenshotArgs,
} from "./screenshotTool";
import { validateVisualCompareArgs } from "./visualCompareTool";
import {
  SCREENCAST_START_TOOL_DEF,
  SCREENCAST_STOP_TOOL_DEF,
  summarizeScreencastArgs,
  validateScreencastStartArgs,
  validateScreencastStopArgs,
} from "./screencastTool";
import {
  PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF,
  PERFORMANCE_START_TRACE_TOOL_DEF,
  PERFORMANCE_STOP_TRACE_TOOL_DEF,
  summarizePerfArgs,
  validatePerfAnalyzeArgs,
  validatePerfStartArgs,
  validatePerfStopArgs,
} from "./performanceTool";
import {
  AUDIT_PAGE_TOOL_DEF,
  summarizeAuditArgs,
  validateAuditArgs,
} from "./auditTool";
import {
  GET_ISSUES_TOOL_DEF,
  MEMORY_SNAPSHOT_TOOL_DEF,
  summarizeMemoryArgs,
  validateGetIssuesArgs,
  validateMemorySnapshotArgs,
} from "./diagnosticsTool";
import {
  CODE_COVERAGE_TOOL_DEF,
  summarizeCoverageArgs,
  validateCoverageArgs,
} from "./coverageTool";
import { parseStorageType, storageLabel, summarizeStorageArgs, validateStorageArgs } from "./storageArgs";
import {
  MOCK_ABORT_REASONS,
  MOCK_METHODS,
  MOCK_ROUTE_LIMITS,
  mockRouteRequiresApprovalAnyTier,
  mockRouteGateReason,
  summarizeMockRouteArgs,
  validateMockClearArgs,
  validateMockEnabledArgs,
  validateMockListArgs,
  validateMockRouteArgs,
} from "./mockRouteSpec";

// 审批闸口原语与文本截断的实现已下沉（GrantMemory / GRANT_MEMORY_MAX /
// isAutoApproveMode → main/infra/approvalGate，truncate → @shared/text），
// 本文件保留同名 re-export，既有导入点（BrowserService 的 20 处调用）零改动。
import { BUDGET } from "./budget";

export { BUDGET, GrantMemory, GRANT_MEMORY_MAX, cutText, isAutoApproveMode, truncate };
// URL 策略在 main/util/urlRedact；行内敏感值掩码在 @shared/sensitiveText。
export { maskSensitiveInlineText, redactTextUrls, redactUrlForTool, stripUrlSensitive };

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

const INCLUDE_PREVIOUS_DOCUMENT_PROP = {
  type: "boolean",
  description:
    "Include entries from earlier main-frame documents. Console/errors default false; network defaults true for navigation evidence. Entries carry navigationId/fromPreviousDocument.",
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
    description: "Text response body (UTF-8 byte limit is enforced by validateArgs); set content-type explicitly when needed.",
  },
  bodyBase64: {
    type: "string",
    maxLength: MOCK_ROUTE_LIMITS.bodyMaxBytes * 2,
    description: "Base64-encoded binary response body; mutually exclusive with body.",
  },
  delayMs: {
    type: "integer",
    minimum: 0,
    maximum: MOCK_ROUTE_LIMITS.delayMaxMs,
    description: "Response delay in milliseconds (default 0).",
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

const DIALOG_ACTION_PROPS = {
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

export const BROWSER_TOOLS: BrowserToolDef[] = [
  {
    name: "navigate_page",
    tier: "navigate",
    description: "Navigate the managed browser tab to a URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute URL to navigate to." },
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
    description: "Scroll the document, or an inner scroll container with selector. Selector mode returns before/after scroll offsets and moved=false at an edge instead of pretending success.",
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
          description: "Optional CSS selector of the inner scroll container (e.g. .it-page); document wheel is used when omitted.",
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
    description: "Reload the current page (waits for DOM content loaded).",
    inputSchema: {
      type: "object",
      properties: {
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
      "Open a new page. Managed mode: new managed-browser tab (pass isolatedContext for an isolated session/incognito context). Builtin mode (agentTabs on): creates a background agent tab without stealing the user-visible tab (pass foreground=true to activate it; pass isolatedContext for an isolated partition). Optional url/viewport.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Optional absolute http(s) URL to load in the new tab.",
        },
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
      "Compare current target-page pixels with an authorized baseline image. Returns match/different/dimension-mismatch, diffPixels/diffRatio and an optional red-pixel diff image. Use take_screenshot(filePath) to create a baseline; dimensions are never silently resized.",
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
          description: "Per-channel tolerance from 0 to 1 (default 0.1).",
        },
        maxDiffRatio: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Maximum accepted differing-pixel ratio (default 0).",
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
      "Evaluate JavaScript, or use mode:'dom-probe' for a bounded, valid-JSON read-only diagnostic of the main frame: visibleErrors, viewport, unique element selectors, rect/overflow matrix and key computed styles. dom-probe is mutually exclusive with custom script/args; custom scripts may pass args including { uid } DOM bindings.",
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
      "Read network evidence across navigation by default (up to 1000 entries; latest 100 returned), with navigationId/fromPreviousDocument markers and prominent cross-origin filtering warnings. Set includePreviousDocument=false for current document only. Inspect-tier: default asks approval; auto/yolo approve. " +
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
      "Intercept matching HTTP requests with up to 1MiB static bodies, sequenced/delayed/held responses, binary, or real-response-patched data. Use batch:[...] for one-approval multi-rule setup and hold:true plus set_mock_enabled(releasePending:true) for deterministic loading-state tests. " +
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
  GET_CSS_STYLES_TOOL_DEF,
  EMULATE_TOOL_DEF,
  DRAG_TOOL_DEF,
  HANDLE_DIALOG_TOOL_DEF,
  SCREENCAST_START_TOOL_DEF,
  SCREENCAST_STOP_TOOL_DEF,
  PERFORMANCE_START_TRACE_TOOL_DEF,
  PERFORMANCE_STOP_TRACE_TOOL_DEF,
  PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF,
  AUDIT_PAGE_TOOL_DEF,
  GET_ISSUES_TOOL_DEF,
  MEMORY_SNAPSHOT_TOOL_DEF,
  CODE_COVERAGE_TOOL_DEF,
];

const DELEGATED_VALIDATORS: Readonly<
  Record<string, (args: Record<string, unknown>) => string | undefined>
> = {
  get_css_styles: validateCssStylesArgs,
  emulate: validateEmulateArgs,
  take_screenshot: validateTakeScreenshotArgs,
  visual_compare: validateVisualCompareArgs,
  drag: validateDragArgs,
  handle_dialog: validateHandleDialogArgs,
  upload_file: validateUploadFileArgs,
  screencast_start: validateScreencastStartArgs,
  screencast_stop: validateScreencastStopArgs,
  performance_start_trace: validatePerfStartArgs,
  performance_stop_trace: validatePerfStopArgs,
  performance_analyze_insight: validatePerfAnalyzeArgs,
  audit_page: validateAuditArgs,
  get_issues: validateGetIssuesArgs,
  memory_snapshot: validateMemorySnapshotArgs,
  code_coverage: validateCoverageArgs,
  get_storage: validateStorageArgs,
};

const DELEGATED_SUMMARIZERS: Readonly<
  Record<string, (args: Record<string, unknown>) => string>
> = {
  get_css_styles: (a) => `获取样式 ${summarizeCssStylesArgs(a)}`,
  emulate: (a) => `仿真设置 ${summarizeEmulateArgs(a)}`,
  drag: (a) => `拖拽 ${summarizeDragArgs(a)}`,
  handle_dialog: (a) => `处理对话框 ${summarizeHandleDialogArgs(a)}`,
  screencast_start: (a) => summarizeScreencastArgs("screencast_start", a),
  screencast_stop: (a) => summarizeScreencastArgs("screencast_stop", a),
  performance_start_trace: (a) => summarizePerfArgs("performance_start_trace", a),
  performance_stop_trace: (a) => summarizePerfArgs("performance_stop_trace", a),
  performance_analyze_insight: (a) => summarizePerfArgs("performance_analyze_insight", a),
  audit_page: (a) => summarizeAuditArgs(a),
  get_issues: () => "读取 CDP Audits 问题",
  memory_snapshot: (a) => summarizeMemoryArgs(a),
  code_coverage: (a) => summarizeCoverageArgs(a),
  get_storage: (a) => summarizeStorageArgs(a),
  take_screenshot: (a) => {
    const extra = summarizeTakeScreenshotArgs(a);
    return extra ? `截图（${extra}）` : "截图（jpeg 压缩）";
  },
  visual_compare: (a) => {
    const baseline = typeof a.baselinePath === "string" ? pathBaseName(a.baselinePath) : "(无基线)";
    const diff = typeof a.filePath === "string" && a.filePath.trim() ? `，diff=${pathBaseName(a.filePath)}` : "";
    return `视觉基线比较（${baseline}${diff}）`;
  },
};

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
  if (
    args.dialogAction !== undefined &&
    args.dialogAction !== "accept" &&
    args.dialogAction !== "dismiss"
  ) {
    return `${def.name} 的 dialogAction 需为 accept 或 dismiss`;
  }
  const delegated = DELEGATED_VALIDATORS[def.name];
  if (delegated) return delegated(args);
  switch (def.name) {
    case "navigate_page": {
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) return "navigate_page 需要 url 参数";
      if (!/^https?:\/\//i.test(url))
        return "仅允许 http(s) 导航（file:/javascript: 等被禁止）";
      if (args.ignoreCache !== undefined && typeof args.ignoreCache !== "boolean") {
        return "navigate_page 的 ignoreCache 需要布尔值";
      }
      if (args.initScript !== undefined && (typeof args.initScript !== "string" || !args.initScript.trim())) {
        return "navigate_page 的 initScript 需要非空字符串";
      }
      return undefined;
    }
    case "reload": {
      if (args.ignoreCache !== undefined && typeof args.ignoreCache !== "boolean") {
        return "reload 的 ignoreCache 需要布尔值";
      }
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
    case "new_page": {
      const url = typeof args.url === "string" ? args.url : "";
      if (url && !/^https?:\/\//i.test(url))
        return "new_page 的 url 仅允许 http(s)";
      if (
        (args.width !== undefined || args.height !== undefined) &&
        (typeof args.width !== "number" ||
          !Number.isFinite(args.width) ||
          !Number.isInteger(args.width) ||
          args.width < 1 ||
          args.width > 4096 ||
          typeof args.height !== "number" ||
          !Number.isFinite(args.height) ||
          !Number.isInteger(args.height) ||
          args.height < 1 ||
          args.height > 4096)
      ) {
        return "new_page 的 width/height 必须同时为 1-4096 整数";
      }
      if (
        args.deviceScaleFactor !== undefined &&
        (typeof args.deviceScaleFactor !== "number" ||
          !Number.isFinite(args.deviceScaleFactor) ||
          args.deviceScaleFactor < 0.25 ||
          args.deviceScaleFactor > 4)
      ) {
        return "new_page 的 deviceScaleFactor 需在 0.25-4 之间";
      }
      if (args.mobile !== undefined && typeof args.mobile !== "boolean") {
        return "new_page 的 mobile 需要布尔值";
      }
      if (args.foreground !== undefined && typeof args.foreground !== "boolean") {
        return "new_page 的 foreground 需要布尔值";
      }
      if (
        args.isolatedContext !== undefined &&
        typeof args.isolatedContext !== "boolean" &&
        (typeof args.isolatedContext !== "string" || !args.isolatedContext.trim())
      ) {
        return "new_page 的 isolatedContext 需要布尔值或非空上下文名称字符串";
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
    case "mock_route":
      return validateMockRouteArgs(args);
    case "list_mocks":
      return validateMockListArgs(args);
    case "set_mock_enabled":
      return validateMockEnabledArgs(args);
    case "clear_mocks":
      return validateMockClearArgs(args);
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
  if (def.name === "memory_snapshot" && args.mode === "heap") return true;
  if (def.name === "mock_route") {
    return !isAutoApproveMode(mode, planMode) || mockRouteRequiresApprovalAnyTier(args);
  }
  return false;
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
  const autoMode = isAutoApproveMode(mode, planMode);
  if (def.name === "visual_compare") {
    if (autoMode) return { decision: "allow" };
    return {
      decision: "approve",
      reason: "读取工作区/下载目录中的本地基线图片并进行像素比较需要用户审批（auto/yolo 按权限档直通）",
    };
  }
  if (def.tier === "read" && !((def.name === "take_screenshot" || def.name === "visual_compare") && typeof args.filePath === "string")) {
    return { decision: "allow" };
  }

  if (def.tier === "inspect") {
    // values=true / heap / includeBody 恒不吃 auto/yolo 直通；
    // get_storage(values=true) 与 memory_snapshot(mode=heap) 恒逐次审批，不写入会话记忆。
    if (
      requiresPerCallApproval(def, args) ||
      (def.name === "get_network" && args.includeBody === true)
    ) {
      return {
        decision: "approve",
        reason:
          def.name === "get_storage"
            ? `${storageLabel(parseStorageType(args.storageType))} 值读取必须经用户逐次审批`
            : def.name === "memory_snapshot"
              ? "完整 V8 堆快照导出（.heapsnapshot，含页面内存全部对象）必须经用户逐次审批"
              : "network 响应正文读取必须经用户逐次审批",
      };
    }
    if (autoMode) return { decision: "allow" };
    return {
      decision: "approve",
      reason:
        def.name === "code_coverage"
          ? `页面 JS/CSS 代码覆盖率采集${args.reload === true ? "（含 reload 页面）" : ""}需要用户审批`
          : def.name === "memory_snapshot"
            ? "页面内存指标/采样采集需要用户审批"
            : def.name === "get_storage"
              ? `读取 ${storageLabel(parseStorageType(args.storageType))} 键清单需要用户审批`
              : "数据读取（console/network 摘要）需要用户审批",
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
      reason: def.name === "mock_route" ? mockRouteGateReason(args) : "写动作必须经用户审批",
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
    if (def.name === "memory_snapshot" && args.mode === "heap") {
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
  // urlencoded 体里不可能出现**裸空白**（空格会被编码成 `+` / `%20`），且不以 JSON 的 `{`/`[` 开头、
  // 至少包含 `=`；否则把截断的 JSON（如 `{"token":"SECRET...`）丢进 URLSearchParams 会被当成
  // 单个键名整段百分号编码（`%7B%22token%22...`），让后续行内掩码正则全部失效。
  if (/\s/.test(text) || /^\s*[\[{]/.test(text) || !text.includes("=")) return undefined;
  try {
    const params = new URLSearchParams(text);
    let changed = false;
    for (const key of [...params.keys()]) {
      if (/["'{}:]/.test(key)) return undefined;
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
  const delegated = DELEGATED_SUMMARIZERS[tool];
  if (delegated) return delegated(args);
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
      return typeof args.selector === "string" && args.selector.trim()
        ? `滚动内层容器 ${truncate(args.selector, 80)} ${String(args.direction ?? "down")} ${typeof args.amount === "number" ? args.amount : 600}px`
        : `滚动 ${String(args.direction ?? "down")} ${typeof args.amount === "number" ? args.amount : 600}px`;
    case "go_back":
      return "后退";
    case "go_forward":
      return "前进";
    case "reload":
      return "刷新页面";
    case "new_page":
      return typeof args.url === "string" && args.url
        ? `新建${args.foreground === true ? "前台" : ""}标签页并导航 ${args.url}`
        : `新建${args.foreground === true ? "前台" : ""}标签页`;
    case "show_page":
      return `置前台标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    case "set_viewport":
      return `设置视口 ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`;
    case "close_page":
      return `关闭标签页 pageId=${typeof args.pageId === "string" ? args.pageId : "(无效)"}`;
    case "wait_for": {
      const target =
        typeof args.selector === "string" && args.selector
          ? args.selector
          : typeof args.text === "string"
            ? `文本（${args.text.length} 字符）`
            : "(无目标)";
      const st = typeof args.state === "string" ? args.state : "visible";
      return `等待 ${target} (${st})`;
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
      // 审计面：只给路径字符数，完整路径不进日志/面板/回执（spec §5.8）。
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
    case "mock_route":
      return summarizeMockRouteArgs(args);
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
