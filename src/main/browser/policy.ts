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
import { GrantMemory, GRANT_MEMORY_MAX, isAutoApproveMode } from "../infra/approvalGate";
// 展示基名单一真源（契约 185）：审批卡里的 upload basename 不得手写 split/pop。
import { pathBaseName } from "@shared/remote";
import { maskSensitiveInlineText } from '@shared/sensitiveText';
import { redactTextUrls, redactUrlForTool, stripUrlSensitive } from '../util/urlRedact';
import { cutText, truncate } from "@shared/text";
import {
  CORE_INLINE_TOOL_DEFS,
  formatTarget,
  summarizeCoreToolArgs,
  validateCoreToolArgs,
  type BrowserToolDef,
} from "./policyCoreSchemas";
export type { BrowserToolDef } from "./policyCoreSchemas";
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
  VERIFY_PAGE_TOOL_DEF,
  summarizeVerifyPageArgs,
  validateVerifyPageArgs,
} from "./verifyTool";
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
  summarizeNavigatePageArgs,
  summarizeNewPageArgs,
  summarizeReloadArgs,
  validateNavigatePageArgs,
  validateNewPageArgs,
  validateReloadArgs,
} from "./navArgs";
import {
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

const DELEGATED_VALIDATORS: Readonly<
  Record<string, (args: Record<string, unknown>) => string | undefined>
> = {
  navigate_page: validateNavigatePageArgs,
  reload: validateReloadArgs,
  new_page: validateNewPageArgs,
  mock_route: validateMockRouteArgs,
  list_mocks: validateMockListArgs,
  set_mock_enabled: validateMockEnabledArgs,
  clear_mocks: validateMockClearArgs,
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
  verify_page: validateVerifyPageArgs,
  get_issues: validateGetIssuesArgs,
  memory_snapshot: validateMemorySnapshotArgs,
  code_coverage: validateCoverageArgs,
  get_storage: validateStorageArgs,
};

const DELEGATED_SUMMARIZERS: Readonly<
  Record<string, (args: Record<string, unknown>) => string>
> = {
  navigate_page: summarizeNavigatePageArgs,
  reload: summarizeReloadArgs,
  new_page: summarizeNewPageArgs,
  mock_route: summarizeMockRouteArgs,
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
  verify_page: (a) => summarizeVerifyPageArgs(a),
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
  return validateCoreToolArgs(def, args);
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
    const hasHtml = typeof args.html === "string" && args.html.trim().length > 0;
    if (!hasHtml && /^about:blank$/i.test(url)) return { decision: "allow" };
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      /* 非法 URL 按白名单外处理 → 审批 */
    }
    if (!hasHtml && host && hostMatchesWhitelist(host, navWhitelist))
      return { decision: "allow" };
    // yolo 全放行；auto 白名单外放行（与 write 同口径）；plan 期间不直通。
    if (autoMode) return { decision: "allow" };
    return {
      decision: "approve",
      reason:
        hasHtml || /^data:text\/html/i.test(url)
          ? "注入静态 HTML / data: 页面需要用户审批"
          : host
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
  const rawPath = typeof args.path === "string" ? args.path : "";
  const name = rawPath ? pathBaseName(rawPath) : "(无路径)";
  return `上传文件 ${name}（${rawPath.length} 字符路径）→ ${formatTarget(args)}`;
}
