/**
 * 赛马角色档位解析单测：plan 拆为独立开关后的两轴语义回归锚点 ——
 * ① 只读角色 = plan:true + default 权限（kimi/agy 例外：auto + 提示词护栏）；
 * ② builder 恒可写；③ 显式覆盖两轴各自生效；④ 旧配置 'plan' 字符串兼容翻译。
 */
import { describe, expect, it } from 'vitest';

import type { RaceRoleConfig } from './race';
import { raceAwaitingDecision, readOnlyMode, resolveRoleMode } from './race';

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
