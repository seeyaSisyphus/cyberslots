/**
 * iframe 穿透、带参脚本求值（含 uid → Element 句柄绑定）与缓存/初始化脚本增强（Deliverable 6）。
 *
 * 设计要点：
 *  - **单帧快速路径保留**：无 `>>` 链且 `page.frames().length <= 1` 时，保持直接调用
 *    `page.*`（兼容既有 FakePage 单测 spy 路径、零额外探测开销）；
 *  - **iframe 穿透**：
 *    1) 显式链式语法 `'iframe#pay >> button.submit'` 或 `'>>>'`（跳过引号与 `[...]` 内 `>>`）；
 *    2) 多帧页面自动降级搜索：先试主帧，未命中再遍历子 iframe；
 *    3) `click_at({ selector })` / `drag` 通过 `ElementHandle.boundingBox()` 与祖先 frame
 *       偏移把子帧内坐标映射到顶层页面 CSS 视口坐标；
 *  - **`evaluate_script` 参数化**：仅 `{ uid }` 对象经 `DOM.resolveNode` 绑定为 DOM Element
 *    句柄传入 `Runtime.callFunctionOn`，并在 `finally` 全量 `Runtime.releaseObject`；
 *  - **`navigate_page` / `reload` 增强**：`ignoreCache` 通过 CDP `Network.setCacheDisabled`
 *    作用域包裹并在 `finally` 还原；`initScript` 通过 `Page.addScriptToEvaluateOnNewDocument`
 *    仅作用域当前导航并在 `finally` 摘除。
 */

import type { CDPSession, ElementHandle, Frame, Page } from "playwright-core";

import { L, truncateMain } from "../i18n";
import { sleep, withTimeout } from "../util/async";
import {
  SELECTOR_POINT_PROBE_FN,
  fillBrowserSelector,
  resolveSelectorPoint,
  resolveUidObjectId,
  selectorPointMessages,
} from "./browserDomTools";
import { BUDGET } from "./budget";
import {
  appendEvalSourceUrl,
  buildUserEvalExpression,
  invokePageFn,
  serializePageFnArgs,
  stripTrailingTriviaAndSemis,
  wrapUnserializableReturnJs,
} from "./pageEval";
import type { PageRef } from "./pageRef";

export type WaitState = "attached" | "visible" | "hidden" | "detached" | "stable";

/** 解析 Playwright 风格 frame 穿透选择器（`>>` / `>>>`）；引号/方括号/圆括号内的 `>>` 不拆分。 */
export function splitFrameSelector(selector: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let bracketDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < selector.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth--;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (bracketDepth === 0 && parenDepth === 0 && ch === ">" && selector[i + 1] === ">") {
      const sepLen = selector[i + 2] === ">" ? 3 : 2;
      const seg = selector.slice(start, i).trim();
      if (!seg) throw new Error(L("iframe 选择器链存在空片段", "iframe selector chain contains an empty segment"));
      parts.push(seg);
      i += sepLen - 1;
      start = i + 1;
    }
  }

  const tail = selector.slice(start).trim();
  if (parts.length > 0 && !tail) {
    throw new Error(L("iframe 选择器链缺少目标叶子选择器", "iframe selector chain is missing target leaf selector"));
  }
  if (parts.length === 0) return [selector.trim()];
  parts.push(tail);
  return parts;
}

function pageFrames(page: Page): Frame[] {
  return typeof page.frames === "function" ? page.frames() : [page.mainFrame()];
}

function matchFrameFallback(current: Frame, allFrames: Frame[], token: string): Frame | undefined {
  const candidates =
    typeof current.childFrames === "function"
      ? current.childFrames()
      : allFrames.filter((f) => f !== current);
  if (token.startsWith("name=")) {
    const target = token.slice(5).trim();
    return candidates.find((f) => f.name?.() === target);
  }
  if (token.startsWith("url=")) {
    const target = token.slice(4).trim();
    return candidates.find((f) => f.url().includes(target));
  }
  return candidates.find((f) => f.name?.() === token || f.url().includes(token));
}

