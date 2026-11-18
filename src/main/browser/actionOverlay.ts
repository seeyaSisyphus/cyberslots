/**
 * 受管浏览器动作空间标注（契约 448 叶子）。
 *
 * 只做「动作落在页面哪里」：动作前在 cast 页画琥珀色点击环 + 目标元素框，
 * 随 screencast JPEG 帧 / page.screenshot 像素天然进手机与桌面。页面内无文本、
 * 无样式标签、无 HTML 注入、无事件监听；生命周期由 BrowserScreencast 唯一持有，
 * 本模块只提供 per-cast 句柄、纯计划函数与页面脚本。
 *
 * 关键纪律（spec §4.3 P1–P18）：
 * - host 挂 documentElement（不进 extract_content 的 body 范围）；
 * - closed shadow + CSSOM + pointer-events:none + aria-hidden/inert；
 * - token 以 Date.now() 为基数跨进程单调 + seq + tombstone + hide barrier 防
 *   跨进程/跨 cast/迟到 show 的 ABA；cap 命中且 show 已派发时补发 instant hide 收口；
 * - fill 只有 committed 阶段才注入（W2 在敏感检查之前，未提交即幽灵标注）；
 * - Node 侧唯一保持计时器；hide instant 用两帧 rAF + 50ms 兜底；
 * - 所有页面调用都有 withTimeout 硬预算，失败只记 {name, ok, ms, reason}。
 */

import type { Page } from "playwright-core";

import { log } from "../log/logger";
import { withTimeout } from "../util/async";

export interface OverlayPoint {
  x: number;
  y: number;
}

export interface OverlayBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type OverlayOrigin = "browser" | "builtin" | "app";

/**
 * 注入阶段。`fill` 的执行段可能因敏感字段抛 `SensitiveWriteApprovalRequired`，
 * 由 execute 锁外补审批后重试 run()；只有复核通过（committed）才允许注入，
 * 否则审批前会在页面上画出「幽灵标注」（spec §4.2 W2/W3）。
 */
export type OverlayPhase = "committed";

export interface ActionOverlayDeps {
  /** 页面归属；只有 browser/builtin 注入，app/undefined 一律跳过。 */
  origin?: OverlayOrigin;
  /** uid → 视口内元素矩形（允许与动作相同的 scrollIntoView；见 spec §4.4）。 */
  uidBox(page: Page, uid: number): Promise<OverlayBox | undefined>;
  /** click_at/hover 的 x/y → CSS 视口坐标（复用 pointerCoords）。 */
  point(args: Record<string, unknown>): OverlayPoint | undefined;
}

export interface ActionOverlayOptions {
  /** 单次 announce 的硬预算（几何 + 注入），默认 150ms。 */
  capMs?: number;
  /** hide 的硬预算（含两帧 rAF），默认 300ms。 */
  hideCapMs?: number;
}

export type OverlayPlan =
  | { kind: "uid"; uid: number; scroll: boolean }
  | { kind: "selector"; selector: string; scroll: boolean }
  | { kind: "point"; x: number; y: number };

export interface OverlayPayload {
  op: "show" | "hide" | "detach";
  id: string;
  token: number;
  seq: number;
  instant?: boolean;
  /**
   * hide 是否写 P17 barrier，默认 true。
   *
   * 只有「被放弃的迟到 show」（截图 / announce 超时收口）才配 barrier：它要让
   * 同 token 下 seq 更小的 show 被页面拒绝。**自然到期不写**——到期的是上一拍
   * 标注，此时下一个动作的 announce 可能已经分配了 seq、还在等几何；若到期 hide
   * 也写 barrier（且 seq 更大），新动作的 show 会被 `p.seq <= hidden.seq` 拒绝，
   * 表现为「动作成功但这一拍没有环」。
   */
  barrier?: boolean;
  point?: OverlayPoint;
  box?: OverlayBox;
}

export const OVERLAY_HOST_ID = "__cyberslots_action_overlay__";
export const OVERLAY_HOST_TAG = "CS-ACTION-OVERLAY";
export const OVERLAY_ANNOUNCE_CAP_MS = 150;
export const OVERLAY_HIDE_CAP_MS = 300;
export const OVERLAY_DETACH_CAP_MS = 150;
/** 自然到期 hide 失败后的单次有界重试延迟；避免失败路径留下常亮环。 */
export const OVERLAY_RETRY_MS = 250;
/** 自然到期淡出时长；此窗口内任何截图 hide 都必须走 instant，避免拍到半透明环。 */
export const OVERLAY_FADE_MS = 200;

