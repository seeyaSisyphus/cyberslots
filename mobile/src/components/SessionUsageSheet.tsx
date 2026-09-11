/**
 * SessionUsageSheet — 手机端会话累计用量与费用详情抽屉（对应桌面 SessionUsageChip 明细卡）。
 *
 * 展示内容：
 * 1. 顶部 Hero 看板：预估总费用（支持 USD/CNY 汇率换算与错峰折算）+ 总 Token 消耗（实际上行/下行/缓存命中）；
 * 2. 2×2 核心指标格：请求次数与轮次、缓存命中率与节省量、LLM 纯模型耗时、工具调用耗时与次数；
 * 3. 按模型明细列表：多模型/子代理场景下各模型的 Token 占比与分摊费用；
 * 4. 兜底台账与费率说明：中断/回退回合的台账自动并入合计。
 */

import { useEffect, useMemo, useState } from 'react';
import { Activity, ArrowDownToLine, ArrowUpFromLine, Clock, Coins, Database, Wrench, X } from 'lucide-react';

import type { RemoteMessage, SessionUsageCost } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { Sheet } from './Sheet';
import { BrandSpinner } from './BrandSpinner';
import { useT, useI18nStore } from '../i18n';

// -------------------------------------------------------------- 格式化工具

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/** 大数短格式：zh 用 万/亿，en 用 k/M/B。 */
function fmtShort(n: number, lang: string): string {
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

function fmtCost(usd: number, currency: 'usd' | 'cny' = 'usd', rate = 7.2): string {
  if (!Number.isFinite(usd) || usd <= 0) return currency === 'cny' ? '¥0' : '$0';
  const v = currency === 'cny' ? usd * rate : usd;
  const sym = currency === 'cny' ? '¥' : '$';
  const eps = currency === 'cny' ? 0.07 : 0.01;
  if (v >= 1000) return `${sym}${Math.round(v).toLocaleString('en-US')}`;
  if (v >= eps) return `${sym}${v.toFixed(2)}`;
  return `<${sym}${eps.toFixed(2)}`;
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return sec > 0 ? `${m}m ${sec}s` : `${m}m`;
}

// -------------------------------------------------------------- 消息汇总计算

interface LocalSummary {
  turns: number;
  countableTurns: number;
  calls: number;
  input: number;
  output: number;
  cached: number;
  freshInput: number;
  durationMs: number;
  llmMs: number;
  toolMs: number;
  toolCallsCount: number;
}

function summarizeMessages(msgs: RemoteMessage[]): LocalSummary {
  let turns = 0;
  let countableTurns = 0;
  let calls = 0;
  let input = 0;
  let output = 0;
  let cached = 0;
  let durationMs = 0;
  let llmMs = 0;
  let toolMs = 0;
  let toolCallsCount = 0;

  // 统计每回合工具调用耗时与次数
  const toolsByTurn = new Map<number, { count: number; durationMs: number }>();
  for (const m of msgs) {
    if (m.kind === 'tool_call') {
      toolCallsCount++;
      const cur = toolsByTurn.get(m.turnId) ?? { count: 0, durationMs: 0 };
      cur.count++;
      if (typeof m.durationMs === 'number' && m.durationMs > 0) {
        cur.durationMs += m.durationMs;
        toolMs += m.durationMs;
      }
      toolsByTurn.set(m.turnId, cur);
    }
  }

  for (const m of msgs) {
    if (m.kind === 'turn_end') {
      turns++;
      const u = m.usage;
      const tInfo = toolsByTurn.get(m.turnId) ?? { count: 0, durationMs: 0 };
      const explicitCalls = (u as { apiCalls?: number } | undefined)?.apiCalls;
      const turnCalls = explicitCalls != null ? Math.max(1, explicitCalls) : Math.max(1, 1 + tInfo.count);
      calls += turnCalls;

      if (m.durationMs && m.durationMs > 0) {
        durationMs += m.durationMs;
      }

      if (m.apiDurationMs && m.apiDurationMs > 0) {
        llmMs += m.apiDurationMs;
      } else if (m.durationMs && m.durationMs > 0) {
        llmMs += Math.max(0, m.durationMs - tInfo.durationMs);
      }

      if (u && !u.approx) {
        const rawIn = u.inputTokens ?? 0;
        const cIn = u.cachedInputTokens ?? 0;
        const out = u.outputTokens ?? 0;
        const normIn = cIn > rawIn ? rawIn + cIn : rawIn;

        if (normIn > 0 || out > 0 || cIn > 0) {
          countableTurns++;
          input += normIn;
          output += out;
          cached += cIn;
        }
      }
    }
  }

  const freshInput = Math.max(0, input - cached);
  return {
    turns,
    countableTurns,
    calls,
    input,
    output,
    cached,
    freshInput,
    durationMs,
    llmMs,
    toolMs,
    toolCallsCount,
  };
}

// -------------------------------------------------------------- 组件本体

export function SessionUsageSheet({
  open,
  onClose,
  sessionId,
  messages,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  messages: RemoteMessage[];
}): JSX.Element | null {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const lang = settings?.language ?? 'zh';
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

  const summary = useMemo(() => summarizeMessages(messages), [messages]);

  // 并入主进程返回的台账兜底（如果有中断/回退回合）与赛马归并（本对话作为
  // 宿主的全部角色会话消耗，与桌面顶栏 chip 同口径）
  const raceAgg = cost?.race;
  const hasRace = raceAgg != null && raceAgg.sessions > 0;
  const showRaceCost = hasRace && ((raceAgg?.costUsd ?? 0) > 0 || raceAgg?.costPartial === true);
  const totalCalls = summary.calls + (cost?.ledger?.calls ?? 0) + (raceAgg?.calls ?? 0);
  const totalInput = summary.input + (cost?.ledger?.input ?? 0) + (raceAgg?.input ?? 0);
  const totalOutput = summary.output + (cost?.ledger?.output ?? 0) + (raceAgg?.output ?? 0);
  const totalCached = summary.cached + (cost?.ledger?.cached ?? 0) + (raceAgg?.cached ?? 0);
  const totalFreshInput = Math.max(0, totalInput - totalCached);
  const totalTokens = totalInput + totalOutput;
  const cachePct = totalInput > 0 ? (totalCached / totalInput) * 100 : 0;
  const hasLedger = !!cost?.ledger && (cost.ledger.calls > 0 || cost.ledger.input > 0);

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
              {/* 左卡：总 Token 消耗 */}
              <div
                className="relative overflow-hidden rounded-2xl border p-3.5"
                style={{
                  borderColor: 'var(--line)',
                  background: 'linear-gradient(135deg, rgba(59, 130, 246, 0.05), transparent 70%), var(--bg-input)',
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-medium text-ink-soft">{t('sessUsageTokens')}</span>
                  <Database size={14} className="text-info" />
                </div>
                <div className="mt-2">
                  <span className="font-mono text-[20px] font-bold tracking-tight text-ink tabular-nums">
                    {fmtShort(totalTokens, lang)}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[10px] font-mono text-ink-faint tabular-nums">
                  <span>↑{fmtShort(totalInput, lang)}</span>
                  <span>·</span>
                  <span>↓{fmtShort(totalOutput, lang)}</span>
                </div>
              </div>

              {/* 右卡：预估费用 */}
              <div
                className="relative overflow-hidden rounded-2xl border p-3.5"
                style={{
                  borderColor: 'var(--line)',
                  background: 'linear-gradient(135deg, rgba(234, 179, 8, 0.06), transparent 70%), var(--bg-input)',
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-medium text-ink-soft">{t('sessUsageCost')}</span>
                  <Coins size={14} className="text-accent" />
                </div>
                <div className="mt-2 flex items-baseline gap-1">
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
                <p className="mt-1 text-[10px] leading-tight text-ink-faint">
                  {costPartial ? t('sessUsageCostPartial') : t('sessUsageCostHint')}
                </p>
              </div>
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

            {/* 2. 2×2 核心指标宫格 */}
            <div className="grid grid-cols-2 gap-2.5">
              {/* 请求次数 */}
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
                  <span className="text-[11px] text-ink-faint">{summary.turns} 轮对话</span>
                </div>
              </div>

              {/* 缓存命中率 */}
              <div
                className="rounded-2xl border p-3"
                style={{ borderColor: 'var(--line)', background: 'var(--bg-input)' }}
              >
                <div className="flex items-center gap-1.5 text-[11px] text-ink-faint">
                  <ArrowUpFromLine size={13} className="text-warn" />
                  <span>{t('sessUsageCacheRate')}</span>
                </div>
                <div className="mt-1.5 flex items-baseline justify-between">
                  <span className="font-mono text-[16px] font-semibold text-ink tabular-nums">
                    {cachePct.toFixed(1)}%
                  </span>
                  <span className="text-[10.5px] font-mono text-ink-faint tabular-nums">
                    省 {fmtShort(totalCached, lang)}
                  </span>
                </div>
              </div>

              {/* LLM 耗时 */}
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
                    {fmtDuration(summary.llmMs)}
                  </span>
                  <span className="text-[10.5px] text-ink-faint">
                    总 {fmtDuration(summary.durationMs)}
                  </span>
                </div>
              </div>

              {/* 工具调用 */}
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
                    {fmtDuration(summary.toolMs)}
                  </span>
                </div>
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
                            {fmtCost(bm.costUsd, currency, cnyRate)}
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

            {/* 4. 台账兜底说明（若包含中断/回退台账） */}
            {hasLedger && (
              <div
                className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-[11px] text-ink-faint"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--line)' }}
              >
                <span className="text-[12px]">ℹ️</span>
                <span>{t('sessUsageLedgerIncluded')}</span>
              </div>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
