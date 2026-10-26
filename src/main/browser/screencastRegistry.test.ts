/** screencast start/stop 串行与旧句柄归属。 */

import { describe, expect, it, vi } from "vitest";

import type { BrowserScreencast } from "./browserScreencast";
import { ScreencastRegistry } from "./screencastRegistry";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function cast(stop: () => Promise<void>): BrowserScreencast {
  return { stop } as unknown as BrowserScreencast;
}

describe("ScreencastRegistry", () => {
  it("旧 stop 未落定前新 start 不得执行；start 内 stopCurrent 顺序稳定", async () => {
    const registry = new ScreencastRegistry();
    const gate = deferred();
    const events: string[] = [];
    registry.casts.set("s1", cast(async () => {
      events.push("stop-old:start");
      await gate.promise;
      events.push("stop-old:end");
    }));

    const stopping = registry.stop("s1");
    const starting = registry.transition("s1", async () => {
      events.push("start-new");
      registry.casts.set("s1", cast(async () => {
        events.push("stop-new");
      }));
      await registry.stopCurrent("s1");
    });
    await Promise.resolve();
    expect(events).toEqual(["stop-old:start"]);

    gate.resolve();
    await Promise.all([stopping, starting]);
    expect(events).toEqual(["stop-old:start", "stop-old:end", "start-new", "stop-new"]);
  });

  it("旧句柄 stop 只停自己，不删除新一代 cast", async () => {
    const registry = new ScreencastRegistry();
    const oldStop = vi.fn(async () => undefined);
    const old = cast(oldStop);
    const current = cast(vi.fn(async () => undefined));
    registry.casts.set("s1", current);

    await registry.stop("s1", old);
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(registry.casts.get("s1")).toBe(current);
  });
});
