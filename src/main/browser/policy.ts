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

import type { PermissionMode } from "@shared/types";
import {
  GrantMemory,
  GRANT_MEMORY_MAX,
  createBrowserDecideGate,
  grantKey,
  hostMatchesWhitelist,
  isAutoApproveMode,
} from "../infra/approvalGate";
// 展示基名单一真源（契约 185）：审批卡里的 upload basename 不得手写 split/pop。
import { pathBaseName } from "@shared/remote";
import { cutText, truncate } from "@shared/text";
import {
  CORE_INLINE_TOOL_DEFS,
  formatTarget,
  summarizeCoreToolArgs,
  type BrowserToolDef,
} from "./policyCoreSchemas";
export type { BrowserToolDef } from "./policyCoreSchemas";
import {
  GET_CSS_STYLES_TOOL_DEF,
  summarizeCssStylesArgs,
} from "./cssStylesTool";
import {
  EMULATE_TOOL_DEF,
  summarizeEmulateArgs,
} from "./emulateTool";
import {
  DRAG_TOOL_DEF,
  HANDLE_DIALOG_TOOL_DEF,
  summarizeDragArgs,
  summarizeHandleDialogArgs,
} from "./inputTools";
import {
  summarizeTakeScreenshotArgs,
} from "./screenshotTool";
import {
  SCREENCAST_START_TOOL_DEF,
  SCREENCAST_STOP_TOOL_DEF,
  summarizeScreencastArgs,
} from "./screencastTool";
import {
  PERFORMANCE_ANALYZE_INSIGHT_TOOL_DEF,
  PERFORMANCE_START_TRACE_TOOL_DEF,
  PERFORMANCE_STOP_TRACE_TOOL_DEF,
  summarizePerfArgs,
} from "./performanceTool";
import {
  AUDIT_PAGE_TOOL_DEF,
  summarizeAuditArgs,
} from "./auditTool";
import {
  VERIFY_PAGE_TOOL_DEF,
  summarizeVerifyPageArgs,
} from "./verifyTool";
import {
  GET_ISSUES_TOOL_DEF,
  MEMORY_SNAPSHOT_TOOL_DEF,
  summarizeMemoryArgs,
} from "./diagnosticsTool";
import {
  CODE_COVERAGE_TOOL_DEF,
  summarizeCoverageArgs,
} from "./coverageTool";
import { parseStorageType, storageLabel, summarizeStorageArgs } from "./storageArgs";
import {
  summarizeNavigatePageArgs,
  summarizeNewPageArgs,
  summarizeReloadArgs,
} from "./navArgs";
import {
  mockRouteRequiresApprovalAnyTier,
  mockRouteGateReason,
  summarizeMockRouteArgs,
} from "./mockRouteSpec";

// 审批闸口原语与文本截断的实现已下沉（GrantMemory / GRANT_MEMORY_MAX /
// isAutoApproveMode → main/infra/approvalGate，truncate → @shared/text），
// 本文件保留同名 re-export，既有导入点（BrowserService 的 20 处调用）零改动。
import { BUDGET } from "./budget";
import { L } from "../i18n";

export { BUDGET, GrantMemory, GRANT_MEMORY_MAX, cutText, isAutoApproveMode, truncate };
// URL 策略在 main/util/urlRedact；行内敏感值掩码在 @shared/sensitiveText。
export { maskSensitiveInlineText } from '@shared/sensitiveText';
export { redactTextUrls, redactUrlForTool, stripUrlSensitive } from '../util/urlRedact';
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

// ---------------------------------------------------------- 工具清单

export const BROWSER_TOOLS: BrowserToolDef[] = [
  ...CORE_INLINE_TOOL_DEFS,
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
  VERIFY_PAGE_TOOL_DEF,
  GET_ISSUES_TOOL_DEF,
  MEMORY_SNAPSHOT_TOOL_DEF,
  CODE_COVERAGE_TOOL_DEF,
];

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
  visual_compare: (a) => {
    const baseline = typeof a.baselinePath === "string" ? pathBaseName(a.baselinePath) : L("(无基线)", "(no baseline)");
    const diff = typeof a.filePath === "string" && a.filePath.trim() ? `, diff=${pathBaseName(a.filePath)}` : "";
    const diffZh = typeof a.filePath === "string" && a.filePath.trim() ? `，diff=${pathBaseName(a.filePath)}` : "";
    return L(`视觉基线比较（${baseline}${diffZh}）`, `Visual compare (${baseline}${diff})`);
  },
};

export function toolDef(name: string): BrowserToolDef | undefined {
  return BROWSER_TOOLS.find((t) => t.name === name);
}

// 参数预校验已拆分至 policyValidation.ts，敏感字段与数据脱敏已拆分至 policyRedaction.ts，
// 本文件顶部保留同名 re-export。

// ---------------------------------------------------------- 域名白名单
// hostMatchesWhitelist 实现已统一收口至 ../infra/approvalGate，以下同名 re-export。
export { hostMatchesWhitelist };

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
export const decideGate = createBrowserDecideGate<BrowserToolDef>({
  requiresPerCallApproval,
  mockRouteGateReason,
  storageLabel,
  parseStorageType,
});

// grantKey 实现已统一收口至 ../infra/approvalGate，此处保留同名 re-export。
export { grantKey };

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
  return summarizeCoreToolArgs(tool, args) ?? tool;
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
