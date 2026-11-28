import type {
  EngineEvent,
  SubagentTranscriptEntry,
  ToolCallContent,
  ToolCallStatus,
} from '@shared/types';
import { buildToolContent } from '../toolCard';
import type { SubagentSignalEvidence } from './evidenceTypes';
import type { SubagentCardKernelProfile } from './protocolProfile';
import type { ShadowDualRunComparator } from './shadowComparator';
import type { CanonicalFrame } from './types';

/**
 * SubagentCardKernel (K7) — 跨 8 引擎子代理卡片状态机与收敛内核。
 *
 * 统一收编各适配器的子代理卡片状态流转与防抖规则：
 *  1) 开卡 / 认领 / 拆卡槽位（`runEpoch` 仅在 `splitCardsSupported: true` 下重开）；
 *  2) 终态单调保护：已结清卡片拒绝迟到 `in_progress`/`opened`/`meta`/`progress` 倒退与重复终态；
 *  3) `closeDebounceMs > 0` 的延迟收卡按注入时钟 `clockMs` 记录到期时间戳，由 `flush-due` 纯收口（零定时器）；
 *  4) `modelSource` 优先级 `'engine' > 'configured' > 'inherited'`；空进度行绝不冲掉已有行；
 *  5) 已结清 metadata 与闭合 ID 历史严格有界裁剪（默认 64）。
 */

export const DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE: SubagentCardKernelProfile = {
  cardMode: 'snapshot',
  closeDebounceMs: 0,
  splitCardsSupported: false,
  supportsCards: true,
  defaultBackground: false,
  boundedClosedMax: 64,
  emitCancelOnInterrupt: false,
};

export type SubagentCardModelSource = 'engine' | 'inherited' | 'configured';

export interface SubagentCardRecord {
  readonly toolCallId: string;
  readonly turnId: number;
  readonly subagentId?: string;
  readonly title?: string;
  readonly toolName?: string;
  readonly agentType?: string;
  readonly model?: string;
  readonly modelSource?: SubagentCardModelSource;
  readonly modelsUsed?: readonly string[];
  readonly taskPrompt?: string;
  readonly taskPromptTruncated?: boolean;
  readonly sessionFile?: string;
  readonly ids?: readonly string[];
  readonly transcriptIds?: readonly string[];
  readonly resultSource?: NonNullable<ToolCallContent['subagent']>['resultSource'];
  readonly line?: string;
  readonly stats?: {
    readonly totalTokens?: number;
    readonly totalDurationMs?: number;
    readonly totalToolUseCount?: number;
  };
  readonly status: 'in_progress' | 'completed' | 'failed' | 'canceled';
  readonly isBackground: boolean;
  readonly receipt?: boolean;
  readonly bgTracking?: 'live' | 'detached';
  readonly runEpoch?: number;
  readonly wave?: number;
  readonly splitSlot?: number;
  readonly pendingCloseUntilMs?: number;
  readonly pendingCloseStatus?: 'completed' | 'failed' | 'canceled';
  readonly pendingCloseSummary?: string;
  readonly pendingCloseMeta?: ToolCallContent['subagent'];
  readonly openedAtMs: number;
  readonly settledAtMs?: number;
  readonly lastEmitSig?: string;
}

export interface SubagentCardKernelState {
  readonly cards: Readonly<Record<string, SubagentCardRecord>>;
  readonly settledOrder: readonly string[];
  readonly closedMeta: Readonly<Record<string, NonNullable<ToolCallContent['subagent']>>>;
  readonly closedTurnIds: Readonly<Record<string, number>>;
  readonly lastTransitionAtMs: number;
}

export type SubagentCardSignal = SubagentSignalEvidence & {
  readonly modelSource?: SubagentCardModelSource;
  readonly taskPromptTruncated?: boolean;
  readonly sessionFile?: string;
  readonly ids?: readonly string[];
  readonly transcriptIds?: readonly string[];
  readonly resultSource?: NonNullable<ToolCallContent['subagent']>['resultSource'];
  readonly line?: string;
  readonly receipt?: boolean;
  readonly bgTracking?: 'live' | 'detached';
  readonly runEpoch?: number;
  readonly wave?: number;
  readonly splitSlot?: number;
  readonly immediate?: boolean;
  readonly emitFrame?: boolean;
};

