/**
 * @vitest-environment jsdom
 */
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveEngineTargetDefaults } from '@shared/engineTargetDefaults';
import {
  clampCronConcurrency,
  deriveCronTargetMode,
  resolveDshPresetForEngine,
  useCronEditorController,
  type CronDefaultsResolver,
  type CronTaskLike,
} from './useCronEditorController';

type Api = ReturnType<typeof useCronEditorController<CronTaskLike & { extra?: string }>>;

function Harness({
  initialTask,
  dshPresets = [
    { id: 'fast', isDefault: true },
    { id: 'deep' },
  ],
  dshDefaultPreset = 'deep',
  engineDefaults,
  resolveEngineDefaults,
  workspaces = [{ id: 'w1' }],
  archivedLookup = (id: string) => id === 'arch1',
  cronParallelConcurrency = 5,
  saveParallelConcurrency = () => {},
  onReady,
}: {
  initialTask: CronTaskLike & { extra?: string };
  dshPresets?: readonly { id: string; isDefault?: boolean }[];
  dshDefaultPreset?: string;
  engineDefaults?: Readonly<Partial<Record<string, { modelId?: string; effort?: string }>>>;
  resolveEngineDefaults?: CronDefaultsResolver;
  workspaces?: readonly { id: string }[];
  archivedLookup?: (id: string) => boolean;
  cronParallelConcurrency?: number;
  saveParallelConcurrency?: (n: number) => void;
  onReady: (api: Api, getTask: () => CronTaskLike) => void;
}) {
  const [task, setTask] = useState(initialTask);
  const api = useCronEditorController({
    task,
    onChange: setTask,
    dshPresets,
    dshDefaultPreset,
    engineDefaults,
    resolveEngineDefaults,
    workspaces,
    archivedLookup,
    cronParallelConcurrency,
    saveParallelConcurrency,
    defaultOnceAt: () => Date.now() + 3600_000,
  });
  useEffect(() => {
    onReady(api, () => task);
  });
  return null;
}

