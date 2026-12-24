import type { CDPSession, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { buildBrowserSnapshot } from "./browserDomTools";
import { BUDGET } from "./budget";
import type { PageRef } from "./pageRef";
import { clearSnapshotCaches, dropSnapshotFullTextOnly } from "./pageRuntime";
import { UidRegistry } from "./snapshot";
import {
  canUseSnapshotAsDiffBaseline,
  captureSnapshotSeq,
  commitSnapshotIfCurrent,
  getSnapshotMeta,
  isDefaultFullSnapshotShape,
} from "./snapshotJournal";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: "https://a.example/",
    pageTitle: "Test",
    screenshot: undefined,
    screenshotAt: 0,
    origin: "browser",
    ownsPage: true,
    appLabel: undefined,
    appConnId: undefined,
    appPages: new Set(),
    builtinPageMeta: new Map(),
    uidRegistry: new UidRegistry(),
    snapPage: undefined,
    lastSnapshotText: undefined,
    sensitiveUids: new Set(),
    mockRoutes: [],
    mockSeq: 0,
  } as unknown as PageRef;
}

describe("snapshotJournal & atomic commit", () => {
  it("enforces maxChars in isDefaultFullSnapshotShape and forbids empty loaderId equality", () => {
    const ref = makeRef();
    const page = { url: () => "https://a.example/" } as unknown as Page;

    expect(isDefaultFullSnapshotShape({}, 0, BUDGET.snapshotMaxChars)).toBe(true);
    expect(isDefaultFullSnapshotShape({ boxes: false, interestingOnly: true, includeValues: false }, 0, BUDGET.snapshotMaxChars)).toBe(true);
    expect(isDefaultFullSnapshotShape({}, 0, 1000)).toBe(false);
    expect(isDefaultFullSnapshotShape({ boxes: true }, 0, BUDGET.snapshotMaxChars)).toBe(false);

    const committed = commitSnapshotIfCurrent(ref, {
      expectedSeq: captureSnapshotSeq(ref),
      page,
      mainLoaderId: "",
      domInfo: new Map(),
      domInfoLoaders: "",
      uidRegistry: new UidRegistry(),
      sensitiveUids: new Set(),
      boxes: undefined,
      text: "snap",
      fullText: "snap",
      fullTruncated: false,
      offset: 0,
      maxChars: BUDGET.snapshotMaxChars,
      isDefaultFullShape: true,
    });
    expect(committed).toBe(true);
    expect(canUseSnapshotAsDiffBaseline(getSnapshotMeta(ref), ref, page, "")).toBe(false);
  });

  it("refuses stale commit after clearSnapshotCaches and keeps captureSeq intact on dropSnapshotFullTextOnly", () => {
    const ref = makeRef();
    const page = { url: () => "https://a.example/" } as unknown as Page;
    const seqBefore = captureSnapshotSeq(ref);
    clearSnapshotCaches(ref);
    expect(
      commitSnapshotIfCurrent(ref, {
        expectedSeq: seqBefore,
        page,
        mainLoaderId: "L1",
        domInfo: new Map(),
        domInfoLoaders: "L1",
        uidRegistry: new UidRegistry(),
        sensitiveUids: new Set(),
        boxes: undefined,
        text: "stale",
        fullText: "stale",
        fullTruncated: false,
        offset: 0,
        maxChars: BUDGET.snapshotMaxChars,
        isDefaultFullShape: true,
      }),
    ).toBe(false);
    expect(ref.lastSnapshotText).toBeUndefined();

    ref.lastSnapshotText = "short";
    ref.lastSnapshotFullText = "much longer full snapshot text";
    const seq = captureSnapshotSeq(ref);
    expect(dropSnapshotFullTextOnly(ref)).toBe(true);
    expect(ref.lastSnapshotFullText).toBeUndefined();
    expect(ref.lastSnapshotFullTruncated).toBe(true);
    expect(captureSnapshotSeq(ref)).toBe(seq);
  });

  it("passes staged domInfo to enrichLiveFormStates and collects newly discovered sensitiveUids before committing", async () => {
    const ref = makeRef();
    const page = { url: () => "https://a.example/" } as unknown as Page;
    let resolvedSecret = false;
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" }, childFrames: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2", "3"] },
              { nodeId: "2", role: { value: "textbox" }, name: { value: "pwd" }, backendDOMNodeId: 20 },
              { nodeId: "3", role: { value: "textbox" }, name: { value: "dyn" }, backendDOMNodeId: 21 },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          if (params?.backendNodeId === 20) {
            return { node: { nodeName: "INPUT", attributes: ["type", "password"] } };
          }
          return { node: { nodeName: "INPUT", attributes: ["type", "text"] } };
        }
        if (method === "DOM.resolveNode") {
          if (params?.backendNodeId === 20) resolvedSecret = true;
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          // Node 21 turns out to be a password field dynamically
          return { result: { value: { kind: "cs-live-form", isPassword: true, value: "top-secret" } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const host = { getPageCdp: async () => cdp, refreshPageInfo: async () => undefined };

    const out = await buildBrowserSnapshot(host, ref, page, { includeValues: true });
    // Static pwd (node 20) is never probed and dynamic pwd (node 21) is masked; both end up in sensitiveUids
    expect(resolvedSecret).toBe(false);
    expect(out).not.toContain("top-secret");
    // Both static pwd (node 20) and dynamically discovered pwd (node 21) are in sensitiveUids
    expect(ref.sensitiveUids.size).toBe(2);
  });

  it("enrichLiveFormStates skips probing when domInfoOverride marks password even if ref.domInfo is empty or text and node.sensitive is unset", async () => {
    const { enrichLiveFormStates } = await import("./snapshotStateEnrich");
    const ref = makeRef();
    // ref.domInfo deliberately claims node 30 is plain text (stale/empty cache)
    ref.domInfo = new Map([[30, { password: false, inputType: "text" }]]);
    const domInfoOverride = new Map([[30, { password: true, inputType: "password" }]]);
    let resolveCalled = false;
    const cdp = {
      send: vi.fn(async (method: string) => {
        if (method === "DOM.resolveNode") {
          resolveCalled = true;
          return { object: { objectId: "obj-30" } };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { kind: "cs-live-form", isPassword: false, value: "leak-me" } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const node = {
      role: "textbox",
      name: "secret",
      attrs: {},
      uid: 1,
      key: "L1_30",
      sensitive: false,
      children: [],
    };
    await enrichLiveFormStates(cdp, ref, [node], true, 1000, domInfoOverride);
    expect(resolveCalled).toBe(false);
    expect((node as { value?: string }).value).toBeUndefined();
  });

  it("does not cache DOM.describeNode failures as password:false and throws SnapshotTargetStaleError when commit is rejected", async () => {
    const { SnapshotTargetStaleError } = await import("./browserDomTools");
    const ref = makeRef();
    const page = { url: () => "https://a.example/" } as unknown as Page;
    let describeCalls = 0;
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "F1", loaderId: "L1" }, childFrames: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"] },
              { nodeId: "2", role: { value: "textbox" }, name: { value: "pin" }, backendDOMNodeId: 40 },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          describeCalls += 1;
          if (describeCalls === 1 && params?.backendNodeId === 40) throw new Error("transient CDP");
          return { node: { nodeName: "INPUT", attributes: ["type", "password"] } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const host = { getPageCdp: async () => cdp, refreshPageInfo: async () => undefined };

    await buildBrowserSnapshot(host, ref, page, {});
    expect(ref.domInfo?.has(40)).toBe(false);
    await buildBrowserSnapshot(host, ref, page, {});
    expect(describeCalls).toBe(2);
    expect(ref.domInfo?.get(40)?.password).toBe(true);

    // Concurrent snapshot commits while this snapshot is awaiting AX tree -> throws SnapshotTargetStaleError
    const concurrentCdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "L1" }, childFrames: [] } };
        if (method === "Accessibility.getFullAXTree") {
          clearSnapshotCaches(ref);
          return { nodes: [{ nodeId: "1", role: { value: "RootWebArea" }, childIds: [] }] };
        }
        return {};
      }),
    } as unknown as CDPSession;
    await expect(
      buildBrowserSnapshot({ getPageCdp: async () => concurrentCdp, refreshPageInfo: async () => undefined }, ref, page, {}),
    ).rejects.toBeInstanceOf(SnapshotTargetStaleError);
  });
});
