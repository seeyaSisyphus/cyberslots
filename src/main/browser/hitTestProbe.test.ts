import { describe, expect, it, vi } from "vitest";
import type { Frame, Page } from "playwright-core";

import { FakePage } from "./__fixtures__/fakePage";
import { createActionScope } from "./actionScope";
import {
  buildClickTargetMismatchError,
  formatClickHitEcho,
  probePointHit,
  runClickAtTool,
  type ClickAtToolHost,
} from "./hitTestProbe";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";

describe("hitTestProbe (B-08)", () => {
  it("probePointHit 穿透 Shadow DOM 检查目标选择器并识别遮挡弹窗层", async () => {
    const innerBtn = {
      tagName: "BUTTON",
      id: "save-btn",
      className: "el-button el-button--primary",
      innerText: "Save Changes",
      textContent: "Save Changes",
      getAttribute: (k: string) => (k === "role" ? "button" : k === "aria-label" ? "Save" : null),
      matches: (sel: string) => sel === "button#save-btn" || sel === "#save-btn",
      closest: (sel: string) => (sel === "button#save-btn" ? innerBtn : null),
    };
    const shadowHost = {
      tagName: "X-PANEL",
      id: "host",
      className: "",
      shadowRoot: {
        elementFromPoint: () => innerBtn,
      },
      matches: () => false,
      closest: () => null,
    };
    const backdrop = {
      tagName: "DIV",
      id: "overlay",
      className: "el-overlay modal-backdrop",
      innerText: "",
      textContent: "",
      getAttribute: () => null,
      matches: (sel: string) => sel === ".modal-backdrop",
      closest: () => null,
    };

    const pageHit = new FakePage("hit-shadow", {
      evaluate: (fn) => {
        if (typeof fn === "string" && fn.includes("elementFromPoint")) {
          const fakeDoc = {
            elementFromPoint: () => shadowHost,
            querySelector: (sel: string) => (sel === "button#save-btn" ? innerBtn : null),
          };
          return new Function("document", `return (${fn});`)(fakeDoc);
        }
        return undefined;
      },
    });
    const okHit = await probePointHit(pageHit as unknown as Page, 120, 48, "button#save-btn");
    expect(okHit).toMatchObject({
      found: true,
      matchesExpected: true,
      tag: "BUTTON",
      id: "save-btn",
    });
    const echo = formatClickHitEcho(okHit, 120, 48, "css");
    expect(echo).toContain("BUTTON#save-btn");

    const pageBlocked = new FakePage("hit-blocked", {
      evaluate: (fn) => {
        if (typeof fn === "string" && fn.includes("elementFromPoint")) {
          const fakeDoc = {
            elementFromPoint: () => backdrop,
            querySelector: (sel: string) => (sel === "button#save-btn" ? innerBtn : null),
          };
          return new Function("document", `return (${fn});`)(fakeDoc);
        }
        return undefined;
      },
    });
    const blockedHit = await probePointHit(pageBlocked as unknown as Page, 120, 48, "button#save-btn");
    expect(blockedHit).toMatchObject({
      found: true,
      matchesExpected: false,
      tag: "DIV",
      id: "overlay",
    });

    const errJson = JSON.parse(
      buildClickTargetMismatchError({
        expectedSelector: "button#save-btn",
        hitResult: blockedHit!,
        cssPoint: { x: 120, y: 48 },
        pageId: "agent-1",
        pageUrl: "https://app.example/edit",
      }),
    ) as {
      ok: boolean;
      errorCode?: string;
      expectedSelector: string;
      hit?: string;
      pageId?: string;
    };
    expect(errJson.ok).toBe(false);
    expect(errJson.errorCode).toBe("CLICK_TARGET_MISMATCH");
    expect(errJson.expectedSelector).toBe("button#save-btn");
    expect(errJson.pageId).toBe("agent-1");
    expect(errJson.hit).toBe("DIV#overlay.el-overlay.modal-backdrop");
  });

  it("Major #1：expectSelector 在探测返回 undefined、Shadow Host 祖先与同源 iframe 场景下正确判定", async () => {
    // 1) Shadow Host 作为 expectSelector 祖先：应沿 host 链路匹配成功
    const innerBtn = {
      tagName: "BUTTON",
      id: "save-btn",
      className: "",
      innerText: "Save",
      textContent: "Save",
      getAttribute: () => null,
      matches: (sel: string) => sel === "button#save-btn",
      closest: () => null,
    };
    const shadowHost = {
      tagName: "X-PANEL",
      id: "host",
      className: "",
      innerText: "",
      textContent: "",
      getAttribute: () => null,
      shadowRoot: { elementFromPoint: () => innerBtn },
      matches: (sel: string) => sel === "x-panel#host",
      closest: (sel: string) => (sel === "x-panel#host" ? shadowHost : null),
    };
    const shadowPage = new FakePage("shadow-host-match", {
      evaluate: (fn) => {
        if (typeof fn === "string" && fn.includes("elementFromPoint")) {
          const fakeDoc = { elementFromPoint: () => shadowHost, querySelector: () => shadowHost };
          return new Function("document", `return (${fn});`)(fakeDoc);
        }
        return undefined;
      },
    });
    const hostHit = await probePointHit(shadowPage as unknown as Page, 40, 40, "x-panel#host");
    expect(hostHit?.matchesExpected).toBe(true);

    // 2) expectSelector + 探测不可达（undefined）时 fail-closed 报 HIT_TEST_UNAVAILABLE 且零点击
    const unreachPage = new FakePage("hit-unavailable", {
      url: "https://app.example/form",
      evaluate: () => {
        throw new Error("Execution context was destroyed");
      },
    });
    const unreachClick = vi.spyOn(unreachPage.mouse, "click");
    const makeRef = (p: Page): PageRef => ({
      page: p,
      creating: undefined,
      pageUrl: p.url(),
      pageTitle: "Form",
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
    });
    const makeHost = (): ClickAtToolHost => ({
      pageIdOf: () => "tab-hit",
      pointerCoords: (_r, args) => ({ x: Number(args.x ?? 0), y: Number(args.y ?? 0) }),
      beginScope: (_r, p) =>
        createActionScope(
          p,
          { navGraceMs: 0, navLoadCapMs: 100, settleCapMs: 50, totalCapMs: 1_000, dialogCapMs: 50 },
          { waitNavigated: async () => undefined, settle: async () => undefined, claimPopup: () => undefined },
        ),
      scoped: async (_r, _s, _e, fn) => fn(),
      outcomeSuffix: () => "",
      targetTagOf: () => "",
      maybeAppendSnapshot: async (_r, _p, base) => base,
    });
    const refUnreach = makeRef(unreachPage as unknown as Page);
    const unavailableRes = await runClickAtTool(
      makeHost(),
      refUnreach,
      unreachPage as unknown as Page,
      { x: 50, y: 60, expectSelector: "#btn" },
      { write: true },
    );
    expect(unavailableRes.isError).toBe(true);
    expect(unreachClick).not.toHaveBeenCalled();
    expect(JSON.parse(unavailableRes.content[0]?.type === "text" ? unavailableRes.content[0].text : "{}")).toMatchObject({
      ok: false,
      errorCode: "HIT_TEST_UNAVAILABLE",
    });

    // 3) iframe 场景：主文档命中 IFRAME 但目标子帧内部命中匹配 -> 允许点击；子帧内部被遮挡 -> 拦截
    const iframeBtn = {
      tagName: "BUTTON",
      id: "frame-save",
      className: "",
      innerText: "Save",
      textContent: "Save",
      getAttribute: () => null,
      matches: (sel: string) => sel === "#frame-save",
      closest: (sel: string) => (sel === "#frame-save" ? iframeBtn : null),
    };
    const iframeCover = {
      tagName: "DIV",
      id: "inner-mask",
      className: "el-overlay",
      innerText: "",
      textContent: "",
      getAttribute: () => null,
      matches: () => false,
      closest: () => null,
    };
    let innerOccluded = false;
    const childFrame = {
      name: () => "sub",
      url: () => "https://app.example/sub",
      parentFrame: () => null,
      childFrames: () => [],
      evaluate: async (arg: unknown) => {
        const src = String(arg);
        if (src.includes("elementFromPoint")) {
          const doc = {
            elementFromPoint: () => (innerOccluded ? iframeCover : iframeBtn),
            querySelector: (sel: string) => (sel === "#frame-save" ? iframeBtn : null),
          };
          return new Function("document", `return (${src});`)(doc);
        }
        return { localX: 25, localY: 15, relX: 25, relY: 15, width: 60, height: 24, chosenIndex: 0 };
      },
      $$: async () => [
        {
          boundingBox: async () => ({ x: 100, y: 200, width: 60, height: 24 }),
          dispose: async () => undefined,
        },
      ],
    } as unknown as Frame;
    const outerIframe = {
      tagName: "IFRAME",
      id: "sub",
      className: "",
      innerText: "",
      textContent: "",
      getAttribute: () => null,
      matches: () => false,
      closest: () => null,
      contentDocument: null,
    };
    const iframePage = new FakePage("iframe-hit", {
      url: "https://app.example/embed",
      evaluate: (fn) => {
        const src = String(fn);
        if (src.includes("elementFromPoint")) {
          const fakeDoc = { elementFromPoint: () => outerIframe, querySelector: () => null };
          return new Function("document", `return (${src});`)(fakeDoc);
        }
        return undefined;
      },
    });
    (iframePage as unknown as { mainFrame: () => unknown; frames: () => unknown[] }).mainFrame = () => ({
      $: async (sel: string) =>
        sel === "iframe#sub"
          ? { contentFrame: async () => childFrame, dispose: async () => undefined }
          : null,
      childFrames: () => [childFrame],
    });
    (iframePage as unknown as { frameLocator: (s: string) => unknown }).frameLocator = () => ({
      locator: () => ({
        count: async () => 1,
        first: () => ({ elementHandle: async () => ({ ownerFrame: async () => childFrame, dispose: async () => undefined }) }),
      }),
    });
    const iframeClick = vi.spyOn(iframePage.mouse, "click");
    const refIframe = makeRef(iframePage as unknown as Page);
    const frameOk = await runClickAtTool(
      makeHost(),
      refIframe,
      iframePage as unknown as Page,
      { selector: "iframe#sub >> #frame-save", expectSelector: "#frame-save" },
      { write: true },
    );
    expect(frameOk.isError).toBeUndefined();
    expect(iframeClick).toHaveBeenCalledWith(125, 215);

    innerOccluded = true;
    iframeClick.mockClear();
    const frameBlocked = await runClickAtTool(
      makeHost(),
      refIframe,
      iframePage as unknown as Page,
      { selector: "iframe#sub >> #frame-save", expectSelector: "#frame-save" },
      { write: true },
    );
    expect(frameBlocked.isError).toBe(true);
    expect(iframeClick).not.toHaveBeenCalled();
    expect(JSON.parse(frameBlocked.content[0]?.type === "text" ? frameBlocked.content[0].text : "{}")).toMatchObject({
      ok: false,
      errorCode: "CLICK_TARGET_MISMATCH",
    });
  });
});
