/**
 * qoderSessionState 单测 —— 会话状态解析与 ACP mode/权限映射（P3 抽取的验收锚点）。
 *
 * 关键语义（都有真实形态）：
 *   · 响应不带 `models` / `modes` 块时，模型与 mode 必须**沿用会话前状态**（清空会让
 *     resume 进计划态显示成非计划）；
 *   · 会话落在 plan 档 → `planActive=true`；非 plan 档 → 清 plan 并按 ACP mode 映射权限档
 *     （plan 不映射权限，避免把 plan 当审批档）；
 *   · configOptions 的 options 有「分组 / 平铺」两种形态，boolean 项 currentValue 归一成 bool。
 */
import { describe, expect, it } from 'vitest';

import {
  cliPermissionMode,
  parseConfigOptions,
  permissionForModeId,
  resolveQoderSessionState,
} from './qoderSessionState';

const base = {
  fallbackSessionId: undefined as string | undefined,
  planModeId: 'plan' as string | undefined,
  permissionMode: 'default' as const,
  planActive: false,
  model: 'old-model',
  models: ['old-model'],
  currentModeId: 'default',
  modes: [{ id: 'default', name: 'Default' }],
};

describe('resolveQoderSessionState', () => {
  it('缺 sessionId 且无兜底 → 抛错', () => {
    expect(() => resolveQoderSessionState({ ...base, res: {} })).toThrow(/未返回 id/);
  });

  it('缺 sessionId 时用兜底（resume 的 load 响应可能不回 id）', () => {
    expect(resolveQoderSessionState({ ...base, res: {}, fallbackSessionId: 'r-1' }).sessionId).toBe('r-1');
  });

  it('带 models 块 → 权威列表与当前模型；不带 → 沿用旧值', () => {
    const withModels = resolveQoderSessionState({
      ...base,
      res: {
        sessionId: 's1',
        models: { currentModelId: 'wb/deepseek-flash', availableModels: [{ modelId: 'a' }, { modelId: 'b' }, {}] },
      },
    });
    expect(withModels.modelsAuthoritative).toBe(true);
    expect(withModels.model).toBe('wb/deepseek-flash');
    expect(withModels.models).toEqual(['a', 'b']);

    const without = resolveQoderSessionState({ ...base, res: { sessionId: 's1' } });
    expect(without.modelsAuthoritative).toBe(false);
    expect(without.model).toBe('old-model');
    expect(without.models).toEqual(['old-model']);
    expect(without.currentModeId).toBe('default'); // modes 缺省沿用
  });

  it('★ plan 档：planActive=true 且权限档不动（plan 不是审批档）', () => {
    const state = resolveQoderSessionState({
      ...base,
      res: { sessionId: 's1', modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'auto', name: 'Auto' }] } },
    });
    expect(state.planActive).toBe(true);
    expect(state.permissionMode).toBe('default');
    expect(state.modes.map((m) => m.id)).toEqual(['plan', 'auto']);

    // 冷启动（旧 modes 为空、未传 planModeId）直接以 plan mode 起会话也必须激活 planActive。
    const coldStart = resolveQoderSessionState({
      ...base,
      planModeId: undefined,
      modes: [],
      res: {
        sessionId: 's2',
        modes: { currentModeId: 'plan', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] },
      },
    });
    expect(coldStart.planActive).toBe(true);
    expect(coldStart.permissionMode).toBe('default');
  });

  it('★ 非 plan 档：清 plan 并按 ACP mode 映射权限档（yolo/auto/default）', () => {
    const yolo = resolveQoderSessionState({
      ...base,
      planActive: true,
      res: { sessionId: 's1', modes: { currentModeId: 'bypass_permissions' } },
    });
    expect(yolo.planActive).toBe(false);
    expect(yolo.permissionMode).toBe('yolo');
    const auto = resolveQoderSessionState({
      ...base,
      res: { sessionId: 's1', modes: { currentModeId: 'accept-edits' } },
    });
    expect(auto.permissionMode).toBe('auto');
  });

  it('未知 mode id → 权限档保持原值（不猜）', () => {
    const state = resolveQoderSessionState({
      ...base,
      res: { sessionId: 's1', modes: { currentModeId: 'weird-mode' } },
    });
    expect(state.permissionMode).toBe('default');
    expect(state.planActive).toBe(false);
  });
});

describe('纯映射辅助', () => {
  it('permissionForModeId：plan 不映射；yolo/auto/default 三档识别', () => {
    expect(permissionForModeId('plan')).toBeUndefined();
    expect(permissionForModeId('bypass_permissions')).toBe('yolo');
    expect(permissionForModeId('dont-ask')).toBe('auto');
    expect(permissionForModeId('manual')).toBe('default');
    expect(permissionForModeId('weird')).toBeUndefined();
  });

  it('cliPermissionMode：plan 优先，其次 yolo/auto/default', () => {
    expect(cliPermissionMode(true, 'yolo')).toBe('plan');
    expect(cliPermissionMode(false, 'yolo')).toBe('bypass_permissions');
    expect(cliPermissionMode(false, 'auto')).toBe('auto');
    expect(cliPermissionMode(false, 'default')).toBe('default');
  });

  it('parseConfigOptions：分组 / 平铺 options 都取 value，boolean 归一', () => {
    const parsed = parseConfigOptions([
      { id: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }] },
      {
        id: 'thought',
        name: 'Thought',
        type: 'select',
        options: [{ group: 'g', name: 'G', options: [{ value: 'low' }, { value: 'high' }] }],
      },
      { id: 'flag', name: 'Flag', type: 'boolean', currentValue: 1 },
    ]);
    expect(parsed).toEqual([
      { id: 'model', name: 'Model', type: 'select', currentValue: 'a', values: ['a'] },
      { id: 'thought', name: 'Thought', type: 'select', values: ['low', 'high'] },
      { id: 'flag', name: 'Flag', type: 'boolean', currentValue: false },
    ]);
    // 缺 id/name 或非对象 → 丢弃，不炸。
    expect(parseConfigOptions([null, {}, { id: 'x' }])).toEqual([]);
    expect(parseConfigOptions('nope')).toEqual([]);
  });
});
