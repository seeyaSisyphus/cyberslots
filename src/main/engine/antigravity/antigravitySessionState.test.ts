/**
 * resolveSessionState 单测 —— 会话状态投影（P3 第五刀的验收锚点）。
 *
 * 钉的是两条容易搞混的口径：
 *   · 模型**基名列表**优先取 `configOptions.model` 的枚举值；展示矩阵
 *     （`models.availableModels` = 基名 × 思考深度）只在缺失时回落，且要归一去重；
 *   · plan 是**粘性**的：只置真、不因当前模式不是 plan 而回落。
 */
import { describe, expect, it } from 'vitest';

import { resolveSessionState } from './antigravitySessionState';

function option(id: string, currentValue: string, values: string[]) {
  return {
    id,
    name: id,
    category: id === 'model' ? 'model' : id === 'mode' ? 'mode' : 'thought_level',
    type: 'select',
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

describe('resolveSessionState', () => {
  it('缺 sessionId 且无兜底 → 抛错（会话 id 是后续所有请求的锚点）', () => {
    expect(() => resolveSessionState({ session: {}, currentModel: '', currentPlanActive: false })).toThrow(
      /会话 id/,
    );
  });

  it('sessionId 缺失时用兜底（resume 的 load 响应可能不回 id）', () => {
    const resolved = resolveSessionState({
      session: {},
      fallbackId: 'resumed-1',
      currentModel: '',
      currentPlanActive: false,
    });
    expect(resolved.sessionId).toBe('resumed-1');
  });

  it('★ 模型列表优先取 configOptions.model 的枚举值（展示矩阵不直接当列表）', () => {
    const resolved = resolveSessionState({
      session: {
        sessionId: 's1',
        configOptions: [option('model', 'gemini-3-pro', ['gemini-3-pro', 'gemini-3-flash'])],
        models: {
          currentModelId: 'gemini-3-pro',
          availableModels: [{ modelId: 'gemini-3-pro-low' }, { modelId: 'gemini-3-pro-high' }],
        },
      },
      currentModel: '',
      currentPlanActive: false,
    });
    expect(resolved.models).toEqual(['gemini-3-pro', 'gemini-3-flash']);
    expect(resolved.model).toBe('gemini-3-pro');
  });

  it('没有 configOptions.model 时回落展示矩阵，并归一去重', () => {
    const resolved = resolveSessionState({
      session: {
        sessionId: 's1',
        models: {
          currentModelId: 'gemini-3-pro',
          availableModels: [{ modelId: 'gemini-3-pro-low' }, { modelId: 'gemini-3-pro-high' }],
        },
      },
      currentModel: '',
      currentPlanActive: false,
    });
    // 两个思考档归一到同一个基名 → 只留一行。
    expect(resolved.models).toEqual(['gemini-3-pro']);
  });

  it('★ plan 粘性：当前模式不是 plan 也不回落；是 plan 则置真', () => {
    const stay = resolveSessionState({
      session: { sessionId: 's1', modes: { currentModeId: 'default' } },
      currentModel: '',
      currentPlanActive: true,
    });
    expect(stay.planActive).toBe(true);
    const turnOn = resolveSessionState({
      session: { sessionId: 's1', configOptions: [option('mode', 'plan', ['default', 'plan'])] },
      currentModel: '',
      currentPlanActive: false,
    });
    expect(turnOn.planActive).toBe(true);
  });

  it('当前模型不在列表里时补进去（引擎给 currentModelId 但枚举漏项的旧形态）', () => {
    const resolved = resolveSessionState({
      session: {
        sessionId: 's1',
        models: { currentModelId: 'legacy-model', availableModels: [{ modelId: 'new-model' }] },
      },
      currentModel: '',
      currentPlanActive: false,
    });
    expect(resolved.models).toContain('legacy-model');
  });
});
