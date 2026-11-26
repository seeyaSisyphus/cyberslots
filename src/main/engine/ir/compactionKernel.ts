import { randomUUID } from 'node:crypto';
import type { EngineEvent, ToolCallContent, ToolCallStatus } from '@shared/types';
import { fmtTokensCompact, formatCompactionTitle } from '@shared/compaction';
import { L } from '../../i18n';
import type { CompactionSignalEvidence } from './evidenceTypes';
import type { CompactionKernelProfile } from './protocolProfile';
import type { ShadowDualRunComparator } from './shadowComparator';
import type { CanonicalFrame, CanonicalToolUpsertFrame } from './types';

/**
 * CompactionKernel (K4) — 跨 8 引擎统一的纯压缩生命周期归约器与卡配对控制器。
 *
 * 收编目标（K4）：
 *  - 配对压缩卡（`in_progress → completed | failed | canceled` 全局唯一 UUID 或原生 id，
 *    绝不误并进旧代旧回合卡片）；
 *  - 有界 16 条已结 `compactionId` 去重（防重连/断线重放）；
 *  - 同回合自动压缩失败按 `turnId` 去重；
 *  - `noopMeansCancel` 策略分流（noop 不冒认成功 vs 允许完成兜底）；
 *  - 投影重置后延迟 `completed` 的连续配对目标（`resetCompletionTarget`）；
 *  - 后置 token 水位下降的二次指标补全（`enrichTitleOnTokenDrop`）；
 *  - `emitsCard: false` 引擎（纯通知/错误流、零压缩工具卡）统一托管。
 *
 * 硬规则 R2 / R3：零引擎 id 字面量、零 wall clock 副作用，所有时钟以 `clockMs` / `atMs` 注入。
 */

export const DEFAULT_COMPACTION_KERNEL_PROFILE: CompactionKernelProfile = {
  mode: 'control-rpc',
  autoTriggersSpontaneousTurn: false,
  noopMeansCancel: true,
  requiresProjectionRefreshAfter: false,
  emitsCard: true,
  openCardMode: 'patch',
  settleCardMode: 'snapshot',
  autoCardDedupMax: 16,
  requestPendingWindowMs: 120_000,
  enrichTitleOnTokenDrop: false,
  includeSummaryContent: false,
  allowStandaloneCompleted: true,
  ignoreStartedDuringActiveTurn: false,
};

export interface ActiveCompactionCard {
  readonly cardId: string;
  readonly compactionId?: string;
  readonly turnId: number;
  readonly isAuto: boolean;
  readonly tokensBefore?: number;
  readonly contextMax?: number;
  readonly startedAtMs: number;
}

export interface CompactionResetTarget {
  readonly turnId: number;
  readonly cardId: string;
}

export interface PendingMetricEnrich {
  readonly cardId: string;
  readonly turnId: number;
  readonly tokensBefore: number;
  readonly isAuto: boolean;
}

export interface CompactionKernelState {
  readonly active: ActiveCompactionCard | undefined;
  readonly pendingSettleById?: Readonly<Record<string, ActiveCompactionCard>>;
  readonly pendingRequestAtMs?: number;
  readonly pendingCapturedBefore?: number;
  readonly manualPromptActive: boolean;
  readonly manualStatusSeen: boolean;
  readonly manualPromptCardId?: string;
  readonly manualPromptTurnId?: number;
  readonly failedAutoTurnIds: readonly number[];
  readonly settledCompactionIds: readonly string[];
  readonly resetCompletionTarget?: CompactionResetTarget;
  readonly pendingMetricEnrich?: PendingMetricEnrich;
  readonly turnManualCard?: { readonly turnId: number; readonly cardId: string };
  readonly turnAutoCard?: { readonly turnId: number; readonly cardId: string };
  readonly nextCardSeq: number;
  readonly totalCycles: number;
  readonly lastTransitionAtMs: number;
}

export type CompactionSignal = CompactionSignalEvidence & {
  /** 适配器/测试显式指定的卡 id（如原生 item.id）。 */
  readonly cardId?: string;
  /** 可选自定义卡前缀，覆盖控制器默认前缀。 */
  readonly cardPrefix?: string;
  /** 可选覆盖卡标题。 */
  readonly title?: string;
  /** 可选摘要正文（当 `includeSummaryContent: true` 时写入 `content.text`）。 */
  readonly summaryText?: string;
  /** 可选帧模式覆盖（`'patch' | 'snapshot'`）。 */
  readonly modeOverride?: 'patch' | 'snapshot';
  /** 是否在另一个主/后台回合运行期间收到。 */
  readonly hasActivePrompt?: boolean;
  /** 是否由会话投影重置引起（用于保留取消后的延续 completed 配对目标）。 */
  readonly fromReset?: boolean;
  /** 只记录挂起请求时间、不先开 `in_progress` 卡。 */
  readonly silentOpen?: boolean;
  /** 回退的压缩前水位（当事件自身未带 `tokensBefore` 时采用）。 */
  readonly fallbackTokensBefore?: number;
};

