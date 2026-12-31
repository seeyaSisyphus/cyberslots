/**
 * 工具结果叶子（toolResult）—— 浏览器工具统一回执形状的**唯一真源**（L0 纯叶子，契约 448）。
 *
 * 抽出的动机（契约 202）：`PageToolResult` / `textResult` 此前定义在 pageTools.ts（28KB
 * 编排模块）里，而数据类叶子（consoleTool / networkTool / storageTool / mockTools）
 * 只是为了拿这一个形状与一个工厂函数就得反向 import 编排模块。BrowserService 里还并存
 * 一份同形的本地 `ToolResult` 定义。本模块把它们收成一处：
 *
 * - 零运行时平台/FS 依赖（不 import electron / playwright / node:fs / ArtifactBroker / policy / logger）；
 * - 严禁 re-export L1 模块（物理断 D7 环，由 scripts/browser-arch-guard.mjs 静态守卫）；
 * - 只导出 MCP content 形状与基础工厂，任何工具叶子都可以安全依赖。
 *
 * 依赖方向：ArtifactBroker / pageTools / BrowserService / 各工具叶子 → toolResult（禁止反向）。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";

/** MCP 工具调用结果（MCP content 数组形状，脚本侧原样透传）。 */
export interface PageToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
}

export function textResult(text: string, isError = false): PageToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 非 Promise 两段延续协议（Step 2.3）：
 * - `complete`：动作在锁内已完成；
 * - `deferred`：Phase 1 已在锁与写屏障内真实 settle，锁释放后再由管线调用 `resume()` 执行 Phase 2
 *   （覆盖 `mock_route(waitForHit: true)` 与 `handle_dialog`；`resume` 为函数属性 thunk，绝不被 async 自动展平）。
 */
export type ToolRunOutcome =
  | { readonly kind: "complete"; readonly result: PageToolResult }
  | {
      readonly kind: "deferred";
      readonly phase1Settled: true;
      readonly resume: () => Promise<PageToolResult>;
    };

export function completeOutcome(result: PageToolResult): ToolRunOutcome {
  return { kind: "complete", result };
}

export function deferredOutcome(resume: () => Promise<PageToolResult>): ToolRunOutcome {
  return { kind: "deferred", phase1Settled: true, resume };
}

export function isToolRunOutcome(value: unknown): value is ToolRunOutcome {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return kind === "complete" || kind === "deferred";
}

export function isDeferredOutcome(
  value: ToolRunOutcome | PageToolResult,
): value is Extract<ToolRunOutcome, { kind: "deferred" }> {
  return isToolRunOutcome(value) && value.kind === "deferred";
}

export function normalizeToolRunOutcome(
  value: ToolRunOutcome | PageToolResult,
): ToolRunOutcome {
  return isToolRunOutcome(value) ? value : completeOutcome(value);
}

/** 会话已回收或回合已结束时的统一提示文案（唯一真源）。 */
export function staleSessionText(): string {
  return L(
    "会话已回收或回合已结束，动作未执行",
    "Session recycled or turn ended; action not executed",
  );
}

/** 会话已回收或回合已结束时的统一工具错误回执。 */
export function staleSessionResult(): PageToolResult {
  return textResult(staleSessionText(), true);
}

/** 动作等待被中断时的统一 AbortError 工厂。 */
export function actionAbortedError(): Error {
  const err = new Error(
    L(
      "动作已被中断（回合结束/会话回收/连接断开）",
      "Action was aborted (turn ended, session recycled, or connection closed)",
    ),
  );
  err.name = "AbortError";
  return err;
}

const SKIP_ERROR_ENV_PROBE = new WeakSet<PageToolResult>();

/** 标记该错误回执严禁再注入实时页面探针（如源站漂移、审批目标变更、会话失效、对话框暂停或超时已自探）。 */
export function markSkipErrorEnvProbe(result: PageToolResult): PageToolResult {
  SKIP_ERROR_ENV_PROBE.add(result);
  return result;
}

/** 查询该回执是否已被标记跳过 `[env]` 实时探针（供 BrowserToolResponse 与 ToolPipeline 零 L3 依赖保真透传）。 */
export function hasSkipErrorEnvProbe(result: PageToolResult): boolean {
  return SKIP_ERROR_ENV_PROBE.has(result);
}

/** 仅在执行页上发现未审批敏感写入时抛出；由 ToolPipeline 在锁外转成逐次审批（L0 纯错误类型）。 */
export class SensitiveWriteApprovalRequired extends Error {
  override readonly name = "SensitiveWriteApprovalRequired";

  constructor(
    readonly page: Page,
    readonly url: string,
  ) {
    super(
      L(
        "敏感字段（password/支付）需要审批（可按该源站本会话授权）：本次未获敏感审批，已拒绝写入",
        "Sensitive fields (password/payment) require approval (can be granted per origin for this session): write rejected without sensitive approval",
      ),
    );
  }
}
