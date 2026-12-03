/**
 * sourceAttribution —— `verify_page` 失败项的 React/Vue 组件与源码定位 + 最近动作摘要上下文。
 */

import type { CDPSession, Page } from "playwright-core";

import {
  SOURCE_ATTR_BY_SELECTOR_SCRIPT,
  SOURCE_ATTR_CALL_FUNCTION_ON,
  normalizeSourcePath,
} from "@shared/domSourceAttribution";
import type { BrowserActionRecord } from "@shared/types";
import { maskSensitiveInlineText, redactTextUrls } from "../util/urlRedact";
import { invokePageFn } from "./pageEval";
import type { PageRef } from "./pageRef";
import type { VerifySourceAttribution } from "./verifyTool";

function normalizeAttributionResult(
  raw: unknown,
  root?: string,
): VerifySourceAttribution | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as { componentName?: unknown; sourceFile?: unknown };
  const componentName =
    typeof rec.componentName === "string" && rec.componentName.trim()
      ? maskSensitiveInlineText(redactTextUrls(rec.componentName.trim(), "full"))
      : undefined;
  const rawSource =
    typeof rec.sourceFile === "string" && rec.sourceFile.trim()
      ? rec.sourceFile.trim()
      : undefined;
  const normalizedSource = rawSource
    ? normalizeSourcePath(rawSource, root ?? "") || rawSource
    : undefined;
  const sourceFile = normalizedSource
    ? maskSensitiveInlineText(redactTextUrls(normalizedSource, "full"))
    : undefined;
  if (!componentName && !sourceFile) return undefined;
  return {
    ...(componentName ? { componentName } : {}),
    ...(sourceFile ? { sourceFile } : {}),
  };
}

/** 根据 selector 或 snapshot uid 提取失败断言元素的 React/Vue 组件归因。 */
export async function resolveDomSourceAttribution(opts: {
  page: Page;
  selector?: string;
  uid?: number;
  ref?: PageRef;
  cdpSession?: (ref: PageRef, page: Page) => Promise<CDPSession>;
  root?: string;
}): Promise<VerifySourceAttribution | undefined> {
  const { page, selector, uid, ref, cdpSession, root } = opts;

  if (typeof selector === "string" && selector.trim()) {
    try {
      const raw = await invokePageFn(page, SOURCE_ATTR_BY_SELECTOR_SCRIPT, selector);
      const hit = normalizeAttributionResult(raw, root);
      if (hit) return hit;
    } catch {
      // selector 不可求值或页面切换时继续尝试 uid 兜底。
    }
  }

  if (typeof uid === "number" && ref && cdpSession) {
    const key = ref.uidRegistry.resolve(uid);
    if (!key) return undefined;
    const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
    if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) return undefined;

    let cdp: CDPSession | undefined;
    let objectId: string | undefined;
    try {
      cdp = await cdpSession(ref, page);
      const { object } = (await cdp.send("DOM.resolveNode", { backendNodeId })) as {
        object?: { objectId?: string };
      };
      objectId = object?.objectId;
      if (!objectId) return undefined;
      const callRes = (await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: SOURCE_ATTR_CALL_FUNCTION_ON,
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return normalizeAttributionResult(callRes?.result?.value, root);
    } catch {
      return undefined;
    } finally {
      if (cdp && objectId) {
        void cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
      }
    }
  }

  return undefined;
}

/** 从 BrowserActionHistory 提取最近属于本会话的有界摘要，供 verify_page 失败排查。 */
export function recentVerifyFailureContext(
  actions: readonly BrowserActionRecord[],
  sessionId: string,
  limit = 6,
): Array<Pick<BrowserActionRecord, "tool" | "tier" | "summary" | "durationMs" | "ok" | "error">> {
  return actions
    .filter((item) => item.sessionId === sessionId)
    .slice(0, Math.max(1, limit))
    .map((item) => ({
      tool: item.tool,
      tier: item.tier,
      summary: item.summary,
      durationMs: item.durationMs,
      ok: item.ok,
      ...(item.error ? { error: item.error } : {}),
    }));
}
