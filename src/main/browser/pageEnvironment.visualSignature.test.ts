import { describe, expect, it } from "vitest";

import { PAGE_ENV_PROBE_SCRIPT } from "./pageEnvironment";
import { assessStaleScreenshot, isDegradedDocument } from "./screenshotProvenance";

type FakeElement = {
  textContent?: string;
  style: { display: string; visibility: string };
  getBoundingClientRect: () => Record<string, number>;
};

type FakeTextNode = {
  nodeValue: string;
  parentElement: FakeElement;
};

function element(top: number, display = "block", visibility = "visible"): FakeElement {
  return {
    style: { display, visibility },
    getBoundingClientRect: () => ({ top, left: 0, right: 100, bottom: top + 20, width: 100, height: 20 }),
  };
}

function text(parentElement: FakeElement, nodeValue: string): FakeTextNode {
  return { nodeValue, parentElement };
}

function evaluateProbe(textNodes: FakeTextNode[], title: string): {
  domSignature: string;
  domSignatureComplete: boolean;
  domSignatureTruncated: boolean;
} {
  const document = {
    title,
    visibilityState: "visible",
    readyState: "complete",
    body: { innerText: "Hello" },
    getElementsByTagName: () => [],
    createTreeWalker: () => {
      let index = 0;
      return { nextNode: () => textNodes[index++] ?? null };
    },
    createRange: () => {
      let selected: FakeTextNode | undefined;
      return {
        selectNodeContents: (node: FakeTextNode) => { selected = node; },
        getClientRects: () => [selected!.parentElement.getBoundingClientRect()],
        detach: () => undefined,
      };
    },
  };
  const window = {
    innerWidth: 800,
    innerHeight: 600,
    devicePixelRatio: 1,
    getComputedStyle: (el: FakeElement) => el.style,
  };
  const location = { href: "https://visual.example/" };
  const result = new Function(
    "document",
    "window",
    "location",
    `return (${PAGE_ENV_PROBE_SCRIPT})()`,
  )(document, window, location) as {
    domSignature: string;
    domSignatureComplete: boolean;
    domSignatureTruncated: boolean;
  };
  return result;
}

function evaluateSignature(textNodes: FakeTextNode[], title: string): string {
  return evaluateProbe(textNodes, title).domSignature;
}

