/**
 * 赛马角色档位解析单测：plan 拆为独立开关后的两轴语义回归锚点 ——
 * ① 只读角色 = plan:true + default 权限（kimi/agy 例外：auto + 提示词护栏）；
 * ② builder 恒可写；③ 显式覆盖两轴各自生效；④ 旧配置 'plan' 字符串兼容翻译。
 */
import { describe, expect, it } from 'vitest';

import type { EngineId } from './types';
import type { RaceRoleConfig } from './race';
import {
  allTuneableRoles,
  availableDesignateStrategies,
  clampRaceInterventionMode,
  defaultRaceInterventionMode,
  formatRaceStatsCost,
  isDesignateStrategyValid,
  isWorkStage,
  normalizeDesignateStrategy,
  normalizeRaceCwd,
  raceAwaitingDecision,
  raceCwdGroupId,
  raceHasPendingRevision,
  raceInterventionModes,
  raceOutcome,
  raceResumeDirectly,
  raceTerminalNeedsAttention,
  raceWaitingForUser,
  readOnlyMode,
  resolveRaceStats,
  resolveRoleMode,
  roleStageAccumulatedMs,
  sameCwdActiveRaces,
  sameCwdWriteConflicts,
  stageAccumulatedMs,
  strategyTargetRacer,
  tuneableRolesForStage,
  tuneRolePhase,
  validateDesignateStrategy,
} from './race';

function cfg(engine: RaceRoleConfig['engine'], extra?: Partial<RaceRoleConfig>): RaceRoleConfig {
  return { engine, modelId: 'm', ...extra };
}

describe('readOnlyMode（只读角色两轴）', () => {
  it('codex/claude/opencode = plan:true + default 权限（引擎级真只读）', () => {
    for (const engine of ['codex', 'claude', 'opencode'] as const) {
      expect(readOnlyMode(engine)).toEqual({ permissionMode: 'default', planMode: true });
    }
  });

  it('kimi = auto + 不进 plan（无人值守防审批死锁，只读靠提示词护栏）', () => {
    expect(readOnlyMode('kimi')).toEqual({ permissionMode: 'auto', planMode: false });
  });

  it('★ 集合钉死：八引擎逐家两轴（needsGuard 传递性口径 = planMode:false 五家）', () => {
    // RaceOrchestrator.needsGuard 已改为直接调用 readOnlyMode(...).planMode === false，
    // 故钉住本集合即传递性钉住「哪些引擎的只读角色必须挂 READONLY_GUARD 提示词护栏」。
    // auto + 不进 plan 三家：kimi / dsh / omp（无引擎级只读沙箱，
    // 或 plan 通道不可用/退出依赖无人可点的审批）。
    const autoNoPlan: EngineId[] = ['kimi', 'dsh', 'omp'];
    // default + 进 plan 三家：codex / opencode / claude（引擎级真只读）。
    const defaultPlan: EngineId[] = ['codex', 'opencode', 'claude'];
    // default + 不进 plan 一家：pi（无权限面也无 plan 通道 —— permissionMode 只是惰性
    // 字段，中性 'default' 不谎报自动放行；planMode:false 才挂 READONLY_GUARD）。
    const defaultNoPlan: EngineId[] = ['pi'];
    for (const engine of autoNoPlan) {
      expect(readOnlyMode(engine), engine).toEqual({ permissionMode: 'auto', planMode: false });
    }
    for (const engine of defaultPlan) {
      expect(readOnlyMode(engine), engine).toEqual({ permissionMode: 'default', planMode: true });
    }
    for (const engine of defaultNoPlan) {
      expect(readOnlyMode(engine), engine).toEqual({ permissionMode: 'default', planMode: false });
    }
    // 分区穷举：三组互斥且并集恰为全部引擎（新增引擎未表态时本断言先红）。
    const all: EngineId[] = [
      'kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'pi',
    ];
    const grouped = [...autoNoPlan, ...defaultPlan, ...defaultNoPlan];
    expect(new Set(grouped).size).toBe(all.length);
    expect(grouped.sort()).toEqual([...all].sort());
  });
});

