/**
 * UsageQuota — 用量/余量共享 UI：
 * - useProviderQuotas：供应商套餐余量查询 hook（主进程代查带缓存）
 * - QuotaRow：单个供应商余量行（kimi/minimax 时间窗徽章、deepseek 余额）
 * - UsageQuickButton：侧栏底部入口（悬浮 → 今日用量精简小窗；点击 → 用量大窗）
 */

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CalendarDays, CircleGauge, Clock, RefreshCw, Users } from 'lucide-react';
import { QuotaLevelGlyph } from './QuotaLevelGlyph';
import { Tip } from './Tip';
import { useSidebarOverlay, useSidebarPeekLock } from './sidebar/SidebarOverlayContext';
import { elevateAboveOverlayHost, Z_INDEX } from '../layers/zIndex';
import { useRaceStore } from '../store/raceStore';


import {
  antigravityPoolQuotaSummary,
  antigravityQuotaTone,
  groupOmpQuotaWindows,
  isOmpWeeklyWindow,
  ompAccountStatusTone,
  ompChannelFullName,
  ompChannelMinPercent,
  ompChannelShortName,
  ompWindowPercent,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountSlotId,
  type AntigravityPoolQuotaSummary,
  type AntigravityQuotaTone,
} from '@shared/antigravity';
import {
  readAntigravityPoolCache,
  subscribeAntigravityPoolCache,
  writeAntigravityPoolCache,
} from '@shared/antigravityPoolCache';
import { ENGINE_LABELS, type OmpQuota, type OmpQuotaWindow, type ProviderQuotaInfo, type QuotaProviderId, type UsageStatsResult } from '@shared/types';
import { countdown, fmtCost, fmtInt, fmtShort, timeAgo } from '@shared/format';
import { useChatStore } from '../store/chatStore';
import { useMenuAnimation, MENU_SWAP_MS } from '../hooks/useMenuAnimation';
import { BrandSpinner } from './brand';
import { useT, type MsgKey } from '../i18n';

export const QUOTA_LABELS: Record<QuotaProviderId, string> = {
  kimi: 'Kimi',
  minimax: 'MiniMax',
  deepseek: 'DeepSeek',
};

/** 悬浮小窗共享纵轴基准（Kimi / MiniMax / Antigravity / DeepSeek 对齐同一左/中/右边缘）。
 *  尾列 62px + gap-x-2 保证两位数小时倒计时（如 ⏱18h15m ≈ 55px）不溢出撞上中列百分比右缘。 */
const FLYOUT_PROVIDER_COL_CLS = 'w-[70px]';
export const FLYOUT_QUOTA_GRID_CLS = 'grid grid-cols-[1fr_48px_62px] gap-x-2 items-center whitespace-nowrap';

// -------------------------------------------------------------- helpers

/** 剩余百分比 → 颜色（>30 绿 / 10–30 橙 / <10 红）。 */
function remainColor(remain: number): string {
  if (remain > 30) return 'text-ok';
  if (remain > 10) return 'text-warn';
  return 'text-err';
}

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

export function readDesktopAntigravityPool(): AntigravityAccountPoolSnapshot | undefined {
  return readAntigravityPoolCache(window.cyberslots?.antigravityAccountsGet);
}

export function writeDesktopAntigravityPool(snapshot: AntigravityAccountPoolSnapshot): AntigravityAccountPoolSnapshot {
  return writeAntigravityPoolCache(window.cyberslots?.antigravityAccountsGet, snapshot);
}

export function subscribeDesktopAntigravityPool(
  onPool: (snapshot: AntigravityAccountPoolSnapshot | undefined) => void,
): () => void {
  const key = window.cyberslots?.antigravityAccountsGet;
  const onUpdated = window.cyberslots?.onAntigravityAccountsUpdated;
  const pushRegister =
    typeof onUpdated === 'function'
      ? (push: (snapshot: AntigravityAccountPoolSnapshot) => void) => onUpdated(push)
      : undefined;
  return subscribeAntigravityPoolCache(key, onPool, pushRegister);
}

