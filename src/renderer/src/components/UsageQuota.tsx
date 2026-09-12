/**
 * UsageQuota — 用量/余量共享 UI：
 * - useProviderQuotas：供应商套餐余量查询 hook（主进程代查带缓存）
 * - QuotaRow：单个供应商余量行（kimi/minimax 时间窗徽章、deepseek 余额）
 * - UsageQuickButton：侧栏底部入口（悬浮 → 今日用量精简小窗；点击 → 用量大窗）
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CalendarDays, ChevronRight, CircleGauge, Clock } from 'lucide-react';
import { Tip } from './Tip';


import type { AgyActiveQuota, OmpQuota, OmpQuotaWindow, ProviderQuotaInfo, QuotaProviderId, UsageStatsResult } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useMenuAnimation, MENU_SWAP_MS } from '../hooks/useMenuAnimation';
import { BrandSpinner } from './brand';
import { agyWindowLabel, useT, type MsgKey } from '../i18n';

export const QUOTA_LABELS: Record<QuotaProviderId, string> = {
  kimi: 'Kimi',
  minimax: 'MiniMax',
  deepseek: 'DeepSeek',
};

// -------------------------------------------------------------- helpers

export function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

/** 大数短格式：zh 用 万/亿，en 用 k/M/B。 */
export function fmtShort(n: number, lang: 'zh' | 'en'): string {
  if (lang === 'zh') {
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`;
    return fmtInt(n);
  }
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return fmtInt(n);
}

function fmtMoney(v: number, sym: string, eps: number): string {
  if (v >= 1000) return `${sym}${Math.round(v).toLocaleString('en-US')}`;
  if (v >= eps) return `${sym}${v.toFixed(2)}`;
  return `<${sym}${eps.toFixed(2)}`;
}

/** 估算费用格式：costUsd 汇总值按显示币种折算（CNY 显示时按汇率换算）。
 *  USD: $1,234 / $12.34 / $0.05 / <$0.01；CNY: ¥8,856 / ¥88.56 / ¥0.36 / <¥0.07。 */
export function fmtCost(usd: number, currency: 'usd' | 'cny' = 'usd', rate = 7.2): string {
  if (!Number.isFinite(usd) || usd <= 0) return currency === 'cny' ? '¥0' : '$0';
  const v = currency === 'cny' ? usd * rate : usd;
  const sym = currency === 'cny' ? '¥' : '$';
  const eps = currency === 'cny' ? 0.07 : 0.01; // 极小额阈值（CNY 按汇率放大）
  return fmtMoney(v, sym, eps);
}

/** 原币金额格式（单条回答费用用）：¥/CNY 与 $/USD 都精确到 0.01。
 *  USD: $1,234 / $0.05 / <$0.01；CNY: ¥8,856 / ¥0.36 / <¥0.01。 */
export function fmtCostNative(value: number, currency: 'usd' | 'cny'): string {
  if (!Number.isFinite(value) || value <= 0) return currency === 'cny' ? '¥0' : '$0';
  return fmtMoney(value, currency === 'cny' ? '¥' : '$', 0.01);
}

/** 重置倒计时（cc-switch 同款）：>24h 显示 Nd Nh，否则 Nh Nm / Nm。 */
function countdown(resetsAt?: number): string | null {
  if (!resetsAt) return null;
  const diff = resetsAt - Date.now();
  if (diff <= 0) return null;
  const hours = Math.floor(diff / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  if (hours > 24) return `${Math.floor(hours / 24)}d${hours % 24}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  return `${minutes}m`;
}

/** 已用百分比 → 颜色（离上限越近越警示）。 */
function utilColor(u: number): string {
  if (u >= 90) return 'text-err';
  if (u >= 70) return 'text-warn';
  return 'text-ok';
}

/** 剩余百分比 → 颜色（与 Antigravity 切号弹窗一致：>30 绿 / 10–30 橙 / <10 红）。 */
function remainColor(remain: number): string {
  if (remain > 30) return 'text-ok';
  if (remain > 10) return 'text-warn';
  return 'text-err';
}

/** Antigravity 分组名已在主进程归一为时间窗标签（5小时/7天），直接展示。 */

function currencySymbol(c: string): string {
  if (c === 'CNY' || c === 'RMB') return '¥';
  if (c === 'USD') return '$';
  return `${c} `;
}

// ----------------------------------------------------------------- hook

/** 供应商余量：active 期间拉取一次（主进程 5 分钟缓存兜底重复调用）。
 *  undefined = 加载中；[] = 无已配置 key 的供应商。
 *  refreshing 驱动刷新按钮旋转动效 — 请求期间持续转，完成即停。 */
export function useProviderQuotas(active: boolean): {
  quotas: ProviderQuotaInfo[] | undefined;
  refreshing: boolean;
  refresh: (force?: boolean) => void;
} {
  const [quotas, setQuotas] = useState<ProviderQuotaInfo[] | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback((force = false): void => {
    setRefreshing(true);
    // 最短旋转 600ms — 命中缓存瞬回时图标也能完整转一下，
    // 用户能确认动作确实执行过。
    const minSpin = new Promise((r) => setTimeout(r, 600));
    const query = window.cyberslots
      .providerQuota(force)
      .then(setQuotas)
      .catch(() => setQuotas([]));
    void Promise.all([query, minSpin]).finally(() => setRefreshing(false));
  }, []);
  useEffect(() => {
    if (active) refresh();
  }, [active, refresh]);
  return { quotas, refreshing, refresh };
}

/** 当前活动 Antigravity 账号的额度（只 1 次往返，与切号弹窗扫全账号解耦）。
 *  undefined = 加载中；无活动账号时 email 为空（渲染侧据此隐藏行，同 providerQuota 只显已配置供应商）。 */
export function useActiveAgyQuota(active: boolean): {
  quota: AgyActiveQuota | undefined;
  refreshing: boolean;
  refresh: (force?: boolean) => void;
} {
  const [quota, setQuota] = useState<AgyActiveQuota | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback((force = false): void => {
    setRefreshing(true);
    const minSpin = new Promise((r) => setTimeout(r, 600));
    const query = window.cyberslots
      .agyActiveQuota(force)
      .then(setQuota)
      .catch(() => setQuota({ ok: false, groups: [], queriedAt: Date.now() }));
    void Promise.all([query, minSpin]).finally(() => setRefreshing(false));
  }, []);
  useEffect(() => {
    if (active) refresh();
  }, [active, refresh]);
  return { quota, refreshing, refresh };
}

/** omp 全部 Google 账号的 Claude 系列余量（`omp usage --json`）。
 *  undefined = 加载中；accounts=[] = 无 omp 凭据或无 Claude quota。 */
export function useOmpQuota(active: boolean): {
  quota: OmpQuota | undefined;
  refreshing: boolean;
  refresh: (force?: boolean) => void;
} {
  const [quota, setQuota] = useState<OmpQuota | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback((force = false): void => {
    setRefreshing(true);
    const { promise: minSpin, resolve: spinDone } = Promise.withResolvers<void>();
    setTimeout(spinDone, 600);
    const query = window.cyberslots
      .ompQuota(force)
      .then(setQuota)
      .catch(() => setQuota({ ok: false, accounts: [], queriedAt: Date.now() }));
    void Promise.all([query, minSpin]).finally(() => setRefreshing(false));
  }, []);
  useEffect(() => {
    if (active) refresh();
  }, [active, refresh]);
  return { quota, refreshing, refresh };
}
/** windowId/resetsAt → 是否为 7d/weekly 周额度窗口。 */
function isWeekly(w: OmpQuotaWindow): boolean {
  const lo = w.windowId.toLowerCase();
  if (lo === 'weekly' || lo === '7d' || lo === '7day') return true;
  if (w.resetsAt && w.resetsAt - Date.now() > 86_400_000) return true;
  return false;
}

/** window 智能本地化标签（区分 5小时 与 7天周额度）。 */
function windowLabel(w: OmpQuotaWindow, t: (k: MsgKey) => string): string {
  if (isWeekly(w)) return t('quota7d');
  const lo = w.windowId.toLowerCase();
  // OMP 对接 Google Antigravity 的短期滚动窗（命名为 daily）统一恒定归一为 5小时
  if (lo === '5h' || lo === '5hour' || lo === 'daily') return t('quota5h');
  return w.windowLabel || w.windowId;
}

function familyTheme(family?: string): { badge: string; name: string } {
  if (family === 'gemini') {
    return {
      badge: 'border border-blue-500/25 bg-blue-500/10 text-blue-600 dark:text-blue-400',
      name: 'Gemini',
    };
  }
  if (family === 'claude') {
    return {
      badge: 'border border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400',
      name: 'Claude',
    };
  }
  return {
    badge: 'border border-line bg-bg-hover text-ink-soft',
    name: family ? family.toUpperCase() : 'Model',
  };
}

interface AccountFamilyGroup {
  family: string;
  windows: OmpQuotaWindow[];
}

const FAMILY_ORDER: Record<string, number> = { claude: 0, gemini: 1, openai: 2 };

function groupWindowsByFamily(windows: OmpQuotaWindow[]): AccountFamilyGroup[] {
  const grouped: Record<string, OmpQuotaWindow[]> = {};
  for (const w of windows) {
    const f = w.family ?? 'claude';
    (grouped[f] ??= []).push(w);
  }
  return Object.keys(grouped)
    .sort((a, b) => (FAMILY_ORDER[a] ?? 99) - (FAMILY_ORDER[b] ?? 99))
    .map((family) => ({ family, windows: grouped[family]! }));
}

/** omp Claude 余量行：全量列出所有已登录 Google 账号，每账号 email + 时间窗余量。
 *  5h 用 Clock 图标，7d 用 CalendarDays 图标视觉区分。
 *  JSX 与 AgyQuotaRow 完全同构（供应商名列宽 / 窗口标签 / 百分比 / 倒计时成列对齐）。 */
export function OmpQuotaRow({ data, roomy }: { data: OmpQuota; roomy?: boolean }): JSX.Element {
  const t = useT();
  return (
    <div className={`flex items-center ${roomy ? 'gap-5 text-ui leading-7' : 'gap-2 text-[11.5px] leading-5'}`}>
      <span className={`shrink-0 font-medium text-ink-soft ${roomy ? 'w-24' : 'w-[68px]'}`}>Oh My Pi</span>
      <div className="min-w-0 flex-1">
        {!data.ok ? (
          <div className="truncate text-ink-faint">{t('quotaFailed')}</div>
        ) : data.accounts.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            {data.accounts.map((account, ai) => (
              <div key={account.email ?? ai} className="flex min-w-0 flex-col">
                {account.email && (
                  <Tip content={account.email} side="bottom">
                    <div className="truncate font-medium text-ink-faint">{account.email}</div>
                  </Tip>
                )}
                <div className={`flex min-w-0 ${roomy ? 'flex-wrap items-center gap-x-8 gap-y-1' : 'flex-col gap-1'}`}>
                  {account.windows.map((w) => {
                    const remain = Math.max(0, Math.round((w.remainingFraction ?? 0) * 100));
                    const cd = countdown(w.resetsAt);
                    const label = windowLabel(w, t);
                    const weekly = isWeekly(w);
                    const WinIcon = weekly ? CalendarDays : Clock;
                    const famTheme = familyTheme(w.family);
                    return roomy ? (
                      <span key={`${w.family ?? ''}-${w.windowId}`} className="flex w-64 items-center whitespace-nowrap">
                        <span className={`mr-1.5 inline-flex items-center rounded px-1.5 text-[9.5px] font-semibold leading-4 ${famTheme.badge}`}>
                          {famTheme.name}
                        </span>
                        <span className={`flex w-12 items-center gap-1 ${weekly ? 'text-ink-soft' : 'text-ink-faint'}`}>
                          <WinIcon size={11} className="shrink-0 self-center" />
                          {label}
                        </span>
                        <span className={`w-12 text-right font-semibold tabular-nums ${remainColor(remain)}`}>
                          <span className="text-[0.85em] font-normal text-ink-faint">{t('quotaLeft')}</span>
                          {remain}%
                        </span>
                        {cd && <span className="ml-2 flex items-center gap-0.5 text-ink-faint"><Clock size={12} className="shrink-0 translate-y-[1.5px] self-center" />{cd}</span>}
                      </span>
                    ) : (
                      <span key={`${w.family ?? ''}-${w.windowId}`} className="flex items-center whitespace-nowrap">
                        <span className={`mr-1.5 inline-flex items-center rounded px-1 text-[9px] font-semibold leading-3.5 ${famTheme.badge}`}>
                          {famTheme.name}
                        </span>
                        <span className={`flex w-10 items-center gap-0.5 ${weekly ? 'text-ink-soft' : 'text-ink-faint'}`}>
                          <WinIcon size={9} className="shrink-0 self-center" />
                          {label}
                        </span>
                        <span className={`w-11 text-right font-semibold tabular-nums ${remainColor(remain)}`}>
                          <span className="text-[0.85em] font-normal text-ink-faint">{t('quotaLeft')}</span>
                          {remain}%
                        </span>
                        {cd && <span className="ml-1.5 flex items-center gap-0.5 text-ink-faint"><Clock size={10} className="shrink-0 translate-y-[1.5px] self-center" />{cd}</span>}
                      </span>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-ink-faint">—</div>
        )}
      </div>
    </div>
  );
}

/** omp 账号卡片网格（大窗专用）：每个账号一张卡，风格与设置页 Antigravity 账号卡片完全一致。
 *  有余量账号 border-accent/50，耗尽账号 border-line。resetsAt → countdown 字符串。
 *  5h/7d 用不同图标（Clock / CalendarDays）+ 标签色区分。
 *  仅 1 个 window 时内部单列排布，消除右侧空白。 */
export function OmpAccountsGrid({ data }: { data: OmpQuota }): JSX.Element {
  const t = useT();
  if (!data.ok) {
    return <div className="text-[12px] text-ink-faint">{t('quotaFailed')}</div>;
  }
  if (data.accounts.length === 0) {
    return <div className="text-[12px] text-ink-faint">—</div>;
  }
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {data.accounts.map((account, i) => {
        const hasRemain = account.windows.some((w) => (w.remainingFraction ?? 0) > 0);
        const hasCd = account.windows.some((w) => Boolean(countdown(w.resetsAt)));
        const groups = groupWindowsByFamily(account.windows);
        return (
          <div
            key={account.email ?? i}
            className={`flex flex-col rounded-xl border p-3 transition-colors ${
              hasRemain ? 'border-accent/40 bg-accent/[0.03]' : 'border-line bg-bg'
            }`}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <Tip content={account.email} side="bottom">
                <div className="min-w-0 truncate text-[12px] font-semibold text-ink">
                  {account.email ?? '—'}
                </div>
              </Tip>
              {hasRemain && (
                <Tip content={t('quotaLeft')}>
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
                </Tip>
              )}
            </div>

            <div className="flex flex-1 flex-col gap-2.5 rounded-lg bg-bg-panel/80 p-2.5">
              {groups.length > 0 ? (
                groups.map((g) => {
                  const theme = familyTheme(g.family);
                  return (
                    <div key={g.family} className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between">
                        <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold ${theme.badge}`}>
                          {theme.name}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 gap-2">
                        {g.windows.map((w) => {
                          const remain = w.remainingFraction !== undefined
                            ? Math.max(0, Math.round(w.remainingFraction * 100))
                            : undefined;
                          const color = remain === undefined ? 'text-ink-faint'
                            : remain > 30 ? 'text-ok' : remain > 10 ? 'text-warn' : 'text-err';
                          const bar = remain === undefined ? 'bg-ink-faint/20'
                            : remain > 30 ? 'bg-ok' : remain > 10 ? 'bg-warn' : 'bg-err';
                          const label = windowLabel(w, t);
                          const weekly = isWeekly(w);
                          const WinIcon = weekly ? CalendarDays : Clock;
                          const cd = countdown(w.resetsAt);
                          return (
                            <div key={w.windowId} className="min-w-0">
                              <div className="flex items-baseline justify-between gap-1 text-[11px]">
                                <span className={`flex min-w-0 items-baseline gap-1 truncate font-medium ${weekly ? 'text-ink-soft' : 'text-ink-faint'}`}>
                                  <WinIcon size={10} className="shrink-0 self-center" />
                                  <span>{label}</span>
                                </span>
                                <span className="flex shrink-0 items-baseline gap-1.5">
                                  <span className={`w-[34px] shrink-0 text-right font-mono font-semibold tabular-nums ${color}`}>
                                    {remain !== undefined ? `${remain}%` : '—'}
                                  </span>
                                  {hasCd && (
                                    <span className="w-[48px] shrink-0 text-right text-[10px] tabular-nums text-ink-faint">
                                      {cd ? `(${cd})` : ''}
                                    </span>
                                  )}
                                </span>
                              </div>
                              <div className="relative mt-1 h-1.5 overflow-hidden rounded-full bg-bg-active/60">
                                <span
                                  className={`absolute inset-y-0 left-0 rounded-full ${bar} transition-[width] duration-500`}
                                  style={{ width: `${remain ?? 0}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="text-[11px] text-ink-faint">—</div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------ quota row

/** 单个供应商余量行：kimi/minimax = 「5小时: X% ⏱4h7m · 7天: Y% ⏱1d2h」，
 *  deepseek = 「余额 ¥123.45」。roomy = 大窗宽松排版（字号/间距加大），
 *  缺省为悬浮小窗的紧凑排版。 */
export function QuotaRow({ q, roomy }: { q: ProviderQuotaInfo; roomy?: boolean }): JSX.Element {
  const t = useT();
  return (
    <div className={`flex items-center ${roomy ? 'gap-5 text-ui leading-7' : 'gap-2 text-[11.5px] leading-5'}`}>
      <span className={`shrink-0 font-medium text-ink-soft ${roomy ? 'w-24' : 'w-[68px]'}`}>{QUOTA_LABELS[q.provider]}</span>
      {!q.ok ? (
        <Tip content={q.error} side="bottom">
          <span className="min-w-0 truncate text-ink-faint">
            {t('quotaFailed')}
          </span>
        </Tip>
      ) : q.balances ? (
        <span className={`flex min-w-0 ${roomy ? 'flex-wrap items-center gap-x-8 gap-y-0.5' : 'flex-col gap-1'}`}>
          {q.balances.map((b, bi) =>
            roomy ? (
              /* roomy: 金额从百分比列右边缘起始，¥ 与上方 % 号对齐 */
              <span key={bi} className="flex w-52 items-center whitespace-nowrap">
                <span className="w-[104px] text-ink-faint">{t('quotaBalance')}</span>
                <span className="font-semibold tabular-nums text-ink">
                  {currencySymbol(b.currency)}{b.amount.toFixed(2)}
                </span>
              </span>
            ) : (
              /* compact (flyout): 金额从百分比列右边缘起始，¥ 与上方 % 号对齐 */
              <span key={bi} className="flex items-center whitespace-nowrap">
                <span className="w-[96px] text-ink-faint">{t('quotaBalance')}</span>
                <span className="font-semibold tabular-nums text-ink">
                  {currencySymbol(b.currency)}{b.amount.toFixed(2)}
                </span>
              </span>
            )
          )}
        </span>
      ) : (
        <span className={`flex min-w-0 ${roomy ? 'flex-wrap items-center gap-x-8 gap-y-0.5' : 'flex-col gap-1'}`}>
          {(q.tiers ?? []).map((tier) => {
            const cd = countdown(tier.resetsAt);
            return roomy ? (
              /* 宽松模式：各段定宽成列 — 多个供应商行的窗口标签/百分比/
                 倒计时纵向对齐（百分比列右对齐，% 号跨行对齐）。 */
              <span key={tier.name} className="flex w-52 items-center whitespace-nowrap">
                <span className="w-14 text-ink-faint">{tier.name === 'five_hour' ? t('quota5h') : t('quota7d')}</span>
                <span className={`w-12 text-right font-semibold tabular-nums ${utilColor(tier.utilization)}`}>
                  {Math.round(tier.utilization)}%
                </span>
                {cd && (
                  <span className="ml-2 flex items-center gap-0.5 text-ink-faint">
                    <Clock size={12} className="shrink-0 translate-y-[1.5px] self-center" />
                    {cd}
                  </span>
                )}
              </span>
            ) : (
              /* 紧凑模式（悬浮小窗）：每个时间窗独占一行，同样定宽成列 —
                 标签/百分比/倒计时跨供应商纵向对齐（百分比列右对齐）。 */
              <span key={tier.name} className="flex items-center whitespace-nowrap">
                <span className="w-[52px] text-ink-faint">{tier.name === 'five_hour' ? t('quota5h') : t('quota7d')}</span>
                <span className={`w-11 text-right font-semibold tabular-nums ${utilColor(tier.utilization)}`}>
                  {Math.round(tier.utilization)}%
                </span>
                {cd && (
                  <span className="ml-1.5 flex items-center gap-0.5 text-ink-faint">
                    <Clock size={10} className="shrink-0 translate-y-[1.5px] self-center" />
                    {cd}
                  </span>
                )}
              </span>
            );
          })}
          {(q.tiers ?? []).length === 0 && <span className="text-ink-faint">—</span>}
        </span>
      )}
    </div>
  );
}

/** 当前活动 Antigravity 账号行：首行显账号邮箱，下方列 Claude 组的
 *  5小时/7天额度剩余量（Gemini 组及分组名已在主进程数据源裁掉）。
 *  roomy = 大窗宽松排版，缺省为悬浮小窗紧凑排版。
 *  布局与 QuotaRow 完全同构：外层 flex items-center，邮箱 + 额度行收进右侧
 *  同一个纵向容器，标题相对右侧全部行纵向居中（与 kimi/minimax 一致）；
 *  供应商名列宽、时间窗标签/百分比/倒计时列宽复用同一套尺寸，右侧容器起点
 *  即名列宽 + 行内 gap，保证跨供应商纵向成列。
 *  百分比为“剩余”语义（区别于 kimi/minimax 的“已用”），故显式加“剩”前缀。 */
export function AgyQuotaRow({ data, roomy }: { data: AgyActiveQuota; roomy?: boolean }): JSX.Element {
  const t = useT();
  return (
    <div className={`flex items-center ${roomy ? 'gap-5 text-ui leading-7' : 'gap-2 text-[11.5px] leading-5'}`}>
      <span className={`shrink-0 font-medium text-ink-soft ${roomy ? 'w-24' : 'w-[68px]'}`}>Antigravity</span>
      {/* 邮箱 + 额度行收进同一个纵向容器 — 标题与 QuotaRow 一样相对右侧全部行纵向居中；
          容器起点 = 名列宽 + 行内 gap，与原 indent 缩进位置一致，额度行列对齐不变。 */}
      <div className="min-w-0 flex-1">
        {data.email ? (
          <Tip content={data.email} side="bottom">
            <div className="truncate text-ink-faint">
              {data.email}
            </div>
          </Tip>
        ) : null}
        {!data.ok ? (
          <Tip content={data.error} side="bottom">
            <div className="truncate text-ink-faint">
              {t('quotaFailed')}
            </div>
          </Tip>
        ) : data.groups.length > 0 ? (
          <div className={`flex min-w-0 ${roomy ? 'flex-wrap items-center gap-x-8 gap-y-0.5' : 'flex-col gap-1'}`}>
            {data.groups.map((g) => {
              const remain = Math.max(0, Math.round(100 - g.utilization));
              const cd = countdown(g.resetsInSeconds ? Date.now() + g.resetsInSeconds * 1000 : undefined);
              return roomy ? (
                /* 宽松模式：与 QuotaRow 同宽成列（w-52 块 + w-12/w-12 子列，百分比右对齐） */
                <span key={g.group} className="flex w-52 items-center whitespace-nowrap">
                  <span className="w-14 text-ink-faint">{agyWindowLabel(t, g.group)}</span>
                  <span className={`w-12 text-right font-semibold tabular-nums ${remainColor(remain)}`}>
                    <span className="text-[0.85em] font-normal text-ink-faint">{t('quotaLeft')}</span>
                    {remain}%
                  </span>
                  {cd && (
                    <span className="ml-2 flex items-center gap-0.5 text-ink-faint">
                      <Clock size={12} className="shrink-0 translate-y-[1.5px] self-center" />
                      {cd}
                    </span>
                  )}
                </span>
              ) : (
                /* 紧凑模式（悬浮小窗）：与 QuotaRow 同宽成列（w-11/w-11 子列，百分比右对齐） */
                <span key={g.group} className="flex items-center whitespace-nowrap">
                  <span className="w-[52px] text-ink-faint">{agyWindowLabel(t, g.group)}</span>
                  <span className={`w-11 text-right font-semibold tabular-nums ${remainColor(remain)}`}>
                    <span className="text-[0.85em] font-normal text-ink-faint">{t('quotaLeft')}</span>
                    {remain}%
                  </span>
                  {cd && (
                    <span className="ml-1.5 flex items-center gap-0.5 text-ink-faint">
                      <Clock size={10} className="shrink-0 translate-y-[1.5px] self-center" />
                      {cd}
                    </span>
                  )}
                </span>
              );
            })}
          </div>
        ) : (
          <div className="text-ink-faint">—</div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------ sidebar flyout

/** 侧栏底部用量入口：悬浮展示今日用量精简小窗（请求次数 + 总/上行/下行
 *  token + 已配 key 供应商的余量），点击打开用量统计大窗。 */
export function UsageQuickButton(): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const timer = useRef(0);
  const bigTimer = useRef(0);
  const [today, setToday] = useState<UsageStatsResult | null>(null);
  const lastFetchTs = useRef(0);
  const fetchingRef = useRef(false);
  const { quotas } = useProviderQuotas(open);
  // Antigravity 余量已暂隐藏：不再拉取当前活动账号额度（恢复时取消注释并加回显示条件/行）
  // const { quota: agyQuota } = useActiveAgyQuota(open);
  // omp 余量已从小窗移除（账号太多占满空间）——大窗（UsageView）仍展示完整列表

  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(bigTimer.current);
  }, []);

  // 悬浮打开时拉当天聚合（kimi 已在主进程侧排除；带 30s 内存缓存与防重入守卫）
  useEffect(() => {
    if (!open) return;
    const now = Date.now();
    if (today && now - lastFetchTs.current < 30_000) return;
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    window.cyberslots
      .usageStats({ startTs: d.getTime(), endTs: now })
      .then((res) => {
        lastFetchTs.current = Date.now();
        setToday(res);
      })
      .catch(() => undefined)
      .finally(() => {
        fetchingRef.current = false;
      });
  }, [open, today]);

  const show = (): void => {
    window.clearTimeout(timer.current);
    // 大窗打开（或正在串行等开大窗）期间不弹小窗——否则鼠标移开再移回时
    // 小窗会浮在大窗之上（z-50 > z-30），视觉重叠。
    timer.current = window.setTimeout(() => {
      if (!useChatStore.getState().usageOpen && !bigTimer.current) {
        setOpen(true);
      }
    }, 240);
  };
  const hide = (): void => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(false), 200);
  };
  const openBig = (): void => {
    window.clearTimeout(timer.current);
    // 小窗未展示时直接秒开大窗，无需等待收起动画延时
    if (!open && !menuOpen) {
      useChatStore.setState({ usageOpen: true });
      return;
    }
    // 小窗已展示时先收起（pop-out 160ms）→ 播完再开大窗，两段动画串行不叠影
    setOpen(false);
    window.clearTimeout(bigTimer.current);
    bigTimer.current = window.setTimeout(() => {
      useChatStore.setState({ usageOpen: true });
      bigTimer.current = 0;  // 标记串行结束
    }, MENU_SWAP_MS);
  };

  const totals = today?.totals;
  /* totals 未到达时的占位 — 孤立「…」无动效不合规范，统一用行内品牌 spinner */
  const pending = <BrandSpinner size={11} color="var(--accent)" />;
  return (
    <div className="relative" onMouseEnter={show} onMouseLeave={hide}>
      <button
        onClick={openBig}
        className="rounded-md p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
      >
        {/* 圆形仪表盘 — 比折线图更能传达「用量/额度」语义 */}
        <CircleGauge size={15} />
      </button>
      {menuOpen && (
        /* fixed 锚在侧栏左下角上方 — 小窗比按钮宽得多，absolute right-0 对齐按钮
           会向左伸出窗口左缘被裁（实测）；锚定后完整落在侧栏区域内。
           pop-in/pop-out：弹出缩放淡入、收起反向播放（useMenuAnimation 控制卸载时机）。 */
        <div
          onMouseEnter={show}
          onMouseLeave={hide}
          className={`fixed bottom-11 left-2 z-50 w-64 rounded-xl border border-line bg-bg-input p-3.5 shadow-lg ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
        >
          <button
            onClick={openBig}
            className="group -mx-1 -mt-1 mb-2 flex w-[calc(100%+8px)] items-center justify-between rounded-lg px-1 py-1 text-left transition hover:bg-bg-hover"
          >
            <span className="text-[11px] font-semibold text-ink transition group-hover:text-accent">
              {t('usageTodayTitle')}
            </span>
            <ChevronRight size={12} className="text-ink-faint transition group-hover:translate-x-0.5 group-hover:text-accent" />
          </button>
          <FlyRow label={t('usageTotalRequests')} value={totals ? fmtInt(totals.requests) : pending} />
          <FlyRow label={t('usageTotalTokens')} value={totals ? fmtShort(totals.totalTokens, lang) : pending} />
          <FlyRow label={`↑ ${t('usageUp')}`} value={totals ? fmtShort(totals.inputTokens, lang) : pending} />
          <FlyRow label={`↓ ${t('usageDown')}`} value={totals ? fmtShort(totals.outputTokens, lang) : pending} />
          <FlyRow
            label={t('usageCost')}
            value={totals ? `${totals.costPartial ? '≥ ' : ''}${fmtCost(totals.costUsd, currency, cnyRate)}` : pending}
          />
          {quotas === undefined ? (
            <div className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5 text-[11px] text-ink-faint">
              <BrandSpinner size={11} color="var(--accent)" /> {t('quotaLoading')}
            </div>
          ) : quotas.length > 0 ? (
            <div className="mt-2.5 flex flex-col gap-2 border-t border-line pt-2.5">
              {/* 排序：时间窗额度类（kimi/minimax）→ Antigravity → 余额类（deepseek）垫底 */}
              {quotas
                .filter((q) => q.provider !== 'deepseek')
                .map((q) => (
                  <QuotaRow key={q.provider} q={q} />
                ))}
              {/* Antigravity 余量行（暂隐藏）：当前活动 agy 账号 + Claude 组 5小时/7天剩余量
                  {agyQuota?.email && <AgyQuotaRow data={agyQuota} />} */}
              {quotas
                .filter((q) => q.provider === 'deepseek')
                .map((q) => (
                  <QuotaRow key={q.provider} q={q} />
                ))}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function FlyRow({ label, value }: { label: string; value: ReactNode }): JSX.Element {
  return (
    <div className="flex items-center justify-between text-[11.5px] leading-6">
      <span className="text-ink-faint">{label}</span>
      <span className="font-medium tabular-nums text-ink">{value}</span>
    </div>
  );
}
