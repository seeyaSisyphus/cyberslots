/**
 * SettingsPricingPane — 设置页「计费与费率」面板（从 SettingsView 拆分以控制单文件复杂度）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, CalendarDays, CircleAlert, Info, Pencil, Plus, RefreshCw, RotateCcw, Search, Trash2 } from 'lucide-react';
import { Tip } from './Tip';
import type { HolidayCalendarStatus, OffpeakTimezone, OffpeakWindow, PricingCurrency, PricingEntry, PricingSourceEntry } from '@shared/types';
import { windowToDisplay, windowToUtc } from '@shared/offpeakWindow';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { hourLabel } from '@shared/dates';
import { useEscClose } from '../hooks/useEscClose';
import { createPortal } from 'react-dom';
import { useOverlayTransition } from '../hooks/useOverlayTransition';
import { MOTION_MODAL } from '../lib/motionTokens';
import { OFFPEAK_WINDOWS_PRESET, PricingEditRow, type PricingEditDraft } from './PricingEditRow';
import { PricingRefreshBar } from './PricingRefreshBar';
import { type PaneProps, Section, Toggle } from './SettingsPrimitives';

/** 费率管理：展示当前生效费率表（来源徽章 builtin/online/user）+ 用户自定义
 *  覆盖编辑（settings.userPricing，最高优先级来源）。编辑/新增走行内草稿，
 *  保存即 commit → 主进程 setUserPricing 同步生效；恢复默认 = 删对应覆盖。 */


/** 费率条目原币：缺省 = usd（兼容旧数据）。 */
export function pricingCurrencyOf(e: { currency?: PricingCurrency }): PricingCurrency {
  return e.currency === 'cny' ? 'cny' : 'usd';
}

/** 原币费率数值：CNY 保留 2 位（官网人民币标价精度），USD 最多 4 位。 */
export function fmtPricingRate(v: number, c: PricingCurrency): string {
  return `${c === 'cny' ? '¥' : '$'}${String(+(v.toFixed(c === 'cny' ? 2 : 4)))}`;
}

/** 错峰窗口编辑/展示时区：缺省 = utc（兼容旧数据）。 */
export function offpeakTimezoneOf(e: { offpeak?: { timezone?: OffpeakTimezone } }): OffpeakTimezone {
  return e.offpeak?.timezone === 'beijing' ? 'beijing' : 'utc';
}

/** 按展示时区格式化窗口列表（存储值恒为 UTC）。 */
export function fmtPricingWindows(windows: readonly OffpeakWindow[], timezone: OffpeakTimezone): string {
  return windows.map((w) => {
    const d = windowToDisplay(w, timezone);
    return `${hourLabel(d.start)}–${hourLabel(d.end)}`;
  }).join('  ');
}

export type PricingSortKey = 'model' | 'input' | 'output' | 'cacheRead' | 'offpeak' | 'source';

/** 排序取值：币种不同的费率先按 cnyRate 折算成 USD 再比，避免 ¥10 > $9 这类误排。 */
export function pricingSortValue(e: PricingSourceEntry, key: PricingSortKey, cnyRate: number): number | string {
  const usd = (v: number): number => (pricingCurrencyOf(e) === 'cny' ? v / cnyRate : v);
  switch (key) {
    case 'model':
      return e.model;
    case 'input':
      return usd(e.input);
    case 'output':
      return usd(e.output);
    case 'cacheRead':
      return usd(e.cacheRead);
    case 'offpeak':
      return e.offpeak ? 1 : 0;
    case 'source':
      return e.source === 'user' ? 0 : e.source === 'online' ? 1 : 2;
  }
}

export function draftFromEntry(e: PricingSourceEntry): PricingEditDraft {
  const currency: PricingCurrency = e.currency === 'cny' ? 'cny' : 'usd';
  const timezone = offpeakTimezoneOf(e);
  return {
    model: e.model,
    currency,
    input: String(e.input),
    output: String(e.output),
    cacheRead: String(e.cacheRead),
    contextTiers: (e.contextTiers ?? []).map((t) => ({
      max: t.max === undefined ? '' : String(t.max),
      input: String(t.input),
      output: String(t.output),
      cacheRead: String(t.cacheRead),
    })),
    offpeak: !!e.offpeak,
    opInput: String(e.offpeak?.input ?? e.input / 2),
    opOutput: String(e.offpeak?.output ?? e.output / 2),
    opCacheRead: String(e.offpeak?.cacheRead ?? e.cacheRead / 2),
    windowsTimezone: timezone,
    windows: e.offpeak?.windows.length
      ? e.offpeak.windows.map((w) => {
          const d = windowToDisplay(w, timezone);
          return { start: String(d.start), end: String(d.end) };
        })
      : OFFPEAK_WINDOWS_PRESET.map((w) => ({ ...w })),
    workdaysOnly: !!e.offpeak?.workdaysOnly,
  };
}

