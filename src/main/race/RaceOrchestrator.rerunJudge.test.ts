/**
 * 赛马「重新出方案」（rerunJudge）界面状态收口回归 —— 2026-11-05 用户报障。
 *
 * 症状：方案评审页点「重新出方案」后，旧最终方案仍常驻页面（只挂一条本地
 * 「裁判重新出方案中」提示）、裁判卡仍显示「已冲线 🏁」与上次执行内容；退出
 * 再进赛马视图后本地提示丢失，页面完全回到旧方案评审态，看不出裁判在重跑。
 *
 * 根因：rerunJudge 只叫停+弃用裁判会话，`g.finalPlan` 留到新方案到达才被覆盖
 * —— 「重出中」这段窗口里 `raceRoleFinished(judge)=!!finalPlan` 仍为 true
 * （裁判卡已冲线）、`awaitingFinalize` 仍为 true（旧方案常驻），唯一表达
 * 「重出中」的是视图本地 pending 标记（导航即丢）。
 *
 * 收口（契约 280：持久状态的翻案必须落在主进程权威库）：rerunJudge 即时作废
 * 旧方案（清 finalPlan、版本号进位），新方案到达即 v+1；重出窗口双端回到
 * 「裁判出方案」等待窗口（raceRoleActive 判据 `!!adopt && !finalPlan` 天然
 * 接管）。另补齐 retryWaits 唤醒（与 updateJudge 换引擎同纪律），防旧链在
 * 自动重试退避结束后对已弃用会话重发 prompt、把锚定旧方案的产物写回。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { RaceEvent, RaceGroup, RaceRoleConfigs } from '@shared/race';
import { raceWaitingForUser } from '@shared/race';
import { raceRoleActive, raceRoleFinished } from '@shared/raceRoleState';
import { RaceOrchestrator, type RaceSessionHost, type RaceSpawnSpec } from './RaceOrchestrator';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-rerun-judge-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

// ≥200 字且含目标/步骤/验收结构（过 finalPlanProblems 完整性门槛）。
const OLD_PLAN = [
  '## 目标',
  '把 X 改成 Y，并保持既有行为完全兼容，不引入任何额外的迁移步骤与线上回归风险。',
  '## 实施步骤',
  '1. 修改 a.ts 中的 transform 入口，抽出纯函数便于单测覆盖边界行为；',
  '2. 修改 b.ts 中的调用点，改为新签名并补齐错误分支与降级路径处理；',
  '3. 修改 c.ts 中的常量定义，统一新旧配置的读取入口避免双轨并存；',
  '4. 为新函数补充边界用例（空输入、超长输入、非法字符、并发重入）。',
  '## 验收标准',
  '单测全绿；页面在重出方案期间不再显示本旧方案，裁判卡回到运行态。',
].join('\n');
const NEW_PLAN = [
  '## 目标',
  '把 X 改成 Z，重写核心链路并彻底消除历史遗留的兼容分支与双轨配置读取。',
  '## 实施步骤',
  '1. 重写 a.ts 的 transform 入口，按新协议拆分为解析与执行两段；',
  '2. 重写 b.ts 的调用点，接入新协议并删除旧兼容分支与相关开关；',
  '3. 新增 c.ts 承接协议校验，覆盖空输入、超长输入与非法字符；',
  '4. 全链路回归：改写旧用例、补齐新用例，并跑通端到端冒烟验证。',
  '## 验收标准',
  '单测全绿；页面显示本新方案且版本号为 v2；旧兼容分支代码全部删除。',
].join('\n');

interface Harness {
  host: RaceSessionHost;
  prompts: Array<{ sessionId: string; text: string }>;
  spawns: RaceSpawnSpec[];
  cancels: string[];
  events: RaceEvent[];
}

/** 回合驱动器（roleTune 同款）：prompt 记录文本并同步弹出罐装交卷；
 *  `failing` 中的会话首次 prompt 以瞬时错误拒绝（驱动自动重试退避）。 */
