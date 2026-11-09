/**
 * modelPickerFallback — 模型选择器与 Ctrl+M 快捷键共用的「可用模型 slug」解析。
 *
 * 真源顺序与 ModelPicker 完全一致：runtime `models.available` → 引擎目录
 * （codex/omp/opencode/Pi 一次性探针目录）→ current 兜底；omp 运行时扩展
 * provider 再并入。快捷键不得复制第二份目录逻辑（R2 P2）。
 *
 * 用 Record 表而非 engine 字面量比较（契约 311/450），新增引擎只登记一张表。
 */

import type { EngineId, OmpCatalog, OpencodeCatalog, PiConfigModelView, QoderCatalogModelView } from '@shared/types';
import { antigravityCanonicalModelId, type AntigravityCatalogModelView } from '@shared/antigravity';
import { OMP_RUNTIME_PROVIDERS } from '@shared/types';
import { filterHiddenSlugs, withCurrent } from '@shared/modelCatalog';

import { needsPiCatalog } from '../store/piCatalogLoader';
import { needsAntigravityCatalog } from '../store/antigravityCatalogLoader';
import { needsQoderCatalog } from '../store/qoderCatalogLoader';

export { hiddenModelSlugs } from '@shared/modelCatalog';

export interface ModelPickerFallbackInput {
  engine: EngineId | undefined;
  current: string;
  runtimeAvailable: readonly string[];
  codexSlugs: readonly string[];
  ompCatalog: OmpCatalog | null | undefined;
  opencodeCatalog: OpencodeCatalog | null | undefined;
  piModels: readonly PiConfigModelView[];
  antigravityModels: readonly AntigravityCatalogModelView[];
  qoderModels: readonly QoderCatalogModelView[];
  hidden: readonly string[];
}

interface Slugs {
  current: string;
  codexSlugs: readonly string[];
  ompSlugs: readonly string[];
  ocSlugs: readonly string[];
  piSlugs: readonly string[];
  antigravitySlugs: readonly string[];
  qoderSlugs: readonly string[];
}

type FallbackFn = (input: ModelPickerFallbackInput, slugs: Slugs) => string[];

/** 当前值并入候选（共享 `withCurrent`：无哨兵 → 插首位；已在列表 → 同一序列）。
 *  **只在需要补 current 的引擎分支调用** —— codex/pi 的现状是「有目录就完全以目录为准」，
 *  不能顺手补；omp 只出 current（空列表 + 当前值 = 单条）。 */
function pinCurrent(slugs: readonly string[], current: string): string[] {
  return withCurrent(
    slugs.map((value) => ({ value, label: value })),
    current,
    (value) => ({ value, label: value }),
  ).map((o) => o.value);
}

const FALLBACKS: Partial<Record<EngineId, FallbackFn>> = {
  codex: (input, s) => (s.codexSlugs.length ? [...s.codexSlugs] : s.current ? [s.current] : []),
  // omp 模型值域未到前不展示目录全量（目录 ≠ 会话可用集）。
  omp: (_input, s) => pinCurrent([], s.current),
  opencode: (_input, s) => pinCurrent(s.ocSlugs, s.current),
  pi: (_input, s) =>
    s.piSlugs.length ? [...s.piSlugs] : s.current ? [s.current] : [],
  antigravity: (_input, s) =>
    s.antigravitySlugs.length ? [...s.antigravitySlugs] : s.current ? [s.current] : [],
  qoder: (_input, s) =>
    s.qoderSlugs.length ? [...s.qoderSlugs] : s.current ? [s.current] : [],
};

/** 需要并入运行时 provider 的引擎（omp 的 codebuddy 等扩展模型）。 */
const RUNTIME_PROVIDER_ENGINES: Partial<Record<EngineId, true>> = { omp: true };

/** 引擎 → 目录 slug 投影（Record 表避免 engine 字面量比较）。 */
const OMP_SLUG_GETTERS: Partial<Record<EngineId, (catalog: OmpCatalog | null | undefined) => string[]>> = {
  omp: (catalog) => (catalog?.models ?? []).map((m) => m.slug),
};
const OC_SLUG_GETTERS: Partial<Record<EngineId, (catalog: OpencodeCatalog | null | undefined) => string[]>> = {
  opencode: (catalog) => (catalog?.models ?? []).map((m) => m.slug),
};

export function modelPickerFallback(input: ModelPickerFallbackInput): {
  current: string;
  available: string[];
} {
  const agyEngine = needsAntigravityCatalog(input.engine);
  const agySlugs = agyEngine ? input.antigravityModels.map((m) => m.slug) : [];
  // 旧会话 modelId 可能带 `-high` 后缀；目录现在是 canonical 基名，先归一再比对。
  const current = agyEngine
    ? antigravityCanonicalModelId(input.current, agySlugs)
    : input.current;
  const ompSlugs = input.engine ? OMP_SLUG_GETTERS[input.engine]?.(input.ompCatalog) ?? [] : [];
  const ocSlugs = input.engine ? OC_SLUG_GETTERS[input.engine]?.(input.opencodeCatalog) ?? [] : [];
  const slugs: Slugs = {
    current,
    codexSlugs: input.codexSlugs,
    ompSlugs,
    ocSlugs,
    piSlugs: needsPiCatalog(input.engine) ? input.piModels.map((m) => m.slug) : [],
    antigravitySlugs: needsAntigravityCatalog(input.engine) ? input.antigravityModels.map((m) => m.slug) : [],
    qoderSlugs: needsQoderCatalog(input.engine) ? input.qoderModels.map((m) => m.slug) : [],
  };
  const fallback = input.engine ? FALLBACKS[input.engine] : undefined;
  let raw = input.runtimeAvailable.length
    ? [...input.runtimeAvailable]
    : fallback
      ? fallback(input, slugs)
      : current
        ? [current]
        : [];

  // omp 运行时扩展 provider 并入（与 ModelPicker 原逻辑一致）。
  if (input.engine && RUNTIME_PROVIDER_ENGINES[input.engine]) {
    const runtimeSlugs = (input.ompCatalog?.models ?? [])
      .filter((m) => (OMP_RUNTIME_PROVIDERS as readonly string[]).includes(m.provider.toLowerCase()))
      .map((m) => m.slug);
    if (runtimeSlugs.length) {
      const merged = current && !raw.includes(current) ? [current, ...raw] : [...raw];
      for (const slug of runtimeSlugs) if (!merged.includes(slug)) merged.push(slug);
      raw = merged;
    }
  }

  // 运行时事件缓存可能仍是旧 variant 列表；按 canonical 目录折叠后去重，
  // 避免同一模型以 (Low/Medium/High) 多行残留。
  if (agyEngine && agySlugs.length) {
    raw = [...new Set(raw.map((id) => antigravityCanonicalModelId(id, agySlugs)))];
  }
  const available = filterHiddenSlugs(raw, input.hidden, current);
  return { current, available };
}
