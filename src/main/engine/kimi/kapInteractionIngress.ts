/**
 * KAP interaction ingress —— pending/ended 帧的状态机与单卡入口。
 *
 * 约束（§5.2/§5.8）：
 * - pending 卡**只**由扁平 interaction 帧产出；transcript/reset/REST 一律不出卡；
 * - 所有幂等按 `interaction_id`：重复帧、重订阅重放、跨宿主 ended 都不得重复
 *   `permission.request` / 重复收卡；
 * - ended 先到 → tombstone（有界 256 条元信息，带来源/会话/适配器代次），
 *   后续同 id pending 一律丢弃；命中 answered/local-cancel 的短尾重放为普通去重，
 *   命中 reconcile-absent/authoritative-ended（或跨代）必须发
 *   `interaction-tombstone-replay-conflict` 高危审计；
 * - question 的 UI requestId 是 `${interaction_id}#${idx}`（契约 326 全局唯一），
 *   一个 flow 的 ended 必须收掉全部 step；
 * - `expires_at` 只做提示与对账，**绝不按时间静默 resolved**（契约 485）。
 *
 * 本叶子不依赖 adapter / electron：出卡与收卡通过 deps 回调注入；若宿主选择
 * 消费 `onFrame` 的返回值（§5.2 的另一种接线），回调可以省略。两者二选一，
 * 同时接也不会重复出卡（surfaceApproval/adoptQuestion 自身按 id 幂等）。
 */
import {
  type KapAuditSummary,
  type KapInteractionTerminalSource,
  type KapLeafLogger,
} from './kapCommon';
import { kapRecord } from './dialect/wireParse';
import {
  toApprovalItem,
  toQuestionItem,
  type KapApprovalItem,
  type KapInteractionFrame,
  type KapQuestionItem,
} from './kapInteractionWire';

export interface KapInteractionIngressDeps {
  sessionId(): string;
  /** 适配器逻辑代次（wire gen；缺省 0 以兼容既有测试）。tombstone 记录来源代次。 */
  generation?(): number;
  log: KapLeafLogger;
  audit(kind: string, summary: KapAuditSummary): void;
  notice(text: string): void;
  /** 重发 subscribe_v2 触发 pending 回放；实现方负责 1s 节流。 */
  requestReplay(): void;
  /** 可选：本端出审批卡（与 onFrame 返回值二选一）。 */
  surfaceApproval?(item: KapApprovalItem): void;
  /** 可选：本端出提问 flow（逐问卡由 adapter 的 adoptQuestion 展开）。 */
  adoptQuestion?(item: KapQuestionItem): void;
  /** 可选：跨宿主 ended 的本地收卡（按 interaction_id 收全部 step，来源恒为权威 ended）。 */
  resolveInteraction?(interactionId: string, source?: KapInteractionTerminalSource): void;
  /** 可选：30 分钟对账（GET /transcript，只收卡/对账，不造卡）。 */
  reconcile?(): void;
  /** 可选：expires_at 到点仍 pending 的提示（由内部时钟触发）。 */
  onExpired?(interactionIds: string[]): void;
  /** 可选：本章节全部本地状态被丢弃（重置/换代）时，让宿主收掉自己的本地卡。 */
  onReset?(): void;
  /** 可选：ended 到达但 ingress 已无该 id 时，仍按宿主已知卡收掉（跨宿主/换代）。 */
  isKnownInteraction?(interactionId: string): boolean;
}

export interface KapPendingEvent {
  type: 'event.approval.requested' | 'event.question.requested';
  payload: Record<string, unknown>;
  interactionId: string;
  /** approval=[id]；question=[id#0..id#N-1]。 */
  requestIds: string[];
}

export interface KapEndedEvent {
  interactionId: string;
  requestIds: string[];
  outcome: string;
}

export interface KapInteractionFrameResult {
  pending?: KapPendingEvent;
  ended?: KapEndedEvent;
}

