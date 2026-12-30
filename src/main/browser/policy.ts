/**
 * browser use 工具策略门面 —— 零 L3 value-import、零 electron/playwright 依赖（vitest 直测）。
 *
 * 静态声明已收口至 `toolDefs/`，参数校验与摘要收口至 `toolArgSpecs/`，
 * 动态分级/写判定/落盘授权与审批闸口收口至 `toolSpec.ts` + `policyGate.ts`（反向注入 D17 `infra/approvalGate.ts`）。
 * 本文件保留完整对外导出面，兼容既有门禁与测试导入。
 */

import { pathBaseName } from "@shared/remote";
import { cutText, truncate } from "@shared/text";
import {
  GrantMemory,
  GRANT_MEMORY_MAX,
  certificateGrantKey,
  hostMatchesWhitelist,
  isAutoApproveMode,
  type SaveTargetLike,
} from "../infra/approvalGate";
import { L } from "../i18n";
import { BUDGET } from "./budget";
import { summarizeMockRouteArgs } from "./mockRouteSpec";
import {
  summarizeNavigatePageArgs,
  summarizeNewPageArgs,
  summarizeReloadArgs,
} from "./navArgs";
import {
  approvalPageChangedText,
  buildBrowserApprovalPolicy,
  decideGate,
  grantKey,
  isDevtoolsWhitelisted,
  requiresPerCallApproval,
  type BrowserApprovalOption,
  type BrowserApprovalPolicy,
  type GateDecision,
} from "./policyGate";
import { summarizeStorageArgs } from "./storageArgs";
import {
  formatTarget,
  summarizeAuditArgs,
  summarizeCoreToolArgs,
  summarizeCoverageArgs,
  summarizeCssStylesArgs,
  summarizeDragArgs,
  summarizeEmulateArgs,
  summarizeHandleDialogArgs,
  summarizeMemoryArgs,
  summarizePerfArgs,
  summarizeScreencastArgs,
  summarizeTakeScreenshotArgs,
  summarizeVerifyPageArgs,
  summarizeVisualCompareArgs,
} from "./toolArgSpecs";
import type { BrowserToolDef } from "./toolDefs";
import {
  BROWSER_TOOL_DEFS,
  effectiveTier,
  hasSavePathArg,
  toolDefFromSpec,
} from "./toolSpec";

export type { BrowserApprovalOption, BrowserApprovalPolicy, BrowserToolDef, GateDecision, SaveTargetLike };
export {
  BUDGET,
  GrantMemory,
  GRANT_MEMORY_MAX,
  approvalPageChangedText,
  buildBrowserApprovalPolicy,
  certificateGrantKey,
  cutText,
  decideGate,
  effectiveTier,
  grantKey,
  hasSavePathArg,
  hostMatchesWhitelist,
  isAutoApproveMode,
  isDevtoolsWhitelisted,
  requiresPerCallApproval,
  truncate,
};
export { maskSensitiveInlineText } from "@shared/sensitiveText";
export { redactTextUrls, redactUrlForTool, stripUrlSensitive } from "../util/urlRedact";
export {
  isSensitiveHeaderName,
  isSensitiveStorageKey,
  isSensitiveTarget,
  maskSensitiveStorageValue,
  redactErrorEntry,
  redactHeaders,
  redactPostDataLike,
} from "./policyRedaction";
export { validateArgs } from "./policyValidation";

// ---------------------------------------------------------- 工具清单（单一真源：toolSpec / toolDefs）

export const BROWSER_TOOLS: BrowserToolDef[] = BROWSER_TOOL_DEFS;

const DELEGATED_SUMMARIZERS: Readonly<
  Record<string, (args: Record<string, unknown>) => string>
