import { useMemo, useState } from 'react';
import { ChevronRight, Eye, EyeOff, Search } from 'lucide-react';
import { fmtCtxWindow } from '@shared/format';
import {
  filterModelOptions,
  groupModelOptions,
  modelVisibilitySpec,
  restoreHiddenVisibilityRows,
  type WireVisibilityRow,
} from '@shared/modelCatalog';
import {
  hiddenModelsDeltaForToggle,
  hiddenModelsDeltaWrite,
  type HiddenModelsDelta,
} from '@shared/remote';
import { engineDisplayLabel, type EngineId } from '@shared/types';
import { canonicalizeEngineModelIds, canonicalModelAliases } from '@shared/engineModelCatalog';
import { engineManifest, type EngineModelCatalogSource } from '@shared/engines';
import { useEngineCatalogLoading } from '../hooks/useEngineCatalogLoading';
import { useEngineCatalogs } from '../hooks/useEngineCatalogs';
import { useT } from '../i18n';
import { useChatStore, type ChatState } from '../store/chatStore';
import { ModelLoadingRow } from './ModelLoadingRow';

export type VisibilityRow = WireVisibilityRow;

type CatalogMeta = {
  error: (s: ChatState) => string | undefined;
  retry: (s: ChatState) => (force?: boolean) => Promise<unknown>;
};

const CATALOG_META_BY_SOURCE: Record<EngineModelCatalogSource, CatalogMeta | undefined> = {
  'codex-config': undefined,
  'claude-aliases': undefined,
  'kimi-catalog': { error: (s) => s.kimiCatalogError, retry: (s) => s.loadKimiCatalog },
  'dsh-catalog': { error: (s) => s.dshCatalog?.error, retry: (s) => s.loadDshCatalog },
  'opencode-catalog': { error: (s) => s.opencodeCatalog?.error, retry: (s) => s.loadOpencodeCatalog },
  'omp-catalog': { error: (s) => s.ompCatalog?.error, retry: (s) => s.loadOmpCatalog },
  'pi-probe': { error: (s) => s.piCatalogError, retry: (s) => s.loadPiCatalog },
  'antigravity-probe': { error: (s) => s.antigravityCatalogError, retry: (s) => s.loadAntigravityCatalog },
};

