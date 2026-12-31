/**
 * certApproval —— 自签 HTTPS `certificateFingerprint` 的前置资格检查、错误信封与提示文案（纯叶子协调模块）。
 *
 * 从 `toolPipeline.ts` / `BrowserService.ts` / `browserToolRunner.ts` / `pageTools.ts` 收口证书审批分支，
 * 避免热文件突破 400 AST 分支硬上限，并确保 `managed` 模式与 `isolatedContext`/隔离页签在审批前即硬拒绝、
 * 绝不弹出不可执行的「本会话允许」或污染授权记忆。
 */

import type { Page } from "playwright-core";

import { L } from "../i18n";
import { approvalPageChangedText } from "./approvalText";
import type { BrowserToolDef } from "./toolDefs";
import type { BrowserHostLike } from "./hostTypes";
import { resolvePageDriver } from "./pageDriver";
import type { PageLedger } from "./pageIdentity";
import type { SessionBucket } from "./sessionBucket";
import { BrowserToolResponse } from "./toolResponse";
import { textResult, type PageToolResult } from "./toolResult";
import { resolvePageSecretContextId } from "./browserSecretTaintGuard";
import type { AgentCertificateTrustResult } from "../util/certificateTrust";

export type CertTrustScope = "tab" | "session";

/** 判定本次调用是否显式携带了非空的 `certificateFingerprint` 参数。 */
export function hasCertFingerprintArg(
  defName: string,
  args: Record<string, unknown>,
): boolean {
  return (
    (defName === "navigate_page" || defName === "new_page") &&
    typeof args.certificateFingerprint === "string" &&
    args.certificateFingerprint.trim().length > 0
  );
}

/** 判定指定页面是否为隔离/受保护页签（不可继承或写入会话级证书信任）。 */
export function isTargetPageIsolated(
  bucket: SessionBucket | undefined,
  page: Page | undefined,
  host: BrowserHostLike,
  sessionId: string,
): boolean {
  if (!bucket || !page) return false;
  const meta = bucket.builtinPageMeta.get(page);
  if (meta?.partitionOverride || meta?.secretContextId) return true;
  if (bucket.isolatedContextOfPage?.has(page)) return true;
  const driver = resolvePageDriver(host);
  return Boolean(resolvePageSecretContextId(bucket, page, driver, sessionId));
}

function unsupportedCertResult(action: string, reason: string): PageToolResult {
  return BrowserToolResponse.error({
    errorCode: "CAPABILITY_UNSUPPORTED",
    category: "policy",
    recoverable: false,
    error: reason,
    extra: { action, reason },
  })
    .skipEnvProbe()
    .finalize();
}

export const CERT_FINGERPRINT_FORMAT_RE = /^sha256\/[A-Za-z0-9+/=_-]+$/;

function invalidCertFingerprintResult(action: string): PageToolResult {
  const reason = L(
    "certificateFingerprint 格式非法：须为 sha256/<base64> 格式（例：sha256/AbCdEf0123456789+/=），不接受 openssl 冒号分隔 hex（如 AA:BB:CC）",
    "Invalid certificateFingerprint format: expected sha256/<base64> (e.g. sha256/AbCdEf0123456789+/=); colon-separated openssl hex (like AA:BB:CC) is rejected",
  );
  return BrowserToolResponse.error({
    errorCode: "CERTIFICATE_FINGERPRINT_INVALID",
    category: "arg",
    recoverable: true,
    error: reason,
    hint: reason,
    extra: { action, expectedFormat: "sha256/<base64>" },
  })
    .skipEnvProbe()
    .finalize();
}

/**
 * 审批前置证书能力与格式检查：
 * - 非法指纹格式（如 `AA:BB:CC`）在审批前直接返 `CERTIFICATE_FINGERPRINT_INVALID`；
 * - `managed` 独立 Chrome 模式不支持 `certificateFingerprint`；
 * - `new_page({ isolatedContext })` 与针对隔离/受保护页签的 `navigate_page` 均不支持 `certificateFingerprint`。
 * 均在审批卡与 `GrantMemory` 读取之前直接返回结构化错误。
 */
export function precheckCertificateFingerprintSupport(opts: {
  host: BrowserHostLike;
  pages: Map<string, SessionBucket>;
  ledger: PageLedger;
  sessionId: string;
  def: Pick<BrowserToolDef, "name">;
  args: Record<string, unknown>;
  explicitPage?: Page;
  /** `preparePageTarget` 之前仅拦格式、`managed` 与 `new_page(isolatedContext)`，避免误按旧活动页拒绝显式 `pageId` 目标。 */
  beforeTargetBind?: boolean;
}): PageToolResult | undefined {
  const { host, pages, sessionId, def, args, explicitPage, beforeTargetBind } = opts;
  if (!hasCertFingerprintArg(def.name, args)) return undefined;
  const fp = String(args.certificateFingerprint).trim();
  if (!CERT_FINGERPRINT_FORMAT_RE.test(fp)) {
    return invalidCertFingerprintResult(def.name);
  }
  const driver = resolvePageDriver(host);
  if (!driver.isBuiltin) {
    return unsupportedCertResult(
      def.name,
      L(
        `${def.name} 的 certificateFingerprint 仅内置浏览器模式支持`,
        `${def.name} certificateFingerprint is only supported in built-in browser mode`,
      ),
    );
  }
  if (def.name === "new_page" && args.isolatedContext) {
    return unsupportedCertResult(
      def.name,
      L(
        "隔离上下文（isolatedContext）页签不支持 certificateFingerprint 临时证书信任",
        "isolatedContext tabs do not support certificateFingerprint temporary certificate trust",
      ),
    );
  }
  if (def.name === "navigate_page" && !beforeTargetBind) {
    const bucket = pages.get(sessionId);
    const targetPage = explicitPage ?? bucket?.activePage();
    if (isTargetPageIsolated(bucket, targetPage, host, sessionId)) {
      return unsupportedCertResult(
        def.name,
        L(
          "隔离/受保护页签不支持 certificateFingerprint 临时证书信任",
          "Isolated/protected tabs do not support certificateFingerprint temporary certificate trust",
        ),
      );
    }
  }
  return undefined;
}

