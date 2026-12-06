import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setMainLang } from "../i18n";

vi.mock("electron", () => ({
  app: { getPath: () => join(tmpdir(), "cyberslots-diag-test") },
}));
vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  disposeIssuesCollector,
  normalizeInspectorIssue,
  resolveConsoleSourceMaps,
  resolveSourceMapPosition,
  runGetIssuesTool,
  runMemorySnapshotTool,
  summarizeSamplingProfile,
  validateMemorySnapshotArgs,
  type SourceMapV3,
} from "./diagnosticsTool";
import type { PageRef } from "./pageRef";
import type { PageToolResult } from "./toolResult";

function jsonOf(res: PageToolResult): Record<string, unknown> {
  const first = res.content[0];
  return JSON.parse(first?.type === "text" ? first.text : "{}") as Record<string, unknown>;
}

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: "https://diag.example/",
    pageTitle: "Diag",
    screenshot: undefined,
    screenshotAt: 0,
    sensitiveUids: new Set(),
    origin: "browser",
    ownsPage: true,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: { clear: vi.fn() } as unknown as PageRef["uidRegistry"],
    snapPage: undefined,
    lastSnapshotText: undefined,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("get_issues Audits 收集与脱敏", () => {
  it("normalizeInspectorIssue 提取 Cookie/CORS/MixedContent 等字段并脱敏 query token", () => {
    const entry = normalizeInspectorIssue({
      code: "CookieIssue",
      details: {
        cookieIssueDetails: {
          cookieUrl: "https://shop.example/pay?token=SECRET123",
          cookieExclusionReasons: ["ExcludeSameSiteNoneInsecure"],
          operation: "SetCookie",
        },
      },
    });
    expect(entry.code).toBe("CookieIssue");
    expect(entry.severity).toBe("error");
    expect(entry.url).toContain("token=***");
    expect(entry.url).not.toContain("SECRET123");
    expect(JSON.stringify(entry)).not.toContain("SECRET123");
  });

  it("runGetIssuesTool 收集、过滤、清空与 dispose", async () => {
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Audits.enable") {
        cdp.emit("Audits.issueAdded", {
          issue: {
            code: "MixedContentIssue",
            details: { mixedContentIssueDetails: { insecureURL: "http://cdn.example/a.js?api_key=K" } },
          },
        });
        cdp.emit("Audits.issueAdded", {
          issue: { code: "DeprecationIssue", details: { deprecationIssueDetails: { type: "Unload" } } },
        });
      }
      return {};
    });
    const ref = makeRef();
    const page = { url: () => "https://diag.example/?session=S1" } as unknown as Page;

    const filtered = await runGetIssuesTool(async () => cdp as unknown as CDPSession, ref, page, {
      code: "Mixed",
    });
    const fPayload = jsonOf(filtered) as { count: number; totalBuffered: number; issues: Array<{ code: string }> };
    expect(fPayload.count).toBe(1);
    expect(fPayload.totalBuffered).toBe(2);
    expect(fPayload.issues[0]?.code).toBe("MixedContentIssue");
    expect(JSON.stringify(fPayload)).not.toContain("S1");
    expect(JSON.stringify(fPayload)).not.toContain("api_key=K");

    const cleared = await runGetIssuesTool(async () => cdp as unknown as CDPSession, ref, page, { clear: true });
    expect(jsonOf(cleared).count).toBe(2);
    expect(ref.cdpIssues?.entries).toHaveLength(0);

    disposeIssuesCollector(ref);
    expect(ref.cdpIssues).toBeUndefined();
  });
});

