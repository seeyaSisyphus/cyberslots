/**
 * toolSpec —— 浏览器 52 个 MCP 工具的唯一静态与策略声明源（L0 纯叶子）。
 *
 * 硬约束（由 scripts/browser-arch-guard.mjs 静态守卫）：
 * - 零 electron / playwright-core / fs / L3 handler 依赖（含传递依赖）；
 * - 所有散落的工具名 Set（PURE_METADATA_READ_TOOLS / DIRECT_WRITE_PSEUDO_READ_TOOLS /
 *   NON_SCOPE_WRITE_TOOLS / SAVE_PATH_TOOLS / DIALOG_SAFE_TOOLS / OVERLAY_TOOL_NAMES /
 *   devtoolsHiddenWhenOff）统一收敛到本文件单一声明源（契约 202）。
 */

import type { BrowserToolTier, PermissionMode } from "@shared/types";

import { L } from "../i18n";
import { mockRouteGateReason, mockRouteRequiresApprovalAnyTier } from "./mockRouteSpec";
import { parseStorageType, storageLabel } from "./storageArgs";
import { ALL_BROWSER_TOOL_DEFS, type BrowserToolDef } from "./toolDefs";

export type SavePathFieldName = "filePath" | "responseFilePath" | "saveToFile";
export type ToolConcurrencyClass = "session-exclusive" | "page-scoped" | "dialog-rescue" | "session-read";

export interface ToolSaveTargetLike {
  canonicalRealPath: string;
  isolated: boolean;
  exists: boolean;
  targetDevIno?: string;
  parentDevIno?: string;
  ancestorPath?: string;
  ancestorDevIno?: string;
}

export interface BrowserToolSpec {
  readonly name: string;
  readonly def: BrowserToolDef;
  readonly metadataReadExempt: boolean;
  readonly dialogSafe: boolean;
  readonly overlayEligible: boolean;
  readonly devtoolsHiddenWhenOff: boolean;
  readonly directWritePseudoRead: boolean;
  readonly nonScopeWriteCandidate: boolean;
  readonly savePathFields: readonly SavePathFieldName[];
  readonly concurrencyPlan: (args: Record<string, unknown>) => ToolConcurrencyClass;
}

const METADATA_READ_EXEMPT = new Set([
  "list_pages",
  "get_capabilities",
  "list_mocks",
  "downloads",
]);

const DIALOG_SAFE = new Set([
  "handle_dialog",
  "list_pages",
  "select_page",
  "show_page",
  "close_page",
  "get_console_errors",
  "get_network_errors",
  "get_console",
  "get_network",
  "get_storage",
  "clear_console",
  "list_mocks",
  "set_mock_enabled",
  "clear_mocks",
  "find",
  "performance_analyze_insight",
  "get_capabilities",
  "downloads",
]);

const DIALOG_GUARD_EARLY_BYPASS = new Set([
  "new_page",
  "screencast_stop",
  "performance_stop_trace",
]);

const INLINE_DIALOG_ACTION_TOOLS = new Set([
  "navigate_page",
  "go_back",
  "go_forward",
  "reload",
  "close_page",
  "evaluate_script",
]);

const OVERLAY_ELIGIBLE = new Set([
  "click",
  "fill",
  "hover",
  "click_at",
  "upload_file",
]);

const DIRECT_WRITE_PSEUDO_READ = new Set([
  "hover",
  "set_viewport",
  "clear_console",
  "handle_dialog",
  "set_mock_enabled",
  "clear_mocks",
  "mock_route",
  "emulate",
  "select_page",
  "show_page",
]);

const NON_SCOPE_WRITE_CANDIDATE = new Set([
  "set_viewport",
  "emulate",
  "clear_console",
  "handle_dialog",
  "mock_route",
  "set_mock_enabled",
  "clear_mocks",
  "screencast_start",
  "screencast_stop",
  "performance_start_trace",
  "performance_stop_trace",
  "code_coverage",
  "verify_page",
  "memory_snapshot",
  "take_screenshot",
  "visual_compare",
  "get_network",
  "get_console",
  "get_console_errors",
  "get_network_errors",
  "get_issues",
]);

