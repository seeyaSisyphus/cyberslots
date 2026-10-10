/**
 * SessionUsageSheet — 手机端会话累计用量与费用详情抽屉（对应桌面 SessionUsageChip 明细卡）。
 *
 * 展示内容：
 * 1. 顶部口径说明：本行数字是**本会话自创建以来的全生命周期累计（可跨天）**，与全局
 *    用量统计的「当天」窗口不是一回事（桌面同款披露）；
 * 2. 顶部 Hero 看板：预估总费用（支持 USD/CNY 汇率换算与错峰折算）+ 总 Token 消耗（实际上行/下行/缓存命中）；
 * 3. 「其中今日」行：本会话今日（本地日切）引擎回合的 ↑/↓/费用；
 * 4. 2×2 核心指标格：请求次数与轮次、缓存命中率与节省量、LLM 纯模型耗时、工具调用耗时与次数，
 *    另加「墙钟合计」全宽格（供 LLM / 工具两栏交叉对照）；
 * 5. 按模型明细列表：多模型/子代理场景下各模型的 Token 占比与分摊费用；
 * 6. 兜底台账与费率说明：中断/回退回合的台账自动并入合计，并**如实披露来源**
 *    （没有回合行、非引擎上报，不冒认为引擎回合）。
 *
 * 口径算术走 @shared/usageSummary 的 mergeSessionUsageTotals（与桌面同源，端内不另写
 * 一份求和）：速率分子 = 面板「↓ 下行」同一集合（含台账/赛马归并）、分母 = 本会话
 * LLM 耗时，故「速率 × LLM 耗时 = ↓」在面板上可逐位验算。
 */

import { useEffect, useMemo, useState } from 'react';
import { Activity, Clock, Coins, Database, Sparkles, Wrench, X, Zap } from 'lucide-react';

import type { RemoteMessage, RemoteTurnUsageCost, SessionUsageCost } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { fmtCost, fmtDurationShort, fmtDurationUsage, fmtInt, fmtShort } from '@shared/format';
import { startOfDay } from '@shared/dates';
import { isInheritedTurnEnd, mergeSessionUsageTotals, summarizeMessages } from '@shared/usageSummary';
import { useT, useI18nStore } from '../i18n';

// -------------------------------------------------------------- 组件本体

