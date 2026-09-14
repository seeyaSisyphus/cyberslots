/**
 * @vitest-environment jsdom
 *
 * 赛马执行过程抽屉回归：必须与主对话同一条渲染管线（StreamItems），
 * 而不是把 thinking / tool_call 拍平成纯文字行。
 *  - 已结束回合：过程块折叠成 Worked for Xs，思考原文不裸露；
 *  - 进行中回合：活动窗显示 Running / Thinking / 工具行，思考可点开原文；
 *  - hideTurnStats：过滤 turn_end 统计行但保留回合折叠边界。
 */
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;
Element.prototype.scrollIntoView = vi.fn();

vi.mock("../rpc/client", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../rpc/client")>();
  class RpcClientMock {
    call = vi.fn(async () => ({}));
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import RaceLaneSheet from "./RaceLaneSheet";
import { buildRenderItems } from "./StreamItems";
import { client, useRemoteStore } from "../store/remoteStore";
import { useI18nStore } from "../i18n";
import type { RemoteMessage, RemoteRaceGroup } from "../rpc/protocol";

const callMock = vi.spyOn(client, "call");
const RACE: RemoteRaceGroup = {
  id: "r1",
  prompt: "race prompt",
  stage: "planning",
  repairRound: 0,
  roles: { racerB: { engine: "kimi", modelId: "kimi-k2" } },
  sessions: { racerB: "sess-race-b" },
  roleViews: { racerB: { status: "running", finished: false, active: true, inputTokens: 1234, outputTokens: 567 } },
  finalPlanVersion: 0,
  hasFinalPlan: false,
  awaitingDecision: false,
  awaitingFinalize: false,
  preJudgeReviewing: false,
  maxRepairRounds: 3,
  createdAt: 1,
  updatedAt: 2,
};

/** 已结束回合：user -> thinking -> Bash -> 正文 -> turn_end。 */
const CLOSED_MSGS: RemoteMessage[] = [
  {
    kind: "user",
    id: "u1",
    turnId: 1,
    text: "请先定位目标项目代码库",
    createdAt: 1000,
  },
  {
    kind: "thinking",
    id: "t1",
    turnId: 1,
    text: "Let me locate the target project.",
    streaming: false,
    durationMs: 1200,
    createdAt: 1100,
  },
  {
    kind: "tool_call",
    id: "c1",
    turnId: 1,
    title: "Bash",
    toolName: "Bash",
    toolKind: "execute",
    status: "completed",
    durationMs: 113,
    detail: "ls -la",
    createdAt: 1200,
  },
  {
    kind: "text",
    id: "a1",
    turnId: 1,
    text: "No target project in those obvious places.",
    streaming: false,
    createdAt: 1300,
  },
  {
    kind: "turn_end",
    id: "e1",
    turnId: 1,
    stopReason: "end_turn",
    durationMs: 1500,
    createdAt: 1500,
  },
];

/** 进行中回合：thinking 流式 + Bash 仍在跑（无 turn_end，不折叠）。 */
const RUNNING_MSGS: RemoteMessage[] = [
  {
    kind: "user",
    id: "u2",
    turnId: 2,
    text: "继续搜索",
    createdAt: 2000,
  },
  {
    kind: "thinking",
    id: "t2",
    turnId: 2,
    text: "Let me search common dev directories.",
    streaming: true,
    createdAt: 2100,
  },
  {
    kind: "tool_call",
    id: "c2",
    turnId: 2,
    title: "Bash",
    toolName: "Bash",
    toolKind: "execute",
    status: "in_progress",
    createdAt: 2200,
  },
];

function seed(items: RemoteMessage[]): void {
  useRemoteStore.setState({
    raceMessages: { "r1:racerB": items },
    approvals: [],
  });
  callMock.mockImplementation(async (method: string): Promise<unknown> => {
    if (method === "race.messages") return { total: items.length, items };
    return {};
  });
}

async function renderSheet(items: RemoteMessage[]): Promise<{ root: Root; host: HTMLDivElement }> {
  seed(items);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<RaceLaneSheet raceId="r1" race={RACE} role="racerB" onClose={() => undefined} />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  return { root, host };
}

describe("RaceLaneSheet 执行过程渲染", () => {
  let root: Root | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: "zh" });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
  });

  it("已结束回合按对话口径折叠成 Worked for，思考原文不裸露", async () => {
    const r = await renderSheet(CLOSED_MSGS);
    root = r.root;
    const text = r.host.textContent ?? "";
    expect(text).toContain("选手 B");
    expect(text).toContain("执行过程");
    expect(text).toContain("kimi-k2");
    expect(text).toContain("请先定位目标项目代码库");
    expect(text).toContain("Worked for 1.5s");
    expect(text).toContain("No target project in those obvious places.");
    expect(text).not.toContain("Let me locate the target project.");
  });

  it("进行中回合显示活动窗，思考可点开原文", async () => {
    const r = await renderSheet(RUNNING_MSGS);
    root = r.root;
    expect(r.host.textContent ?? "").toContain("Running");
    expect(r.host.textContent ?? "").toContain("Thinking");
    expect(r.host.textContent ?? "").toContain("Bash");
    expect(r.host.textContent ?? "").not.toContain("Let me search common dev directories.");
    const thinkBtn = Array.from(r.host.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Thinking"),
    );
    expect(thinkBtn).toBeTruthy();
    await act(async () => {
      thinkBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(r.host.textContent ?? "").toContain("Let me search common dev directories.");
  });

  it("hideTurnStats 过滤 turn_end 统计行", () => {
    const items = buildRenderItems(CLOSED_MSGS, { hideTurnStats: true });
    expect(items.some((it) => it.type === "msg" && it.msg.kind === "turn_end")).toBe(false);
    const worked = items.find((it) => it.type === "worked");
    expect(worked && worked.type === "worked" ? worked.durationMs : undefined).toBe(1500);
  });

  it("抽屉头部：执行中角色引擎图标挂载三星芒公转星轨loading动效，已完成角色显示“已冲线 🏁”", async () => {
    const r = await renderSheet(RUNNING_MSGS);
    root = r.root;

    // 1. 包含引力星轨圆环（r="17.5"）
    const orbit = r.host.querySelector('circle[r="17.5"]');
    expect(orbit).not.toBeNull();
    expect(orbit?.getAttribute("stroke")).toBe("var(--accent)");

    // 2. 包含公转的 engine-orbit-ring 组
    const orbitGroup = r.host.querySelector(".engine-orbit-ring");
    expect(orbitGroup).not.toBeNull();

    // 3. 包含三颗错峰脉冲星芒
    const sparkles = orbitGroup?.querySelectorAll(".brand-sparkle") ?? [];
    expect(sparkles.length).toBe(3);
  });

  it("抽屉头部：已冲线角色展示“已冲线 🏁”，且前面不渲染黄点图标", async () => {
    const finishedRace: RemoteRaceGroup = {
      ...RACE,
      roleViews: {
        racerB: { status: "idle", finished: true, active: false, inputTokens: 1234, outputTokens: 567 },
      },
    };
    seed(CLOSED_MSGS);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const r = createRoot(host);
    root = r;
    await act(async () => {
      r.render(<RaceLaneSheet raceId="r1" race={finishedRace} role="racerB" onClose={() => undefined} />);
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 30));
    });

    // 1. 文本展示已冲线
    expect(host.textContent).toContain("已冲线 🏁");

    // 2. 状态栏文字前不渲染任何黄色圆点（已冲线前面不带圆点）
    const headerStatusRow = host.querySelector(".text-\\[10\\.5px\\]");
    const dots = headerStatusRow?.querySelectorAll("span[style*='border-radius: 99']");
    expect(dots?.length ?? 0).toBe(0);
  });
});
