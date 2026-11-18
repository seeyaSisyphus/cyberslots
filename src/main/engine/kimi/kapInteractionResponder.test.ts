import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';

import { KapInteractionLifecycle, KapInteractionResponder } from './kapInteractionResponder';

function makeLifecycle() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'kap-interaction-test',
    engine: 'kimi',
    emit: (e) => events.push(e),
  });
  const lifecycle = new KapInteractionLifecycle({
    pendingApprovals: new Set(['int-a1']),
    planOptionLabels: new Map(),
    questionFlows: new Map(),
    questionSteps: new Map(),
    emitFrame: (frame) => kernel.applyIntent(frame),
    markResolved: vi.fn(),
    audit: vi.fn(),
    resumeWatchdog: vi.fn(),
    busy: () => false,
    agentIds: () => ['main'],
    sessionId: () => 'sess-1',
    api: async () => ({}),
  });
  return { lifecycle, events };
}

describe('KapInteractionLifecycle approval answer echo', () => {
  it('审批成功收卡回带 optionId/note，折叠层不再当取消', () => {
    const { lifecycle, events } = makeLifecycle();
    lifecycle.resolve('int-a1', { optionId: 'once', note: '允许这次' });

    expect(events).toContainEqual({
      type: 'permission.resolved',
      requestId: 'int-a1',
      optionId: 'once',
      note: '允许这次',
    });
  });

  it('取消审批保持裸 resolved', () => {
    const { lifecycle, events } = makeLifecycle();
    lifecycle.resolve('int-a1');

    expect(events).toContainEqual({ type: 'permission.resolved', requestId: 'int-a1' });
  });
});

describe('KapInteractionResponder approval echo pass-through', () => {
  it('POST 成功后才收卡，并把本次作答原样交给 lifecycle', async () => {
    const resolve = vi.fn();
    const post = vi.fn(async () => ({}));
    const responder = new KapInteractionResponder({
      session: () => ({ sessionId: 'sess-1' }),
      post,
      notice: vi.fn(),
      audit: vi.fn(),
      resolve,
    });

    responder.respondApproval('int-a1', { optionId: 'once', note: 'ok', selectedLabel: 'Allow' });
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));

    expect(post.mock.invocationCallOrder[0]).toBeLessThan(resolve.mock.invocationCallOrder[0]!);
    expect(resolve).toHaveBeenCalledWith('int-a1', { optionId: 'once', note: 'ok' });
  });
});
