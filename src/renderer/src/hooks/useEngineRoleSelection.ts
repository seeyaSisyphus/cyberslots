/**
 * useEngineRoleSelection — 桌面端「引擎 → 模型 → 思考档 → DSH 模式」联动与 Pi 目录懒加载底座。
 *
 * 统一 `RaceSetup`、`RoleTuneDialog`、`SettingsRace` 与 `ScheduledView` 的：
 *  - `useEngineCatalogs` 目录聚合 + `piModels` 状态
 *  - 选中任意 Pi 角色且目录尚未拉取时的只读探针懒加载
 *  - `concrete` 语义（`RaceSetup` / `RoleTuneDialog`）：切换引擎取引擎设置默认 → 目录默认 → 最大档，并处理 `builder` DSH preset 可编辑/锁定分支
 *  - `followDefault` 语义（`SettingsRace`）：切换引擎/模型清为空串哨兵 + `sanitizeRaceRoleAgentPreset` 归一
 */

import { useCallback, useEffect, useMemo } from 'react';

import {
  materializeTargetOverride,
  normalizeLinkedOverride,
  type EngineResolvedTargetFields,
  type EngineTargetSelectionLike,
} from '@shared/engineTargetDefaults';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import type { EngineId, RaceRoleDefaultSetting } from '@shared/types';
import type { RaceRoleRowValue } from '../components/race/RaceRoleRows';
import { useChatStore } from '../store/chatStore';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { useEngineTargetResolver } from './useEngineTargetResolver';

export interface RoleSelectionDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  agentPreset?: string;
}

export interface ConcreteRoleTransitionOptions {
  /** `builder` 的 agentPreset 是否允许跟随切换（已创建 builder 会话后只读锁定应传 `false`）。 */
  readonly editablePreset?: boolean;
  /** 锁定时（`editablePreset: false`）切换引擎是否保留原有 `agentPreset`（默认 `true`）。 */
  readonly preserveLockedPreset?: boolean;
}

export interface UseEngineRoleSelectionOptions {
  readonly enabled: boolean;
  /** 当前关注的角色/目标引擎集合；目录懒加载（含 pi 只读探针）只对这些引擎发起。 */
  readonly engines: ReadonlyArray<EngineId | undefined>;
}

export function applyFollowDefaultRolePatch(
  role: string,
  cur: RaceRoleDefaultSetting,
  patch: Partial<RaceRoleRowValue>,
  defaults?: { readonly defaultModelId?: string; readonly defaultEffort?: string },
): RaceRoleDefaultSetting {
  const patchInput: Partial<RaceRoleRowValue> = { ...patch };
  if (patch.engine !== undefined) {
    patchInput.modelId = '';
    patchInput.effort = '';
  } else if (patch.modelId !== undefined) {
    patchInput.modelId =
      defaults?.defaultModelId && patch.modelId === defaults.defaultModelId ? '' : patch.modelId;
  } else if (patch.effort !== undefined) {
    patchInput.effort =
      defaults?.defaultEffort && patch.effort === defaults.defaultEffort ? '' : patch.effort;
  }
  const next = normalizeLinkedOverride(cur, patchInput, 'empty-string');
  if (patch.engine !== undefined) next.engine = patch.engine;
  const normalizedPreset = sanitizeRaceRoleAgentPreset(role, next.engine, next.agentPreset);
  if (normalizedPreset) next.agentPreset = normalizedPreset;
  else delete next.agentPreset;
  return next;
}

export function usePiCatalogLazyLoad(
  enabled: boolean,
  engines: ReadonlyArray<EngineId | undefined>,
): { piModels: ReturnType<typeof useChatStore.getState>['piModels'] } {
  const piModels = useChatStore((s) => s.piModels);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  const needsPi = enabled && piModels.length === 0 && engines.some((e) => !!e && needsPiCatalog(e));

  useEffect(() => {
    if (!needsPi) return;
    void loadPiCatalog();
  }, [needsPi, loadPiCatalog]);

  return { piModels };
}

export function useEngineRoleSelection({ enabled, engines }: UseEngineRoleSelectionOptions) {
  // 目录懒加载统一由 `useEngineCatalogs` 发起，并按参战引擎收窄；本 hook 只订阅 pi 结果，
  // 不再自带第二套探针（同一帧双触发会让 loader 收到两次请求，契约就是单次）。
  const scope = useMemo(() => engines.filter((e): e is EngineId => !!e), [engines]);
  const { catalogs, engineDefaults, resolveTarget } = useEngineTargetResolver(enabled, scope);
  const { effortOptions } = catalogs;
  const piModels = useChatStore((s) => s.piModels);

  const resolveConcrete = useCallback(
    (engine: EngineId, draft: EngineTargetSelectionLike): EngineResolvedTargetFields =>
      resolveTarget(engine, draft, { unknownEffortPolicy: 'fallback' }),
    [resolveTarget],
  );

  const applyConcreteRoleChange = useCallback(
    <TDraft extends RoleSelectionDraft>(
      role: string,
      current: TDraft,
      patch: Partial<RaceRoleRowValue>,
      options: ConcreteRoleTransitionOptions = {},
    ): TDraft => {
      const { editablePreset = true, preserveLockedPreset = true } = options;
      if (patch.engine !== undefined) {
        const engine = patch.engine;
        const snap = materializeTargetOverride(resolveConcrete(engine, {}));
        const modelId = snap.modelId ?? '';
        const effort = snap.effort ?? '';
        let agentPreset = current.agentPreset;
        if (role === 'builder') {
          if (editablePreset) {
            agentPreset = engineSupportsAgentPreset(engine)
              ? (sanitizeRaceRoleAgentPreset('builder', engine, current.agentPreset) ?? 'standard')
              : undefined;
          } else if (!preserveLockedPreset) {
            agentPreset = undefined;
          }
        } else {
          agentPreset = undefined;
        }
        const next: TDraft = {
          ...current,
          engine,
          modelId,
          effort,
        };
        if (agentPreset !== undefined) next.agentPreset = agentPreset;
        else delete next.agentPreset;
        return next;
      }
      if (patch.modelId !== undefined) {
        const opts = effortOptions(current.engine, patch.modelId);
        const keepEffort = current.effort && opts.includes(current.effort) ? current.effort : undefined;
        const snap = materializeTargetOverride(
          resolveConcrete(current.engine, { modelId: patch.modelId, effort: keepEffort }),
        );
        return normalizeLinkedOverride(
          current,
          { modelId: patch.modelId, effort: snap.effort ?? '' },
          'empty-string',
        );
      }
      return { ...current, ...patch };
    },
    [resolveConcrete, effortOptions],
  );

  const reconcileConcreteDrafts = useCallback(
    <TRole extends string, TDraft extends RoleSelectionDraft>(
      drafts: Record<TRole, TDraft>,
      roleList: readonly TRole[],
    ): Record<TRole, TDraft> => {
      let changed = false;
      const next = { ...drafts };
      for (const r of roleList) {
        const d = next[r];
        const snap = materializeTargetOverride(resolveConcrete(d.engine, { modelId: d.modelId, effort: d.effort }));
        const modelId = snap.modelId ?? '';
        const effort = snap.effort ?? '';
        if (modelId !== d.modelId || effort !== d.effort) {
          next[r] = { ...d, modelId, effort };
          changed = true;
        }
      }
      return changed ? next : drafts;
    },
    [resolveConcrete],
  );

  return {
    ...catalogs,
    engineDefaults,
    resolveTarget,
    piModels,
    applyConcreteRoleChange,
    reconcileConcreteDrafts,
  };
}
