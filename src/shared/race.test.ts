/**
 * 赛马角色档位解析单测：plan 拆为独立开关后的两轴语义回归锚点 ——
 * ① 只读角色 = plan:true + default 权限（kimi/agy 例外：auto + 提示词护栏）；
 * ② builder 恒可写；③ 显式覆盖两轴各自生效；④ 旧配置 'plan' 字符串兼容翻译。
 */
import { describe, expect, it } from 'vitest';

import type { RaceRoleConfig } from './race';
import { raceAwaitingDecision, raceOutcome, raceTerminalNeedsAttention, readOnlyMode, resolveRoleMode } from './race';

function cfg(engine: RaceRoleConfig['engine'], extra?: Partial<RaceRoleConfig>): RaceRoleConfig {
  return { engine, modelId: 'm', ...extra };
}

describe('readOnlyMode（只读角色两轴）', () => {
  it('codex/claude/omp/opencode = plan:true + default 权限（引擎级真只读）', () => {
    for (const engine of ['codex', 'claude', 'omp', 'opencode'] as const) {
      expect(readOnlyMode(engine)).toEqual({ permissionMode: 'default', planMode: true });
    }
  });

  it('kimi/antigravity = auto + 不进 plan（无人值守防审批死锁，只读靠提示词护栏）', () => {
    expect(readOnlyMode('kimi')).toEqual({ permissionMode: 'auto', planMode: false });
    expect(readOnlyMode('antigravity')).toEqual({ permissionMode: 'auto', planMode: false });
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