/** 沿显式 iframe 选择器链逐层定位目标子帧。 */
export async function resolveChainFrame(page: Page, chain: readonly string[]): Promise<Frame> {
  let current: Frame = page.mainFrame();
  const allFrames = pageFrames(page);
  for (const frameSel of chain) {
    let next: Frame | null = null;
    if (typeof current.$ === "function") {
      const handle = await current.$(frameSel).catch(() => null);
      if (handle) {
        try {
          next = await handle.contentFrame().catch(() => null);
        } finally {
          await handle.dispose?.().catch(() => undefined);
        }
      }
    }
    if (!next) next = matchFrameFallback(current, allFrames, frameSel) ?? null;
    if (!next) {
      throw new Error(L(`未找到匹配的 iframe：${frameSel}`, `Matching iframe not found: ${frameSel}`));
    }
    current = next;
  }
  return current;
}

async function findMatchingFrame(
  frames: readonly Frame[],
  main: Frame,
  selector: string,
): Promise<{ found: boolean; frame?: Frame; invalidCss?: boolean }> {
  const probeFrame = async (f: Frame): Promise<{ hit: boolean; invalidCss?: boolean }> => {
    try {
      const res = await invokePageFn<boolean | { hit?: boolean; syntaxError?: boolean }>(
        f,
        "(s) => { try { return { hit: !!document.querySelector(s) }; } catch (e) { return { hit: false, syntaxError: e?.name === 'SyntaxError' }; } }",
        selector,
      );
      if (res === true || (typeof res === "object" && res !== null && res.hit === true)) {
        return { hit: true };
      }
      if (typeof res === "object" && res !== null && res.syntaxError) {
        if (typeof f.$ === "function") {
          try {
            const h = await f.$(selector);
            if (h) {
              await h.dispose?.().catch(() => undefined);
              return { hit: true };
            }
            // f.$(selector) 返回 null 说明选择器语法合法但目标尚未挂载，不可误标 invalidCss 中断轮询
            return { hit: false };
          } catch {
            return { hit: false, invalidCss: true };
          }
        }
        return { hit: false, invalidCss: true };
      }
      return { hit: false };
    } catch {
      return { hit: false };
    }
  };
  let sawInvalidCss = false;
  if (typeof main.evaluate === "function") {
    const r = await probeFrame(main);
    if (r.hit) return { found: true, frame: undefined };
    if (r.invalidCss) sawInvalidCss = true;
  }
  for (const f of frames) {
    if (f === main || typeof f.evaluate !== "function") continue;
    const r = await probeFrame(f);
    if (r.hit) return { found: true, frame: f };
    if (r.invalidCss) sawInvalidCss = true;
  }
  return { found: false, ...(sawInvalidCss ? { invalidCss: true } : {}) };
}

/** 根据选择器（显式 `>>` 链或多帧兜底）定位目标 Frame（主帧且无需切帧时返回 undefined）。 */
export async function probeFrameForSelector(
  page: Page,
  selector: string,
): Promise<{ frame?: Frame; leafSelector: string }> {
  const parts = splitFrameSelector(selector);
  if (parts.length > 1) {
    const chain = parts.slice(0, -1);
    const leafSelector = parts[parts.length - 1]!;
    const frame = await resolveChainFrame(page, chain);
    return { frame, leafSelector };
  }
  const frames = pageFrames(page);
  if (frames.length <= 1) return { frame: undefined, leafSelector: selector };
  const match = await findMatchingFrame(frames, page.mainFrame(), selector);
  return { frame: match.frame, leafSelector: selector };
}

export function clickInFrames(
  page: Page,
  selector: string,
  opts: { dblClick?: boolean; force?: boolean; timeout?: number },
): Promise<void> {
  const parts = splitFrameSelector(selector);
  if (parts.length === 1 && pageFrames(page).length <= 1) {
    const leafSelector = parts[0]!;
    return opts.dblClick
      ? page.dblclick(leafSelector, { force: opts.force, timeout: opts.timeout })
      : page.click(leafSelector, { force: opts.force, timeout: opts.timeout });
  }
  return clickInFramesMulti(page, selector, opts);
}

