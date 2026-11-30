/**
 * useCronEditorController — 定时任务编辑器跨端无头状态机。
 *
 * 统一桌面 `ScheduledView.TaskForm` 与手机 `CronSheet.TaskForm` 的：
 *  - 执行目标模式（`headless` / `bound`、`targets` 去重合并 `sessionId+sessionIds`、选择器显隐）
 *  - 并行并发窗口草稿（1..20 钳位 + 全局设置写回同步）
 *  - 绑定引擎模式（`follow` / `switch`）与上下文交接策略（`auto` / `full-or-fail`）
 *  - 调度类型（`repeat` / `once` / `manual`）与表单有效性判据
 *  - DSH 模式解析（`dshPresetFor`）与跨端同源提交载荷构造（`buildSubmitPayload`：
 *    绑定态统一写 `sessionIds` 并置空 `sessionId`；无头态剥离目标/切换字段）
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { validateCronExpr } from '@shared/cronFmt';
import { taskTargetIds } from '@shared/cronTargets';
import { resolveEffectiveDshPreset } from '@shared/dshPresets';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import {
  materializeTargetOverride,
  type EngineResolvedTargetFields,
  type EngineTargetSelectionLike,
  type MaterializedTargetOverride,
} from '@shared/engineTargetDefaults';
import type { EngineId } from '@shared/types';

export type CronDefaultsResolver = (
  engine: EngineId | (string & {}),
  target?: EngineTargetSelectionLike,
) => EngineResolvedTargetFields;

export type CronBindMode = 'headless' | 'bound';
export type CronEngineMode = 'follow' | 'switch';
export type CronScheduleKind = 'repeat' | 'once' | 'manual';
export type CronHandoverMode = 'auto' | 'fail';
export type CronRunTargetMode = 'none' | 'workspace' | 'custom';

export interface CronTaskLike {
  readonly id: string;
  readonly name: string;
  readonly prompt?: string;
  readonly cron: string;
  readonly crons?: string[];
  readonly onceAt?: number | null;
  readonly onceAfter?: 'disable' | 'delete';
  readonly enabled?: boolean;
  readonly sessionId?: string;
  readonly sessionIds?: string[];
  readonly engine: EngineId | (string & {});
  readonly switchEngine?: EngineId | (string & {});
  readonly agentPreset?: string;
  readonly modelId?: string;
  readonly effort?: string;
  readonly handover?: 'auto' | 'full-or-fail' | { recent: number };
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly serial?: boolean;
  readonly stopOnError?: boolean;
}

export interface UseCronEditorControllerOptions<TTask extends CronTaskLike> {
  readonly task: TTask;
  readonly onChange: (next: TTask) => void;
  readonly dshPresets: readonly { readonly id: string; readonly isDefault?: boolean }[];
  readonly dshDefaultPreset?: string;
  readonly engineDefaults?: Readonly<Partial<Record<string, { readonly modelId?: string; readonly effort?: string }>>>;
  /** 可选：统一解析默认模型/思考档位/DSH 预设，使切引擎、切模型与提交时物化完整快照。 */
  readonly resolveEngineDefaults?: CronDefaultsResolver;
  readonly workspaces: readonly { readonly id: string }[];
  readonly archivedLookup: (sessionId: string) => boolean;
  readonly cronParallelConcurrency: number;
  readonly saveParallelConcurrency: (next: number) => void;
  readonly defaultOnceAt: () => number;
}

export function clampCronConcurrency(raw: string): number {
  const trimmed = raw.trim();
  const n = Math.round(Number(trimmed));
  return trimmed !== '' && Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : 5;
}

export function resolveDshPresetForEngine(
  engine: string | undefined,
  configured: string | undefined,
  dshDefaultPreset: string | undefined,
  dshPresets: readonly { readonly id: string; readonly isDefault?: boolean }[],
): string | undefined {
  if (!engineSupportsAgentPreset(engine)) return undefined;
  const preferred = configured || dshDefaultPreset;
  if (dshPresets.length === 0) return preferred;
  return resolveEffectiveDshPreset(
    dshPresets as { id: string; label?: string; isDefault?: boolean }[],
    preferred,
  );
}

