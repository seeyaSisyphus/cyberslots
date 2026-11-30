import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { OutboxStore, sanitizeOutboxRecord } from './OutboxStore';

const dirs: string[] = [];

function makeTempFile(name = 'outbox.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-store-test-'));
  dirs.push(dir);
  return join(dir, name);
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('OutboxStore', () => {
  it('persists atomically, reloads lazily, and strips transient steer flags on reload', () => {
    const filePath = makeTempFile();
    let seq = 0;
    const store1 = new OutboxStore({
      filePath,
      debounceMs: 0,
      now: () => 1000 + seq,
      newId: () => `gen-${++seq}`,
    });
    store1.enqueue({ sessionId: 's1', id: 'm1', text: 'first', goal: true });
    store1.setSteering('s1', 'm1', true, true);
    store1.enqueue({ sessionId: 's1', id: 'm2', text: 'second', source: 'cron', cronTaskName: 'nightly', effort: ' high ' });
    store1.flushSync();
    store1.dispose();

    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, Array<{ id: string }>>;
    expect(raw.s1?.map((x) => x.id)).toEqual(['m1', 'm2']);

    const store2 = new OutboxStore({ filePath, debounceMs: 0 });
    const loaded = store2.get('s1');
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({ id: 'm1', text: 'first', goal: true });
    expect(loaded[0]?.steering).toBeUndefined();
    expect(loaded[0]?.steerAcked).toBeUndefined();
    expect(loaded[0]?.commandId).toBeTruthy();
    expect(loaded[1]).toMatchObject({ id: 'm2', source: 'cron', cronTaskName: 'nightly', effort: 'high' });
    store2.dispose();
  });

  it('retains a corrupt copy and resets safely on malformed JSON', () => {
    const filePath = makeTempFile();
    writeFileSync(filePath, '{not valid json', 'utf8');

    const store = new OutboxStore({ filePath, debounceMs: 0 });
    expect(store.snapshot()).toEqual({});
    const dirFiles = readdirSync(join(filePath, '..'));
    expect(dirFiles.some((f) => f.includes('.corrupt'))).toBe(true);
    expect(existsSync(filePath)).toBe(true);
    store.dispose();
  });

  it('deduplicates by id or clientId and enforces maxPerSession', () => {
    const store = new OutboxStore({ maxPerSession: 2 });
    const r1 = store.enqueue({ sessionId: 's1', clientId: 'c1', text: 'one' });
    expect(r1.deduplicated).toBe(false);
    const rDup = store.enqueue({ sessionId: 's1', clientId: 'c1', text: 'one-again' });
    expect(rDup.deduplicated).toBe(true);
    expect(store.get('s1')).toHaveLength(1);

    store.enqueue({ sessionId: 's1', id: 'm2', text: 'two' });
    expect(() => store.enqueue({ sessionId: 's1', id: 'm3', text: 'three' })).toThrow();
  });

  it('blocks remove/move for steering items and prevents reordering ahead of active steer head', () => {
    const store = new OutboxStore();
    store.enqueue({ sessionId: 's1', id: 'a', text: 'A' });
    store.enqueue({ sessionId: 's1', id: 'b', text: 'B' });
    store.enqueue({ sessionId: 's1', id: 'c', text: 'C' });
    store.setSteering('s1', 'a', true, false);

    const blockedRemove = store.remove('s1', 'a');
    expect(blockedRemove.blocked).toBe(true);
    expect(store.get('s1').map((x) => x.id)).toEqual(['a', 'b', 'c']);

    const blockedSteerMove = store.move('s1', 'a', 'down');
    expect(blockedSteerMove.moved).toBe(false);

    // Moving 'c' toward index 0 clamps behind steering item 'a' -> index 1.
    const moved = store.move('s1', 'c', 0);
    expect(moved.moved).toBe(true);
    expect(moved.items.map((x) => x.id)).toEqual(['a', 'c', 'b']);

    // consumeHeadEligible skips steering 'a' and pops 'c'.
    const consumed = store.consumeHeadEligible('s1');
    expect(consumed.consumed?.id).toBe('c');
    expect(consumed.items.map((x) => x.id)).toEqual(['a', 'b']);
  });

  it('requeues aborted dispatch behind steering items with clean flags, preserves queue across close resetTransientFlags, and clears on delete clearSession', () => {
    const filePath = makeTempFile();
    const store = new OutboxStore({ filePath, debounceMs: 0 });
    store.enqueue({ sessionId: 's1', id: 'a', text: 'A' });
    store.enqueue({ sessionId: 's1', id: 'b', text: 'B' });
    store.setSteering('s1', 'a', true, true);

    store.requeueFront('s1', { id: 'r1', text: 'retry-head', steering: true, steerAcked: true });
    expect(store.get('s1').map((x) => x.id)).toEqual(['a', 'r1', 'b']);
    expect(store.get('s1')[1]?.steering).toBeUndefined();

    // close() resets transient steering flags without losing queued messages.
    expect(store.resetTransientFlags('s1')).toBe(true);
    expect(store.get('s1').map((x) => x.id)).toEqual(['a', 'r1', 'b']);
    expect(store.get('s1')[0]?.steering).toBeUndefined();

    // delete() clears permanently.
    const cleared = store.clearSession('s1');
    expect(cleared.map((x) => x.id)).toEqual(['a', 'r1', 'b']);
    expect(store.get('s1')).toEqual([]);
    store.dispose();
  });

  it('rejects goal conflicts and empty XAgent prompts before mutating the queue', () => {
    const store = new OutboxStore();
    const xagentDispatch = { version: 1 as const, targets: [{ engine: 'codex' as const }] };
    expect(() => store.enqueue({ sessionId: 's1', text: 'both', goal: true, xagentDispatch })).toThrow('goal_conflict');
    expect(() => store.enqueue({ sessionId: 's1', text: '  ', xagentDispatch })).toThrow('empty_prompt');
    expect(store.get('s1')).toEqual([]);

    expect(() => store.enqueue({
      sessionId: 's1', id: 'with-attachment', text: '', attachments: ['/repo/a.png'], xagentDispatch,
    })).not.toThrow();
    expect(store.get('s1')[0]?.xagentDispatch).toEqual(xagentDispatch);
  });

  it('sanitizeOutboxRecord drops malformed entries and preserves optional metadata cleanly', () => {
    let seq = 0;
    const map = sanitizeOutboxRecord(
      {
        s1: [
          null,
          { id: '', text: 'bad' },
          { id: 'ok1', text: 'hello', steering: true, steerAcked: false, source: 'cron', cronTaskName: 't1', modelId: ' kimi-k2 ', effort: ' high ' },
        ],
        empty: [],
      },
      { maxPerSession: 10, stripTransientSteer: true, now: () => 42, newId: () => `cmd-${++seq}` },
    );
    expect(map.has('empty')).toBe(false);
    expect(map.get('s1')).toEqual([
      {
        id: 'ok1',
        text: 'hello',
        commandId: 'cmd-1',
        createdAt: 42,
        source: 'cron',
        cronTaskName: 't1',
        modelId: 'kimi-k2',
        effort: 'high',
      },
    ]);
  });

  it('persists, reloads, clones, and sanitizes webDebugCard cleanly', () => {
    const file = makeTempFile();
    const card = {
      kind: 'network' as const,
      url: 'https://demo-app.example.com/ui',
      n: 22,
      prompt: '检查监控接口',
      summary: ['GET /monitor 200'],
    };
    const store = new OutboxStore({ filePath: file, debounceMs: 0 });
    store.enqueue({ sessionId: 's1', id: 'net-1', text: 'raw network report', webDebugCard: card });
    store.flushSync();
    expect(store.get('s1')[0]?.webDebugCard).toEqual(card);
    store.dispose();

    const reloaded = new OutboxStore({ filePath: file, debounceMs: 0 });
    expect(reloaded.get('s1')[0]?.webDebugCard).toEqual(card);
    reloaded.dispose();

    // Malformed webDebugCard is stripped rather than poisoning the queued item
    const sanitized = sanitizeOutboxRecord(
      {
        s1: [
          { id: 'bad-card', text: 'keep text', webDebugCard: { kind: 'bogus', url: 123, n: -5 } },
          { id: 'good-card', text: 'keep card', webDebugCard: card },
        ],
      },
      { maxPerSession: 10, stripTransientSteer: true, now: () => 1, newId: () => 'c1' },
    );
    expect(sanitized.get('s1')?.[0]?.webDebugCard).toBeUndefined();
    expect(sanitized.get('s1')?.[1]?.webDebugCard).toEqual(card);
  });

  it('persists, reloads, clones, and sanitizes unattendedAuto boolean (preserving explicit false)', () => {
    const file = makeTempFile();
    const store = new OutboxStore({ filePath: file, debounceMs: 0 });
    store.enqueue({ sessionId: 's1', id: 'cron-sched', text: 'sched', source: 'cron', unattendedAuto: true, cronTaskName: 'nightly' });
    store.enqueue({ sessionId: 's1', id: 'cron-manual', text: 'manual', source: 'cron', unattendedAuto: false, cronTaskName: 'run-now' });
    store.enqueue({ sessionId: 's1', id: 'cron-legacy', text: 'legacy', source: 'cron', cronTaskName: 'old' });
    store.flushSync();

    expect(store.get('s1').map((m) => [m.id, m.unattendedAuto])).toEqual([
      ['cron-sched', true],
      ['cron-manual', false],
      ['cron-legacy', undefined],
    ]);
    store.dispose();

    const reloaded = new OutboxStore({ filePath: file, debounceMs: 0 });
    expect(reloaded.get('s1').map((m) => [m.id, m.unattendedAuto])).toEqual([
      ['cron-sched', true],
      ['cron-manual', false],
      ['cron-legacy', undefined],
    ]);
    reloaded.dispose();

    const sanitized = sanitizeOutboxRecord(
      {
        s1: [
          { id: 'c1', text: 'a', source: 'cron', unattendedAuto: false },
          { id: 'c2', text: 'b', source: 'cron', unattendedAuto: true },
          { id: 'c3', text: 'c', source: 'cron', unattendedAuto: 'false' },
        ],
      },
      { maxPerSession: 10, stripTransientSteer: true, now: () => 1, newId: () => 'cmd' },
    );
    expect(sanitized.get('s1')?.map((m) => [m.id, m.unattendedAuto])).toEqual([
      ['c1', false],
      ['c2', true],
      ['c3', undefined],
    ]);
  });
});