async function clickInFramesMulti(
  page: Page,
  selector: string,
  opts: { dblClick?: boolean; force?: boolean; timeout?: number },
): Promise<void> {
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  const target = frame ?? page;
  if (opts.dblClick) {
    await target.dblclick(leafSelector, { force: opts.force, timeout: opts.timeout });
  } else {
    await target.click(leafSelector, { force: opts.force, timeout: opts.timeout });
  }
}

export function hoverInFrames(
  page: Page,
  selector: string,
  opts: { force?: boolean; timeout?: number },
): Promise<void> {
  const parts = splitFrameSelector(selector);
  if (parts.length === 1 && pageFrames(page).length <= 1) {
    return page.hover(parts[0]!, opts);
  }
  return hoverInFramesMulti(page, selector, opts);
}

async function hoverInFramesMulti(
  page: Page,
  selector: string,
  opts: { force?: boolean; timeout?: number },
): Promise<void> {
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  const target = frame ?? page;
  await target.hover(leafSelector, opts);
}

export function fillInFrames(
  page: Page,
  selector: string,
  value: string,
  mainFill: (page: Page, sel: string, val: string, opts?: { trusted?: boolean }) => Promise<string | undefined> = (
    p,
    s,
    v,
    o,
  ) => fillBrowserSelector(p, s, v, o),
  opts?: { trusted?: boolean },
): Promise<string | undefined> {
  const parts = splitFrameSelector(selector);
  if (parts.length === 1 && pageFrames(page).length <= 1) {
    return mainFill(page, parts[0]!, value, opts);
  }
  return fillInFramesMulti(page, selector, value, mainFill, opts);
}

async function fillInFramesMulti(
  page: Page,
  selector: string,
  value: string,
  mainFill: (page: Page, sel: string, val: string, opts?: { trusted?: boolean }) => Promise<string | undefined>,
  opts?: { trusted?: boolean },
): Promise<string | undefined> {
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  if (!frame) return mainFill(page, leafSelector, value, opts);
  return fillBrowserSelector(frame, leafSelector, value, opts);
}

export function uploadInFrames(
  page: Page,
  selector: string,
  file: string | string[],
  isNonFileInputError: (err: unknown) => boolean,
): Promise<void> {
  const parts = splitFrameSelector(selector);
  if (parts.length === 1 && pageFrames(page).length <= 1) {
    return runUploadOnTarget(page, page, parts[0]!, file, isNonFileInputError);
  }
  return uploadInFramesMulti(page, selector, file, isNonFileInputError);
}

async function uploadInFramesMulti(
  page: Page,
  selector: string,
  file: string | string[],
  isNonFileInputError: (err: unknown) => boolean,
): Promise<void> {
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  return runUploadOnTarget(page, frame ?? page, leafSelector, file, isNonFileInputError);
}

async function runUploadOnTarget(
  page: Page,
  target: Page | Frame,
  leafSelector: string,
  file: string | string[],
  isNonFileInputError: (err: unknown) => boolean,
): Promise<void> {
  try {
    await target.setInputFiles(leafSelector, file, { timeout: 10_000 });
  } catch (err) {
    if (!isNonFileInputError(err)) throw err;
    if (Array.isArray(file)) {
      throw new Error(
        L(
          "clear: true 仅支持 <input type='file'> 元素",
          "clear: true only works on <input type='file'> elements",
        ),
      );
    }
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 3_000 });
    chooserPromise.catch(() => undefined);
    await target.click(leafSelector, { timeout: 10_000 });
    const chooser = await chooserPromise;
    await chooser.setFiles(file);
  }
}

export function extractContentInFrames(
  page: Page,
  selector: string,
): Promise<unknown> {
  const parts = selector ? splitFrameSelector(selector) : [""];
  if (!selector || (parts.length === 1 && pageFrames(page).length <= 1)) {
    return evalExtractContent(page, selector ? parts[0]! : "");
  }
  return extractContentInFramesMulti(page, selector);
}

async function extractContentInFramesMulti(page: Page, selector: string): Promise<unknown> {
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  return evalExtractContent(frame ?? page, leafSelector);
}

