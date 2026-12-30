/**
 * downloads —— 当前 Agent 自己页签的下载清单、终态等待与落盘完整性校验。
 * 绝对路径永不离开主进程；SHA-256 由宿主从安全文件描述符流式计算。
 */
import { L } from "../i18n";

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
import type {
  AgentDownloadReadResult,
  AgentDownloadSnapshotItem,
  AgentDownloadVerifyResult,
} from "../webbrowser/downloadAgent";
import { errorEnvelopeResult } from "./errorEnvelope";
import { textResult, type PageToolResult } from "./toolResult";
export { DOWNLOADS_TOOL_DEF } from "./toolDefs";
export { validateDownloadsArgs } from "./toolArgSpecs/inspectArgs";

export interface DownloadsToolHost {
  agentDownloadSnapshot?: (
    sessionId: string,
    originTabKey?: string,
  ) => Promise<AgentDownloadSnapshotItem[]>;
  agentDownloadVerify?: (
    sessionId: string,
    id: string,
    originTabKey?: string,
  ) => Promise<AgentDownloadVerifyResult>;
  agentDownloadRead?: (
    sessionId: string,
    id: string,
    originTabKey?: string,
  ) => Promise<AgentDownloadReadResult>;
}

function json(value: unknown, isError = false): PageToolResult {
  return textResult(JSON.stringify(value), isError);
}

function unsupported(capability = "downloads"): PageToolResult {
  const hint = L(
    "当前宿主没有内置下载记录；请在 builtin 模式的 agent 页签中触发下载",
    "The current host has no built-in download ledger; trigger downloads from an agent tab in builtin mode",
  );
  return errorEnvelopeResult({
    errorCode: "CAPABILITY_UNSUPPORTED",
    category: "policy",
    recoverable: false,
    error: hint,
    hint,
    extra: { capability },
  });
}

function terminal(item: AgentDownloadSnapshotItem): boolean {
  return item.state === "completed" || item.state === "cancelled" || item.state === "interrupted";
}

