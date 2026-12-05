import { afterEach, describe, expect, it, vi } from "vitest";
import type { CDPSession, Dialog, Page } from "playwright-core";

import { setMainLang } from "../i18n";

import { createActionScope, type ActionScopeTimings } from "./actionScope";
import { FakeDialog, FakePage } from "./__fixtures__/fakePage";
import {
  clickBrowserUid,
  fillBrowserSelector,
  fillBrowserUid,
  maybeAppendBrowserSnapshot,
} from "./browserDomTools";
import {
  runDragTool,
  runHandleDialogTool,
  runUploadFileTool,
  validateDragArgs,
  validateHandleDialogArgs,
  validateUploadFileArgs,
  type InputToolsHost,
} from "./inputTools";
import type { PageRef } from "./pageRef";
import { UidRegistry } from "./snapshot";

function makeRef(): PageRef {
  return {
    page: undefined,
    creating: undefined,
    pageUrl: undefined,
    pageTitle: undefined,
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
  };
}

describe("inputTools — validate & drag / upload / dialog", () => {
  it("drag / handle_dialog / upload_file 参数预校验边界正确", () => {
    expect(validateDragArgs({ to_uid: 2 })).toContain("from_uid");
    expect(validateDragArgs({ from_uid: 1, from_selector: "#a", to_uid: 2 })).toContain("同时");
    expect(validateDragArgs({ from_uid: 1, toX: 10 })).toContain("成对");
    expect(validateDragArgs({ from_uid: 1, to_uid: 2, steps: 0 })).toContain("steps");
    expect(validateDragArgs({ from_uid: 1, to_uid: 2, steps: 5 })).toBeUndefined();
    expect(validateDragArgs({ from_selector: "#a", toX: 100, toY: 200 })).toBeUndefined();

    expect(validateHandleDialogArgs({})).toContain("action");
    expect(validateHandleDialogArgs({ action: "accept", promptText: "yes" })).toBeUndefined();

    expect(validateUploadFileArgs({ path: "/a.txt" })).toContain("uid");
    expect(validateUploadFileArgs({ uid: 1, selector: "#f", path: "/a.txt" })).toContain("同时");
    expect(validateUploadFileArgs({ uid: 1, path: "/a.txt" })).toBeUndefined();
  });

  it("runDragTool：解析起止点并按 move(start) -> down -> move(end, {steps}) -> up 执行", async () => {
    const ref = makeRef();
    const events: string[] = [];
    const page = new FakePage("a");
    page.mouse.move = (async (x: number, y: number, opts?: { steps?: number }) => {
      events.push(`move(${x},${y},steps=${opts?.steps ?? 1})`);
    }) as typeof page.mouse.move;
    page.mouse.down = async () => {
      events.push("down");
    };
    page.mouse.up = async () => {
      events.push("up");
    };
    const timings: ActionScopeTimings = {
      navGraceMs: 0,
      navLoadCapMs: 1000,
      settleCapMs: 200,
      totalCapMs: 1000,
      dialogCapMs: 500,
    };
    const h: InputToolsHost = {
      beginActionScope: (_sid, _r, p, kind, snap) =>
        createActionScope(p, timings, {
          waitNavigated: async () => undefined,
          settle: async () => undefined,
          claimPopup: () => undefined,
          popups: false,
          pageLifecycle: kind !== "newPage" && snap === false,
        }),
      scoped: async (_s, _r, scope, _ex, act) => {
        const res = await scope.run(act);
        await scope.afterAction();
        await scope.dispose();
        return res;
      },
      outcomeSuffix: () => "",
      maybeAppendSnapshot: async (_r, _p, base) => base,
      rectByUid: async (_r, _p, uid) =>
        uid === 1
          ? { x: 10, y: 20, width: 40, height: 20 }
          : { x: 200, y: 300, width: 60, height: 40 },
      pointerCoords: () => ({ x: 0, y: 0 }),
      clickByUid: async () => undefined,
      cdpSession: async () => ({ send: vi.fn() }) as unknown as CDPSession,
      uploadExecErrors: new WeakSet(),
    };

    const r = await runDragTool(
      h,
      "s1",
      ref,
      page as unknown as Page,
      { from_uid: 1, to_uid: 2, steps: 8 },
      { write: true },
    );

    expect(r.isError).toBeUndefined();
    expect(events).toEqual([
      "move(30,30,steps=1)",
      "down",
      "move(230,320,steps=8)",
      "up",
    ]);
  });

  it("runUploadFileTool：uid 文件输入框直设 DOM.setFileInputFiles；非 input 触发器走 filechooser+clickByUid", async () => {
    const ref = makeRef();
    const uidInput = ref.uidRegistry.getOrAssign("f1_10");
    const uidProxy = ref.uidRegistry.getOrAssign("f1_20");
    const page = new FakePage("a");
    const cdpSends: Array<{ method: string; params: unknown }> = [];
    const cdp = {
      send: vi.fn(async (method: string, params?: unknown) => {
        cdpSends.push({ method, params });
        if (method === "DOM.resolveNode") {
          const b = (params as { backendNodeId: number }).backendNodeId;
          return { object: { objectId: `obj-${b}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const id = (params as { objectId: string }).objectId;
          return { result: { value: id === "obj-10" } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    let chosen: unknown;
    const clickByUid = vi.fn(async (_r, p: Page) => {
      (p as unknown as FakePage).emitFileChooser(async (files) => {
        chosen = files;
      });
      return undefined;
    });

    const timings: ActionScopeTimings = {
      navGraceMs: 0,
      navLoadCapMs: 1000,
      settleCapMs: 100,
      totalCapMs: 1000,
      dialogCapMs: 500,
    };
    const h: InputToolsHost = {
      beginActionScope: (_s, _r, p) =>
        createActionScope(p, timings, {
          waitNavigated: async () => undefined,
          settle: async () => undefined,
          claimPopup: () => undefined,
        }),
      scoped: async (_s, _r, scope, _e, act) => {
        const res = await scope.run(act);
        await scope.afterAction();
        await scope.dispose();
        return res;
      },
      outcomeSuffix: () => "",
      maybeAppendSnapshot: async (_r, _p, b) => b,
      rectByUid: async () => undefined,
      pointerCoords: () => ({ x: 0, y: 0 }),
      clickByUid,
      cdpSession: async () => cdp,
      uploadExecErrors: new WeakSet(),
    };

    const r1 = await runUploadFileTool(
      h,
      "s1",
      ref,
      page as unknown as Page,
      { uid: uidInput, path: "/ws/doc.pdf" },
      "/ws/doc.pdf",
      { write: true },
    );
    expect(r1.isError).toBeUndefined();
    expect(cdpSends).toContainEqual({
      method: "DOM.setFileInputFiles",
      params: { files: ["/ws/doc.pdf"], objectId: "obj-10" },
    });

    const r2 = await runUploadFileTool(
      h,
      "s1",
      ref,
      page as unknown as Page,
      { uid: uidProxy, path: "/ws/avatar.png" },
      "/ws/avatar.png",
      { write: true },
    );
    expect(r2.isError).toBeUndefined();
    expect(clickByUid).toHaveBeenCalledTimes(1);
    expect(chosen).toBe("/ws/avatar.png");
  });

  it("runHandleDialogTool + maybeAppendBrowserSnapshot：无弹窗时报错；弹窗期间跳过快照；处理后唤醒 settle", async () => {
    const ref = makeRef();
    const page = new FakePage("a");
    const settleSpy = vi.fn(async () => undefined);
    const h: InputToolsHost = {
      beginActionScope: () => {
        throw new Error("unused");
      },
      scoped: async () => {
        throw new Error("unused");
      },
      outcomeSuffix: () => "",
      maybeAppendSnapshot: async (_r, _p, b) => b,
      rectByUid: async () => undefined,
      pointerCoords: () => ({ x: 0, y: 0 }),
      clickByUid: async () => undefined,
      cdpSession: async () => ({ send: vi.fn() }) as unknown as CDPSession,
      uploadExecErrors: new WeakSet(),
      awaitDialogSettle: settleSpy,
    };

    const empty = await runHandleDialogTool(h, "s1", ref, { action: "accept" });
    expect(empty.isError).toBe(true);

    const dlg = new FakeDialog("prompt", "Name?", page as unknown as Page);
    ref.pendingDialog = {
      page: page as unknown as Page,
      dialog: dlg as unknown as Dialog,
      type: "prompt",
      openedAt: Date.now(),
    };
    const buildSnap = vi.fn(async () => "SNAP");
    const skipped = await maybeAppendBrowserSnapshot(
      buildSnap,
      ref,
      page as unknown as Page,
      "ok",
      { includeSnapshot: true },
    );
    expect(buildSnap).not.toHaveBeenCalled();
    expect(skipped).toContain("跳过快照");

    const ok = await runHandleDialogTool(h, "s1", ref, {
      action: "accept",
      promptText: "Alice",
    });
    expect(ok.isError).toBeUndefined();
    expect(dlg.acceptCalls).toBe(1);
    expect(dlg.acceptedTexts).toEqual(["Alice"]);
    expect(ref.pendingDialog).toBeUndefined();
    expect(settleSpy).toHaveBeenCalledWith("s1");
  });

  it("ActionScope held 对话框：阻塞在原生弹窗上的 action 不挂死，在 15ms 内脱身", async () => {
    const page = new FakePage("a");
    const scope = createActionScope(
      page as unknown as Page,
      { navGraceMs: 0, navLoadCapMs: 500, settleCapMs: 500, totalCapMs: 500, dialogCapMs: 500 },
      {
        waitNavigated: async () => undefined,
        settle: async () => undefined,
        claimPopup: () => undefined,
        onDialog: () => "held",
      },
    );
    // 模拟 Chromium native modal dialog 冻结 action（不 resolve）
    await scope.run(
      () =>
        new Promise<void>(() => {
          page.emitDialog("alert", "blocked");
        }),
    );
    const outcome = await scope.afterAction();
    expect(outcome.dialogOpen).toBe(true);
    expect(outcome.dialogTypes).toEqual(["alert"]);
    await scope.dispose();
  });
});

describe("browserDomTools — click hit-test / dblClick / force & select option label", () => {
  it("clickBrowserUid：被遮挡报引导并阻断；force=true 强行命中；dblClick 调 mouse.dblclick", async () => {
    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("f1_12");
    const clicks: string[] = [];
    const page = new FakePage("a");
    page.mouse.click = (async (x: number, y: number) => {
      clicks.push(`click(${x},${y})`);
    }) as typeof page.mouse.click;
    page.mouse.dblclick = (async (x: number, y: number) => {
      clicks.push(`dblclick(${x},${y})`);
    }) as typeof page.mouse.dblclick;

    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "f1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-12" } };
        if (method === "Runtime.callFunctionOn") {
          const forceArg = (params?.arguments as Array<{ value: boolean }> | undefined)?.[0]?.value;
          if (!forceArg) {
            return { result: { value: { ok: false, reason: "occluded", blocker: "div#modal" } } };
          }
          return { result: { value: { ok: true, mode: "mouse", x: 50, y: 60 } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    const host = { getPageCdp: async () => cdp };

    const occluded = await clickBrowserUid(host, ref, page as unknown as Page, uid);
    expect(occluded).toContain("遮挡");
    expect(occluded).toContain("div#modal");
    expect(clicks).toHaveLength(0);

    const forced = await clickBrowserUid(host, ref, page as unknown as Page, uid, {
      force: true,
      dblClick: true,
    });
    expect(forced).toBeUndefined();
    expect(clicks).toEqual(["dblclick(50,60)"]);
  });

  it("fillBrowserSelector & fillBrowserUid：<select> 支持按 option label/text 匹配并校验未命中项", async () => {
    const selectEl = {
      tagName: "SELECT",
      value: "us",
      options: [
        { value: "us", label: "United States", textContent: "United States", disabled: false },
        { value: "cn", label: "China", textContent: "  China  ", disabled: false },
      ],
      focus: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    };
    const page = new FakePage("a");
    (page as unknown as { $eval: Page["$eval"] }).$eval = (async (
      _sel: string,
      fn: (el: unknown, v: string) => unknown,
      v: string,
    ) => fn(selectEl, v)) as Page["$eval"];

    expect(await fillBrowserSelector(page as unknown as Page, "select", "China")).toBeUndefined();
    expect(selectEl.value).toBe("cn");

    setMainLang("zh");
    const missZh = await fillBrowserSelector(page as unknown as Page, "select", "NonExistent");
    expect(missZh).toBe("select: 没有匹配的 option 值或文本");

    setMainLang("en");
    const missEn = await fillBrowserSelector(page as unknown as Page, "select", "NonExistent");
    expect(missEn).toBe("select: no matching option value or text");

    const fileEl = {
      tagName: "INPUT",
      getAttribute: (name: string) => (name === "type" ? "file" : null),
      focus: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    };
    (page as unknown as { $eval: Page["$eval"] }).$eval = (async (
      _sel: string,
      fn: (el: unknown, v: string) => unknown,
      v: string,
    ) => fn(fileEl, v)) as Page["$eval"];
    setMainLang("zh");
    expect(await fillBrowserSelector(page as unknown as Page, "input[type=file]", "a.txt")).toBe(
      "input[type=file]: file 类型输入框请改用 upload_file 工具",
    );
    setMainLang("en");
    expect(await fillBrowserSelector(page as unknown as Page, "input[type=file]", "a.txt")).toBe(
      "input[type=file]: file input requires upload_file tool",
    );

    const ref = makeRef();
    const uid = ref.uidRegistry.getOrAssign("f1_88");
    const cdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "f1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") {
          expect(params?.returnByValue).toBe(true);
          return { result: { value: { ok: true } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    expect(await fillBrowserUid({ getPageCdp: async () => cdp }, ref, page as unknown as Page, uid, "China")).toBeUndefined();

    const failCdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "f1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") {
          expect(params?.returnByValue).toBe(true);
          return { result: { value: { ok: false, reason: "no-matching-option" } } };
        }
        return {};
      }),
    } as unknown as CDPSession;
    setMainLang("zh");
    expect(await fillBrowserUid({ getPageCdp: async () => failCdp }, ref, page as unknown as Page, uid, "bad")).toBe(
      `uid=${uid} 填值失败：没有匹配的 option 值或文本`,
    );
    setMainLang("en");
    expect(await fillBrowserUid({ getPageCdp: async () => failCdp }, ref, page as unknown as Page, uid, "bad")).toBe(
      `Failed to fill uid=${uid}: no matching option value or text`,
    );

    // 缺失 value 或含 exceptionDetails 时绝不能静默报成功，且必须释放 objectId
    const releasedOnErr: string[] = [];
    const exceptionCdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "f1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") return { exceptionDetails: { text: "Uncaught" }, result: { subtype: "error" } };
        if (method === "Runtime.releaseObject") releasedOnErr.push(String(params?.objectId));
        return {};
      }),
    } as unknown as CDPSession;
    expect(await fillBrowserUid({ getPageCdp: async () => exceptionCdp }, ref, page as unknown as Page, uid, "x")).toContain(`uid=${uid}`);
    expect(await clickBrowserUid({ getPageCdp: async () => exceptionCdp }, ref, page as unknown as Page, uid)).toContain(`uid=${uid}`);
    expect(releasedOnErr).toEqual(["obj-88", "obj-88"]);

    const releasedOnEmpty: string[] = [];
    const emptyResCdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "f1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") return { result: { type: "object", objectId: "leaked" } };
        if (method === "Runtime.releaseObject") releasedOnEmpty.push(String(params?.objectId));
        return {};
      }),
    } as unknown as CDPSession;
    expect(await fillBrowserUid({ getPageCdp: async () => emptyResCdp }, ref, page as unknown as Page, uid, "x")).toContain(`uid=${uid}`);
    expect(await clickBrowserUid({ getPageCdp: async () => emptyResCdp }, ref, page as unknown as Page, uid)).toContain(`uid=${uid}`);
    expect(releasedOnEmpty).toEqual(["obj-88", "obj-88"]);

    // truthy 但缺 ok:true 或缺坐标的 CDP 返回也必须 fail-closed
    const releasedOnMalformed: string[] = [];
    let callIdx = 0;
    const malformedCdp = {
      send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", loaderId: "f1" } } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-89" } };
        if (method === "Runtime.callFunctionOn") {
          callIdx++;
          return { result: { value: callIdx === 2 ? { ok: true, mode: "mouse" } : {} } };
        }
        if (method === "Runtime.releaseObject") releasedOnMalformed.push(String(params?.objectId));
        return {};
      }),
    } as unknown as CDPSession;
    expect(await fillBrowserUid({ getPageCdp: async () => malformedCdp }, ref, page as unknown as Page, uid, "x")).toContain(`uid=${uid}`);
    expect(await clickBrowserUid({ getPageCdp: async () => malformedCdp }, ref, page as unknown as Page, uid)).toContain(`uid=${uid}`);
    expect(releasedOnMalformed).toEqual(["obj-89", "obj-89"]);
  });

  afterEach(() => {
    setMainLang("zh");
  });
});