function evalExtractContent(target: Page | Frame, sel: string): Promise<unknown> {
  return invokePageFn(
    target,
    `(sel) => {
      const root = sel ? document.querySelector(sel) : document.body;
      if (!root) return null;
      const clone = root.cloneNode(true);
      for (const el of clone.querySelectorAll('script,style,noscript,svg,path')) el.remove();
      return (clone.innerText || clone.textContent || '').replace(/\\r/g, '').replace(/\\n{3,}/g, '\\n\\n').trim();
    }`,
    sel,
  );
}

export async function computeFrameViewportOffset(
  page: Page,
  frame: Frame,
): Promise<{ x: number; y: number } | null> {
  if (typeof frame.frameElement === "function") {
    try {
      const fe = await frame.frameElement();
      try {
        const box = await fe.boundingBox();
        if (box) return { x: box.x, y: box.y };
      } finally {
        await fe.dispose?.().catch(() => undefined);
      }
    } catch {
      /* 退回主帧同源评估 */
    }
  }
  const main = page.mainFrame();
  if (main === frame) return { x: 0, y: 0 };
  return null;
}

export interface ResolvedSelectorTarget {
  x: number;
  y: number;
  width: number;
  height: number;
  targetFrame?: Frame;
  frameLocalX?: number;
  frameLocalY?: number;
}

/** 计算包含子 iframe 内元素在内的主视口坐标与目标帧信息（供点击、命中测试等复用）。 */
export async function resolveSelectorTargetInFrames(
  page: Page,
  selector: string,
  offsetX?: number,
  offsetY?: number,
  opts?: { noScroll?: boolean },
): Promise<ResolvedSelectorTarget | { error: string } | undefined> {
  const { frame, leafSelector } = await probeFrameForSelector(page, selector);
  if (!frame) return resolveSelectorPoint(page, leafSelector, offsetX, offsetY, opts);

  const errMsgs = selectorPointMessages();
  // 先在子帧内执行相同的可见性、scrollIntoView 与 offset 边界校验
  const local = (await invokePageFn<{
    localX?: number;
    localY?: number;
    relX?: number;
    relY?: number;
    chosenIndex?: number;
    width?: number;
    height?: number;
    error?: string;
  } | null>(
    frame,
    SELECTOR_POINT_PROBE_FN,
    leafSelector,
    offsetX ?? null,
    offsetY ?? null,
    errMsgs,
    true,
    opts?.noScroll === true,
  )) as {
    localX?: number;
    localY?: number;
    relX?: number;
    relY?: number;
    chosenIndex?: number;
    width?: number;
    height?: number;
    error?: string;
  } | null;

  if (!local) return undefined;
  if (typeof local.error === "string") return { error: local.error };
  if (typeof local.localX !== "number" || typeof local.localY !== "number") return undefined;

  const handles: ElementHandle[] = [];
  let absX: number | undefined;
  let absY: number | undefined;
  if (typeof frame.$$ === "function" && typeof local.chosenIndex === "number") {
    try {
      handles.push(...(await frame.$$(leafSelector)));
      const picked = handles[local.chosenIndex];
      const box = picked ? await picked.boundingBox() : null;
      if (box && box.width > 0 && box.height > 0) {
        absX = box.x + (local.relX ?? box.width / 2);
        absY = box.y + (local.relY ?? box.height / 2);
      }
    } catch {
      /* 使用祖先 frame 坐标回退 */
    } finally {
      await Promise.all(handles.map((h) => h.dispose?.().catch(() => undefined)));
    }
  } else if (typeof frame.$ === "function") {
    let handle: ElementHandle | null = null;
    try {
      handle = await frame.$(leafSelector);
      const box = handle ? await handle.boundingBox() : null;
      if (box && box.width > 0 && box.height > 0) {
        absX = box.x + (local.relX ?? box.width / 2);
        absY = box.y + (local.relY ?? box.height / 2);
      }
    } catch {
      /* 使用祖先 frame 坐标回退 */
    } finally {
      await handle?.dispose?.().catch(() => undefined);
    }
  }
  if (absX === undefined || absY === undefined) {
    const fOffset = (await computeFrameViewportOffset(page, frame)) ?? { x: 0, y: 0 };
    absX = fOffset.x + local.localX;
    absY = fOffset.y + local.localY;
  }

  const vp = (await page
    .evaluate("(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight }))()")
    .catch(() => null)) as { innerWidth?: number; innerHeight?: number } | null;
  if (
    vp &&
    typeof vp.innerWidth === "number" &&
    typeof vp.innerHeight === "number" &&
    vp.innerWidth > 0 &&
    vp.innerHeight > 0 &&
    (absX < 0 || absY < 0 || absX > vp.innerWidth || absY > vp.innerHeight)
  ) {
    return {
      error: L(
        "目标点击坐标超出当前视口边界",
        "Target click coordinates are outside the current viewport",
      ),
    };
  }
  return {
    x: absX,
    y: absY,
    width: local.width ?? 0,
    height: local.height ?? 0,
    targetFrame: frame,
    frameLocalX: local.localX,
    frameLocalY: local.localY,
  };
}

