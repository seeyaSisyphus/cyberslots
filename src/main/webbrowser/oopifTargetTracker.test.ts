import { describe, expect, it } from "vitest";

import { OopifTargetTracker } from "./oopifTargetTracker";

describe("OopifTargetTracker — 仅纳管 OOPIF iframe（契约 209③）", () => {
  it("忽略 worker/service_worker，只记录 iframe 并在 detached/clear 后移除", () => {
    const tracker = new OopifTargetTracker();

    expect(
      tracker.onAttached(7, {
        sessionId: "sw-1",
        targetInfo: { targetId: "sw-target", type: "service_worker", url: "https://a.example/sw.js" },
      }),
    ).toBeUndefined();
    expect(
      tracker.onAttached(7, {
        sessionId: "w-1",
        targetInfo: { targetId: "w-target", type: "worker", url: "https://a.example/worker.js" },
      }),
    ).toBeUndefined();
    expect(tracker.hasSession(7, "sw-1")).toBe(false);
    expect(tracker.list(7)).toEqual([]);

    const attached = tracker.onAttached(7, {
      sessionId: "sub-1",
      targetInfo: { targetId: "frame-sub", type: "iframe", url: "https://b.example/embed", title: "Embed" },
    });
    expect(attached).toEqual({
      sessionId: "sub-1",
      targetId: "frame-sub",
      type: "iframe",
      url: "https://b.example/embed",
      title: "Embed",
    });
    expect(tracker.hasSession(7, "sub-1")).toBe(true);
    expect(tracker.list(7)).toHaveLength(1);

    tracker.onTargetInfoChanged(7, {
      targetInfo: { targetId: "frame-sub", url: "https://b.example/next", title: "Next" },
    });
    expect(tracker.list(7)[0]?.url).toBe("https://b.example/next");

    const detached = tracker.onDetached(7, { sessionId: "sub-1", targetId: "frame-sub" });
    expect(detached?.targetId).toBe("frame-sub");
    expect(tracker.hasSession(7, "sub-1")).toBe(false);
    expect(tracker.list(7)).toEqual([]);

    tracker.onAttached(7, {
      sessionId: "sub-2",
      targetInfo: { targetId: "frame-sub-2", type: "iframe", url: "https://c.example/" },
    });
    tracker.clear(7);
    expect(tracker.list(7)).toEqual([]);
  });
});
