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
});