/** 计算包含子 iframe 内元素在内的主视口点击/悬停坐标（含显式 `>>` 与自动子帧探测）。 */
export async function resolveSelectorPointInFrames(
  page: Page,
  selector: string,
  offsetX?: number,
  offsetY?: number,
  opts?: { noScroll?: boolean },
): Promise<{ x: number; y: number; width: number; height: number } | { error: string } | undefined> {
  const res = await resolveSelectorTargetInFrames(page, selector, offsetX, offsetY, opts);
  if (!res || "error" in res) return res;
  return { x: res.x, y: res.y, width: res.width, height: res.height };
}

export type WaitForSelectorResult =
  | { ok: true }
  | { ok: false; reason: string; isErrorText: boolean }
  | {
      ok: false;
      zeroViewport: true;
      attached: boolean;
      innerHeight: number;
    };

async function runStableCheck(
  target: Page | Frame,
  leafSelector: string,
  timeoutMs: number,
): Promise<{ stable: boolean; reason?: string }> {
  const msgs = {
    detached: L("目标元素在稳定检查期间从 DOM 移除", "Target element detached from DOM during stability check"),
    zeroSize: L("目标元素在稳定检查期间尺寸变为 0", "Target element became zero-sized during stability check"),
    unstable: L("元素位置/尺寸在预算时间内持续变化，未稳定", "Element position/size kept changing until timeout"),
  };
  const settled = (await invokePageFn<{ stable?: boolean; reason?: string } | null>(
    target,
    `async (sel, ms, m) => {
      const deadline = Date.now() + Math.min(ms, 2000);
      let prev = '';
      let streak = 0;
      while (Date.now() < deadline) {
        const el = document.querySelector(sel);
        if (!el) return { stable: false, reason: m.detached };
        const r = el.getBoundingClientRect();
        if (!r || r.width <= 0 || r.height <= 0) {
          return { stable: false, reason: m.zeroSize };
        }
        const cur = [r.x, r.y, r.width, r.height].map((n) => Math.round(n * 10) / 10).join(',');
        if (prev && cur === prev) {
          streak++;
          if (streak >= 2) return { stable: true };
        } else {
          streak = 0;
          prev = cur;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return { stable: false, reason: m.unstable };
    }`,
    leafSelector,
    timeoutMs,
    msgs,
  ).catch(() => ({
    stable: false,
    reason: L("元素稳定性检查脚本执行失败", "Element stability check script failed"),
  }))) as
    | { stable?: boolean; reason?: string }
    | null
    | undefined;
  if (settled && typeof settled === "object" && settled.stable === false) {
    return { stable: false, reason: settled.reason };
  }
  return { stable: true };
}

