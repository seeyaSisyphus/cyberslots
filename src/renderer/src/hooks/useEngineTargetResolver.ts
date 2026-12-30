/**
 * useEngineTargetResolver — 桌面端「引擎目录 + settings.engineDefaults → 解析器」统一门面。
 *
 * 把 XAgentPopover、ScheduledView、useEngineRoleSelection、RaceRoleRows、SettingsRace 之前各自
 * 重复的 `catalogKnown + defaultModel + effortOptions + defaultEffort` 胶水收口到单一纯工厂 + 薄 hook，
 * 避免各模块漏传 `catalogKnown` 或重复订阅/手动补齐 eslint-disable。
 */

import { useMemo } from 'react';

import type { DshPresetChoice } from '@shared/dshPresets';
import { canonicalizeEngineModelId, type ModelOption } from '@shared/engineModelCatalog';
import {
  resolveEngineTargetDefaults,
  type EngineResolvedTargetFields,
  type EngineTargetSelectionLike,
  type UnknownEffortPolicy,
} from '@shared/engineTargetDefaults';
import type { AppSettings, EngineId } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useEngineCatalogs, type EngineCatalogs } from './useEngineCatalogs';

/** 与 `useEngineCatalogs()` 返回体（含测试局部 mock）兼容的最小目录读取契约。 */
export interface DesktopCatalogReader {
  modelOptions(engine: EngineId): readonly ModelOption[];
  rawModelOptions?(engine: EngineId): readonly ModelOption[];
  defaultModel(engine: EngineId): string;
  effortOptions(engine: EngineId, modelId: string): readonly string[];
  defaultEffort?: (engine: EngineId, modelId: string) => string | undefined;
  catalogKnown?: (engine: EngineId) => boolean;
  modelKnown?: (engine: EngineId, modelId: string) => boolean;
}

export interface DesktopResolveTargetOptions {
  readonly dshPresets?: readonly DshPresetChoice[];
  readonly unknownEffortPolicy?: UnknownEffortPolicy;
  readonly fallbackToMaxEffort?: boolean;
}

export type DesktopTargetResolver = (
  engine: EngineId,
  target?: EngineTargetSelectionLike,
  options?: DesktopResolveTargetOptions,
) => EngineResolvedTargetFields;

export interface UseEngineTargetResolverResult {
  readonly catalogs: EngineCatalogs;
  readonly engineDefaults: AppSettings['engineDefaults'];
  readonly resolveTarget: DesktopTargetResolver;
}

/** 纯函数：基于目录读取器与 `settings.engineDefaults` 构造桌面端目标解析器。 */
export function createDesktopTargetResolver(
  catalogs: DesktopCatalogReader,
  engineDefaults?: AppSettings['engineDefaults'],
): DesktopTargetResolver {
  return (engine, target, options) => {
    const mOpts = catalogs.modelOptions(engine);
    const catalogIds = (catalogs.rawModelOptions?.(engine) ?? mOpts).map((model) => model.value);
    const catalogKnown = catalogs.catalogKnown ? catalogs.catalogKnown(engine) : mOpts.length > 0;
    return resolveEngineTargetDefaults({
      target,
      engineDefaults: engineDefaults?.[engine],
      catalogDefaultModelId: catalogs.defaultModel(engine) || mOpts[0]?.value,
      canonicalizeModelId: (id) => canonicalizeEngineModelId(engine, id, catalogIds),
      effortsForModel: (id) => (id ? catalogs.effortOptions(engine, id) : []),
      catalogDefaultEffortForModel: (id) => (id ? catalogs.defaultEffort?.(engine, id) : undefined),
      dshPresets: options?.dshPresets,
      catalogKnown,
      modelEffortsKnown: (id) => {
        if (!catalogKnown || !id) return false;
        if (catalogs.modelKnown) return catalogs.modelKnown(engine, id);
        return mOpts.some((m) => m.value === id);
      },
      fallbackToMaxEffort: options?.fallbackToMaxEffort,
      unknownEffortPolicy: options?.unknownEffortPolicy,
    });
  };
}

/** 订阅 `settings.engineDefaults` 并为桌面各面板提供稳定缓存的目录与目标解析器。
 *  `engines` 收窄本次目录拉取范围（pi 探针等只对真正参战的引擎发起）。 */
export function useEngineTargetResolver(
  active = true,
  engines?: readonly EngineId[],
): UseEngineTargetResolverResult {
  const catalogs = useEngineCatalogs(active, engines);
  const engineDefaults = useChatStore((s) => s.settings?.engineDefaults);
  const resolveTarget = useMemo(
    () => createDesktopTargetResolver(catalogs, engineDefaults),
    [catalogs, engineDefaults],
  );
  return useMemo(
    () => ({ catalogs, engineDefaults, resolveTarget }),
    [catalogs, engineDefaults, resolveTarget],
  );
}