export async function runDownloadsTool(
  host: DownloadsToolHost,
  sessionId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  originTabKey?: string,
): Promise<PageToolResult> {
  const action = args.action;
  if (action === "read") {
    if (!host.agentDownloadRead) return unsupported("downloadRead");
    const id = String(args.id ?? "").trim();
    const read =
      originTabKey !== undefined
        ? await host.agentDownloadRead(sessionId, id, originTabKey)
        : await host.agentDownloadRead(sessionId, id);
    if (!read.ok) {
      const isBinary = read.reason === "binary-file";
      return errorEnvelopeResult({
        errorCode: isBinary ? "DOWNLOAD_BINARY_UNSUPPORTED" : "DOWNLOAD_READ_FAILED",
        category: "runtime",
        recoverable: false,
        error: isBinary
          ? L(
              `下载文件为二进制格式（${read.detectedType ?? "binary"}），不支持文本读取`,
              `Downloaded file is binary (${read.detectedType ?? "binary"}) and cannot be read as text`,
            )
          : L(`读取下载文件失败：${read.reason}`, `Failed to read downloaded file: ${read.reason}`),
        extra: { ...read },
      });
    }
    return json({
      ok: true,
      id: read.id,
      name: read.name,
      sizeBytes: read.sizeBytes,
      readBytes: read.readBytes,
      truncated: read.truncated,
      content: read.content,
      redactedUrl: read.redactedUrl,
      host: read.host,
    });
  }
  if (action === "verify") {
    if (!host.agentDownloadVerify) return unsupported();
    const id = String(args.id ?? "").trim();
    const verification =
      originTabKey !== undefined
        ? await host.agentDownloadVerify(sessionId, id, originTabKey)
        : await host.agentDownloadVerify(sessionId, id);
    if (!verification.ok) {
      return errorEnvelopeResult({
        errorCode: "DOWNLOAD_VERIFY_FAILED",
        category: "runtime",
        recoverable: false,
        error: L(`下载校验失败：${verification.reason}`, `Download verification failed: ${verification.reason}`),
        extra: { ...verification },
      });
    }
    if (!verification.sizeMatch) {
      return errorEnvelopeResult({
        errorCode: "DOWNLOAD_SIZE_MISMATCH",
        category: "runtime",
        recoverable: false,
        error: L("下载落盘字节数与记录不符", "Downloaded file size does not match recorded receivedBytes"),
        extra: { id, verification },
      });
    }
    return json({ ok: true, id, verification });
  }
  if (!host.agentDownloadSnapshot) return unsupported();
  if (action === "list") {
    // 必须保留 host 作为接收者（BuiltinBrowserHost 为 class 实例，拆方法会丢 this）
    const downloads =
      originTabKey !== undefined
        ? await host.agentDownloadSnapshot(sessionId, originTabKey)
        : await host.agentDownloadSnapshot(sessionId);
    return json({ ok: true, count: downloads.length, downloads });
  }
  const id = String(args.id ?? "").trim();

  const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000;
  const startedAt = Date.now();
  const readSnapshot = () =>
    originTabKey !== undefined
      ? host.agentDownloadSnapshot!(sessionId, originTabKey)
      : host.agentDownloadSnapshot!(sessionId);
  let baselineIds: Set<string> | undefined;
  let initialActiveIds: Set<string> | undefined;
  let pinnedId = id;
  for (;;) {
    if (signal?.aborted) {
      return errorEnvelopeResult({
        errorCode: "DOWNLOAD_WAIT_CANCELLED",
        category: "runtime",
        recoverable: true,
        error: L("等待下载已取消", "Download wait cancelled"),
        extra: pinnedId ? { id: pinnedId } : undefined,
      });
    }
    const downloads = await readSnapshot();
    let item: AgentDownloadSnapshotItem | undefined;
    if (id) {
      item = downloads.find((entry) => entry.id === id);
      if (!item) {
        return errorEnvelopeResult({
          errorCode: "DOWNLOAD_NOT_FOUND",
          category: "runtime",
          recoverable: false,
          error: L(`未找到下载记录：${id}`, `Download not found: ${id}`),
          extra: { id },
        });
      }
    } else if (pinnedId) {
      // 仅从最新快照查找已锁定记录；若因 taint/淘汰消失则保持 undefined（绝不复用旧元数据泄漏）。
      item = downloads.find((entry) => entry.id === pinnedId);
    } else {
      if (!baselineIds) {
        baselineIds = new Set(downloads.map((entry) => entry.id));
        initialActiveIds = new Set(downloads.filter((entry) => !terminal(entry)).map((entry) => entry.id));
      }
      // Prefer newly started downloads (not present when wait began), otherwise any download that was active at start.
      item =
        downloads.find((entry) => !baselineIds!.has(entry.id)) ??
        downloads.find((entry) => initialActiveIds!.has(entry.id));
      if (item) pinnedId = item.id;
    }
    if (item && terminal(item)) {
      if (item.state !== "completed") {
        return errorEnvelopeResult({
          errorCode: "DOWNLOAD_NOT_COMPLETED",
          category: "runtime",
          recoverable: false,
          error: L(`下载未完成（${item.state}）`, `Download did not complete (${item.state})`),
          extra: { download: item },
        });
      }
      if (item.sizeMatch === false) {
        return errorEnvelopeResult({
          errorCode: "DOWNLOAD_SIZE_MISMATCH",
          category: "runtime",
          recoverable: false,
          error: L("下载落盘字节数与记录不符", "Downloaded file size does not match recorded receivedBytes"),
          extra: { download: item },
        });
      }
      return json({ ok: true, download: item });
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      return errorEnvelopeResult({
        errorCode: "DOWNLOAD_WAIT_TIMEOUT",
        category: "timeout",
        recoverable: true,
        error: L(`等待下载超时（${timeoutMs}ms）`, `Download wait timed out (${timeoutMs}ms)`),
        extra: {
          ...(id ? { id } : {}),
          timeoutMs,
          ...(item ? { lastKnown: item } : {}),
        },
      });
    }
    await sleep(Math.min(200, Math.max(1, timeoutMs - elapsed)), signal);
  }
}
