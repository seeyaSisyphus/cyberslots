import type { Page } from "playwright-core";

import { withTimeout } from "../util/async";
import type { PageToolResult } from "./toolResult";

export interface PageEnvironment {
  pageVisible?: boolean;
  innerWidth?: number;
  innerHeight?: number;
  devicePixelRatio?: number;
  readyState?: string;
  zeroViewport?: boolean;
}

export async function probePageEnvironment(page: Page, timeoutMs = 350): Promise<PageEnvironment | undefined> {
  try {
    const value = await withTimeout(
      page.evaluate(`(() => ({
        pageVisible: document.visibilityState !== "hidden",
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        readyState: document.readyState,
      }))()`),
      timeoutMs,
      "page environment probe timed out",
    ) as Partial<PageEnvironment> | undefined;
    if (!value || typeof value !== "object") return undefined;
    const innerWidth = finiteNonNegative(value.innerWidth);
    const innerHeight = finiteNonNegative(value.innerHeight);
    return {
      ...(typeof value.pageVisible === "boolean" ? { pageVisible: value.pageVisible } : {}),
      ...(innerWidth !== undefined ? { innerWidth } : {}),
      ...(innerHeight !== undefined ? { innerHeight } : {}),
      ...(typeof value.devicePixelRatio === "number" && Number.isFinite(value.devicePixelRatio)
        ? { devicePixelRatio: value.devicePixelRatio }
        : {}),
      ...(typeof value.readyState === "string" ? { readyState: value.readyState.slice(0, 32) } : {}),
      ...(innerWidth === 0 || innerHeight === 0 ? { zeroViewport: true } : {}),
    };
  } catch {
    return undefined;
  }
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function pageEnvironmentNote(env: PageEnvironment): string {
  return `[env] ${JSON.stringify(env)}`;
}

export async function appendEnvironmentToErrorResult(
  result: PageToolResult,
  page: Page | undefined,
): Promise<PageToolResult> {
  if (!result.isError || !page || page.isClosed()) return result;
  const env = await probePageEnvironment(page);
  if (!env) return result;
  let attached = false;
  const content = result.content.map((item) => {
    if (attached || item.type !== "text") return item;
    attached = true;
    const text = item.text.trim();
    if (text.startsWith("{") && text.endsWith("}")) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return { ...item, text: JSON.stringify({ ...parsed, env }, null, 2) };
        }
      } catch {
        /* 非 JSON 文本走统一后缀 */
      }
    }
    return { ...item, text: `${item.text}\n${pageEnvironmentNote(env)}` };
  });
  return { ...result, content };
}
