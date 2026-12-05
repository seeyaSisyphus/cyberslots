/**
 * fillTrusted —— B-05 真实键鼠填值与自定义下拉框（Element Plus / Ant Design / ARIA combobox）交互叶子模块。
 *
 * - `trySelectCustomDropdown`: 用真实 `mouse.move` + `mouse.click` 展开下拉并等待选项出现；
 *   按 `aria-controls`/`aria-owns` 与触发点最近距离限定选项容器，点击前做 `elementFromPoint` 遮挡校验，
 *   点击后回查下拉是否关闭或已选中目标文本，绝不静默假成功。
 * - `runTrustedTextFill`: 用真实 `mouse.click` 聚焦 + 全选退格 + `keyboard.insertText` 输入（或 toggle 点击），
 *   并在完成后核验 `document.activeElement` / 最终值或 `checked` 状态。
 */

import type { Frame, Page } from "playwright-core";

import { L } from "../i18n";
import { invokePageFn, waitForPagePredicate } from "./pageEval";

export interface FillOptions {
  trusted?: boolean;
}

export interface SpecialFillProbe {
  reason?: string;
  x?: number;
  y?: number;
  wantChecked?: boolean;
  currentChecked?: boolean;
}

const CUSTOM_OPTION_SELECTOR =
  ".el-select-dropdown__item:not(.is-disabled), .el-cascader-node:not(.is-disabled), [role='option']:not([aria-disabled='true']), .ant-select-item-option:not(.ant-select-item-option-disabled)";

let ownerTokenSeq = 0;

export function ownerPageOf(target: Page | Frame): Page {
  return typeof (target as Frame).page === "function"
    ? (target as Frame).page()
    : (target as Page);
}

const SCOPED_DROPDOWN_HELPERS = `
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const st = typeof getComputedStyle === 'function' ? getComputedStyle(cur) : null;
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
      cur = cur.parentElement;
    }
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return Boolean(r && r.width > 0 && r.height > 0);
  };
  const piercePoint = (px, py) => {
    if (typeof document.elementFromPoint !== 'function') return null;
    let hit = document.elementFromPoint(px, py);
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
      const inner = hit.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const findTriggerOwner = (trig) => {
    if (!trig || !trig.closest) return null;
    const owner = trig.closest('.el-select, .el-cascader, .ant-select, [role="combobox"], [aria-controls], [aria-owns]');
    if (!owner) return null;
    if ((document.body && owner === document.body) || (document.documentElement && owner === document.documentElement)) {
      return null;
    }
    return owner;
  };
  const readControlIds = (owner) => {
    if (!owner) return [];
    let rawCtrl = owner.getAttribute ? (owner.getAttribute('aria-controls') || owner.getAttribute('aria-owns') || '') : '';
    if (!rawCtrl && owner.querySelector) {
      const innerCtrl = owner.querySelector('[aria-controls], [aria-owns]');
      if (innerCtrl && innerCtrl.getAttribute) {
        rawCtrl = innerCtrl.getAttribute('aria-controls') || innerCtrl.getAttribute('aria-owns') || '';
      }
    }
    return rawCtrl ? rawCtrl.split(/\\s+/).filter(Boolean) : [];
  };
  const collectScopedItems = (sel, triggerPt) => {
    const trig = triggerPt ? piercePoint(triggerPt.x, triggerPt.y) : null;
    const owner = findTriggerOwner(trig);
    const ctrlIds = readControlIds(owner);
    if (ctrlIds.length > 0) {
      const scoped = [];
      for (const id of ctrlIds) {
        const pop = document.getElementById ? document.getElementById(id) : null;
        if (pop && isVis(pop) && pop.querySelectorAll) {
          scoped.push(...Array.from(pop.querySelectorAll(sel)).filter(isVis));
        }
      }
      return scoped;
    }
    const poppers = Array.from(
      document.querySelectorAll('.el-select-dropdown, .el-cascader__dropdown, .el-popper:not([aria-hidden="true"]), .ant-select-dropdown:not(.ant-select-dropdown-hidden), [role="listbox"]'),
    ).filter((pop) => {
      if (!isVis(pop)) return false;
      const cls = typeof pop.className === 'string' ? pop.className : '';
      const hasDropRole = Boolean(pop.getAttribute && pop.getAttribute('role') === 'listbox');
      const isDropClass = /\\b(el-select-dropdown|el-cascader__dropdown|ant-select-dropdown)\\b/.test(cls);
      if (hasDropRole || isDropClass) return true;
      return Boolean(pop.querySelectorAll && pop.querySelectorAll(sel).length > 0);
    });
    if (poppers.length > 0 && triggerPt) {
      poppers.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const da = Math.hypot((ra.left + ra.width / 2) - triggerPt.x, ra.top - triggerPt.y);
        const db = Math.hypot((rb.left + rb.width / 2) - triggerPt.x, rb.top - triggerPt.y);
        return da - db;
      });
      const nearest = poppers[0];
      return nearest && nearest.querySelectorAll ? Array.from(nearest.querySelectorAll(sel)).filter(isVis) : [];
    }
    if (poppers.length === 1 && poppers[0] && poppers[0].querySelectorAll) {
      return Array.from(poppers[0].querySelectorAll(sel)).filter(isVis);
    }
    if (owner && owner.querySelectorAll) {
      return Array.from(owner.querySelectorAll(sel)).filter(isVis);
    }
    return [];
  };
`;

