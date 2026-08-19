/**
 * SessionUsageChip — 会话顶栏的累计 token 用量入口：
 * 紧凑 chip 常驻显示总消耗（开奖滚动数字），hover 或回合完成时弹出明细卡
 * （请求次数 / 上行总 / 实际上行 / 下行 / 缓存率 + LLM/工具耗时 +
 * 首 token 平均 / tok/s + 预估费用（含按模型明细）+ 引擎支持度说明）。
 * 数据纯渲染层派生：求和当前会话消息里的 turn_end 行 —— fork / 切引擎会把
 * 完整历史复制进新会话消息文件，累计天然含切换前历史；归一口径与全局用量
 * 统计同 SSOT（@shared/usageSummary，approx 行不入统计、omp/antigravity
 * 原始语义修正）。引擎不上报（kimi ACP）时数字位显示 — 并文字说明。
 * 费用经 IPC 从主进程查询（含缓存的高峰/错峰分段计费）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Tip } from './Tip';

import { EMPTY_SESSION_USAGE, summarizeMessages } from '@shared/usageSummary';
import { useChatStore } from '../store/chatStore';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { useT } from '../i18n';
import { fmtCost, fmtInt, fmtShort } from './UsageQuota';
import { RollingNumber } from './RollingNumber';
import type { SessionUsageCost } from '@shared/types';

/** 回合完成后明细卡自动停留时长（ms）。 */
const AUTO_POP_MS = 20_000;

/** 性能行的紧凑时长：1m43s / 43s（与 Claude Code 用量展示同形）。 */
function fmtDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const s = ms / 1000;
  if (s < 60) {
    const v = Math.round(s * 10) / 10;
    return `${Number.isInteger(v) ? String(v) : v.toFixed(1)}s`;
  }
  let m = Math.floor(s / 60);
  let sec = Math.round(s % 60);
  if (sec === 60) {
    m += 1;
    sec = 0;
  }
  return `${m}m${sec}s`;
}

/** 首 token 平均延迟：<60s 一位小数（整秒去掉 .0），更长走紧凑时分。 */
function fmtSecondsCompact(ms: number): string {
  if (ms >= 60_000) return fmtDurationCompact(ms);
  const s = ms / 1000;
  const v = Math.round(s * 10) / 10;
  return `${Number.isInteger(v) ? String(v) : v.toFixed(1)}s`;
}

