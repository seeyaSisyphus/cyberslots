import { describe, expect, it } from 'vitest';
import { DialectCensusTracker } from '../../ir';
import { decodeCodexWireResult } from '../codexWireDecoder';
import {
  CODEX_ITEM_CATALOG,
  CODEX_NOTIFICATION_CATALOG,
  CODEX_SERVER_REQUEST_CATALOG,
  CODEX_SUBAGENT_EXTRA_HANDLED,
  decodeCodexInboundNotification,
  decodeCodexServerRequest,
} from './index';
describe('codex dialect catalog and unified inbound decoder', () => {
  it('owns ignored/handled catalogs and decodes server requests cleanly', () => {
    expect(CODEX_NOTIFICATION_CATALOG.isIgnored('thread/status/changed')).toBe(true);
    expect(CODEX_NOTIFICATION_CATALOG.isIgnored('item/commandExecution/outputDelta')).toBe(true);
    expect(CODEX_NOTIFICATION_CATALOG.isIgnored('item/fileChange/outputDelta')).toBe(true);
    expect(CODEX_ITEM_CATALOG.isIgnored('reasoning')).toBe(true);
    expect(CODEX_SERVER_REQUEST_CATALOG.isHandled('item/tool/requestUserInput')).toBe(true);
    expect(CODEX_SUBAGENT_EXTRA_HANDLED.has('thread/started')).toBe(true);
    const census = new DialectCensusTracker('codex');
    const reqOut = decodeCodexServerRequest('item/commandExecution/requestApproval', { itemId: 'c1', command: 'ls' }, census);
    expect(reqOut.result.issues).toEqual([]);
    expect(reqOut.request).toMatchObject({ kind: 'approval', approvalKind: 'commandExecution', command: 'ls' });
    const badReq = decodeCodexServerRequest('unknown/serverMethod', {}, census);
    expect(badReq.request).toEqual({ kind: 'unsupported', method: 'unknown/serverMethod' });
    expect(badReq.result.issues).toMatchObject([{ kind: 'unknown', engine: 'codex', detail: 'serverRequest:unknown/serverMethod' }]);
  });
  it('tracks census frames, safe-ignores telemetry/Delta suffixes, and surfaces unknown drift', () => {
    const census = new DialectCensusTracker('codex');

    const ignored = decodeCodexInboundNotification('thread/status/changed', { status: 'active' }, {
      turnId: 1,
      census,
    });
    expect(ignored.notification).toEqual({
      kind: 'ignored',
      method: 'thread/status/changed',
      reason: CODEX_NOTIFICATION_CATALOG.ignoreReason('thread/status/changed')!,
    });
    expect(ignored.result.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'codex', detail: 'notification:thread/status/changed', severity: 'info' },
    ]);

    const deltaFallback = decodeCodexInboundNotification('custom/streamDelta', { delta: 'x' }, {
      turnId: 1,
      census,
    });
    expect(deltaFallback.notification).toMatchObject({ kind: 'ignored', method: 'custom/streamDelta' });
    expect(deltaFallback.result.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'codex', detail: 'notification:custom/streamDelta', severity: 'info' },
    ]);

    const unknownNotif = decodeCodexInboundNotification('thread/futureEvent', { foo: 1 }, {
      turnId: 1,
      census,
    });
    expect(unknownNotif.notification).toEqual({ kind: 'unknown', method: 'thread/futureEvent' });
    expect(unknownNotif.result.issues).toMatchObject([
      { kind: 'unknown', engine: 'codex', detail: 'notification:thread/futureEvent' },
    ]);

    const unknownItem = decodeCodexInboundNotification(
      'item/completed',
      { item: { id: 'it-1', type: 'futureItemKind' } },
      { turnId: 1, census },
    );
    expect(unknownItem.notification).toMatchObject({ kind: 'item', item: { kind: 'unknown', rawType: 'futureItemKind' } });
    expect(unknownItem.result.issues).toMatchObject([
      { kind: 'unknown', engine: 'codex', detail: 'item:futureItemKind' },
    ]);

    const subStarted = decodeCodexInboundNotification(
      'thread/started',
      { threadId: 'sub-1', thread: { agentRole: 'reviewer' } },
      { turnId: 1, parentThreadId: 'parent-1', census },
    );
    expect(subStarted.notification).toMatchObject({
      kind: 'subagent',
      threadId: 'sub-1',
      event: { kind: 'thread.started', isGuardian: false, agentRole: 'reviewer' },
    });
    expect(subStarted.result.issues).toEqual([]);

    const report = census.snapshot();
    expect(report.frames['thread/futureEvent']).toMatchObject({ classification: 'unknown', count: 1 });
    expect(report.frames['futureItemKind']).toMatchObject({ classification: 'unknown', count: 1 });
    expect(report.frames['thread/status/changed']).toMatchObject({ classification: 'ignored', count: 1 });
  });

  it('surfaces catalog issues and intents through decodeCodexWireResult PureWireDecoder', () => {
    const ignored = decodeCodexWireResult({ method: 'thread/status/changed', params: {} }, { turnId: 1 });
    expect(ignored.intents).toEqual([]);
    expect(ignored.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'codex', detail: 'notification:thread/status/changed' },
    ]);

    const unknown = decodeCodexWireResult({ method: 'thread/futureRpc', params: { x: 1 } }, { turnId: 1 });
    expect(unknown.intents).toEqual([]);
    expect(unknown.issues).toMatchObject([
      { kind: 'unknown', engine: 'codex', detail: 'notification:thread/futureRpc' },
    ]);

    const delta = decodeCodexWireResult({ method: 'item/agentMessage/delta', params: { delta: 'ok' } }, { turnId: 2 });
    expect(delta.intents).toEqual([{ kind: 'text.delta', turnId: 2, text: 'ok' }]);
    expect(delta.issues).toEqual([]);
  });

  it('safe-ignores official ChatGPT / OpenAI app-server v2 telemetry notifications without unknown drift', () => {
    const officialMethods = [
      'account/updated',
      'account/login/completed',
      'thread/name/updated',
      'thread/compacted',
      'item/fileChange/patchUpdated',
      'item/mcpToolCall/progress',
      'item/autoApprovalReview/started',
      'item/autoApprovalReview/completed',
      'model/rerouted',
      'turn/moderationMetadata',
      'guardianWarning',
      'hook/started',
      'hook/completed',
    ] as const;
    for (const method of officialMethods) {
      expect(CODEX_NOTIFICATION_CATALOG.isIgnored(method), method).toBe(true);
      const out = decodeCodexInboundNotification(method, {}, { turnId: 1 });
      expect(out.notification).toMatchObject({ kind: 'ignored', method });
      expect(out.result.issues).toMatchObject([
        { kind: 'safe-ignore', engine: 'codex', detail: `notification:${method}`, severity: 'info' },
      ]);
    }
  });
});