interface ApprovalState {
  expiresAt?: number;
  expiredNotified: boolean;
  /** 卡片创建时所处的适配器代次（reset 期间按旧代次盖 tombstone）。 */
  generation: number;
}

interface QuestionFlowState {
  stepIds: string[];
  generation: number;
}

interface KapInteractionTombstone {
  source: KapInteractionTerminalSource;
  sessionId: string;
  generation: number;
}

const TOMBSTONE_LIMIT = 256;
const REPLAY_THROTTLE_MS = 1_000;
const RECONCILE_INTERVAL_MS = 30 * 60_000;
const EXPIRED_REPLAY_INTERVAL_MS = 2 * 60 * 60_000;
const SUBSCRIBE_REPLAY_GRACE_MS = 1_000;

function parseExpiresAt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

export class KapInteractionIngress {
  private readonly approvals = new Map<string, ApprovalState>();
  private readonly questions = new Map<string, QuestionFlowState>();
  private readonly kinds = new Map<string, 'approval' | 'question'>();
  /** 有界 LRU：最近 resolved 的 interaction 元信息（含来源与代次），只用于去重。 */
  private readonly tombstones = new Map<string, KapInteractionTombstone>();
  /** 每次同 id 帧到达都递增；ack 回放看护用它判断「ack 后有没有再收到帧」。 */
  private readonly frameCounts = new Map<string, number>();

  /** 当前帧/卡所属代次（惰性从 deps 读取；只有在 resetAll 完成时才切换）。 */
  private generationCache: number | undefined;
  /** resetAll 的 onReset 期间用旧代次盖章（宿主侧卡可能已被 ingress 清空）。 */
  private generationStamp: number | undefined;

  private lastReplayAt = 0;
  private reconcileDueAt: number | undefined;
  private replayDueAt: number | undefined;
  private replayIntervalMs = RECONCILE_INTERVAL_MS;
  private clockTimer: ReturnType<typeof setTimeout> | undefined;
  private ackTimer: ReturnType<typeof setTimeout> | undefined;
  private subscribeToken = 0;
  private disposed = false;

  constructor(private readonly deps: KapInteractionIngressDeps) {}

  onFrame(frame: KapInteractionFrame): KapInteractionFrameResult {
    if (this.disposed) return {};
    if (!frame || frame.type !== 'interaction') {
      this.deps.audit('interaction-bad-frame', {});
      return {};
    }
    const interactionId = typeof frame.interaction_id === 'string' ? frame.interaction_id : '';
    if (frame.session_id !== this.deps.sessionId()) {
      this.deps.audit('interaction-session-mismatch', { id: interactionId, kind: frame.kind });
      return {};
    }
    if (interactionId.length === 0) {
      this.deps.audit('interaction-empty-id', { kind: frame.kind });
      return {};
    }
    this.frameCounts.set(interactionId, (this.frameCounts.get(interactionId) ?? 0) + 1);
    if (frame.status === 'pending') return this.onPending(frame, interactionId);
    if (frame.status === 'ended') return this.onEnded(frame, interactionId);
    this.frameCounts.delete(interactionId);
    this.deps.audit('interaction-bad-status', { id: interactionId, kind: frame.kind });
    return {};
  }

