import { antigravityAccountPoolSupported } from '@shared/antigravity';
import type { EngineEvent, EngineId } from '@shared/types';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import { shouldAbortRuntimeStart } from '../ir';
import type { LiveSession } from './sessionTypes';

/**
 * Explicit 5-state handshake & handover lifecycle for a live session runtime (P3.3).
 *
 * State transitions:
 *   unstarted -> starting(buffering) -> ready -> handovering(account | cwd | engine) -> closed
 *
 * Enforces:
 *  - BP-ENG-021: Startup `models.update` / `thinking.update` buffering locked to active `(gen, epoch)`
 *    so late frames from superseded/closed epochs are dropped rather than flushed.
 *  - BP-ENG-022: Mid-start abort (`close` / `undo` / `shutdown` / epoch bump) and idle-suspend freeze
 *    while `starting` or `handovering`.
 *  - BP-ENG-023: Capability-gated, per-session FIFO serialized handover execution so concurrent
 *    account failover, slot migration, or cwd/engine rehome never interleave.
 */
export type SessionHandshakePhase =
  | 'unstarted'
  | 'starting'
  | 'ready'
  | 'handovering'
  | 'closed';

export type HandoverKind = 'account' | 'cwd' | 'engine';

export interface SessionHandshakeSnapshot {
  readonly phase: SessionHandshakePhase;
  readonly gen?: number;
  readonly epoch?: number;
  readonly handoverKind?: HandoverKind;
  readonly bufferingEpoch?: number;
}

export interface RuntimeCurrencyContext {
  readonly liveInMap: LiveSession | undefined;
  readonly session: LiveSession;
  readonly closing: boolean;
  readonly undoing: boolean;
  readonly shuttingDown: boolean;
}

export interface FlushedStartupBuffers {
  readonly modelsUpdate?: Extract<EngineEvent, { type: 'models.update' }>;
  readonly thinkingUpdate?: Extract<EngineEvent, { type: 'thinking.update' }>;
}

export class SessionHandshakeMachine {
  private readonly states = new Map<string, SessionHandshakeSnapshot>();
  private readonly handoverChains = new Map<string, Promise<void>>();
  private readonly activeHandovers = new Set<string>();

  stateOf(sessionId: string): SessionHandshakeSnapshot {
    return this.states.get(sessionId) ?? { phase: 'unstarted' };
  }

  isHandovering(sessionId: string): boolean {
    return this.activeHandovers.has(sessionId) || this.stateOf(sessionId).phase === 'handovering';
  }

  isStartingOrHandovering(sessionId: string): boolean {
    const phase = this.stateOf(sessionId).phase;
    return phase === 'starting' || phase === 'handovering' || this.activeHandovers.has(sessionId);
  }

  hasPendingHandoverChain(sessionId: string): boolean {
    return this.handoverChains.has(sessionId);
  }

  beginStartup(s: LiveSession, genAtStart: number, epochAtStart: number): void {
    s.deferStartModelsEpoch = epochAtStart;
    s.pendingStartModelsUpdate = undefined;
    s.pendingStartThinkingUpdate = undefined;
    this.states.set(s.meta.id, {
      phase: 'starting',
      gen: genAtStart,
      epoch: epochAtStart,
      bufferingEpoch: epochAtStart,
    });
  }

  /** Extracts buffered startup events ONLY if the session's deferral epoch matches `epochAtStart`. */
  takeStartupBuffers(s: LiveSession, epochAtStart: number): FlushedStartupBuffers {
    try {
      if (s.deferStartModelsEpoch !== epochAtStart) {
        return {};
      }
      return {
        ...(s.pendingStartModelsUpdate ? { modelsUpdate: s.pendingStartModelsUpdate } : {}),
        ...(s.pendingStartThinkingUpdate ? { thinkingUpdate: s.pendingStartThinkingUpdate } : {}),
      };
    } finally {
      if (s.deferStartModelsEpoch === epochAtStart) {
        s.deferStartModelsEpoch = undefined;
        s.pendingStartModelsUpdate = undefined;
        s.pendingStartThinkingUpdate = undefined;
      }
    }
  }

