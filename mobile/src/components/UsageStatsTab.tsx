/**
 * UsageStatsTab — 手机端用量统计页（首页「用量」tab）。
 *
 * 与桌面 UsageView 对齐的核心统计：引擎筛选 + 时间范围预设 + 汇总卡 +
 * 分模型明细 + 自绘 SVG 趋势图。数据通过远程 RPC `usage.stats` 从桌面主进程获取。
 */

import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpDown, ArrowUpFromLine, Coins, LayoutGrid, MessageCircle, RefreshCw, Sparkles, Zap } from 'lucide-react';

import type { ModelUsageRow, OmpAccountQuota, OmpQuota, OmpQuotaWindow, ProviderQuotaInfo, UsageStatsResult } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useEnterLeave } from '../hooks/useEnterLeave';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { haptics } from '../services/haptics';
import { BrandSpinner } from './BrandSpinner';
import { BrandHero } from './BrandHero';
import { EngineIcon } from './EngineIcon';
import {
  antigravityAccountPoolToOmpQuota,
  antigravityQuotaTone,
  antigravityVisibleAccounts,
  type AntigravityAccountPoolSnapshot,
  type AntigravityQuotaTone,
} from '@shared/antigravity';
import { countdown, fmtCost, fmtInt, fmtShort } from '@shared/format';
import { formatTrendTickLabel, sameDay } from '@shared/dates';
import { engineDisplayLabel, filterKnownEngineIds } from '@shared/types';
import { COLOR_CACHE, COLOR_INPUT, COLOR_OUTPUT, COLOR_REQ, fmtAxis, niceCeil, smoothPath } from '@shared/usageChart';
import { useT, useI18nStore, type MobileMsgKey } from '../i18n';

/** 引擎显示名 —— 单一真源是 `@shared/types` 的 `engineDisplayLabel`
 *  （别名安全：宿主仍是旧版时 `omp-rpc` 也显示为「Oh My Pi」）。 */

export type ModelSortKey = 'cost' | 'requests' | 'fresh' | 'input' | 'output' | 'cacheRate' | 'model';

export interface ModelSortState {
  key: ModelSortKey;
  dir: 'asc' | 'desc';
}

const SORT_STORAGE_KEY = 'cs_mobile_usage_model_sort';
const VALID_SORT_KEYS: ModelSortKey[] = ['cost', 'requests', 'fresh', 'input', 'output', 'cacheRate', 'model'];

export function loadSavedModelSort(): ModelSortState {
  try {
    const raw = localStorage.getItem(SORT_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        VALID_SORT_KEYS.includes(parsed.key) &&
        (parsed.dir === 'asc' || parsed.dir === 'desc')
      ) {
        return { key: parsed.key, dir: parsed.dir };
      }
    }
  } catch {
    // ignore
  }
  return { key: 'requests', dir: 'desc' };
}

export function saveModelSort(sort: ModelSortState): void {
  try {
    localStorage.setItem(SORT_STORAGE_KEY, JSON.stringify(sort));
  } catch {
    // ignore
  }
}

const SORT_OPTIONS: Array<{ key: ModelSortKey; labelKey: MobileMsgKey }> = [
  { key: 'cost', labelKey: 'usageSortCost' },
  { key: 'requests', labelKey: 'usageSortRequests' },
  { key: 'fresh', labelKey: 'usageSortFresh' },
  { key: 'input', labelKey: 'usageSortInput' },
  { key: 'output', labelKey: 'usageSortOutput' },
  { key: 'cacheRate', labelKey: 'usageSortCacheRate' },
  { key: 'model', labelKey: 'usageSortModel' },
];

interface ModelSortMenuProps {
  open: boolean;
  current: ModelSortState;
  anchorRect: DOMRect | null;
  onSelect: (sort: ModelSortState) => void;
  onClose: () => void;
}