/** UA 重置清单（P2）：先 all:initial，再逐条覆盖；导出为数据常量供测试逐项钉住。 */
export const OVERLAY_HOST_RESET_STYLES: ReadonlyArray<readonly [string, string]> = [
  ["all", "initial"],
  ["position", "fixed"],
  ["inset", "0px"],
  ["width", "auto"],
  ["height", "auto"],
  ["min-width", "0px"],
  ["min-height", "0px"],
  ["max-width", "none"],
  ["max-height", "none"],
  ["margin", "0px"],
  ["padding", "0px"],
  ["border", "0px"],
  ["background", "transparent"],
  ["overflow", "visible"],
  ["display", "block"],
  ["pointer-events", "none"],
  ["z-index", "2147483647"],
  ["box-sizing", "border-box"],
  ["direction", "ltr"],
  ["writing-mode", "horizontal-tb"],
  ["opacity", "1"],
];

/** 正集：动作会落到单一空间锚点，值得画。新增工具未登记由测试穷举 BROWSER_TOOLS 判红。 */
export const OVERLAY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "click",
  "fill",
  "hover",
  "click_at",
  "upload_file",
]);

/** 负集：无单一锚点 / 文档会销毁 / 高频只读噪声。 */
export const NO_OVERLAY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "navigate_page",
  "snapshot",
  "extract_content",
  "find",
  "fill_form",
  "scroll_page",
  "go_back",
  "go_forward",
  "reload",
  "new_page",
  "close_page",
  "wait_for",
  "press_key",
  "scroll_to_text",
  "take_screenshot",
  "visual_compare",
  "evaluate_script",
  "get_console_errors",
  "get_network_errors",
  "clear_console",
  "get_console",
  "get_network",
  "get_storage",
  "mock_route",
  "list_mocks",
  "clear_mocks",
  "set_mock_enabled",
  "list_pages",
  "select_page",
  "show_page",
  "set_viewport",
  "get_css_styles",
  "emulate",
  "drag",
  "handle_dialog",
  "screencast_start",
  "screencast_stop",
  "performance_start_trace",
  "performance_stop_trace",
  "performance_analyze_insight",
  "audit_page",
  "verify_page",
  "get_issues",
  "memory_snapshot",
  "code_coverage",
]);

