/**
 * @vitest-environment jsdom
 *
 * 赛马执行过程抽屉回归：必须与主对话同一条渲染管线（StreamItems），
 * 而不是把 thinking / tool_call 拍平成纯文字行。
 *  - 已结束回合：过程块折叠成 Worked for Xs，思考原文不裸露；
 *  - 进行中回合：活动窗显示 Running / Thinking / 工具行，思考可点开原文；
 *  - hideTurnStats：过滤 turn_end 统计行但保留回合折叠边界；
 *  - 人工补充指令（race.steer）：入口只给运行中的执行者/审计员，引擎 ACK
 *    后才回执成功；拒绝如实报错并保留草稿（见文件尾部 describe）。
 *  - 补充指令的文档附件（PDF 等）：随 race.steer 的 attachments 上送，与图片
 *    同口径（ACK 清空 / 拒绝保留 / 换道清空）。可失败性（契约 203）：去掉
 *    race.steer 载荷里的 attachments 后这两条用例实测转红。
 */
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import RaceLaneSheet from "./RaceLaneSheet";
import { buildRenderItems } from "./StreamItems";
import { client, useRemoteStore } from "../store/remoteStore";
import { useI18nStore } from "../i18n";
import type { RemoteMessage } from "../rpc/protocol";
import type { RaceRole } from "@shared/race";
import type { RaceViewModel } from "@shared/raceViewModel";
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from "@test/raceViewModelFixture";
import { RpcError } from "../rpc/client";

const callMock = vi.spyOn(client, "call");

function makeLaneRace(
  overrides: TestRaceGroupOverrides = {},
  vmOverrides: Partial<RaceViewModel<string>> = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: "r1",
      prompt: "race prompt",
      stage: "planning",
      roles: { racerB: { engine: "kimi", modelId: "kimi-k2" } },
      sessions: { racerB: "sess-race-b" },
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    },
    vmOverrides as Partial<RaceViewModel>,
    { includeBodies: false, ...options },
  );
}

const RACE_BASE = makeLaneRace({}, {}, { sessionStatuses: { racerB: "running" } });
const RACE: RaceViewModel<string> = {
  ...RACE_BASE,
  roleViews: {
    ...RACE_BASE.roleViews,
    racerB: { ...RACE_BASE.roleViews.racerB!, inputTokens: 1234, outputTokens: 567 },
  },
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

/** 执行环节：执行者会话运行中 —— 人工补充指令入口开放的基准场景。 */
const BUILDER_BASE = makeLaneRace(
  {
    stage: "building",
    roles: { builder: { engine: "claude", modelId: "claude-sonnet-4-5" } },
    sessions: { builder: "sess-builder" },
  },
  {},
  { sessionStatuses: { builder: "running" } },
);
const BUILDER_RACE: RaceViewModel<string> = {
  ...BUILDER_BASE,
  roleViews: {
    ...BUILDER_BASE.roleViews,
    builder: { ...BUILDER_BASE.roleViews.builder!, inputTokens: 800, outputTokens: 120 },
  },
};

/** 审计环节：审计员会话运行中。 */
const AUDITOR_RACE: RaceViewModel<string> = makeLaneRace(
  {
    stage: "auditing",
    roles: { auditor: { engine: "codex", modelId: "gpt-5" } },
    sessions: { auditor: "sess-auditor" },
  },
  {},
  { sessionStatuses: { auditor: "running" } },
);

/** 执行者已停跑（会话已关闭）：泳道「已停止」，不应再有人工插话入口。 */
const STOPPED_BUILDER_RACE: RaceViewModel<string> = makeLaneRace(
  {
    stage: "building",
    roles: { builder: { engine: "claude", modelId: "claude-sonnet-4-5" } },
    sessions: { builder: "sess-builder" },
  },
  {},
  { sessionStatuses: { builder: "closed" } },
);

/** race.steer 实参（组件下发形状：文本与图片/文档至少其一）。 */
interface SteerParams {
  raceId: string;
  role: RaceRole;
  text: string;
  images?: { mime: string; dataBase64: string }[];
  attachments?: { name?: string; mime: string; dataBase64: string }[];
}

function seedLane(
  role: RaceRole,
  items: RemoteMessage[],
  steer?: (params: SteerParams) => Promise<unknown>,
): void {
  useRemoteStore.setState({
    raceMessages: { [`r1:${role}`]: items },
    approvals: [],
    toast: null,
  });
  callMock.mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
    if (method === "race.messages") return { total: items.length, items };
    if (method === "race.steer") return steer ? await steer(params as SteerParams) : { delivery: "steered" };
    return {};
  });
}

async function renderSheet(
  items: RemoteMessage[],
  opts: { race?: RaceViewModel<string>; role?: RaceRole; steer?: (params: SteerParams) => Promise<unknown>; onTune?: (role: RaceRole) => void } = {},
): Promise<{ root: Root; host: HTMLDivElement }> {
  const race = opts.race ?? RACE;
  const role = opts.role ?? "racerB";
  seedLane(role, items, opts.steer);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<RaceLaneSheet raceId="r1" race={race} role={role} onClose={() => undefined} onTune={opts.onTune} />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  return { root, host };
}

