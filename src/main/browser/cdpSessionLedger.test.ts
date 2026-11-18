import { describe, expect, it, vi } from "vitest";

import { CdpSessionLedger } from "./cdpSessionLedger";

describe("CdpSessionLedger — 虚拟会话状态追踪与断连回滚", () => {
  it("记录域启用与仿真覆写并在显式 disable/reset 后自动消除", () => {
    const ledger = new CdpSessionLedger();
    ledger.recordCommand("s1", "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    ledger.recordCommand("s1", "Profiler.startPreciseCoverage", {});
    ledger.recordCommand("s1", "Emulation.setCPUThrottlingRate", { rate: 4 });
    ledger.recordCommand("s1", "Emulation.setFocusEmulationEnabled", { enabled: true });

    expect(ledger.getEntry("s1")).toEqual({
      fetch: true,
      profiler: true,
      preciseCoverage: true,
      cpuThrottlingRate: 4,
      focusEmulation: true,
    });

    ledger.recordCommand("s1", "Fetch.disable", {});
    ledger.recordCommand("s1", "Emulation.setCPUThrottlingRate", { rate: 1 });
    ledger.recordCommand("s1", "Emulation.setFocusEmulationEnabled", { enabled: false });
    ledger.recordCommand("s1", "Profiler.disable", {});

    expect(ledger.getEntry("s1")).toBeUndefined();
    expect(ledger.buildRollbackCommands("s1")).toEqual([]);
  });

  it("按安全顺序生成并执行幂等回滚命令，容忍个别命令报错", async () => {
    const ledger = new CdpSessionLedger();
    ledger.recordCommand("s2", "Fetch.enable", {});
    ledger.recordCommand("s2", "CSS.startRuleUsageTracking", {});
    ledger.recordCommand("s2", "HeapProfiler.startSampling", {});
    ledger.recordCommand("s2", "Emulation.setCPUThrottlingRate", { rate: 6 });

    const called: Array<{ method: string; params: Record<string, unknown> }> = [];
    const send = vi.fn(async (method: string, params: Record<string, unknown>) => {
      called.push({ method, params });
      if (method === "CSS.stopRuleUsageTracking") throw new Error("already stopped");
      return {};
    });

    await ledger.rollbackSession("s2", send);
    expect(called).toEqual([
      { method: "Fetch.disable", params: {} },
      { method: "CSS.stopRuleUsageTracking", params: {} },
      { method: "CSS.disable", params: {} },
      { method: "HeapProfiler.stopSampling", params: {} },
      { method: "HeapProfiler.disable", params: {} },
      { method: "Emulation.setCPUThrottlingRate", params: { rate: 1 } },
    ]);

    // 幂等：二次回滚不再下发任何命令
    await ledger.rollbackSession("s2", send);
    expect(called).toHaveLength(6);
  });
});
