// @vitest-environment jsdom

/**
 * 桌面 dsh 计划评审卡的批注层回归（本轮新增能力面）。
 *
 * 判据走结构位 planReviewIntent（唯一真源 isPlanReviewSurface），**不做标题匹配**：
 * 标题是 L() 本地化产物且 kimi 的 displayView 复用同一文案，文案漂移/撞名会静默误判。
 * 批注提交必须走「提问卡自定义回答」原生通道（onNote → sessionAnswerPermission({note})，
 * dsh 侧落 selected: [] + custom），而不是发一条新 prompt。
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineId, SessionMeta, UnifiedMessage } from "@shared/types";
import { annotationCache } from "@shared/planAnnotation";
import { useChatStore } from "../store/chatStore";
import PermissionSheet from "./PermissionSheet";

function planMsg(withIntent: boolean): UnifiedMessage {
  return {
    id: withIntent ? "ask-plan" : "ask-plain",
    kind: "ask_user",
    createdAt: Date.now(),
    turnId: 1,
    requestId: withIntent ? "req-plan" : "req-plain",
    question: "Approve this plan and leave plan mode?",
    body: "# 实施计划\n\n1. 第一步\n2. 第二步",
    planReviewIntent: withIntent || undefined,
    options: [
      { optionId: "Approve", name: "Approve", kind: "allow_once" },
      { optionId: "Keep planning", name: "Keep planning", kind: "reject_once" },
    ],
  };
}

function seed(engine: EngineId, withIntent: boolean): string {
  const sessionId = "test-plan-annot-" + engine + "-" + String(withIntent);
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        title: "test",
        cwd: "D:\\test",
        chatMode: "work",
        engine,
        status: "awaiting",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as unknown as SessionMeta,
    ],
    ui: {
      [sessionId]: {
        messages: [planMsg(withIntent)],
        models: { current: engine, available: [] },
        modes: { current: "default", available: ["default"], planMode: true },
        commands: [],
      },
    },
    snoozedDecisions: {},
    queues: {},
  });
  return sessionId;
}

afterEach(() => {
  annotationCache.clear();
  vi.restoreAllMocks();
});

async function render(sessionId: string): Promise<{ host: HTMLElement; root: ReturnType<typeof createRoot> }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<PermissionSheet sessionId={sessionId} />); });
  return { host, root };
}

describe("桌面计划评审卡批注层（planReviewIntent）", () => {
  it("★ 带 planReviewIntent 的提问卡升格可批注容器；普通提问卡保持原限高", async () => {
    const planSession = seed("dsh", true);
    const { host, root } = await render(planSession);
    expect(host.querySelector(".max-h-72"), "计划评审卡必须升格为可批注容器").not.toBeNull();
    root.unmount();
    host.remove();

    const plainSession = seed("dsh", false);
    const plain = await render(plainSession);
    expect(plain.host.querySelector(".max-h-72"), "普通提问卡不得升格可批注容器").toBeNull();
    expect(plain.host.querySelector(".max-h-44"), "普通提问卡保持原限高").not.toBeNull();
    plain.root.unmount();
    plain.host.remove();
  });

  it("★ 提交走提问卡原生通道（带 note），不新开 prompt", async () => {
    const calls: Array<{ method: string; payload: unknown }> = [];
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...((window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots ?? {}),
      sessionAnswerPermission: vi.fn(async (payload: unknown) => { calls.push({ method: "answer", payload }); }),
      sessionPrompt: vi.fn(async (payload: unknown) => { calls.push({ method: "prompt", payload }); }),
    };
    const sessionId = seed("dsh", true);
    const { host, root } = await render(sessionId);
    const input = host.querySelector<HTMLInputElement>("input");
    expect(input, "提问卡底部必须有自定义回答输入行").not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input!, "把第二步拆细");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const answerCall = calls.find((c) => c.method === "answer");
    expect(answerCall, "dsh 必须走原生 custom 通道").toBeTruthy();
    expect((answerCall!.payload as { note?: string }).note).toContain("把第二步拆细");
    expect(calls.some((c) => c.method === "prompt"), "不得新开 prompt").toBe(false);
    root.unmount();
    host.remove();
  });

  it("★ kimi plan_review 多方案：label/description 同显，点击回传本地 optionId", async () => {
    const calls: unknown[] = [];
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...((window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots ?? {}),
      sessionAnswerPermission: vi.fn(async (payload: unknown) => { calls.push(payload); }),
    };
    const sessionId = "test-kimi-plan-options";
    const requestId = "req-kimi-plan-options";
    const msg: UnifiedMessage = {
      id: "permission-kimi-plan-options",
      kind: "permission",
      createdAt: Date.now(),
      turnId: 1,
      requestId,
      title: "ExitPlanMode",
      body: "# 两种实施方案",
      planReview: true,
      options: [
        { optionId: "plan:0", name: "方案 A（推荐）", kind: "allow_once", description: "复用现有适配层，改动最小" },
        { optionId: "plan:1", name: "方案 B", kind: "allow_once", description: "新增独立通道，隔离更彻底" },
        { optionId: "reject", name: "拒绝", kind: "reject_once" },
      ],
    };
    useChatStore.setState({
      sessions: [{ id: sessionId, title: "test", cwd: "/tmp/test", chatMode: "work", engine: "kimi", status: "awaiting", createdAt: Date.now(), updatedAt: Date.now() } as unknown as SessionMeta],
      ui: {
        [sessionId]: {
          messages: [msg],
          models: { current: "kimi", available: [] },
          modes: { current: "default", available: ["default"], planMode: true },
          commands: [],
        },
      },
      snoozedDecisions: {},
      queues: {},
    });
    const { host, root } = await render(sessionId);
    expect(host.textContent).toContain("复用现有适配层，改动最小");
    expect(host.textContent).toContain("新增独立通道，隔离更彻底");
    const optionB = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("方案 B"));
    expect(optionB).toBeTruthy();
    expect(optionB?.className).toContain("w-full");
    await act(async () => { optionB!.click(); });
    expect(calls[0]).toMatchObject({ sessionId, requestId, optionId: "plan:1" });
    root.unmount();
    host.remove();
  });
});
