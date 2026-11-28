/**
 * antigravitySubagentHydration — Antigravity 历史子代理卡片恢复辅助（P0-8）。
 *
 * 从持久化消息快照还原已结清子代理卡的 callId / childIds / wave / 尾部 seq 锚点，
 * 供重启或空闲挂起（suspendAdapter）重建适配器后，再次 send_message 能原地复醒原卡
 * 并在正确波次上推进（不丢失 wave、不新建孤儿卡、不重复回放旧转录）。
 */
import { SWARM_WORKER_PROFILE } from '@shared/swarmRail';
import type { SubagentTranscriptEntry, ToolCallStatus, UnifiedMessage } from '@shared/types';
import type { SubagentCardKernelController, SubagentCardModelSource } from '../ir';
import type {
  AntigravityCallModelMeta,
  SettledSubagentCallProgressMeta,
  SubagentCallProgressMeta,
} from './antigravitySubagentLifecycle';
import type { AntigravitySubagentTailSnapshot } from './antigravitySubagentTranscript';

export interface SubagentReattachFloor {
  seq: number;
  textLen: number;
  outputLen?: number;
  ok?: boolean;
}

function isSingleFloor(
  floor: SubagentReattachFloor | Readonly<Record<string, SubagentReattachFloor>>,
): floor is SubagentReattachFloor {
  return 'seq' in floor && typeof floor.seq === 'number';
}

function floorForEntry(
  entrySeq: number,
  transcriptIds: readonly string[],
  floor: SubagentReattachFloor | Readonly<Record<string, SubagentReattachFloor>>,
): SubagentReattachFloor | undefined {
  if (isSingleFloor(floor)) return floor;
  if (transcriptIds.length === 0) return undefined;
  const ordinal = entrySeq >= 1 ? Math.floor((entrySeq - 1) / 1_000_000) : 0;
  const childId = transcriptIds[ordinal] ?? transcriptIds[0];
  return childId ? floor[childId] : undefined;
}

export function extractTranscriptChildAnchors(
  transcriptIds: readonly string[],
  transcript: readonly SubagentTranscriptEntry[] | undefined,
  prev?: {
    childFloors?: Readonly<Record<string, SubagentReattachFloor>>;
    settledTsBySeq?: Readonly<Record<number, number>>;
  },
): {
  childFloors?: Record<string, SubagentReattachFloor>;
  settledTsBySeq?: Record<number, number>;
} {
  const floors: Record<string, SubagentReattachFloor> = prev?.childFloors ? { ...prev.childFloors } : {};
  const tsBySeq: Record<number, number> = prev?.settledTsBySeq ? { ...prev.settledTsBySeq } : {};
  if (transcript?.length) {
    for (const entry of transcript) {
      if (typeof entry.ts === 'number' && Number.isFinite(entry.ts)) {
        tsBySeq[entry.seq] = entry.ts;
      }
      if (transcriptIds.length === 0) continue;
      const ordinal = entry.seq >= 1 ? Math.floor((entry.seq - 1) / 1_000_000) : 0;
      const childId = transcriptIds[ordinal] ?? transcriptIds[0];
      if (!childId) continue;
      const existing = floors[childId];
      if (!existing || entry.seq >= existing.seq) {
        floors[childId] = {
          seq: entry.seq,
          textLen: entry.text?.length ?? 0,
          ...(entry.output !== undefined ? { outputLen: entry.output.length } : {}),
          ...(entry.ok !== undefined ? { ok: entry.ok } : {}),
        };
      }
    }
  }
  return {
    ...(Object.keys(floors).length > 0 ? { childFloors: floors } : {}),
    ...(Object.keys(tsBySeq).length > 0 ? { settledTsBySeq: tsBySeq } : {}),
  };
}

