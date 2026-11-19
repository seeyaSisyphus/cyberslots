/**
 * @vitest-environment jsdom
 */
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clampCronConcurrency,
  deriveCronTargetMode,
  resolveDshPresetForEngine,
  useCronEditorController,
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
    expect(getTask().modelId).toBe('');
    expect(getTask().effort).toBeUndefined();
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
});