const PREDICATE_OPTION_READY = `function(sel, expectedValue, triggerPt){
  ${SCOPED_DROPDOWN_HELPERS}
  const norm = (s) => String(s ?? '').trim();
  const want = norm(expectedValue);
  const items = collectScopedItems(sel, triggerPt);
  if (!items.length) return false;
  return items.some((el) => {
    const raw = String(el.textContent ?? '');
    const dv = el.getAttribute ? (el.getAttribute('data-value') ?? el.getAttribute('value') ?? '') : '';
    return raw === expectedValue || norm(raw) === want || (dv !== '' && (dv === expectedValue || norm(dv) === want));
  });
}`;

const PROBE_DROPDOWN_OPTION_FN = `function(sel, expectedValue, triggerPt, ownerToken){
  ${SCOPED_DROPDOWN_HELPERS}
  const trigBefore = triggerPt ? piercePoint(triggerPt.x, triggerPt.y) : null;
  const ownerBefore = findTriggerOwner(trigBefore);
  if (!ownerBefore) {
    return { kind: 'cs-custom-select', found: false, missingOwner: true, options: [] };
  }
  const items = collectScopedItems(sel, triggerPt);
  const norm = (s) => String(s ?? '').trim();
  const want = norm(expectedValue);
  const labels = items.slice(0, 10).map((el) => norm(el.textContent));
  const matchExact = items.find((el) => {
    const raw = String(el.textContent ?? '');
    const dv = el.getAttribute ? (el.getAttribute('data-value') ?? el.getAttribute('value') ?? '') : '';
    return (dv !== '' && dv === expectedValue) || raw === expectedValue;
  });
  const match = matchExact || items.find((el) => {
    const raw = norm(el.textContent);
    const dv = norm(el.getAttribute ? (el.getAttribute('data-value') ?? el.getAttribute('value') ?? '') : '');
    return raw === want || (dv !== '' && dv === want);
  });
  if (!match) {
    return { kind: 'cs-custom-select', found: false, options: labels };
  }
  if (typeof match.scrollIntoView === 'function') {
    try { match.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' }); } catch {}
  }
  const r = match.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  let occluded = false;
  const hit = piercePoint(cx, cy);
  if (hit && hit !== match && !(match.contains && match.contains(hit))) {
    occluded = true;
  }
  let ownerBound = false;
  if (typeof ownerToken === 'string' && ownerToken && typeof WeakMap === 'function') {
    const map = globalThis.__csFillOwnerTokens || (globalThis.__csFillOwnerTokens = new WeakMap());
    if (map && typeof map.set === 'function') {
      map.set(ownerBefore, ownerToken);
      ownerBound = true;
    }
  }
  const ownerTag = ownerBefore.tagName ? String(ownerBefore.tagName).toLowerCase() : undefined;
  const ownerId = typeof ownerBefore.id === 'string' && ownerBefore.id ? ownerBefore.id : undefined;
  return {
    kind: 'cs-custom-select',
    found: true,
    x: cx,
    y: cy,
    occluded,
    selectedText: norm(match.textContent),
    ownerBound,
    ...(ownerTag ? { ownerTag } : {}),
    ...(ownerId ? { ownerId } : {}),
  };
}`;

