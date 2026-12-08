import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { analyzePerfEvents, parsePerfLogLine, type PerfLogEntry } from './perfLogAnalysis';

const event = (ts: string, scope: string, msg: string, data: Record<string, unknown> = {}, level = 'warn'): PerfLogEntry => ({ ts, scope, msg, data, level });

describe('perfLogAnalysis', () => {
  it('replays the deidentified 2026-12-07 production-shaped fixture with exact 97/58 counts and cost stages', () => {
    const entries = readFileSync(join(process.cwd(), 'test/fixtures/perf/2026-12-07-deidentified.jsonl'), 'utf8')
      .split(/\r?\n/u).filter(Boolean).map((line) => parsePerfLogLine(line));
    expect(entries.every((entry) => entry !== null)).toBe(true);
    const validEntries = entries.filter((entry) => entry !== null);
    expect(validEntries).toHaveLength(155);
    const result = analyzePerfEvents(validEntries);
    expect(result.hotPaths.snapshots.slowLargeCount).toBe(97);
    expect(result.hotPaths.snapshots.residentElevatedCount).toBe(58);
    expect(result.hotPaths.snapshots.maxBytes).toBeGreaterThan(40 * 1024 * 1024);
    expect(result.hotPaths.snapshots.maxWriteMs).toBeGreaterThanOrEqual(1299);
    expect(result.hotPaths.snapshots.maxStringifyMs).toBeGreaterThanOrEqual(759.4);
    expect(result.hotPaths.snapshots.totalWriteMs).toBeGreaterThan(1000);
    expect(result.hotPaths.recurrent.some((item) => item.count === 97)).toBe(true);
    expect(result.incidents.some((incident) => incident.labels.includes('main-thread-block'))).toBe(true);
    expect(result.incidents.some((incident) => incident.labels.includes('v8-heap-oom-risk'))).toBe(true);
  });

  it('correlates main, IPC and renderer anomalies into an evidence-graded incident', () => {
    const result = analyzePerfEvents([
      event('2026-12-08T00:00:00.000Z', 'perf.main', 'event loop stall', { maxLagMs: 240, p95LagMs: 90 }),
      event('2026-12-08T00:00:30.000Z', 'perf.main', 'memory pressure', { heapUsedMb: 700, largeObjectMb: 160, processCount: 28 }),
      event('2026-12-08T00:01:00.000Z', 'perf.ipc', 'ipc slow', { channel: 'session:messages', ms: 180 }),
      event('2026-12-08T00:01:30.000Z', 'perf.renderer', 'renderer jank', { maxTaskMs: 220 }),
    ]);
    expect(result.incidents).toHaveLength(1);
    const incident = result.incidents[0]!;
    expect(incident.labels).toEqual(expect.arrayContaining(['v8-heap-oom-risk', 'main-thread-block', 'ipc-or-rpc-slow', 'process-bloat', 'renderer-jank']));
    expect(incident.evidenceLevel).toBe('high');
    expect(incident.guidance.some((line) => line.includes('BP-ENG-042'))).toBe(true);
    expect(result.mainHealth.heapUsedPeakMb).toBe(700);
    expect(result.mainHealth.largeObjectPeakMb).toBe(160);
    expect(result.mainHealth.processCountPeak).toBe(28);
    expect(result.hotPaths.ipcTop.max).toBe(180);
    expect(result.rendererMobile.renderer.jankCount).toBe(1);
  });

  it('splits incidents by time and session and honors appOnly/session/top filters', () => {
    const entries = [
      event('2026-12-08T00:00:00.000Z', 'perf.ipc', 'ipc slow', { sessionId: 'a', channel: 'a', ms: 200 }),
      event('2026-12-08T00:01:00.000Z', 'perf.ipc', 'ipc slow', { sessionId: 'b', channel: 'b', ms: 300 }),
      event('2026-12-08T00:04:00.000Z', 'system.device', 'Device overload detected', { cpu: 95 }),
      event('2026-12-08T00:05:00.000Z', 'perf.ipc', 'ipc slow', { sessionId: 'a', channel: 'a', ms: 400 }),
    ];
    const result = analyzePerfEvents(entries, { top: 1 });
    expect(result.incidents).toHaveLength(3);
    expect(result.hotPaths.recurrent).toHaveLength(1);
    const onlyA = analyzePerfEvents(entries, { sessionId: 'a' });
    expect(onlyA.hotPaths.ipcTop.count).toBe(2);
    expect(onlyA.incidents.every((incident) => incident.sessionIds.every((id) => id === 'a'))).toBe(true);
    const appOnly = analyzePerfEvents(entries, { appOnly: true });
    expect(appOnly.incidents.every((incident) => !incident.labels.includes('external-cpu-pressure'))).toBe(true);
  });

  it('excludes normal RPC traffic, only attributes external pressure with verdict evidence, and counts legacy rehydrates', () => {
    const entries = [
      event('2026-12-08T00:00:00.000Z', 'remote', 'rpc ok', { method: 'device.ping', ms: 0 }, 'info'),
      event('2026-12-08T00:00:05.000Z', 'remote', 'rpc ok', { method: 'session.list', ms: 2 }, 'info'),
      event('2026-12-08T00:00:10.000Z', 'system.device', 'Device overload detected', { cpu: 99 }),
      event('2026-12-08T00:00:15.000Z', 'system.diag', 'high load diagnosis captured', { verdict: 'app-dominated' }),
      event('2026-12-08T00:00:20.000Z', 'chat', 'desktop envelope seq gap; resyncing session', { sessionId: 's1' }),
      event('2026-12-08T00:00:25.000Z', 'chat', 'message view digest mismatch; rehydrate', { sessionId: 's1' }),
      event('2026-12-08T00:00:30.000Z', 'remote', 'rpc slow', { method: 'session.changesList', ms: 1200 }),
    ];
    const result = analyzePerfEvents(entries);
    expect(result.hotPaths.recurrent.every((item) => !item.signature.includes('rpc ok'))).toBe(true);
    expect(result.hotPaths.recurrent.some((item) => item.signature.includes('rpc slow'))).toBe(true);
    expect(result.incidents.every((incident) => !incident.labels.includes('external-cpu-pressure'))).toBe(true);
    expect(result.rendererMobile.renderer.rehydrateCount).toBe(2);
    expect(result.incidents.some((incident) => incident.labels.includes('renderer-jank'))).toBe(true);

    const external = analyzePerfEvents([
      event('2026-12-08T00:00:35.000Z', 'system.diag', 'high load diagnosis captured', { verdict: 'external-dominated' }),
    ]);
    expect(external.incidents[0]?.labels).toContain('external-cpu-pressure');
  });

  it('exposes unknown signatures as unmapped while routing new performance guards to scenarios', () => {
    const result = analyzePerfEvents([
      event('2026-12-08T00:00:00.000Z', 'perf.store', 'future degradation signature', { sessionId: 's1', ms: 20 }),
      event('2026-12-08T00:00:01.000Z', 'perf.store', 'unoffloaded large field', { sessionId: 's1', estimatedBytes: 70000 }),
      event('2026-12-08T00:00:02.000Z', 'perf.ipc', 'payload bloat', { channel: 'session:list', estimatedBytes: 600000 }),
      event('2026-12-08T00:00:03.000Z', 'perf.main', 'event loop stall', { maxLagMs: 250 }),
      event('2026-12-08T00:00:04.000Z', 'perf.main', 'memory pressure', { heapUsedMb: 600 }),
      event('2026-12-08T00:00:05.000Z', 'perf.main', 'process bloat', { processCount: 30 }),
      event('2026-12-08T00:00:06.000Z', 'perf.ipc', 'future IPC degradation', { channel: 'future', ms: 20 }),
      event('2026-12-08T00:00:07.000Z', 'perf.remote', 'future remote degradation', { method: 'future', ms: 20 }),
    ]);
    expect(result.unmappedSignatures).toHaveLength(3);
    expect(result.unmappedSignatures.some((item) => item.signature === 'perf.store:future degradation signature' && item.count === 1)).toBe(true);
    expect(result.unmappedSignatures.some((item) => item.signature === 'perf.ipc:future IPC degradation:future')).toBe(true);
    expect(result.unmappedSignatures.some((item) => item.signature === 'perf.remote:future remote degradation:future')).toBe(true);
    expect(result.hotPaths.recurrent.some((item) => item.scenario === 'unknown-large-field-sidecar' && item.maxBytes === 70000)).toBe(true);
    expect(result.hotPaths.recurrent.some((item) => item.scenario === 'channel-payload-guard' && item.maxBytes === 600000)).toBe(true);
    expect(result.hotPaths.recurrent.some((item) => item.scenario === 'main-event-loop-budget')).toBe(true);
    expect(result.hotPaths.recurrent.some((item) => item.scenario === 'main-memory-budget')).toBe(true);
    expect(result.hotPaths.recurrent.some((item) => item.scenario === 'managed-runtime-resources')).toBe(true);
    expect(result.hotPaths.recurrent.every((item) => item.scenario !== 'perf-diagnostics-timeline')).toBe(true);
  });

  it('parses old and new event shapes, rejects bad lines and avoids normal-window incidents', () => {
    expect(parsePerfLogLine('not-json')).toBeNull();
    expect(parsePerfLogLine('{"ts":"bad","scope":"x","msg":"y"}')).toBeNull();
    const normal = parsePerfLogLine(JSON.stringify(event('2026-12-08T00:00:00.000Z', 'perf.main', 'window', { heapUsedMb: 100, largeObjectMb: 2, processCount: 4 }, 'info')))!;
    const result = analyzePerfEvents([normal]);
    expect(result.incidents).toHaveLength(0);
    expect(result.mainHealth.firstWindow?.count).toBe(1);
    expect(result.mainHealth.lastWindow?.count).toBe(1);
  });
});
