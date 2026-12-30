/**
 * browser use 工具参数预校验 —— 在 Chrome 启动前集中拒绝参数缺失/类型非法。
 *
 * 从 policy.ts 拆出，避免 schema/审批规则/摘要/脱敏与大段 switch 预校验混在同一文件。
 */

import {
  firstValidationError,
  normalizeAsciiWhitespace,
  optionalBooleanArg,
  optionalEnumArg,
  optionalFiniteNumberArg,
  optionalFiniteRangeArg,
  optionalIntRangeArg,
  optionalNonEmptyStringArg,
  validatePageIdFormat,
} from "./argValidation";
import { BUDGET } from "./budget";
import { SOURCE_FILTER_VALUES } from "./consoleSourceKind";
import { supportsInlineDialogActionSpec } from "./toolSpec";
import { validateClickButtonArg } from "./inputClickOptions";
import { validateMockClearArgs, validateMockEnabledArgs, validateMockListArgs, validateMockRouteArgs } from "./mockRouteSpec";
import { validateHistoryNavArgs, validateNavigatePageArgs, validateNewPageArgs, validateReloadArgs } from "./navArgs";
import { validateStorageArgs } from "./storageArgs";
import {
  validateAuditArgs,
  validateCoverageArgs,
  validateCssStylesArgs,
  validateDownloadsArgs,
  validateDragArgs,
  validateEmulateArgs,
  validateGetIssuesArgs,
  validateHandleDialogArgs,
  validateMemorySnapshotArgs,
  validatePerfAnalyzeArgs,
  validatePerfStartArgs,
  validatePerfStopArgs,
  validateScreencastStartArgs,
  validateScreencastStopArgs,
  validateTakeScreenshotArgs,
  validateUploadFileArgs,
  validateVerifyPageArgs,
  validateVisualCompareArgs,
} from "./toolArgSpecs";
import { L } from "../i18n";
import {
  CONSOLE_PROJECTABLE_FIELD_SET,
  DEBUG_MAX_BODY_BYTES,
  DEBUG_MAX_CURSOR_CHARS,
  DEBUG_MAX_FIELDS,
  DEBUG_MIN_BODY_BYTES,
  NETWORK_PROJECTABLE_FIELD_SET,
} from "../util/debugWindowProjection";

const DELEGATED_VALIDATORS: Readonly<
  Record<string, (args: Record<string, unknown>) => string | undefined>
> = {
  navigate_page: validateNavigatePageArgs,
  reload: validateReloadArgs,
  go_back: (args) => validateHistoryNavArgs("go_back", args),
  go_forward: (args) => validateHistoryNavArgs("go_forward", args),
  new_page: validateNewPageArgs,
  verify_page: validateVerifyPageArgs,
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
  downloads: validateDownloadsArgs,
  get_storage: validateStorageArgs,
};

/**
 * 工具参数预校验（在 Chrome 启动前调用）：参数非法直接返回错误消息，
 * undefined 表示通过。
 */
