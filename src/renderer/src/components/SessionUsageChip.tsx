/**
 * SessionUsageChip — 会话顶栏的累计 token 用量入口：
 * 紧凑 chip 常驻显示总消耗（开奖滚动数字），hover 或回合完成时弹出明细卡
 * （口径说明 / 请求次数 / 上行总 / 实际上行 / 下行 / 缓存率 / 其中今日 +
 * LLM / 工具 / 墙钟耗时 + 首 token 平均 / 生成速率 + 预估费用（含按模型明细、
 * 其中赛马、其中台账补账）+ 引擎支持度说明）。
 * 数据纯渲染层派生：求和当前会话消息里的 turn_end 行 —— fork / 切引擎会把
 * 完整历史复制进新会话消息文件，累计天然含切换前历史；归一口径与全局用量
 * 统计同 SSOT（@shared/usageSummary，approx 行不入统计、omp/antigravity
 * 原始语义修正）。引擎不上报（kimi ACP）时数字位显示 — 并文字说明。
 * 费用与台账兜底回合（中断/已回退，无 turn_end 行）经 IPC 从主进程查询
 * （含高峰/错峰分段、CNY 折算），台账行的请求/token 并入合计数字。
 *
 * 口径披露（M4）：标题下方常驻一行口径说明 —— 本面板是**本会话自创建以来的
 * 全生命周期累计（可跨天）**，与全局用量统计的「当天」窗口不是一回事
 * （用户实测把两者直接相减，读出「用量统计比总量还多」）。「其中今日」行给出
 * 该会话今日（本地日切）的 ↑/↓/费用；台账补账与赛马归并无逐回合时间，不计入
 * 今日行，面板有对应说明。
 * 合计与速率走 @shared/usageSummary 的 mergeSessionUsageTotals（双端唯一算术）：
 * 速率分子 = 面板「↓ 下行」同一集合（含台账/赛马归并）、分母 = 面板「LLM」栏
 * 同一只钟，故「速率 × LLM 耗时 = ↓」可逐位验算；墙钟合计供三栏交叉对照。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  EMPTY_SESSION_USAGE,
  isInheritedTurnEnd,
  mergeSessionUsageTotals,
  summarizeMessages,
  type SessionUsageSummary,
} from '@shared/usageSummary';
import { startOfDay } from '@shared/dates';
import { useChatStore } from '../store/chatStore';
import { MENU_SWAP_MS, useMenuAnimation } from '../hooks/useMenuAnimation';
import { useEscClose } from '../hooks/useEscClose';
import { useT } from '../i18n';
import { fmtCost, fmtInt, fmtShort } from '@shared/format';
import { RollingNumber } from './RollingNumber';
import type { SessionUsageCost, TurnUsageCostRequest } from '@shared/types';

/** 回合完成后明细卡自动停留时长（ms）。 */
const AUTO_POP_MS = 20_000;

/** 数字滚动等浮层 pop-in 结束再起滚（160ms 入场 + 40ms 余量）。 */
const ROLL_START_DELAY_MS = MENU_SWAP_MS + 40;

/** 回合完成弹卡时的滚动起点：上一回合累计值 + 当时已显示的费用。 */
interface UsageRollFrom {
  summary: SessionUsageSummary | null;
  cost: SessionUsageCost | null;
}