async function waitForChainReady(page: Page, chain: readonly string[], timeoutMs: number): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() <= deadline) {
    try {
      return await resolveChainFrame(page, chain);
    } catch (err) {
      lastErr = err;
      if (Date.now() >= deadline) break;
      await sleep(Math.min(50, Math.max(10, deadline - Date.now())));
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error(L(`等待 iframe 超时：${chain.join(" >> ")}`, `Timed out waiting for iframe: ${chain.join(" >> ")}`));
}

async function resolveTargetFrameDuringWait(
  page: Page,
  selector: string,
  state: WaitState,
  timeoutMs: number,
): Promise<{ frame?: Frame; leafSelector: string }> {
  const parts = splitFrameSelector(selector);
  if (parts.length > 1) {
    const chain = parts.slice(0, -1);
    const leafSelector = parts[parts.length - 1]!;
    const frame = await waitForChainReady(page, chain, timeoutMs);
    return { frame, leafSelector };
  }
  const initialFrames = pageFrames(page);
  if (initialFrames.length <= 1) return { frame: undefined, leafSelector: selector };
  if (state === "hidden" || state === "detached") {
    return probeFrameForSelector(page, selector);
  }
  const deadline = Date.now() + timeoutMs;
  const main = page.mainFrame();
  while (true) {
    const match = await findMatchingFrame(pageFrames(page), main, selector);
    if (match.found) return { frame: match.frame, leafSelector: selector };
    if (match.invalidCss || Date.now() >= deadline) {
      return { frame: undefined, leafSelector: selector };
    }
    await sleep(50);
  }
}

export async function waitForSelectorInFrames(
  page: Page,
  selector: string,
  state: WaitState,
  timeoutMs: number,
  healZeroViewport: () => void,
): Promise<WaitForSelectorResult> {
  const start = Date.now();
  const parts = splitFrameSelector(selector);
  const singleFrameFast = parts.length === 1 && pageFrames(page).length <= 1;

  if (state === "visible" || state === "stable") {
    const probeSel = parts.length === 1 ? selector : "";
    const vpProbeFn =
      "(sel) => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, attached: sel ? !!document.querySelector(sel) : false })";
    let probe = (await invokePageFn<{ innerWidth?: number; innerHeight?: number; attached?: boolean } | null>(
      page,
      vpProbeFn,
      probeSel,
    ).catch(() => null)) as { innerWidth?: number; innerHeight?: number; attached?: boolean } | null;
    if (probe && typeof probe === "object" && probe.innerWidth === 0) {
      healZeroViewport();
      await sleep(100);
      probe = (await invokePageFn<{ innerWidth?: number; innerHeight?: number; attached?: boolean } | null>(
        page,
        vpProbeFn,
        probeSel,
      ).catch(() => probe)) as { innerWidth?: number; innerHeight?: number; attached?: boolean } | null;
    }
    if (probe && typeof probe === "object" && probe.innerWidth === 0) {
      return {
        ok: false,
        zeroViewport: true,
        attached: Boolean(probe.attached),
        innerHeight: probe.innerHeight ?? 0,
      };
    }
  }

  const waitState = state === "stable" ? "visible" : state;
  if (singleFrameFast) {
    await page.waitForSelector(selector, { state: waitState, timeout: timeoutMs });
    if (state === "stable") {
      const s = await runStableCheck(page, selector, timeoutMs);
      if (!s.stable) {
        return {
          ok: false,
          reason: L(
            `等待元素稳定失败：${s.reason ?? "未收敛"}`,
            `Failed waiting for element stability: ${s.reason ?? "did not settle"}`,
          ),
          isErrorText: true,
        };
      }
    }
    return { ok: true };
  }

  const { frame, leafSelector } = await resolveTargetFrameDuringWait(page, selector, state, timeoutMs);
  const remaining = Math.max(100, timeoutMs - (Date.now() - start));
  const target = frame ?? page;
  await target.waitForSelector(leafSelector, { state: waitState, timeout: remaining });
  if (state === "stable") {
    const s = await runStableCheck(target, leafSelector, Math.max(250, timeoutMs - (Date.now() - start)));
    if (!s.stable) {
      return {
        ok: false,
        reason: L(
          `等待元素稳定失败：${s.reason ?? "未收敛"}`,
          `Failed waiting for element stability: ${s.reason ?? "did not settle"}`,
        ),
        isErrorText: true,
      };
    }
  }
  return { ok: true };
}

function cleanScriptSource(script: string): string {
  return stripTrailingTriviaAndSemis(script);
}

function formatCdpException(exceptionDetails: unknown): string {
  if (!exceptionDetails || typeof exceptionDetails !== "object")
    return L("脚本执行异常", "Script execution error");
  const d = exceptionDetails as { text?: string; exception?: { description?: string; value?: unknown } };
  if (d.exception?.description) return d.exception.description;
  if (d.exception?.value !== undefined) return String(d.exception.value);
  return d.text || L("脚本执行异常", "Script execution error");
}

function isUidArg(item: unknown): item is { uid: number } {
  return (
    typeof item === "object" &&
    item !== null &&
    !Array.isArray(item) &&
    typeof (item as { uid?: unknown }).uid === "number"
  );
}

/** 带参数脚本求值：支持原始值与 `{ uid }` DOM 节点句柄注入，并在 finally 释放所有 objectId。 */
export async function evaluateWithArgs(
  getCdp: (ref: PageRef, page: Page) => Promise<CDPSession>,
  ref: PageRef,
  page: Page,
  script: string,
  args: readonly unknown[],
  timeoutMs: number,
  timeoutText: string,
): Promise<unknown> {
  const cdp = await getCdp(ref, page);
  const resolvedObjectIds: string[] = [];
  try {
    const callArgs: Array<{ value?: unknown; objectId?: string }> = [];
    for (const item of args) {
      if (isUidArg(item)) {
        let objectId: string;
        try {
          objectId = await resolveUidObjectId(ref, cdp, item.uid);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === "no objectId") {
            throw new Error(
              L(
                `uid=${item.uid} 元素已从当前文档移除，请重新调用 snapshot`,
                `Element uid=${item.uid} was detached from the document; call snapshot again`,
              ),
            );
          }
          throw err;
        }
        resolvedObjectIds.push(objectId);
        callArgs.push({ objectId });
      } else {
        callArgs.push({ value: item });
      }
    }

    const cleaned = cleanScriptSource(script);
    const guardBody = wrapUnserializableReturnJs("__csVal");
    if (resolvedObjectIds.length > 0) {
      const res = (await withTimeout(
        cdp.send("Runtime.callFunctionOn", {
          objectId: resolvedObjectIds[0]!,
          arguments: callArgs,
          functionDeclaration: appendEvalSourceUrl(`async function(...__args) {
            const __fn = (${cleaned}\n);
            const __csVal = typeof __fn === "function" ? await __fn(...__args) : await __fn;
            ${guardBody}
          }`),
          awaitPromise: true,
          returnByValue: true,
        }),
        timeoutMs,
        timeoutText,
      )) as { result?: { value?: unknown }; exceptionDetails?: unknown } | undefined;
      if (res?.exceptionDetails) {
        throw new Error(formatCdpException(res.exceptionDetails));
      }
      return res?.result?.value;
    }

    const serialized = serializePageFnArgs(args);
    const res = (await withTimeout(
      cdp.send("Runtime.evaluate", {
        expression: appendEvalSourceUrl(`(async (...__args) => {
          const __fn = (${cleaned}\n);
          const __csVal = typeof __fn === "function" ? await __fn(...__args) : await __fn;
          ${guardBody}
        })(${serialized})`),
        awaitPromise: true,
        returnByValue: true,
      }),
      timeoutMs,
      timeoutText,
    )) as { result?: { value?: unknown }; exceptionDetails?: unknown } | undefined;
    if (res && ("result" in res || "exceptionDetails" in res)) {
      if (res.exceptionDetails) {
        throw new Error(formatCdpException(res.exceptionDetails));
      }
      return res.result?.value;
    }
    // 兼容未罐装 Runtime.evaluate 的轻量测试桩
    return withTimeout(
      invokePageFn(
        page,
        `async (fnSrc, fnArgs) => {
          const fn = (0, eval)(\`(\${fnSrc}\\n)\`);
          const __csVal = typeof fn === 'function' ? await fn(...fnArgs) : await fn;
          ${guardBody}
        }`,
        cleaned,
        [...args],
      ),
      timeoutMs,
      timeoutText,
    );
  } finally {
    await Promise.all(
      resolvedObjectIds.map((objectId) =>
        cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined),
      ),
    );
  }
}

