import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { BuiltinTracingCoordinator, type ContentTracingDriver } from "./builtinTracing";

describe("BuiltinTracingCoordinator — 宿主 contentTracing 互斥与清理", () => {
  it("互斥拒绝第二会话并解析 traceEvents 后清理临时文件", async () => {
    let writtenPath = "";
    const driver: ContentTracingDriver = {
      startRecording: vi.fn(async () => undefined),
      stopRecording: vi.fn(async (file?: string) => {
        writtenPath = file ?? join(tmpdir(), `cyberslots-test-trace-${Date.now()}.json`);
        writeFileSync(
          writtenPath,
          JSON.stringify({
            traceEvents: [
              { name: "firstContentfulPaint", ph: "R", ts: 1000 },
              { name: "largestContentfulPaint::Candidate", ph: "R", ts: 2000, args: { data: { size: 100 } } },
              { name: "RunTask", ph: "X", ts: 1500, dur: 65000 },
            ],
          }),
        );
        return writtenPath;
      }),
    };

    const coord = new BuiltinTracingCoordinator(driver);
    await coord.start("s1", ["devtools.timeline"]);
    await expect(coord.start("s2", ["devtools.timeline"])).rejects.toThrow("TRACE_BUSY");

    const out = await coord.stop("s1", { maxEvents: 2, keepRawJson: true });
    expect(out.events).toHaveLength(2);
    expect(out.truncated).toBe(true);
    expect(out.rawTraceJson).toContain("firstContentfulPaint");
    expect(coord.isRecording()).toBe(false);
    expect(existsSync(writtenPath)).toBe(false);
  });

  it("cancelIfOwned 只释放对应会话且清理锁", async () => {
    const driver: ContentTracingDriver = {
      startRecording: vi.fn(async () => undefined),
      stopRecording: vi.fn(async () => {
        throw new Error("stop boom");
      }),
    };
    const coord = new BuiltinTracingCoordinator(driver);
    await coord.start("s1", ["devtools.timeline"]);
    await coord.cancelIfOwned("s2");
    expect(coord.isRecording()).toBe(true);
    await coord.cancelIfOwned("s1");
    expect(coord.isRecording()).toBe(false);
  });
});
