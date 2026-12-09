/**
 * OutboxIpcTestDouble — shared Contract 204 test double modeling Main's
 * `OutboxStore` + `SessionQueueCoordinator` + `CyberSlotsApi` outbox IPC boundary.
 *
 * Design notes:
 * - Self-contained pure TypeScript (imports only `@shared/*` and `vitest`), so
 *   both `tsconfig.web.json` (jsdom renderer tests) and Vitest node tests compile cleanly.
 * - Faithful 1:1 behavior with `OutboxStore` + `SessionQueueCoordinator`:
 *   deduplication, steering protection on remove/move, synchronous pre-RPC
 *   `steering: true, steerAcked: false` snapshot push, `userStopLatch` on
 *   `userStopped || cancelled || interrupted`, anti-double-dispatch `armed` gate,
 *   and `consumeById` only on prompt acceptance.
 * - Verified for IPC surface parity & behavioral equivalence by
 *   `test/helpers/outboxIpcTestDouble.conformance.test.ts`.
 */

import { vi, type Mock } from 'vitest';

import type {
  CyberSlotsApi,
  OutboxEnqueueRequest,
  OutboxMutationResult,
  QueueSteerOutcome,
} from '@shared/ipc';
import { serializeSelections } from '@shared/selectionChips';
import { sanitizeWebDebugCard } from '@shared/webDebugCard';
import {
  sanitizeXAgentDispatch,
  XAGENT_DISPATCH_UNAVAILABLE,
  XAgentDispatchUnavailableError,
  type XAgentDispatchSpec,
} from '@shared/xagentDispatch';
import {
  promptOriginForQueuedMessage,
  type ChatSelection,
  type EngineEvent,
  type EngineId,
  type PromptDeliveryResult,
  type PromptOrigin,
  type QueuedMessage,
  type SessionStatus,
  type SteerCancelResult,
  type WebDebugCard,
} from '@shared/types';

export type OutboxMoveDirection = 'up' | 'down' | number;

export interface OutboxDoubleGateState {
  exists?: boolean;
  engine?: EngineId;
  status?: SessionStatus;
  modelId?: string;
  archived?: boolean;
  starting?: boolean;
  isDispatching?: boolean;
  isUndoing?: boolean;
  isClosing?: boolean;
  isCancelling?: boolean;
  isHandovering?: boolean;
  worktreeBlocking?: boolean;
  hasActiveTurnRetry?: boolean;
  activeRetryId?: string;
  bgAlive?: number;
  bgPending?: number;
}

export interface OutboxIpcTestDoubleOptions {
  maxPerSession?: number;
  dispatchDelayMs?: number;
  defaultSessionExists?: boolean;
  readSessionGate?: (sessionId: string) => OutboxDoubleGateState | undefined;
  prompt?: (
    sessionId: string,
    text: string,
    attachments?: string[],
    effort?: string,
    userMessageId?: string,
    origin?: PromptOrigin,
    userMsgExtras?: { selections?: ChatSelection[]; webDebugCard?: WebDebugCard; displayText?: string; xagentDispatch?: XAgentDispatchSpec },
    ack?: 'dispatch',
    skipAccountRecoveryWait?: boolean,
    commandId?: string,
    onAccepted?: () => void,
  ) => Promise<PromptDeliveryResult>;
  setModel?: (sessionId: string, modelId: string) => Promise<void>;
  steer?: (
    sessionId: string,
    text: string,
    attachments?: string[],
    messageId?: string,
    displayText?: string,
    selections?: ChatSelection[],
    xagentDispatch?: XAgentDispatchSpec,
    commandId?: string,
    webDebugCard?: WebDebugCard,
  ) => Promise<boolean>;
  cancelSteer?: (sessionId: string, messageId: string) => Promise<SteerCancelResult>;
  setGoal?: (
    sessionId: string,
    objective: string,
    attachments?: string[],
    userMessageId?: string,
    commandId?: string,
    onAccepted?: () => void,
    extras?: { selections?: ChatSelection[]; displayText?: string },
  ) => Promise<void>;
  onQueueConsumed?: (sessionId: string, item: QueuedMessage) => void;
  onQueueDispatchError?: (sessionId: string, item: QueuedMessage, error: unknown) => void;
  now?: () => number;
  newId?: () => string;
}

export type OutboxDoubleApiSurface = Pick<
  CyberSlotsApi,
  | 'mainOwnedOutbox'
  | 'outboxLoad'
  | 'outboxSave'
  | 'outboxEnqueue'
  | 'outboxRemove'
  | 'outboxMove'
  | 'outboxSteer'
  | 'outboxCancelSteer'
  | 'onOutboxSnapshot'
  | 'onOutboxDispatchNotice'
  | 'remoteQueueSync'
  | 'remoteQueueConsumed'
>;

function cloneSelections(selections: ChatSelection[] | undefined): ChatSelection[] | undefined {
  return selections?.length ? selections.map((s) => ({ ...s })) : undefined;
}