async function clickEl(el: Element | null | undefined): Promise<void> {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function typeInto(el: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 选择文档：文档选择器与图片选择器分离（accept 串由共享 MIME 表派生，含 application/pdf）。 */
async function pickDoc(host: HTMLElement, file: File): Promise<void> {
  const input = host.querySelector<HTMLInputElement>('input[type="file"][accept*="application/pdf"]');
  await act(async () => {
    if (!input) return;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((res) => setTimeout(res, 20));
  });
}

function findSendButton(host: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes("发送"));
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
    // 工具行标签走动宾去重（0022625d）：命令类行显示 "Ran" + 命令原文，不再显示工具名 "Bash"。
    expect(r.host.textContent ?? "").toContain("Ran");
    // 思考默认单行锁高：完整正文不自动展开，同行预览展示主题（ΔH = 0）。
    expect(r.host.querySelector("[data-thinking-body]")).toBeNull();
    expect(r.host.querySelector("[data-thinking-preview]")?.textContent).toContain("Let me search common dev directories.");
    const thinkBtn = Array.from(r.host.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Thinking"),
    );
    expect(thinkBtn).toBeTruthy();
    await act(async () => {
      thinkBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(r.host.textContent ?? "").toContain("Let me search common dev directories.");
  });

  it("完整对话脉络：继承消息不进入过程流，交接与裁剪说明按整列排列", async () => {
    const race: RaceViewModel<string> = {
      ...RACE,
      roleViews: {
        ...RACE.roleViews,
        racerB: {
          ...RACE.roleViews.racerB!,
          contextHandover: { channel: 'text', turns: 1, seedCount: 2, chars: 80, droppedToolOutputs: 2 },
        },
      },
    };
    // 真实 wire 已由 race.messages 切片，不再含宿主历史；客户端不得二次切片。
    const r = await renderSheet(RUNNING_MSGS, { race });
    root = r.root;
    expect(r.host.textContent).toContain('继续搜索');
    const hint = r.host.querySelector('[data-testid="race-context-handover"]');
    const copy = hint?.querySelector('[data-testid="race-context-handover-copy"]');
    const trimmed = hint?.querySelector('[data-testid="race-context-handover-trimmed"]');
    expect(hint?.className).toContain('items-start');
    expect(hint?.children).toHaveLength(2);
    expect(hint?.querySelector('svg')?.getAttribute('class')).toContain('mt-1');
    expect(copy?.className).toContain('min-w-0');
    expect(copy?.children).toHaveLength(2);
    expect(copy?.firstElementChild?.className).toContain('block');
    expect(trimmed?.className).toContain('block');
    expect(hint?.textContent).toContain('已注入筛选后的对话上下文 · 1 轮');
    expect(hint?.textContent).toContain('文本重放');
    expect(hint?.textContent).toContain('含工具输出裁剪');
  });

  it("协议级仅排定注入时显示待注入，不提前宣称已完成", async () => {
    const race: RaceViewModel<string> = {
      ...RACE,
      roleViews: {
        ...RACE.roleViews,
        racerB: {
          ...RACE.roleViews.racerB!,
          contextHandover: { channel: 'native', turns: 2, seedCount: 2, chars: 0, pending: true },
        },
      },
    };
    const r = await renderSheet(RUNNING_MSGS, { race });
    root = r.root;
    const hint = r.host.querySelector('[data-testid="race-context-handover"]')?.textContent ?? '';
    expect(hint).toContain('等待首条任务投递');
    expect(hint).toContain('· 2 轮');
    expect(hint).not.toContain('已注入筛选后的对话上下文');
    expect(r.host.querySelector('[data-testid="race-context-handover-copy"]')?.children).toHaveLength(1);
    expect(r.host.querySelector('[data-testid="race-context-handover-trimmed"]')).toBeNull();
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
    const finishedRaceBase = makeLaneRace(
      { artifacts: { planB: "plan B" } },
      {},
      { sessionStatuses: { racerB: "idle" } },
    );
    const finishedRace: RaceViewModel<string> = {
      ...finishedRaceBase,
      roleViews: {
        ...finishedRaceBase.roleViews,
        racerB: { ...finishedRaceBase.roleViews.racerB!, inputTokens: 1234, outputTokens: 567 },
      },
    };
    seedLane("racerB", CLOSED_MSGS);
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

  it("抽屉头部：显示角色耗时并按秒走针，停表冻结且无计时字段时不渲染占位", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const runningTimedRace = makeLaneRace(
        {
          roleAt: { racerB: 100_000 - 65_000 },
        },
        {},
        {
          now: 100_000,
          sessionStatuses: { racerB: "running" },
        },
      );
      seedLane("racerB", RUNNING_MSGS);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const r = createRoot(host);
      root = r;

      await act(async () => {
        r.render(<RaceLaneSheet raceId="r1" race={runningTimedRace} role="racerB" onClose={() => undefined} />);
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(host.querySelector('[data-testid="race-role-elapsed"]')?.textContent).toBe("· 1m 05s");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(host.querySelector('[data-testid="race-role-elapsed"]')?.textContent).toBe("· 1m 07s");

      // 同角色停表时若收到较小的滞后样本，按高水位冻结在 1m 07s 不倒退
      const stoppedSameRace = makeLaneRace(
        {
          artifacts: { planB: "done" },
          stats: {
            planning: {
              durationMs: 64_000,
              inputTokens: 0,
              outputTokens: 0,
              roleDurations: { racerB: 64_000 },
            },
          },
        },
        {},
        { sessionStatuses: { racerB: "idle" } },
      );
      await act(async () => {
        r.render(<RaceLaneSheet raceId="r1" race={stoppedSameRace} role="racerB" onClose={() => undefined} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(host.querySelector('[data-testid="race-role-elapsed"]')?.textContent).toBe("· 1m 07s");

      // 新场次已冲线保留本阶段用时；无计时字段则不渲染占位
      const finishedTimedRace = makeLaneRace(
        {
          id: "r2",
          artifacts: { planB: "done" },
          stats: {
            planning: {
              durationMs: 45_000,
              inputTokens: 0,
              outputTokens: 0,
              roleDurations: { racerB: 45_000 },
            },
          },
        },
        {},
        { sessionStatuses: { racerB: "idle" } },
      );
      await act(async () => {
        r.render(<RaceLaneSheet raceId="r2" race={finishedTimedRace} role="racerB" onClose={() => undefined} />);
      });
      expect(host.querySelector('[data-testid="race-role-elapsed"]')?.textContent).toBe("· 45s");

      await act(async () => {
        r.render(<RaceLaneSheet raceId="r1" race={RACE} role="racerB" onClose={() => undefined} />);
      });
      expect(host.querySelector('[data-testid="race-role-elapsed"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * 💬 人工补充指令（race.steer）回归：入口只属于**运行中的执行者/审计员**，
 * 且只在**引擎确认注入**后才回执成功 —— 不可注入必须如实报错并原样保留草稿，
 * 严禁「排队到下一条」假成功（执行/审计常常没有下一条 prompt）。
 */
describe("RaceLaneSheet 人工补充指令（执行者/审计员运行中）", () => {
  let root: Root | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: "zh" });
    callMock.mockClear();
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    useRemoteStore.setState({ toast: null });
  });

  it("运行中执行者：打开 → 发送 race.steer → 引擎 ACK 后才回执成功并收起输入器", async () => {
    const { promise: steerAck, resolve: resolveSteer } = Promise.withResolvers<unknown>();
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder", steer: () => steerAck });
    root = r.root;

    const toggle = r.host.querySelector('button[aria-label="补充指令"]');
    expect(toggle).not.toBeNull();
    await clickEl(toggle);

    const textarea = r.host.querySelector("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea!.getAttribute("placeholder") ?? "").toContain("引擎受理");
    // 空草稿（无文本无图片）不可发送
    expect(findSendButton(r.host)?.disabled).toBe(true);

    const draft = "补充：先跑全量回归测试";
    await typeInto(textarea!, draft);
    const sendBtn = findSendButton(r.host);
    expect(sendBtn?.disabled).toBe(false);

    await clickEl(sendBtn);
    // 引擎尚未确认：不乐观假成功 —— 输入器保持打开、草稿原样、发送态复位前禁点
    expect(useRemoteStore.getState().toast).toBeNull();
    expect(r.host.querySelector("textarea")?.value).toBe(draft);
    expect(findSendButton(r.host)?.disabled).toBe(true);

    await act(async () => {
      resolveSteer({ delivery: "steered" });
      await new Promise((res) => setTimeout(res, 0));
    });
    // 引擎确认后才如实回执，并收起输入器、清空草稿
    expect(useRemoteStore.getState().toast?.message).toContain("引擎已受理");
    expect(r.host.querySelector("textarea")).toBeNull();

    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    expect(r.host.querySelector("textarea")?.value).toBe("");

    const steerArgs = callMock.mock.calls.find(([method]) => method === "race.steer")?.[1] as SteerParams;
    expect(steerArgs).toMatchObject({ raceId: "r1", role: "builder", text: draft });
    expect(steerArgs?.images).toBeUndefined();
  });

  it("引擎拒绝注入：如实报错不假成功，草稿保留且可重试", async () => {
    let failing = true;
    const r = await renderSheet(RUNNING_MSGS, {
      race: BUILDER_RACE,
      role: "builder",
      steer: () =>
        failing
          ? Promise.reject(new RpcError(4009, "race_steer_unsupported"))
          : Promise.resolve({ delivery: "steered" }),
    });
    root = r.root;

    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    const draft = "补充：这次一定要带上审计证据";
    await typeInto(r.host.querySelector("textarea")!, draft);
    await clickEl(findSendButton(r.host));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });

    // 拒绝必须明确未送达，不暴露机器原因码或误报成功。
    const failedToast = useRemoteStore.getState().toast?.message ?? "";
    expect(failedToast).toContain("未收到指令");
    expect(failedToast).not.toContain("已向");
    // 草稿原样保留、输入器未收起、发送钮恢复可重试
    expect(r.host.querySelector("textarea")?.value).toBe(draft);
    expect(findSendButton(r.host)?.disabled).toBe(false);

    // 重试成功后才回执并收起
    failing = false;
    await clickEl(findSendButton(r.host));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(r.host.querySelector("textarea")).toBeNull();
    expect(useRemoteStore.getState().toast?.message).toContain("引擎已受理");
    expect(callMock.mock.calls.filter(([method]) => method === "race.steer")).toHaveLength(2);
  });

  it("换泳道后迟到的旧 ACK 不覆盖新泳道草稿或成功提示", async () => {
    const { promise: oldAck, resolve: resolveOld } = Promise.withResolvers<unknown>();
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder", steer: () => oldAck });
    root = r.root;
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    await typeInto(r.host.querySelector("textarea")!, "旧泳道补充");
    await clickEl(findSendButton(r.host));

    await act(async () => {
      seedLane("auditor", RUNNING_MSGS);
      r.root.render(<RaceLaneSheet raceId="r1" race={AUDITOR_RACE} role="auditor" onClose={() => undefined} />);
    });
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    await typeInto(r.host.querySelector("textarea")!, "新泳道草稿");
    await act(async () => {
      resolveOld({ delivery: "steered" });
      await Promise.resolve();
    });
    expect(r.host.querySelector("textarea")?.value).toBe("新泳道草稿");
    expect(useRemoteStore.getState().toast).toBeNull();
  });

  it("规划阶段运行中的选手没有人工插话入口（严禁污染竞赛公平）", async () => {
    const r = await renderSheet(RUNNING_MSGS); // RACE：planning + racerB 运行中
    root = r.root;
    // 泳道确实是「运行中」而非没渲染出来 —— 缺席不能是渲染失败造成的假阴性
    expect(r.host.textContent ?? "").toContain("进行中");
    expect(r.host.querySelector('button[aria-label="补充指令"]')).toBeNull();
    expect(r.host.querySelector("textarea")).toBeNull();
  });

  it("已停止的执行者没有人工插话入口", async () => {
    const r = await renderSheet(RUNNING_MSGS, { race: STOPPED_BUILDER_RACE, role: "builder" });
    root = r.root;
    expect(r.host.textContent ?? "").toContain("已停止");
    expect(r.host.querySelector('button[aria-label="补充指令"]')).toBeNull();
    expect(r.host.querySelector("textarea")).toBeNull();
  });

  it("执行者运行中转停：输入器立即收起、入口同步消失", async () => {
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder" });
    root = r.root;
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    expect(r.host.querySelector("textarea")).not.toBeNull();

    await act(async () => {
      r.root.render(<RaceLaneSheet raceId="r1" race={STOPPED_BUILDER_RACE} role="builder" onClose={() => undefined} />);
    });

    expect(r.host.textContent ?? "").toContain("已停止");
    expect(r.host.querySelector('button[aria-label="补充指令"]')).toBeNull();
    expect(r.host.querySelector("textarea")).toBeNull();
  });

  it("审计员运行中同样开放入口", async () => {
    const r = await renderSheet(RUNNING_MSGS, { race: AUDITOR_RACE, role: "auditor" });
    root = r.root;
    expect(r.host.textContent ?? "").toContain("进行中");
    const toggle = r.host.querySelector('button[aria-label="补充指令"]');
    expect(toggle).not.toBeNull();
    await clickEl(toggle);
    const textarea = r.host.querySelector("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea!.getAttribute("placeholder") ?? "").toContain("引擎受理");
  });

  it("仅图片草稿：编码完成后即可发送，图片随 race.steer 载荷下发，ACK 后草稿清空", async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((_blob: Blob) => "blob:mock-steer-preview");
    URL.revokeObjectURL = vi.fn();
    try {
      const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder" });
      root = r.root;
      await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));

      const fileInput = r.host.querySelector('input[type="file"]');
      expect(fileInput).not.toBeNull();
      // gif 走原样透传编码（jsdom 无 canvas，PNG 解码链不可用），FileReader 真读字节
      const gif = new File(["fake-gif-content"], "steer.gif", { type: "image/gif" });
      await act(async () => {
        Object.defineProperty(fileInput, "files", { value: [gif], configurable: true });
        fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((res) => setTimeout(res, 20));
      });

      // 编码完成：占位 blob 已换成自包含 data URL 缩略图
      expect(r.host.querySelector('img[src^="data:image/gif;base64,"]')).not.toBeNull();
      // 仅图片、无文本也可发送
      expect(findSendButton(r.host)?.disabled).toBe(false);

      await clickEl(findSendButton(r.host));
      await act(async () => {
        await new Promise((res) => setTimeout(res, 0));
      });

      const steerArgs = callMock.mock.calls.find(([method]) => method === "race.steer")?.[1] as SteerParams;
      expect(steerArgs).toMatchObject({ raceId: "r1", role: "builder", text: "" });
      expect(steerArgs?.images?.[0]?.mime).toBe("image/gif");
      expect((steerArgs?.images?.[0]?.dataBase64 ?? "").length).toBeGreaterThan(0);

      // ACK 后输入器收起、图片草稿清空
      expect(useRemoteStore.getState().toast?.message).toContain("引擎已受理");
      expect(r.host.querySelector("textarea")).toBeNull();
      expect(r.host.querySelector('img[src^="data:image/gif;base64,"]')).toBeNull();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("文档附件：选择 PDF → chip 上屏 → race.steer 上送 attachments → ACK 后清空", async () => {
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder" });
    root = r.root;
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));

    // 输入器底栏图片按钮旁有文件入口
    const labels = [...r.host.querySelectorAll("button")].map((b) => b.textContent ?? "");
    expect(labels.some((text) => text.includes("添加文件"))).toBe(true);

    await pickDoc(r.host, new File(["%PDF-1.4 fake"], "补充材料.pdf", { type: "application/pdf" }));
    // 文档 chip 上屏（名称），且仅文档、无文本也可发送
    expect(r.host.textContent ?? "").toContain("补充材料.pdf");
    expect(findSendButton(r.host)?.disabled).toBe(false);

    await clickEl(findSendButton(r.host));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });

    const steerArgs = callMock.mock.calls.find(([method]) => method === "race.steer")?.[1] as SteerParams;
    expect(steerArgs).toMatchObject({ raceId: "r1", role: "builder", text: "" });
    expect(steerArgs?.images).toBeUndefined();
    expect(steerArgs?.attachments).toHaveLength(1);
    expect(steerArgs?.attachments?.[0]).toMatchObject({ name: "补充材料.pdf", mime: "application/pdf" });
    expect((steerArgs?.attachments?.[0]?.dataBase64 ?? "").length).toBeGreaterThan(0);

    // ACK 后输入器收起；重开时文档草稿已清空
    expect(useRemoteStore.getState().toast?.message).toContain("引擎已受理");
    expect(r.host.querySelector("textarea")).toBeNull();
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    expect(r.host.textContent ?? "").not.toContain("补充材料.pdf");
  });

  it("从「添加文件」选中图片：自动分流至引导图片草稿并随 race.steer 的 images 上送", async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((f: Blob) => `blob:lane-${f instanceof File ? f.name : "img"}`);
    URL.revokeObjectURL = vi.fn();
    try {
      const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder" });
      root = r.root;
      await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));

      await pickDoc(r.host, new File(["GIF89a-steer"], "参考图.gif", { type: "image/gif" }));
      await act(async () => {
        await new Promise((res) => setTimeout(res, 40));
      });

      expect(useRemoteStore.getState().toast).toBeNull();
      expect(findSendButton(r.host)?.disabled).toBe(false);

      await clickEl(findSendButton(r.host));
      await act(async () => {
        await new Promise((res) => setTimeout(res, 0));
      });

      const steerArgs = callMock.mock.calls.find(([method]) => method === "race.steer")?.[1] as SteerParams;
      expect(steerArgs?.images).toHaveLength(1);
      expect(steerArgs?.images?.[0]).toMatchObject({ mime: "image/gif" });
      expect((steerArgs?.images?.[0]?.dataBase64 ?? "").length).toBeGreaterThan(0);
      expect(steerArgs?.attachments).toBeUndefined();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("文档附件：引擎拒绝注入时草稿保留，重试仍带同一文档", async () => {
    let failing = true;
    const r = await renderSheet(RUNNING_MSGS, {
      race: BUILDER_RACE,
      role: "builder",
      steer: () =>
        failing
          ? Promise.reject(new RpcError(4009, "race_steer_unsupported"))
          : Promise.resolve({ delivery: "steered" }),
    });
    root = r.root;
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    await pickDoc(r.host, new File(["%PDF-1.4 retry"], "重试.pdf", { type: "application/pdf" }));
    await clickEl(findSendButton(r.host));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });

    // 拒绝如实报错，文档草稿原样保留、发送钮可重试
    expect(useRemoteStore.getState().toast?.message ?? "").toContain("未收到指令");
    expect(r.host.textContent ?? "").toContain("重试.pdf");
    expect(findSendButton(r.host)?.disabled).toBe(false);

    failing = false;
    await clickEl(findSendButton(r.host));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    expect(r.host.querySelector("textarea")).toBeNull();
    const steerCalls = callMock.mock.calls.filter(([method]) => method === "race.steer");
    expect(steerCalls).toHaveLength(2);
    expect((steerCalls[1]![1] as SteerParams).attachments?.[0]?.name).toBe("重试.pdf");
  });

  it("换泳道清空文档草稿（与图片同口径）", async () => {
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: "builder" });
    root = r.root;
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    await pickDoc(r.host, new File(["%PDF-1.4 lane"], "旧泳道.pdf", { type: "application/pdf" }));
    expect(r.host.textContent ?? "").toContain("旧泳道.pdf");

    await act(async () => {
      seedLane("auditor", RUNNING_MSGS);
      r.root.render(<RaceLaneSheet raceId="r1" race={AUDITOR_RACE} role="auditor" onClose={() => undefined} />);
    });
    await clickEl(r.host.querySelector('button[aria-label="补充指令"]'));
    expect(r.host.textContent ?? "").not.toContain("旧泳道.pdf");
    expect(findSendButton(r.host)?.disabled).toBe(true);
  });
});

