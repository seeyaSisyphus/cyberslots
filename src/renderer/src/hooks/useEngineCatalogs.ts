/**
 * useEngineCatalogs — 引擎模型目录的**渲染层接线**（store 读取 + 懒加载），
 * 纯逻辑（引擎枚举 / 档位 / 默认模型 / 展示名）全部在
 * `@shared/engineModelCatalog`（桌面与主进程共用同一份）。
 *
 * 快照来源是 `store/engineConfigsSnapshot` 单槽，**不是**本 hook 自己的请求结果：
 * 设置页 `EnginePane` 会紧接着发起 force 刷新，非 force 请求会被判 stale；
 * 订阅单槽后，无论哪一次请求胜出，消费方都能拿到最新快照。Kimi 另合并会话
 * `models.update.catalog` 与设置页懒加载的 KAP 目录，config 别名展示语义优先。
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import type { CodexProviderCatalog } from '@shared/codexProvider';
import type { RaceRole } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { DshCatalog, EngineConfigsSnapshot, EngineId, KimiCatalogModel, OmpCatalog, OpencodeCatalog } from '@shared/types';
import {
  canonicalizeEngineModelId,
  canonicalizeEngineModelIds,
  createEngineModelGroupResolver,
  engineModelCatalogKnown,
  engineModelDefault,
  engineModelDefaultEffort,
  engineModelEfforts,
  engineModelCatalogEntryState,
  engineModelKnown,
  enumerateEngineModelOptions,
  enumerateEngineVisibilityRows,
  enumerateRawEngineModelOptions,
  modelDisplayLabel,
  type EngineModelSource,
  type ModelOption,
} from '@shared/engineModelCatalog';
import {
  buildEffectiveModelOptions,
  formatSelectedModelLabel,
  hiddenModelSlugs,
  stripSlugPrefix,
  summarizeModelProviders,
  type WireVisibilityRow,
} from '@shared/modelCatalog';
import { CLAUDE_MODELS, usesClaudeModelLabels } from '@shared/claudeModelLabels';
import { engineManifest } from '@shared/engines';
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
  /** 未过滤 hidden 的完整选项枚举（供 `buildEffectiveModelOptions` 独占 hidden 过滤）。 */
  rawModelOptions(engine: EngineId): ModelOption[];
  /** 模型展示管理的完整目录行，与选择面共用短名和分组但不过滤。 */
  visibilityRows(engine: EngineId): WireVisibilityRow[];
  /** 统一有效候选集：保留被隐藏的当前模型元数据，仅对真不在目录里的幽灵值走分组解析器补组。 */
  effectiveModelOptions(
    engine: EngineId,
    opts?: { current?: string; sentinel?: ModelOption; filter?: (opt: ModelOption) => boolean },
  ): ModelOption[];
  defaultModel(engine: EngineId): string;
  defaultEffort(engine: EngineId, modelId: string): string | undefined;
  /** 该引擎+模型支持的思考档位（无声明 → 空数组 = 控件禁用）。 */
  effortOptions(engine: EngineId, modelId: string): string[];
  /** 引擎对应的底层模型目录是否已就绪。 */
  catalogKnown(engine: EngineId): boolean;
  /** 指定引擎+模型是否命中当前已加载目录（区分目录内明确无档位与目录外幽灵模型）。 */
  modelKnown(engine: EngineId, modelId: string): boolean;
}

type CodexProviderCatalogsFn = () => Promise<CodexProviderCatalog[] | undefined>;
const codexProviderCacheListeners = new Set<() => void>();
let codexProviderMainList: CodexProviderCatalog[] | null = null;
let codexProviderLastFn: CodexProviderCatalogsFn | undefined;
let codexProviderLastSnap: EngineConfigsSnapshot | null = null;
let codexProviderLastStore: unknown = undefined;
let codexProviderReqSeq = 0;