export function SessionUsageChip({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const messages = useChatStore((s) => s.ui[sessionId]?.messages);
  const hydrated = useChatStore((s) => s.ui[sessionId]?.hydrated);
  const summary = useMemo(
    () => (messages ? summarizeMessages(messages) : EMPTY_SESSION_USAGE),
    [messages],
  );

  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const chipRef = useRef<HTMLButtonElement>(null);
  const hovering = useRef(false);
  const openTimer = useRef(0);
  const closeTimer = useRef(0);
  const prevRef = useRef<{ sid: string; turns: number } | null>(null);

  // 预估费用：主进程按 turn_end 行计算（含高峰/错峰分段、CNY 折算），
  // 回合结束时重新拉取。
  const [cost, setCost] = useState<SessionUsageCost | null>(null);
  const fetchCost = useCallback((): void => {
    void window.cyberslots
      .sessionUsageCost(sessionId)
      .then((c) => setCost(c))
      .catch(() => undefined);
  }, [sessionId]);

  // 会话切换时清空旧费用。
  useEffect(() => {
    setCost(null);
    fetchCost();
  }, [sessionId, fetchCost]);

  useEffect(
    () => () => {
      window.clearTimeout(openTimer.current);
      window.clearTimeout(closeTimer.current);
    },
    [],
  );

  const scheduleClose = (ms: number): void => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      if (!hovering.current) setOpen(false);
    }, ms);
  };

  // 回合完成（turns +1）→ 明细卡自动弹出，停留 AUTO_POP_MS 后收回（hover 保持）。
  // 守卫：悬浮中 / z-30 覆盖层开着（大小窗串行规则）/ 窗口失焦 不弹；
  // 水合完成前的中间态与切换会话的首帧只记录基线，不误弹。
  useEffect(() => {
    if (!hydrated) return;
    const prev = prevRef.current;
    prevRef.current = { sid: sessionId, turns: summary.turns };
    if (!prev || prev.sid !== sessionId || summary.turns <= prev.turns) return;
    // 回合结束时刷新费用。
    fetchCost();
    if (hovering.current) return;
    const st = useChatStore.getState();
    if (st.usageOpen || st.settingsOpen || st.archivedOpen || st.cronOpen) return;
    if (!document.hasFocus()) return;
    setOpen(true);
    scheduleClose(AUTO_POP_MS);
  }, [summary, sessionId, hydrated, fetchCost]);

  const onEnter = (): void => {
    hovering.current = true;
    window.clearTimeout(closeTimer.current);
    window.clearTimeout(openTimer.current);
    openTimer.current = window.setTimeout(() => setOpen(true), 180);
  };
  const onLeave = (): void => {
    hovering.current = false;
    window.clearTimeout(openTimer.current);
    scheduleClose(160);
  };

  if (summary.turns === 0) return null;

  const noData = summary.countableTurns === 0;
  const total = summary.input + summary.output;
  const fresh = summary.input - summary.cached;
  const cacheRate =
    !noData && summary.input > 0 ? `${((summary.cached / summary.input) * 100).toFixed(1)}%` : '—';
  const hasTiming = summary.llmMs > 0 || summary.toolMs > 0;
  const firstTokenAvg = summary.firstTokenAvgMs != null ? fmtSecondsCompact(summary.firstTokenAvgMs) : '—';
  const tokensPerSec = summary.tokensPerSec != null ? `${Math.round(summary.tokensPerSec)} tok/s` : null;
  const hasLatency = summary.firstTokenAvgMs != null || tokensPerSec != null;
  // fixed 锚定 chip 下方右对齐；必须 portal 到 body —— 主视图根 view-enter 的
  // will-change: transform 会使 fixed 相对主视图而非视口（页面过渡规范红线）。
  const rect = menuOpen ? chipRef.current?.getBoundingClientRect() : undefined;

  const hasCost = cost != null && (cost.costUsd > 0 || cost.costPartial);

  const row = (label: string, value: string): JSX.Element => (
    <div className="flex items-center justify-between text-[11.5px] leading-6">
      <span className="text-ink-faint">{label}</span>
      <span className="font-medium tabular-nums text-ink">
        <RollingNumber key={sessionId} text={value} />
      </span>
    </div>
  );

  return (
    <span className="flex shrink-0 items-center" onMouseEnter={onEnter} onMouseLeave={onLeave}>
      <Tip content={t('sessUsageTitle')}>
        <button
          ref={chipRef}
          className="flex items-center gap-1 rounded-md bg-bg-panel px-2 py-[3px] text-[11px] leading-[1.2] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
        <span>↑↓</span>
        {noData ? (
          <span className="font-mono">—</span>
        ) : (
          <RollingNumber key={sessionId} text={fmtShort(total, lang)} />
        )}
      </button>
      </Tip>
      {menuOpen &&
        rect &&
        createPortal(
          <div
            className={`fixed z-50 w-64 rounded-xl border border-line bg-bg-input p-3.5 shadow-lg ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
            style={{ top: rect.bottom + 6, right: window.innerWidth - rect.right }}
            onMouseEnter={onEnter}
            onMouseLeave={onLeave}
          >
            <div className="mb-2 text-[11px] font-semibold text-ink">{t('sessUsageTitle')}</div>
            {row(t('sessUsageRequests'), noData ? '—' : fmtInt(summary.calls))}
            {row(`↑ ${t('usageColInput')}`, noData ? '—' : fmtShort(summary.input, lang))}
            {row(t('usageColFreshInput'), noData ? '—' : fmtShort(fresh, lang))}
            {row(`↓ ${t('usageColOutput')}`, noData ? '—' : fmtShort(summary.output, lang))}
            {row(t('usageColCacheRate'), cacheRate)}
            {noData ? (
              <div className="mt-2 border-t border-line pt-2 text-[10.5px] leading-4 text-ink-faint">
                {t('sessUsageNoData')}
              </div>
            ) : (
              <>
                {(hasTiming || hasLatency) && (
                  <div className="mt-2 border-t border-line pt-2">
                    {hasTiming && (
                      <>
                        {row('LLM', fmtDurationCompact(summary.llmMs))}
                        {row(t('sessUsageToolTime'), fmtDurationCompact(summary.toolMs))}
                      </>
                    )}
                    {hasLatency && (
                      <>
                        {row(t('sessUsageFirstTokenAvg'), firstTokenAvg)}
                        {tokensPerSec && row(t('sessUsageTokPerSec'), tokensPerSec)}
                      </>
                    )}
                  </div>
                )}
                {hasCost && (
                  <div className="mt-2 border-t border-line pt-2">
                    <div className="flex items-center justify-between text-[11.5px] leading-6">
                      <span className="text-ink-faint">{t('sessUsageCost')}</span>
                      <span className="font-medium tabular-nums text-accent">
                        <RollingNumber
                          key={sessionId}
                          text={`${cost.costPartial ? '≥ ' : ''}${fmtCost(cost.costUsd, currency, cnyRate)}`}
                        />
                      </span>
                    </div>
                    {cost.byModel.length > 1 &&
                      cost.byModel.map((mb) => (
                        <div
                          key={mb.model}
                          className="flex items-center justify-between text-[10.5px] leading-[1.6] text-ink-faint"
                        >
                          <span className="truncate pr-2 font-mono">{mb.model || '(default)'}</span>
                          <span className="shrink-0 tabular-nums">
                            {fmtCost(mb.costUsd, currency, cnyRate)}
                          </span>
                        </div>
                      ))}
                    {cost.costPartial && (
                      <div className="mt-0.5 text-[10.5px] leading-4 text-ink-faint">
                        {t('sessUsageCostPartial')}
                      </div>
                    )}
                  </div>
                )}
                {summary.turns > summary.countableTurns && (
                  <div className="mt-2 border-t border-line pt-2 text-[10.5px] leading-4 text-ink-faint">
                    {t('sessUsagePartial', { n: summary.turns - summary.countableTurns })}
                  </div>
                )}
                {summary.fallbackCallsTurns > 0 && (
                  <div
                    className={`text-[10.5px] leading-4 text-ink-faint ${
                      summary.turns > summary.countableTurns
                        ? 'mt-1'
                        : 'mt-2 border-t border-line pt-2'
                    }`}
                  >
                    {t('sessUsageCallsFallback')}
                  </div>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
