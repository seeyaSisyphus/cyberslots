/**
 * useEngineCatalogs — 引擎模型目录的**渲染层接线**（store 读取 + 懒加载），
 * 纯逻辑（引擎枚举 / 档位 / 默认模型 / 展示名）全部在
 * `@shared/engineModelCatalog`（桌面与主进程共用同一份）。
 *
 * 快照来源是 `store/engineConfigsSnapshot` 单槽，**不是**本 hook 自己的请求结果：
 * 设置页 `EnginePane` 会紧接着发起 force 刷新，非 force 请求会被判 stale；
 * 订阅单槽后，无论哪一次请求胜出，消费方都能拿到最新快照（修复「设置页模型
 * 列表只显示静态别名」的竞态）。
 */

import { useCallback, useEffect, useMemo } from 'react';

import type { DshCatalog, EngineConfigsSnapshot, EngineId, OmpCatalog, OpencodeCatalog } from '@shared/types';
import {
  engineModelCatalogKnown,
  engineModelDefault,
  engineModelDefaultEffort,
  engineModelEfforts,
  engineModelKnown,
  enumerateEngineModelOptions,
  type EngineModelSource,
  type ModelOption,
} from '@shared/engineModelCatalog';
import { engineRoleModelLabel } from '@shared/claudeModelLabels';
import { useChatStore } from '../store/chatStore';
import { useEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import { rlog } from '../log/logger';

export interface EngineCatalogs {
  /** 最近一次胜出的引擎配置快照（供调用方的默认值回填 effect 做依赖）。 */
  snap: EngineConfigsSnapshot | null;
  ocCatalog: OpencodeCatalog | null;
  ompCatalog: OmpCatalog | null;
  dshCatalog: DshCatalog | null;
  modelOptions(engine: EngineId): ModelOption[];
  defaultModel(engine: EngineId): string;
  defaultEffort(engine: EngineId, modelId: string): string | undefined;
  /** 该引擎+模型支持的思考档位（无声明 → 空数组 = 控件禁用）。 */
  effortOptions(engine: EngineId, modelId: string): string[];
  /** 引擎对应的底层模型目录是否已就绪。 */
  catalogKnown(engine: EngineId): boolean;
  /** 指定引擎+模型是否命中当前已加载目录（区分目录内明确无档位与目录外幽灵模型）。 */
  modelKnown(engine: EngineId, modelId: string): boolean;
}

/** 引擎目录数据源 hook。`active` = 是否触发一次懒刷新与目录拉取（面板打开时传 true）。 */
export function useEngineCatalogs(active: boolean): EngineCatalogs {
  const snap = useEngineConfigsSnapshot();
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const loadAntigravityCatalog = useChatStore((s) => s.loadAntigravityCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const settings = useChatStore((s) => s.settings);
  const lang = settings?.language ?? 'zh';

  const source: EngineModelSource = useMemo(
    () => ({ snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, settings, lang }),
    [snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, settings, lang],
  );
  const modelOptions = useCallback((engine: EngineId): ModelOption[] => enumerateEngineModelOptions(engine, source), [source]);
  const defaultModel = useCallback((engine: EngineId): string => engineModelDefault(engine, source), [source]);
  const defaultEffort = useCallback(
    (engine: EngineId, modelId: string): string | undefined => engineModelDefaultEffort(engine, modelId, source),
    [source],
  );
  const effortOptions = useCallback(
    (engine: EngineId, modelId: string): string[] => engineModelEfforts(engine, modelId, source),
    [source],
  );
  const catalogKnown = useCallback((engine: EngineId): boolean => engineModelCatalogKnown(engine, source), [source]);
  const modelKnown = useCallback(
    (engine: EngineId, modelId: string): boolean => engineModelKnown(engine, modelId, source),
    [source],
  );

  useEffect(() => {
    if (!active) return;
    // 胜出结果由 engineConfigsRefresh 写入快照单槽（本 hook 订阅），这里只负责发起。
    void refreshEngineConfigsTracked().catch((err: unknown) => {
      rlog.warn('engine', '引擎配置刷新失败（模型目录可能停留在上一次快照）', {
        message: err instanceof Error ? err.message : String(err),
      });
    });
    void loadOpencodeCatalog();
    void loadOmpCatalog();
    void loadDshCatalog();
    void loadAntigravityCatalog();
  }, [active, loadOpencodeCatalog, loadOmpCatalog, loadDshCatalog, loadAntigravityCatalog, refreshEngineConfigsTracked]);

  return useMemo(
    () => ({ snap, ocCatalog, ompCatalog, dshCatalog, modelOptions, defaultModel, defaultEffort, effortOptions, catalogKnown, modelKnown }),
    [snap, ocCatalog, ompCatalog, dshCatalog, modelOptions, defaultModel, defaultEffort, effortOptions, catalogKnown, modelKnown],
  );
}

/** 「引擎 · 模型」展示位（赛马角色行/产物芯片/泳道头部/审计卡）的统一取数：
 *  claude 的 modelId 是别名槽位（sonnet/opus/…），第三方网关转接后必须显示实际
 *  模型名而非裸别名；无映射回落内置友好名。`short` 形态（默认开）只出真实名，
 *  不附「（Sonnet）」后缀 —— 赛马各展示位都是窄列，别名后缀纯噪音。 */
export function useEngineModelLabel(): (engine: EngineId | undefined, modelId: string | undefined) => string {
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  return useCallback(
    (engine, modelId) => engineRoleModelLabel(engine, modelId, claudeLabels, lang, { short: true }),
    [claudeLabels, lang],
  );
}
