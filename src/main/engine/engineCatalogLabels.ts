/**
 * engineCatalogLabels — 模型展示名零 I/O 热缓存解析（供赛马投影、远端投影等热路径复用）。
 *
 * 从 `engineCatalogFacade` 拆出的独立叶子模块：门面文件承担目录装配与缓存，分支体量已达
 * `arch-budget` 上限，故把「按 `modelCatalogSource` 分派查活缓存」的逻辑下沉到本文件。
 * 远端聚合目录热缓存由调用方以 `peekRemoteLabel` 注入（该缓存自身仍归门面所有）。
 */
import { antigravityCanonicalModelId } from '@shared/antigravity';
import { claudeModelLabel } from '@shared/claudeModelLabels';
import { engineManifest } from '@shared/engines';
import { stripProviderPrefix, stripSlugPrefix } from '@shared/modelCatalog';
import type { EngineId } from '@shared/types';
import type { RemoteEngineSettingsCatalog } from '@shared/remote';

import { mainLang } from '../i18n';
import { getAntigravityCatalog, peekAnyAntigravityCatalogDisplayName } from './antigravity/antigravityCatalog';
import { peekCodexProviderCatalogModels } from '../config/codexProviders';
import type { DshCatalogService } from './dsh/DshCatalog';
import { engineProbeStore } from '../config/engineProbeStore';
import { modelDisplayLabel } from '@shared/engineModelCatalog';
import type { KapServerHost } from './kimi/KapServerHost';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { peekOmpCatalogCached } from './ompShared/resolveOmp';
import { getPiCatalog } from './pi/piCatalog';

export interface LiveModelLabelHosts {
  opencodeHost?: Pick<OpencodeServerHost, 'peekCatalog'>;
  dshCatalog?: Pick<DshCatalogService, 'peekCatalog'>;
  kapHost?: Pick<KapServerHost, 'catalogEntries'>;
  claudeLabels?: Record<string, string> | null;
  /** 接口预留：赛马目前尚未支持 custom-acp（`DEFAULT_ENGINE_ORDER` 不含 `acp` 且无 `customAcpEngineId`）。 */
  customAcpModelLabels?: Record<string, string>;
  lang?: 'zh' | 'en';
}

/** 远端聚合目录热缓存查表（由门面注入，避免本叶子模块反向依赖门面缓存）。 */
export type PeekRemoteModelLabelFn = (engine: EngineId, modelId: string) => string | undefined;

/** 从远端聚合目录单段（`RemoteEngineSettingsCatalog` 快照或分段缓存）解析展示名：
 *  别名类引擎直读 `modelLabels`；其余按需 canonical 归一后先取可见性行标签、再取模型条目标签并剥 provider 前缀。 */
export function labelFromRemoteCatalog(
  catalog: RemoteEngineSettingsCatalog | undefined,
  engine: EngineId,
  modelId: string,
): string | undefined {
  const seg = catalog?.[engine];
  if (!seg) return undefined;
  const manifest = engineManifest(engine);
  if (manifest?.modelCatalogSource === 'claude-aliases') {
    const label = seg.modelLabels?.[modelId]?.trim();
    return label && label !== modelId ? label : undefined;
  }
  const canonicalId = manifest?.canonicalizesModelId
    ? antigravityCanonicalModelId(
        modelId,
        [...(seg.visibility?.rows ?? []).map((row) => row.slug), ...(seg.models ?? []).map((m) => m.value)],
      )
    : modelId;
  const vis = seg.visibility?.rows?.find((row) => row.slug === canonicalId)?.label?.trim();
  if (vis && vis !== canonicalId && vis !== modelId) return vis;
  const entry = seg.models?.find((m) => m.value === canonicalId);
  const rawLabel = entry?.label?.trim();
  if (!rawLabel) return undefined;
  const shortLabel = stripProviderPrefix(rawLabel, [entry?.providerLabel, entry?.provider]).trim();
  return shortLabel && shortLabel !== canonicalId && shortLabel !== modelId ? shortLabel : undefined;
}

/** 统一从主进程内存热缓存复用共享 `modelDisplayLabel` 解析展示名（严格零 I/O / 零读盘 / 零 spawn）：
 *  按 `modelCatalogSource` 分派仅查询目标引擎缓存；只有活缓存确实未命中条目（也不在别名守卫中）时，
 *  才回落远端聚合目录热缓存，避免陈旧远端缓存覆盖最新活目录或绕过 Kimi `aliasGuard`。 */
