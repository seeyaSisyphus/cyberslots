import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";

import { appendEnvironmentToErrorResult, probePageEnvironment } from "./pageEnvironment";
import { textResult, type PageToolResult } from "./toolResult";

function textOf(result: PageToolResult): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

describe("pageEnvironment", () => {
  it("统一暴露 0×0 根因，并注入 JSON 与文本两种失败回执", async () => {
    const page = {
      isClosed: () => false,
      evaluate: async () => ({ pageVisible: false, innerWidth: 0, innerHeight: 800, devicePixelRatio: 1, readyState: "complete" }),
    } as unknown as Page;
    await expect(probePageEnvironment(page)).resolves.toMatchObject({ pageVisible: false, innerWidth: 0, innerHeight: 800, zeroViewport: true });
    const json = await appendEnvironmentToErrorResult(textResult('{"errorCode":"NO_SURFACE"}', true), page);
    expect(JSON.parse(textOf(json))).toMatchObject({ errorCode: "NO_SURFACE", env: { zeroViewport: true, pageVisible: false } });
    const plain = await appendEnvironmentToErrorResult(textResult("元素被遮挡", true), page);
    expect(textOf(plain)).toContain("元素被遮挡\n[env]");
    expect(textOf(plain)).toContain('"zeroViewport":true');
  });

  it("探针失败不遮蔽原始错误", async () => {
    const page = { isClosed: () => false, evaluate: async () => { throw new Error("navigation"); } } as unknown as Page;
    const original = textResult("original", true);
    expect(await appendEnvironmentToErrorResult(original, page)).toBe(original);
  });
});