function makeHarness(canned: Record<string, string[]>, failing: string[] = []): Harness {
  const listeners = new Map<string, (stopReason: string, usage?: unknown, quotaExhausted?: boolean, costUsd?: number) => void>();
  const queues = new Map<string, string[]>(Object.entries(canned).map(([k, v]) => [k, [...v]]));
  const prompts: Array<{ sessionId: string; text: string }> = [];
  const spawns: RaceSpawnSpec[] = [];
  const cancels: string[] = [];
  const events: RaceEvent[] = [];
  const failed = new Set<string>();
  const lastTranscript = new Map<string, string>();
  let seq = 0;
  const host: RaceSessionHost = {
    spawn: async (spec) => {
      spawns.push(spec);
      seq += 1;
      return `role-spawned-${seq}`;
    },
    prompt: async (sessionId, text) => {
      prompts.push({ sessionId, text });
      if (failing.includes(sessionId) && !failed.has(sessionId)) {
        failed.add(sessionId);
        throw new Error('Internal error');
      }
      const next = queues.get(sessionId)?.shift();
      lastTranscript.set(sessionId, next ?? NEW_PLAN);
      listeners.get(sessionId)?.('end_turn', undefined, false, undefined);
    },
    cancelTurn: (sessionId) => {
      cancels.push(sessionId);
    },
    transcript: (sessionId) => lastTranscript.get(sessionId) ?? '',
    changesDigest: async () => 'M a.ts (+1/-1)',
    onTurnEnded: (sessionId, cb) => {
      listeners.set(sessionId, cb as never);
      return () => listeners.delete(sessionId);
    },
    emit: (_raceId, event) => {
      events.push(event);
    },
    persist: () => undefined,
  };
  return { host, prompts, spawns, cancels, events };
}