describe('useCronEditorController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('clamps concurrency, derives target modes, and resolves DSH presets', () => {
    expect(clampCronConcurrency('')).toBe(5);
    expect(clampCronConcurrency('abc')).toBe(5);
    expect(clampCronConcurrency('0')).toBe(1);
    expect(clampCronConcurrency('99')).toBe(20);
    expect(clampCronConcurrency('8')).toBe(8);

    expect(deriveCronTargetMode({ workspaceId: 'w1', cwd: '' }, [{ id: 'w1' }])).toBe('workspace');
    expect(deriveCronTargetMode({ workspaceId: 'missing', cwd: '/tmp' }, [{ id: 'w1' }])).toBe('custom');
    expect(deriveCronTargetMode({ cwd: '' }, [{ id: 'w1' }])).toBe('none');

    expect(resolveDshPresetForEngine('codex', 'fast', 'deep', [{ id: 'fast' }])).toBeUndefined();
    expect(resolveDshPresetForEngine('dsh', 'custom', 'deep', [])).toBe('custom');
    expect(resolveDshPresetForEngine('dsh', undefined, 'deep', [])).toBe('deep');
    expect(resolveDshPresetForEngine('dsh', 'fast', 'deep', [{ id: 'fast', isDefault: true }, { id: 'deep' }])).toBe('fast');
  });

  it('handles headless/bound modes, schedule kind transitions, model/effort cascading, and payload stripping', async () => {
    const saveParallel = vi.fn();
    let api!: Api;
    let getTask!: () => CronTaskLike;
    const baseTask: CronTaskLike = {
      id: 't1',
      name: 'Daily',
      prompt: 'hi',
      cron: '0 9 * * *',
      crons: ['0 9 * * *'],
      engine: 'codex',
      cwd: '',
    };
    await act(async () => {
      root.render(
        <Harness
          initialTask={baseTask}
          saveParallelConcurrency={saveParallel}
          onReady={(a, gt) => {
            api = a;
            getTask = gt;
          }}
        />,
      );
    });

    // Concurrency save (same value noop vs updated)
    await act(async () => { api.setConcDraft('5'); });
    await act(async () => { api.saveConc(); });
    expect(saveParallel).not.toHaveBeenCalled();
    await act(async () => { api.setConcDraft('12'); });
    await act(async () => { api.saveConc(); });
    expect(saveParallel).toHaveBeenCalledWith(12);

    // Engine switch + noop if same engine + model/effort selection
    await act(async () => { api.switchHeadlessEngine('codex'); });
    await act(async () => { api.switchHeadlessEngine('dsh'); });
    expect(getTask().agentPreset).toBe('deep');
    await act(async () => { api.applyModelSelection('m1', ['low', 'high']); });
    expect(getTask().modelId).toBe('m1');
    await act(async () => {
      api.setHandover('fail');
    });
    await act(async () => {
      api.switchHeadlessEngine('codex');
    });
    expect(getTask().handover).toBe('full-or-fail');

    // Run target selection
    await act(async () => { api.selectTarget('__custom__'); });
    expect(getTask().cwd).toBe('');
    await act(async () => { api.selectTarget('w1'); });
    expect(getTask().workspaceId).toBe('w1');
    await act(async () => { api.selectTarget(''); });
    expect(getTask().workspaceId).toBeUndefined();

    // Schedule kinds: once -> manual -> repeat (restores default cron)
    await act(async () => { api.switchKind('once'); });
    expect(api.scheduleInvalid).toBe(false);
    const oncePayload = api.buildSubmitPayload({ promptOverride: 'p-once', attachmentsOverride: ['a.png'] });
    expect(oncePayload.cron).toBe('');
    expect(oncePayload.onceAfter).toBe('disable');
    expect(oncePayload.handover).toBeUndefined();

    await act(async () => { api.switchKind('manual'); });
    expect(api.scheduleInvalid).toBe(false);
    const manualPayload = api.buildSubmitPayload();
    expect(manualPayload.onceAt).toBeUndefined();

    await act(async () => {
      // Set empty cron first then switchKind('repeat') restores 0 9 * * *
      api.applyModelSelection('', []);
    });
    await act(async () => { api.switchKind('repeat'); });
    expect(api.buildSubmitPayload({ cleanRepeatCrons: true, useLatestRef: true }).crons).toEqual(['0 9 * * *']);

    // Bound mode with sessionIds + switchEngine + serial + stopOnError
    await act(async () => {
      api.setBindMode('bound');
      api.setTargets(['arch1', 's2']);
      api.setPickerOpen(true);
      api.setEngineMode('switch');
    });
    expect(api.pickerOpen).toBe(true);
    expect(api.anyTargetArchived).toBe(true);
    expect(api.switchInvalid).toBe(true);

    await act(async () => { api.switchBoundEngine('dsh'); });
    expect(api.targets).toEqual(['arch1', 's2']);
    expect(api.targetEngine).toBe('dsh');
    const boundPayload = api.buildSubmitPayload();
    expect(boundPayload.sessionId).toBeUndefined();
    expect(boundPayload.sessionIds).toEqual(['arch1', 's2']);
    expect(boundPayload.handover).toBe('full-or-fail');

    await act(async () => { api.setHandover('auto'); api.setEngineMode('follow'); });
    expect(api.buildSubmitPayload().handover).toBeUndefined();
    expect(api.buildSubmitPayload().switchEngine).toBeUndefined();
  });

  it('loads the configured model and effort whenever the target engine changes', async () => {
    let api!: Api;
    let getTask!: () => CronTaskLike;
    await act(async () => {
      root.render(
        <Harness
          initialTask={{
            id: 'defaults',
            name: 'Defaults',
            prompt: 'go',
            cron: '',
            crons: [],
            engine: 'codex',
            modelId: 'old-model',
            effort: 'low',
          }}
          engineDefaults={{
            codex: { modelId: 'gpt-default', effort: 'medium' },
            dsh: { modelId: 'deepseek-default', effort: 'high' },
          }}
          onReady={(a, gt) => {
            api = a;
            getTask = gt;
          }}
        />,
      );
    });

    await act(async () => { api.switchHeadlessEngine('dsh'); });
    expect(getTask().modelId).toBe('deepseek-default');
    expect(getTask().effort).toBe('high');

    await act(async () => {
      api.setBindMode('bound');
      api.setTargets(['s1']);
      api.setEngineMode('switch');
    });
    await act(async () => { api.switchBoundEngine('codex'); });
    expect(getTask().modelId).toBe('gpt-default');
    expect(getTask().effort).toBe('medium');
    expect(api.buildSubmitPayload().modelId).toBe('gpt-default');
    expect(api.buildSubmitPayload().effort).toBe('medium');

    await act(async () => { api.switchBoundEngine('kimi'); });
    expect(getTask().modelId).toBeUndefined();
    expect(getTask().effort).toBeUndefined();
  });

  it('materializes concrete snapshots via resolveEngineDefaults for headless/switch and preserves undefined on follow', async () => {
    const engineDefs: Record<string, { modelId?: string; effort?: string }> = {
      codex: { modelId: 'gpt-cfg', effort: 'medium' },
    };
    const resolver: CronDefaultsResolver = (engine, target) =>
      resolveEngineTargetDefaults({
        target,
        engineDefaults: engineDefs[engine],
        catalogDefaultModelId: engine === 'kimi' ? 'kimi-k2' : 'gpt-cat',
        effortsForModel: (id) => {
          if (id === 'm-narrow') return ['low', 'medium'];
          if (id === 'm-no-effort') return [];
          if (id === 'm-auto') return ['off', 'auto'];
          return ['low', 'medium', 'high'];
        },
        catalogDefaultEffortForModel: (id) => {
          if (id === 'm-narrow') return 'low';
          if (id === 'm-no-effort') return undefined;
          return 'high';
        },
        catalogKnown: true,
        unknownEffortPolicy: 'clear-when-no-efforts',
      });

    let api!: Api;
    let getTask!: () => CronTaskLike;
    await act(async () => {
      root.render(
        <Harness
          key="snapshot-materialization"
          initialTask={{
            id: 'snap1',
            name: 'Snap',
            prompt: 'go',
            cron: '0 9 * * *',
            crons: ['0 9 * * *'],
            engine: 'codex',
          }}
          engineDefaults={engineDefs}
          resolveEngineDefaults={resolver}
          onReady={(a, gt) => {
            api = a;
            getTask = gt;
          }}
        />,
      );
    });

    // Submitting untouched headless task materializes resolved engineDefaults
    const initialHeadless = api.buildSubmitPayload();
    expect(initialHeadless.modelId).toBe('gpt-cfg');
    expect(initialHeadless.effort).toBe('medium');

    // Switching to engine without configured engineDefaults materializes catalog default
    await act(async () => { api.switchHeadlessEngine('kimi'); });
    expect(getTask().modelId).toBe('kimi-k2');
    expect(getTask().effort).toBe('high');

    // Switching to narrower model not supporting previous 'high' falls back to new model default ('low');
    // switching to known non-reasoning model ('m-no-effort') clears stale effort
    await act(async () => { api.applyModelSelection('m-narrow', ['low', 'medium']); });
    expect(getTask().effort).toBe('low');
    await act(async () => { api.applyModelSelection('m-no-effort', []); });
    expect(getTask().effort).toBeUndefined();
    await act(async () => { api.applyModelSelection('gpt-cat', ['low', 'medium', 'high']); });
    expect(getTask().effort).toBe('high');

    // Bound-follow strips modelId/effort/agentPreset to inherit target session settings
    await act(async () => {
      api.setBindMode('bound');
      api.setTargets(['s1']);
      api.setEngineMode('follow');
    });
    const followPayload = api.buildSubmitPayload();
    expect(followPayload.modelId).toBeUndefined();
    expect(followPayload.effort).toBeUndefined();
    expect(followPayload.switchEngine).toBeUndefined();

    // Bound-switch materializes concrete target engine snapshot
    await act(async () => {
      api.setEngineMode('switch');
      api.switchBoundEngine('codex');
    });
    const switchPayload = api.buildSubmitPayload();
    expect(switchPayload.modelId).toBe('gpt-cfg');
    expect(switchPayload.effort).toBe('medium');

    // Re-entering follow -> switch re-materializes switchEngine without needing re-pick
    await act(async () => { api.setEngineMode('follow'); });
    await act(async () => { api.setEngineMode('switch'); });
    expect(getTask().switchEngine).toBe('codex');
    expect(getTask().modelId).toBe('gpt-cfg');
    expect(getTask().effort).toBe('medium');

    // Cross-mode roundtrip: switchEngine=kimi -> follow -> headless(codex) -> bound(switch)
    // clears old switchEngine so codex model can never pair with kimi switchEngine
    let roundtripApi!: Api;
    let roundtripTask!: () => CronTaskLike;
    await act(async () => {
      root.render(
        <Harness
          key="cross-mode-roundtrip"
          initialTask={{
            id: 'rt1',
            name: 'Roundtrip',
            prompt: 'go',
            cron: '0 9 * * *',
            crons: ['0 9 * * *'],
            sessionIds: ['s1'],
            engine: 'codex',
            switchEngine: 'kimi',
            modelId: 'kimi-k2',
            effort: 'high',
          }}
          engineDefaults={engineDefs}
          resolveEngineDefaults={resolver}
          onReady={(a, gt) => {
            roundtripApi = a;
            roundtripTask = gt;
          }}
        />,
      );
    });
    await act(async () => { roundtripApi.setEngineMode('follow'); });
    await act(async () => { roundtripApi.setBindMode('headless'); });
    expect(roundtripTask().switchEngine).toBeUndefined();
    expect(roundtripTask().modelId).toBe('gpt-cfg');
    expect(roundtripTask().effort).toBe('medium');
    await act(async () => { roundtripApi.switchHeadlessEngine('codex'); });
    await act(async () => { roundtripApi.setBindMode('bound'); });
    await act(async () => { roundtripApi.setEngineMode('switch'); });
    expect(roundtripTask().switchEngine).toBeUndefined();
    expect(roundtripApi.switchInvalid).toBe(true);
    // Re-selecting kimi after roundtrip re-materializes kimi snapshot without stale codex model/effort
    await act(async () => { roundtripApi.switchBoundEngine('kimi'); });
    expect(roundtripApi.switchInvalid).toBe(false);
    const rtPayload = roundtripApi.buildSubmitPayload();
    expect(rtPayload.switchEngine).toBe('kimi');
    expect(rtPayload.modelId).toBe('kimi-k2');
    expect(rtPayload.effort).toBe('high');
  });

  it('initializes from bound/once/manual tasks and clears incompatible effort', async () => {
    let api!: Api;
    let getTask!: () => CronTaskLike;
    await act(async () => {
      root.render(
        <Harness
          initialTask={{
            id: 't2',
            name: 'BoundOnce',
            prompt: 'go',
            cron: '',
            crons: [],
            onceAt: Date.now() - 120_000,
            enabled: true,
            sessionId: 'legacy-s',
            engine: 'codex',
            switchEngine: 'codex',
            effort: 'xhigh',
            serial: true,
            stopOnError: true,
          }}
          onReady={(a, gt) => {
            api = a;
            getTask = gt;
          }}
        />,
      );
    });
    expect(api.bound).toBe(true);
    expect(api.targets).toEqual(['legacy-s']);
    expect(api.kind).toBe('once');
    expect(api.onceInvalid).toBe(true);
    const boundSerial = api.buildSubmitPayload();
    expect(boundSerial.serial).toBe(true);
    expect(boundSerial.stopOnError).toBe(true);

    await act(async () => { api.applyModelSelection('m-low', ['low']); });
    expect(getTask().effort).toBeUndefined();

    // Also cover manual initial state + repeatInvalid when empty cron lines
    let apiManual!: Api;
    await act(async () => {
      root.render(
        <Harness
          key="manual-init"
          initialTask={{
            id: 't3',
            name: 'Manual',
            prompt: 'm',
            cron: '',
            crons: [],
            engine: 'codex',
          }}
          onReady={(a) => { apiManual = a; }}
        />,
      );
    });
    expect(apiManual.kind).toBe('manual');
    await act(async () => { apiManual.switchKind('repeat'); });
    expect(apiManual.repeatInvalid).toBe(false);
  });

  it('setBindMode 同模式 no-op；headless→bound 在 switch 模式下物化 switchEngine 快照；snapshotFor(undefined) 返回空快照', async () => {
    let api!: Api;
    let getTask!: () => CronTaskLike;
    await act(async () => {
      root.render(
        <Harness
          initialTask={{
            id: 'bm1',
            name: 'BindMode',
            prompt: 'go',
            cron: '0 9 * * *',
            crons: ['0 9 * * *'],
            engine: 'codex',
            switchEngine: 'kimi',
          }}
          engineDefaults={{ kimi: { modelId: 'kimi-k2', effort: 'high' } }}
          onReady={(a, gt) => {
            api = a;
            getTask = gt;
          }}
        />,
      );
    });

    // 无 sessionId → headless；已有 switchEngine → engineMode 初始为 switch
    expect(api.bindMode).toBe('headless');
    expect(api.engineMode).toBe('switch');

    // 目标引擎缺失（无头任务未选引擎）时快照必须是全空，不得抛错
    expect(api.snapshotFor(undefined)).toEqual({
      modelId: undefined,
      effort: undefined,
      agentPreset: undefined,
    });

    // 同模式切换是 no-op：不得重写 task 引用
    const before = getTask();
    await act(async () => { api.setBindMode('headless'); });
    expect(getTask()).toBe(before);

    // headless → bound 且已处于 switch 模式：物化 switchEngine 的模型/档位快照
    await act(async () => { api.setBindMode('bound'); });
    expect(api.bound).toBe(true);
    expect(getTask().switchEngine).toBe('kimi');
    expect(getTask().modelId).toBe('kimi-k2');
    expect(getTask().effort).toBe('high');
  });
});
