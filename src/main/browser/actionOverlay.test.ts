/**
 * @vitest-environment node
 *
 * actionOverlay（spec §4.2–§4.5 / §8.1 I1–I22）行为测试。
 *
 * 页面脚本是字符串：本文件用 JSDOM `outside-only` **真执行** `ACTION_OVERLAY_SRC`，
 * 断言 host/AX/pointer-events、无文本、几何夹紧、token/seq/tombstone/hide barrier、
 * 伪造 host 自愈与 hide 的 rAF/兜底；句柄与调用形态用共享 `FakePage`（契约 204），
 * 不手抄第二份 Page 替身。计时相关断言一律 fakeTimers，不用墙钟。
 */

import { JSDOM } from "jsdom";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { log } from "../log/logger";
import { BROWSER_TOOLS } from "./policy";
import { FakePage } from "./__fixtures__/fakePage";
import {
  ACTION_OVERLAY_SRC,
  ActionOverlay,
  buildOverlayExpression,
  NO_OVERLAY_TOOL_NAMES,
  OVERLAY_ANNOUNCE_CAP_MS,
  OVERLAY_DETACH_CAP_MS,
  OVERLAY_HIDE_CAP_MS,
  OVERLAY_HOST_ID,
  OVERLAY_HOST_RESET_STYLES,
  OVERLAY_HOST_TAG,
  OVERLAY_TOOL_NAMES,
  overlayHoldMs,
  planOverlay,
  serializeOverlayPayload,
  type ActionOverlayDeps,
  type ActionOverlayOptions,
  type OverlayPayload,
} from "./actionOverlay";

const HTML = '<!doctype html><html><head></head><body><button id="btn">go</button></body></html>';

type Any = any;

interface PageHarness {
  dom: JSDOM;
  w: Record<string, Any>;
  doc: Any;
  run: (payload: OverlayPayload) => Any;
}

