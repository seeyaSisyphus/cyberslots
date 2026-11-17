import { describe, expect, it, vi } from "vitest";

import { onNetRequest } from "./netCapture";
import { handleConsoleMessage, handleDidFailNavigation, handleDidNavigate, handleDidStartNavigation } from "./webSessionPartition";
import type { WebGroup, WebTab } from "./webBrowserTypes";

function tabOf(owner: "agent" | "user"): WebTab {
  return {
    id: "tab-1",
    owner,
    debugDocumentSeq: 1,
    debugPreserve: false,
    netNavPending: false,
    consoleLog: [],
    consoleSeq: 0,
    consoleErrors: [],
    consoleErrorEntries: [],
    netLog: [],
    netMime: new Map(),
    netExtra: new Map(),
    netSessions: new Map(),
    netDisabledSessions: new Set(),
    netFinished: new Set(),
    netHop: new Map(),
    netBodyBytes: 0,
    netErrors: [],
    netErrorEntries: [],
    captureReady: true,
    dbg: null,
    debugPending: { console: [], network: [] },
    debugWatch: false,
  } as unknown as WebTab;
}

function request(id: string) {
  return { requestId: id, type: "XHR", request: { method: "GET", url: `https://a.example/${id}`, headers: {} } };
}

function emitConsole(tab: WebTab, text: string): void {
  handleConsoleMessage({
    g: { sessionId: "s1" } as WebGroup,
    tab,
    level: "error",
    message: text,
    sourceId: "https://a.example/app.js",
    lineNumber: 1,
    debugPush: vi.fn(),
    pushState: vi.fn(),
  });
}

describe("文档提交边界与导航证据", () => {
  it("agent 在导航开始时用待提交代次，提交后才切当前文档并保留历史", () => {
    const tab = tabOf("agent");
    emitConsole(tab, "old-error");
    onNetRequest(tab, request("old"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    emitConsole(tab, "new-error");
    onNetRequest(tab, request("new"), vi.fn());

    expect(tab.debugDocumentSeq).toBe(1);
    expect(tab.debugPendingDocumentSeq).toBe(2);
    expect(tab.netRequestDocuments?.get("new")).toBe(2);
    handleDidNavigate("s1", tab, true, vi.fn());
    expect(tab.debugDocumentSeq).toBe(2);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    expect(tab.consoleLog.map((entry) => entry.navigationId)).toEqual([1, 2]);
    expect(tab.netLog.map((entry) => entry.navigationId)).toEqual([1, 2]);
    expect(tab.netLog[1]!.navStart).toBe(true);
  });

  it("pushState/hash 等 same-document 导航不推进代次也不清用户 tab 证据", () => {
    const tab = tabOf("user");
    emitConsole(tab, "current-error");
    onNetRequest(tab, request("current"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn(), true);

    expect(tab.debugDocumentSeq).toBe(1);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    expect(tab.consoleLog).toHaveLength(1);
    expect(tab.netLog).toHaveLength(1);
    expect(tab.consoleErrorEntries?.[0]?.navigationId).toBe(1);
  });

  it("失败或取消导航保留旧文档，并把未提交尝试标为未知而非当前文档", () => {
    const tab = tabOf("user");
    emitConsole(tab, "old-error");
    onNetRequest(tab, request("old"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    onNetRequest(tab, request("aborted"), vi.fn());
    handleDidFailNavigation(tab, true);

    expect(tab.debugDocumentSeq).toBe(1);
    expect(tab.debugPendingDocumentSeq).toBeUndefined();
    expect(tab.netLog.map((entry) => [entry.id, entry.navigationId])).toEqual([["old", 1], ["aborted", 0]]);
    expect(tab.netRequestDocuments?.get("aborted")).toBe(0);
    expect(tab.consoleLog.map((entry) => entry.navigationId)).toEqual([1]);
  });

  it("非 preserve 用户 tab 提交时只清旧 console，网络证据按代次全部保留", () => {
    const tab = tabOf("user");
    emitConsole(tab, "old-error");
    onNetRequest(tab, request("old"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    emitConsole(tab, "new-error");
    onNetRequest(tab, request("new"), vi.fn());
    handleDidNavigate("s1", tab, true, vi.fn());

    expect(tab.consoleLog.map((entry) => [entry.text, entry.navigationId])).toEqual([["new-error", 2]]);
    expect(tab.netLog.map((entry) => [entry.id, entry.navigationId])).toEqual([["old", 1], ["new", 2]]);
    expect(tab.consoleErrors).toHaveLength(1);
  });

  it("被后续导航替换的待提交尝试不会混入最终文档", () => {
    const tab = tabOf("agent");
    handleDidStartNavigation("s1", tab, true, vi.fn());
    onNetRequest(tab, request("aborted"), vi.fn());
    handleDidStartNavigation("s1", tab, true, vi.fn());
    onNetRequest(tab, request("final"), vi.fn());
    handleDidNavigate("s1", tab, true, vi.fn());

    expect(tab.debugDocumentSeq).toBe(2);
    expect(tab.netLog.map((entry) => [entry.id, entry.navigationId])).toEqual([["aborted", 0], ["final", 2]]);
  });
});
