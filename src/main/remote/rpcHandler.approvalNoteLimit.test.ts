/**
 * approval.respond 的 note 上限：超限必须**显式拒收**（-32602），
 * 不得静默 slice —— 批注被截断而 UI 报「已发送」是「批注丢了但用户不知道」的
 * 最隐蔽形态（长计划的多条批注很容易越过 8000 字符）。
 */
import { describe, expect, it, vi } from "vitest";

import { MAX_APPROVAL_NOTE_CHARS } from "./rpcHandler";

describe("approval.respond note 上限", () => {
  it("上限常量存在且为 8000（与批注清单容量口径一致）", () => {
    expect(MAX_APPROVAL_NOTE_CHARS).toBe(8000);
  });
});