const SAVE_PATH_FIELDS_BY_TOOL: Readonly<Record<string, readonly SavePathFieldName[]>> = {
  take_screenshot: ["filePath"],
  visual_compare: ["filePath"],
  screencast_start: ["filePath"],
  screencast_stop: ["filePath"],
  performance_stop_trace: ["filePath"],
  memory_snapshot: ["filePath"],
  get_network: ["responseFilePath"],
  evaluate_script: ["saveToFile"],
};

function defaultConcurrencyPlan(name: string): (args: Record<string, unknown>) => ToolConcurrencyClass {
  if (name === "handle_dialog") return () => "dialog-rescue";
  if (name === "new_page" || name === "close_page" || name === "select_page" || name === "show_page") {
    return () => "session-exclusive";
  }
  if (name === "list_pages" || name === "get_capabilities" || name === "list_mocks") {
    return () => "session-read";
  }
  if (name === "mock_route") {
    return (args) => {
      if (args.scope === "session") return "session-exclusive";
      if (Array.isArray(args.batch)) {
        const hasSessionItem = args.batch.some(
          (item) => item && typeof item === "object" && (item as Record<string, unknown>).scope === "session",
        );
        if (hasSessionItem) return "session-exclusive";
      }
      if (args.unmatchedPolicy !== undefined && args.urlPattern === undefined && args.batch === undefined && typeof args.pageId !== "string") {
        return "session-exclusive";
      }
      return "page-scoped";
    };
  }
  if (name === "set_mock_enabled" || name === "clear_mocks") {
    return (args) => (typeof args.ruleId === "string" || typeof args.pageId !== "string" ? "session-exclusive" : "page-scoped");
  }
  if (name === "evaluate_script") {
    return (args) =>
      args.initScriptAction === "remove" ||
      (args.initScriptAction !== undefined && args.initScriptScope === "session")
        ? "session-exclusive"
        : "page-scoped";
  }
  if (name === "upload_file") {
    return (args) => (args.clear === true ? "session-exclusive" : "page-scoped");
  }
  return () => "page-scoped";
}

export const BROWSER_TOOL_DEFS: BrowserToolDef[] = ALL_BROWSER_TOOL_DEFS;

const SPEC_MAP = new Map<string, BrowserToolSpec>();
for (const def of BROWSER_TOOL_DEFS) {
  SPEC_MAP.set(def.name, {
    name: def.name,
    def,
    metadataReadExempt: METADATA_READ_EXEMPT.has(def.name),
    dialogSafe: DIALOG_SAFE.has(def.name),
    overlayEligible: OVERLAY_ELIGIBLE.has(def.name),
    devtoolsHiddenWhenOff: def.tier === "inspect" || def.name === "clear_console",
    directWritePseudoRead: DIRECT_WRITE_PSEUDO_READ.has(def.name),
    nonScopeWriteCandidate: NON_SCOPE_WRITE_CANDIDATE.has(def.name),
    savePathFields: SAVE_PATH_FIELDS_BY_TOOL[def.name] ?? [],
    concurrencyPlan: defaultConcurrencyPlan(def.name),
  });
}

export const BROWSER_TOOL_SPECS: ReadonlyMap<string, BrowserToolSpec> = SPEC_MAP;

export function toolSpec(name: string): BrowserToolSpec | undefined {
  return SPEC_MAP.get(name);
}

export function toolDefFromSpec(name: string): BrowserToolDef | undefined {
  return SPEC_MAP.get(name)?.def;
}

export const OVERLAY_SPEC_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...SPEC_MAP.values()].filter((s) => s.overlayEligible).map((s) => s.name),
);

export const NO_OVERLAY_SPEC_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...SPEC_MAP.values()].filter((s) => !s.overlayEligible).map((s) => s.name),
);

export const SAVE_PATH_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...SPEC_MAP.values()].filter((s) => s.savePathFields.includes("filePath")).map((s) => s.name),
);

export function isMetadataReadExemptTool(
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  if (toolName === "downloads" && args?.action === "read") return false;
  return SPEC_MAP.get(toolName)?.metadataReadExempt === true;
}

export function isDialogBlockedToolSpec(toolName: string): boolean {
  return SPEC_MAP.get(toolName)?.dialogSafe !== true;
}

