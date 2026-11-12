/**
 * UsageView — 用量统计全屏覆盖层（侧栏左下角入口）。数据来自主进程对
 * messages/*.json 中 turn_end 统计行的聚合（usageStats IPC）+ 已删除会话
 * 的用量台账（usage-ledger.json）与已回退回合台账
 * （usage-rollback-ledger.json，undo 截断前沉淀）——归档/删除/回退统一
 * 保留已发生的提问/请求/token/费用：汇总卡展示提问次数、请求次数与
 * 估算费用（官方 pay-as-you-go 名义价折算，Token Plan 用户同样按此口径；
 * 费率表见 src/main/usage/pricing.ts，DeepSeek 含高峰/错峰分段）。
 * 顶部支持按引擎筛选与时间范围选择（预设 + 日历自定义），下方为汇总
 * 卡片 + 按引擎/按模型聚合 + 自绘 SVG 趋势图。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  ArrowUpFromLine,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Coins,
  Gauge,
  LayoutGrid,
  MessageCircle,
  RefreshCw,
  Sparkles,
  Zap,
} from 'lucide-react';

import { antigravityAccountPoolToOmpQuota, antigravityVisibleAccounts } from '@shared/antigravity';
import { formatTrendTickLabel, hourLabel, sameDay, two } from '@shared/dates';
import type { EngineId, ModelUsageRow, OffpeakTimezone, PricingTier, UsageBucket, UsageStatsResult } from '@shared/types';
import { windowToDisplay } from '@shared/offpeakWindow';
import { useEscClose } from '../hooks/useEscClose';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { useChatStore } from '../store/chatStore';
import { useAirspaceLayer } from '../store/airspaceStore';
import { BrandHero, BrandSpinner } from './brand';
import { Tip } from './Tip';
import { useT, type MsgKey } from '../i18n';
import { EngineIcon, ENGINE_LABELS, useEngineOrder } from './EngineIcon';
import { fmtCost, fmtInt, fmtShort } from '@shared/format';
import { COLOR_CACHE, COLOR_INPUT, COLOR_OUTPUT, COLOR_REQ, fmtAxis, niceCeil, smoothPath } from '@shared/usageChart';
import { OmpAccountsGrid, QuotaRow, useAntigravityAccountPool, useOmpQuota, useProviderQuotas } from './UsageQuota';
import { TimePanel } from './cron/TimePicker';

// 字符数估算（approx）回合不参与统计；kimi KAP 通道有 turn.step.completed
// 真实 usage 照常计入（omp 走 pi-ai 的真实 usage 上报
// result.usage，claude 走 result.usage + total_cost_usd）。
// 引擎筛选按钮顺序跟随设置 engineOrder（useEngineOrder），与各处引擎选择列表一致。

// 趋势图序列色（固定品牌色）与几何/刻度函数统一由 @shared/usageChart 提供（两端同图同色同口径）。

const DAY_MS = 86_400_000;
const REFRESH_MS = 30_000;

// ---------------------------------------------------------------- range

type RangePreset = 'today' | '1d' | '7d' | '14d' | '30d' | 'custom';

interface RangeSel {
  preset: RangePreset;
  start?: number;
  end?: number;
  /** custom 模式下结束时间跟随当前时刻（查询时解析为 now）。 */
  liveEnd?: boolean;
}

const PRESETS: Array<{ id: Exclude<RangePreset, 'custom'>; key: MsgKey | null }> = [
  { id: 'today', key: 'usagePresetToday' },
  { id: '1d', key: null },
  { id: '7d', key: null },
  { id: '14d', key: null },
  { id: '30d', key: null },
];

function dayStart(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function resolveRange(sel: RangeSel, now = Date.now()): { start: number; end: number } {
  switch (sel.preset) {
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
    case 'custom':
      return { start: sel.start ?? now - DAY_MS, end: sel.liveEnd ? now : (sel.end ?? now) };
  }
}

// ---------------------------------------------------------------- format

const fmtDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}/${two(d.getMonth() + 1)}/${two(d.getDate())}`;
};
const fmtTime = (ms: number): string => {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};
const fmtDT = (ms: number): string => {
  const d = new Date(ms);
  return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${fmtTime(ms)}`;
};

// ---------------------------------------------------------------- view

