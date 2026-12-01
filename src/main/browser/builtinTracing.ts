/**
 * builtinTracing —— Builtin 模式 Electron `contentTracing` 性能 Trace 兜底（契约 448 叶子）。
 *
 * Electron WebContentsDebugger 页面级会话通常不开放 CDP `Tracing.start`，调用会报
 * 'Tracing' wasn't found / not supported；本模块围绕注入的 Electron `contentTracing` 驱动
 * 实现等价采样，强制互斥锁与临时 trace 文件事后 `rmSync(..., { force: true })` 清理。
 */

import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { L } from "../i18n";
import type { TraceEventRaw } from "./performanceTool";

export interface ContentTracingDriver {
  startRecording(options: Record<string, unknown>): Promise<void>;
  stopRecording(resultFilePath?: string): Promise<string>;
}

export interface BuiltinTraceOutput {
  events: TraceEventRaw[];
  truncated: boolean;
  rawTraceJson?: string;
}

const DEFAULT_MAX_EVENTS = 150_000;

export function parseContentTracePayload(
  rawText: string,
  maxEvents = DEFAULT_MAX_EVENTS,
): { events: TraceEventRaw[]; truncated: boolean } {
  const parsed = JSON.parse(rawText) as { traceEvents?: TraceEventRaw[] } | TraceEventRaw[];
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.traceEvents)
      ? parsed.traceEvents
      : [];
  if (list.length <= maxEvents) {
    return { events: list, truncated: false };
  }
  return { events: list.slice(0, maxEvents), truncated: true };
}

export class BuiltinTracingCoordinator {
  private activeSessionId: string | undefined;
  private tempPath: string | undefined;
  private seq = 0;

  constructor(private readonly driver: ContentTracingDriver) {}

  isRecording(): boolean {
    return this.activeSessionId !== undefined;
  }

  activeOwnerSession(): string | undefined {
    return this.activeSessionId;
  }

  async start(sessionId: string, categories: readonly string[]): Promise<void> {
    if (this.activeSessionId !== undefined) {
      throw new Error(
        this.activeSessionId === sessionId
          ? L(
              "TRACE_ALREADY_ACTIVE: 当前会话已在进行性能 Trace",
              "TRACE_ALREADY_ACTIVE: Current session already has an active performance trace",
            )
          : L(
              "TRACE_BUSY: 宿主 contentTracing 正在被另一会话占用，请稍后再试",
              "TRACE_BUSY: Host contentTracing is currently in use by another session; retry shortly",
            ),
      );
    }
    this.activeSessionId = sessionId;
    const file = join(tmpdir(), `cyberslots-trace-${process.pid}-${++this.seq}-${Date.now()}.json`);
    this.tempPath = file;
    try {
      await this.driver.startRecording({
        included_categories: [...categories],
      });
    } catch (err) {
      this.activeSessionId = undefined;
      this.tempPath = undefined;
      rmSync(file, { force: true });
      throw err;
    }
  }

  async stop(
    sessionId: string,
    opts?: { maxEvents?: number; keepRawJson?: boolean },
  ): Promise<BuiltinTraceOutput> {
    if (this.activeSessionId !== sessionId) {
      throw new Error(
        L(
          "TRACE_NOT_OWNER: 当前会话未持有宿主性能 Trace",
          "TRACE_NOT_OWNER: Current session does not own an active host performance trace",
        ),
      );
    }
    const targetFile = this.tempPath;
    let outputFile = targetFile;
    try {
      const recordedPath = await this.driver.stopRecording(targetFile);
      if (typeof recordedPath === "string" && recordedPath.trim()) {
        outputFile = recordedPath.trim();
      }
      if (!outputFile) {
        return { events: [], truncated: false };
      }
      const rawText = readFileSync(outputFile, "utf8");
      const { events, truncated } = parseContentTracePayload(
        rawText,
        opts?.maxEvents ?? DEFAULT_MAX_EVENTS,
      );
      return {
        events,
        truncated,
        ...(opts?.keepRawJson ? { rawTraceJson: rawText } : {}),
      };
    } finally {
      this.activeSessionId = undefined;
      this.tempPath = undefined;
      if (targetFile) rmSync(targetFile, { force: true });
      if (outputFile && outputFile !== targetFile) rmSync(outputFile, { force: true });
    }
  }

  async cancelIfOwned(sessionId: string): Promise<void> {
    if (this.activeSessionId !== sessionId) return;
    await this.stop(sessionId).catch(() => {
      this.activeSessionId = undefined;
      if (this.tempPath) rmSync(this.tempPath, { force: true });
      this.tempPath = undefined;
    });
  }
}
