/**
 * 会话删除时赛马侧级联 + ensureRole 存活校验的回归测试。
 *
 * 背景（2026-09-29 残留审计，opus 对抗评审定位）：
 *
 *  ① **在途等待永久悬挂**：`RaceOrchestrator.runTurn` 的 `await` 只认
 *     `turn.ended`，而会话销毁路径**刻意不 emit 终态**（SessionManager.close
 *     的注释写明），且 `delete` 会摘掉 localListeners → 该回调永不到来、
 *     Promise 永久悬挂，`settleRacers` 的 `Promise.allSettled` 永不合拢。
 *     此前 `RaceManager.onSessionDeleted` 只 `unmarkBgDrain`，不唤醒等待。
 *     触发路径：角色会话处于 `awaiting`（审批挂起）时归档 → 删除；注意
 *     `archiveBlocked` 此前**漏了 awaiting**（只查 running/starting），
 *     故该窗口此前是真实可达的。
 *
 *  ② **复用死 id → 永久报错循环**：阶段间删除空闲角色会话后，
 *     `g.sessions[role]` 仍缓存着已删 id，`ensureRole` 原实现
 *     `if (existing) return existing` 不校验存活 → prompt 抛 `unknown session`
 *     → 重试耗尽 → `race.error` →「重试当前阶段」永远打同一个死 id。
 *
 * 本文件锁住四件事：
 *  1. `dropSession` 唤醒挂在该会话上的在途等待（superseded 静默退场，
 *     不结束赛马、不改 stage）；
 *  2. `dropSession` 从**全部**角色槽位（含 judge/builder/auditor/preJudge）
 *     摘除该 id，且不误摘其他会话；
 *  3. `ensureRole` / `ensurePreJudgeSession` 在缓存 id 已死时重 spawn，
 *     存活时不重 spawn（防过度重建）；
 *  4. 宿主/无关会话被删时不影响赛马登记。
 */

import { describe, expect, it, vi } from "vitest";

import type { RaceCreateRequest, RaceGroup, RaceRoleConfigs } from "@shared/race";
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from "./RaceOrchestrator";