/** 自签 HTTPS 证书重试指引（准确区分单页签允许、本会话允许与隔离页签限制）。 */
export function certRetryHintText(tool: "navigate_page" | "new_page"): string {
  const tools = tool === "new_page" ? "new_page / navigate_page" : "navigate_page";
  return L(
    `如确认这是你的自签开发站点，请用 ${tools} 传 certificateFingerprint=certificate.fingerprint 重试。审批点「本次允许」仅对当前页签生效；点「本会话允许」可在本会话非隔离页签跨页签复用该 origin+指纹（不写全局设置），之后同源非隔离导航可省略该参数；isolatedContext 隔离页签不支持/不继承会话证书信任。`,
    `If this is your self-signed dev site, retry ${tools} with certificateFingerprint=certificate.fingerprint. 'Allow once' applies only to the current tab; 'Allow for session' reuses this exact origin+fingerprint across non-isolated tabs in this session (never written to global settings), letting subsequent same-origin non-isolated navigations omit it. isolatedContext tabs do not support or inherit session certificate trust.`,
  );
}

/** 构造证书信任失败的结构化回执（显式区分 isolated-tab / fingerprint-mismatch / not-found）。 */
export function buildCertTrustFailureResult(
  origin: string,
  reason: Extract<AgentCertificateTrustResult, { ok: false }>["reason"],
  isNewPage: boolean,
): PageToolResult {
  if (reason === "isolated-tab") {
    return textResult(
      JSON.stringify({
        ok: false,
        errorCode: "CAPABILITY_UNSUPPORTED",
        origin,
        hint: L(
          isNewPage
            ? "隔离/受保护页签不支持临时证书信任，已自动关闭新建标签页"
            : "隔离/受保护页签不支持临时证书信任",
          isNewPage
            ? "Isolated/protected tabs do not support temporary certificate trust; newly created tab was closed"
            : "Isolated/protected tabs do not support temporary certificate trust",
        ),
      }),
      true,
    );
  }
  const errorCode =
    reason === "fingerprint-mismatch"
      ? "CERTIFICATE_FINGERPRINT_MISMATCH"
      : "CERTIFICATE_ERROR_NOT_FOUND";
  return textResult(
    JSON.stringify({
      ok: false,
      errorCode,
      origin,
      hint: L(
        isNewPage
          ? "目标自签站点证书指纹与传入 certificateFingerprint 不一致或未产生证书错误（须为 sha256/<base64> 格式，不接受冒号分隔 hex），已自动关闭新建标签页"
          : "先导航到该自签 origin 获取当前证书错误与指纹，再原样回传 certificateFingerprint（须为 sha256/<base64> 格式，不接受 openssl 冒号分隔 hex）；不接受其他 origin 或旧指纹。",
        isNewPage
          ? "Target self-signed certificate fingerprint did not match or no certificate error occurred (must be sha256/<base64>, not colon-separated hex); newly created tab was closed"
          : "Navigate to the self-signed origin first to obtain its current certificate error and fingerprint, then pass that exact certificateFingerprint (must be sha256/<base64>, not openssl colon-separated hex); other origins and stale fingerprints are rejected.",
      ),
    }),
    true,
  );
}

/** 提取工具错误文本供审计留痕（避免在 toolPipeline.ts 增加分支）。 */
export function extractToolErrorText(result: PageToolResult, fallback: string): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : fallback;
}

/** 校验在途证书调用（含 new_page）所属浏览器组在审批至锁内执行期间是否被销毁/重建/全局清零。 */
export function certGroupChangedResult(
  expectedToken: string | undefined,
  currentToken: string | undefined,
  toolName: string,
  args: Record<string, unknown>,
): PageToolResult | undefined {
  if (expectedToken === undefined || currentToken === expectedToken) return undefined;
  return BrowserToolResponse.text(approvalPageChangedText(toolName, args), true)
    .skipEnvProbe()
    .finalize();
}

/** 在导航成功回执末尾附着本次证书信任的实际作用域标记（tab vs session）。 */
export function appendCertTrustScopeNote(
  result: PageToolResult,
  scope: CertTrustScope | undefined,
): PageToolResult {
  if (!scope) return result;
  const tag = ` [certTrust=${scope}]`;
  const idx = result.content.findIndex((entry) => entry.type === "text");
  if (idx < 0) return result;
  return {
    ...result,
    content: result.content.map((entry, i) =>
      i === idx && entry.type === "text" ? { ...entry, text: entry.text + tag } : entry,
    ),
  };
}