/** 各引擎子页唯一的模型展示管理入口；目录、字段与增量写均走共享真源。 */
export function EngineModelVisibility({ engine }: { engine: EngineId }): JSX.Element | null {
  const t = useT();
  const spec = modelVisibilitySpec(engine);
  const hiddenList = useChatStore((s) => (spec ? s.settings?.[spec.field] : undefined));
  const saveSettings = useChatStore((s) => s.saveSettings);
  const catalogSource = engineManifest(engine)?.modelCatalogSource;
  const catalogMeta = catalogSource ? CATALOG_META_BY_SOURCE[catalogSource] : undefined;
  const catalogError = useChatStore((s) => catalogMeta?.error(s));
  const retryFn = useChatStore((s) => catalogMeta?.retry(s));
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const catalogLoading = useEngineCatalogLoading(engine, { scope: 'pool' });
  const retryCatalog = (): void => {
    void Promise.allSettled([
      ...(retryFn ? [retryFn(true)] : []),
      refreshEngineConfigsTracked(true),
    ]);
  };
  const engineScope = useMemo(() => [engine] as const, [engine]);
  const { visibilityRows, snap } = useEngineCatalogs(false, engineScope);
  const rows = useMemo(() => visibilityRows(engine), [engine, visibilityRows]);
  const snapshotEntry = snap?.[engine] as { error?: string; probeState?: string; catalogProbeState?: string } | undefined;
  const snapshotError = snapshotEntry?.error;
  const catalogChecking = !snapshotError
    && (snapshotEntry?.probeState === 'unknown' || snapshotEntry?.catalogProbeState === 'unknown');
  const effectiveCatalogError = snapshotError ?? catalogError;
  const effectiveCatalogLoading = catalogLoading || (catalogChecking && !effectiveCatalogError);
  const canonicalHiddenList = useMemo(
    () => hiddenList === undefined ? undefined : canonicalizeEngineModelIds(engine, hiddenList, rows.map((row) => row.slug)),
    [engine, hiddenList, rows],
  );
  const managementRows = useMemo<VisibilityRow[]>(
    () => restoreHiddenVisibilityRows(rows, canonicalHiddenList),
    [rows, canonicalHiddenList],
  );
  if (!spec) return null;
  if (managementRows.length === 0 && (!effectiveCatalogLoading && !effectiveCatalogError)) {
    return (
      <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
        <div className="mb-2 text-ui font-semibold text-ink">{t('mvTitle')}</div>
        <div className="text-[12px] text-ink-faint">{t('mvEmpty')}</div>
      </div>
    );
  }
  if (managementRows.length === 0) {
    return (
      <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
        <div className="mb-2 text-ui font-semibold text-ink">{t('mvTitle')}</div>
        {effectiveCatalogLoading && !effectiveCatalogError ? (
          <div className="flex items-center justify-between gap-3">
            <ModelLoadingRow variant="list" className="!px-0" />
            <button
              type="button"
              disabled={catalogLoading}
              onClick={retryCatalog}
              className="shrink-0 rounded-md px-2 py-1 text-[12px] text-accent transition hover:bg-bg-hover disabled:opacity-50"
            >
              {t('retry')}
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3 text-[12px] text-ink-faint">
            <span>{t('mvLoadFailed')}</span>
            <button
              type="button"
              disabled={catalogLoading}
              onClick={retryCatalog}
              className="shrink-0 rounded-md px-2 py-1 text-accent transition hover:bg-bg-hover disabled:opacity-50"
            >
              {t('retry')}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      {effectiveCatalogLoading && !effectiveCatalogError && (
        <div className="mb-2 flex items-center justify-between gap-3">
          <ModelLoadingRow variant="list" className="!px-0" />
          <button
            type="button"
            disabled={catalogLoading}
            onClick={retryCatalog}
            className="shrink-0 rounded-md px-2 py-1 text-[12px] text-accent transition hover:bg-bg-hover disabled:opacity-50"
          >
            {t('retry')}
          </button>
        </div>
      )}
      {effectiveCatalogError && (
        <div className="mb-2 flex items-center justify-between gap-3 text-[12px] text-warn">
          <span>{t('mvLoadFailed')}</span>
          <button
            type="button"
            disabled={catalogLoading}
            onClick={retryCatalog}
            className="shrink-0 rounded-md px-2 py-1 text-accent transition hover:bg-bg-hover disabled:opacity-50"
          >
            {t('retry')}
          </button>
        </div>
      )}
      <ModelVisibility
        rows={managementRows}
        hiddenList={canonicalHiddenList}
        hint={t('mvHint')}
        groupFallbackLabel={engineDisplayLabel(engine)}
        onPersist={(delta) => {
          const remove = delta.remove?.flatMap((slug) => canonicalModelAliases(engine, slug, hiddenList ?? [], rows.map((row) => row.slug)));
          void saveSettings(hiddenModelsDeltaWrite(spec.deltaField, { ...delta, ...(remove ? { remove } : {}) }));
        }}
      />
    </div>
  );
}

/** 模型展示管理 — provider 可折叠分组，每行一个眼睛开关（隐藏行半透明
 *  保留在列表里可随时恢复），搭配 provider 级批量隐藏/显示与搜索过滤。
 *  黑名单经 onPersist 即时写回 settings（即时保存，不依赖底部保存按钮）。
 *
 *  `onPersist` 收的是**增量**（`{add,remove}`）而非整表：见 `persist()` 的注释
 *  —— 整表写入会替用户没看过的 slug 做断言，并把本地残缺目录的派生清理夹带出去。
 *
 *  导出以便单测直接钉住写入语义（`SettingsView.modelVisibility.test.tsx`）：
 *  该性质（不夹带派生元素）是**静默丢数据**级的，必须在组件层可测。 */
export function ModelVisibility({
  rows,
  hiddenList,
  hint,
  groupFallbackLabel,
  onPersist,
}: {
  rows: VisibilityRow[];
  hiddenList: string[] | undefined;
  hint: string;
  groupFallbackLabel?: string;
  onPersist: (delta: HiddenModelsDelta) => void;
}): JSX.Element {
  const t = useT();
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const hidden = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
  const q = query.trim().toLowerCase();
  const optionRows = useMemo(
    () => rows.map((m) => ({
      ...m,
      value: m.slug,
      group: m.providerID,
      groupLabel: m.providerName || groupFallbackLabel || m.providerID,
    })),
    [rows, groupFallbackLabel],
  );
  const groups = useMemo(
    () => groupModelOptions(optionRows)
      .map((group) => ({
        ...group,
        allItems: group.items,
        items: filterModelOptions(group.items, query),
      }))
      .filter((group) => group.items.length > 0),
    [optionRows, query],
  );

  const persist = (delta: HiddenModelsDelta): void => {
    // 本地目录可能残缺；不得夹带清理整表，未触碰的 slug 由主进程权威值保留。
    onPersist(delta);
  };
  const toggleOne = (slug: string): void => {
    persist(hiddenModelsDeltaForToggle(slug, hidden.has(slug)));
  };
  const setProvider = (models: VisibilityRow[], hide: boolean): void => {
    const slugs = models.map((m) => m.slug);
    if (!slugs.length) return;
    persist(hide ? { add: slugs } : { remove: slugs });
  };
  const toggleExpand = (providerID: string): void => {
    const next = new Set(expanded);
    if (next.has(providerID)) next.delete(providerID);
    else next.add(providerID);
    setExpanded(next);
  };

  const visibleTotal = rows.filter((m) => !hidden.has(m.slug)).length;

  return (
    <div className="pt-2">
      <div className="mb-2 flex items-center gap-2.5">
        <span className="text-ui font-semibold text-ink">{t('mvTitle')}</span>
        <span className="rounded-md bg-bg-panel px-2 py-0.5 text-[11px] text-ink-faint">
          {t('mvShown', { a: visibleTotal, b: rows.length })}
        </span>
        <span className="flex-1" />
        <div className="flex items-center gap-2 rounded-lg border border-line bg-bg-input px-2.5 py-1.5">
          <Search size={13} className="shrink-0 text-ink-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('ocSearchModel')}
            className="w-44 bg-transparent text-ui outline-none placeholder:text-ink-faint"
          />
        </div>
      </div>
      <div className="mb-2 text-[12px] leading-5 text-ink-faint">{hint}</div>
      <div className="overflow-hidden rounded-lg border border-line bg-bg-input">
        {groups.map((g, i) => {
          const providerID = g.group;
          const open = !!q || expanded.has(providerID);
          const shown = g.allItems.filter((m) => !hidden.has(m.slug)).length;
          return (
            <div key={providerID} className={i > 0 ? 'border-t border-line' : ''}>
              <div
                className="group flex cursor-pointer select-none items-center gap-2 px-3 py-2.5 transition hover:bg-bg-hover"
                onClick={() => toggleExpand(providerID)}
              >
                <ChevronRight size={14} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
                <span className="min-w-0 truncate text-ui font-medium">{g.groupLabel}</span>
                <span className={`text-[11.5px] ${shown === 0 ? 'text-warn' : 'text-ink-faint'}`}>
                  {shown}/{g.allItems.length}
                </span>
                <span className="flex-1" />
                <div className="flex items-center gap-1 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setProvider(g.allItems, true);
                    }}
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft transition hover:bg-bg-active hover:text-ink focus-visible:opacity-100"
                  >
                    {t('mvHideAll')}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setProvider(g.allItems, false);
                    }}
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft transition hover:bg-bg-active hover:text-ink focus-visible:opacity-100"
                  >
                    {t('mvShowAll')}
                  </button>
                </div>
              </div>
              {open && (
                <div className="pb-1.5">
                  {g.items.map((m) => {
                    const off = hidden.has(m.slug);
                    return (
                      <div
                        key={m.slug}
                        role="button"
                        tabIndex={0}
                        className={`group flex cursor-pointer items-center gap-2.5 py-2 pl-9 pr-3 transition hover:bg-bg-hover ${off ? 'opacity-45' : ''}`}
                        onClick={() => toggleOne(m.slug)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            toggleOne(m.slug);
                          }
                        }}
                        title={m.slug}
                      >
                        <span className="min-w-0 flex-1 truncate text-ui">{m.label}</span>
                        {m.contextWindow ? (
                          <span className="shrink-0 text-[11px] text-ink-faint">{fmtCtxWindow(m.contextWindow)}</span>
                        ) : null}
                        <span
                          className={`shrink-0 rounded p-1 transition ${off ? 'text-ink-soft' : 'text-ink-faint/50 group-hover:text-ink-soft'}`}
                          title={off ? t('mvShowModel') : t('mvHideModel')}
                        >
                          {off ? <EyeOff size={15} /> : <Eye size={15} />}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {groups.length === 0 && <div className="px-3 py-2.5 text-[12px] text-ink-faint">{t('ocNoMatch')}</div>}
      </div>
    </div>
  );
}
