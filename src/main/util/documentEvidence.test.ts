import { describe, expect, it } from "vitest";

import { countCurrentDocumentErrors, currentDocumentErrorTexts, eventNavigationId, isPreviousDocument } from "./documentEvidence";

describe("documentEvidence 当前文档投影", () => {
  it("事件使用待提交代次，当前文档判断不接受失败尝试的 0 代次", () => {
    expect(eventNavigationId({ debugDocumentSeq: 3, debugPendingDocumentSeq: 4 })).toBe(4);
    expect(eventNavigationId({ debugDocumentSeq: 3 })).toBe(3);
    expect(isPreviousDocument({ navigationId: 0 }, 3)).toBe(true);
    expect(isPreviousDocument({ navigationId: 3 }, 3)).toBe(false);
    expect(isPreviousDocument({}, 3)).toBe(false);
  });

  it("结构化错误存在时绝不回退到可能属于旧文档的 legacy 文本", () => {
    const entries = [
      { text: "old", navigationId: 1 },
      { text: "unknown", navigationId: 0 },
      { text: "current", navigationId: 2 },
    ];
    expect(currentDocumentErrorTexts(entries, ["legacy"], 2)).toEqual(["current"]);
    expect(countCurrentDocumentErrors(entries, ["legacy"], 2)).toBe(1);
    expect(currentDocumentErrorTexts([], ["legacy"], 2)).toEqual(["legacy"]);
  });
});