function jsonLiteral(value: unknown): string {
  const json = JSON.stringify(value) ?? "null";
  return json
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * 页面脚本（纯 JS 函数表达式；由 buildOverlayExpression 包成 IIFE 调用）。
 *
 * 直接手写字符串常量，不依赖 Function.prototype.toString 的压缩结果。
 * 页面内没有标题/文本；show 无 timer；hide(instant) 只用两帧 rAF + 50ms 兜底。
 */
export const ACTION_OVERLAY_SRC = `(p) => {
  const doc = document;
  const root = doc.documentElement || doc.body;
  if (!root) return false;
  const ID = ${jsonLiteral(OVERLAY_HOST_ID)};
  const TAG = ${jsonLiteral(OVERLAY_HOST_TAG)};
  const RESET = ${jsonLiteral(OVERLAY_HOST_RESET_STYLES)};
  const css = (el, k, v) => el.style.setProperty(k, v, "important");
  const num = (v) => typeof v === "number" && isFinite(v);
  const dim = (v, fallback) => {
    const n = Number(v);
    return isFinite(n) && n > 0 ? n : fallback;
  };
  const win = doc.defaultView;
  const vw = dim(win && win.innerWidth, dim(root.clientWidth, 0));
  const vh = dim(win && win.innerHeight, dim(root.clientHeight, 0));
  let tomb = 0;
  try {
    const t = Number(root.__csOverlayTombstone);
    if (isFinite(t)) tomb = t;
  } catch (e) {}
  let hidden = { token: 0, seq: 0 };
  try {
    const h = root.__csOverlayHidden;
    if (h && num(h.token) && num(h.seq)) hidden = { token: h.token, seq: h.seq };
  } catch (e) {}
  const valid = (h) => {
    try {
      if (!h || h.tagName !== TAG || h.id !== ID) return false;
      const s = h.__cs;
      return !!(s && s.wrap && s.ring && s.box && s.wrap.style && s.ring.style && s.box.style &&
        typeof s.wrap.style.setProperty === "function" &&
        typeof s.ring.style.setProperty === "function" &&
        typeof s.box.style.setProperty === "function");
    } catch (e) {
      return false;
    }
  };
  const createHost = () => {
    const host = doc.createElement(TAG);
    host.id = ID;
    host.setAttribute("popover", "manual");
    host.setAttribute("aria-hidden", "true");
    host.setAttribute("role", "presentation");
    try { host.setAttribute("inert", ""); } catch (e) {}
    for (let i = 0; i < RESET.length; i++) css(host, RESET[i][0], RESET[i][1]);
    const shadow = host.attachShadow({ mode: "closed" });
    const wrap = doc.createElement("div");
    const box = doc.createElement("div");
    const ring = doc.createElement("div");
    css(wrap, "all", "initial");
    css(wrap, "position", "fixed");
    css(wrap, "inset", "0px");
    css(wrap, "display", "block");
    css(wrap, "pointer-events", "none");
    css(wrap, "opacity", "0");
    css(wrap, "transition", "opacity 200ms linear");
    css(wrap, "box-sizing", "border-box");
    css(wrap, "direction", "ltr");
    css(wrap, "overflow", "visible");
    css(wrap, "z-index", "2147483647");
    css(box, "all", "initial");
    css(box, "position", "fixed");
    css(box, "display", "none");
    css(box, "pointer-events", "none");
    css(box, "box-sizing", "border-box");
    css(box, "border-width", "2px");
    css(box, "border-style", "solid");
    css(box, "border-color", "#f59e0b");
    css(box, "border-radius", "6px");
    css(box, "background-color", "rgba(245, 158, 11, 0.14)");
    css(box, "z-index", "1");
    css(ring, "all", "initial");
    css(ring, "position", "fixed");
    css(ring, "display", "none");
    css(ring, "pointer-events", "none");
    css(ring, "box-sizing", "border-box");
    css(ring, "border-width", "2px");
    css(ring, "border-style", "solid");
    css(ring, "border-color", "#f59e0b");
    css(ring, "border-radius", "50%");
    css(ring, "background-color", "rgba(245, 158, 11, 0.18)");
    css(ring, "z-index", "2");
    shadow.appendChild(wrap);
    wrap.appendChild(box);
    wrap.appendChild(ring);
    host.__cs = { wrap: wrap, ring: ring, box: box, token: 0, seq: 0 };
    root.appendChild(host);
    return host;
  };
  const geometry = (payload) => {
    let box = null;
    if (payload.box && num(payload.box.x) && num(payload.box.y) &&
        num(payload.box.width) && num(payload.box.height) &&
        payload.box.width > 0 && payload.box.height > 0) {
      const left = Math.max(0, payload.box.x);
      const top = Math.max(0, payload.box.y);
      const right = Math.min(vw, payload.box.x + payload.box.width);
      const bottom = Math.min(vh, payload.box.y + payload.box.height);
      if (right > left && bottom > top) {
        box = { left: left, top: top, width: right - left, height: bottom - top };
      }
    }
    let point = null;
    if (payload.point && num(payload.point.x) && num(payload.point.y) &&
        payload.point.x >= 0 && payload.point.x <= vw &&
        payload.point.y >= 0 && payload.point.y <= vh) {
      point = {
        x: Math.max(0, Math.min(vw, payload.point.x)),
        y: Math.max(0, Math.min(vh, payload.point.y)),
      };
    }
    if (!box && !point) return null;
    const size = Math.max(4, Math.min(24, vw, vh));
    let cx = 0;
    let cy = 0;
    if (point) {
      cx = point.x;
      cy = point.y;
    } else {
      cx = box.left + box.width / 2;
      cy = box.top + box.height / 2;
    }
    return {
      box: box,
      ring: {
        left: Math.max(0, Math.min(Math.max(0, vw - size), cx - size / 2)),
        top: Math.max(0, Math.min(Math.max(0, vh - size), cy - size / 2)),
        size: size,
      },
    };
  };
  const hideHost = (s) => {
    css(s.box, "display", "none");
    css(s.ring, "display", "none");
    css(s.wrap, "transition", "none");
    css(s.wrap, "opacity", "0");
  };
  if (!p || typeof p !== "object") return false;
  if (p.op === "show") {
    if (!num(p.token) || !num(p.seq)) return false;
    if (p.token <= tomb) return false;
    if (p.token === hidden.token && p.seq <= hidden.seq) return false;
    if (p.token < hidden.token) return false;
    let host = null;
    try { host = doc.getElementById(ID); } catch (e) { host = null; }
    if (host && !valid(host)) {
      try { host.remove(); } catch (e) {}
      host = null;
    }
    if (!host) {
      try { host = createHost(); } catch (e) { host = null; }
    }
    if (!host) return false;
    const s = host.__cs;
    if (!num(s.token) || !num(s.seq)) {
      s.token = 0;
      s.seq = 0;
    }
    if (p.token < s.token) return false;
    if (p.token > s.token) {
      s.token = p.token;
      s.seq = p.seq;
    } else {
      if (p.seq < s.seq) return false;
      s.seq = p.seq;
    }
    const g = geometry(p);
    if (!g) {
      hideHost(s);
      return false;
    }
    if (g.box) {
      css(s.box, "display", "block");
      css(s.box, "left", g.box.left + "px");
      css(s.box, "top", g.box.top + "px");
      css(s.box, "width", g.box.width + "px");
      css(s.box, "height", g.box.height + "px");
    } else {
      css(s.box, "display", "none");
    }
    css(s.ring, "display", "block");
    css(s.ring, "left", g.ring.left + "px");
    css(s.ring, "top", g.ring.top + "px");
    css(s.ring, "width", g.ring.size + "px");
    css(s.ring, "height", g.ring.size + "px");
    css(s.wrap, "transition", "none");
    css(s.wrap, "opacity", "1");
    try { if (host.matches(":popover-open")) host.hidePopover(); } catch (e) {}
    try { if (typeof host.showPopover === "function") host.showPopover(); } catch (e) {}
    return true;
  }
  if (p.op === "hide") {
    if (!num(p.token) || !num(p.seq)) return false;
    // 自然到期（barrier:false）不是「被放弃的迟到 show」：只淡出自己那一拍，
    // 绝不写 hide barrier。否则新动作的 show（seq 更小）会被永久拒绝。
    if (p.barrier !== false) {
      try {
        if (p.token > hidden.token) {
          root.__csOverlayHidden = { token: p.token, seq: p.seq };
        } else if (p.token === hidden.token) {
          root.__csOverlayHidden = { token: p.token, seq: Math.max(hidden.seq, p.seq) };
        }
      } catch (e) {}
    }
    let host = null;
    try { host = doc.getElementById(ID); } catch (e) { host = null; }
    if (!host || !valid(host)) return false;
    const s = host.__cs;
    if (p.token < s.token) return false;
    if (p.token > s.token) s.token = p.token;
    // 旧标注的自然到期可能迟到（新 show 已落地）：不得清掉更新的标注。
    if (p.barrier === false && p.seq < s.seq) return false;
    s.seq = Math.max(s.seq, p.seq);
    css(s.wrap, "transition", p.instant ? "none" : "opacity 200ms linear");
    css(s.wrap, "opacity", "0");
    if (!p.instant) return true;
    return new Promise((resolve) => {
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        resolve(true);
      };
      try {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => requestAnimationFrame(fin));
        } else {
          fin();
        }
      } catch (e) {
        fin();
      }
      try { setTimeout(fin, 50); } catch (e) { fin(); }
    });
  }
  if (p.op === "detach") {
    if (!num(p.token)) return false;
    try { root.__csOverlayTombstone = Math.max(tomb, p.token); } catch (e) {}
    let host = null;
    try { host = doc.getElementById(ID); } catch (e) { host = null; }
    if (!host || !valid(host)) return false;
    if (p.token < host.__cs.token) return false;
    try { host.remove(); } catch (e) {}
    return true;
  }
  return false;
}`;

/** 生产唯一入口：把 payload 作为 JSON 字面量嵌入表达式；只传一个参数。 */
export function buildOverlayExpression(payload: OverlayPayload): string {
  return `(${ACTION_OVERLAY_SRC})(${serializeOverlayPayload(payload)})`;
}

/** payload 的 JSON 字面量（转义 `<` 与 U+2028/U+2029，仍可被 JSON.parse 原样反解）。 */
export function serializeOverlayPayload(payload: OverlayPayload): string {
  return jsonLiteral(payload);
}

/** 纯函数：工具名 + args → 几何计划；未列入的工具返回 undefined。 */
export function planOverlay(
  name: string,
  args: Record<string, unknown>,
): OverlayPlan | undefined {
  const a = args ?? {};
  const uid =
    typeof a.uid === "number" && Number.isFinite(a.uid) ? a.uid : undefined;
  const selector =
    typeof a.selector === "string" && a.selector.length > 0 ? a.selector : undefined;
  const point = (): OverlayPlan | undefined => {
    const x = typeof a.x === "number" && Number.isFinite(a.x) ? a.x : undefined;
    const y = typeof a.y === "number" && Number.isFinite(a.y) ? a.y : undefined;
    return x !== undefined && y !== undefined ? { kind: "point", x, y } : undefined;
  };
  switch (name) {
    case "click":
      if (uid !== undefined) return { kind: "uid", uid, scroll: true };
      if (selector !== undefined) return { kind: "selector", selector, scroll: true };
      return undefined;
    case "fill":
      if (uid !== undefined) return { kind: "uid", uid, scroll: true };
      if (selector !== undefined) return { kind: "selector", selector, scroll: false };
      return undefined;
    case "hover":
      if (uid !== undefined) return { kind: "uid", uid, scroll: true };
      if (selector !== undefined) return { kind: "selector", selector, scroll: true };
      return point();
    case "click_at":
      return point();
    case "upload_file":
      if (uid !== undefined) return { kind: "uid", uid, scroll: false };
      if (selector !== undefined) return { kind: "selector", selector, scroll: false };
      return undefined;
    default:
      return undefined;
  }
}

/** 标注保持时长：max(1200, effectiveIntervalMs * 2)。 */
export function overlayHoldMs(intervalMs: number): number {
  const interval =
    typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : 0;
  return Math.max(1200, interval * 2);
}

const ANNOUNCE_TIMEOUT_MESSAGE = "action overlay announce timed out";
const HIDE_TIMEOUT_MESSAGE = "action overlay hide timed out";
const DETACH_TIMEOUT_MESSAGE = "action overlay detach timed out";

/**
 * token 基数必须跨进程单调：`__csOverlayTombstone` / `__csOverlayHidden` /
 * `host.__cs.token` 都写在页面文档上，可跨进程存活 —— 日常浏览器宿主 stop()
 * 只断开、绝不 kill 用户浏览器，重启后经 DevToolsActivePort 重新附加到同一文档。
 * 若用进程内计数器（从 1 起），新进程的 show 会被旧进程留下的 tombstone/hidden
 * 持续拒绝（长期静默无标注），detach 也删不掉旧 token 的可见 host（崩溃瞬间的
 * 琥珀环残留到文档导航）。以 Date.now() 为基数保证新进程 token 大于旧进程留下的
 * 任何 token（旧进程 token 的基数是更早的 Date.now()）。
 */
let nextOverlayToken = Date.now();

class OverlayFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "OverlayFailure";
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeBox(value: unknown): OverlayBox | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const x = finiteNumber(v.x);
  const y = finiteNumber(v.y);
  const width = finiteNumber(v.width);
  const height = finiteNumber(v.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) {
    return undefined;
  }
  if (width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

function normalizePoint(value: unknown): OverlayPoint | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const x = finiteNumber(v.x);
  const y = finiteNumber(v.y);
  return x !== undefined && y !== undefined ? { x, y } : undefined;
}

function normalizeCap(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function buildSelectorBoxExpression(selector: string, scroll: boolean): string {
  const sel = jsonLiteral(selector);
  const scrollCode = scroll
    ? 'if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "nearest" });'
    : "";
  return `(() => {
    try {
      const el = document.querySelector(${sel});
      if (!el) return null;
      ${scrollCode}
      const r = el.getBoundingClientRect();
      const win = document.defaultView;
      const vw = win && win.innerWidth ? win.innerWidth : document.documentElement.clientWidth;
      const vh = win && win.innerHeight ? win.innerHeight : document.documentElement.clientHeight;
      if (r.left >= vw || r.top >= vh || r.left + r.width <= 0 || r.top + r.height <= 0) {
        return null;
      }
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    } catch (e) {
      return null;
    }
  })()`;
}

export class ActionOverlay {
  private page: Page | undefined;
  private token = 0;
  private seq = 0;
  private visible = false;
  /** 上一次 hide 失败：下一次 hide 必须重试（即使 visible 已被乐观清掉）。 */
  private hideDirty = false;
  /** 并发 hide 串行化：截图/预览可能同时来，后到者必须等前一拍真正落地。 */
  private hideInFlight: Promise<void> | undefined;
  /** 在途 announce 数（plan 之后、show/几何收口之前）。hide() 必须看见这拍。 */
  private pending = 0;
  private warned = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly capMs: number;
  private readonly hideCapMs: number;

  constructor(
    private readonly deps: ActionOverlayDeps,
    options: ActionOverlayOptions = {},
  ) {
    this.capMs = normalizeCap(options.capMs, OVERLAY_ANNOUNCE_CAP_MS);
    this.hideCapMs = normalizeCap(options.hideCapMs, OVERLAY_HIDE_CAP_MS);
  }

  /** 绑定 cast 页；幂等；origin 非 browser/builtin 时只记 page=undefined。 */
  attach(page: Page): void {
    const origin = this.deps.origin;
    if (origin !== "browser" && origin !== "builtin") {
      this.clearTimer();
      this.page = undefined;
      this.token = 0;
      this.seq = 0;
      this.visible = false;
      log.debug("browser", "actionOverlay.attach", {
        name: "attach",
        ok: false,
        ms: 0,
        reason: "OriginSkipped",
      });
      return;
    }
    if (this.page === page && this.token !== 0) return;
    this.clearTimer();
    this.page = page;
    this.token = ++nextOverlayToken;
    this.seq = 0;
    this.visible = false;
    this.warned = false;
  }

  /** 动作前标注；绝不 reject；无 plan/几何/超时都静默返回。
   *  `phase` 缺失时 `fill` 不注入（W2 在敏感检查之前，画了就是幽灵标注）；
   *  只有 fill case 的敏感复核通过后（W3）才传 `committed`。 */
  async announce(
    name: string,
    args: Record<string, unknown>,
    intervalMs: number,
    phase?: OverlayPhase,
  ): Promise<void> {
    const page = this.page;
    const token = this.token;
    // page 是唯一前置：token 与 page 同生共死（attach 成功才置 token，detach 同时清）。
    if (!page) return;
    if (name === "fill" && phase !== "committed") return;
    let plan: OverlayPlan | undefined;
    try {
      plan = planOverlay(name, args);
    } catch {
      plan = undefined;
    }
    if (!plan) return;
    const started = Date.now();
    const seq = ++this.seq;
    // 在途标记：审批预览的 hide() 在会话锁外调用，必须能看见「几何尚未返回、
    // visible 还没置 true」的这拍；否则 hide 会 O(1) 返回，随后在途 show 仍会
    // 点亮标注并被预览截图拍到（spec §4.6 #18 / P17）。置位在 plan/fill 门之后。
    this.pending += 1;
    let abandoned = false;
    let dispatched = false;
    try {
      const work = async (): Promise<"shown" | "rejected" | "no-geometry"> => {
        const geom = await this.resolveGeometry(page, plan, args);
        if (!geom) return "no-geometry";
        // seq 已被 hide（barrier）或超时收口推进 = 本拍标注已被放弃：不再派发 show。
        if (abandoned || this.seq !== seq || this.page !== page || this.token !== token)
          return "rejected";
        let closed = false;
        try {
          closed = page.isClosed();
        } catch {
          closed = true;
        }
        if (closed) return "rejected";
        const payload: OverlayPayload = {
          op: "show",
          id: OVERLAY_HOST_ID,
          token,
          seq,
          ...geom,
        };
        this.visible = true;
        dispatched = true;
        let shown: unknown;
        try {
          shown = await page.evaluate(buildOverlayExpression(payload));
        } catch {
          throw new OverlayFailure("EvaluateFailed");
        }
        return shown === true ? "shown" : "rejected";
      };
      let outcome: "shown" | "rejected" | "no-geometry";
      try {
        outcome = await withTimeout(work(), this.capMs, ANNOUNCE_TIMEOUT_MESSAGE);
      } catch (err) {
        abandoned = true;
        this.fail(name, started, this.reasonOf(err, "OverlayFailed"));
        // cap 命中时 show evaluate 可能已经派发：迟到的 show 仍会在页面点亮琥珀环，
        // 而 Node 侧此时没有任何保持 timer（回合结束就再无人清）。补发一次 instant
        // hide（seq 递增 → P17 barrier）把页面状态收口；show 未派发时零页面调用。
        if (dispatched && this.page === page && this.token === token) {
          void this.hideWithInstant(true, { force: true });
        }
        return;
      }
      const ms = Math.max(0, Date.now() - started);
      if (outcome === "no-geometry") {
        this.debug(name, ms, "NoGeometry");
        return;
      }
      if (outcome === "rejected") {
        if (dispatched) this.visible = false;
        this.debug(name, ms, "Rejected");
        return;
      }
      // 用 seq 判「本拍仍是最新」而不是 visible：上一拍的自然到期会在本拍几何/
      // 注入期间把 visible 置 false，按 visible 收口会漏设保持 timer（环常亮）。
      if (this.page !== page || this.token !== token || this.seq !== seq) return;
      try {
        this.scheduleHide(intervalMs, seq);
      } catch {
        return;
      }
      log.debug("browser", "actionOverlay.announce", { name, ok: true, ms });
    } finally {
      this.pending = Math.max(0, this.pending - 1);
    }
  }

  /** 截图前瞬时隐藏；未显示且无在途 announce/失败重试时 O(1) 返回；绝不 reject。 */
  async hide(): Promise<void> {
    // 并发 hide（截图 + 审批预览）串行化：后到者必须等前一拍真正落地，
    // 否则第二拍会在第一拍的 2-rAF 合成器等待期间提前返回（审计 blocking #1）。
    if (this.hideInFlight) await this.hideInFlight;
    // 在途 announce（几何未返回、visible 还是 false）也必须收口：发 instant hide
    // 形成 P17 barrier，迟到 show 被页面拒绝（spec §4.6 #18）。
    const work = this.hideWithInstant(true, {
      force: this.pending > 0 || this.hideDirty,
    });
    this.hideInFlight = work;
    try {
      await work;
    } finally {
      if (this.hideInFlight === work) this.hideInFlight = undefined;
    }
  }

  /** 移除宿主 + 清 timer；同步、幂等、绝不抛。 */
  detach(): void {
    const page = this.page;
    const token = this.token;
    const seq = this.seq + 1;
    this.clearTimer();
    this.page = undefined;
    this.token = 0;
    this.seq = 0;
    this.visible = false;
    this.hideDirty = false;
    this.hideInFlight = undefined;
    if (!page || token === 0) return;
    const started = Date.now();
    try {
      let closed = false;
      try {
        closed = page.isClosed();
      } catch {
        closed = true;
      }
      if (closed) return;
      const evaluated = page.evaluate(
        buildOverlayExpression({
          op: "detach",
          id: OVERLAY_HOST_ID,
          token,
          seq,
        }),
      );
      void withTimeout(evaluated, OVERLAY_DETACH_CAP_MS, DETACH_TIMEOUT_MESSAGE)
        .then(() => {
          log.debug("browser", "actionOverlay.detach", {
            name: "detach",
            ok: true,
            ms: Math.max(0, Date.now() - started),
          });
        })
        .catch((err: unknown) => {
          this.fail("detach", started, this.reasonOf(err, "DetachFailed"));
          this.retryDetach(page, token, seq);
        });
    } catch (err) {
      this.fail("detach", started, this.reasonOf(err, "DetachFailed"));
      this.retryDetach(page, token, seq);
    }
  }

  /** detach 失败/超时后的一次有界重试；页面侧 token 校验保证不误删新 cast 的 host。 */
  private retryDetach(page: Page, token: number, seq: number): void {
    try {
      if (page.isClosed()) return;
    } catch {
      return;
    }
    const retry = setTimeout(() => {
      void page
        .evaluate(
          buildOverlayExpression({
            op: "detach",
            id: OVERLAY_HOST_ID,
            token,
            seq,
          }),
        )
        .catch(() => undefined);
    }, OVERLAY_RETRY_MS);
    const maybeUnref = (retry as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === "function") maybeUnref.call(retry);
  }

  private async resolveGeometry(
    page: Page,
    plan: OverlayPlan,
    args: Record<string, unknown>,
  ): Promise<{ box?: OverlayBox; point?: OverlayPoint } | undefined> {
    try {
      if (plan.kind === "point") {
        const point = normalizePoint(this.deps.point(args));
        return point ? { point } : undefined;
      }
      if (plan.kind === "uid") {
        const box = normalizeBox(await this.deps.uidBox(page, plan.uid));
        return box ? { box } : undefined;
      }
      const raw = await page.evaluate(
        buildSelectorBoxExpression(plan.selector, plan.scroll),
      );
      const box = normalizeBox(raw);
      return box ? { box } : undefined;
    } catch (err) {
      if (err instanceof OverlayFailure) throw err;
      throw new OverlayFailure("GeometryFailed");
    }
  }

  private async hideWithInstant(
    instant: boolean,
    opts: { barrier?: boolean; seq?: number; force?: boolean; retry?: boolean } = {},
  ): Promise<void> {
    const page = this.page;
    if (!page) return;
    const token = this.token;
    if (token === 0) return;
    // explicitSeq = 自然到期：hide 自己那一拍（不推进 seq、不写 barrier）。
    const explicitSeq = opts.seq;
    if (explicitSeq === undefined && !this.visible && !opts.force) return;
    this.clearTimer();
    const started = Date.now();
    const seq = explicitSeq !== undefined ? explicitSeq : ++this.seq;
    let closed = false;
    try {
      try {
        closed = page.isClosed();
      } catch {
        closed = true;
      }
      if (closed) {
        this.hideDirty = false;
        return;
      }
      // 先置 dirty 再发 evaluate：evaluate 被 cap 放弃/迟到失败时，下一次 hide
      // 必须重试（审计 blocking #1：visible 不能先乐观清掉后无人收口）。
      this.hideDirty = true;
      await withTimeout(
        page.evaluate(
          buildOverlayExpression({
            op: "hide",
            id: OVERLAY_HOST_ID,
            token,
            seq,
            instant,
            ...(opts.barrier === false ? { barrier: false } : {}),
          }),
        ),
        this.hideCapMs,
        HIDE_TIMEOUT_MESSAGE,
      );
      this.hideDirty = false;
      // 只有本拍仍是最新时才清 visible：若 evaluate 期间新 show 已分配更大 seq，
      // 保留 visible 给新拍收口（否则新标注会被下一次 O(1) hide 漏掉）。
      if (this.seq === seq) {
        if (instant) {
          this.visible = false;
        } else {
          // 自然到期：页面正在 200ms 淡出。Node 侧保持 visible 到淡出结束，
          // 期间任何截图/预览 hide() 都会强制 instant，避免拍到半透明环（审计 blocking）。
          this.visible = true;
          this.clearTimer();
          const fade = setTimeout(() => {
            this.timer = undefined;
            if (this.seq === seq) this.visible = false;
          }, OVERLAY_FADE_MS);
          this.timer = fade;
          const maybeUnref = (fade as unknown as { unref?: () => void }).unref;
          if (typeof maybeUnref === "function") maybeUnref.call(fade);
        }
      }
      log.debug("browser", "actionOverlay.hide", {
        name: "hide",
        ok: true,
        ms: Math.max(0, Date.now() - started),
      });
    } catch (err) {
      if (!closed && this.seq === seq) this.visible = true;
      this.fail("hide", started, this.reasonOf(err, "HideFailed"));
      // 自然到期失败会留下常亮环：安排一次有界重试（只重试一次，避免死循环）。
      // 截图/预览触发的显式 hide 不在此重试：下一次 hide 由 hideDirty 兜底。
      // epoch 守卫：失败期间若新 show 已接管（seq/page/token 变），绝不 clearTimer
      // 掉新拍的保持 timer，也绝不重试隐藏新标注（审计 blocking）。
      if (
        !closed &&
        explicitSeq !== undefined &&
        opts.retry !== true &&
        this.seq === seq &&
        this.page === page &&
        this.token === token
      ) {
        this.clearTimer();
        const retry = setTimeout(() => {
          this.timer = undefined;
          if (this.seq !== seq || this.page !== page || this.token !== token) return;
          void this.hideWithInstant(true, { force: true, retry: true });
        }, OVERLAY_RETRY_MS);
        this.timer = retry;
        const maybeUnref = (retry as unknown as { unref?: () => void }).unref;
        if (typeof maybeUnref === "function") maybeUnref.call(retry);
      }
    }
  }

  private scheduleHide(intervalMs: number, seq: number): void {
    this.clearTimer();
    const holdMs = overlayHoldMs(intervalMs);
    const timer = setTimeout(() => {
      this.timer = undefined;
      // 自然到期不是「被放弃的迟到 show」：不写 hide barrier、不推进 seq，
      // 否则新动作在几何中会被旧 barrier 以更大 seq 拒绝（标注静默丢失）。
      void this.hideWithInstant(false, { seq, barrier: false }).catch(() => undefined);
    }, holdMs);
    this.timer = timer;
    const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === "function") maybeUnref.call(timer);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private reasonOf(err: unknown, fallback: string): string {
    if (err instanceof OverlayFailure) return err.reason;
    if (err instanceof Error) {
      if (
        err.message === ANNOUNCE_TIMEOUT_MESSAGE ||
        err.message === HIDE_TIMEOUT_MESSAGE ||
        err.message === DETACH_TIMEOUT_MESSAGE
      ) {
        return "TimeoutError";
      }
      if (err.name === "TimeoutError") return "TimeoutError";
      if (err.name === "TargetClosed" || err.name === "TargetClosedError") {
        return "TargetClosed";
      }
    }
    return fallback;
  }

  private fail(name: string, started: number, reason: string): void {
    const data = {
      name,
      ok: false,
      ms: Math.max(0, Date.now() - started),
      reason,
    };
    if (!this.warned) {
      this.warned = true;
      log.warn("browser", "actionOverlay.failed", data);
      return;
    }
    log.debug("browser", "actionOverlay.failed", data);
  }

  private debug(name: string, ms: number, reason: string): void {
    log.debug("browser", "actionOverlay.announce", {
      name,
      ok: false,
      ms,
      reason,
    });
  }
}
