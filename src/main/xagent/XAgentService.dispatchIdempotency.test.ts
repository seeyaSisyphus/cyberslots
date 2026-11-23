import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_XAGENT_SETTINGS, type XAgentSettings } from '@shared/xagent';
import type { EngineEvent, EngineId, PermissionMode, SessionMeta, SessionStatus, UsageInfo } from '@shared/types';
import { SubagentStream } from '../engine/subagentStream';
import type {
  XAgentCatalogPort,
  XAgentCreateDerivedRequest,
  XAgentSessionPort,
  XAgentSessionUsageSnapshot,
  XAgentStreamFrame,
  XAgentSubagentStream,
} from './ports';
import { XAgentService } from './XAgentService';
import { XAgentTaskStore } from './XAgentTaskStore';

class MiniSessionPort implements XAgentSessionPort {
  readonly sessions = new Map<string, SessionMeta>();
  readonly listeners = new Map<string, Set<(e: EngineEvent) => void>>();
  readonly prompts: Array<{ sessionId: string; text: string }> = [];
  private seq = 0;

  addParent(id: string, engine: EngineId = 'claude'): SessionMeta {
    const meta: SessionMeta = {
      id,
      engine,
      chatMode: 'work',
      modelId: 'default',
      cwd: '/repo',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      title: 'Parent',
    };
    this.sessions.set(id, meta);
    return meta;
  }

  metaOf(id: string): SessionMeta | undefined {
    return this.sessions.get(id);
  }
  hasSession(id: string): boolean {
    return this.sessions.has(id);
  }
  statusOf(id: string): SessionStatus | undefined {
    return this.sessions.get(id)?.status;
  }
  async createDerivedSession(req: XAgentCreateDerivedRequest): Promise<SessionMeta> {
    const id = `child-${++this.seq}`;
    const meta: SessionMeta = {
      id,
      engine: req.engine,
      chatMode: 'work',
      cwd: req.cwd,
      modelId: req.modelId ?? 'default',
      effort: req.effort,
      agentPreset: req.agentPreset,
      permissionMode: req.permissionMode,
      planMode: req.planMode,
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      title: req.title,
      parentId: req.parentSessionId,
      derivedKind: req.derivedKind,
    };
    this.sessions.set(id, meta);
    return meta;
  }
  async prompt(sessionId: string, text: string) {
    this.prompts.push({ sessionId, text });
    const meta = this.sessions.get(sessionId);
    if (meta) meta.status = 'running';
    return { delivered: true };
  }
  async steer(): Promise<boolean> {
    return true;
  }
  async cancel(): Promise<void> {}
  captureUsageSnapshot(): XAgentSessionUsageSnapshot | undefined {
    return undefined;
  }
  async closeDerived(): Promise<void> {}
  async closeAndDeleteDerived(): Promise<void> {}
  async configureDerivedForReuse(_id: string, _config: { modelId?: string; effort?: string; permissionMode: PermissionMode }): Promise<void> {}
  subscribe(sessionId: string, listener: (event: EngineEvent) => void): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }
  transcript(): string {
    return '';
  }
  automatedPromptBlockingStatus(): string | null {
    return null;
  }
  pendingAccountRecovery(): undefined {
    return undefined;
  }
  answerPermission(): void {}
  injectHostEvent(): boolean {
    return true;
  }
  currentTurnId(): number {
    return 1;
  }
  announceUser(): void {}
  linkChanges(): void {}
  estimateCostUsd(_sid: string, _usage: UsageInfo): number | undefined {
    return 0;
  }
  settleWindowMs(): number {
    return 10;
  }
  createSubagentStream(emit: (frame: XAgentStreamFrame) => void): XAgentSubagentStream {
    return new SubagentStream({ emit });
  }
}