  /** subscribe_v2 ack 后 1s 看护：本地仍有 pending 但没收到同 id 回放 → 重发一次。 */
  onSubscribed(): void {
    if (this.disposed || !this.hasCards()) return;
    const token = ++this.subscribeToken;
    const countsAtAck = new Map([...this.frameCounts]);
    if (this.ackTimer !== undefined) clearTimeout(this.ackTimer);
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined;
      if (this.disposed || token !== this.subscribeToken) return;
      const missed = [...this.approvals.keys(), ...this.questions.keys()].filter(
        (id) => (this.frameCounts.get(id) ?? 0) === (countsAtAck.get(id) ?? 0),
      );
      if (missed.length === 0) return;
      this.deps.audit('interaction-replay-missing', { count: missed.length });
      this.replay(Date.now());
    }, SUBSCRIBE_REPLAY_GRACE_MS);
  }

  /**
   * 时钟步进（测试/宿主可显式调用）。返回**新到点**的 approval id；
   * 到点只提示不删卡，卡片保留到 ended 或用户主动取消（契约 485）。
   */
  onTick(now: number): { staleIds: string[] } {
    if (this.disposed || !this.hasCards()) return { staleIds: [] };
    const staleIds: string[] = [];
    for (const [id, state] of this.approvals) {
      if (!state.expiredNotified && state.expiresAt !== undefined && state.expiresAt <= now) {
        state.expiredNotified = true;
        staleIds.push(id);
        this.replayIntervalMs = EXPIRED_REPLAY_INTERVAL_MS;
        this.replayDueAt = now + EXPIRED_REPLAY_INTERVAL_MS;
      }
    }
    if (staleIds.length > 0) {
      this.deps.audit('interaction-expiry-reached', { count: staleIds.length });
    }
    const periodicDue = this.reconcileDueAt !== undefined && now >= this.reconcileDueAt;
    if (periodicDue) this.reconcileDueAt = now + RECONCILE_INTERVAL_MS;
    // 到点与 30min 周期在同一拍重合时只对账一次；仍 pending 由调用方提示，不静默 resolved。
    if (staleIds.length > 0 || periodicDue) this.reconcile();
    if (this.replayDueAt !== undefined && now >= this.replayDueAt) {
      this.replayDueAt = now + this.replayIntervalMs;
      this.replay(now);
    }
    return { staleIds };
  }

  /** 本地已收卡：写带来源的 tombstone，防止重订阅/重连把同一 interaction 再开出来。 */
  markResolved(
    interactionId: string,
    source: KapInteractionTerminalSource = 'answered',
  ): void {
    if (this.disposed || interactionId.length === 0) return;
    this.addTombstone(interactionId, source);
    this.forget(interactionId);
  }

  /**
   * 换代/重置：**先**以旧代次让宿主收卡（onReset 期间 markResolved 盖旧代章），
   * 再清空本地卡并切到新代次；tombstone 有界保留，不在这里清空 —— 否则
   * 「新代 pending 命中旧代 local-cancel」永远走不到高危冲突分支。
   * 只有 dispose 才全清（会话对象已不存在，无需保留证据）。
   */
  resetAll(): void {
    this.stopClock();
    this.clearAckTimer();
    const previous = this.effectiveGeneration();
    this.generationStamp = previous;
    try {
      // 卡仍在册：markResolved 可从卡面拿到旧代次；宿主卡不在 ingress 时用 stamp 兜底。
      this.deps.onReset?.();
    } finally {
      this.approvals.clear();
      this.questions.clear();
      this.kinds.clear();
      this.frameCounts.clear();
      this.lastReplayAt = 0;
      this.reconcileDueAt = undefined;
      this.replayDueAt = undefined;
      this.replayIntervalMs = RECONCILE_INTERVAL_MS;
      this.generationStamp = undefined;
      // onReset 完成后才切代次：新代 pending 与旧代 tombstone 必然跨代冲突。
      this.generationCache = this.readGeneration();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopClock();
    this.clearAckTimer();
    this.approvals.clear();
    this.questions.clear();
    this.kinds.clear();
    this.tombstones.clear();
    this.frameCounts.clear();
    this.generationCache = undefined;
    this.generationStamp = undefined;
  }

  // ---------------------------------------------------------------- queries

  hasCards(): boolean {
    return this.approvals.size > 0 || this.questions.size > 0;
  }

  pendingCount(): number {
    return this.approvals.size + this.questions.size;
  }

  kindOf(interactionId: string): 'approval' | 'question' | undefined {
    return this.kinds.get(interactionId);
  }

  requestIdsOf(interactionId: string): string[] {
    const approval = this.approvals.has(interactionId);
    if (approval) return [interactionId];
    const flow = this.questions.get(interactionId);
    return flow ? [...flow.stepIds] : [];
  }

  /**
   * 仍应挂起 turnWatchdog 的 requestId：approval 到 expires_at 后不再计入
   * （卡片仍保留），question 无本地时间上界。
   */
  hangingRequestIds(): string[] {
    const ids: string[] = [];
    const now = Date.now();
    for (const [id, state] of this.approvals) {
      if (state.expiresAt === undefined || state.expiresAt > now) ids.push(id);
    }
    for (const flow of this.questions.values()) ids.push(...flow.stepIds);
    return ids;
  }

  // -------------------------------------------------------------- internals

  private onPending(frame: KapInteractionFrame, interactionId: string): KapInteractionFrameResult {
    const tombstone = this.tombstones.get(interactionId);
    if (tombstone) {
      // 权威 pending 命中本地 tombstone：绝不复活卡片。answered / local-cancel 的
      // 短尾重放属合法竞态（POST 已成功、旧的 pending 仍在途），普通去重即可；
      // reconcile-absent / authoritative-ended 以及跨代 tombstone 是**真冲突**
      //（服务端仍在等、本端已按缺席/终态收掉），必须显性审计，不得静默吞。
      const conflict =
        tombstone.source === 'reconcile-absent' ||
        tombstone.source === 'authoritative-ended' ||
        tombstone.generation !== this.effectiveGeneration() ||
        tombstone.sessionId !== this.deps.sessionId();
      if (conflict) {
        this.deps.audit('interaction-tombstone-replay-conflict', {
          sessionId: this.deps.sessionId(),
          id: interactionId,
          kind: frame.kind,
          source: tombstone.source,
          count: this.frameCounts.get(interactionId) ?? 1,
        });
      } else {
        this.deps.audit('interaction-tombstoned', {
          id: interactionId,
          kind: frame.kind,
          source: tombstone.source,
          count: this.frameCounts.get(interactionId) ?? 1,
        });
      }
      return {};
    }
    if (frame.kind === 'approval') return this.onPendingApproval(frame, interactionId);
    if (frame.kind === 'question') return this.onPendingQuestion(frame, interactionId);
    this.deps.audit('interaction-bad-kind', { id: interactionId });
    return {};
  }

  private onPendingApproval(
    frame: KapInteractionFrame,
    interactionId: string,
  ): KapInteractionFrameResult {
    const existing = this.approvals.get(interactionId);
    if (existing) {
      // 重订阅/重复帧只刷新寿命锚，不再出卡。
      const nextExpiry = parseExpiresAt(frame.request?.expires_at);
      if (nextExpiry !== undefined) {
        existing.expiresAt = nextExpiry;
        existing.expiredNotified = false;
        this.refreshReplayInterval();
      }
      this.scheduleClock();
      return {};
    }
    const item = toApprovalItem(frame);
    if (!item) {
      this.frameCounts.delete(interactionId);
      this.deps.audit('interaction-invalid-approval', { id: interactionId });
      return {};
    }
    this.approvals.set(interactionId, {
      expiresAt: parseExpiresAt(frame.request?.expires_at),
      expiredNotified: false,
      generation: this.effectiveGeneration(),
    });
    this.kinds.set(interactionId, 'approval');
    this.deps.log.debug('interaction pending approval', { id: interactionId, agentId: item.agentId });
    this.deps.surfaceApproval?.(item);
    // 回调若同步收卡（如无人值守自动批准），不再向宿主重复投递 pending 事件。
    if (!this.approvals.has(interactionId)) return {};
    this.ensureClock();
    return {
      pending: {
        type: 'event.approval.requested',
        payload: { ...item },
        interactionId,
        requestIds: [interactionId],
      },
    };
  }

  private onPendingQuestion(
    frame: KapInteractionFrame,
    interactionId: string,
  ): KapInteractionFrameResult {
    if (this.questions.has(interactionId)) {
      this.scheduleClock();
      return {};
    }
    const item = toQuestionItem(frame);
    if (!item) {
      this.frameCounts.delete(interactionId);
      this.deps.audit('interaction-invalid-question', { id: interactionId });
      return {};
    }
    const stepIds = item.questions.map((_, index) => `${interactionId}#${index}`);
    this.questions.set(interactionId, { stepIds, generation: this.effectiveGeneration() });
    this.kinds.set(interactionId, 'question');
    this.deps.log.debug('interaction pending question', {
      id: interactionId,
      agentId: item.agent_id,
      count: stepIds.length,
    });
    this.deps.adoptQuestion?.(item);
    if (!this.questions.has(interactionId)) return {};
    this.ensureClock();
    return {
      pending: {
        type: 'event.question.requested',
        payload: { ...item },
        interactionId,
        requestIds: stepIds,
      },
    };
  }

  private onEnded(frame: KapInteractionFrame, interactionId: string): KapInteractionFrameResult {
    if (this.tombstones.has(interactionId)) {
      this.deps.audit('interaction-ended-tombstoned', { id: interactionId, kind: frame.kind });
      return {};
    }
    const kind = this.kinds.get(interactionId);
    if (kind === undefined) {
      this.frameCounts.delete(interactionId);
      if (this.deps.isKnownInteraction?.(interactionId)) {
        // ingress 换代后仍收到旧卡的 ended：宿主本地已知 id 必须收掉，不能只落 tombstone。
        this.deps.resolveInteraction?.(interactionId, 'authoritative-ended');
        this.addTombstone(interactionId, 'authoritative-ended');
        this.deps.audit('interaction-ended-known-local', { id: interactionId, kind: frame.kind });
        return { ended: { interactionId, requestIds: [], outcome: frame.outcome ?? '' } };
      }
      this.addTombstone(interactionId, 'authoritative-ended');
      this.deps.audit('interaction-ended-unknown', { id: interactionId, kind: frame.kind });
      return {};
    }
    const requestIds =
      kind === 'approval'
        ? [interactionId]
        : [...(this.questions.get(interactionId)?.stepIds ?? [])];
    this.forget(interactionId);
    this.deps.log.debug('interaction ended', {
      id: interactionId,
      kind,
      count: requestIds.length,
    });
    this.deps.resolveInteraction?.(interactionId, 'authoritative-ended');
    this.addTombstone(interactionId, 'authoritative-ended');
    return {
      ended: { interactionId, requestIds, outcome: frame.outcome ?? '' },
    };
  }

  /** 收本地账（不写 tombstone）。 */
  private forget(interactionId: string): void {
    this.approvals.delete(interactionId);
    this.questions.delete(interactionId);
    this.kinds.delete(interactionId);
    this.frameCounts.delete(interactionId);
    this.refreshReplayInterval();
    if (!this.hasCards()) {
      this.stopClock();
    } else {
      this.scheduleClock();
    }
  }

  private refreshReplayInterval(): void {
    const expired = [...this.approvals.values()].some((state) => state.expiredNotified);
    this.replayIntervalMs = expired ? EXPIRED_REPLAY_INTERVAL_MS : RECONCILE_INTERVAL_MS;
  }

  private addTombstone(interactionId: string, source: KapInteractionTerminalSource): void {
    const existing = this.tombstones.get(interactionId);
    // 冲突级来源（权威 ended / 权威列表缺席）不得被后续 answered/local-cancel 降级：
    // 同 id 的迟到 POST 成功不能把「服务端仍在等」的冲突证据抹成普通去重。
    const kept =
      existing !== undefined &&
      (existing.source === 'authoritative-ended' || existing.source === 'reconcile-absent') &&
      source !== 'authoritative-ended' &&
      source !== 'reconcile-absent'
        ? existing.source
        : source;
    this.tombstones.delete(interactionId);
    this.tombstones.set(interactionId, {
      source: kept,
      sessionId: this.deps.sessionId(),
      generation:
        this.generationStamp ??
        this.cardGeneration(interactionId) ??
        this.effectiveGeneration(),
    });
    while (this.tombstones.size > TOMBSTONE_LIMIT) {
      const oldest = this.tombstones.keys().next().value;
      if (oldest === undefined) break;
      this.tombstones.delete(oldest);
    }
  }

  /** 当前帧/卡所属代次（惰性缓存；只在 resetAll 完成时切换）。 */
  private effectiveGeneration(): number {
    if (this.generationCache === undefined) this.generationCache = this.readGeneration();
    return this.generationCache;
  }

  private readGeneration(): number {
    const gen = this.deps.generation?.();
    return typeof gen === 'number' && Number.isFinite(gen) ? gen : 0;
  }

  private cardGeneration(interactionId: string): number | undefined {
    return this.approvals.get(interactionId)?.generation ?? this.questions.get(interactionId)?.generation;
  }

  private reconcile(): void {
    try {
      this.deps.reconcile?.();
    } catch (err) {
      this.deps.audit('interaction-reconcile-failed', { code: errorCodeOf(err) });
      this.deps.log.warn('interaction reconcile failed', { code: errorCodeOf(err) });
    }
  }

  private replay(now: number): void {
    if (now - this.lastReplayAt < REPLAY_THROTTLE_MS) return;
    this.lastReplayAt = now;
    try {
      this.deps.requestReplay();
    } catch (err) {
      // 回放失败不改变卡状态；交由宿主 notice 通道显性化。
      this.deps.audit('interaction-replay-failed', { code: errorCodeOf(err) });
      this.deps.log.warn('interaction replay failed', { code: errorCodeOf(err) });
    }
  }

  private ensureClock(): void {
    if (this.disposed) return;
    if (!this.hasCards()) {
      this.stopClock();
      return;
    }
    const now = Date.now();
    if (this.reconcileDueAt === undefined) this.reconcileDueAt = now + RECONCILE_INTERVAL_MS;
    if (this.replayDueAt === undefined) this.replayDueAt = now + RECONCILE_INTERVAL_MS;
    this.scheduleClock();
  }

  private scheduleClock(): void {
    if (this.disposed) return;
    if (!this.hasCards()) {
      this.stopClock();
      return;
    }
    const now = Date.now();
    let nextAt = this.reconcileDueAt ?? now + RECONCILE_INTERVAL_MS;
    nextAt = Math.min(nextAt, this.replayDueAt ?? now + RECONCILE_INTERVAL_MS);
    for (const state of this.approvals.values()) {
      if (!state.expiredNotified && state.expiresAt !== undefined) {
        nextAt = Math.min(nextAt, state.expiresAt);
      }
    }
    if (this.clockTimer !== undefined) clearTimeout(this.clockTimer);
    this.clockTimer = setTimeout(() => this.onClock(), Math.max(0, nextAt - now));
  }

  private onClock(): void {
    this.clockTimer = undefined;
    if (this.disposed) return;
    const { staleIds } = this.onTick(Date.now());
    if (staleIds.length > 0) this.deps.onExpired?.(staleIds);
    this.scheduleClock();
  }

  private stopClock(): void {
    if (this.clockTimer !== undefined) {
      clearTimeout(this.clockTimer);
      this.clockTimer = undefined;
    }
    this.reconcileDueAt = undefined;
    this.replayDueAt = undefined;
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== undefined) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
    this.subscribeToken += 1;
  }
}

function errorCodeOf(err: unknown): string {
  const code = kapRecord(err)?.code;
  return typeof code === 'number' || typeof code === 'string' ? String(code) : 'unknown';
}
