/**
 * snapshotStateEnrich —— B-07 uid 指纹防陈旧校验与实时表单状态补全。
 *
 * - `verifyResolvedNodeFingerprint`: `DOM.resolveNode` 后校验节点仍在 DOM 中且标签/类型/角色匹配，
 *   防止后台 DOM 重渲染复用 `backendNodeId` 导致点错/填错控件（抛出 SNAPSHOT_STALE）。
 * - `enrichLiveFormStates`: 按需探测表单控件的实时 `value` / `checked` / 下拉选中文本；
 *   对 password 字段一律跳过或强制脱敏，绝不回传明文密码。
 */

import type { CDPSession } from "playwright-core";

import type { PageRef } from "./pageRef";
import type { SnapNode, UidFingerprint } from "./snapshot";
import { parseUidKey, type DomInfoEntry } from "./snapshotWire";

const INTERACTIVE_FP_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "menuitem",
  "tab",
  "option",
  "switch",
]);

const FORM_STATE_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "checkbox",
  "radio",
  "switch",
  "listbox",
]);

const STRICT_NAME_FP_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "menuitem",
  "tab",
  "option",
  "switch",
]);

const DEFAULT_LIVE_STATE_BUDGET_MS = 3_000;
const MAX_LIVE_STATE_PROBES = 60;

const FINGERPRINT_FN = `function(){
  const el = this;
  if (!el || !el.isConnected) return { kind: 'cs-uid-fp', connected: false };
  const tagName = el.tagName ? el.tagName.toLowerCase() : '';
  const inputType = tagName === 'input' && el.getAttribute ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
  const explicitRole = el.getAttribute ? (el.getAttribute('role') || '').toLowerCase() : '';
  let role = explicitRole;
  if (!role) {
    if (tagName === 'button') role = 'button';
    else if (tagName === 'a' && el.hasAttribute && el.hasAttribute('href')) role = 'link';
    else if (tagName === 'textarea') role = 'textbox';
    else if (tagName === 'select') role = 'combobox';
    else if (tagName === 'input') {
      if (inputType === 'checkbox') role = 'checkbox';
      else if (inputType === 'radio') role = 'radio';
      else if (inputType === 'button' || inputType === 'submit' || inputType === 'reset' || inputType === 'file' || inputType === 'image') role = 'button';
      else if (inputType === 'range') role = 'slider';
      else if (inputType === 'number') role = 'spinbutton';
      else if (inputType === 'search') role = 'searchbox';
      else role = 'textbox';
    } else if (el.isContentEditable) role = 'textbox';
  }
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const doc = el.ownerDocument;
  let name = clean(el.getAttribute && el.getAttribute('aria-label'));
  if (!name && el.getAttribute && doc && typeof doc.getElementById === 'function') {
    const lb = clean(el.getAttribute('aria-labelledby'));
    if (lb) {
      name = clean(lb.split(' ').map((id) => {
        const refEl = id ? doc.getElementById(id) : null;
        return refEl ? refEl.textContent : '';
      }).join(' '));
    }
  }
  if (!name && (tagName === 'input' || tagName === 'textarea' || tagName === 'select')) {
    const id = el.getAttribute && el.getAttribute('id');
    if (id && doc && typeof doc.querySelectorAll === 'function') {
      try {
        const labels = doc.querySelectorAll('label');
        for (let i = 0; i < labels.length; i++) {
          const lbl = labels[i];
          if (lbl && lbl.getAttribute && lbl.getAttribute('for') === id) {
            const t = clean(lbl.textContent);
            if (t) { name = t; break; }
          }
        }
      } catch {}
    }
    if (!name && el.closest) {
      const wrapLabel = el.closest('label');
      if (wrapLabel) name = clean(wrapLabel.textContent);
    }
  }
  if (!name && tagName === 'input' && (inputType === 'button' || inputType === 'submit' || inputType === 'reset')) {
    name = clean(el.value || (el.getAttribute && el.getAttribute('value')));
  }
  if (!name && el.getAttribute) {
    name = clean(el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder'));
  }
  if (!name) name = clean(el.textContent);
  return { kind: 'cs-uid-fp', connected: true, tagName, role, ...(inputType ? { inputType } : {}), name: name.slice(0, 80) };
}`;

function normalizeFpName(raw: string | undefined): string {
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().toLowerCase() : "";
}