function ModelSortMenu({ open, current, anchorRect, onSelect, onClose }: ModelSortMenuProps): JSX.Element | null {
  const t = useT();
  const { mounted, leaving } = useEnterLeave(open, 160);

  useBackIntercept(open, onClose, { modal: 'model-sort-menu' });

  useEffect(() => {
    if (!open) return;
    const handleScroll = (): void => onClose();
    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    window.addEventListener('resize', handleScroll);
    return () => {
      window.removeEventListener('scroll', handleScroll, { capture: true });
      window.removeEventListener('resize', handleScroll);
    };
  }, [open, onClose]);

  if (!mounted || !anchorRect) return null;

  const width = 176;
  const top = anchorRect.bottom + 6;
  const right = Math.max(16, window.innerWidth - anchorRect.right);

  return createPortal(
    <div
      className="fixed inset-0 z-50 select-none"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onTouchStart={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className={`absolute z-50 flex flex-col overflow-hidden rounded-2xl border border-line p-1 shadow-2xl backdrop-blur-xl transition-transform ${
          leaving ? 'pop-out' : 'pop-in'
        }`}
        style={{
          top: `${top}px`,
          right: `${right}px`,
          width: `${width}px`,
          background: 'color-mix(in srgb, var(--bg-panel) 94%, var(--bg) 6%)',
          transformOrigin: 'top right',
          pointerEvents: leaving ? 'none' : undefined,
        }}
        onClick={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
      >
        {SORT_OPTIONS.map((opt) => {
          const active = current.key === opt.key;
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => {
                haptics.selection();
                if (active) {
                  onSelect({ key: opt.key, dir: current.dir === 'asc' ? 'desc' : 'asc' });
                } else {
                  onSelect({ key: opt.key, dir: opt.key === 'model' ? 'asc' : 'desc' });
                }
                onClose();
              }}
              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-[12px] font-medium transition active:scale-[0.98] ${
                active
                  ? 'bg-[var(--bg-active)] text-[var(--ink)]'
                  : 'text-[var(--ink-soft)] hover:bg-[var(--bg-hover)] active:bg-[var(--bg-hover)]'
              }`}
            >
              <span>{t(opt.labelKey)}</span>
              {active && (
                <span className="flex items-center gap-0.5 text-[10.5px] font-semibold" style={{ color: 'var(--accent)' }}>
                  <span>{current.dir === 'asc' ? t('usageSortAsc') : t('usageSortDesc')}</span>
                  {current.dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}

const DAY_MS = 86_400_000;
const REFRESH_MS = 30_000;

type RangePreset = 'today' | '1d' | '7d' | '14d' | '30d';

const RANGE_LABELS: Record<RangePreset, { zh: string; en: string }> = {
  today: { zh: '今日', en: 'Today' },
  '1d': { zh: '近1天', en: '24h' },
  '7d': { zh: '近7天', en: '7d' },
  '14d': { zh: '近14天', en: '14d' },
  '30d': { zh: '近30天', en: '30d' },
};
const RANGE_IDS: RangePreset[] = ['today', '1d', '7d', '14d', '30d'];

function dayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function resolveRange(preset: RangePreset, now = Date.now()): { start: number; end: number } {
  switch (preset) {
    case 'today':
      return { start: dayStart(now), end: now };
    case '1d':
      return { start: now - DAY_MS, end: now };
    case '7d':
      return { start: dayStart(now - 6 * DAY_MS), end: now };
    case '14d':
      return { start: dayStart(now - 13 * DAY_MS), end: now };
    case '30d':
      return { start: dayStart(now - 29 * DAY_MS), end: now };
  }
}

export default function UsageStatsTab(): JSX.Element {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const connState = useRemoteStore((s) => s.connState);
  // 移动端 UI 语言的唯一权威源是 i18n store（`t()` 与设置页 `setLocale` 同源）。
  // 此前这里读 `settings.language`（= 桌面端语言投影），会让本页数字格式化与
  // `t()` 文案分叉；而下面 19 处标签又用 `getState().locale` 非响应式读取，
  // 语言切换时该页不重渲染、标签停旧语言。统一为响应式读取本机 locale。
  const lang = useI18nStore((s) => s.locale);
  const currency = settings?.displayCurrency ?? 'usd';
  const cnyRate = settings?.cnyRate ?? 7.2;
  // 「自动合并」开关（桌面 SSOT 投影，手机只读）：进 load 依赖，否则 chip 已翻转
  // 而数据行要等 30s 轮询才重算，二者矛盾。
  const usageGroupingEnabled = settings?.usageGrouping?.enabled === true;
  // 口径说明只在点击 chip 后出现（用户裁决 2026-10-26：卡头常驻提示会挤占标题行）。
  const [groupingTipOpen, setGroupingTipOpen] = useState(false);
  const groupingChipRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!groupingTipOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (!groupingChipRef.current?.contains(e.target as Node)) setGroupingTipOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [groupingTipOpen]);
  // 筛选条只认当前在册引擎：旧桌面宿主仍会在 engineOrder 里投影已退役 id，
  // 直接渲染会得到「空白图标 + 原始 id」的幽灵筛选项（字形与展示名已同批退役）。
  const engines = useMemo(() => filterKnownEngineIds(settings?.engineOrder ?? []), [settings?.engineOrder]);
  const antigravityEnabled = engines.includes('antigravity');
  const [engine, setEngine] = useState<string>('all');
  const [range, setRange] = useState<RangePreset>('today');
  const [data, setData] = useState<UsageStatsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [quotas, setQuotas] = useState<ProviderQuotaInfo[] | undefined>(undefined);
  const [omp, setOmp] = useState<OmpQuota | undefined>(undefined);
  const [antigravityPool, setAntigravityPool] = useState<AntigravityAccountPoolSnapshot | undefined>(undefined);
  const [antigravityRefreshing, setAntigravityRefreshing] = useState(false);
  const [antigravityError, setAntigravityError] = useState<string | undefined>(undefined);
  const [sort, setSort] = useState<ModelSortState>(() => loadSavedModelSort());
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortBtnRef = useRef<HTMLButtonElement | null>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);

  const handleOpenSortMenu = (): void => {
    if (sortBtnRef.current) {
      setAnchorRect(sortBtnRef.current.getBoundingClientRect());
    }
    haptics.impact('light');
    setSortMenuOpen(true);
  };

  const handleSortSelect = (newSort: ModelSortState): void => {
    setSort(newSort);
    saveModelSort(newSort);
  };
  const load = useCallback(async (): Promise<void> => {
    const { start, end } = resolveRange(range);
    setLoading(true);
    try {
      const result = await client.call<UsageStatsResult>('usage.stats', {
        startTs: start,
        endTs: end,
        engine: engine === 'all' ? undefined : engine,
      });
      setData(result);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [engine, range, usageGroupingEnabled]);

  const loadQuotas = useCallback((): void => {
    void client
      .call<ProviderQuotaInfo[]>('usage.providerQuota', {}, 20_000)
      .then(setQuotas)
      .catch(() => setQuotas([]));
    void client
      .call<OmpQuota>('usage.ompQuota', {}, 20_000)
      .then(setOmp)
      .catch(() => setOmp({ ok: false, accounts: [], queriedAt: Date.now() }));
  }, []);

  // Antigravity 账号池走独立的 `antigravity.accounts`：与统计/其他套餐余量互不牵连。
  // 失败只记错误、不清空已拿到的快照（刷新期间不闪空）。
  const loadAntigravity = useCallback((refresh: boolean): void => {
    if (!antigravityEnabled || connState !== 'ready') return;
    setAntigravityRefreshing(true);
    setAntigravityError(undefined);
    void client
      .call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh }, 60_000)
      .then((snapshot) => setAntigravityPool(snapshot))
      .catch((cause: unknown) => setAntigravityError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setAntigravityRefreshing(false));
  }, [antigravityEnabled, connState]);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(id);
  }, [load]);

  useEffect(() => {
    loadQuotas();
  }, [loadQuotas]);

  useEffect(() => {
    loadAntigravity(false);
  }, [loadAntigravity]);

  // 首屏快照带 `refreshing` 时后台仍在逐个账号查 /usage：轮询拿更新，
  // 账号卡先显示、额度后补齐，不阻塞统计/其他套餐余量。
  useEffect(() => {
    if (!antigravityPool?.refreshing || !antigravityEnabled || connState !== 'ready') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void client
        .call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh: false }, 60_000)
        .then((snapshot) => {
          if (!cancelled) setAntigravityPool(snapshot);
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [antigravityPool, antigravityEnabled, connState]);

  const totals = data?.totals;
  const freshInput = Math.max(0, (totals?.inputTokens ?? 0) - (totals?.cachedTokens ?? 0));
  const hitRate = totals && totals.inputTokens > 0 ? totals.cachedTokens / totals.inputTokens : 0;
  const hitPercent = Math.max(0, Math.min(100, hitRate * 100));

  const sortedByModel = useMemo(() => {
    if (!data?.byModel) return [];
    const pick = (mb: ModelUsageRow): number | string => {
      switch (sort.key) {
        case 'model':
          return mb.model || (lang === 'zh' ? '默认模型' : 'Default Model');
        case 'requests':
          return mb.requests;
        case 'input':
          return mb.inputTokens;
        case 'fresh':
          return Math.max(0, mb.inputTokens - mb.cachedTokens);
        case 'output':
          return mb.outputTokens;
        case 'cacheRate':
          return mb.inputTokens > 0 ? mb.cachedTokens / mb.inputTokens : 0;
        case 'cost':
          return mb.costUsd;
      }
    };
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...data.byModel].sort((a, b) => {
      const av = pick(a);
      const bv = pick(b);
      if (typeof av === 'string') {
        return dir * av.localeCompare(bv as string, lang === 'zh' ? 'zh-Hans-CN' : 'en', { numeric: true, sensitivity: 'base' });
      }
      return dir * ((av as number) - (bv as number));
    });
  }, [data?.byModel, sort, lang]);
  const antigravitySlotLabel = (slot: number): string =>
    antigravityPool?.multiAccountSupported === false ? t('antigravityDefaultAccount') : t('antigravityAccountN', { n: slot });
  const antigravityQuota = useMemo(
    () =>
      antigravityPool
        ? antigravityAccountPoolToOmpQuota(antigravityPool, {
            slotLabel: (slot) => (antigravityPool.multiAccountSupported === false ? t('antigravityDefaultAccount') : t('antigravityAccountN', { n: slot })),
          })
        : undefined,
    [antigravityPool, t],
  );
  // 有真实 quota 的账号才出卡；初次失败且没有快照时仍给一张带错误信息的卡，而不是静默消失。
  const antigravityAccountErrors = antigravityVisibleAccounts(antigravityPool).filter(
    (account) => account.error && (account.status === 'error' || account.quota !== undefined),
  );
  const showAntigravity = (antigravityQuota?.accounts.length ?? 0) > 0 || antigravityError !== undefined || antigravityAccountErrors.length > 0;
  const chipCls = (on: boolean): React.CSSProperties => ({
    border: `1px solid ${on ? 'var(--accent)' : 'var(--line)'}`,
    background: on ? 'var(--accent-soft)' : 'var(--bg-input)',
    color: on ? 'var(--accent)' : 'var(--ink-soft)',
  });

  return (
    <div className="space-y-3 pb-4">
      {/* 筛选：引擎 + 时间范围 */}
      <div className="space-y-2">
        <div className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 py-0.5">
          <button
            onClick={() => {
              haptics.selection();
              setEngine('all');
            }}
            className={`flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg text-[11.5px] font-medium transition-all duration-200 ${
              engine === 'all' ? 'px-2.5' : 'w-8 px-0'
            }`}
            style={chipCls(engine === 'all')}
            title={t('filterAll')}
            aria-label={t('filterAll')}
          >
            <LayoutGrid size={13} className="shrink-0" />
            {engine === 'all' && <span>{t('filterAll')}</span>}
          </button>
          {engines.map((e) => {
            const active = engine === e;
            const label = engineDisplayLabel(e);
            return (
              <button
                key={e}
                onClick={() => {
                  haptics.selection();
                  setEngine(e);
                }}
                className={`flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg text-[11.5px] font-medium transition-all duration-200 ${
                  active ? 'px-2.5' : 'w-8 px-0'
                }`}
                style={chipCls(active)}
                title={label}
                aria-label={label}
              >
                <EngineIcon engine={e} size={13} className="shrink-0" />
                {active && <span className="truncate">{label}</span>}
              </button>
            );
          })}
        </div>
        <div className="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 py-0.5">
          {RANGE_IDS.map((r) => (
            <button
              key={r}
              onClick={() => setRange(r)}
              className="rounded-lg px-2.5 py-1 text-[12px] font-medium transition"
              style={{
                background: range === r ? 'var(--accent-soft)' : 'var(--bg-panel)',
                color: range === r ? 'var(--accent)' : 'var(--ink-soft)',
              }}
            >
              {RANGE_LABELS[r][lang === 'zh' ? 'zh' : 'en']}
            </button>
          ))}
        </div>
      </div>

      {/* 刷新/错误状态 */}
      <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--ink-faint)' }}>
        <span>
          {connState !== 'ready'
            ? (lang === 'zh' ? '连接桌面中…' : 'Connecting to desktop…')
            : error
              ? (lang === 'zh' ? '统计加载失败，点刷新重试' : 'Load failed, tap refresh')
              : data
                ? `${engine === 'all' ? (lang === 'zh' ? '全部引擎' : 'All engines') : engineDisplayLabel(engine)} · ${RANGE_LABELS[range][lang === 'zh' ? 'zh' : 'en']} ${lang === 'zh' ? '用量' : 'Usage'}`
                : ' '}
        </span>
        <button
          onClick={() => void load()}
          disabled={loading || connState !== 'ready'}
          className="flex items-center gap-1 rounded-md px-1.5 py-1 transition disabled:opacity-40"
          style={{ color: 'var(--ink-soft)' }}
        >
          {loading ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={12} />}
          {lang === 'zh' ? '刷新' : 'Refresh'}
        </button>
      </div>

      {!data && loading ? (
        <div className="flex flex-col items-center gap-3 py-16">
          <div className="hero-in">
            <BrandHero size={56} />
          </div>
          <span className="hero-in text-[12px]" style={{ color: 'var(--ink-faint)', animationDelay: '120ms' }}>
            {lang === 'zh' ? '正在加载用量统计…' : 'Loading usage statistics…'}
          </span>
        </div>
      ) : data ? (
        <>
          {/* 汇总卡 */}
          <div className="rounded-2xl border p-4" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
              <Zap size={13} style={{ color: 'var(--accent)' }} />
              {lang === 'zh' ? '总 Token' : 'Total Tokens'}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-[28px] font-semibold leading-none tabular-nums" style={{ color: 'var(--ink)' }}>
                {fmtInt(totals?.totalTokens ?? 0)}
              </span>
              {(totals?.totalTokens ?? 0) >= 10_000 && (
                <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                  ≈ {fmtShort(totals?.totalTokens ?? 0, lang)}
                </span>
              )}
            </div>
            <div className="mt-3 grid grid-cols-3 gap-2">
              <MiniStat icon={<MessageCircle size={13} />} label={lang === 'zh' ? '提问' : 'Questions'} value={fmtInt(totals?.questions ?? 0)} color="var(--accent)" />
              <MiniStat icon={<Activity size={13} />} label={lang === 'zh' ? '请求' : 'Requests'} value={fmtInt(totals?.requests ?? 0)} color="var(--info)" />
              <MiniStat icon={<Coins size={13} />} label={lang === 'zh' ? '费用' : 'Cost'} value={`${totals?.costPartial ? '≥ ' : ''}${fmtCost(totals?.costUsd ?? 0, currency, cnyRate)}`} color="var(--accent)" />
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <MiniStat icon={<ArrowUpFromLine size={12} />} label={lang === 'zh' ? '实际上行' : 'Input'} value={fmtShort(freshInput, lang)} color={COLOR_INPUT} />
              <MiniStat icon={<ArrowDownToLine size={12} />} label={lang === 'zh' ? '下行' : 'Output'} value={fmtShort(totals?.outputTokens ?? 0, lang)} color={COLOR_OUTPUT} />
              <MiniStat icon={<Sparkles size={12} />} label={lang === 'zh' ? '缓存读取' : 'Cached'} value={fmtShort(totals?.cachedTokens ?? 0, lang)} color={COLOR_CACHE} />
              <div className="rounded-xl border p-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}>
                <div className="flex items-center justify-between text-[10.5px]">
                  <span style={{ color: 'var(--ink-faint)' }}>{lang === 'zh' ? '缓存命中' : 'Cache Hit'}</span>
                  <span className="font-semibold tabular-nums" style={{ color: 'var(--ok)' }}>
                    {hitPercent.toFixed(hitPercent >= 99.95 ? 0 : 1)}%
                  </span>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full" style={{ background: 'var(--bg-active)' }}>
                  <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${hitPercent}%`, background: 'var(--ok)' }} />
                </div>
              </div>
            </div>
          </div>

          {/* 按模型 */}
          {sortedByModel.length > 0 && (
            <div className="rounded-2xl border p-4" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
              <div className="mb-2.5 flex items-center justify-between">
                <div className="flex min-w-0 items-center gap-1.5">
                  <h2 className="text-[13px] font-semibold leading-5 shrink-0" style={{ color: 'var(--ink)' }}>{t('usageByModel')}</h2>
                  {usageGroupingEnabled && (
                    <span className="relative shrink-0 inline-flex items-center">
                      <button
                        ref={groupingChipRef}
                        type="button"
                        aria-expanded={groupingTipOpen}
                        onClick={() => setGroupingTipOpen((v) => !v)}
                        className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] leading-4 transition active:scale-95"
                        style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
                      >
                        {t('usageAutoGrouped')}
                      </button>
                      {groupingTipOpen && (
                        <span
                          role="tooltip"
                          className="absolute left-0 top-full z-20 mt-1.5 block w-60 rounded-xl border p-2 text-[11px] leading-4 shadow-lg"
                          style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                        >
                          {t('usageAutoGroupedHint')}
                        </span>
                      )}
                    </span>
                  )}
                  {!usageGroupingEnabled && (
                    <span className="text-[10.5px] leading-5 truncate" style={{ color: 'var(--ink-faint)' }}>
                      {t('usageMergedByName')}
                    </span>
                  )}
                </div>
                <button
                  ref={sortBtnRef}
                  type="button"
                  onClick={handleOpenSortMenu}
                  aria-label={t('usageSort')}
                  className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-[var(--ink-soft)] transition active:scale-95 active:bg-[var(--bg-hover)]"
                >
                  <ArrowUpDown size={12} className="shrink-0 text-[var(--ink-faint)]" />
                  <span>{t('usageSort')}</span>
                </button>
              </div>
              <div className="space-y-1.5">
                {sortedByModel.map((m) => (
                  <ModelRow key={m.model || '__default__'} row={m} lang={lang} currency={currency} cnyRate={cnyRate} />
                ))}
              </div>
            </div>
          )}
          <ModelSortMenu
            open={sortMenuOpen}
            current={sort}
            anchorRect={anchorRect}
            onSelect={handleSortSelect}
            onClose={() => setSortMenuOpen(false)}
          />

          {/* 套餐余量 */}
          {quotas && quotas.length > 0 && (
            <div className="rounded-2xl border p-4" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
              <h2 className="mb-2 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{lang === 'zh' ? '套餐余量' : 'Quota'}</h2>
              <div className="space-y-1.5">
                {quotas.map((q) => (
                  <ProviderQuotaRow key={q.provider} q={q} lang={lang} />
                ))}
              </div>
            </div>
          )}

          {/* Oh My Pi 账号额度 */}
          {omp?.ok && omp.accounts.length > 0 && (
            <div className="rounded-2xl border p-4" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
              <h2 className="mb-2 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>Oh My Pi</h2>
              <div
                className="divide-y divide-[color-mix(in_srgb,var(--line)_45%,transparent)] overflow-hidden rounded-xl"
                style={{ background: 'var(--bg-input)' }}
              >
                {omp.accounts.map((acc, i) => (
                  <OmpAccountRow key={acc.label ?? acc.email ?? i} account={acc} lang={lang} />
                ))}
              </div>
            </div>
          )}
          {/* Antigravity 账号池额度 — 与 Oh My Pi 同构，三通道分组 */}
          {showAntigravity && (
            <div className="rounded-2xl border p-4" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{engineDisplayLabel('antigravity')}</h2>
                <button
                  type="button"
                  aria-label={t('antigravityRefreshQuotas')}
                  disabled={antigravityRefreshing || antigravityPool?.refreshing === true || connState !== 'ready'}
                  onClick={() => {
                    haptics.impact('light');
                    loadAntigravity(true);
                  }}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-faint)] transition active:scale-95 active:bg-[var(--bg-hover)] disabled:opacity-40"
                >
                  {antigravityRefreshing || antigravityPool?.refreshing === true ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={13} />}
                </button>
              </div>
              {antigravityError && (
                <div role="alert" className="mb-2 text-[11px]" style={{ color: 'var(--err)' }}>
                  {t('antigravityAccountError')}
                  {antigravityError ? ` · ${antigravityError}` : ''}
                </div>
              )}
              {antigravityAccountErrors.length > 0 && (
                <div role="alert" className="mb-2 text-[11px]" style={{ color: 'var(--err)' }}>
                  {antigravityAccountErrors.map((account) => `${antigravitySlotLabel(account.slot)} · ${account.error}`).join('；')}
                </div>
              )}
              {antigravityQuota && antigravityQuota.accounts.length > 0 && (
                <div
                  className="divide-y divide-[color-mix(in_srgb,var(--line)_45%,transparent)] overflow-hidden rounded-xl"
                  style={{ background: 'var(--bg-input)' }}
                >
                  {antigravityQuota.accounts.map((account, i) => (
                    <OmpAccountRow key={account.label ?? account.email ?? i} account={account} lang={lang} />
                  ))}
                </div>
              )}
            </div>
          )}
          {/* 趋势图 */}
          <div className="rounded-2xl border p-4" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>{lang === 'zh' ? '使用趋势' : 'Trend'}</h2>
              <span className="text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                {RANGE_LABELS[range][lang === 'zh' ? 'zh' : 'en']}
              </span>
            </div>
            <TrendChart result={data} lang={lang} />
          </div>
        </>
      ) : null}
    </div>
  );
}