export function validateArgs(
  def: { name: string; inputSchema?: Record<string, unknown> },
  args: Record<string, unknown>,
): string | undefined {
  if (args.dialogAction !== undefined || args.dialogPromptText !== undefined) {
    if (!supportsInlineDialogActionSpec(def.name)) {
      return L(
        `${def.name} 不支持 dialogAction / dialogPromptText 参数`,
        `${def.name} does not support dialogAction / dialogPromptText`,
      );
    }
    if (
      args.dialogAction !== undefined &&
      args.dialogAction !== "accept" &&
      args.dialogAction !== "dismiss"
    ) {
      return L(
        `${def.name} 的 dialogAction 需为 accept 或 dismiss`,
        `${def.name} dialogAction must be 'accept' or 'dismiss'`,
      );
    }
    if (args.dialogPromptText !== undefined && typeof args.dialogPromptText !== "string") {
      return L(
        `${def.name} 的 dialogPromptText 需为字符串`,
        `${def.name} dialogPromptText must be a string`,
      );
    }
  }
  if (
    args.pageId !== undefined &&
    !["select_page", "show_page", "close_page"].includes(def.name)
  ) {
    const pageIdErr = validatePageIdFormat(def.name, args.pageId);
    if (pageIdErr) return pageIdErr;
  }
  const schemaProps = (def.inputSchema?.properties ?? {}) as Record<string, { type?: unknown }>;
  for (const [key, prop] of Object.entries(schemaProps)) {
    const needsBoolean = prop.type === "boolean" || key === "includeSnapshot";
    if (!needsBoolean || args[key] === undefined || typeof args[key] === "boolean") continue;
    if (key === "includeSnapshot" && args[key] === "diff") continue;
    return L(
      `${def.name} 的 ${key} 需要布尔值${key === "includeSnapshot" ? "或 'diff'" : ""}`,
      `${def.name} ${key} must be a boolean${key === "includeSnapshot" ? " or 'diff'" : ""}`,
    );
  }
  const delegated = DELEGATED_VALIDATORS[def.name];
  if (delegated) return delegated(args);
  switch (def.name) {
    case "find": {
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) return L("find 需要 query 参数", "find requires query");
      return undefined;
    }
    case "extract_content":
      return undefined;
    case "click":
    case "fill": {
      const hasUid = typeof args.uid === "number";
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      if (!hasUid && !hasSelector) {
        return L(`${def.name} 需要 uid 或 selector 参数`, `${def.name} requires uid or selector`);
      }
      if (def.name === "fill") {
        return firstValidationError(
          optionalBooleanArg("fill", "trusted", args.trusted),
          optionalIntRangeArg("fill", "dropdownWaitMs", args.dropdownWaitMs, 100, 15_000),
        );
      }
      return validateClickButtonArg("click", args);
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      if (!fields.length) return L("fill_form 需要非空 fields 数组", "fill_form requires a non-empty fields array");
      const topErr = firstValidationError(
        optionalBooleanArg("fill_form", "trusted", args.trusted),
        optionalIntRangeArg("fill_form", "dropdownWaitMs", args.dropdownWaitMs, 100, 15_000),
      );
      if (topErr) return topErr;
      for (const f of fields) {
        if (f && typeof f === "object" && (f as Record<string, unknown>).trusted !== undefined) {
          const fErr = optionalBooleanArg("fill_form.fields[]", "trusted", (f as Record<string, unknown>).trusted);
          if (fErr) return fErr;
        }
      }
      return undefined;
    }
    case "list_pages":
      return optionalEnumArg("list_pages", "owner", args.owner, ["agent", "user", "all"]);
    case "select_page":
    case "show_page":
    case "close_page": {
      const pageId = args.pageId;
      if (typeof pageId !== "string" || !pageId.trim()) {
        return L(
          def.name + " 需要 pageId 参数（先 list_pages 获取；index 已移除）",
          `${def.name} requires pageId (call list_pages first; index was removed)`,
        );
      }
      return validatePageIdFormat(def.name, pageId);
    }
    case "set_viewport": {
      if (
        typeof args.width !== "number" || !Number.isFinite(args.width) || args.width < 1 || args.width > 4096 ||
        typeof args.height !== "number" || !Number.isFinite(args.height) || args.height < 1 || args.height > 4096
      ) {
        return L("set_viewport 需要有效 width/height（1-4096）", "set_viewport requires valid width/height (1-4096)");
      }
      return firstValidationError(
        optionalFiniteRangeArg("set_viewport", "deviceScaleFactor", args.deviceScaleFactor, 0.25, 4),
        optionalBooleanArg("set_viewport", "mobile", args.mobile),
      );
    }
    case "wait_for": {
      const hasText = typeof args.text === "string" && normalizeAsciiWhitespace(args.text).length > 0;
      const hasSelector =
        typeof args.selector === "string" && args.selector.trim().length > 0;
      if (!hasText && !hasSelector)
        return L("wait_for 需要 text 或 selector 参数", "wait_for requires text or selector");
      const optErr = firstValidationError(
        optionalEnumArg("wait_for", "state", args.state, [
          "attached",
          "visible",
          "hidden",
          "detached",
          "stable",
        ]),
        optionalFiniteRangeArg("wait_for", "timeoutMs", args.timeoutMs, 1, 120_000),
      );
      if (optErr) return optErr;
      if (hasText && !hasSelector && args.state === "stable") {
        return L(
          "wait_for 的 state=\"stable\" 仅支持 selector 模式，text 模式请使用 visible 或 hidden",
          "wait_for state=\"stable\" is only supported with selector; use visible or hidden with text",
        );
      }
      return undefined;
    }
    case "snapshot": {
      if (args.target !== undefined && args.selector !== undefined) {
        return L("snapshot 的 target 与 selector 不能同时使用", "snapshot target and selector cannot be used together");
      }
      return firstValidationError(
        optionalBooleanArg("snapshot", "boxes", args.boxes),
        optionalBooleanArg("snapshot", "interestingOnly", args.interestingOnly),
        optionalBooleanArg("snapshot", "includeValues", args.includeValues),
        optionalIntRangeArg("snapshot", "depth", args.depth, 0),
        optionalIntRangeArg("snapshot", "offset", args.offset, 0),
        optionalIntRangeArg(
          "snapshot",
          "maxChars",
          args.maxChars,
          BUDGET.snapshotMaxCharsMin,
          BUDGET.snapshotMaxCharsCeiling,
        ),
        optionalNonEmptyStringArg("snapshot", "selector", args.selector),
        args.target !== undefined && (typeof args.target !== "number" || !Number.isInteger(args.target) || args.target < 1)
          ? L("snapshot 的 target 需要正整数 uid", "snapshot target must be a positive integer uid")
          : undefined,
      );
    }
    case "click_at": {
      const hasSelector = typeof args.selector === "string" && args.selector.trim().length > 0;
      const hasCoord =
        typeof args.x === "number" && Number.isFinite(args.x) &&
        typeof args.y === "number" && Number.isFinite(args.y);
      if ((args.offsetX !== undefined || args.offsetY !== undefined) && !hasSelector) {
        return L("click_at 的 offsetX/offsetY 需要配合 selector 使用", "click_at offsetX/offsetY requires selector");
      }
      const numErr = firstValidationError(
        optionalFiniteNumberArg("click_at", "offsetX", args.offsetX),
        optionalFiniteNumberArg("click_at", "offsetY", args.offsetY),
        optionalNonEmptyStringArg("click_at", "expectSelector", args.expectSelector),
        validateClickButtonArg("click_at", args),
      );
      if (numErr) return numErr;
      if (!hasSelector && !hasCoord) {
        return L("click_at 需要有效的 x/y 坐标或 selector 参数", "click_at requires valid x/y coordinates or selector");
      }
      return undefined;
    }
    case "clear_console": {
      return optionalEnumArg("clear_console", "target", args.target, ["console", "network", "all"]);
    }
    case "hover": {
      const hasUid = typeof args.uid === "number";
      const hasSelector =
        typeof args.selector === "string" && args.selector.length > 0;
      const hasCoord = typeof args.x === "number" && Number.isFinite(args.x) && typeof args.y === "number" && Number.isFinite(args.y);
      if ((args.offsetX !== undefined || args.offsetY !== undefined) && !hasSelector) {
        return L("hover 的 offsetX/offsetY 需要配合 selector 使用", "hover offsetX/offsetY requires selector");
      }
      const numErr = firstValidationError(
        optionalFiniteNumberArg("hover", "offsetX", args.offsetX),
        optionalFiniteNumberArg("hover", "offsetY", args.offsetY),
        optionalIntRangeArg("hover", "waitMs", args.waitMs, 0, 5000),
      );
      if (numErr) return numErr;
      if (!hasUid && !hasSelector && !hasCoord)
        return L("hover 需要 uid、selector 或 x/y 之一", "hover requires uid, selector, or x/y");
      return undefined;
    }
    case "get_console_errors":
    case "get_network_errors": {
      const err = firstValidationError(
        optionalFiniteNumberArg(def.name, "since", args.since),
        optionalBooleanArg(def.name, "clear", args.clear),
        optionalEnumArg(def.name, "source", args.source, SOURCE_FILTER_VALUES),
        optionalBooleanArg(def.name, "includePreviousDocument", args.includePreviousDocument),
        def.name === "get_network_errors"
          ? optionalNonEmptyStringArg(def.name, "urlPattern", args.urlPattern)
          : undefined,
      );
      if (err) return err;
      if (def.name === "get_network_errors" && args.methodExclude !== undefined) {
        if (
          !Array.isArray(args.methodExclude) ||
          args.methodExclude.some((m) => typeof m !== "string" || !m.trim())
        ) {
          return L(
            "get_network_errors 的 methodExclude 需要非空字符串数组",
            "get_network_errors methodExclude must be an array of non-empty strings",
          );
        }
      }
      return undefined;
    }
    case "get_console":
    case "get_network": {
      const baseErr = firstValidationError(
        optionalIntRangeArg(def.name, "limit", args.limit, 1),
        optionalFiniteNumberArg(def.name, "since", args.since),
        optionalBooleanArg(def.name, "clear", args.clear),
        def.name === "get_console"
          ? optionalEnumArg("get_console", "level", args.level, ["log", "info", "warn", "error", "debug"])
          : optionalBooleanArg("get_network", "includeBody", args.includeBody),
        def.name === "get_console"
          ? optionalBooleanArg("get_console", "resolveSourceMaps", args.resolveSourceMaps)
          : optionalNonEmptyStringArg("get_network", "urlPattern", args.urlPattern),
        def.name === "get_network"
          ? optionalBooleanArg("get_network", "includeShape", args.includeShape)
          : undefined,
        def.name === "get_network"
          ? optionalNonEmptyStringArg("get_network", "requestId", args.requestId)
          : undefined,
        optionalEnumArg(def.name, "source", args.source, SOURCE_FILTER_VALUES),
        optionalBooleanArg(def.name, "includePreviousDocument", args.includePreviousDocument),
        optionalNonEmptyStringArg(def.name, "cursor", args.cursor),
        def.name === "get_network"
          ? optionalIntRangeArg(
              "get_network",
              "maxBodyBytes",
              args.maxBodyBytes,
              DEBUG_MIN_BODY_BYTES,
              DEBUG_MAX_BODY_BYTES,
            )
          : undefined,
      );
      if (baseErr) return baseErr;
      if (typeof args.cursor === "string" && args.cursor.length > DEBUG_MAX_CURSOR_CHARS) {
        return L(
          `${def.name} 的 cursor 长度不能超过 ${DEBUG_MAX_CURSOR_CHARS}`,
          `${def.name} cursor length must not exceed ${DEBUG_MAX_CURSOR_CHARS}`,
        );
      }
      if (args.fields !== undefined) {
        const whitelist =
          def.name === "get_console"
            ? CONSOLE_PROJECTABLE_FIELD_SET
            : NETWORK_PROJECTABLE_FIELD_SET;
        if (
          !Array.isArray(args.fields) ||
          args.fields.length === 0 ||
          args.fields.length > DEBUG_MAX_FIELDS ||
          args.fields.some((f) => typeof f !== "string" || !whitelist.has(f.trim()))
        ) {
          return L(
            `${def.name} 的 fields 需为非空白名单字段名数组（最多 ${DEBUG_MAX_FIELDS} 项）`,
            `${def.name} fields must be a non-empty array of whitelisted field names (max ${DEBUG_MAX_FIELDS})`,
          );
        }
      }
      if (def.name === "get_network" && args.responseFilePath !== undefined) {
        if (typeof args.responseFilePath !== "string" || !args.responseFilePath.trim() || args.responseFilePath.includes("\0")) {
          return L("get_network 的 responseFilePath 需为合法非空路径字符串", "get_network responseFilePath must be a valid non-empty string");
        }
        if (typeof args.requestId !== "string" || !args.requestId.trim()) {
          return L("get_network 使用 responseFilePath 时必须同时传 requestId", "get_network responseFilePath requires requestId");
        }
      }
      if (def.name === "get_network" && args.resourceTypes !== undefined) {
        if (
          !Array.isArray(args.resourceTypes) ||
          args.resourceTypes.length === 0 ||
          args.resourceTypes.some((t) => typeof t !== "string" || !t.trim())
        ) {
          return L("get_network 的 resourceTypes 需要非空字符串数组", "get_network resourceTypes must be a non-empty string array");
        }
      }
      return undefined;
    }
    case "evaluate_script": {
      if (args.mode !== undefined && args.mode !== "dom-probe") return L("evaluate_script 的 mode 仅支持 dom-probe", "evaluate_script mode only supports 'dom-probe'");
      const hasInitAction = args.initScriptAction !== undefined;
      if (hasInitAction) {
        const initErr = firstValidationError(
          optionalEnumArg("evaluate_script", "initScriptAction", args.initScriptAction, ["add", "remove", "list"]),
          optionalEnumArg("evaluate_script", "initScriptScope", args.initScriptScope, ["page", "session"]),
          optionalNonEmptyStringArg("evaluate_script", "initScriptId", args.initScriptId),
          optionalNonEmptyStringArg("evaluate_script", "initScriptSource", args.initScriptSource),
        );
        if (initErr) return initErr;
        if (args.initScriptAction === "add" && (typeof args.initScriptSource !== "string" || !args.initScriptSource.trim())) {
          return L("evaluate_script 的 initScriptAction='add' 需要非空 initScriptSource", "evaluate_script initScriptAction='add' requires non-empty initScriptSource");
        }
        if (args.initScriptAction === "remove" && (typeof args.initScriptId !== "string" || !args.initScriptId.trim())) {
          return L("evaluate_script 的 initScriptAction='remove' 需要非空 initScriptId", "evaluate_script initScriptAction='remove' requires non-empty initScriptId");
        }
        return undefined;
      }
      if (args.saveToFile !== undefined) {
        if (typeof args.saveToFile === "string") {
          if (!args.saveToFile.trim() || args.saveToFile.includes("\0")) {
            return L(
              "evaluate_script 的 saveToFile 路径需为非空合法字符串",
              "evaluate_script saveToFile path must be a valid non-empty string",
            );
          }
        } else if (typeof args.saveToFile !== "boolean") {
          return L(
            "evaluate_script 的 saveToFile 需为布尔值或非空路径字符串",
            "evaluate_script saveToFile must be a boolean or a non-empty path string",
          );
        }
      }
      const hasScript = typeof args.script === "string" && args.script.trim().length > 0;
      const hasScriptPath = typeof args.scriptPath === "string" && args.scriptPath.trim().length > 0;
      if (args.mode === undefined && !hasScript && !hasScriptPath) {
        return L("evaluate_script 需要 script、scriptPath，或 mode='dom-probe'", "evaluate_script requires script, scriptPath, or mode='dom-probe'");
      }
      if (hasScript && hasScriptPath) {
        return L("evaluate_script 的 script 与 scriptPath 不能同时提供", "evaluate_script cannot combine script and scriptPath");
      }
      if (args.mode === "dom-probe" && (hasScript || hasScriptPath)) return L("mode='dom-probe' 不能与自定义 script 同时提供", "mode='dom-probe' cannot be combined with a custom script");
      if (args.mode === "dom-probe" && args.args !== undefined) return L("mode='dom-probe' 不支持 args 参数", "mode='dom-probe' does not support args");
      if (args.mode === "dom-probe" && args.frameSelector !== undefined) return L("mode='dom-probe' 暂不支持 frameSelector 参数", "mode='dom-probe' does not support frameSelector");
      const evalOptErr = firstValidationError(
        optionalBooleanArg("evaluate_script", "allowNavigation", args.allowNavigation),
        optionalIntRangeArg("evaluate_script", "timeoutMs", args.timeoutMs, 1000, 120_000),
        optionalNonEmptyStringArg("evaluate_script", "frameSelector", args.frameSelector),
        optionalEnumArg("evaluate_script", "afterNavigate", args.afterNavigate, ["return", "wait"]),
        optionalIntRangeArg("evaluate_script", "resultOffset", args.resultOffset, 0, 10_000_000),
        optionalIntRangeArg("evaluate_script", "resultLimit", args.resultLimit, 1, 16_000),
      );
      if (evalOptErr) return evalOptErr;
      if (args.args !== undefined) {
        if (!Array.isArray(args.args)) {
          return L("evaluate_script 的 args 需要数组", "evaluate_script args must be an array");
        }
        const hasFrameSel = typeof args.frameSelector === "string" && args.frameSelector.trim().length > 0;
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
            return L(
              "evaluate_script 的 args 元素仅允许原始值（string/number/boolean/null）或 { uid: 正整数 }",
              "evaluate_script args items must be primitives (string/number/boolean/null) or { uid: positive integer }",
            );
          }
          if (hasFrameSel && validUidObj) {
            return L(
              "evaluate_script 使用 frameSelector 时，args 不能包含跨文档 { uid }",
              "evaluate_script args cannot contain { uid } when frameSelector is set",
            );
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
      const dirErr = optionalEnumArg("scroll_page", "direction", args.direction, ["up", "down", "left", "right"]);
      if (dirErr) return dirErr;
      if (args.amount !== undefined && (typeof args.amount !== "number" || !Number.isFinite(args.amount) || args.amount <= 0 || args.amount > 100_000)) {
        return L("scroll_page 的 amount 需为 0-100000 之间的正数", "scroll_page amount must be positive and at most 100000");
      }
      const trustedErr = optionalBooleanArg("scroll_page", "trusted", args.trusted);
      if (trustedErr) return trustedErr;
      return optionalNonEmptyStringArg("scroll_page", "selector", args.selector);
    }
    case "press_key":
    case "scroll_to_text": {
      const key = def.name === "press_key" ? "keys" : "text";
      if (typeof args[key] !== "string" || !String(args[key]).length)
        return L(def.name + " 需要 " + key + " 参数", `${def.name} requires ${key}`);
      return undefined;
    }
    default:
      return undefined;
  }
}
