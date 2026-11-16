import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpControlPlane } from './ompControlPlane';
import type { OmpFrame } from './rpcTransport';

function setup(unattended = false) {
  const events: EngineEvent[] = [];
  const sent: OmpFrame[] = [];
  const requestMock = vi.fn().mockResolvedValue({ success: true });
  const kernel = new TurnLifecycleKernel({
    sessionId: 'cp-test',
    engine: 'omp',
    emit: (e) => events.push(e),
  });
  const turnWatchdog = new TurnWatchdog(() => 5, () => {}, () => {});
  const approvalMode = new OmpApprovalMode('default', {
    hasActiveTurn: () => true,
    hasSession: () => true,
    isDisposed: () => false,
    emitModes: () => {},
    pendingApprovalIds: () => [],
    approve: () => {},
    respawn: async () => 'default',
    reportError: () => {},
    reportStatus: () => {},
    logError: () => {},
  });

  const cp = new OmpControlPlane({
    kernel,
    turnWatchdog,
    approvalMode,
    getCwd: () => '/tmp/project',
    getUnattended: () => unattended,
    getHostMcpServers: () => undefined,
    getTurnId: () => 1,
    hasActiveTurn: () => true,
    getTransport: () => ({
      send: (f) => {
        sent.push(f);
      },
      request: requestMock,
      maxOutboundBytes: 64 * 1024,
    }),
    requireTransport: () => ({ request: requestMock }),
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitQuestionRequest: (req) => events.push({ type: 'permission.request', ...req, isQuestion: true }),
  });

  return { cp, events, sent, requestMock };
}

describe('OmpControlPlane', () => {
  it('routes approval requests and answers by exact option value', () => {
    const { cp, events, sent } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'ui-1',
      method: 'select',
      title: 'Allow tool: bash ls',
      options: ['Approve', 'Deny'],
    });
    expect(events.some((e) => e.type === 'permission.request' && !e.isQuestion && e.requestId === 'ui-1')).toBe(true);
    cp.answerPermission('ui-1', 'Approve', 'ok', 'ok');
    expect(sent).toContainEqual({ type: 'extension_ui_response', id: 'ui-1', value: 'Approve' });
  });

  it('collects rich ask answers and rejects URI requests explicitly', () => {
    const { cp, events, sent } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'ask-1',
      method: 'ask',
      questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    expect(events.some((e) => e.type === 'permission.request' && e.isQuestion && e.requestId === 'ask-1#0')).toBe(true);
    cp.answerPermission('ask-1#0', 'A', undefined, undefined);
    expect(sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'ask-1',
      answers: [{ id: 'q1', selectedOptions: ['A'] }],
    });

    cp.onHostUriRequest({ type: 'host_uri_request', id: 'uri-1', operation: 'read', url: 'foo://bar' });
    expect(sent).toContainEqual({
      type: 'host_uri_result',
      id: 'uri-1',
      isError: true,
      error: 'Cyberslots publishes no URI schemes',
    });
  });
});
