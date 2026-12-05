import { maskSensitiveInlineText } from "@shared/sensitiveText";
import { redactTextUrls } from "../util/urlRedact";
import { sanitizeTargetUrl } from "./actionTargetEcho";

export const DOM_PROBE_OUTPUT_MAX_CHARS = 3_000;

export function buildDomProbeScript(args: Record<string, unknown>): string {
  const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : "";
  const maxElements = typeof args.maxElements === "number" && Number.isFinite(args.maxElements)
    ? Math.max(1, Math.min(200, Math.round(args.maxElements)))
    : 20;
  const maxTextChars = typeof args.maxTextChars === "number" && Number.isFinite(args.maxTextChars)
    ? Math.max(40, Math.min(2000, Math.round(args.maxTextChars)))
    : 160;
  return `(() => {
    const selector = ${JSON.stringify(selector)};
    const maxElements = ${maxElements};
    const maxTextChars = ${maxTextChars};
    const outputMaxChars = ${DOM_PROBE_OUTPUT_MAX_CHARS};
    const cut = (value, limit = maxTextChars) => {
      const text = String(value ?? "").replace(/\\s+/g, " ").trim();
      if (text.length <= limit) return { text, truncated: false };
      let end = Math.max(1, limit - 1);
      if (/[\\uD800-\\uDBFF]/.test(text.charAt(end - 1)) && /[\\uDC00-\\uDFFF]/.test(text.charAt(end))) end--;
      return { text: text.slice(0, end) + "…", truncated: true };
    };
    const cap = (value) => cut(value, 160).text;
    const visible = (el) => {
      if (!(el instanceof Element) || !el.isConnected || !el.getClientRects().length) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) > 0 && rect.width > 0 && rect.height > 0;
    };
    const cssOf = (el) => {
      if (el.id) {
        const candidate = "#" + CSS.escape(el.id);
        if (document.querySelectorAll(candidate).length === 1) return cap(candidate);
      }
      const testId = el.getAttribute("data-testid") || el.getAttribute("data-test");
      if (testId) {
        const candidate = el.tagName.toLowerCase() + "[data-testid=" + CSS.escape(testId) + "]";
        if (document.querySelectorAll(candidate).length === 1) return cap(candidate);
      }
      const parts = [];
      for (let current = el; current && current !== document.documentElement; current = current.parentElement) {
        let part = current.tagName.toLowerCase();
        if (current === el) part += [...current.classList].slice(0, 3).map((name) => "." + CSS.escape(name)).join("");
        const siblings = current.parentElement ? [...current.parentElement.children].filter((node) => node.tagName === current.tagName) : [current];
        if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")";
        parts.unshift(part);
      }
      return cap(parts.join(" > "));
    };
    const formStateOf = (el) => {
      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      const role = (el.getAttribute && el.getAttribute("role")) || "";
      if (tag === "input") {
        const type = String(el.type || "text").toLowerCase();
        if (type === "password") return { kind: "password", value: "[masked]", disabled: Boolean(el.disabled), readonly: Boolean(el.readOnly) };
        if (type === "checkbox" || type === "radio") return { kind: type, checked: Boolean(el.checked), disabled: Boolean(el.disabled) };
        return { kind: type, value: el.value ? cut(el.value, 60).text : "", disabled: Boolean(el.disabled), readonly: Boolean(el.readOnly) };
      }
      if (tag === "textarea") return { kind: "textarea", value: el.value ? cut(el.value, 60).text : "", disabled: Boolean(el.disabled), readonly: Boolean(el.readOnly) };
      if (tag === "select") {
        const selOpt = el.selectedOptions && el.selectedOptions[0];
        return { kind: "select", value: el.value ? cut(el.value, 60).text : "", selectedText: selOpt ? cut(selOpt.textContent, 60).text : undefined, disabled: Boolean(el.disabled) };
      }
      if (role === "combobox" || role === "checkbox" || role === "switch" || role === "radio") {
        return {
          kind: role,
          ariaChecked: el.getAttribute("aria-checked") || undefined,
          ariaExpanded: el.getAttribute("aria-expanded") || undefined,
          disabled: el.getAttribute("aria-disabled") === "true" || el.classList?.contains("is-disabled") || false,
        };
      }
      return undefined;
    };
    const probe = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const text = cut(el.innerText || el.textContent);
      const formState = formStateOf(el);
      return {
        selector: cssOf(el),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        clientWidth: el.clientWidth,
        clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth,
        scrollHeight: el.scrollHeight,
        overflowX: el.scrollWidth > el.clientWidth + 1,
        overflowY: el.scrollHeight > el.clientHeight + 1,
        text: text.text,
        textTruncated: text.truncated || undefined,
        ...(formState ? { formState } : {}),
        styles: {
          display: cap(style.display),
          visibility: cap(style.visibility),
          color: cap(style.color),
          backgroundColor: cap(style.backgroundColor),
          borderRadius: cap(style.borderRadius),
          boxShadow: cap(style.boxShadow),
          overflow: cap(style.overflow),
          textOverflow: cap(style.textOverflow),
          whiteSpace: cap(style.whiteSpace),
          marginLeft: cap(style.marginLeft),
        },
      };
    };
    const errorSelector = '[role="alert"], .el-message, .el-notification, .el-message-box, .el-form-item__error, .error-text, .error-message, [class*="error"], [class*="Error"]';
    const errorNodes = document.querySelectorAll(errorSelector);
    const visibleErrors = [];
    let errorCandidates = 0;
    for (const el of errorNodes) {
      if (!visible(el)) continue;
      errorCandidates++;
      if (visibleErrors.length >= 20) continue;
      const text = cut(el.innerText || el.textContent);
      if (text.text) visibleErrors.push({ selector: cssOf(el), text: text.text, textTruncated: text.truncated || undefined });
    }
    const overlayNodes = document.querySelectorAll('[role="dialog"], [role="alertdialog"], .el-overlay, .el-popper, .el-select-dropdown, .ant-modal-wrap, .ant-drawer');
    const overlays = [];
    for (const el of overlayNodes) {
      if (!visible(el)) continue;
      if (overlays.length >= 5) break;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      overlays.push({ selector: cssOf(el), role: el.getAttribute("role") || undefined, zIndex: cap(s.zIndex), rect: { x: r.x, y: r.y, width: r.width, height: r.height } });
    }
    const elementSelector = selector || 'button, input, select, textarea, [role="dialog"], [role="alertdialog"], .el-dialog, .el-card, [data-testid]';
    const nodes = document.querySelectorAll(elementSelector);
    const candidates = [];
    for (const el of nodes) if (visible(el)) candidates.push(el);
    const elements = candidates.slice(0, maxElements).map(probe);
    const root = document.documentElement;
    const result = {
      truncated: candidates.length > maxElements || errorCandidates > 20 || elements.some((entry) => entry.textTruncated) || visibleErrors.some((entry) => entry.textTruncated),
      returned: elements.length,
      scanned: candidates.length,
      omittedElements: Math.max(0, candidates.length - elements.length),
      omittedErrors: Math.max(0, errorCandidates - visibleErrors.length),
      outputTruncated: false,
      outputChars: 0,
      kind: "dom-probe",
      frame: "main",
      url: (() => {
        const href = String(location.href || "");
        if (!/^data:/i.test(href)) return href;
        const commaIdx = href.indexOf(",");
        const header = commaIdx >= 0 ? href.slice(5, commaIdx) : href.slice(5);
        const rawMime = (header.split(";")[0] || "").trim().toLowerCase() || "text/plain";
        const cleanMime = /^[a-z0-9.+-]+\\/[a-z0-9.+-]+$/.test(rawMime) ? rawMime : "text/plain";
        return "data:" + cleanMime + ";<" + href.length + " chars>";
      })(),
      title: document.title,
      viewport: {
        pageVisible: document.visibilityState !== "hidden",
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        readyState: document.readyState,
        documentClientWidth: root.clientWidth,
        documentScrollWidth: root.scrollWidth,
        documentClientHeight: root.clientHeight,
        documentScrollHeight: root.scrollHeight,
      },
      selector: selector || undefined,
      visibleErrors,
      ...(overlays.length ? { overlays } : {}),
      elements,
      overflow: [],
    };
    const syncOverflow = () => {
      result.overflow = result.elements
        .filter((entry) => entry.overflowX || entry.overflowY)
        .map((entry) => ({
          selector: entry.selector,
          overflowX: entry.overflowX,
          overflowY: entry.overflowY,
          clientWidth: entry.clientWidth,
          scrollWidth: entry.scrollWidth,
          clientHeight: entry.clientHeight,
          scrollHeight: entry.scrollHeight,
        }));
    };
    syncOverflow();
    const shrink = () => {
      result.truncated = true;
      result.outputTruncated = true;
      if (result.elements.length > 1) { result.elements.pop(); result.omittedElements++; syncOverflow(); return; }
      if (result.overlays && result.overlays.length > 0) { result.overlays.pop(); if (result.overlays.length === 0) delete result.overlays; return; }
      if (result.visibleErrors.length > 1) { result.visibleErrors.pop(); result.omittedErrors++; return; }
      if (result.elements.length === 1 && result.elements[0].text.length > 60) {
        result.elements[0].text = cut(result.elements[0].text, 60).text;
        return;
      }
      if (result.visibleErrors.length === 1 && result.visibleErrors[0].text.length > 60) {
        result.visibleErrors[0].text = cut(result.visibleErrors[0].text, 60).text;
        return;
      }
      if (result.elements.length === 1) { result.elements.pop(); result.omittedElements++; syncOverflow(); return; }
      if (result.visibleErrors.length === 1) { result.visibleErrors.pop(); result.omittedErrors++; return; }
      if (result.overflow.length > 0) { result.overflow.pop(); return; }
      if (typeof result.selector === "string") {
        if (result.selector.length > 80) { result.selector = cut(result.selector, 80).text; return; }
        delete result.selector;
        return;
      }
      if (typeof result.title === "string" && result.title.length > 0) {
        result.title = result.title.length > 80 ? cut(result.title, 80).text : "";
        return;
      }
      if (typeof result.url === "string" && result.url.length > 0) {
        result.url = result.url.length > 120 ? cut(result.url, 120).text : "";
      }
    };
    for (let guard = 0; guard < 240 && JSON.stringify(result).length > outputMaxChars; guard++) shrink();
    result.returned = result.elements.length;
    result.truncated = result.truncated || result.omittedElements > 0 || result.omittedErrors > 0;
    result.outputTruncated = result.outputTruncated || result.omittedElements > 0 || result.omittedErrors > 0;
    let finalResult = result;
    finalResult.outputChars = JSON.stringify(finalResult).length;
    if (finalResult.outputChars > outputMaxChars) {
      shrink();
      finalResult.outputChars = JSON.stringify(finalResult).length;
    }
    if (finalResult.outputChars > outputMaxChars) {
      finalResult = {
        kind: "dom-probe",
        truncated: true,
        outputTruncated: true,
        outputChars: 0,
      };
      finalResult.outputChars = JSON.stringify(finalResult).length;
    }
    return finalResult;
  })()`;
}

export function redactDomProbeResult<T>(value: T): T {
  const visit = (input: unknown, key?: string): unknown => {
    if (typeof input === "string") {
      return key === "url" ? sanitizeTargetUrl(input) : maskSensitiveInlineText(redactTextUrls(input, "full"));
    }
    if (Array.isArray(input)) return input.map((item) => visit(item));
    if (input && typeof input === "object") {
      return Object.fromEntries(Object.entries(input as Record<string, unknown>).map(([childKey, child]) => [childKey, visit(child, childKey)]));
    }
    return input;
  };
  return visit(value) as T;
}
