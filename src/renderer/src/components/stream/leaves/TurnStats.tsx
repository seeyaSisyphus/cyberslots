/**
 * TurnStats — 桌面回合结束统计行（↑上行/缓存% · ↓下行 · t/s · 用时 · 费用 + 复制与回答信息卡）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子），核心派生复用 `@shared/turnStatsViewModel`。
 */

import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { antigravityAccountPoolSupported, mergeAntigravityCatalogModels } from '@shared/antigravity';
import { Check, ClipboardCheck, Copy, Info } from 'lucide-react';

import { modelDisplayLabel } from '@shared/engineModelCatalog';
import { effortLabel, fmtDurationShort, fmtElapsed, fmtInt } from '@shared/format';
import { isUserStoppedTurn } from '@shared/turnFold';
import { deriveTurnStatsViewModel } from '@shared/turnStatsViewModel';
import { ENGINE_LABELS, type TurnUsageCost, type UnifiedMessage } from '@shared/types';
import { resolveCodexCatalogForSession } from '@shared/codexProvider';
import type { TurnMetrics } from '@shared/usageSummary';
import { resolveEffectiveEffort } from '../../../effort';
import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { antigravityModelsForSession } from '../../../store/antigravityCatalogLoader';
import { useChatStore } from '../../../store/chatStore';
import { useEngineConfigsSnapshot } from '../../../store/engineConfigsSnapshot';
import { useBootstrapDisplayLabel } from '../../../store/bootstrapDisplayClient';
import {
  EMPTY_ANTIGRAVITY_MODELS,
  EMPTY_CODEX_CATALOG,
  EMPTY_KIMI_MODELS,
  EMPTY_PI_MODELS,
  useEngineLabelsContext,
  useSessionEffortContext,
  useSessionMetaContext,
} from '../MessageContexts';
import { Tip } from '../../Tip';

const RESIZE_THROTTLE_MS = 200;

const DEFAULT_GAP_PX = 6;
const DEFAULT_DOT_PX = 7;
/** 换行后与图标按钮 `p-0.5`（2px）墨迹左缘对齐。 */
const WRAPPED_STATS_INDENT_PX = 2;

type WrapLayout = {
  key: string;
  wrapped: boolean;
  rows: number[][];
};

function measureElementWidth(el: HTMLElement): number {
  const rectW = el.getBoundingClientRect().width;
  return rectW > 0 ? rectW : el.offsetWidth;
}

function wrapLayoutsEqual(a: WrapLayout, b: WrapLayout): boolean {
  if (a.key !== b.key || a.wrapped !== b.wrapped || a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i++) {
    const ra = a.rows[i]!;
    const rb = b.rows[i]!;
    if (ra.length !== rb.length) return false;
    for (let j = 0; j < ra.length; j++) {
      if (ra[j] !== rb[j]) return false;
    }
  }
  return true;
}

/** 将统计项按行内可用宽度贪心折行（单项 `whitespace-nowrap` 不内部断行，且不留行首/行尾悬空 `·`）。 */
function packStatRows(itemWidths: readonly number[], lineAvail: number, sepW: number): number[][] {
  const rows: number[][] = [];
  let current: number[] = [];
  let currentW = 0;
  for (let i = 0; i < itemWidths.length; i++) {
    const w = itemWidths[i]!;
    if (current.length === 0) {
      current.push(i);
      currentW = w;
    } else if (currentW + sepW + w <= lineAvail + 0.5) {
      current.push(i);
      currentW += sepW + w;
    } else {
      rows.push(current);
      current = [i];
      currentW = w;
    }
  }
  if (current.length > 0) rows.push(current);
  return rows;
}

/** 回合结束统计行（取代分隔线）：↑上行（缓存比例） · ↓下行 · tts · 用时 · 费用。
 *  复制按钮是纯图标，在统计行行首常驻显示。
 *  字符数估算（approx，kimi ACP 降级）不展示 token 数，只留用时。 */