/** 无 DOM 阻塞的新建/停采动作在 `pendingDialog` 守卫中提前放行（单一真源：toolSpec.ts）。 */
export function isDialogGuardBypassToolSpec(
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  return (
    DIALOG_GUARD_EARLY_BYPASS.has(toolName) ||
    (toolName === "code_coverage" && args?.action === "stop")
  );
}

/** 仅真正消费 `dialogOpts`（内联 `dialogAction`）的工具才允许借 `dialogAction` 豁免 `pendingDialog` 守卫。 */
export function supportsInlineDialogActionSpec(toolName: string): boolean {
  return INLINE_DIALOG_ACTION_TOOLS.has(toolName);
}

export function isDevtoolsHiddenWhenOff(def: Pick<BrowserToolDef, "name" | "tier">): boolean {
  const spec = SPEC_MAP.get(def.name);
  return spec ? spec.devtoolsHiddenWhenOff : def.tier === "inspect" || def.name === "clear_console";
}

/** 参数感知动态动作分级（单一真源）：审批、预览、审计与执行共用。 */
export function effectiveTier(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args?: Record<string, unknown>,
): BrowserToolTier {
  if (!args) return def.tier;
  if (def.name === "downloads" && args.action === "read") return "inspect";
  if (def.name === "take_screenshot" && args.dismissOverlays === true) return "write";
  return def.tier;
}

/** 提取本次调用声明的显式落盘字段（仅字符串非空路径视为显式落盘）。 */
export function extractSavePathArg(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
): { field: SavePathFieldName; rawPath: string } | undefined {
  const fields = SPEC_MAP.get(def.name)?.savePathFields ?? SAVE_PATH_FIELDS_BY_TOOL[def.name] ?? [];
  for (const field of fields) {
    const val = args[field];
    if (typeof val === "string" && val.trim().length > 0) {
      return { field, rawPath: val };
    }
  }
  return undefined;
}

export function hasSavePathArg(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
): boolean {
  if (def.name === "evaluate_script" && args.saveToFile === true) return true;
  return extractSavePathArg(def, args) !== undefined;
}

/** 判定是否可能改变页面/缓冲/视口/mock/磁盘状态（含伪 read 与带副作用参数）。 */
export function isWriteLikeToolSpec(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
): boolean {
  const tier = effectiveTier(def, args);
  if (tier === "write" || tier === "navigate") return true;
  const spec = SPEC_MAP.get(def.name);
  if (spec?.directWritePseudoRead || DIRECT_WRITE_PSEUDO_READ.has(def.name)) return true;
  if (def.name === "code_coverage") {
    return args.action === "start" || args.action === "stop" || args.reload === true;
  }
  if (def.name === "verify_page" && args.matrix !== undefined) return true;
  if (def.name === "memory_snapshot") {
    return args.mode === "gc" || args.mode === "sampling" || args.mode === "heap";
  }
  if (args.clear === true || args.stabilize === true) return true;
  if (hasSavePathArg(def, args)) return true;
  return false;
}

export function isNonScopeWriteToolSpec(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
): boolean {
  const spec = SPEC_MAP.get(def.name);
  const candidate = spec ? spec.nonScopeWriteCandidate : NON_SCOPE_WRITE_CANDIDATE.has(def.name);
  return candidate && isWriteLikeToolSpec(def, args);
}

function isAutoApproveModePure(mode: PermissionMode | undefined, planMode?: boolean): boolean {
  return planMode !== true && (mode === "auto" || mode === "yolo");
}

/** 落盘调用是否需要强制逐次审批（缺 saveTarget 必 fail-closed 为 true；覆写既有文件或 heap 恒 true；
 *  在允许根内新建工作区/隔离文件可按目录或域走「本会话允许」，非 inspect 落盘在 auto/yolo 直通）。 */
export function requiresPerCallSaveApproval(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
  saveTarget?: ToolSaveTargetLike,
): boolean {
  if (!hasSavePathArg(def, args)) return false;
  if (def.name === "memory_snapshot" && args.mode === "heap") return true;
  if (!saveTarget) return true;
  if (saveTarget.exists) return true;
  return false;
}

