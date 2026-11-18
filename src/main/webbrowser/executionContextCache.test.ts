import { describe, expect, it } from "vitest";

import { ExecutionContextCache } from "./executionContextCache";

describe("ExecutionContextCache — 运行时执行上下文缓存", () => {
  it("记录 created，按 destroyed/uniqueId 删除，并在 cleared/clear 时整体清空", () => {
    const cache = new ExecutionContextCache();

    cache.onDebuggerMessage(7, "Runtime.executionContextCreated", {
      context: { id: 2, origin: "https://sub.example", name: "sub", uniqueId: "u-2", auxData: { frameId: "f2", isDefault: true } },
    });
    cache.onDebuggerMessage(7, "Runtime.executionContextCreated", {
      context: { id: 1, origin: "https://a.example", name: "", uniqueId: "u-1", auxData: { frameId: "f1", isDefault: true } },
    });

    expect(cache.list(7).map((c) => c.id)).toEqual([1, 2]);

    cache.onDebuggerMessage(7, "Runtime.executionContextDestroyed", { executionContextId: 1 });
    expect(cache.list(7).map((c) => c.id)).toEqual([2]);

    cache.onDebuggerMessage(7, "Runtime.executionContextDestroyed", { executionContextUniqueId: "u-2" });
    expect(cache.list(7)).toEqual([]);

    cache.onDebuggerMessage(7, "Runtime.executionContextCreated", {
      context: { id: 3, origin: "https://a.example", name: "" },
    });
    cache.onDebuggerMessage(7, "Runtime.executionContextsCleared", {});
    expect(cache.list(7)).toEqual([]);

    cache.onDebuggerMessage(7, "Runtime.executionContextCreated", {
      context: { id: 4, origin: "https://a.example", name: "" },
    });
    cache.clear(7);
    expect(cache.list(7)).toEqual([]);
  });
});
