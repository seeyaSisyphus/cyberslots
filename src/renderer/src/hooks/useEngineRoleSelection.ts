/**
 * useEngineRoleSelection — 桌面端「引擎 → 模型 → 思考档 → DSH 模式」联动与 Pi 目录懒加载底座。
 *
 * 统一 `RaceSetup`、`RoleTuneDialog`、`SettingsRace` 与 `ScheduledView` 的：
 *  - `useEngineCatalogs` 目录聚合 + `piModels` 状态
 *  - 选中任意 Pi 角色且目录尚未拉取时的只读探针懒加载
 *  - `concrete` 语义（`RaceSetup` / `RoleTuneDialog`）：切换引擎取默认模型+最大思考档，并处理 `builder` DSH preset 可编辑/锁定分支
 *  - `followDefault` 语义（`SettingsRace`）：切换引擎/模型清为空串哨兵 + `sanitizeRaceRoleAgentPreset` 归一
 */

import { useCallback, useEffect } from 'react';

import { maxEffort } from '@shared/engineModelCatalog';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import type { EngineId, RaceRoleDefaultSetting } from '@shared/types';
import type { RaceRoleRowValue } from '../components/race/RaceRoleRows';
import { useChatStore } from '../store/chatStore';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { useEngineCatalogs } from './useEngineCatalogs';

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
  /** 当前关注的角色/目标引擎集合；任一为 `pi` 且目录为空时触发只读探针懒加载。 */
  readonly engines: ReadonlyArray<EngineId | undefined>;
}

export function applyFollowDefaultRolePatch(
  role: string,
  cur: RaceRoleDefaultSetting,
  patch: Partial<RaceRoleRowValue>,
): RaceRoleDefaultSetting {
  let effectivePatch: Partial<RaceRoleDefaultSetting>;
  if (patch.engine !== undefined) {
    effectivePatch = { engine: patch.engine, modelId: '', effort: '' };
  } else if (patch.modelId !== undefined) {
    effectivePatch = { modelId: patch.modelId, effort: '' };
  } else {
    effectivePatch = patch;
  }
  const next: RaceRoleDefaultSetting = { ...cur, ...effectivePatch };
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
  const catalogs = useEngineCatalogs(enabled);
  const { defaultModel, effortOptions } = catalogs;
  const { piModels } = usePiCatalogLazyLoad(enabled, engines);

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
        const modelId = defaultModel(engine);
        const effort = maxEffort(effortOptions(engine, modelId));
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
        const effort = current.effort && opts.includes(current.effort) ? current.effort : maxEffort(opts);
        return { ...current, modelId: patch.modelId, effort };
      }
      return { ...current, ...patch };
    },
    [defaultModel, effortOptions],
  );

  const reconcileConcreteDrafts = useCallback(
    <TRole extends string, TDraft extends RoleSelectionDraft>(
      drafts: Record<TRole, TDraft>,
      roleList: readonly TRole[],
    ): Record<TRole, TDraft> => {
      const next = { ...drafts };
      for (const r of roleList) {
        const d = next[r];
        const modelId = d.modelId || defaultModel(d.engine);
        const opts = effortOptions(d.engine, modelId);
        const effort = d.effort && opts.includes(d.effort) ? d.effort : maxEffort(opts);
        next[r] = { ...d, modelId, effort };
      }
      return next;
    },
    [defaultModel, effortOptions],
  );

  return {
    ...catalogs,
    piModels,
    applyConcreteRoleChange,
    reconcileConcreteDrafts,
  };
}