  isStartupCurrent(
    ctx: RuntimeCurrencyContext,
    genAtStart: number,
    epochAtStart: number,
    adapter?: FacetedEngineAdapter,
  ): boolean {
    if (ctx.liveInMap !== ctx.session) return false;
    if (adapter !== undefined && ctx.session.adapter !== adapter) return false;
    return !shouldAbortRuntimeStart(
      { closing: ctx.closing || ctx.shuttingDown, undoing: ctx.undoing },
      genAtStart,
      ctx.session.runtimeGen ?? 0,
      epochAtStart,
      ctx.session.adapterEpoch ?? 0,
    );
  }

  isAliveForHeal(ctx: RuntimeCurrencyContext, genAtStart: number): boolean {
    if (ctx.liveInMap !== ctx.session || ctx.session.closedByUser) return false;
    return !shouldAbortRuntimeStart(
      { closing: ctx.closing || ctx.shuttingDown, undoing: ctx.undoing },
      genAtStart,
      ctx.session.runtimeGen ?? 0,
      0,
      0,
    );
  }

  markReady(sessionId: string, gen: number, epoch: number): void {
    this.states.set(sessionId, { phase: 'ready', gen, epoch });
  }

  markClosed(sessionId: string, s?: LiveSession): void {
    if (s) {
      s.deferStartModelsEpoch = undefined;
      s.pendingStartModelsUpdate = undefined;
      s.pendingStartThinkingUpdate = undefined;
    }
    this.states.set(sessionId, { phase: 'closed' });
  }

  forget(sessionId: string): void {
    this.states.delete(sessionId);
    this.activeHandovers.delete(sessionId);
  }

  clearAll(): void {
    this.states.clear();
    this.activeHandovers.clear();
  }

  supportsHandover(kind: HandoverKind, engine: EngineId): boolean {
    if (kind === 'account') return antigravityAccountPoolSupported(engine);
    return true;
  }

  /**
   * Executes a capability-gated, per-session FIFO serialized handover (`BP-ENG-023`).
   * While executing, marks the session `handovering(<kind>)` so idle suspension is frozen (`BP-ENG-022`).
   */
  async serializeHandover<T>(
    sessionId: string,
    kind: HandoverKind,
    engine: EngineId,
    fn: () => Promise<T>,
    opts?: { gen?: number; epoch?: number; onUnsupported?: () => never },
  ): Promise<T> {
    if (!this.supportsHandover(kind, engine)) {
      if (opts?.onUnsupported) opts.onUnsupported();
      throw new Error(`Handover "${kind}" is unsupported for engine "${engine}"`);
    }

    const prevChain = this.handoverChains.get(sessionId) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = prevChain.catch(() => undefined).then(() => currentGate);
    this.handoverChains.set(sessionId, tail);

    await prevChain.catch(() => undefined);
    const prevSnapshot = this.states.get(sessionId);
    this.activeHandovers.add(sessionId);
    this.states.set(sessionId, {
      phase: 'handovering',
      handoverKind: kind,
      ...(opts?.gen !== undefined ? { gen: opts.gen } : {}),
      ...(opts?.epoch !== undefined ? { epoch: opts.epoch } : {}),
    });

    try {
      return await fn();
    } finally {
      this.activeHandovers.delete(sessionId);
      const cur = this.states.get(sessionId);
      if (cur?.phase === 'handovering') {
        if (prevSnapshot && prevSnapshot.phase !== 'handovering') {
          this.states.set(sessionId, prevSnapshot);
        } else {
          this.states.set(sessionId, { phase: 'unstarted' });
        }
      }
      if (this.handoverChains.get(sessionId) === tail) {
        this.handoverChains.delete(sessionId);
      }
      releaseCurrent();
    }
  }
}
