import { describe, expect, it, vi } from "vitest";

import { runDownloadsTool, validateDownloadsArgs, type DownloadsToolHost } from "./downloadTool";
import type { AgentDownloadSnapshotItem } from "../webbrowser/downloadAgent";

function item(patch: Partial<AgentDownloadSnapshotItem> = {}): AgentDownloadSnapshotItem {
  return {
    id: "d1",
    name: "report.pdf",
    state: "completed",
    receivedBytes: 3,
    totalBytes: 3,
    startedAt: 1,
    endedAt: 2,
    landed: true,
    sizeBytes: 3,
    sizeMatch: true,
    redactedUrl: "https://a.example/report.pdf",
    host: "a.example",
    ...patch,
  };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

describe("downloads MCP 只读工具", () => {
  it("参数校验要求 action/id 与有界 timeout", () => {
    expect(validateDownloadsArgs({ action: "list" })).toBeUndefined();
    expect(validateDownloadsArgs({ action: "wait" })).toBeUndefined();
    expect(validateDownloadsArgs({ action: "verify" })).toContain("id");
    expect(validateDownloadsArgs({ action: "read" })).toContain("id");
    expect(validateDownloadsArgs({ action: "verify", id: "d1", timeoutMs: 120_000 })).toBeUndefined();
    expect(validateDownloadsArgs({ action: "wait", id: "d1", timeoutMs: 120_001 })).toContain("timeoutMs");
  });

  it("list 只返回宿主投影，wait 返回完成项（变异点：泄漏绝对路径/误报等待 → 红）", async () => {
    const snapshot = vi.fn(async () => [item()]);
    const host: DownloadsToolHost = { agentDownloadSnapshot: snapshot };
    const listed = await runDownloadsTool(host, "s1", { action: "list" });
    expect(JSON.parse(textOf(listed))).toMatchObject({ ok: true, count: 1 });
    expect(textOf(listed)).not.toContain("savePath");
    expect(textOf(listed)).not.toContain("/home/");

    const waited = await runDownloadsTool(host, "s1", { action: "wait", id: "d1" });
    expect(waited.isError).toBeUndefined();
    expect(JSON.parse(textOf(waited))).toMatchObject({ ok: true, download: { id: "d1", state: "completed" } });
  });

  it("verify 大小不符是可识别失败而不是 ok:true（变异点：吞 sizeMatch:false → 红）", async () => {
    const host: DownloadsToolHost = {
      agentDownloadVerify: async () => ({ ok: true, id: "d1", sizeBytes: 4, sha256: "abc", sizeMatch: false }),
    };
    const result = await runDownloadsTool(host, "s1", { action: "verify", id: "d1" });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({
      ok: false,
      errorCode: "DOWNLOAD_SIZE_MISMATCH",
      verification: { sizeMatch: false },
    });
  });

  it("非 builtin 能力缺失与跨会话 not-found 均结构化", async () => {
    const unsupported = await runDownloadsTool({}, "s1", { action: "list" });
    expect(JSON.parse(textOf(unsupported))).toMatchObject({ errorCode: "CAPABILITY_UNSUPPORTED" });
    const missing = await runDownloadsTool(
      { agentDownloadSnapshot: async () => [] },
      "s1",
      { action: "wait", id: "other-session" },
    );
    expect(missing.isError).toBe(true);
    expect(JSON.parse(textOf(missing))).toMatchObject({ errorCode: "DOWNLOAD_NOT_FOUND" });
  });

  it("class 实例宿主在 list/wait/verify 均保留 this 绑定（变异点：解构 host.agentDownloadSnapshot → TypeError 红）", async () => {
    class BuiltinLikeDownloadHost implements DownloadsToolHost {
      private readonly ledger = new Map<string, AgentDownloadSnapshotItem[]>([
        ["s1", [item({ id: "d-class", name: "bundle.bin" })]],
      ]);

      async agentDownloadSnapshot(sessionId: string): Promise<AgentDownloadSnapshotItem[]> {
        return this.ledger.get(sessionId) ?? [];
      }

      async agentDownloadVerify(sessionId: string, id: string) {
        const hit = (this.ledger.get(sessionId) ?? []).find((entry) => entry.id === id);
        if (!hit) return { ok: false as const, id, reason: "not-found" as const };
        return { ok: true as const, id, sizeBytes: hit.receivedBytes, sha256: "deadbeef", sizeMatch: true };
      }
    }

    const host = new BuiltinLikeDownloadHost();
    const listed = await runDownloadsTool(host, "s1", { action: "list" });
    expect(listed.isError).toBeUndefined();
    expect(JSON.parse(textOf(listed))).toMatchObject({ ok: true, count: 1, downloads: [{ id: "d-class" }] });

    const waited = await runDownloadsTool(host, "s1", { action: "wait", id: "d-class" });
    expect(waited.isError).toBeUndefined();
    expect(JSON.parse(textOf(waited))).toMatchObject({ ok: true, download: { id: "d-class" } });

    const verified = await runDownloadsTool(host, "s1", { action: "verify", id: "d-class" });
    expect(verified.isError).toBeUndefined();
    expect(JSON.parse(textOf(verified))).toMatchObject({ ok: true, id: "d-class", verification: { sha256: "deadbeef" } });
  });

  it("显式传 originTabKey 时透传至 snapshot/verify（变异点：吞掉 originTabKey → 红）", async () => {
    const snapshot = vi.fn(async (_sid: string, originTabKey?: string) =>
      originTabKey === "2:tab-a" ? [item({ id: "d-a" })] : [],
    );
    const verify = vi.fn(async (_sid: string, id: string, originTabKey?: string) =>
      originTabKey === "2:tab-a"
        ? { ok: true as const, id, sizeBytes: 3, sha256: "aaa", sizeMatch: true }
        : { ok: false as const, id, reason: "not-found" as const },
    );
    const host: DownloadsToolHost = { agentDownloadSnapshot: snapshot, agentDownloadVerify: verify };

    const okList = await runDownloadsTool(host, "s1", { action: "list" }, undefined, "2:tab-a");
    expect(snapshot).toHaveBeenCalledWith("s1", "2:tab-a");
    expect(JSON.parse(textOf(okList))).toMatchObject({ ok: true, count: 1 });

    const missList = await runDownloadsTool(host, "s1", { action: "list" }, undefined, "2:tab-b");
    expect(JSON.parse(textOf(missList))).toMatchObject({ ok: true, count: 0 });

    const missVerify = await runDownloadsTool(host, "s1", { action: "verify", id: "d-a" }, undefined, "2:tab-b");
    expect(verify).toHaveBeenCalledWith("s1", "d-a", "2:tab-b");
    expect(missVerify.isError).toBe(true);
    expect(JSON.parse(textOf(missVerify))).toMatchObject({ errorCode: "DOWNLOAD_VERIFY_FAILED", reason: "not-found" });
  });

  it("Step 3.3：downloads read 校验拒绝路径样式 id，正常执行透传 originTabKey 与 this 绑定并结构化拒绝二进制", async () => {
    expect(validateDownloadsArgs({ action: "read", id: "dl-123" })).toBeUndefined();
    expect(validateDownloadsArgs({ action: "read" })).toContain("id");
    for (const badId of ["/etc/passwd", "../secret.txt", "sub\\file.txt", "C:file.txt", "dl\0bad"]) {
      expect(validateDownloadsArgs({ action: "read", id: badId }), `reject ${badId}`).toBeTruthy();
    }

    const readSpy = vi.fn(async (_sid: string, id: string, originTabKey?: string) => {
      if (id === "dl-bin") {
        return { ok: false as const, id, reason: "binary-file" as const, detectedType: "png" };
      }
      if (originTabKey !== "3:tab-a") {
        return { ok: false as const, id, reason: "not-found" as const };
      }
      return {
        ok: true as const,
        id,
        name: "export.csv",
        sizeBytes: 12,
        readBytes: 12,
        truncated: false,
        content: "a,b\n1,2\n",
        redactedUrl: "https://a.example/export.csv",
        host: "a.example",
      };
    });
    const host: DownloadsToolHost = { agentDownloadRead: readSpy };

    const okRes = await runDownloadsTool(host, "s1", { action: "read", id: "dl-1" }, undefined, "3:tab-a");
    expect(okRes.isError).toBeUndefined();
    expect(readSpy).toHaveBeenCalledWith("s1", "dl-1", "3:tab-a");
    expect(JSON.parse(textOf(okRes))).toMatchObject({
      ok: true,
      id: "dl-1",
      name: "export.csv",
      truncated: false,
      content: "a,b\n1,2\n",
    });
    expect(textOf(okRes)).not.toContain("savePath");

    const binRes = await runDownloadsTool(host, "s1", { action: "read", id: "dl-bin" }, undefined, "3:tab-a");
    expect(binRes.isError).toBe(true);
    expect(JSON.parse(textOf(binRes))).toMatchObject({
      ok: false,
      errorCode: "DOWNLOAD_BINARY_UNSUPPORTED",
      reason: "binary-file",
      detectedType: "png",
    });

    const wrongTab = await runDownloadsTool(host, "s1", { action: "read", id: "dl-1" }, undefined, "3:tab-b");
    expect(wrongTab.isError).toBe(true);
    expect(JSON.parse(textOf(wrongTab))).toMatchObject({
      ok: false,
      errorCode: "DOWNLOAD_READ_FAILED",
      reason: "not-found",
    });

    const unsupported = await runDownloadsTool({}, "s1", { action: "read", id: "dl-1" });
    expect(unsupported.isError).toBe(true);
    expect(JSON.parse(textOf(unsupported))).toMatchObject({
      errorCode: "CAPABILITY_UNSUPPORTED",
      capability: "downloadRead",
    });
  });

  it("P2-3：downloads wait 可不传 id 等待下一次新下载完成", async () => {
    let calls = 0;
    const host: DownloadsToolHost = {
      agentDownloadSnapshot: vi.fn(async () => {
        calls++;
        if (calls === 1) return [];
        return [
          {
            id: "dl-next",
            name: "next.txt",
            state: calls >= 3 ? ("completed" as const) : ("progressing" as const),
            receivedBytes: 5,
            totalBytes: 5,
            sizeMatch: calls >= 3 ? true : undefined,
            landed: calls >= 3,
            startedAt: 1,
            updatedAt: calls,
            unread: calls >= 3,
            redactedUrl: "https://a.example/next.txt",
            host: "a.example",
          },
        ];
      }),
    };
    const res = await runDownloadsTool(host, "s1", { action: "wait", timeoutMs: 2_000 });
    expect(res.isError).toBeUndefined();
    expect(JSON.parse(textOf(res))).toMatchObject({
      ok: true,
      download: { id: "dl-next", state: "completed", sizeMatch: true },
    });
    expect(textOf(res)).not.toContain("savePath");
  });

  it("P1-8：downloads wait 无 id 时若匹配记录被 taint 移出快照，超时绝不经旧缓存泄漏元数据", async () => {
    let calls = 0;
    const host: DownloadsToolHost = {
      agentDownloadSnapshot: vi.fn(async () => {
        calls++;
        if (calls === 1) return [];
        if (calls === 2) {
          return [{
            id: "dl-secret",
            name: "secret-export.csv",
            state: "progressing" as const,
            receivedBytes: 1,
            totalBytes: 10,
            landed: false,
            startedAt: 1,
            updatedAt: 2,
            unread: false,
            redactedUrl: "https://secret.example/export.csv",
            host: "secret.example",
          }];
        }
        return [];
      }),
    };
    const res = await runDownloadsTool(host, "s1", { action: "wait", timeoutMs: 350 });
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain("dl-secret");
    expect(textOf(res)).not.toContain("secret-export.csv");
    expect(textOf(res)).not.toContain("secret.example");
  });
});
