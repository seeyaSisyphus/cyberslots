/**
 * browser use 工具参数预校验 —— 在 Chrome 启动前集中拒绝参数缺失/类型非法。
 *
 * 从 policy.ts 拆出，避免 schema/审批规则/摘要/脱敏与大段 switch 预校验混在同一文件。
 */

import { validateAuditArgs } from "./auditTool";
import { validateCoverageArgs } from "./coverageTool";
import { validateCssStylesArgs } from "./cssStylesTool";
import { validateGetIssuesArgs, validateMemorySnapshotArgs } from "./diagnosticsTool";
import { validateEmulateArgs } from "./emulateTool";
import { validateDragArgs, validateHandleDialogArgs, validateUploadFileArgs } from "./inputTools";
import {
  validateMockClearArgs,
  validateMockEnabledArgs,
  validateMockListArgs,
  validateMockRouteArgs,
} from "./mockRouteSpec";
import { validatePerfAnalyzeArgs, validatePerfStartArgs, validatePerfStopArgs } from "./performanceTool";
import { validateScreencastStartArgs, validateScreencastStopArgs } from "./screencastTool";
import { validateTakeScreenshotArgs } from "./screenshotTool";
import { validateStorageArgs } from "./storageArgs";
import { validateVisualCompareArgs } from "./visualCompareTool";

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

/**
 * 工具参数预校验（在 Chrome 启动前调用）：参数非法直接返回错误消息，
 * undefined 表示通过。
 */
export function validateArgs(
  def: { name: string },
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