/** Antigravity 账号池（`antigravityAccountsGet`）只读快照（与前端共享缓存及实时推送同步）。
 *  刷新失败时保留上一份快照（不闪空），并把错误就地返回给调用方展示。 */
export function useAntigravityAccountPool(
  active: boolean,
  prioritySlot?: AntigravityAccountSlotId,
): {
  pool: AntigravityAccountPoolSnapshot | undefined;
  refreshing: boolean;
  refreshingSlot: AntigravityAccountSlotId | undefined;
  error: string | undefined;
  refresh: (force?: boolean) => void;
  refreshAccount: (slot: AntigravityAccountSlotId) => void;
} {
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot | undefined>(() => readDesktopAntigravityPool());
  const [refreshing, setRefreshing] = useState(false);
  const [pendingSlot, setPendingSlot] = useState<AntigravityAccountSlotId | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    const syncCached = readDesktopAntigravityPool();
    if (syncCached) setPool(syncCached);
    return subscribeDesktopAntigravityPool(setPool);
  }, []);

  const refresh = useCallback(
    (force = false): void => {
      // 老 preload / 局部桥接（单测夹具）可能没有这个方法：静默跳过，
      // 不让整张用量页因可选数据源缺失而崩掉。
      const fn = window.cyberslots?.antigravityAccountsGet;
      if (typeof fn !== 'function') return;
      setRefreshing(true);
      setError(undefined);
      const minSpin = new Promise((r) => setTimeout(r, 600));
      const call = prioritySlot !== undefined ? fn(force, prioritySlot) : fn(force);
      const query = call
        .then((next) => {
          setPool(writeDesktopAntigravityPool(next));
        })
        .catch((cause: unknown) => {
          setError(cause instanceof Error ? cause.message : String(cause));
        });
      void Promise.all([query, minSpin]).finally(() => setRefreshing(false));
    },
    [prioritySlot],
  );

  const refreshAccount = useCallback((slot: AntigravityAccountSlotId): void => {
    const fn = window.cyberslots?.antigravityAccountRefresh;
    if (typeof fn !== 'function') return;
    setPendingSlot(slot);
    setError(undefined);
    void fn(slot)
      .then((next) => {
        setPool(writeDesktopAntigravityPool(next));
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        setPendingSlot((cur) => (cur === slot ? undefined : cur));
      });
  }, []);

  useEffect(() => {
    if (active) refresh();
  }, [active, refresh]);

  // 兜底轮询（仅当页面活跃且仍在 refreshing 时低频检查，配合主进程渐进推送 events 快速收敛）。
  useEffect(() => {
    if (!active || !pool?.refreshing) return;
    const fn = window.cyberslots?.antigravityAccountsGet;
    if (typeof fn !== 'function') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const call = prioritySlot !== undefined ? fn(false, prioritySlot) : fn(false);
      void call
        .then((next) => {
          if (!cancelled) {
            setPool(writeDesktopAntigravityPool(next));
          }
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, pool, prioritySlot]);
  return {
    pool,
    refreshing: refreshing || (pool?.refreshing === true && pool.refreshingScope !== 'single'),
    refreshingSlot: pendingSlot,
    error,
    refresh,
    refreshAccount,
  };
}

/** window 智能本地化标签（区分 5小时 与 7天周额度）。 */
function windowLabel(w: OmpQuotaWindow, t: (k: MsgKey) => string): string {
  if (isOmpWeeklyWindow(w)) return t('quota7d');
  const lo = w.windowId.toLowerCase();
  // OMP 对接 Google Antigravity 的短期滚动窗（命名为 daily）统一恒定归一为 5小时
  if (lo === '5h' || lo === '5hour' || lo === 'daily') return t('quota5h');
  return w.windowLabel || w.windowId;
}

/** 通道 → 徽标样式/名称（供紧凑列表行 OmpQuotaRow 使用）。 */
function channelTheme(channel?: string): { badge: string; name: string } {
  if (channel === 'gemini' || channel === 'gemini-argon') {
    return {
      badge: 'border border-blue-500/25 bg-blue-500/10 text-blue-600 dark:text-blue-400',
      name: 'Gemini',
    };
  }
  if (channel === 'claude') {
    return {
      badge: 'border border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400',
      name: 'Claude',
    };
  }
  return {
    badge: 'border border-line bg-bg-hover text-ink-soft',
    name: channel ? channel.toUpperCase() : 'Model',
  };
}

const TONE_TEXT_CLS: Record<AntigravityQuotaTone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  err: 'text-err',
};

