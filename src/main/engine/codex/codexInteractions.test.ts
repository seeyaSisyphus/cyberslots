import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { decodeCodexServerRequest } from './dialect';
import { CodexInteractions, type CodexInteractionsHost } from './codexInteractions';
function createHost(overrides: Partial<CodexInteractionsHost> = {}): {
  host: CodexInteractionsHost;
  events: EngineEvent[];
  busyAdd: ReturnType<typeof vi.fn>;
  busyRemove: ReturnType<typeof vi.fn>;
} {
  const events: EngineEvent[] = [];
  const busyAdd = vi.fn();
  const busyRemove = vi.fn();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'codex-interactions-test',
    engine: 'codex',
    emit: (ev) => events.push(ev),
  });
  const host: CodexInteractionsHost = {
    kernel,
    getTurnId: () => 3,
    isTurnRunning: () => true,
    isDisposed: () => false,
    isUnattended: () => false,
    feedWatchdog: vi.fn(),
    pauseWatchdog: vi.fn(),
    resumeWatchdog: vi.fn(),
    subagentTagForThread: () => '',
    busyAdd,
    busyRemove,
    ...overrides,
  };
  return { host, events, busyAdd, busyRemove };
}

describe('CodexInteractions', () => {
  it('handles approval server request, resolution, and cancellation ids', async () => {
    const { host, events, busyAdd, busyRemove } = createHost();
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/commandExecution/requestApproval', {
      itemId: 'cmd-1',
      command: 'npm test',
      reason: 'run suite',
      availableDecisions: ['accept', 'decline'],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 42);
    const req = events.find((e) => e.type === 'permission.request');
    expect(req).toBeDefined();
    expect(busyAdd).toHaveBeenCalledTimes(1);
    expect(interactions.pendingCancelIds()).toHaveLength(1);

    interactions.answerPermission(req!.type === 'permission.request' ? req!.requestId : '', 'accept');
    await expect(pending).resolves.toEqual({ decision: 'accept' });
    expect(busyRemove).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(true);
  });

  it('auto-accepts command approvals in unattended mode', async () => {
    const { host, events } = createHost({ isUnattended: () => true });
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/commandExecution/requestApproval', {
      itemId: 'cmd-2',
      availableDecisions: ['accept', 'decline'],
    });
    const result = await interactions.handleDecodedServerRequest(reqOut.request);
    expect(result).toEqual({ decision: 'accept' });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
  });

  it('reconciles multi-step question flow and serverRequest/resolved', async () => {
    const { host, events } = createHost();
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/tool/requestUserInput', {
      itemId: 'q-item',
      questions: [
        { id: 'q1', header: 'Step 1', question: 'Mode?', options: [{ label: 'fast' }] },
        { id: 'q2', header: 'Step 2', question: 'Confirm?', options: [{ label: 'yes' }] },
      ],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 'rpc-9');
    const firstReq = events.find((e) => e.type === 'permission.request');
    expect(firstReq?.type).toBe('permission.request');
    if (firstReq?.type !== 'permission.request') return;

    interactions.answerPermission(firstReq.requestId, 'fast');
    const secondReq = events.filter((e) => e.type === 'permission.request')[1];
    expect(secondReq?.type).toBe('permission.request');
    if (secondReq?.type !== 'permission.request') return;

    interactions.answerPermission(secondReq.requestId, 'yes');
    await expect(pending).resolves.toEqual({
      answers: {
        q1: { answers: ['fast'] },
        q2: { answers: ['yes'] },
      },
    });
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(2);
  });

  it('resumes watchdog only after serverRequest/resolved clears all pending approvals and questions', async () => {
    const resumeWatchdog = vi.fn();
    const { host, events } = createHost({ resumeWatchdog });
    const interactions = new CodexInteractions(host);

    const p1 = interactions.handleDecodedServerRequest(
      decodeCodexServerRequest('item/commandExecution/requestApproval', { itemId: 'cmd-10', command: 'echo 1' }).request,
      10,
    );
    const q1 = interactions.handleDecodedServerRequest(
      decodeCodexServerRequest('item/tool/requestUserInput', {
        itemId: 'q-11',
        questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'yes' }] }],
      }).request,
      11,
    );

    interactions.settleResolvedServerRequest('10');
    await expect(p1).resolves.toEqual({ decision: 'cancel' });
    expect(resumeWatchdog).not.toHaveBeenCalled();

    interactions.settleResolvedServerRequest('11');
    await expect(q1).resolves.toEqual({ answers: {} });
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(2);
  });

  it('deduplicates warnings and filters under-development noise', () => {
    const { host, events } = createHost();
    const interactions = new CodexInteractions(host);

    interactions.surfaceEngineWarning({
      method: 'configWarning',
      summary: 'Under-development features enabled: multi_agent',
    });
    interactions.surfaceEngineWarning({ method: 'configWarning', summary: 'Custom MCP server warning' });
    interactions.surfaceEngineWarning({ method: 'configWarning', summary: 'Custom MCP server warning' });
    const notices = events.filter((e) => e.type === 'system.notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: 'system.notice', turnId: -1 });
  });
});
