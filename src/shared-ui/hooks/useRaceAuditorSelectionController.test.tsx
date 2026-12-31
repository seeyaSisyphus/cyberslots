// @vitest-environment jsdom
/**
 * useRaceAuditorSelectionController 单元测试：
 *  - 新增槽位（1→2 / 2→3）且预设未绑定引擎时自动挑选异构可用引擎；
 *  - 每槽位 configDirty 独立追踪，修改槽位 1 模型不锁死槽位 2 切预设联动；
 *  - 设置面禁重（allowDuplicates: false）阻止重复预设；发令面允许重复并分配 ordinal。
 */
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveEffectiveAuditRolePresets } from '@shared/raceAuditRoles';
import {
  buildAuditRoleBindingsMap,
  pickHeterogeneousAuditorEngine,
  useRaceAuditorSelectionController,
  type UseRaceAuditorSelectionControllerOptions,
} from './useRaceAuditorSelectionController';

describe('useRaceAuditorSelectionController', () => {
  const roots: Root[] = [];

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  function mount(opts: UseRaceAuditorSelectionControllerOptions) {
    let latest!: ReturnType<typeof useRaceAuditorSelectionController>;
    function Harness() {
      latest = useRaceAuditorSelectionController(opts);
      return null;
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push(root);
    flushSync(() => root.render(<Harness />));
    return {
      get: () => latest,
      unmount: () => {
        act(() => root.unmount());
      },
    };
  }

  it('pickHeterogeneousAuditorEngine picks first distinct available engine', () => {
    expect(
      pickHeterogeneousAuditorEngine(
        ['codex'],
        ['codex', 'claude', 'kimi'],
        { codex: true, claude: false, kimi: true },
      ),
    ).toBe('kimi');
    expect(
      pickHeterogeneousAuditorEngine(['codex'], ['codex'], { codex: true }),
    ).toBe('codex');
  });

  it('auto-picks heterogeneous engine only for new unbound slots and isolates configDirty per slot', () => {
    const presets = resolveEffectiveAuditRolePresets(
      [
        {
          id: 'builtin:edge',
          builtin: true,
          defaultEngine: 'kimi',
          defaultModelId: 'k2',
          defaultEffort: 'high',
        },
        {
          id: 'custom:incomplete',
          name: '待补全角色',
        },
      ],
      'zh',
    );
    const ctrl = mount({
      presets,
      fallback: { engine: 'codex', modelId: 'gpt-5', effort: 'medium' },
      engineOrder: ['codex', 'claude', 'kimi'],
      availability: { codex: true, claude: true, kimi: true },
      allowDuplicates: false,
    });

    expect(ctrl.get().slots).toHaveLength(1);
    act(() => ctrl.get().patchConfig('auditor', { engine: 'codex', modelId: 'custom-m', effort: 'high' }));
    act(() => ctrl.get().setCount(2));
    // 槽位 2 选到 builtin:logic（未绑定引擎）→ 自动挑异构 claude
    expect(ctrl.get().slots[1]!.engine).toBe('claude');
    expect(ctrl.get().slots[1]!.configDirty).toBe(false);

    // 切槽位 2 到绑定了 kimi/k2 的 builtin:edge：不受槽位 1 configDirty 影响，自动应用模型绑定
    act(() => ctrl.get().setPreset('auditor2', 'builtin:edge'));
    expect(ctrl.get().slots[1]!.engine).toBe('kimi');
    expect(ctrl.get().slots[1]!.modelId).toBe('k2');
    expect(ctrl.get().slots[1]!.effort).toBe('high');

    // 槽位 1 自身已 dirty：切预设只换 presetId，保留手动模型
    act(() => ctrl.get().setPreset('auditor', 'builtin:security'));
    expect(ctrl.get().slots[0]!.presetId).toBe('builtin:security');
    expect(ctrl.get().slots[0]!.modelId).toBe('custom-m');

    // allowDuplicates: false 拒绝重复选择
    act(() => ctrl.get().setPreset('auditor', 'builtin:edge'));
    expect(ctrl.get().slots[0]!.presetId).toBe('builtin:security');

    // 不允许切换到待补全的自定义预设
    act(() => ctrl.get().setPreset('auditor', 'custom:incomplete'));
    expect(ctrl.get().slots[0]!.presetId).toBe('builtin:security');
  });

  it('skips incomplete custom presets when auto-adding slots and keeps explicit incomplete selections', () => {
    const presets = resolveEffectiveAuditRolePresets(
      [{ id: 'custom:incomplete', name: '未写提示词' }],
      'zh',
    );
    const ctrl = mount({
      presets,
      fallback: { engine: 'codex', modelId: 'gpt-5' },
      engineOrder: ['codex', 'claude', 'kimi'],
      allowDuplicates: false,
      initialPresetIds: ['custom:incomplete'],
    });
    expect(ctrl.get().slots[0]!.presetId).toBe('custom:incomplete');

    act(() => ctrl.get().setCount(2));
    expect(ctrl.get().slots[1]!.presetId).toBe('builtin:general');
  });

  it('allows duplicate presets when allowDuplicates=true and assigns ordinals in bindings map', () => {
    const presets = resolveEffectiveAuditRolePresets(undefined, 'zh');
    const ctrl = mount({
      presets,
      fallback: { engine: 'codex', modelId: 'gpt-5' },
      engineOrder: ['codex', 'claude', 'kimi'],
      allowDuplicates: true,
    });

    act(() => ctrl.get().setCount(2));
    act(() => ctrl.get().setPreset('auditor2', 'builtin:general'));
    expect(ctrl.get().hasDuplicates).toBe(true);
    const bindings = buildAuditRoleBindingsMap(ctrl.get().slots, undefined, 'zh');
    expect(bindings.auditor?.ordinal).toBeUndefined();
    expect(bindings.auditor2?.ordinal).toBe(2);
  });
});
