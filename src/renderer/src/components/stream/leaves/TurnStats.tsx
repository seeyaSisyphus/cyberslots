/**
 * TurnStats — 桌面回合结束统计行（↑上行/缓存% · ↓下行 · t/s · 用时 · 费用 + 复制与回答信息卡）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子），核心派生复用 `@shared/turnStatsViewModel`。
 */

import { useMemo, useState } from 'react';
import { antigravityAccountPoolSupported, mergeAntigravityCatalogModels } from '@shared/antigravity';
import { Check, ClipboardCheck, Copy, Info } from 'lucide-react';

import { modelDisplayLabel } from '@shared/engineModelCatalog';
import { effortLabel, fmtDurationShort, fmtElapsed, fmtInt } from '@shared/format';
import { deriveTurnStatsViewModel } from '@shared/turnStatsViewModel';
import { ENGINE_LABELS, type TurnUsageCost, type UnifiedMessage } from '@shared/types';
import type { TurnMetrics } from '@shared/usageSummary';
import { resolveEffectiveEffort } from '../../../effort';
import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { useT } from '../../../i18n';
import { antigravityModelsForSession } from '../../../store/antigravityCatalogLoader';
import { useChatStore } from '../../../store/chatStore';
import { Tip } from '../../Tip';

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
  const engine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const sessionMeta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const sessionModelId = sessionMeta?.modelId;
  const sessionAgySlot = sessionMeta?.antigravityAccountSlot;
  const sessionModels = useChatStore((s) => s.ui[sessionId]?.models);
  const sessionEffort = useChatStore((s) => s.efforts[sessionId]);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const codexDefaultEffort = useChatStore((s) => s.codexDefaultEffort);
  const opencodeCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const agySlotModels = useChatStore((s) => antigravityModelsForSession(s, sessionAgySlot));
  const agyPoolModels = useChatStore((s) => s.antigravityModels);
  const agyLabelModels = useMemo(
    () =>
      antigravityAccountPoolSupported(msg.engine ?? engine)
        ? mergeAntigravityCatalogModels(agySlotModels, agyPoolModels)
        : agySlotModels,
    [msg.engine, engine, agySlotModels, agyPoolModels],
  );
  const ompThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  // 两个独立反馈态（正文 / 结论）用 key 区分，不再各声明一个 useState。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const [infoOpen, setInfoOpen] = useState(false);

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

  // 行内统计为空但仍有单回合指标时照常渲染：ⓘ 信息卡是这些指标的唯一入口，
  // 早退会让「无 token / 无用时 / 无费用」的回合（如 kimi ACP 近似行）看不到 tip。
  if (parts.length === 0 && !turnMetrics) return null;
  // 统计行 tooltip：↑ 段两种口径易误读（累计上行+缓存命中率 vs 上下文占用），
  // 悬浮说明消除歧义（2026-08-13 用户实测把缓存率当成上下文占用百分比）。
  const statsTitle =
    hintKind === 'tokens'
      ? t('turnStatsHintTokens')
      : hintKind === 'ctx'
        ? t('turnStatsHintCtx')
        : undefined;

  // 回合快照优先（turn_end 创建时盖章），旧消息回退会话当前引擎/模型/思考深度。
  const infoEngine = msg.engine ?? engine;
  const infoModelId = msg.modelId ?? sessionModelId ?? '';
  const infoModel = modelDisplayLabel(infoEngine, infoModelId, {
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
  // 思考深度回退：按会话当前状态重算生效档（与 EffortPicker/sendPromptTo 同一解析）。
  const currentEffort = resolveEffectiveEffort({
    engine: infoEngine,
    override: sessionEffort,
    activeModel: sessionModels?.current || sessionModels?.available[0] || infoModelId || '',
    kimiModels,
    kimiCatalog: sessionModels?.catalog,
    codexCatalog,
    codexDefaultEffort,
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

  return (
    <div
      className="group/stats -my-1 flex items-center gap-1.5 font-mono text-[11px] leading-none tabular-nums text-ink-faint"
    >
      {/* 只复制最终结论 — 行首常驻图标（有结论时显示），与统计文字同一中线 */}
      {conclusionText && (
        <Tip content={isCopied('conclusion') ? t('copied') : t('copyConclusion')}>
        <button
          onClick={copyConclusion}
          className="flex items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
        >
          {isCopied('conclusion') ? <Check size={10} className="text-ok" /> : <ClipboardCheck size={10} />}
        </button>
        </Tip>
      )}
      {/* 复制本回合完整回答 — 行首常驻图标，与统计文字同一中线 */}
      <Tip content={isCopied('answer') ? t('copied') : t('copyAnswer')}>
      <button
        onClick={copyAnswer}
        className="flex items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
      >
        {isCopied('answer') ? <Check size={10} className="text-ok" /> : <Copy size={10} />}
      </button>
      </Tip>
      {/* 回答信息 — 复制图标右侧，鼠标悬浮弹出小卡：完成时间 / 引擎 / 模型 / 思考深度 */}
      <span
        className="relative flex items-center"
        onMouseEnter={() => setInfoOpen(true)}
        onMouseLeave={() => setInfoOpen(false)}
      >
        <button
          type="button"
          aria-label={t('answerInfo')}
          onFocus={() => setInfoOpen(true)}
          onBlur={() => setInfoOpen(false)}
          className="flex items-center rounded p-0.5 transition hover:bg-bg-hover hover:text-ink"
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
      <Tip content={statsTitle} side="bottom" nowrap disabled={!statsTitle}>
      <span className="flex items-center gap-1.5">
        {parts.map((p, i) => (
          <span key={i} className="flex items-center gap-1.5">
            {i > 0 && <span className="text-ink-faint/40">·</span>}
            {p}
          </span>
        ))}
      </span>
      </Tip>
    </div>
  );
}
