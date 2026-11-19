import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import { classifyAntigravityStartFailure } from './antigravityAdapterTurnFlow';
import {
  AntigravityInteractionCoordinator,
  type PendingElicitation,
  type PendingPermission,
} from './antigravityAdapterInteractions';
import { AcpSessionCore } from '../acp/acpSessionCore';
import { DialectCensusTracker, TurnLifecycleKernel } from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import { TurnWatchdog } from '../turnWatchdog';

const fakeQuota = (kind: 'auth-required' | 'restricted' | 'unavailable'): AntigravityQuotaClassifier => ({
  quotaNotice: () => undefined,
  classifyAccountError: () => kind,
});

describe('antigravityAdapterHelpers', () => {
  it('classifyAntigravityStartFailure 分别归类 auth / restricted / modelUnavailable / startFailed', () => {
    const auth = classifyAntigravityStartFailure({
      error: Object.assign(new Error('authentication required'), { code: -32000 }),
      quota: fakeQuota('unavailable'),
      accountSlot: 2,
      stderrTail: [],
    });
    expect(auth.startCode).toBe('antigravity-auth-required');
    expect(auth.statusReason).toBe('auth-required');
    expect(auth.ingestError).toBe(true);
    expect(auth.message).toContain('2');

    const restricted = classifyAntigravityStartFailure({
      error: new Error('account suspended'),
      quota: fakeQuota('restricted'),
      stderrTail: [],
    });
    expect(restricted.startCode).toBe('antigravity-account-restricted');
    expect(restricted.statusReason).toBe('account-restricted');
    expect(restricted.ingestError).toBe(true);

    const modelUnavailable = classifyAntigravityStartFailure({
      error: new Error('model is not available on this tier'),
      quota: fakeQuota('unavailable'),
      stderrTail: [],
    });
    expect(modelUnavailable.startCode).toBe('antigravity-model-unavailable');
    expect(modelUnavailable.statusReason).toBe('model-unavailable');
    expect(modelUnavailable.ingestError).toBe(false);

    const startFailed = classifyAntigravityStartFailure({
      error: new Error('spawn failure'),
      quota: fakeQuota('unavailable'),
      stderrTail: ['line1', 'line2'],
    });
    expect(startFailed.startCode).toBe('antigravity-start-failed');
    expect(startFailed.statusReason).toBe('start-failed');
    expect(startFailed.message).toContain('line2');
  });

  it('emitRunningWhenSettled 与 cancelPendingRequests 结清全部待答卡片', () => {
    const events: unknown[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'agy-helper-test',
      engine: 'antigravity',
      emit: (ev) => events.push(ev),
    });
    const core = new AcpSessionCore<PendingPermission, SessionConfigOption>({
      toolCards: kernel.toolCards,
      getCwd: () => '/tmp',
    });
    const questions = new QuestionFlowController<PendingElicitation>({ emit: () => undefined });
    const watchdog = new TurnWatchdog(() => 5, () => undefined, () => undefined);
    const resumeSpy = vi.spyOn(watchdog, 'resume');
    const resolvePerm = vi.fn();
    core.pendingPermissions.set('p1', { requestId: 'p1', resolve: resolvePerm });

    const coordinator = new AntigravityInteractionCoordinator({
      core,
      kernel,
      questions,
      turnWatchdog: watchdog,
      dialectCensus: new DialectCensusTracker('antigravity'),
      getTurnId: () => 1,
      isTurnActive: () => true,
      isUnattended: () => false,
      isYolo: () => false,
      adoptSelfResumedTurn: () => undefined,
      markTurnVisibleOutput: () => undefined,
      nextElicitationId: () => 'elicitation-1',
    });

    coordinator.emitRunningWhenSettled();
    expect(resumeSpy).not.toHaveBeenCalled();

    coordinator.cancelPendingRequests('cancel');
    expect(resolvePerm).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } });
    coordinator.emitRunningWhenSettled();
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    kernel.dispose({ settleOpenTurn: false });
  });
});