const VERIFY_CUSTOM_SELECT_FN = `function(triggerPt, expectedText, expectedVal, expectedOwner){
  ${SCOPED_DROPDOWN_HELPERS}
  const trig = triggerPt ? piercePoint(triggerPt.x, triggerPt.y) : null;
  const owner = findTriggerOwner(trig);
  const ownerTag = owner && owner.tagName ? String(owner.tagName).toLowerCase() : undefined;
  const ownerId = owner && typeof owner.id === 'string' && owner.id ? owner.id : undefined;
  const expectedToken = expectedOwner && typeof expectedOwner.ownerToken === 'string' ? expectedOwner.ownerToken : '';
  const tokenMap = typeof globalThis !== 'undefined' ? globalThis.__csFillOwnerTokens : undefined;
  const actualToken = owner && tokenMap && typeof tokenMap.get === 'function' ? tokenMap.get(owner) : undefined;
  if (owner && tokenMap && typeof tokenMap.delete === 'function' && actualToken === expectedToken) {
    tokenMap.delete(owner);
  }
  if (
    !owner ||
    !expectedToken ||
    actualToken !== expectedToken ||
    !expectedOwner ||
    !expectedOwner.ownerTag ||
    ownerTag !== expectedOwner.ownerTag ||
    (expectedOwner.ownerId && ownerId !== expectedOwner.ownerId)
  ) {
    return { kind: 'cs-fill-verify', applied: false, reason: 'missing-owner', selectedMatch: false, expanded: false };
  }
  const ctrlIds = readControlIds(owner);
  const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
  const wantText = norm(expectedText);
  const wantVal = norm(expectedVal);
  let selectedMatch = false;
  const selEl = owner.querySelector
    ? owner.querySelector('.el-select__selected-item:not(.is-transparent), .ant-select-selection-item, input')
    : null;
  const ownerTxt = norm(
    (selEl && ('value' in selEl && selEl.value ? selEl.value : selEl.textContent)) ||
    ('value' in owner && owner.value ? owner.value : owner.textContent),
  );
  if (
    ownerTxt &&
    ((wantText.length > 0 && (ownerTxt === wantText || ownerTxt.includes(wantText))) ||
      (wantVal.length > 0 && ownerTxt === wantVal))
  ) {
    selectedMatch = true;
  }
  let selectedOptionStillMarked = false;
  for (const id of ctrlIds) {
    const pop = document.getElementById ? document.getElementById(id) : null;
    if (!pop || !pop.querySelector) continue;
    const picked = pop.querySelector('.is-selected, [aria-selected="true"], .ant-select-item-option-selected');
    if (picked) {
      const pt = norm(picked.textContent);
      if ((wantText.length > 0 && pt === wantText) || (wantVal.length > 0 && pt === wantVal)) {
        selectedOptionStillMarked = true;
      }
      break;
    }
  }
  const expanded = owner.getAttribute ? owner.getAttribute('aria-expanded') === 'true' : false;
  return {
    kind: 'cs-fill-verify',
    applied: Boolean(selectedMatch || selectedOptionStillMarked),
    selectedMatch,
    expanded,
  };
}`;