describe("视口视觉 DOM 签名", () => {
  it("标题-only 与视口外 DOM 变化不误判冻结；视口内文本变化才改变签名", () => {
    const visible = element(10);
    const offscreen = element(2000);
    const hidden = element(10, "none");
    const nodes = [text(visible, "Hello"), text(offscreen, "Outside"), text(hidden, "Hidden")];

    const first = evaluateSignature(nodes, "old");
    expect(evaluateSignature(nodes, "title-only-change")).toBe(first);

    offscreen.textContent = "offscreen changed";
    hidden.textContent = "hidden changed";
    expect(evaluateSignature(nodes, "title-only-change")).toBe(first);

    nodes[0]!.nodeValue = "Hello changed";
    expect(evaluateSignature(nodes, "title-only-change")).not.toBe(first);
  });

  it("可见祖先的离屏/隐藏后代不进入签名，只有可见兄弟文本变化才生效", () => {
    const parent = element(10);
    const offscreenChild = element(2000);
    const hiddenChild = element(10, "none");
    const sibling = element(30);
    const nodes = [
      text(parent, "Hello"),
      text(offscreenChild, "Outside"),
      text(hiddenChild, "Hidden"),
      text(sibling, "Sibling"),
    ];
    const first = evaluateSignature(nodes, "old");

    offscreenChild.textContent = "Outside changed";
    hiddenChild.textContent = "Hidden changed";
    expect(evaluateSignature(nodes, "old")).toBe(first);

    nodes[3]!.nodeValue = "Sibling changed";
    expect(evaluateSignature(nodes, "old")).not.toBe(first);
  });

  it("第 4001 个文本节点截断后，即使签名不变也只能 skipped，不能 passed", () => {
    const offscreen = element(2000);
    const visible = element(10);
    const nodes = Array.from({ length: 4000 }, () => text(offscreen, "x"));
    nodes.push(text(visible, "before"));
    const first = evaluateProbe(nodes, "old");
    nodes[4000]!.nodeValue = "after!";
    const next = evaluateProbe(nodes, "old");
    expect(next.domSignatureTruncated).toBe(true);
    expect(next.domSignatureComplete).toBe(false);
    const check = assessStaleScreenshot(
      { targetKey: "t", md5: "same", url: "https://visual.example/", capturedAt: 1, domSignature: first.domSignature },
      {
        targetKey: "t",
        md5: "same",
        domSignature: next.domSignature,
        domSignatureComplete: next.domSignatureComplete,
        domSignatureTruncated: next.domSignatureTruncated,
      },
    );
    expect(check).toMatchObject({ status: "skipped", reason: "dom-signature-truncated" });
  });

  it("单文本节点超过 4000 字符后，后缀变化同样只能 skipped", () => {
    const visible = element(10);
    const nodes = [text(visible, `${"a".repeat(4000)}before`)];
    const first = evaluateProbe(nodes, "old");
    nodes[0]!.nodeValue = `${"a".repeat(4000)}after!`;
    const next = evaluateProbe(nodes, "old");
    expect(next.domSignature).toBe(first.domSignature);
    expect(next.domSignatureComplete).toBe(false);
    const check = assessStaleScreenshot(
      { targetKey: "t", md5: "same", url: "https://visual.example/", capturedAt: 1, domSignature: first.domSignature },
      {
        targetKey: "t",
        md5: "same",
        domSignature: next.domSignature,
        domSignatureComplete: next.domSignatureComplete,
        domSignatureTruncated: next.domSignatureTruncated,
      },
    );
    expect(check).toMatchObject({ status: "skipped", reason: "dom-signature-truncated" });
  });

  it("F5/N-03: 仅含可见输入控件（无文本）的 about:blank 页判定有可见内容而非降级空白，隐藏 input 仍判空白", () => {
    const runWithElements = (els: Array<{ tagName: string; type?: string; rect: Record<string, number>; display?: string }>) => {
      const fakeEls = els.map((e) => ({
        tagName: e.tagName,
        getAttribute: (name: string) => (name === "type" ? e.type ?? "" : ""),
        style: { display: e.display ?? "inline-block", visibility: "visible", opacity: "1" },
        getBoundingClientRect: () => e.rect,
      }));
      const doc = {
        title: "Inputs",
        visibilityState: "visible",
        readyState: "complete",
        body: { innerText: "", querySelectorAll: () => fakeEls },
        getElementsByTagName: () => new Array(els.length),
        createTreeWalker: () => ({ nextNode: () => null }),
        createRange: () => ({ selectNodeContents: () => undefined, getClientRects: () => [], detach: () => undefined }),
      };
      const win = {
        innerWidth: 1920,
        innerHeight: 1080,
        devicePixelRatio: 1,
        getComputedStyle: (el: { style: Record<string, string> }) => el.style,
      };
      return new Function("document", "window", "location", `return (${PAGE_ENV_PROBE_SCRIPT})()`)(
        doc,
        win,
        { href: "about:blank" },
      ) as { domNodeCount: number; bodyTextLength: number; hasVisibleContent: boolean };
    };

    const visibleInputs = runWithElements([
      { tagName: "INPUT", type: "text", rect: { top: 20, left: 20, right: 220, bottom: 52, width: 200, height: 32 } },
      { tagName: "INPUT", type: "password", rect: { top: 68, left: 20, right: 220, bottom: 100, width: 200, height: 32 } },
    ]);
    expect(visibleInputs.bodyTextLength).toBe(0);
    expect(visibleInputs.hasVisibleContent).toBe(true);
    expect(isDegradedDocument("about:blank", visibleInputs)).toBe(false);

    const hiddenOnly = runWithElements([
      { tagName: "INPUT", type: "hidden", rect: { top: 20, left: 20, right: 220, bottom: 52, width: 200, height: 32 } },
    ]);
    expect(hiddenOnly.hasVisibleContent).toBe(false);
    expect(isDegradedDocument("about:blank", hiddenOnly)).toBe(true);
  });
});