/** 根据 frameSelector（支持 `iframe.a >> iframe.b`、`name=`、`url=`）定位目标 Frame，供 evaluate_script 使用。 */
export async function resolveTargetFrameForEval(page: Page, frameSelector: string): Promise<Frame> {
  const parts = splitFrameSelector(frameSelector);
  return resolveChainFrame(page, parts);
}

/** 在指定 Frame 内执行带/不带原始参数的 `evaluate_script` 脚本。 */
export async function evaluateInFrame(
  frame: Frame,
  script: string,
  args: readonly unknown[] | undefined,
  timeoutMs: number,
  timeoutText: string,
): Promise<unknown> {
  if (!args || args.length === 0) {
    return withTimeout(
      frame.evaluate(appendEvalSourceUrl(buildUserEvalExpression(script))),
      timeoutMs,
      timeoutText,
    );
  }
  const cleaned = cleanScriptSource(script);
  const guardBody = wrapUnserializableReturnJs("__csVal");
  const serialized = serializePageFnArgs(args);
  return withTimeout(
    frame.evaluate(
      appendEvalSourceUrl(`(async (...__args) => {
        const __fn = (${cleaned}\n);
        const __csVal = typeof __fn === "function" ? await __fn(...__args) : await __fn;
        ${guardBody}
      })(${serialized})`),
    ),
    timeoutMs,
    timeoutText,
  );
}

