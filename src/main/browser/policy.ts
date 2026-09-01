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

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[已截断 ${text.length - max} 字符]`;
}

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
      "Close a page by index from list_pages. In builtin mode only agent tabs owned by this session can be closed; user tabs are protected. The last open page cannot be closed.",
    inputSchema: {
      type: "object",
      properties: {
        index: {
          type: "number",
          description: "Page index from list_pages (0-based).",
        },
      },
      required: ["index"],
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
      "Upload a local file into a file input located by CSS selector.",
    inputSchema: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          description: "CSS selector of the file input.",
        },
        path: {
          type: "string",
          description: "Absolute local path of the file to upload.",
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
      'List pages of this session (index, url, title, active, origin): managed browser tabs (origin="browser") ' +
      'plus CDP-attached desktop app windows (origin="app", with app label).',
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "select_page",
    tier: "read",
    description:
      "Select a page by index from list_pages as the target of subsequent tools. " +
      "Adopted existing pages are never closed on session release; pages created by this session are closed.",
    inputSchema: {
      type: "object",
      properties: {
        index: {
          type: "number",
          description: "Page index from list_pages (0-based).",
        },
      },
      required: ["index"],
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
      const index = args.index;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
        return def.name + " 需要非负整数 index 参数（来自 list_pages）";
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
 * 动作出口闸口（纯判定，执行在 BrowserService）：
 * - read → 放行（只读动作在各 PermissionMode 下均无副作用）；
 * - navigate → 目标主机在白名单内放行，否则强制审批（导航改变页面状态
 *   且有钓鱼风险，不算只读）；
 * - write → 必须审批。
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
      (def.name === "get_storage" && args.values === true) ||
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

  if (autoMode) return { decision: "allow" };
  return { decision: "approve", reason: "写动作必须经用户审批" };
}
/** 审批记忆容量上限（超出 FIFO 淘汰，防膨胀）。 */
export const GRANT_MEMORY_MAX = 500;

/**
 * 「本会话允许」授权记忆键（粒度决定放行范围）：
 * - write 工具：`${sessionId}|tool:${def.name}`（按工具粒度 —— 允许 click ≠
 *   允许 evaluate_script）；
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
/** 免审批档判定：仅明确的免审批档（auto/yolo，与引擎适配器口径一致）且不在 plan
 *  期间通透；default 及 plan（只读意图）一律照旧审批。plan 已拆为独立开关（2026-08）。 */
export function isAutoApproveMode(
  mode: PermissionMode | undefined,
  planMode?: boolean,
): boolean {
  return planMode !== true && (mode === "auto" || mode === "yolo");
}

/** 「本会话允许」授权记忆：内存 Map（不持久化，stop 时清空、releaseSession
 *  按 `${sessionId}|` 前缀清键），cap GRANT_MEMORY_MAX 条、超出 FIFO 淘汰。 */
export class GrantMemory {
  private readonly granted = new Map<string, true>();

  has(key: string): boolean {
    return this.granted.has(key);
  }

  add(key: string): void {
    if (this.granted.has(key)) return;
    if (this.granted.size >= GRANT_MEMORY_MAX) {
      const oldest = this.granted.keys().next().value;
      if (oldest !== undefined) this.granted.delete(oldest);
    }
    this.granted.set(key, true);
  }

  clear(): void {
    this.granted.clear();
  }

  /** 按键前缀删除（会话回收：`${sessionId}|` 前缀的键全部失效）；返回清理条数。 */
  deletePrefix(prefix: string): number {
    let removed = 0;
    for (const key of this.granted.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.granted.delete(key);
      removed++;
    }
    return removed;
  }

  get size(): number {
    return this.granted.size;
  }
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
  /token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token/i;

/** URL query 中需要打码的参数名。 */
const SENSITIVE_QUERY_RE =
  /token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key/i;

export function isSensitiveStorageKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

/** 错误级 URL 脱敏：剥 query/hash。 */
export function stripUrlSensitive(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return raw;
  }
}

/** inspect 档 URL 脱敏：query 中敏感参数打码并剥 hash（防御令牌藏在 fragment）。 */
export function redactUrlForTool(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) u.searchParams.set(key, "***");
    }
    u.hash = "";
    return u.toString();
  } catch {
    return raw;
  }
}

/** 请求/响应头脱敏：Authorization / Cookie / Set-Cookie 恒打码。 */
export function redactHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k] = /^(authorization|cookie|set-cookie)$/i.test(k) ? "***" : v;
  }
  return out;
}

/** 文本中出现的 http(s) URL 统一脱敏（错误摘要剥 query/hash；全量数据打码敏感 query）。 */
export function redactTextUrls(text: string, mode: "error" | "full"): string {
  const redact = mode === "error" ? stripUrlSensitive : redactUrlForTool;
  return text.replace(/https?:\/\/[^\s"'<>()[\]]+/gi, (u) => redact(u));
}

/** 文本行内敏感值掩码（错误摘要 read 直通的必要前提）：token/auth/secret/session/key
 *  等 key=value / key:value / JSON 字段 / Bearer token 命中时按「长度 + 首四位」打码。 */
export function maskSensitiveInlineText(text: string): string {
  const maskValue = (value: string): string => {
    if (!value) return value;
    const prefix = value.slice(0, 4);
    return `${prefix}${"*".repeat(Math.max(0, value.length - prefix.length))}`;
  };
  const sensitiveName =
    "token|auth|secret|session|key|password|passwd|pwd|credential|cookie|jwt|api[_-]?key|access[_-]?token|refresh[_-]?token";
  return text
    .replace(
      new RegExp(`(\\b(?:${sensitiveName})\\s*[:=]\\s*)([^\\s,;"'}&]+)`, "gi"),
      (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`,
    )
    .replace(
      new RegExp(`("(?:${sensitiveName})"\\s*:\\s*")([^"]*)(")`, "gi"),
      (_m, p1: string, p2: string, p3: string) => `${p1}${maskValue(p2)}${p3}`,
    )
    .replace(
      /(\bBearer\s+)([A-Za-z0-9._~+/=-]+)/gi,
      (_m, p1: string, p2: string) => `${p1}${maskValue(p2)}`,
    );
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

/** urlencoded/JSON 常见敏感键值打码（get_network postData 的兜底脱敏）。 */
export function redactPostDataLike(
  text: string | undefined,
): string | undefined {
  if (typeof text !== "string" || !text) return text;
  const mask = (key: string, value: string): string =>
    isSensitiveStorageKey(key) ? "***" : value;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") {
      const walk = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === "object") {
          const out: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            out[k] =
              typeof val === "string" && isSensitiveStorageKey(k)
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
  return text;
}

// ---------------------------------------------------------- 摘要（日志/审批卡共用）

/** 动作的人类可读摘要 —— 输入文本只给长度，绝不携带内容（日志与审批卡
 *  共用同一摘要，天然满足「正文不落盘」。 */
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
      return `关闭标签页 index=${typeof args.index === "number" ? args.index : "(无效)"}`;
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
    case "upload_file":
      return `上传文件 ${typeof args.path === "string" ? args.path : "(无路径)"} → ${formatTarget(args)}`;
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
    case "list_pages":
      return "列出标签页";
    case "select_page":
      return `切换标签页 index=${typeof args.index === "number" ? args.index : "(无效)"}`;
    default:
      return tool;
  }
}

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === "number") return `uid=${args.uid}`;
  if (typeof args.selector === "string" && args.selector) return args.selector;
  return "(无目标)";
}