const TONE_DOT_CLS: Record<AntigravityQuotaTone, string> = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  err: 'bg-err',
};

/** omp Claude 余量行：全量列出所有已登录 Google 账号，每账号 email + 时间窗余量。
 *  5h 用 Clock 图标，7d 用 CalendarDays 图标视觉区分。
 *  JSX 与 QuotaRow 完全同构（供应商名列宽 / 窗口标签 / 百分比 / 倒计时成列对齐）。 */
export function OmpQuotaRow({ data, roomy }: { data: OmpQuota; roomy?: boolean }): JSX.Element {
  const t = useT();
  return (
    <div className={`flex items-center ${roomy ? 'gap-5 text-ui leading-7' : 'gap-2 text-[11.5px] leading-5'}`}>
      <span className={`shrink-0 font-medium text-ink-soft ${roomy ? 'w-24' : FLYOUT_PROVIDER_COL_CLS}`}>Oh My Pi</span>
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
                    const weekly = isOmpWeeklyWindow(w);
                    const WinIcon = weekly ? CalendarDays : Clock;
                    const famTheme = channelTheme(w.channel ?? w.family);
                    const key = `${w.channel ?? w.family ?? ''}-${w.windowId}`;
                    return roomy ? (
                      <span key={key} className="flex w-64 items-center whitespace-nowrap">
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
                      <span key={key} className="flex items-center whitespace-nowrap">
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

/** 桌面端账号额度卡头：多账号且有邮箱时在左侧前置 `shrink-0` 槽位微角标，防长邮箱截断槽位号。 */
function OmpAccountTitle({
  slotLabel,
  title,
}: {
  slotLabel?: string;
  title?: string;
}): JSX.Element {
  const titleNode = (
    <Tip content={title} side="bottom" align="start" onlyOverflow disabled={!title}>
      <div className="min-w-0 truncate text-[12px] font-semibold text-ink">
        {title ?? '—'}
      </div>
    </Tip>
  );
  if (!slotLabel) return titleNode;
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span
        data-account-slot
        className="shrink-0 rounded-md border border-line/60 bg-bg-panel px-1.5 py-0.5 text-[10.5px] font-medium leading-[14px] text-ink-soft tabular-nums"
      >
        {slotLabel}
      </span>
      {titleNode}
    </div>
  );
}

/** omp / Antigravity 账号卡片网格（大窗专用）：方案 A 3 列卡片 + 卡内水位胶囊与右对齐网格。
 *  标题优先 `label`（如邮箱或槽位名），缺省回落 email；多账号且有邮箱时前置 `slotLabel` 微角标；
 *  右侧三列贴卡右边缘对齐（时间窗 / 百分比 / 恢复倒计时），去进度条与外框徽标；
 *  左侧水位胶囊统一按通道 `min(5h, 7d)` 绘制，跨双窗口时垂直居中，悬停展示完整通道名。 */
export function OmpAccountsGrid({
  data,
  refreshingSlot,
  onRefreshSlot,
}: {
  data: OmpQuota;
  refreshingSlot?: number;
  onRefreshSlot?: (slot: number) => void;
}): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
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
        const statusTone = ompAccountStatusTone(account.windows);
        const groups = groupOmpQuotaWindows(account.windows);
        const title = account.label ?? account.email;
        const canRefreshSlot = onRefreshSlot !== undefined && account.slot !== undefined;
        const isRefreshingSlot = account.refreshing === true || (account.slot !== undefined && refreshingSlot === account.slot);
        if (account.pending) {
          return (
            <div key={account.slot ?? title ?? i} className="flex flex-col rounded-xl border border-line bg-bg p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <OmpAccountTitle slotLabel={account.slotLabel} title={title} />
              </div>
              <div className="flex flex-1 items-center gap-2 rounded-lg bg-bg-panel/80 px-3 py-2.5 text-[11px] text-ink-faint">
                <BrandSpinner size={12} color="var(--accent)" />
                {t('quotaLoading')}
              </div>
            </div>
          );
        }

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
          ? 'grid-cols-[1fr_auto_auto_minmax(56px,auto)]'
          : 'grid-cols-[1fr_auto_auto]';

        return (
          <div
            key={account.slot ?? title ?? i}
            className={`flex flex-col rounded-xl border p-3 transition-colors ${
              account.stale
                ? 'border-line/80 bg-bg/90'
                : hasRemain
                  ? 'border-accent/40 bg-accent/[0.03]'
                  : 'border-line bg-bg'
            }`}
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <OmpAccountTitle slotLabel={account.slotLabel} title={title} />
              <div className="flex shrink-0 items-center gap-1.5">
                {account.stale && account.queriedAt ? (
                  <Tip content={t('antigravityQuotaStaleHint')} side="top">
                    <span
                      data-account-stale
                      className="rounded px-1 py-0.5 text-[10px] leading-none text-ink-faint"
                    >
                      {t('antigravityQuotaStale', { time: timeAgo(account.queriedAt, lang) })}
                    </span>
                  </Tip>
                ) : null}
                {canRefreshSlot && (
                  <Tip content={isRefreshingSlot ? t('antigravityAccountRefreshing') : t('antigravityRefreshAccount')} side="top">
                    <button
                      type="button"
                      aria-label={t('antigravityRefreshAccount')}
                      disabled={isRefreshingSlot}
                      onClick={() => onRefreshSlot!(account.slot!)}
                      className="flex h-5 w-5 items-center justify-center rounded text-ink-faint transition enabled:hover:bg-bg-hover enabled:hover:text-ink disabled:pointer-events-none"
                    >
                      {isRefreshingSlot ? <BrandSpinner size={10} color="var(--accent)" /> : <RefreshCw size={11} />}
                    </button>
                  </Tip>
                )}
                {statusTone && (
                  <span
                    data-account-tone={statusTone}
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${TONE_DOT_CLS[statusTone]}`}
                  />
                )}
              </div>
            </div>

            <div className="flex-1 rounded-lg bg-bg-panel/80 px-3 py-2.5">
              {groups.length > 0 ? (
                <div className={`grid ${gridCols} items-baseline gap-x-2.5 gap-y-0.5 tabular-nums`}>
                  {channelLayouts.map(({ group: g, spacerRow, startRow }) => {
                    const shortName = ompChannelShortName(g.channel, g.channelLabel);
                    const fullName = ompChannelFullName(g.channel, g.channelLabel);
                    const minRemain = ompChannelMinPercent(g.windows);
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
                        <Tip
                          content={fullName}
                          side="top"
                          align="start"
                          disabled={fullName === shortName}
                        >
                          <div
                            className="flex min-w-0 items-center gap-2 self-center pr-2"
                            style={{
                              gridColumn: 1,
                              gridRow: spanCount > 1 ? `${startRow} / span ${spanCount}` : startRow,
                            }}
                          >
                            {minRemain != null ? (
                              <QuotaLevelGlyph percent={minRemain} tone={antigravityQuotaTone(minRemain)} />
                            ) : (
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-faint"
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate text-[12px] font-medium text-ink-soft">
                              {shortName}
                            </span>
                          </div>
                        </Tip>
                        {g.windows.map((w, wi) => {
                          const remain = ompWindowPercent(w);
                          const color = remain == null ? 'text-ink-faint' : TONE_TEXT_CLS[antigravityQuotaTone(remain)];
                          const cd = cdByWindow.get(w);
                          const label = windowLabel(w, t);
                          const row = startRow + wi;
                          return (
                            <Fragment key={`${w.channel ?? ''}-${w.windowId}`}>
                              <span
                                className="self-baseline text-[11px] text-ink-faint"
                                style={{ gridColumn: 2, gridRow: row }}
                              >
                                {label}
                              </span>
                              <span
                                className={`justify-self-end self-baseline text-right text-[12.5px] font-semibold ${color}`}
                                style={{ gridColumn: 3, gridRow: row }}
                              >
                                {remain != null ? `${remain}%` : '—'}
                              </span>
                              {hasAnyCd && (
                                <Tip
                                  content={w.resetsAt ? new Date(w.resetsAt).toLocaleString() : ''}
                                  side="top"
                                  disabled={!cd || !w.resetsAt}
                                >
                                  <span
                                    className="justify-self-start self-baseline text-left text-[10.5px] text-ink-faint"
                                    style={{ gridColumn: 4, gridRow: row }}
                                  >
                                    {cd ? `${t('quotaResetsIn')} ${cd}` : ''}
                                  </span>
                                </Tip>
                              )}
                            </Fragment>
                          );
                        })}
                      </Fragment>
                    );
                  })}
                </div>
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

/** 单个供应商余量行：kimi/minimax = 「5小时 剩X% ⏱4h7m · 7天 剩Y% ⏱1d2h · 月额度 剩Z%」，
 *  deepseek = 「余额 ¥123.45」。时间窗统一展示剩余百分比（与 OMP / Antigravity 行同口径，
 *  同一张卡里不混用「已用」与「剩余」）。roomy = 大窗宽松排版（字号/间距加大），
 *  缺省为悬浮小窗的紧凑排版。 */
export function QuotaRow({ q, roomy }: { q: ProviderQuotaInfo; roomy?: boolean }): JSX.Element {
  const t = useT();
  return (
    <div className={`flex items-center ${roomy ? 'gap-5 text-ui leading-7' : 'gap-2 text-[11.5px] leading-5'}`}>
      <span className={`shrink-0 font-medium text-ink-soft ${roomy ? 'w-24' : FLYOUT_PROVIDER_COL_CLS}`}>{QUOTA_LABELS[q.provider]}</span>
      {!q.ok ? (
        <Tip content={q.error} side="bottom">
          <span className="min-w-0 flex-1 truncate text-ink-faint">
            {t('quotaFailed')}
          </span>
        </Tip>
      ) : q.balances ? (
        <span className={`flex min-w-0 ${roomy ? 'flex-wrap items-center gap-x-8 gap-y-0.5' : 'flex-1 flex-col gap-1'}`}>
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
              /* compact (flyout): 左贴标签列、右贴卡片右缘，与上方「今日用量」/ 倒计时尾列右对齐 */
              <span key={bi} className="flex w-full items-center justify-between gap-2 whitespace-nowrap">
                <span className="text-ink-faint">{t('quotaBalance')}</span>
                <span className="font-semibold tabular-nums text-ink">
                  {currencySymbol(b.currency)}{b.amount.toFixed(2)}
                </span>
              </span>
            )
          )}
        </span>
      ) : (
        <span className={`flex min-w-0 ${roomy ? 'flex-wrap items-center gap-x-8 gap-y-0.5' : 'flex-1 flex-col gap-1'}`}>
          {(q.tiers ?? []).map((tier) => {
            const cd = countdown(tier.resetsAt);
            const label = tier.name === 'five_hour' ? t('quota5h') : tier.name === 'monthly' ? t('quotaMonthly') : t('quota7d');
            // 接口给的是已用百分比，展示统一换算为「剩 X%」。
            const remain = Math.min(100, Math.max(0, Math.round(100 - tier.utilization)));
            return roomy ? (
              /* 宽松模式：各段定宽成列 — 多个供应商行的窗口标签/百分比/
                 倒计时纵向对齐（百分比列右对齐，% 号跨行对齐）。 */
              <span key={tier.name} className="flex w-52 items-center whitespace-nowrap">
                <span className="w-14 text-ink-faint">{label}</span>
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
              /* 紧凑模式（悬浮小窗）：与 Antigravity 共用三列同轴网格，尾列右贴卡片边缘 */
              <span key={tier.name} className={FLYOUT_QUOTA_GRID_CLS}>
                <span className="truncate text-ink-faint">{label}</span>
                <span className={`text-right font-semibold tabular-nums ${remainColor(remain)}`}>
                  <span className="text-[0.85em] font-normal text-ink-faint">{t('quotaLeft')}</span>
                  {remain}%
                </span>
                <span className="flex items-center justify-end gap-0.5 tabular-nums text-ink-faint">
                  {cd && (
                    <>
                      <Clock size={10} className="shrink-0 translate-y-[0.5px]" />
                      {cd}
                    </>
                  )}
                </span>
              </span>
            );
          })}
          {(q.tiers ?? []).length === 0 && <span className="text-ink-faint">—</span>}
        </span>
      )}
    </div>
  );
}

/** 今日用量悬浮小窗中的 Antigravity 通道总油箱余量行（方案 B 三行同轴成列）：
 *  与 Kimi / MiniMax 共用同一三列网格（电池+通道 / 剩X% / 尾列右贴卡片边缘）；
 *  尾列多账号池展示 `可用/总数`（如 6/6），单账号展示瓶颈窗恢复倒计时。 */
export function AntigravityFlyoutQuotaRow({
  summary,
  hasSiblingTiers = false,
}: {
  summary: AntigravityPoolQuotaSummary;
  /** 同区块上方是否存在 Kimi/MiniMax 等时间窗行（用于单账号无倒计时时保持 % 纵轴对齐）。 */
  hasSiblingTiers?: boolean;
}): JSX.Element | null {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  if (summary.channels.length === 0 && !summary.pending) return null;
  const hasAnyCd = summary.channels.some((ch) => Boolean(countdown(ch.resetsAt)));
  const showTailCol = summary.multiAccount || hasAnyCd || hasSiblingTiers;
  return (
    <div data-antigravity-flyout-quota className="flex items-center gap-2 text-[11.5px] leading-5">
      <span className={`${FLYOUT_PROVIDER_COL_CLS} shrink-0 font-medium text-ink-soft`}>{ENGINE_LABELS.antigravity}</span>
      {summary.channels.length === 0 ? (
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-ink-faint">
          <BrandSpinner size={11} color="var(--accent)" /> {t('quotaLoading')}
        </span>
      ) : (
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          {summary.channels.map((ch) => {
            const cd = countdown(ch.resetsAt);
            const tipParts = [ch.fullLabel];
            if (!summary.multiAccount && ch.singleAccountWindows && ch.singleAccountWindows.length > 0) {
              tipParts.push(
                ch.singleAccountWindows
                  .map((w) => `${t(w.window === '5h' ? 'quota5h' : 'quota7d')} ${w.percent}%`)
                  .join(' · '),
              );
            } else {
              tipParts.push(`${t('quotaLeft')} ${ch.percent}%`);
              if (summary.multiAccount) {
                tipParts.push(
                  t('quotaAccountsAvail', {
                    avail: String(ch.availableAccounts),
                    total: String(ch.totalAccounts),
                  }),
                );
              }
            }
            if (cd) tipParts.push(`${t('quotaResetsIn')} ${cd}`);
            return (
              <Tip key={ch.channel} content={tipParts.join(' · ')} side="right" nowrap>
                <span
                  data-antigravity-channel={ch.channel}
                  className={showTailCol ? FLYOUT_QUOTA_GRID_CLS : 'grid grid-cols-[1fr_auto] gap-x-2 items-center whitespace-nowrap'}
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-ink-soft">
                    <QuotaLevelGlyph percent={ch.percent} tone={ch.tone} />
                    <span className="truncate">{ch.label}</span>
                  </span>
                  <span className={`text-right font-semibold tabular-nums ${TONE_TEXT_CLS[ch.tone]}`}>
                    <span className="mr-0.5 text-[0.85em] font-normal text-ink-faint">{t('quotaLeft')}</span>
                    {ch.percent}%
                  </span>
                  {showTailCol && (
                    <span className="flex items-center justify-end gap-0.5 tabular-nums">
                      {summary.multiAccount ? (
                        <span
                          data-antigravity-accounts={`${ch.availableAccounts}/${ch.totalAccounts}`}
                          className={`flex items-center gap-0.5 ${ch.availableAccounts === 0 ? 'text-err' : 'text-ink-faint'}`}
                        >
                          <Users size={10} className="shrink-0 translate-y-[0.5px]" />
                          {ch.availableAccounts}/{ch.totalAccounts}
                        </span>
                      ) : (
                        cd && (
                          <span className="flex items-center gap-0.5 text-ink-faint">
                            <Clock size={10} className="shrink-0 translate-y-[0.5px]" />
                            {cd}
                          </span>
                        )
                      )}
                    </span>
                  )}
                </span>
              </Tip>
            );
          })}
          {summary.stale && summary.queriedAt ? (
            <span className="text-[10px] leading-tight text-ink-faint" data-antigravity-stale>
              {t('antigravityQuotaStale', { time: timeAgo(summary.queriedAt, lang) })}
            </span>
          ) : null}
        </span>
      )}
    </div>
  );
}

// ------------------------------------------------------ sidebar flyout

/** 侧栏底部用量入口：悬浮展示今日用量精简小窗（请求次数 + 总/上行/下行
 *  token + 已配 key 供应商与 Antigravity 通道余量），点击打开用量统计大窗。 */
export function UsageQuickButton(): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const availability = useChatStore((s) => s.engineAvailability);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  // 292px 宽的悬浮小窗会探出默认 256px 侧栏右缘，小窗展示期间保活悬停预览态。
  useSidebarPeekLock(menuOpen);
  const timer = useRef(0);
  const bigTimer = useRef(0);
  const [today, setToday] = useState<UsageStatsResult | null>(null);
  const lastFetchTs = useRef(0);
  const fetchingRef = useRef(false);
  const { quotas } = useProviderQuotas(open);
  const { pool: antigravityPool } = useAntigravityAccountPool(open);
  const antigravitySummary = antigravityPoolQuotaSummary(antigravityPool);
  const showAntigravity =
    availability?.antigravity !== false &&
    (antigravitySummary.channels.length > 0 || antigravitySummary.pending);
  const timeTierQuotas = (quotas ?? []).filter((q) => q.provider !== 'deepseek');
  const balanceQuotas = (quotas ?? []).filter((q) => q.provider === 'deepseek');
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

  const navEpoch = useChatStore((s) => s.navigationEpoch);
  const settingsOpen = useChatStore((s) => s.settingsOpen);
  const usageOpen = useChatStore((s) => s.usageOpen);
  const archivedOpen = useChatStore((s) => s.archivedOpen);
  const cronOpen = useChatStore((s) => s.cronOpen);
  const activeRaceId = useRaceStore((s) => s.activeRaceId);
  const raceSetupOpen = useRaceStore((s) => s.setupOpen);
  const raceTuneOpen = useRaceStore((s) => s.tuneOpen);
  useEffect(() => {
    window.clearTimeout(timer.current);
    setOpen(false);
  }, [navEpoch, settingsOpen, usageOpen, archivedOpen, cronOpen, activeRaceId, raceSetupOpen, raceTuneOpen]);

  const show = (): void => {
    window.clearTimeout(timer.current);
    const originEpoch = useChatStore.getState().navigationEpoch;
    const originRaceId = useRaceStore.getState().activeRaceId;
    // 大窗或任一壳层/赛马弹层打开（或正在串行等开大窗）期间不弹小窗——否则 240ms 延迟回调
    // 会让小窗以 shellPopover=50 浮在新打开的壳层（z-30）之上。
    timer.current = window.setTimeout(() => {
      const cs = useChatStore.getState();
      const rs = useRaceStore.getState();
      if (
        cs.navigationEpoch !== originEpoch ||
        cs.settingsOpen ||
        cs.usageOpen ||
        cs.archivedOpen ||
        cs.cronOpen ||
        rs.activeRaceId !== originRaceId ||
        rs.setupOpen ||
        rs.tuneOpen ||
        bigTimer.current
      ) {
        return;
      }
      setOpen(true);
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
      useChatStore.getState().openShellView('usage');
      return;
    }
    // 小窗已展示时先收起（pop-out 160ms）→ 播完再开大窗，两段动画串行不叠影；
    // 捕获触发时刻的 navigationEpoch，若等待期间用户导航到其他视图则放弃打开。
    const originEpoch = useChatStore.getState().navigationEpoch;
    const originRaceId = useRaceStore.getState().activeRaceId;
    setOpen(false);
    window.clearTimeout(bigTimer.current);
    bigTimer.current = window.setTimeout(() => {
      bigTimer.current = 0;  // 标记串行结束
      const r = useRaceStore.getState();
      if (
        useChatStore.getState().navigationEpoch !== originEpoch ||
        r.activeRaceId !== originRaceId ||
        r.setupOpen ||
        r.tuneOpen
      ) {
        return;
      }
      useChatStore.getState().openShellView('usage');
    }, MENU_SWAP_MS);
  };

  const sidebarOverlay = useSidebarOverlay();
  const flyoutZ = sidebarOverlay
    ? elevateAboveOverlayHost(Z_INDEX.shellPopover, sidebarOverlay.hostZ)
    : Z_INDEX.shellPopover;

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
          style={{ zIndex: flyoutZ }}
          className={`fixed bottom-11 left-2 w-[292px] rounded-xl border border-line bg-bg-input p-3.5 shadow-lg ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
        >
          <button
            onClick={openBig}
            className="group -mx-1 -mt-1 mb-2 flex w-[calc(100%+8px)] items-center rounded-lg px-1 py-1 text-left transition hover:bg-bg-hover"
          >
            <span className="text-[11px] font-semibold text-ink transition group-hover:text-accent">
              {t('usageTodayTitle')}
            </span>
          </button>
          <FlyRow label={t('usageTotalRequests')} value={totals ? fmtInt(totals.requests) : pending} />
          <FlyRow label={t('usageTotalTokens')} value={totals ? fmtShort(totals.totalTokens, lang) : pending} />
          <FlyRow label={`↑ ${t('usageUp')}`} value={totals ? fmtShort(totals.inputTokens, lang) : pending} />
          <FlyRow label={`↓ ${t('usageDown')}`} value={totals ? fmtShort(totals.outputTokens, lang) : pending} />
          <FlyRow
            label={t('usageCost')}
            value={totals ? `${totals.costPartial ? '≥ ' : ''}${fmtCost(totals.costUsd, currency, cnyRate)}` : pending}
          />
          {quotas === undefined && !showAntigravity ? (
            <div className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5 text-[11px] text-ink-faint">
              <BrandSpinner size={11} color="var(--accent)" /> {t('quotaLoading')}
            </div>
          ) : (quotas && quotas.length > 0) || showAntigravity ? (
            <div className="mt-2.5 flex flex-col gap-2 border-t border-line pt-2.5">
              {quotas === undefined && (
                <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <BrandSpinner size={11} color="var(--accent)" /> {t('quotaLoading')}
                </div>
              )}
              {/* 排序：时间窗额度类（kimi/minimax → antigravity）→ 余额类（deepseek）垫底 */}
              {timeTierQuotas.map((q) => (
                <QuotaRow key={q.provider} q={q} />
              ))}
              {showAntigravity && (
                <AntigravityFlyoutQuotaRow
                  summary={antigravitySummary}
                  hasSiblingTiers={timeTierQuotas.some((q) => q.ok && (q.tiers?.length ?? 0) > 0)}
                />
              )}
              {balanceQuotas.map((q) => (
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