describe('resolveRoleMode', () => {
  it('builder 恒可写（auto，不进 plan）', () => {
    expect(resolveRoleMode('builder', cfg('codex'))).toEqual({ permissionMode: 'auto', planMode: false });
  });

  it('选手/裁判默认走 readOnlyMode', () => {
    expect(resolveRoleMode('racerA', cfg('codex'))).toEqual({ permissionMode: 'default', planMode: true });
    expect(resolveRoleMode('racerB', cfg('kimi'))).toEqual({ permissionMode: 'auto', planMode: false });
    expect(resolveRoleMode('preJudge', cfg('claude'))).toEqual({ permissionMode: 'default', planMode: true });
  });

  it('显式覆盖：permissionMode 与 planMode 两轴各自生效', () => {
    expect(resolveRoleMode('racerA', cfg('codex', { permissionMode: 'yolo' }))).toEqual({
      permissionMode: 'yolo',
      planMode: false,
    });
    expect(resolveRoleMode('racerA', cfg('codex', { permissionMode: 'yolo', planMode: true }))).toEqual({
      permissionMode: 'yolo',
      planMode: true,
    });
  });

  it('旧配置兼容：permissionMode "plan" 字符串翻译为 default + planMode:true', () => {
    const legacy = { engine: 'codex', modelId: 'm', permissionMode: 'plan' } as unknown as RaceRoleConfig;
    expect(resolveRoleMode('racerA', legacy)).toEqual({ permissionMode: 'default', planMode: true });
  });
});