export function SessionUsageSheet({
  open,
  onClose,
  sessionId,
  messages,
  sessionCreatedAt,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  messages: RemoteMessage[];
  /** 本会话创建时刻（继承行判据）。**必须由调用方传入**：归档会话只存在于
   *  `archivedSessions`（`session.list` 经 `isRemoteVisible` 滤掉了归档），
   *  在抽屉内只查 `sessions` 会拿到 undefined → 判据静默失效、继承行被重复计入
   *  （实测归档 fork `c4795b8a` 673,948,340 vs 自有 25,610,803，26×）。
   *  调用方（SessionPage）已按 archivedView 解析出正确的会话对象。 */
  sessionCreatedAt?: number;
}): JSX.Element | null {
  const t = useT();
  const lang = useI18nStore((s) => s.locale);
  const settings = useRemoteStore((s) => s.settings);
  const currency = (settings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = settings?.cnyRate ?? 7.2;

  const [cost, setCost] = useState<SessionUsageCost | null>(null);
  const [loadingCost, setLoadingCost] = useState(false);

  // 打开时主动刷新费用与台账
  useEffect(() => {
    if (!open || !sessionId) return;
    setLoadingCost(true);
    client
      .call<SessionUsageCost>('session.usageCost', { sessionId }, 15_000)
      .then((res) => {
        setCost(res);
      })
      .catch(() => {
        setCost(null);
      })
      .finally(() => {
        setLoadingCost(false);
      });
  }, [open, sessionId]);

  // 继承行（fork/换引擎复制来的历史 turn_end）不计入：消耗归属原会话，
  // 本会话再计一次即重复（用户裁决 2026-09-24）。判据走**共享真源**
  // `isInheritedTurnEnd`（桌面顶栏 SessionUsageChip 与主进程 SessionManager
  // 同源）—— 手写判据一旦演进必然漂移。
  const summary = useMemo(
    () => summarizeMessages(messages.filter((m) => !isInheritedTurnEnd(m, sessionCreatedAt))),
    [messages, sessionCreatedAt],
  );

  // 面板合计的唯一算术在 @shared/usageSummary（mergeSessionUsageTotals，与桌面
  // SessionUsageChip 同源，端内不再自持一份求和）：本会话自有回合 + 台账兜底
  // （中断/已回退回合，无 turn_end 行）+ 赛马归并（本对话作为宿主的全部角色会话
  // 消耗）三源合并。台账/赛马只贡献计数与 token（无耗时数据），故墙钟 / LLM /
  // 工具三栏恒等于本会话口径；生成速率在**合并集**上重算 —— 分子与「↓ 下行」同一
  // 集合、分母与「LLM 耗时」同一只钟，「速率 × LLM 耗时 = ↓」可逐位验算。
  const ledgerAgg = cost?.ledger;
  const raceAgg = cost?.race;
  const totals = mergeSessionUsageTotals(summary, { ledger: ledgerAgg, race: raceAgg });
  const hasRace = totals.raceActive;
  const hasLedger = totals.ledgerActive;
  const showRaceCost = hasRace && ((raceAgg?.costUsd ?? 0) > 0 || raceAgg?.costPartial === true);
  const totalCalls = totals.calls;
  const totalInput = totals.input;
  const totalOutput = totals.output;
  const totalCached = totals.cached;
  const totalFreshInput = totals.fresh;
  const totalTokens = totals.total;
  const cachePct = totalInput > 0 ? (totalCached / totalInput) * 100 : 0;
  const ledgerText = ledgerAgg
    ? [
        `↑${fmtShort(ledgerAgg.input, lang)}`,
        `↓${fmtShort(ledgerAgg.output, lang)}`,
        t('sessUsageCallsN', { n: fmtInt(ledgerAgg.calls) }),
      ].join(' · ')
    : '—';

  // 「其中今日」：本会话今日（本地日切）引擎回合的 ↑/↓/费用 —— 标题下的口径行说明
  // 「累计可跨天」，这一行回答「其中有多少是今天」（与全局用量统计的「当天」同口径
  // 窗口）。**不按 open 门控**：Sheet 离场动画期间（240ms）抽屉仍在上屏，按 open 清空
  // 会让今日行先闪成 `—` 再消失；而抽屉完全关闭时本组件根本不被渲染（Sheet 未挂载），
  // 所以这里的扫描只发生在抽屉可见期。
  // 台账补账与赛马归并无逐回合时间（主进程只回合计值），无法按日切分，故不计入
  // 该行 —— 抽屉底部有对应说明，不冒认。
  const todayMessages = useMemo(
    () =>
      messages.filter(
        (m) => !isInheritedTurnEnd(m, sessionCreatedAt) && m.createdAt >= startOfDay(Date.now()),
      ),
    [messages, sessionCreatedAt],
  );
  const today = useMemo(() => summarizeMessages(todayMessages), [todayMessages]);
  const todayIds = useMemo(
    () => todayMessages.flatMap((m) => (m.kind === 'turn_end' ? [m.id] : [])),
    [todayMessages],
  );
  const todayIdsKey = useMemo(() => todayIds.join(','), [todayIds]);
  const [todayCostUsd, setTodayCostUsd] = useState<number | null>(null);
  // 今日费用：与单回合费用同一条路（费率表只在主进程）—— 按今日回合 id 批量算价，
  // 再按行原币折算成 USD 汇总（抽屉其余金额都是 USD 汇总口径）。
  useEffect(() => {
    if (todayIds.length === 0) {
      setTodayCostUsd(null);
      return;
    }
    let alive = true;
    client
      .call<RemoteTurnUsageCost[]>('session.turnUsageCosts', { sessionId, messageIds: todayIds }, 15_000)
      .then((list) => {
        if (!alive) return;
        setTodayCostUsd(
          list.reduce((sum, r) => sum + (r.currency === 'cny' ? r.cost / cnyRate : r.cost), 0),
        );
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, todayIdsKey, cnyRate]);
  const todayCostText =
    todayCostUsd != null && todayCostUsd > 0 ? fmtCost(todayCostUsd, currency, cnyRate) : null;
  const todayText =
    today.input + today.output > 0
      ? [
          `↑${fmtShort(today.input, lang)}`,
          `↓${fmtShort(today.output, lang)}`,
          ...(todayCostText ? [todayCostText] : []),
        ].join(' · ')
      : '—';

  const costUsd = cost?.costUsd ?? 0;
  const costPartial = cost?.costPartial ?? false;

  const hasData = summary.turns > 0 || totalTokens > 0 || costUsd > 0;

  return (
    <Sheet open={open} onClose={onClose} dock cardClassName="min-h-[48vh] max-h-[82vh]">
      {/* 顶部标题（完全无缝一体化，零分隔线） */}
      <div className="px-4 pb-1 pt-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-accent/10 text-[13px] text-accent">
              📊
            </span>
            <div>
              <h2 className="text-[14px] font-semibold text-ink">{t('sessUsageTitle')}</h2>
              <p className="mt-0.5 text-[10.5px] leading-tight text-ink-faint">{t('sessUsageScopeLife')}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-95 active:bg-bg-active"
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* 内容滚动区 */}
      <div className="no-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
        {!hasData && !loadingCost ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <Coins size={36} className="text-ink-faint opacity-40" />
            <p className="mt-3 text-[13px] font-medium text-ink-soft">{t('sessUsageNoData')}</p>
            <p className="mt-1 text-[11px] text-ink-faint">{t('sessUsageCostHint')}</p>
          </div>
        ) : (
          <>
            {/* 1. Hero 顶栏概览双卡：左 Token 消耗，右 预估费用 */}
            <div className="grid grid-cols-2 gap-2.5">
              {/* 左卡：总 Token 消耗与缓存 */}
              <div
                className="relative flex flex-col justify-between overflow-hidden rounded-2xl border p-3.5"
                style={{
                  borderColor: 'var(--line)',
                  background: 'linear-gradient(135deg, rgba(59, 130, 246, 0.05), transparent 70%), var(--bg-input)',
                }}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-ink-soft">{t('sessUsageTokens')}</span>
                    <Database size={14} className="text-info" />
                  </div>
                  <div className="mt-1.5">
                    <span className="font-mono text-[20px] font-bold tracking-tight text-ink tabular-nums">
                      {fmtShort(totalTokens, lang)}
                    </span>
                  </div>
                </div>
                <div className="mt-2.5 space-y-1">
                  {/* 行 1：总上行 与 缓存率（血缘同框归一） */}
                  <div className="flex items-center justify-between text-[10px] font-mono text-ink-faint tabular-nums whitespace-nowrap">
                    <div className="flex items-center gap-1 truncate">
                      <span className="font-medium text-info">↑</span>
                      <span>{fmtShort(totalInput, lang)}</span>
                    </div>
                    {totalCached > 0 && (
                      <div className="flex items-center gap-1 shrink-0">
                        <Sparkles size={11} className="shrink-0 text-accent" />
                        <span className="text-ink-soft">{cachePct.toFixed(1)}%</span>
                      </div>
                    )}
                  </div>
                  {/* 行 2：实际冷上行 与 下行生成（真实计费净增） */}
                  <div className="flex items-center justify-between text-[10px] font-mono text-ink-faint tabular-nums whitespace-nowrap">
                    <div className="truncate">
                      {totalCached > 0 ? (
                        <span>
                          <span className="opacity-80">{lang === 'zh' ? '实际' : 'Fresh'}</span>{' '}
                          <span>{fmtShort(totalFreshInput, lang)}</span>
                        </span>
                      ) : (
                        <span>&nbsp;</span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="font-medium text-ok">↓</span>
                      <span>{fmtShort(totalOutput, lang)}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 右卡：预估费用 */}
              <div
                className="relative flex flex-col justify-between overflow-hidden rounded-2xl border p-3.5"
                style={{
                  borderColor: 'var(--line)',
                  background: 'linear-gradient(135deg, rgba(234, 179, 8, 0.06), transparent 70%), var(--bg-input)',
                }}
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-ink-soft">{t('sessUsageCost')}</span>
                    <Coins size={14} className="text-accent" />
                  </div>
                  <div className="mt-1.5 flex items-baseline gap-1">
                    {loadingCost && !cost ? (
                      <div className="py-1">
                        <BrandSpinner size={16} color="var(--accent)" />
                      </div>
                    ) : (
                      <span className="font-mono text-[20px] font-bold tracking-tight text-accent tabular-nums">
                        {costPartial ? '≥ ' : ''}
                        {fmtCost(costUsd, currency, cnyRate)}
                      </span>
                    )}
                  </div>
                </div>
                <p className="mt-2 text-[10px] leading-tight text-ink-faint">
                  {costPartial ? t('sessUsageCostPartial') : t('sessUsageCostHint')}
                </p>
              </div>
            </div>

            {/* 「其中今日」：本会话今日（本地日切）引擎回合的 ↑/↓/费用（口径行说明
                「累计可跨天」，这一行回答「其中有多少是今天」） */}
            <div
              className="flex items-center justify-between rounded-xl px-3 py-2 text-[11px] text-ink-faint"
              style={{ background: 'var(--bg-input)', border: '1px solid var(--line)' }}
            >
              <span>{t('sessUsageToday')}</span>
              <span className="font-mono tabular-nums text-ink">{todayText}</span>
            </div>

            {/* 赛马归并拆分行（费用含本场全部角色会话消耗时拆出） */}
            {showRaceCost && (
              <div
                className="flex items-center justify-between rounded-xl px-3 py-2 text-[11px] text-ink-faint"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--line)' }}
              >
                <span>{t('sessUsageRace')}</span>
                <span className="font-mono tabular-nums text-ink">
                  {raceAgg?.costPartial ? '≥ ' : ''}
                  {fmtCost(raceAgg?.costUsd ?? 0, currency, cnyRate)}
                </span>
              </div>
            )}

            {/* 2. 2×2 核心指标宫格（纯粹性能看板） */}
            <div className="grid grid-cols-2 gap-2.5">
              {/* 1. API 调用 */}
              <div
                className="rounded-2xl border p-3"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <Activity size={13} className="text-info" />
                  <span>{t('sessUsageRequests')}</span>
                </div>
                <div className="mt-1.5 flex items-baseline justify-between">
                  <span className="font-mono text-[16px] font-semibold text-ink tabular-nums">
                    {totalCalls} <span className="text-[11px] font-normal text-ink-faint">次</span>
                  </span>
                  <span className="text-[10.5px] font-mono text-ink-faint tabular-nums">
                    {t('sessUsagePrompts', { n: summary.turns })}
                  </span>
                </div>
              </div>

              {/* 2. 首 Token 响应 */}
              <div
                className="rounded-2xl border p-3"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <Zap size={13} className="text-warn" />
                  <span>{t('sessUsageFirstToken')}</span>
                </div>
                <div className="mt-1.5 flex items-baseline justify-between">
                  <span className="font-mono text-[16px] font-semibold text-ink tabular-nums">
                    {summary.firstTokenAvgMs != null && summary.firstTokenAvgMs > 0
                      ? fmtDurationShort(summary.firstTokenAvgMs)
                      : '—'}
                  </span>
                  <span className="text-[10.5px] text-ink-faint">
                    {t('sessUsageAvgResponse')}
                  </span>
                </div>
              </div>

              {/* 3. LLM 耗时 */}
              <div
                className="rounded-2xl border p-3"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <Clock size={13} className="text-ok" />
                  <span>{t('sessUsageLlmTime')}</span>
                </div>
                <div className="mt-1.5 flex items-baseline justify-between">
                  <span className="font-mono text-[16px] font-semibold text-ink tabular-nums">
                    {fmtDurationUsage(totals.llmMs)}
                  </span>
                </div>
              </div>

              {/* 4. 工具调用 */}
              <div
                className="rounded-2xl border p-3"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <Wrench size={13} className="text-accent" />
                  <span>{t('sessUsageToolTime')}</span>
                </div>
                <div className="mt-1.5 flex items-baseline justify-between">
                  <span className="font-mono text-[16px] font-semibold text-ink tabular-nums">
                    {summary.toolCallsCount} <span className="text-[11px] font-normal text-ink-faint">次</span>
                  </span>
                  <span className="text-[10.5px] font-mono text-ink-faint tabular-nums">
                    {fmtDurationUsage(totals.toolMs)}
                  </span>
                </div>
              </div>

              {/* 5. 计时口径（全宽）：墙钟合计（LLM / 工具两栏的对照基准，
                  llmMs + toolMs ≤ wallMs 恒成立）+ 生成速率（与桌面同款口径说明：
                  分子 = 「↓ 下行」同一集合、分母 = 上面这只 LLM 钟）。
                  台账/赛马无耗时数据，这两行只覆盖本会话引擎上报的回合 */}
              <div
                className="col-span-2 rounded-2xl border p-3"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                    <Clock size={13} className="text-ink-soft" />
                    <span>{t('sessUsageWall')}</span>
                  </div>
                  <div className="flex items-baseline gap-2">
                    <span className="text-[10.5px] font-mono text-ink-faint">{t('sessUsageWallHint')}</span>
                    <span className="font-mono text-[16px] font-semibold text-ink tabular-nums">
                      {fmtDurationUsage(totals.wallMs)}
                    </span>
                  </div>
                </div>
                {totals.tokensPerSec != null && totals.tokensPerSec > 0 && (
                  <div className="mt-1.5 flex items-center justify-between">
                    <span className="text-[11px] text-ink-faint">{t('sessUsageTokPerSec')}</span>
                    <span className="font-mono text-[13px] font-semibold text-ink tabular-nums">
                      {totals.tokensPerSec.toFixed(1)} t/s
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* 3. 按模型明细（若有） */}
            {cost?.byModel && cost.byModel.length > 0 && (
              <div
                className="rounded-2xl border p-3.5"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="mb-2.5 text-[12px] font-medium text-ink">{t('sessUsageByModel')}</div>
                <div className="space-y-2">
                  {cost.byModel.map((bm) => {
                    const rowTokens = bm.input + bm.output;
                    const rowFresh = Math.max(0, bm.input - bm.cached);
                    const rowCachePct = bm.input > 0 ? (bm.cached / bm.input) * 100 : 0;
                    return (
                      <div
                        key={bm.model}
                        className="rounded-xl border p-2.5"
                        style={{ borderColor: 'var(--line)', background: 'var(--bg)' }}
                      >
                        <div className="flex items-center justify-between">
                          <span className="truncate font-mono text-[12px] font-medium text-ink">
                            {bm.model}
                          </span>
                          <span className="font-mono text-[12px] font-semibold text-accent tabular-nums">
                            {/* 未匹配费率的模型显示「—」而非 `¥0`：后者会被读成免费，
                                而事实是价目未知（卡片下方有 costPartial 汇总说明）。 */}
                            {bm.unpriced ? '—' : fmtCost(bm.costUsd, currency, cnyRate)}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center justify-between text-[10.5px] font-mono text-ink-faint tabular-nums">
                          <span>
                            ↑{fmtShort(bm.input, lang)}
                            {rowCachePct > 0 ? `（实 ${fmtShort(rowFresh, lang)} · ${rowCachePct === 100 ? '100' : rowCachePct.toFixed(1)}%）` : ''}
                          </span>
                          <span>↓{fmtShort(bm.output, lang)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 4. 台账兜底披露（若包含中断/回退台账）：如实披露这部分用量的来源
                （没有回合行、非引擎上报），不冒认为引擎回合（契约 349 同精神）；
                「其中今日」行与耗时/速率三栏都不含它，故此处同时说明边界 */}
            {hasLedger && (
              <div
                className="rounded-xl px-3 py-2 text-[11px] text-ink-faint"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--line)' }}
              >
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <span className="text-[12px]">ℹ️</span>
                    <span>{t('sessUsageLedger')}</span>
                  </span>
                  <span className="font-mono tabular-nums text-ink">{ledgerText}</span>
                </div>
                <p className="mt-1 text-[10.5px] leading-tight">{t('sessUsageLedgerHint')}</p>
              </div>
            )}

            {/* 今日行的口径边界：台账补账与赛马归并无逐回合时间，不进今日行 */}
            {(hasLedger || hasRace) && (
              <p className="text-[10.5px] leading-tight text-ink-faint">{t('sessUsageTodayHint')}</p>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