export function PricingPane({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  // 表内数值按各行官方原币展示/编辑（USD 模型 $、国内模型 ¥），
  // 这里的 displayCurrency 只控制用量页汇总币种；cnyRate 同时用于主进程把
  // CNY 原价条目折算成 USD 汇总。
  const [table, setTable] = useState<PricingSourceEntry[] | null>(null);
  const [query, setQuery] = useState('');
  /** 正在编辑的行：模型 key；'__add__' = 新增行（弹窗）。 */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<PricingEditDraft | null>(null);
  const [err, setErr] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const addTransition = useOverlayTransition(addOpen, MOTION_MODAL);
  const closeAddModal = (): void => { setAddOpen(false); setErr(''); setEditing(null); setDraft(null); };
  useEscClose(addOpen, closeAddModal);
  const userPricing = settings.userPricing ?? [];
  const excluded = settings.pricingExcluded ?? [];
  /** 非工作日日历状态（法定节假日 + 调休补班）——「非工作日全天谷价」的判定依据。
   *  数据源是第三方开放镜像，取不到时降级为只认周末；这里把降级态透出到界面。
   *
   *  三态必须分开，不能把「查询失败」压成「未加载」：失败时主进程实际已按
   *  「只认周末」计费，若沿用 null 走「未加载」分支，编辑行会向用户断言
   *  「按法定工作日口径判定」而状态条整体消失 —— 既误导又抽掉重试入口。
   *    undefined = 加载中 / null = 查询失败（按降级态渲染，保留刷新按钮）。 */
  const [calendar, setCalendar] = useState<HolidayCalendarStatus | null | undefined>(undefined);
  const [calendarRefreshing, setCalendarRefreshing] = useState(false);
  const reloadCalendar = useCallback((): void => {
    void window.cyberslots
      .holidayCalendarStatus()
      .then(setCalendar)
      .catch(() => setCalendar(null));
  }, []);
  useEffect(() => {
    reloadCalendar();
  }, [reloadCalendar]);
  const refreshCalendar = (): void => {
    setCalendarRefreshing(true);
    void window.cyberslots
      .holidayCalendarRefresh()
      .then(setCalendar)
      .catch(() => reloadCalendar())
      .finally(() => setCalendarRefreshing(false));
  };
  /** 降级态：日历没拿到（查询失败，或当年确无数据）—— 计费实际只认周末。
   *  加载中（undefined）**不算**降级，避免首帧闪一下黄标。
   *  查询失败（null）保守按降级提示：无法确知主进程状态时，宁可多提示，不可谎报已生效。 */
  const calendarDegraded = calendar === null || (calendar !== undefined && calendar.currentYearReady === false);

  // 打开页/覆盖变更后重拉生效表（来源徽章与生效值随覆盖即时刷新）。
  useEffect(() => {
    let alive = true;
    void window.cyberslots
      .pricingTable()
      .then((r) => {
        if (alive) setTable(r);
      })
      .catch(() => {
        if (alive) setTable([]);
      });
    return () => {
      alive = false;
    };
  }, [settings.userPricing, settings.pricingExcluded]);

  /** 在线费率表刷新后的重拉（表值可能整批变化：上游改价/新增型号）。
   *  与首帧加载不同，这里不需要 alive 护栏：按钮事件里不存在「已卸载」的迟到写入
   *  语义（重新挂载时 effect 会重拉一次，晚到的 setState 只会被 React 丢弃）。 */
  const reloadTable = useCallback((): void => {
    void window.cyberslots.pricingTable().then(setTable).catch(() => setTable([]));
  }, []);

  const cnyRate = settings.cnyRate;
  const filtered = useMemo(
    () => (table ?? []).filter((e) => !query.trim() || e.model.includes(query.trim().toLowerCase())),
    [table, query],
  );
  // 排序：默认模型名升序（与主进程返回顺序一致）；再次点击切换方向。
  const [sort, setSort] = useState<{ key: PricingSortKey; dir: 'asc' | 'desc' }>({ key: 'model', dir: 'asc' });
  const sorted = useMemo(() => {
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const av = pricingSortValue(a, sort.key, cnyRate);
      const bv = pricingSortValue(b, sort.key, cnyRate);
      if (typeof av === 'string') {
        return dir * av.localeCompare(bv as string, settings.language === 'zh' ? 'zh-Hans-CN' : 'en', { numeric: true, sensitivity: 'base' });
      }
      return dir * ((av as number) - (bv as number));
    });
  }, [filtered, sort, cnyRate, settings.language]);

  const toggleSort = (key: PricingSortKey): void => {
    setSort((prev) => {
      if (prev.key === key) return { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
      return { key, dir: key === 'model' || key === 'source' ? 'asc' : 'desc' };
    });
  };

  const startEdit = (e: PricingSourceEntry): void => {
    setErr('');
    setEditing(e.model);
    setDraft(draftFromEntry(e));
  };
  const startAdd = (): void => {
    setErr('');
    setEditing('__add__');
    setDraft({
      model: '', currency: 'usd', input: '', output: '', cacheRead: '',
      contextTiers: [],
      offpeak: false, opInput: '', opOutput: '', opCacheRead: '',
      windowsTimezone: 'utc',
      windows: OFFPEAK_WINDOWS_PRESET.map((w) => ({ ...w })),
      workdaysOnly: false,
    });
    setAddOpen(true);
  };
  const cancelEdit = (): void => {
    setErr('');
    setEditing(null);
    setDraft(null);
    setAddOpen(false);
  };

  const saveDraft = (): void => {
    if (!draft) return;
    const num = (v: string): number | null => {
      const n = Number(v);
      return v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null;
    };
    const model = draft.model.trim().toLowerCase();
    if (editing === '__add__' && !model) {
      setErr(t('pricingModelRequired'));
      return;
    }
    const i = num(draft.input);
    const o = num(draft.output);
    const c = draft.cacheRead.trim() === '' ? 0 : num(draft.cacheRead);
    if (i === null || o === null || c === null) {
      setErr(t('pricingInvalid'));
      return;
    }
    const entry: PricingEntry = { model, currency: draft.currency, input: i, output: o, cacheRead: c };
    if (draft.contextTiers.length > 0) {
      const parsed: PricingEntry['contextTiers'] = [];
      for (const tier of draft.contextTiers) {
        const ti = num(tier.input);
        const to = num(tier.output);
        const tc = num(tier.cacheRead);
        if (ti === null || to === null || tc === null) {
          setErr(t('pricingInvalid'));
          return;
        }
        const maxText = tier.max.trim();
        let max: number | undefined;
        if (maxText !== '') {
          const maxNum = num(maxText);
          if (maxNum === null) {
            setErr(t('pricingInvalid'));
            return;
          }
          max = maxNum;
        }
        parsed.push({
          input: ti,
          output: to,
          cacheRead: tc,
          ...(max !== undefined ? { max } : {}),
        });
      }
      parsed.sort((a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY));
      for (let k = 1; k < parsed.length; k += 1) {
        if (parsed[k - 1]?.max === parsed[k]?.max) {
          setErr(t('pricingInvalid'));
          return;
        }
      }
      entry.contextTiers = parsed;
    }
    if (draft.offpeak) {
      const oi = num(draft.opInput);
      const oo = num(draft.opOutput);
      const oc = num(draft.opCacheRead);
      if (oi === null || oo === null || oc === null) {
        setErr(t('pricingInvalid'));
        return;
      }
      // 窗口校验：至少一条，UTC 0–24，start ≠ end（允许跨午夜环绕）。
      const hour = (v: string): number | null => {
        const n = Number(v);
        return v.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 24 ? n : null;
      };
      const ws: Array<{ start: number; end: number }> = [];
      for (const w of draft.windows) {
        const s = hour(w.start);
        const e2 = hour(w.end);
        if (s === null || e2 === null || s === e2) {
          setErr(t('pricingInvalid'));
          return;
        }
        const stored = windowToUtc({ start: s, end: e2 }, draft.windowsTimezone);
        if (stored.start === stored.end) {
          setErr(t('pricingInvalid'));
          return;
        }
        ws.push(stored);
      }
      if (ws.length === 0) {
        setErr(t('pricingInvalid'));
        return;
      }
      entry.offpeak = { input: oi, output: oo, cacheRead: oc, windows: ws };
      // 时区**显式落两档**，不能只在 beijing 时落：timezone 是「哪一天算非工作日」
      // 的判定输入（计费语义），省略会让「切到 UTC 保存」把口径变更藏进缺省值，
      // 用户以为只是显示切换。显式落值也让指纹稳定可比。
      entry.offpeak.timezone = draft.windowsTimezone;
      // 非工作日全天谷价：只有勾选才落字段（缺省 = 旧行为，兼容存量条目）。
      if (draft.workdaysOnly) entry.offpeak.workdaysOnly = true;
    }
    commit({
      userPricing: [...userPricing.filter((e) => e.model !== model), entry],
      pricingExcluded: excluded.filter((m) => m !== model),
    });
    cancelEdit();
  };

  // ---- 冲突提示（用户值 vs 官方最新值不一致；忽略后官方值再变才重现） ----
  const [conflict, setConflict] = useState<{ entry: PricingSourceEntry; x: number; y: number } | null>(null);
  useEscClose(conflict !== null, () => setConflict(null));
  const hasConflict = (e: PricingSourceEntry): boolean =>
    e.source === 'user' && !!e.official && e.userFp !== e.official.fp && e.ignoredSyncFp !== e.official.fp;
  /** 同步官方值 = 删除用户覆盖（值即回落官方，来源徽章同步归位）。 */
  const syncOfficial = (model: string): void => {
    commit({ userPricing: userPricing.filter((u) => u.model !== model) });
    setConflict(null);
  };
  /** 忽略 = 记录官方当前值指纹，官方值再变（指纹不同）前不再提示。 */
  const ignoreOfficial = (model: string, fp: string): void => {
    commit({ userPricing: userPricing.map((u) => (u.model === model ? { ...u, ignoredSyncFp: fp } : u)) });
    setConflict(null);
  };

  const grid = 'grid grid-cols-[minmax(0,1fr)_5.5rem_5.5rem_6rem_4.5rem_4.5rem_6.5rem] items-center gap-x-2';
  const inputCls = 'w-20 rounded-lg border border-line bg-bg-input px-2 py-1 text-right text-ui tabular-nums outline-none placeholder:text-ink-faint focus:border-accent';
  const tzLabel = (tz: OffpeakTimezone): string => (tz === 'beijing' ? t('pricingTimezoneBeijing') : t('pricingTimezoneUtc'));
  const sortHead = (label: string, key: PricingSortKey, align: 'left' | 'center' | 'right' = 'right'): JSX.Element => {
    const active = sort.key === key;
    const Icon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    // 右对齐/居中的表头：排序图标绝对定位到按钮右外侧，不参与布局 ——
    // 隐藏时表头文字右边缘/中心与单元格数值严格对齐，不会出现“空了一截”。
    const iconCls =
      align === 'left'
        ? `shrink-0 self-center transition-opacity ${active ? 'text-accent' : 'opacity-0 group-hover:opacity-100'}`
        : `absolute -right-3.5 top-1/2 -translate-y-1/2 transition-opacity ${active ? 'text-accent' : 'opacity-0 group-hover:opacity-100'}`;
    return (
      <Tip content={label} side="bottom">
      <button
        type="button"
        onClick={() => toggleSort(key)}
        className={`group relative flex cursor-pointer items-baseline transition ${
          align === 'right' ? 'justify-end' : align === 'center' ? 'justify-center' : ''
        } ${active ? 'font-medium text-ink' : 'text-ink-faint hover:text-ink'}`}
      >
        <span>{label}</span>
        <Icon size={11} className={iconCls} />
      </button>
      </Tip>
    );
  };

  return (
    <div className="space-y-5">
      <Section title={t('settingsPricing')}>
        {/* 汇总币种切换：只影响用量页费用合计；下面表格按各行原币展示/编辑。 */}
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-ink-faint">{t('pricingCurrency')}</span>
            <div className="flex rounded-lg border border-line bg-bg-input p-0.5">
              {(['usd', 'cny'] as const).map((cur) => (
                <button
                  key={cur}
                  onClick={() => commit({ displayCurrency: cur })}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    settings.displayCurrency === cur ? 'bg-accent text-white' : 'text-ink-soft hover:text-ink'
                  }`}
                >
                  {cur === 'usd' ? '$ USD' : '¥ CNY'}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-1.5">
            <span className="text-[11px] text-ink-faint">{t('pricingCnyRate')}</span>
            <input
              type="number"
              step="0.01"
              min="0.01"
              value={settings.cnyRate}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) commit({ cnyRate: v });
              }}
              className="w-16 rounded-lg border border-line bg-bg-input px-2 py-1 text-right text-ui tabular-nums outline-none focus:border-accent"
            />
            <span className="text-[11px] text-ink-faint">{t('pricingCnyRateHint')}</span>
          </label>
          <span className="text-[11px] text-ink-faint">{t('pricingSummaryOnlyHint')}</span>
        </div>
        {/* 用量按渠道自动合并（总开关）：只影响用量页「按模型」列表的分组与显示名，
            不改费率表条目、不改合计。默认关；关闭时输出与历史逐字段一致。 */}
        <div className="mb-3 flex flex-wrap items-center gap-2.5">
          <Toggle
            checked={settings.usageGrouping?.enabled === true}
            onChange={(v) => commit({ usageGrouping: { enabled: v } })}
            ariaLabel={t('pricingAutoGroup')}
          />
          <span className="text-ui font-medium text-ink-soft">{t('pricingAutoGroup')}</span>
          <span className="text-[11px] text-ink-faint">{t('pricingAutoGroupHint')}</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative flex-1 max-w-xs">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
            <input
              value={query}
              placeholder={t('pricingSearchPlaceholder')}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full rounded-lg border border-line bg-bg-input py-1.5 pl-7 pr-2.5 text-ui outline-none placeholder:text-ink-faint"
            />
          </div>
          {userPricing.length > 0 && (
            <button
              onClick={() => commit({ userPricing: [] })}
              className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <RotateCcw size={13} /> {t('pricingResetAll')}
            </button>
          )}
          <button
            onClick={startAdd}
            className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Plus size={13} /> {t('pricingAdd')}
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('pricingHint')}</p>
        <p className="mt-1 text-[11px] leading-5 text-ink-faint">
          {t('pricingUnitNote')} · {t('usageCostHint')}
        </p>
        {/* 在线费率表现状 + 手动刷新（跳过 7 天节流）：用量页出现「—」时，
            用户要能分辨「上游没价」与「本机缓存旧」，并有一条自助出路。 */}
        <PricingRefreshBar onRefreshed={reloadTable} />
        {/* 非工作日日历状态：不引入全局开关（是否启用是每行费率自己的事），
            这里只交代「判定依据从哪来 + 当前是否降级」与手动刷新入口。
            查询失败（calendar === null）时**照常渲染**并显示降级态 —— 抽掉状态条
            会让用户既看不到降级、也失去刷新入口。 */}
        {calendar !== undefined && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
            <span className="text-ink-faint">{t('pricingCalendarLabel')}</span>
            {calendar !== null && calendar.currentYearReady ? (
              <span className="text-ink-soft">{t('pricingCalendarReady', { y: new Date().getFullYear() })}</span>
            ) : (
              <span className="flex items-center gap-1 text-warn">
                <CircleAlert size={12} />
                {calendar === null
                  ? t('pricingCalendarUnavailable')
                  : t('pricingCalendarDegraded', { y: new Date().getFullYear() })}
              </span>
            )}
            {calendar !== null && calendar.years.length > 0 && (
              <span className="text-ink-faint">
                {t('pricingCalendarYears', {
                  // 年份项只出「年 · 节假日/补班」数字，不用任何 CJK 标点 ——
                  // 括号由 i18n 模板承载，否则英文界面会混进全角括号（契约 206）。
                  list: calendar.years.map((y) => `${y.year} · ${y.offDays}/${y.workDays}`).join('  '),
                })}
              </span>
            )}
            {/* 历史年份缺口：费用对历史回合逐条重算，缺年份的法定节假日会被按高峰
                计价（偏高）。这不影响新回合，但会让旧对话的费用显示虚高 —— 明说。 */}
            {calendar !== null && calendar.missingYears.length > 0 && (
              <span className="flex items-center gap-1 text-warn">
                <CircleAlert size={12} />
                {t('pricingCalendarMissingYears', { list: calendar.missingYears.join(' / ') })}
              </span>
            )}
            <button
              onClick={refreshCalendar}
              disabled={calendarRefreshing}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
            >
              {calendarRefreshing ? <BrandSpinner size={11} /> : <RefreshCw size={11} />}
              {t('pricingCalendarRefresh')}
            </button>
            <Tip content={t('pricingCalendarTip')} side="bottom">
              <span className="cursor-help text-ink-faint">
                <Info size={12} />
              </span>
            </Tip>
          </div>
        )}
      </Section>
      {/* 表格：单一滚动容器 + header sticky 吸顶 — 滚动只发生在表格区域内，
          不撑开设置页；header 与行同容器同宽，列不随滚动条占位错位。 */}
      <div className="max-h-[55vh] overflow-y-auto overflow-x-hidden rounded-xl border border-line">
        <div className={`${grid} sticky top-0 z-10 border-b border-line bg-bg-input px-4 py-2 text-[11px] text-ink-faint`}>
          {sortHead(t('usageColModel'), 'model', 'left')}
          {sortHead(t('pricingColRateInput'), 'input')}
          {sortHead(t('pricingColRateOutput'), 'output')}
          {sortHead(t('pricingColRateCache'), 'cacheRead')}
          {sortHead(t('pricingColOffpeak'), 'offpeak', 'center')}
          {sortHead(t('pricingColSource'), 'source', 'center')}
          <span />
        </div>
        {/* 新增弹窗（见下方 portal）；这里不再行内渲染 */}
        {table === null ? (
          <div className="flex items-center gap-2 px-4 py-4 text-ui text-ink-faint">
            <BrandSpinner size={13} color="var(--accent)" /> …
          </div>
        ) : sorted.length === 0 ? (
          <div className="px-4 py-4 text-ui text-ink-faint">—</div>
        ) : (
          sorted.map((e) =>
            editing === e.model && draft ? (
              <div key={e.model} className="border-b border-line px-4 py-2.5 last:border-b-0">
                <PricingEditRow draft={draft} setDraft={setDraft} err={err} isNew={false} onSave={saveDraft} onCancel={cancelEdit} inputCls={inputCls} calendarDegraded={calendarDegraded} />
              </div>
            ) : (
              <div key={e.model} className={`${grid} group border-b border-line px-4 py-2 last:border-b-0 hover:bg-bg-hover/50`}>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-ui text-ink">{e.model}</span>
                  {e.contextTiers && e.contextTiers.length > 0 && (
                    <Tip content={e.contextTiers
                        .map((t) => {
                          const c = pricingCurrencyOf(e);
                          return `≤ ${t.max ?? '∞'} tokens · ${fmtPricingRate(t.input, c)} / ${fmtPricingRate(t.output, c)} / ${fmtPricingRate(t.cacheRead, c)}`;
                        })
                        .join('\n')} side="bottom">
                    <span
                      className="shrink-0 rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-soft"
                    >
                      {t('pricingContextTierBadge')}×{e.contextTiers.length}
                    </span>
                    </Tip>
                  )}
                </span>
                <span className="text-right text-ui tabular-nums text-ink-soft">{fmtPricingRate(e.input, pricingCurrencyOf(e))}</span>
                <span className="text-right text-ui tabular-nums text-ink-soft">{fmtPricingRate(e.output, pricingCurrencyOf(e))}</span>
                <span className="text-right text-ui tabular-nums text-ink-soft">{fmtPricingRate(e.cacheRead, pricingCurrencyOf(e))}</span>
                <span className="flex items-center justify-center">
                  {e.offpeak && (
                    <Tip content={`${t('pricingOffpeakHint')}: ${fmtPricingRate(e.offpeak.input, pricingCurrencyOf(e))} / ${fmtPricingRate(e.offpeak.output, pricingCurrencyOf(e))} / ${fmtPricingRate(e.offpeak.cacheRead, pricingCurrencyOf(e))}\n${t('pricingWindows')} (${tzLabel(offpeakTimezoneOf(e))}): ${fmtPricingWindows(e.offpeak.windows, offpeakTimezoneOf(e))}${e.offpeak.workdaysOnly ? `\n${t('pricingWorkdaysOnly')}` : ''}`} side="bottom">
                    <span className="flex items-center gap-0.5 whitespace-nowrap rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-soft">
                      <span className="relative -top-px">{t('pricingColOffpeak')}</span>
                      {/* 日历条件用图标标记而非文字后缀：该列固定 4.5rem=72px，
                          「错峰 · 非工作日」在中文下折 2 行、英文 Off-peak ·
                          non-workdays 折 4 行，会把整行撑高（实测）。图标语言无关、
                          恒占位，详情由悬浮提示承载。
                          光学校正：文字 -top-px 上移 1px 对齐行水平中轴，
                          图标 top-[0.5px] 下移 0.5px 消除日历顶挂环带来的视心偏高。 */}
                      {e.offpeak.workdaysOnly && <CalendarDays size={10} className="relative top-[0.5px] shrink-0 text-accent" />}
                    </span>
                    </Tip>
                  )}
                </span>
                <span
                  className={`justify-self-center rounded px-1.5 py-0.5 text-[10px] ${
                    e.source === 'user' ? 'bg-accent/10 text-accent' : e.source === 'online' ? 'bg-info/10 text-info' : 'bg-bg-active text-ink-faint'
                  }`}
                >
                  {e.source === 'user' ? t('pricingSourceUser') : e.source === 'online' ? t('pricingSourceOnline') : t('pricingSourceBuiltin')}
                </span>
                <span className="flex items-center justify-end gap-0.5">
                  {hasConflict(e) && (
                    <Tip content={t('pricingConflictBadge')}>
                    <button
                      onClick={(ev) => {
                        const r = ev.currentTarget.getBoundingClientRect();
                        setConflict({ entry: e, x: r.left, y: r.bottom + 6 });
                      }}
                      className="rounded-md p-1 text-warn transition hover:bg-bg-hover"
                    >
                      <CircleAlert size={13} />
                    </button>
                    </Tip>
                  )}
                  <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                    <Tip content={t('pricingEdit')}><button onClick={() => startEdit(e)} className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink">
                      <Pencil size={13} />
                    </button></Tip>
                    <Tip content={e.source === 'user' ? t('pricingDelete') : t('pricingExclude')}>
                    <button
                      onClick={() => {
                        setTable((prev) => (prev ? prev.filter((x) => x.model !== e.model) : prev));
                        if (e.source === 'user') {
                          commit({ userPricing: userPricing.filter((x) => x.model !== e.model) });
                        } else {
                          commit({ pricingExcluded: [...excluded.filter((m) => m !== e.model), e.model] });
                        }
                      }}
                      className="rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                    >
                      <Trash2 size={13} />
                    </button>
                    </Tip>
                  </span>
                </span>
              </div>
            ),
          )
        )}
      </div>

      {/* 已排除来源行：不在上方表格显示，也不参与费用估算；用户覆盖可复活。 */}
      {excluded.length > 0 && (
        <div className="rounded-xl border border-line bg-bg-panel p-3">
          <div className="flex items-center gap-2">
            <h3 className="text-ui font-medium text-ink">{t('pricingExcludedTitle')}</h3>
            <span className="text-[11px] text-ink-faint">{t('pricingExcludedCount', { n: excluded.length })}</span>
            <button
              onClick={() => commit({ pricingExcluded: [] })}
              className="ml-auto flex items-center gap-1 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
            >
              <RotateCcw size={13} /> {t('pricingRestoreAll')}
            </button>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {excluded.map((m) => (
              <span key={m} className="flex items-center gap-1 rounded-md border border-line bg-bg-input px-1.5 py-0.5 font-mono text-[11px] text-ink-soft">
                {m}
                <Tip content={t('pricingRestore')}>
                <button
                  onClick={() => commit({ pricingExcluded: excluded.filter((x) => x !== m) })}
                  className="rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <RotateCcw size={11} />
                </button>
                </Tip>
              </span>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('pricingExcludedHint')}</p>
        </div>
      )}

      {/* 冲突详情浮层：portal 到 body（表格滚动容器会裁 absolute 浮层）；
          全屏透明遮罩点击关闭 + Esc 关闭。 */}
      {conflict && createPortal(
        <>
          <div data-airspace-safe="settings-view-overlay" className="fixed inset-0 z-50" onClick={() => setConflict(null)} />
          <div
            className="fixed z-50 w-72 rounded-xl border border-line bg-bg-panel p-3 shadow-2xl"
            style={{
              left: Math.min(conflict.x, window.innerWidth - 300),
              top: Math.min(conflict.y, window.innerHeight - 230),
            }}
          >
            <div className="mb-2 flex items-center gap-1.5 text-ui font-medium text-warn">
              <CircleAlert size={13} />
              {t('pricingConflictTitle')}
              <span className="ml-auto rounded bg-bg-active px-1.5 py-0.5 text-[10px] text-ink-faint">
                {conflict.entry.official!.origin === 'online' ? t('pricingSourceOnline') : t('pricingSourceBuiltin')}
              </span>
            </div>
            <div className="space-y-1 font-mono text-[11px] text-ink-soft">
              <div className="truncate text-ink">{conflict.entry.model}</div>
              <div>
                {t('pricingColRateInput')} {fmtPricingRate(conflict.entry.official!.input, conflict.entry.official!.currency)} ·{' '}
                {t('pricingColRateOutput')} {fmtPricingRate(conflict.entry.official!.output, conflict.entry.official!.currency)} ·{' '}
                {t('pricingColRateCache')} {fmtPricingRate(conflict.entry.official!.cacheRead, conflict.entry.official!.currency)}
              </div>
              {conflict.entry.official!.contextTiers && conflict.entry.official!.contextTiers.length > 0 && (
                <div>
                  {t('pricingContextTiers')}:{' '}
                  {conflict.entry.official!.contextTiers
                    .map((ct) => {
                      const c = conflict.entry.official!.currency;
                      return `≤${ct.max ?? '∞'} ${fmtPricingRate(ct.input, c)}/${fmtPricingRate(ct.output, c)}/${fmtPricingRate(ct.cacheRead, c)}`;
                    })
                    .join('  ')}
                </div>
              )}
              {conflict.entry.official!.offpeak && (
                <div>
                  {t('pricingColOffpeak')} {fmtPricingRate(conflict.entry.official!.offpeak!.input, conflict.entry.official!.currency)} /{' '}
                  {fmtPricingRate(conflict.entry.official!.offpeak!.output, conflict.entry.official!.currency)} ·{' '}
                  {t('pricingWindows')} ({tzLabel(offpeakTimezoneOf(conflict.entry.official!))}) {fmtPricingWindows(conflict.entry.official!.offpeak!.windows, offpeakTimezoneOf(conflict.entry.official!))}
                  {/* 日历条件是本次冲突最常见的成因（官方条目新带 workdaysOnly），
                      这里不写出来，用户会看到官方档与自己「逐字相同」而误判为
                      只是时段写法不同，随手同步却不明白引入了什么。 */}
                  {conflict.entry.official!.offpeak!.workdaysOnly && <div>{t('pricingWorkdaysOnly')}</div>}
                </div>
              )}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={() => syncOfficial(conflict.entry.model)}
                className="rounded-lg bg-accent px-2.5 py-1 text-ui font-medium text-white transition hover:opacity-90"
              >
                {t('pricingConflictSync')}
              </button>
              <button
                onClick={() => ignoreOfficial(conflict.entry.model, conflict.entry.official!.fp)}
                className="rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
              >
                {t('pricingConflictIgnore')}
              </button>
            </div>
          </div>
        </>,
        document.body,
      )}

      {/* 新增费率弹窗 */}
      {addTransition.mounted && createPortal(
        <div
          data-airspace-safe="settings-view-overlay"
          className={`fixed inset-0 z-40 flex items-center justify-center modal-backdrop ${addTransition.stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
        >
          <div
            className={`w-[640px] max-h-[80vh] overflow-y-auto rounded-2xl border border-line bg-bg p-5 shadow-2xl ${addTransition.stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
          >
            <h3 className="mb-4 text-base font-medium text-ink">{t('pricingAdd')}</h3>
            {draft && (
              <PricingEditRow draft={draft} setDraft={setDraft} err={err} isNew onSave={saveDraft} onCancel={closeAddModal} inputCls={inputCls} calendarDegraded={calendarDegraded} />
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
