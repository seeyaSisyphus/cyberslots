import type { EngineId, UsageModelSegment } from '@shared/types';

/** 在途检查点对比指纹：值完全未变时跳过写盘，避免 30s 巡检无效 IO。 */
export interface InFlightCheckpointSig {
  calls: number;
  input: number;
  output: number;
  cached: number;
  contextUsed?: number;
  genMs?: number;
  untimedOutputTokens?: number;
  toolCalls?: number;
  byModelSig?: string;
}

export interface InFlightTurnSlot {
  turnId: number;
  rawTurnId?: number;
  adapterEpoch?: number;
  engine: EngineId;
  model: string;
  startedAt?: number;
  lastWritten?: InFlightCheckpointSig;
}

/** 构造检查点增量对比指纹（全字段覆盖，防止只增 contextUsed/genMs/untimedOutputTokens/toolCalls 时漏写）。 */
export function buildCheckpointSig(snap: {
  apiCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  contextUsed?: number;
  mainGenMs?: number;
  subagentGenMs?: number;
  untimedOutputTokens?: number;
  toolCalls?: number;
  byModel?: UsageModelSegment[];
}): InFlightCheckpointSig {
  const genMs = (snap.mainGenMs ?? 0) + (snap.subagentGenMs ?? 0);
  const untimedOutputTokens = snap.untimedOutputTokens ?? 0;
  return {
    calls: snap.apiCalls,
    input: snap.inputTokens,
    output: snap.outputTokens,
    cached: snap.cachedInputTokens,
    ...(snap.contextUsed !== undefined ? { contextUsed: snap.contextUsed } : {}),
    ...(genMs > 0 ? { genMs } : {}),
    ...(untimedOutputTokens > 0 ? { untimedOutputTokens } : {}),
    ...(snap.toolCalls !== undefined ? { toolCalls: snap.toolCalls } : {}),
    ...(snap.byModel?.length ? { byModelSig: JSON.stringify(snap.byModel) } : {}),
  };
}

export function sameCheckpointSig(
  a: InFlightCheckpointSig | undefined,
  b: InFlightCheckpointSig,
): boolean {
  return (
    a !== undefined &&
    a.calls === b.calls &&
    a.input === b.input &&
    a.output === b.output &&
    a.cached === b.cached &&
    a.contextUsed === b.contextUsed &&
    a.genMs === b.genMs &&
    a.untimedOutputTokens === b.untimedOutputTokens &&
    a.toolCalls === b.toolCalls &&
    a.byModelSig === b.byModelSig
  );
}

/** 多槽在途回合台账（sessionId → Map<sessionTurnId, InFlightTurnSlot>）。
 *  同时兼容单槽 Map 的读取与测试注入表面，防止并行回合（queue/cron/steer）或
 *  跨 adapter 换代后互相覆盖或误删仍在跑的相邻回合槽位。 */
export class InFlightTurnTracker {
  private readonly sessions = new Map<string, Map<number, InFlightTurnSlot>>();

  upsertSlot(sessionId: string, slot: InFlightTurnSlot): void {
    let inner = this.sessions.get(sessionId);
    if (!inner) {
      inner = new Map<number, InFlightTurnSlot>();
      this.sessions.set(sessionId, inner);
    }
    inner.set(slot.turnId, slot);
  }

  getSlot(sessionId: string, turnId: number): InFlightTurnSlot | undefined {
    return this.sessions.get(sessionId)?.get(turnId);
  }

  deleteSlot(sessionId: string, turnId: number): boolean {
    const inner = this.sessions.get(sessionId);
    if (!inner) return false;
    const removed = inner.delete(turnId);
    if (inner.size === 0) this.sessions.delete(sessionId);
    return removed;
  }

  slotsFor(sessionId: string): InFlightTurnSlot[] {
    const inner = this.sessions.get(sessionId);
    if (!inner || inner.size === 0) return [];
    return [...inner.values()].sort((a, b) => a.turnId - b.turnId);
  }

  prunePriorEpochs(sessionId: string, minEpoch: number): void {
    const inner = this.sessions.get(sessionId);
    if (!inner) return;
    for (const [tid, slot] of inner) {
      if (slot.adapterEpoch !== undefined && slot.adapterEpoch < minEpoch) {
        inner.delete(tid);
      }
    }
    if (inner.size === 0) this.sessions.delete(sessionId);
  }

  /** Map-compatible: 登记该会话的一条在途回合槽（按 slot.turnId 入槽，不覆盖同会话其它 turnId）。 */
  set(sessionId: string, slot: InFlightTurnSlot): this {
    this.upsertSlot(sessionId, slot);
    return this;
  }

  /** Map-compatible: 取该会话当前最高 turnId 的在途槽。 */
  get(sessionId: string): InFlightTurnSlot | undefined {
    const slots = this.slotsFor(sessionId);
    return slots.length > 0 ? slots[slots.length - 1] : undefined;
  }

  has(sessionId: string): boolean {
    const inner = this.sessions.get(sessionId);
    return inner !== undefined && inner.size > 0;
  }

  delete(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  clear(): void {
    this.sessions.clear();
  }

  get size(): number {
    let total = 0;
    for (const inner of this.sessions.values()) total += inner.size;
    return total;
  }

  *[Symbol.iterator](): IterableIterator<[string, InFlightTurnSlot]> {
    for (const [sessionId, inner] of this.sessions) {
      const sorted = [...inner.values()].sort((a, b) => a.turnId - b.turnId);
      for (const slot of sorted) yield [sessionId, slot];
    }
  }
}

export type InFlightTurnStore = InFlightTurnTracker | Map<string, InFlightTurnSlot>;

export function upsertTurnSlot(store: InFlightTurnStore, sessionId: string, slot: InFlightTurnSlot): void {
  if (store instanceof InFlightTurnTracker) {
    store.upsertSlot(sessionId, slot);
    return;
  }
  store.set(sessionId, slot);
}

export function getTurnSlot(store: InFlightTurnStore, sessionId: string, turnId: number): InFlightTurnSlot | undefined {
  if (store instanceof InFlightTurnTracker) {
    return store.getSlot(sessionId, turnId);
  }
  const slot = store.get(sessionId);
  return slot && slot.turnId === turnId ? slot : undefined;
}

export function deleteTurnSlot(store: InFlightTurnStore, sessionId: string, turnId: number): boolean {
  if (store instanceof InFlightTurnTracker) {
    return store.deleteSlot(sessionId, turnId);
  }
  const slot = store.get(sessionId);
  if (!slot || slot.turnId !== turnId) return false;
  return store.delete(sessionId);
}

export function listTurnSlots(store: InFlightTurnStore, sessionId: string): InFlightTurnSlot[] {
  if (store instanceof InFlightTurnTracker) {
    return store.slotsFor(sessionId);
  }
  const slot = store.get(sessionId);
  return slot ? [slot] : [];
}

export function pruneTurnSlotsBeforeEpoch(store: InFlightTurnStore, sessionId: string, minEpoch: number): void {
  if (store instanceof InFlightTurnTracker) {
    store.prunePriorEpochs(sessionId, minEpoch);
    return;
  }
  const slot = store.get(sessionId);
  if (slot && slot.adapterEpoch !== undefined && slot.adapterEpoch < minEpoch) {
    store.delete(sessionId);
  }
}