export type SubagentCardControlSignal =
  | {
      readonly kind: 'subagent.control';
      readonly op: 'flush-due';
      readonly atMs?: number;
    }
  | {
      readonly kind: 'subagent.control';
      readonly op: 'cancel-all';
      readonly turnId?: number;
      readonly cancelText?: string;
      readonly forceEmit?: boolean;
      readonly atMs?: number;
    }
  | {
      readonly kind: 'subagent.control';
      readonly op: 'reset';
      readonly atMs?: number;
    };

export type SubagentCardKernelSignal = SubagentCardSignal | SubagentCardControlSignal;

export interface SubagentCardKernelStepResult {
  readonly state: SubagentCardKernelState;
  readonly frames: readonly CanonicalFrame[];
  readonly settledIds: readonly string[];
  readonly debouncedCloseScheduled: boolean;
  readonly duplicateIgnored: boolean;
}

export function createInitialSubagentCardState(): SubagentCardKernelState {
  return {
    cards: {},
    settledOrder: [],
    closedMeta: {},
    closedTurnIds: {},
    lastTransitionAtMs: 0,
  };
}

function resolveSubagentCardProfile(
  profile: SubagentCardKernelProfile,
): Required<SubagentCardKernelProfile> {
  return {
    cardMode: profile.cardMode,
    closeDebounceMs: Math.max(0, profile.closeDebounceMs),
    splitCardsSupported: profile.splitCardsSupported,
    supportsCards: profile.supportsCards !== false,
    defaultBackground: profile.defaultBackground === true,
    boundedClosedMax: Math.max(1, profile.boundedClosedMax ?? 64),
    emitCancelOnInterrupt: profile.emitCancelOnInterrupt === true,
  };
}

function noopSubagentResult(
  state: SubagentCardKernelState,
  extra?: Partial<Omit<SubagentCardKernelStepResult, 'state'>>,
): SubagentCardKernelStepResult {
  return {
    state,
    frames: [],
    settledIds: [],
    debouncedCloseScheduled: false,
    duplicateIgnored: false,
    ...extra,
  };
}