const VERIFY_POINT_CONTROL_FN = `function(pt, kind, expectedValue, wantChecked){
  const active = document.activeElement;
  const pierce = (px, py) => {
    if (typeof document.elementFromPoint !== 'function') return null;
    let hit = document.elementFromPoint(px, py);
    while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
      const inner = hit.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const hit = pt ? pierce(pt.x, pt.y) : null;
  if (kind === 'toggle') {
    const isToggleEl = (el) => {
      if (!el) return false;
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const type = tag === 'input' && el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
      const role = el.getAttribute ? (el.getAttribute('role') || '').toLowerCase() : '';
      const aria = el.getAttribute ? el.getAttribute('aria-checked') : null;
      return Boolean(
        (tag === 'input' && (type === 'checkbox' || type === 'radio')) ||
        role === 'checkbox' || role === 'switch' || role === 'radio' ||
        aria === 'true' || aria === 'false' ||
        typeof el.checked === 'boolean'
      );
    };
    const target = isToggleEl(hit)
      ? hit
      : hit && hit.closest
        ? hit.closest('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"]')
        : null;
    if (!target || !isToggleEl(target)) {
      return { kind: 'cs-fill-verify', applied: false, reason: 'no-target' };
    }
    const aria = target.getAttribute ? target.getAttribute('aria-checked') : null;
    const actualChecked = aria === 'true' ? true : aria === 'false' ? false : Boolean(target.checked);
    return {
      kind: 'cs-fill-verify',
      applied: actualChecked === Boolean(wantChecked),
      actualChecked,
    };
  }
  const isEditable = (el) => Boolean(
    el && (
      el.tagName === 'INPUT' ||
      el.tagName === 'TEXTAREA' ||
      el.isContentEditable ||
      (el.getAttribute && el.getAttribute('contenteditable') === 'true')
    ),
  );
  const target = isEditable(hit)
    ? hit
    : hit && hit.closest
      ? hit.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')
      : null;
  if (!target || !isEditable(target)) {
    return { kind: 'cs-fill-verify', applied: false, reason: 'not-focused' };
  }
  const focused = Boolean(active && (target === active || (target.contains && target.contains(active))));
  const actualVal =
    target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
      ? String(target.value ?? '')
      : String(target.textContent ?? '');
  const exactMatch = actualVal === expectedValue;
  return {
    kind: 'cs-fill-verify',
    applied: Boolean(focused && exactMatch),
    focused,
    exactMatch,
    ...(!focused ? { reason: 'not-focused' } : {}),
  };
}`;

