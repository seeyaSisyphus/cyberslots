import { describe, expect, it } from "vitest";

import { buildDomProbeScript, DOM_PROBE_OUTPUT_MAX_CHARS, redactDomProbeResult } from "./domProbe";

 describe("buildDomProbeScript", () => {
  it("生成可解析的标准 DOM 探针并保留有界采集参数", () => {
    const script = buildDomProbeScript({ selector: ".it-page", maxElements: 7, maxTextChars: 90 });
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain("const maxElements = 7");
    expect(script).toContain("const maxTextChars = 90");
    expect(script).toContain("visibleErrors");
    expect(script).toContain("overflowX");
    expect(script).toContain("marginLeft");
    expect(script).toContain(`const outputMaxChars = ${DOM_PROBE_OUTPUT_MAX_CHARS}`);
    expect(script).toContain("omittedElements");
    expect(script).toContain("outputChars");
    expect(script).toContain('frame: "main"');
  });

  it("选择器按 JSON 注入，不能借引号逃逸探针脚本", () => {
    const script = buildDomProbeScript({ selector: "x'];throw new Error('injected');//" });
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain(JSON.stringify("x'];throw new Error('injected');//"));
  });

  it("URL、标题、可见错误和元素文本统一脱敏", () => {
    const result = redactDomProbeResult({
      url: "https://a.example/callback?code=SECRET_CODE",
      title: "token=SECRET_TITLE",
      visibleErrors: [{ text: '{"password":"SECRET_PASSWORD"}' }],
      elements: [{ selector: ".save", text: "https://a.example/?token=SECRET_URL" }],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SECRET_CODE");
    expect(serialized).not.toContain("SECRET_TITLE");
    expect(serialized).not.toContain("SECRET_PASSWORD");
    expect(serialized).not.toContain("SECRET_URL");
    expect(result.url).toContain("code=");
  });

  it("Major #11/#12：大量 overflow 元素在真实脚本执行后仍严守 3000 字符上限，且 data: URL 不泄露 HTML 正文", () => {
    const script = buildDomProbeScript({ maxElements: 20, maxTextChars: 160 });
    const makeEl = (idx: number, cls: string) => ({
      tagName: "DIV",
      id: `overflow-panel-item-${idx}-${"k".repeat(24)}`,
      className: cls,
      classList: [cls],
      isConnected: true,
      clientWidth: 80,
      scrollWidth: 320,
      clientHeight: 20,
      scrollHeight: 60,
      innerText: `very-long-label-${idx}-${"X".repeat(140)}`,
      textContent: `very-long-label-${idx}-${"X".repeat(140)}`,
      parentElement: null as unknown,
      getAttribute: () => null,
      getClientRects: () => [{ left: 0, top: idx * 24, width: 80, height: 20 }],
      getBoundingClientRect: () => ({ x: 0, y: idx * 24, width: 80, height: 20 }),
    });
    const bodyChildren = Array.from({ length: 20 }, (_, i) => makeEl(i, "el-card"));
    const errs = Array.from({ length: 12 }, (_, i) => makeEl(100 + i, "error-message"));
    const rootDoc = {
      documentElement: { clientWidth: 1280, scrollWidth: 1280, clientHeight: 800, scrollHeight: 800 },
      title: "Probe Test",
      readyState: "complete",
      visibilityState: "visible",
      querySelectorAll: (sel: string) => {
        if (sel.includes("error")) return errs;
        if (sel.includes("dialog")) return [];
        if (sel.startsWith("#")) return [makeEl(0, "el-card")];
        return bodyChildren;
      },
    };
    const fakeElementCtor = function Element() {};
    for (const el of [...bodyChildren, ...errs]) {
      Object.setPrototypeOf(el, fakeElementCtor.prototype);
      el.parentElement = rootDoc.documentElement;
    }
    const raw = new Function(
      "document",
      "window",
      "location",
      "getComputedStyle",
      "CSS",
      "Element",
      `return (${script});`,
    )(
      rootDoc,
      { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 },
      { href: "data:text/html;charset=utf-8,<form><input value='TOP_SECRET_DATA_URL'></form>" },
      () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        color: "rgb(0,0,0)",
        backgroundColor: "transparent",
        borderRadius: "4px",
        boxShadow: "none",
        overflow: "auto",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        marginLeft: "0px",
        zIndex: "1",
      }),
      { escape: (s: string) => s },
      fakeElementCtor,
    ) as {
      outputChars: number;
      truncated: boolean;
      outputTruncated: boolean;
      url: string;
      elements: unknown[];
      overflow: unknown[];
    };
    expect(raw.outputChars).toBeLessThanOrEqual(DOM_PROBE_OUTPUT_MAX_CHARS);
    expect(JSON.stringify(raw).length).toBeLessThanOrEqual(DOM_PROBE_OUTPUT_MAX_CHARS);
    expect(raw.truncated).toBe(true);
    expect(raw.outputTruncated).toBe(true);
    expect(raw.overflow.length).toBeLessThanOrEqual(raw.elements.length);
    const redacted = redactDomProbeResult(raw);
    expect(JSON.stringify(redacted)).not.toContain("TOP_SECRET_DATA_URL");
    expect(redacted.url).toMatch(/^data:text\/html;<\d+ chars>$/);
  });

  it("Major #6 + Minor #2 (复核)：超长 title/url/selector 与引号转义严格守住 3000 字符上限，恶意 data MIME 收口为 text/plain", () => {
    const runProbe = (opts: { title: string; href: string; selector?: string }) => {
      const script = buildDomProbeScript(opts.selector ? { selector: opts.selector } : {});
      const fakeElementCtor = function Element() {};
      const rootDoc = {
        documentElement: { clientWidth: 1280, scrollWidth: 1280, clientHeight: 800, scrollHeight: 800 },
        title: opts.title,
        readyState: "complete",
        visibilityState: "visible",
        querySelectorAll: () => [],
      };
      return new Function(
        "document",
        "window",
        "location",
        "getComputedStyle",
        "CSS",
        "Element",
        `return (${script});`,
      )(
        rootDoc,
        { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 },
        { href: opts.href },
        () => ({}),
        { escape: (s: string) => s },
        fakeElementCtor,
      ) as {
        kind: string;
        url?: string;
        title?: string;
        selector?: string;
        truncated: boolean;
        outputTruncated: boolean;
        outputChars: number;
      };
    };

    const longTitleRes = runProbe({
      title: "T".repeat(5000),
      href: "https://a.example/path?" + "q=".padEnd(5000, "x"),
      selector: "div." + "s".repeat(5000),
    });
    expect(longTitleRes.kind).toBe("dom-probe");
    expect(longTitleRes.outputChars).toBeLessThanOrEqual(DOM_PROBE_OUTPUT_MAX_CHARS);
    expect(JSON.stringify(longTitleRes).length).toBeLessThanOrEqual(DOM_PROBE_OUTPUT_MAX_CHARS);
    expect(longTitleRes.truncated).toBe(true);
    expect(longTitleRes.outputTruncated).toBe(true);

    const escapedTitleRes = runProbe({
      title: '"'.repeat(3000),
      href: '"'.repeat(3000),
      selector: '"'.repeat(3000),
    });
    expect(escapedTitleRes.outputChars).toBeLessThanOrEqual(DOM_PROBE_OUTPUT_MAX_CHARS);
    expect(JSON.stringify(escapedTitleRes).length).toBeLessThanOrEqual(DOM_PROBE_OUTPUT_MAX_CHARS);

    const evilMimeHref = "data:TOP_SECRET_DATA_URL,body";
    const evilMimeRes = runProbe({ title: "Data", href: evilMimeHref });
    expect(evilMimeRes.url).toBe(`data:text/plain;<${evilMimeHref.length} chars>`);
    expect(JSON.stringify(evilMimeRes)).not.toContain("TOP_SECRET_DATA_URL");
    const redactedEvil = redactDomProbeResult(evilMimeRes);
    expect(redactedEvil.url).toBe(`data:text/plain;<${evilMimeHref.length} chars>`);
    expect(JSON.stringify(redactedEvil)).not.toContain("TOP_SECRET_DATA_URL");
  });
});