export type CompactionControlSignal =
  | {
      readonly kind: 'compaction.control';
      readonly op: 'turn-ended';
      readonly turnId: number;
      readonly turnStatus: 'completed' | 'failed' | 'interrupted' | 'canceled';
      readonly title?: string;
      readonly modeOverride?: 'patch' | 'snapshot';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'claim-pending-request';
      readonly tokensBefore?: number;
      readonly turnId?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'enrich-metrics';
      readonly tokensAfter: number;
      readonly contextMax?: number;
      readonly modeOverride?: 'patch' | 'snapshot';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'conversation-reset';
      readonly turnId?: number;
      readonly title?: string;
      readonly modeOverride?: 'patch' | 'snapshot';
      readonly clearFailedAutoTurns?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'clear-reset-target';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'record-settled-id';
      readonly compactionId: string;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'begin-settle';
      readonly compactionId: string;
      readonly turnId?: number;
      readonly isAuto?: boolean;
      readonly tokensBefore?: number;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'compaction.control';
      readonly op: 'reset';
      readonly preservePendingRequest?: boolean;
      readonly atMs?: number;
    };

export type CompactionKernelSignal = CompactionSignal | CompactionControlSignal;

export interface CompactionKernelStepResult {
  readonly state: CompactionKernelState;
  readonly frames: readonly CanonicalToolUpsertFrame[];
  readonly cardId?: string;
  readonly turnId?: number;
  readonly isAuto?: boolean;
  readonly needsProjectionRefresh: boolean;
  readonly shouldStartSpontaneousTurn: boolean;
  readonly noopCanceled: boolean;
  readonly dedupSkipped: boolean;
  readonly claimedPendingRequest: boolean;
  readonly contextResetUsed?: number;
}

export interface CompactionCardAllocatorOptions {
  readonly cardPrefix?: string;
  readonly autoCardPrefix?: string;
  readonly allocateCardId?: (prefix: string) => string;
}

export function createInitialCompactionState(): CompactionKernelState {
  return {
    active: undefined,
    manualPromptActive: false,
    manualStatusSeen: false,
    failedAutoTurnIds: [],
    settledCompactionIds: [],
    nextCardSeq: 0,
    totalCycles: 0,
    lastTransitionAtMs: 0,
  };
}

interface ResolvedCompactionProfile {
  readonly mode: CompactionKernelProfile['mode'];
  readonly autoTriggersSpontaneousTurn: boolean;
  readonly noopMeansCancel: boolean;
  readonly requiresProjectionRefreshAfter: boolean;
  readonly emitsCard: boolean;
  readonly openCardMode: 'patch' | 'snapshot';
  readonly settleCardMode: 'patch' | 'snapshot';
  readonly autoCardDedupMax: number;
  readonly requestPendingWindowMs: number;
  readonly enrichTitleOnTokenDrop: boolean;
  readonly includeSummaryContent: boolean;
  readonly allowStandaloneCompleted: boolean;
  readonly ignoreStartedDuringActiveTurn: boolean;
  readonly reuseCardWithinTurn: boolean;
}

function resolveCompactionProfile(profile: CompactionKernelProfile): ResolvedCompactionProfile {
  return {
    mode: profile.mode,
    autoTriggersSpontaneousTurn: profile.autoTriggersSpontaneousTurn,
    noopMeansCancel: profile.noopMeansCancel,
    requiresProjectionRefreshAfter: profile.requiresProjectionRefreshAfter,
    emitsCard: profile.emitsCard !== false,
    openCardMode: profile.openCardMode ?? 'patch',
    settleCardMode: profile.settleCardMode ?? 'snapshot',
    autoCardDedupMax: profile.autoCardDedupMax ?? 16,
    requestPendingWindowMs: profile.requestPendingWindowMs ?? 120_000,
    enrichTitleOnTokenDrop: profile.enrichTitleOnTokenDrop === true,
    includeSummaryContent: profile.includeSummaryContent === true,
    allowStandaloneCompleted: profile.allowStandaloneCompleted !== false,
    ignoreStartedDuringActiveTurn: profile.ignoreStartedDuringActiveTurn === true,
    reuseCardWithinTurn: profile.reuseCardWithinTurn === true,
  };
}

function pushBoundedUnique<T>(list: readonly T[], item: T, max: number): readonly T[] {
  if (max <= 0) return list;
  const filtered = list.filter((x) => x !== item);
  filtered.push(item);
  return filtered.length > max ? filtered.slice(filtered.length - max) : filtered;
}

function safeBeforeTokens(v: number | undefined): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

function safeAfterTokens(v: number | undefined): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function formatCompactionSummaryText(
  ok: boolean,
  before: number | undefined,
  after: number | undefined,
  contextMax: number | undefined,
  reason?: string,
): string {
  const window = contextMax ?? 0;
  const pct = (v: number | undefined): string =>
    window > 0 && v !== undefined ? ` (${Math.round((v / window) * 100)}%)` : '';
  const saved = before !== undefined && after !== undefined ? Math.max(0, before - after) : undefined;
  if (ok) {
    return L(
      `已压缩上下文：${before ?? '?'}${pct(before)} → ${after ?? '?'}${pct(after)}${saved !== undefined ? ` · 释放 ${saved}${pct(saved)}` : ''}`,
      `Context compacted: ${before ?? '?'}${pct(before)} → ${after ?? '?'}${pct(after)}${saved !== undefined ? ` · freed ${saved}${pct(saved)}` : ''}`,
    );
  }
  return L(`压缩失败：${reason ?? ''}`, `Compaction failed: ${reason ?? ''}`);
}