function codexCatalogListsEqual(
  a: readonly CodexProviderCatalog[] | null,
  b: readonly CodexProviderCatalog[],
): boolean {
  if (!a || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function subscribeCodexProviderCatalogs(listener: () => void): () => void {
  codexProviderCacheListeners.add(listener);
  return () => {
    codexProviderCacheListeners.delete(listener);
  };
}

function readCodexProviderMainList(): CodexProviderCatalog[] | null {
  return codexProviderMainList;
}

function notifyCodexProviderCatalogs(): void {
  for (const listener of codexProviderCacheListeners) listener();
}

function ensureCodexProviderCatalogsFresh(
  fn: CodexProviderCatalogsFn | undefined,
  snap: EngineConfigsSnapshot | null,
  storeCatalogs: unknown,
): void {
  if (typeof fn !== 'function') return;
  if (
    codexProviderLastFn === fn &&
    codexProviderLastSnap === snap &&
    codexProviderLastStore === storeCatalogs
  ) {
    return;
  }
  const fnChanged = codexProviderLastFn !== fn;
  codexProviderLastFn = fn;
  codexProviderLastSnap = snap;
  codexProviderLastStore = storeCatalogs;
  if (fnChanged) codexProviderMainList = null;
  const seq = ++codexProviderReqSeq;
  void Promise.resolve(fn())
    .then((list) => {
      if (seq !== codexProviderReqSeq) return;
      if (Array.isArray(list) && !codexCatalogListsEqual(codexProviderMainList, list)) {
        codexProviderMainList = list;
        notifyCodexProviderCatalogs();
      }
    })
    .catch(() => undefined);
}

/** 测试隔离：清空共享 `codexProviderCatalogs` 单槽缓存。 */
export function resetCodexProviderCatalogsCacheForTest(): void {
  codexProviderMainList = null;
  codexProviderLastFn = undefined;
  codexProviderLastSnap = null;
  codexProviderLastStore = undefined;
  codexProviderReqSeq += 1;
}

/** Codex Provider 目录并集真源：模块级单槽缓存 + 同快照请求去重合流（避免多组件并发 N× IPC），
 *  优先主进程缓存（桌面/手机发现都写入），旧宿主回落渲染 store。 */
export function useCodexProviderCatalogs(): CodexProviderCatalog[] {
  const snap = useEngineConfigsSnapshot();
  const storeCatalogs = useChatStore((s) => s.codexProviderCatalogs);
  const storeList = useMemo(() => Object.values(storeCatalogs ?? {}), [storeCatalogs]);
  const mainList = useSyncExternalStore(
    subscribeCodexProviderCatalogs,
    readCodexProviderMainList,
    readCodexProviderMainList,
  );
  useEffect(() => {
    ensureCodexProviderCatalogsFresh(window.cyberslots?.codexProviderCatalogsGet, snap, storeCatalogs);
  }, [snap, storeCatalogs]);
  return useMemo(() => {
    const byProvider = new Map<string, CodexProviderCatalog>();
    for (const catalog of mainList ?? []) byProvider.set(catalog.providerId, catalog);
    // store 保存本端最新发现；主缓存补齐其它端/其它 Provider 的发现，空主缓存不得遮蔽 store。
    for (const catalog of storeList) byProvider.set(catalog.providerId, catalog);
    return [...byProvider.values()];
  }, [mainList, storeList]);
}

export function useKimiRuntimeCatalog(): readonly KimiCatalogModel[] | undefined {
  return useChatStore((s) => {
    // 全局 KAP 缓存由设置页加载与 models.update.catalog 同步，优先返回；
    // 无缓存时优先当前会话目录，避免任取归档会话的旧目录。
    if (s.kimiCatalog?.length) return s.kimiCatalog;
    const activeCatalog = s.activeSessionId ? s.ui[s.activeSessionId]?.models?.catalog : undefined;
    if (activeCatalog?.length) return activeCatalog;
    const latest = (s.sessions ?? [])
      .filter((meta) => !meta.archived && !meta.raceId && !meta.sidechat && (s.ui[meta.id]?.models?.catalog?.length ?? 0) > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return latest ? s.ui[latest.id]?.models?.catalog : undefined;
  });
}

/** 引擎目录数据源 hook。`active` = 是否触发一次懒刷新与目录拉取；可选 `engines` 收窄本次拉取范围。 */
export function useEngineCatalogs(active: boolean, engines?: readonly EngineId[]): EngineCatalogs {
  const snap = useEngineConfigsSnapshot();
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const loaderCodexProviderCatalogs = useCodexProviderCatalogs();
  const loadAntigravityCatalog = useChatStore((s) => s.loadAntigravityCatalog);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  const loadKimiCatalog = useChatStore((s) => s.loadKimiCatalog);
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const settings = useChatStore((s) => s.settings);
  const kimiCatalog = useKimiRuntimeCatalog();
  const lang = settings?.language ?? 'zh';

  const source: EngineModelSource = useMemo(
    () => ({
      snap,
      ocCatalog,
      ompCatalog,
      dshCatalog,
      piModels,
      antigravityModels,
      kimiCatalog,
      codexProviderCatalogs: loaderCodexProviderCatalogs,
      settings,
      lang,
    }),
    [snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, kimiCatalog, loaderCodexProviderCatalogs, settings, lang],
  );
  const modelOptions = useCallback((engine: EngineId): ModelOption[] => enumerateEngineModelOptions(engine, source), [source]);
  const rawModelOptions = useCallback((engine: EngineId): ModelOption[] => enumerateRawEngineModelOptions(engine, source), [source]);
  const visibilityRows = useCallback((engine: EngineId): WireVisibilityRow[] => enumerateEngineVisibilityRows(engine, source), [source]);
  const effectiveModelOptions = useCallback(
    (
      engine: EngineId,
      opts?: { current?: string; sentinel?: ModelOption; filter?: (opt: ModelOption) => boolean },
    ): ModelOption[] => {
      const raw = enumerateRawEngineModelOptions(engine, source);
      const filtered = opts?.filter ? raw.filter(opts.filter) : raw;
      const groupOf = createEngineModelGroupResolver({
        engine,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        kimiCatalog,
        kimiProviders: snap?.kimi.providers,
      });
      const catalogIds = raw.map((option) => option.value);
      return buildEffectiveModelOptions({
        fullOptions: filtered,
        hidden: canonicalizeEngineModelIds(engine, hiddenModelSlugs(settings, engine), catalogIds),
        current: opts?.current === undefined ? undefined : canonicalizeEngineModelId(engine, opts.current, catalogIds),
        sentinel: opts?.sentinel,
        makeGhost: (value) => {
          const { group, groupLabel } = groupOf(value);
          return {
            value,
            label: modelDisplayLabel(engine, value, {
              codexCatalog: [
                ...(snap?.codex.catalogModels ?? []),
                ...(source.codexProviderCatalogs?.flatMap((catalog) => catalog.models) ?? []),
              ],
              ompCatalog,
              opencodeCatalog: ocCatalog,
              dshCatalog,
              piModels,
              antigravityModels,
              kimiCatalog: kimiCatalog ? [...kimiCatalog] : undefined,
              kimiModels: snap?.kimi.providers?.flatMap((p) => p.models),
              lang,
            }),
            ...(group ? { group, groupLabel } : {}),
          };
        },
      });
    },
    [source, ompCatalog, ocCatalog, dshCatalog, piModels, snap, settings, antigravityModels, kimiCatalog, lang],
  );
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

  const enginesKey = engines ? [...new Set(engines)].sort().join('\0') : '*';
  useEffect(() => {
    if (!active) return;
    // 胜出结果由 engineConfigsRefresh 写入快照单槽（本 hook 订阅），这里只负责发起。
    void refreshEngineConfigsTracked().catch((err: unknown) => {
      rlog.warn('engine', '引擎配置刷新失败（模型目录可能停留在上一次快照）', {
        message: err instanceof Error ? err.message : String(err),
      });
    });
    const wanted = enginesKey === '*' ? undefined : new Set(enginesKey.split('\0'));
    const wants = (id: EngineId): boolean => !wanted || wanted.has(id);
    if (wants('opencode')) void loadOpencodeCatalog();
    if (wants('omp')) void loadOmpCatalog();
    if (wants('dsh')) void loadDshCatalog();
    if (wants('pi')) void loadPiCatalog();
    if (wants('kimi')) void loadKimiCatalog();
    if (wants('antigravity')) void loadAntigravityCatalog();
  }, [active, enginesKey, loadOpencodeCatalog, loadOmpCatalog, loadDshCatalog, loadPiCatalog, loadKimiCatalog, loadAntigravityCatalog, refreshEngineConfigsTracked]);

  return useMemo(
    () => ({ snap, ocCatalog, ompCatalog, dshCatalog, modelOptions, rawModelOptions, visibilityRows, effectiveModelOptions, defaultModel, defaultEffort, effortOptions, catalogKnown, modelKnown }),
    [snap, ocCatalog, ompCatalog, dshCatalog, modelOptions, rawModelOptions, visibilityRows, effectiveModelOptions, defaultModel, defaultEffort, effortOptions, catalogKnown, modelKnown],
  );
}

const BUILTIN_CLAUDE_SLOT_LABELS = new Set<string>([
  ...CLAUDE_MODELS.map((m) => m.label),
  'Default (follows login)',
  'Default（跟随登录）',
]);

/** 「引擎 · 模型」展示位（赛马角色行/产物芯片/泳道头部/审计卡）的统一取数：
 *  复用共享 `modelDisplayLabel`，覆盖 Claude 网关别名以及 DSH/OMP/OpenCode/Pi/Antigravity/Kimi/Codex
 *  等目录型引擎的 `displayName`；若渲染层目录尚未加载，回落主进程预投影的 `projectedLabel`。
 *  `short` 形态默认开启（窄列仅展示短名，不附「（Sonnet）」后缀）。 */
export function useEngineModelLabel(): (
  engine: EngineId | undefined,
  modelId: string | undefined,
  projectedLabel?: string,
  customAcpModelLabels?: Record<string, string>,
) => string {
  const snap = useEngineConfigsSnapshot();
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const codexProviderCatalogs = useCodexProviderCatalogs();
  const kimiCatalog = useKimiRuntimeCatalog();
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  return useCallback(
    (engine, modelId, projectedLabel, customAcpModelLabels) => {
      if (!modelId) return '';
      if (!engine) return modelId;
      const codexCatalog = [
        ...(snap?.codex.catalogModels ?? []),
        ...codexProviderCatalogs.flatMap((catalog) => catalog.models),
      ];
      const fromCatalog = modelDisplayLabel(engine, modelId, {
        codexCatalog,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        antigravityModels,
        kimiCatalog: kimiCatalog ? [...kimiCatalog] : undefined,
        kimiModels: snap?.kimi.providers?.flatMap((provider) => provider.models),
        claudeLabels,
        customAcpModelLabels,
        lang,
        short: true,
      });
      const trimmedProjected = projectedLabel?.trim();
      if (usesClaudeModelLabels(engine)) {
        // 本地已有网关别名映射时以本端语言为准；冷启动尚未水合时，允许回落预投影中的非内置真实别名，
        // 仍拒绝中文内置槽位兜底文案泄漏进英文界面。
        if (
          !claudeLabels?.[modelId] &&
          trimmedProjected &&
          trimmedProjected !== modelId &&
          !BUILTIN_CLAUDE_SLOT_LABELS.has(trimmedProjected)
        ) {
          return trimmedProjected;
        }
        return fromCatalog;
      }
      const localEntryState = engineModelCatalogEntryState(engine, modelId, {
        codexCatalog,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        antigravityModels,
        kimiCatalog,
        claudeLabels,
        customAcpModelLabels,
      });
      if (localEntryState !== 'missing') return fromCatalog;
      if (engineManifest(engine)?.modelCatalogSource === 'kimi-catalog' && trimmedProjected) {
        const guarded = modelDisplayLabel(engine, modelId, {
          kimiCatalog: [{ model: modelId, displayName: trimmedProjected }],
          kimiModels: snap?.kimi.providers?.flatMap((provider) => provider.models),
          lang,
          short: true,
        });
        if (guarded !== trimmedProjected) return guarded;
      }
      if (trimmedProjected && trimmedProjected !== modelId) {
        const prefixFree = stripSlugPrefix(modelId);
        if (!fromCatalog || fromCatalog === modelId || fromCatalog === prefixFree) {
          return trimmedProjected;
        }
      }
      return fromCatalog;
    },
    [snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, codexProviderCatalogs, kimiCatalog, claudeLabels, lang],
  );
}

/** 战报等历史快照视图：目录懒加载后用活目录重算角色展示名，避免冷启动永久停留在裸 ID。 */
export function useRaceWithLiveModelLabels(race: RaceViewModel<string>): RaceViewModel<string> {
  const engines = useMemo(
    () => [...new Set(Object.values(race.roles).flatMap((cfg) => cfg?.engine ? [cfg.engine as EngineId] : []))],
    [race.roles],
  );
  useEngineCatalogs(engines.length > 0, engines);
  const modelLabel = useEngineModelLabel();
  return useMemo(() => {
    let changed = false;
    const roleViews = { ...race.roleViews };
    for (const role of Object.keys(race.roles) as RaceRole[]) {
      const cfg = race.roles[role];
      if (!cfg?.modelId) continue;
      const current = race.roleViews[role];
      if (!current) continue;
      const next = modelLabel(cfg.engine as EngineId, cfg.modelId, current?.displayModelLabel);
      if (next && next !== current?.displayModelLabel) {
        changed = true;
        roleViews[role] = { ...current, role, displayModelLabel: next };
      }
    }
    return changed ? { ...race, roleViews } : race;
  }, [race, modelLabel]);
}

/** XAgent 草稿芯片等选择结果回显位：复用已预加载目录与 `engineConfigsSnapshot`（不发额外 IPC），
 *  实际多 provider 时自动补 `<provider 友好名>/` 前缀，单 provider 保持短名。 */
export function useEngineSelectorModelLabel(): (engine: EngineId | undefined, modelId: string | undefined) => string {
  const snap = useEngineConfigsSnapshot();
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const codexProviderCatalogs = useCodexProviderCatalogs();
  const kimiCatalog = useKimiRuntimeCatalog();
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const settings = useChatStore((s) => s.settings);
  const lang = settings?.language ?? 'zh';
  return useCallback(
    (engine, modelId) => {
      if (!engine || !modelId) return '';
      const raw = enumerateRawEngineModelOptions(engine, {
        snap,
        ocCatalog,
        ompCatalog,
        dshCatalog,
        piModels,
        antigravityModels,
        kimiCatalog,
        codexProviderCatalogs,
        settings,
        lang,
      });
      const groupOf = createEngineModelGroupResolver({
        engine,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        kimiCatalog,
        kimiProviders: snap?.kimi.providers,
      });
      const catalogIds = raw.map((option) => option.value);
      const current = canonicalizeEngineModelId(engine, modelId, catalogIds);
      const labelFor = (value: string): string => modelDisplayLabel(engine, value, {
        codexCatalog: [
          ...(snap?.codex.catalogModels ?? []),
          ...(codexProviderCatalogs?.flatMap((catalog) => catalog.models) ?? []),
        ],
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        antigravityModels,
        kimiCatalog: kimiCatalog ? [...kimiCatalog] : undefined,
        kimiModels: snap?.kimi.providers?.flatMap((provider) => provider.models),
        claudeLabels,
        lang,
        short: true,
      });
      const effective = buildEffectiveModelOptions({
        fullOptions: raw,
        hidden: canonicalizeEngineModelIds(engine, hiddenModelSlugs(settings, engine), catalogIds),
        current,
        makeGhost: (value) => {
          const { group, groupLabel } = groupOf(value);
          return {
            value,
            label: labelFor(value),
            ...(group ? { group, groupLabel } : {}),
          };
        },
      });
      const multi = summarizeModelProviders(effective).isMultiProvider;
      return formatSelectedModelLabel(effective, current, multi, labelFor(current));
    },
    [snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, kimiCatalog, codexProviderCatalogs, claudeLabels, settings, lang],
  );
}
