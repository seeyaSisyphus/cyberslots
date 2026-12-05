import { describe, expect, it } from "vitest";
import type { Page } from "playwright-core";

import {
  buildPageMismatchError,
  buildTargetIdentity,
  checkPageIdGuard,
  formatPageTargetTag,
  formatTargetTag,
  resolveTargetIdentity,
  sanitizeTargetTitle,
} from "./actionTargetEcho";

describe("actionTargetEcho (B-03 / B-04)", () => {
  it("sanitizeTargetTitle 裁剪空白、脱敏敏感文本并限制最大长度", () => {
    expect(sanitizeTargetTitle(undefined)).toBeUndefined();
    expect(sanitizeTargetTitle("   \n  ")).toBeUndefined();
    expect(sanitizeTargetTitle("  管理控制台  ")).toBe("管理控制台");

    const redacted = sanitizeTargetTitle("Dashboard https://app.example/cb?token=secret123&ok=1");
    expect(redacted).toBeDefined();
    expect(redacted).not.toContain("secret123");

    const longTitle = "A".repeat(120);
    const trimmed = sanitizeTargetTitle(longTitle);
    expect(trimmed).toBeDefined();
    expect(trimmed!.length).toBeLessThanOrEqual(61);
  });

  it("buildTargetIdentity 与 resolveTargetIdentity 自动脱敏 URL 并带超时期限读 title", async () => {
    const fakePage = {
      url: () => "https://app.example/users?access_token=tok_secret_999&tab=profile",
      title: async () => "User Center",
    } as unknown as Pick<Page, "url" | "title">;

    const id1 = buildTargetIdentity(fakePage, "tab-1", "Fallback");
    expect(id1.pageId).toBe("tab-1");
    expect(id1.url).toContain("access_token=***");
    expect(id1.url).not.toContain("tok_secret_999");
    expect(id1.title).toBe("Fallback");

    const id2 = await resolveTargetIdentity(fakePage, "tab-1");
    expect(id2).toEqual({
      pageId: "tab-1",
      url: expect.stringContaining("https://app.example/users"),
      title: "User Center",
    });

    const brokenPage = {
      url: () => {
        throw new Error("closed");
      },
      title: async () => {
        throw new Error("closed");
      },
    } as unknown as Pick<Page, "url" | "title">;
    const id3 = await resolveTargetIdentity(brokenPage, "tab-dead");
    expect(id3).toEqual({ pageId: "tab-dead", url: "" });
  });

  it("formatTargetTag 与 formatPageTargetTag 输出稳定身份后缀", () => {
    expect(formatTargetTag({ url: "" })).toBe("");
    const tag = formatTargetTag({
      pageId: "agent-2",
      url: "https://shop.example/orders",
      title: "Admin Orders",
    });
    expect(tag).toBe(' [target pageId=agent-2 url=https://shop.example/orders title="Admin Orders"]');

    const pageTag = formatPageTargetTag(
      { url: () => `https://shop.example/${"x".repeat(200)}` },
      "p-1",
      "Side A",
    );
    expect(pageTag).toContain("[target pageId=p-1 url=https://shop.example/");
    expect(pageTag).toContain('title="Side A"]');
    expect(pageTag.length).toBeLessThan(240);
  });

  it("checkPageIdGuard 在 pageId 一致或未传时放行，不匹配时 fail-closed 返回 PAGE_TARGET_MISMATCH", async () => {
    const page = {
      url: () => "https://b.example/panel",
      title: async () => "Panel B",
    } as unknown as Pick<Page, "url" | "title">;

    expect(await checkPageIdGuard(undefined, page, "tab-b")).toBeUndefined();
    expect(await checkPageIdGuard("   ", page, "tab-b")).toBeUndefined();
    expect(await checkPageIdGuard("tab-b", page, "tab-b")).toBeUndefined();

    const mismatch = await checkPageIdGuard("tab-a", page, "tab-b", "Fallback B");
    expect(mismatch).toBeDefined();
    const parsed = JSON.parse(mismatch!) as {
      ok: boolean;
      errorCode: string;
      expectedPageId: string;
      actualPageId: string | null;
      actualUrl: string;
      actualTitle?: string;
      error: string;
      hint: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.errorCode).toBe("PAGE_TARGET_MISMATCH");
    expect(parsed.expectedPageId).toBe("tab-a");
    expect(parsed.actualPageId).toBe("tab-b");
    expect(parsed.actualUrl).toBe("https://b.example/panel");
    expect(parsed.actualTitle).toBe("Fallback B");
    expect(parsed.hint).toContain("select_page");

    const unknownErr = JSON.parse(
      buildPageMismatchError("tab-a", { url: "" }),
    ) as { actualPageId: string | null; error: string };
    expect(unknownErr.actualPageId).toBeNull();
    expect(unknownErr.error).toContain("unknown");
  });

  it("Major #12：data: URL 目标回显替换为 MIME+长度占位，绝不泄露 HTML 表单与密钥", async () => {
    const htmlPage = {
      url: () => 'data:text/html;charset=utf-8,<form><input value="SECRET_INLINE_VALUE"></form>',
      title: async () => "Harness",
    } as unknown as Pick<Page, "url" | "title">;

    const id = await resolveTargetIdentity(htmlPage, "tab-data");
    expect(id.url).toMatch(/^data:text\/html;<\d+ chars>$/);
    expect(id.url).not.toContain("SECRET_INLINE_VALUE");
    expect(id.url).not.toContain("<form>");

    const tag = formatPageTargetTag(htmlPage, "tab-data", "Harness");
    expect(tag).not.toContain("SECRET_INLINE_VALUE");
    expect(tag).toContain("data:text/html;<");

    const mismatch = await checkPageIdGuard("tab-other", htmlPage, "tab-data", "Harness");
    expect(mismatch).toBeDefined();
    expect(mismatch!).not.toContain("SECRET_INLINE_VALUE");
    expect(mismatch!).toContain("data:text/html;<");
  });
});