export const INIT_SCRIPT_MAX_BYTES = 65_536;

/** `navigate_page` / `reload` 缓存绕过与一次性 initScript 作用域包裹（finally 全量还原）。 */
export async function withNavEnhancements<T>(
  getCdp: (ref: PageRef, page: Page) => Promise<CDPSession>,
  ref: PageRef,
  page: Page,
  opts: {
    ignoreCache?: boolean;
    initScript?: string;
    persistInitScript?: boolean;
    tagSourceUrl?: boolean;
    initMarkerKey?: string;
    initMarkerValue?: string;
  },
  runNav: () => Promise<T>,
): Promise<T> {
  const wantIgnoreCache = opts.ignoreCache === true;
  const initScript =
    typeof opts.initScript === "string" && opts.initScript.trim() ? opts.initScript : undefined;
  const persistInitScript = opts.persistInitScript === true;
  if (initScript) {
    const byteLen = Buffer.byteLength(initScript, "utf8");
    if (byteLen > INIT_SCRIPT_MAX_BYTES) {
      throw new Error(
        L(
          `INIT_SCRIPT_TOO_LARGE: initScript 体积为 ${byteLen} 字节，超过上限 ${INIT_SCRIPT_MAX_BYTES} 字节（过大脚本会导致 CDP/data URL Base64 解码失败）；请精简或拆分为按需页面注入`,
          `INIT_SCRIPT_TOO_LARGE: initScript size is ${byteLen} bytes, exceeding the ${INIT_SCRIPT_MAX_BYTES}-byte limit (oversized scripts trigger CDP data-URL Base64 errors); shrink or inject via evaluate_script instead`,
        ),
      );
    }
  }
  if (!wantIgnoreCache && !initScript) return runNav();

  const cdp = await getCdp(ref, page);
  let cacheChanged = false;
  let scriptId: string | undefined;
  try {
    if (wantIgnoreCache) {
      await cdp.send("Network.enable").catch(() => undefined);
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      cacheChanged = true;
    }
    if (initScript) {
      await cdp.send("Page.enable").catch(() => undefined);
      const tagged =
        opts.tagSourceUrl || persistInitScript || opts.initMarkerKey
          ? `${initScript}\n//# sourceURL=cyberslots-init.js`
          : initScript;
      const source = opts.initMarkerKey
        ? `${tagged}\n;try { globalThis[${JSON.stringify(opts.initMarkerKey)}] = ${JSON.stringify(opts.initMarkerValue ?? "1")}; } catch {}`
        : tagged;
      const reg = (await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source,
      })) as { identifier?: string } | undefined;
      scriptId = typeof reg?.identifier === "string" ? reg.identifier : undefined;
      if (persistInitScript) {
        const meta = ref.builtinPageMeta?.get(page);
        const key = meta ? `${meta.epoch}:${meta.tabId}` : "page";
        (ref.tabInitScripts ??= new Map()).set(key, initScript);
      }
    }
    return await runNav();
  } finally {
    if (scriptId && !persistInitScript) {
      await cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId })
        .catch(() => undefined);
    }
    if (cacheChanged) {
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => undefined);
    }
  }
}

export function formatWaitTimeoutSelector(selector: string): string {
  return truncateMain(selector, BUDGET.confirmMaxChars);
}
