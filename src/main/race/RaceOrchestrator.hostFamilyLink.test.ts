/**
 * 赛马角色会话的宿主家族挂接回归测试（2026-09-25 用户实证）。
 *
 * 背景：用户反馈「按更新时间排序，有赛马的对话为何不排到前面」。根因 ——
 * 赛马角色会话（`raceId`）此前**不带任何宿主挂接**（`parentId` 缺省），
 * 而侧栏/总控台/托盘/检索的「最近更新」排序一律走家族时间戳冒泡
 * （`computeFamilyTimestamps`，沿 `parentId` 链把子孙最大 `updatedAt` 冒泡
 * 给祖先）。没有这条边，角色会话跑得再久也顶不起宿主行：用户刚发起赛马、
 * 看着泳道在跑，宿主对话却沉在列表底部（实测某宿主显示 13:41 而角色已到 21:47）。
 *
 * 本文件锁住三件事：
 *  1. 角色会话（spawn 期经 raceId/parentSessionId）确实挂到宿主名下，
 *     且家族冒泡能把宿主顶到最前；
 *  2. 角色会话**自身**的 `updatedAt` 不被改写（展示时间与排序键解耦红线）；
 *  3. 总控台直发（无宿主）的赛马不挂挂接，行为不变；
 *  4. 历史数据补齐（`linkRaceRoleFamilies`）：2026-09-25 前落盘的角色会话
 *     没有 parentId，启动补齐后同样能顶起宿主行；已有挂接/宿主已删不动。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { computeFamilyTimestamps } from "@shared/sessionFamily";
import type { RaceCreateRequest, RaceGroup, RaceRoleConfigs } from "@shared/race";
import type { EngineId, SessionMeta } from "@shared/types";
import { SessionManager } from "../engine/SessionManager";
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from "./RaceOrchestrator";

const state = vi.hoisted(() => ({ dir: "" }));
vi.mock("electron", () => ({ app: { getPath: () => state.dir } }));
vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), "race-hostfamily-"));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ROLES: RaceRoleConfigs = {
  racerA: { engine: "codex", modelId: "m" },
  racerB: { engine: "codex", modelId: "m" },
  judge: { engine: "codex", modelId: "m" },
  builder: { engine: "codex", modelId: "m" },
  auditor: { engine: "codex", modelId: "m" },
};

/** 记录每次 spawn 的 spec，并返回稳定的角色会话 id（不真跑引擎）。 */
function makeHost(): { host: RaceSessionHost; spawns: RaceSpawnSpec[]; prompts: string[] } {
  const spawns: RaceSpawnSpec[] = [];
  const prompts: string[] = [];
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-${seq}`;
    },
    prompt: async (_sessionId, text) => { prompts.push(text); },
    cancelTurn: () => undefined,
    transcript: () => "",
    changesDigest: async () => "",
    onTurnEnded: () => () => undefined,
    emit: () => undefined,
    persist: () => undefined,
  };
  return { host, spawns, prompts };
}

function createReq(parentSessionId?: string): RaceCreateRequest {
  return {
    prompt: "把 X 改成 Y",
    cwd: "D:/repo",
    roles: ROLES,
    ...(parentSessionId ? { parentSessionId } : {}),
    preJudgeMode: "off",
  };
}

/** 只跑 create 的同步部分（spawn 在 safe 链里异步发起，await 一轮微任务即可）。 */
async function createAndSettle(orchestrator: RaceOrchestrator, req: RaceCreateRequest): Promise<RaceGroup> {
  const g = orchestrator.create(req);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  return g;
}

function makeSM(): SessionManager {
  return new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function injectMeta(sm: SessionManager, meta: Partial<SessionMeta> & { id: string }): SessionMeta {
  const full = {
    engine: "codex" as EngineId,
    title: meta.id,
    cwd: "D:/repo",
    chatMode: "work",
    modelId: "m",
    permissionMode: "default",
    planMode: false,
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...meta,
  } as SessionMeta;
  (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.set(meta.id, { meta: full });
  return full;
}

describe("赛马角色会话的宿主家族挂接", () => {
  it("有宿主时：每个角色会话都挂到宿主名下（parentSessionId 透传）", async () => {
    const { host, spawns } = makeHost();
    const orchestrator = new RaceOrchestrator(host);
    await createAndSettle(orchestrator, createReq("host-1"));

    expect(spawns.length).toBeGreaterThan(0);
    for (const spec of spawns) {
      expect(spec.raceId).toBeTruthy();
      expect(spec.parentSessionId).toBe("host-1");
    }
  });

  it("无宿主（总控台直发）：不挂家族边，行为不变", async () => {
    const { host, spawns } = makeHost();
    const orchestrator = new RaceOrchestrator(host);
    await createAndSettle(orchestrator, createReq());

    expect(spawns.length).toBeGreaterThan(0);
    for (const spec of spawns) expect(spec.parentSessionId).toBeUndefined();
  });

  it("快照模式任务书只带独立设计导语，不重复拼接赛事回看摘录", async () => {
    const { host, prompts } = makeHost();
    const orchestrator = new RaceOrchestrator(host);
    await createAndSettle(orchestrator, { ...createReq("host-1"), id: "race-ctx", contextSnapshotId: "race-ctx", contextSeed: "HOST_DIGEST_MUST_NOT_REPEAT" });
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.every((text) => text.includes("前序对话已通过独立历史会话注入"))).toBe(true);
    expect(prompts.every((text) => !text.includes("HOST_DIGEST_MUST_NOT_REPEAT"))).toBe(true);
  });

  it("家族冒泡：角色会话活动把宿主行顶到最前，且不改写宿主/角色自身 updatedAt", () => {
    // 宿主自身活动停在较早时刻，角色会话（子）跑到最新。
    const hostRow = { id: "host-1", updatedAt: 1000 };
    const roleA = { id: "role-a", parentId: "host-1", updatedAt: 9000 };
    const other = { id: "other", updatedAt: 5000 };

    const familyTimes = computeFamilyTimestamps([hostRow, roleA, other]);

    // 宿主排序键被角色会话顶到最新（此前缺挂接时恒为 1000 → 沉底）。
    expect(familyTimes.get("host-1")).toBe(9000);
    // 展示时间不被物理改写（红线：展示时间与排序键解耦）。
    expect(hostRow.updatedAt).toBe(1000);
    expect(roleA.updatedAt).toBe(9000);
    // 无挂接的普通会话不受影响。
    expect(familyTimes.get("other")).toBe(5000);
  });
});

describe("历史赛马角色会话的家族挂接补齐（linkRaceRoleFamilies）", () => {
  it("无 parentId 的角色会话按 raceId 补挂宿主；幂等且不改 updatedAt", () => {
    const sm = makeSM();
    const hostMeta = injectMeta(sm, { id: "host-1", updatedAt: 1000 });
    const roleA = injectMeta(sm, { id: "role-a", raceId: "race-1", updatedAt: 9000 });
    const roleB = injectMeta(sm, { id: "role-b", raceId: "race-1", updatedAt: 8000 });

    sm.linkRaceRoleFamilies((raceId) => (raceId === "race-1" ? "host-1" : undefined));

    expect(roleA.parentId).toBe("host-1");
    expect(roleB.parentId).toBe("host-1");
    // 展示时间红线：只挂关系，绝不改写任何会话的 updatedAt。
    expect(hostMeta.updatedAt).toBe(1000);
    expect(roleA.updatedAt).toBe(9000);

    // 补齐后宿主被家族冒泡顶到最前。
    const familyTimes = computeFamilyTimestamps(sm.list());
    expect(familyTimes.get("host-1")).toBe(9000);

    // 幂等：再跑一次不改变既有挂接。
    sm.linkRaceRoleFamilies(() => "host-2");
    expect(roleA.parentId).toBe("host-1");
  });

  it("宿主缺失或已删：不挂家族边（保持原行为）", () => {
    const sm = makeSM();
    const orphan = injectMeta(sm, { id: "role-x", raceId: "race-ghost", updatedAt: 5000 });
    const noHost = injectMeta(sm, { id: "role-y", raceId: "race-nohost", updatedAt: 5000 });

    sm.linkRaceRoleFamilies((raceId) => (raceId === "race-nohost" ? "deleted-host" : undefined));

    expect(orphan.parentId).toBeUndefined();
    expect(noHost.parentId).toBeUndefined();
  });
});