export default function UsageView(): JSX.Element | null {
  const t = useT();
  const open = useChatStore((s) => s.usageOpen);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  // 费率覆盖/排除/汇率变化 → load 重新创建 → 已打开的用量页立即重算。
  const userPricing = useChatStore((s) => s.settings?.userPricing);
  const pricingExcluded = useChatStore((s) => s.settings?.pricingExcluded);
  // 「自动合并」开关同样进 load 依赖：否则设置页切换后已打开的用量页不重算，
  // chip 说「已合并」而行还是旧的（与费率依赖同一类坑）。
  const usageGroupingEnabled = useChatStore((s) => s.settings?.usageGrouping?.enabled === true);
  const engines = useEngineOrder();
  const [engine, setEngine] = useState<EngineId | 'all'>('all');
  const [range, setRange] = useState<RangeSel>({ preset: 'today' });
  const [data, setData] = useState<UsageStatsResult | null>(null);
  // 已配 key 供应商的套餐余量/余额（kimi/minimax/deepseek）
  const { quotas, refreshing: quotaRefreshing, refresh: refreshQuotas } = useProviderQuotas(open);
  const { quota: ompActive, refreshing: ompRefreshing, refresh: refreshOmp } = useOmpQuota(open);
  const {
    pool: antigravityPool,
    refreshing: antigravityRefreshing,
    error: antigravityError,
    refresh: refreshAntigravity,
  } = useAntigravityAccountPool(open);

  const load = useCallback(async (): Promise<void> => {
    const { start, end } = resolveRange(range);
    try {
      setData(
        await window.cyberslots.usageStats({
          startTs: start,
          endTs: end,
          engine: engine === 'all' ? undefined : engine,
        }),
      );
    } catch {
      // 保留上一次数据，静默失败（主进程异常时不至于白屏）
    }
    // userPricing / pricingExcluded / cnyRate / usageGroupingEnabled 仅作依赖键：
    // 值变化时重新计算（主进程按当前设置分组）。
  }, [engine, range, userPricing, pricingExcluded, cnyRate, usageGroupingEnabled]);

  // 打开期间 30s 自动刷新（today/liveEnd 的 end 会随查询时刻推进）。
  useEffect(() => {
    if (!open) return;
    void load();
    const id = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(id);
  }, [open, load]);

  useEscClose(open, () => useChatStore.setState({ usageOpen: false }));
  const { mounted, stage } = useOverlayTransition(open);
  // airspace：用量视图覆盖主区并伸进 dock 区；view 类 reason 不渲染提示。
  useAirspaceLayer(mounted, 'view', 'view.usage');

  if (!mounted) return null;

  const close = (): void => useChatStore.setState({ usageOpen: false });

  const totals = data?.totals;
  const freshInput = Math.max(0, (totals?.inputTokens ?? 0) - (totals?.cachedTokens ?? 0));
  const hitRate = totals && totals.inputTokens > 0 ? totals.cachedTokens / totals.inputTokens : 0;
  const hitPercent = Math.max(0, Math.min(100, hitRate * 100));
  const antigravitySlotLabel = (slot: number): string =>
    antigravityPool?.multiAccountSupported === false ? t('antigravityDefaultAccount') : t('antigravityAccountN', { n: slot });
  const antigravityQuota = antigravityPool
    ? antigravityAccountPoolToOmpQuota(antigravityPool, {
        slotLabel: antigravitySlotLabel,
      })
    : undefined;
  const antigravityAccountErrors = antigravityVisibleAccounts(antigravityPool).filter(
    (account) => account.error && (account.status === 'error' || account.quota !== undefined),
  );
  const showAntigravity = (antigravityQuota?.accounts.length ?? 0) > 0 || antigravityError !== undefined || antigravityAccountErrors.length > 0;

  const rangeLabel =
    range.preset === 'custom'
      ? `${fmtDT(resolveRange(range).start)} – ${range.liveEnd ? '…' : fmtDT(resolveRange(range).end)}`
      : range.preset === 'today'
        ? t('usagePresetToday')
        : range.preset;

  const segCls = (on: boolean): string =>
    `flex h-7 items-center justify-center rounded-md px-2.5 transition ${on ? 'bg-bg-active text-ink shadow-sm' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
    }`;

  return (
    <div className={`absolute inset-0 z-30 flex flex-col bg-bg-canvas ${stage === 'leaving' ? 'overlay-slide-out' : 'overlay-slide-in'}`}>
      {/* 返回按钮 — 绝对定位在左上角，顶部轴线与主内容区标题水平贯通对齐，不额外下顶内容 */}
      <div className="pointer-events-none absolute left-6 top-2.5 z-20">
        <button
          onClick={close}
          className="pointer-events-auto flex items-center gap-2 rounded-lg bg-bg-canvas/80 px-2.5 py-1.5 text-ui text-ink-soft backdrop-blur-sm transition hover:bg-bg-hover hover:text-ink"
        >
          <ArrowLeft size={15} /> {t('back')}
        </button>
      </div>

      <div className="scroll-quiet flex-1 overflow-y-auto px-6 pb-10 pt-[17px]">
        <div className="mx-auto w-full max-w-5xl">
          {/* 标题 + 筛选顶栏 — 顶部轴线与左侧返回按钮对齐；小屏时 pl-24 确保不与返回按钮重叠 */}
          <div className="flex flex-wrap items-end justify-between gap-3 pl-24 xl:pl-0">
            <div>
              <h1 data-usage-title className="text-[20px] font-semibold leading-7 text-ink">{t('usageEntry')}</h1>
              <p className="mt-0.5 text-ui text-ink-faint">{t('usageSubtitle')}</p>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-0.5 rounded-lg border border-line bg-bg p-0.5">
                <Tip content={t('usageAllEngines')}>
                  <button onClick={() => setEngine('all')} className={segCls(engine === 'all')}>
                    <LayoutGrid size={14} />
                  </button>
                </Tip>
                {engines.map((e) => (
                  <Tip content={ENGINE_LABELS[e]} key={e}>
                    <button onClick={() => setEngine(e)} className={segCls(engine === e)}>
                      <EngineIcon engine={e} size={14} />
                    </button>
                  </Tip>
                ))}
              </div>
              <RangePicker sel={range} label={rangeLabel} onApply={setRange} />
            </div>
          </div>

          {/* 汇总卡片 */}
          <div className="mt-5 rounded-2xl border border-line bg-bg-panel p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2 text-ui text-ink-faint">
                  <Zap size={14} className="text-accent" /> {t('usageTotalTokens')}
                </div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-[30px] font-semibold leading-none tabular-nums text-ink">
                    {fmtInt(totals?.totalTokens ?? 0)}
                  </span>
                  {(totals?.totalTokens ?? 0) >= 10_000 && (
                    <span className="text-ui text-ink-faint">≈ {fmtShort(totals?.totalTokens ?? 0, lang)}</span>
                  )}
                </div>
              </div>
              <div className="flex gap-3">
                <div className="rounded-xl border border-line bg-bg px-4 py-2.5 text-right">
                  <div className="text-[11px] text-ink-faint">{t('usageTotalQuestions')}</div>
                  <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[17px] font-semibold tabular-nums text-ink">
                    <MessageCircle size={14} className="text-accent" /> {fmtInt(totals?.questions ?? 0)}
                  </div>
                </div>
                <div className="rounded-xl border border-line bg-bg px-4 py-2.5 text-right">
                  <div className="text-[11px] text-ink-faint">{t('usageTotalRequests')}</div>
                  <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[17px] font-semibold tabular-nums text-ink">
                    <Activity size={14} className="text-info" /> {fmtInt(totals?.requests ?? 0)}
                  </div>
                </div>
                <Tip content={totals?.costPartial ? t('usageCostPartial') : t('usageCostHint')} side="bottom">
                  <div className="rounded-xl border border-line bg-bg px-4 py-2.5 text-right">
                    <div className="text-[11px] text-ink-faint">{t('usageCost')}</div>
                    <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[17px] font-semibold tabular-nums text-accent">
                      <Coins size={14} className="self-center" />
                      {totals?.costPartial ? '≥ ' : ''}
                      {fmtCost(totals?.costUsd ?? 0, currency, cnyRate)}
                    </div>
                  </div>
                </Tip>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
              <MiniStat icon={<ArrowDownToLine size={13} />} label={t('usageFreshInput')} value={fmtShort(freshInput, lang)} color={COLOR_INPUT} />
              <MiniStat icon={<ArrowUpFromLine size={13} />} label={t('usageOutput')} value={fmtShort(totals?.outputTokens ?? 0, lang)} color={COLOR_OUTPUT} />
              <MiniStat icon={<Sparkles size={13} />} label={t('usageCacheRead')} value={fmtShort(totals?.cachedTokens ?? 0, lang)} color={COLOR_CACHE} />
              <div className="rounded-xl border border-line bg-bg p-3.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-ink-faint">{t('usageCacheHitRate')}</span>
                  <span className="font-semibold tabular-nums text-ok">{hitPercent.toFixed(hitPercent >= 99.95 ? 0 : 1)}%</span>
                </div>
                <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-bg-active">
                  <div className="h-full rounded-full bg-ok transition-[width] duration-500" style={{ width: `${hitPercent}%` }} />
                </div>
              </div>
            </div>
          </div>

          {/* 按模型聚合 — 关闭时按展示名大小写折叠；开启时按渠道+家族合并 */}
          {data && data.byModel.length > 0 && (
            <div className="mt-4 rounded-2xl border border-line bg-bg-panel p-5">
              <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <h2 className="text-[15px] font-semibold text-ink">{t('usageByModel')}</h2>
                  {usageGroupingEnabled && (
                    <Tip content={t('usageAutoGroupedHint')}>
                      <span className="inline-flex shrink-0 items-center self-center rounded bg-accent/10 px-1.5 py-0.5 text-[10px] leading-4 text-accent">
                        {t('usageAutoGrouped')}
                      </span>
                    </Tip>
                  )}
                </div>
                {!usageGroupingEnabled && (
                  <span className="text-ui text-ink-faint">{t('usageByModelHint')}</span>
                )}
              </div>
              <ModelBreakdown rows={data.byModel} lang={lang} />
            </div>
          )}

          {/* 套餐余量 — kimi/minimax/deepseek key 时展示 */}
          {(quotas && quotas.length > 0) && (
            <div className="mt-4 rounded-2xl border border-line bg-bg-panel p-5">
              <div className="mb-2.5 flex items-center justify-between">
                <h2 className="flex items-center gap-2 text-[15px] font-semibold text-ink">
                  <Gauge size={15} className="text-accent" /> {t('quotaTitle')}
                </h2>
                <Tip content={t('quotaRefresh')}>
                  <button
                    onClick={() => refreshQuotas(true)}
                    disabled={quotaRefreshing}
                    className="rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:pointer-events-none"
                  >
                    {quotaRefreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={13} />}
                  </button>
                </Tip>
              </div>
              <div className="flex flex-col gap-2.5">
                {quotas?.filter((q) => q.provider !== 'deepseek').map((q) => (
                  <QuotaRow key={q.provider} q={q} roomy />
                ))}
                {quotas?.filter((q) => q.provider === 'deepseek').map((q) => (
                  <QuotaRow key={q.provider} q={q} roomy />
                ))}
              </div>
            </div>
          )}

          {/* Oh My Pi 账号额度卡片网格 */}
          {ompActive?.ok && ompActive.accounts.length > 0 && (
            <div className="mt-4 rounded-2xl border border-line bg-bg-panel p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-[15px] font-semibold text-ink">Oh My Pi</h2>
                <Tip content={t('quotaRefresh')}>
                  <button
                    onClick={() => refreshOmp(true)}
                    disabled={ompRefreshing}
                    className="rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:pointer-events-none"
                  >
                    {ompRefreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={13} />}
                  </button>
                </Tip>
              </div>
              <OmpAccountsGrid data={ompActive} />
            </div>
          )}

          {/* Antigravity 账号池额度 — 与 Oh My Pi 同构，三通道分组 */}
          {showAntigravity && (
            <div className="mt-4 rounded-2xl border border-line bg-bg-panel p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-[15px] font-semibold text-ink">{ENGINE_LABELS.antigravity}</h2>
                <Tip content={t('quotaRefresh')}>
                  <button
                    onClick={() => refreshAntigravity(true)}
                    disabled={antigravityRefreshing}
                    className="rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:pointer-events-none"
                  >
                    {antigravityRefreshing ? <BrandSpinner size={13} color="var(--accent)" /> : <RefreshCw size={13} />}
                  </button>
                </Tip>
              </div>
              {antigravityError && (
                <div role="alert" className="mb-2 text-[11px] text-err">
                  {antigravityError}
                </div>
              )}
              {antigravityAccountErrors.length > 0 && (
                <div role="alert" className="mb-2 text-[11px] text-err">
                  {antigravityAccountErrors.map((account) => `${antigravitySlotLabel(account.slot)} · ${account.error}`).join('；')}
                </div>
              )}
              {antigravityQuota && antigravityQuota.accounts.length > 0 && (
                <OmpAccountsGrid data={antigravityQuota} />
              )}
            </div>
          )}

          {/* 使用趋势 */}
          <div className="mt-4 rounded-2xl border border-line bg-bg-panel p-5">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-ink">{t('usageTrend')}</h2>
              <span className="text-ui text-ink-faint">{rangeLabel}</span>
            </div>
            {/* 统计未到达前占位同高度 — 面板级等待用 BrandHero，不让图表区塌陷成无指示空白 */}
            {data ? (
              <TrendChart result={data} lang={lang} />
            ) : (
              <div className="flex h-[280px] items-center justify-center">
                <BrandHero size={56} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function MiniStat({ icon, label, value, color }: { icon: React.ReactNode; label: string; value: string; color: string }): JSX.Element {
  return (
    <div className="rounded-xl border border-line bg-bg p-3.5">
      <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
        <span style={{ color }}>{icon}</span> {label}
      </div>
      <div className="mt-1 text-[17px] font-semibold tabular-nums text-ink">{value}</div>
    </div>
  );
}

/** 分模型聚合表 — 模型名 / 请求 / 上行总量 / 实际上行 / 下行 / 缓存率 / 估算费用。
 *  各列点击可排序（再次点击切换升降序），默认按请求次数降序。 */
type ModelSortKey = 'model' | 'requests' | 'input' | 'fresh' | 'output' | 'cacheRate' | 'cost';

interface ModelSortState {
  key: ModelSortKey;
  dir: 'asc' | 'desc';
}

function ModelBreakdown({ rows, lang }: { rows: ModelUsageRow[]; lang: 'zh' | 'en' }): JSX.Element {
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const t = useT();
  // 默认按请求次数降序排列（请求最多的模型在最前）。
  const [sort, setSort] = useState<ModelSortState>({ key: 'requests', dir: 'desc' });
  const grid = 'grid grid-cols-[minmax(0,1fr)_4.5rem_6rem_6rem_6rem_5rem_5rem] items-center gap-x-3';

  const sorted = useMemo(() => {
    const pick = (mb: ModelUsageRow): number | string => {
      switch (sort.key) {
        case 'model':
          return mb.model || t('usageDefaultModel');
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
    return [...rows].sort((a, b) => {
      const av = pick(a);
      const bv = pick(b);
      if (typeof av === 'string') {
        return dir * av.localeCompare(bv as string, lang === 'zh' ? 'zh-Hans-CN' : 'en', { numeric: true, sensitivity: 'base' });
      }
      return dir * ((av as number) - (bv as number));
    });
  }, [rows, sort, lang, t]);

  const toggle = (key: ModelSortKey): void => {
    setSort((prev) => {
      if (prev.key === key) return { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
      // 模型名默认升序，其余数值列默认降序（最大在前）。
      return { key, dir: key === 'model' ? 'asc' : 'desc' };
    });
  };

  const head = (label: string, key: ModelSortKey, right = true): JSX.Element => {
    const active = sort.key === key;
    const Icon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    return (
      <Tip content={label}>
        <button
          type="button"
          onClick={() => toggle(key)}
          aria-pressed={active}
          className={`group flex cursor-pointer items-center whitespace-nowrap transition ${right ? 'justify-end' : ''} ${
            active ? 'font-medium text-ink' : 'text-ink-faint hover:text-ink'
          }`}
        >
          {/* 排序图标绝对定位在"文字"右侧（而非整列按钮边缘）：右对齐列会落在本列与下一列
              的间隙，模型列则紧跟在文字后，不会飘到相邻列表头旁造成误读；图标不占布局。 */}
          <span className="relative">
            {label}
            <Icon
              size={11}
              className={`absolute -right-3 top-1/2 -translate-y-1/2 transition-opacity ${
                active ? 'opacity-100' : 'opacity-0 group-hover:opacity-40'
              }`}
            />
          </span>
        </button>
      </Tip>
    );
  };

  const fmtNativeRate = (v: number, p: ModelUsageRow['pricing']): string => {
    if (!p) return '—';
    const cny = p.currency === 'cny';
    return `${cny ? '¥' : '$'}${String(+(v.toFixed(cny ? 2 : 4)))}`;
  };
  /** 拆分大数短格式：数字串与单位分开，便于与符号组合对齐。 */
  const fmtShortSplit = (n: number, l: 'zh' | 'en'): { num: string; unit: string } => {
    if (l === 'zh') {
      if (n >= 1e8) return { num: (n / 1e8).toFixed(2), unit: '亿' };
      if (n >= 1e4) return { num: (n / 1e4).toFixed(1), unit: '万' };
      return { num: fmtInt(n), unit: '' };
    }
    if (n >= 1e9) return { num: (n / 1e9).toFixed(2), unit: 'B' };
    if (n >= 1e6) return { num: (n / 1e6).toFixed(2), unit: 'M' };
    if (n >= 1e3) return { num: (n / 1e3).toFixed(1), unit: 'k' };
    return { num: fmtInt(n), unit: '' };
  };
  /** 费用单元格悬浮提示：该模型实际命中的费率条目详情。
   *  存在上下文分档/错峰档时按表格纵向对齐——档位上下文数字与三列
   *  费率各自右对齐成列；仅基准价时保持两行紧凑文本。 */
  const pricingTooltip = (mb: ModelUsageRow): ReactNode => {
    const p = mb.pricing;
    if (!p) {
      // 三态：整组无价（unpriced，含旧响应 `!pricing`）→ 缺费率说明；
      // 有价+无价混存 → 下限说明（优先于多档费率）；其余 = 组内多档费率。
      const unpriced = mb.unpriced ?? !mb.pricing;
      if (unpriced) {
        return (
          <span>
            {mb.inputTokens + mb.outputTokens + mb.cachedTokens > 0
              ? t('usageCostPartial')
              : t('usageCostHint')}
          </span>
        );
      }
      if (mb.costPartial) return <span>{t('usageCostPartial')}</span>;
      return <span>{t('usageMixedRates')}</span>;
    }
    const head = `${p.model} · ${p.currency === 'cny' ? 'CNY' : 'USD'} / 1M tokens${
      mb.costPartial ? ` · ${t('usageCostPartial')}` : ''
    }`;
    const tiers = p.contextTiers ?? [];
    if (tiers.length === 0 && !p.offpeak) {
      return (
        <div>
          <div>{head}</div>
          <div>
            {t('pricingColRateInput')} {fmtNativeRate(p.input, p)} · {t('pricingColRateOutput')}{' '}
            {fmtNativeRate(p.output, p)} · {t('pricingColRateCache')} {fmtNativeRate(p.cacheRead, p)}
          </div>
        </div>
      );
    }
    const base = p;
    // 基准与首档价完全一致时省略「基准」行（同价重复）
    const firstTier = tiers[0];
    const baseDup =
      firstTier != null &&
      firstTier.input === base.input &&
      firstTier.output === base.output &&
      firstTier.cacheRead === base.cacheRead;
    const rows: Array<{
      kind: 'base' | 'tier' | 'offpeak';
      label: string;
      max: number | null;
      r: PricingTier;
    }> = [];
    if (!baseDup) rows.push({ kind: 'base', label: t('usageRateBase'), max: null, r: base });
    for (const tier of tiers) {
      rows.push({
        kind: 'tier',
        label: `≤ ${tier.max != null ? fmtShort(tier.max, lang) : '∞'}`,
        max: tier.max ?? null,
        r: tier,
      });
    }
    if (p.offpeak) rows.push({ kind: 'offpeak', label: t('pricingColOffpeak'), max: null, r: p.offpeak });
    // 档位数字最大字符数：让"万"等单位在所有档位行纵向对齐
    const maxTierNumLen = Math.max(
      ...rows
        .filter(
          (r): r is typeof r & { kind: 'tier'; max: number } => r.kind === 'tier' && r.max != null,
        )
        .map((r) => fmtShortSplit(r.max, lang).num.length),
      1,
    );
    const rateCell = 'text-right font-mono tabular-nums';
    return (
      <div className="text-left">
        <div className="mb-1">{head}</div>
        <div className="grid grid-cols-[auto_repeat(3,auto)] items-baseline gap-x-3 gap-y-0.5 leading-5">
          <div />
          <div className="text-right text-ink-faint">{t('pricingColRateInput')}</div>
          <div className="text-right text-ink-faint">{t('pricingColRateOutput')}</div>
          <div className="text-right text-ink-faint">{t('pricingColRateCache')}</div>
          {rows.map((row) => (
            <Fragment key={row.label}>
              {row.kind === 'tier' && row.max != null ? (
                <div className="whitespace-nowrap text-right text-ink-soft">
                  <span>≤ </span>
                  <span
                    className="inline-block text-right font-mono tabular-nums"
                    style={{ minWidth: `${maxTierNumLen}ch` }}
                  >
                    {fmtShortSplit(row.max, lang).num}
                  </span>
                  {fmtShortSplit(row.max, lang).unit && (
                    <span> {fmtShortSplit(row.max, lang).unit}</span>
                  )}
                </div>
              ) : (
                <div className="whitespace-nowrap text-right text-ink-soft">{row.label}</div>
              )}
              <div className={rateCell}>{fmtNativeRate(row.r.input, p)}</div>
              <div className={rateCell}>{fmtNativeRate(row.r.output, p)}</div>
              <div className={rateCell}>{fmtNativeRate(row.r.cacheRead, p)}</div>
            </Fragment>
          ))}
        </div>
        {p.offpeak && (
          <div className="mt-1 text-ink-faint">
            {t('pricingWindows')} (
            {p.offpeak.timezone === 'beijing' ? t('pricingTimezoneBeijing') : t('pricingTimezoneUtc')}
            ): {p.offpeak.windows
              .map((w) => {
                const d = windowToDisplay(w, p.offpeak!.timezone === 'beijing' ? 'beijing' : 'utc');
                return `${hourLabel(d.start)}–${hourLabel(d.end)}`;
              })
              .join('  ')}
            {/* 「非工作日全天谷价」是时段之外的第二维条件：时段只约束工作日，
                不写出来会让用户以为周末也走这几个窗口。 */}
            {p.offpeak.workdaysOnly && <div className="mt-0.5">{t('pricingWorkdaysOnly')}</div>}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="overflow-hidden rounded-xl border border-line">
      <div className={`${grid} border-b border-line px-4 py-2 text-[11px]`}>
        {head(t('usageColModel'), 'model', false)}
        {head(t('usageColRequests'), 'requests')}
        {head(t('usageColInput'), 'input')}
        {head(t('usageColFreshInput'), 'fresh')}
        {head(t('usageColOutput'), 'output')}
        {head(t('usageColCacheRate'), 'cacheRate')}
        {head(t('usageColCost'), 'cost')}
      </div>
      {sorted.map((mb) => {
        const fresh = Math.max(0, mb.inputTokens - mb.cachedTokens);
        const rate = mb.inputTokens > 0 ? mb.cachedTokens / mb.inputTokens : 0;
        const pct = Math.max(0, Math.min(100, rate * 100));
        return (
          <div key={mb.model || '__default__'} className={`${grid} border-b border-line px-4 py-2.5 last:border-b-0`}>
            <span className="flex min-w-0 items-center gap-2">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              <span className="truncate font-medium text-ink">{mb.model || t('usageDefaultModel')}</span>
            </span>
            <span className="text-right text-ui tabular-nums text-ink-soft">{fmtInt(mb.requests)}</span>
            <span className="text-right text-ui tabular-nums text-ink-soft">{fmtShort(mb.inputTokens, lang)}</span>
            <span className="text-right text-ui tabular-nums text-ink">{fmtShort(fresh, lang)}</span>
            <span className="text-right text-ui tabular-nums text-ink-soft">{fmtShort(mb.outputTokens, lang)}</span>
            <span className="text-right text-ui font-medium tabular-nums text-ok">
              {pct.toFixed(pct >= 99.95 ? 0 : 1)}%
            </span>
            <Tip content={pricingTooltip(mb)}>
              <span className="text-right text-ui font-medium tabular-nums text-accent">
                {/* 未匹配费率 → 「—」而非 `¥0`（后者读成免费）；有价+无价混存 →
                    「≥」下限；旧响应无 unpriced 字段时回退 `!pricing`。 */}
                {(mb.unpriced ?? !mb.pricing)
                  ? '—'
                  : `${mb.costPartial ? '≥ ' : ''}${fmtCost(mb.costUsd, currency, cnyRate)}`}
              </span>
            </Tip>
          </div>
        );
      })}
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
      className={`inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11.5px] transition select-none cursor-pointer ${
        active
          ? 'text-ink-soft hover:bg-bg-hover hover:text-ink'
          : 'text-ink-faint opacity-45 hover:opacity-75 hover:bg-bg-hover'
      }`}
    >
      {dashed ? (
        <svg width="14" height="4">
          <line
            x1="0"
            y1="2"
            x2="14"
            y2="2"
            stroke={active ? color : 'currentColor'}
            strokeWidth="2"
            strokeDasharray="3 2"
            className={active ? '' : 'opacity-60'}
          />
        </svg>
      ) : (
        <span
          className={`h-2 w-2 rounded-full transition-colors ${active ? '' : 'border border-current opacity-60'}`}
          style={{ backgroundColor: active ? color : 'transparent' }}
        />
      )}
      <span className={active ? '' : 'line-through decoration-current/50'}>{label}</span>
    </button>
  );
}

// ---------------------------------------------------------------- chart

interface ChartPoint {
  x: number;
  yIn: number;
  yOut: number;
  yCache: number;
  yReq: number;
}

/** 折线/面积趋势图 — 自绘 SVG（项目无图表库依赖）。左轴 tokens、右轴请求次数。 */
function TrendChart({ result, lang }: { result: UsageStatsResult; lang: 'zh' | 'en' }): JSX.Element {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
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
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const H = 280;
  const PAD = { l: 48, r: 44, t: 14, b: 26 };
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

  const areaOf = (path: string): string =>
    path && first && last ? `${path} L${last.x},${baseY} L${first.x},${baseY} Z` : '';

  const pIn = smoothPath(points.map((p) => ({ x: p.x, y: p.yIn })));
  const pOut = smoothPath(points.map((p) => ({ x: p.x, y: p.yOut })));
  const pCache = smoothPath(points.map((p) => ({ x: p.x, y: p.yCache })));
  const pReq = smoothPath(points.map((p) => ({ x: p.x, y: p.yReq })));

  const bucketLabel = (ts: number): string => formatTrendTickLabel(ts, hourly, allSameDay);

  // X 轴稀疏刻度（约 6 个）
  const xTicks = useMemo(() => {
    const step = Math.max(1, Math.ceil(n / 6));
    const out: Array<{ x: number; label: string }> = [];
    for (let i = 0; i < n; i += step) {
      const b = buckets[i];
      const p = points[i];
      if (b && p) out.push({ x: p.x, label: bucketLabel(b.ts) });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buckets, points, n, hourly, allSameDay]);
  const onMove = (e: React.MouseEvent<SVGSVGElement>): void => {
    if (!n || !width) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const plotW = Math.max(1, width - PAD.l - PAD.r);
    const frac = Math.max(0, Math.min(1, (mx - PAD.l) / plotW));
    setHover(Math.round(frac * (n - 1)));
  };

  const hovered = hover != null ? buckets[hover] : undefined;
  const hoverPt = hover != null ? points[hover] : undefined;
  const allHidden = !visible.input && !visible.output && !visible.cache && !visible.req;
  const empty = (result.totals.requests === 0 && result.totals.questions === 0) || allHidden;

  return (
    <div ref={wrapRef} className="relative w-full select-none">
      {width > 0 && (
        <svg width={width} height={H} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          <defs>
            <linearGradient id="usage-grad-in" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={COLOR_INPUT} stopOpacity={0.18} />
              <stop offset="95%" stopColor={COLOR_INPUT} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="usage-grad-out" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={COLOR_OUTPUT} stopOpacity={0.18} />
              <stop offset="95%" stopColor={COLOR_OUTPUT} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="usage-grad-cache" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={COLOR_CACHE} stopOpacity={0.18} />
              <stop offset="95%" stopColor={COLOR_CACHE} stopOpacity={0} />
            </linearGradient>
          </defs>

          {/* 横向网格 + 左右轴刻度 */}
          {[0, 1, 2, 3, 4].map((i) => {
            const y = PAD.t + (i / 4) * (H - PAD.t - PAD.b);
            const vTok = maxTok * (1 - i / 4);
            const vReq = maxReq * (1 - i / 4);
            const hasTok = visible.input || visible.output || visible.cache;
            return (
              <g key={i}>
                <line x1={PAD.l} y1={y} x2={width - PAD.r} y2={y} stroke="var(--line)" strokeDasharray="3 3" opacity={0.6} />
                {hasTok && (
                  <text x={PAD.l - 6} y={y + 3.5} textAnchor="end" fontSize={10.5} fill="var(--ink-faint)">
                    {fmtAxis(vTok)}
                  </text>
                )}
                {visible.req && (
                  <text x={width - PAD.r + 6} y={y + 3.5} textAnchor="start" fontSize={10.5} fill={COLOR_REQ} opacity={0.85}>
                    {fmtAxis(vReq)}
                  </text>
                )}
              </g>
            );
          })}

          {/* X 轴刻度点（基线同心微圆点）与标签 */}
          {xTicks.map((tk, i) => (
            <g key={i}>
              <circle cx={tk.x} cy={baseY} r={3} fill="var(--bg-panel)" />
              <circle cx={tk.x} cy={baseY} r={1.6} fill="var(--ink-faint)" opacity={0.75} />
              <text x={tk.x} y={H - 8} textAnchor="middle" fontSize={10.5} fill="var(--ink-faint)">
                {tk.label}
              </text>
            </g>
          ))}
          {/* 面积 + 折线 */}
          {!empty && (
            <>
              {visible.cache && <path d={areaOf(pCache)} fill="url(#usage-grad-cache)" />}
              {visible.input && <path d={areaOf(pIn)} fill="url(#usage-grad-in)" />}
              {visible.output && <path d={areaOf(pOut)} fill="url(#usage-grad-out)" />}
              {visible.cache && <path d={pCache} fill="none" stroke={COLOR_CACHE} strokeWidth={2} />}
              {visible.input && <path d={pIn} fill="none" stroke={COLOR_INPUT} strokeWidth={2} />}
              {visible.output && <path d={pOut} fill="none" stroke={COLOR_OUTPUT} strokeWidth={2} />}
              {visible.req && <path d={pReq} fill="none" stroke={COLOR_REQ} strokeWidth={1.8} strokeDasharray="4 3" />}
            </>
          )}

          {/* 悬停基准线 + 数据点 */}
          {hovered && hoverPt && (
            <g>
              <line x1={hoverPt.x} y1={PAD.t} x2={hoverPt.x} y2={baseY} stroke="var(--ink-faint)" strokeDasharray="3 3" opacity={0.7} />
              {visible.input && <circle cx={hoverPt.x} cy={hoverPt.yIn} r={3} fill={COLOR_INPUT} />}
              {visible.output && <circle cx={hoverPt.x} cy={hoverPt.yOut} r={3} fill={COLOR_OUTPUT} />}
              {visible.cache && <circle cx={hoverPt.x} cy={hoverPt.yCache} r={3} fill={COLOR_CACHE} />}
              {visible.req && <circle cx={hoverPt.x} cy={hoverPt.yReq} r={3} fill={COLOR_REQ} />}
            </g>
          )}
        </svg>
      )}

      {/* 空态提示 */}
      {empty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-ui text-ink-faint">
          {t('usageNoData')}
        </div>
      )}

      {/* 悬停浮层 */}
      {hovered && hoverPt && (
        <div
          className="pointer-events-none absolute z-10 rounded-lg border border-line bg-bg-input px-3 py-2 shadow-lg"
          style={{ left: Math.max(4, Math.min(hoverPt.x - 78, width - 176)), top: 4 }}
        >
          <div className="mb-1 text-[11px] font-medium text-ink">{bucketLabel(hovered.ts)}</div>
          {visible.input && (
            <TooltipRow color={COLOR_INPUT} label={t('usageInputSeries')} value={fmtShort(Math.max(0, hovered.inputTokens - hovered.cachedTokens), lang)} />
          )}
          {visible.output && (
            <TooltipRow color={COLOR_OUTPUT} label={t('usageOutputSeries')} value={fmtShort(hovered.outputTokens, lang)} />
          )}
          {visible.cache && (
            <TooltipRow color={COLOR_CACHE} label={t('usageCacheSeries')} value={fmtShort(hovered.cachedTokens, lang)} />
          )}
          {visible.req && (
            <TooltipRow color={COLOR_REQ} label={t('usageReqSeries')} value={fmtInt(hovered.requests)} />
          )}
        </div>
      )}
      {/* 底部交互式图例 — 点击可切换对应折线显隐 */}
      <div className="mt-3 flex flex-wrap items-center justify-center gap-3 text-[11.5px]">
        <LegendButton
          color={COLOR_INPUT}
          label={t('usageInputSeries')}
          active={visible.input}
          onClick={() => toggle('input')}
        />
        <LegendButton
          color={COLOR_OUTPUT}
          label={t('usageOutputSeries')}
          active={visible.output}
          onClick={() => toggle('output')}
        />
        <LegendButton
          color={COLOR_CACHE}
          label={t('usageCacheSeries')}
          active={visible.cache}
          onClick={() => toggle('cache')}
        />
        <LegendButton
          color={COLOR_REQ}
          label={t('usageReqSeries')}
          dashed
          active={visible.req}
          onClick={() => toggle('req')}
        />
      </div>
    </div>
  );
}

function TooltipRow({ color, label, value }: { color: string; label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-center gap-1.5 text-[11px] text-ink-soft">
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} />
      <span>{label}</span>
      <span className="ml-auto pl-3 font-medium tabular-nums text-ink">{value}</span>
    </div>
  );
}

// ---------------------------------------------------------------- picker

/** 时间范围选择器 — 预设快捷键 + 起止日期时间 + 日历面板（对照 cc-switch 交互）。 */
function RangePicker({ sel, label, onApply }: { sel: RangeSel; label: string; onApply: (s: RangeSel) => void }): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [open, setOpen] = useState(false);
  const [draftStart, setDraftStart] = useState(0);
  const [draftEnd, setDraftEnd] = useState(0);
  const [liveEnd, setLiveEnd] = useState(false);
  const [field, setField] = useState<'start' | 'end'>('start');
  const [month, setMonth] = useState(() => new Date());
  const [err, setErr] = useState(false);

  // 打开时以当前选择初始化草稿
  useEffect(() => {
    if (!open) return;
    const r = resolveRange(sel);
    setDraftStart(r.start);
    setDraftEnd(r.end);
    setLiveEnd(sel.preset === 'custom' ? (sel.liveEnd ?? false) : false);
    setField('start');
    const s = new Date(r.start);
    setMonth(new Date(s.getFullYear(), s.getMonth(), 1));
    setErr(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // liveEnd 勾选期间结束时间每秒跟随当前时刻
  useEffect(() => {
    if (!open || !liveEnd) return;
    setDraftEnd(Date.now());
    const id = window.setInterval(() => setDraftEnd(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, liveEnd]);

  const days = useMemo(() => calendarDays(month), [month]);
  const weekdays = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', { weekday: 'narrow' });
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2024, 0, 7 + i)));
  }, [lang]);

  const pickDay = (day: Date): void => {
    setErr(false);
    if (liveEnd) {
      setDraftStart(setDateKeepTime(draftStart, day));
      return;
    }
    const next = setDateKeepTime(field === 'start' ? draftStart : draftEnd, day);
    if (field === 'start') {
      setDraftStart(next);
      if (next > draftEnd) setDraftEnd(next);
      setField('end');
    } else if (next < draftStart) {
      setDraftStart(next);
      setField('end');
    } else {
      setDraftEnd(next);
    }
    if (day.getMonth() !== month.getMonth() || day.getFullYear() !== month.getFullYear()) {
      setMonth(new Date(day.getFullYear(), day.getMonth(), 1));
    }
  };

  const apply = (): void => {
    if (draftStart > draftEnd) {
      setErr(true);
      return;
    }
    onApply({ preset: 'custom', start: draftStart, end: draftEnd, liveEnd });
    setOpen(false);
  };

  const startDay = dayStart(draftStart);
  const endDay = dayStart(draftEnd);
  const todayMs = dayStart(Date.now());

  return (
    <div className="relative">
      <Tip content={label}>
        <button
          onClick={() => setOpen(!open)}
          className={`flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-ui transition ${sel.preset === 'custom' ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-bg text-ink-soft hover:text-ink'
            }`}
        >
          <CalendarDays size={14} />
          <span className="max-w-40 truncate">{label}</span>
          <ChevronDown size={13} className="opacity-60" />
        </button>
      </Tip>
      {open && (
        <>
          <div data-airspace-safe="usage-view-overlay" className="fixed inset-0 z-10" />
          <div className="absolute right-0 top-full z-20 mt-1.5 w-[540px] rounded-xl border border-line bg-bg-input p-3.5 shadow-lg">
            {/* 预设快捷键 */}
            <div className="flex flex-wrap gap-1.5 border-b border-line pb-2.5">
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  onClick={() => {
                    onApply({ preset: p.id });
                    setOpen(false);
                  }}
                  className={`rounded-lg px-2.5 py-1 text-ui transition ${sel.preset === p.id ? 'bg-accent font-medium text-white' : 'bg-bg-hover text-ink-soft hover:text-ink'
                    }`}
                >
                  {p.key ? t(p.key) : p.id}
                </button>
              ))}
            </div>

            <div className="mt-3 flex gap-4">
              {/* 左列：起止时间字段 */}
              <div className="flex w-[200px] shrink-0 flex-col gap-2">
                <p className="text-[11px] text-ink-faint">{t('usageRangeHint')}</p>
                <TimeField
                  label={t('usageStartTime')}
                  ts={draftStart}
                  active={field === 'start' || liveEnd}
                  onFocus={() => setField('start')}
                  onTime={(h, m) => setDraftStart(setTimeOfDay(draftStart, h, m))}
                />
                <TimeField
                  label={t('usageEndTime')}
                  ts={draftEnd}
                  active={field === 'end' && !liveEnd}
                  disabled={liveEnd}
                  onFocus={() => !liveEnd && setField('end')}
                  onTime={(h, m) => setDraftEnd(setTimeOfDay(draftEnd, h, m))}
                />
                <button onClick={() => setLiveEnd(!liveEnd)} className="mt-0.5 flex items-center gap-2 text-left text-[11.5px] text-ink-soft transition hover:text-ink">
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition ${liveEnd ? 'border-accent bg-accent text-white' : 'border-line bg-bg'
                      }`}
                  >
                    {liveEnd && <Check size={11} />}
                  </span>
                  {t('usageLiveEnd')}
                </button>
                {err && <p className="text-[11px] text-err">{t('usageInvalidRange')}</p>}
                <div className="mt-auto flex gap-2 pt-2">
                  <button onClick={() => setOpen(false)} className="flex-1 rounded-lg px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink">
                    {t('cancel')}
                  </button>
                  <button onClick={apply} className="flex-1 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90">
                    {t('usageConfirm')}
                  </button>
                </div>
              </div>

              {/* 右列：日历 */}
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between px-1">
                  <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
                    <ChevronLeft size={14} />
                  </button>
                  <span className="text-ui font-medium text-ink">
                    {lang === 'zh' ? `${month.getFullYear()}年${month.getMonth() + 1}月` : month.toLocaleDateString('en-US', { year: 'numeric', month: 'long' })}
                  </span>
                  <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
                    <ChevronRight size={14} />
                  </button>
                </div>
                <div className="mt-1.5 grid grid-cols-7 gap-y-0.5">
                  {weekdays.map((w, i) => (
                    <div key={i} className="flex h-7 items-center justify-center text-[10.5px] text-ink-faint">
                      {w}
                    </div>
                  ))}
                  {days.map((d) => {
                    const ms = d.getTime();
                    const inMonth = d.getMonth() === month.getMonth();
                    const isStart = ms === startDay;
                    const isEnd = ms === endDay;
                    const inRange = ms > startDay && ms < endDay;
                    return (
                      <button
                        key={ms}
                        onClick={() => pickDay(d)}
                        className={`mx-auto flex h-7 w-7 items-center justify-center rounded-md text-[11.5px] tabular-nums transition ${isStart || isEnd
                          ? 'bg-accent font-medium text-white'
                          : inRange
                            ? 'bg-accent-soft text-accent'
                            : ms === todayMs
                              ? 'font-semibold text-accent hover:bg-bg-hover'
                              : inMonth
                                ? 'text-ink hover:bg-bg-hover'
                                : 'text-ink-faint opacity-50 hover:bg-bg-hover'
                          }`}
                      >
                        {d.getDate()}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function TimeField({
  label,
  ts,
  active,
  disabled,
  onFocus,
  onTime,
}: {
  label: string;
  ts: number;
  active: boolean;
  disabled?: boolean;
  onFocus: () => void;
  onTime: (h: number, m: number) => void;
}): JSX.Element {
  // 时分选择复用定时任务的主题化 TimePanel：原生 <input type="time"> 弹的是
  // OS 绘制的时间轮（方角 + 系统底色），CSS 够不到，与主题割裂。
  const [picking, setPicking] = useState(false);
  return (
    <div
      onClick={onFocus}
      className={`relative cursor-pointer rounded-xl border px-3 py-2 transition ${active ? 'border-accent bg-accent-soft/30' : 'border-line bg-bg'
        } ${disabled ? 'opacity-60' : ''}`}
    >
      <div className="text-[11px] text-ink-faint">{label}</div>
      <div className="mt-0.5 flex items-center gap-2">
        <span className="text-ui tabular-nums text-ink">{fmtDate(ts)}</span>
        <button
          type="button"
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            setPicking(true);
          }}
          className="rounded-md border border-line bg-bg-input px-1 py-0.5 font-mono text-[11.5px] tabular-nums text-ink outline-none transition hover:border-accent disabled:cursor-default"
        >
          {fmtTime(ts)}
        </button>
      </div>
      {picking && (
        <TimePanel
          initial={fmtTime(ts)}
          // 本字段在日期范围弹窗左列顶部：向上弹会越出弹窗，改为向下展开。
          panelClassName={USAGE_TIMEPANEL_PLACEMENT}
          onConfirm={(time) => {
            const [h, m] = time.split(':').map(Number);
            if (Number.isFinite(h) && Number.isFinite(m)) onTime(h ?? 0, m ?? 0);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------- date helpers

/**
 * 用量页 TimePanel 的定位类（导出供探针 `scripts/_timepanel-probe-entry.tsx` 消费）：
 * 本字段在日期范围弹窗左列顶部，TimePanel 默认向上弹（`bottom-10`）会越出容器，
 * 故显式向下展开。**改这个值必须重跑探针** —— 探针直接 import 它，而不是抄字面量，
 * 否则改回默认向上弹时探针不会变红（实测踩到：抄字面量的探针是假测试）。
 */
export const USAGE_TIMEPANEL_PLACEMENT = 'absolute left-0 top-full z-30 mt-1';

/** 6 行 × 7 列日历网格（从所在周的周日起排 42 天）。 */
function calendarDays(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const start = new Date(first);
  start.setDate(1 - first.getDay());
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return d;
  });
}

/** 替换时间戳的日期部分，保留原时分。 */
function setDateKeepTime(ts: number, day: Date): number {
  const d = new Date(ts);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), d.getHours(), d.getMinutes()).getTime();
}

/** 替换时间戳的时分部分。 */
function setTimeOfDay(ts: number, h: number, m: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
}
