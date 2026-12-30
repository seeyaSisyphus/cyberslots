import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { isPathWithin } from "../util/pathFlavor";
import {
  BuiltinTracingCoordinator,
  type AllocatedTraceTempFile,
  type ContentTracingDriver,
  type NativeTraceTempAllocator,
} from "./builtinTracing";

const tempDirs: string[] = [];

function createTestAllocator(): NativeTraceTempAllocator {
  let seq = 0;
  return {
    async allocate(sessionId: string): Promise<AllocatedTraceTempFile> {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), `cs-test-trace-${sessionId}-`)));
      tempDirs.push(root);
      return {
        filePath: join(root, `trace-${++seq}.json`),
        tmpDirReal: root,
      };
    },
    async readVerified(allocated: AllocatedTraceTempFile, reportedPath?: string): Promise<string> {
      const target = reportedPath?.trim() || allocated.filePath;
      const st = lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("TRACE_TEMP_INVALID: not a regular file");
      }
      const real = realpathSync(target);
      if (!isPathWithin(real, allocated.tmpDirReal)) {
        throw new Error("TRACE_TEMP_ESCAPE: reportedPath outside allocated tmpDir");
      }
      return readFileSync(real, "utf8");
    },
    async cleanup(allocated: AllocatedTraceTempFile): Promise<void> {
      if (isPathWithin(allocated.filePath, allocated.tmpDirReal)) {
        rmSync(allocated.filePath, { force: true });
      }
    },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("BuiltinTracingCoordinator — 宿主 contentTracing 互斥与清理", () => {
  it("互斥拒绝第二会话并解析 traceEvents 后清理临时文件", async () => {
    let writtenPath = "";
    const driver: ContentTracingDriver = {
      startRecording: vi.fn(async () => undefined),
      stopRecording: vi.fn(async (file?: string) => {
        writtenPath = file!;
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

    const coord = new BuiltinTracingCoordinator(driver, createTestAllocator());
    await coord.start("s1", ["devtools.timeline"]);
    await expect(coord.start("s2", ["devtools.timeline"])).rejects.toThrow("TRACE_BUSY");

    const out = await coord.stop("s1", { maxEvents: 2, keepRawJson: true });
    expect(out.events).toHaveLength(2);
    expect(out.truncated).toBe(true);
    expect(out.rawTraceJson).toContain("firstContentfulPaint");
    expect(coord.isRecording()).toBe(false);
    expect(existsSync(writtenPath)).toBe(false);
  });

  it("归属校验失败时拒读外部 reportedPath 且 finally 严禁删除该外部文件", async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "cs-trace-foreign-"));
    tempDirs.push(outsideDir);
    const foreignFile = join(outsideDir, "precious.json");
    writeFileSync(foreignFile, '{"secret":true}', "utf8");

    const driver: ContentTracingDriver = {
      startRecording: vi.fn(async () => undefined),
      stopRecording: vi.fn(async () => foreignFile),
    };

    const coord = new BuiltinTracingCoordinator(driver, createTestAllocator());
    await coord.start("s1", ["devtools.timeline"]);
    await expect(coord.stop("s1")).rejects.toThrow("TRACE_TEMP_ESCAPE");
    expect(coord.isRecording()).toBe(false);
    expect(existsSync(foreignFile)).toBe(true);
    expect(readFileSync(foreignFile, "utf8")).toBe('{"secret":true}');
  });

  it("cancelIfOwned 只释放对应会话且清理锁", async () => {
    const driver: ContentTracingDriver = {
      startRecording: vi.fn(async () => undefined),
      stopRecording: vi.fn(async () => {
        throw new Error("stop boom");
      }),
    };
    const coord = new BuiltinTracingCoordinator(driver, createTestAllocator());
    await coord.start("s1", ["devtools.timeline"]);
    await coord.cancelIfOwned("s2");
    expect(coord.isRecording()).toBe(true);
    await coord.cancelIfOwned("s1");
    expect(coord.isRecording()).toBe(false);
  });
});