const EMPTY_ROLL_FROM: UsageRollFrom = { summary: null, cost: null };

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
  // 继承行（fork/换引擎复制来的历史 turn_end）不计入：它们的消耗归属原会话，
  // 本会话再计一次即重复（用户裁决 2026-09-24）。
  const sessionCreatedAt = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.createdAt);
  const summary = useMemo(
    () =>
      messages
        ? summarizeMessages(messages.filter((m) => !isInheritedTurnEnd(m, sessionCreatedAt)))
        : EMPTY_SESSION_USAGE,
    [messages, sessionCreatedAt],
  );

  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const chipRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const hovering = useRef(false);
  const pinnedRef = useRef(false);
  const openTimer = useRef(0);
  const closeTimer = useRef(0);
  const prevRef = useRef<{ sid: string; turns: number } | null>(null);
  const prevSummaryRef = useRef<SessionUsageSummary | null>(null);
  const [rollFrom, setRollFrom] = useState<UsageRollFrom>(EMPTY_ROLL_FROM);

  // 「其中今日」：本会话**今日**（本地日切）引擎回合的用量 —— 标题下的口径行说明
  // 「累计可跨天」，这一行回答「其中有多少是今天」（与全局用量统计的「当天」同口径
  // 窗口）。只在浮层展开时算：折叠态没有任何消费方，不必每帧扫长历史。
  // 门控取 `menuOpen`（open || 离场动画中）而非 `open`：离场那 160ms 浮层仍在上屏，
  // 若此时清空，今日行会先闪成 `—` 再消失。
  // 台账补账与赛马归并无逐回合时间（主进程只回合计值），无法按日切分，故不计入
  // 该行 —— 面板有对应说明（sessUsageTodayHint），不冒认。
  const today = useMemo(
    () =>
      menuOpen && messages
        ? summarizeMessages(
            messages.filter(
              (m) => !isInheritedTurnEnd(m, sessionCreatedAt) && m.createdAt >= startOfDay(Date.now()),
            ),
          )
        : EMPTY_SESSION_USAGE,
    [menuOpen, messages, sessionCreatedAt],
  );

  // 「其中今日」的费用：与单回合费用同一条路（费率表只在主进程）—— 按今日回合快照
  // 批量算价，再按行原币折算成 USD 汇总（面板其余金额都是 USD 汇总口径）。
  const todayRequests = useMemo<TurnUsageCostRequest[]>(
    () =>
      menuOpen && messages
        ? messages.flatMap((m) =>
            m.kind === 'turn_end' &&
            !isInheritedTurnEnd(m, sessionCreatedAt) &&
            m.createdAt >= startOfDay(Date.now())
              ? [
                  {
                    messageId: m.id,
                    createdAt: m.createdAt,
                    usage: m.usage,
                    modelId: m.modelId,
                    resolvedModel: m.resolvedModel,
                  },
                ]
              : [],
          )
        : [],
    [menuOpen, messages, sessionCreatedAt],
  );
  const todayCostVersion = useMemo(() => JSON.stringify(todayRequests), [todayRequests]);
  const [todayCostUsd, setTodayCostUsd] = useState<number | null>(null);
  useEffect(() => {
    if (todayRequests.length === 0) {
      setTodayCostUsd(null);
      return;
    }
    let alive = true;
    void window.cyberslots
      .turnUsageCosts(sessionId, todayRequests)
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
  }, [sessionId, todayCostVersion, cnyRate]);

  // 预估费用：主进程按 turn_end 行计算（含高峰/错峰分段、CNY 折算），
  // 回合结束时重新拉取。
  const [cost, setCost] = useState<SessionUsageCost | null>(null);
  const fetchCost = useCallback((): void => {
    void window.cyberslots
      .sessionUsageCost(sessionId)
      .then((c) => setCost(c))
      .catch(() => undefined);
  }, [sessionId]);

  // 会话切换时清空旧费用与上一份滚动起点。
  useEffect(() => {
    pinnedRef.current = false;
    setCost(null);
    setRollFrom(EMPTY_ROLL_FROM);
    fetchCost();
  }, [sessionId, fetchCost]);

  // 浮层展开时补拉一次：赛马进行期宿主没有自身回合，「回合结束 / 转入 error」
  // 两个既有触发点都覆盖不到赛马角色会话的消耗增长，打开明细即得最新归并值。
  useEffect(() => {
    if (open) fetchCost();
  }, [open, fetchCost]);

  // 回合被中断/出错收尾时不产生 turn_end 行（token 求和口径不变），但主进程
  // 会在检查点台账终账 —— 会话状态转入 error 时重拉，把兜底账目并进面板。
  const sessStatus = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const prevStatusRef = useRef(sessStatus);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = sessStatus;
    if (sessStatus === 'error' && prev !== 'error') fetchCost();
  }, [sessStatus, fetchCost]);

  // 右侧 dock 展开/折叠（含网页调试模式拉宽）或左侧会话侧栏折叠都会平移
  // 顶栏 chip，浮层 fixed 锚点随即失效错位——直接收起小窗，等用户重新悬浮
  // 再按新位置弹出。
  const sidebarCollapsed = useChatStore((s) => s.sidebarCollapsed);
  const panelOpen = useChatStore((s) => s.rightPanels[sessionId]?.open ?? false);
  const dockFocus = useChatStore((s) => s.dockFocus);
  useEffect(() => {
    pinnedRef.current = false;
    setOpen(false);
  }, [panelOpen, dockFocus, sidebarCollapsed]);

  // 收起一开始就清掉滚动起点：pop-out 期间 useMenuAnimation 会先卸载再
  // 以 leaving 态重挂浮层，若此时仍带 fromText，金额会从旧值重播滚动，
  // 视觉上就是「收起时金额又滚回变小了」。用 layout effect 保证在
  // pop-out 重挂帧之前清空，展开/收起都显示当前值。
  useLayoutEffect(() => {
    if (!open) {
      pinnedRef.current = false;
      setRollFrom(EMPTY_ROLL_FROM);
    }
  }, [open]);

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
      if (!hovering.current && !pinnedRef.current) setOpen(false);
    }, ms);
  };

  // 回合完成（turns +1）→ 明细卡自动弹出，停留 AUTO_POP_MS 后收回（hover 保持）。
  // 守卫：悬浮中 / z-30 覆盖层开着（大小窗串行规则）/ 窗口失焦 不弹；
  // 水合完成前的中间态与切换会话的首帧只记录基线，不误弹。
  useEffect(() => {
    if (!hydrated) return;
    const prev = prevRef.current;
    const prevSummary = prevSummaryRef.current;
    prevRef.current = { sid: sessionId, turns: summary.turns };
    prevSummaryRef.current = summary;
    if (!prev || prev.sid !== sessionId || summary.turns <= prev.turns) return;
    // 回合结束时刷新费用。
    fetchCost();
    if (hovering.current) return;
    const st = useChatStore.getState();
    if (st.usageOpen || st.settingsOpen || st.archivedOpen || st.cronOpen) return;
    if (!document.hasFocus()) return;
    // 记录上一回合累计值与旧费用：浮层里的数字从旧值滚到新值（而非挂载即终值）。
    pinnedRef.current = false;
    setRollFrom({ summary: prevSummary, cost });
    setOpen(true);
    scheduleClose(AUTO_POP_MS);
  }, [summary, sessionId, hydrated, fetchCost, cost]);

  const onEnter = (): void => {
    hovering.current = true;
    window.clearTimeout(closeTimer.current);
    window.clearTimeout(openTimer.current);
    if (!open) {
      openTimer.current = window.setTimeout(() => setOpen(true), 180);
    }
  };
  const onLeave = (): void => {
    hovering.current = false;
    window.clearTimeout(openTimer.current);
    if (!pinnedRef.current) {
      scheduleClose(160);
    }
  };

  const onToggle = (): void => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    setOpen((prev) => {
      if (!prev) {
        pinnedRef.current = true;
        return true;
      }
      if (!pinnedRef.current) {
        // 当前虽展开但未锁定（hover 临时弹出或回合结束自动弹出），点击升级为锁定常驻，不关
        pinnedRef.current = true;
        return true;
      }
      pinnedRef.current = false;
      hovering.current = false;
      return false;
    });
  };

  useEscClose(open, () => {
    pinnedRef.current = false;
    hovering.current = false;
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    setOpen(false);
  });

  // 浮层外点击关闭（不阻断页面其余区域交互）
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) || chipRef.current?.contains(target)) return;
      pinnedRef.current = false;
      hovering.current = false;
      window.clearTimeout(openTimer.current);
      window.clearTimeout(closeTimer.current);
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  // 面板合计的唯一算术在 @shared/usageSummary（mergeSessionUsageTotals）：本会话
  // 自有回合 + 台账兜底（中断/已回退，无 turn_end 行）+ 赛马归并（本对话作为宿主的
  // 全部角色会话消耗）三源合并，双端同源。台账/赛马只贡献计数与 token（无耗时
  // 数据），故墙钟 / LLM / 工具三栏恒等于本会话口径；生成速率在**合并集**上重算 ——
  // 分子与面板「↓ 下行」同一集合、分母与「LLM」栏同一只钟，用户可用
  // 「速率 × LLM 耗时 = ↓」逐位验算。
  const ledgerAgg = cost?.ledger;
  const raceAgg = cost?.race;
  const totals = mergeSessionUsageTotals(summary, { ledger: ledgerAgg, race: raceAgg });
  const hasLedger = totals.ledgerActive;
  const hasRace = totals.raceActive;
  const showRaceCost = hasRace && ((raceAgg?.costUsd ?? 0) > 0 || raceAgg?.costPartial === true);
  if (summary.turns === 0 && !hasLedger && !hasRace) return null;

  const noData = summary.countableTurns === 0 && !hasLedger && !hasRace;
  const { calls, input, output, cached, total, fresh } = totals;
  const cacheRate = !noData && input > 0 ? `${((cached / input) * 100).toFixed(1)}%` : '—';
  const hasTiming = totals.llmMs > 0 || totals.toolMs > 0 || totals.wallMs > 0;
  const firstTokenAvg = summary.firstTokenAvgMs != null ? fmtSecondsCompact(summary.firstTokenAvgMs) : '—';
  const tokensPerSec = totals.tokensPerSec != null ? `${Math.round(totals.tokensPerSec)} tok/s` : null;
  const hasLatency = summary.firstTokenAvgMs != null || tokensPerSec != null;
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
  // 台账补账行：如实披露这部分用量的来源（中断/已回退回合，没有回合行、非引擎上报），
  // 不冒认为引擎回合（契约 349 同精神）。
  const ledgerRowText = (l: { calls: number; input: number; output: number; cached: number }): string =>
    [
      `↑${fmtShort(l.input, lang)}`,
      `↓${fmtShort(l.output, lang)}`,
      t('sessUsageCallsN', { n: fmtInt(l.calls) }),
    ].join(' · ');
  const ledgerText = hasLedger && ledgerAgg ? ledgerRowText(ledgerAgg) : '—';
  // fixed 锚定 chip 下方右对齐；必须 portal 到 body —— 主视图根 view-enter 的
  // will-change: transform 会使 fixed 相对主视图而非视口（页面过渡规范红线）。
  const rect = menuOpen ? chipRef.current?.getBoundingClientRect() : undefined;

  const hasCost = cost != null && (cost.costUsd > 0 || cost.costPartial);

  // 回合完成自动弹卡时，把上一回合的格式化结果作为各数字行的滚动起点。
  const prev = rollFrom.summary;
  const prevCost = rollFrom.cost;
  const costText = hasCost
    ? `${cost.costPartial ? '≥ ' : ''}${fmtCost(cost.costUsd, currency, cnyRate)}`
    : '';
  const prevCostText =
    prevCost != null && (prevCost.costUsd > 0 || prevCost.costPartial)
      ? `${prevCost.costPartial ? '≥ ' : ''}${fmtCost(prevCost.costUsd, currency, cnyRate)}`
      : undefined;
  const prevLedger = rollFrom.cost?.ledger;
  const prevRace = rollFrom.cost?.race;
  // 上一回合的**合并**合计：滚动起点必须与当前行的口径同一集合（否则「↓」会从
  // 一个只含自有回合的旧值滚到含台账/赛马的终值，视觉上多滚一截）。
  const prevTotals = mergeSessionUsageTotals(prev ?? EMPTY_SESSION_USAGE, {
    ledger: prevLedger,
    race: prevRace,
  });
  const prevHas =
    prev != null &&
    (prev.countableTurns > 0 ||
      (prevLedger != null && prevLedger.calls + prevLedger.input + prevLedger.output + prevLedger.cached > 0) ||
      (prevRace != null && prevRace.sessions > 0));
  const prevCountable = prev != null && prev.countableTurns > 0;
  const fromValues = {
    requests: prevHas ? fmtInt(prevTotals.calls) : undefined,
    input: prevHas ? fmtShort(prevTotals.input, lang) : undefined,
    fresh: prevHas ? fmtShort(prevTotals.fresh, lang) : undefined,
    output: prevHas ? fmtShort(prevTotals.output, lang) : undefined,
    cacheRate:
      prevHas && prevTotals.input > 0
        ? `${((prevTotals.cached / prevTotals.input) * 100).toFixed(1)}%`
        : undefined,
    llm: prevCountable && prev.llmMs > 0 ? fmtDurationCompact(prev.llmMs) : undefined,
    tool: prevCountable && prev.toolMs > 0 ? fmtDurationCompact(prev.toolMs) : undefined,
    wall: prevCountable && prev.wallMs > 0 ? fmtDurationCompact(prev.wallMs) : undefined,
    ledger:
      prevTotals.ledgerActive && prevLedger != null ? ledgerRowText(prevLedger) : undefined,
    firstTokenAvg:
      prevCountable && prev.firstTokenAvgMs != null
        ? fmtSecondsCompact(prev.firstTokenAvgMs)
        : undefined,
    tokensPerSec:
      prevCountable && prevTotals.tokensPerSec != null
        ? `${Math.round(prevTotals.tokensPerSec)} tok/s`
        : undefined,
  };

  const row = (label: string, value: string, fromValue?: string): JSX.Element => (
    <div className="flex items-center justify-between text-[11.5px] leading-6">
      <span className="text-ink-faint">{label}</span>
      <span className="font-medium tabular-nums text-ink">
        <RollingNumber
          key={sessionId}
          text={value}
          fromText={fromValue}
          startDelayMs={ROLL_START_DELAY_MS}
        />
      </span>
    </div>
  );

  return (
    <span className="flex shrink-0 items-center" onMouseEnter={onEnter} onMouseLeave={onLeave}>
      <button
        ref={chipRef}
        onClick={onToggle}
        className="flex items-center gap-1 rounded-md bg-bg-panel px-2 py-[3px] text-[11px] leading-[1.2] text-ink-soft transition hover:bg-bg-hover hover:text-ink"
      >
        <span>↑↓</span>
        {noData ? (
          <span className="font-mono">—</span>
        ) : (
          <RollingNumber key={sessionId} text={fmtShort(total, lang)} startDelayMs={ROLL_START_DELAY_MS} />
        )}
      </button>
      {menuOpen &&
        rect &&
        createPortal(
          <div
            ref={panelRef}
            className={`fixed z-50 w-64 rounded-xl border border-line bg-bg-input p-3.5 shadow-lg ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
            style={{ top: rect.bottom + 6, right: window.innerWidth - rect.right }}
            onMouseEnter={onEnter}
            onMouseLeave={onLeave}
          >
            <div className="mb-1 text-[11px] font-semibold text-ink">{t('sessUsageTitle')}</div>
            <div className="mb-1.5 text-[10.5px] leading-4 text-ink-faint">{t('sessUsageScopeLife')}</div>
            {row(t('sessUsageRequests'), noData ? '—' : fmtInt(calls), fromValues.requests)}
            {row(`↑ ${t('usageColInput')}`, noData ? '—' : fmtShort(input, lang), fromValues.input)}
            {row(t('usageColFreshInput'), noData ? '—' : fmtShort(fresh, lang), fromValues.fresh)}
            {row(`↓ ${t('usageColOutput')}`, noData ? '—' : fmtShort(output, lang), fromValues.output)}
            {row(t('usageColCacheRate'), cacheRate, fromValues.cacheRate)}
            {!noData && row(t('sessUsageToday'), todayText)}
            {!noData && hasLedger && (
              <>
                {row(t('sessUsageLedger'), ledgerText, fromValues.ledger)}
                <div className="text-[10.5px] leading-4 text-ink-faint">{t('sessUsageLedgerHint')}</div>
              </>
            )}
            {!noData && (hasLedger || hasRace) && (
              <div className="mt-1 text-[10.5px] leading-4 text-ink-faint">{t('sessUsageTodayHint')}</div>
            )}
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
                        {row('LLM', fmtDurationCompact(totals.llmMs), fromValues.llm)}
                        {row(t('sessUsageToolTime'), fmtDurationCompact(totals.toolMs), fromValues.tool)}
                        {row(t('sessUsageWall'), fmtDurationCompact(totals.wallMs), fromValues.wall)}
                      </>
                    )}
                    {hasLatency && (
                      <>
                        {row(t('sessUsageFirstTokenAvg'), firstTokenAvg, fromValues.firstTokenAvg)}
                        {tokensPerSec && row(t('sessUsageTokPerSec'), tokensPerSec, fromValues.tokensPerSec)}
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
                          text={costText}
                          fromText={prevCostText}
                          startDelayMs={ROLL_START_DELAY_MS}
                        />
                      </span>
                    </div>
                    {showRaceCost && (
                      <div className="flex items-center justify-between text-[10.5px] leading-[1.6] text-ink-faint">
                        <span className="truncate pr-2">{t('sessUsageRace')}</span>
                        <span className="shrink-0 tabular-nums">
                          {`${raceAgg?.costPartial ? '≥ ' : ''}${fmtCost(raceAgg?.costUsd ?? 0, currency, cnyRate)}`}
                        </span>
                      </div>
                    )}
                    {(cost.byModel.length > 1 || cost.byModel.some((m) => m.unpriced)) &&
                      cost.byModel.map((mb) => (
                        <div
                          key={mb.model}
                          className="flex items-center justify-between text-[10.5px] leading-[1.6] text-ink-faint"
                        >
                          <span className="truncate pr-2 font-mono">{mb.model || '(default)'}</span>
                          <span className="shrink-0 tabular-nums">
                            {/* 未匹配费率的模型显示「—」而非 `¥0`：后者会被读成免费，
                                而事实是价目未知（面板下方有 costPartial 汇总说明）。 */}
                            {mb.unpriced ? '—' : fmtCost(mb.costUsd, currency, cnyRate)}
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