async function flush(times = 80): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeGroup(over: Partial<RaceGroup>): RaceGroup {
  return {
    id: 'race-rerunjudge',
    prompt: '把 X 改成 Y',
    cwd: 'D:/repo',
    roles: ROLES,
    stage: 'judging',
    sessions: { judge: 'role-judge-old' },
    adopt: { strategy: 'adoptA' },
    finalPlan: OLD_PLAN,
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe('赛马重新出方案（rerunJudge）', () => {
  it('R1 旧方案即时作废：finalPlan 清空 + 版本进位，裁判卡回到运行态，新方案以 v+1 落盘', async () => {
    const { host, prompts, cancels, events } = makeHarness({ 'role-spawned-1': [NEW_PLAN] });
    // 用户场景原样：方案 v1 已出、裁判会话空闲（评审页停留态）。
    const g = makeGroup({});
    const orch = new RaceOrchestrator(host, [g]);

    orch.rerunJudge(g.id);

    // —— 重出窗口（同步作废后、新方案到达前）——
    expect(g.finalPlan).toBeUndefined();
    expect(g.finalPlanVersion).toBe(2);
    // 双端态势真源翻转：裁判不再是「已冲线」，而是工作态（手机成员卡/桌面态势条）。
    expect(raceRoleFinished(g, 'judge', 'judging')).toBe(false);
    expect(raceRoleActive(g, 'judge', 'judging')).toBe(true);
    // 重出窗口是 AI 工作态，不是「纯人工等待」（退出闸门/后台口径）。
    expect(raceWaitingForUser(g)).toBe(false);
    // 旧裁判会话被叫停弃用。
    expect(cancels).toContain('role-judge-old');

    await flush();

    // —— 新方案到达：全新裁判会话产出，以 v+1 落盘并广播（两端 store 回到评审态）——
    expect(g.sessions.judge).toBe('role-spawned-1');
    expect(prompts.some((p) => p.sessionId === 'role-spawned-1')).toBe(true);
    expect(g.finalPlan).toBe(NEW_PLAN);
    expect(g.finalPlanVersion).toBe(2);
    expect(events).toContainEqual({ type: 'race.finalPlan', version: 2, text: NEW_PLAN });
  }, 60000);

  it('R2 首次出方案途中重跑：无旧方案可作废，版本不进位，新方案仍为 v1', async () => {
    const { host } = makeHarness({ 'role-spawned-1': [NEW_PLAN] });
    // 已采纳但首份方案尚未产出（如首次 fuse 报错停摆后手动重跑）。
    const g = makeGroup({ finalPlan: undefined, sessions: { judge: 'role-judge-old' } });
    const orch = new RaceOrchestrator(host, [g]);

    orch.rerunJudge(g.id);
    expect(g.finalPlanVersion).toBe(1);
    expect(g.finalPlan).toBeUndefined();

    await flush();

    expect(g.finalPlanVersion).toBe(1);
    expect(g.finalPlan).toBe(NEW_PLAN);
    expect(g.sessions.judge).toBe('role-spawned-1');
  }, 60000);

  it('R3 裁判处于自动重试退避时重跑：退避被 superseded 唤醒，旧会话不被二次 prompt', async () => {
    // 第一次重跑的新会话首次 prompt 即瞬时错误 → 旧链进入 1.5s 自动重试退避。
    const { host, prompts } = makeHarness({ 'role-spawned-2': [NEW_PLAN] }, ['role-spawned-1']);
    const g = makeGroup({});
    const orch = new RaceOrchestrator(host, [g]);

    orch.rerunJudge(g.id); // 新会话 role-spawned-1 prompt 失败 → 退避挂起
    await flush();
    expect(prompts.filter((p) => p.sessionId === 'role-spawned-1')).toHaveLength(1);
    expect(g.finalPlan).toBeUndefined();

    orch.rerunJudge(g.id); // 退避期再点重跑：唤醒旧链、弃用旧会话、再起新链
    await flush();

    // 旧会话没有被退避重发第二次 prompt（作废会话不再被触碰）。
    expect(prompts.filter((p) => p.sessionId === 'role-spawned-1')).toHaveLength(1);
    expect(g.sessions.judge).toBe('role-spawned-2');
    // 无方案可清时不重复进位：两次重跑共用 v2。
    expect(g.finalPlanVersion).toBe(2);
    expect(g.finalPlan).toBe(NEW_PLAN);
  }, 60000);

  it('R4 judging 各恢复/重跑入口均清理残留 error/interrupted；纯落配置不误清', async () => {
    // 1) rerunJudge / reviseJudge / revokeAdopt
    for (const action of ['rerun', 'revise', 'revoke'] as const) {
      const { host, events } = makeHarness({ 'role-spawned-1': [NEW_PLAN], 'role-judge-old': [NEW_PLAN] });
      const g = makeGroup({
        interrupted: true,
        error: '旧裁判失败',
        finalPlan: action === 'revoke' ? undefined : OLD_PLAN,
      });
      const orch = new RaceOrchestrator(host, [g]);
      if (action === 'rerun') orch.rerunJudge(g.id);
      else if (action === 'revise') orch.reviseJudge(g.id, '请补充边界');
      else orch.revokeAdopt(g.id);
      expect(g.error).toBeUndefined();
      expect(g.interrupted).toBe(false);
      expect(events.some((e) => e.type === 'race.stage' && e.stage === 'judging')).toBe(true);
      await flush();
    }

    // 2) adoptStrategy / acceptPreJudge / resume(fuse) / updateRole(judge 重跑)
    const { host: hAdopt, events: eAdopt } = makeHarness({ 'role-judge-old': [NEW_PLAN] });
    const gAdopt = makeGroup({
      adopt: undefined,
      finalPlan: undefined,
      interrupted: true,
      error: '旧初审或裁判失败',
    });
    const orchAdopt = new RaceOrchestrator(hAdopt, [gAdopt]);
    orchAdopt.adoptStrategy(gAdopt.id, 'adoptA');
    expect(gAdopt.error).toBeUndefined();
    expect(gAdopt.interrupted).toBe(false);
    expect(eAdopt.some((e) => e.type === 'race.stage' && e.stage === 'judging')).toBe(true);
    await flush();

    const { host: hPre, events: ePre } = makeHarness({ 'role-judge-old': [NEW_PLAN] });
    const gPre = makeGroup({
      adopt: undefined,
      finalPlan: undefined,
      preJudgeRecommendation: { strategy: 'adoptB', summary: '推荐 B', detail: '方案 B 更稳妥' },
      interrupted: true,
      error: '旧失败',
    });
    new RaceOrchestrator(hPre, [gPre]).acceptPreJudge(gPre.id);
    expect(gPre.error).toBeUndefined();
    expect(gPre.interrupted).toBe(false);
    expect(ePre.some((e) => e.type === 'race.stage' && e.stage === 'judging')).toBe(true);
    await flush();

    const { host: hRes, events: eRes } = makeHarness({ 'role-judge-old': [NEW_PLAN] });
    const gRes = makeGroup({ finalPlan: undefined, interrupted: true, error: 'fuse 异常' });
    new RaceOrchestrator(hRes, [gRes]).resume(gRes.id);
    expect(gRes.error).toBeUndefined();
    expect(gRes.interrupted).toBe(false);
    expect(eRes.some((e) => e.type === 'race.stage' && e.stage === 'judging')).toBe(true);
    await flush();

    // 3) updateRole(judge)：启动 runFuse 时清除；仅改配置且 finalPlan 已定稿未批注（不重跑）时保留
    const { host: hUpdRun } = makeHarness({ 'role-spawned-1': [NEW_PLAN] });
    const gUpdRun = makeGroup({ finalPlan: undefined, interrupted: true, error: '旧错' });
    new RaceOrchestrator(hUpdRun, [gUpdRun]).updateRole(gUpdRun.id, 'judge', { engine: 'kimi', modelId: 'k3' });
    expect(gUpdRun.error).toBeUndefined();
    expect(gUpdRun.interrupted).toBe(false);
    await flush();

    const { host: hUpdIdle } = makeHarness({});
    const gUpdIdle = makeGroup({ interrupted: true, error: '旧错' });
    new RaceOrchestrator(hUpdIdle, [gUpdIdle]).updateRole(gUpdIdle.id, 'judge', { engine: 'kimi', modelId: 'k3' });
    expect(gUpdIdle.error).toBe('旧错');
  }, 60000);
});
