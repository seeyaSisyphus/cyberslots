/**
 * modelPickerFallback — 模型选择器与 Ctrl+M 快捷键共用的「可用模型 slug」解析。
 *
 * 真源顺序与 ModelPicker 完全一致：runtime `models.available` → 引擎目录
 * （codex / opencode / dsh / pi / antigravity；omp 目录 ≠ 会话可用集故不铺全量）→ current 兜底；
 * omp 运行时扩展 provider 再并入。快捷键不得复制第二份目录逻辑（R2 P2）。
 *
 * 用 Record 表而非 engine 字面量比较（契约 311/450），新增引擎只登记一张表。
 */

import type { AppSettings, CodexCatalogModel, DshCatalog, EngineId, OmpCatalog, OpencodeCatalog, PiConfigModelView } from '@shared/types';
import { antigravityCanonicalModelId, type AntigravityCatalogModelView } from '@shared/antigravity';
import { engineManifest, type EngineModelCatalogSource } from '@shared/engines';
import { engineModelDefault, engineSharesOmpRuntimeCatalog } from '@shared/engineModelCatalog';
import { OMP_RUNTIME_PROVIDERS } from '@shared/types';
import { filterHiddenSlugs } from '@shared/modelCatalog';

import { needsAntigravityCatalog } from '../store/antigravityCatalogLoader';

export { hiddenModelSlugs } from '@shared/modelCatalog';

export interface ModelPickerFallbackInput {
  engine: EngineId | undefined;
  current: string;
  runtimeAvailable: readonly string[];
  codexSlugs: readonly string[];
  codexCatalog?: readonly CodexCatalogModel[];
  codexDefaultModel?: string;
  ompCatalog: OmpCatalog | null | undefined;
  opencodeCatalog: OpencodeCatalog | null | undefined;
  piModels: readonly PiConfigModelView[];
  antigravityModels: readonly AntigravityCatalogModelView[];
  hidden: readonly string[];
  settings?: AppSettings | null;
  dshCatalog?: DshCatalog | null;
}

interface FallbackEntry {
  readonly available: string[];
  readonly hasCatalogFallback: boolean;
}

function pinCurrent(slugs: readonly string[], current: string): string[] {
  return current && !slugs.includes(current) ? [current, ...slugs] : [...slugs];
}

const FALLBACK_BY_SOURCE: Record<
  EngineModelCatalogSource,
  (input: ModelPickerFallbackInput, current: string) => FallbackEntry
> = {
  'codex-config': (input, current) =>
    input.codexSlugs.length
      ? { available: pinCurrent(input.codexSlugs, current), hasCatalogFallback: true }
      : { available: current ? [current] : [], hasCatalogFallback: false },
  // omp 模型值域未到前不展示目录全量（目录 ≠ 会话可用集）。
  'omp-catalog': (_input, current) => ({ available: pinCurrent([], current), hasCatalogFallback: false }),
  'opencode-catalog': (input, current) => {
    const slugs = (input.opencodeCatalog?.models ?? []).map((m) => m.slug);
    return { available: pinCurrent(slugs, current), hasCatalogFallback: slugs.length > 0 };
  },
  'dsh-catalog': (input, current) => {
    const slugs = (input.dshCatalog?.models ?? []).map((m) => m.slug);
    return { available: pinCurrent(slugs, current), hasCatalogFallback: slugs.length > 0 };
  },
  'pi-probe': (input, current) => {
    const slugs = input.piModels.map((m) => m.slug);
    return slugs.length
      ? { available: pinCurrent(slugs, current), hasCatalogFallback: true }
      : { available: current ? [current] : [], hasCatalogFallback: false };
  },
  'antigravity-probe': (input, current) => {
    const slugs = input.antigravityModels.map((m) => m.slug);
    return slugs.length
      ? { available: pinCurrent(slugs, current), hasCatalogFallback: true }
      : { available: current ? [current] : [], hasCatalogFallback: false };
  },
  'kimi-catalog': (_input, current) => ({ available: current ? [current] : [], hasCatalogFallback: false }),
  'claude-aliases': (_input, current) => ({ available: current ? [current] : [], hasCatalogFallback: false }),
};

