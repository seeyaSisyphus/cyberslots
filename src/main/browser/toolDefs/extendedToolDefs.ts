/**
 * toolDefs/extendedToolDefs —— 从 11 个 L3 工具文件抽离的 16 个静态 *_TOOL_DEF 声明（纯 L0）。
 */

import {
  INCLUDE_SNAPSHOT_PROP,
  PAGE_ID_GUARD_PROP,
  type BrowserToolDef,
} from "./props";

export const PERF_ANALYZE_SECTIONS = [
  "all",
  "cwv",
  "lcp-breakdown",
  "long-tasks",
  "layout-shifts",
  "breakdown",
  "network",
  "critical-chain",
  "insights",
  "custom-track",
] as const;

export const VERIFY_CHECK_KINDS = [
  "element_visible",
  "element_hidden",
  "text_present",
  "text_absent",
  "url_matches",
  "value_equals",
  "attribute_equals",
  "count_equals",
  "css_equals",
  "box_in_viewport",
  "no_horizontal_overflow",
  "console_clean",
  "network_clean",
] as const;

export const VERIFY_MAX_CHECKS = 30;
export const VERIFY_MAX_MATRIX_VIEWPORTS = 6;
export const VERIFY_DEFAULT_TIMEOUT_MS = 2_000;
export const VERIFY_MAX_TIMEOUT_MS = 15_000;
export const VERIFY_DEFAULT_POLL_MS = 150;
export const VERIFY_MIN_POLL_MS = 50;
export const VERIFY_MAX_POLL_MS = 1_000;

export const GET_CSS_STYLES_TOOL_DEF: BrowserToolDef = {
  name: "get_css_styles",
  tier: "read",
  description: "Inspect CSS cascade rules and computed summary for uid or selector.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      uid: { type: "number" },
      selector: { type: "string" },
      pageSize: { type: "number" },
      pageIdx: { type: "number" },
    },
    additionalProperties: false,
  },
};

export const EMULATE_TOOL_DEF: BrowserToolDef = {
  name: "emulate",
  tier: "write",
  description:
    "Emulate media/network/CPU/geolocation/UA/headers/viewport/touch/orientation; reset clears overrides.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      colorScheme: {
        type: "string",
        enum: ["dark", "light", "auto"],
      },
      forcedColors: {
        type: "string",
        enum: ["active", "none", "auto"],
      },
      prefersContrast: {
        type: "string",
        enum: ["more", "less", "custom", "no-preference", "auto"],
      },
      prefersReducedMotion: {
        type: "string",
        enum: ["reduce", "no-preference", "auto"],
      },
      networkConditions: {
        type: "string",
        enum: ["No emulation", "Offline", "Slow 3G", "Fast 3G", "Slow 4G", "Fast 4G", "none"],
      },
      cpuThrottlingRate: {
        type: "number",
      },
      geolocation: {
        type: "object",
        properties: {
          latitude: { type: "number" },
          longitude: { type: "number" },
          accuracy: { type: "number" },
        },
        required: ["latitude", "longitude"],
        additionalProperties: false,
      },
      userAgent: {
        type: "string",
      },
      extraHttpHeaders: {
        oneOf: [{ type: "object", additionalProperties: { type: "string" } }],
      },
      viewport: {
        type: "object",
        properties: {
          width: { type: "integer" },
          height: { type: "integer" },
          deviceScaleFactor: { type: "number" },
          mobile: { type: "boolean" },
          hasTouch: { type: "boolean" },
          isLandscape: { type: "boolean" },
        },
        required: ["width", "height"],
        additionalProperties: false,
      },
      hasTouch: {
        type: "boolean",
      },
      isLandscape: {
        type: "boolean",
      },
      reset: {
        type: "array",
        items: {
          type: "string",
          enum: ["geolocation", "userAgent", "extraHttpHeaders", "viewport", "all"],
        },
      },
      emulateFocus: {
        type: "boolean",
      },
    },
    additionalProperties: false,
  },
};

export const DRAG_TOOL_DEF: BrowserToolDef = {
  name: "drag",
  tier: "write",
  description: "Drag source element to target element or (toX,toY).",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      from_uid: { type: "number" },
      from_selector: { type: "string" },
      to_uid: { type: "number" },
      to_selector: { type: "string" },
      toX: { type: "number" },
      toY: { type: "number" },
      space: { type: "string", enum: ["shot", "css"] },
      steps: { type: "integer" },
      includeSnapshot: INCLUDE_SNAPSHOT_PROP,
    },
    additionalProperties: false,
  },
};

export const HANDLE_DIALOG_TOOL_DEF: BrowserToolDef = {
  name: "handle_dialog",
  tier: "write",
  description: "Accept or dismiss open JS dialog.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      action: { type: "string", enum: ["accept", "dismiss"] },
      promptText: { type: "string" },
      includeSnapshot: INCLUDE_SNAPSHOT_PROP,
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export const SCREENCAST_START_TOOL_DEF: BrowserToolDef = {
  name: "screencast_start",
  tier: "write",
  description: "Start recording page frames.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      format: {
        type: "string",
        enum: ["html", "mjpeg", "mp4", "webm", "frames", "png"],
      },
      filePath: { type: "string" },
      maxWidth: { type: "integer", minimum: 160, maximum: 3840 },
      maxHeight: { type: "integer", minimum: 120, maximum: 2160 },
      quality: { type: "integer", minimum: 10, maximum: 100 },
      intervalMs: { type: "integer", minimum: 50, maximum: 5000 },
      showOverlay: { type: "boolean" },
    },
  },
};

export const SCREENCAST_STOP_TOOL_DEF: BrowserToolDef = {
  name: "screencast_stop",
  tier: "write",
  description: "Stop recording and export replay/video/frames.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      filePath: { type: "string" },
      format: {
        type: "string",
        enum: ["html", "mjpeg", "mp4", "webm", "frames", "png"],
      },
    },
  },
};

