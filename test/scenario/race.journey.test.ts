/**
 * 赛马全链旅程（场景测试）— 真 SessionManager + 真 RaceManager/Orchestrator + 脚本化引擎。
 *
 * 守的是跨层事实，不是某个函数：
 *   J1 完赛：planning → rebuttal → judging(人工采纳) → 最终方案 → 定稿 → building → auditing → done，
 *      终局性质 delivered；同一份 RaceGroup 经桌面 selector 与手机投影读出的结论一致；
 *      重启（同一 userData 重新构造全套服务）后终局态与投影不变。
 *   J2 judging 等待决策时重启：纯等待态原样恢复（不被误判为被打断），重启后仍可继续采纳到完赛。
 *   J3 building 进行中重启：标记被打断（双端口径一致：桌面成员状态 stopped、手机投影 interrupted），
 *      resume 后重跑当前环节并完赛。
 *   J4 旧版 races.json（裸数组）：照常载入并恢复等待决策态，落盘升级为带 schemaVersion 的信封。
 *
 * 引擎只用脚本替身；任何一层被改坏（编排器、SessionManager 的 race 分支、投影、持久化、共享判据），
 * 这里都会红。纪律见 harness.ts 文件头。
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRaceResultMessage } from '@shared/domain/session';
import { raceAwaitingDecision, raceOutcome, resolveRaceStats } from '@shared/race';
import type { RaceGroup, RaceRoleConfigs } from '@shared/race';
import { raceMemberStatus } from '@shared/raceMemberStatus';
import { raceRoleActive, raceRoleFinished } from '@shared/raceRoleState';
import { toRemoteRaceGroup } from '../../src/main/remote/raceProjection';
import { SCHEMA_VERSION } from '../../src/main/config/schemaVersion';
import { HANG, createUserDataDir, createWorld, removeUserDataDir, until } from './harness';
import type { EngineScript, World } from './harness';
import { setTimeout as sleep } from 'node:timers/promises';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../../src/main/log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const PLAN = '## 方案\n1. 改 a.ts 把 X 换成 Y。\n## 验收\n单测通过。';
const REBUTTAL = '## ⚔ 反驳\n对手方案未覆盖回滚。\n## 🤝 吸纳\n采纳对手的验收思路。\n## 🛡 辩护\n本方案改动范围更小。';
const FINAL_PLAN =
  '## 目标\n把 X 改成 Y，保持其余行为不变。\n## 实施步骤\n1. 修改 a.ts 中的 X 为 Y；\n2. 同步修改 b.ts 的调用点；\n3. 补充对应单测。\n## 验收标准\n单测全绿，行为与方案一致，无越权写入，可通过回退本次提交完整回滚。\n## 约束与不做的事\n无。不改动 a.ts、b.ts 以外的任何文件，不引入新依赖，不调整公共接口签名，也不顺手重构周边代码。\n## 风险与回滚\n风险仅限调用点遗漏；遗漏由单测与审计兜底，回滚方式为整体回退本次改动。';

/**
 * 按 racePrompts 各环节提示词的稳定措辞识别环节；措辞漂移 → unmatched → until() 超时时直接点名。
 *
 * Builder 回合会让 harness 真写一份 `a.ts` 并补发写工具直报：契约 483 起「审计 PASS
 * 但改动摘要为空」一律驳回（零改动不得交付），场景必须提供真实改动。
 */
function raceScript(builder: () => string | typeof HANG): EngineScript {
  return ({ prompt }) => {
    if (prompt.includes('你是独立审计员')) return '## 审计结论\n实现与方案一致，未发现越权写入。\nVERDICT: PASS';
    if (prompt.includes('你是这场方案赛马的裁判')) return FINAL_PLAN;
    if (prompt.includes('这是其余') && prompt.includes('反驳')) return REBUTTAL;
    // 首发收到整份方案；中断恢复（J3/重试）收到的是「从中断点继续」文案。
    if (prompt.includes('请严格按照下面这份') || prompt.includes('刚才的回合中断了')) {
      const text = builder();
      if (text === HANG) return HANG;
      return { text, writes: [{ path: 'a.ts', content: "export const X = 'Y';\n" }] };
    }
    if (prompt.includes('请针对下面的任务，独立产出')) return PLAN;
    if (prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果，随时准备回答问题。';
    return null;
  };
}

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'omp', modelId: 'm-a' },
  racerB: { engine: 'omp', modelId: 'm-b' },
  judge: { engine: 'omp', modelId: 'm-j' },
  builder: { engine: 'omp', modelId: 'm-x' },
  auditor: { engine: 'omp', modelId: 'm-u' },
} as RaceRoleConfigs;

/** 双端读同一份 RaceGroup：桌面 selector 与手机投影必须给出同一结论。 */
function bothEnds(world: World, g: RaceGroup) {
  const remote = toRemoteRaceGroup(g, world.sessions);
  return {
    remote,
    desktop: {
      outcome: raceOutcome(g),
      awaitingDecision: raceAwaitingDecision(g),
      builderFinished: raceRoleFinished(g, 'builder', g.stage),
      builderActive: raceRoleActive(g, 'builder', g.stage),
    },
  };
}

