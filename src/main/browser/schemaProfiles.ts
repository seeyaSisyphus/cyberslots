/**
 * browser use MCP 工具分层 Profile（降低默认 Schema 上下文占用，兼顾向后兼容）。
 */

import type { BrowserToolDef } from "./policyCoreSchemas";

export type BrowserToolProfile = "full" | "core" | "testing";

export const CORE_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "navigate_page",
  "snapshot",
  "find",
  "extract_content",
  "click",
  "fill",
  "fill_form",
  "press_key",
  "hover",
  "scroll_page",
  "wait_for",
  "take_screenshot",
  "evaluate_script",
  "get_console_errors",
  "get_network_errors",
  "list_pages",
  "select_page",
  "handle_dialog",
  "reload",
  "go_back",
]);

export const TESTING_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...CORE_BROWSER_TOOL_NAMES,
  "visual_compare",
  "verify_page",
  "audit_page",
  "get_css_styles",
  "emulate",
  "get_storage",
  "get_network",
  "get_console",
  "mock_route",
  "clear_mocks",
  "upload_file",
  "drag",
]);

/** 按工具 Profile 过滤 MCP manifest 清单；未指定或 full 时全量返回以保向后兼容。 */
export function filterBrowserToolsByProfile(
  tools: readonly BrowserToolDef[],
  profile?: BrowserToolProfile,
): BrowserToolDef[] {
  if (!profile || profile === "full") return [...tools];
  const allow = profile === "core" ? CORE_BROWSER_TOOL_NAMES : TESTING_BROWSER_TOOL_NAMES;
  return tools.filter((t) => allow.has(t.name));
}