function isTerminalStatus(status: SubagentCardRecord['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

const MODEL_SOURCE_PRIORITY: Readonly<Record<SubagentCardModelSource, number>> = {
  inherited: 1,
  configured: 2,
  engine: 3,
};

function mergeModelField(
  existing: Pick<SubagentCardRecord, 'model' | 'modelSource'>,
  nextModel: string | undefined,
  nextSource: SubagentCardModelSource | undefined,
): { readonly model?: string; readonly modelSource?: SubagentCardModelSource } {
  if (!nextModel) {
    return {
      ...(existing.model === undefined ? {} : { model: existing.model }),
      ...(existing.modelSource === undefined ? {} : { modelSource: existing.modelSource }),
    };
  }
  const incomingPriority = MODEL_SOURCE_PRIORITY[nextSource ?? 'engine'];
  const currentPriority = existing.model ? MODEL_SOURCE_PRIORITY[existing.modelSource ?? 'engine'] : 0;
  if (incomingPriority < currentPriority) {
    return {
      model: existing.model,
      ...(existing.modelSource === undefined ? {} : { modelSource: existing.modelSource }),
    };
  }
  const resolvedSource = nextSource ?? (nextModel === existing.model ? existing.modelSource : undefined);
  return {
    model: nextModel,
    ...(resolvedSource === undefined ? {} : { modelSource: resolvedSource }),
  };
}

export function buildSubagentMetaFromRecord(
  record: Pick<
    SubagentCardRecord,
    | 'agentType'
    | 'ids'
    | 'transcriptIds'
    | 'sessionFile'
    | 'model'
    | 'modelSource'
    | 'modelsUsed'
    | 'stats'
    | 'runEpoch'
    | 'wave'
    | 'resultSource'
  >,
): NonNullable<ToolCallContent['subagent']> | undefined {
  const out: NonNullable<ToolCallContent['subagent']> = {
    ...(record.agentType !== undefined ? { agentType: record.agentType } : {}),
    ...(record.ids && record.ids.length > 0 ? { ids: [...record.ids] } : {}),
    ...(record.transcriptIds && record.transcriptIds.length > 0
      ? { transcriptIds: [...record.transcriptIds] }
      : {}),
    ...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
    ...(record.model !== undefined
      ? {
          model: record.model,
          ...(record.modelSource !== undefined ? { modelSource: record.modelSource } : {}),
        }
      : {}),
    ...(record.modelsUsed && record.modelsUsed.length > 0
      ? { modelsUsed: [...record.modelsUsed] }
      : {}),
    ...(record.stats ? { stats: { ...record.stats } } : {}),
    ...(record.runEpoch !== undefined ? { runEpoch: record.runEpoch } : {}),
    ...(record.wave !== undefined && record.wave > 1 ? { wave: record.wave } : {}),
    ...(record.resultSource !== undefined ? { resultSource: record.resultSource } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildRecordSignature(record: SubagentCardRecord): string {
  return JSON.stringify([
    record.status,
    record.isBackground,
    record.receipt ?? null,
    record.agentType ?? null,
    record.ids ?? null,
    record.transcriptIds ?? null,
    record.sessionFile ?? null,
    record.model ?? null,
    record.modelSource ?? null,
    record.modelsUsed ?? null,
    record.taskPrompt ?? null,
    record.line ?? null,
    record.stats ?? null,
    record.runEpoch ?? null,
    record.wave ?? null,
  ]);
}

function buildSubagentToolFrame(
  record: SubagentCardRecord,
  mode: 'patch' | 'snapshot',
  extra?: {
    readonly summary?: string;
    readonly transcript?: readonly SubagentTranscriptEntry[];
    readonly subagentOverride?: ToolCallContent['subagent'];
  },
): CanonicalFrame {
  const subagent = extra?.subagentOverride ?? buildSubagentMetaFromRecord(record);
  const progress: ToolCallContent['progress'] | undefined =
    record.line !== undefined || (extra?.transcript && extra.transcript.length > 0)
      ? {
          ...(record.line !== undefined ? { line: record.line } : {}),
          ...(extra?.transcript && extra.transcript.length > 0
            ? { transcript: [...extra.transcript] }
            : {}),
        }
      : undefined;
  const content = buildToolContent({
    ...(record.taskPrompt !== undefined ? { taskPrompt: record.taskPrompt } : {}),
    ...(record.taskPromptTruncated !== undefined
      ? { taskPromptTruncated: record.taskPromptTruncated }
      : {}),
    ...(subagent ? { subagent } : {}),
    ...(progress ? { progress } : {}),
    ...(extra?.summary !== undefined && extra.summary.length > 0 ? { text: extra.summary } : {}),
    background: record.isBackground,
    ...(record.receipt !== undefined ? { receipt: record.receipt } : {}),
    ...(record.bgTracking !== undefined ? { bgTracking: record.bgTracking } : {}),
  });
  return {
    kind: 'tool.upsert',
    turnId: record.turnId,
    toolCallId: record.toolCallId,
    mode,
    ...(record.title !== undefined ? { title: record.title } : {}),
    toolName: record.toolName ?? 'Task',
    toolKind: 'task',
    status: record.status as ToolCallStatus,
    ...(content !== undefined ? { content } : {}),
  };
}

function appendBoundedClosed(
  cards: Record<string, SubagentCardRecord>,
  settledOrder: readonly string[],
  closedMeta: Readonly<Record<string, NonNullable<ToolCallContent['subagent']>>>,
  closedTurnIds: Readonly<Record<string, number>>,
  id: string,
  meta: NonNullable<ToolCallContent['subagent']> | undefined,
  turnId: number,
  maxClosed: number,
): {
  cards: Record<string, SubagentCardRecord>;
  settledOrder: readonly string[];
  closedMeta: Readonly<Record<string, NonNullable<ToolCallContent['subagent']>>>;
  closedTurnIds: Readonly<Record<string, number>>;
} {
  const nextOrder = settledOrder.includes(id)
    ? [...settledOrder.filter((x) => x !== id), id]
    : [...settledOrder, id];
  const nextClosedMeta: Record<string, NonNullable<ToolCallContent['subagent']>> = meta
    ? { ...closedMeta, [id]: meta }
    : { ...closedMeta };
  const nextClosedTurnIds: Record<string, number> =
    turnId > 0 ? { ...closedTurnIds, [id]: turnId } : { ...closedTurnIds };
  if (nextOrder.length <= maxClosed) {
    return { cards, settledOrder: nextOrder, closedMeta: nextClosedMeta, closedTurnIds: nextClosedTurnIds };
  }
  const excess = nextOrder.length - maxClosed;
  const evicted = nextOrder.slice(0, excess);
  const kept = nextOrder.slice(excess);
  const nextCards = { ...cards };
  for (const oldId of evicted) {
    if (nextCards[oldId] && isTerminalStatus(nextCards[oldId].status)) {
      delete nextCards[oldId];
    }
    delete nextClosedMeta[oldId];
    delete nextClosedTurnIds[oldId];
  }
  return { cards: nextCards, settledOrder: kept, closedMeta: nextClosedMeta, closedTurnIds: nextClosedTurnIds };
}

export function reduceSubagentCardKernel(
  state: SubagentCardKernelState,
  signal: SubagentCardKernelSignal,
  profile: SubagentCardKernelProfile,
  clockMs: number,
): SubagentCardKernelStepResult {
  const p = resolveSubagentCardProfile(profile);
  const atMs = signal.atMs ?? clockMs;
  if (!p.supportsCards) {
    return noopSubagentResult(state);
  }

  if (signal.kind === 'subagent.control') {
    switch (signal.op) {
      case 'reset':
        return noopSubagentResult({
          ...createInitialSubagentCardState(),
          lastTransitionAtMs: atMs,
        });

      case 'flush-due': {
        let changed = false;
        const nextCards = { ...state.cards };
        let nextOrder = state.settledOrder;
        let nextMeta = state.closedMeta;
        let nextTurnIds = state.closedTurnIds;
        const frames: CanonicalFrame[] = [];
        const settledIds: string[] = [];

        for (const [id, rec] of Object.entries(nextCards)) {
          if (
            isTerminalStatus(rec.status) ||
            rec.pendingCloseUntilMs === undefined ||
            rec.pendingCloseUntilMs > atMs
          ) {
            continue;
          }
          changed = true;
          const terminalStatus = rec.pendingCloseStatus ?? 'completed';
          const settledRec: SubagentCardRecord = {
            ...rec,
            status: terminalStatus,
            isBackground: false,
            pendingCloseUntilMs: undefined,
            pendingCloseStatus: undefined,
            pendingCloseSummary: undefined,
            pendingCloseMeta: undefined,
            settledAtMs: atMs,
          };
          nextCards[id] = settledRec;
          settledIds.push(id);
          const meta = rec.pendingCloseMeta ?? buildSubagentMetaFromRecord(settledRec);
          frames.push(
            buildSubagentToolFrame(settledRec, p.cardMode, {
              summary: rec.pendingCloseSummary,
              subagentOverride: meta,
            }),
          );
          const bounded = appendBoundedClosed(
            nextCards,
            nextOrder,
            nextMeta,
            nextTurnIds,
            id,
            meta,
            settledRec.turnId,
            p.boundedClosedMax,
          );
          nextOrder = bounded.settledOrder;
          nextMeta = bounded.closedMeta;
          nextTurnIds = bounded.closedTurnIds;
        }

        if (!changed) return noopSubagentResult(state);
        return {
          state: {
            cards: nextCards,
            settledOrder: nextOrder,
            closedMeta: nextMeta,
            closedTurnIds: nextTurnIds,
            lastTransitionAtMs: atMs,
          },
          frames,
          settledIds,
          debouncedCloseScheduled: false,
          duplicateIgnored: false,
        };
      }

      case 'cancel-all': {
        let nextCards = { ...state.cards };
        let nextOrder = state.settledOrder;
        let nextMeta = state.closedMeta;
        let nextTurnIds = state.closedTurnIds;
        const frames: CanonicalFrame[] = [];
        const settledIds: string[] = [];
        const shouldEmit = signal.forceEmit ?? p.emitCancelOnInterrupt;

        for (const [id, rec] of Object.entries(state.cards)) {
          if (isTerminalStatus(rec.status)) continue;
          const settledRec: SubagentCardRecord = {
            ...rec,
            turnId: rec.turnId > 0 ? rec.turnId : (signal.turnId ?? 0),
            status: 'canceled',
            isBackground: false,
            pendingCloseUntilMs: undefined,
            pendingCloseStatus: undefined,
            pendingCloseSummary: undefined,
            pendingCloseMeta: undefined,
            settledAtMs: atMs,
          };
          nextCards[id] = settledRec;
          settledIds.push(id);
          const meta = buildSubagentMetaFromRecord(settledRec);
          if (shouldEmit) {
            frames.push(
              buildSubagentToolFrame(settledRec, p.cardMode, {
                summary: signal.cancelText,
                subagentOverride: meta,
              }),
            );
          }
          const bounded = appendBoundedClosed(
            nextCards,
            nextOrder,
            nextMeta,
            nextTurnIds,
            id,
            meta,
            settledRec.turnId,
            p.boundedClosedMax,
          );
          nextCards = bounded.cards;
          nextOrder = bounded.settledOrder;
          nextMeta = bounded.closedMeta;
          nextTurnIds = bounded.closedTurnIds;
        }

        if (settledIds.length === 0) return noopSubagentResult(state);
        return {
          state: {
            cards: nextCards,
            settledOrder: nextOrder,
            closedMeta: nextMeta,
            closedTurnIds: nextTurnIds,
            lastTransitionAtMs: atMs,
          },
          frames,
          settledIds,
          debouncedCloseScheduled: false,
          duplicateIgnored: false,
        };
      }
    }
  }

  // `subagent.signal` 处理
  const id = signal.toolCallId.trim();
  if (!id) return noopSubagentResult(state);
  const existing = state.cards[id];
  const shouldEmit = signal.emitFrame !== false;
  const waveAdvance =
    existing !== undefined &&
    signal.wave !== undefined &&
    signal.wave > (existing.wave ?? 1);
  const resolvedWave =
    Math.max(existing?.wave ?? 1, signal.wave ?? 1) > 1
      ? Math.max(existing?.wave ?? 1, signal.wave ?? 1)
      : undefined;

  switch (signal.phase) {
    case 'opened': {
      const epochAdvance =
        existing !== undefined &&
        isTerminalStatus(existing.status) &&
        p.splitCardsSupported &&
        signal.runEpoch !== undefined &&
        signal.runEpoch > (existing.runEpoch ?? 0);
      if (existing && isTerminalStatus(existing.status) && !epochAdvance && !waveAdvance) {
        return noopSubagentResult(state, { duplicateIgnored: true });
      }
      const base = epochAdvance ? undefined : existing;
      const mergedModel = mergeModelField(base ?? {}, signal.model, signal.modelSource);
      const nextRec: SubagentCardRecord = {
        toolCallId: id,
        turnId: signal.turnId ?? base?.turnId ?? 0,
        ...(signal.subagentId !== undefined
          ? { subagentId: signal.subagentId }
          : base?.subagentId !== undefined
            ? { subagentId: base.subagentId }
            : {}),
        ...(signal.title !== undefined
          ? { title: signal.title }
          : base?.title !== undefined
            ? { title: base.title }
            : {}),
        ...(signal.toolName !== undefined
          ? { toolName: signal.toolName }
          : base?.toolName !== undefined
            ? { toolName: base.toolName }
            : {}),
        ...(signal.agentType !== undefined
          ? { agentType: signal.agentType }
          : base?.agentType !== undefined
            ? { agentType: base.agentType }
            : {}),
        ...mergedModel,
        ...(signal.modelsUsed !== undefined
          ? { modelsUsed: [...signal.modelsUsed] }
          : base?.modelsUsed !== undefined
            ? { modelsUsed: base.modelsUsed }
            : {}),
        ...(signal.taskPrompt !== undefined
          ? { taskPrompt: signal.taskPrompt }
          : base?.taskPrompt !== undefined
            ? { taskPrompt: base.taskPrompt }
            : {}),
        ...(signal.taskPromptTruncated !== undefined
          ? { taskPromptTruncated: signal.taskPromptTruncated }
          : base?.taskPromptTruncated !== undefined
            ? { taskPromptTruncated: base.taskPromptTruncated }
            : {}),
        ...(signal.sessionFile !== undefined
          ? { sessionFile: signal.sessionFile }
          : base?.sessionFile !== undefined
            ? { sessionFile: base.sessionFile }
            : {}),
        ...(signal.ids !== undefined
          ? { ids: [...signal.ids] }
          : base?.ids !== undefined
            ? { ids: base.ids }
            : {}),
        ...(signal.transcriptIds !== undefined
          ? { transcriptIds: [...signal.transcriptIds] }
          : base?.transcriptIds !== undefined
            ? { transcriptIds: base.transcriptIds }
            : {}),
        ...(signal.stats !== undefined
          ? { stats: { ...signal.stats } }
          : base?.stats !== undefined
            ? { stats: base.stats }
            : {}),
        status: 'in_progress',
        isBackground: signal.isBackground ?? base?.isBackground ?? p.defaultBackground,
        ...(signal.receipt !== undefined
          ? { receipt: signal.receipt }
          : base?.receipt !== undefined
            ? { receipt: base.receipt }
            : {}),
        ...(signal.bgTracking !== undefined
          ? { bgTracking: signal.bgTracking }
          : base?.bgTracking !== undefined
            ? { bgTracking: base.bgTracking }
            : {}),
        ...(signal.runEpoch !== undefined
          ? { runEpoch: signal.runEpoch }
          : base?.runEpoch !== undefined
            ? { runEpoch: base.runEpoch }
            : {}),
        ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
        ...(signal.splitSlot !== undefined
          ? { splitSlot: signal.splitSlot }
          : base?.splitSlot !== undefined
            ? { splitSlot: base.splitSlot }
            : {}),
        openedAtMs: base?.openedAtMs ?? atMs,
      };
      const sig = buildRecordSignature(nextRec);
      const duplicate = !waveAdvance && base !== undefined && base.lastEmitSig === sig;
      const stamped: SubagentCardRecord = { ...nextRec, lastEmitSig: sig };
      const frames: CanonicalFrame[] =
        shouldEmit && !duplicate
          ? [buildSubagentToolFrame(stamped, p.cardMode, { summary: signal.summary })]
          : [];
      return {
        state: {
          ...state,
          cards: { ...state.cards, [id]: stamped },
          lastTransitionAtMs: atMs,
        },
        frames,
        settledIds: [],
        debouncedCloseScheduled: false,
        duplicateIgnored: duplicate,
      };
    }

    case 'meta': {
      if (!existing || (isTerminalStatus(existing.status) && !waveAdvance)) {
        return noopSubagentResult(state, { duplicateIgnored: existing !== undefined });
      }
      const mergedModel = mergeModelField(existing, signal.model, signal.modelSource);
      const nextRec: SubagentCardRecord = {
        ...existing,
        ...mergedModel,
        ...(waveAdvance
          ? {
              status: 'in_progress' as const,
              settledAtMs: undefined,
              pendingCloseUntilMs: undefined,
              pendingCloseStatus: undefined,
              pendingCloseSummary: undefined,
              pendingCloseMeta: undefined,
            }
          : {}),
        ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
        ...(signal.title !== undefined ? { title: signal.title } : {}),
        ...(signal.agentType !== undefined ? { agentType: signal.agentType } : {}),
        ...(signal.modelsUsed !== undefined ? { modelsUsed: [...signal.modelsUsed] } : {}),
        ...(signal.taskPrompt !== undefined ? { taskPrompt: signal.taskPrompt } : {}),
        ...(signal.taskPromptTruncated !== undefined
          ? { taskPromptTruncated: signal.taskPromptTruncated }
          : {}),
        ...(signal.sessionFile !== undefined ? { sessionFile: signal.sessionFile } : {}),
        ...(signal.ids !== undefined ? { ids: [...signal.ids] } : {}),
        ...(signal.transcriptIds !== undefined
          ? { transcriptIds: [...signal.transcriptIds] }
          : {}),
        ...(signal.stats !== undefined ? { stats: { ...signal.stats } } : {}),
      };
      const sig = buildRecordSignature(nextRec);
      if (!waveAdvance && sig === existing.lastEmitSig) {
        return noopSubagentResult(state, { duplicateIgnored: true });
      }
      const stamped: SubagentCardRecord = { ...nextRec, lastEmitSig: sig };
      return {
        state: {
          ...state,
          cards: { ...state.cards, [id]: stamped },
          lastTransitionAtMs: atMs,
        },
        frames: shouldEmit ? [buildSubagentToolFrame(stamped, p.cardMode)] : [],
        settledIds: [],
        debouncedCloseScheduled: false,
        duplicateIgnored: false,
      };
    }

    case 'progress': {
      if (!existing || (isTerminalStatus(existing.status) && !waveAdvance)) {
        return noopSubagentResult(state, { duplicateIgnored: existing !== undefined });
      }
      const hasTranscript = signal.transcript !== undefined && signal.transcript.length > 0;
      const incomingLine = signal.line !== undefined && signal.line.length > 0 ? signal.line : undefined;
      const nextLine = waveAdvance ? incomingLine : (incomingLine ?? existing.line);
      const nextRec: SubagentCardRecord = {
        ...existing,
        ...(waveAdvance
          ? {
              status: 'in_progress' as const,
              settledAtMs: undefined,
              pendingCloseUntilMs: undefined,
              pendingCloseStatus: undefined,
              pendingCloseSummary: undefined,
              pendingCloseMeta: undefined,
            }
          : {}),
        ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
        turnId: existing.turnId > 0 ? existing.turnId : (signal.turnId ?? existing.turnId),
        ...(signal.isBackground !== undefined
          ? { isBackground: signal.isBackground }
          : waveAdvance
            ? { isBackground: true }
            : {}),
        ...(nextLine !== undefined ? { line: nextLine } : { line: undefined }),
      };
      const sig = buildRecordSignature(nextRec);
      const lineChanged = incomingLine !== undefined && incomingLine !== existing.line;
      if (!waveAdvance && !hasTranscript && !lineChanged && sig === existing.lastEmitSig) {
        return noopSubagentResult(state, { duplicateIgnored: true });
      }
      const stamped: SubagentCardRecord = { ...nextRec, lastEmitSig: sig };
      return {
        state: {
          ...state,
          cards: { ...state.cards, [id]: stamped },
          lastTransitionAtMs: atMs,
        },
        frames: shouldEmit
          ? [buildSubagentToolFrame(stamped, p.cardMode, { transcript: signal.transcript })]
          : [],
        settledIds: [],
        debouncedCloseScheduled: false,
        duplicateIgnored: false,
      };
    }

    case 'settled':
    case 'cancelled': {
      if (existing && isTerminalStatus(existing.status) && !waveAdvance) {
        return noopSubagentResult(state, { duplicateIgnored: true });
      }
      const targetStatus: 'completed' | 'failed' | 'canceled' =
        signal.phase === 'cancelled'
          ? 'canceled'
          : signal.status === 'failed' || signal.status === 'canceled'
            ? signal.status
            : 'completed';
      const base: SubagentCardRecord =
        existing ??
        {
          toolCallId: id,
          turnId: signal.turnId ?? 0,
          status: 'in_progress',
          isBackground: false,
          openedAtMs: atMs,
          ...(signal.title !== undefined ? { title: signal.title } : {}),
          ...(signal.toolName !== undefined ? { toolName: signal.toolName } : {}),
          ...(signal.agentType !== undefined ? { agentType: signal.agentType } : {}),
          ...mergeModelField({}, signal.model, signal.modelSource),
          ...(signal.modelsUsed !== undefined ? { modelsUsed: [...signal.modelsUsed] } : {}),
          ...(signal.stats !== undefined ? { stats: { ...signal.stats } } : {}),
          ...(signal.ids !== undefined ? { ids: [...signal.ids] } : {}),
          ...(signal.transcriptIds !== undefined
            ? { transcriptIds: [...signal.transcriptIds] }
            : {}),
          ...(signal.sessionFile !== undefined ? { sessionFile: signal.sessionFile } : {}),
          ...(signal.resultSource !== undefined ? { resultSource: signal.resultSource } : {}),
          ...(signal.runEpoch !== undefined ? { runEpoch: signal.runEpoch } : {}),
          ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
        };

      const mergedModel = mergeModelField(base, signal.model, signal.modelSource);
      const incomingLine = signal.line !== undefined && signal.line.length > 0 ? signal.line : undefined;
      const nextLine = incomingLine;
      const mergedRec: SubagentCardRecord = {
        ...base,
        turnId: base.turnId > 0 ? base.turnId : (signal.turnId ?? 0),
        ...(resolvedWave !== undefined ? { wave: resolvedWave } : {}),
        ...(nextLine !== undefined ? { line: nextLine } : { line: undefined }),
        ...(signal.title !== undefined ? { title: signal.title } : {}),
        ...(signal.agentType !== undefined ? { agentType: signal.agentType } : {}),
        ...mergedModel,
        ...(signal.modelsUsed !== undefined ? { modelsUsed: [...signal.modelsUsed] } : {}),
        ...(signal.sessionFile !== undefined ? { sessionFile: signal.sessionFile } : {}),
        ...(signal.ids !== undefined ? { ids: [...signal.ids] } : {}),
        ...(signal.transcriptIds !== undefined
          ? { transcriptIds: [...signal.transcriptIds] }
          : {}),
        ...(signal.stats !== undefined ? { stats: { ...signal.stats } } : {}),
        ...(signal.resultSource !== undefined ? { resultSource: signal.resultSource } : {}),
      };

      if (
        signal.phase === 'settled' &&
        p.closeDebounceMs > 0 &&
        !signal.immediate
      ) {
        const meta = buildSubagentMetaFromRecord(mergedRec);
        const debounced: SubagentCardRecord = {
          ...mergedRec,
          pendingCloseUntilMs: atMs + p.closeDebounceMs,
          pendingCloseStatus: targetStatus,
          pendingCloseSummary: signal.summary,
          pendingCloseMeta: meta,
        };
        return {
          state: {
            ...state,
            cards: { ...state.cards, [id]: debounced },
            lastTransitionAtMs: atMs,
          },
          frames: [],
          settledIds: [],
          debouncedCloseScheduled: true,
          duplicateIgnored: false,
        };
      }

      const settledRec: SubagentCardRecord = {
        ...mergedRec,
        status: targetStatus,
        isBackground: signal.isBackground ?? false,
        ...(signal.receipt !== undefined ? { receipt: signal.receipt } : {}),
        ...(signal.bgTracking !== undefined ? { bgTracking: signal.bgTracking } : {}),
        pendingCloseUntilMs: undefined,
        pendingCloseStatus: undefined,
        pendingCloseSummary: undefined,
        pendingCloseMeta: undefined,
        settledAtMs: atMs,
      };
      const meta = buildSubagentMetaFromRecord(settledRec);
      const nextCards = { ...state.cards, [id]: settledRec };
      const bounded = appendBoundedClosed(
        nextCards,
        state.settledOrder,
        state.closedMeta,
        state.closedTurnIds,
        id,
        meta,
        settledRec.turnId,
        p.boundedClosedMax,
      );
      const frames: CanonicalFrame[] = shouldEmit
        ? [
            buildSubagentToolFrame(settledRec, p.cardMode, {
              summary: signal.summary,
              transcript: signal.transcript,
              subagentOverride: meta,
            }),
          ]
        : [];
      return {
        state: {
          cards: bounded.cards,
          settledOrder: bounded.settledOrder,
          closedMeta: bounded.closedMeta,
          closedTurnIds: bounded.closedTurnIds,
          lastTransitionAtMs: atMs,
        },
        frames,
        settledIds: [id],
        debouncedCloseScheduled: false,
        duplicateIgnored: false,
      };
    }
  }
}

export interface SubagentCardKernelControllerOptions {
  readonly clock?: { now: () => number };
  readonly shadow?: ShadowDualRunComparator;
}

export class SubagentCardKernelController {
  private state: SubagentCardKernelState = createInitialSubagentCardState();
  private readonly emitFrame: (frame: CanonicalFrame) => void;
  private readonly clock: { now: () => number };
  private readonly shadow?: ShadowDualRunComparator;

  constructor(
    private readonly profile: SubagentCardKernelProfile = DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE,
    emitOrKernel?: ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void },
    opts?: SubagentCardKernelControllerOptions,
  ) {
    this.emitFrame =
      emitOrKernel === undefined
        ? () => undefined
        : typeof emitOrKernel === 'function'
          ? emitOrKernel
          : (frame) => emitOrKernel.ingest(frame);
    this.clock = opts?.clock ?? { now: () => Date.now() };
    this.shadow = opts?.shadow;
  }

  get currentState(): SubagentCardKernelState {
    return this.state;
  }

  get currentProfile(): SubagentCardKernelProfile {
    return this.profile;
  }

  getCard(toolCallId: string): SubagentCardRecord | undefined {
    return this.state.cards[toolCallId];
  }

  getClosedMeta(toolCallId: string): NonNullable<ToolCallContent['subagent']> | undefined {
    return this.state.closedMeta[toolCallId];
  }

  getTurnId(toolCallId: string): number | undefined {
    const id = this.state.cards[toolCallId]?.turnId ?? this.state.closedTurnIds[toolCallId];
    return id !== undefined && id > 0 ? id : undefined;
  }

  activeCardIds(): string[] {
    const ids: string[] = [];
    for (const [id, rec] of Object.entries(this.state.cards)) {
      if (!isTerminalStatus(rec.status)) ids.push(id);
    }
    return ids;
  }

  submit(signal: SubagentCardKernelSignal): SubagentCardKernelStepResult {
    const res = reduceSubagentCardKernel(this.state, signal, this.profile, this.clock.now());
    this.state = res.state;
    for (const frame of res.frames) {
      if (this.shadow && frame.kind === 'tool.upsert') {
        const { kind, ...rest } = frame;
        this.shadow.recordKernel({ ...rest, type: kind } as EngineEvent);
      }
      this.emitFrame(frame);
    }
    return res;
  }
}
