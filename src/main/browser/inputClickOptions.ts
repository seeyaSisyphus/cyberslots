/**
 * inputClickOptions —— click / click_at 的鼠标按键与双击参数归一化、校验、文案与派发辅助。
 *
 * 保持 MCP schema 精简（仅暴露 `button` 枚举，不暴露 `count`），内部统一收敛
 * `clickCount: 1 | 2` 与 `isPlainLeftSingleClick` 守卫（禁止对右键/双击走 `<option>` 或零尺寸 `el.click()` 快捷路径）。
 */

import type { Page } from "playwright-core";

import { optionalEnumArg } from "./argValidation";
import { L } from "../i18n";

export type MouseButton = "left" | "right" | "middle";

export const VALID_MOUSE_BUTTONS: readonly MouseButton[] = ["left", "right", "middle"];

export interface NormalizedClickOptions {
  button: MouseButton;
  dblClick: boolean;
  clickCount: 1 | 2;
  force: boolean;
}

export function validateClickButtonArg(
  toolName: "click" | "click_at",
  args: Record<string, unknown>,
): string | undefined {
  return optionalEnumArg(toolName, "button", args.button, VALID_MOUSE_BUTTONS);
}

export function normalizeClickOptions(opts?: {
  button?: unknown;
  dblClick?: unknown;
  force?: unknown;
}): NormalizedClickOptions {
  const rawBtn = opts?.button;
  const button: MouseButton =
    rawBtn === "right" || rawBtn === "middle" ? rawBtn : "left";
  const dblClick = opts?.dblClick === true;
  const force = opts?.force === true;
  return {
    button,
    dblClick,
    clickCount: dblClick ? 2 : 1,
    force,
  };
}

export function isPlainLeftSingleClick(
  opts: Pick<NormalizedClickOptions, "button" | "clickCount">,
): boolean {
  return opts.button === "left" && opts.clickCount === 1;
}

export function formatClickActionVerb(
  opts: Pick<NormalizedClickOptions, "button" | "dblClick">,
): string {
  if (opts.button === "right") {
    return opts.dblClick
      ? L("已右键双击", "Right double-clicked")
      : L("已右键点击", "Right-clicked");
  }
  if (opts.button === "middle") {
    return opts.dblClick
      ? L("已中键双击", "Middle double-clicked")
      : L("已中键点击", "Middle-clicked");
  }
  return opts.dblClick
    ? L("已双击", "Double-clicked")
    : L("已点击", "Clicked");
}

export function formatClickSummaryPrefix(
  tool: "click" | "click_at",
  args: Record<string, unknown>,
  selector?: string,
): string {
  const opts = normalizeClickOptions(args);
  const btnZh = opts.button === "right" ? "右键" : opts.button === "middle" ? "中键" : "";
  const btnEn = opts.button === "right" ? "Right-" : opts.button === "middle" ? "Middle-" : "";
  const dblZh = opts.dblClick ? "双击" : "点击";
  const dblEn = opts.button === "left"
    ? (opts.dblClick ? "Double-click" : "Click")
    : (opts.dblClick ? "double-click" : "click");
  if (tool === "click_at") {
    if (selector) {
      return L(`元素坐标${btnZh}${dblZh}`, `${btnEn}${dblEn} at element`);
    }
    return L(`坐标${btnZh}${dblZh}`, `${btnEn}${dblEn} at`);
  }
  if (!btnZh && !opts.dblClick) {
    return L("点击", "Click");
  }
  return L(`${btnZh}${dblZh}`, `${btnEn}${dblEn}`);
}

export function dispatchTargetClick(
  target: Pick<Page, "click" | "dblclick">,
  selector: string,
  opts: { button?: MouseButton; dblClick?: boolean; force?: boolean; timeout?: number },
): Promise<void> {
  const norm = normalizeClickOptions(opts);
  if (norm.button === "left") {
    return norm.dblClick
      ? target.dblclick(selector, { force: opts.force, timeout: opts.timeout })
      : target.click(selector, { force: opts.force, timeout: opts.timeout });
  }
  return target.click(selector, {
    force: opts.force,
    timeout: opts.timeout,
    button: norm.button,
    ...(norm.dblClick ? { clickCount: 2 } : {}),
  });
}

export function dispatchMouseClick(
  mouse: Pick<Page["mouse"], "click" | "dblclick">,
  x: number,
  y: number,
  opts?: { button?: MouseButton; dblClick?: boolean },
): Promise<void> {
  const norm = normalizeClickOptions(opts);
  if (norm.button === "left") {
    return norm.dblClick ? mouse.dblclick(x, y) : mouse.click(x, y);
  }
  return mouse.click(x, y, {
    button: norm.button,
    ...(norm.dblClick ? { clickCount: 2 } : {}),
  });
}

export function clickButtonBadge(opts: Pick<NormalizedClickOptions, "button" | "dblClick">): string {
  const parts: string[] = [];
  if (opts.button !== "left") parts.push(`button=${opts.button}`);
  if (opts.dblClick) parts.push("dblClick");
  return parts.length ? ` [${parts.join(" ")}]` : "";
}