function cloneItem(m: QueuedMessage): QueuedMessage {
  const copy: QueuedMessage = {
    id: m.id,
    text: m.text,
  };
  if (m.attachments?.length) copy.attachments = [...m.attachments];
  if (m.selections?.length) copy.selections = cloneSelections(m.selections);
  const webDebugCard = sanitizeWebDebugCard(m.webDebugCard);
  if (webDebugCard) copy.webDebugCard = webDebugCard;
  const xagentDispatch = sanitizeXAgentDispatch(m.xagentDispatch);
  if (xagentDispatch) copy.xagentDispatch = xagentDispatch;
  if (m.steering !== undefined) copy.steering = m.steering;
  if (m.steerAcked !== undefined) copy.steerAcked = m.steerAcked;
  if (m.source !== undefined) copy.source = m.source;
  if (m.unattendedAuto !== undefined) copy.unattendedAuto = m.unattendedAuto;
  if (m.goal !== undefined) copy.goal = m.goal;
  if (m.cronTaskName !== undefined) copy.cronTaskName = m.cronTaskName;
  if (m.modelId !== undefined) copy.modelId = m.modelId;
  if (m.effort !== undefined) copy.effort = m.effort;
  if (m.commandId !== undefined) copy.commandId = m.commandId;
  if (m.createdAt !== undefined) copy.createdAt = m.createdAt;
  return copy;
}

function defaultNewId(seqRef: { n: number }): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  seqRef.n += 1;
  return `outbox-double-id-${seqRef.n}`;
}

export class OutboxIpcTestDouble {
  private readonly queues = new Map<string, QueuedMessage[]>();
  private readonly listeners = new Set<(sessionId: string, items: QueuedMessage[]) => void>();
  private readonly gates = new Map<string, OutboxDoubleGateState>();
  private readonly userStopLatch = new Set<string>();
  private readonly errorHoldLatch = new Set<string>();
  private readonly pendingResumeHeldQueue = new Set<string>();
  private readonly queueDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queueDispatchArmed = new Set<string>();
  private readonly dispatchEpoch = new Map<string, number>();

  private readonly maxPerSession: number;
  private readonly dispatchDelayMs: number;
  private readonly defaultSessionExists: boolean;
  private readonly readSessionGate?: (sessionId: string) => OutboxDoubleGateState | undefined;
  private readonly now: () => number;
  private readonly newIdFn: () => string;
  private readonly onQueueConsumedCb?: (sessionId: string, item: QueuedMessage) => void;
  private readonly onQueueDispatchErrorCb?: (sessionId: string, item: QueuedMessage, error: unknown) => void;
  private shuttingDown = false;

  readonly promptMock: Mock;
  readonly setModelMock?: Mock;
  readonly steerMock: Mock;
  readonly cancelSteerMock: Mock;
  readonly setGoalMock: Mock;

  readonly api: OutboxDoubleApiSurface & {
    outboxLoad: Mock;
    outboxSave: Mock;
    outboxEnqueue: Mock;
    outboxRemove: Mock;
    outboxMove: Mock;
    outboxSteer: Mock;
    outboxCancelSteer: Mock;
    onOutboxSnapshot: Mock;
    remoteQueueSync: Mock;
    remoteQueueConsumed: Mock;
  };