/** 是否触发落盘审批分支（包含新建文件写盘，由 gate 再结合 autoMode/grantKey 决定）。 */
export function saveApprovalRequiredSpec(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
  _saveTarget?: ToolSaveTargetLike,
): boolean {
  return hasSavePathArg(def, args);
}

/**
 * 「恒逐次审批、不吃会话记忆」工具判定（唯一真源）：
 * - 任何缺省 `saveTarget` 或覆写既有文件的落盘调用（含 `auto`/`yolo`）恒 true；
 * - `get_storage(values=true)`、`memory_snapshot(mode='heap')` 恒 true；
 * - `mock_route` 默认档或含 `fetchReal`/`set-cookie`/`continueHeaders` 恒 true；
 * - 注：`navigate_page`/`new_page` 带 `certificateFingerprint`、工作区新建文件、敏感字段、
 *   `downloads(action='read')` 与 `click(repeat>1)` 均在首次/各模式审批，但支持按域/按目录受控「本会话允许」。
 */
export function requiresPerCallApprovalSpec(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
  mode?: PermissionMode,
  planMode?: boolean,
  saveTarget?: ToolSaveTargetLike,
): boolean {
  if (def.name === "get_storage" && args.values === true) return true;
  if (def.name === "memory_snapshot" && args.mode === "heap") return true;
  if (requiresPerCallSaveApproval(def, args, saveTarget)) return true;
  if (def.name === "mock_route") {
    const hasContinueHeaders =
      (args.continueHeaders !== undefined && args.continueHeaders !== null) ||
      (Array.isArray(args.batch) &&
        args.batch.some(
          (item) =>
            item &&
            typeof item === "object" &&
            (item as Record<string, unknown>).continueHeaders !== undefined &&
            (item as Record<string, unknown>).continueHeaders !== null,
        ));
    return (
      !isAutoApproveModePure(mode, planMode) ||
      mockRouteRequiresApprovalAnyTier(args) ||
      hasContinueHeaders
    );
  }
  return false;
}

/**
 * 「各模式首次均须审批，但支持按精确源站本会话允许」工具判定：
 * - `downloads(action='read')`：按真实下载来源 origin 授权（不吃 `devtoolsWhitelist` 与 `auto`/`yolo` 首次直通）；
 * - `click(repeat>1)`：按目标页 origin 授权（隔离于普通 `tool:click`，不吃 `auto`/`yolo` 首次直通）。
 */
export function requiresScopedApprovalSpec(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
): boolean {
  if (def.name === "downloads" && args.action === "read") return true;
  if (def.name === "click" && typeof args.repeat === "number" && args.repeat > 1) return true;
  return false;
}