describe("memory_snapshot 指标 / GC / 采样 / 原子堆快照", () => {
  it("metrics 与 gc 模式计算内存指标与释放字节数", async () => {
    let used = 20_000_000;
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async (method: string) => {
      if (method === "Performance.getMetrics") {
        return {
          metrics: [
            { name: "JSHeapUsedSize", value: used },
            { name: "JSHeapTotalSize", value: 32_000_000 },
            { name: "Nodes", value: 450 },
          ],
        };
      }
      if (method === "HeapProfiler.collectGarbage") {
        used = 12_500_000;
      }
      return {};
    });
    const page = { url: () => "https://diag.example/", evaluate: vi.fn(async () => null) } as unknown as Page;
    const ref = makeRef();

    const m = jsonOf(await runMemorySnapshotTool(async () => cdp as unknown as CDPSession, "s1", ref, page, {})) as {
      metrics: { JSHeapUsedSize: number; Nodes: number };
    };
    expect(m.metrics.JSHeapUsedSize).toBe(20_000_000);
    expect(m.metrics.Nodes).toBe(450);

    const gc = jsonOf(await runMemorySnapshotTool(async () => cdp as unknown as CDPSession, "s1", ref, page, { mode: "gc" })) as {
      before: { JSHeapUsedSize: number };
      after: { JSHeapUsedSize: number };
      freedBytes: number;
    };
    expect(gc.before.JSHeapUsedSize).toBe(20_000_000);
    expect(gc.after.JSHeapUsedSize).toBe(12_500_000);
    expect(gc.freedBytes).toBe(7_500_000);
  });

  it("sampling 排序 V8 分配热点；heap 流式原子写盘且失败时清理临时文件", async () => {
    const spots = summarizeSamplingProfile({
      callFrame: { functionName: "(root)", url: "", lineNumber: 0 },
      selfSize: 0,
      children: [
        { callFrame: { functionName: "leakArray", url: "https://diag.example/app.js?token=X", lineNumber: 12 }, selfSize: 512000 },
        { callFrame: { functionName: "smallAlloc", url: "https://diag.example/lib.js", lineNumber: 2 }, selfSize: 1024 },
      ],
    });
    expect(spots[0]?.functionName).toBe("leakArray");
    expect(spots[0]?.url).toContain("token=***");
    expect(spots[0]?.url).not.toContain("token=X");

    const dir = mkdtempSync(join(tmpdir(), "cs-heap-"));
    tempDirs.push(dir);
    const outFile = join(dir, "ok.heapsnapshot");

    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async (method: string) => {
      if (method === "HeapProfiler.stopSampling") {
        return {
          profile: {
            head: {
              callFrame: { functionName: "(root)", url: "" },
              children: [{ callFrame: { functionName: "bigAlloc", url: "https://diag.example/a.js", lineNumber: 4 }, selfSize: 99000 }],
            },
          },
        };
      }
      if (method === "HeapProfiler.takeHeapSnapshot") {
        cdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: '{"snapshot":' });
        cdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "{}}" });
      }
      return {};
    });
    const page = { url: () => "https://diag.example/" } as unknown as Page;
    const ref = makeRef();

    const samp = jsonOf(
      await runMemorySnapshotTool(async () => cdp as unknown as CDPSession, "s1", ref, page, { mode: "sampling", durationMs: 0 }),
    ) as { topAllocationSites: Array<{ functionName: string }> };
    expect(samp.topAllocationSites[0]?.functionName).toBe("bigAlloc");

    const heapOk = jsonOf(
      await runMemorySnapshotTool(async () => cdp as unknown as CDPSession, "s1", ref, page, { mode: "heap" }, outFile),
    ) as { ok: boolean; chunkCount: number };
    expect(heapOk.ok).toBe(true);
    expect(heapOk.chunkCount).toBe(2);
    expect(readFileSync(outFile, "utf8")).toBe('{"snapshot":{}}');

    const badFile = join(dir, "fail.heapsnapshot");
    cdp.send = vi.fn(async (method: string) => {
      if (method === "HeapProfiler.takeHeapSnapshot") throw new Error("oom");
      return {};
    });
    const heapFail = await runMemorySnapshotTool(async () => cdp as unknown as CDPSession, "s1", ref, page, { mode: "heap" }, badFile);
    expect(heapFail.isError).toBe(true);
    expect(existsSync(badFile)).toBe(false);
  });
});