vi.mock("../log/logger", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const ROLES: RaceRoleConfigs = {
  racerA: { engine: "codex", modelId: "m" },
  racerB: { engine: "codex", modelId: "m" },
  judge: { engine: "codex", modelId: "m" },
  builder: { engine: "codex", modelId: "m" },
  auditor: { engine: "codex", modelId: "m" },
};

/** 可注入存活集合的 host：alive 里的 id 才算存活。 */
function makeHost(alive?: Set<string>) {
  const spawns: RaceSpawnSpec[] = [];
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-${seq}`;
    },
    prompt: async () => undefined,
    cancelTurn: () => undefined,
    transcript: () => "",
    changesDigest: async () => "",
    onTurnEnded: () => () => undefined,
    emit: () => undefined,
    persist: () => undefined,
    ...(alive ? { isSessionAlive: (id: string) => alive.has(id) } : {}),
  };
  return { host, spawns };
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

describe("dropSession — 会话删除时的赛马侧级联", () => {
  it("★ 唤醒挂在该会话上的在途等待（不结束赛马、不改 stage）", async () => {
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const sid = g.sessions.racerA!;

    // 模拟一个在途等待：直接登记 pendingTurns（runTurn 内部就是这么做的）。
    // 注意 dropSession 只负责**唤醒**（调句柄）；摘 onTurnEnded 订阅是
    // runTurn 里 off() 的职责（wake 句柄的第一个动作就是 off），不在本方法。
    const wake = vi.fn();
    (orch as unknown as { pendingTurns: Map<string, () => void> }).pendingTurns.set(sid, wake);

    orch.dropSession(sid);

    expect(wake).toHaveBeenCalledTimes(1);
    expect((orch as unknown as { pendingTurns: Map<string, () => void> }).pendingTurns.has(sid)).toBe(false);
    // 赛马未被结束、stage 未被改写（dropSession 刻意不 finish）。
    expect(g.stage).not.toBe('done');
    expect(g.outcome).toBeUndefined();
  });

  it("★ 从全部角色槽位摘除该 id（含 judge/builder/auditor），不误摘其他会话", async () => {
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());

    // 手工把该会话铺到多个槽位（真实场景里同一 id 只会占一个，但摘除逻辑
    // 必须全槽位遍历 —— 漏一个就会在后续阶段复用死 id）。
    const victim = 'victim-sid';
    const keeper = g.sessions.racerA!;
    g.sessions.judge = victim;
    g.sessions.builder = victim;
    g.sessions.auditor = victim;
    g.sessions.racerB = victim;

    orch.dropSession(victim);

    expect(g.sessions.judge).toBeUndefined();
    expect(g.sessions.builder).toBeUndefined();
    expect(g.sessions.auditor).toBeUndefined();
    expect(g.sessions.racerB).toBeUndefined();
    // 其他会话不受影响。
    expect(g.sessions.racerA).toBe(keeper);
  });

  it("★ preJudge 槽位同样被摘除（它不在 RACE_ROLES 里，必须显式列出）", async () => {
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    g.sessions.preJudge = 'prejudge-sid';

    orch.dropSession('prejudge-sid');

    expect(g.sessions.preJudge).toBeUndefined();
  });

  it("★ 集成：真 runTurn 挂起 → dropSession → Promise 以 superseded reject（非 resolve）", async () => {
    // 这是本组最关键的一条语义：wake 句柄必须 **reject**，否则下游会把
    // 「被打断」误判为「成功但无产出」。此前只有人工阅读担保，这里走真
    // runTurn（真注册 onTurnEnded + prompt 永不回 turn.ended）锁住它。
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const sid = g.sessions.racerA!;

    const runTurn = (orch as unknown as {
      runTurn: (g: RaceGroup, sid: string, text: string, cfg: unknown) => Promise<string>;
    }).runTurn.bind(orch);
    const pending = runTurn(g, sid, '指令', { engine: 'codex', modelId: 'm' });

    // 确认真的挂上了等待（prompt 已发出，但没有任何 turn.ended 会到来）。
    expect((orch as unknown as { pendingTurns: Map<string, () => void> }).pendingTurns.has(sid)).toBe(true);

    orch.dropSession(sid);

    await expect(pending).rejects.toThrow(/superseded/);
  });

  it("集成：dropSession 后等待句柄被摘（不重复唤醒）", async () => {
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const sid = g.sessions.racerA!;
    const runTurn = (orch as unknown as {
      runTurn: (g: RaceGroup, sid: string, text: string, cfg: unknown) => Promise<string>;
    }).runTurn.bind(orch);
    const pending = runTurn(g, sid, '指令', { engine: 'codex', modelId: 'm' });
    pending.catch(() => undefined); // 防 unhandled rejection

    orch.dropSession(sid);

    expect((orch as unknown as { pendingTurns: Map<string, () => void> }).pendingTurns.has(sid)).toBe(false);
    // 二次调用不应抛（幂等）。
    expect(() => orch.dropSession(sid)).not.toThrow();
    await pending.catch(() => undefined);
  });

  it("无关会话被删时不触碰任何登记", async () => {
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const before = { ...g.sessions };

    orch.dropSession('someone-else');

    expect({ ...g.sessions }).toEqual(before);
  });

  it("空 sessionId 安全早退（不抛、不动登记）", async () => {
    const { host } = makeHost();
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const before = { ...g.sessions };

    expect(() => orch.dropSession('')).not.toThrow();
    expect({ ...g.sessions }).toEqual(before);
  });
});

describe("ensureRole / ensurePreJudgeSession — 存活校验", () => {
  it("★ 缓存 id 已死 → 丢弃并重 spawn（防永久报错循环）", async () => {
    const alive = new Set<string>();
    const { host, spawns } = makeHost(alive);
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const dead = g.sessions.racerA!;
    // 该 id 不在 alive 里 = 已被删除。
    const spawnsBefore = spawns.length;

    const fresh = await (orch as unknown as { ensureRole: (g: RaceGroup, r: string) => Promise<string> }).ensureRole(g, 'racerA');

    expect(fresh).not.toBe(dead);
    expect(spawns.length).toBe(spawnsBefore + 1);
    expect(g.sessions.racerA).toBe(fresh);
  });

  it("★ 缓存 id 仍存活 → 直接复用（不重复 spawn）", async () => {
    const alive = new Set<string>();
    const { host, spawns } = makeHost(alive);
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const live = g.sessions.racerA!;
    alive.add(live);
    const spawnsBefore = spawns.length;

    const reused = await (orch as unknown as { ensureRole: (g: RaceGroup, r: string) => Promise<string> }).ensureRole(g, 'racerA');

    expect(reused).toBe(live);
    expect(spawns.length).toBe(spawnsBefore);
  });

  it("host 未实现 isSessionAlive（旧宿主）→ 行为不变，仍复用缓存 id", async () => {
    const { host, spawns } = makeHost(); // 不传 alive → 无 isSessionAlive
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    const cached = g.sessions.racerA!;
    const spawnsBefore = spawns.length;

    const reused = await (orch as unknown as { ensureRole: (g: RaceGroup, r: string) => Promise<string> }).ensureRole(g, 'racerA');

    expect(reused).toBe(cached);
    expect(spawns.length).toBe(spawnsBefore);
  });

  it("★ preJudge 槽位同样做存活校验", async () => {
    const alive = new Set<string>();
    const { host, spawns } = makeHost(alive);
    const orch = new RaceOrchestrator(host);
    const g = await createAndSettle(orch, createReq());
    g.sessions.preJudge = 'dead-prejudge';
    const spawnsBefore = spawns.length;

    const fresh = await (orch as unknown as { ensurePreJudgeSession: (g: RaceGroup) => Promise<string> }).ensurePreJudgeSession(g);

    expect(fresh).not.toBe('dead-prejudge');
    expect(spawns.length).toBe(spawnsBefore + 1);
    expect(g.sessions.preJudge).toBe(fresh);
  });
});