export function resolveLiveModelDisplayLabel(
  engine: EngineId | undefined,
  modelId: string | undefined,
  hosts: LiveModelLabelHosts | undefined,
  peekRemoteLabel: PeekRemoteModelLabelFn,
): string | undefined {
  if (!engine || !modelId) return undefined;
  const lang = hosts?.lang ?? mainLang();
  const source = engineManifest(engine)?.modelCatalogSource ?? 'codex-config';
  const strippedFallback = (): string | undefined => {
    const stripped = stripSlugPrefix(modelId);
    return stripped !== modelId ? stripped : undefined;
  };
  switch (source) {
    case 'claude-aliases': {
      if (hosts?.claudeLabels) {
        return claudeModelLabel(modelId, hosts.claudeLabels[modelId], lang, { short: true });
      }
      const remoteAlias = peekRemoteLabel(engine, modelId);
      if (remoteAlias) return claudeModelLabel(modelId, remoteAlias, lang, { short: true });
      return claudeModelLabel(modelId, undefined, lang, { short: true });
    }
    case 'codex-config': {
      const codexSnap =
        engineProbeStore.getCell('full', 'codex')?.value ??
        engineProbeStore.getCell('fast', 'codex')?.value;
      const codexCatalog = [
        ...(codexSnap?.catalogModels ?? []),
        ...peekCodexProviderCatalogModels(),
      ];
      if (codexCatalog.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { codexCatalog, lang, short: true });
      }
      const remote = peekRemoteLabel(engine, modelId);
      if (remote) return remote;
      const fromStatic = modelDisplayLabel(engine, modelId, { codexCatalog, lang, short: true });
      return fromStatic && fromStatic !== modelId ? fromStatic : undefined;
    }
    case 'kimi-catalog': {
      const kapEntries = hosts?.kapHost?.catalogEntries;
      if (kapEntries?.some((m) => m.model === modelId && Boolean(m.displayName))) {
        const kimiSnap =
          engineProbeStore.getCell('full', 'kimi')?.value ??
          engineProbeStore.getCell('fast', 'kimi')?.value;
        const kimiModels = kimiSnap?.providers?.flatMap((provider) => provider.models);
        // 命中活目录条目（含 Kimi aliasGuard 拦回 modelId）即直接返回，绝不回落陈旧远端缓存绕过守卫。
        return modelDisplayLabel(engine, modelId, {
          kimiCatalog: [...kapEntries],
          kimiModels,
          lang,
          short: true,
        });
      }
      return peekRemoteLabel(engine, modelId);
    }
    case 'opencode-catalog': {
      const opencodeCatalog = hosts?.opencodeHost?.peekCatalog();
      if (opencodeCatalog?.models.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { opencodeCatalog, lang, short: true });
      }
      return peekRemoteLabel(engine, modelId) ?? strippedFallback();
    }
    case 'omp-catalog': {
      const ompCatalog = peekOmpCatalogCached()?.data;
      if (ompCatalog?.models.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { ompCatalog, lang, short: true });
      }
      return peekRemoteLabel(engine, modelId) ?? strippedFallback();
    }
    case 'pi-probe': {
      const piHit = getPiCatalog()?.models.find((m) => m.slug === modelId && Boolean(m.displayName));
      if (piHit?.displayName) return piHit.displayName;
      return peekRemoteLabel(engine, modelId) ?? strippedFallback();
    }
    case 'dsh-catalog': {
      const dshCatalog = hosts?.dshCatalog?.peekCatalog();
      if (dshCatalog?.models.some((m) => m.slug === modelId && Boolean(m.displayName))) {
        return modelDisplayLabel(engine, modelId, { dshCatalog, lang, short: true });
      }
      return peekRemoteLabel(engine, modelId) ?? strippedFallback();
    }
    case 'antigravity-probe': {
      const authModels = getAntigravityCatalog()?.models;
      if (authModels?.length) {
        const canonical = antigravityCanonicalModelId(modelId, authModels.map((m) => m.slug));
        const hit = authModels.find((m) => m.slug === canonical && Boolean(m.displayName));
        if (hit?.displayName) return hit.displayName;
      }
      const anySlotHit = peekAnyAntigravityCatalogDisplayName(modelId);
      if (anySlotHit) return anySlotHit;
      return peekRemoteLabel(engine, modelId) ?? strippedFallback();
    }
    case 'acp-custom': {
      const customLabel = hosts?.customAcpModelLabels?.[modelId]?.trim();
      return customLabel || undefined;
    }
  }
}
