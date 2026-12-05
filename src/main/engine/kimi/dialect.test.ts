import { describe, expect, it } from 'vitest';
import {
  KAP_EVENT_CATALOG,
  KAP_GLOBAL_EVENT_CATALOG,
  KAP_WS_ENVELOPE_CATALOG,
} from './dialect';
import { decodeKimiWireResult } from './kimiWireDecoder';

describe('kimi dialect catalogs and wire classification', () => {
  it('defines disjoint handled and ignored sets across event stream, global, and ws catalogs', () => {
    for (const cat of [KAP_EVENT_CATALOG, KAP_GLOBAL_EVENT_CATALOG, KAP_WS_ENVELOPE_CATALOG]) {
      const known = cat.listKnownTypes();
      for (const h of known.handled) {
        expect(cat.isIgnored(h)).toBe(false);
      }
    }
    expect(KAP_EVENT_CATALOG.isIgnored('turn.step.started')).toBe(true);
    expect(KAP_GLOBAL_EVENT_CATALOG.isIgnored('event.workspace.updated')).toBe(true);
    expect(KAP_WS_ENVELOPE_CATALOG.isHandled('turns')).toBe(true);
    expect(KAP_WS_ENVELOPE_CATALOG.isIgnored('ping')).toBe(true);
  });

  it('surfaces safe-ignore, unknown, and parse-fail issues from decodeKimiWireResult', () => {
    const ignoredDefault = decodeKimiWireResult({ type: 'ping' }, { turnId: 1 });
    expect(ignoredDefault.issues).toEqual([]);

    const ignoredExplicit = decodeKimiWireResult({ type: 'ping' }, { turnId: 1, emitSafeIgnoreIssue: true });
    expect(ignoredExplicit.issues).toMatchObject([
      { kind: 'safe-ignore', engine: 'kimi', detail: 'kap-ws:ping', severity: 'info' },
    ]);

    const unknown = decodeKimiWireResult({ type: 'future.ws.frame' }, { turnId: 1 });
    expect(unknown.issues).toMatchObject([
      { kind: 'unknown', engine: 'kimi', detail: 'kap-ws:future.ws.frame' },
    ]);

    const parseFail = decodeKimiWireResult('bad', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([
      { kind: 'parse-fail', engine: 'kimi', detail: 'invalid-kimi-wire-envelope' },
    ]);
  });

  it('登记 kimi-code 2.9.0 新增的 ui_preferences 全局广播（未知帧会误报兼容告警）', () => {
    expect(KAP_GLOBAL_EVENT_CATALOG.isIgnored('ui_preferences')).toBe(true);
    expect(KAP_WS_ENVELOPE_CATALOG.isIgnored('ui_preferences')).toBe(true);
    const decoded = decodeKimiWireResult(
      { type: 'ui_preferences', revision: 3, changed: { theme: 'dark' } },
      { turnId: 1 },
    );
    expect(decoded.issues).toEqual([]);
  });

  it('classifies KAP 1.0 (2.7.0) context, session, invalidated, config, and host telemetry cleanly', () => {
    expect(KAP_GLOBAL_EVENT_CATALOG.isHandled('invalidated')).toBe(true);
    expect(KAP_GLOBAL_EVENT_CATALOG.isHandled('config')).toBe(true);
    expect(KAP_GLOBAL_EVENT_CATALOG.isHandled('session')).toBe(true);
    expect(KAP_GLOBAL_EVENT_CATALOG.isIgnored('workspace')).toBe(true);
    expect(KAP_GLOBAL_EVENT_CATALOG.isIgnored('event.host.changed')).toBe(true);

    expect(KAP_WS_ENVELOPE_CATALOG.isHandled('context')).toBe(true);
    for (const ignored of ['session', 'workspace', 'invalidated', 'config', 'event.capability.changed', 'event.host.changed']) {
      expect(KAP_WS_ENVELOPE_CATALOG.isIgnored(ignored)).toBe(true);
    }
  });
});