/**
 * 单角色停止 / 重试 / 换角色（2026-10-27 用户报障：手机端只有整场「中止」）。
 * 三个动作都收在抽屉头部，与整场 race.stop 严格解耦。
 */
describe('RaceLaneSheet 单角色操作', () => {
  let root: Root | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = '';
  });

  const btn = (host: HTMLElement, label: string): HTMLButtonElement | null =>
    host.querySelector(`button[aria-label="${label}"]`);

  it('运行中：头部提供「停止此角色」，走 race.stopRole 而非整场中止', async () => {
    const stopRaceRole = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ stopRaceRole });
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: 'builder' });
    root = r.root;

    const stop = btn(r.host, '停止此角色');
    expect(stop).not.toBeNull();
    await clickEl(stop);
    expect(stopRaceRole).toHaveBeenCalledWith('r1', 'builder');
  });

  it('已停止：头部提供重试（执行者无单角色补跑通道 → resume 重跑当前阶段）', async () => {
    const resumeRace = vi.fn().mockResolvedValue(undefined);
    useRemoteStore.setState({ resumeRace });
    const r = await renderSheet([], { race: STOPPED_BUILDER_RACE, role: 'builder' });
    root = r.root;

    const retry = btn(r.host, '重试');
    expect(retry).not.toBeNull();
    await clickEl(retry);
    expect(resumeRace).toHaveBeenCalledWith('r1');
  });

  it('⚙ 调整角色：回传当前角色（预聚焦该角色）', async () => {
    const onTune = vi.fn();
    const r = await renderSheet(RUNNING_MSGS, { race: BUILDER_RACE, role: 'builder', onTune });
    root = r.root;

    const tune = btn(r.host, '调整角色');
    expect(tune).not.toBeNull();
    await clickEl(tune);
    expect(onTune).toHaveBeenCalledWith('builder');
  });

  it('打断态：抽屉内不出现 ⚙（页面级横幅独占入口，契约 352），且会话真在飞（running）时仍显示「停止此角色」与展开流、禁重试禁 steer', async () => {
    const interruptedRunning = makeLaneRace(
      {
        stage: 'building',
        roles: { builder: { engine: 'claude', modelId: 'claude-sonnet-4-5' } },
        sessions: { builder: 'sess-builder' },
        interrupted: true,
        error: '自动发送已拦截（会话正忙（running））',
      },
      {},
      { sessionStatuses: { builder: 'running' } },
    );
    const r = await renderSheet(RUNNING_MSGS, {
      race: interruptedRunning,
      role: 'builder',
      onTune: vi.fn(),
    });
    root = r.root;
    expect(btn(r.host, '调整角色')).toBeNull();
    // 真正在飞的会话即使带 interrupted 也如实显示进行中与停止入口，不折叠为 Worked for，不误出重试/steer。
    expect(r.host.textContent).toContain('进行中');
    expect(r.host.textContent).not.toContain('已停止');
    expect(btn(r.host, '停止此角色')).not.toBeNull();
    expect(btn(r.host, '重试')).toBeNull();
    expect(r.host.querySelector('button[aria-label="补充指令"]')).toBeNull();
    expect(r.host.textContent).not.toContain('Worked for');
  });

  it('长回合超过 120 条时：展示顶部加载更早入口，点击后前插最早历史且后续轮询保留前缀', async () => {
    const all: RemoteMessage[] = Array.from({ length: 145 }, (_, i) => ({
      kind: 'text',
      id: `lane-m-${i}`,
      turnId: i,
      text: `lane line ${i}`,
      streaming: false,
      createdAt: i * 10,
    }));

    const { windowFromTail, mergeTailWindow, applyOlderSlice, olderPageAnchorId } = await import('../pages/messageWindow');
    const loadRaceMessages = vi.fn().mockImplementation(async () => {
      const tail = all.slice(-120);
      const key = 'r1:builder';
      const prev = useRemoteStore.getState().raceMessageWindows[key];
      const next = prev ? mergeTailWindow(prev, all.length, tail) : windowFromTail('r1:builder:sBuild', all.length, tail);
      useRemoteStore.setState({
        raceMessageWindows: { ...useRemoteStore.getState().raceMessageWindows, [key]: next },
        raceMessages: { ...useRemoteStore.getState().raceMessages, [key]: next.items },
      });
      return true;
    });
    const loadOlderRaceMessages = vi.fn().mockImplementation(async (_r, _role, opts) => {
      const key = 'r1:builder';
      const snap = useRemoteStore.getState().raceMessageWindows[key]!;
      const fetchStart = Math.max(0, snap.start - 80);
      const count = snap.start - fetchStart;
      expect(olderPageAnchorId(snap)).toBe(`lane-m-${snap.start}`);
      const slice = all.slice(fetchStart, fetchStart + count);
      opts?.beforeApply?.(Boolean(snap.gap));
      const res = applyOlderSlice(snap, snap, fetchStart, slice, all.length);
      if (!res || res === 'satisfied') return 'satisfied';
      useRemoteStore.setState({
        raceMessageWindows: { ...useRemoteStore.getState().raceMessageWindows, [key]: res.next },
        raceMessages: { ...useRemoteStore.getState().raceMessages, [key]: res.next.items },
      });
      return 'applied';
    });

    useRemoteStore.setState({
      raceViewModels: { [BUILDER_RACE.id]: BUILDER_RACE },
      raceMessages: {},
      raceMessageWindows: {},
      loadRaceMessages,
      loadOlderRaceMessages,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <RaceLaneSheet raceId="r1" race={BUILDER_RACE} role="builder" onClose={() => undefined} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 首屏只见最后 120 条（lane line 25..144），顶部出现「加载更早消息」按钮
    expect(host.textContent).toContain('lane line 25');
    expect(host.textContent).not.toContain('lane line 0');
    const olderBtn = host.querySelector<HTMLButtonElement>('[data-testid="stream-pane-load-older"]');
    expect(olderBtn).not.toBeNull();

    // 点击加载更早消息 → 回到最早一条且顶部入口随之收起
    await act(async () => {
      olderBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadOlderRaceMessages).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('lane line 0');
    expect(host.querySelector('[data-testid="stream-pane-load-older"]')).toBeNull();

    // 下一轮 2s tail 轮询追平最新输出时，先前加载的 lane line 0 仍保留不丢失
    all.push({
      kind: 'text',
      id: 'lane-m-145',
      turnId: 145,
      text: 'lane line 145',
      streaming: false,
      createdAt: 1450,
    });
    await act(async () => {
      await loadRaceMessages('r1', 'builder');
    });
    expect(host.textContent).toContain('lane line 0');
    expect(host.textContent).toContain('lane line 145');
  });

  it('契约 339：非运行态抽屉首拉未完成前隐藏旧缓存分页入口，就绪后恢复', async () => {
    const { windowFromTail } = await import('../pages/messageWindow');
    const stoppedRace = { ...STOPPED_BUILDER_RACE, sessions: { builder: 'sBuild' } };
    const cached = Array.from({ length: 120 }, (_, i) => ({
      kind: 'text' as const,
      id: `c-${i}`,
      turnId: i + 30,
      text: `cached ${i + 30}`,
      streaming: false,
      createdAt: i,
    }));
    const win = windowFromTail('r1:builder:sBuild', 150, cached);

    let resolveFetch!: (ok: boolean) => void;
    const loadRaceMessages = vi.fn().mockImplementation(
      () => new Promise<boolean>((resolve) => { resolveFetch = resolve; }),
    );
    useRemoteStore.setState({
      raceViewModels: { [stoppedRace.id]: stoppedRace },
      raceMessages: { 'r1:builder': win.items },
      raceMessageWindows: { 'r1:builder': win },
      loadRaceMessages,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <RaceLaneSheet raceId="r1" race={stoppedRace} role="builder" onClose={() => undefined} />,
      );
    });

    expect(host.querySelector('[data-testid="stream-pane-load-older"]')).toBeNull();
    expect(host.textContent).not.toContain('cached 30');

    await act(async () => {
      resolveFetch(true);
      await Promise.resolve();
    });
    expect(host.textContent).toContain('cached 30');
    expect(host.querySelector('[data-testid="stream-pane-load-older"]')).not.toBeNull();
  });

  it('轮询出现窗口缺口时自动发起一次缺口回填且失败不死循环', async () => {
    const { mergeTailWindow, windowFromTail } = await import('../pages/messageWindow');
    const tail1 = Array.from({ length: 20 }, (_, i) => ({
      kind: 'text' as const,
      id: `g-${i}`,
      turnId: i,
      text: `g-${i}`,
      streaming: false,
      createdAt: i,
    }));
    const burstTail = Array.from({ length: 20 }, (_, i) => ({
      kind: 'text' as const,
      id: `g-${i + 50}`,
      turnId: i + 50,
      text: `g-${i + 50}`,
      streaming: false,
      createdAt: i + 50,
    }));
    const initial = windowFromTail('r1:builder:sBuild', 20, tail1);
    const gapped = mergeTailWindow(initial, 70, burstTail); // gap: [20, 50)
    expect(gapped.gap).toEqual({ start: 20, end: 50 });

    const loadRaceMessages = vi.fn().mockResolvedValue(true);
    const loadOlderRaceMessages = vi.fn().mockResolvedValue('failed');
    useRemoteStore.setState({
      raceViewModels: { [BUILDER_RACE.id]: BUILDER_RACE },
      raceMessages: { 'r1:builder': gapped.items },
      raceMessageWindows: { 'r1:builder': gapped },
      loadRaceMessages,
      loadOlderRaceMessages,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <RaceLaneSheet raceId="r1" race={BUILDER_RACE} role="builder" onClose={() => undefined} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadOlderRaceMessages).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-testid="stream-pane-load-older"]')).not.toBeNull();
  });

  it('二次审计进行中（repairRound=1 首轮复审起）：抽屉头显示「复审中」且离场动画不闪回「等待中」，开放停止与补充指令', async () => {
    const reauditRace = makeLaneRace(
      {
        stage: 'auditing',
        repairRound: 1,
        audit: { passed: false, issues: ['历史问题'], body: 'audit' },
        roles: { auditor: { engine: 'codex', modelId: 'gpt-5' } },
        sessions: { auditor: 'sess-auditor' },
      },
      {},
      { sessionStatuses: { auditor: 'running' } },
    );
    const { root: renderedRoot, host } = await renderSheet(RUNNING_MSGS, {
      race: reauditRace,
      role: 'auditor',
    });
    root = renderedRoot;

    const text = host.textContent ?? '';
    expect(text).toContain('复审中');
    expect(text).not.toContain('已冲线');
    expect(text).not.toContain('🏁');
    expect(text).not.toContain('Worked for');
    expect(text).toContain('继续搜索');
    expect(host.querySelector('button[aria-label="停止此角色"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="补充指令"]')).not.toBeNull();

    // 抽屉关闭 240ms 离场动画期间（role=null）必须沿用 shownRole 保持「复审中」，不得闪回「等待中」
    await act(async () => {
      renderedRoot.render(<RaceLaneSheet raceId="r1" race={reauditRace} role={null} onClose={() => undefined} />);
    });
    expect(host.textContent).toContain('复审中');
    expect(host.textContent).not.toContain('等待中');
  });

  it('闭环三态抽屉校验：pending_review（待审阅 + 中性灰点无🏁）/ repairing（修复中）/ pending_reaudit（待复审且无按钮）', async () => {
    // 1) auditing 阶段执行者已交卷 → 「待审阅」+ 中性灰点 var(--line)、无 🏁、已结束过程折叠为 Worked for
    const pendingReviewRace = makeLaneRace(
      {
        stage: 'auditing',
        repairRound: 1,
        audit: { passed: false, issues: ['历史问题'], body: 'audit' },
        roles: { builder: { engine: 'codex', modelId: 'gpt-5' } },
        sessions: { builder: 'sess-builder' },
      },
      {},
      { sessionStatuses: { builder: 'idle' } },
    );
    const r1 = await renderSheet(CLOSED_MSGS, { race: pendingReviewRace, role: 'builder' });
    root = r1.root;
    expect(r1.host.textContent).toContain('待审阅');
    expect(r1.host.textContent).not.toContain('🏁');
    expect(r1.host.textContent).toContain('Worked for');
    const reviewDot = r1.host.querySelector("span[style*='border-radius: 99']") as HTMLElement | null;
    expect(reviewDot).not.toBeNull();
    expect(reviewDot?.style.background).toBe('var(--line)');

    // 2) repairing 阶段执行者运行中 → 「修复中」+ 停止与补充指令
    const repairingRace = makeLaneRace(
      {
        stage: 'repairing',
        repairRound: 1,
        roles: { builder: { engine: 'codex', modelId: 'gpt-5' } },
        sessions: { builder: 'sess-builder' },
      },
      {},
      { sessionStatuses: { builder: 'running' } },
    );
    await act(async () => {
      seedLane('builder', RUNNING_MSGS);
      r1.root.render(<RaceLaneSheet raceId="r1" race={repairingRace} role="builder" onClose={() => undefined} />);
    });
    expect(r1.host.textContent).toContain('修复中');
    expect(r1.host.querySelector('button[aria-label="停止此角色"]')).not.toBeNull();
    expect(r1.host.querySelector('button[aria-label="补充指令"]')).not.toBeNull();

    // 3) repairing / 二审 preparing 期间审计员 → 「待复审」，无停止/补充指令/重试按钮
    const pendingReauditRace = makeLaneRace(
      {
        stage: 'auditing',
        repairRound: 1,
        preparingRoles: ['auditor'],
        roles: { auditor: { engine: 'codex', modelId: 'gpt-5' } },
        sessions: { auditor: 'sess-auditor' },
      },
      {},
      { sessionStatuses: { auditor: 'idle' } },
    );
    await act(async () => {
      seedLane('auditor', CLOSED_MSGS);
      r1.root.render(<RaceLaneSheet raceId="r1" race={pendingReauditRace} role="auditor" onClose={() => undefined} />);
    });
    expect(r1.host.textContent).toContain('待复审');
    expect(r1.host.textContent).not.toContain('已停止');
    expect(r1.host.querySelector('button[aria-label="停止此角色"]')).toBeNull();
    expect(r1.host.querySelector('button[aria-label="补充指令"]')).toBeNull();
    expect(r1.host.querySelector('button[aria-label="重试"]')).toBeNull();
  });
});