export function formatCompactionCompletedTitle(
  before: number | undefined,
  after: number | undefined,
  contextMax: number | undefined,
  isAuto: boolean,
  opts?: { readonly suppressBeforeOnlySuffix?: boolean },
): string {
  const safeBefore = safeBeforeTokens(before);
  const safeAfter = safeAfterTokens(after);
  if (safeBefore !== undefined && safeAfter !== undefined) {
    const t = formatCompactionTitle(safeBefore, safeAfter, contextMax, isAuto);
    return L(t.zh, t.en);
  }
  const label = isAuto ? L('已自动压缩上下文', 'Context auto-compacted') : L('已压缩上下文', 'Context compacted');
  if (safeBefore === undefined || opts?.suppressBeforeOnlySuffix) return label;
  return `${label}（${L('压缩前', 'before')} ${fmtTokensCompact(safeBefore)} tokens）`;
}

function buildCompactFrame(
  emitsCard: boolean,
  input: {
    readonly turnId: number;
    readonly toolCallId: string;
    readonly mode: 'patch' | 'snapshot';
    readonly title: string;
    readonly status: ToolCallStatus;
    readonly contentText?: string;
  },
): readonly CanonicalToolUpsertFrame[] {
  if (!emitsCard) return [];
  const content: ToolCallContent | undefined =
    input.contentText !== undefined ? ({ text: input.contentText } as ToolCallContent) : undefined;
  return [
    {
      kind: 'tool.upsert',
      mode: input.mode,
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      title: input.title,
      toolKind: 'compact',
      status: input.status,
      ...(content === undefined ? {} : { content }),
    },
  ];
}

function noopResult(
  state: CompactionKernelState,
  extra?: Partial<Omit<CompactionKernelStepResult, 'state'>>,
): CompactionKernelStepResult {
  return {
    state,
    frames: [],
    needsProjectionRefresh: false,
    shouldStartSpontaneousTurn: false,
    noopCanceled: false,
    dedupSkipped: false,
    claimedPendingRequest: false,
    ...extra,
  };
}

