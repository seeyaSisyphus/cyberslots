import { describe, expect, it } from 'vitest';
import { DialectCensusTracker } from '../../ir';
import { KNOWN_IGNORED_ITEMS, KNOWN_IGNORED_NOTIFICATIONS } from '../codexWire';
import { decodeCodexWireResult } from '../codexWireDecoder';
import {
  CODEX_ITEM_CATALOG,
  CODEX_NOTIFICATION_CATALOG,
  CODEX_SERVER_REQUEST_CATALOG,
  CODEX_SUBAGENT_EXTRA_HANDLED,
  decodeCodexInboundNotification,
} from './index';

describe('codex dialect catalog and unified inbound decoder', () => {
  it('derives legacy KNOWN_IGNORED sets from catalog truth tables without dual maintenance', () => {
    expect(KNOWN_IGNORED_NOTIFICATIONS).toEqual(new Set(CODEX_NOTIFICATION_CATALOG.listKnownTypes().ignored));
    expect(KNOWN_IGNORED_ITEMS).toEqual(new Set(CODEX_ITEM_CATALOG.listKnownTypes().ignored));
    expect(CODEX_SERVER_REQUEST_CATALOG.isHandled('item/tool/requestUserInput')).toBe(true);
    expect(CODEX_SUBAGENT_EXTRA_HANDLED.has('thread/started')).toBe(true);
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
});
