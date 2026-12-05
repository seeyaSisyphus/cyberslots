/**
 * actionTargetEcho —— 页面动作目标身份回显与 `pageId` 防串页校验（B-03 / B-04）。
 *
 * - 统一从当前实际目标页构造 `{ pageId, url, title }`（URL 与 title 均做敏感参数与长文本收口）。
 * - 动作回执末尾附 `[target pageId=... url=... title="..."]`，让同标题双端对照页可自证目标。
 * - 调用方传入 `pageId` 时 fail-closed 拦截跨页漂移，返回结构化 `PAGE_TARGET_MISMATCH`。
 */

import type { Page } from "playwright-core";

import { cutText } from "@shared/text";
import { L } from "../i18n";
import { withTimeout } from "../util/async";
import { maskSensitiveInlineText, redactTextUrls, redactUrlForTool } from "../util/urlRedact";

export interface TargetIdentity {
  pageId?: string;
  url: string;
  title?: string;
}

export function sanitizeTargetUrl(rawUrl: string | undefined): string {
  const raw = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!raw) return "";
  if (/^data:/i.test(raw)) {
    if (/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;<\d+ chars>$/i.test(raw)) {
      return raw.toLowerCase();
    }
    const commaIdx = raw.indexOf(",");
    const header = commaIdx >= 0 ? raw.slice(5, commaIdx) : raw.slice(5);
    const mime = header.split(";")[0]?.trim().toLowerCase() || "text/plain";
    const cleanMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) ? mime : "text/plain";
    return `data:${cleanMime};<${raw.length} chars>`;
  }
  return redactUrlForTool(raw);
}

export function sanitizeTargetTitle(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const clean = cutText(maskSensitiveInlineText(redactTextUrls(trimmed, "full")), 60);
  return clean || undefined;
}

export function buildTargetIdentity(
  page: Pick<Page, "url"> | undefined,
  pageId?: string,
  titleFallback?: string,
): TargetIdentity {
  let rawUrl = "";
  try {
    rawUrl = page && typeof page.url === "function" ? page.url() : "";
  } catch {
    rawUrl = "";
  }
  const url = rawUrl ? sanitizeTargetUrl(rawUrl) : "";
  const title = sanitizeTargetTitle(titleFallback);
  return {
    ...(pageId ? { pageId } : {}),
    url,
    ...(title ? { title } : {}),
  };
}

export async function resolveTargetIdentity(
  page: Pick<Page, "url" | "title"> | undefined,
  pageId?: string,
  titleFallback?: string,
): Promise<TargetIdentity> {
  let title = titleFallback;
  if (!title && page && typeof page.title === "function") {
    title = await withTimeout(
      Promise.resolve(page.title()).catch(() => ""),
      200,
      "",
    ).catch(() => "");
  }
  return buildTargetIdentity(page, pageId, title);
}

export function formatTargetTag(identity: TargetIdentity): string {
  const parts: string[] = [];
  if (identity.pageId) parts.push(`pageId=${identity.pageId}`);
  if (identity.url) parts.push(`url=${cutText(identity.url, 160)}`);
  if (identity.title) parts.push(`title=${JSON.stringify(identity.title)}`);
  return parts.length > 0 ? ` [target ${parts.join(" ")}]` : "";
}

export function formatPageTargetTag(
  page: Pick<Page, "url"> | undefined,
  pageId?: string,
  titleFallback?: string,
): string {
  return formatTargetTag(buildTargetIdentity(page, pageId, titleFallback));
}

export async function checkPageIdGuard(
  expectedPageIdArg: unknown,
  page: Pick<Page, "url" | "title"> | undefined,
  actualPageId: string | undefined,
  titleFallback?: string,
): Promise<string | undefined> {
  if (typeof expectedPageIdArg !== "string") return undefined;
  const expected = expectedPageIdArg.trim();
  if (!expected) return undefined;
  if (actualPageId && actualPageId === expected) return undefined;
  const identity = await resolveTargetIdentity(page, actualPageId, titleFallback);
  return buildPageMismatchError(expected, identity);
}

export function buildPageMismatchError(
  expectedPageId: string,
  actual: TargetIdentity,
): string {
  const actualPidLabel = actual.pageId ?? "unknown";
  return JSON.stringify({
    ok: false,
    errorCode: "PAGE_TARGET_MISMATCH",
    expectedPageId,
    actualPageId: actual.pageId ?? null,
    actualUrl: actual.url,
    ...(actual.title ? { actualTitle: actual.title } : {}),
    error: L(
      `目标页不匹配：期望 pageId=${expectedPageId}，当前实际活动页为 pageId=${actualPidLabel}（${actual.url || "about:blank"}）`,
      `Target page mismatch: expected pageId=${expectedPageId}, but current active page is pageId=${actualPidLabel} (${actual.url || "about:blank"})`,
    ),
    hint: L(
      "请先调用 select_page({ pageId }) 切换到目标标签页后再执行动作；未执行任何页面变更。",
      "Call select_page({ pageId }) first to switch to the intended tab before retrying; no page action was performed.",
    ),
  });
}