export function deriveCronTargetMode(
  task: Pick<CronTaskLike, 'workspaceId' | 'cwd'>,
  workspaces: readonly { readonly id: string }[],
): CronRunTargetMode {
  if (task.workspaceId && workspaces.some((w) => w.id === task.workspaceId)) return 'workspace';
  return task.cwd ? 'custom' : 'none';
}

export function useCronEditorController<TTask extends CronTaskLike>({
  task,
  onChange,
  dshPresets,
  dshDefaultPreset,
  engineDefaults,
  resolveEngineDefaults,
  workspaces,
  archivedLookup,
  cronParallelConcurrency,
  saveParallelConcurrency,
  defaultOnceAt,
}: UseCronEditorControllerOptions<TTask>) {
  const [bindMode, setBindModeState] = useState<CronBindMode>(() =>
    task.sessionId || task.sessionIds?.length ? 'bound' : 'headless',
  );
  const bound = bindMode === 'bound';
  const targets = useMemo(() => taskTargetIds(task), [task.sessionId, task.sessionIds]);
  const [pickerOpen, setPickerOpen] = useState(false);

  const [concDraft, setConcDraft] = useState(() => String(cronParallelConcurrency));
  useEffect(() => {
    setConcDraft(String(cronParallelConcurrency));
  }, [cronParallelConcurrency]);
  const saveConc = (): void => {
    const next = clampCronConcurrency(concDraft);
    setConcDraft(String(next));
    if (next !== cronParallelConcurrency) saveParallelConcurrency(next);
  };

  const [engineMode, setEngineModeState] = useState<CronEngineMode>(() =>
    task.switchEngine ? 'switch' : 'follow',
  );
  const handoverMode: CronHandoverMode = task.handover === 'full-or-fail' ? 'fail' : 'auto';

  const anyTargetArchived = targets.some((id) => archivedLookup(id));

  const crons = task.crons?.length ? task.crons : [task.cron];
  const [kind, setKind] = useState<CronScheduleKind>(() => {
    if (task.onceAt != null) return 'once';
    const cs = task.crons?.length ? task.crons : [task.cron];
    return cs.some((c) => c.trim()) ? 'repeat' : 'manual';
  });

  const taskRef = useRef(task);
  taskRef.current = task;
  const commitTask = (next: TTask): void => {
    taskRef.current = next;
    onChange(next);
  };

  const setTargets = (ids: string[]): void => {
    commitTask({ ...taskRef.current, sessionId: undefined, sessionIds: ids });
  };
  const setHandover = (m: string): void => {
    commitTask({ ...taskRef.current, handover: m === 'fail' ? 'full-or-fail' : undefined });
  };

  const switchKind = (k: CronScheduleKind): void => {
    setKind(k);
    const cur = taskRef.current;
    if (k === 'once' && cur.onceAt == null) {
      commitTask({ ...cur, onceAt: defaultOnceAt(), onceAfter: cur.onceAfter ?? 'disable' });
    }
    if (k === 'repeat' && !(cur.crons?.length ? cur.crons : [cur.cron]).some((c) => c.trim())) {
      commitTask({ ...taskRef.current, crons: ['0 9 * * *'], cron: '0 9 * * *' });
    }
  };

  const targetEngine: TTask['engine'] | undefined = bound
    ? engineMode === 'switch'
      ? task.switchEngine
      : undefined
    : task.engine;

  const dshPresetFor = (engine: string | undefined, configured: string | undefined): string | undefined =>
    resolveDshPresetForEngine(engine, configured, dshDefaultPreset, dshPresets);

  const effectiveDshPreset = dshPresetFor(targetEngine, task.agentPreset);

  const snapshotFor = (
    engine: EngineId | (string & {}) | undefined,
    target?: EngineTargetSelectionLike,
  ): MaterializedTargetOverride => {
    if (!engine) return { modelId: undefined, effort: undefined, agentPreset: undefined };
    if (resolveEngineDefaults) {
      const snap = materializeTargetOverride(resolveEngineDefaults(engine, target));
      return {
        modelId: snap.modelId,
        effort: snap.effort,
        agentPreset: dshPresetFor(engine, snap.agentPreset ?? target?.agentPreset),
      };
    }
    const defaults = engineDefaults?.[engine];
    const modelId = target?.modelId?.trim() || defaults?.modelId?.trim() || undefined;
    const effort = target?.effort?.trim() || defaults?.effort?.trim() || undefined;
    return {
      modelId,
      effort,
      agentPreset: dshPresetFor(engine, target?.agentPreset),
    };
  };

  const setBindMode = (nextMode: CronBindMode): void => {
    if (nextMode === bindMode) return;
    setBindModeState(nextMode);
    const cur = taskRef.current;
    if (nextMode === 'headless') {
      // 切回无头模式时清理旧 switchEngine，避免再切回 bound/switch 时把无头引擎模型带到旧 switchEngine。
      const snap = snapshotFor(cur.engine);
      commitTask({
        ...cur,
        switchEngine: undefined,
        agentPreset: snap.agentPreset,
        modelId: snap.modelId,
        effort: snap.effort,
      });
    } else if (engineMode === 'switch' && cur.switchEngine) {
      const snap = snapshotFor(cur.switchEngine);
      commitTask({
        ...cur,
        agentPreset: snap.agentPreset,
        modelId: snap.modelId,
        effort: snap.effort,
      });
    }
  };

  const setEngineMode = (nextMode: CronEngineMode): void => {
    if (nextMode === engineMode) return;
    setEngineModeState(nextMode);
    const cur = taskRef.current;
    if (nextMode === 'switch' && cur.switchEngine) {
      const snap = snapshotFor(cur.switchEngine);
      commitTask({
        ...cur,
        agentPreset: snap.agentPreset,
        modelId: snap.modelId,
        effort: snap.effort,
      });
    }
  };

  const switchHeadlessEngine = (engine: TTask['engine']): void => {
    const cur = taskRef.current;
    if (engine === cur.engine && !cur.switchEngine) return;
    const snap = snapshotFor(engine);
    commitTask({
      ...cur,
      engine,
      switchEngine: undefined,
      agentPreset: snap.agentPreset,
      modelId: snap.modelId,
      effort: snap.effort,
    });
  };

  const switchBoundEngine = (engine: TTask['switchEngine']): void => {
    const cur = taskRef.current;
    const snap = snapshotFor(engine);
    commitTask({
      ...cur,
      switchEngine: engine,
      agentPreset: snap.agentPreset,
      modelId: snap.modelId,
      effort: snap.effort,
    });
  };

  const applyModelSelection = (id: string, nextEffortOptions: readonly string[]): void => {
    const cur = taskRef.current;
    if (targetEngine && resolveEngineDefaults) {
      const trimmedId = id.trim();
      const keptEffort =
        trimmedId && cur.effort && (!nextEffortOptions.length || nextEffortOptions.includes(cur.effort))
          ? cur.effort
          : undefined;
      const snap = snapshotFor(targetEngine, {
        modelId: trimmedId || undefined,
        effort: keptEffort,
        agentPreset: cur.agentPreset,
      });
      commitTask({ ...cur, modelId: snap.modelId, effort: snap.effort });
      return;
    }
    const clearEffort =
      cur.effort && nextEffortOptions.length && !nextEffortOptions.includes(cur.effort);
    commitTask(
      clearEffort
        ? { ...cur, modelId: id || undefined, effort: undefined }
        : { ...cur, modelId: id || undefined },
    );
  };

  const targetMode = deriveCronTargetMode(task, workspaces);
  const selectTarget = (val: string): void => {
    const cur = taskRef.current;
    if (val === '__custom__') {
      commitTask({ ...cur, workspaceId: undefined, cwd: cur.cwd || '' });
    } else {
      commitTask({ ...cur, workspaceId: val || undefined, cwd: '' });
    }
  };

  const repeatInvalid =
    kind === 'repeat' &&
    (!crons.some((c) => c.trim()) || !crons.filter((c) => c.trim()).every(validateCronExpr));
  const onceInvalid =
    kind === 'once' &&
    (task.onceAt == null || (task.enabled !== false && task.onceAt < Date.now() - 60_000));
  const targetsInvalid = bound && targets.length === 0;
  const switchInvalid = bound && engineMode === 'switch' && !task.switchEngine;
  const scheduleInvalid = kind === 'repeat' ? repeatInvalid : kind === 'once' ? onceInvalid : false;

  const buildSubmitPayload = (overrides?: {
    readonly useLatestRef?: boolean;
    readonly promptOverride?: string;
    readonly attachmentsOverride?: unknown;
    readonly cleanRepeatCrons?: boolean;
  }): TTask => {
    const cur = overrides?.useLatestRef ? taskRef.current : task;
    const curCrons = cur.crons?.length ? cur.crons : [cur.cron];
    const nextCrons = overrides?.cleanRepeatCrons
      ? curCrons.map((c) => c.trim()).filter(Boolean)
      : cur.crons;
    const curHandover: CronHandoverMode = cur.handover === 'full-or-fail' ? 'fail' : 'auto';
    const handoverValue: 'full-or-fail' | undefined = curHandover === 'fail' ? 'full-or-fail' : undefined;

    const patch: Partial<CronTaskLike> & { attachments?: unknown } = {
      ...(overrides?.promptOverride !== undefined ? { prompt: overrides.promptOverride } : {}),
      ...(overrides && 'attachmentsOverride' in overrides
        ? { attachments: overrides.attachmentsOverride }
        : {}),
    };

    const scheduled: TTask =
      kind === 'once'
        ? {
            ...cur,
            ...patch,
            crons: [],
            cron: '',
            onceAt: cur.onceAt,
            onceAfter: cur.onceAfter ?? 'disable',
          }
        : kind === 'manual'
          ? {
              ...cur,
              ...patch,
              crons: [],
              cron: '',
              onceAt: undefined,
              onceAfter: cur.onceAfter ?? 'disable',
            }
          : {
              ...cur,
              ...patch,
              ...(overrides?.cleanRepeatCrons
                ? { crons: nextCrons, cron: nextCrons?.[0] ?? '' }
                : {}),
              onceAt: undefined,
              onceAfter: undefined,
            };

    if (bound) {
      const snap = engineMode === 'switch' ? snapshotFor(cur.switchEngine, cur) : undefined;
      return {
        ...scheduled,
        sessionId: undefined,
        sessionIds: targets,
        switchEngine: engineMode === 'switch' ? cur.switchEngine : undefined,
        agentPreset: snap?.agentPreset,
        modelId: snap?.modelId,
        effort: snap?.effort,
        handover: engineMode === 'switch' && cur.switchEngine ? handoverValue : undefined,
        serial: cur.serial ? true : undefined,
        stopOnError: cur.serial && cur.stopOnError ? true : undefined,
      };
    }

    const snap = snapshotFor(cur.engine, cur);
    return {
      ...scheduled,
      sessionId: undefined,
      sessionIds: undefined,
      switchEngine: undefined,
      agentPreset: snap.agentPreset,
      modelId: snap.modelId,
      effort: snap.effort,
      handover: undefined,
      serial: undefined,
      stopOnError: undefined,
    };
  };

  return {
    bindMode,
    setBindMode,
    bound,
    targets,
    setTargets,
    pickerOpen,
    setPickerOpen,
    concDraft,
    setConcDraft,
    saveConc,
    engineMode,
    setEngineMode,
    handoverMode,
    setHandover,
    anyTargetArchived,
    kind,
    switchKind,
    targetEngine,
    dshPresetFor,
    effectiveDshPreset,
    snapshotFor,
    switchHeadlessEngine,
    switchBoundEngine,
    applyModelSelection,
    targetMode,
    selectTarget,
    repeatInvalid,
    onceInvalid,
    targetsInvalid,
    switchInvalid,
    scheduleInvalid,
    taskRef,
    buildSubmitPayload,
  };
}
