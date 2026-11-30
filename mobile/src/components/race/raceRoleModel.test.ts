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
  it('剥离模型 provider 前缀、改写 Claude 网关槽位、输出引擎短名', () => {
    const codexState = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'codex', modelId: 'wb/glm-5.3', effort: 'high' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      showAgentPreset: true,
    });

    expect(codexState.modelShortText).toBe('GLM 5.3');
    expect(codexState.presetWing).toBe('none');

    const claudeState = deriveRaceRoleFieldState({
      role: 'judge',
      value: { engine: 'claude', modelId: 'sonnet', effort: 'max' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      showAgentPreset: true,
    });
    expect(claudeState.modelShortText).toContain('glm-4.6');
  });

  it('直接加载 engineDefaults / 目录默认、保留目录外旧值、绝不注入「跟随引擎默认 / 默认（最大档）」', () => {
    const state = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'codex', modelId: 'wb/gone', effort: '' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      showAgentPreset: true,
    });

    expect(state.models[0]?.value).toBe('wb/gone');
    expect(state.models.some((m) => m.value === '')).toBe(false);
    expect(state.efforts.some((e) => e.value === '')).toBe(false);

    const emptyModelState = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'codex', modelId: '', effort: '' },
      engines: ENGINES,
      catalog: CATALOG,
      engineDefaults: { codex: { modelId: 'wb/glm-5.3', effort: 'low' } },
      locale: 'zh',
      showAgentPreset: true,
    });
    expect(emptyModelState.effectiveModelId).toBe('wb/glm-5.3');
    expect(emptyModelState.effectiveEffort).toBe('low');
    expect(emptyModelState.efforts.map((e) => e.value)).toEqual(['low', 'high']);
    expect(emptyModelState.effortDisabled).toBe(false);
  });

  it('DSH 附翼按角色分流：builder 为 editable，只读角色为 readonly', () => {
    const builder = deriveRaceRoleFieldState({
      role: 'builder',
      value: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      showAgentPreset: true,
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
      showAgentPreset: true,
    });
    expect(racer.presetWing).toBe('readonly');
    expect(racer.effectivePreset).toBe('standard');
  });

  it('执行者会话已创建 → preset 附翼转只读（builderPresetEditable=false）', () => {
    const locked = deriveRaceRoleFieldState({
      role: 'builder',
      value: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'max', agentPreset: 'minimal' },
      engines: ENGINES,
      catalog: CATALOG,
      locale: 'zh',
      showAgentPreset: true,
      builderPresetEditable: false,
    });
    expect(locked.presetWing).toBe('readonly');
    expect(locked.effectivePreset).toBe('minimal');
  });

  it('切换引擎与物化目录：设置面清空回默认并清理残留 preset，发令面优先加载 engineDefaults 再回退目录/最大档', () => {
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
      effort: 'max',
      agentPreset: 'minimal',
    });

    expect(
      buildRoleEngineSwitchPatch('builder', 'dsh', CATALOG, {
        allowEmptyDefault: false,
        showAgentPreset: true,
        prevPreset: 'minimal',
        engineDefaults: { dsh: { modelId: 'deepseek-r1', effort: 'high' } },
      }),
    ).toEqual({
      engine: 'dsh',
      modelId: 'deepseek-r1',
      effort: 'high',
      agentPreset: 'minimal',
    });

    expect(
      buildRoleModelSwitchPatch('dsh', 'deepseek-r1', CATALOG, {
        allowEmptyDefault: false,
        engineDefaults: { dsh: { effort: 'high' } },
      }),
    ).toEqual({
      modelId: 'deepseek-r1',
      effort: 'high',
    });

    const initial = {
      racerA: { engine: 'dsh', modelId: '', effort: '' },
    };
    const materialized = materializeRoleCatalogDefaults(initial, CATALOG, {
      dsh: { modelId: 'deepseek-r1', effort: 'high' },
    });
    expect(materialized.racerA).toEqual({
      engine: 'dsh',
      modelId: 'deepseek-r1',
      effort: 'high',
    });
    expect(materializeRoleCatalogDefaults(materialized, CATALOG, { dsh: { modelId: 'deepseek-r1', effort: 'high' } })).toBe(materialized);

    // Catalog 尚未到达时仍直接从 engineDefaults 物化（不等待慢目录 RPC）
    const fromEmptyCatalog = materializeRoleCatalogDefaults(initial, {}, {
      dsh: { modelId: 'deepseek-r1', effort: 'high' },
    });
    expect(fromEmptyCatalog.racerA).toEqual({
      engine: 'dsh',
      modelId: 'deepseek-r1',
      effort: 'high',
    });
    expect(materializeRoleCatalogDefaults(fromEmptyCatalog, {}, { dsh: { modelId: 'deepseek-r1', effort: 'high' } })).toBe(fromEmptyCatalog);
  });

  it('目录内无思考档模型在设置面与发令面一致清空旧 effort；目录外隐藏模型双面均保留旧 effort，且思考深度展示为可读标签', () => {
    const richCatalog: RemoteEngineSettingsCatalog = {
      kimi: {
        models: [
          { value: 'kimi/think', label: 'Kimi Think', efforts: ['low', 'high'] },
          { value: 'kimi/plain', label: 'Kimi Plain', efforts: [] },
        ],
        defaultEfforts: [],
      },
    };

    const thinkState = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'kimi', modelId: 'kimi/think', effort: 'high' },
      engines: ENGINES,
      catalog: richCatalog,
      locale: 'zh',
      showAgentPreset: true,
    });
    expect(thinkState.effortText).toBe('High');
    expect(thinkState.efforts.map((e) => e.label)).toEqual(['Low', 'High']);

    // Known non-reasoning model (efforts: []) clears stale effort on both settings and fire
    const plainSettings = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'kimi', modelId: 'kimi/plain', effort: 'high' },
      engines: ENGINES,
      catalog: richCatalog,
      locale: 'zh',
      showAgentPreset: true,
    });
    expect(plainSettings.effectiveEffort).toBeUndefined();
    expect(plainSettings.effortDisabled).toBe(true);
    const plainFire = materializeRoleCatalogDefaults(
      { racerA: { engine: 'kimi', modelId: 'kimi/plain', effort: 'high' } },
      richCatalog,
    );
    expect(plainFire.racerA.effort).toBe('');

    // Hidden/out-of-catalog model on defaultEfforts:[] engine preserves saved effort on both settings and fire
    const hiddenSettings = deriveRaceRoleFieldState({
      role: 'racerA',
      value: { engine: 'kimi', modelId: 'kimi/hidden', effort: 'high' },
      engines: ENGINES,
      catalog: richCatalog,
      locale: 'zh',
      showAgentPreset: true,
    });
    expect(hiddenSettings.effectiveEffort).toBe('high');
    expect(hiddenSettings.effortText).toBe('High');
    const hiddenFire = materializeRoleCatalogDefaults(
      { racerA: { engine: 'kimi', modelId: 'kimi/hidden', effort: 'high' } },
      richCatalog,
    );
    expect(hiddenFire.racerA.effort).toBe('high');
  });
});