describe('XAgentService UI dispatch idempotency & validation', () => {
  let tmpDir: string;
  let port: MiniSessionPort;
  let store: XAgentTaskStore;
  let service: XAgentService;
  let settingsState: XAgentSettings;
  let catalogOverride: XAgentCatalogPort['getCatalog'] | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'xagent-idemp-'));
    port = new MiniSessionPort();
    store = new XAgentTaskStore(() => join(tmpDir, 'tasks.json'));
    settingsState = { ...DEFAULT_XAGENT_SETTINGS };
    catalogOverride = undefined;
    service = new XAgentService({
      sessions: port,
      catalog: {
        getCatalog: () => catalogOverride?.() ?? [
          { id: 'codex', available: true, defaultModelId: 'gpt-5.4', models: [{ id: 'gpt-5.4' }] },
          { id: 'kimi', available: true, defaultModelId: 'kimi-k2.5', models: [{ id: 'kimi-k2.5' }] },
        ],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: { onTasksChanged: () => undefined, onAskReturnReady: () => undefined },
    });
  });

  afterEach(async () => {
    await service.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deduplicates repeated agent_spawn calls sharing (parentSessionId, dispatch_id, target_index) and isolates distinct indices/parents', async () => {
    port.addParent('p1', 'claude');
    port.addParent('p2', 'claude');

    const r1 = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'ui-req-1',
      target_index: 0,
      access: 'shared',
      prompt: 'Audit alpha',
    })).content[0]!.text) as { ok: boolean; taskId: string; deduplicated?: boolean; access: string };
    expect(r1.ok).toBe(true);
    expect(r1.access).toBe('shared');
    expect(r1.deduplicated).toBeUndefined();

    // Retry with the same (parentSessionId, dispatch_id, target_index) returns existing task without creating a second child.
    const r1Retry = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'ui-req-1',
      target_index: 0,
      prompt: 'Audit alpha retry',
    })).content[0]!.text) as { ok: boolean; taskId: string; deduplicated?: boolean };
    expect(r1Retry.ok).toBe(true);
    expect(r1Retry.taskId).toBe(r1.taskId);
    expect(r1Retry.deduplicated).toBe(true);

    // Target index 1 creates a second independent task.
    const r2 = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'kimi',
      dispatch_id: 'ui-req-1',
      target_index: 1,
      prompt: 'Audit beta',
    })).content[0]!.text) as { ok: boolean; taskId: string; deduplicated?: boolean };
    expect(r2.ok).toBe(true);
    expect(r2.taskId).not.toBe(r1.taskId);

    // Another parent session using same dispatch_id + index creates its own task.
    const otherParent = JSON.parse((await service.handleToolCall('p2', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'ui-req-1',
      target_index: 0,
      prompt: 'Other parent',
    })).content[0]!.text) as { ok: boolean; taskId: string };
    expect(otherParent.taskId).not.toBe(r1.taskId);

    // Failed task sharing the same dispatchKey may be retried cleanly.
    store.update(r1.taskId, { status: 'failed', error: 'boom' });
    const r1AfterFail = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'ui-req-1',
      target_index: 0,
      prompt: 'Retry after failure',
    })).content[0]!.text) as { ok: boolean; taskId: string; deduplicated?: boolean };
    expect(r1AfterFail.ok).toBe(true);
    expect(r1AfterFail.taskId).not.toBe(r1.taskId);
  });

  it('single-flies concurrent spawns while getCatalog is delayed and rechecks after the await', async () => {
    port.addParent('p1', 'claude');
    let catalogCalls = 0;
    let releaseCatalog!: () => void;
    catalogOverride = () => {
      catalogCalls += 1;
      return new Promise<readonly { id: 'codex'; available: true; defaultModelId: string; models: Array<{ id: string }> }[]>((resolve) => {
        releaseCatalog = () => resolve([
          { id: 'codex', available: true, defaultModelId: 'gpt-5.4', models: [{ id: 'gpt-5.4' }] },
        ]);
      });
    };
    const args = {
      engine: 'codex',
      dispatch_id: 'ui-concurrent',
      target_index: 0,
      access: 'shared',
      prompt: 'Audit once',
    };
    const firstPromise = service.handleToolCall('p1', 'agent_spawn', args);
    const secondPromise = service.handleToolCall('p1', 'agent_spawn', args);
    await Promise.resolve();
    await Promise.resolve();
    expect(catalogCalls).toBe(1);
    releaseCatalog();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    const r1 = JSON.parse(first.content[0]!.text) as { taskId: string; deduplicated?: boolean };
    const r2 = JSON.parse(second.content[0]!.text) as { taskId: string; deduplicated?: boolean };
    expect(r2.taskId).toBe(r1.taskId);
    expect([r1.deduplicated, r2.deduplicated]).toContain(true);
    expect(port.sessions.size).toBe(2);
    expect(store.listByParent('p1')).toHaveLength(1);
  });

  it('deduplicates completed tasks, allows cancelled/timed_out retries, and preserves dispatchKey on reload', async () => {
    port.addParent('p1', 'claude');
    const spawn = async () => JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex', dispatch_id: 'ui-terminal', target_index: 0, prompt: 'Audit',
    })).content[0]!.text) as { taskId: string; deduplicated?: boolean };
    const first = await spawn();
    store.update(first.taskId, { status: 'completed', resultSummary: 'done' });
    const completed = await spawn();
    expect(completed).toMatchObject({ taskId: first.taskId, deduplicated: true });

    let currentId = first.taskId;
    for (const status of ['cancelled', 'timed_out'] as const) {
      store.update(currentId, { status });
      const retried = await spawn();
      expect(retried.taskId).not.toBe(currentId);
      currentId = retried.taskId;
    }

    store.flushNow();
    const reloaded = new XAgentTaskStore(() => join(tmpDir, 'tasks.json'));
    reloaded.load();
    expect(reloaded.get(first.taskId)?.dispatchKey).toBe('ui-terminal:0');
    expect(reloaded.get(currentId)?.dispatchKey).toBe('ui-terminal:0');
    reloaded.dispose();
  });

  it('rejects malformed dispatch_id or negative target_index', async () => {
    port.addParent('p1', 'claude');

    const badId = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'has invalid space',
      prompt: 'test',
    })).content[0]!.text) as { ok: boolean; code: string };
    expect(badId).toMatchObject({ ok: false, code: 'invalid_args' });

    const tooLongId = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'x'.repeat(65),
      prompt: 'test',
    })).content[0]!.text) as { ok: boolean; code: string };
    expect(tooLongId).toMatchObject({ ok: false, code: 'invalid_args' });

    for (const dispatch_id of ['', '   ', 42, null]) {
      const invalid = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
        engine: 'codex', dispatch_id, prompt: 'test',
      })).content[0]!.text) as { ok: boolean; code: string };
      expect(invalid).toMatchObject({ ok: false, code: 'invalid_args' });
    }

    const negIdx = JSON.parse((await service.handleToolCall('p1', 'agent_spawn', {
      engine: 'codex',
      dispatch_id: 'valid-id',
      target_index: -1,
      prompt: 'test',
    })).content[0]!.text) as { ok: boolean; code: string };
    expect(negIdx).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});
