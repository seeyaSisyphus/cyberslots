// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineConfigsSnapshot, EngineId } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { setEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import {
  applyFollowDefaultRolePatch,
  useEngineRoleSelection,
  type RoleSelectionDraft,
} from './useEngineRoleSelection';

let container: HTMLDivElement;
let root: Root;
let latest: ReturnType<typeof useEngineRoleSelection> | null = null;

function Probe({ enabled, engines }: { enabled: boolean; engines: ReadonlyArray<EngineId | undefined> }): JSX.Element {
  latest = useEngineRoleSelection({ enabled, engines });
  return <div data-pi={latest.piModels.length} />;
}

beforeEach(() => {
  latest = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('useEngineRoleSelection', () => {
  it('pi 目录探针只在 enabled=true 且确有 pi 参战时发起一次（不随目录门面重复触发）', () => {
    const loadPiCatalog = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ piModels: [], loadPiCatalog });

    act(() => root.render(<Probe enabled={false} engines={['codex', 'pi']} />));
    expect(loadPiCatalog).not.toHaveBeenCalled();

    // 启用但无 pi 参战：目录门面收敛到 codex，pi 探针不得发起（冷启动不白跑一次 CLI 探针）。
    act(() => root.render(<Probe enabled engines={['codex']} />));
    expect(loadPiCatalog).not.toHaveBeenCalled();

    act(() => root.render(<Probe enabled engines={['codex', 'pi']} />));
    expect(loadPiCatalog).toHaveBeenCalledTimes(1);
  });

  it('applyConcreteRoleChange 与 reconcileConcreteDrafts 正确处理引擎/模型/思考档与 builder 锁定 preset 往返', () => {
    setEngineConfigsSnapshot({
      codex: {
        model: 'gpt-5',
        catalogModels: [
          { slug: 'gpt-5', displayName: 'GPT-5', efforts: ['low', 'medium', 'high'] },
          { slug: 'gpt-5-mini', displayName: 'GPT-5 Mini', efforts: ['low', 'medium'] },
        ],
      },
      kimi: { providers: [] },
      claude: {},
    } as unknown as EngineConfigsSnapshot);
    useChatStore.setState({
      dshCatalog: {
        models: [{ slug: 'dsh-pro', efforts: ['low', 'high'] }],
        presets: [{ id: 'standard', label: 'Standard' }, { id: 'minimal', label: 'Minimal' }],
      } as never,
    });

    act(() => root.render(<Probe enabled engines={['codex', 'dsh']} />));

    // editablePreset=true: builder 从 codex 切到 dsh 自动落 standard，调回 minimal 再切出 codex 清空 preset
    const start: RoleSelectionDraft = { engine: 'codex', modelId: 'gpt-5', effort: 'high' };
    const toDsh = latest!.applyConcreteRoleChange('builder', start, { engine: 'dsh' }, { editablePreset: true });
    expect(toDsh).toMatchObject({ engine: 'dsh', agentPreset: 'standard' });

    const minimalDsh: RoleSelectionDraft = { ...toDsh, agentPreset: 'minimal' };
    const toCodexUnlocked = latest!.applyConcreteRoleChange(
      'builder',
      minimalDsh,
      { engine: 'codex' },
      { editablePreset: true },
    );
    expect(toCodexUnlocked.agentPreset).toBeUndefined();

    // editablePreset=false + preserveLockedPreset=true: 已创建会话后 dsh -> codex -> dsh 保留原 minimal
    const lockedToCodex = latest!.applyConcreteRoleChange(
      'builder',
      minimalDsh,
      { engine: 'codex' },
      { editablePreset: false, preserveLockedPreset: true },
    );
    expect(lockedToCodex.agentPreset).toBe('minimal');

    // 模型切换：合法 effort 保留，无效 effort 回退目标模型默认档位
    const modelChanged = latest!.applyConcreteRoleChange('racerA', { engine: 'codex', modelId: 'gpt-5', effort: 'high' }, { modelId: 'gpt-5-mini' });
    expect(modelChanged.modelId).toBe('gpt-5-mini');
    expect(modelChanged.effort).toBe('medium');

    // reconcileConcreteDrafts 补默认模型与非法档位（codex 未配置 engineDefaults 时取目录/内建默认 medium）
    const reconciled = latest!.reconcileConcreteDrafts(
      {
        racerA: { engine: 'codex', modelId: '', effort: 'xhigh-invalid' },
      },
      ['racerA'],
    );
    expect(reconciled.racerA.modelId).toBe('gpt-5');
    expect(reconciled.racerA.effort).toBe('medium');

    // 已配置 settings.engineDefaults 时优先直接加载其 modelId 与 effort
    act(() => {
      useChatStore.setState({
        settings: { engineDefaults: { codex: { modelId: 'gpt-5-mini', effort: 'low' } } } as never,
      });
    });
    const toCodexFromDefaults = latest!.applyConcreteRoleChange(
      'racerA',
      { engine: 'dsh', modelId: 'dsh-pro', effort: 'high' },
      { engine: 'codex' },
    );
    expect(toCodexFromDefaults).toMatchObject({ engine: 'codex', modelId: 'gpt-5-mini', effort: 'low' });

    const reconciledFromDefaults = latest!.reconcileConcreteDrafts(
      { racerA: { engine: 'codex', modelId: '', effort: '' } },
      ['racerA'],
    );
    expect(reconciledFromDefaults.racerA).toMatchObject({ engine: 'codex', modelId: 'gpt-5-mini', effort: 'low' });
    act(() => {
      useChatStore.setState({ settings: { engineDefaults: {} } as never });
    });
  });

  it('applyFollowDefaultRolePatch 在换引擎/换模型时清空 modelId/effort，并在选回默认时归一为空串', () => {
    const step1 = applyFollowDefaultRolePatch(
      'builder',
      { engine: 'dsh', modelId: 'm1', effort: 'high', agentPreset: 'minimal' },
      { engine: 'codex' },
    );
    expect(step1).toEqual({ engine: 'codex', modelId: '', effort: '' });

    const step2 = applyFollowDefaultRolePatch(
      'builder',
      { engine: 'codex', modelId: 'm1', effort: 'high' },
      { modelId: 'm2' },
    );
    expect(step2).toEqual({ engine: 'codex', modelId: 'm2', effort: '' });

    const backToDefaultModel = applyFollowDefaultRolePatch(
      'racerA',
      { engine: 'codex', modelId: 'm2', effort: 'high' },
      { modelId: 'm1' },
      { defaultModelId: 'm1', defaultEffort: 'medium' },
    );
    expect(backToDefaultModel).toEqual({ engine: 'codex', modelId: '', effort: '' });

    const backToDefaultEffort = applyFollowDefaultRolePatch(
      'racerA',
      { engine: 'codex', modelId: '', effort: 'low' },
      { effort: 'medium' },
      { defaultModelId: 'm1', defaultEffort: 'medium' },
    );
    expect(backToDefaultEffort).toEqual({ engine: 'codex', modelId: '', effort: '' });
  });
});
