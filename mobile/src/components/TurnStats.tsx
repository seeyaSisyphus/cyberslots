import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { fmtCostNative, fmtDurationShort, fmtInt, fmtWorkedStages } from '@shared/format';
import { CANCELLED_INTERACTION_OPTION_ID } from '@shared/interactionPolicy';
import { isEngineBookkeepingText, isFenceOnlyText } from '@shared/mdFence';
import { findWorkedTargetIndex, renderItemIds } from '@shared/streamItems';
import type { RenderItemOf } from '@shared/turnFold';
import { deriveTurnStatsViewModel } from '@shared/turnStatsViewModel';
import type { TurnMetrics } from '@shared/usageSummary';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useT } from '../i18n';
import type { RemoteMessage, RemoteTurnUsageCost } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { getJumpTargetForSession, subscribeJumpTarget } from '../services/jumpLockSignal';
import { useSessionId } from './sessionScope';
import { BrandSpinner } from './BrandSpinner';
import { RowIconSlot } from './RowIconSlot';
import { ShowEarlierButton, useTailWindow } from './TailWindow';
import { Collapsible, Ic } from './activityLeaves';
import { useFoldDefaults } from './streamContext';

type RenderItem = RenderItemOf<RemoteMessage>;

/** 待审批流内行（桌面 DecisionRecord 同构升级）：品牌 spinner（warn 琥珀）+
 *  流光 "Waiting for approval" + 标题 + 胶囊操作入口，点击弹出审批卡。已作答的
 *  permission 由 buildStream 跳过不留痕（同桌面）。 */
export function PermissionWaitRow({ title, onOpen }: { title: string; onOpen: () => void }): JSX.Element {
  const t = useT();
  return (
    <div className="my-1.5">
      <button
        onClick={onOpen}
        className="flex w-full items-center justify-between gap-3 rounded-xl border p-3 text-left shadow-2xs transition active:scale-[0.99]"
        style={{
          borderColor: 'color-mix(in srgb, var(--warn) 40%, var(--line))',
          background: 'color-mix(in srgb, var(--warn) 5%, var(--bg-panel))',
        }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex shrink-0 self-center">
            <BrandSpinner size={14} color="var(--warn)" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="activity-text shrink-0 text-[12px] font-semibold tracking-wide" data-text="Waiting for approval">
                Waiting for approval
              </span>
            </div>
            {title && (
              <div className="mt-0.5 truncate text-[11.5px] text-ink-soft" title={title}>
                {title}
              </div>
            )}
          </div>
        </div>
        <div
          className="flex shrink-0 items-center gap-1 rounded-full border px-3 py-1 text-[11.5px] font-medium shadow-2xs transition"
          style={{
            borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--line))',
            background: 'var(--bg)',
            color: 'var(--accent)',
          }}
        >
          <span>{t('reviewApproval')}</span>
          <Ic name="chevR" size={12} />
        </div>
      </button>
    </div>
  );
}

/** 提问记录卡（桌面 QuestionRecord 同构）：头部（图标 + 模型提问 + 状态）+
 *  加粗问题 + 回答行（✓ 选项名 / Other: 原文 / 跳过灰字）。待答点击弹应答卡。 */