describe('raceAwaitingDecision（等你决策判定）', () => {
  const base = {
    id: 'r1',
    prompt: 'p',
    cwd: '.',
    roles: {},
    sessions: {},
    finalPlanVersion: 0,
    annotations: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Parameters<typeof raceAwaitingDecision>[0];
  const g = (extra: Partial<Parameters<typeof raceAwaitingDecision>[0]>) => ({ ...base, ...extra });

  it('suggest 模式初审评审中（未收场无推荐）：不算等决策', () => {
    expect(raceAwaitingDecision(g({ stage: 'judging', preJudgeMode: 'suggest' }))).toBe(false);
  });

  it('推荐已产出（收场）：算等决策，用户可采纳/改选', () => {
    expect(
      raceAwaitingDecision(g({ stage: 'judging', preJudgeMode: 'suggest', preJudgeSettled: true, preJudgeRecommendation: { strategy: 'adoptA' } as never })),
    ).toBe(true);
  });

  it('初审降级失败（收场无推荐）：回到纯人工，算等决策', () => {
    expect(raceAwaitingDecision(g({ stage: 'judging', preJudgeMode: 'auto', preJudgeSettled: true }))).toBe(true);
  });

  it('off 模式 judging 即等决策；已采纳 / 非 judging 阶段不算', () => {
    expect(raceAwaitingDecision(g({ stage: 'judging' }))).toBe(true);
    expect(raceAwaitingDecision(g({ stage: 'judging', adopt: { strategy: 'adoptB' } as never }))).toBe(false);
    expect(raceAwaitingDecision(g({ stage: 'planning', preJudgeMode: 'suggest' }))).toBe(false);
  });

  it('designate 模式不视作初审评审中：未采纳时算等决策，已采纳后不算', () => {
    expect(raceAwaitingDecision(g({ stage: 'judging', preJudgeMode: 'designate' }))).toBe(true);
    expect(
      raceAwaitingDecision(g({ stage: 'judging', preJudgeMode: 'designate', adopt: { strategy: 'preferA' } })),
    ).toBe(false);
  });
});

/**
 * 终局性质判定（raceOutcome / raceTerminalNeedsAttention）—— 2026-09-26 事故回归。
 *
 * 事故：一场赛马修复预算耗尽未交付（stage=done / delivered=false / audit FAIL /
 * repairRound=max），手机端显示「需要处理」而桌面端 pill 完全消失，且两边都
 * 没有任何可操作按钮。根因是「终局性质」没有字段承载 —— 桌面 `activeComposerRace`
 * 写 `stage !== 'done'`、手机 HomePage 写 `delivered === false`，同一事实两处
 * 手写谓词、结论相反。本组锁住唯一真源。
 */
describe('raceOutcome（终局性质唯一真源）', () => {
  const base = { stage: 'done' as const };

  it('未终结 → undefined（不看 delivered 等终局字段）', () => {
    expect(raceOutcome({ stage: 'auditing' })).toBeUndefined();
    expect(raceOutcome({ stage: 'repairing', delivered: false })).toBeUndefined();
    expect(raceOutcome({ stage: 'judging', delivered: true })).toBeUndefined();
  });

  it('持久化的 outcome 优先（新数据不看派生）', () => {
    expect(raceOutcome({ ...base, outcome: 'undelivered', delivered: true })).toBe('undelivered');
    expect(raceOutcome({ ...base, outcome: 'aborted', delivered: true })).toBe('aborted');
    expect(raceOutcome({ ...base, outcome: 'overridden' })).toBe('overridden');
  });

  it('旧数据回落：已交付 / 人工放行', () => {
    expect(raceOutcome({ ...base, delivered: true })).toBe('delivered');
    expect(raceOutcome({ ...base, delivered: true, auditOverridden: true })).toBe('overridden');
  });

  it('旧数据回落：审计未通过 + 轮次用满 → undelivered（事故现场）', () => {
    expect(
      raceOutcome({ ...base, delivered: false, audit: { passed: false }, repairRound: 3, maxRepairRounds: 3 }),
    ).toBe('undelivered');
  });

  it('旧数据回落：轮次未满 / 无审计 / 审计通过 → aborted（中止或收敛）', () => {
    expect(
      raceOutcome({ ...base, delivered: false, audit: { passed: false }, repairRound: 1, maxRepairRounds: 3 }),
    ).toBe('aborted');
    expect(raceOutcome({ ...base, delivered: false })).toBe('aborted');
    expect(
      raceOutcome({ ...base, delivered: false, audit: { passed: true }, repairRound: 3, maxRepairRounds: 3 }),
    ).toBe('aborted');
  });

  it('raceTerminalNeedsAttention 只认「预算耗尽未交付」', () => {
    expect(raceTerminalNeedsAttention({ ...base, outcome: 'undelivered' })).toBe(true);
    expect(raceTerminalNeedsAttention({ ...base, outcome: 'aborted' })).toBe(false);
    expect(raceTerminalNeedsAttention({ ...base, outcome: 'delivered' })).toBe(false);
    expect(raceTerminalNeedsAttention({ ...base, outcome: 'overridden' })).toBe(false);
    // 进行中永不「待处理」（它有自己的运行中表达）。
    expect(raceTerminalNeedsAttention({ stage: 'auditing' })).toBe(false);
  });
});

/**
 * 「一键继续」可直达判定 —— 2026-09-29 用户报障回归。
 *
 * 事故：对话页输入框上方的赛马横条（桌面 `RaceStatusPill` / 手机
 * `MobileRaceStatusPill`）在被打断时右侧显示实心「继续」按钮，但点击只
 * `openRace()` 进赛马页 —— 用户以为点了继续，实际什么都没继续，还得在赛马页
 * 再点一次。根因是四个短按钮（去决策/去定稿/继续/放行）共用同一个「开页面」
 * 处理器，其中只有「继续」是无需额外输入即可直达执行的动作。
 *
 * 本组锁住判据本身；两端各自的按钮接线由各自的渲染测试锁（契约 250 的教训：
 * 谓词必须单一真源，两端各写一份必然分裂）。
 */
describe('raceResumeDirectly（一键继续可直达）', () => {
  it('被打断且停在可重跑的工作阶段 → true', () => {
    for (const stage of ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'] as const) {
      expect(raceResumeDirectly({ stage, interrupted: true })).toBe(true);
    }
  });

  it('未被打断 → false（正常跑的场次不该出现「继续」）', () => {
    expect(raceResumeDirectly({ stage: 'planning' })).toBe(false);
    expect(raceResumeDirectly({ stage: 'building', interrupted: false })).toBe(false);
  });

  it('终态/配置态 → false', () => {
    expect(raceResumeDirectly({ stage: 'done', interrupted: true })).toBe(false);
    expect(raceResumeDirectly({ stage: 'config', interrupted: true })).toBe(false);
  });

  it('「预算耗尽未交付」→ false（它有自己的「放行」动作，不抢档）', () => {
    expect(
      raceResumeDirectly({
        stage: 'done',
        interrupted: true,
        delivered: false,
        audit: { passed: false },
        repairRound: 3,
        maxRepairRounds: 3,
      }),
    ).toBe(false);
  });

  it('**刻意不看 error**：重启恢复只置 interrupted、不清残留 error', () => {
    // RaceManager.loadPersisted 的恢复分支就是 `{ ...g, interrupted: !waitingUser }`
    // —— 不带 error 清理。若此处读 error，同一场赛马桌面端（errors 映射为空）
    // 与手机端（race.error 仍在）会得出相反结论，正是契约 250 记的那种分裂。
    expect(raceResumeDirectly({ stage: 'planning', interrupted: true, error: '重启前的旧错' })).toBe(true);
  });
});

/**
 * 阶段累积 AI 时间的取数真源 —— 2026-09-30 用户第③问（「中断后继续的赛马，
 * rail 里的时间就是继续后的时间，合理吗」）的底层纯函数。
 *
 * 口径 = 该阶段内各 AI 运行窗的并集（窗口关闭时逐笔累加），**不含**人工等待/
 * 中断停机。两端 rail 与审计卡都吃它，故必须直测（此前只被两端渲染测试间接
 * 覆盖，且都只测有值路径）。
 */
describe('stageAccumulatedMs（阶段累积 AI 时间）', () => {
  it('取该阶段已结算的 durationMs', () => {
    expect(stageAccumulatedMs({ building: { durationMs: 90_000, inputTokens: 0, outputTokens: 0 } }, 'building')).toBe(90_000);
  });

  it('config / done 不计时 → 0（它们不是工作阶段）', () => {
    const stats = { config: { durationMs: 5_000, inputTokens: 0, outputTokens: 0 } } as never;
    expect(stageAccumulatedMs(stats, 'config')).toBe(0);
    expect(stageAccumulatedMs({ done: { durationMs: 5_000, inputTokens: 0, outputTokens: 0 } } as never, 'done')).toBe(0);
  });

  it('stats 缺省 / 该阶段无记录 → 0（不产生 NaN）', () => {
    expect(stageAccumulatedMs(undefined, 'building')).toBe(0);
    expect(stageAccumulatedMs({}, 'auditing')).toBe(0);
  });

  it('isWorkStage 与 stats 键集合同源', () => {
    for (const st of ['planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'] as const) {
      expect(isWorkStage(st)).toBe(true);
    }
    expect(isWorkStage('config')).toBe(false);
    expect(isWorkStage('done')).toBe(false);
  });
});

/**
 * 「调整角色」弹窗可调集合的单一真源（契约 94）—— 2026-10-04 用户报障：
 * 「独立审计」环节的审计停摆横幅文案承诺「可调整/更换审计角色后重试」，
 * 但弹窗（双端各自硬编码只列 A/B/C + 裁判）根本没有审计行，承诺无法兑现。
 * 本真源按当前环节过滤可调角色，双端弹窗与主进程 updateRole 同口径。
 */
describe('tuneableRolesForStage（按环节可调角色真源）', () => {
  it('双规划 / 交叉反驳 → 参赛选手', () => {
    expect(tuneableRolesForStage('planning')).toEqual(['racerA', 'racerB', 'racerC']);
    expect(tuneableRolesForStage('rebuttal')).toEqual(['racerA', 'racerB', 'racerC']);
  });

  it('裁判融合 → 参赛选手 + 初审 + 裁判（选手用于「重跑规划」前置调整）', () => {
    expect(tuneableRolesForStage('judging')).toEqual(['racerA', 'racerB', 'racerC', 'preJudge', 'judge']);
  });

  it('执行 → 执行者；独立审计 → 审计', () => {
    expect(tuneableRolesForStage('building')).toEqual(['builder']);
    // 报障现场：审计环节必须能调审计员，否则横幅文案是空头支票。
    expect(tuneableRolesForStage('auditing')).toEqual(['auditor']);
  });

  it('修复回环 → 执行者 + 审计（修复中可预置审计员，停摆时换审计员解卡）', () => {
    expect(tuneableRolesForStage('repairing')).toEqual(['builder', 'auditor']);
  });

  it('已剔除选手不出现在选手环节（与编排器一致）', () => {
    expect(tuneableRolesForStage('planning', ['racerB'])).toEqual(['racerA', 'racerC']);
    expect(tuneableRolesForStage('judging', ['racerA', 'racerB'])).toEqual(['racerC', 'preJudge', 'judge']);
  });

  it('config / done 无环节在跑 → 空集（不误导可调）', () => {
    expect(tuneableRolesForStage('config')).toEqual([]);
    expect(tuneableRolesForStage('done')).toEqual([]);
  });

  it('preJudge 仅在裁判融合环节可调（规划/执行/审计/终态不列）', () => {
    expect(tuneableRolesForStage('judging')).toContain('preJudge');
    for (const st of ['config', 'planning', 'rebuttal', 'building', 'auditing', 'repairing', 'done'] as const) {
      expect(tuneableRolesForStage(st)).not.toContain('preJudge');
    }
  });
});

/**
 * 整场总控档（契约 350 全局档）：允许**提前**配置后续环节角色
 *（「提前更改执行选手，不用等到执行环节再改」）。编排器 updateRole 在非对应
 * 环节本来就走「只落配置」分支，可调性由 `raceCommandAllowed`（NOT_DONE）决定。
 */
describe('allTuneableRoles（整场总控真源）', () => {
  it('任意工作阶段 → 全部角色（选手 + 初审 + 裁判 + 执行者 + 审计）', () => {
    for (const st of ['config', 'planning', 'rebuttal', 'judging', 'building', 'auditing', 'repairing'] as const) {
      expect(allTuneableRoles(st)).toEqual(['racerA', 'racerB', 'racerC', 'preJudge', 'judge', 'builder', 'auditor']);
    }
  });

  it('已剔除选手不列（与编排器一致）', () => {
    expect(allTuneableRoles('planning', ['racerB'])).toEqual(['racerA', 'racerC', 'preJudge', 'judge', 'builder', 'auditor']);
  });

  it('done → 空集（updateRole 的门是 NOT_DONE，列出来只会点了没反应）', () => {
    expect(allTuneableRoles('done')).toEqual([]);
  });

  it('preJudge 在总控候选集合（由视图层按是否启用与模式过滤）', () => {
    expect(allTuneableRoles('judging')).toContain('preJudge');
  });
});

describe('tuneRolePhase（角色相对当前环节的位置）', () => {
  it('规划：选手当前，裁判/执行者/审计待执行', () => {
    expect(tuneRolePhase('racerA', 'planning')).toBe('current');
    expect(tuneRolePhase('judge', 'planning')).toBe('upcoming');
    expect(tuneRolePhase('builder', 'planning')).toBe('upcoming');
    expect(tuneRolePhase('auditor', 'planning')).toBe('upcoming');
  });

  it('裁判融合：选手已收笔（past），裁判当前，执行者/审计待执行', () => {
    expect(tuneRolePhase('racerB', 'judging')).toBe('past');
    expect(tuneRolePhase('judge', 'judging')).toBe('current');
    expect(tuneRolePhase('builder', 'judging')).toBe('upcoming');
    expect(tuneRolePhase('auditor', 'judging')).toBe('upcoming');
  });

  it('执行：选手/裁判已过，执行者当前，审计待执行', () => {
    expect(tuneRolePhase('racerA', 'building')).toBe('past');
    expect(tuneRolePhase('judge', 'building')).toBe('past');
    expect(tuneRolePhase('builder', 'building')).toBe('current');
    expect(tuneRolePhase('auditor', 'building')).toBe('upcoming');
  });

  it('修复回环：执行者与审计都是当前（二者都在飞/待续）', () => {
    expect(tuneRolePhase('builder', 'repairing')).toBe('current');
    expect(tuneRolePhase('auditor', 'repairing')).toBe('current');
    expect(tuneRolePhase('racerA', 'repairing')).toBe('past');
  });
});

describe('roleStageAccumulatedMs & resolveRaceStats', () => {
  it('roleStageAccumulatedMs 仅读取工作阶段对应角色落账用时，非工作/缺省返回 0', () => {
    const stats = {
      building: { durationMs: 120_000, inputTokens: 100, outputTokens: 20, roleDurations: { builder: 118_500 } },
    };
    expect(roleStageAccumulatedMs(stats, 'building', 'builder')).toBe(118_500);
    expect(roleStageAccumulatedMs(stats, 'building', 'auditor')).toBe(0);
    expect(roleStageAccumulatedMs(stats, 'config', 'builder')).toBe(0);
    expect(roleStageAccumulatedMs(stats, 'done', 'builder')).toBe(0);
    expect(roleStageAccumulatedMs(undefined, 'building', 'builder')).toBe(0);
  });

  it('resolveRaceStats 在首回合未落账（stats 空或当前阶段无 stats）时合成实时占位行', () => {
    // 规划首回合刚开跑（stats 尚未产生）：仍生成 planning 占位行
    const planLive = resolveRaceStats({ stage: 'planning', stageAt: 1_000 }, 12_000);
    expect(planLive).not.toBeNull();
    expect(planLive!.rows).toHaveLength(1);
    expect(planLive!.rows[0]).toMatchObject({
      stage: 'planning',
      settled: false,
      durationMs: 12_000,
      isCurrent: true,
    });
    expect(planLive!.total.durationMs).toBe(12_000);

    // 前序阶段已落账 + 执行者首回合在飞（stats.building 尚未落账）
    const buildLive = resolveRaceStats(
      {
        stage: 'building',
        stageAt: 50_000,
        stats: {
          planning: { durationMs: 60_000, inputTokens: 1_000, outputTokens: 200, costUsd: 1.5 },
        },
      },
      30_000,
    );
    expect(buildLive!.rows.map((r) => [r.stage, r.settled, r.durationMs])).toEqual([
      ['planning', true, 60_000],
      ['building', false, 30_000],
    ]);
    expect(buildLive!.total.durationMs).toBe(90_000);
    expect(buildLive!.total.inputTokens).toBe(1_000);
  });

  it('resolveRaceStats 无统计且未开跑时返回 null；非运行态不凭空合成占位行', () => {
    expect(resolveRaceStats({ stage: 'config', stats: undefined }, 0)).toBeNull();
    expect(resolveRaceStats({ stage: 'planning', stats: undefined }, 0)).toBeNull();

    // judging 刚进入等待人工决策（stageAt 缺省），之前规划已落账 → 不提前生成 judging 占位行
    const awaiting = resolveRaceStats(
      {
        stage: 'judging',
        stats: { planning: { durationMs: 10_000, inputTokens: 500, outputTokens: 100 } },
      },
      0,
    );
    expect(awaiting!.rows.map((r) => r.stage)).toEqual(['planning']);
  });

  it('resolveRaceStats 与 formatRaceStatsCost：未计价或历史 costUsd=0 显示「—」而非 ¥0；部分计价标「≥」', () => {
    // 全部阶段未计价（含历史持久化落成 costUsd: 0 的行）：total.costUsd 为 undefined，格式化为 '—'
    const allUnpriced = resolveRaceStats(
      {
        stage: 'done',
        stats: {
          planning: { durationMs: 10_000, inputTokens: 1000, outputTokens: 200 },
          building: { durationMs: 20_000, inputTokens: 2000, outputTokens: 300, costUsd: 0 },
        },
      },
      0,
    );
    expect(allUnpriced!.total.costUsd).toBeUndefined();
    expect(allUnpriced!.costPartial).toBeUndefined();
    expect(formatRaceStatsCost(allUnpriced!.total.costUsd, allUnpriced!.costPartial, 'cny', 7.2)).toBe('—');
    expect(formatRaceStatsCost(0, false, 'usd', 7.2)).toBe('—');

    // 部分阶段已计价 + 另一阶段有 token 但无费用 → total.costPartial=true 且格式化前缀 '≥'
    const mixed = resolveRaceStats(
      {
        stage: 'done',
        stats: {
          planning: { durationMs: 10_000, inputTokens: 1000, outputTokens: 200, costUsd: 1.0 },
          building: { durationMs: 20_000, inputTokens: 2000, outputTokens: 300, costUsd: 0 },
        },
      },
      0,
    );
    expect(mixed!.total.costUsd).toBeCloseTo(1.0, 10);
    expect(mixed!.costPartial).toBe(true);
    expect(formatRaceStatsCost(mixed!.total.costUsd, mixed!.costPartial, 'usd', 7.2)).toBe('≥$1.00');
    expect(formatRaceStatsCost(0.0001, true, 'usd', 7.2)).toBe('≥<$0.01');
  });

  it('strategyTargetRacer：映射 adoptX / preferX 与旧字段，未知或空值返回 null', () => {
    expect(strategyTargetRacer('adoptA')).toBe('racerA');
    expect(strategyTargetRacer('preferA')).toBe('racerA');
    expect(strategyTargetRacer('aOverB')).toBe('racerA');
    expect(strategyTargetRacer('adoptB')).toBe('racerB');
    expect(strategyTargetRacer('preferB')).toBe('racerB');
    expect(strategyTargetRacer('bOverA')).toBe('racerB');
    expect(strategyTargetRacer('adoptC')).toBe('racerC');
    expect(strategyTargetRacer('preferC')).toBe('racerC');
    expect(strategyTargetRacer(undefined)).toBeNull();
    expect(strategyTargetRacer('unknown')).toBeNull();
  });

  it('raceInterventionModes / defaultRaceInterventionMode / clampRaceInterventionMode：全引擎开放 interrupt 档', () => {
    expect(raceInterventionModes(true)).toEqual(['steer', 'after_turn', 'interrupt']);
    expect(raceInterventionModes(false)).toEqual(['after_turn', 'interrupt']);
    expect(defaultRaceInterventionMode(true)).toBe('steer');
    expect(defaultRaceInterventionMode(false)).toBe('after_turn');

    expect(clampRaceInterventionMode('steer', true)).toBe('steer');
    expect(clampRaceInterventionMode('interrupt', true)).toBe('interrupt');
    expect(clampRaceInterventionMode(undefined, true)).toBe('steer');

    expect(clampRaceInterventionMode('steer', false)).toBe('after_turn');
    expect(clampRaceInterventionMode('after_turn', false)).toBe('after_turn');
    expect(clampRaceInterventionMode('interrupt', false)).toBe('interrupt');
    expect(clampRaceInterventionMode(undefined, false)).toBe('after_turn');
  });

  it('P0-3：raceCwdGroupId 无路径哈希与 sameCwdActiveRaces / sameCwdWriteConflicts 跨端匹配', () => {
    const idPosix = raceCwdGroupId('/repo/my-project/');
    const idPosixPlain = raceCwdGroupId('/repo/my-project');
    expect(idPosix).toBeDefined();
    expect(idPosix).toBe(idPosixPlain);
    expect(idPosix).not.toContain('my-project');

    const idWin1 = raceCwdGroupId('C:\\Repo\\Demo\\');
    const idWin2 = raceCwdGroupId('c:/Repo/Demo');
    const idWin3 = raceCwdGroupId('\\\\?\\C:\\repo\\demo\\');
    expect(idWin1).toBe(idWin2);
    expect(idWin1).toBe(idWin3);
    expect(normalizeRaceCwd('\\\\Server\\Share\\Proj\\')).toBe('//server/share/proj');
    expect(normalizeRaceCwd('//server/share/proj')).toBe('//server/share/proj');
    expect(normalizeRaceCwd('/Repo/Demo')).not.toBe(normalizeRaceCwd('/repo/demo'));

    const races = [
      { id: 'r-remote', stage: 'planning' as const, cwdGroupId: idPosix, interrupted: false },
      { id: 'r-local', stage: 'building' as const, cwd: '/repo/my-project', interrupted: false },
      { id: 'r-done', stage: 'done' as const, cwdGroupId: idPosix },
      { id: 'r-other', stage: 'building' as const, cwdGroupId: raceCwdGroupId('/repo/other') },
    ];
    expect(sameCwdActiveRaces(races, '/repo/my-project').map((r) => r.id)).toEqual(['r-remote', 'r-local']);
    expect(sameCwdActiveRaces(races, { cwdGroupId: idPosix }, 'r-remote').map((r) => r.id)).toEqual(['r-local']);
    expect(sameCwdWriteConflicts(races, { cwdGroupId: idPosix }).map((r) => r.id)).toEqual(['r-local']);
  });

  it('P0-4：raceResumeDirectly 在 revertingBuilder 期间返回 false', () => {
    expect(raceResumeDirectly({ stage: 'repairing', interrupted: true })).toBe(true);
    expect(raceResumeDirectly({ stage: 'repairing', interrupted: true, revertingBuilder: true })).toBe(false);
  });

  it('P1-3：availableDesignateStrategies / normalizeDesignateStrategy / validateDesignateStrategy 校验与收敛', () => {
    expect(availableDesignateStrategies(false)).toEqual(['adoptA', 'adoptB', 'preferA', 'preferB']);
    expect(isDesignateStrategyValid('adoptC', { hasRacerC: false })).toBe(false);
    expect(isDesignateStrategyValid('adoptA', { hasRacerC: true, eliminated: ['racerA'] })).toBe(false);
    expect(isDesignateStrategyValid('preferC', { hasRacerC: true, eliminated: ['racerA'] })).toBe(true);
    expect(
      isDesignateStrategyValid('preferC', {
        roles: { racerA: {}, racerB: {}, racerC: {} },
        eliminated: ['racerA'],
      }),
    ).toBe(true);

    expect(normalizeDesignateStrategy('adoptC', { hasRacerC: false })).toBe('adoptA');
    expect(normalizeDesignateStrategy('adoptA', { hasRacerC: true, eliminated: ['racerA'], fallback: 'preferC' })).toBe(
      'preferC',
    );

    expect(validateDesignateStrategy('designate', undefined, { hasRacerC: true })).toEqual({
      ok: false,
      reason: 'missing_strategy',
    });
    expect(validateDesignateStrategy('designate', 'bogus', { hasRacerC: true })).toEqual({
      ok: false,
      reason: 'invalid_strategy',
    });
    expect(validateDesignateStrategy('designate', 'adoptC', { hasRacerC: false })).toEqual({
      ok: false,
      reason: 'racer_inactive',
    });
    expect(validateDesignateStrategy('designate', 'adoptB', { hasRacerC: true, eliminated: ['racerB'] })).toEqual({
      ok: false,
      reason: 'racer_inactive',
    });
    expect(validateDesignateStrategy('designate', 'preferB', { hasRacerC: true, eliminated: ['racerA'] })).toEqual({
      ok: true,
      strategy: 'preferB',
    });
    expect(validateDesignateStrategy('suggest', 'bogus', { hasRacerC: false })).toEqual({
      ok: true,
      strategy: undefined,
    });
  });

  it('R8 P1-2 & P2-4：raceHasPendingRevision 优先读显式 revisionPending，兼容旧数据推导且对 finalPlanVersion=0 空批注不误判', () => {
    expect(raceHasPendingRevision({ finalPlan: '# p', annotations: [], finalPlanVersion: 0 })).toBe(false);
    expect(raceHasPendingRevision({ finalPlan: '# p', annotations: ['a'], finalPlanVersion: 1 })).toBe(true);
    expect(raceHasPendingRevision({ finalPlan: '# p', annotations: ['a'], finalPlanVersion: 2 })).toBe(false);
    expect(raceHasPendingRevision({ finalPlan: '# p', annotations: ['a', 'b'], finalPlanVersion: 2, revisionPending: false })).toBe(false);
    expect(raceHasPendingRevision({ finalPlan: '# p', annotations: ['a'], finalPlanVersion: 2, revisionPending: true })).toBe(true);
    expect(raceHasPendingRevision({ finalPlan: undefined, annotations: ['a'], finalPlanVersion: 1, revisionPending: true })).toBe(false);
    expect(
      raceWaitingForUser({
        stage: 'judging',
        adopt: { strategy: 'adoptA' },
        finalPlan: '# p',
        annotations: [],
        finalPlanVersion: 0,
      }),
    ).toBe(true);
    expect(
      raceWaitingForUser({
        stage: 'judging',
        adopt: { strategy: 'adoptA' },
        finalPlan: '# p',
        annotations: ['a', 'b'],
        finalPlanVersion: 2,
        revisionPending: false,
      }),
    ).toBe(true);
    expect(
      raceWaitingForUser({
        stage: 'judging',
        adopt: { strategy: 'adoptA' },
        finalPlan: '# p',
        annotations: ['a'],
        finalPlanVersion: 2,
        revisionPending: true,
      }),
    ).toBe(false);
  });
});