> = {
  navigate_page: summarizeNavigatePageArgs,
  reload: summarizeReloadArgs,
  new_page: summarizeNewPageArgs,
  mock_route: summarizeMockRouteArgs,
  get_css_styles: (a) => {
    const s = summarizeCssStylesArgs(a);
    return L(`获取样式 ${s}`, `Get styles ${s}`);
  },
  emulate: (a) => {
    const s = summarizeEmulateArgs(a);
    return L(`仿真设置 ${s}`, `Emulate ${s}`);
  },
  drag: (a) => {
    const s = summarizeDragArgs(a);
    return L(`拖拽 ${s}`, `Drag ${s}`);
  },
  handle_dialog: (a) => {
    const s = summarizeHandleDialogArgs(a);
    return L(`处理对话框 ${s}`, `Handle dialog ${s}`);
  },
  screencast_start: (a) => summarizeScreencastArgs("screencast_start", a),
  screencast_stop: (a) => summarizeScreencastArgs("screencast_stop", a),
  performance_start_trace: (a) => summarizePerfArgs("performance_start_trace", a),
  performance_stop_trace: (a) => summarizePerfArgs("performance_stop_trace", a),
  performance_analyze_insight: (a) => summarizePerfArgs("performance_analyze_insight", a),
  audit_page: (a) => summarizeAuditArgs(a),
  verify_page: (a) => summarizeVerifyPageArgs(a),
  get_issues: () => L("读取 CDP Audits 问题", "Read CDP Audits issues"),
  memory_snapshot: (a) => summarizeMemoryArgs(a),
  code_coverage: (a) => summarizeCoverageArgs(a),
  get_storage: (a) => summarizeStorageArgs(a),
  take_screenshot: (a) => {
    const extra = summarizeTakeScreenshotArgs(a);
    return extra
      ? L(`截图（${extra}）`, `Screenshot (${extra})`)
      : L("截图（jpeg 压缩）", "Screenshot (jpeg compressed)");
  },
  visual_compare: (a) => summarizeVisualCompareArgs(a),
};

export function toolDef(name: string): BrowserToolDef | undefined {
  return toolDefFromSpec(name);
}

// ---------------------------------------------------------- 摘要（审计面 / 审批面）

/** 动作的人类可读摘要（审计面：日志/面板/动作历史，正文不落盘）。 */
export function summarizeArgs(
  tool: string,
  args: Record<string, unknown>,
): string {
  const delegated = DELEGATED_SUMMARIZERS[tool];
  if (delegated) return delegated(args);
  return summarizeCoreToolArgs(tool, args) ?? tool;
}

/** 审批面摘要（与 summarizeArgs 同源，补充 upload_file basename 及落盘位置/覆写触发标注）。 */
export function approvalSummary(
  tool: string,
  args: Record<string, unknown>,
  saveTarget?: SaveTargetLike,
): string {
  if (tool === "upload_file") {
    if (args.clear === true) {
      return L(
        `清空上传文件 → ${formatTarget(args)}`,
        `Clear uploaded files -> ${formatTarget(args)}`,
      );
    }
    if (typeof args.contentBase64 === "string") {
      const inlineName = typeof args.fileName === "string" && args.fileName ? pathBaseName(args.fileName) : L("(无文件名)", "(no fileName)");
      return L(
        `上传内联文件 ${inlineName}（${args.contentBase64.length} base64 字符）→ ${formatTarget(args)}`,
        `Upload inline file ${inlineName} (${args.contentBase64.length} base64 chars) -> ${formatTarget(args)}`,
      );
    }
    const rawPath = typeof args.path === "string" ? args.path : "";
    const name = rawPath ? pathBaseName(rawPath) : L("(无路径)", "(no path)");
    return L(
      `上传文件 ${name}（${rawPath.length} 字符路径）→ ${formatTarget(args)}`,
      `Upload file ${name} (${rawPath.length}-char path) -> ${formatTarget(args)}`,
    );
  }
  const base = summarizeArgs(tool, args);
  if (!hasSavePathArg({ name: tool }, args)) return base;
  const saveBadge = saveTarget?.exists
    ? L(" [覆盖已有文件]", " [overwrite existing file]")
    : saveTarget?.rootKind === "downloads"
      ? L(" [写入下载目录]", " [write to downloads]")
      : saveTarget?.isolated
        ? L(" [写入隔离目录]", " [write to isolated dir]")
        : saveTarget
          ? L(" [写入工作区]", " [write to workspace]")
          : L(" [写入本地文件]", " [write to local file]");
  return `${base}${saveBadge}`;
}
