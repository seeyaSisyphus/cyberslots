import { describe, expect, it } from 'vitest';

import type { EngineInfo, RemoteEngineSettingsCatalog } from '../../rpc/protocol';
import {
  buildRoleEngineSwitchPatch,
  buildRoleModelSwitchPatch,
  deriveRaceRoleFieldState,
  materializeRoleCatalogDefaults,
} from './raceRoleModel';

const ENGINES: EngineInfo[] = [
  { id: 'codex', label: 'Codex', available: true },
  { id: 'dsh', label: 'DeepSeek Harness', available: true },
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'antigravity', label: 'Antigravity', available: true },
  { id: 'opencode', label: 'opencode', available: false },
];

const CATALOG: RemoteEngineSettingsCatalog = {
  codex: {
    models: [
      { value: 'wb/glm-5.3', label: 'wb / GLM 5.3', efforts: ['low', 'high'], provider: 'wb', providerLabel: 'WorkBuddy' },
    ],
    defaultEfforts: ['low', 'medium', 'high'],
  },
  dsh: {
    models: [
      { value: 'deepseek-r1', label: 'DeepSeek R1', efforts: ['high', 'max'] },
    ],
    defaultEfforts: ['max'],
  },
  claude: {
    models: [
      { value: 'sonnet', label: 'Claude Sonnet', efforts: ['high', 'max'] },
    ],
    modelLabels: { sonnet: 'glm-4.6' },
  },
};

describe('raceRoleModel', () => {
  it('剥离模型 provider 前缀、改写 Claude 网关槽位、输出引擎短名并剔除冻结候选', () => {
    const codexState = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'codex', modelId: 'wb/glm-5.3', effort: 'high' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: false,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });

    expect(codexState.selectableEngines.map((e) => e.id)).not.toContain('antigravity');
    expect(codexState.modelShortText).toBe('GLM 5.3');
    expect(codexState.presetWing).toBe('none');

    const claudeState = deriveRaceRoleFieldState({
      role: 'judge',
      value: { engine: 'claude', modelId: 'sonnet', effort: 'max' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: false,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });
    expect(claudeState.modelShortText).toContain('glm-4.6');
  });

  it('设置默认面（allowEmptyDefault=true）：注入空值哨兵、保留目录外旧值在哨兵之后、回退 defaultEfforts', () => {
    const state = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'codex', modelId: 'wb/gone', effort: '' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: true,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });

    expect(state.models[0]).toEqual({ value: '', label: '跟随引擎默认' });
    expect(state.models[1]?.value).toBe('wb/gone');

    const emptyModelState = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'codex', modelId: '', effort: '' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: true,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });
    expect(emptyModelState.efforts.map((e) => e.value)).toEqual(['', 'low', 'medium', 'high']);
    expect(emptyModelState.effortDisabled).toBe(false);
  });

  it('DSH 附翼按角色分流：builder 为 editable，只读角色为 readonly；冻结引擎整行只读', () => {
    const builder = deriveRaceRoleFieldState({
      role: 'builder',
      value: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: true,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });
    expect(builder.engineShortText).toBe('DSH');
    expect(builder.presetWing).toBe('editable');
    expect(builder.effectivePreset).toBe('minimal');

    const racer = deriveRaceRoleFieldState({
      role: 'racerC',
      value: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: true,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });
    expect(racer.presetWing).toBe('readonly');
    expect(racer.effectivePreset).toBe('standard');

    const frozen = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'antigravity', modelId: 'legacy', effort: 'low' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      allowEmptyDefault: true,
      showAgentPreset: true,
      followModelLabel: '跟随引擎默认',
      followEffortLabel: '默认（最大档）',
    });
    expect(frozen.frozen).toBe(true);
    expect(frozen.effortDisabled).toBe(true);
  });

  it('切换引擎与物化目录：设置面清空回默认并清理残留 preset，发令面物化首项', () => {
    expect(
      buildRoleEngineSwitchPatch('builder', 'codex', CATALOG, {
        allowEmptyDefault: true,
        showAgentPreset: true,
        prevPreset: 'minimal',
      }),
    ).toEqual({
      engine: 'codex',
      modelId: '',
      effort: '',
      agentPreset: '',
    });

    expect(
      buildRoleEngineSwitchPatch('builder', 'dsh', CATALOG, {
        allowEmptyDefault: false,
        showAgentPreset: true,
        prevPreset: 'minimal',
      }),
    ).toEqual({
      engine: 'dsh',
      modelId: 'deepseek-r1',
      effort: 'high',
      agentPreset: 'minimal',
    });

    expect(buildRoleModelSwitchPatch('dsh', 'deepseek-r1', CATALOG, { allowEmptyDefault: false })).toEqual({
      modelId: 'deepseek-r1',
      effort: 'high',
    });

    const initial = {
      racerA: { engine: 'dsh', modelId: '', effort: '' },
    };
    const materialized = materializeRoleCatalogDefaults(initial, CATALOG);
    expect(materialized.racerA).toEqual({
      engine: 'dsh',
      modelId: 'deepseek-r1',
      effort: 'high',
    });
    expect(materializeRoleCatalogDefaults(materialized, CATALOG)).toBe(materialized);
  });
});