export function reduceCompactionKernel(
  state: CompactionKernelState,
  signal: CompactionKernelSignal,
  profile: CompactionKernelProfile,
  clockMs: number,
  allocatorOpts?: CompactionCardAllocatorOptions,
): CompactionKernelStepResult {
  const p = resolveCompactionProfile(profile);
  const atMs = signal.atMs ?? clockMs;
  const defaultPrefix = allocatorOpts?.cardPrefix ?? 'compact';
  const defaultAutoPrefix = allocatorOpts?.autoCardPrefix ?? defaultPrefix;
  let seq = state.nextCardSeq;

  const allocId = (isAuto: boolean, prefixOverride?: string): string => {
    seq += 1;
    const prefix = prefixOverride ?? (isAuto ? defaultAutoPrefix : defaultPrefix);
    return allocatorOpts?.allocateCardId ? allocatorOpts.allocateCardId(prefix) : `${prefix}-${seq}`;
  };

  if (signal.kind === 'compaction.control') {
    switch (signal.op) {
      case 'reset':
        return noopResult({
          ...state,
          active: undefined,
          pendingSettleById: undefined,
          pendingRequestAtMs: signal.preservePendingRequest ? state.pendingRequestAtMs : undefined,
          pendingCapturedBefore: signal.preservePendingRequest ? state.pendingCapturedBefore : undefined,
          manualPromptActive: false,
          manualStatusSeen: false,
          manualPromptCardId: undefined,
          manualPromptTurnId: undefined,
          turnManualCard: undefined,
          turnAutoCard: undefined,
          resetCompletionTarget: undefined,
          pendingMetricEnrich: undefined,
          lastTransitionAtMs: atMs,
        });

      case 'clear-reset-target':
        return noopResult({
          ...state,
          resetCompletionTarget: undefined,
          lastTransitionAtMs: atMs,
        });

      case 'record-settled-id':
        return noopResult({
          ...state,
          settledCompactionIds: pushBoundedUnique(state.settledCompactionIds, signal.compactionId, p.autoCardDedupMax),
          lastTransitionAtMs: atMs,
        });

      case 'begin-settle': {
        if (
          state.settledCompactionIds.includes(signal.compactionId) ||
          state.pendingSettleById?.[signal.compactionId] !== undefined
        ) {
          return noopResult(state, { dedupSkipped: true });
        }
        const matchedActive =
          state.active?.compactionId === signal.compactionId ? state.active : undefined;
        const isAuto = signal.isAuto ?? matchedActive?.isAuto ?? true;
        const entry: ActiveCompactionCard = matchedActive ?? {
          cardId: allocId(isAuto),
          compactionId: signal.compactionId,
          turnId: signal.turnId ?? 0,
          isAuto,
          ...(safeBeforeTokens(signal.tokensBefore) === undefined
            ? {}
            : { tokensBefore: safeBeforeTokens(signal.tokensBefore) }),
          startedAtMs: atMs,
        };
        return noopResult(
          {
            ...state,
            active: matchedActive ? undefined : state.active,
            pendingSettleById: {
              ...state.pendingSettleById,
              [signal.compactionId]: entry,
            },
            nextCardSeq: seq,
            lastTransitionAtMs: atMs,
          },
          { cardId: entry.cardId, turnId: entry.turnId, isAuto: entry.isAuto },
        );
      }

      case 'claim-pending-request': {
        const withinWindow =
          state.pendingRequestAtMs !== undefined && atMs - state.pendingRequestAtMs < p.requestPendingWindowMs;
        const nextState: CompactionKernelState = {
          ...state,
          pendingRequestAtMs: undefined,
          pendingCapturedBefore: withinWindow ? safeBeforeTokens(signal.tokensBefore) : undefined,
          lastTransitionAtMs: atMs,
        };
        return noopResult(nextState, { claimedPendingRequest: withinWindow });
      }

      case 'enrich-metrics': {
        const pending = state.pendingMetricEnrich;
        if (!pending || state.active || signal.tokensAfter >= pending.tokensBefore) {
          return noopResult(state);
        }
        const title = formatCompactionCompletedTitle(
          pending.tokensBefore,
          signal.tokensAfter,
          signal.contextMax,
          pending.isAuto,
        );
        const frames = buildCompactFrame(p.emitsCard, {
          turnId: pending.turnId,
          toolCallId: pending.cardId,
          mode: signal.modeOverride ?? p.settleCardMode,
          title,
          status: 'completed',
        });
        return {
          state: {
            ...state,
            pendingMetricEnrich: undefined,
            lastTransitionAtMs: atMs,
          },
          frames,
          cardId: pending.cardId,
          turnId: pending.turnId,
          isAuto: pending.isAuto,
          needsProjectionRefresh: false,
          shouldStartSpontaneousTurn: false,
          noopCanceled: false,
          dedupSkipped: false,
          claimedPendingRequest: false,
          contextResetUsed: safeAfterTokens(signal.tokensAfter),
        };
      }

      case 'conversation-reset': {
        const active = state.active;
        let frames: readonly CanonicalToolUpsertFrame[] = [];
        let cardId: string | undefined;
        let turnId: number | undefined;
        if (active && (!state.manualPromptActive || state.manualStatusSeen)) {
          cardId = active.cardId;
          turnId = signal.turnId ?? active.turnId;
          frames = buildCompactFrame(p.emitsCard, {
            turnId,
            toolCallId: cardId,
            mode: signal.modeOverride ?? p.settleCardMode,
            title: signal.title ?? L('压缩已中止', 'Compaction cancelled'),
            status: 'canceled',
          });
        }
        const nextSettled = active?.compactionId
          ? pushBoundedUnique(state.settledCompactionIds, active.compactionId, p.autoCardDedupMax)
          : state.settledCompactionIds;
        return {
          state: {
            ...state,
            active: undefined,
            pendingSettleById: undefined,
            pendingRequestAtMs: undefined,
            pendingCapturedBefore: undefined,
            manualPromptActive: false,
            manualStatusSeen: false,
            manualPromptCardId: undefined,
            manualPromptTurnId: undefined,
            turnManualCard: undefined,
            turnAutoCard: undefined,
            failedAutoTurnIds: signal.clearFailedAutoTurns ? [] : state.failedAutoTurnIds,
            settledCompactionIds: nextSettled,
            lastTransitionAtMs: atMs,
          },
          frames,
          ...(cardId === undefined ? {} : { cardId }),
          ...(turnId === undefined ? {} : { turnId }),
          needsProjectionRefresh: false,
          shouldStartSpontaneousTurn: false,
          noopCanceled: false,
          dedupSkipped: false,
          claimedPendingRequest: false,
        };
      }

      case 'turn-ended': {
        const active = state.active;
        const clearManual = state.manualPromptActive
          ? {
              manualPromptActive: false,
              manualStatusSeen: false,
              manualPromptCardId: undefined,
              manualPromptTurnId: undefined,
            }
          : {};

        if (!active) {
          return noopResult({
            ...state,
            ...clearManual,
            lastTransitionAtMs: atMs,
          });
        }

        if (!state.manualPromptActive && active.turnId !== signal.turnId) {
          return noopResult(state);
        }

        const isFailed = signal.turnStatus === 'failed';
        const isCompleted = signal.turnStatus === 'completed' && !p.noopMeansCancel;
        const status: ToolCallStatus = isFailed ? 'failed' : isCompleted ? 'completed' : 'canceled';
        const title =
          signal.title ??
          (status === 'completed'
            ? L('已压缩上下文', 'Context compacted')
            : status === 'failed'
              ? L('上下文压缩失败', 'Context compaction failed')
              : L('未发生压缩', 'No compaction happened'));
        const frames = buildCompactFrame(p.emitsCard, {
          turnId: active.turnId,
          toolCallId: active.cardId,
          mode: signal.modeOverride ?? p.settleCardMode,
          title,
          status,
        });
        const nextSettled = active.compactionId
          ? pushBoundedUnique(state.settledCompactionIds, active.compactionId, p.autoCardDedupMax)
          : state.settledCompactionIds;
        const nextEnrich: PendingMetricEnrich | undefined =
          status === 'completed' && p.enrichTitleOnTokenDrop && active.tokensBefore !== undefined && active.tokensBefore > 0
            ? {
                cardId: active.cardId,
                turnId: active.turnId,
                tokensBefore: active.tokensBefore,
                isAuto: active.isAuto,
              }
            : undefined;
        return {
          state: {
            ...state,
            ...clearManual,
            active: undefined,
            pendingCapturedBefore: undefined,
            settledCompactionIds: nextSettled,
            pendingMetricEnrich: nextEnrich,
            lastTransitionAtMs: atMs,
          },
          frames,
          cardId: active.cardId,
          turnId: active.turnId,
          isAuto: active.isAuto,
          needsProjectionRefresh: false,
          shouldStartSpontaneousTurn: false,
          noopCanceled: status === 'canceled' && p.noopMeansCancel,
          dedupSkipped: false,
          claimedPendingRequest: false,
        };
      }
    }
  }

  // `compaction.signal` 处理
  switch (signal.phase) {
    case 'requested': {
      if (p.mode === 'prompt-command') {
        return noopResult({
          ...state,
          manualPromptActive: true,
          manualStatusSeen: false,
          manualPromptCardId: signal.cardId,
          manualPromptTurnId: signal.turnId,
          pendingCapturedBefore: safeBeforeTokens(signal.tokensBefore ?? signal.fallbackTokensBefore),
          lastTransitionAtMs: atMs,
        });
      }
      return noopResult({
        ...state,
        pendingRequestAtMs: atMs,
        pendingCapturedBefore: safeBeforeTokens(signal.tokensBefore ?? signal.fallbackTokensBefore),
        lastTransitionAtMs: atMs,
      });
    }

    case 'started': {
      if (
        signal.compactionId &&
        ((p.autoCardDedupMax > 0 && state.settledCompactionIds.includes(signal.compactionId)) ||
          state.pendingSettleById?.[signal.compactionId] !== undefined)
      ) {
        return noopResult(state, { dedupSkipped: true });
      }

      if (p.ignoreStartedDuringActiveTurn && signal.hasActivePrompt) {
        return noopResult({
          ...state,
          resetCompletionTarget: undefined,
          lastTransitionAtMs: atMs,
        });
      }

      const existing = state.active;
      if (
        existing &&
        (!signal.compactionId || !existing.compactionId || existing.compactionId === signal.compactionId)
      ) {
        const mergedBefore = existing.tokensBefore ?? safeBeforeTokens(signal.tokensBefore ?? signal.fallbackTokensBefore);
        const mergedContextMax = existing.contextMax ?? signal.contextMax;
        return noopResult(
          {
            ...state,
            active: {
              ...existing,
              ...(signal.compactionId ? { compactionId: signal.compactionId } : {}),
              ...(mergedBefore === undefined ? {} : { tokensBefore: mergedBefore }),
              ...(mergedContextMax === undefined ? {} : { contextMax: mergedContextMax }),
            },
            resetCompletionTarget: undefined,
            lastTransitionAtMs: atMs,
          },
          {
            cardId: existing.cardId,
            turnId: existing.turnId,
            isAuto: existing.isAuto,
          },
        );
      }

      let frames: CanonicalToolUpsertFrame[] = [];
      let nextSettled = state.settledCompactionIds;
      if (existing) {
        frames = [
          ...buildCompactFrame(p.emitsCard, {
            turnId: existing.turnId,
            toolCallId: existing.cardId,
            mode: p.settleCardMode,
            title: L('压缩已中止', 'Compaction cancelled'),
            status: 'canceled',
          }),
        ];
        if (existing.compactionId) {
          nextSettled = pushBoundedUnique(nextSettled, existing.compactionId, p.autoCardDedupMax);
        }
      }

      const isAuto =
        signal.isAuto ?? (p.mode === 'prompt-command' ? !state.manualPromptActive : false);
      const turnId = signal.turnId ?? state.manualPromptTurnId ?? 0;
      const tokensBefore = safeBeforeTokens(
        signal.tokensBefore ?? state.pendingCapturedBefore ?? signal.fallbackTokensBefore,
      );
      const cardId =
        signal.cardId ??
        (!isAuto && state.manualPromptActive && state.manualPromptCardId && state.manualPromptCardId !== existing?.cardId
          ? state.manualPromptCardId
          : allocId(isAuto, signal.cardPrefix));
      const nextTurnManual =
        p.reuseCardWithinTurn && !isAuto && !signal.cardId
          ? { turnId, cardId }
          : state.turnManualCard;
      const nextTurnAuto =
        p.reuseCardWithinTurn && isAuto && !signal.cardId
          ? { turnId, cardId }
          : state.turnAutoCard;

      const shouldStartSpontaneousTurn = p.autoTriggersSpontaneousTurn && !signal.hasActivePrompt;
      frames = [
        ...frames,
        ...buildCompactFrame(p.emitsCard, {
          turnId,
          toolCallId: cardId,
          mode: signal.modeOverride ?? p.openCardMode,
          title: signal.title ?? L('正在压缩上下文…', 'Compacting context…'),
          status: 'in_progress',
          contentText: signal.summaryText,
        }),
      ];

      return {
        state: {
          ...state,
          active: {
            cardId,
            ...(signal.compactionId ? { compactionId: signal.compactionId } : {}),
            turnId,
            isAuto,
            ...(tokensBefore === undefined ? {} : { tokensBefore }),
            ...(signal.contextMax === undefined ? {} : { contextMax: signal.contextMax }),
            startedAtMs: atMs,
          },
          pendingCapturedBefore: undefined,
          manualStatusSeen: !isAuto && state.manualPromptActive ? true : state.manualStatusSeen,
          manualPromptCardId: !isAuto && state.manualPromptActive ? cardId : state.manualPromptCardId,
          settledCompactionIds: nextSettled,
          resetCompletionTarget: undefined,
          pendingMetricEnrich: undefined,
          turnManualCard: nextTurnManual,
          turnAutoCard: nextTurnAuto,
          nextCardSeq: seq,
          totalCycles: state.totalCycles + 1,
          lastTransitionAtMs: atMs,
        },
        frames,
        cardId,
        turnId,
        isAuto,
        needsProjectionRefresh: false,
        shouldStartSpontaneousTurn,
        noopCanceled: false,
        dedupSkipped: false,
        claimedPendingRequest: false,
      };
    }

    case 'completed': {
      if (
        signal.compactionId &&
        p.autoCardDedupMax > 0 &&
        state.settledCompactionIds.includes(signal.compactionId)
      ) {
        return noopResult(state, { dedupSkipped: true });
      }

      const pendingCard = signal.compactionId ? state.pendingSettleById?.[signal.compactionId] : undefined;
      const active = pendingCard ?? state.active;
      const remainingActive = pendingCard ? state.active : undefined;
      let nextPendingSettle = state.pendingSettleById;
      if (pendingCard && signal.compactionId && state.pendingSettleById) {
        const rest = { ...state.pendingSettleById };
        delete rest[signal.compactionId];
        nextPendingSettle = Object.keys(rest).length > 0 ? rest : undefined;
      }
      const resetTarget = !active ? state.resetCompletionTarget : undefined;
      if (!active && !resetTarget && !signal.hasActivePrompt && !p.allowStandaloneCompleted) {
        return noopResult({
          ...state,
          pendingSettleById: nextPendingSettle,
          resetCompletionTarget: undefined,
          lastTransitionAtMs: atMs,
        });
      }

      const isAuto =
        signal.isAuto ??
        active?.isAuto ??
        (resetTarget ? false : p.mode === 'prompt-command' ? !state.manualPromptActive : signal.hasActivePrompt === true);
      const turnId =
        signal.turnId ?? active?.turnId ?? resetTarget?.turnId ?? state.manualPromptTurnId ?? 0;
      const reusedTurnCard =
        !signal.cardId && !active && !resetTarget && p.reuseCardWithinTurn
          ? isAuto
            ? state.turnAutoCard?.turnId === turnId
              ? state.turnAutoCard.cardId
              : undefined
            : state.turnManualCard?.turnId === turnId
              ? state.turnManualCard.cardId
              : undefined
          : undefined;
      const cardId =
        signal.cardId ??
        active?.cardId ??
        resetTarget?.cardId ??
        reusedTurnCard ??
        (!isAuto && state.manualPromptActive && state.manualPromptCardId
          ? state.manualPromptCardId
          : allocId(isAuto, signal.cardPrefix));
      const nextTurnManual =
        p.reuseCardWithinTurn && !isAuto && !signal.cardId
          ? { turnId, cardId }
          : state.turnManualCard;
      const nextTurnAuto =
        p.reuseCardWithinTurn && isAuto && !signal.cardId
          ? { turnId, cardId }
          : state.turnAutoCard;
      const before = safeBeforeTokens(
        signal.tokensBefore ?? active?.tokensBefore ?? signal.fallbackTokensBefore,
      );
      const after = safeAfterTokens(signal.tokensAfter);
      const contextMax = signal.contextMax ?? active?.contextMax;

      const summaryText = p.includeSummaryContent
        ? (signal.summaryText ?? formatCompactionSummaryText(true, before, after, contextMax))
        : signal.summaryText;
      const title =
        signal.title ??
        (p.includeSummaryContent
          ? L('已压缩上下文', 'Context compacted')
          : formatCompactionCompletedTitle(before, after, contextMax, isAuto, {
              suppressBeforeOnlySuffix: !p.requiresProjectionRefreshAfter,
            }));

      const frames = buildCompactFrame(p.emitsCard, {
        turnId,
        toolCallId: cardId,
        mode: signal.modeOverride ?? p.settleCardMode,
        title,
        status: 'completed',
        contentText: summaryText,
      });

      const nextSettled = signal.compactionId
        ? pushBoundedUnique(state.settledCompactionIds, signal.compactionId, p.autoCardDedupMax)
        : active?.compactionId
          ? pushBoundedUnique(state.settledCompactionIds, active.compactionId, p.autoCardDedupMax)
          : state.settledCompactionIds;

      const pendingMetricEnrich: PendingMetricEnrich | undefined =
        p.enrichTitleOnTokenDrop && after === undefined && before !== undefined
          ? { cardId, turnId, tokensBefore: before, isAuto }
          : undefined;

      return {
        state: {
          ...state,
          active: remainingActive,
          pendingSettleById: nextPendingSettle,
          pendingCapturedBefore: undefined,
          manualPromptCardId: !isAuto && state.manualPromptActive ? undefined : state.manualPromptCardId,
          settledCompactionIds: nextSettled,
          resetCompletionTarget: undefined,
          pendingMetricEnrich,
          turnManualCard: nextTurnManual,
          turnAutoCard: nextTurnAuto,
          nextCardSeq: seq,
          totalCycles: active ? state.totalCycles : state.totalCycles + 1,
          lastTransitionAtMs: atMs,
        },
        frames,
        cardId,
        turnId,
        isAuto,
        needsProjectionRefresh: p.requiresProjectionRefreshAfter,
        shouldStartSpontaneousTurn: false,
        noopCanceled: false,
        dedupSkipped: false,
        claimedPendingRequest: false,
        ...(after === undefined ? {} : { contextResetUsed: after }),
      };
    }

    case 'failed': {
      if (
        signal.compactionId &&
        p.autoCardDedupMax > 0 &&
        state.settledCompactionIds.includes(signal.compactionId)
      ) {
        return noopResult(state, { dedupSkipped: true });
      }

      const active = state.active;
      const isAuto =
        signal.isAuto ?? active?.isAuto ?? (p.mode === 'prompt-command' && !state.manualPromptActive);
      const turnId = signal.turnId ?? active?.turnId ?? state.manualPromptTurnId ?? 0;

      if (
        isAuto &&
        !active &&
        !signal.compactionId &&
        signal.turnId !== undefined &&
        state.failedAutoTurnIds.includes(signal.turnId)
      ) {
        return noopResult(state, { dedupSkipped: true });
      }

      const cardId =
        signal.cardId ??
        active?.cardId ??
        (!isAuto && state.manualPromptActive && state.manualPromptCardId
          ? state.manualPromptCardId
          : allocId(isAuto, signal.cardPrefix));
      const summaryText = p.includeSummaryContent
        ? (signal.summaryText ?? formatCompactionSummaryText(false, active?.tokensBefore, undefined, signal.contextMax, signal.reason))
        : signal.summaryText;
      const title =
        signal.title ??
        (p.includeSummaryContent
          ? L('压缩失败', 'Compaction failed')
          : isAuto
            ? L('自动压缩失败', 'Auto-compaction failed')
            : L('上下文压缩失败', 'Context compaction failed'));

      const frames = buildCompactFrame(p.emitsCard, {
        turnId,
        toolCallId: cardId,
        mode: signal.modeOverride ?? p.settleCardMode,
        title,
        status: 'failed',
        contentText: summaryText,
      });

      const nextSettled = signal.compactionId
        ? pushBoundedUnique(state.settledCompactionIds, signal.compactionId, p.autoCardDedupMax)
        : active?.compactionId
          ? pushBoundedUnique(state.settledCompactionIds, active.compactionId, p.autoCardDedupMax)
          : state.settledCompactionIds;
      const nextFailedTurns =
        isAuto && !active && !signal.compactionId && signal.turnId !== undefined
          ? pushBoundedUnique(state.failedAutoTurnIds, signal.turnId, 32)
          : state.failedAutoTurnIds;

      return {
        state: {
          ...state,
          active: undefined,
          pendingCapturedBefore: undefined,
          failedAutoTurnIds: nextFailedTurns,
          settledCompactionIds: nextSettled,
          pendingMetricEnrich: undefined,
          manualPromptCardId: !isAuto && state.manualPromptActive ? undefined : state.manualPromptCardId,
          nextCardSeq: seq,
          totalCycles: active ? state.totalCycles : state.totalCycles + 1,
          lastTransitionAtMs: atMs,
        },
        frames,
        cardId,
        turnId,
        isAuto,
        needsProjectionRefresh: false,
        shouldStartSpontaneousTurn: false,
        noopCanceled: false,
        dedupSkipped: false,
        claimedPendingRequest: false,
      };
    }

    case 'noop':
    case 'canceled': {
      if (
        signal.compactionId &&
        p.autoCardDedupMax > 0 &&
        state.settledCompactionIds.includes(signal.compactionId)
      ) {
        return noopResult(state, { dedupSkipped: true });
      }

      const active = state.active;
      const isNoop = signal.phase === 'noop';
      const asCompleted = isNoop && !p.noopMeansCancel;

      if (isNoop && !active && !p.emitsCard) {
        return noopResult(
          {
            ...state,
            pendingCapturedBefore: undefined,
            lastTransitionAtMs: atMs,
          },
          { noopCanceled: p.noopMeansCancel },
        );
      }

      if (!active && !signal.cardId && signal.phase === 'canceled' && !signal.title && !signal.fromReset) {
        return noopResult(state);
      }

      const isAuto =
        signal.isAuto ?? active?.isAuto ?? (p.mode === 'prompt-command' && !state.manualPromptActive);
      const turnId = signal.turnId ?? active?.turnId ?? state.manualPromptTurnId ?? 0;
      const cardId =
        signal.cardId ??
        active?.cardId ??
        (!isAuto && state.manualPromptActive && state.manualPromptCardId
          ? state.manualPromptCardId
          : allocId(isAuto, signal.cardPrefix));

      const status: ToolCallStatus = asCompleted ? 'completed' : 'canceled';
      const title =
        signal.title ??
        (asCompleted
          ? L('已压缩上下文', 'Context compacted')
          : signal.fromReset
            ? L('上下文压缩结果未知（会话投影已重置）', 'Context compaction outcome unknown (session projection reset)')
            : isNoop
              ? L('未发生压缩', 'No compaction happened')
              : L('压缩已中止', 'Compaction cancelled'));

      const frames = buildCompactFrame(p.emitsCard, {
        turnId,
        toolCallId: cardId,
        mode: signal.modeOverride ?? p.settleCardMode,
        title,
        status,
        contentText: signal.summaryText,
      });

      const nextSettled = signal.compactionId
        ? pushBoundedUnique(state.settledCompactionIds, signal.compactionId, p.autoCardDedupMax)
        : active?.compactionId
          ? pushBoundedUnique(state.settledCompactionIds, active.compactionId, p.autoCardDedupMax)
          : state.settledCompactionIds;

      const resetTarget: CompactionResetTarget | undefined =
        !isNoop && !asCompleted && signal.fromReset && (active !== undefined || signal.cardId !== undefined)
          ? { turnId, cardId }
          : undefined;

      return {
        state: {
          ...state,
          active: undefined,
          pendingCapturedBefore: undefined,
          manualPromptCardId: !isAuto && state.manualPromptActive ? undefined : state.manualPromptCardId,
          settledCompactionIds: nextSettled,
          resetCompletionTarget: resetTarget,
          pendingMetricEnrich: undefined,
          nextCardSeq: seq,
          totalCycles: active ? state.totalCycles : state.totalCycles + 1,
          lastTransitionAtMs: atMs,
        },
        frames,
        cardId,
        turnId,
        isAuto,
        needsProjectionRefresh: false,
        shouldStartSpontaneousTurn: false,
        noopCanceled: isNoop && p.noopMeansCancel,
        dedupSkipped: false,
        claimedPendingRequest: false,
      };
    }
  }
}