describe('赛马全链旅程（场景）', () => {
  let world: World;
  /** 赛马工作目录：Builder 真写文件，ChangeTracker 才能给出非空审计摘要（契约 483）。 */
  let workDir = '';
  beforeEach(() => {
    state.dir = createUserDataDir();
    workDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-race-cwd-')));
  });
  afterEach(async () => {
    await world?.shutdown().catch(() => undefined);
    removeUserDataDir(state.dir);
    if (workDir) rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('J1 完赛 delivered：全链走通，双端读数一致，重启后终局态不变', async () => {
    world = createWorld(state.dir, raceScript(() => '已按方案完成改动，自检通过。'));
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });

    // 规划 + 反驳自动推进，停在 judging 等人工采纳
    await until(world, 'judging', () => g.stage === 'judging');
    expect(g.artifacts?.planA && g.artifacts?.planB && g.artifacts?.rebuttalA && g.artifacts?.rebuttalB).toBeTruthy();
    let ends = bothEnds(world, g);
    expect(ends.desktop.awaitingDecision).toBe(true);
    expect(ends.remote.awaitingDecision).toBe(true);
    expect(ends.remote.awaitingFinalize).toBe(false);

    // 人工采纳 → 裁判出最终方案 → 等待定稿
    world.races.adopt(g.id, 'adoptA');
    // 越界命令被 raceMachine 拒绝（编排器/RPC 共用准入；桌面 RaceManager 自 P3 起
    // 经 race.error 反馈，不再静默）：同一决策不得被重复采纳；没有最终方案不得定稿。
    world.races.adopt(g.id, 'adoptB');
    world.races.finalize(g.id);
    expect(g.adopt?.strategy).toBe('adoptA');
    expect(g.stage).toBe('judging');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    ends = bothEnds(world, g);
    expect(ends.remote.hasFinalPlan).toBe(true);
    expect(ends.remote.awaitingDecision).toBe(false);
    expect(ends.remote.awaitingFinalize).toBe(ends.desktop.awaitingDecision === false);

    // 定稿 → 执行 → 审计 → 完赛
    world.races.finalize(g.id);
    await until(world, 'done', () => g.stage === 'done');
    ends = bothEnds(world, g);
    expect(ends.desktop.outcome).toBe('delivered');
    expect(ends.remote).toMatchObject({ stage: 'done', hasFinalPlan: true, interrupted: false });
    expect(ends.desktop.builderFinished).toBe(true);
    expect(raceMemberStatus({ finished: true, active: false, hasSession: true })).toBe('finished');

    // 谁收到了什么：执行者只拿到最终方案；审计员拿到最终方案 + 改动摘要
    const builderSid = g.sessions.builder as string;
    expect(world.prompts.get(builderSid)?.[0]).toContain('请严格按照下面这份');
    expect(world.prompts.get(builderSid)?.[0]).toContain('修改 a.ts 中的 X 为 Y');
    const auditorSid = g.sessions.auditor as string;
    expect(world.prompts.get(auditorSid)?.[0]).toContain('【改动摘要】');
    expect(world.unmatched).toEqual([]);

    // 重启：先等主进程宿主结果交付收口再关停，然后同一 userData 重新构造全套服务
    await world.races.flushHostDeliveries();
    const before = bothEnds(world, g);
    await world.shutdown();
    world = createWorld(state.dir, raceScript(() => '不应再被调用'));
    const g2 = world.races.get(g.id);
    expect(g2).not.toBeNull();
    const after = bothEnds(world, g2 as RaceGroup);
    expect(after.desktop.outcome).toBe('delivered');
    expect(after.remote.stage).toBe('done');
    expect(after.remote.hasFinalPlan).toBe(before.remote.hasFinalPlan);
    expect(after.remote.sessions).toEqual(before.remote.sessions);
    expect(world.prompts.size).toBe(0); // 重启不会重放任何回合
  }, 90_000);

  it('J2 judging 等待决策时重启：不被判为被打断，重启后可继续采纳到完赛', async () => {
    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    await world.shutdown();

    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const g2 = world.races.get(g.id) as RaceGroup;
    expect(g2.stage).toBe('judging');
    expect(g2.interrupted).toBe(false);
    const ends = bothEnds(world, g2);
    expect(ends.desktop.awaitingDecision).toBe(true);
    expect(ends.remote.awaitingDecision).toBe(true);
    expect(ends.remote.interrupted).toBeFalsy();

    world.races.adopt(g2.id, 'adoptB');
    await until(world, 'finalPlan（重启后）', () => !!g2.finalPlan);
    world.races.finalize(g2.id);
    await until(world, 'done（重启后）', () => g2.stage === 'done');
    expect(raceOutcome(g2)).toBe('delivered');
  }, 90_000);

  it('J3 building 进行中重启：双端一致标记被打断，resume 重跑当前环节后完赛', async () => {
    world = createWorld(state.dir, raceScript(() => HANG));
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id, preJudgeMode: 'designate', designateStrategy: 'adoptA' });
    // designate 模式：judging 自动采纳并自动定稿，直达 building；执行者的回合被挂住
    await until(world, 'building 且执行者已收到方案', () => g.stage === 'building' && !!g.sessions.builder && (world.prompts.get(g.sessions.builder as string)?.length ?? 0) > 0, 60_000);
    await world.shutdown();

    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const g2 = world.races.get(g.id) as RaceGroup;
    expect(g2.stage).toBe('building');
    expect(g2.interrupted).toBe(true);
    const ends = bothEnds(world, g2);
    expect(ends.remote.interrupted).toBe(true);
    const builderMeta = g2.sessions.builder ? world.sessions.metaOf(g2.sessions.builder) : undefined;
    expect(builderMeta?.status).toBe('closed');
    expect(ends.remote.roleViews.builder?.status).toBe('closed');
    // 桌面口径：重启后会话置 closed（或渲染层尚未水合 undefined）+ 整场被打断 → 一律「已停止」
    expect(
      raceMemberStatus({ finished: ends.desktop.builderFinished, active: ends.desktop.builderActive, hasSession: true, status: builderMeta?.status, interrupted: g2.interrupted }),
    ).toBe('stopped');
    expect(
      raceMemberStatus({ finished: ends.desktop.builderFinished, active: ends.desktop.builderActive, hasSession: true, status: undefined, interrupted: g2.interrupted }),
    ).toBe('stopped');
    expect(ends.desktop.outcome).not.toBe('delivered');

    world.races.resume(g2.id);
    await until(world, 'done（resume 后）', () => g2.stage === 'done');
    expect(raceOutcome(g2)).toBe('delivered');
    expect(toRemoteRaceGroup(g2, world.sessions).interrupted).toBeFalsy();
  }, 120_000);

  it('J4 旧版 races.json（裸数组）：照常载入并恢复等待决策态，落盘升级为 v1 信封', async () => {
    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    await world.shutdown();

    // 把落盘文件还原成历史形态（裸数组，无版本号）
    const file = join(state.dir, 'races.json');
    const current = JSON.parse(readFileSync(file, 'utf8')) as { races: RaceGroup[] };
    writeFileSync(file, JSON.stringify(current.races), 'utf8');

    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const g2 = world.races.get(g.id) as RaceGroup;
    expect(g2.stage).toBe('judging');
    expect(bothEnds(world, g2).remote.awaitingDecision).toBe(true);
    const upgraded = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion: number; races: RaceGroup[] };
    expect(upgraded.schemaVersion).toBe(SCHEMA_VERSION);
    expect(upgraded.races.map((r) => r.id)).toEqual([g.id]);
  }, 90_000);

  it('J5 空 turn.ended 后长回合续跑：延后静默窗口并正常收编后续产物', async () => {
    const baseScript = raceScript(() => '已按方案完成改动。');
    let racerASawFirst = false;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('请针对下面的任务，独立产出') && ctx.meta.title.includes('A') && !racerASawFirst) {
          racerASawFirst = true;
          return {
            custom: async ({ sink, sessionId, turn: t1, nextTurnId }) => {
              const t2 = nextTurnId();
              // 首回合立即空转 turn.ended (no-op)
              sink({ type: 'turn.started', turnId: t1 });
              sink({ type: 'turn.ended', turnId: t1, stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 }, durationMs: 0 });
              // 在延长的 verify 静默窗内异步续跑真正产出（15ms < verifyMsOverride=80ms）
              setTimeout(() => {
                if (!world.sessions.hasSession(sessionId)) return;
                sink({ type: 'turn.started', turnId: t2 });
                sink({ type: 'text.delta', turnId: t2, text: PLAN });
                sink({ type: 'turn.ended', turnId: t2, stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } });
                sink({ type: 'session.status', status: 'idle' } as never);
              }, 15);
              return 'handled';
            },
          };
        }
        return baseScript(ctx);
      },
      { settleMsOverride: 10, verifyMsOverride: 80 },
    );
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });
    await until(world, 'judging（空 turn.ended 续跑后完成）', () => g.stage === 'judging');
    expect(g.artifacts?.planA).toContain('把 X 换成 Y');
    expect(g.interrupted).toBe(false);
  }, 60_000);

  it('J6 空闲 bgDrain 挂起与单角色即时停止：绝不向空闲适配器误发 cancel()', async () => {
    const baseScript = raceScript(() => '已按方案完成改动。');
    let bgStopped = false;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('请针对下面的任务，独立产出') && ctx.meta.title.includes('A') && !bgStopped) {
          bgStopped = true;
          return {
            custom: async ({ sink }) => {
              sink({ type: 'turn.started', turnId: 1 });
              sink({ type: 'text.delta', turnId: 1, text: '先启动后台任务...' });
              sink({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true, usage: { inputTokens: 5, outputTokens: 2 } });
              sink({ type: 'session.status', status: 'idle' } as never);
              return 'handled';
            },
          };
        }
        return baseScript(ctx);
      },
      { settleMsOverride: 10, bgDrainMaxWaitMs: 5_000 },
    );
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });
    await until(
      world,
      'racerA 进入 bgDrain 挂起态且适配器已 idle',
      () => !!g.sessions.racerA && world.races.isAwaitingBgDrain(g.sessions.racerA) && !world.sessions.isSessionBusy(g.sessions.racerA),
    );
    const racerASid = g.sessions.racerA!;
    const endsBeforeStop = bothEnds(world, g);
    expect(endsBeforeStop.remote.roleViews.racerA?.backgroundPending).toBe(true);
    expect(endsBeforeStop.remote.roleViews.racerA?.status).not.toBe('stopped');

    const stopped = world.races.stopRole(g.id, 'racerA');
    expect(stopped).toBe(true);
    await until(world, 'racerA bgDrain 已摘除', () => !world.races.isAwaitingBgDrain(racerASid));
    expect(world.cancelCalls.get(racerASid) ?? 0).toBe(0);
    await until(world, '错误横幅落定', () => !!g.error && g.interrupted === true);
    expect(g.error).not.toContain('userStopped');
  }, 60_000);

  it('J7 双端并发双击 resume：幂等防重入且只派发一轮续跑', async () => {
    world = createWorld(state.dir, raceScript(() => HANG));
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id, preJudgeMode: 'designate', designateStrategy: 'adoptA' });
    await until(world, 'building 已开跑', () => g.stage === 'building' && !!g.sessions.builder);
    await world.shutdown();

    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const g2 = world.races.get(g.id) as RaceGroup;
    expect(g2.interrupted).toBe(true);
    // 模拟桌面与手机在同 tick 并发双击 resume
    world.races.resume(g2.id);
    world.races.resume(g2.id);
    await until(world, 'done（并发双击 resume 后）', () => g2.stage === 'done');
    expect(raceOutcome(g2)).toBe('delivered');
    const builderSid = g2.sessions.builder!;
    expect(world.prompts.get(builderSid)?.length).toBe(1);
  }, 60_000);

  it('J8 跨 await cancel 与 updateRole 换引擎：终态锁定且不回跳', async () => {
    const baseScript = raceScript(() => '已按方案完成改动。');
    let releaseSlowTurn: (() => void) | undefined;
    world = createWorld(state.dir, (ctx) => {
      if (ctx.prompt.includes('请严格按照下面这份') && !releaseSlowTurn) {
        return {
          custom: async ({ sink }) => {
            sink({ type: 'turn.started', turnId: 1 });
            await new Promise<void>((r) => {
              releaseSlowTurn = r;
            });
            sink({ type: 'text.delta', turnId: 1, text: '迟到的完成' });
            sink({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
            sink({ type: 'session.status', status: 'idle' } as never);
            return 'handled';
          },
        };
      }
      return baseScript(ctx);
    });
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id, preJudgeMode: 'designate', designateStrategy: 'adoptA' });
    await until(world, 'builder 进入阻塞 await', () => g.stage === 'building' && releaseSlowTurn !== undefined);

    // 先验证打断窗口下 updateRole 换引擎后再 cancel（另开一场更纯粹测 updateRole 换引擎）
    world.races.cancel(g.id);
    expect(g.stage).toBe('done');
    expect(raceOutcome(g)).toBe('aborted');
    // 迟到的写盘收尾释放：done 硬终态不得被推翻
    releaseSlowTurn!();
    await sleep(30);
    expect(g.stage).toBe('done');
    expect(raceOutcome(g)).toBe('aborted');

    // 第二场：planning 阶段跨 await 途中调用 updateRole 换引擎重建会话，最终照常到 judging 完赛
    const g2 = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });
    await until(world, 'g2 到 judging', () => g2.stage === 'judging');
    const prevRacerASid = g2.sessions.racerA!;
    world.races.updateRole(g2.id, 'racerA', { engine: 'codex', modelId: 'gpt-5-codex' });
    world.races.restartPlanning(g2.id);
    await until(world, 'g2 换引擎重跑规划到 judging', () => g2.stage === 'judging' && g2.sessions.racerA !== prevRacerASid && !!g2.artifacts?.planA, 5_000);
    expect(g2.roles.racerA.engine).toBe('codex');
    expect(world.sessions.metaOf(g2.sessions.racerA!)?.engine).toBe('codex');
  }, 60_000);

  it('J9 桌面渲染层缺席（未调用 attach）时仍可独立完赛、投影一致且精确落盘一张宿主结果卡', async () => {
    // createWorld 默认从未调用 world.races.attach(...)
    world = createWorld(state.dir, raceScript(() => '已按方案完成改动。'));
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id, preJudgeMode: 'designate', designateStrategy: 'adoptA' });
    await until(world, '无渲染层挂接完赛 done', () => g.stage === 'done');
    await world.races.flushHostDeliveries();
    const fetched = world.races.get(g.id)!;
    expect(raceOutcome(fetched)).toBe('delivered');
    expect(fetched.deliveredReceiptKey).toBe(`${g.id}:${fetched.finalPlanVersion}:${fetched.repairRound}:delivered`);
    expect(toRemoteRaceGroup(fetched, world.sessions).stage).toBe('done');
    const hostCards = () =>
      world.sessions.getMessages(host.id).filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(hostCards()).toHaveLength(1);
    const firstCard = hostCards()[0];
    expect(firstCard?.kind).toBe('race_result');
    expect(firstCard?.kind === 'race_result' ? firstCard.raceResult.delivered : undefined).toBe(true);
    expect(firstCard?.kind === 'race_result' ? firstCard.handoff?.status : undefined).toBe('pending');

    // 重复投递同一完赛状态：幂等回执键拦住，绝不落第二张卡
    world.races.emit(g.id, { type: 'race.done', delivered: true });
    await world.races.flushHostDeliveries();
    expect(hostCards()).toHaveLength(1);
  }, 60_000);

  it('J11 无桌面渲染层：剔除公告、预算耗尽单卡落盘与 overrideAudit 原位翻案', async () => {
    const failAuditScript: EngineScript = (ctx) => {
      if (ctx.prompt.includes('你是独立审计员')) {
        return '## 审计结论\n1. 位置: src/a.ts:1 边界用例未覆盖；触发：空输入时缺少分支处理\nVERDICT: FAIL';
      }
      if (ctx.prompt.includes('审计未通过')) {
        return { text: '已按审计意见尝试修复。\nREPAIR_DECISION: ACCEPT_ALL', writes: [{ path: 'a.ts', content: "export const X = 'Y';\n" }] };
      }
      return raceScript(() => '已按方案完成改动。')(ctx);
    };
    const roles3: RaceRoleConfigs = { ...ROLES, racerC: { engine: 'omp', modelId: 'm-c' } };
    let releaseC: (() => void) | undefined;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('请针对下面的任务，独立产出') && ctx.meta.title.includes('C') && !releaseC) {
          return {
            custom: async ({ sink }) => {
              sink({ type: 'turn.started', turnId: 1 });
              await new Promise<void>((r) => {
                releaseC = r;
              });
              sink({ type: 'turn.ended', turnId: 1, stopReason: 'cancelled', usage: { inputTokens: 0, outputTokens: 0 } });
              sink({ type: 'session.status', status: 'idle' } as never);
              return 'handled';
            },
          };
        }
        return failAuditScript(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );
    const host2 = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话2' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: roles3, parentSessionId: host2.id });
    await until(world, 'racerC 进入 planning', () => !!g.sessions.racerC && releaseC !== undefined);
    world.races.eliminateRacer(g.id, 'racerC');
    releaseC!();
    await world.races.flushHostDeliveries();
    const elimNotes = world.sessions.getMessages(host2.id).filter((m) => m.kind === 'system' && m.text.includes('已剔除'));
    expect(elimNotes).toHaveLength(1);

    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    await until(world, 'done undelivered', () => g.stage === 'done');
    await world.races.flushHostDeliveries();
    expect(raceOutcome(g)).toBe('undelivered');
    const cardsBefore = world.sessions.getMessages(host2.id).filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(cardsBefore).toHaveLength(1);
    expect(cardsBefore[0]?.kind === 'race_result' ? cardsBefore[0].raceResult.delivered : undefined).toBe(false);

    // 人工放行：必须原位翻案为 overridden=true，绝不产生第二张结果卡
    world.races.overrideAudit(g.id);
    await world.races.flushHostDeliveries();
    expect(raceOutcome(g)).toBe('overridden');
    expect(g.deliveredReceiptKey).toBe(`${g.id}:${g.finalPlanVersion}:${g.repairRound}:overridden`);
    const cardsAfter = world.sessions.getMessages(host2.id).filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(cardsAfter).toHaveLength(1);
    const patchedCard = cardsAfter[0];
    expect(patchedCard?.kind === 'race_result' ? patchedCard.raceResult.delivered : undefined).toBe(true);
    expect(patchedCard?.kind === 'race_result' ? patchedCard.raceResult.overridden : undefined).toBe(true);
    expect(patchedCard?.kind === 'race_result' ? patchedCard.text : '').toContain('已交付（人工放行）');
    const overrideNotes = world.sessions.getMessages(host2.id).filter((m) => m.kind === 'system' && m.text.includes('人工放行交付'));
    expect(overrideNotes).toHaveLength(1);
  }, 90_000);

  it('J10 分模型累计计费：跨 byModel 段落与重试累加且按模型名归一 hit builtin/gateway 费率表', async () => {
    const baseScript = raceScript(() => '已按方案完成改动。');
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('请针对下面的任务，独立产出') && ctx.meta.title.includes('A')) {
          return {
            text: PLAN,
            resolvedModel: 'wb/g:deepseek-v4-pro',
            usage: {
              inputTokens: 1_000_000,
              outputTokens: 500_000,
              byModel: [
                { model: 'wb/g:deepseek-v4-pro', inputTokens: 600_000, outputTokens: 300_000 },
                { model: 'deepseek-v4-flash', inputTokens: 400_000, outputTokens: 200_000 },
              ],
            },
          };
        }
        return baseScript(ctx);
      },
    );
    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主对话' });
    const g = world.races.create({ prompt: '把 X 改成 Y', cwd: workDir, roles: ROLES, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    expect(g.stats?.planning?.inputTokens).toBeGreaterThanOrEqual(1_000_000);
    expect(g.stats?.planning?.outputTokens).toBeGreaterThanOrEqual(500_000);
    expect(g.stats?.planning?.costUsd ?? 0).toBeGreaterThan(0);
    const resolved = resolveRaceStats(g);
    expect(resolved?.total.costUsd ?? 0).toBeGreaterThan(0);
  }, 60_000);

  it('J12 §4.1b 未交付 reopen 追加续修并过审交付：宿主卡原位「继续修复中→已交付」且绝不误报人工放行', async () => {
    let auditShouldPass = false;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('你是独立审计员')) {
          return auditShouldPass
            ? '## 审计结论\n问题已全部修复。\nVERDICT: PASS'
            : '## 审计结论\n1. 位置: src/a.ts:1 边界条件缺失；触发：空输入时缺少分支处理\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('审计未通过')) {
          return {
            text: '已修复审计问题。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'a.ts', content: `export const X = '${auditShouldPass ? 'FIXED' : 'WIP'}';\n` }],
          };
        }
        return raceScript(() => '已按方案完成改动。')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'J12宿主' });
    const g = world.races.create({
      prompt: '把 X 改成 FIXED',
      cwd: workDir,
      roles: ROLES,
      maxRepairRounds: 1,
      parentSessionId: host.id,
    });
    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    await until(world, 'done undelivered', () => g.stage === 'done');
    await world.races.flushHostDeliveries();
    expect(raceOutcome(g)).toBe('undelivered');

    const beforeCards = world.sessions.getMessages(host.id).filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(beforeCards).toHaveLength(1);

    // 触发 reopen(+2) 后宿主卡原位变更为「继续修复中」
    auditShouldPass = true;
    world.races.reopen(g.id, { addRounds: 2 });
    expect(g.maxRepairRounds).toBe(3);
    expect(g.outcome).toBeUndefined();
    await until(world, 'reopen 完赛 delivered', () => g.stage === 'done' && raceOutcome(g) === 'delivered');
    await world.races.flushHostDeliveries();

    const afterCards = world.sessions.getMessages(host.id).filter((m) => isRaceResultMessage(m) && m.raceResult.raceId === g.id);
    expect(afterCards).toHaveLength(1);
    const card = afterCards[0];
    expect(card?.kind === 'race_result' ? card.raceResult.delivered : undefined).toBe(true);
    expect(card?.kind === 'race_result' ? card.raceResult.reopened : undefined).toBeUndefined();
    expect(card?.kind === 'race_result' ? card.text : '').toContain('已交付');
    const sysTexts = world.sessions
      .getMessages(host.id)
      .filter((m) => m.kind === 'system')
      .map((m) => m.text);
    expect(sysTexts.some((t) => t.includes('人工放行'))).toBe(false);
    expect(sysTexts.some((t) => t.includes('续修已完成并通过审计'))).toBe(true);
  }, 90_000);

  it('J13 §4.2 换执行者干净回退：回退拒收保留改动台账停摆；回退成功后清进度并由新执行者重跑过审', async () => {
    let builderTurns = 0;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('请严格按照下面这份') || ctx.prompt.includes('刚才的回合中断了')) {
          builderTurns += 1;
          if (builderTurns === 1) {
            return {
              text: '首任写一半停住。',
              writes: [{ path: 'a.ts', content: "export const A = 'first-builder';\n" }],
            };
          }
          return {
            text: '新执行者从干净基线重新完成。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'b.ts', content: "export const B = 'second-builder';\n" }],
          };
        }
        if (ctx.prompt.includes('你是独立审计员')) {
          return builderTurns < 2
            ? '## 审计结论\n1. 位置: a.ts:1 实现不完整；触发：调用方执行时缺少返回分支\nVERDICT: FAIL'
            : '## 审计结论\n实现完整且干净。\nVERDICT: PASS';
        }
        if (ctx.prompt.includes('审计未通过')) {
          if (ctx.meta.engine !== 'codex') return HANG;
          builderTurns += 1;
          return {
            text: '新执行者干净重做完毕。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'b.ts', content: "export const B = 'second-builder';\n" }],
          };
        }
        return raceScript(() => 'ok')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'J13宿主' });
    const g = world.races.create({ prompt: '重构模块', cwd: workDir, roles: ROLES, maxRepairRounds: 2, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    await until(world, '首轮审 fail 进 repairing', () => g.stage === 'repairing');

    const origRevert = world.sessions.revertBuilderSessions.bind(world.sessions);
    // 1. 回退拒收：保留 builderSessions 供 UI 切回「保留改动续修」
    const revertSpy = vi.spyOn(world.sessions, 'revertBuilderSessions').mockResolvedValueOnce({
      reverted: false,
      revertedFiles: [],
      reason: 'conflict',
    });
    world.races.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3' }, { revertBuilderChanges: true });
    await until(world, '回退失败停摆', () => g.interrupted === true);
    expect(g.error).toMatch(/无法干净回退|Could not cleanly revert/);
    expect((g.builderSessions?.length ?? 0) + (g.sessions.builder ? 1 : 0)).toBeGreaterThan(0);

    // 2. 再次换用回退并成功回退（真恢复磁盘基线）
    revertSpy.mockImplementationOnce(origRevert);
    world.races.updateRole(g.id, 'builder', { engine: 'codex', modelId: 'gpt-5' }, { revertBuilderChanges: true });
    await until(world, '新执行者从干净基线过审完赛', () => g.stage === 'done');
    expect(raceOutcome(g)).toBe('delivered');
    expect(readFileSync(join(workDir, 'b.ts'), 'utf8')).toContain('second-builder');
  }, 90_000);

  it('J13b §4.1b+4.2 未交付 reopen 换执行者干净回退失败不提前清零台账，重试回退后过审交付', async () => {
    let auditShouldPass = false;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) {
          return '已收到赛马结果。';
        }
        if (ctx.prompt.includes('你是独立审计员')) {
          return auditShouldPass
            ? '## 审计结论\n问题已全部修复。\nVERDICT: PASS'
            : '## 审计结论\n1. 位置: src/a.ts:1 边界条件缺失；触发：空输入时缺少分支处理\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('审计未通过')) {
          return {
            text: '执行修改完成。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'c.ts', content: `export const tag = '${auditShouldPass ? 'clean-reopened' : 'bad-prior'}';\n` }],
          };
        }
        return raceScript(() => '按选定方案执行。')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'J13b宿主' });
    const g = world.races.create({ prompt: '重构 c.ts', cwd: workDir, roles: ROLES, maxRepairRounds: 1, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    await until(world, 'done undelivered', () => g.stage === 'done');
    expect(raceOutcome(g)).toBe('undelivered');

    const origRevert = world.sessions.revertBuilderSessions.bind(world.sessions);
    // 1. reopen(+2, revertBuilderChanges=true) 时若回退拒收：停摆并保留 builderSessions 供保留续修或重试回退
    const revertSpy = vi.spyOn(world.sessions, 'revertBuilderSessions').mockResolvedValueOnce({
      reverted: false,
      revertedFiles: [],
      reason: 'conflict',
    });
    world.races.reopen(g.id, {
      addRounds: 2,
      builderConfig: { engine: 'kimi', modelId: 'k3' },
      revertBuilderChanges: true,
    });
    await until(world, 'reopen 回退失败停摆', () => g.interrupted === true);
    expect(g.stage).toBe('repairing');
    expect(g.error).toMatch(/无法干净回退|Could not cleanly revert/);
    expect((g.builderSessions?.length ?? 0) + (g.sessions.builder ? 1 : 0)).toBeGreaterThan(0);

    // 2. 重试回退并由新执行者过审交付（原 bad-prior 文件被清零重建）
    revertSpy.mockImplementationOnce(origRevert);
    auditShouldPass = true;
    world.races.updateRole(g.id, 'builder', { engine: 'codex', modelId: 'gpt-5' }, { revertBuilderChanges: true });
    await until(world, 'reopen 重试回退后完赛', () => g.stage === 'done');
    expect(raceOutcome(g)).toBe('delivered');
    expect(readFileSync(join(workDir, 'c.ts'), 'utf8')).toContain('clean-reopened');
  }, 90_000);

  it('J14~J16 §4.3 单宿主活跃锁 + 同工作区并发刹车 + 赛中设初审模式', async () => {
    let releaseRace1Builder: (() => void) | undefined;
    const releaseRace2Plans: Array<() => void> = [];
    let r1BuilderBlocked = false;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('请针对下面的任务，独立产出') && ctx.prompt.includes('R2')) {
          return {
            text: PLAN,
            custom: async () => {
              await new Promise<void>((r) => {
                releaseRace2Plans.push(r);
              });
            },
          };
        }
        if (!r1BuilderBlocked && ctx.prompt.includes('请严格按照下面这份')) {
          r1BuilderBlocked = true;
          return {
            text: 'R1 built',
            writes: [{ path: 'a.ts', content: "export const R1 = 1;\n" }],
            custom: async () => {
              await new Promise<void>((r) => {
                releaseRace1Builder = r;
              });
            },
          };
        }
        return raceScript(() => 'ok')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host1 = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主1' });
    const host2 = await world.sessions.create({ engine: 'omp', cwd: workDir, title: '宿主2' });

    const r1 = world.races.create({ prompt: 'R1 任务', cwd: workDir, roles: ROLES, parentSessionId: host1.id });
    // J14 §4.3A：同一宿主对话仍有未完结赛马 → 硬拒
    expect(() =>
      world.races.create({ prompt: '并发第二场', cwd: workDir, roles: ROLES, parentSessionId: host1.id }),
    ).toThrow('race_host_active_conflict');

    await until(world, 'r1 judging', () => r1.stage === 'judging');
    world.races.adopt(r1.id, 'adoptA');
    await until(world, 'r1 finalPlan', () => !!r1.finalPlan);
    world.races.finalize(r1.id);
    await until(world, 'r1 building blocked', () => r1.stage === 'building' && releaseRace1Builder !== undefined);

    // J15 + J16：宿主 2 在同工作区建 r2（起初 off），planning 中动态切 designate(adoptA)
    const r2 = world.races.create({ prompt: 'R2 任务', cwd: workDir, roles: ROLES, preJudgeMode: 'off', parentSessionId: host2.id });
    await until(world, 'r2 planning 等放行', () => r2.stage === 'planning' && releaseRace2Plans.length >= 2);
    world.races.setPreJudgeMode(r2.id, { mode: 'designate', designateStrategy: 'adoptA', designateComment: 'fast path' });
    expect(r2.preJudgeMode).toBe('designate');
    expect(r2.designateStrategy).toBe('adoptA');
    for (const release of releaseRace2Plans) release();

    // r2 过 judging 自动采纳 A 并出完 finalPlan，不再受同工作区并发写盘检测阻断，直接进入 building
    await until(world, 'r2 自动进入 building（无并发阻断）', () => r2.stage === 'building' || r2.stage === 'done');

    // 放行 r1 收官 → 同宿主 host1 再次允许建新场
    releaseRace1Builder!();
    await until(world, 'r1 done', () => r1.stage === 'done');
    const r3 = world.races.create({ prompt: 'R3 续开', cwd: workDir, roles: ROLES, parentSessionId: host1.id });
    expect(r3.stage).toBe('planning');
    world.races.cancel(r3.id);

    await until(world, 'r2 done', () => r2.stage === 'done');
    expect(raceOutcome(r2)).toBe('delivered');
  }, 90_000);

  it('J17 P0-2 repairing 写入 REPAIR_DECISION 后尚未进 auditing 即中断，resume() 直接进重审不白烧一轮修复', async () => {
    let auditCount = 0;
    let repairCount = 0;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          auditCount += 1;
          // 第 1 次审计判 FAIL；第 2 次挂起（模拟修复收笔后进审计前/中重启恢复窗口）
          return auditCount === 1 ? '## 审计结论\n1. 位置: fix.ts:1 文件缺失；触发：导入 fix.ts 时模块不存在\nVERDICT: FAIL' : HANG;
        }
        if (ctx.prompt.includes('审计未通过')) {
          repairCount += 1;
          return {
            text: '已按审计修复。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'fix.ts', content: 'export const FIXED = true;\n' }],
          };
        }
        return raceScript(() => '初版完成。')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'J17宿主' });
    const g = world.races.create({ prompt: '修复 fix.ts', cwd: workDir, roles: ROLES, maxRepairRounds: 3, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    // 等到第 1 轮修复收笔且已发出第 2 次审计（HANG）
    await until(world, 'repair round 1 decision written', () => g.repairRound === 1 && g.repairHistory?.[0]?.decision === 'accept_all' && auditCount === 2);
    expect(repairCount).toBe(1);

    // 关闭 world 并把落盘舞台停在「刚写完 REPAIR_DECISION、尚未切 auditing」的中断重启点
    await world.shutdown();
    const racesFile = join(state.dir, 'races.json');
    const saved = JSON.parse(readFileSync(racesFile, 'utf8')) as { races: Array<Record<string, unknown>> };
    const rec = saved.races.find((r) => r.id === g.id)!;
    rec.stage = 'repairing';
    rec.interrupted = true;
    rec.audit = { passed: false, issues: ['1. 缺 fix.ts。'], body: '## 审计结论\n1. 位置: fix.ts:1 文件缺失；触发：导入 fix.ts 时模块不存在\nVERDICT: FAIL' };
    writeFileSync(racesFile, JSON.stringify(saved));

    // 重建 world（audit PASS）并调用 resume()：必须直接送 auditor 复审交付，不得再烧第 2 轮 repair
    let resumeRepairCount = 0;
    let resumeAuditCount = 0;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          resumeAuditCount += 1;
          return '## 审计结论\n已修复 fix.ts。\nVERDICT: PASS';
        }
        if (ctx.prompt.includes('审计未通过')) {
          resumeRepairCount += 1;
          return 'REPAIR_DECISION: ACCEPT_ALL';
        }
        return raceScript(() => 'ok')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const gReloaded = world.races.get(g.id)!;
    expect(gReloaded.stage).toBe('repairing');
    expect(gReloaded.interrupted).toBe(true);
    world.races.resume(g.id);

    await until(world, 'P0-2 resume 直接复审完赛', () => gReloaded.stage === 'done');
    expect(resumeAuditCount).toBe(1);
    expect(resumeRepairCount).toBe(0);
    expect(gReloaded.repairRound).toBe(1);
    expect(raceOutcome(gReloaded)).toBe('delivered');
  }, 90_000);

  it('J18 P0-4 + P1-6 异步回退期间阻塞普通 resume，失败释放锁后允许用同一 B2 模型重试回退成功交付', async () => {
    let auditShouldPass = false;
    let b2CleanRedoPrompt = '';
    let hangRepair = true;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          return auditShouldPass
            ? '## 审计结论\n验证通过。\nVERDICT: PASS'
            : '## 审计结论\n1. 位置: d.ts:1 需按基线重做；触发：B1 数据与基线不一致\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('前任执行者产生的代码改动已被干净回退至基线')) {
          b2CleanRedoPrompt = ctx.prompt;
          return {
            text: '已按干净基线完成修复。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'd.ts', content: "export const B2 = 'clean';\n" }],
          };
        }
        if (ctx.prompt.includes('审计未通过')) {
          if (hangRepair) return HANG;
          return {
            text: 'REPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'd.ts', content: "export const B1 = 'dirty';\n" }],
          };
        }
        return {
          text: '初版改动完成。',
          writes: [{ path: 'd.ts', content: "export const B1 = 'initial';\n" }],
          ...(ctx.prompt.includes('请针对下面的任务，独立产出')
            ? { text: PLAN, writes: [] }
            : ctx.prompt.includes('这是其余') && ctx.prompt.includes('反驳')
              ? { text: REBUTTAL, writes: [] }
              : ctx.prompt.includes('你是这场方案赛马的裁判')
                ? { text: FINAL_PLAN, writes: [] }
                : {}),
        };
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'J18宿主' });
    const g = world.races.create({ prompt: '重构 d.ts', cwd: workDir, roles: ROLES, maxRepairRounds: 3, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    await until(world, '进入 repairing 且 builder 挂起', () => g.stage === 'repairing' && g.repairRound === 1);

    const origRevert = world.sessions.revertBuilderSessions.bind(world.sessions);
    let resolveDeferredRevert: ((res: { reverted: boolean; revertedFiles: string[]; reason?: string }) => void) | undefined;
    const revertSpy = vi.spyOn(world.sessions, 'revertBuilderSessions').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferredRevert = resolve;
        }),
    );

    const b2Cfg = { engine: 'kimi' as const, modelId: 'k3' };
    world.races.updateRole(g.id, 'builder', b2Cfg, { revertBuilderChanges: true });
    await until(world, '进入异步回退锁', () => g.revertingBuilder === true && resolveDeferredRevert !== undefined);

    // P0-4 + NEW-P0-2：回退期间普通 resume、并发 updateRole 与 overrideAudit 必须全被拒，既不解锁也不起跑新回合
    const spawnsBeforeResume = world.prompts.size;
    world.races.resume(g.id);
    world.races.updateRole(g.id, 'builder', { engine: 'codex', modelId: 'gpt-5' }, { revertBuilderChanges: false });
    world.races.updateRole(g.id, 'auditor', { engine: 'claude', modelId: 'opus' });
    world.races.overrideAudit(g.id);
    await sleep(30);
    expect(g.revertingBuilder).toBe(true);
    expect(g.stage).toBe('repairing');
    expect(g.sessions.builder).toBeUndefined();
    expect(revertSpy).toHaveBeenCalledTimes(1);
    expect(world.prompts.size).toBe(spawnsBeforeResume);

    // 首次回退失败 → 锁自动释放并保留 builderSessions，roles.builder 已更新为 B2
    resolveDeferredRevert!({ reverted: false, revertedFiles: [], reason: 'conflict' });
    await until(world, '回退失败停摆且锁已释放', () => g.interrupted === true && !g.revertingBuilder);
    expect(g.roles.builder).toEqual(b2Cfg);
    expect(g.sessions.builder).toBeUndefined();
    expect((g.builderSessions?.length ?? 0)).toBeGreaterThan(0);

    // P1-6：冲突解除后用完全相同的 B2 配置重试 updateRole(..., { revertBuilderChanges: true }) 必须真正执行回退并完赛
    hangRepair = false;
    auditShouldPass = true;
    revertSpy.mockImplementationOnce(origRevert);
    world.races.updateRole(g.id, 'builder', b2Cfg, { revertBuilderChanges: true });

    await until(world, '同模型 B2 重试回退后完赛', () => g.stage === 'done');
    expect(revertSpy).toHaveBeenCalledTimes(2);
    expect(raceOutcome(g)).toBe('delivered');
    expect(b2CleanRedoPrompt).toContain('干净回退至基线');
    expect(b2CleanRedoPrompt).not.toContain('保留前任已正确落实的改动');
    expect(readFileSync(join(workDir, 'd.ts'), 'utf8')).toContain("B2 = 'clean'");
  }, 90_000);

  it('J19 NEW-P1-1 + NEW-P2-3 + NEW-P2-4 修完未审前中断换新执行者回退必跑 B2，且旧空台账 reopen 重启不额外送轮', async () => {
    let auditCalls = 0;
    let b2Ran = false;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          auditCalls += 1;
          if (auditCalls === 1) return '## 审计结论\n1. 位置: fix.ts:1 文件缺失；触发：导入 fix.ts 时模块不存在\nVERDICT: FAIL';
          if (auditCalls === 2) return HANG; // 挂住第 2 次审计，制造修完已写 decision 的重启点
          return b2Ran
            ? '## 审计结论\nB2 干净重做已通过。\nVERDICT: PASS'
            : '## 审计结论\n1. 位置: e.ts:1 B2 尚未执行；触发：重试路径未调用 B2\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('前任执行者产生的代码改动已被干净回退至基线')) {
          b2Ran = true;
          return {
            text: 'B2 已按干净基线完成。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'e.ts', content: "export const E = 'b2-rebuilt';\n" }],
          };
        }
        if (ctx.prompt.includes('审计未通过')) {
          return {
            text: 'B1 初次修复。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'e.ts', content: "export const E = 'b1-dirty';\n" }],
          };
        }
        return {
          text: '初版改动完成。',
          writes: [{ path: 'e.ts', content: "export const E = 'b1-init';\n" }],
          ...(ctx.prompt.includes('请针对下面的任务，独立产出')
            ? { text: PLAN, writes: [] }
            : ctx.prompt.includes('这是其余') && ctx.prompt.includes('反驳')
              ? { text: REBUTTAL, writes: [] }
              : ctx.prompt.includes('你是这场方案赛马的裁判')
                ? { text: FINAL_PLAN, writes: [] }
                : {}),
        };
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const host = await world.sessions.create({ engine: 'omp', cwd: workDir, title: 'J19宿主' });
    const g = world.races.create({ prompt: '重构 e.ts', cwd: workDir, roles: ROLES, maxRepairRounds: 2, parentSessionId: host.id });
    await until(world, 'judging', () => g.stage === 'judging');
    world.races.adopt(g.id, 'adoptA');
    await until(world, 'finalPlan', () => !!g.finalPlan);
    world.races.finalize(g.id);
    await until(world, 'round 1 decision written', () => g.repairRound === 1 && g.repairHistory?.[0]?.decision === 'accept_all' && auditCalls === 2);

    // 把现场停在「round 1 刚写完 decision、尚未进入 auditing」的中断重启点
    await world.shutdown();
    const racesFile = join(state.dir, 'races.json');
    const saved = JSON.parse(readFileSync(racesFile, 'utf8')) as { races: Array<Record<string, unknown>> };
    const rec = saved.races.find((r) => r.id === g.id)!;
    rec.stage = 'repairing';
    rec.interrupted = true;
    rec.revertingBuilder = true; // NEW-P2-4：验证载入清理掉残留瞬态锁
    rec.audit = { passed: false, issues: ['1. 缺 fix.ts。'], body: '## 审计结论\n1. 位置: fix.ts:1 文件缺失；触发：导入 fix.ts 时模块不存在\nVERDICT: FAIL' };
    writeFileSync(racesFile, JSON.stringify(saved));

    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          return b2Ran
            ? '## 审计结论\nB2 干净重做已通过。\nVERDICT: PASS'
            : '## 审计结论\n1. 位置: e.ts:1 B2 尚未执行；触发：重试路径未调用 B2\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('前任执行者产生的代码改动已被干净回退至基线')) {
          b2Ran = true;
          return {
            text: 'B2 已按干净基线完成。\nREPAIR_DECISION: ACCEPT_ALL',
            writes: [{ path: 'e.ts', content: "export const E = 'b2-rebuilt';\n" }],
          };
        }
        return raceScript(() => 'ok')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const gReloaded = world.races.get(g.id)!;
    expect(gReloaded.revertingBuilder).toBeUndefined();

    // NEW-P1-1：用户换 B2 并勾选回退前任改动，必须先跑 B2 再审计交付，不能跳过 B2 直审空工作区
    world.races.updateRole(g.id, 'builder', { engine: 'kimi', modelId: 'k3-b2' }, { revertBuilderChanges: true });
    await until(world, 'NEW-P1-1 B2 干净重做并过审交付', () => gReloaded.stage === 'done');
    expect(b2Ran).toBe(true);
    expect(gReloaded.repairRound).toBe(1);
    expect(raceOutcome(gReloaded)).toBe('delivered');
    expect(readFileSync(join(workDir, 'e.ts'), 'utf8')).toContain('b2-rebuilt');

    // NEW-P2-3：空台账旧数据 reopen(+1) 后中断重启，resume 只开 1 轮（repairRound 2 -> 3），不多送轮
    await world.shutdown();
    const legacySaved = JSON.parse(readFileSync(racesFile, 'utf8')) as { races: Array<Record<string, unknown>> };
    const legacyRec: Record<string, unknown> = {
      ...legacySaved.races.find((r) => r.id === g.id)!,
      id: 'race-legacy-reopen',
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      repairRound: 2,
      maxRepairRounds: 2,
      audit: { passed: false, issues: ['1. legacy issue'] },
    };
    delete legacyRec.repairHistory;
    legacySaved.races.push(legacyRec);
    writeFileSync(racesFile, JSON.stringify(legacySaved));

    let legacyAuditCount = 0;
    let legacyRepairCount = 0;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          legacyAuditCount += 1;
          return '## 审计结论\n1. 位置: src/a.ts:1 仍未通过；触发：验收用例失败\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('REPAIR_DECISION')) {
          legacyRepairCount += 1;
          return { text: '修复。\nREPAIR_DECISION: ACCEPT_ALL', writes: [{ path: 'e.ts', content: "export const E = 'legacy-r3';\n" }] };
        }
        return raceScript(() => 'ok')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );

    const gLegacy = world.races.get('race-legacy-reopen')!;
    let resolveDeferredLegacyRevert: ((res: { reverted: boolean; revertedFiles: string[]; reason?: string }) => void) | undefined;
    vi.spyOn(world.sessions, 'revertBuilderSessions').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferredLegacyRevert = resolve;
        }),
    );
    world.races.reopen(gLegacy.id, { addRounds: 1, revertBuilderChanges: true });
    await until(world, 'legacy reopen 停在异步回退窗口', () => gLegacy.revertingBuilder === true && resolveDeferredLegacyRevert !== undefined);
    expect(gLegacy.repairRound).toBe(2);
    expect(gLegacy.maxRepairRounds).toBe(3);
    expect(gLegacy.repairHistory).toHaveLength(1);
    // 模拟 reopen 后、异步回退完成且首轮尚未开启即应用重启再 resume
    await world.shutdown();
    const legacyAfterReopen = JSON.parse(readFileSync(racesFile, 'utf8')) as { races: Array<Record<string, unknown>> };
    const reopenedRec = legacyAfterReopen.races.find((r) => r.id === 'race-legacy-reopen')!;
    reopenedRec.interrupted = true;
    writeFileSync(racesFile, JSON.stringify(legacyAfterReopen));

    legacyAuditCount = 0;
    legacyRepairCount = 0;
    world = createWorld(
      state.dir,
      (ctx) => {
        if (ctx.prompt.includes('以下是刚完成的方案赛马结果')) return '已收到赛马结果。';
        if (ctx.prompt.includes('你是独立审计员')) {
          legacyAuditCount += 1;
          return '## 审计结论\n1. 位置: src/a.ts:1 仍未通过；触发：验收用例失败\nVERDICT: FAIL';
        }
        if (ctx.prompt.includes('REPAIR_DECISION')) {
          legacyRepairCount += 1;
          return { text: '修复。\nREPAIR_DECISION: ACCEPT_ALL', writes: [{ path: 'e.ts', content: "export const E = 'legacy-r3';\n" }] };
        }
        return raceScript(() => 'ok')(ctx);
      },
      { settleMsOverride: 5, emptyTextRetryDelayMs: 5 },
    );
    const gLegacyResume = world.races.get('race-legacy-reopen')!;
    world.races.resume(gLegacyResume.id);
    await until(world, 'legacy reopen 恰好只跑 1 轮后收敛 undelivered', () => gLegacyResume.stage === 'done');
    expect(gLegacyResume.repairRound).toBe(3);
    expect(legacyRepairCount).toBe(1);
    expect(legacyAuditCount).toBe(1);
    expect(raceOutcome(gLegacyResume)).toBe('undelivered');
  }, 90_000);
});