export function reapplySettledTranscriptTimestamps(
  snap: AntigravitySubagentTailSnapshot | undefined,
  settledTsBySeq: Readonly<Record<number, number>> | undefined,
): AntigravitySubagentTailSnapshot | undefined {
  if (!snap?.transcript?.length || !settledTsBySeq) return snap;
  let changed = false;
  const nextTx = snap.transcript.map((entry) => {
    const prevTs = settledTsBySeq[entry.seq];
    if (prevTs !== undefined && entry.ts !== prevTs) {
      changed = true;
      return { ...entry, ts: prevTs };
    }
    return entry;
  });
  return changed ? { ...snap, transcript: nextTx } : snap;
}

export function buildOrdinalMap(transcriptIds: readonly string[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  transcriptIds.forEach((id, idx) => out.set(id, idx));
  return out;
}

export function buildReactivatedFloorMap(params: {
  childId: string;
  transcriptIds: readonly string[];
  prevSettled?: SettledSubagentCallProgressMeta;
  existingFloor?: SubagentReattachFloor | Readonly<Record<string, SubagentReattachFloor>>;
}): Record<string, SubagentReattachFloor> | undefined {
  const { childId, transcriptIds, prevSettled, existingFloor } = params;
  const baseFloors: Record<string, SubagentReattachFloor> = {
    ...(prevSettled?.childFloors ?? {}),
    ...(existingFloor && !('seq' in existingFloor) ? existingFloor : {}),
  };
  if (!baseFloors[childId] && prevSettled?.lastSeq !== undefined && transcriptIds.length <= 1) {
    baseFloors[childId] = {
      seq: prevSettled.lastSeq,
      textLen: prevSettled.lastTextLen ?? 0,
      ...(prevSettled.lastOutputLen !== undefined ? { outputLen: prevSettled.lastOutputLen } : {}),
      ...(prevSettled.lastOk !== undefined ? { ok: prevSettled.lastOk } : {}),
    };
  }
  return Object.keys(baseFloors).length > 0 ? baseFloors : undefined;
}

export function filterReattachTailSnapshot(
  snap: AntigravitySubagentTailSnapshot,
  meta: AntigravityCallModelMeta & { transcriptIds?: readonly string[] },
  floor: SubagentReattachFloor | Readonly<Record<string, SubagentReattachFloor>>,
): AntigravitySubagentTailSnapshot | undefined {
  const ids = meta.transcriptIds ?? [];
  const freshEntries = snap.transcript?.filter((entry) => {
    const entryFloor = floorForEntry(entry.seq, ids, floor);
    if (!entryFloor) return true;
    return (
      entry.seq > entryFloor.seq ||
      (entry.seq === entryFloor.seq &&
        ((entry.text?.length ?? 0) > entryFloor.textLen ||
          (entry.kind === 'tool_call' &&
            ((entry.output?.length ?? 0) > (entryFloor.outputLen ?? 0) ||
              (entryFloor.ok === undefined && entry.ok !== undefined)))))
    );
  });
  const hasNewModel = Boolean(
    snap.model && snap.model !== meta.model && !meta.modelsUsed?.includes(snap.model),
  );
  if (!freshEntries?.length && !hasNewModel) return undefined;
  return {
    ...(freshEntries?.length
      ? { transcript: freshEntries, ...(snap.line ? { line: snap.line } : {}) }
      : {}),
    ...(snap.model ? { model: snap.model } : {}),
    ...(snap.modelsUsed ? { modelsUsed: snap.modelsUsed } : {}),
  };
}

export function isPartialBatchCount(totalMembers: number | undefined, trackedCount: number): boolean {
  return totalMembers !== undefined && totalMembers > 1 && trackedCount > 0 && trackedCount < totalMembers;
}

export function resolveSettledWindowWakeupGate(params: {
  handled: ReadonlySet<string>;
  childId: string;
  handledKey: string;
  hasTimestamp: boolean;
  wakeupStepIndex?: number;
  prevLastWakeupStepIndex?: number;
  hasUnpairedWakeup?: boolean;
  isCompleted: boolean;
}): { accept: boolean; clearTimestampless: boolean } {
  const {
    handled,
    childId,
    handledKey,
    hasTimestamp,
    wakeupStepIndex,
    prevLastWakeupStepIndex,
    hasUnpairedWakeup = true,
    isCompleted,
  } = params;
  if (hasTimestamp && handled.has(handledKey)) {
    return { accept: false, clearTimestampless: false };
  }
  const advancing =
    hasUnpairedWakeup &&
    wakeupStepIndex !== undefined &&
    (prevLastWakeupStepIndex === undefined || wakeupStepIndex > prevLastWakeupStepIndex);
  if (!advancing) {
    if (handled.has(handledKey) || (isCompleted && handled.has(childId))) {
      return { accept: false, clearTimestampless: false };
    }
    return { accept: true, clearTimestampless: false };
  }
  if (isCompleted && handled.has(childId)) {
    return { accept: false, clearTimestampless: false };
  }
  return { accept: true, clearTimestampless: true };
}

export function settleFailedSubagentsInKernel(
  cardKernel: SubagentCardKernelController,
  calls: readonly { callId: string }[],
  prevCallMeta: ReadonlyMap<string, SubagentCallProgressMeta>,
  errorMessage: string | undefined,
): void {
  for (const call of calls) {
    const ownerTurnId = prevCallMeta.get(call.callId)?.turnId ?? cardKernel.getTurnId(call.callId);
    cardKernel.submit({
      kind: 'subagent.signal',
      phase: 'settled',
      toolCallId: call.callId,
      ...(ownerTurnId !== undefined ? { turnId: ownerTurnId } : {}),
      status: 'failed',
      immediate: true,
      ...(errorMessage !== undefined ? { summary: errorMessage } : {}),
      isBackground: false,
      emitFrame: false,
    });
  }
}

export interface HydratedAntigravitySubagentCard {
  callId: string;
  turnId: number;
  title: string;
  rawInput: Record<string, unknown>;
  transcriptIds: string[];
  isSwarm: boolean;
  status: ToolCallStatus;
  wave: number;
  agentType?: string;
  model?: string;
  modelSource?: SubagentCardModelSource;
  modelsUsed?: string[];
  stats?: {
    totalTokens?: number;
    totalDurationMs?: number;
    totalToolUseCount?: number;
  };
  lastSeq?: number;
  lastTextLen?: number;
  lastOutputLen?: number;
  lastOk?: boolean;
  childFloors?: Record<string, SubagentReattachFloor>;
  settledTsBySeq?: Record<number, number>;
}

const MAX_HYDRATED_CARDS = 128;

export function extractHydratedAntigravitySubagents(
  messages: readonly UnifiedMessage[],
): HydratedAntigravitySubagentCard[] {
  const out: HydratedAntigravitySubagentCard[] = [];
  for (const msg of messages) {
    if (msg.kind !== 'tool_call') continue;
    const sub = msg.content?.subagent;
    const transcriptIds = sub?.transcriptIds?.filter((id) => typeof id === 'string' && id.trim().length > 0);
    if (!transcriptIds || transcriptIds.length === 0) continue;

    const taskPrompt =
      msg.content?.taskPrompt?.trim() ||
      msg.title?.trim() ||
      sub?.name?.trim() ||
      transcriptIds[0];
    const agentType = sub?.agentType?.trim() || undefined;
    const rawInput: Record<string, unknown> = {
      ...(taskPrompt ? { Prompt: taskPrompt } : {}),
      ...(agentType ? { TypeName: agentType } : {}),
      ...(msg.toolName ? { toolName: msg.toolName } : {}),
    };
    const isSwarm =
      agentType === SWARM_WORKER_PROFILE ||
      msg.toolName?.trim().toLowerCase() === 'swarm';
    const lastEntry = msg.content?.progress?.transcript?.at(-1);
    const anchors = extractTranscriptChildAnchors(transcriptIds, msg.content?.progress?.transcript);

    out.push({
      callId: msg.toolCallId,
      turnId: msg.turnId,
      title: msg.title ?? '',
      rawInput,
      transcriptIds: [...transcriptIds],
      isSwarm,
      status: msg.status,
      wave: sub?.wave ?? 1,
      ...(agentType ? { agentType } : {}),
      ...(sub?.model
        ? {
            model: sub.model,
            ...(sub.modelSource ? { modelSource: sub.modelSource } : {}),
          }
        : {}),
      ...(sub?.modelsUsed?.length ? { modelsUsed: [...sub.modelsUsed] } : {}),
      ...(sub?.stats ? { stats: { ...sub.stats } } : {}),
      ...(lastEntry
        ? {
            lastSeq: lastEntry.seq,
            lastTextLen: lastEntry.text?.length ?? 0,
            ...(lastEntry.output !== undefined ? { lastOutputLen: lastEntry.output.length } : {}),
            ...(lastEntry.ok !== undefined ? { lastOk: lastEntry.ok } : {}),
          }
        : {}),
      ...(anchors.childFloors ? { childFloors: anchors.childFloors } : {}),
      ...(anchors.settledTsBySeq ? { settledTsBySeq: anchors.settledTsBySeq } : {}),
    });
  }
  return out.length > MAX_HYDRATED_CARDS ? out.slice(out.length - MAX_HYDRATED_CARDS) : out;
}

export function buildHydratedSettledMeta(
  card: HydratedAntigravitySubagentCard,
): SettledSubagentCallProgressMeta {
  // msg.turnId 为前进程持久化全局回合号，不能直接作为新适配器局部 turnId 传入 withSessionTurnId 二次加基。
  return {
    title: card.title,
    rawInput: card.rawInput,
    transcriptIds: [...card.transcriptIds],
    ...(card.model
      ? {
          model: card.model,
          modelSource: card.modelSource ?? 'engine',
        }
      : {}),
    ...(card.modelsUsed ? { modelsUsed: [...card.modelsUsed] } : {}),
    ...(card.stats ? { stats: { ...card.stats } } : {}),
    ...(card.lastSeq !== undefined ? { lastSeq: card.lastSeq } : {}),
    ...(card.lastTextLen !== undefined ? { lastTextLen: card.lastTextLen } : {}),
    ...(card.lastOutputLen !== undefined ? { lastOutputLen: card.lastOutputLen } : {}),
    ...(card.lastOk !== undefined ? { lastOk: card.lastOk } : {}),
    ...(card.childFloors ? { childFloors: card.childFloors } : {}),
    ...(card.settledTsBySeq ? { settledTsBySeq: card.settledTsBySeq } : {}),
  };
}

export function hydrateCardInKernel(
  cardKernel: SubagentCardKernelController,
  card: HydratedAntigravitySubagentCard,
): void {
  const status =
    card.status === 'completed' || card.status === 'failed' || card.status === 'canceled'
      ? card.status
      : 'in_progress';
  // 置 0 让内核在新适配器进程里保持未绑定局部回合号，待真实复醒时再绑定到当前适配器局部回合或哨兵 0。
  cardKernel.submit({
    kind: 'subagent.signal',
    phase: 'settled',
    toolCallId: card.callId,
    turnId: 0,
    title: card.title,
    status,
    isBackground: false,
    transcriptIds: [...card.transcriptIds],
    ...(card.agentType ? { agentType: card.agentType } : {}),
    ...(card.model
      ? {
          model: card.model,
          modelSource: card.modelSource ?? 'engine',
        }
      : {}),
    ...(card.modelsUsed ? { modelsUsed: [...card.modelsUsed] } : {}),
    ...(card.stats ? { stats: { ...card.stats } } : {}),
    ...(card.wave > 1 ? { wave: card.wave } : {}),
    immediate: true,
    emitFrame: false,
  });
}