export function codexVisibleDefaultModel(
  input: Pick<ModelPickerFallbackInput, 'codexDefaultModel' | 'codexCatalog' | 'hidden'>,
): string {
  const hidden = new Set(input.hidden);
  if (input.codexDefaultModel && !hidden.has(input.codexDefaultModel)) return input.codexDefaultModel;
  return input.codexCatalog?.find((model) => model.isDefault && !hidden.has(model.slug))?.slug
    ?? input.codexCatalog?.find((model) => !hidden.has(model.slug))?.slug
    ?? '';
}

/** 仅当 `engineModelDefault` 在 `snap: null` 下取不到默认模型时由各数据源补齐（如 Codex 官方 `isDefault`）。 */
const DEFAULT_FALLBACKS: Partial<
  Record<EngineModelCatalogSource, (input: ModelPickerFallbackInput) => string>
> = {
  'codex-config': codexVisibleDefaultModel,
};

export function modelPickerFallback(input: ModelPickerFallbackInput): {
  current: string;
  available: string[];
  active: string;
  /** 当前候选是否只由 current 兜底合成（而非运行时或任何静态目录提供）。 */
  currentFallbackOnly: boolean;
} {
  const manifest = engineManifest(input.engine);
  const agyEngine = needsAntigravityCatalog(input.engine);
  const agySlugs = agyEngine ? input.antigravityModels.map((m) => m.slug) : [];
  // 旧会话 modelId 可能带 `-high` 后缀；目录现在是 canonical 基名，先归一再比对。
  const current = agyEngine
    ? antigravityCanonicalModelId(input.current, agySlugs)
    : input.current;
  const fallbackEntry = manifest
    ? FALLBACK_BY_SOURCE[manifest.modelCatalogSource](input, current)
    : { available: current ? [current] : [], hasCatalogFallback: false };
  let raw = input.runtimeAvailable.length ? [...input.runtimeAvailable] : fallbackEntry.available;

  // omp 运行时扩展 provider 并入（与 ModelPicker 原逻辑一致）。
  let hasRuntimeExtension = false;
  if (engineSharesOmpRuntimeCatalog(input.engine)) {
    const runtimeSlugs = (input.ompCatalog?.models ?? [])
      .filter((m) => (OMP_RUNTIME_PROVIDERS as readonly string[]).includes(m.provider.toLowerCase()))
      .map((m) => m.slug);
    if (runtimeSlugs.length) {
      hasRuntimeExtension = true;
      const merged = pinCurrent(raw, current);
      for (const slug of runtimeSlugs) if (!merged.includes(slug)) merged.push(slug);
      raw = merged;
    }
  }

  // 运行时事件缓存可能仍是旧 variant 列表；按 canonical 目录折叠后去重，
  // 避免同一模型以 (Low/Medium/High) 多行残留。
  if (agyEngine && agySlugs.length) {
    raw = [...new Set(raw.map((id) => antigravityCanonicalModelId(id, agySlugs)))];
  }
  const hidden = agyEngine
    ? input.hidden.map((id) => antigravityCanonicalModelId(id, agySlugs))
    : input.hidden;
  const available = filterHiddenSlugs(raw, hidden, current);
  const catalogDefault =
    (input.engine
      ? engineModelDefault(input.engine, {
          snap: null,
          settings: input.settings ?? undefined,
          ompCatalog: input.ompCatalog ?? null,
          ocCatalog: input.opencodeCatalog ?? null,
          dshCatalog: input.dshCatalog ?? null,
          piModels: input.piModels,
          antigravityModels: input.antigravityModels,
          lang: input.settings?.language ?? 'zh',
        })
      : '') ||
    (manifest ? (DEFAULT_FALLBACKS[manifest.modelCatalogSource]?.(input) ?? '') : '');
  const active =
    current ||
    (catalogDefault && available.includes(catalogDefault) ? catalogDefault : '') ||
    available[0] ||
    '';
  // 只看候选的真实来源，不看过滤后的数量：静态目录即使只有一项（或经隐藏后只剩一项），
  // 也不是「等待运行时候选」；omp 静态目录刻意不参与此判定，因为它的可选集以运行时事件为准。
  const currentFallbackOnly =
    input.runtimeAvailable.length === 0 && !fallbackEntry.hasCatalogFallback && !hasRuntimeExtension;
  return { current, available, active, currentFallbackOnly };
}
