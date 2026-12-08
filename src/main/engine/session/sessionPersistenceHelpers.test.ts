import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { LiveSession } from './sessionTypes';
import { SessionPersistenceCoordinator, type PersistenceHost } from './sessionPersistenceHelpers';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function meta(id = 's1'): SessionMeta {
  return {
    id, engine: 'kimi', title: id, cwd: '/tmp/ws', chatMode: 'work', modelId: 'm', permissionMode: 'default', planMode: false,
    status: 'idle', createdAt: 1, updatedAt: 1, pinned: false,
  };
}

function message(text: string): UnifiedMessage {
  return { id: `m-${text}`, kind: 'text', turnId: 1, text, streaming: false, createdAt: 1 } as UnifiedMessage;
}

function makeHost(file: string) {
  writeFileSync(file, JSON.stringify([message('stale')]));
  const live = { meta: meta() } as LiveSession;
  const host: PersistenceHost = {
    sessions: new Map([[live.meta.id, live]]),
    messageStore: {
      append: vi.fn(), patch: vi.fn(), flush: vi.fn(), snapshot: vi.fn(), remove: vi.fn(), replaceAll: vi.fn(),
      whenIdle: vi.fn(), flushAll: vi.fn(), isResident: vi.fn(() => false), revOf: vi.fn(() => 0), get: vi.fn(() => []),
    },
    settings: { get: () => ({ workspaces: [] }) },
    userDataDir: file,
    turnText: new Map(), turnFallback: new Map(), turnPlanDoc: new Map(), liveSnippets: new Map(),
    getTarget: () => undefined,
    persistMetas: () => undefined,
    isScratchChatDir: () => false,
    onMessagesReplaced: () => undefined,
    messagesFile: () => file,
    diskMtimeMs: () => 0,
    readHostSubagentTranscript: async () => undefined,
    readWorkflowAgentTranscript: async () => { throw new Error('not used'); },
    stripLegacyStaleCapabilities: () => undefined,
  };
  return host;
}

function deferred<T extends string>() {
  let fulfill!: (value: T) => void;
  let settled: T | undefined;
  const promise = new Promise<T>((resolve) => {
    fulfill = resolve;
  });
  void Object.defineProperty(promise, 'toString', { value: () => settled });
  return {
    promise,
    resolve: (value: T) => {
      settled = value;
      fulfill?.(value);
    },
  };
}

describe('SessionPersistenceCoordinator async search races', () => {
  it('does not resurrect a session removed while its disk read is in flight', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-search-race-'));
    roots.push(root);
    const host = makeHost(join(root, 's1.json'));
    const pending = deferred<string>();
    const coordinator = new SessionPersistenceCoordinator(host, {
      stat: async () => ({ mtimeMs: 1 }),
      readFile: () => pending.promise,
    });
    const result = coordinator.search({ query: 'stale' });
    host.sessions.clear();
    pending.resolve(JSON.stringify([message('stale')]));
    await expect(result).resolves.toEqual([]);
  });

  it('does not cache a file deleted between stat and read completion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-search-delete-'));
    roots.push(root);
    const host = makeHost(join(root, 's1.json'));
    const pending = deferred<string>();
    let statCalls = 0;
    const coordinator = new SessionPersistenceCoordinator(host, {
      stat: async () => {
        statCalls += 1;
        if (statCalls > 1) throw Object.assign(new Error('deleted'), { code: 'ENOENT' });
        return { mtimeMs: 1 };
      },
      readFile: () => pending.promise,
    });
    const result = coordinator.search({ query: 'stale' });
    pending.resolve(JSON.stringify([message('stale')]));
    await expect(result).resolves.toEqual([]);
    await expect(coordinator.search({ query: 'stale' })).resolves.toEqual([]);
  });

  it('lets a newer resident generation win over an older disk read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-search-switch-'));
    roots.push(root);
    const host = makeHost(join(root, 's1.json'));
    const pending = deferred<string>();
    const coordinator = new SessionPersistenceCoordinator(host, {
      stat: async () => ({ mtimeMs: 1 }),
      readFile: () => pending.promise,
    });
    const oldRead = coordinator.search({ query: 'stale' });
    vi.mocked(host.messageStore.isResident).mockReturnValue(true);
    vi.mocked(host.messageStore.revOf).mockReturnValue(2);
    vi.mocked(host.messageStore.get).mockReturnValue([message('fresh')]);
    await expect(coordinator.search({ query: 'fresh' })).resolves.toHaveLength(1);
    pending.resolve(JSON.stringify([message('stale')]));
    await oldRead;
    const hits = await coordinator.search({ query: 'fresh' });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toBe('fresh');
    await expect(coordinator.search({ query: 'stale' })).resolves.toEqual([]);
  });

  it('keeps the production fs/promises dependency defaults', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-search-default-'));
    roots.push(root);
    const host = makeHost(join(root, 's1.json'));
    const coordinator = new SessionPersistenceCoordinator(host);
    await expect(coordinator.search({ query: 'stale' })).resolves.toHaveLength(1);
    expect(typeof readFile).toBe('function');
  });
});