describe("SourceMap v3 Base64-VLQ 解码与 Console 堆栈还原", () => {
  it("resolveSourceMapPosition 精确还原生成行列到源文件行列与符号名", async () => {
    const encodeVlq = (n: number): string => {
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      let v = n < 0 ? ((-n) << 1) + 1 : n << 1;
      let out = "";
      do {
        let d = v & 31;
        v >>>= 5;
        if (v > 0) d |= 32;
        out += chars[d]!;
      } while (v > 0);
      return out;
    };
    const seg = (gCol: number, src: number, sLine: number, sCol: number, name?: number) =>
      [gCol, src, sLine, sCol, ...(name !== undefined ? [name] : [])].map(encodeVlq).join("");

    const map: SourceMapV3 = {
      version: 3,
      sources: ["https://app.example/src/App.tsx?token=SECRET"],
      names: ["handleClick"],
      mappings: seg(10, 0, 41, 8, 0), // 0-based srcLine 41 -> 1-based 42; 0-based srcCol 8 -> 1-based 9
    };
    const pos = resolveSourceMapPosition(map, 1, 12);
    expect(pos).toEqual({
      source: "https://app.example/src/App.tsx?token=SECRET",
      line: 42,
      column: 9,
      name: "handleClick",
    });

    const page = {
      evaluate: vi.fn(async () => ({ "https://app.example/bundle.js": map })),
    } as unknown as Page;

    const mapped = await resolveConsoleSourceMaps(page, [
      {
        id: 1,
        level: "error",
        text: "TypeError: x\n    at foo (https://app.example/bundle.js:1:12)",
        source: "https://app.example/bundle.js:1:12",
        ts: 100,
      },
    ]);
    expect(mapped[0]?.mappedSource).toBe("https://app.example/src/App.tsx?token=***:42:9 (handleClick)");
    expect(mapped[0]?.mappedStack).toEqual(["handleClick@https://app.example/src/App.tsx?token=***:42:9"]);
  });

  it("回归：validateMemorySnapshotArgs 拦截非 heap 传 filePath；get_issues 去重+并发 reset+spill；heap 目标突变为 symlink 时失败退出；SourceMap 支持端口/sourceRoot/UTF-8 base64", async () => {
    expect(validateMemorySnapshotArgs({ mode: "sampling", filePath: "x.heapsnapshot" })).toMatch(/heap/);
    expect(validateMemorySnapshotArgs({ mode: "metrics", filePath: "x.heapsnapshot" })).toMatch(/heap/);

    // 1) get_issues 去重计数 + spillResult
    const cdpDup = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdpDup.send = vi.fn(async (method: string) => {
      if (method === "Audits.enable") {
        for (let i = 0; i < 3; i++) {
          cdpDup.emit("Audits.issueAdded", {
            issue: { code: "CookieIssue", details: { cookieIssueDetails: { cookieUrl: "https://diag.example/?token=TOK" } } },
          });
        }
      }
      return {};
    });
    const pageDup = { url: () => "https://diag.example/" } as unknown as Page;
    const refDup = makeRef();
    const spillSpy = vi.fn((_tool: string, text: string) => `SPILLED:${text.length}`);
    const dupRes = await runGetIssuesTool(async () => cdpDup as unknown as CDPSession, refDup, pageDup, {}, spillSpy);
    expect((dupRes.content[0] as { text: string }).text.startsWith("SPILLED:")).toBe(true);
    disposeIssuesCollector(refDup);

    // 2) get_issues 在 initial Audits.enable sleep(20) 窗口内被 disposeIssuesCollector 重置，不抛 NPE
    const cdpReset = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    const refReset = makeRef();
    cdpReset.send = vi.fn(async (method: string) => {
      if (method === "Audits.enable") {
        setTimeout(() => disposeIssuesCollector(refReset), 2);
      }
      return {};
    });
    const resetRes = await runGetIssuesTool(async () => cdpReset as unknown as CDPSession, refReset, pageDup, {});
    expect(resetRes.isError).toBe(true);

    // 3) mode=heap 若目标路径在导出过程中被替换为 symlink，安全中止不卡死且清理临时文件
    const dir = mkdtempSync(join(tmpdir(), "cs-heap-race-"));
    tempDirs.push(dir);
    const raceTarget = join(dir, "race.heapsnapshot");
    const decoy = join(dir, "decoy.txt");
    const cdpHeap = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdpHeap.send = vi.fn(async (method: string) => {
      if (method === "HeapProfiler.takeHeapSnapshot") {
        cdpHeap.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: '{"a":1}' });
        if (process.platform !== "win32") {
          symlinkSync(decoy, raceTarget);
        } else {
          throw new Error("simulated write failure");
        }
      }
      return {};
    });
    const heapRace = await runMemorySnapshotTool(
      async () => cdpHeap as unknown as CDPSession,
      "s1",
      makeRef(),
      pageDup,
      { mode: "heap" },
      raceTarget,
    );
    expect(heapRace.isError).toBe(true);

    // 4) SourceMap 端口冒号、sourceRoot 拼接与超 4KB 行尾 UTF-8 inline base64
    const mapWithRoot: SourceMapV3 = {
      version: 3,
      sourceRoot: "https://app.example/src/",
      sources: ["组件.ts?secret=NOPE"],
      names: ["点击"],
      mappings: "AAAAA",
    };
    const inlineB64 = Buffer.from(JSON.stringify(mapWithRoot), "utf8").toString("base64");
    const paddedBundle = `${"console.log(1);\n".repeat(400)}//# sourceMappingURL=data:application/json;base64,${inlineB64}`;
    let capturedScript = "";
    const pagePort = {
      evaluate: vi.fn(async (expr: string) => {
        capturedScript = expr;
        const fakeFetch = async (u: string) => ({
          ok: u === "http://localhost:3000/assets/app.js",
          text: async () => paddedBundle,
        });
        const evalFn = new Function("location", "fetch", `return ${expr};`);
        return evalFn({ origin: "http://localhost:3000" }, fakeFetch);
      }),
    } as unknown as Page;
    const portMapped = await resolveConsoleSourceMaps(pagePort, [
      {
        id: 2,
        level: "error",
        text: "Error at http://localhost:3000/assets/app.js:1:1",
        source: "http://localhost:3000/assets/app.js:1:1",
        ts: 200,
      },
    ]);
    expect(capturedScript).toContain("TextDecoder");
    expect(portMapped[0]?.mappedSource).toBe("https://app.example/src/%E7%BB%84%E4%BB%B6.ts?secret=***:1:1 (点击)");
    expect(portMapped[0]?.mappedStack).toEqual(["点击@https://app.example/src/%E7%BB%84%E4%BB%B6.ts?secret=***:1:1"]);
  });

  it("A-M1/A-M6/A-M7/A-M8 跨 await 切源中止、流式 SourceMap 限额与重定向校验、背压与权限位", async () => {
    // 1) A-M1: sampling 期间 assertContext 失配 → 停止采样并拦截回传
    const cdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
    cdp.send = vi.fn(async () => ({ profile: { head: { callFrame: { functionName: "leak" }, selfSize: 100, children: [] } } }));
    let guardErr: string | undefined;
    const ref = makeRef();
    const page = { url: () => "https://a.example/" } as unknown as Page;
    const sampPromise = runMemorySnapshotTool(
      async () => cdp as unknown as CDPSession,
      "s1",
      ref,
      page,
      { mode: "sampling", durationMs: 30 },
      undefined,
      undefined,
      { assertContext: () => guardErr },
    );
    await new Promise((r) => setTimeout(r, 10));
    guardErr = "页面源站在读取期间已变化，已中止读取；请重新核对后再试";
    const sampRes = await sampPromise;
    expect(sampRes.isError).toBe(true);
    expect((sampRes.content[0] as { text: string }).text).toContain("源站在读取期间已变化");

    // 2) A-M7: heap 流背压缓冲区超限中止并清理 .tmp
    const dir = mkdtempSync(join(tmpdir(), "cs-heap-perm-"));
    try {
      const appHeapDir = join(dir, "app-heaps");
      const bpCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
      bpCdp.send = vi.fn(async (m: string) => {
        if (m === "HeapProfiler.takeHeapSnapshot") {
          bpCdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "a".repeat(128 * 1024) });
          bpCdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "b".repeat(9 * 1024 * 1024) });
        }
        return {};
      });
      const bpRes = await runMemorySnapshotTool(
        async () => bpCdp as unknown as CDPSession,
        "s1",
        makeRef(),
        page,
        { mode: "heap" },
        undefined,
        appHeapDir,
      );
      expect(bpRes.isError).toBe(true);
      expect((bpRes.content[0] as { text: string }).text).toContain("背压");

      // 3) A-M8: 默认目录收紧 0o700/0o600；自定义 workspace 目录不改写父目录权限
      const okCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
      okCdp.send = vi.fn(async (m: string) => {
        if (m === "HeapProfiler.takeHeapSnapshot") {
          okCdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "{\"snapshot\":{}}" });
        }
        return {};
      });
      const appOut = await runMemorySnapshotTool(
        async () => okCdp as unknown as CDPSession,
        "s-app",
        makeRef(),
        page,
        { mode: "heap" },
        undefined,
        join(appHeapDir, "owned"),
      );
      const appParsed = jsonOf(appOut);
      const ownedDir = join(appHeapDir, "owned");
      if (process.platform !== "win32") {
        expect(statSync(ownedDir).mode & 0o777).toBe(0o700);
        expect(statSync(appParsed.filePath as string).mode & 0o777).toBe(0o600);
      }

      const wsDir = join(dir, "workspace-out");
      mkdirSync(wsDir, { recursive: true, mode: 0o755 });
      chmodSync(wsDir, 0o755);
      const customTarget = join(wsDir, "user.heapsnapshot");
      await runMemorySnapshotTool(
        async () => okCdp as unknown as CDPSession,
        "s-ws",
        makeRef(),
        page,
        { mode: "heap" },
        customTarget,
      );
      // Windows 不支持 POSIX mode：chmod 只切只读位，目录 statSync 恒报 0o666（实测 438），
      // 权限断言只在 POSIX 有意义（产品侧 chmod 亦已按平台静默跳过，见 diagnosticsTool）。
      if (process.platform !== "win32") {
        expect(statSync(wsDir).mode & 0o777).toBe(0o755);
        expect(statSync(customTarget).mode & 0o777).toBe(0o600);
      } else {
        // 无 mode 可验时仍确认自定义目标写成功（证明没有越权改写/跳过落盘）。
        expect(existsSync(customTarget)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }

    // 4) A-M6: SourceMap 拒绝跨域重定向响应 + 流式超限 cancel reader
    let canceled = false;
    const smPage = {
      evaluate: vi.fn(async (expr: string) => {
        const fakeFetch = async (u: string) => {
          if (u.endsWith("/redir.js")) {
            return { ok: true, url: "https://evil.example/evil.js", body: { cancel: vi.fn() } };
          }
          let step = 0;
          return {
            ok: true,
            url: u,
            headers: new Headers(),
            body: {
              getReader: () => ({
                read: async () =>
                  step++ < 4
                    ? { done: false, value: new Uint8Array(2 * 1024 * 1024) }
                    : { done: true, value: undefined },
                cancel: async () => {
                  canceled = true;
                },
                releaseLock: () => undefined,
              }),
            },
          };
        };
        const fn = new Function("location", "fetch", `return ${expr};`);
        return fn({ origin: "https://app.example" }, fakeFetch);
      }),
    } as unknown as Page;
    const smOut = await resolveConsoleSourceMaps(smPage, [
      { id: 1, level: "error", text: "at https://app.example/redir.js:1:1", source: "https://app.example/redir.js:1:1", ts: 1 },
      { id: 2, level: "error", text: "at https://app.example/huge.js:1:1", source: "https://app.example/huge.js:1:1", ts: 2 },
    ]);
    expect(smOut[0]?.mappedSource).toBeUndefined();
    expect(smOut[1]?.mappedSource).toBeUndefined();
    expect(canceled).toBe(true);
  });

  it("mainLang=en 时 sampling 中止、heap 背压超限返回英文提示", async () => {
    setMainLang("en");
    try {
      const ctl = new AbortController();
      ctl.abort();
      const page = { url: () => "https://diag.example/" } as unknown as Page;
      const abortedSampling = await runMemorySnapshotTool(
        async () => ({ send: vi.fn(async () => ({})) } as unknown as CDPSession),
        "s1",
        makeRef(),
        page,
        { mode: "sampling", durationMs: 10 },
        undefined,
        undefined,
        { signal: ctl.signal },
      );
      expect(abortedSampling.isError).toBe(true);
      expect((abortedSampling.content[0] as { text: string }).text).toBe(
        "Session recycled or turn ended; action not executed",
      );

      const dir = mkdtempSync(join(tmpdir(), "cs-heap-en-"));
      try {
        const bpCdp = new EventEmitter() as EventEmitter & { send: ReturnType<typeof vi.fn> };
        bpCdp.send = vi.fn(async (m: string) => {
          if (m === "HeapProfiler.takeHeapSnapshot") {
            bpCdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "a".repeat(128 * 1024) });
            bpCdp.emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "b".repeat(9 * 1024 * 1024) });
          }
          return {};
        });
        const bpRes = await runMemorySnapshotTool(
          async () => bpCdp as unknown as CDPSession,
          "s1",
          makeRef(),
          page,
          { mode: "heap" },
          undefined,
          join(dir, "heaps"),
        );
        expect(bpRes.isError).toBe(true);
        expect((bpRes.content[0] as { text: string }).text).toContain(
          "Heap snapshot write backpressure buffer limit exceeded; aborted to prevent memory buildup",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    } finally {
      setMainLang("zh");
    }
  });
});
