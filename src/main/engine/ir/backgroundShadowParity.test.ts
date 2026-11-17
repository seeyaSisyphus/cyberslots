import { describe, expect, it, vi } from 'vitest';
import type { EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { BackgroundLedger } from '../backgroundLedger';
import { ENGINE_PLUGINS, resolvePluginProtocolProfile } from '../plugins';
import {
  ShadowDualRunComparator,
  createInitialBackgroundState,
  reduceBackgroundKernel,
  type BackgroundEvidence,
} from './index';

interface BgScenarioStep {
  readonly op: 'register' | 'settle' | 'revoke' | 'claim' | 'settle-cont' | 'drain' | 'rollback' | 'ttl';
  readonly key?: string;
  readonly taskKind?: string;
  readonly title?: string;
  readonly expectContinuation?: boolean;
  readonly onUnderflow?: 'compensate' | 'ignore';
  readonly advanceMs?: number;
}

const ENGINE_SCENARIOS: Readonly<Record<EngineId, readonly BgScenarioStep[]>> = {
  omp: [
    { op: 'register', key: 'async:1:job1', taskKind: 'bash', title: 'bash' },
    { op: 'register', key: 'rpc:async:0', taskKind: 'rpc-async' },
    // task kind is exempt in omp
    { op: 'register', key: 'async:1:sub1', taskKind: 'task', title: 'sub' },
    { op: 'settle', key: 'rpc:async:0', taskKind: 'rpc-async', onUnderflow: 'ignore' },
    { op: 'settle', key: 'async:1:job1', taskKind: 'bash', onUnderflow: 'ignore' },
    { op: 'rollback' },
  ],
  claude: [
    { op: 'register', key: 'tu-bg-1', taskKind: 'local_bash', title: 'sleep 5' },
    { op: 'register', key: 'tu-bg-1', taskKind: 'local_bash', title: 'dup' },
    { op: 'settle', key: 'tu-bg-1', taskKind: 'local_bash', onUnderflow: 'compensate', expectContinuation: true },
    // Late duplicate after settle is tombstone-rejected
    { op: 'register', key: 'tu-bg-1', taskKind: 'local_bash', title: 'late' },
    { op: 'claim' },
    { op: 'register', key: 'mon-1', taskKind: 'monitor', title: 'watch' },
    { op: 'settle', key: 'mon-1', taskKind: 'monitor', onUnderflow: 'ignore', expectContinuation: false },
    { op: 'rollback' },
  ],
  codex: [
    { op: 'register', key: 'thread-1', taskKind: 'subagent', title: 'explore' },
    { op: 'settle', key: 'thread-1', taskKind: 'subagent', onUnderflow: 'ignore' },
    // retiredMax: 0 allows thread reuse immediately
    { op: 'register', key: 'thread-1', taskKind: 'subagent', title: 'explore-2' },
    { op: 'drain' },
    { op: 'settle', key: 'thread-1', taskKind: 'subagent', onUnderflow: 'ignore' },
  ],
  kimi: [
    { op: 'register', key: 'k-bg-1', taskKind: 'shell', title: 'sleep' },
    { op: 'settle', key: 'k-bg-1', taskKind: 'shell', onUnderflow: 'compensate', expectContinuation: true },
    { op: 'ttl', advanceMs: 30_005 },
    { op: 'rollback' },
  ],
  opencode: [
    { op: 'register', key: 'oc-bg-1', taskKind: 'subagent', title: 'bg' },
    { op: 'settle', key: 'oc-bg-1', taskKind: 'subagent', onUnderflow: 'ignore' },
    { op: 'drain' },
  ],
  dsh: [
    { op: 'register', key: 'wf-1', taskKind: 'workflow', title: 'wf' },
    { op: 'settle', key: 'wf-1', taskKind: 'workflow', onUnderflow: 'ignore' },
    { op: 'rollback' },
  ],
  antigravity: [
    { op: 'register', key: 'task-1', taskKind: 'command', title: 'cmd-1' },
    { op: 'revoke', key: 'task-1' },
    { op: 'register', key: 'task-2', taskKind: 'command', title: 'cmd-2' },
    { op: 'settle', key: 'task-2', taskKind: 'command', onUnderflow: 'compensate', expectContinuation: true },
    { op: 'ttl', advanceMs: 30_005 },
  ],
  pi: [
    { op: 'register', key: 'pi-1', title: 'unnamed' },
    { op: 'settle', key: 'pi-1', onUnderflow: 'ignore' },
    { op: 'rollback' },
  ],
};

function stepToEvidence(step: BgScenarioStep, nowMs: number): BackgroundEvidence | undefined {
  switch (step.op) {
    case 'register':
      return {
        kind: 'bg.evidence',
        action: 'dispatched',
        ...(step.key !== undefined ? { key: step.key } : {}),
        ...(step.taskKind !== undefined ? { taskKind: step.taskKind } : {}),
        ...(step.title !== undefined ? { title: step.title } : {}),
        atMs: nowMs,
      };
    case 'settle':
      return {
        kind: 'bg.evidence',
        action: 'completed',
        ...(step.key !== undefined ? { key: step.key } : {}),
        ...(step.taskKind !== undefined ? { taskKind: step.taskKind } : {}),
        ...(step.title !== undefined ? { title: step.title } : {}),
        ...(step.expectContinuation !== undefined ? { expectContinuation: step.expectContinuation } : {}),
        ...(step.onUnderflow !== undefined ? { underflowPolicy: step.onUnderflow } : {}),
        atMs: nowMs,
      };
    case 'revoke':
      return { kind: 'bg.evidence', action: 'revoked', key: step.key, atMs: nowMs };
    case 'claim':
      return { kind: 'bg.evidence', action: 'continuation-claimed', atMs: nowMs };
    case 'ttl':
      return { kind: 'bg.evidence', action: 'ttl-sweep', atMs: nowMs };
    case 'rollback':
      return { kind: 'bg.evidence', action: 'epoch-reset', atMs: nowMs };
    default:
      return undefined;
  }
}

describe('K1 BackgroundLedger v2 shadow parity across all 8 engines', () => {
  it('produces 0 mismatches between runtime BackgroundLedger(profile) and pure reduceBackgroundKernel', () => {
    const engineIds = Object.keys(ENGINE_PLUGINS) as EngineId[];
    expect(engineIds).toHaveLength(8);

    for (const engine of engineIds) {
      const resolved = resolvePluginProtocolProfile(engine)!;
      let clock = 10_000;
      const timers = new Map<number, { fn: () => void; at: number }>();
      let nextHandle = 1;

      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k1-${engine}`,
        engine,
        kernel: 'background',
        now: () => clock,
      });

      const ledger = new BackgroundLedger(
        {
          emit: (snap) => comparator.recordLegacy({ type: 'background.status', ...snap }),
        },
        {
          profile: resolved.background,
          clock: {
            now: () => clock,
            setTimeout: (fn, ms) => {
              const id = nextHandle++;
              timers.set(id, { fn, at: clock + ms });
              return id;
            },
            clearTimeout: (handle) => {
              timers.delete(handle as number);
            },
          },
        },
      );

      let pureState = createInitialBackgroundState();

      for (const step of ENGINE_SCENARIOS[engine]) {
        if (step.advanceMs) clock += step.advanceMs;
        switch (step.op) {
          case 'register':
            ledger.register(step.key, {
              ...(step.title !== undefined ? { title: step.title } : {}),
              ...(step.taskKind !== undefined ? { taskKind: step.taskKind } : {}),
            });
            break;
          case 'settle':
            ledger.settle({
              ...(step.key !== undefined ? { key: step.key } : {}),
              ...(step.title !== undefined ? { title: step.title } : {}),
              ...(step.taskKind !== undefined ? { taskKind: step.taskKind } : {}),
              onUnderflow: step.onUnderflow ?? 'ignore',
              ...(step.expectContinuation !== undefined ? { expectContinuation: step.expectContinuation } : {}),
            });
            break;
          case 'revoke':
            if (step.key) ledger.revoke(step.key);
            break;
          case 'claim':
            ledger.claimPending();
            break;
          case 'settle-cont':
            ledger.settleOnContinuation();
            break;
          case 'drain':
            ledger.drain();
            break;
          case 'rollback':
            ledger.rollback();
            break;
          case 'ttl':
            ledger.sweepExpired(clock);
            break;
        }

        const ev = stepToEvidence(step, clock);
        const pureStep = ev
          ? reduceBackgroundKernel(pureState, ev, resolved.background, clock)
          : reduceBackgroundKernel(pureState, { kind: 'bg.evidence.ext', op: 'drain' }, resolved.background, clock);
        pureState = pureStep.state;
        for (const out of pureStep.events) {
          comparator.recordKernel({
            type: 'background.status',
            change: out.change,
            alive: out.alive,
            pending: out.pending,
            ...(out.title !== undefined ? { title: out.title } : {}),
          });
        }
      }

      const sum = comparator.summary();
      expect(sum.mismatched, `${engine} K1 shadow mismatches`).toBe(0);
      expect(sum.pendingLegacy, `${engine} pendingLegacy`).toBe(0);
      expect(sum.pendingKernel, `${engine} pendingKernel`).toBe(0);
    }
  });
});