export async function trySelectCustomDropdown(
  page: Page,
  triggerPoint: { x: number; y: number },
  value: string,
  evalTarget: Page | Frame = page,
): Promise<{ ok: true; selectedText: string } | { ok: false; error: string }> {
  if (typeof page.mouse?.move === "function") {
    await page.mouse.move(triggerPoint.x, triggerPoint.y);
  }
  await page.mouse.click(triggerPoint.x, triggerPoint.y);

  const waitTarget = evalTarget as unknown as Pick<Page, "waitForFunction">;
  if (typeof waitTarget.waitForFunction === "function") {
    await waitForPagePredicate(
      waitTarget,
      PREDICATE_OPTION_READY,
      [CUSTOM_OPTION_SELECTOR, value, triggerPoint],
      { timeout: 1_500 },
    ).catch(() => undefined);
  }

  const ownerToken = `cs-owner-${++ownerTokenSeq}-${Math.random().toString(36).slice(2, 10)}`;
  const probe = (await invokePageFn<{
    kind?: string;
    found?: boolean;
    missingOwner?: boolean;
    x?: number;
    y?: number;
    occluded?: boolean;
    selectedText?: string;
    options?: string[];
    ownerBound?: boolean;
    ownerTag?: string;
    ownerId?: string;
  } | null>(
    evalTarget,
    PROBE_DROPDOWN_OPTION_FN,
    CUSTOM_OPTION_SELECTOR,
    value,
    triggerPoint,
    ownerToken,
  ).catch(() => null));

  if (!probe || probe.kind !== "cs-custom-select") {
    return {
      ok: false,
      error: L(
        "下拉选项探测未返回有效结构（可能未成功展开下拉菜单）",
        "Dropdown option probe returned no valid result (menu may not have opened)",
      ),
    };
  }
  if (probe.missingOwner) {
    return {
      ok: false,
      error: L(
        "无法定位下拉触发控件（owner 缺失），拒绝选择下拉选项",
        "Could not identify dropdown trigger owner; refusing option selection",
      ),
    };
  }
  if (!probe.found || typeof probe.x !== "number" || typeof probe.y !== "number") {
    const avail = Array.isArray(probe.options) && probe.options.length > 0
      ? probe.options.join(", ")
      : L("无可见选项", "no visible options");
    return {
      ok: false,
      error: L(
        `未找到匹配下拉选项 "${value}"；当前可见选项：[${avail}]`,
        `No matching dropdown option for "${value}"; visible options: [${avail}]`,
      ),
    };
  }
  if (!probe.ownerBound || !probe.ownerTag) {
    return {
      ok: false,
      error: L(
        "未能建立下拉触发控件的稳定身份标识，无法安全验证选中状态",
        "Could not bind stable identity to dropdown trigger owner for verification",
      ),
    };
  }
  if (probe.occluded) {
    return {
      ok: false,
      error: L(
        `下拉选项 "${probe.selectedText ?? value}" 被上层元素遮挡，无法安全点击`,
        `Dropdown option "${probe.selectedText ?? value}" is occluded by another element and cannot be safely clicked`,
      ),
    };
  }
  if (typeof page.mouse?.move === "function") {
    await page.mouse.move(probe.x, probe.y);
  }
  await page.mouse.click(probe.x, probe.y);

  const verified = (await invokePageFn<{
    kind?: string;
    applied?: boolean;
    reason?: string;
  } | null>(
    evalTarget,
    VERIFY_CUSTOM_SELECT_FN,
    triggerPoint,
    probe.selectedText ?? value,
    value,
    {
      ownerToken,
      ownerTag: probe.ownerTag,
      ...(probe.ownerId ? { ownerId: probe.ownerId } : {}),
    },
  ).catch(() => null));
  if (!verified || verified.kind !== "cs-fill-verify" || verified.applied !== true) {
    return {
      ok: false,
      error:
        verified?.reason === "missing-owner"
          ? L(
              `已点击下拉选项 "${probe.selectedText ?? value}"，但触发控件已无法重新定位以核验结果`,
              `Clicked dropdown option "${probe.selectedText ?? value}", but the trigger control could not be re-located to verify selection`,
            )
          : !verified || verified.kind !== "cs-fill-verify"
            ? L(
                `已点击下拉选项 "${probe.selectedText ?? value}"，但选中状态校验失败（结果未知）`,
                `Clicked dropdown option "${probe.selectedText ?? value}", but selection verification failed (outcome unknown)`,
              )
            : L(
                `已点击下拉选项 "${probe.selectedText ?? value}"，但未观察到选中状态生效`,
                `Clicked dropdown option "${probe.selectedText ?? value}", but selection did not take effect`,
              ),
    };
  }
  return { ok: true, selectedText: probe.selectedText ?? value };
}