function compatibleRolePair(expectedRole: string, actualRole: string, tagName?: string): boolean {
  if (expectedRole === actualRole) return true;
  if (tagName === "input" && ((expectedRole === "textbox" && actualRole === "searchbox") || (expectedRole === "searchbox" && actualRole === "textbox"))) {
    return true;
  }
  if ((expectedRole === "combobox" && actualRole === "textbox") || (expectedRole === "textbox" && actualRole === "combobox")) {
    return tagName === "input";
  }
  return false;
}

export async function verifyResolvedNodeFingerprint(
  cdp: CDPSession,
  objectId: string,
  expected: UidFingerprint,
): Promise<{ ok: true } | { ok: false; actualTag?: string; actualRole?: string; actualName?: string }> {
  let val:
    | { kind?: unknown; connected?: unknown; tagName?: unknown; role?: unknown; inputType?: unknown; name?: unknown }
    | undefined;
  try {
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      functionDeclaration: FINGERPRINT_FN,
    })) as { result?: { value?: typeof val }; exceptionDetails?: unknown } | undefined;
    if (res?.exceptionDetails) return { ok: false };
    val = res?.result?.value;
  } catch {
    return { ok: false };
  }
  if (!val || typeof val !== "object" || val.kind !== "cs-uid-fp") return { ok: false };
  const actualTag = typeof val.tagName === "string" && val.tagName.trim() ? val.tagName.trim().toLowerCase() : undefined;
  const actualRole = typeof val.role === "string" ? val.role.trim().toLowerCase() : undefined;
  const actualInputType = typeof val.inputType === "string" && val.inputType.trim() ? val.inputType.trim().toLowerCase() : undefined;
  const actualName = typeof val.name === "string" ? val.name : undefined;
  if (val.connected !== true || !actualTag || actualRole === undefined) {
    return { ok: false, actualTag, actualRole, actualName };
  }
  if (expected.tagName && expected.tagName.toLowerCase() !== actualTag) {
    return { ok: false, actualTag, actualRole, actualName };
  }
  if (expected.inputType && (!actualInputType || expected.inputType.toLowerCase() !== actualInputType)) {
    return { ok: false, actualTag, actualRole, actualName };
  }
  if (
    INTERACTIVE_FP_ROLES.has(expected.role) &&
    (!actualRole || !compatibleRolePair(expected.role, actualRole, actualTag))
  ) {
    return { ok: false, actualTag, actualRole, actualName };
  }
  const normExpected = normalizeFpName(expected.name);
  const normActual = normalizeFpName(actualName);
  if (normExpected) {
    const cmpExp = normExpected.slice(0, 80);
    const cmpAct = normActual.slice(0, 80);
    if (STRICT_NAME_FP_ROLES.has(expected.role)) {
      if (cmpExp !== cmpAct) {
        return { ok: false, actualTag, actualRole, actualName };
      }
    } else if (cmpAct && cmpExp !== cmpAct && !cmpExp.startsWith(cmpAct) && !cmpAct.startsWith(cmpExp)) {
      return { ok: false, actualTag, actualRole, actualName };
    }
  }
  return { ok: true };
}

const LIVE_FORM_STATE_FN = `function(){
  const el = this;
  if (!el || !el.isConnected) return null;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  const type = tag === 'input' && el.getAttribute ? (el.getAttribute('type') || '').toLowerCase() : '';
  if (type === 'password') return { kind: 'cs-live-form', isPassword: true };
  const role = el.getAttribute ? (el.getAttribute('role') || '').toLowerCase() : '';
  if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
    return { kind: 'cs-live-form', checked: Boolean(el.checked) };
  }
  if (role === 'checkbox' || role === 'radio' || role === 'switch') {
    const aria = el.getAttribute('aria-checked');
    const inp = el.querySelector ? el.querySelector('input[type="checkbox"], input[type="radio"]') : null;
    const checked = aria === 'true' ? true : aria === 'false' ? false : (inp ? Boolean(inp.checked) : undefined);
    return { kind: 'cs-live-form', ...(checked !== undefined ? { checked } : {}) };
  }
  if (tag === 'select') {
    const opt = el.selectedOptions && el.selectedOptions[0];
    const txt = opt ? String(opt.label || opt.textContent || opt.value || '').trim() : String(el.value || '');
    return { kind: 'cs-live-form', selectedText: txt };
  }
  if (tag === 'input' || tag === 'textarea') {
    return { kind: 'cs-live-form', value: typeof el.value === 'string' ? el.value : '' };
  }
  if (el.closest && el.closest('.el-select, .ant-select')) {
    const wrap = el.closest('.el-select, .ant-select');
    const sel = wrap && wrap.querySelector('.el-select__selected-item:not(.is-transparent), .ant-select-selection-item, input:not([type="password"])');
    const isPwdSel = sel && sel.tagName && sel.tagName.toUpperCase() === 'INPUT' && (sel.getAttribute && (sel.getAttribute('type') || '').toLowerCase() === 'password');
    const txt = sel && !isPwdSel ? ('value' in sel && sel.value ? String(sel.value) : String(sel.textContent || '').trim()) : '';
    return { kind: 'cs-live-form', selectedText: txt };
  }
  if (el.isContentEditable) {
    return { kind: 'cs-live-form', value: String(el.textContent || '') };
  }
  return null;
}`;