function MiniStat({ icon, label, value, color }: { icon: React.ReactNode; label: string; value: string; color: string }): JSX.Element {
  return (
    <div className="rounded-xl border p-2.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}>
      <div className="flex items-center gap-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
        <span style={{ color }}>{icon}</span>
        {label}
      </div>
      <div className="mt-0.5 truncate text-[13px] font-semibold tabular-nums" style={{ color: 'var(--ink)' }}>
        {value}
      </div>
    </div>
  );
}

const QUOTA_PROVIDER_LABELS: Record<string, string> = {
  kimi: 'Kimi',
  minimax: 'MiniMax',
  deepseek: 'DeepSeek',
};

function ProviderQuotaRow({ q, lang = 'zh' }: { q: ProviderQuotaInfo; lang?: string }): JSX.Element {
  const label = QUOTA_PROVIDER_LABELS[q.provider] ?? q.provider;
  if (!q.ok) {
    return (
      <div className="rounded-xl border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)', color: 'var(--ink-faint)' }}>
        <span className="font-medium" style={{ color: 'var(--ink-soft)' }}>{label}</span> {lang === 'zh' ? '查询失败' : 'Query failed'}
      </div>
    );
  }
  if (q.balances && q.balances.length > 0) {
    return (
      <div className="rounded-xl border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}>
        <div className="font-medium" style={{ color: 'var(--ink-soft)' }}>{label}</div>
        {q.balances.map((b, i) => (
          <div key={i} className="mt-0.5 flex items-center justify-between tabular-nums">
            <span style={{ color: 'var(--ink-faint)' }}>{lang === 'zh' ? '余额' : 'Balance'}</span>
            <span style={{ color: 'var(--ink)' }}>
              {b.currency === 'CNY' || b.currency === 'RMB' ? '¥' : b.currency === 'USD' ? '$' : `${b.currency} `}
              {b.amount.toFixed(2)}
            </span>
          </div>
        ))}
      </div>
    );
  }
  const tiers = q.tiers ?? [];
  const tierCds = tiers.map((tier) => countdown(tier.resetsAt));
  const hasAnyCd = tierCds.some((cd) => Boolean(cd));

  return (
    <div className="rounded-xl border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}>
      <div className="font-medium" style={{ color: 'var(--ink-soft)' }}>{label}</div>
      {tiers.length === 0 ? (
        <span className="mt-1 inline-block" style={{ color: 'var(--ink-faint)' }}>—</span>
      ) : (
        <div className={`mt-1 grid ${hasAnyCd ? 'grid-cols-[1fr_auto_auto]' : 'grid-cols-[1fr_auto]'} items-center gap-x-2.5 gap-y-1 tabular-nums`}>
          {tiers.map((tier, idx) => {
            const cd = tierCds[idx];
            return (
              <Fragment key={tier.name}>
                <span style={{ color: 'var(--ink-faint)' }}>
                  {tier.name === 'five_hour' ? (lang === 'zh' ? '5小时' : '5h') : (lang === 'zh' ? '7天' : '7d')}
                </span>
                <span
                  className="justify-self-end text-right font-medium"
                  style={{ color: tier.utilization >= 90 ? 'var(--err)' : tier.utilization >= 70 ? 'var(--warn)' : 'var(--ok)' }}
                >
                  {Math.round(tier.utilization)}%
                </span>
                {hasAnyCd && (
                  <span className="justify-self-start text-left" style={{ color: 'var(--ink-faint)' }}>
                    {cd ? (lang === 'zh' ? `恢复 ${cd}` : `resets ${cd}`) : ''}
                  </span>
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

const QUOTA_TONE_CSS: Record<AntigravityQuotaTone, string> = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
};

/** 通道短展示名（手机用量页保持精简：Claude / Gemini / Argon）。 */
function mobileChannelName(channel?: string, channelLabel?: string): string {
  if (channel === 'claude') return 'Claude';
  if (channel === 'gemini') return 'Gemini';
  if (channel === 'gemini-argon') return 'Argon';
  return channelLabel ?? (channel ? channel.toUpperCase() : 'Model');
}

function windowPercent(w: OmpQuotaWindow): number | undefined {
  if (w.remainingFraction == null || !Number.isFinite(w.remainingFraction)) return undefined;
  return Math.max(0, Math.min(100, Math.round(w.remainingFraction * 100)));
}

/** 通道最低剩余比例（统一口径：`min(5h, 7d)`，单窗口通道自然等于自身）。 */
function channelMinPercent(windows: OmpQuotaWindow[]): number | undefined {
  const remains = windows.map(windowPercent).filter((v): v is number => v !== undefined);
  return remains.length > 0 ? Math.min(...remains) : undefined;
}

/** 极简垂直水位胶囊：圆角玻璃框 + 从底向上按木桶最小值填充的液面与健康色阶。 */
function QuotaLevelGlyph({ percent }: { percent: number }): JSX.Element {
  const clipId = `quota-tank-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const tone = antigravityQuotaTone(clamped);
  const color = QUOTA_TONE_CSS[tone];
  const innerX = 2.1;
  const innerY = 2.1;
  const innerW = 5.8;
  const innerH = 9.8;
  const fillH = clamped <= 0 ? 0 : Math.max(1.8, (clamped / 100) * innerH);
  const fillY = innerY + (innerH - fillH);
  const borderColor =
    tone === 'err'
      ? 'color-mix(in srgb, var(--err) 72%, var(--line))'
      : `color-mix(in srgb, ${color} 45%, var(--line))`;
  const trackBg =
    clamped <= 0
      ? 'color-mix(in srgb, var(--err) 10%, transparent)'
      : 'color-mix(in srgb, var(--line) 24%, transparent)';

  return (
    <svg
      width="10"
      height="14"
      viewBox="0 0 10 14"
      fill="none"
      aria-hidden="true"
      data-quota-level={clamped}
      data-quota-tone={tone}
      className="shrink-0"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x={innerX} y={innerY} width={innerW} height={innerH} rx="1.4" />
        </clipPath>
      </defs>
      <rect
        x="0.8"
        y="0.8"
        width="8.4"
        height="12.4"
        rx="2.6"
        fill={trackBg}
        stroke={borderColor}
        strokeWidth="1.15"
      />
      {fillH > 0 && (
        <g clipPath={`url(#${clipId})`}>
          <rect x={innerX} y={fillY} width={innerW} height={fillH} fill={color} fillOpacity={0.86} />
          {clamped < 96 && <rect x={innerX} y={fillY} width={innerW} height="0.9" fill={color} />}
        </g>
      )}
    </svg>
  );
}

/** 账号汇总状态圆点色：全健康(>30%)→绿、含低余量/部分耗尽→琥珀、全耗尽→红。 */
function accountStatusColor(windows: OmpQuotaWindow[]): string | undefined {
  const remains = windows.map(windowPercent).filter((v): v is number => v !== undefined);
  if (remains.length === 0) return undefined;
  if (remains.every((v) => v <= 0)) return 'var(--err)';
  if (remains.some((v) => v <= 30)) return 'var(--warn)';
  return 'var(--ok)';
}

function mobileWindowLabel(w: OmpQuotaWindow, lang: string): string {
  const lo = w.windowId.toLowerCase();
  if (lo === 'weekly' || lo === '7d' || lo === '7day' || (w.resetsAt && w.resetsAt - Date.now() > 86_400_000)) {
    return lang === 'zh' ? '7天' : '7d';
  }
  if (lo === '5h' || lo === '5hour' || lo === 'daily') {
    return lang === 'zh' ? '5小时' : '5h';
  }
  return w.windowLabel || w.windowId;
}

/** 按通道分组（不是 family）：argon 与 gemini 主池 family 同为 gemini，
 *  只有 channel 能区分；旧版桌面投影无 channel 时回落 family。 */
function groupMobileWindows(windows: OmpQuotaWindow[]): Array<{ channel: string; channelLabel?: string; windows: OmpQuotaWindow[] }> {
  const grouped: Record<string, OmpQuotaWindow[]> = {};
  for (const w of windows) {
    const c = w.channel ?? w.family ?? 'claude';
    (grouped[c] ??= []).push(w);
  }
  const order: Record<string, number> = { claude: 0, gemini: 1, 'gemini-argon': 2 };
  return Object.keys(grouped)
    .sort((a, b) => (order[a] ?? 99) - (order[b] ?? 99))
    .map((channel) => ({
      channel,
      channelLabel: grouped[channel]!.find((w) => w.channelLabel)?.channelLabel,
      windows: grouped[channel]!,
    }));
}

export function OmpAccountRow({ account, lang }: { account: OmpAccountQuota; lang: string }): JSX.Element {
  const groups = groupMobileWindows(account.windows);
  const title = account.label ?? account.email;
  const statusColor = accountStatusColor(account.windows);
  if (account.pending) {
    return (
      <div className="px-3 py-3 text-[11.5px]" style={{ background: 'var(--bg-input)' }}>
        {title && (
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="truncate text-[12.5px] font-semibold" style={{ color: 'var(--ink)' }}>{title}</span>
          </div>
        )}
        <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          <BrandSpinner size={12} color="var(--accent)" />
          {lang === 'zh' ? '额度查询中…' : 'Checking quota…'}
        </div>
      </div>
    );
  }
  // 方案 Y（左 1fr 水位+短通道名，右侧三列与套餐余量卡片同轴右对齐）：
  // 通道按 `min(5h, 7d)` 绘制水位与色阶，并在跨双窗口行时垂直居中对齐。
  const cdByWindow = new Map(account.windows.map((w) => [w, countdown(w.resetsAt)]));
  const hasAnyCd = [...cdByWindow.values()].some(Boolean);
  let nextRow = 1;
  const channelLayouts = groups.map((g, gi) => {
    const spacerRow = gi > 0 ? nextRow++ : undefined;
    const startRow = nextRow;
    nextRow += g.windows.length;
    return { group: g, spacerRow, startRow };
  });
  const gridCols = hasAnyCd
    ? (lang === 'zh' ? 'grid-cols-[1fr_auto_auto_minmax(60px,auto)]' : 'grid-cols-[1fr_auto_auto_minmax(44px,auto)]')
    : 'grid-cols-[1fr_auto_auto]';

  return (
    <div className="px-3 py-3 text-[11.5px]" style={{ background: 'var(--bg-input)' }}>
      {title && (
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="truncate text-[12.5px] font-semibold leading-snug" style={{ color: 'var(--ink)' }}>
            {title}
          </span>
          {statusColor && (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: statusColor }} />
          )}
        </div>
      )}
      <div className={`grid ${gridCols} items-baseline gap-x-2.5 gap-y-0.5 tabular-nums`}>
        {channelLayouts.map(({ group: g, spacerRow, startRow }) => {
          const channelName = mobileChannelName(g.channel, g.channelLabel);
          const minRemain = channelMinPercent(g.windows);
          const spanCount = g.windows.length;
          return (
            <Fragment key={g.channel}>
              {spacerRow !== undefined && (
                <div
                  aria-hidden="true"
                  className="h-2"
                  style={{ gridColumn: '1 / -1', gridRow: spacerRow }}
                />
              )}
              <div
                className="flex min-w-0 items-center gap-2 self-center pr-2"
                style={{
                  gridColumn: 1,
                  gridRow: spanCount > 1 ? `${startRow} / span ${spanCount}` : startRow,
                }}
              >
                {minRemain != null ? (
                  <QuotaLevelGlyph percent={minRemain} />
                ) : (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: 'var(--ink-faint)' }}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate text-[12px] font-medium" style={{ color: 'var(--ink-soft)' }}>
                  {channelName}
                </span>
              </div>
              {g.windows.map((w, wi) => {
                const remain = windowPercent(w);
                const color = remain == null ? 'var(--ink-faint)' : QUOTA_TONE_CSS[antigravityQuotaTone(remain)];
                const cd = cdByWindow.get(w);
                const label = mobileWindowLabel(w, lang);
                const row = startRow + wi;
                return (
                  <Fragment key={`${w.channel ?? ''}-${w.windowId}`}>
                    <span
                      className="self-baseline text-[11px]"
                      style={{ gridColumn: 2, gridRow: row, color: 'var(--ink-faint)' }}
                    >
                      {label}
                    </span>
                    <span
                      className="justify-self-end self-baseline text-right text-[12.5px] font-semibold"
                      style={{ gridColumn: 3, gridRow: row, color }}
                    >
                      {remain != null ? `${remain}%` : '—'}
                    </span>
                    {hasAnyCd && (
                      <span
                        className="justify-self-start self-baseline text-left text-[10.5px]"
                        style={{ gridColumn: 4, gridRow: row, color: 'var(--ink-faint)' }}
                      >
                        {cd ? (lang === 'zh' ? `恢复 ${cd}` : cd) : ''}
                      </span>
                    )}
                  </Fragment>
                );
              })}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function ModelRow({ row, lang, currency, cnyRate }: { row: { model: string; requests: number; inputTokens: number; outputTokens: number; cachedTokens: number; costUsd: number; pricing?: { model: string }; unpriced?: boolean; costPartial?: boolean }; lang: string; currency: 'usd' | 'cny'; cnyRate: number }): JSX.Element {
  const fresh = Math.max(0, row.inputTokens - row.cachedTokens);
  const rate = row.inputTokens > 0 ? row.cachedTokens / row.inputTokens : 0;
  const pct = Math.max(0, Math.min(100, rate * 100));
  const hasCache = row.cachedTokens > 0 && pct > 0 && row.inputTokens > fresh;
  return (
    <div className="rounded-xl border px-3 py-2" style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[12px] font-medium" style={{ color: 'var(--ink)' }} title={row.model || '默认模型'}>
          {row.model || (lang === 'zh' ? '默认模型' : 'Default Model')}
        </span>
        <span className="shrink-0 text-[11.5px] font-semibold tabular-nums" style={{ color: 'var(--accent)' }}>
          {/* 未匹配费率 → 「—」而非 `¥0`（后者读成免费）；有价+无价混存 →
              「≥」下限；旧响应无 unpriced 字段时回退 `!pricing`。 */}
          {(row.unpriced ?? !row.pricing)
            ? '—'
            : `${row.costPartial ? '≥ ' : ''}${fmtCost(row.costUsd, currency, cnyRate)}`}
        </span>
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px]">
        <div className="shrink-0" style={{ color: 'var(--ink-faint)' }}>
          <span>{fmtInt(row.requests)} {lang === 'zh' ? '次' : 'reqs'}</span>
        </div>
        <div className="flex items-center justify-end gap-2 tabular-nums">
          <span className="flex items-center gap-0.5" style={{ color: COLOR_INPUT }}>
            <ArrowUpFromLine size={9} />
            <span>{fmtShort(fresh, lang)}</span>
            {hasCache && (
              <span className="font-normal text-[9.5px]" style={{ color: 'var(--ink-faint)' }}>
                / {fmtShort(row.inputTokens, lang)}
              </span>
            )}
          </span>
          <span className="flex items-center gap-0.5" style={{ color: COLOR_OUTPUT }}>
            <ArrowDownToLine size={9} />
            <span>{fmtShort(row.outputTokens, lang)}</span>
          </span>
          {hasCache && (
            <span className="flex items-center gap-0.5 font-medium" style={{ color: 'var(--ok)' }}>
              <Sparkles size={9} style={{ color: COLOR_CACHE }} />
              {pct.toFixed(pct >= 99.95 ? 0 : 1)}%
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

type ChartSeries = 'input' | 'output' | 'cache' | 'req';

function LegendButton({
  color,
  label,
  dashed,
  active,
  onClick,
}: {
  color: string;
  label: string;
  dashed?: boolean;
  active: boolean;
  onClick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] transition active:scale-95 select-none cursor-pointer ${
        active ? '' : 'line-through opacity-45'
      }`}
      style={{ color: active ? 'var(--ink-soft)' : 'var(--ink-faint)' }}
    >
      {dashed ? (
        <svg width="12" height="3">
          <line
            x1="0"
            y1="1.5"
            x2="12"
            y2="1.5"
            stroke={active ? color : 'currentColor'}
            strokeWidth="1.5"
            strokeDasharray="3 2"
            className={active ? '' : 'opacity-60'}
          />
        </svg>
      ) : (
        <span
          className={`h-1.5 w-1.5 rounded-full transition-colors ${active ? '' : 'border border-current opacity-60'}`}
          style={{ backgroundColor: active ? color : 'transparent' }}
        />
      )}
      <span>{label}</span>
    </button>
  );
}

interface ChartPoint {
  x: number;
  yIn: number;
  yOut: number;
  yCache: number;
  yReq: number;
}

function TrendChart({ result, lang }: { result: UsageStatsResult; lang: string }): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [visible, setVisible] = useState<Record<ChartSeries, boolean>>({
    input: true,
    output: true,
    cache: true,
    req: true,
  });

  const toggle = (s: ChartSeries): void => {
    setVisible((prev) => ({ ...prev, [s]: !prev[s] }));
  };

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const H = 160;
  const PAD = { l: 36, r: 30, t: 10, b: 20 };
  const buckets = result.buckets;
  const n = buckets.length;
  const hourly = result.bucketMs < DAY_MS;
  const firstBucket = buckets[0];
  const lastBucket = buckets[n - 1];
  const allSameDay = hourly && !!firstBucket && !!lastBucket && sameDay(firstBucket.ts, lastBucket.ts);
  const { maxTok, maxReq, points } = useMemo(() => {
    let mt = 0;
    let mr = 0;
    for (const b of buckets) {
      if (visible.input) mt = Math.max(mt, Math.max(0, b.inputTokens - b.cachedTokens));
      if (visible.output) mt = Math.max(mt, b.outputTokens);
      if (visible.cache) mt = Math.max(mt, b.cachedTokens);
      if (visible.req) mr = Math.max(mr, b.requests);
    }
    const maxT = niceCeil(mt);
    const maxR = niceCeil(mr);
    const plotW = Math.max(0, width - PAD.l - PAD.r);
    const plotH = H - PAD.t - PAD.b;
    const pts: ChartPoint[] = buckets.map((b, i) => {
      const frac = n <= 1 ? 0.5 : i / (n - 1);
      return {
        x: PAD.l + frac * plotW,
        yIn: PAD.t + (1 - Math.max(0, b.inputTokens - b.cachedTokens) / maxT) * plotH,
        yOut: PAD.t + (1 - b.outputTokens / maxT) * plotH,
        yCache: PAD.t + (1 - b.cachedTokens / maxT) * plotH,
        yReq: PAD.t + (1 - b.requests / maxR) * plotH,
      };
    });
    return { maxTok: maxT, maxReq: maxR, points: pts };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buckets, width, n, visible]);

  const baseY = H - PAD.b;
  const first = points[0];
  const last = points[points.length - 1];
  const areaOf = (path: string): string => (path && first && last ? `${path} L${last.x},${baseY} L${first.x},${baseY} Z` : '');

  const pIn = smoothPath(points.map((p) => ({ x: p.x, y: p.yIn })));
  const pOut = smoothPath(points.map((p) => ({ x: p.x, y: p.yOut })));
  const pCache = smoothPath(points.map((p) => ({ x: p.x, y: p.yCache })));
  const pReq = smoothPath(points.map((p) => ({ x: p.x, y: p.yReq })));

  const bucketLabel = (ts: number): string => formatTrendTickLabel(ts, hourly, allSameDay);
  const xTicks = useMemo(() => {
    const step = Math.max(1, Math.ceil(n / 5));
    const out: Array<{ x: number; label: string }> = [];
    for (let i = 0; i < n; i += step) {
      const b = buckets[i];
      const p = points[i];
      if (b && p) out.push({ x: p.x, label: bucketLabel(b.ts) });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buckets, points, n, hourly, allSameDay]);
  const allHidden = !visible.input && !visible.output && !visible.cache && !visible.req;
  const empty = (result.totals.requests === 0 && result.totals.questions === 0) || allHidden;

  return (
    <div ref={wrapRef} className="relative w-full select-none">
      {width > 0 && (
        <svg width={width} height={H}>
          <defs>
            <linearGradient id="mobile-usage-grad-in" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={COLOR_INPUT} stopOpacity={0.18} />
              <stop offset="95%" stopColor={COLOR_INPUT} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="mobile-usage-grad-out" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={COLOR_OUTPUT} stopOpacity={0.18} />
              <stop offset="95%" stopColor={COLOR_OUTPUT} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="mobile-usage-grad-cache" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={COLOR_CACHE} stopOpacity={0.18} />
              <stop offset="95%" stopColor={COLOR_CACHE} stopOpacity={0} />
            </linearGradient>
          </defs>

          {[0, 1, 2, 3, 4].map((i) => {
            const y = PAD.t + (i / 4) * (H - PAD.t - PAD.b);
            const vTok = maxTok * (1 - i / 4);
            const vReq = maxReq * (1 - i / 4);
            const hasTok = visible.input || visible.output || visible.cache;
            return (
              <g key={i}>
                <line x1={PAD.l} y1={y} x2={width - PAD.r} y2={y} stroke="var(--line)" strokeDasharray="3 3" opacity={0.6} />
                {hasTok && (
                  <text x={PAD.l - 5} y={y + 3} textAnchor="end" fontSize={9} fill="var(--ink-faint)">
                    {fmtAxis(vTok)}
                  </text>
                )}
                {visible.req && (
                  <text x={width - PAD.r + 5} y={y + 3} textAnchor="start" fontSize={9} fill={COLOR_REQ} opacity={0.85}>
                    {fmtAxis(vReq)}
                  </text>
                )}
              </g>
            );
          })}

          {xTicks.map((tk, i) => (
            <g key={i}>
              <circle cx={tk.x} cy={baseY} r={2.8} fill="var(--bg-panel)" />
              <circle cx={tk.x} cy={baseY} r={1.5} fill="var(--ink-faint)" opacity={0.75} />
              <text x={tk.x} y={H - 6} textAnchor="middle" fontSize={8.5} fill="var(--ink-faint)">
                {tk.label}
              </text>
            </g>
          ))}
          {!empty && (
            <>
              {visible.cache && <path d={areaOf(pCache)} fill="url(#mobile-usage-grad-cache)" />}
              {visible.input && <path d={areaOf(pIn)} fill="url(#mobile-usage-grad-in)" />}
              {visible.output && <path d={areaOf(pOut)} fill="url(#mobile-usage-grad-out)" />}
              {visible.cache && <path d={pCache} fill="none" stroke={COLOR_CACHE} strokeWidth={1.8} />}
              {visible.input && <path d={pIn} fill="none" stroke={COLOR_INPUT} strokeWidth={1.8} />}
              {visible.output && <path d={pOut} fill="none" stroke={COLOR_OUTPUT} strokeWidth={1.8} />}
              {visible.req && <path d={pReq} fill="none" stroke={COLOR_REQ} strokeWidth={1.5} strokeDasharray="4 3" />}
            </>
          )}
        </svg>
      )}
      {empty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          暂无数据
        </div>
      )}
      {/* 底部交互式图例 — 点击可切换对应折线显隐 */}
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-[10.5px]">
        <LegendButton
          color={COLOR_INPUT}
          label={lang === 'zh' ? '实际上行' : 'Input'}
          active={visible.input}
          onClick={() => toggle('input')}
        />
        <LegendButton
          color={COLOR_OUTPUT}
          label={lang === 'zh' ? '下行' : 'Output'}
          active={visible.output}
          onClick={() => toggle('output')}
        />
        <LegendButton
          color={COLOR_CACHE}
          label={lang === 'zh' ? '缓存读取' : 'Cached'}
          active={visible.cache}
          onClick={() => toggle('cache')}
        />
        <LegendButton
          color={COLOR_REQ}
          label={lang === 'zh' ? '请求' : 'Requests'}
          dashed
          active={visible.req}
          onClick={() => toggle('req')}
        />
      </div>
    </div>
  );
}