export async function runTrustedTextFill(
  page: Page,
  point: { x: number; y: number },
  value: string,
  kind: "text" | "toggle",
  wantChecked?: boolean,
  currentChecked?: boolean,
  evalTarget: Page | Frame = page,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (kind === "toggle") {
    if (currentChecked !== wantChecked) {
      if (typeof page.mouse?.move === "function") {
        await page.mouse.move(point.x, point.y);
      }
      await page.mouse.click(point.x, point.y);
    }
    const verified = (await invokePageFn<{ kind?: string; applied?: boolean } | null>(
      evalTarget,
      VERIFY_POINT_CONTROL_FN,
      point,
      "toggle",
      value,
      Boolean(wantChecked),
    ).catch(() => null));
    if (!verified || verified.kind !== "cs-fill-verify" || verified.applied !== true) {
      return {
        ok: false,
        error:
          !verified || verified.kind !== "cs-fill-verify"
            ? L(
                `可信切换点击后状态校验失败（结果未知）`,
                `Trusted toggle click verification failed (outcome unknown)`,
              )
            : L(
                `可信切换点击未生效（期望状态 ${String(Boolean(wantChecked))}）`,
                `Trusted toggle click did not change control state (expected ${String(Boolean(wantChecked))})`,
              ),
      };
    }
    return { ok: true };
  }
  if (typeof page.mouse?.move === "function") {
    await page.mouse.move(point.x, point.y);
  }
  await page.mouse.click(point.x, point.y);
  const selectAllKey = process.platform === "darwin" ? "Meta+A" : "Control+A";
  await page.keyboard.press(selectAllKey);
  await page.keyboard.press("Backspace");
  if (value.length > 0) {
    await page.keyboard.insertText(value);
  }
  const verified = (await invokePageFn<{ kind?: string; applied?: boolean; reason?: string } | null>(
    evalTarget,
    VERIFY_POINT_CONTROL_FN,
    point,
    "text",
    value,
    false,
  ).catch(() => null));
  if (!verified || verified.kind !== "cs-fill-verify" || verified.applied !== true) {
    return {
      ok: false,
      error:
        !verified || verified.kind !== "cs-fill-verify"
          ? L(
              "可信键入完成后状态校验失败（结果未知）",
              "Trusted keyboard fill verification failed (outcome unknown)",
            )
          : verified.reason === "not-focused"
            ? L(
                "可信输入未聚焦到目标可编辑控件（可能被遮挡或未激活）",
                "Trusted fill failed to focus the target editable control (may be occluded or unfocusable)",
              )
            : L(
                "可信键入完成后控件值未与目标内容一致",
                "Control value did not match target content after trusted keyboard input",
              ),
    };
  }
  return { ok: true };
}

export async function executeSpecialFillOutcome(
  page: Page,
  value: string,
  outcome: SpecialFillProbe,
  evalTarget: Page | Frame = page,
): Promise<{ handled: boolean; error?: string }> {
  const reason = outcome.reason;
  if (reason !== "custom-select" && reason !== "trusted-text" && reason !== "trusted-toggle") {
    return { handled: false };
  }
  if (typeof outcome.x !== "number" || typeof outcome.y !== "number" || !Number.isFinite(outcome.x) || !Number.isFinite(outcome.y)) {
    return {
      handled: true,
      error: L("目标控件无有效可见坐标，无法执行交互", "Target control has no visible bounding box"),
    };
  }
  const pt = { x: outcome.x, y: outcome.y };
  if (reason === "custom-select") {
    const res = await trySelectCustomDropdown(page, pt, value, evalTarget);
    if (!res.ok) return { handled: true, error: res.error };
    return { handled: true };
  }
  if (reason === "trusted-toggle") {
    const res = await runTrustedTextFill(
      page,
      pt,
      value,
      "toggle",
      outcome.wantChecked === true,
      outcome.currentChecked === true,
      evalTarget,
    );
    return res.ok ? { handled: true } : { handled: true, error: res.error };
  }
  const res = await runTrustedTextFill(page, pt, value, "text", undefined, undefined, evalTarget);
  return res.ok ? { handled: true } : { handled: true, error: res.error };
}