export const PERFORMANCE_START_TRACE_TOOL_DEF: BrowserToolDef = {
  name: "performance_start_trace",
  tier: "write",
  description: "Start perf trace + CWV.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      reload: { type: "boolean" },
      autoStop: { type: "boolean" },
      ignoreCache: { type: "boolean" },
      waitMs: {
        type: "integer",
        minimum: 0,
        maximum: 15000,
      },
      categories: {
        type: "array",
        items: { type: "string" },
      },
    },
  },
};

export const PERFORMANCE_STOP_TRACE_TOOL_DEF: BrowserToolDef = {
  name: "performance_stop_trace",
  tier: "write",
  description: "Stop trace and parse CWV/bottlenecks.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      filePath: { type: "string" },
      saveRawTrace: {
        type: "boolean",
      },
    },
  },
};

export const PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF: BrowserToolDef = {
  name: "performance_analyze_insight",
  tier: "read",
  description:
    "Inspect metrics and bottleneck insights from the latest stopped performance trace.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      section: {
        type: "string",
        enum: [...PERF_ANALYZE_SECTIONS],
      },
      limit: { type: "integer", minimum: 1, maximum: 50 },
      offset: { type: "integer", minimum: 0 },
      trackName: { type: "string" },
      trackGroup: { type: "string" },
    },
  },
};

export const AUDIT_PAGE_TOOL_DEF: BrowserToolDef = {
  name: "audit_page",
  tier: "read",
  description: "Audit a11y/contrast/best-practices/SEO/DOM metrics.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      categories: {
        type: "array",
        items: {
          type: "string",
          enum: ["accessibility", "contrast", "best-practices", "seo", "performance"],
        },
      },
      maxNodes: {
        type: "integer",
        minimum: 1,
        maximum: 20,
      },
      includePasses: {
        type: "boolean",
      },
    },
  },
};

export const VERIFY_PAGE_TOOL_DEF: BrowserToolDef = {
  name: "verify_page",
  tier: "read",
  description: "Batch declarative assertions with settle polling and optional viewport matrix.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      checks: {
        type: "array",
        minItems: 1,
        maxItems: VERIFY_MAX_CHECKS,
        items: {
          type: "object",
          properties: {
            kind: {
              type: "string",
              enum: [...VERIFY_CHECK_KINDS],
            },
            selector: { type: "string" },
            uid: { type: "integer", minimum: 1 },
            text: { type: "string" },
            pattern: { type: "string" },
            value: {
              oneOf: [{ type: "string" }, { type: "boolean" }, { type: "null" }],
            },
            attribute: { type: "string" },
            count: { type: "integer", minimum: 0 },
            property: { type: "string" },
            tolerancePx: { type: "number", minimum: 0 },
            message: { type: "string" },
          },
          required: ["kind"],
        },
      },
      timeoutMs: {
        type: "integer",
        minimum: 0,
        maximum: VERIFY_MAX_TIMEOUT_MS,
      },
      pollMs: {
        type: "integer",
        minimum: VERIFY_MIN_POLL_MS,
        maximum: VERIFY_MAX_POLL_MS,
      },
      matrix: {
        type: "array",
        minItems: 1,
        maxItems: VERIFY_MAX_MATRIX_VIEWPORTS,
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            width: { type: "integer", minimum: 200, maximum: 4096 },
            height: { type: "integer", minimum: 200, maximum: 4096 },
            deviceScaleFactor: { type: "number", minimum: 0.5, maximum: 4 },
            mobile: { type: "boolean" },
          },
          required: ["width", "height"],
        },
      },
    },
    required: ["checks"],
  },
};

export const GET_ISSUES_TOOL_DEF: BrowserToolDef = {
  name: "get_issues",
  tier: "read",
  description: "Read DevTools Audits issues (redacted).",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      limit: { type: "integer", minimum: 1, maximum: 200 },
      code: { type: "string" },
      clear: { type: "boolean" },
    },
  },
};

export const MEMORY_SNAPSHOT_TOOL_DEF: BrowserToolDef = {
  name: "memory_snapshot",
  tier: "inspect",
  description: "Memory/DOM metrics, GC, sampling, or .heapsnapshot export.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      mode: {
        type: "string",
        enum: ["metrics", "gc", "sampling", "heap"],
      },
      durationMs: {
        type: "integer",
        minimum: 0,
        maximum: 5000,
      },
      filePath: { type: "string" },
    },
  },
};

export const CODE_COVERAGE_TOOL_DEF: BrowserToolDef = {
  name: "code_coverage",
  tier: "inspect",
  description: "JS/CSS byte coverage via CDP (snapshot/start/stop).",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      action: {
        type: "string",
        enum: ["snapshot", "start", "stop"],
      },
      js: { type: "boolean" },
      css: { type: "boolean" },
      reload: { type: "boolean" },
      callCount: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      exclude: {
        type: "array",
        maxItems: 20,
        items: { type: "string", maxLength: 200 },
      },
    },
  },
};

export const GET_CAPABILITIES_TOOL_DEF: BrowserToolDef = {
  name: "get_capabilities",
  tier: "read",
  description: "Preflight host, quota, permissions, and gated actions.",
  inputSchema: { type: "object", properties: {} },
};

export const DOWNLOADS_TOOL_DEF: BrowserToolDef = {
  name: "downloads",
  tier: "read",
  description: "List/wait(next or id)/verify/read owned downloads (<=8KB redacted, no paths).",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      action: { type: "string", enum: ["list", "wait", "verify", "read"] },
      id: { type: "string" },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
    },
    required: ["action"],
  },
};