  constructor(opts: OutboxIpcTestDoubleOptions = {}) {
    const idSeq = { n: 0 };
    this.maxPerSession = opts.maxPerSession ?? 200;
    this.dispatchDelayMs = opts.dispatchDelayMs ?? 500;
    this.defaultSessionExists = opts.defaultSessionExists ?? true;
    this.readSessionGate = opts.readSessionGate;
    this.now = opts.now ?? (() => Date.now());
    this.newIdFn = opts.newId ?? (() => defaultNewId(idSeq));
    this.onQueueConsumedCb = opts.onQueueConsumed;
    this.onQueueDispatchErrorCb = opts.onQueueDispatchError;
    if (opts.setModel) {
      this.setModelMock = vi.fn(opts.setModel);
    }

    this.promptMock = vi.fn(
      opts.prompt ??
        (async (
          _sessionId,
          _text,
          _attachments,
          _effort,
          _userMessageId,
          _origin,
          _extras,
          _ack,
          _skip,
          _commandId,
          onAccepted,
        ): Promise<PromptDeliveryResult> => {
          onAccepted?.();
          return { delivered: true };
        }),
    );
    this.steerMock = vi.fn(opts.steer ?? (async (): Promise<boolean> => true));
    this.cancelSteerMock = vi.fn(opts.cancelSteer ?? (async (): Promise<SteerCancelResult> => 'cancelled'));
    this.setGoalMock = vi.fn(
      opts.setGoal ??
        (async (_sessionId, _obj, _atts, _uid, _cmdId, onAccepted): Promise<void> => {
          onAccepted?.();
        }),
    );

    this.api = {
      mainOwnedOutbox: true,
      outboxLoad: vi.fn(async () => this.snapshot()),
      outboxSave: vi.fn(async () => undefined),
      outboxEnqueue: vi.fn(async (req: OutboxEnqueueRequest) => this.enqueue(req)),
      outboxRemove: vi.fn(async (sessionId: string, itemId: string) => this.remove(sessionId, itemId)),
      outboxMove: vi.fn(async (sessionId: string, itemId: string, direction: OutboxMoveDirection) =>
        this.move(sessionId, itemId, direction),
      ),
      outboxSteer: vi.fn(async (sessionId: string, itemId: string) => this.steerQueued(sessionId, itemId)),
      outboxCancelSteer: vi.fn(async (sessionId: string, itemId: string) => this.cancelSteerQueued(sessionId, itemId)),
      onOutboxSnapshot: vi.fn((listener: (sessionId: string, items: QueuedMessage[]) => void) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      }),
      onOutboxDispatchNotice: vi.fn(() => () => undefined),
      remoteQueueSync: vi.fn(),
      remoteQueueConsumed: vi.fn(),
    };
  }

  /** Build a `window.cyberslots`-compatible Proxy merging the double's IPC surface with optional overrides. */
  createWindowBridge(overrides: Record<string, unknown> = {}): CyberSlotsApi {
    const merged: Record<string, unknown> = {
      ...this.api,
      sessionSteer: this.steerMock,
      sessionCancelSteer: this.cancelSteerMock,
      sessionPrompt: this.promptMock,
      ...overrides,
    };
    return new Proxy(merged, {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        return prop.startsWith('on') ? () => () => undefined : async () => undefined;
      },
    }) as unknown as CyberSlotsApi;
  }

  /** Assign `window.cyberslots` for jsdom renderer tests without replacing the jsdom Window object. */
  installOnWindow(overrides: Record<string, unknown> = {}): CyberSlotsApi {
    const bridge = this.createWindowBridge(overrides);
    if (typeof window !== 'undefined') {
      (window as unknown as { cyberslots: CyberSlotsApi }).cyberslots = bridge;
    } else {
      (globalThis as unknown as { window: { cyberslots: CyberSlotsApi } }).window = { cyberslots: bridge };
    }
    return bridge;
  }

  seed(sessionId: string, items: QueuedMessage[], emitSnapshot = false): void {
    const normalized = items.map(cloneItem);
    if (normalized.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, normalized);
    if (emitSnapshot) this.notify(sessionId, normalized);
  }

  setSessionGate(sessionId: string, patch: OutboxDoubleGateState): void {
    const prev = this.gates.get(sessionId) ?? {};
    this.gates.set(sessionId, { ...prev, ...patch });
  }

  setShuttingDown(value: boolean): void {
    this.shuttingDown = value;
  }

  get(sessionId: string): QueuedMessage[] {
    return (this.queues.get(sessionId) ?? []).map(cloneItem);
  }

  getQueue(sessionId: string): QueuedMessage[] {
    return this.get(sessionId);
  }

  snapshot(): Record<string, QueuedMessage[]> {
    const out: Record<string, QueuedMessage[]> = {};
    for (const [sessionId, list] of this.queues) {
      if (list.length > 0) out[sessionId] = list.map(cloneItem);
    }
    return out;
  }

  pushSnapshot(sessionId: string, items?: QueuedMessage[]): void {
    if (items !== undefined) {
      this.seed(sessionId, items, true);
      return;
    }
    this.notify(sessionId, this.queues.get(sessionId) ?? []);
  }

  enqueue(input: OutboxEnqueueRequest & { modelId?: string; effort?: string }): OutboxMutationResult {
    const list = this.queues.get(input.sessionId) ?? [];
    const dedupKey = input.id ?? input.clientId;
    const candidateCommandId = input.commandId?.trim() || this.newIdFn();
    if (dedupKey) {
      const existing = list.find((m) => m.id === dedupKey || (input.clientId !== undefined && m.id === input.clientId));
      if (existing) {
        return {
          sessionId: input.sessionId,
          items: list.map(cloneItem),
          enqueued: cloneItem(existing),
          commandId: existing.commandId ?? candidateCommandId,
        };
      }
    }
    if (list.length >= this.maxPerSession) {
      throw new Error(`Queue limit reached (${this.maxPerSession} messages)`);
    }
    const item: QueuedMessage = {
      id: input.id ?? input.clientId ?? this.newIdFn(),
      text: input.text,
      commandId: candidateCommandId,
      createdAt: this.now(),
    };
    if (input.attachments?.length) item.attachments = [...input.attachments];
    if (input.selections?.length) item.selections = cloneSelections(input.selections);
    const webDebugCard = sanitizeWebDebugCard(input.webDebugCard);
    if (webDebugCard) item.webDebugCard = webDebugCard;
    const xagentDispatch = sanitizeXAgentDispatch(input.xagentDispatch);
    if (xagentDispatch) item.xagentDispatch = xagentDispatch;
    if (input.source) item.source = input.source;
    if (typeof input.unattendedAuto === 'boolean') item.unattendedAuto = input.unattendedAuto;
    if (input.goal) item.goal = true;
    if (input.cronTaskName) item.cronTaskName = input.cronTaskName;
    const modelId = input.modelId?.trim();
    if (modelId) item.modelId = modelId;
    const effort = input.effort?.trim();
    if (effort) item.effort = effort;

    const next = [...list, item];
    this.queues.set(input.sessionId, next);
    this.notify(input.sessionId, next);
    const queuedOrigin = promptOriginForQueuedMessage(item);
    const wantsResume = input.resumeHeldQueue === true && queuedOrigin === 'user';
    if (wantsResume) {
      this.pendingResumeHeldQueue.add(input.sessionId);
    }
    this.tryDispatchNext(input.sessionId, { noRetry: !wantsResume });
    return {
      sessionId: input.sessionId,
      items: next.map(cloneItem),
      enqueued: cloneItem(item),
      commandId: candidateCommandId,
    };
  }

  enqueueCron(
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    taskName: string,
    opts?: { modelId?: string; effort?: string; manual?: boolean },
  ): string {
    const id = this.newIdFn();
    const commandId = this.newIdFn();
    const res = this.enqueue({
      sessionId,
      id,
      text,
      attachments,
      source: 'cron',
      unattendedAuto: opts?.manual !== true,
      cronTaskName: taskName,
      ...(opts?.modelId ? { modelId: opts.modelId } : {}),
      ...(opts?.effort ? { effort: opts.effort } : {}),
      commandId,
    });
    return res.commandId ?? commandId;
  }

  async enqueueRemote(
    sessionId: string,
    text: string,
    attachments?: string[],
    clientId?: string,
    goal?: boolean,
    extras: { selections?: ChatSelection[]; xagentDispatch?: XAgentDispatchSpec } = {},
  ): Promise<boolean> {
    this.enqueue({
      sessionId,
      id: clientId,
      clientId,
      text,
      attachments,
      selections: extras.selections?.length ? extras.selections : undefined,
      xagentDispatch: extras.xagentDispatch,
      goal: goal || undefined,
    });
    return true;
  }

  remove(sessionId: string, itemId: string): OutboxMutationResult {
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return { sessionId, items: [], removed: undefined };
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0) return { sessionId, items: list.map(cloneItem), removed: undefined };
    const target = list[idx]!;
    if (target.steering) {
      return {
        sessionId,
        items: list.map(cloneItem),
        error: 'Cannot remove an item while steering is active',
      };
    }
    const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
    if (next.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, next);
    this.notify(sessionId, next);
    return { sessionId, items: next.map(cloneItem), removed: cloneItem(target) };
  }

  async removeRemoteQueued(sessionId: string, itemId: string): Promise<boolean> {
    const res = this.remove(sessionId, itemId);
    if (res.error) throw new Error(res.error);
    if (res.removed) this.tryDispatchNext(sessionId, { noRetry: true });
    return true;
  }

  move(sessionId: string, itemId: string, direction: OutboxMoveDirection): OutboxMutationResult {
    const list = this.queues.get(sessionId);
    if (!list || list.length <= 1) {
      return { sessionId, items: (list ?? []).map(cloneItem) };
    }
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0 || list[idx]!.steering) {
      return { sessionId, items: list.map(cloneItem) };
    }

    let rawTarget: number;
    if (direction === 'up') rawTarget = idx - 1;
    else if (direction === 'down') rawTarget = idx + 1;
    else if (typeof direction === 'number' && Number.isFinite(direction)) rawTarget = Math.trunc(direction);
    else return { sessionId, items: list.map(cloneItem) };

    if (rawTarget < 0 || rawTarget >= list.length || rawTarget === idx) {
      return { sessionId, items: list.map(cloneItem) };
    }

    const firstNonSteering = list.findIndex((m) => !m.steering);
    const minIdx = firstNonSteering < 0 ? list.length - 1 : firstNonSteering;
    const clampedTarget = Math.max(minIdx, Math.min(list.length - 1, rawTarget));
    if (clampedTarget === idx) {
      return { sessionId, items: list.map(cloneItem) };
    }

    const next = [...list];
    const [movedItem] = next.splice(idx, 1);
    next.splice(clampedTarget, 0, movedItem!);
    this.queues.set(sessionId, next);
    this.notify(sessionId, next);
    return { sessionId, items: next.map(cloneItem) };
  }

  async moveRemoteQueued(sessionId: string, itemId: string, to: number): Promise<boolean> {
    const target = this.get(sessionId).find((m) => m.id === itemId);
    if (!target || target.steering) {
      throw new Error('queued item not found or currently steering');
    }
    this.move(sessionId, itemId, to);
    this.tryDispatchNext(sessionId, { noRetry: true });
    return true;
  }

  async steerQueued(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    const gate = this.resolveGate(sessionId);
    const list = this.get(sessionId);
    if (!gate.exists || gate.archived) {
      return {
        sessionId,
        items: list,
        outcome: 'rejected',
        error: 'Archived session cannot send or steer queued items',
      };
    }
    const item = list.find((m) => m.id === itemId);
    if (!item) {
      return { sessionId, items: list, outcome: 'not-found' };
    }
    if (item.steering) {
      return {
        sessionId,
        items: list,
        outcome: 'rejected',
        error: 'Queued item is already steering',
      };
    }

    const busy =
      gate.status === 'running' ||
      gate.status === 'awaiting' ||
      gate.starting === true ||
      gate.isDispatching === true;

    if (!busy) {
      this.userStopLatch.delete(sessionId);
      try {
        if (item.goal) {
          const engineGoal = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
          const goalExtras = item.selections?.length ? { selections: item.selections, displayText: item.text } : undefined;
          await this.setGoalMock(sessionId, engineGoal, item.attachments, item.id, item.commandId, undefined, goalExtras);
        } else {
          const origin: PromptOrigin = promptOriginForQueuedMessage(item);
          const engineText = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
          if (item.modelId && this.setModelMock && gate.modelId !== item.modelId) {
            await this.setModelMock(sessionId, item.modelId);
          }
          const delivery = (await this.promptMock(
            sessionId,
            engineText,
            item.attachments,
            item.effort,
            item.id,
            origin,
            {
              ...(item.selections?.length ? { selections: item.selections } : {}),
              ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}),
              ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
              displayText: item.text,
            },
            'dispatch',
            false,
            item.commandId,
          )) as PromptDeliveryResult | undefined;
          const ok = delivery?.delivered === true || (delivery?.persisted === true && delivery?.rolledBack === false);
          if (!ok) {
            return {
              sessionId,
              items: this.get(sessionId),
              outcome: 'rejected',
              error: 'Dispatch aborted before reaching engine',
            };
          }
        }
      } catch (err) {
        return {
          sessionId,
          items: this.get(sessionId),
          outcome: 'rejected',
          error: err instanceof Error ? err.message : String(err),
        };
      }
      const consumed = this.consumeById(sessionId, itemId);
      return {
        sessionId,
        items: consumed.items,
        removed: consumed.removed,
        outcome: 'dispatched' as QueueSteerOutcome,
        commandId: item.commandId,
      };
    }

    this.setSteering(sessionId, itemId, true, false);
    let ok = false;
    try {
      const engineText = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
      ok = Boolean(
        await this.steerMock(
          sessionId,
          engineText,
          item.attachments,
          item.id,
          item.text,
          item.selections,
          item.xagentDispatch,
          item.commandId,
          item.webDebugCard,
        ),
      );
    } catch {
      ok = false;
    }

    if (ok) {
      const current = this.get(sessionId).find((m) => m.id === itemId);
      const items = current?.steering ? this.setSteering(sessionId, itemId, true, true).items : this.get(sessionId);
      return {
        sessionId,
        items,
        outcome: 'steered',
        commandId: item.commandId,
      };
    }

    const updated = this.setSteering(sessionId, itemId, false);
    if (this.userStopLatch.has(sessionId) || this.resolveGate(sessionId).isCancelling === true) {
      return {
        sessionId,
        items: updated.items,
        outcome: 'rejected',
        commandId: item.commandId,
      };
    }
    const beforeMove = this.get(sessionId);
    const movedRes = this.move(sessionId, itemId, 0);
    const moved = movedRes.items.some((m, i) => beforeMove[i]?.id !== m.id);
    return {
      sessionId,
      items: movedRes.items,
      outcome: 'rejected',
      fallbackToQueue: moved ? 'moved' : 'head',
      commandId: item.commandId,
    };
  }

  async cancelSteerQueued(sessionId: string, itemId: string): Promise<OutboxMutationResult> {
    const list = this.get(sessionId);
    const item = list.find((m) => m.id === itemId);
    if (!item) {
      return {
        sessionId,
        items: list,
        outcome: 'not-found',
        cancelResult: 'unknown',
      };
    }
    let cancelResult: SteerCancelResult;
    try {
      cancelResult = (await this.cancelSteerMock(sessionId, itemId)) as SteerCancelResult;
    } catch (err) {
      return {
        sessionId,
        items: this.get(sessionId),
        cancelResult: 'unknown',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (cancelResult === 'cancelled') {
      const updated = this.setSteering(sessionId, itemId, false);
      this.tryDispatchNext(sessionId);
      return {
        sessionId,
        items: updated.items,
        cancelResult,
      };
    }
    return {
      sessionId,
      items: this.get(sessionId),
      cancelResult,
    };
  }

  async steerRemoteQueued(sessionId: string, itemId: string, _text: string): Promise<boolean> {
    const res = await this.steerQueued(sessionId, itemId);
    if (res.outcome === 'not-found') {
      throw new Error('queued item not found');
    }
    if (res.outcome === 'rejected' && !res.fallbackToQueue) {
      if (res.error === XAGENT_DISPATCH_UNAVAILABLE) throw new XAgentDispatchUnavailableError('session_capability');
      if (!res.error && (this.userStopLatch.has(sessionId) || this.resolveGate(sessionId).isCancelling === true)) {
        return false;
      }
      throw new Error(res.error ?? 'steer rejected');
    }
    return true;
  }

  onDispatchCapabilityRestored(): void {
    for (const sessionId of this.queues.keys()) {
      this.tryDispatchNext(sessionId, { noRetry: true });
    }
  }

  onUserPromptDispatched(sessionId: string): void {
    this.userStopLatch.delete(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
  }

  onUserCancel(sessionId: string): void {
    this.userStopLatch.add(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
    this.clearDispatchTimer(sessionId);
  }

  onTurnStarted(sessionId: string, opts?: { userInitiated?: boolean }): void {
    if (opts?.userInitiated === true) {
      this.userStopLatch.delete(sessionId);
      this.errorHoldLatch.delete(sessionId);
      this.pendingResumeHeldQueue.delete(sessionId);
    }
  }

  onAdapterEpochBumped(sessionId: string, cancelledSteerCount = 0): void {
    if (cancelledSteerCount > 0) {
      this.userStopLatch.add(sessionId);
      this.pendingResumeHeldQueue.delete(sessionId);
      this.clearDispatchTimer(sessionId);
    }
  }

  onTurnEnded(
    sessionId: string,
    opts: { stopReason: string; userStopped?: boolean; backgroundPending?: boolean; backgroundKind?: string; retrying?: boolean },
  ): void {
    const userStopped =
      opts.userStopped === true ||
      opts.stopReason === 'cancelled' ||
      opts.stopReason === 'interrupted';
    if (userStopped) {
      const keepPendingResume = this.userStopLatch.has(sessionId) && this.pendingResumeHeldQueue.has(sessionId);
      this.userStopLatch.add(sessionId);
      this.errorHoldLatch.delete(sessionId);
      if (!keepPendingResume) {
        this.pendingResumeHeldQueue.delete(sessionId);
        this.clearDispatchTimer(sessionId);
        return;
      }
      this.tryDispatchNext(sessionId);
      return;
    }
    if (opts.stopReason === 'error' || opts.retrying) {
      this.errorHoldLatch.add(sessionId);
      this.pendingResumeHeldQueue.delete(sessionId);
      this.clearDispatchTimer(sessionId);
      return;
    }
    this.errorHoldLatch.delete(sessionId);
    if (opts.stopReason === 'background') {
      if (!opts.backgroundKind || opts.backgroundPending === true) return;
      this.tryDispatchNext(sessionId);
      return;
    }
    if (opts.backgroundPending) return;
    this.tryDispatchNext(sessionId);
  }

  onSessionStatus(sessionId: string, status: SessionStatus): void {
    if (status === 'idle') this.tryDispatchNext(sessionId);
  }

  onSplitHandoffChanged(sessionId: string, active: boolean): void {
    if (!active) this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onGoalSettled(sessionId: string): void {
    this.tryDispatchNext(sessionId);
  }

  onHostAttached(): void {
    for (const sessionId of this.queues.keys()) {
      const gate = this.resolveGate(sessionId);
      if (gate.exists && gate.status === 'idle') {
        this.tryDispatchNext(sessionId, { noRetry: true });
      }
    }
  }

  onBackgroundIdleTimeout(sessionId: string): void {
    this.tryDispatchNext(sessionId);
  }

  onDispatchingEnded(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onRetrySettledOrDismissed(sessionId: string): void {
    this.tryDispatchNext(sessionId);
  }

  onSessionArchived(sessionId: string): void {
    this.clearDispatchTimer(sessionId);
  }

  onSessionUnarchived(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  onUndoSettled(sessionId: string): void {
    this.tryDispatchNext(sessionId, { noRetry: true });
  }

  /** 契约 204 对齐：测试替身队列仅驻留内存，无需在重读磁盘后补登 CommandCausalityTracker。 */
  reconcilePersistedOutboxCausality(): void {}

  onEngineMaintenanceCleared(engine: EngineId): void {
    for (const sessionId of this.queues.keys()) {
      const gate = this.resolveGate(sessionId);
      if (!gate.engine || gate.engine === engine) {
        this.tryDispatchNext(sessionId);
      }
    }
  }

  onSteerConfirmed(sessionId: string, messageId: string): void {
    const item = (this.queues.get(sessionId) ?? []).find((m) => m.id === messageId && m.steering);
    if (!item) return;
    this.consumeById(sessionId, messageId);
  }

  onUserEcho(sessionId: string, messageId: string | undefined): void {
    if (!messageId) return;
    this.onSteerConfirmed(sessionId, messageId);
  }

  onSteerCancelled(sessionId: string, messageId: string): void {
    const item = (this.queues.get(sessionId) ?? []).find((m) => m.id === messageId && m.steering);
    if (!item) return;
    this.setSteering(sessionId, messageId, false);
    this.tryDispatchNext(sessionId);
  }

  onSessionClosed(sessionId: string): void {
    this.clearDispatchTimer(sessionId);
    this.queueDispatchArmed.delete(sessionId);
    this.userStopLatch.delete(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
    const list = this.queues.get(sessionId);
    if (!list || !list.some((m) => m.steering || m.steerAcked !== undefined)) return;
    const next = list.map((m) => {
      const copy = cloneItem(m);
      delete copy.steering;
      delete copy.steerAcked;
      return copy;
    });
    this.queues.set(sessionId, next);
    this.notify(sessionId, next);
  }

  onSessionDeleted(sessionId: string): void {
    this.clearDispatchTimer(sessionId);
    this.queueDispatchArmed.delete(sessionId);
    this.userStopLatch.delete(sessionId);
    this.errorHoldLatch.delete(sessionId);
    this.pendingResumeHeldQueue.delete(sessionId);
    if (this.queues.delete(sessionId)) {
      this.notify(sessionId, []);
    }
  }

  isUserStopped(sessionId: string): boolean {
    return this.userStopLatch.has(sessionId);
  }

  isErrorHeld(sessionId: string): boolean {
    return this.errorHoldLatch.has(sessionId);
  }

  /**
   * Mirror `SessionEventRouter` → `SessionQueueCoordinator` transitions for a session event
   * so tests driving engine events across Main + Renderer verify the full outbox lifecycle.
   */
  applyEngineEvent(sessionId: string, event: EngineEvent): void {
    switch (event.type) {
      case 'session.status':
        this.setSessionGate(sessionId, { status: event.status, starting: event.status === 'starting' });
        if (event.status === 'idle') this.onSessionStatus(sessionId, 'idle');
        break;
      case 'session.dispatching':
        this.setSessionGate(sessionId, { isDispatching: event.active });
        if (!event.active) this.onDispatchingEnded(sessionId);
        break;
      case 'background.status':
        this.setSessionGate(sessionId, { bgAlive: event.alive, bgPending: event.pending });
        if (event.change === 'timeout' && event.alive === 0 && event.pending === 0) {
          this.onBackgroundIdleTimeout(sessionId);
        }
        break;
      case 'turn.retry.scheduled':
      case 'turn.retry.started':
        this.setSessionGate(sessionId, { hasActiveTurnRetry: true, activeRetryId: event.retryId });
        break;
      case 'turn.retry.recovered': {
        const currentGate = this.resolveGate(sessionId);
        if (currentGate.activeRetryId && event.retryId && currentGate.activeRetryId !== event.retryId) {
          return;
        }
        this.setSessionGate(sessionId, { hasActiveTurnRetry: false, activeRetryId: undefined });
        this.onRetrySettledOrDismissed(sessionId);
        break;
      }
      case 'turn.retry.cancelled':
        this.setSessionGate(sessionId, { hasActiveTurnRetry: false, activeRetryId: undefined });
        this.onRetrySettledOrDismissed(sessionId);
        break;
      case 'turn.retry.exhausted':
        this.setSessionGate(sessionId, { hasActiveTurnRetry: false, activeRetryId: undefined });
        break;
      case 'turn.started': {
        const gate = this.resolveGate(sessionId);
        if (gate.status !== 'running' && gate.status !== 'awaiting') {
          this.setSessionGate(sessionId, { status: 'running' });
        }
        this.onTurnStarted(sessionId);
        break;
      }
      case 'turn.ended': {
        const retrying = this.resolveGate(sessionId).hasActiveTurnRetry === true;
        this.onTurnEnded(sessionId, {
          stopReason: event.stopReason,
          userStopped: event.userStopped,
          backgroundPending: event.backgroundPending,
          backgroundKind: event.backgroundKind,
          retrying,
        });
        break;
      }
      case 'goal.update':
        if (event.goal?.status === 'complete' || event.goal?.status === 'blocked') {
          this.onGoalSettled(sessionId);
        }
        break;
      case 'steer.confirmed':
        this.onSteerConfirmed(sessionId, event.messageId);
        break;
      case 'steer.cancelled':
        this.onSteerCancelled(sessionId, event.messageId);
        break;
      case 'user.echo':
        this.onUserEcho(sessionId, event.messageId);
        break;
      default:
        break;
    }
  }

  tryDispatchNext(sessionId: string, opts?: { noRetry?: boolean }): void {
    this.clearDispatchTimer(sessionId);
    if (this.shuttingDown) return;

    const queue = this.get(sessionId);
    const nextItem = queue.find((m) => !m.steering);
    if (!nextItem) {
      this.pendingResumeHeldQueue.delete(sessionId);
      return;
    }
    const wantsResume = this.pendingResumeHeldQueue.has(sessionId);
    if (!wantsResume && (this.userStopLatch.has(sessionId) || this.errorHoldLatch.has(sessionId))) return;

    const gate = this.resolveGate(sessionId);
    if (!gate.exists) return;
    if (gate.archived) return;

    if (this.blockReason(sessionId, gate)) {
      if (opts?.noRetry && !wantsResume) return;
      const timer = setTimeout(() => {
        this.queueDispatchTimers.delete(sessionId);
        this.tryDispatchNext(sessionId);
      }, 500);
      this.queueDispatchTimers.set(sessionId, timer);
      return;
    }

    this.queueDispatchArmed.add(sessionId);
    const armedEpoch = this.dispatchEpoch.get(sessionId) ?? 0;

    const fire = (): void => {
      this.queueDispatchTimers.delete(sessionId);
      this.queueDispatchArmed.delete(sessionId);
      if ((this.dispatchEpoch.get(sessionId) ?? 0) !== armedEpoch) return;
      const currentGate = this.resolveGate(sessionId);
      if (!currentGate.exists || this.shuttingDown) return;
      if (currentGate.isHandovering) {
        if (!opts?.noRetry || this.pendingResumeHeldQueue.has(sessionId)) this.tryDispatchNext(sessionId);
        return;
      }
      if (currentGate.isClosing) return;
      const fireWantsResume = this.pendingResumeHeldQueue.has(sessionId);
      if (!fireWantsResume && (this.userStopLatch.has(sessionId) || this.errorHoldLatch.has(sessionId))) return;
      const head = this.get(sessionId).find((m) => !m.steering);
      if (!head) {
        this.pendingResumeHeldQueue.delete(sessionId);
        return;
      }
      if (currentGate.archived) return;
      if (this.blockReason(sessionId, currentGate)) {
        if (!opts?.noRetry || fireWantsResume) this.tryDispatchNext(sessionId);
        return;
      }
      if (fireWantsResume) {
        this.pendingResumeHeldQueue.delete(sessionId);
        this.userStopLatch.delete(sessionId);
        this.errorHoldLatch.delete(sessionId);
      }
      void this.dispatchQueuedItem(sessionId, head);
    };

    if (this.dispatchDelayMs <= 0) {
      queueMicrotask(fire);
      return;
    }
    const timer = setTimeout(fire, this.dispatchDelayMs);
    this.queueDispatchTimers.set(sessionId, timer);
  }

  clearAll(): void {
    for (const sessionId of [...this.queueDispatchTimers.keys()]) this.clearDispatchTimer(sessionId);
    for (const timer of this.queueDispatchTimers.values()) clearTimeout(timer);
    this.queueDispatchTimers.clear();
    for (const sessionId of this.queueDispatchArmed) {
      this.dispatchEpoch.set(sessionId, (this.dispatchEpoch.get(sessionId) ?? 0) + 1);
    }
    this.queueDispatchArmed.clear();
    this.userStopLatch.clear();
    this.errorHoldLatch.clear();
    this.pendingResumeHeldQueue.clear();
  }

  dispose(): void {
    this.clearAll();
    this.listeners.clear();
    this.queues.clear();
    this.gates.clear();
  }

  private setSteering(
    sessionId: string,
    itemId: string,
    steering: boolean,
    steerAcked?: boolean,
  ): { items: QueuedMessage[]; item?: QueuedMessage } {
    const list = this.queues.get(sessionId);
    if (!list) return { items: [], item: undefined };
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0) return { items: list.map(cloneItem), item: undefined };
    const updated = cloneItem(list[idx]!);
    if (steering) {
      updated.steering = true;
      if (steerAcked !== undefined) updated.steerAcked = steerAcked;
    } else {
      delete updated.steering;
      delete updated.steerAcked;
    }
    const next = list.map((m, i) => (i === idx ? updated : m));
    this.queues.set(sessionId, next);
    this.notify(sessionId, next);
    return { items: next.map(cloneItem), item: cloneItem(updated) };
  }

  private consumeById(sessionId: string, itemId: string): { items: QueuedMessage[]; removed?: QueuedMessage } {
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return { items: [], removed: undefined };
    const idx = list.findIndex((m) => m.id === itemId);
    if (idx < 0) return { items: list.map(cloneItem), removed: undefined };
    const removed = list[idx]!;
    const next = [...list.slice(0, idx), ...list.slice(idx + 1)];
    if (next.length === 0) this.queues.delete(sessionId);
    else this.queues.set(sessionId, next);
    this.notify(sessionId, next);
    return { items: next.map(cloneItem), removed: cloneItem(removed) };
  }

  private async dispatchQueuedItem(sessionId: string, item: QueuedMessage): Promise<void> {
    let accepted = false;
    const confirmAccepted = (): void => {
      if (accepted) return;
      accepted = true;
      const res = this.consumeById(sessionId, item.id);
      this.onQueueConsumedCb?.(sessionId, res.removed ?? item);
    };

    this.queueDispatchArmed.add(sessionId);
    let advanceQueueAfterDrop = false;
    try {
      if (item.goal) {
        const engineGoal = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
        const goalExtras = item.selections?.length ? { selections: item.selections, displayText: item.text } : undefined;
        await this.setGoalMock(sessionId, engineGoal, item.attachments, item.id, item.commandId, confirmAccepted, goalExtras);
        confirmAccepted();
        return;
      }
      const origin: PromptOrigin = promptOriginForQueuedMessage(item);
      const engineText = (item.selections?.length ? serializeSelections(item.selections) : '') + item.text;
      const currentGate = this.resolveGate(sessionId);
      if (item.modelId && this.setModelMock && currentGate.modelId !== item.modelId) {
        try {
          await this.setModelMock(sessionId, item.modelId);
        } catch (modelErr) {
          const modelMsg = modelErr instanceof Error ? modelErr.message : String(modelErr);
          const errorText = `Failed to switch session model to "${item.modelId}": ${modelMsg}`;
          confirmAccepted();
          this.onQueueDispatchErrorCb?.(sessionId, item, new Error(errorText));
          advanceQueueAfterDrop = true;
          return;
        }
      }
      const delivery = (await this.promptMock(
        sessionId,
        engineText,
        item.attachments,
        item.effort,
        item.id,
        origin,
        {
          ...(item.selections?.length ? { selections: item.selections } : {}),
          ...(item.webDebugCard ? { webDebugCard: item.webDebugCard } : {}),
          ...(item.xagentDispatch ? { xagentDispatch: item.xagentDispatch } : {}),
          displayText: item.text,
        },
        undefined,
        false,
        item.commandId,
        confirmAccepted,
      )) as PromptDeliveryResult | undefined;
      const keptInStore = delivery?.persisted === true && delivery?.rolledBack === false;
      if (delivery?.delivered || keptInStore) {
        confirmAccepted();
      }
    } catch {
      // Pre-acceptance failure leaves item queued; after acceptance nothing to undo here.
    } finally {
      this.queueDispatchArmed.delete(sessionId);
      if (advanceQueueAfterDrop) {
        this.tryDispatchNext(sessionId, { noRetry: true });
      }
    }
  }

  private resolveGate(sessionId: string): Required<Omit<OutboxDoubleGateState, 'activeRetryId' | 'modelId' | 'engine'>> & {
    activeRetryId?: string;
    modelId?: string;
    engine?: EngineId;
  } {
    const stored = this.gates.get(sessionId);
    const dynamic = this.readSessionGate?.(sessionId);
    const exists = dynamic?.exists ?? stored?.exists ?? this.defaultSessionExists;
    return {
      exists,
      engine: dynamic?.engine ?? stored?.engine,
      status: dynamic?.status ?? stored?.status ?? 'idle',
      modelId: dynamic?.modelId ?? stored?.modelId,
      archived: dynamic?.archived ?? stored?.archived ?? false,
      starting: dynamic?.starting ?? stored?.starting ?? false,
      isDispatching: dynamic?.isDispatching ?? stored?.isDispatching ?? false,
      isUndoing: dynamic?.isUndoing ?? stored?.isUndoing ?? false,
      isClosing: dynamic?.isClosing ?? stored?.isClosing ?? false,
      isCancelling: dynamic?.isCancelling ?? stored?.isCancelling ?? false,
      isHandovering: dynamic?.isHandovering ?? stored?.isHandovering ?? false,
      worktreeBlocking: dynamic?.worktreeBlocking ?? stored?.worktreeBlocking ?? false,
      hasActiveTurnRetry: dynamic?.hasActiveTurnRetry ?? stored?.hasActiveTurnRetry ?? false,
      activeRetryId: dynamic?.activeRetryId ?? stored?.activeRetryId,
      bgAlive: dynamic?.bgAlive ?? stored?.bgAlive ?? 0,
      bgPending: dynamic?.bgPending ?? stored?.bgPending ?? 0,
    };
  }

  private blockReason(_sessionId: string, gate: ReturnType<OutboxIpcTestDouble['resolveGate']>): string | null {
    if (gate.status === 'running' || gate.status === 'awaiting' || gate.status === 'starting' || gate.starting) {
      return 'status';
    }
    if (gate.isHandovering) return 'handovering';
    if (gate.isClosing) return 'closing';
    if (this.queueDispatchArmed.has(_sessionId)) return 'armed';
    if (gate.isDispatching) return 'dispatching';
    if (gate.isCancelling) return 'cancelling';
    if (gate.isUndoing) return 'undoing';
    if (gate.worktreeBlocking) return 'worktree-busy';
    if (gate.hasActiveTurnRetry) return 'turn-retry';
    if (gate.bgAlive + gate.bgPending > 0) return 'background';
    return null;
  }

  private clearDispatchTimer(sessionId: string): void {
    this.dispatchEpoch.set(sessionId, (this.dispatchEpoch.get(sessionId) ?? 0) + 1);
    this.queueDispatchArmed.delete(sessionId);
    const existing = this.queueDispatchTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.queueDispatchTimers.delete(sessionId);
    }
  }

  private notify(sessionId: string, list: QueuedMessage[]): void {
    const snapshot = list.map(cloneItem);
    for (const listener of this.listeners) {
      listener(sessionId, snapshot.map(cloneItem));
    }
  }
}