/** 统一逐次审批/落盘审批理由（覆盖 saveApprovalRequired / inspect / write 三个分支）。 */
export function perCallApprovalReasonSpec(
  def: Pick<BrowserToolDef, "name" | "tier">,
  args: Record<string, unknown>,
  saveTarget?: ToolSaveTargetLike,
): string | undefined {
  if (
    (def.name === "navigate_page" || def.name === "new_page") &&
    typeof args.certificateFingerprint === "string" &&
    args.certificateFingerprint.trim()
  ) {
    return navigateApprovalReasonSpec(def, args);
  }
  if (def.name === "memory_snapshot" && args.mode === "heap") {
    return L(
      "完整 V8 堆快照导出（.heapsnapshot，含页面内存全部对象）必须经用户逐次审批",
      "Full V8 heap snapshot export (.heapsnapshot, containing all objects in page memory) requires per-call user approval",
    );
  }
  if (def.name === "downloads" && args.action === "read") {
    return L(
      "读取已完成下载文件内容（downloads read，上限 8 KB，敏感文本与 URL 自动脱敏，不回传绝对路径，发往当前引擎模型端点）需要用户审批（可按该来源域本会话授权）",
      "Reading completed downloaded file contents (downloads read, <= 8 KB cap, sensitive text and URLs redacted, no absolute path returned, sent to current engine model endpoint) requires user approval (can be granted per source origin for this session)",
    );
  }
  if (def.name === "get_storage" && args.values === true) {
    const storageName = storageLabel(parseStorageType(args.storageType));
    return L(
      `${storageName} 值读取必须经用户逐次审批`,
      `Reading ${storageName} values requires per-call user approval`,
    );
  }
  if (def.name === "click" && typeof args.repeat === "number" && args.repeat > 1) {
    return L(
      `连续重复点击（repeat=${args.repeat}）需要用户审批（可按该域本会话授权）`,
      `Repeated clicking (repeat=${args.repeat}) requires user approval (can be granted per origin for this session)`,
    );
  }
  if (def.name === "mock_route") {
    return mockRouteGateReason(args);
  }
  if (hasSavePathArg(def, args)) {
    if (def.name === "get_network") {
      if (!saveTarget || saveTarget.exists) {
        return saveTarget?.exists
          ? L(
              "将网络响应正文覆盖写入已有文件必须经用户逐次审批",
              "Overwriting an existing file with a network response body requires per-call user approval",
            )
          : L(
              "将网络响应正文写入本地文件（缺少目标快照）必须经用户逐次审批",
              "Writing a network response body to a local file (without a target snapshot) requires per-call user approval",
            );
      }
      if (!saveTarget.isolated) {
        return L(
          "读取该域 network 响应正文并新建工作区/下载目录文件需要用户审批（可按本会话该域+目录授权；覆盖已有文件仍须逐次审批）",
          "Reading network response bodies for this domain into a new workspace/downloads file requires user approval (can be granted per domain+directory for this session; overwriting existing files still requires per-call approval)",
        );
      }
      return L(
        "读取该域 network 响应正文并写入隔离目录需要用户审批（可按本会话该域授权）",
        "Reading network response bodies for this domain into the isolated directory requires user approval (can be granted per domain for this session)",
      );
    }
    if (!saveTarget) {
      return L(
        "保存文件到本地路径（缺少目标快照）必须经用户逐次审批",
        "Saving a file to a local path (without a target snapshot) requires per-call user approval",
      );
    }
    if (saveTarget.exists) {
      return L(
        "覆盖已存在的本地文件必须经用户逐次审批（auto/yolo 亦不得绕过）",
        "Overwriting an existing local file requires per-call user approval (not bypassed by auto/yolo)",
      );
    }
    if (
      def.name === "visual_compare" &&
      typeof args.baselinePath === "string" &&
      args.baselinePath.trim().length > 0
    ) {
      return L(
        "指定本地基线图（baselinePath）并写入 diff 文件需要逐次审批（auto/yolo 按权限档直通；不记忆会话授权）",
        "Saving a diff file with a local baselinePath requires per-call approval (allowed in auto/yolo modes; no session grant)",
      );
    }
    if (!saveTarget.isolated) {
      return L(
        "保存新文件到工作区/下载目录需要用户审批（auto/yolo 放行或可按本会话该目录授权；覆盖已有文件仍须逐次审批）",
        "Saving a new file to the workspace or downloads directory requires user approval (allowed in auto/yolo or via per-directory session grant; overwriting existing files still requires per-call approval)",
      );
    }
    return L(
      "保存文件到会话隔离目录需要用户审批（auto/yolo 放行或可按本会话授权）",
      "Saving a file to the isolated session directory requires user approval (allowed in auto/yolo or via session grant)",
    );
  }
  return undefined;
}

export function navigateApprovalReasonSpec(
  def: Pick<BrowserToolDef, "name">,
  args: Record<string, unknown>,
): string | undefined {
  if (
    (def.name !== "navigate_page" && def.name !== "new_page") ||
    typeof args.certificateFingerprint !== "string" ||
    !args.certificateFingerprint.trim()
  ) {
    return undefined;
  }
  let origin = "https://(invalid)";
  try {
    origin = new URL(String(args.url ?? "")).origin;
  } catch {
    /* 参数校验会在前置出口拒绝 */
  }
  return L(
    `临时信任 ${origin} 的自签证书指纹 ${args.certificateFingerprint.trim()} 需要用户审批（本次仅对当前页签生效，选择「本会话允许」可在本会话跨页签复用该 origin+指纹，不写全局设置）`,
    `Trusting self-signed certificate fingerprint ${args.certificateFingerprint.trim()} for ${origin} requires user approval (Allow once applies to this tab; Allow for session reuses this exact origin+fingerprint across tabs in this session without writing global settings)`,
  );
}
