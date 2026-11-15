import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, SessionMeta } from '@shared/types';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import { projectMetasForBroadcast, SessionManager } from './SessionManager';

describe('SessionManager S2/S3/S4/S5 seams', () => {
  const dirs: string[] = [];

  beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'sm-xagent-seams-'));
    dirs.push(state.dir);
  });

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeSM(): SessionManager {
    return new SessionManager(
      {
        get: () => ({
          cnyRate: 7.2,
          workspaceAutoTrust: true,
          workspaces: [],
          engineDefaults: {},
          browserUse: { enabled: false },
          computerUse: false,
          mcpManager: false,
          mcpServers: [],
          errorRetry: { enabled: false },
          notifications: { taskComplete: false, error: false },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })) } as never,
      {} as never,
      { entries: () => [], record: () => undefined } as never,
    );
  }

  it('S2: PermissionRouter routes prefixes cleanly while keeping legacy interceptor compatible', () => {
    const sm = makeSM();
    const xagentHandler = vi.fn().mockReturnValue(true);
    const legacyInterceptor = vi.fn().mockReturnValue(true);

    const dispose = sm.registerPermissionHandler('xagent:', xagentHandler);
    sm.setPermissionInterceptor(legacyInterceptor);

    sm.answerPermission('s1', 'xagent:t1:r1', ['allow_once']);
    expect(xagentHandler).toHaveBeenCalledWith('xagent:t1:r1', 'allow_once');
    expect(legacyInterceptor).not.toHaveBeenCalled();

    sm.answerPermission('s1', 'other:r2', 'allow');
    expect(legacyInterceptor).toHaveBeenCalledWith('other:r2', 'allow');

    dispose();
    sm.answerPermission('s1', 'xagent:t1:r1', 'allow_once');
    expect(xagentHandler).toHaveBeenCalledTimes(1);
    expect(legacyInterceptor).toHaveBeenCalledWith('xagent:t1:r1', 'allow_once');
  });

  it('S3 & S4: injectHostEvent folds tool.upsert / permission / host background tasks safely without engine reset wipe', () => {
    const sm = makeSM();
    const sMeta: SessionMeta = {
      id: 'parent-1',
      engine: 'codex',
      title: 'parent',
      cwd: state.dir,
      chatMode: 'work',
      modelId: '',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    };
    const sessionsMap = (sm as unknown as {
      sessions: Map<string, { meta: SessionMeta; adapterEpoch: number; bgAlive: number; bgPending: number }>;
      turnIdBase: Map<string, number>;
    });
    sessionsMap.sessions.set('parent-1', { meta: sMeta, adapterEpoch: 1, bgAlive: 0, bgPending: 0 });
    sessionsMap.turnIdBase.set('parent-1', 100);

    const localEvents: EngineEvent[] = [];
    sm.subscribe('parent-1', (ev) => localEvents.push(ev));

    // Rejects unsupported event type
    expect(sm.injectHostEvent('parent-1', { type: 'turn.started', turnId: 1 })).toBe(false);

    // Injects tool.upsert WITHOUT double-adding turnIdBase=100
    expect(
      sm.injectHostEvent('parent-1', {
        type: 'tool.upsert',
        turnId: 5,
        toolCallId: 'xagent:t1',
        toolName: 'mcp__cyberslots-agents__delegate',
        toolKind: 'task',
        status: 'in_progress',
        title: 'Run helper',
      }),
    ).toBe(true);
    expect(localEvents.at(-1)).toMatchObject({ type: 'tool.upsert', turnId: 5, toolCallId: 'xagent:t1' });

    // Injects host background task and verifies it survives engine reset
    expect(
      sm.injectHostEvent('parent-1', {
        type: 'background.task.upsert',
        task: {
          id: 't1',
          kind: 'subagent',
          engine: 'codex',
          title: 'Delegate codex',
          status: 'running',
          startedAt: 10,
          updatedAt: 10,
          cancellable: true,
          tracking: 'live',
          source: 'derived',
          owner: 'host',
        },
      }),
    ).toBe(true);

    // Engine emits background.task.reset -> host task survives
    (sm as unknown as { onEngineEvent: (sid: string, ev: EngineEvent) => void }).onEngineEvent('parent-1', {
      type: 'background.task.reset',
    });
    const bgSnap = sm.backgroundTasksSnapshot('parent-1');
    expect(bgSnap?.tasks.map((t) => t.id)).toEqual(['t1']);

    // Closed session rejects injection
    sMeta.status = 'closed';
    expect(
      sm.injectHostEvent('parent-1', {
        type: 'permission.resolved',
        requestId: 'xagent:t1:r1',
        optionId: 'allow',
      }),
    ).toBe(false);
  });

  it('S5: derivedKind xagent hides from broadcast, avoids fork-branch treatment, and folds usage without inflating race bucket', async () => {
    const sm = makeSM();
    const parent = await sm.create({ engine: 'codex', cwd: state.dir, title: 'Host' });
    const child = await sm.create({
      engine: 'claude',
      cwd: state.dir,
      title: 'Child',
      derivedKind: 'xagent',
      parentSessionId: parent.id,
    });

    expect(child.derivedKind).toBe('xagent');
    expect(child.parentId).toBe(parent.id);
    expect(projectMetasForBroadcast(sm.list()).map((m) => m.id)).toEqual([parent.id]);

    const base = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    (sm as unknown as { ownUsageCost: (id: string) => unknown }).ownUsageCost = (id: string) =>
      id === parent.id
        ? {
            cost: { ...base, costUsd: 2, byModel: [{ model: 'gpt-5', costUsd: 2, input: 10, output: 5, cached: 0 }] },
            rows: { calls: 1, input: 10, output: 5, cached: 0 },
            genMs: 100,
            rateMs: 100,
            rateOutput: 5,
          }
        : id === child.id
          ? {
              cost: { ...base, costUsd: 3, byModel: [{ model: 'sonnet', costUsd: 3, input: 20, output: 10, cached: 0 }] },
              rows: { calls: 1, input: 20, output: 10, cached: 0 },
              genMs: 200,
              rateMs: 200,
              rateOutput: 10,
            }
          : undefined;

    sm.registerDerivedSessionsResolver('xagent', (pid) => (pid === parent.id ? [child.id] : []));
    const usage = sm.sessionUsageCost(parent.id);
    expect(usage.costUsd).toBe(5);
    expect(usage.byModel.map((m) => m.model).sort()).toEqual(['gpt-5', 'sonnet']);
    expect(usage.race.sessions).toBe(0);
    expect(usage.race.costUsd).toBe(0);
  });

  it('S6: derivedFamilyTimestamps bubbles registered resolver timestamps across ancestor chain without mutating meta.updatedAt', () => {
    const sm = makeSM();
    const baseMeta = (id: string, updatedAt: number, extra: Partial<SessionMeta> = {}): SessionMeta => ({
      id,
      engine: 'codex',
      title: id,
      cwd: state.dir,
      chatMode: 'work',
      modelId: '',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt,
      pinned: false,
      ...extra,
    });
    const root = baseMeta('root', 100);
    const mid = baseMeta('mid', 200, { parentId: 'root', archived: true });
    const host = baseMeta('host', 300, { parentId: 'mid' });
    const other = baseMeta('other', 5000);

    const sessionsMap = (sm as unknown as {
      sessions: Map<string, { meta: SessionMeta; adapterEpoch: number; bgAlive: number; bgPending: number }>;
    }).sessions;
    for (const m of [root, mid, host, other]) {
      sessionsMap.set(m.id, { meta: m, adapterEpoch: 1, bgAlive: 0, bgPending: 0 });
    }

    const dispose = sm.registerDerivedFamilyResolver('xagent', () => [
      { id: '__xagent__host', parentId: 'host', updatedAt: 9000 },
    ]);

    const sortedWithDerived = sm.list().filter((m) => !m.archived).map((m) => m.id);
    expect(sortedWithDerived).toEqual(['root', 'host', 'other']);
    const tsMap = sm.derivedFamilyTimestamps([root, mid, host, other]);
    expect(tsMap.get('root')).toBe(9000);
    expect(tsMap.get('host')).toBe(9000);
    // 契约 24：绝不改写宿主/祖先物理 updatedAt
    expect(root.updatedAt).toBe(100);
    expect(host.updatedAt).toBe(300);

    dispose();
    const sortedWithoutDerived = sm.list().filter((m) => !m.archived).map((m) => m.id);
    expect(sortedWithoutDerived).toEqual(['other', 'root', 'host']);
  });
});