describe("RaceLaneSheet 底部 RaceSteerRail 等待与退回交互", () => {
  let root: Root | null = null;

  beforeEach(() => {
    useI18nStore.setState({ locale: "zh" });
    callMock.mockClear();
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    useRemoteStore.setState({ toast: null });
  });

  it("渲染 accepted 与 returned 状态并支持撤回 / 移除 / 重发 / 编辑复用附件", async () => {
    const raceWithSteers: RaceViewModel<string> = {
      ...BUILDER_RACE,
      roleViews: {
        ...BUILDER_RACE.roleViews,
        builder: {
          ...BUILDER_RACE.roleViews.builder!,
          pendingSteers: [
            {
              id: "m-acc",
              sessionId: "sess-builder",
              text: "请先跑检查",
              attachmentCount: 0,
              createdAt: 1,
              elapsedMs: 5000,
              status: "accepted",
              confirmable: false,
              cancellable: true,
            },
            {
              id: "m-ret",
              sessionId: "sess-builder",
              text: "带上附图检查",
              attachmentCount: 2,
              createdAt: 1,
              status: "returned",
              returnReason: "engine",
              confirmable: true,
              cancellable: false,
            },
          ],
        },
      },
    };
    const r = await renderSheet(RUNNING_MSGS, { race: raceWithSteers, role: "builder" });
    root = r.root;

    const rail = r.host.querySelector("[data-race-steer-rail]");
    expect(rail).not.toBeNull();
    expect(rail?.textContent).toContain("1 条待读取");
    expect(rail?.textContent).toContain("1 条已退回");
    expect(rail?.textContent).toContain("不推送已读回执");
    expect(rail?.textContent).toContain("2 个附件");

    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    callMock.mockImplementation(async (method: string, params?: unknown) => {
      rpcCalls.push({ method, params });
      if (method === "race.cancelSteer") return "cancelled";
      if (method === "race.dismissSteer") return { ok: true };
      if (method === "race.steer") return { delivery: "steered" };
      return {};
    });

    await clickEl(rail?.querySelector('[data-race-steer-item="m-acc"] button[aria-label="撤回"]'));
    await clickEl(rail?.querySelector('[data-race-steer-item="m-ret"] button[aria-label="移除"]'));
    await clickEl(rail?.querySelector('[data-race-steer-item="m-ret"] button[aria-label="重发"]'));

    expect(rpcCalls.find((c) => c.method === "race.cancelSteer")?.params).toEqual({
      raceId: "r1",
      role: "builder",
      steerId: "m-acc",
    });
    expect(rpcCalls.find((c) => c.method === "race.dismissSteer")?.params).toEqual({
      raceId: "r1",
      role: "builder",
      steerId: "m-ret",
    });
    expect(rpcCalls.find((c) => c.method === "race.steer")?.params).toMatchObject({
      raceId: "r1",
      role: "builder",
      text: "带上附图检查",
      fromSteerId: "m-ret",
    });

    // 点编辑回填仅附件退回项：无新文件也可直接点发送，并附带 fromSteerId
    const editBtn = rail?.querySelector('[data-race-steer-item="m-ret"] button[aria-label="编辑"]');
    await clickEl(editBtn);
    expect(r.host.textContent).toContain("将沿用原退回指令的 2 个附件");
    expect(findSendButton(r.host)?.disabled).toBe(false);

    rpcCalls.length = 0;
    await clickEl(findSendButton(r.host));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 0));
    });
    const steerCall = rpcCalls.find((c) => c.method === "race.steer")?.params as Record<string, unknown>;
    expect(steerCall).toMatchObject({
      raceId: "r1",
      role: "builder",
      text: "带上附图检查",
      fromSteerId: "m-ret",
    });
    expect(typeof steerCall?.clientId).toBe("string");
  });
});