export function QuestionRecordCard({ msg, onOpen }: { msg: Extract<RemoteMessage, { kind: 'ask_user' }>; onOpen: () => void }): JSX.Element {
  const t = useT();
  const answered = msg.answeredOptionId !== undefined;
  const chosen = msg.options.find((o) => o.optionId === msg.answeredOptionId);
  // 多选作答：按选项顺序 join 展示名（缺名的兜底回 id）。
  const chosenMulti =
    msg.answeredOptionIds && msg.answeredOptionIds.length > 0
      ? msg.answeredOptionIds.map((id) => msg.options.find((o) => o.optionId === id)?.name ?? id).join(t('punctListSep'))
      : undefined;
  const skipped =
    !msg.answeredNote &&
    (chosen ? chosen.kind.startsWith('reject') : msg.answeredOptionId === CANCELLED_INTERACTION_OPTION_ID);
  const handleBodyClick = (): void => {
    if (answered) return;
    // 用户拖选复制问题正文时不误触弹卡；纯点按则与点卡头同口径弹出选项卡。
    const selected = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : '';
    if (selected && selected.length > 0) return;
    onOpen();
  };
  return (
    <div className="overflow-hidden rounded-xl border" style={{ borderColor: 'var(--line)' }}>
      <button
        type="button"
        onClick={() => !answered && onOpen()}
        className={`flex w-full items-center gap-2 border-b px-3 py-2 text-left ${answered ? 'cursor-default' : ''}`}
        style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}
      >
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name="messageCircleQuestion" size={13} />
        </span>
        <span className="text-[13px] font-medium" style={{ color: 'var(--ink-soft)' }}>
          {t('modelQuestion')}
        </span>
        <span className="ml-auto flex shrink-0 items-center">
          {!answered ? (
            <BrandSpinner size={13} color="var(--warn)" />
          ) : skipped ? (
            <span className="flex" style={{ color: 'var(--ink-faint)' }}>
              <Ic name="x" size={13} />
            </span>
          ) : (
            <span className="flex" style={{ color: 'var(--ok)' }}>
              <Ic name="check" size={13} />
            </span>
          )}
        </span>
      </button>
      <div
        onClick={!answered ? handleBodyClick : undefined}
        className={`space-y-1.5 px-3 py-2.5${!answered ? ' cursor-pointer' : ''}`}
      >
        <div className="scroll-quiet max-h-40 overflow-y-auto text-[13px] font-semibold leading-snug break-words [overflow-wrap:anywhere]">{msg.question}</div>
        {!answered ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            className="flex w-full items-baseline justify-between gap-2 text-left"
          >
            <span className="activity-text block text-left text-[13px]" data-text={t('awaitingAnswer')}>
              {t('awaitingAnswer')}
            </span>
            <span className="flex shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
              <Ic name="chevR" size={12} />
            </span>
          </button>
        ) : msg.answeredNote ? (
          <div className="scroll-quiet max-h-32 overflow-y-auto text-[13px] leading-snug" style={{ color: 'var(--ink-soft)', overflowWrap: 'anywhere' }}>
            <span style={{ color: 'var(--ink-faint)' }}>Other: </span>
            {msg.answeredNote}
          </div>
        ) : skipped ? (
          <div className="text-[13px]" style={{ color: 'var(--ink-faint)' }}>
            {t('questionSkipped')}
          </div>
        ) : (
          <div className="flex items-start gap-1.5 text-[13px] leading-snug" style={{ color: 'var(--ink-soft)' }}>
            <span className="mt-[2.5px] flex shrink-0" style={{ color: 'var(--ok)' }}>
              <Ic name="check" size={13} />
            </span>
            <span className="min-w-0">{chosenMulti ?? chosen?.name}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** 递归渲染项稳定 key（与 StreamItems 的同名口径一致；此处不反向 import 以避免环）。 */
function workedChildKey(it: RenderItem): string {
  if (it.type === 'worked') return `worked:${it.key}`;
  if (it.type === 'tools') return it.id;
  return it.msg.id;
}

/** 已结束回合的过程折叠行；items 可递归嵌套任务链阶段。 */
export function WorkedForRow({ durationMs, stageCount, items, renderItem }: { durationMs?: number; stageCount?: number; items: RenderItem[]; renderItem: (it: RenderItem) => JSX.Element }): JSX.Element {
  const sessionId = useSessionId();
  const getSessionJumpTarget = useCallback(() => getJumpTargetForSession(sessionId), [sessionId]);
  const jumpTarget = useSyncExternalStore(subscribeJumpTarget, getSessionJumpTarget, () => null);
  const targetIndex = findWorkedTargetIndex(items, jumpTarget?.messageId);
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开。定位/搜索命中仍强制展开（契约 725）。
  const { workedOpen } = useFoldDefaults();
  const [userOpen, setUserOpen] = useState<boolean | null>(() => (targetIndex >= 0 ? true : null));
  const open = userOpen ?? workedOpen;
  // 内层窗口避免展开时一次挂载全部历史；状态必须留在 Collapsible 外。
  const { start, showEarlier, revealIndex } = useTailWindow(
    items.length,
    undefined,
    targetIndex >= 0 ? targetIndex : null,
  );
  const lastJumpNonceRef = useRef<number | null>(jumpTarget && targetIndex >= 0 ? jumpTarget.nonce : null);
  useLayoutEffect(() => {
    if (!jumpTarget || targetIndex < 0) return;
    if (lastJumpNonceRef.current !== jumpTarget.nonce) {
      lastJumpNonceRef.current = jumpTarget.nonce;
      setUserOpen(true);
    }
    if (targetIndex < start) revealIndex(targetIndex);
  }, [jumpTarget, targetIndex, start, revealIndex]);
  return (
    <div>
      <button
        onClick={() => {
          haptics.impact('light');
          setUserOpen(!open);
        }}
        className="flex items-center gap-2 py-0.5 text-left text-[13px]"
        style={{ color: 'var(--ink-faint)' }}
      >
        <RowIconSlot>
          <Ic name="clock" size={13} />
        </RowIconSlot>
        <span>Worked{durationMs != null && durationMs > 0 ? ` for ${fmtDurationShort(durationMs)}` : ''}{fmtWorkedStages(stageCount)}</span>
        <span className="shrink-0 self-center" style={{ color: 'var(--ink-faint)' }}>
          <Ic name={open ? 'chevD' : 'chevR'} size={12} />
        </span>
      </button>
      {/* 分隔线放在 Collapsible 内部，只在展开时显示（契约 15：单行折叠摘要箭头紧随文字） */}
      <Collapsible open={open}>
        <div className="border-t" style={{ borderColor: 'var(--line)', marginTop: '8px' }} />
        <div className="mt-2 flex flex-col gap-3">
          <ShowEarlierButton start={start} onClick={showEarlier} testId="subagent-show-earlier-worked" />
          {items.slice(start).map((it) => {
            if (it.type === 'worked') {
              return (
                <div key={workedChildKey(it)} data-message-ids={renderItemIds(it).join(' ')}>
                  {renderItem(it)}
                </div>
              );
            }
            const childIds = renderItemIds(it);
            return (
              <div
                key={workedChildKey(it)}
                data-msg-id={childIds[0]}
                data-message-ids={it.type === 'tools' ? childIds.join(' ') : undefined}
              >
                {renderItem(it)}
              </div>
            );
          })}
        </div>
      </Collapsible>
    </div>
  );
}

/** 回合结束统计行（同桌面 TurnStats 口径）：复制结论/回答 + 信息卡 + ↑↓·t/s·用时。
 *  移动端自适应：若单行放得下则整行展示；若放不下换行，则将 token 统计独立换至第二行。 */
export function TurnStats({
  msg,
  turnTexts,
  conclusionText,
  sessionEngine,
  sessionModelId,
  metrics,
  turnCost,
  onToast,
}: {
  msg: Extract<RemoteMessage, { kind: 'turn_end' }>;
  turnTexts: string[];
  /** 与桌面 TurnStats 同口径的最终可见结论（由 @shared/turnFold.buildTurnConclusions 产出）；缺省回落末段正文。 */
  conclusionText?: string;
  sessionEngine?: string;
  sessionModelId?: string;
  /** 本回合过程指标（@shared/usageSummary.summarizeTurnMetrics 产出；缺省 = 不渲染新指标行）。 */
  metrics?: TurnMetrics;
  /** 本回合预估费用（主进程 session.turnUsageCosts 算价；缺省 = 不渲染费用行）。 */
  turnCost?: RemoteTurnUsageCost;
  onToast: (s: string) => void;
}): JSX.Element | null {
  const t = useT();
  // 复制反馈统一走 useCopyFeedback；两个反馈态（正文 / 结论）用 key 区分。
  const { isCopied, copy: copyToClipboard } = useCopyFeedback();
  const [infoOpen, setInfoOpen] = useState(false);
  const [wrapTokens, setWrapTokens] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const metaRef = useRef<HTMLDivElement>(null);
  const tokensRef = useRef<HTMLDivElement>(null);
  const u = msg.usage;
  const { tokenParts, metaParts } = deriveTurnStatsViewModel({
    usage: u,
    durationMs: msg.durationMs,
    outputDurationMs: msg.outputDurationMs,
    apiDurationMs: msg.apiDurationMs,
    stopReason: msg.stopReason,
    stoppedLabel: t('stopped'),
    formatDuration: fmtDurationShort,
    allowApproxContext: false,
  });

  useLayoutEffect(() => {
    if (tokenParts.length === 0) {
      setWrapTokens(false);
      return;
    }
    const check = () => {
      const c = containerRef.current;
      const m = metaRef.current;
      const tk = tokensRef.current;
      if (!c || !m || !tk) return;
      const available = c.clientWidth;
      if (available <= 0) return;
      let tokensWidth = 0;
      for (let i = 0; i < tk.children.length; i++) {
        tokensWidth += (tk.children[i] as HTMLElement).offsetWidth || 0;
      }
      if (tk.children.length > 1) {
        tokensWidth += (tk.children.length - 1) * 2;
      }
      const gapBetween = metaParts.length > 0 ? 10 : 4;
      const needed = m.offsetWidth + tokensWidth + gapBetween;
      const shouldWrap = needed > available;
      setWrapTokens((prev) => (prev !== shouldWrap ? shouldWrap : prev));
    };

    check();

    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const ro = new ResizeObserver(check);
      ro.observe(containerRef.current);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, [tokenParts.join('|'), metaParts.join('|')]);

  // 行内统计为空但仍有单回合指标/费用时照常渲染：ⓘ 信息卡是这些指标的唯一入口，
  // 早退会让「无 token / 无用时」的回合看不到 tip。
  if (metaParts.length === 0 && tokenParts.length === 0 && !metrics && !(turnCost && turnCost.cost > 0)) return null;

  const copy = (text: string, tag: 'answer' | 'conclusion'): void => {
    void copyToClipboard(text, tag).then((ok) => {
      if (!ok) onToast(t('copyFailed'));
    });
  };
  const conclusionTextValue = conclusionText !== undefined ? conclusionText : (turnTexts[turnTexts.length - 1] ?? '');

  return (
    <div ref={containerRef} className="-my-1 font-mono text-[11px] leading-none tabular-nums" style={{ color: 'var(--ink-faint)' }}>
      {/* 移动端自适应：若单行放得下则整行展示；若放不下换行，则将 token 统计独立换至第二行 */}
      <div className={`flex ${wrapTokens ? 'flex-col items-start gap-y-1' : 'flex-wrap items-center gap-x-[2px] gap-y-0.5'}`}>
        <div ref={metaRef} className="flex items-center gap-x-[2px] shrink-0">
          {!!conclusionTextValue && (
            <button onClick={() => copy(conclusionTextValue, 'conclusion')} className="shrink-0 rounded p-1" style={{ color: isCopied('conclusion') ? 'var(--ok)' : undefined }} aria-label={t('copyConclusion')}>
              <Ic name={isCopied('conclusion') ? 'check' : 'clipCheck'} size={11} />
            </button>
          )}
          {turnTexts.length > 0 && (
            <button onClick={() => copy(turnTexts.join('\n\n'), 'answer')} className="shrink-0 rounded p-1" style={{ color: isCopied('answer') ? 'var(--ok)' : undefined }} aria-label={t('copyAnswer')}>
              <Ic name={isCopied('answer') ? 'check' : 'copy'} size={11} />
            </button>
          )}
          <button
            onClick={() => {
              haptics.impact('light');
              setInfoOpen((v) => !v);
            }}
            className="shrink-0 rounded p-1"
            aria-label={t('answerInfo')}
          >
            <Ic name="info" size={11} />
          </button>
          {metaParts.map((part, i) => (
            <span key={i} className="flex items-center whitespace-nowrap">
              <span>{part}</span>
              {i < metaParts.length - 1 && <span className="mx-px shrink-0 opacity-60">·</span>}
            </span>
          ))}
        </div>

        {!wrapTokens && metaParts.length > 0 && tokenParts.length > 0 && (
          <span className="mx-px shrink-0 opacity-60">·</span>
        )}

        {tokenParts.length > 0 && (
          <div
            ref={tokensRef}
            className={`flex flex-wrap items-center gap-x-[2px] gap-y-0.5 ${wrapTokens ? 'pl-1 leading-4' : 'shrink-0'}`}
          >
            {tokenParts.map((part, i) => (
              <span key={i} className="flex items-center whitespace-nowrap">
                <span>{part}</span>
                {i < tokenParts.length - 1 && <span className="mx-px shrink-0 opacity-60">·</span>}
              </span>
            ))}
          </div>
        )}
      </div>
      {infoOpen && (
        <div className="mt-1 w-full rounded-xl px-3 py-2 font-sans text-[11.5px] leading-5" style={{ border: '1px solid var(--line)', background: 'var(--bg-input)' }}>
          <div className="grid grid-cols-[auto_1fr] gap-x-3">
            <span style={{ color: 'var(--ink-faint)' }}>{t('completedAt')}</span>
            <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>{new Date(msg.createdAt).toLocaleString()}</span>
            {(msg.engine ?? sessionEngine) && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('engine')}</span>
                <span style={{ color: 'var(--ink-soft)' }}>{msg.engine ?? sessionEngine}</span>
              </>
            )}
            {(msg.modelId ?? sessionModelId) && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('model')}</span>
                <span className="break-all" style={{ color: 'var(--ink-soft)' }}>
                  {msg.modelId ?? sessionModelId}
                </span>
              </>
            )}
            {msg.effort && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('thinking')}</span>
                <span style={{ color: 'var(--ink-soft)' }}>{msg.effort}</span>
              </>
            )}
            {metrics && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoApiCalls')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {(metrics.estimatedCalls ? '≈ ' : '') + fmtInt(metrics.calls)}
                </span>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoLlmTime')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {metrics.llmMs != null ? fmtDurationShort(metrics.llmMs) : '—'}
                </span>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoToolCalls')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>{fmtInt(metrics.toolCalls)}</span>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoToolTime')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {metrics.toolMs != null ? fmtDurationShort(metrics.toolMs) : '—'}
                </span>
              </>
            )}
            {turnCost && turnCost.cost > 0 && (
              <>
                <span style={{ color: 'var(--ink-faint)' }}>{t('turnInfoCost')}</span>
                <span className="tabular-nums" style={{ color: 'var(--ink-soft)' }}>
                  {fmtCostNative(turnCost.cost, turnCost.currency)}
                </span>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 本回合全部正文段（复制回答数据源）：同 turnId 的 text 消息按序拼接。 */
export function useTurnTexts(messages: RemoteMessage[]): Map<number, string[]> {
  return useMemo(() => {
    const map = new Map<number, string[]>();
    for (const m of messages) {
      if (m.kind !== 'text') continue;
      if (isFenceOnlyText(m.text)) continue;
      if (isEngineBookkeepingText(m.text)) continue;
      const list = map.get(m.turnId) ?? [];
      list.push(m.text);
      map.set(m.turnId, list);
    }
    return map;
  }, [messages]);
}