export interface CompactionKernelControllerOptions {
  readonly cardPrefix?: string;
  readonly autoCardPrefix?: string;
  readonly allocateCardId?: (prefix: string) => string;
  readonly clock?: { now: () => number };
  readonly shadow?: ShadowDualRunComparator;
}

export class CompactionKernelController {
  private state: CompactionKernelState = createInitialCompactionState();
  private readonly emitFrame: (frame: CanonicalFrame) => void;
  private readonly allocatorOpts: CompactionCardAllocatorOptions;
  private readonly clock: { now: () => number };
  private readonly shadow?: ShadowDualRunComparator;

  constructor(
    private readonly profile: CompactionKernelProfile = DEFAULT_COMPACTION_KERNEL_PROFILE,
    emitOrKernel?: ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void },
    opts?: CompactionKernelControllerOptions,
  ) {
    this.emitFrame =
      emitOrKernel === undefined
        ? () => undefined
        : typeof emitOrKernel === 'function'
          ? emitOrKernel
          : (frame) => emitOrKernel.ingest(frame);
    this.allocatorOpts = {
      cardPrefix: opts?.cardPrefix ?? 'compact',
      autoCardPrefix: opts?.autoCardPrefix ?? opts?.cardPrefix ?? 'compact',
      allocateCardId: opts?.allocateCardId ?? ((prefix) => `${prefix}-${randomUUID()}`),
    };
    this.clock = opts?.clock ?? { now: () => Date.now() };
    this.shadow = opts?.shadow;
  }

  get currentState(): CompactionKernelState {
    return this.state;
  }

  get currentProfile(): CompactionKernelProfile {
    return this.profile;
  }

  get activeCard(): ActiveCompactionCard | undefined {
    return this.state.active;
  }

  get isManualPromptActive(): boolean {
    return this.state.manualPromptActive;
  }

  get hasResetCompletionTarget(): boolean {
    return this.state.resetCompletionTarget !== undefined;
  }

  hasSettledCompaction(compactionId: string): boolean {
    return (
      this.state.settledCompactionIds.includes(compactionId) ||
      this.state.pendingSettleById?.[compactionId] !== undefined
    );
  }

  submit(signal: CompactionKernelSignal): CompactionKernelStepResult {
    const res = reduceCompactionKernel(
      this.state,
      signal,
      this.profile,
      this.clock.now(),
      this.allocatorOpts,
    );
    this.state = res.state;
    for (const frame of res.frames) {
      if (this.shadow) {
        const { kind, mode: _mode, ...rest } = frame;
        this.shadow.recordKernel({ ...rest, type: kind } as EngineEvent);
      }
      this.emitFrame(frame);
    }
    return res;
  }
}