export async function enrichLiveFormStates(
  cdp: CDPSession,
  ref: PageRef,
  roots: readonly SnapNode[],
  includeEmptyValues: boolean,
  budgetMs = DEFAULT_LIVE_STATE_BUDGET_MS,
  domInfoOverride?: ReadonlyMap<number, DomInfoEntry>,
): Promise<void> {
  if (budgetMs <= 0) return;
  const domInfo = domInfoOverride ?? ref.domInfo;
  const deadline = Date.now() + budgetMs;
  const candidates: Array<{ node: SnapNode; backendNodeId: number }> = [];
  const walk = (nodes: readonly SnapNode[]): void => {
    for (const n of nodes) {
      if (candidates.length >= MAX_LIVE_STATE_PROBES) return;
      if (n.key && FORM_STATE_ROLES.has(n.role) && !n.sensitive) {
        const parsed = parseUidKey(n.key);
        const info = domInfo?.get(parsed.backendNodeId);
        const isPwd = info?.password === true || info?.inputType === "password";
        if (
          !isPwd &&
          Number.isInteger(parsed.backendNodeId) &&
          parsed.backendNodeId > 0 &&
          (includeEmptyValues ||
            n.value === undefined ||
            n.value === "" ||
            n.role === "checkbox" ||
            n.role === "radio" ||
            n.role === "switch")
        ) {
          candidates.push({ node: n, backendNodeId: parsed.backendNodeId });
        }
      }
      walk(n.children);
    }
  };
  walk(roots);
  if (candidates.length === 0) return;

  const BATCH = 10;
  for (let i = 0; i < candidates.length; i += BATCH) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const slice = candidates.slice(i, i + BATCH);
    let batchAborted = false;
    const batchBudget = Math.max(1, Math.min(800, remaining));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const batchWork = Promise.all(
      slice.map(async ({ node, backendNodeId }) => {
        if (batchAborted || Date.now() >= deadline) return;
        let objectId: string | undefined;
        try {
          const resolved = (await cdp.send("DOM.resolveNode", { backendNodeId })) as
            | { object?: { objectId?: string } }
            | undefined;
          objectId = resolved?.object?.objectId;
          if (!objectId || batchAborted || Date.now() >= deadline) return;
          const res = (await cdp.send("Runtime.callFunctionOn", {
            objectId,
            returnByValue: true,
            functionDeclaration: LIVE_FORM_STATE_FN,
          })) as {
            result?: {
              value?: {
                kind?: unknown;
                isPassword?: unknown;
                checked?: unknown;
                selectedText?: unknown;
                value?: unknown;
              } | null;
            };
          } | undefined;
          if (batchAborted || Date.now() >= deadline) return;
          const val = res?.result?.value;
          if (!val || val.kind !== "cs-live-form") return;
          if (val.isPassword === true) {
            node.sensitive = true;
            node.value = undefined;
            return;
          }
          if (typeof val.checked === "boolean") {
            node.attrs.checked = val.checked;
          } else if (typeof val.selectedText === "string") {
            if (val.selectedText !== "" || includeEmptyValues) node.value = val.selectedText;
          } else if (typeof val.value === "string") {
            if (val.value !== "" || includeEmptyValues) node.value = val.value;
          }
        } catch {
          /* best-effort enrichment; detached or mock CDP safely skipped */
        } finally {
          if (objectId) {
            await cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
          }
        }
      }),
    );
    const timedOut = await Promise.race([
      batchWork.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          batchAborted = true;
          resolve(true);
        }, batchBudget);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    if (timedOut) break;
  }
}