export function TurnStats({
  msg,
  sessionId,
  conclusionText,
  turnCost,
  turnMetrics,
}: {
  msg: Extract<UnifiedMessage, { kind: 'turn_end' }>;
  sessionId: string;
  conclusionText: string;
  /** 该统计行的估算费用（主进程按当前费率表计算；未匹配时缺省）。 */
  turnCost?: TurnUsageCost;
  /** 单回合过程指标（API 调用 / LLM 时间 / 工具调用与耗时；缺省 = 不渲染新 4 行）。 */
  turnMetrics?: TurnMetrics;
}): JSX.Element | null {
  const t = useT();
  const metaCtx = useSessionMetaContext(sessionId);
  const labelsCtx = useEngineLabelsContext();
  const effortCtx = useSessionEffortContext(sessionId);

  const storeMeta = useChatStore((s) => (metaCtx.provided ? undefined : s.sessions.find((m) => m.id === sessionId)));
  const storeModels = useChatStore((s) => (metaCtx.provided ? undefined : s.ui[sessionId]?.models));
  const storeEffort = useChatStore((s) => (effortCtx.provided ? undefined : s.efforts[sessionId]));
  const storeThinking = useChatStore((s) => (effortCtx.provided ? undefined : s.ui[sessionId]?.thinking));
  const storeCodexCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.codexCatalog));
  const storeCodexDefaultEffort = useChatStore((s) => (labelsCtx.provided ? undefined : s.codexDefaultEffort));
  const storeOpencodeCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.opencodeCatalog));
  const storeOmpCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.ompCatalog));
  const storeDshCatalog = useChatStore((s) => (labelsCtx.provided ? undefined : s.dshCatalog));
  const storePiModels = useChatStore((s) => (labelsCtx.provided ? undefined : s.piModels));
  const storeAgyPoolModels = useChatStore((s) => (labelsCtx.provided ? undefined : s.antigravityModels));
  const storeKimiModels = useChatStore((s) => (labelsCtx.provided ? undefined : s.kimiModels));
  const storeClaudeLabels = useChatStore((s) => (labelsCtx.provided ? undefined : s.claudeModelLabels));
  const storeLang = useChatStore((s) => (labelsCtx.provided ? undefined : (s.settings?.language ?? 'zh')));

  const engine = metaCtx.provided ? metaCtx.engine : storeMeta?.engine;
  const sessionModelId = metaCtx.provided ? metaCtx.modelId : storeMeta?.modelId;
  const sessionAgySlot = metaCtx.provided ? metaCtx.antigravityAccountSlot : storeMeta?.antigravityAccountSlot;
  const storeAgySlotModels = useChatStore((s) =>
    metaCtx.provided ? EMPTY_ANTIGRAVITY_MODELS : antigravityModelsForSession(s, sessionAgySlot),
  );
  const sessionModels = metaCtx.provided ? metaCtx.models : storeModels;
  const sessionEffort = effortCtx.provided ? effortCtx.effort : storeEffort;
  const globalCodexCatalog = (labelsCtx.provided ? labelsCtx.codexCatalog : storeCodexCatalog) ?? EMPTY_CODEX_CATALOG;
  const globalCodexDefaultEffort = labelsCtx.provided ? labelsCtx.codexDefaultEffort : storeCodexDefaultEffort;
  const codexProviderCatalogs = useChatStore((s) => s.codexProviderCatalogs);
  const codexSnap = useEngineConfigsSnapshot()?.codex;
  const codexProviderId = metaCtx.provided ? metaCtx.codexProviderId : storeMeta?.codexProviderId;
  const sessionCodex = resolveCodexCatalogForSession({
    engine,
    sessionProviderId: codexProviderId,
    codexSnap,
    codexProviderCatalogs,
    globalCatalog: globalCodexCatalog,
    globalDefaultEffort: globalCodexDefaultEffort,
  });
  const codexCatalog = sessionCodex.catalog;
  const codexDefaultEffort = sessionCodex.defaultEffort;
  const opencodeCatalog = labelsCtx.provided ? labelsCtx.opencodeCatalog : storeOpencodeCatalog;
  const ompCatalog = labelsCtx.provided ? labelsCtx.ompCatalog : storeOmpCatalog;
  const dshCatalog = labelsCtx.provided ? labelsCtx.dshCatalog : storeDshCatalog;
  const piModels = (labelsCtx.provided ? labelsCtx.piModels : storePiModels) ?? EMPTY_PI_MODELS;
  const agySlotModels = metaCtx.provided
    ? (metaCtx.agySlotModels ?? EMPTY_ANTIGRAVITY_MODELS)
    : storeAgySlotModels;
  const agyPoolModels = labelsCtx.provided ? (labelsCtx.antigravityModels ?? EMPTY_ANTIGRAVITY_MODELS) : storeAgyPoolModels;
  const agyLabelModels = useMemo(
    () =>
      antigravityAccountPoolSupported(msg.engine ?? engine)
        ? mergeAntigravityCatalogModels(agySlotModels, agyPoolModels)
        : agySlotModels,
    [msg.engine, engine, agySlotModels, agyPoolModels],
  );
  const ompThinking = effortCtx.provided ? effortCtx.thinking : storeThinking;
  const kimiModels = (labelsCtx.provided ? labelsCtx.kimiModels : storeKimiModels) ?? EMPTY_KIMI_MODELS;
  const claudeLabels = labelsCtx.provided ? labelsCtx.claudeModelLabels : storeClaudeLabels;
  const lang = labelsCtx.provided ? (labelsCtx.lang ?? 'zh') : (storeLang ?? 'zh');
  // 两个独立反馈态（正文 / 结论）用 key 区分，不再各声明一个 useState。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const [infoOpen, setInfoOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const prefixRef = useRef<HTMLDivElement>(null);
  const statsRef = useRef<HTMLSpanElement>(null);
  const dotWidthRef = useRef(0);
  const [layout, setLayout] = useState<WrapLayout>({ key: '', wrapped: false, rows: [] });

  // omp 透传 API 原始语义归一、kimi approx 隐藏策略、t/s 与 tooltip 口径收敛到 @shared/turnStatsViewModel。
  const { inlineParts: parts, hintKind } = deriveTurnStatsViewModel({
    usage: msg.usage,
    engine,
    durationMs: msg.durationMs,
    outputDurationMs: msg.outputDurationMs,
    apiDurationMs: msg.apiDurationMs,
    stopReason: msg.stopReason,
    turnCost,
    stoppedLabel: t('msgStopped'),
    formatDuration: fmtElapsed,
    includeCostInInline: true,
    allowApproxContext: true,
  });

  const stopped = isUserStoppedTurn(msg.stopReason);
  const stoppedText = stopped && parts[0] === t('msgStopped') ? parts[0] : undefined;
  const statsParts = stoppedText ? parts.slice(1) : parts;
  const statsKey = `${stoppedText ?? ''}\0${statsParts.join('\0')}`;
  const hasStats = statsParts.length > 0;
  const hasConclusion = Boolean(conclusionText);
  const rendered = parts.length > 0 || Boolean(turnMetrics);
  const infoEngine = msg.engine ?? engine;
  const infoModelId = msg.modelId ?? sessionModelId ?? '';
  const infoAgySlot =
    antigravityAccountPoolSupported(infoEngine) && sessionAgySlot !== undefined
      ? `#account-${sessionAgySlot}`
      : undefined;
  const bootstrapFallbackLabel = useBootstrapDisplayLabel(infoEngine, infoModelId, labelsCtx.cliPaths, infoAgySlot);

  useLayoutEffect(() => {
    if (!rendered || !hasStats) return;
    const check = (): void => {
      const container = containerRef.current;
      const prefix = prefixRef.current;
      const statsEl = statsRef.current;
      if (!container || !prefix || !statsEl) return;
      const available = container.clientWidth;
      if (available <= 0) return;

      const itemNodes = statsEl.querySelectorAll<HTMLElement>('[data-stat-item]');
      if (itemNodes.length !== statsParts.length) return;

      const rowEl = statsEl.querySelector<HTMLElement>('[data-stat-row]') ?? statsEl;
      const rawGap = Number.parseFloat(getComputedStyle(rowEl).columnGap);
      const gap = Number.isFinite(rawGap) && rawGap > 0 ? rawGap : DEFAULT_GAP_PX;
      const dotNode = statsEl.querySelector<HTMLElement>('[data-stat-sep]');
      const measuredDot = dotNode ? measureElementWidth(dotNode) : 0;
      if (measuredDot > 0) dotWidthRef.current = measuredDot;
      const dotW = measuredDot > 0 ? measuredDot : dotWidthRef.current || DEFAULT_DOT_PX;
      const sepW = gap * 2 + dotW;

      const prefixW = measureElementWidth(prefix);
      const itemWidths: number[] = [];
      let statsSingleW = 0;
      for (let i = 0; i < itemNodes.length; i++) {
        const w = measureElementWidth(itemNodes[i]!);
        itemWidths.push(w);
        statsSingleW += w;
      }
      if (itemWidths.length > 1) {
        statsSingleW += (itemWidths.length - 1) * sepW;
      }

      const bridgeW = stoppedText ? sepW : gap;
      const shouldWrap = prefixW + bridgeW + statsSingleW > available + 0.5;
      const next: WrapLayout = shouldWrap
        ? {
            key: statsKey,
            wrapped: true,
            rows: packStatRows(itemWidths, Math.max(0, available - WRAPPED_STATS_INDENT_PX), sepW),
          }
        : {
            key: statsKey,
            wrapped: false,
            rows: [itemWidths.map((_, i) => i)],
          };
      setLayout((prev) => (wrapLayoutsEqual(prev, next) ? prev : next));
    };

    let lastCheckAt = Number.NEGATIVE_INFINITY;
    let lastMeasuredWidth = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const runCheck = (): void => {
      const w = containerRef.current?.clientWidth ?? 0;
      if (w > 0) {
        lastMeasuredWidth = w;
        lastCheckAt = Date.now();
      }
      check();
    };

    runCheck();

    const scheduleCheck = (): void => {
      const w = containerRef.current?.clientWidth ?? 0;
      if (w > 0 && w === lastMeasuredWidth) return;
      const now = Date.now();
      // leading + trailing 节流（契约 706③ + 800）：首帧有效宽度与窗外首次变化立即响应，窗内连续拖拽合并至尾沿。
      if ((lastMeasuredWidth === 0 && w > 0) || now - lastCheckAt >= RESIZE_THROTTLE_MS) {
        if (resizeTimer !== undefined) {
          clearTimeout(resizeTimer);
          resizeTimer = undefined;
        }
        runCheck();
        return;
      }
      if (resizeTimer !== undefined) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined;
        runCheck();
      }, Math.min(RESIZE_THROTTLE_MS, Math.max(0, RESIZE_THROTTLE_MS - (now - lastCheckAt))));
    };
    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const ro = new ResizeObserver(scheduleCheck);
      ro.observe(containerRef.current);
      return () => {
        ro.disconnect();
        if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      };
    }
    window.addEventListener('resize', scheduleCheck);
    return () => {
      window.removeEventListener('resize', scheduleCheck);
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    };
  }, [rendered, hasStats, hasConclusion, statsKey, stoppedText, statsParts.length]);

  // 行内统计为空但仍有单回合指标时照常渲染：ⓘ 信息卡是这些指标的唯一入口，
  // 早退会让「无 token / 无用时 / 无费用」的回合（如 kimi ACP 近似行）看不到 tip。
  if (!rendered) return null;
  // 统计行 tooltip：↑ 段两种口径易误读（累计上行+缓存命中率 vs 上下文占用），
  // 悬浮说明消除歧义（2026-08-13 用户实测把缓存率当成上下文占用百分比）。
  const statsTitle =
    hintKind === 'tokens'
      ? t('turnStatsHintTokens')
      : hintKind === 'ctx'
        ? t('turnStatsHintCtx')
        : undefined;

  // 回合快照优先（turn_end 创建时盖章），旧消息回退会话当前引擎/模型/思考深度；
  // 目录尚未水合且回落原始 slug 时，仅用于展示层尝试 Display-Only 兜底名（绝不进入模型选项）。
  const resolvedInfoModel = modelDisplayLabel(infoEngine, infoModelId, {
    codexCatalog,
    ompCatalog,
    opencodeCatalog,
    dshCatalog,
    piModels,
    antigravityModels: agyLabelModels,
    kimiCatalog: sessionModels?.catalog,
    kimiModels,
    claudeLabels,
    lang,
  });
  const infoModel =
    resolvedInfoModel === infoModelId && bootstrapFallbackLabel ? bootstrapFallbackLabel : resolvedInfoModel;
  // 思考深度回退：按会话当前状态重算生效档（与 EffortPicker/sendPromptTo 同一解析）。
  const currentEffort = resolveEffectiveEffort({
    engine: infoEngine,
    override: sessionEffort,
    activeModel: sessionModels?.current || sessionModels?.available[0] || infoModelId || '',
    kimiModels,
    kimiCatalog: sessionModels?.catalog,
    codexCatalog,
    codexDefaultEffort,
    codexCatalogReady: sessionCodex.catalogReady,
    opencodeCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels: agySlotModels,
    ompThinking,
  });
  // explicit=false（opencode 未显选且目录无默认档）→ 不展示具体档，与发送侧一致。
  const infoEffort = msg.effort ?? (currentEffort?.explicit ? currentEffort.value : undefined);

  const copyAnswer = (): void => {
    const msgs = useChatStore.getState().ui[sessionId]?.messages ?? [];
    const text = msgs
      .filter((m) => m.kind === 'text' && m.turnId === msg.turnId)
      .map((m) => (m as Extract<UnifiedMessage, { kind: 'text' }>).text)
      .join('\n\n');
    if (!text) return;
    void copyText(text, 'answer');
  };

  const copyConclusion = (): void => {
    if (!conclusionText) return;
    void copyText(conclusionText, 'conclusion');
  };

  const isLayoutSynced = layout.key === statsKey;
  const wrapped = hasStats && isLayoutSynced && layout.wrapped;
  const effectiveRows = hasStats
    ? isLayoutSynced
      ? layout.rows
      : [statsParts.map((_, i) => i)]
    : [];

  return (
    <div
      ref={containerRef}
      className={`group/stats -my-1 flex min-w-0 max-w-full font-mono text-[11px] leading-none tabular-nums text-ink-faint ${
        wrapped ? 'flex-col items-start gap-y-1' : 'items-center gap-1.5'
      }`}
    >
      {/* 前缀操作区（复制结论/回答 + ⓘ 信息卡 + 可选已停止）：宽度不足时固定留在首行，统计从上行 token 起换到下一行 */}
      <div ref={prefixRef} className="flex shrink-0 items-center gap-1.5">
        {/* 只复制最终结论 — 行首常驻图标（有结论时显示），与统计文字同一中线 */}
        {conclusionText && (
          <Tip content={isCopied('conclusion') ? t('copied') : t('copyConclusion')}>
            <button
              onClick={copyConclusion}
              className="flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
            >
              {isCopied('conclusion') ? <Check size={10} className="text-ok" /> : <ClipboardCheck size={10} />}
            </button>
          </Tip>
        )}
        {/* 复制本回合完整回答 — 行首常驻图标，与统计文字同一中线 */}
        <Tip content={isCopied('answer') ? t('copied') : t('copyAnswer')}>
          <button
            onClick={copyAnswer}
            className="flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
          >
            {isCopied('answer') ? <Check size={10} className="text-ok" /> : <Copy size={10} />}
          </button>
        </Tip>
        {/* 回答信息 — 复制图标右侧，鼠标悬浮弹出小卡：完成时间 / 引擎 / 模型 / 思考深度 */}
        <span
          className="relative flex shrink-0 items-center"
          onMouseEnter={() => setInfoOpen(true)}
          onMouseLeave={() => setInfoOpen(false)}
        >
          <button
            type="button"
            aria-label={t('answerInfo')}
            onFocus={() => setInfoOpen(true)}
            onBlur={() => setInfoOpen(false)}
            className="flex shrink-0 items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
          >
            <Info size={10} />
          </button>
          {infoOpen && (
            <div className="pointer-events-none absolute bottom-5 left-0 z-20 whitespace-nowrap rounded-xl border border-line bg-bg-input px-3 py-2 font-sans text-[12px] leading-5 shadow-lg">
              <div className="grid grid-cols-[auto_1fr] gap-x-3">
                <span className="text-ink-faint">{t('completedAt')}</span>
                <span className="tabular-nums text-ink-soft">{new Date(msg.createdAt).toLocaleString()}</span>
                {infoEngine && (
                  <>
                    <span className="text-ink-faint">{t('engine')}</span>
                    <span className="text-ink-soft">{ENGINE_LABELS[infoEngine]}</span>
                  </>
                )}
                {infoModel && (
                  <>
                    <span className="text-ink-faint">{t('model')}</span>
                    <span className="text-ink-soft">{infoModel}</span>
                  </>
                )}
                {infoEffort && (
                  <>
                    <span className="text-ink-faint">{t('effort')}</span>
                    <span className="text-ink-soft">{effortLabel(infoEffort)}</span>
                  </>
                )}
                {turnMetrics && (
                  <>
                    <span className="text-ink-faint">{t('turnInfoApiCalls')}</span>
                    <span className="tabular-nums text-ink-soft">
                      {(turnMetrics.estimatedCalls ? '≈ ' : '') + fmtInt(turnMetrics.calls)}
                    </span>
                    <span className="text-ink-faint">{t('turnInfoLlmTime')}</span>
                    <span className="tabular-nums text-ink-soft">
                      {turnMetrics.llmMs != null ? fmtDurationShort(turnMetrics.llmMs) : '—'}
                    </span>
                    <span className="text-ink-faint">{t('turnInfoToolCalls')}</span>
                    <span className="tabular-nums text-ink-soft">{fmtInt(turnMetrics.toolCalls)}</span>
                    <span className="text-ink-faint">{t('turnInfoToolTime')}</span>
                    <span className="tabular-nums text-ink-soft">
                      {turnMetrics.toolMs != null ? fmtDurationShort(turnMetrics.toolMs) : '—'}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}
        </span>
        {stoppedText && <span className="shrink-0 whitespace-nowrap">{stoppedText}</span>}
      </div>
      {!wrapped && stoppedText && hasStats && (
        <span className="shrink-0 select-none text-ink-faint/40">·</span>
      )}
      {hasStats && (
        <Tip content={statsTitle} side="bottom" nowrap disabled={!statsTitle}>
          <span
            ref={statsRef}
            className={
              wrapped
                ? 'flex max-w-full flex-col items-start gap-y-1 pl-0.5 leading-snug'
                : 'flex shrink-0 items-center gap-1.5'
            }
          >
            {effectiveRows.map((row, rowIdx) => (
              <span key={rowIdx} data-stat-row="" className="flex items-center gap-1.5">
                {row.map((partIdx, colIdx) => (
                  <Fragment key={partIdx}>
                    {colIdx > 0 && (
                      <span data-stat-sep="" className="shrink-0 select-none text-ink-faint/40">
                        ·
                      </span>
                    )}
                    <span data-stat-item="" className="shrink-0 whitespace-nowrap">
                      {statsParts[partIdx]}
                    </span>
                  </Fragment>
                ))}
              </span>
            ))}
          </span>
        </Tip>
      )}
    </div>
  );
}
