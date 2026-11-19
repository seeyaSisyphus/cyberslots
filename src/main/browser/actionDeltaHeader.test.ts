import { describe, expect, it } from "vitest";

import {
  computeSnapshotDiff,
  formatActionDeltaHeader,
  isIncludeSnapshotRequested,
} from "./actionDeltaHeader";

describe("actionDeltaHeader — 脱敏 Delta 头与增量快照 Diff", () => {
  it("formatActionDeltaHeader 脱敏 URL 参数并拼装控制台/网络错误增量，绝不含路径", () => {
    const h = formatActionDeltaHeader({
      prevUrl: "https://a.example/login",
      curUrl: "https://a.example/home?token=SECRET&tab=1",
      consoleErrorsDelta: 2,
      netErrorsDelta: 1,
      dialogTypes: ["alert"],
    });
    expect(h).not.toContain("SECRET");
    expect(h).toContain("tab=1");
    expect(h).toContain("consoleErrors=+2");
    expect(h).toContain("netErrors=+1");
    expect(h).toContain("dialogs=alert");
  });

  it("computeSnapshotDiff 精准报告 unchanged 与 +/~/- 变更", () => {
    const a = [
      "# url: https://a.example/",
      "# title: App",
      'uid=1 RootWebArea "App"',
      '  uid=2 button "Submit"',
      '  uid=3 textbox "Name"',
    ].join("\n");
    expect(computeSnapshotDiff(a, a)).toContain("[diff] unchanged");

    const b = [
      "# url: https://a.example/",
      "# title: App",
      'uid=1 RootWebArea "App"',
      '  uid=2 button "Submit" disabled=true',
      '  uid=4 StaticText "Saved!"',
    ].join("\n");
    const diff = computeSnapshotDiff(a, b);
    expect(diff).toContain("[diff] +1 -1 ~1");
    expect(diff).toContain('~ uid=2 button "Submit" disabled=true');
    expect(diff).toContain('+ uid=4 StaticText "Saved!"');
    expect(diff).toContain('- uid=3 textbox "Name"');
  });

  it("isIncludeSnapshotRequested 同时识别 true 与 diff", () => {
    expect(isIncludeSnapshotRequested(true)).toBe(true);
    expect(isIncludeSnapshotRequested("diff")).toBe(true);
    expect(isIncludeSnapshotRequested(false)).toBe(false);
    expect(isIncludeSnapshotRequested(undefined)).toBe(false);
  });
});
