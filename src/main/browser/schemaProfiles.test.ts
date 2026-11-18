import { describe, expect, it } from "vitest";

import { BROWSER_TOOLS } from "./policy";
import {
  CORE_BROWSER_TOOL_NAMES,
  TESTING_BROWSER_TOOL_NAMES,
  filterBrowserToolsByProfile,
} from "./schemaProfiles";

describe("schemaProfiles", () => {
  it("full 与缺省 profile 原样返回全量工具清单", () => {
    expect(filterBrowserToolsByProfile(BROWSER_TOOLS)).toHaveLength(BROWSER_TOOLS.length);
    expect(filterBrowserToolsByProfile(BROWSER_TOOLS, "full")).toHaveLength(BROWSER_TOOLS.length);
  });

  it("core profile 精简核心工具集，显著压缩 Schema 体积", () => {
    const core = filterBrowserToolsByProfile(BROWSER_TOOLS, "core");
    expect(core.length).toBe(CORE_BROWSER_TOOL_NAMES.size);
    const fullBytes = Buffer.byteLength(JSON.stringify(BROWSER_TOOLS));
    const coreBytes = Buffer.byteLength(JSON.stringify(core));
    expect(coreBytes).toBeLessThan(fullBytes * 0.5);
  });

  it("testing profile 覆盖 core 并包含可视化测试与模拟工具", () => {
    const testing = filterBrowserToolsByProfile(BROWSER_TOOLS, "testing");
    const names = new Set(testing.map((t) => t.name));
    expect(names.has("visual_compare")).toBe(true);
    expect(names.has("verify_page")).toBe(true);
    expect(names.has("get_storage")).toBe(true);
    expect(names.has("emulate")).toBe(true);
    expect(names.has("mock_route")).toBe(true);
    for (const c of CORE_BROWSER_TOOL_NAMES) expect(names.has(c)).toBe(true);
    expect(testing.length).toBe(TESTING_BROWSER_TOOL_NAMES.size);
  });
});
