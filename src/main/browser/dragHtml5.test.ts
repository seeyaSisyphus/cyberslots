import { describe, expect, it, vi } from "vitest";
import type { CDPSession, Page } from "playwright-core";

import { FakePage, fakeCdpSession } from "./__fixtures__/fakePage";
import { CdpSessionLedger } from "./cdpSessionLedger";
import { diffDragSnapshots, probeDragEndpoints, runHtml5CdpDrag } from "./dragHtml5";

describe("dragHtml5 & Input.setInterceptDrags ledger (B-06)", () => {
  it("probeDragEndpoints 在 FakePage 默认无 DOM 上返回 undefined；存在真实 DOM 探测时穿透 Shadow DOM 并追踪 draggable 祖先", async () => {
    const bare = new FakePage("bare-drag");
    expect(await probeDragEndpoints(bare as unknown as Page, { x: 10, y: 10 }, { x: 80, y: 80 })).toBeUndefined();

    const card = {
      tagName: "DIV",
      id: "drag-card",
      draggable: true,
      children: { length: 3 },
      getAttribute: (k: string) => (k === "draggable" ? "true" : null),
      parentElement: {
        tagName: "UL",
        draggable: false,
        children: { length: 3 },
        parentElement: null,
      },
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 40 }),
    };
    const innerHandle = {
      tagName: "SPAN",
      id: "handle",
      draggable: false,
      parentElement: card,
      getBoundingClientRect: () => ({ left: 14, top: 24, width: 20, height: 20 }),
    };
    const shadowHost = {
      shadowRoot: {
        elementFromPoint: (px: number, py: number) => (px === 20 && py === 30 ? innerHandle : null),
      },
    };
    const dropZone = {
      tagName: "SECTION",
      id: "drop-zone",
      children: { length: 1 },
      getBoundingClientRect: () => ({ left: 200, top: 20, width: 180, height: 120 }),
    };
    const fakeDocument = {
      elementFromPoint: (px: number, py: number) => {
        if (px === 20 && py === 30) return shadowHost;
        if (px === 260 && py === 70) return dropZone;
        return null;
      },
    };

    const pageWithDom = new FakePage("dom-drag", {
      evaluate: (fn) => {
        if (typeof fn === "string" && fn.includes("cs-drag-probe")) {
          return new Function("document", `return (${fn});`)(fakeDocument);
        }
        return undefined;
      },
    });

    const snap = await probeDragEndpoints(pageWithDom as unknown as Page, { x: 20, y: 30 }, { x: 260, y: 70 });
    expect(snap).toEqual({
      kind: "cs-drag-probe",
      srcFound: true,
      dstFound: true,
      isDraggable: true,
      srcTag: "span#handle",
      dstTag: "section#drop-zone",
      srcParentChildCount: 3,
      dstChildCount: 1,
      srcRect: { x: 14, y: 24, width: 20, height: 20 },
      dstRect: { x: 200, y: 20, width: 180, height: 120 },
    });
  });

  it("diffDragSnapshots 识别子元素数量变化、位置显著位移与静态无变化场景", () => {
    expect(diffDragSnapshots(undefined, undefined)).toEqual({ changed: false });

    const base = {
      kind: "cs-drag-probe" as const,
      srcFound: true,
      dstFound: true,
      isDraggable: true,
      srcParentChildCount: 3,
      dstChildCount: 0,
      srcRect: { x: 20, y: 30, width: 80, height: 30 },
      dstRect: { x: 220, y: 30, width: 120, height: 120 },
    };

    expect(diffDragSnapshots(base, { ...base, srcRect: { x: 21, y: 31, width: 80, height: 30 } }).changed).toBe(false);
    expect(
      diffDragSnapshots(base, { ...base, srcParentChildCount: 2, dstChildCount: 1 }),
    ).toMatchObject({
      changed: true,
      srcParentChildCountBefore: 3,
      srcParentChildCountAfter: 2,
      dstChildCountBefore: 0,
      dstChildCountAfter: 1,
    });
    expect(
      diffDragSnapshots(base, { ...base, srcRect: { x: 230, y: 40, width: 80, height: 30 } }).changed,
    ).toBe(true);
    expect(diffDragSnapshots(base, { ...base, srcFound: false }).changed).toBe(true);
  });

  it("runHtml5CdpDrag 拦截 dragstart 后发送 dragEnter/dragOver/drop 并在 finally 关闭拦截", async () => {
    const page = new FakePage("html5-cdp");
    const cdp = fakeCdpSession(page);
    const sent: Array<{ method: string; params: unknown }> = [];
    const origSend = cdp.send.bind(cdp);
    cdp.send = async (method, params) => {
      sent.push({ method, params });
      if (method === "Input.setInterceptDrags" && (params as { enabled?: boolean })?.enabled === true) {
        return {};
      }
      if (method === "Input.dispatchDragEvent") return {};
      return origSend(method, params);
    };

    const origMove = page.mouse.move.bind(page.mouse);
    let probeMoves = 0;
    page.mouse.move = async (x, y, opts) => {
      await origMove(x, y, opts);
      probeMoves++;
      if (probeMoves === 2) {
        cdp.emit("Input.dragIntercepted", { data: { items: [{ kind: "string", type: "text/plain" }] } });
      }
    };

    const res = await runHtml5CdpDrag(page as unknown as Page, cdp as unknown as CDPSession, { x: 20, y: 30 }, { x: 220, y: 130 }, 4);
    expect(res).toEqual({ mode: "html5-cdp", dragIntercepted: true });

    const methods = sent.map((s) => s.method);
    expect(methods[0]).toBe("Input.setInterceptDrags");
    expect(sent[0]!.params).toEqual({ enabled: true });
    expect(methods.at(-1)).toBe("Input.setInterceptDrags");
    expect(sent.at(-1)!.params).toEqual({ enabled: false });

    const dragTypes = sent
      .filter((s) => s.method === "Input.dispatchDragEvent")
      .map((s) => (s.params as { type: string }).type);
    expect(dragTypes[0]).toBe("dragEnter");
    expect(dragTypes.slice(1, -1).every((t) => t === "dragOver")).toBe(true);
    expect(dragTypes.at(-1)).toBe("drop");
  });

  it("runHtml5CdpDrag 在未拦截到 dragstart 或不支持拦截时回退指针拖拽并清理拦截状态", async () => {
    const page = new FakePage("fallback-drag");
    const unsupportedCdp = {
      send: vi.fn(async () => {
        throw new Error("Input.setInterceptDrags unsupported");
      }),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as CDPSession;
    const r1 = await runHtml5CdpDrag(page as unknown as Page, unsupportedCdp, { x: 10, y: 10 }, { x: 50, y: 50 }, 3);
    expect(r1).toEqual({ mode: "pointer-fallback", dragIntercepted: false });

    const cdp = fakeCdpSession(page);
    const cmds: Array<{ method: string; params: unknown }> = [];
    cdp.send = async (method, params) => {
      cmds.push({ method, params });
      return {};
    };
    const r2 = await runHtml5CdpDrag(page as unknown as Page, cdp as unknown as CDPSession, { x: 10, y: 10 }, { x: 90, y: 90 }, 2);
    expect(r2).toEqual({ mode: "pointer-fallback", dragIntercepted: false });
    expect(cmds).toContainEqual({ method: "Input.setInterceptDrags", params: { enabled: true } });
    expect(cmds).toContainEqual({ method: "Input.setInterceptDrags", params: { enabled: false } });
  });

  it("CdpSessionLedger 登记 Input.setInterceptDrags 并生成 detach 回滚命令", () => {
    const ledger = new CdpSessionLedger();
    ledger.recordCommand("s-drag", "Input.setInterceptDrags", { enabled: true });
    expect(ledger.getEntry("s-drag")).toEqual({ interceptDrags: true });
    expect(ledger.buildRollbackCommands("s-drag")).toEqual([
      { method: "Input.setInterceptDrags", params: { enabled: false } },
    ]);

    ledger.recordCommand("s-drag", "Input.setInterceptDrags", { enabled: false });
    expect(ledger.getEntry("s-drag")).toBeUndefined();
    expect(ledger.buildRollbackCommands("s-drag")).toEqual([]);
  });
});