/** 在 JSDOM 内装真实页面脚本；可注入自定义 timer/rAF 以确定性测 50ms 兜底。 */
function pageHarness(opts: {
  setTimeout?: (...args: Any[]) => Any;
  requestAnimationFrame?: (...args: Any[]) => Any;
} = {}): PageHarness {
  const dom = new JSDOM(HTML, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as unknown as Record<string, Any>;
  const setTimeoutImpl = opts.setTimeout ?? w.setTimeout.bind(w);
  const rafImpl = opts.requestAnimationFrame ?? w.requestAnimationFrame.bind(w);
  const factory = w.eval(
    `(function(setTimeout, requestAnimationFrame) { return ${ACTION_OVERLAY_SRC}; })`,
  );
  const fn = factory(setTimeoutImpl, rafImpl);
  return {
    dom,
    w,
    doc: w.document,
    run: (payload: OverlayPayload) => fn(payload),
  };
}

function showPayload(overrides: Partial<OverlayPayload> = {}): OverlayPayload {
  return {
    op: "show",
    id: OVERLAY_HOST_ID,
    token: 1,
    seq: 1,
    box: { x: 10, y: 20, width: 100, height: 40 },
    ...overrides,
  };
}

function hidePayload(overrides: Partial<OverlayPayload> = {}): OverlayPayload {
  return {
    op: "hide",
    id: OVERLAY_HOST_ID,
    token: 1,
    seq: 1,
    instant: false,
    ...overrides,
  };
}

function detachPayload(overrides: Partial<OverlayPayload> = {}): OverlayPayload {
  return { op: "detach", id: OVERLAY_HOST_ID, token: 1, seq: 1, ...overrides };
}

function hostOf(doc: Any): Any {
  return doc.getElementById(OVERLAY_HOST_ID);
}

function csOf(doc: Any): Any {
  const host = hostOf(doc);
  expect(host, "overlay host 应存在").toBeTruthy();
  return host.__cs;
}

/** 从 `((p) => {...})({...})` 取出页面 payload（只用于测试断言）。 */
function payloadOf(pageFunction: unknown): OverlayPayload {
  const text = String(pageFunction);
  const at = text.lastIndexOf(")(");
  expect(at, `不是单参数 IIFE 表达式: ${text.slice(0, 80)}`).toBeGreaterThan(-1);
  return JSON.parse(text.slice(at + 2, -1)) as OverlayPayload;
}

function makeOverlay(
  overrides: Partial<ActionOverlayDeps> = {},
  options: ActionOverlayOptions = {},
): { overlay: TestOverlay; uidBox: Any; point: Any } {
  const uidBox = vi.fn(async () => ({ x: 10, y: 10, width: 20, height: 20 }));
  const point = vi.fn(() => ({ x: 30, y: 40 }));
  const deps: ActionOverlayDeps = { origin: "browser", uidBox, point, ...overrides };
  return { overlay: new TestOverlay(deps, options), uidBox, point };
}

/** 测试专用薄壳：共享 FakePage 只实现 Page 的运行期子集，attach 处做一次显式桥接。 */
class TestOverlay extends ActionOverlay {
  override attach(page: Any): void {
    super.attach(page as Page);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

// ------------------------------------------------------------ 页面脚本 I1–I12

describe("ACTION_OVERLAY_SRC（JSDOM 真执行）", () => {
  it("I1 host 挂 documentElement，带 popover/aria-hidden/inert/role 与 pointer-events:none", () => {
    const h = pageHarness();
    expect(h.run(showPayload())).toBe(true);
    const host = hostOf(h.doc);
    expect(host).toBeTruthy();
    expect(host.parentElement).toBe(h.doc.documentElement);
    expect(h.doc.body.contains(host)).toBe(false);
    expect(host.tagName).toBe(OVERLAY_HOST_TAG);
    expect(host.id).toBe(OVERLAY_HOST_ID);
    expect(host.getAttribute("popover")).toBe("manual");
    expect(host.getAttribute("aria-hidden")).toBe("true");
    expect(host.getAttribute("role")).toBe("presentation");
    expect(host.hasAttribute("inert")).toBe(true);
    expect(host.style.getPropertyValue("position")).toBe("fixed");
    expect(host.style.getPropertyValue("pointer-events")).toBe("none");
    expect(host.style.getPropertyPriority("pointer-events")).toBe("important");
    const s = csOf(h.doc);
    for (const el of [s.wrap, s.ring, s.box]) {
      expect(el.style.getPropertyValue("pointer-events")).toBe("none");
      expect(el.style.getPropertyPriority("pointer-events")).toBe("important");
    }
  });

  it("I2 closed shadow：host.shadowRoot === null，子节点只在 shadow 内", () => {
    const h = pageHarness();
    h.run(showPayload());
    const host = hostOf(h.doc);
    expect(host.shadowRoot).toBeNull();
    expect(host.childNodes.length).toBe(0);
    const s = csOf(h.doc);
    expect(s.wrap.getRootNode().host).toBe(host);
    expect(s.wrap.parentNode.host).toBe(host);
  });

  it("I3 页面内无文本：host / wrap / ring / box textContent 全为空", () => {
    const h = pageHarness();
    h.run(showPayload());
    const host = hostOf(h.doc);
    const s = csOf(h.doc);
    expect(host.textContent).toBe("");
    expect(s.wrap.textContent).toBe("");
    expect(s.ring.textContent).toBe("");
    expect(s.box.textContent).toBe("");
    expect(host.childElementCount).toBe(0);
  });

  it("I4 几何：box/point 落点、视口夹紧、视口外与 0 尺寸不画", () => {
    const h = pageHarness();
    h.run(showPayload());
    let s = csOf(h.doc);
    expect(s.box.style.getPropertyValue("left")).toBe("10px");
    expect(s.box.style.getPropertyValue("top")).toBe("20px");
    expect(s.box.style.getPropertyValue("width")).toBe("100px");
    expect(s.box.style.getPropertyValue("height")).toBe("40px");
    expect(s.box.style.getPropertyValue("display")).toBe("block");
    // box 中心 (60,40) → 24px 环 → left/top = 48/28
    expect(s.ring.style.getPropertyValue("left")).toBe("48px");
    expect(s.ring.style.getPropertyValue("top")).toBe("28px");
    expect(s.ring.style.getPropertyValue("width")).toBe("24px");
    expect(s.ring.style.getPropertyValue("height")).toBe("24px");

    expect(
      h.run(showPayload({ seq: 2, box: undefined, point: { x: 200, y: 150 } })),
    ).toBe(true);
    s = csOf(h.doc);
    expect(s.box.style.getPropertyValue("display")).toBe("none");
    expect(s.ring.style.getPropertyValue("left")).toBe("188px");
    expect(s.ring.style.getPropertyValue("top")).toBe("138px");

    expect(
      h.run(showPayload({ seq: 3, box: { x: -50, y: -20, width: 100, height: 50 } })),
    ).toBe(true);
    s = csOf(h.doc);
    expect(s.box.style.getPropertyValue("left")).toBe("0px");
    expect(s.box.style.getPropertyValue("top")).toBe("0px");
    expect(s.box.style.getPropertyValue("width")).toBe("50px");
    expect(s.box.style.getPropertyValue("height")).toBe("30px");
    expect(s.ring.style.getPropertyValue("left")).toBe("13px");
    expect(s.ring.style.getPropertyValue("top")).toBe("3px");

    expect(
      h.run(showPayload({ seq: 4, box: { x: 1000, y: 700, width: 100, height: 100 } })),
    ).toBe(true);
    s = csOf(h.doc);
    expect(s.box.style.getPropertyValue("width")).toBe("24px");
    expect(s.box.style.getPropertyValue("height")).toBe("68px");

    expect(
      h.run(showPayload({ seq: 5, box: { x: 2000, y: 2000, width: 10, height: 10 } })),
    ).toBe(false);
    s = csOf(h.doc);
    expect(s.box.style.getPropertyValue("display")).toBe("none");
    expect(s.ring.style.getPropertyValue("display")).toBe("none");
    expect(s.wrap.style.getPropertyValue("opacity")).toBe("0");

    expect(
      h.run(showPayload({ seq: 6, box: { x: 10, y: 10, width: 0, height: 10 } })),
    ).toBe(false);
    expect(
      h.run(showPayload({ seq: 7, box: undefined, point: { x: -1, y: 10 } })),
    ).toBe(false);
  });

  it("I5 show 瞬时；hide instant 瞬时；自然到期走 200ms 过渡", async () => {
    const h = pageHarness();
    expect(h.run(showPayload())).toBe(true);
    let s = csOf(h.doc);
    expect(s.wrap.style.getPropertyValue("transition")).toBe("none");
    expect(s.wrap.style.getPropertyValue("opacity")).toBe("1");

    const instant = h.run(hidePayload({ seq: 2, instant: true }));
    expect(typeof instant.then).toBe("function");
    await expect(instant).resolves.toBe(true);
    s = csOf(h.doc);
    expect(s.wrap.style.getPropertyValue("transition")).toBe("none");
    expect(s.wrap.style.getPropertyValue("opacity")).toBe("0");

    expect(h.run(showPayload({ seq: 3 }))).toBe(true);
    expect(h.run(hidePayload({ seq: 4, instant: false }))).toBe(true);
    s = csOf(h.doc);
    expect(s.wrap.style.getPropertyValue("transition")).toBe("opacity 200ms linear");
    expect(s.wrap.style.getPropertyValue("opacity")).toBe("0");
  });

  it("I6 hide(instant) 两帧 rAF resolve；rAF 不触发时 50ms 兜底", async () => {
    const rafQueue: Array<() => void> = [];
    const raf = vi.fn((cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const timer = vi.fn(() => 0);
    const h = pageHarness({ requestAnimationFrame: raf, setTimeout: timer });
    h.run(showPayload());
    const p = h.run(hidePayload({ seq: 2, instant: true }));
    expect(raf).toHaveBeenCalledTimes(1);
    rafQueue.shift()!();
    expect(raf).toHaveBeenCalledTimes(2);
    rafQueue.shift()!();
    await expect(p).resolves.toBe(true);
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 50);

    let fallback: (() => void) | undefined;
    const timer2 = vi.fn((fn: () => void) => {
      fallback = fn;
      return 0;
    });
    const h2 = pageHarness({ requestAnimationFrame: vi.fn(() => 0), setTimeout: timer2 });
    h2.run(showPayload());
    const p2 = h2.run(hidePayload({ seq: 2, instant: true }));
    expect(typeof fallback).toBe("function");
    fallback!();
    await expect(p2).resolves.toBe(true);
    expect(timer2).toHaveBeenCalledWith(expect.any(Function), 50);
  });

  it("I7 token/seq：旧 token show/detach 被拒，同 token 旧 seq 被拒", () => {
    const h = pageHarness();
    expect(h.run(showPayload({ token: 2, seq: 1, box: { x: 10, y: 10, width: 20, height: 20 } }))).toBe(true);
    let s = csOf(h.doc);
    expect(s.box.style.getPropertyValue("left")).toBe("10px");
    expect(h.run(showPayload({ token: 1, seq: 5, box: { x: 50, y: 50, width: 20, height: 20 } }))).toBe(false);
    expect(s.box.style.getPropertyValue("left")).toBe("10px");
    expect(h.run(showPayload({ token: 2, seq: 0, box: { x: 60, y: 60, width: 20, height: 20 } }))).toBe(false);
    expect(h.run(showPayload({ token: 2, seq: 2, box: { x: 50, y: 50, width: 20, height: 20 } }))).toBe(true);
    expect(s.box.style.getPropertyValue("left")).toBe("50px");
    expect(h.run(detachPayload({ token: 1, seq: 3 }))).toBe(false);
    expect(hostOf(h.doc)).toBeTruthy();
    expect(h.run(detachPayload({ token: 2, seq: 3 }))).toBe(true);
    expect(hostOf(h.doc)).toBeNull();
  });

  it("I8 tombstone：detach 后迟到的旧 token show 不重建 host，新 token 可建", () => {
    const h = pageHarness();
    expect(h.run(showPayload({ token: 1, seq: 1 }))).toBe(true);
    expect(h.run(detachPayload({ token: 1, seq: 2 }))).toBe(true);
    expect(h.doc.documentElement.__csOverlayTombstone).toBe(1);
    expect(h.run(showPayload({ token: 1, seq: 3 }))).toBe(false);
    expect(hostOf(h.doc)).toBeNull();
    expect(h.run(showPayload({ token: 2, seq: 1 }))).toBe(true);
    expect(hostOf(h.doc)).toBeTruthy();
  });

  it("I8b hide barrier：无 host 的 hide 也记代际，迟到 show 被拒，新 token 放行", () => {
    const h = pageHarness();
    expect(h.run(hidePayload({ token: 1, seq: 2 }))).toBe(false);
    expect(h.doc.documentElement.__csOverlayHidden).toEqual({ token: 1, seq: 2 });
    expect(h.run(showPayload({ token: 1, seq: 1 }))).toBe(false);
    expect(h.run(showPayload({ token: 1, seq: 2 }))).toBe(false);
    expect(hostOf(h.doc)).toBeNull();
    expect(h.run(showPayload({ token: 1, seq: 3 }))).toBe(true);

    const h2 = pageHarness();
    h2.run(hidePayload({ token: 2, seq: 1 }));
    expect(h2.run(showPayload({ token: 1, seq: 99 }))).toBe(false);
    expect(h2.run(showPayload({ token: 2, seq: 1 }))).toBe(false);
    expect(h2.run(showPayload({ token: 2, seq: 2 }))).toBe(true);
    expect(h2.run(showPayload({ token: 3, seq: 1 }))).toBe(true);
  });

  it("I8c 自然到期（barrier:false）不写 hide barrier；也不清掉更新的 show", () => {
    // 变异点：自然到期沿用默认 barrier → 这里会写入 __csOverlayHidden（断言红）；
    // 若到期 hide 也推进 seq，随后的新 show 会被 P17 拒（opacity 停在 0）。
    const h = pageHarness();
    expect(h.run(showPayload({ seq: 1 }))).toBe(true);
    expect(h.run(hidePayload({ seq: 1, instant: false, barrier: false }))).toBe(true);
    expect(h.doc.documentElement.__csOverlayHidden).toBeUndefined();
    expect(csOf(h.doc).wrap.style.getPropertyValue("opacity")).toBe("0");

    expect(h.run(showPayload({ seq: 2 }))).toBe(true);
    expect(csOf(h.doc).wrap.style.getPropertyValue("opacity")).toBe("1");
    // 迟到的旧到期 hide（seq 更小）不得清掉新标注。
    expect(h.run(hidePayload({ seq: 1, instant: false, barrier: false }))).toBe(false);
    expect(csOf(h.doc).wrap.style.getPropertyValue("opacity")).toBe("1");
    expect(h.doc.documentElement.__csOverlayHidden).toBeUndefined();
  });

  it("I9 伪造 host / 页面删 host 后 show 自愈重建", () => {
    const h = pageHarness();
    const fake = h.doc.createElement(OVERLAY_HOST_TAG);
    fake.id = OVERLAY_HOST_ID;
    fake.setAttribute("data-fake", "1");
    h.doc.documentElement.appendChild(fake);
    expect(h.run(showPayload())).toBe(true);
    const host = hostOf(h.doc);
    expect(host).not.toBe(fake);
    expect(host.__cs).toBeTruthy();
    expect(h.doc.querySelectorAll(`#${OVERLAY_HOST_ID}`).length).toBe(1);

    host.remove();
    expect(h.run(showPayload({ seq: 2 }))).toBe(true);
    const host2 = hostOf(h.doc);
    expect(host2).toBeTruthy();
    host2.remove();

    const fake2 = h.doc.createElement(OVERLAY_HOST_TAG);
    fake2.id = OVERLAY_HOST_ID;
    fake2.__cs = { wrap: {}, ring: {}, box: {} };
    h.doc.documentElement.appendChild(fake2);
    expect(h.run(showPayload({ seq: 3 }))).toBe(true);
    const host3 = hostOf(h.doc);
    expect(host3).not.toBe(fake2);
    expect(host3.__cs).toBeTruthy();
    expect(h.doc.querySelectorAll(`#${OVERLAY_HOST_ID}`).length).toBe(1);
  });

  it("I10 all:initial + UA 重置清单逐项存在且 important", () => {
    const h = pageHarness();
    h.run(showPayload());
    const host = hostOf(h.doc);
    // 完整 21 项硬编码：删任一常量项（含 position/min-width/min-height/writing-mode）→ 红。
    const expected = [
      "all",
      "position",
      "inset",
      "width",
      "height",
      "min-width",
      "min-height",
      "max-width",
      "max-height",
      "margin",
      "padding",
      "border",
      "background",
      "overflow",
      "display",
      "pointer-events",
      "z-index",
      "box-sizing",
      "direction",
      "writing-mode",
      "opacity",
    ] as const;
    expect(OVERLAY_HOST_RESET_STYLES.length).toBe(expected.length);
    for (const prop of expected) {
      const entry = OVERLAY_HOST_RESET_STYLES.find(([p]) => p === prop);
      expect(entry, `清单缺 ${prop}`).toBeTruthy();
      expect(host.style.getPropertyValue(prop), `重置项 ${prop}`).toBe(entry![1]);
      expect(host.style.getPropertyPriority(prop), `重置项 ${prop} important`).toBe("important");
    }
  });

  it("I11 jsdom 无 showPopover / matches 抛错均被 catch，show 仍返回 true", () => {
    const h = pageHarness();
    h.run(showPayload());
    const host = hostOf(h.doc);
    host.matches = () => {
      throw new Error("unsupported pseudo");
    };
    host.hidePopover = () => {
      throw new Error("not open");
    };
    host.showPopover = () => {
      throw new Error("unsupported");
    };
    expect(h.run(showPayload({ seq: 2, box: { x: 1, y: 1, width: 5, height: 5 } }))).toBe(true);
  });

  it("I12 页面脚本无 innerHTML / innerText / textContent / style 标签 / inline style", () => {
    expect(ACTION_OVERLAY_SRC).not.toContain("innerHTML");
    expect(ACTION_OVERLAY_SRC).not.toContain("innerText");
    expect(ACTION_OVERLAY_SRC).not.toContain("textContent");
    expect(ACTION_OVERLAY_SRC).not.toContain("<style");
    expect(ACTION_OVERLAY_SRC).not.toContain("insertAdjacentHTML");
    expect(ACTION_OVERLAY_SRC).not.toMatch(/style\s*=\s*["']/);
    expect(ACTION_OVERLAY_SRC).not.toContain('createElement("style")');
    expect(ACTION_OVERLAY_SRC).not.toContain("createElement('style')");
  });

  it("P13 show 不排页面 timer（保持计时只在 Node 侧）", () => {
    const timer = vi.fn(() => 0);
    const h = pageHarness({ setTimeout: timer });
    expect(h.run(showPayload())).toBe(true);
    expect(timer).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------ 纯函数 I13–I15

describe("纯函数 planOverlay / 工具集合 / 表达式", () => {
  it("I13 planOverlay 逐工具：uid/selector/point 与滚动语义", () => {
    expect(planOverlay("click", { uid: 12 })).toEqual({ kind: "uid", uid: 12, scroll: true });
    expect(planOverlay("click", { uid: 12, selector: "#x" })).toEqual({ kind: "uid", uid: 12, scroll: true });
    expect(planOverlay("click", { selector: "#x" })).toEqual({ kind: "selector", selector: "#x", scroll: true });
    expect(planOverlay("fill", { uid: 12 })).toEqual({ kind: "uid", uid: 12, scroll: true });
    expect(planOverlay("fill", { selector: "#x" })).toEqual({ kind: "selector", selector: "#x", scroll: false });
    expect(planOverlay("hover", { uid: 12 })).toEqual({ kind: "uid", uid: 12, scroll: true });
    expect(planOverlay("hover", { selector: "#x" })).toEqual({ kind: "selector", selector: "#x", scroll: true });
    expect(planOverlay("hover", { uid: 12, selector: "#x", x: 3, y: 4 })).toEqual({ kind: "uid", uid: 12, scroll: true });
    expect(planOverlay("hover", { x: 3, y: 4 })).toEqual({ kind: "point", x: 3, y: 4 });
    expect(planOverlay("click_at", { x: 0, y: 0, space: "shot" })).toEqual({ kind: "point", x: 0, y: 0 });
    expect(planOverlay("upload_file", { selector: "input[type=file]", path: "/tmp/x" })).toEqual({
      kind: "selector",
      selector: "input[type=file]",
      scroll: false,
    });
    expect(planOverlay("fill_form", { fields: [{ uid: 1, value: "x" }] })).toBeUndefined();
    expect(planOverlay("navigate_page", { url: "https://example.com" })).toBeUndefined();
    expect(planOverlay("new_page", { url: "https://example.com" })).toBeUndefined();
    expect(planOverlay("snapshot", {})).toBeUndefined();
    expect(planOverlay("press_key", { keys: "Enter" })).toBeUndefined();
    expect(planOverlay("click", {})).toBeUndefined();
    expect(planOverlay("click", { uid: "12" })).toBeUndefined();
    expect(planOverlay("click", { uid: Number.NaN })).toBeUndefined();
    expect(planOverlay("click_at", { x: 1 })).toBeUndefined();
    expect(planOverlay("hover", {})).toBeUndefined();
    expect(planOverlay("upload_file", {})).toBeUndefined();
  });

  it("I14 正集 ∪ 负集覆盖全部 BROWSER_TOOLS 且不相交", () => {
    const names = BROWSER_TOOLS.map((tool) => tool.name);
    const union = new Set([...OVERLAY_TOOL_NAMES, ...NO_OVERLAY_TOOL_NAMES]);
    expect(union.size).toBe(OVERLAY_TOOL_NAMES.size + NO_OVERLAY_TOOL_NAMES.size);
    expect([...union].sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(OVERLAY_TOOL_NAMES.has(name) || NO_OVERLAY_TOOL_NAMES.has(name), `未登记 ${name}`).toBe(true);
      expect(OVERLAY_TOOL_NAMES.has(name) && NO_OVERLAY_TOOL_NAMES.has(name), `双登记 ${name}`).toBe(false);
    }
    expect([...OVERLAY_TOOL_NAMES].sort()).toEqual(["click", "click_at", "fill", "hover", "upload_file"]);
    expect(NO_OVERLAY_TOOL_NAMES.has("navigate_page")).toBe(true);
    expect(NO_OVERLAY_TOOL_NAMES.has("new_page")).toBe(true);
    expect(NO_OVERLAY_TOOL_NAMES.has("fill_form")).toBe(true);
    expect(NO_OVERLAY_TOOL_NAMES.has("snapshot")).toBe(true);
    expect(NO_OVERLAY_TOOL_NAMES.has("press_key")).toBe(true);
  });

  it("I15 payload 以 JSON 字面量嵌入，含引号/换行/</script> 仍可反解", () => {
    const h = pageHarness();
    const nasty = {
      op: "show",
      id: `"><img src=x onerror=alert(1)>\n</script>\u2028`,
      token: 1,
      seq: 1,
      box: { x: 1, y: 2, width: 3, height: 4 },
    } as OverlayPayload;
    const literal = serializeOverlayPayload(nasty);
    expect(literal).not.toContain("</script>");
    expect(literal).toContain("\\u003c");
    expect(literal).toContain("\\u2028");
    expect(JSON.parse(literal)).toEqual(nasty);
    const expr = buildOverlayExpression(nasty);
    expect(expr).toContain(ACTION_OVERLAY_SRC);
    expect(expr).toContain(literal);
    expect(h.w.eval(expr)).toBe(true);
    expect(hostOf(h.doc)).toBeTruthy();
  });
});

// ------------------------------------------------------------ 句柄 I16–I22

describe("ActionOverlay 句柄（FakePage）", () => {
  it("I16 未 attach / origin=app / origin=undefined / page closed / detach 后 0 次 evaluate", async () => {
    const page = new FakePage("p", { evaluate: async () => true });
    const app = makeOverlay({ origin: "app" });
    app.overlay.attach(page);
    await app.overlay.announce("click", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(0);
    expect(app.uidBox).not.toHaveBeenCalled();

    const undef = makeOverlay({ origin: undefined });
    undef.overlay.attach(page);
    await undef.overlay.announce("click", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(0);
    expect(undef.uidBox).not.toHaveBeenCalled();

    const noAttach = makeOverlay();
    await noAttach.overlay.announce("click", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(0);
    // 审计 blocking #2 回归锚点：删 announce 的 !page 守卫后 uidBox 会被调用 → 红。
    expect(noAttach.uidBox).not.toHaveBeenCalled();
    expect(noAttach.point).not.toHaveBeenCalled();

    const closedPage = new FakePage("closed", { evaluate: async () => true });
    closedPage.closed = true;
    const closed = makeOverlay();
    closed.overlay.attach(closedPage);
    await closed.overlay.announce("click", { uid: 1 }, 400);
    expect(closedPage.evaluateCalls.length).toBe(0);

    const detachedPage = new FakePage("detached", { evaluate: async () => true });
    const detached = makeOverlay();
    detached.overlay.attach(detachedPage);
    detached.overlay.detach();
    const before = detachedPage.evaluateCalls.length;
    await detached.overlay.announce("click", { uid: 1 }, 400);
    expect(detachedPage.evaluateCalls.length).toBe(before);

    // 叶子 announce 没有 page 参数：动作页身份比对属 cast 层（I25）。
    // 这里用「重新 attach 到另一页」证明句柄只作用于当前绑定的那一页。
    const pageA = new FakePage("a", { evaluate: async () => true });
    const pageB = new FakePage("b", { evaluate: async () => true });
    const rebound = makeOverlay();
    rebound.overlay.attach(pageA);
    rebound.overlay.attach(pageB);
    await rebound.overlay.announce("click", { uid: 1 }, 400);
    expect(pageA.evaluateCalls.length).toBe(0);
    expect(pageB.evaluateCalls.length).toBe(1);
    await rebound.overlay.hide();

    const builtinPage = new FakePage("builtin", { evaluate: async () => true });
    const builtin = makeOverlay({ origin: "builtin" });
    builtin.overlay.attach(builtinPage);
    await builtin.overlay.announce("click", { uid: 1 }, 400);
    expect(builtinPage.evaluateCalls.length).toBe(1);
    await builtin.overlay.hide();
  });

  it("I16b fill 阶段门：未提交阶段 0 次注入，committed 恰好一次", async () => {
    // 变异点：删掉 announce 的 phase 门 → 第一次（W2，敏感检查之前）就画幽灵标注。
    const page = new FakePage("fill-phase", { evaluate: async () => true });
    const { overlay, uidBox } = makeOverlay();
    overlay.attach(page);
    await overlay.announce("fill", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(0);
    expect(uidBox).not.toHaveBeenCalled();
    await overlay.announce("fill", { uid: 1 }, 400, "committed");
    expect(page.evaluateCalls.length).toBe(1);
    expect(uidBox).toHaveBeenCalledTimes(1);
    await overlay.hide();
  });

  it("I7b 跨进程 token：旧进程遗留的 tombstone/hidden 不挡新进程 attach 的 show", async () => {
    // 变异点：token 基数回到进程内计数器（从 1 起）→ show 被旧 tombstone 永久拒绝，
    // 本用例 host 断言红。页面文档跨进程存活（日常浏览器只断开不 kill）。
    vi.useFakeTimers();
    const h = pageHarness();
    const previous = Date.now() - 3_600_000;
    h.doc.documentElement.__csOverlayTombstone = previous;
    h.doc.documentElement.__csOverlayHidden = { token: previous, seq: 99 };
    const page = new FakePage("cross-process", {
      evaluate: (fn) => {
        const payload = payloadOf(fn);
        if (payload.op === "hide") {
          void h.run(payload);
          return true;
        }
        return h.run(payload);
      },
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    const show = payloadOf(page.evaluateCalls[0]!.pageFunction);
    expect(show.token).toBeGreaterThan(previous);
    expect(hostOf(h.doc)).toBeTruthy();
    expect(h.doc.documentElement.__csOverlayHidden).toEqual({ token: previous, seq: 99 });
    await overlay.overlay.hide();
    expect(h.doc.documentElement.__csOverlayHidden).toEqual({
      token: show.token,
      seq: show.seq + 1,
    });
    await vi.advanceTimersByTimeAsync(0);
  });

  it("I7c 新进程 detach 能移除上一进程遗留的可见 host（旧 token 更小）", async () => {
    // 变异点：token 基数回到进程内计数器 → detach 的 p.token < host.__cs.token，
    // 页面拒绝删除，崩溃瞬间的琥珀环永久残留；本用例 host 仍存在即红。
    const h = pageHarness();
    const previous = Date.now() - 3_600_000;
    expect(h.run(showPayload({ token: previous, seq: 1 }))).toBe(true);
    expect(hostOf(h.doc)).toBeTruthy();
    const page = new FakePage("cross-process-detach", {
      evaluate: (fn) => h.run(payloadOf(fn)),
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    overlay.overlay.detach();
    expect(hostOf(h.doc)).toBeNull();
    await vi.waitFor(() => expect(page.evaluateCalls.length).toBe(1));
  });

  it("I17 evaluate reject / 几何 reject / point 缺失都不冒泡且不 show", async () => {
    const evalPage = new FakePage("eval", {
      evaluate: async () => {
        throw new Error("boom");
      },
    });
    const evalOverlay = makeOverlay();
    evalOverlay.overlay.attach(evalPage);
    await expect(evalOverlay.overlay.announce("click", { uid: 1 }, 400)).resolves.toBeUndefined();
    // show 已派发但 evaluate reject：补发一次 instant hide 收口（迟到的 show 不能常亮）。
    expect(evalPage.evaluateCalls.length).toBe(2);
    expect(payloadOf(evalPage.evaluateCalls[0]!.pageFunction).op).toBe("show");
    const cleanupHide = payloadOf(evalPage.evaluateCalls[1]!.pageFunction);
    expect(cleanupHide.op).toBe("hide");
    expect(cleanupHide.instant).toBe(true);
    expect(cleanupHide.token).toBe(payloadOf(evalPage.evaluateCalls[0]!.pageFunction).token);
    expect(cleanupHide.seq).toBeGreaterThan(payloadOf(evalPage.evaluateCalls[0]!.pageFunction).seq);
    expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);
    const evalData = vi.mocked(log.warn).mock.calls[0]?.[2] as Record<string, unknown>;
    expect(evalData.reason).toBe("EvaluateFailed");

    const geoPage = new FakePage("geo");
    const geo = makeOverlay({
      uidBox: vi.fn(async () => {
        throw new SyntaxError("querySelector('#secret-selector') failed");
      }),
    });
    geo.overlay.attach(geoPage);
    await expect(geo.overlay.announce("click", { uid: 1 }, 400)).resolves.toBeUndefined();
    expect(geoPage.evaluateCalls.length).toBe(0);
    const geoData = vi.mocked(log.warn).mock.calls[1]?.[2] as Record<string, unknown>;
    expect(geoData.reason).toBe("GeometryFailed");

    const pointPage = new FakePage("point");
    const pt = makeOverlay({ point: () => undefined });
    pt.overlay.attach(pointPage);
    await expect(pt.overlay.announce("click_at", { x: 1, y: 2 }, 400)).resolves.toBeUndefined();
    expect(pointPage.evaluateCalls.length).toBe(0);
  });

  it("I18 withTimeout：evaluate / 几何永不 settle 时在 cap 内 resolve；hide/detach 同样有 cap", async () => {
    vi.useFakeTimers();
    const page = new FakePage("never", { evaluate: () => new Promise(() => {}) });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    let settled = false;
    const pending = overlay.overlay.announce("click", { uid: 1 }, 400).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OVERLAY_ANNOUNCE_CAP_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
    // show 已派发（evaluate 在途）→ cap 后补发 instant hide；hide 自己的 cap 计时器
    // 仍在，必须推进掉（I18 不再把「超时后无 timer」固化成期望）。
    expect(page.evaluateCalls.length).toBe(2);
    const show = payloadOf(page.evaluateCalls[0]!.pageFunction);
    const lateHide = payloadOf(page.evaluateCalls[1]!.pageFunction);
    expect(lateHide.op).toBe("hide");
    expect(lateHide.instant).toBe(true);
    expect(lateHide.token).toBe(show.token);
    expect(lateHide.seq).toBeGreaterThan(show.seq);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(OVERLAY_HIDE_CAP_MS);
    expect(vi.getTimerCount()).toBe(0);

    const geoPage = new FakePage("geo-never");
    const geo = makeOverlay({ uidBox: () => new Promise(() => {}) });
    geo.overlay.attach(geoPage);
    let geoDone = false;
    const geoPending = geo.overlay.announce("click", { uid: 1 }, 400).then(() => {
      geoDone = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OVERLAY_ANNOUNCE_CAP_MS);
    await geoPending;
    expect(geoDone).toBe(true);
    expect(geoPage.evaluateCalls.length).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    let hideCalls = 0;
    const hidePage = new FakePage("hide-never", {
      evaluate: () => {
        hideCalls += 1;
        return hideCalls === 1 ? true : new Promise(() => {});
      },
    });
    const hideOverlay = makeOverlay();
    hideOverlay.overlay.attach(hidePage);
    await hideOverlay.overlay.announce("click", { uid: 1 }, 400);
    let hideDone = false;
    const hidePending = hideOverlay.overlay.hide().then(() => {
      hideDone = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OVERLAY_HIDE_CAP_MS - 1);
    expect(hideDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await hidePending;
    expect(hideDone).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    let detachCalls = 0;
    const detachPage = new FakePage("detach-never", {
      evaluate: () => {
        detachCalls += 1;
        return detachCalls === 1 ? true : new Promise(() => {});
      },
    });
    const detachOverlay = makeOverlay();
    detachOverlay.overlay.attach(detachPage);
    await detachOverlay.overlay.announce("click", { uid: 1 }, 400);
    detachOverlay.overlay.detach();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OVERLAY_DETACH_CAP_MS);
    // 删 detach 的 withTimeout → 本断言拿不到 TimeoutError（用例挂起/红）。
    const detachWarn = vi.mocked(log.warn).mock.calls.find(
      (call) => (call[2] as { name?: string } | undefined)?.name === "detach",
    );
    expect(detachWarn, "detach cap 未走 fail 日志").toBeTruthy();
    expect((detachWarn![2] as { reason?: string }).reason).toBe("TimeoutError");
    // 失败后有一次有界重试 timer；推进后归零。
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I19 Node 侧唯一保持 timer：advance(duration) 触发一次 hide(instant=false)", async () => {
    vi.useFakeTimers();
    const page = new FakePage("timer", { evaluate: async () => true });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(1);
    expect(payloadOf(page.evaluateCalls[0]!.pageFunction).op).toBe("show");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400) - 1);
    expect(page.evaluateCalls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.evaluateCalls.length).toBe(2);
    const hide = payloadOf(page.evaluateCalls[1]!.pageFunction);
    expect(hide.op).toBe("hide");
    expect(hide.instant).toBe(false);
    // 自然到期：同 seq、无 barrier（否则会拒绝新动作的 show，见 I19b）。
    expect(hide.seq).toBe(payloadOf(page.evaluateCalls[0]!.pageFunction).seq);
    expect(hide.barrier).toBe(false);
    // 淡出窗口内 Node 侧保留 visible 并挂 fade timer，保证截图 hide 会走 instant。
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(0);

    expect(overlayHoldMs(400)).toBe(1200);
    expect(overlayHoldMs(500)).toBe(1200);
    expect(overlayHoldMs(800)).toBe(1600);
    expect(overlayHoldMs(100)).toBe(1200);
  });

  it("I19b 自然到期不拒新动作：旧 timer 在新 announce 几何中触发，新 show 仍被接受", async () => {
    // 红队阻塞项回归：自然到期若走「barrier + ++seq」，旧到期会以更大 seq 写 barrier，
    // 新动作 show 被 P17 拒绝 → 动作成功但这一拍没有环（host opacity 停在 0）。
    vi.useFakeTimers();
    const h = pageHarness();
    let releaseGeometry!: (box: { x: number; y: number; width: number; height: number }) => void;
    const geometryGate = new Promise<{ x: number; y: number; width: number; height: number }>(
      (resolve) => {
        releaseGeometry = resolve;
      },
    );
    let uidCalls = 0;
    const uidBox = vi.fn(async () =>
      ++uidCalls === 1 ? { x: 10, y: 10, width: 20, height: 20 } : geometryGate,
    );
    const page = new FakePage("expiry-race", {
      evaluate: (fn) => h.run(payloadOf(fn)),
    });
    const overlay = makeOverlay({ uidBox });
    overlay.overlay.attach(page);

    await overlay.overlay.announce("click", { uid: 1 }, 400);
    expect(payloadOf(page.evaluateCalls[0]!.pageFunction).op).toBe("show");
    // 推进到旧标注保持 timer 触发前 1ms，再启动新动作（新动作 cap 150ms 晚于到期）。
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400) - 1);
    const pending = overlay.overlay.announce("click", { uid: 2 }, 400);
    await vi.advanceTimersByTimeAsync(1);
    const expiry = page.evaluateCalls
      .map((c) => payloadOf(c.pageFunction))
      .find((p) => p.op === "hide");
    expect(expiry).toBeTruthy();
    expect(expiry!.barrier).toBe(false);
    expect(h.doc.documentElement.__csOverlayHidden).toBeUndefined();

    releaseGeometry({ x: 40, y: 50, width: 10, height: 10 });
    await pending;
    const shows = page.evaluateCalls
      .map((c) => payloadOf(c.pageFunction))
      .filter((p) => p.op === "show");
    expect(shows.length).toBe(2);
    expect(shows[1]!.seq).toBeGreaterThan(shows[0]!.seq);
    expect(csOf(h.doc).wrap.style.getPropertyValue("opacity")).toBe("1");
    expect(csOf(h.doc).box.style.getPropertyValue("left")).toBe("40px");
    expect(csOf(h.doc).seq).toBe(shows[1]!.seq);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400));
    // 自然到期后进入 200ms 淡出窗口（fade timer），窗口结束才归零。
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I19c 自然到期淡出窗口内 hide() 必须强制 instant（截图不得拍到半透明环）", async () => {
    // 审计 blocking 回归锚点：删 fade timer / 自然到期后立即清 visible → 本用例红。
    vi.useFakeTimers();
    const page = new FakePage("fade-window", { evaluate: async () => true });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400));
    expect(page.evaluateCalls.length).toBe(2); // show + natural hide(instant=false)
    const before = page.evaluateCalls.length;
    await overlay.overlay.hide(); // 淡出窗口内截图：必须补发 instant hide
    expect(page.evaluateCalls.length).toBe(before + 1);
    const forced = payloadOf(page.evaluateCalls[page.evaluateCalls.length - 1]!.pageFunction);
    expect(forced.op).toBe("hide");
    expect(forced.instant).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await overlay.overlay.hide(); // 已收口：O(1)
    expect(page.evaluateCalls.length).toBe(before + 1);
  });

  it("I19d 自然到期 hide 失败 → 250ms 后自动重试一次", async () => {
    // 审计 major 回归锚点：删 catch 里的 retry timer → 失败后琥珀环常亮，本用例第二次断言红。
    vi.useFakeTimers();
    let hideAttempts = 0;
    const page = new FakePage("fade-retry", {
      evaluate: async (fn) => {
        if (payloadOf(fn).op === "hide") {
          hideAttempts += 1;
          if (hideAttempts === 1) throw new Error("transient hide failure");
        }
        return true;
      },
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400));
    expect(hideAttempts).toBe(1); // 自然到期失败
    await vi.advanceTimersByTimeAsync(250);
    expect(hideAttempts).toBe(2); // 有界重试成功
    await overlay.overlay.hide();
    expect(hideAttempts).toBe(2); // 已收口：O(1)
  });

  it("I19e 自然到期失败期间新 show 接管 → 旧重试不得清掉新拍 timer/隐藏新标注", async () => {
    // 审计 blocking 回归锚点：删 catch 的 seq/page/token epoch 守卫 → 旧失败 clearTimer
    // 掉新拍保持 timer，并在 250ms 后 instant hide 新标注（hideCalls 断言红）。
    vi.useFakeTimers();
    let hideCalls = 0;
    let rejectFirstHide!: (err: Error) => void;
    const page = new FakePage("fade-epoch", {
      evaluate: async (fn) => {
        const p = payloadOf(fn);
        if (p.op === "hide") {
          hideCalls += 1;
          if (hideCalls === 1) {
            return new Promise<boolean>((_resolve, reject) => {
              rejectFirstHide = reject;
            });
          }
        }
        return true;
      },
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400)); // 第一次自然 hide 在途
    expect(hideCalls).toBe(1);

    // 新动作接管：show2 成功并挂上自己的保持 timer。
    await overlay.overlay.announce("click", { uid: 2 }, 400);
    rejectFirstHide(new Error("late natural hide failure"));
    await vi.advanceTimersByTimeAsync(0);
    // 旧失败不得清掉新拍 timer，也不得在 250ms 后隐藏新标注。
    await vi.advanceTimersByTimeAsync(250);
    expect(hideCalls).toBe(1);
    // 新拍自己的保持 timer 仍在：推进剩余保持时长后才自然隐藏。
    await vi.advanceTimersByTimeAsync(overlayHoldMs(400) - 250);
    expect(hideCalls).toBe(2);
  });

  it("I20 hide 未显示 O(1)；显示后 hide(instant=true)；detach 清 timer 且幂等", async () => {
    vi.useFakeTimers();
    const page = new FakePage("hide", { evaluate: async () => true });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.hide();
    expect(page.evaluateCalls.length).toBe(0);

    await overlay.overlay.announce("click", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    await overlay.overlay.hide();
    expect(page.evaluateCalls.length).toBe(2);
    expect(payloadOf(page.evaluateCalls[1]!.pageFunction).instant).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await overlay.overlay.hide();
    expect(page.evaluateCalls.length).toBe(2);

    overlay.overlay.detach();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.evaluateCalls.length).toBe(3);
    expect(payloadOf(page.evaluateCalls[2]!.pageFunction).op).toBe("detach");
    overlay.overlay.detach();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.evaluateCalls.length).toBe(3);
    await overlay.overlay.hide();
    expect(page.evaluateCalls.length).toBe(3);
    await expect(overlay.overlay.announce("click", { uid: 1 }, 400)).resolves.toBeUndefined();
    expect(page.evaluateCalls.length).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I20f hide evaluate 失败后下一次 hide 必须重试（visible 不得被乐观清掉）", async () => {
    // 审计 blocking 回归锚点：删 hide() 的 `force: ... || hideDirty` → 本用例第二次断言红。
    // hideDirty 在 evaluate 前置位（失败路径不重复赋值），故只钉 force 单点。
    vi.useFakeTimers();
    let hideAttempts = 0;
    const page = new FakePage("hide-retry", {
      evaluate: async (fn) => {
        const p = payloadOf(fn);
        if (p.op === "hide") {
          hideAttempts += 1;
          if (hideAttempts === 1) throw new Error("transient evaluate failure");
        }
        return true;
      },
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    await overlay.overlay.hide(); // 第一次 hide 失败
    expect(hideAttempts).toBe(1);
    // 模拟「失败路径上 visible 已被清掉」：只有 hideDirty 能让下一次 hide 重试；
    // 删 catch 里的 hideDirty / hide() 的 force 条件 → 本用例第二次断言红。
    (overlay.overlay as unknown as { visible: boolean }).visible = false;
    await overlay.overlay.hide(); // 必须因 hideDirty 重试而不是 O(1)
    expect(hideAttempts).toBe(2);
    await overlay.overlay.hide(); // 成功后恢复 O(1)
    expect(hideAttempts).toBe(2);
  });

  it("I20g 并发 hide 串行化：后到者等待前一拍落地后才返回", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hideCalls = 0;
    const page = new FakePage("hide-serial", {
      evaluate: async (fn) => {
        if (payloadOf(fn).op === "hide") {
          hideCalls += 1;
          if (hideCalls === 1) await gate;
        }
        return true;
      },
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    let secondSettled = false;
    const first = overlay.overlay.hide();
    const second = overlay.overlay.hide().then(() => {
      secondSettled = true;
    });
    expect(hideCalls).toBe(1);
    // 删 hide() 的 `await this.hideInFlight`（改成直接 return）→ 第二拍立刻 settle，本断言红。
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(secondSettled).toBe(true);
    expect(hideCalls).toBe(1); // 第二拍等第一拍落地后 O(1)，不重复 evaluate
  });

  it("I20b detach 页面已关闭 / evaluate reject 都不抛", async () => {
    const closedPage = new FakePage("closed-detach", { evaluate: async () => true });
    closedPage.closed = true;
    const closed = makeOverlay();
    closed.overlay.attach(closedPage);
    expect(() => closed.overlay.detach()).not.toThrow();
    expect(closedPage.evaluateCalls.length).toBe(0);

    const rejectPage = new FakePage("reject-detach", {
      evaluate: async () => {
        throw new Error("Target page #secret-selector closed");
      },
    });
    const reject = makeOverlay();
    reject.overlay.attach(rejectPage);
    expect(() => reject.overlay.detach()).not.toThrow();
    await vi.waitFor(() => expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1));
    const data = vi.mocked(log.warn).mock.calls[0]?.[2] as Record<string, unknown>;
    expect(data.reason).toBe("DetachFailed");
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("secret-selector");
  });

  it("I20c show 超时且已派发 → 自动补发同 token 的 instant hide（不依赖下一次 hide/detach）", async () => {
    vi.useFakeTimers();
    const page = new FakePage("late", { evaluate: () => new Promise(() => {}) });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    const announce = overlay.overlay.announce("click", { uid: 1 }, 400);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OVERLAY_ANNOUNCE_CAP_MS);
    await announce;
    // 变异点：删掉 cap 路径的 cleanup hide → 这里只有 1 次 show，页面状态无人收口。
    expect(page.evaluateCalls.length).toBe(2);
    const show = payloadOf(page.evaluateCalls[0]!.pageFunction);
    const hide = payloadOf(page.evaluateCalls[1]!.pageFunction);
    expect(hide.op).toBe("hide");
    expect(hide.instant).toBe(true);
    expect(hide.token).toBe(show.token);
    expect(hide.seq).toBeGreaterThan(show.seq);
    await vi.advanceTimersByTimeAsync(OVERLAY_HIDE_CAP_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I20d 迟到的 show 在 hide barrier 之后真执行：被拒、不建 host（JSDOM 真脚本）", async () => {
    vi.useFakeTimers();
    const h = pageHarness();
    let resolveShow!: (value: boolean) => void;
    const showGate = new Promise<boolean>((resolve) => {
      resolveShow = resolve;
    });
    const page = new FakePage("late-jsdom", {
      evaluate: (fn) => {
        const payload = payloadOf(fn);
        if (payload.op === "show") return showGate;
        if (payload.op === "hide") {
          // 页面侧同步落 barrier/opacity；instant 的 rAF Promise 与断言无关。
          void h.run(payload);
          return true;
        }
        return true;
      },
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    const announce = overlay.overlay.announce("click", { uid: 1 }, 400);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(OVERLAY_ANNOUNCE_CAP_MS);
    await announce;
    expect(page.evaluateCalls.length).toBe(2);
    const show = payloadOf(page.evaluateCalls[0]!.pageFunction);
    const hide = payloadOf(page.evaluateCalls[1]!.pageFunction);
    expect(hide.op).toBe("hide");
    expect(hide.token).toBe(show.token);
    expect(hide.seq).toBeGreaterThan(show.seq);
    expect(h.doc.documentElement.__csOverlayHidden).toEqual({
      token: hide.token,
      seq: hide.seq,
    });

    // 迟到的 show 在 barrier 之后才在页面执行：P17 拒绝，且不得新建 host。
    resolveShow(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.run(show)).toBe(false);
    expect(hostOf(h.doc)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I20e 几何在途时 hide：即使 visible=false 也发 instant hide（P17 barrier），在途 show 不点亮", async () => {
    // 红队阻塞项回归：审批预览的 hideOverlay 在会话锁外调用，此时 announce 还在
    // 几何阶段（visible 尚未置 true）。若 hide 只看 visible 就 O(1) 返回，在途 show
    // 会随后点亮标注并被预览截图拍到。变异点：删 pending 判断/force → 0 次 hide。
    vi.useFakeTimers();
    const h = pageHarness();
    let releaseGeometry!: (box: { x: number; y: number; width: number; height: number }) => void;
    const geometryGate = new Promise<{ x: number; y: number; width: number; height: number }>(
      (resolve) => {
        releaseGeometry = resolve;
      },
    );
    const page = new FakePage("pending-hide", {
      evaluate: (fn) => {
        const payload = payloadOf(fn);
        // 页面侧 barrier 行为由 I8c/I20d 钉住；这里只钉句柄的派发与放弃。
        if (payload.op === "hide") return true;
        return h.run(payload);
      },
    });
    const overlay = makeOverlay({ uidBox: () => geometryGate });
    overlay.overlay.attach(page);
    const pending = overlay.overlay.announce("click", { uid: 1 }, 400);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.evaluateCalls.length).toBe(0);

    await overlay.overlay.hide();
    expect(page.evaluateCalls.length).toBe(1);
    const hide = payloadOf(page.evaluateCalls[0]!.pageFunction);
    expect(hide.op).toBe("hide");
    expect(hide.instant).toBe(true);
    expect(hide.barrier).not.toBe(false);

    releaseGeometry({ x: 10, y: 10, width: 20, height: 20 });
    await pending;
    expect(
      page.evaluateCalls
        .map((c) => payloadOf(c.pageFunction))
        .filter((p) => p.op === "show"),
    ).toEqual([]);
    expect(hostOf(h.doc)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("I21 调用形态：show 只传一个参数（字符串表达式 + arg undefined）", async () => {
    const page = new FakePage("shape", { evaluate: async () => true });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 7 }, 400);
    expect(page.evaluateCalls.length).toBe(1);
    const call = page.evaluateCalls[0]!;
    expect(typeof call.pageFunction).toBe("string");
    expect(call.arg).toBeUndefined();
    const expr = String(call.pageFunction);
    expect(expr).toContain('"op":"show"');
    expect(expr).toContain(OVERLAY_HOST_ID);
    await overlay.overlay.hide();

    const selectorPage = new FakePage("shape-selector", {
      evaluate: (fn) =>
        String(fn).includes("querySelector") ? { x: 1, y: 2, width: 3, height: 4 } : true,
    });
    const selector = makeOverlay();
    selector.overlay.attach(selectorPage);
    await selector.overlay.announce("click", { selector: "#target" }, 400);
    expect(selectorPage.evaluateCalls.length).toBe(2);
    expect(selectorPage.evaluateCalls.every((c) => c.arg === undefined)).toBe(true);
    expect(String(selectorPage.evaluateCalls[0]!.pageFunction)).toContain("querySelector");
    expect(String(selectorPage.evaluateCalls[0]!.pageFunction)).toContain("scrollIntoView");
    expect(String(selectorPage.evaluateCalls[1]!.pageFunction)).toContain('"op":"show"');
    expect(payloadOf(selectorPage.evaluateCalls[1]!.pageFunction).box).toEqual({
      x: 1,
      y: 2,
      width: 3,
      height: 4,
    });
    await selector.overlay.hide();
  });

  it("I22 失败日志只含 {name, ok, ms, reason}，不含 selector/args/文本；首次 warn 后续 debug", async () => {
    const page = new FakePage("log", { evaluate: async () => true });
    const overlay = makeOverlay({
      uidBox: vi.fn(async () => {
        throw new SyntaxError("querySelector('#top-secret-selector') failed");
      }),
    });
    overlay.overlay.attach(page);
    await overlay.overlay.announce(
      "click",
      { uid: 1, selector: "#top-secret-selector", value: "secret-value" },
      400,
    );
    await overlay.overlay.announce(
      "click",
      { uid: 1, selector: "#top-secret-selector", value: "secret-value" },
      400,
    );
    expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);
    const warnData = vi.mocked(log.warn).mock.calls[0]?.[2] as Record<string, unknown>;
    expect(warnData).toEqual(
      expect.objectContaining({ name: "click", ok: false, reason: "GeometryFailed" }),
    );
    expect(Object.keys(warnData).sort()).toEqual(["ms", "name", "ok", "reason"]);
    const failedDebug = vi
      .mocked(log.debug)
      .mock.calls.filter((call) => (call[2] as Record<string, unknown> | undefined)?.ok === false);
    expect(failedDebug.length).toBe(1);
    expect((failedDebug[0]![2] as Record<string, unknown>).reason).toBe("GeometryFailed");
    const allLogs = JSON.stringify([
      ...vi.mocked(log.warn).mock.calls,
      ...vi.mocked(log.debug).mock.calls,
    ]);
    expect(allLogs).not.toContain("top-secret-selector");
    expect(allLogs).not.toContain("secret-value");
    expect(allLogs).not.toContain("selector");
    expect(vi.mocked(log.info)).not.toHaveBeenCalled();
    for (const call of [...vi.mocked(log.warn).mock.calls, ...vi.mocked(log.debug).mock.calls]) {
      expect(call[0]).toBe("browser");
      const data = call[2] as Record<string, unknown>;
      expect(Object.keys(data).every((k) => ["name", "ok", "ms", "reason"].includes(k))).toBe(true);
    }

    const evalPage = new FakePage("log-eval", {
      evaluate: async () => {
        throw new Error("Target page #top-secret-selector failed");
      },
    });
    const evalOverlay = makeOverlay();
    evalOverlay.overlay.attach(evalPage);
    await evalOverlay.overlay.announce("click", { uid: 1 }, 400);
    const evalData = vi.mocked(log.warn).mock.calls[1]?.[2] as Record<string, unknown>;
    expect(evalData.reason).toBe("EvaluateFailed");
    expect(
      JSON.stringify([...vi.mocked(log.warn).mock.calls, ...vi.mocked(log.debug).mock.calls]),
    ).not.toContain("top-secret-selector");

    const okPage = new FakePage("log-ok", { evaluate: async () => true });
    const ok = makeOverlay();
    ok.overlay.attach(okPage);
    await ok.overlay.announce("click", { uid: 1 }, 400);
    const okDebug = vi
      .mocked(log.debug)
      .mock.calls.filter((call) => (call[2] as Record<string, unknown> | undefined)?.ok === true);
    expect(okDebug.length).toBeGreaterThan(0);
    expect(Object.keys(okDebug[0]![2] as Record<string, unknown>).sort()).toEqual([
      "ms",
      "name",
      "ok",
    ]);
    await ok.overlay.hide();
  });

  it("selector 几何：click/hover 预滚动，fill/upload 只读几何（不改变动作语义）", async () => {
    const clickPage = new FakePage("sel-click", {
      evaluate: (fn) =>
        String(fn).includes("querySelector") ? { x: 10, y: 10, width: 20, height: 20 } : true,
    });
    const click = makeOverlay();
    click.overlay.attach(clickPage);
    await click.overlay.announce("click", { selector: "#go" }, 400);
    expect(String(clickPage.evaluateCalls[0]!.pageFunction)).toContain("scrollIntoView");
    expect(String(clickPage.evaluateCalls[0]!.pageFunction)).toContain("#go");
    await click.overlay.hide();

    const fillPage = new FakePage("sel-fill", {
      evaluate: (fn) =>
        String(fn).includes("querySelector") ? { x: 10, y: 10, width: 20, height: 20 } : true,
    });
    const fill = makeOverlay();
    fill.overlay.attach(fillPage);
    await fill.overlay.announce("fill", { selector: "#name" }, 400, "committed");
    expect(String(fillPage.evaluateCalls[0]!.pageFunction)).not.toContain("scrollIntoView");
    await fill.overlay.hide();

    const uploadPage = new FakePage("sel-upload", {
      evaluate: (fn) =>
        String(fn).includes("querySelector") ? { x: 10, y: 10, width: 20, height: 20 } : true,
    });
    const upload = makeOverlay();
    upload.overlay.attach(uploadPage);
    await upload.overlay.announce("upload_file", { selector: "#file", path: "/tmp/x" }, 400);
    expect(String(uploadPage.evaluateCalls[0]!.pageFunction)).not.toContain("scrollIntoView");
    await upload.overlay.hide();
  });

  it("selector 几何：完全在视口外返回 null，不注入 show；视口内正常取框", async () => {
    const dom = new JSDOM('<div id="offscreen"></div>', {
      runScripts: "outside-only",
      pretendToBeVisual: true,
    });
    const w = dom.window as unknown as Record<string, Any>;
    const el = w.document.getElementById("offscreen");
    el.getBoundingClientRect = () => ({ left: 2000, top: 2000, width: 10, height: 10 });
    const page = new FakePage("sel-offscreen", {
      evaluate: (fn) => (String(fn).includes("querySelector") ? w.eval(String(fn)) : true),
    });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    await overlay.overlay.announce("fill", { selector: "#offscreen" }, 400, "committed");
    expect(page.evaluateCalls.length).toBe(1);
    expect(String(page.evaluateCalls[0]!.pageFunction)).toContain("clientWidth");

    el.getBoundingClientRect = () => ({ left: 10, top: 20, width: 30, height: 40 });
    await overlay.overlay.announce("fill", { selector: "#offscreen" }, 400, "committed");
    expect(page.evaluateCalls.length).toBe(3);
    expect(payloadOf(page.evaluateCalls[2]!.pageFunction).box).toEqual({
      x: 10,
      y: 20,
      width: 30,
      height: 40,
    });
    await overlay.overlay.hide();
  });

  it("uid/point 几何走 deps：uidBox(page,uid)、point(args) 负责 shot→CSS 换算", async () => {
    const page = new FakePage("deps", { evaluate: async () => true });
    const uidBox = vi.fn(async () => ({ x: 10, y: 10, width: 20, height: 20 }));
    const point = vi.fn(() => ({ x: 50, y: 60 }));
    const overlay = makeOverlay({ uidBox, point });
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 7 }, 400);
    expect(uidBox).toHaveBeenCalledWith(page, 7);
    expect(payloadOf(page.evaluateCalls[0]!.pageFunction).box).toEqual({
      x: 10,
      y: 10,
      width: 20,
      height: 20,
    });
    await overlay.overlay.hide();

    await overlay.overlay.announce("click_at", { x: 5, y: 6, space: "shot" }, 400);
    expect(point).toHaveBeenCalledWith({ x: 5, y: 6, space: "shot" });
    expect(payloadOf(page.evaluateCalls[2]!.pageFunction).point).toEqual({ x: 50, y: 60 });
    await overlay.overlay.hide();
  });

  it("attach 幂等：同一页重复 attach 不换 token", async () => {
    const page = new FakePage("idem", { evaluate: async () => true });
    const overlay = makeOverlay();
    overlay.overlay.attach(page);
    overlay.overlay.attach(page);
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    expect(page.evaluateCalls.length).toBe(1);
    const firstToken = payloadOf(page.evaluateCalls[0]!.pageFunction).token;
    await overlay.overlay.hide();
    await overlay.overlay.announce("click", { uid: 1 }, 400);
    expect(payloadOf(page.evaluateCalls[2]!.pageFunction).token).toBe(firstToken);
    await overlay.overlay.hide();
  });
});
