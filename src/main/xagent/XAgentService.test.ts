import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { foldMessages } from '@shared/messageFold';
import { buildStream, foldFinishedTurns } from '@shared/turnFold';
import type { EngineEvent, EngineId, PermissionMode, SessionMeta, SessionStatus, UnifiedMessage, UsageInfo } from '@shared/types';
import type { XAgentEngineSnapshot } from '@shared/xagentResolve';
import type { XAgentSettings, XAgentTaskPublicView } from '@shared/xagent';
import { DEFAULT_XAGENT_SETTINGS, XAGENT_RETURN_DEBOUNCE_MS } from '@shared/xagent';
import { EngineStartError } from '../engine/engineError';
import { McpLoopback } from '../infra/mcpLoopback';
import { log } from '../log/logger';
import { AgentsMcpProvider } from './agentsMcpProvider';
import { buildHostBackgroundEvent, toHostBackgroundTask } from './projections';
import { SubagentStream } from '../engine/subagentStream';
import type {
  XAgentCatalogPort,
  XAgentCreateDerivedRequest,
  XAgentNotifyPort,
  XAgentSessionPort,
  XAgentSessionUsageSnapshot,
  XAgentSettingsPort,
  XAgentStreamFrame,
  XAgentSubagentStream,
} from './ports';
import { XAgentService } from './XAgentService';
import { XAgentTaskStore } from './XAgentTaskStore';

type AnalyzeXAgentLogsFn = (
  entries: ReadonlyArray<{ ts: number; level: string; scope: string; msg: string; data: Record<string, unknown> }>,
  opts?: { nowMs?: number },
) => { ok: boolean; peakConcurrency: number; violations: unknown[] };

let analyzeXAgentLogs: AnalyzeXAgentLogsFn;

interface FakeSession {
  meta: SessionMeta;
  listeners: Set<(e: EngineEvent) => void>;
  transcript: string;
  blockingStatus: string | null;
}

class FakeSessionHarness implements XAgentSessionPort {
  sessions = new Map<string, FakeSession>();
  hostEvents = new Map<string, EngineEvent[]>();
  linkedPairs: Array<[string, string]> = [];
  prompts: Array<{
    sessionId: string;
    text: string;
    origin?: string;
    ack?: 'dispatch';
    onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void;
  }> = [];
  promptHook?: (
    sessionId: string,
    origin?: 'auto' | 'user',
    ack?: 'dispatch',
    onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
  ) => Promise<{ delivered?: boolean; reason?: string } | void> | { delivered?: boolean; reason?: string } | void;
  dispatchingSessions = new Set<string>();
  keepIdleOnPrompt = false;
  steers: Array<{ sessionId: string; text: string }> = [];
  permissionAnswers: Array<{ sessionId: string; requestId: string; optionId?: string }> = [];
  deletedIds: string[] = [];
  closedIds: string[] = [];
  cancelledIds: string[] = [];
  lifecycleOps: string[] = [];
  usageSnapshots = new Map<string, XAgentSessionUsageSnapshot>();
  cancelHook?: (sessionId: string) => Promise<void> | void;
  closeHook?: (sessionId: string) => Promise<void> | void;
  readonly closingSessions = new Set<string>();
  readonly closePromises = new Map<string, Promise<void>>();
  reconfigurations: Array<{ sessionId: string; modelId?: string; effort?: string; permissionMode: PermissionMode }> = [];
  steerSupported = true;
  private childSeq = 0;

  addParent(id: string, engine: EngineId = 'claude', permissionMode: PermissionMode = 'default', derivedKind?: 'xagent'): SessionMeta {
    const meta: SessionMeta = {
      id,
      engine,
      chatMode: 'work',
      modelId: 'default',
      cwd: '/workspace/demo',
      permissionMode,
      planMode: false,
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      title: 'Parent',
      ...(derivedKind ? { derivedKind, parentId: 'root-parent' } : {}),
    };
    this.sessions.set(id, { meta, listeners: new Set(), transcript: '', blockingStatus: null });
    return meta;
  }

  emit(sessionId: string, event: EngineEvent): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (event.type === 'session.status') {
      s.meta.status = event.status;
    }
    for (const fn of [...s.listeners]) fn(event);
  }

  setStatus(sessionId: string, status: SessionStatus): void {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.meta.status = status;
      s.blockingStatus = status === 'running' || status === 'awaiting' ? status : null;
    }
  }

  metaOf(sessionId: string): SessionMeta | undefined {
    return this.sessions.get(sessionId)?.meta;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  statusOf(sessionId: string): SessionStatus | undefined {
    return this.sessions.get(sessionId)?.meta.status;
  }

  async createDerivedSession(req: XAgentCreateDerivedRequest): Promise<SessionMeta> {
    const id = `child-${++this.childSeq}`;
    const meta: SessionMeta = {
      id,
      engine: req.engine,
      chatMode: 'work',
      cwd: req.cwd,
      workspaceId: req.workspaceId,
      modelId: req.modelId ?? 'default',
      effort: req.effort,
      agentPreset: req.agentPreset,
      permissionMode: req.permissionMode,
      planMode: req.planMode,
      ...(req.worktree ? { worktree: { branch: `wt-${id}`, entries: [{ sourceRepo: req.cwd, repoRoot: req.cwd, branch: `wt-${id}`, path: `/tmp/wt-${id}`, managed: true, baseCommit: 'HEAD' }] } } : {}),
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      title: req.title,
      parentId: req.parentSessionId,
      derivedKind: req.derivedKind,
    };
    this.sessions.set(id, { meta, listeners: new Set(), transcript: '', blockingStatus: null });
    return meta;
  }

  isDispatching(sessionId: string): boolean {
    return this.dispatchingSessions.has(sessionId);
  }

  async prompt(
    sessionId: string,
    text: string,
    _attachments?: string[],
    _effort?: string,
    origin?: 'auto' | 'user',
    ack?: 'dispatch',
    onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
  ) {
    const s = this.sessions.get(sessionId);
    if (!s) return { delivered: false, reason: 'missing_session' };
    if (this.closingSessions.has(sessionId)) throw new Error('Session is closing');
    if (origin === 'auto' && (s.meta.status === 'running' || s.meta.status === 'awaiting')) {
      return { delivered: false, reason: 'AUTOMATED_PROMPT_BLOCKED' };
    }
    if (this.promptHook) {
      const hookRes = await this.promptHook(sessionId, origin, ack, onPostAckError);
      if (hookRes && typeof hookRes === 'object' && hookRes.delivered === false) {
        return hookRes;
      }
    }
    this.prompts.push({ sessionId, text, origin, ack, onPostAckError });
    if (!this.keepIdleOnPrompt) {
      s.meta.status = 'running';
      s.blockingStatus = 'running';
    }
    return { delivered: true };
  }

  async steer(sessionId: string, text: string): Promise<boolean> {
    if (!this.steerSupported) return false;
    this.steers.push({ sessionId, text });
    return true;
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelledIds.push(sessionId);
    this.lifecycleOps.push(`cancel:${sessionId}`);
    if (this.cancelHook) await this.cancelHook(sessionId);
    const s = this.sessions.get(sessionId);
    if (s) {
      s.meta.status = 'idle';
      s.blockingStatus = null;
    }
  }

  captureUsageSnapshot(sessionId: string): XAgentSessionUsageSnapshot | undefined {
    return this.sessions.has(sessionId) ? this.usageSnapshots.get(sessionId) : undefined;
  }

  async closeDerived(sessionId: string): Promise<void> {
    const existing = this.closePromises.get(sessionId);
    if (existing) return existing;
    this.closingSessions.add(sessionId);
    const run = (async () => {
      try {
        this.lifecycleOps.push(`close:${sessionId}`);
        this.closedIds.push(sessionId);
        await this.closeHook?.(sessionId);
        const s = this.sessions.get(sessionId);
        if (s) {
          s.meta.status = 'closed';
          s.blockingStatus = null;
        }
      } finally {
        this.closingSessions.delete(sessionId);
        this.closePromises.delete(sessionId);
      }
    })();
    this.closePromises.set(sessionId, run);
    return run;
  }

  async closeAndDeleteDerived(sessionId: string): Promise<void> {
    await this.closeDerived(sessionId);
    this.lifecycleOps.push(`delete:${sessionId}`);
    this.deletedIds.push(sessionId);
    this.sessions.delete(sessionId);
  }

  async configureDerivedForReuse(
    sessionId: string,
    config: { modelId?: string; effort?: string; permissionMode: PermissionMode },
  ): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error('Original child session is no longer available');
    this.reconfigurations.push({ sessionId, ...config });
    if (config.modelId) s.meta.modelId = config.modelId;
    s.meta.effort = config.effort;
    s.meta.permissionMode = config.permissionMode;
  }

  subscribe(sessionId: string, listener: (event: EngineEvent) => void): () => void {
    const s = this.sessions.get(sessionId);
    if (!s) return () => {};
    s.listeners.add(listener);
    return () => {
      s.listeners.delete(listener);
    };
  }

  transcript(sessionId: string): string {
    return this.sessions.get(sessionId)?.transcript ?? '';
  }

  automatedPromptBlockingStatus(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.blockingStatus ?? null;
  }

  readonly recoveryPromises = new Map<string, Promise<'cancelled' | 'failed' | 'resumed'>>();

  pendingAccountRecovery(sessionId: string): Promise<'cancelled' | 'failed' | 'resumed'> | undefined {
    return this.recoveryPromises.get(sessionId);
  }

  answerPermission(sessionId: string, requestId: string, optionId?: string): void {
    this.permissionAnswers.push({ sessionId, requestId, optionId });
  }

  injectHostEvent(sessionId: string, event: EngineEvent): boolean {
    const arr = this.hostEvents.get(sessionId) ?? [];
    arr.push(event);
    this.hostEvents.set(sessionId, arr);
    return true;
  }

  readonly turnIds = new Map<string, number>();

  currentTurnId(sessionId: string): number {
    return this.turnIds.get(sessionId) ?? 0;
  }

  announceUser(): void {}

  linkChanges(parentSessionId: string, childSessionId: string): void {
    this.linkedPairs.push([parentSessionId, childSessionId]);
  }

  absorbChanges?: (parentSessionId: string, childSessionId: string) => Promise<void> | void;

  estimateCostUsd(_sessionId: string, usage: UsageInfo): number | undefined {
    return ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)) * 0.00001;
  }

  settleWindowMs(): number {
    return 10;
  }

  createSubagentStream(emit: (frame: XAgentStreamFrame) => void): XAgentSubagentStream {
    return new SubagentStream({ emit });
  }

  completeChildTurn(childId: string, outputText: string, usage: UsageInfo = { inputTokens: 100, outputTokens: 50 }): void {
    const s = this.sessions.get(childId);
    if (!s) return;
    s.transcript = outputText;
    s.blockingStatus = null;
    s.meta.status = 'idle';
    this.emit(childId, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage, durationMs: 2500 });
  }
}

describe('XAgentService', () => {
  beforeAll(async () => {
    const mod = (await import('../../../.agents/skills/xagent-diagnostics/scan.mjs' as string)) as {
      analyzeXAgentLogs: AnalyzeXAgentLogsFn;
    };
    analyzeXAgentLogs = mod.analyzeXAgentLogs;
  });

  let tmpDir: string;
  let harness: FakeSessionHarness;
  let store: XAgentTaskStore;
  let settingsState: XAgentSettings;
  let catalogList: XAgentEngineSnapshot[];
  let notifications: { tasks: XAgentTaskPublicView[][]; askReady: Array<{ parentSessionId: string; tasks: XAgentTaskPublicView[] }> };
  let service: XAgentService;
  let capturedLogs: Array<{ ts: number; level: string; scope: string; msg: string; data: Record<string, unknown> }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-14T12:00:00Z'));
    tmpDir = mkdtempSync(join(tmpdir(), 'xagent-svc-'));
    harness = new FakeSessionHarness();
    store = new XAgentTaskStore(() => join(tmpDir, 'xagent-tasks.json'));
    settingsState = { ...DEFAULT_XAGENT_SETTINGS };
    catalogList = [
      {
        id: 'claude',
        available: true,
        defaultModelId: 'sonnet',
        models: [{ id: 'claude-sonnet-4-5', alias: 'sonnet' }],
      },
      {
        id: 'codex',
        available: true,
        defaultModelId: 'gpt-5.4',
        models: [{ id: 'gpt-5.4' }],
      },
      {
        id: 'kimi',
        available: true,
        defaultModelId: 'kimi-k2.5',
        models: [{ id: 'kimi-k2.5' }],
      },
      {
        id: 'dsh',
        available: false,
      },
    ];
    notifications = { tasks: [], askReady: [] };
    capturedLogs = [];

    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(log, level).mockImplementation((scope: string, msg: string, data?: Record<string, unknown>) => {
        capturedLogs.push({ ts: Date.now(), level, scope, msg, data: data ?? {} });
      });
    }

    const catalog: XAgentCatalogPort = { getCatalog: () => catalogList };
    const settings: XAgentSettingsPort = { getSettings: () => ({ xagent: settingsState }) };
    const notify: XAgentNotifyPort = {
      onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
      onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
    };

    service = new XAgentService({
      sessions: harness,
      catalog,
      settings,
      store,
      notify,
      returnDebounceMs: 3_000,
      settleOverrides: { settleMs: 10, verifyMs: 30, busyMaxWaitMs: 200, bgDrainMaxWaitMs: 200 },
    });
  });

  afterEach(async () => {
    await service.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function parseResult(res: { content: Array<{ text: string }>; isError?: boolean }) {
    return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
  }

  async function simulateApplicationRestart(): Promise<void> {
    await service.dispose();
    store = new XAgentTaskStore(() => join(tmpDir, 'xagent-tasks.json'));
    store.load(Date.now() + 1_000);
    service = new XAgentService({
      sessions: harness,
      catalog: { getCatalog: () => catalogList },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 3_000,
      settleOverrides: { settleMs: 10, verifyMs: 30, busyMaxWaitMs: 200, bgDrainMaxWaitMs: 200 },
    });
  }

  it('spawns, waits, settles, links shared changes, releases child runtime, and passes all diagnostic invariants without leaking secrets', async () => {
    harness.addParent('p-1', 'claude', 'auto');
    const secretPrompt = 'SECRET_PROMPT_MARKER_DO_NOT_LOG';
    const secretResult = 'SECRET_RESULT_MARKER_DO_NOT_LOG';

    const spawnRes = await service.handleToolCall('p-1', 'mcp__cyberslots-agents__agent_spawn', {
      engine: 'codex',
      role: 'auditor',
      prompt: secretPrompt,
    });
    expect(spawnRes.isError).toBeFalsy();
    const spawned = parseResult(spawnRes);
    const taskId = spawned.taskId as string;
    expect(spawned.engine).toBe('codex');
    expect(spawned.modelId).toBe('gpt-5.4');
    expect(spawned.access).toBe('shared');

    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;
    expect(childId).toBeTruthy();

    let waitResolved = false;
    const waitPromise = service
      .handleToolCall('p-1', 'agent_wait', { task_ids: [taskId] }, { callId: 'wait-1' })
      .then((r) => {
        waitResolved = true;
        return r;
      });

    expect(waitResolved).toBe(false);
    harness.completeChildTurn(childId, secretResult, { inputTokens: 200, outputTokens: 100 });
    await vi.advanceTimersByTimeAsync(20);

    const waitRes = await waitPromise;
    expect(waitResolved).toBe(true);
    const waited = parseResult(waitRes);
    expect(waited.settled).toBe(true);
    const tasks = waited.tasks as Array<Record<string, unknown>>;
    expect(tasks[0]!.status).toBe('completed');
    expect(tasks[0]!.resultSummary).toBe(secretResult);

    // Change linking on shared access + runtime released while the session remains reusable (I8)
    expect(harness.linkedPairs).toEqual([['p-1', childId]]);
    expect(harness.closedIds).toContain(childId);
    expect(harness.deletedIds).not.toContain(childId);
    expect(store.get(taskId)!.releasedAt).toBeDefined();

    // Since agent_wait already returned result, Auto-Return must NOT fire a duplicate turn
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.prompts.filter((p) => p.sessionId === 'p-1')).toHaveLength(0);

    // Privacy + I1-I10 check
    const rawLogs = JSON.stringify(capturedLogs);
    expect(rawLogs).not.toContain(secretPrompt);
    expect(rawLogs).not.toContain(secretResult);
    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('spawns unlimited concurrent children without queueing and records peak concurrency', async () => {
    harness.addParent('p-1', 'claude');
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = parseResult(
        await service.handleToolCall('p-1', 'agent_spawn', {
          engine: 'kimi',
          prompt: `job-${i}`,
        }),
      );
      ids.push(r.taskId as string);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(ids.every((id) => store.get(id)!.status === 'running')).toBe(true);
    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.peakConcurrency).toBe(4);
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('relays child permissions to parent, resolves back to child, and tears down approvals if task is cancelled (I5)', async () => {
    harness.addParent('p-1', 'claude', 'default');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', {
        engine: 'codex',
        access: 'worktree',
        prompt: 'edit files',
      }),
    );
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;
    expect(store.get(taskId)!.access).toBe('worktree');

    // Child emits approval #1 -> relayed to parent with xagent:<taskId>:<childReqId>
    harness.emit(childId, {
      type: 'permission.request',
      turnId: 1,
      isQuestion: false,
      requestId: 'req-1',
      title: 'Run shell ls',
      body: 'ls',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });

    expect(store.get(taskId)!.status).toBe('awaiting_approval');
    const compositeId = `xagent:${taskId}:req-1`;
    expect(harness.hostEvents.get('p-1')!.some((e) => e.type === 'permission.request' && e.requestId === compositeId)).toBe(true);

    // send rejected while awaiting_approval
    const sendBlocked = await service.handleToolCall('p-1', 'agent_send', { task_id: taskId, message: 'hi' });
    expect(sendBlocked.isError).toBe(true);
    expect(parseResult(sendBlocked).code).toBe('task_awaiting_approval');

    // User approves via compositeId
    expect(service.answerPermission(compositeId, 'allow')).toBe(true);
    expect(harness.permissionAnswers).toEqual([{ sessionId: childId, requestId: 'req-1', optionId: 'allow' }]);
    expect(store.get(taskId)!.status).toBe('running');

    // agent_send succeeds when running
    const sendOk = await service.handleToolCall('p-1', 'agent_send', { task_id: taskId, message: 'steer now' });
    expect(sendOk.isError).toBeFalsy();
    expect(harness.steers).toEqual([{ sessionId: childId, text: 'steer now' }]);

    // Approval #2 left open when UI cancels task -> must auto-close on parent (I5)
    harness.emit(childId, {
      type: 'permission.request',
      turnId: 1,
      isQuestion: false,
      requestId: 'req-2',
      title: 'Delete tmp',
      options: [],
    });
    await service.cancelTaskFromUi(taskId, 'p-1');
    expect(store.get(taskId)!.status).toBe('cancelled');
    expect(
      harness.hostEvents.get('p-1')!.some((e) => e.type === 'permission.resolved' && e.requestId === `xagent:${taskId}:req-2`),
    ).toBe(true);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('relays browser:* and computer:* approvals with session persistence, forwards allow_session, and reconciles child resolution', async () => {
    harness.addParent('p-bc', 'codex', 'default');
    const spawned = parseResult(
      await service.handleToolCall('p-bc', 'agent_spawn', {
        engine: 'claude',
        role: 'reviewer',
        prompt: 'check web and desktop',
      }),
    );
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;

    // 1) Child emits browser:* permission.request -> relayed to parent preserving origin/browserAction and persistence:'session'
    harness.emit(childId, {
      type: 'permission.request',
      turnId: 0,
      isQuestion: false,
      requestId: 'browser:req-b1',
      origin: 'browser',
      browserAction: {
        tool: 'click',
        tier: 'write',
        summary: 'click uid=7',
        selector: '#submit',
      },
      title: '[Browser] click uid=7',
      body: 'Write action',
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_session', name: 'Allow this domain for session', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });

    const bCompositeId = `xagent:${taskId}:browser:req-b1`;
    expect(store.get(taskId)!.status).toBe('awaiting_approval');
    expect(harness.hostEvents.get('p-bc')!).toContainEqual(
      expect.objectContaining({
        type: 'permission.request',
        requestId: bCompositeId,
        origin: 'browser',
        persistence: 'session',
        browserAction: expect.objectContaining({ tool: 'click', summary: 'click uid=7' }),
      }),
    );

    expect(service.answerPermission(bCompositeId, 'allow_session')).toBe(true);
    expect(harness.permissionAnswers).toEqual([
      { sessionId: childId, requestId: 'browser:req-b1', optionId: 'allow_session' },
    ]);
    expect(store.get(taskId)!.status).toBe('running');

    // 2) Child emits computer:* permission.request, then child-side ApprovalBroker times out -> child emits permission.resolved
    harness.emit(childId, {
      type: 'permission.request',
      turnId: 0,
      isQuestion: false,
      requestId: 'computer:req-c1',
      origin: 'computer',
      computerAction: {
        tool: 'click',
        tier: 'write',
        summary: 'click (10,20)',
        x: 10,
        y: 20,
      },
      title: '[Desktop] click (10,20)',
      body: 'Write action',
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });

    const cCompositeId = `xagent:${taskId}:computer:req-c1`;
    expect(store.get(taskId)!.status).toBe('awaiting_approval');
    expect(harness.hostEvents.get('p-bc')!).toContainEqual(
      expect.objectContaining({
        type: 'permission.request',
        requestId: cCompositeId,
        origin: 'computer',
        persistence: 'session',
        computerAction: expect.objectContaining({ tool: 'click', summary: 'click (10,20)' }),
      }),
    );

    harness.emit(childId, {
      type: 'permission.resolved',
      requestId: 'computer:req-c1',
    });
    expect(harness.hostEvents.get('p-bc')!).toContainEqual({
      type: 'permission.resolved',
      requestId: cCompositeId,
    });
    expect(store.get(taskId)!.status).toBe('running');
    expect(store.get(taskId)!.pendingApproval).toBeUndefined();

    await service.cancelTaskFromUi(taskId, 'p-bc');
    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('rejects nested spawns (depth >= 1) and hides MCP provider on derived/unsupported sessions (I4)', async () => {
    const derived = harness.addParent('child-caller', 'claude', 'default', 'xagent');
    const res = await service.handleToolCall('child-caller', 'agent_spawn', { prompt: 'sub' });
    expect(res.isError).toBe(true);
    expect(parseResult(res).code).toBe('nested_spawn_forbidden');

    const provider = new AgentsMcpProvider({
      dir: tmpDir,
      service,
      settings: { getSettings: () => ({ xagent: settingsState }) },
    });
    expect(
      provider.isEnabled({ sessionId: derived.id, meta: derived, settings: { xagent: settingsState } as never, engine: 'claude' }),
    ).toBe(false);

    const normal = harness.addParent('normal-claude', 'claude');
    expect(
      provider.isEnabled({ sessionId: normal.id, meta: normal, settings: { xagent: settingsState } as never, engine: 'claude' }),
    ).toBe(true);
    expect(
      provider.isEnabled({ sessionId: 'k1', meta: { ...normal, id: 'k1', engine: 'kimi' }, settings: { xagent: settingsState } as never, engine: 'kimi' }),
    ).toBe(false);
    await provider.stop();
  });

  it('triggers merged Auto-Return after 3s debounce, defers when user typing, and respects ask/off modes (I10)', async () => {
    harness.addParent('p-1', 'claude');

    const r1 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', role: 'a', prompt: 't1' }));
    const r2 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'kimi', role: 'b', prompt: 't2' }));
    await vi.advanceTimersByTimeAsync(1);

    const c1 = store.get(r1.taskId as string)!.childSessionId!;
    const c2 = store.get(r2.taskId as string)!.childSessionId!;

    harness.completeChildTurn(c1, 'result one');
    await vi.advanceTimersByTimeAsync(500);
    harness.completeChildTurn(c2, 'result two');
    await vi.advanceTimersByTimeAsync(20);

    // User is actively typing -> defer past first 3s window
    service.setComposerPresence('p-1', true);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(harness.prompts.filter((p) => p.sessionId === 'p-1')).toHaveLength(0);

    // User stops typing -> prompt delivered once with BOTH results merged
    service.setComposerPresence('p-1', false);
    await vi.advanceTimersByTimeAsync(3_100);
    const parentPrompts = harness.prompts.filter((p) => p.sessionId === 'p-1');
    expect(parentPrompts).toHaveLength(1);
    expect(parentPrompts[0]!.text).toContain('result one');
    expect(parentPrompts[0]!.text).toContain('result two');
    expect(parentPrompts[0]!.origin).toBe('auto');

    // Ask mode notifies UI and requires manual dispatch
    settingsState = { ...settingsState, defaultReturnMode: 'ask' };
    service.onParentUserTurn('p-1');
    harness.setStatus('p-1', 'idle');
    const r3 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'claude', prompt: 't3' }));
    await vi.advanceTimersByTimeAsync(1);
    harness.completeChildTurn(store.get(r3.taskId as string)!.childSessionId!, 'result three');
    await vi.advanceTimersByTimeAsync(3_100);
    expect(notifications.askReady).toHaveLength(1);
    expect(harness.prompts.filter((p) => p.sessionId === 'p-1')).toHaveLength(1);

    const manual = await service.dispatchPendingReturn('p-1');
    expect(manual).toEqual({ dispatched: true, count: 1 });
    expect(harness.prompts.filter((p) => p.sessionId === 'p-1')).toHaveLength(2);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('dispatches Auto-Return with ack="dispatch", supports multi-round loops, and trips cap to ask fallback with user/manual reset', async () => {
    harness.addParent('p-loop', 'claude');
    const loopService = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'codex', available: true, defaultModelId: 'gpt-5', models: [{ id: 'gpt-5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_parentSessionId, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 3_000,
      maxAutoReturnsPerRound: 2,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });

    try {
      // Round 1 (within same user turn): spawns task 1 -> auto-returns with ack:'dispatch'
      const r1 = parseResult(await loopService.handleToolCall('p-loop', 'agent_spawn', { engine: 'codex', prompt: 'review 1' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r1.taskId as string)!.childSessionId!, 'review 1 rejected');
      await vi.advanceTimersByTimeAsync(3_100);

      const p1 = harness.prompts.filter((p) => p.sessionId === 'p-loop');
      expect(p1).toHaveLength(1);
      expect(p1[0]!.ack).toBe('dispatch');
      expect(p1[0]!.text).toContain('review 1 rejected');
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);

      // Round 2 (same user turn, NO onParentUserTurn): parent finishes turn, spawns re-review -> auto-returns again!
      harness.setStatus('p-loop', 'idle');
      harness.sessions.get('p-loop')!.blockingStatus = null;
      const r2 = parseResult(await loopService.handleToolCall('p-loop', 'agent_spawn', { engine: 'codex', prompt: 'review 2' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r2.taskId as string)!.childSessionId!, 'review 2 rejected');
      await vi.advanceTimersByTimeAsync(3_100);

      const p2 = harness.prompts.filter((p) => p.sessionId === 'p-loop');
      expect(p2).toHaveLength(2);
      expect(p2[1]!.text).toContain('review 2 rejected');
      expect(store.get(r2.taskId as string)?.returnedToParent).toBe(true);

      // Round 3 hits maxAutoReturnsPerRound=2 -> skips with already_returned_this_round AND notifies ask fallback
      harness.setStatus('p-loop', 'idle');
      harness.sessions.get('p-loop')!.blockingStatus = null;
      const r3 = parseResult(await loopService.handleToolCall('p-loop', 'agent_spawn', { engine: 'codex', prompt: 'review 3' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r3.taskId as string)!.childSessionId!, 'review 3 result');
      await vi.advanceTimersByTimeAsync(3_100);

      expect(harness.prompts.filter((p) => p.sessionId === 'p-loop')).toHaveLength(2);
      expect(store.get(r3.taskId as string)?.returnedToParent).toBeFalsy();
      expect(loopService.hasPendingAutoReturn('p-loop')).toBe(false);
      expect(loopService.countPendingAskReturns('p-loop')).toBe(1);
      expect(loopService.listParentSignals()['p-loop']?.askReturnPending).toBe(true);
      expect(notifications.askReady).toHaveLength(1);
      expect(notifications.askReady[0]!.tasks.map((t) => t.taskId)).toEqual([r3.taskId]);

      // Subsequent composerPresence(false) / onParentTurnEnded must NOT spam return.scheduled while capped
      const scheduledBefore = capturedLogs.filter((e) => e.data.event === 'return.scheduled').length;
      loopService.setComposerPresence('p-loop', false);
      loopService.onParentTurnEnded('p-loop');
      await vi.advanceTimersByTimeAsync(3_500);
      expect(capturedLogs.filter((e) => e.data.event === 'return.scheduled').length).toBe(scheduledBefore);

      // Manual dispatchPendingReturn sends task 3 with ack:'dispatch', clears ask banner, AND resets round budget for task 4
      const manual = await loopService.dispatchPendingReturn('p-loop');
      expect(manual).toEqual({ dispatched: true, count: 1 });
      expect(store.get(r3.taskId as string)?.returnedToParent).toBe(true);
      expect(loopService.countPendingAskReturns('p-loop')).toBe(0);
      expect(notifications.askReady.at(-1)?.tasks).toEqual([]);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-loop')[2]!.ack).toBe('dispatch');

      harness.setStatus('p-loop', 'idle');
      harness.sessions.get('p-loop')!.blockingStatus = null;
      const r4 = parseResult(await loopService.handleToolCall('p-loop', 'agent_spawn', { engine: 'codex', prompt: 'review 4' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r4.taskId as string)!.childSessionId!, 'review 4 pass');
      await vi.advanceTimersByTimeAsync(3_100);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-loop')).toHaveLength(4);

      const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
      expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
    } finally {
      await loopService.dispose();
    }
  });

  it('prevents duplicate Auto-Return while pre-dispatch ensureRuntime is in flight, and releases inAutoDispatch right on ack', async () => {
    harness.addParent('p-flight', 'claude');
    let releasePreDispatch!: () => void;
    let hookCalls = 0;
    harness.promptHook = (sid, origin) => {
      if (sid === 'p-flight' && origin === 'auto') {
        hookCalls += 1;
        return new Promise<void>((resolve) => {
          releasePreDispatch = resolve;
        });
      }
      return undefined;
    };

    const cappedService = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'codex', available: true, defaultModelId: 'gpt-5', models: [{ id: 'gpt-5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      returnDebounceMs: 3_000,
      maxAutoReturnsPerRound: 1,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });

    try {
      const r1 = parseResult(await cappedService.handleToolCall('p-flight', 'agent_spawn', { engine: 'codex', prompt: 'task 1' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r1.taskId as string)!.childSessionId!, 'done 1');
      await vi.advanceTimersByTimeAsync(3_050);

      // Pre-dispatch is still awaiting ensureRuntime: inAutoDispatch holds hasPendingAutoReturn=true and blocks re-entry
      expect(hookCalls).toBe(1);
      expect(cappedService.hasPendingAutoReturn('p-flight')).toBe(true);
      cappedService.setComposerPresence('p-flight', false);
      cappedService.onParentTurnEnded('p-flight');
      await vi.advanceTimersByTimeAsync(3_500);
      expect(hookCalls).toBe(1);

      // Once ack:'dispatch' settles, inAutoDispatch releases immediately while parent is running;
      // a subsequent user turn/steer notification is NOT swallowed!
      releasePreDispatch();
      await Promise.resolve();
      await Promise.resolve();
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);
      expect(harness.statusOf('p-flight')).toBe('running');

      cappedService.onParentUserTurn('p-flight');
      harness.setStatus('p-flight', 'idle');
      harness.sessions.get('p-flight')!.blockingStatus = null;
      harness.promptHook = undefined;

      const r2 = parseResult(await cappedService.handleToolCall('p-flight', 'agent_spawn', { engine: 'codex', prompt: 'task 2' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r2.taskId as string)!.childSessionId!, 'done 2');
      await vi.advanceTimersByTimeAsync(3_100);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-flight')).toHaveLength(2);
    } finally {
      await cappedService.dispose();
    }
  });

  it('defers Auto-Return when isDispatching=true with idle status, recovers post-ack pre-turn failure, and honors user reset during inAutoDispatch', async () => {
    harness.addParent('p-race', 'claude');
    const raceService = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'codex', available: true, defaultModelId: 'gpt-5', models: [{ id: 'gpt-5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 1_000,
      maxAutoReturnsPerRound: 1,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });

    try {
      // 1. Parent status is still 'idle' while isDispatching=true (ack:'dispatch' -> turn.started gap): must defer, NOT collide
      harness.dispatchingSessions.add('p-race');
      const r1 = parseResult(await raceService.handleToolCall('p-race', 'agent_spawn', { engine: 'codex', prompt: 'gap task' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r1.taskId as string)!.childSessionId!, 'gap done');
      await vi.advanceTimersByTimeAsync(1_100);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-race')).toHaveLength(0);

      // Once dispatching clears, deferred auto-return fires; simulate post-ack pre-turn error -> rollback & retry succeeds
      harness.dispatchingSessions.delete('p-race');
      harness.keepIdleOnPrompt = true;
      await vi.advanceTimersByTimeAsync(1_100);
      const firstPrompt = harness.prompts.filter((p) => p.sessionId === 'p-race')[0]!;
      expect(firstPrompt).toBeDefined();
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);

      // Trigger post-ack error BEFORE turnStarted: must rollback returnedToParent & autoReturnCount and retry
      firstPrompt.onPostAckError?.({ reason: 'EPIPE before turn', turnStarted: false });
      expect(store.get(r1.taskId as string)?.returnedToParent).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-race')).toHaveLength(2);
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);

      // Post-ack error AFTER turnStarted must NOT blindly rollback or duplicate prompt
      const secondPrompt = harness.prompts.filter((p) => p.sessionId === 'p-race')[1]!;
      secondPrompt.onPostAckError?.({ reason: 'mid-turn disconnect', turnStarted: true });
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-race')).toHaveLength(2);

      // 2. Hit cap -> ask banner emitted; onParentUserTurn authoritatively clears ask banner even if called mid-inAutoDispatch
      const r2 = parseResult(await raceService.handleToolCall('p-race', 'agent_spawn', { engine: 'codex', prompt: 'capped task' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r2.taskId as string)!.childSessionId!, 'capped done');
      await vi.advanceTimersByTimeAsync(1_100);
      expect(notifications.askReady.at(-1)?.tasks.map((t) => t.taskId)).toEqual([r2.taskId]);

      raceService.onParentUserTurn('p-race');
      expect(notifications.askReady.at(-1)?.tasks).toEqual([]);
      expect(raceService.countPendingAskReturns('p-race')).toBe(0);

      // 3. During inAutoDispatch (slow ensureRuntime), a new user turn resets roundGen; if that in-flight auto-dispatch fails,
      //    it must NOT corrupt the new round's budget or trigger dispatch_exhausted, and dispatchPending must not kill t3's timer!
      let rejectPreDispatch!: (err: Error) => void;
      harness.promptHook = (sid, origin) => {
        if (sid === 'p-race' && origin === 'auto') {
          return new Promise<void>((_res, rej) => {
            rejectPreDispatch = rej;
          });
        }
        return undefined;
      };
      // Trigger auto-dispatch of r2 (still unreturned)
      raceService.onParentTurnEnded('p-race');
      await vi.advanceTimersByTimeAsync(1_050);

      // While r2 is inAutoDispatch, spawn & finish r3 so a second timer is armed; calling dispatchPendingReturn must NOT kill r3's timer
      const r3 = parseResult(await raceService.handleToolCall('p-race', 'agent_spawn', { engine: 'codex', prompt: 'concurrent task' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r3.taskId as string)!.childSessionId!, 'concurrent done');
      await vi.advanceTimersByTimeAsync(100);
      const concurrentManual = await raceService.dispatchPendingReturn('p-race');
      expect(concurrentManual.dispatched).toBe(false);
      expect(concurrentManual.reason).toBe('already_dispatching');

      // User starts a new round while r2 is still inAutoDispatch, then r2's pre-dispatch fails
      raceService.onParentUserTurn('p-race');
      harness.promptHook = undefined;
      rejectPreDispatch(new Error('preempted by user'));
      await Promise.resolve();
      await Promise.resolve();

      // Advance timer -> merged auto-return of r2 + r3 succeeds cleanly under the fresh user round (I10 clean!)
      await vi.advanceTimersByTimeAsync(1_100);
      expect(store.get(r2.taskId as string)?.returnedToParent).toBe(true);
      expect(store.get(r3.taskId as string)?.returnedToParent).toBe(true);

      const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
      expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
    } finally {
      harness.keepIdleOnPrompt = false;
      harness.dispatchingSessions.clear();
      harness.promptHook = undefined;
      await raceService.dispose();
    }
  });

  it('closes I10 cleanly on manual dispatch failure during debounce window and ignores in-flight failures after parent close', async () => {
    harness.addParent('p-manual', 'claude');
    const svc = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'codex', available: true, defaultModelId: 'gpt-5', models: [{ id: 'gpt-5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 1_000,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });

    try {
      // 1. Task finishes -> arms 1s timer (return.scheduled). Parent becomes running, user clicks manual return -> fails,
      //    must log return.skipped & re-schedule in always mode so I10 holds and task auto-returns once idle!
      const r1 = parseResult(await svc.handleToolCall('p-manual', 'agent_spawn', { engine: 'codex', prompt: 'manual fail test' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r1.taskId as string)!.childSessionId!, 'manual fail payload');
      await vi.advanceTimersByTimeAsync(100);

      harness.setStatus('p-manual', 'running');
      const failedManual = await svc.dispatchPendingReturn('p-manual');
      expect(failedManual.dispatched).toBe(false);

      // Once parent returns to idle, re-scheduled timer succeeds
      harness.setStatus('p-manual', 'idle');
      harness.sessions.get('p-manual')!.blockingStatus = null;
      await vi.advanceTimersByTimeAsync(1_100);
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);

      // 2. Parent closes while auto-dispatch is awaiting ensureRuntime -> rejection must NOT emit dispatch_exhausted or onAskReturnReady
      const askBeforeClose = notifications.askReady.length;
      const r2 = parseResult(await svc.handleToolCall('p-manual', 'agent_spawn', { engine: 'codex', prompt: 'close mid-flight' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.setStatus('p-manual', 'idle');
      harness.sessions.get('p-manual')!.blockingStatus = null;
      let rejectClosed!: (err: Error) => void;
      harness.promptHook = (sid, origin) => {
        if (sid === 'p-manual' && origin === 'auto') {
          return new Promise<void>((_res, rej) => {
            rejectClosed = rej;
          });
        }
        return undefined;
      };
      harness.completeChildTurn(store.get(r2.taskId as string)!.childSessionId!, 'close payload');
      await vi.advanceTimersByTimeAsync(1_050);

      await svc.onParentSessionClosed('p-manual');
      harness.setStatus('p-manual', 'closed');
      rejectClosed(new Error('Session closed'));
      await Promise.resolve();
      await Promise.resolve();

      expect(capturedLogs.some((e) => e.data.event === 'return.dispatch_exhausted')).toBe(false);
      expect(notifications.askReady.slice(askBeforeClose).some((n) => n.tasks.length > 0)).toBe(false);

      const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() + 65_000 });
      expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
    } finally {
      harness.promptHook = undefined;
      await svc.dispose();
    }
  });

  it('aligns retry exhaustion boundary (>3), suppresses mid-turn ask count, blocks manual while dispatching, and cleans up on archive/round-reset without I10 leaks', async () => {
    harness.addParent('p-edge', 'claude');
    const svc = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'codex', available: true, defaultModelId: 'gpt-5', models: [{ id: 'gpt-5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 1_000,
      maxAutoReturnsPerRound: 1,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });

    try {
      // 1) P1-3(b): 触顶后父会话仍在 running 时，countPendingAskReturns 必须为 0（不得中途在手机端提前亮横幅）
      const r1 = parseResult(await svc.handleToolCall('p-edge', 'agent_spawn', { engine: 'codex', prompt: 'turn 1' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r1.taskId as string)!.childSessionId!, 'done 1');
      await vi.advanceTimersByTimeAsync(1_050);
      // harness.prompt sets p-edge status='running' & blockingStatus='running'
      expect(store.get(r1.taskId as string)?.returnedToParent).toBe(true);

      const r2 = parseResult(await svc.handleToolCall('p-edge', 'agent_spawn', { engine: 'codex', prompt: 'turn 2 mid' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r2.taskId as string)!.childSessionId!, 'done 2 mid');
      await vi.advanceTimersByTimeAsync(1_050);
      expect(svc.countPendingAskReturns('p-edge')).toBe(0);
      expect(notifications.askReady).toHaveLength(0);

      // 父会话退出 running -> 防抖触发触顶降级 ask，此时双端才亮横幅
      harness.setStatus('p-edge', 'idle');
      harness.sessions.get('p-edge')!.blockingStatus = null;
      await vi.advanceTimersByTimeAsync(1_050);
      expect(svc.countPendingAskReturns('p-edge')).toBe(1);
      expect(notifications.askReady.at(-1)?.tasks.map((t) => t.taskId)).toEqual([r2.taskId]);

      // 2) P2-1: 手动回传遇 isDispatching=true（即使 status='idle'）必须返回 parent_busy 而非强插 prompt
      const promptsBeforeManual = harness.prompts.filter((p) => p.sessionId === 'p-edge').length;
      harness.dispatchingSessions.add('p-edge');
      const blockedManual = await svc.dispatchPendingReturn('p-edge');
      expect(blockedManual).toEqual({ dispatched: false, count: 1, reason: 'parent_busy' });
      expect(harness.prompts.filter((p) => p.sessionId === 'p-edge')).toHaveLength(promptsBeforeManual);
      harness.dispatchingSessions.delete('p-edge');

      // 3) P1-3(a): MAX_AUTO_RETURN_RETRIES=3 边界对齐：第 3 次失败后仍在 4s 退避等待（countPendingAskReturns=0, hasPendingAutoReturn=true），
      //    第 4 次失败才触发 dispatch_exhausted + ask；耗尽后新任务完成不重启死循环而刷新 ask
      svc.onParentUserTurn('p-edge');
      let failAttempts = 0;
      harness.promptHook = (sid, origin) => {
        if (sid === 'p-edge' && origin === 'auto') {
          failAttempts += 1;
          return Promise.reject(new Error(`transient fail #${failAttempts}`));
        }
        return undefined;
      };
      svc.onParentTurnEnded('p-edge');
      // 初次派发失败（attempt 1 -> 1s 退避）
      await vi.advanceTimersByTimeAsync(1_050);
      expect(failAttempts).toBe(1);
      expect(svc.countPendingAskReturns('p-edge')).toBe(0);
      expect(svc.hasPendingAutoReturn('p-edge')).toBe(true);
      // retry 1 失败（attempt 2 -> 2s 退避）
      await vi.advanceTimersByTimeAsync(1_050);
      expect(failAttempts).toBe(2);
      expect(svc.countPendingAskReturns('p-edge')).toBe(0);
      // retry 2 失败（attempt 3 -> 4s 退避）：仍未耗尽，countPendingAskReturns 必须为 0
      await vi.advanceTimersByTimeAsync(2_050);
      expect(failAttempts).toBe(3);
      expect(svc.countPendingAskReturns('p-edge')).toBe(0);
      expect(svc.hasPendingAutoReturn('p-edge')).toBe(true);
      // retry 3 失败（attempt 4 > 3 -> dispatch_exhausted + ask）
      await vi.advanceTimersByTimeAsync(4_050);
      expect(failAttempts).toBe(4);
      expect(svc.countPendingAskReturns('p-edge')).toBe(1);
      expect(svc.hasPendingAutoReturn('p-edge')).toBe(false);
      expect(notifications.askReady.at(-1)?.tasks.map((t) => t.taskId)).toEqual([r2.taskId]);

      // 耗尽态下再来新终态任务：不发第 5 次自动回传，直接刷新 ask 列表含 2 条
      const r3 = parseResult(await svc.handleToolCall('p-edge', 'agent_spawn', { engine: 'codex', prompt: 'late task' }));
      await vi.advanceTimersByTimeAsync(1);
      harness.completeChildTurn(store.get(r3.taskId as string)!.childSessionId!, 'late done');
      await vi.advanceTimersByTimeAsync(1_050);
      expect(failAttempts).toBe(4);
      expect(notifications.askReady.at(-1)?.tasks.map((t) => t.taskId)).toEqual([r2.taskId, r3.taskId]);

      // 4) P1-4: inAutoDispatch 期间用户开新轮次且切到 off，旧派发失败后必须补打 return.skipped('round_reset') 闭合 I10
      svc.onParentUserTurn('p-edge');
      let rejectRoundReset!: (err: Error) => void;
      harness.promptHook = (sid, origin) => {
        if (sid === 'p-edge' && origin === 'auto') {
          return new Promise<void>((_res, rej) => {
            rejectRoundReset = rej;
          });
        }
        return undefined;
      };
      svc.onParentTurnEnded('p-edge');
      await vi.advanceTimersByTimeAsync(1_050);
      settingsState = { ...settingsState, defaultReturnMode: 'off' };
      svc.onParentUserTurn('p-edge');
      rejectRoundReset(new Error('aborted during round reset'));
      await Promise.resolve();
      await Promise.resolve();
      expect(capturedLogs.some((e) => e.data.event === 'return.skipped' && e.data.reason === 'round_reset')).toBe(true);

      // 5) P1-6: 父会话归档立即取消定时器、清 ask 与状态，且不唤醒已归档父会话
      settingsState = { ...settingsState, defaultReturnMode: 'always' };
      harness.promptHook = undefined;
      const promptsBeforeArchive = harness.prompts.filter((p) => p.sessionId === 'p-edge').length;
      svc.onParentTurnEnded('p-edge');
      await vi.advanceTimersByTimeAsync(100);
      harness.sessions.get('p-edge')!.meta.archived = true;
      svc.onParentSessionArchived('p-edge');
      expect(svc.hasPendingAutoReturn('p-edge')).toBe(false);
      expect(svc.countPendingAskReturns('p-edge')).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(harness.prompts.filter((p) => p.sessionId === 'p-edge')).toHaveLength(promptsBeforeArchive);

      const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() + 65_000 });
      expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
    } finally {
      harness.dispatchingSessions.clear();
      harness.promptHook = undefined;
      await svc.dispose();
    }
  });

  it('emits authoritative empty askReturnReady in ask mode even after app restart when askPromptActive is empty', async () => {
    harness.addParent('p-restart', 'claude');
    settingsState = { ...settingsState, defaultReturnMode: 'ask' };

    const seedTask = (id: string): void => {
      store.upsert({
        id,
        parentSessionId: 'p-restart',
        parentEngine: 'claude',
        parentPermissionMode: 'default',
        permissionMode: 'default',
        engine: 'codex',
        access: 'shared',
        status: 'completed',
        resultSummary: `persisted-${id}`,
        startedAt: Date.now() - 1_000,
        updatedAt: Date.now(),
        endedAt: Date.now(),
      });
    };

    // 模拟应用重启：store 中有持久化未回传终态任务，但全新 XAgentService 内存 askPromptActive 为空
    seedTask('t-restart-1');
    const restarted = new XAgentService({
      sessions: harness,
      catalog: { getCatalog: () => [{ id: 'codex', available: true, defaultModelId: 'gpt-5' }] },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 1_000,
    });

    try {
      expect(restarted.countPendingAskReturns('p-restart')).toBe(1);

      // 1) 重启后直接点手动回传：即使 askPromptActive 为空，也必须发空 askReturnReady([]) 供双端清横幅与刷新 runtime
      const res = await restarted.dispatchPendingReturn('p-restart');
      expect(res).toEqual({ dispatched: true, count: 1 });
      expect(notifications.askReady.at(-1)).toEqual({ parentSessionId: 'p-restart', tasks: [] });

      // 2) 重启后有未回传任务时用户发新回合：必须发空 askReturnReady([])，且 countPendingAskReturns/askReturnPending 同步归 0；
      //    直到有新终态任务完成后再恢复全量未回传计数
      harness.setStatus('p-restart', 'idle');
      seedTask('t-restart-2');
      expect(restarted.countPendingAskReturns('p-restart')).toBe(1);
      expect(restarted.listParentSignals()['p-restart']?.askReturnPending).toBe(true);
      const beforeUser = notifications.askReady.length;
      restarted.onParentUserTurn('p-restart');
      expect(notifications.askReady.slice(beforeUser)).toEqual([{ parentSessionId: 'p-restart', tasks: [] }]);
      expect(restarted.countPendingAskReturns('p-restart')).toBe(0);
      expect(restarted.listParentSignals()['p-restart']?.askReturnPending).toBeUndefined();

      seedTask('t-restart-3');
      expect(restarted.countPendingAskReturns('p-restart')).toBe(2);
      expect(restarted.listParentSignals()['p-restart']?.askReturnPending).toBe(true);

      // 3) 重启后有未回传任务时父会话归档：必须发空 askReturnReady([])
      const beforeArchive = notifications.askReady.length;
      harness.sessions.get('p-restart')!.meta.archived = true;
      restarted.onParentSessionArchived('p-restart');
      expect(notifications.askReady.slice(beforeArchive)).toEqual([{ parentSessionId: 'p-restart', tasks: [] }]);
    } finally {
      await restarted.dispose();
    }
  });

  it('cancels active children and aborts pending waits when parent closes', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'long' }));
    await vi.advanceTimersByTimeAsync(1);

    const waitPromise = service.handleToolCall('p-1', 'agent_wait', { task_ids: [spawned.taskId] }, { callId: 'w-close' });
    await service.onParentSessionClosed('p-1');
    const waitResult = parseResult(await waitPromise);
    expect(waitResult.settled).toBe(false);
    expect(waitResult.reason).toBe('parent_closed');
    expect(store.get(spawned.taskId as string)!.closeReason).toBe('parent_closed');
    expect(harness.deletedIds).toContain(store.get(spawned.taskId as string)!.childSessionId);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('enforces hard task timeout via taskTimeoutMin', async () => {
    settingsState = { ...settingsState, taskTimeoutMin: 2 };
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'hang' }));
    await vi.advanceTimersByTimeAsync(1);
    const taskId = spawned.taskId as string;

    await vi.advanceTimersByTimeAsync(2 * 60_000 + 50);
    expect(store.get(taskId)!.status).toBe('timed_out');
    expect(store.get(taskId)!.releasedAt).toBeDefined();

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('keeps task updatedAt and parentSignal.activeAt stable during child streaming/duplicate running status, refreshes on discrete transitions, and retains signal after release', async () => {
    const parent = harness.addParent('p-1', 'claude');
    const initParentUpdatedAt = parent.updatedAt;

    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', role: 'worker', prompt: 'work' }));
    await vi.advanceTimersByTimeAsync(1);
    const taskId = spawned.taskId as string;
    const childId = store.get(taskId)!.childSessionId!;
    const t0 = store.get(taskId)!.updatedAt;

    // 1. 子会话流式进度（即使跨过节流窗）不再刷新 task.updatedAt 与 parentSignal.activeAt，避免多进行中对话排序互超
    await vi.advanceTimersByTimeAsync(4_000);
    harness.emit(childId, { type: 'thinking.delta', turnId: 1, text: 'reasoning...' });
    harness.emit(childId, { type: 'text.delta', turnId: 1, text: 'analyzing...' });
    harness.emit(childId, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-stream-1',
      toolName: 'Read',
      title: 'Read file',
      status: 'completed',
    });
    expect(store.get(taskId)!.updatedAt).toBe(t0);
    expect(service.listParentSignals()['p-1']).toEqual({ activeAt: t0, active: true });
    expect(service.getDerivedFamilyNodes().find((n) => n.parentId === 'p-1')?.updatedAt).toBe(t0);

    // 2. agent_send 跟进指令属真实交互边界，刷新活跃时间
    await vi.advanceTimersByTimeAsync(4_000);
    const sent = await service.handleToolCall('p-1', 'agent_send', { task_id: taskId, message: 'next step' });
    expect(sent.isError).toBeFalsy();
    const t2 = store.get(taskId)!.updatedAt;
    expect(t2).toBeGreaterThan(t0);
    expect(service.getParentSignal('p-1')).toEqual({ activeAt: t2, active: true });

    // 3. 子会话首次进入 running 状态刷新一次；已处于 running 时重复收到 running 不再推进活跃时间
    await vi.advanceTimersByTimeAsync(4_000);
    harness.emit(childId, { type: 'session.status', status: 'running' });
    const t3 = store.get(taskId)!.updatedAt;
    expect(t3).toBeGreaterThan(t2);
    await vi.advanceTimersByTimeAsync(4_000);
    harness.emit(childId, { type: 'session.status', status: 'running' });
    expect(store.get(taskId)!.updatedAt).toBe(t3);
    expect(service.getParentSignal('p-1')).toEqual({ activeAt: t3, active: true });

    // 4. 终态关闭运行时并保留派生会话后，仍保留宿主冒泡时间戳且 active 转为 false，宿主 meta.updatedAt 不被篡改
    harness.completeChildTurn(childId, 'all done');
    await vi.advanceTimersByTimeAsync(3_100);
    expect(harness.closedIds).toContain(childId);
    expect(harness.deletedIds).not.toContain(childId);
    const sigAfterRelease = service.listParentSignals()['p-1'];
    expect(sigAfterRelease).toBeDefined();
    expect(sigAfterRelease!.active).toBe(false);
    expect(sigAfterRelease!.activeAt).toBeGreaterThanOrEqual(t3);
    expect(sigAfterRelease!.activeAt).toBe(store.get(taskId)!.updatedAt);
    expect(service.getDerivedFamilyNodes().find((n) => n.parentId === 'p-1')?.updatedAt).toBe(sigAfterRelease!.activeAt);
    expect(parent.updatedAt).toBe(initParentUpdatedAt);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('keeps concurrent XAgent parent signals deterministic without racing on streaming progress or duplicate running frames', async () => {
    harness.addParent('p-older', 'claude');
    const olderSpawn = parseResult(await service.handleToolCall('p-older', 'agent_spawn', { engine: 'codex', prompt: 'older task' }));
    const olderTaskId = olderSpawn.taskId as string;
    const olderChildId = store.get(olderTaskId)!.childSessionId!;
    harness.emit(olderChildId, { type: 'session.status', status: 'running' });

    await vi.advanceTimersByTimeAsync(60_000);

    harness.addParent('p-newer', 'claude');
    const newerSpawn = parseResult(await service.handleToolCall('p-newer', 'agent_spawn', { engine: 'kimi', prompt: 'newer task' }));
    const newerTaskId = newerSpawn.taskId as string;
    const newerChildId = store.get(newerTaskId)!.childSessionId!;
    harness.emit(newerChildId, { type: 'session.status', status: 'running' });

    const baselineSignals = service.listParentSignals();
    expect(baselineSignals['p-newer']!.activeAt).toBeGreaterThan(baselineSignals['p-older']!.activeAt);

    // 较旧子代理此后持续流式输出并重复上报 running，不得反超较新任务
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(3_500);
      harness.emit(olderChildId, { type: 'text.delta', turnId: 1, text: `chunk-${i}` });
      harness.emit(olderChildId, { type: 'session.status', status: 'running' });
    }
    const afterStreamingSignals = service.listParentSignals();
    expect(afterStreamingSignals['p-older']!.activeAt).toBe(baselineSignals['p-older']!.activeAt);
    expect(afterStreamingSignals['p-newer']!.activeAt).toBe(baselineSignals['p-newer']!.activeAt);
    expect(afterStreamingSignals['p-newer']!.activeAt).toBeGreaterThan(afterStreamingSignals['p-older']!.activeAt);
  });

  it('clears stale child lastError on turn.started across Antigravity slot retry', async () => {
    harness.addParent('p-1', 'claude', 'auto');
    catalogList.push({
      id: 'antigravity',
      available: true,
      defaultModelId: 'gemini-3.8-flash-low',
      models: [{ id: 'gemini-3.8-flash-low' }],
    });

    const spawnRes = await service.handleToolCall('p-1', 'agent_spawn', {
      engine: 'antigravity',
      prompt: 'retry on second slot',
    });
    const taskId = parseResult(spawnRes).taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;

    // 1 号槽报 quotaExhausted；切号后 2 号槽发起 turn.started，必须清掉上一槽残留 error
    harness.emit(childId, { type: 'error', source: 'provider', message: 'slot-1 quota exhausted', quotaExhausted: true });
    harness.emit(childId, { type: 'turn.started', turnId: 2 });
    harness.emit(childId, { type: 'session.status', status: 'error', detail: 'slot-2 network timeout' });
    const childSession = harness.sessions.get(childId)!;
    childSession.blockingStatus = null;
    childSession.meta.status = 'error';
    harness.emit(childId, { type: 'turn.ended', turnId: 2, stopReason: 'error', durationMs: 500 });

    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(taskId)?.status).toBe('failed');
    expect(store.get(taskId)?.error).toBe('slot-2 network timeout');

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('defers child return instead of treating handover closed window as parent_closed, and flushes after recovery settles', async () => {
    harness.addParent('p-1', 'antigravity', 'auto');
    catalogList.push({
      id: 'antigravity',
      available: true,
      defaultModelId: 'gemini-3.8-flash-low',
      models: [{ id: 'gemini-3.8-flash-low' }],
    });

    const spawnRes = await service.handleToolCall('p-1', 'agent_spawn', {
      engine: 'antigravity',
      prompt: 'work during parent handover',
    });
    const taskId = parseResult(spawnRes).taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;

    // 父会话进入切号交接：status 短暂变成 closed，同时 pendingAccountRecovery 返回未决 Promise
    const parent = harness.sessions.get('p-1')!;
    let releaseRecovery!: (outcome: 'cancelled' | 'failed' | 'resumed') => void;
    const recoveryPromise = new Promise<'cancelled' | 'failed' | 'resumed'>((resolve) => {
      releaseRecovery = resolve;
    });
    parent.meta.status = 'closed';
    harness.recoveryPromises.set('p-1', recoveryPromise);

    harness.completeChildTurn(childId, 'result ready during handover');
    await vi.advanceTimersByTimeAsync(3_500);

    // 交接窗口内不得取消，也不得因 parent_closed 放弃回传
    expect(store.get(taskId)?.status).toBe('completed');
    expect(store.get(taskId)?.returnedToParent).toBeFalsy();
    expect(harness.prompts.filter((p) => p.sessionId === 'p-1')).toHaveLength(0);

    // 交接结束后，即使未再触发新 turn.ended，recovery Promise 收口也应自动唤醒并回传
    harness.recoveryPromises.delete('p-1');
    parent.meta.status = 'idle';
    releaseRecovery('resumed');
    await vi.advanceTimersByTimeAsync(3_500);

    expect(store.get(taskId)?.returnedToParent).toBe(true);
    const parentReturns = harness.prompts.filter((p) => p.sessionId === 'p-1');
    expect(parentReturns).toHaveLength(1);
    expect(parentReturns[0]!.text).toContain('result ready during handover');

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('projects inline TaskCard lifecycle (spawn, model drift, stream transcript, approval, cross-turn fold & settle)', async () => {
    harness.addParent('p-1', 'antigravity', 'default');
    harness.turnIds.set('p-1', 3);

    const spawnRes = await service.handleToolCall('p-1', 'agent_spawn', {
      engine: 'kimi',
      model: 'kimi-k2.5',
      role: 'architect',
      prompt: '  审阅架构设计\n第二行详细要求  ',
    });
    const taskId = parseResult(spawnRes).taskId as string;
    const expectedCardId = `xagent:${taskId}`;

    const hostEvs = () => harness.hostEvents.get('p-1') ?? [];
    const cardUpserts = () =>
      hostEvs().filter(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === expectedCardId,
      );

    // 开卡帧立刻注入，且带入 taskPrompt、role/model 与活动 ids
    expect(cardUpserts().length).toBeGreaterThanOrEqual(1);
    const openCard = cardUpserts()[0]!;
    expect(openCard.turnId).toBe(3);
    expect(openCard.toolName).toBe('xagent');
    expect(openCard.toolKind).toBe('task');
    expect(openCard.title).toBe('审阅架构设计');
    expect(openCard.status).toBe('in_progress');
    expect(openCard.content?.background).toBe(true);
    expect(openCard.content?.bgTracking).toBe('live');
    expect(openCard.content?.taskPrompt).toContain('第二行详细要求');
    expect(openCard.content?.subagent).toMatchObject({
      agentType: 'Kimi Code',
      name: 'architect',
      model: 'kimi-k2.5',
      modelSource: 'configured',
      configured: 'kimi-k2.5',
      ids: [expectedCardId],
    });
    expect(openCard.content?.progress?.line).toBe('Spawning…');

    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;

    // 1. 子会话 session.meta 报实际生效模型 → 推模型漂移补丁卡
    harness.emit(childId, {
      type: 'session.meta',
      patch: { modelId: 'kimi-k2.5-0905' },
    });
    const modelPatch = cardUpserts().find((e) => e.content?.subagent?.model === 'kimi-k2.5-0905');
    expect(modelPatch?.content?.subagent).toMatchObject({
      model: 'kimi-k2.5-0905',
      modelSource: 'engine',
      configured: 'kimi-k2.5',
      drift: true,
      ids: [expectedCardId],
    });

    // 2. 子会话流式 thinking / 幂等工具卡 / text → 经真实 SubagentStream 节流进 progress.transcript
    harness.emit(childId, { type: 'thinking.delta', turnId: 1, text: 'Checking modules...' });
    harness.emit(childId, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'c-grep',
      toolName: 'Grep',
      toolKind: 'search',
      title: 'Search src/main',
      status: 'in_progress',
    });
    // 同一工具再次推 in_progress patch 不应重复累计 toolCallCount
    harness.emit(childId, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'c-grep',
      toolName: 'Grep',
      toolKind: 'search',
      title: 'Search src/main',
      status: 'in_progress',
    });
    harness.emit(childId, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'c-grep',
      toolName: 'Grep',
      toolKind: 'search',
      title: 'Search src/main',
      status: 'completed',
      content: { text: '3 matches' },
    });
    harness.emit(childId, { type: 'text.delta', turnId: 1, text: 'Found issue A' });
    await vi.advanceTimersByTimeAsync(350);

    const streamedTranscriptKinds = cardUpserts()
      .flatMap((e) => e.content?.progress?.transcript ?? [])
      .map((entry) => entry.kind);
    expect(streamedTranscriptKinds).toEqual(
      expect.arrayContaining(['think', 'tool_call', 'tool_result', 'text']),
    );

    // 3. 审批挂起与批准放行同步更新卡状态行
    harness.emit(childId, {
      type: 'permission.request',
      turnId: 1,
      isQuestion: false,
      requestId: 'req-ui-1',
      title: 'Run vitest',
      body: 'npm test',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const waitPatch = [...cardUpserts()].reverse()[0]!;
    expect(waitPatch.content?.progress?.line).toBe('Awaiting approval: [Kimi Code · architect] Run vitest');

    expect(service.answerPermission(`xagent:${taskId}:req-ui-1`, 'allow')).toBe(true);
    const resumePatch = [...cardUpserts()].reverse()[0]!;
    expect(resumePatch.content?.progress?.line).toBe('Running…');

    // 4. 跨回合折算验证：父回合 3 先结束，任务仍在后台运行（不得折叠收口）
    let msgs: UnifiedMessage[] = [];
    for (const ev of hostEvs()) {
      msgs = foldMessages(msgs, ev);
    }
    msgs = foldMessages(msgs, { type: 'turn.ended', turnId: 3, stopReason: 'end_turn', durationMs: 1000 });
    const foldedInFlight = msgs.find((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === expectedCardId)!;
    expect(foldedInFlight.status).toBe('in_progress');
    expect(foldedInFlight.content?.background).toBe(true);
    expect(foldedInFlight.content?.progress?.transcript?.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['think', 'tool_call', 'tool_result', 'text']),
    );
    const itemsMidTurn = foldFinishedTurns(buildStream(msgs), msgs);
    expect(
      itemsMidTurn.some(
        (it) => it.type === 'msg' && it.msg.kind === 'tool_call' && it.msg.toolCallId === expectedCardId,
      ),
    ).toBe(true);

    // 5. 子代理完成交卷 → 终态卡清理 background/ids 并带上完整 stats、结果与冲洗后的 transcript
    const evsBeforeFinish = hostEvs().length;
    harness.completeChildTurn(childId, '架构审阅结论：OK', { inputTokens: 200, outputTokens: 80 });
    await vi.advanceTimersByTimeAsync(150);

    const lateEvs = hostEvs().slice(evsBeforeFinish);
    const terminalCard = lateEvs.find(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === expectedCardId && e.status === 'completed',
    )!;
    expect(terminalCard).toBeDefined();
    expect(terminalCard.turnId).toBe(3);
    expect(terminalCard.content?.background).toBe(false);
    expect(terminalCard.content?.text).toBe('架构审阅结论：OK');
    expect(terminalCard.content?.progress?.line).toBe('Completed');
    expect(terminalCard.content?.progress?.transcript?.length).toBeGreaterThanOrEqual(4);
    expect(terminalCard.content?.subagent?.ids).toEqual([]);
    expect(terminalCard.content?.subagent?.stats?.totalTokens).toBe(280);
    expect(terminalCard.content?.subagent?.stats?.totalToolUseCount).toBe(1);
    expect(terminalCard.content?.subagent?.stats?.totalDurationMs).toBeGreaterThanOrEqual(0);

    for (const ev of lateEvs) {
      msgs = foldMessages(msgs, ev);
    }
    const matchingCards = msgs.filter((m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === expectedCardId);
    expect(matchingCards).toHaveLength(1);
    expect(matchingCards[0]!.status).toBe('completed');
    expect(matchingCards[0]!.content?.background).toBe(false);
    expect(matchingCards[0]!.content?.subagent?.ids).toEqual([]);
    expect(matchingCards[0]!.content?.taskPrompt).toContain('第二行详细要求');

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('settles inline TaskCard on UI cancel and on pre-child creation failure', async () => {
    harness.addParent('p-1', 'codex', 'default');

    // A. 用户点击 Stop 取消任务 → 卡收口为 canceled 并清掉 background/ids
    const spawnA = await service.handleToolCall('p-1', 'agent_spawn', {
      engine: 'kimi',
      prompt: 'long running task',
    });
    const taskA = parseResult(spawnA).taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    await service.cancelTaskFromUi(taskA, 'p-1');

    const cardA = [...(harness.hostEvents.get('p-1') ?? [])]
      .reverse()
      .find(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === `xagent:${taskA}`,
      )!;
    expect(cardA.status).toBe('canceled');
    expect(cardA.content?.background).toBe(false);
    expect(cardA.content?.subagent?.ids).toEqual([]);
    expect(cardA.content?.progress?.line).toBe('Cancelled');

    // B. createDerivedSession 失败 → 卡收口为 failed 且带上错误信息
    vi.spyOn(harness, 'createDerivedSession').mockRejectedValueOnce(new Error('worktree creation failed'));
    const spawnB = await service.handleToolCall('p-1', 'agent_spawn', {
      engine: 'codex',
      prompt: 'fail before spawn',
    });
    const taskB = parseResult(spawnB).taskId as string;
    await vi.advanceTimersByTimeAsync(50);

    const cardB = [...(harness.hostEvents.get('p-1') ?? [])]
      .reverse()
      .find(
        (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
          e.type === 'tool.upsert' && e.toolCallId === `xagent:${taskB}`,
      )!;
    expect(cardB.status).toBe('failed');
    expect(cardB.content?.background).toBe(false);
    expect(cardB.content?.subagent?.ids).toEqual([]);
    expect(cardB.content?.text).toBe('worktree creation failed');

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('exposes defaultModelPolicy/efforts in agent_status & manifestJson and clamps invalid requested effort on spawn', async () => {
    harness.addParent('p-1', 'antigravity', 'yolo');
    const manyModels = Array.from({ length: 22 }, (_, i) => ({
      id: `kimi/extra-${i}`,
      efforts: ['off', 'low', 'high', 'max'],
    }));
    manyModels.push({ id: 'kimi/k3.1-pro', efforts: ['off', 'low', 'high', 'max'] });
    manyModels.push({ id: 'kimi/k3.1-pro-highspeed', efforts: ['off', 'low', 'high', 'max'] });
    catalogList = [
      {
        id: 'kimi',
        available: true,
        defaultModelId: 'kimi/k3.1-pro',
        defaultEffort: 'max',
        models: manyModels,
      },
    ];

    await service.refreshCatalogSummary();
    const manifest = JSON.parse(service.manifestJson()) as Array<{
      name: string;
      description: string;
      inputSchema: { properties: Record<string, { description?: string }> };
    }>;
    const spawnSpec = manifest.find((t) => t.name === 'agent_spawn')!;
    expect(spawnSpec.description).toContain('kimi(default:kimi/k3.1-pro,effort:max)');
    expect(spawnSpec.description).toContain('omit "model" and "effort"');
    expect(spawnSpec.description).toContain("prefer the current engine's own native subagent");
    expect(spawnSpec.description).toContain('explicitly requests "xagent"');
    expect(spawnSpec.inputSchema.properties.model!.description).toContain('OMIT by default');
    expect(spawnSpec.inputSchema.properties.effort!.description).toContain('OMIT by default');

    const status = parseResult(await service.handleToolCall('p-1', 'agent_status', {}));
    expect(status.defaultModelPolicy).toContain('Omit "model" and "effort"');
    const kimiEngine = (status.availableEngines as Array<Record<string, unknown>>).find((e) => e.id === 'kimi')!;
    expect(kimiEngine.defaultModelId).toBe('kimi/k3.1-pro');
    expect(kimiEngine.defaultEffort).toBe('max');
    const models = kimiEngine.models as Array<{ id: string; efforts?: string[] }>;
    expect(models).toHaveLength(20);
    expect(models.find((m) => m.id === 'kimi/k3.1-pro')?.efforts).toEqual(['off', 'low', 'high', 'max']);

    // Unsupported effort='medium' on kimi/k3.1-pro-highspeed gets clamped to 'low' before child session creation
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', {
        engine: 'kimi',
        model: 'kimi/k3.1-pro-highspeed',
        effort: 'medium',
        prompt: 'audit',
      }),
    );
    expect(spawned.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const task = store.get(spawned.taskId as string)!;
    expect(task.effort).toBe('low');
    expect(harness.metaOf(task.childSessionId!)?.effort).toBe('low');
  });

  it('cancels child session BEFORE releasing its runtime and persists snapshot usage, apiCalls, byModel, and costUsd on cancel & timeout', async () => {
    harness.addParent('p-1', 'codex', 'yolo');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', {
        engine: 'kimi',
        prompt: 'long audit',
      }),
    );
    expect(spawned.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const task1 = store.get(spawned.taskId as string)!;
    const child1 = task1.childSessionId!;

    // Simulate pre-cancel 30s checkpoint + post-cancel additional tokens flushed by adapter
    harness.usageSnapshots.set(child1, {
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 10_000,
        cachedInputTokens: 500_000,
        apiCalls: 14,
      },
      resolvedModel: 'kimi/k3.1-pro',
    });
    harness.cancelHook = async (sid) => {
      // Simulate adapter flushing final increment on abort AND stopGate preventing premature runtime release
      harness.emit(sid, {
        type: 'session.status',
        status: 'closed',
        detail: 'destroyed',
      });
      await Promise.resolve();
      expect(harness.sessions.has(sid)).toBe(true);
      harness.usageSnapshots.set(sid, {
        usage: {
          inputTokens: 1_200_000,
          outputTokens: 12_000,
          cachedInputTokens: 600_000,
          apiCalls: 18,
          byModel: [
            { model: 'kimi/k3.1-pro', inputTokens: 1_200_000, outputTokens: 12_000, cachedInputTokens: 600_000, calls: 18 },
          ],
        },
        resolvedModel: 'kimi/k3.1-pro',
      });
    };

    const cancelRes = parseResult(
      await service.handleToolCall('p-1', 'agent_cancel', { task_id: task1.id, reason: 'too slow' }),
    );
    expect(cancelRes.ok).toBe(true);
    expect(harness.lifecycleOps).toEqual([`cancel:${child1}`, `close:${child1}`]);

    const afterCancel = store.get(task1.id)!;
    expect(afterCancel.status).toBe('cancelled');
    expect(afterCancel.usage).toEqual({
      inputTokens: 1_200_000,
      outputTokens: 12_000,
      cachedInputTokens: 600_000,
      apiCalls: 18,
      byModel: [
        { model: 'kimi/k3.1-pro', inputTokens: 1_200_000, outputTokens: 12_000, cachedInputTokens: 600_000, calls: 18 },
      ],
    });
    expect(afterCancel.costUsd).toBeCloseTo((1_200_000 + 12_000) * 0.00001, 6);
    expect(service.getDerivedUsageSnapshots('p-1')).toEqual([
      {
        derivedSessionId: child1,
        snapshotKey: `xagent:${task1.id}`,
        model: 'kimi/k3.1-pro',
        engine: 'kimi',
        input: 1_200_000,
        output: 12_000,
        cached: 600_000,
        calls: 18,
        byModel: [
          { model: 'kimi/k3.1-pro', inputTokens: 1_200_000, outputTokens: 12_000, cachedInputTokens: 600_000, calls: 18 },
        ],
        costUsd: afterCancel.costUsd,
        ts: afterCancel.endedAt,
      },
    ]);

    // Case 2: empty turn.ended(cancelled) wipes nothing -> preSnap wins cleanly on timeout
    harness.cancelHook = undefined;
    harness.lifecycleOps = [];
    const spawned2 = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', {
        engine: 'kimi',
        prompt: 'timeout audit',
      }),
    );
    await vi.advanceTimersByTimeAsync(1);
    const task2 = store.get(spawned2.taskId as string)!;
    const child2 = task2.childSessionId!;
    harness.usageSnapshots.set(child2, {
      usage: { inputTokens: 50_000, outputTokens: 2_000, cachedInputTokens: 10_000, apiCalls: 5 },
      costUsd: 0.42,
      resolvedModel: 'kimi/k3.1-pro',
    });
    harness.cancelHook = async (sid) => {
      // Simulate engine dropping usage snapshot on abort
      harness.usageSnapshots.delete(sid);
    };

    await vi.advanceTimersByTimeAsync(120 * 60_000 + 50);
    expect(harness.lifecycleOps).toEqual([`cancel:${child2}`, `close:${child2}`]);
    const timedOut = store.get(task2.id)!;
    expect(timedOut.status).toBe('timed_out');
    const hostBg = toHostBackgroundTask(timedOut);
    expect(hostBg.status).toBe('timed_out');
    const hostEv = buildHostBackgroundEvent(timedOut);
    expect(hostEv).toMatchObject({ type: 'background.task.settled', status: 'timed_out', timedOut: true });
    expect(timedOut.usage).toEqual({
      inputTokens: 50_000,
      outputTokens: 2_000,
      cachedInputTokens: 10_000,
      apiCalls: 5,
    });
    expect(timedOut.costUsd).toBe(0.42);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('bounds cachedEnginesHint when refreshing a large 8-engine catalog so agent_spawn stays compact', async () => {
    const engines: EngineId[] = ['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];
    catalogList = engines.map((id) => ({
      id,
      available: true,
      defaultModelId: `provider/extremely-verbose-model-identifier-for-${id}-v9.5-preview`,
      defaultEffort: 'high',
      models: [
        {
          id: `provider/extremely-verbose-model-identifier-for-${id}-v9.5-preview`,
          efforts: ['low', 'medium', 'high', 'max'],
        },
      ],
    }));

    await service.refreshCatalogSummary();
    const manifest = JSON.parse(service.manifestJson()) as Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }>;
    const spawnSpec = manifest.find((t) => t.name === 'agent_spawn')!;
    const enginesMatch = spawnSpec.description.match(/Engines: (.*)\. Always omit/);
    const capturedHint = enginesMatch?.[1] ?? '';
    expect(capturedHint.length).toBeGreaterThan(0);
    expect(capturedHint.length).toBeLessThanOrEqual(260);
    for (const id of engines) {
      expect(capturedHint).toContain(id);
    }
    const openParens = (capturedHint.match(/\(/g) ?? []).length;
    const closeParens = (capturedHint.match(/\)/g) ?? []).length;
    expect(openParens).toBe(closeParens);
    expect(JSON.stringify(spawnSpec).length).toBeLessThanOrEqual(1450);
    expect(service.manifestJson().length).toBeLessThanOrEqual(3000);
  });

  it.each(['codex', 'kimi', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'] as const)(
    'resumes a restart-interrupted %s task with the same taskId and child session',
    async (engine) => {
      harness.addParent('p-1', 'claude');
      catalogList = [{ id: engine, available: true, defaultModelId: 'model-1', models: [{ id: 'model-1' }] }];
      const spawned = parseResult(
        await service.handleToolCall('p-1', 'agent_spawn', { engine, prompt: `original ${engine} task` }),
      );
      const taskId = spawned.taskId as string;
      await vi.advanceTimersByTimeAsync(1);
      const childId = store.get(taskId)!.childSessionId!;
      harness.sessions.get(childId)!.transcript = 'partial work';

      await simulateApplicationRestart();

      expect(harness.hasSession(childId)).toBe(true);
      expect(store.get(taskId)).toMatchObject({ status: 'failed', interruptedByRestart: true });
      const status = parseResult(await service.handleToolCall('p-1', 'agent_status', { task_id: taskId }));
      expect((status.task as Record<string, unknown>).resumable).toBe(true);

      const resumed = parseResult(await service.handleToolCall('p-1', 'agent_resume', { task_id: taskId }));
      expect(resumed).toMatchObject({ ok: true, taskId, resumeMode: 'resumed' });
      await vi.advanceTimersByTimeAsync(1);
      expect(store.get(taskId)).toMatchObject({ childSessionId: childId, status: 'running', resumeCount: 1 });
      expect(harness.prompts).toHaveLength(2);
      expect(harness.prompts[1]).toMatchObject({ sessionId: childId, origin: 'auto' });
      expect(harness.prompts[1]!.text).toContain('verify whether it already completed');

      const duplicate = parseResult(await service.handleToolCall('p-1', 'agent_resume', { task_id: taskId }));
      expect(duplicate.alreadyActive).toBe(true);
      expect(harness.prompts).toHaveLength(2);

      const sent = parseResult(await service.handleToolCall('p-1', 'agent_send', { task_id: taskId, message: 'continue safely' }));
      expect(sent.ok).toBe(true);
      expect(harness.steers).toEqual([{ sessionId: childId, text: 'continue safely' }]);

      harness.completeChildTurn(childId, 'finished after restart');
      await vi.advanceTimersByTimeAsync(150);
      expect(store.get(taskId)).toMatchObject({ status: 'completed', resultSummary: 'finished after restart' });
      const afterCompletion = await service.handleToolCall('p-1', 'agent_resume', { task_id: taskId });
      expect(afterCompletion.isError).toBe(true);
      expect(parseResult(afterCompletion).code).toBe('task_not_resumable');
      const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
      expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
    },
  );

  it('uses an explicit handover when the child is missing and preserves checkpoint usage', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'audit interrupted work' }),
    );
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const oldChildId = store.get(taskId)!.childSessionId!;
    harness.sessions.get(oldChildId)!.transcript = 'latest partial output';
    harness.usageSnapshots.set(oldChildId, {
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        cachedInputTokens: 10,
        apiCalls: 2,
        byModel: [{ model: 'gpt-5.4', inputTokens: 100, outputTokens: 40, cachedInputTokens: 10, calls: 2 }],
      },
      resolvedModel: 'gpt-5.4',
    });

    await simulateApplicationRestart();
    harness.sessions.delete(oldChildId);

    const resumed = parseResult(await service.handleToolCall('p-1', 'agent_resume', { task_id: taskId }));
    expect(resumed).toMatchObject({ ok: true, taskId, resumeMode: 'restarted_with_handover', degraded: true });
    await vi.advanceTimersByTimeAsync(1);
    const newChildId = store.get(taskId)!.childSessionId!;
    expect(newChildId).not.toBe(oldChildId);
    const handoverPrompt = harness.prompts.at(-1)!;
    expect(handoverPrompt.sessionId).toBe(newChildId);
    expect(handoverPrompt.text).toContain('audit interrupted work');
    expect(handoverPrompt.text).toContain('latest partial output');
    expect(handoverPrompt.text).toContain('explicit handover');

    harness.usageSnapshots.set(newChildId, {
      usage: {
        inputTokens: 20,
        outputTokens: 5,
        cachedInputTokens: 2,
        apiCalls: 1,
        byModel: [{ model: 'gpt-5.4', inputTokens: 20, outputTokens: 5, cachedInputTokens: 2, calls: 1 }],
      },
      resolvedModel: 'gpt-5.4',
    });
    expect(service.getDerivedSessionIds('p-1')).toEqual([]);
    expect(service.getDerivedUsageSnapshots('p-1')).toEqual([
      expect.objectContaining({
        snapshotKey: `xagent:${taskId}:before-handover`,
        input: 100,
        output: 40,
        cached: 10,
      }),
      expect.objectContaining({
        derivedSessionId: newChildId,
        snapshotKey: `xagent:${taskId}`,
        input: 20,
        output: 5,
        cached: 2,
      }),
    ]);
    expect(service.getDerivedUsageSnapshots('p-1')[0]).not.toHaveProperty('derivedSessionId');
    harness.completeChildTurn(newChildId, 'handover complete', { inputTokens: 10, outputTokens: 2, cachedInputTokens: 1, apiCalls: 1 });
    await vi.advanceTimersByTimeAsync(150);

    const finished = store.get(taskId)!;
    expect(finished.status).toBe('completed');
    expect(finished.usage).toMatchObject({ inputTokens: 120, outputTokens: 45, cachedInputTokens: 12, apiCalls: 3 });
    expect(finished.usage?.byModel).toEqual([
      { model: 'gpt-5.4', inputTokens: 120, outputTokens: 45, cachedInputTokens: 12, calls: 3 },
    ]);
    expect(finished.costUsd).toBeCloseTo(0.00165, 8);
    expect(finished.lastResumeMode).toBe('restarted_with_handover');
    const usageSnapshots = service.getDerivedUsageSnapshots('p-1');
    expect(usageSnapshots).toHaveLength(2);
    expect(usageSnapshots.reduce((sum, item) => sum + item.input, 0)).toBe(120);
    expect(usageSnapshots.reduce((sum, item) => sum + item.output, 0)).toBe(45);
    expect(usageSnapshots.reduce((sum, item) => sum + item.cached, 0)).toBe(12);
    expect(usageSnapshots.find((item) => item.derivedSessionId === newChildId)).toMatchObject({ input: 20, output: 5, cached: 2 });
    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('serializes concurrent handover resumes without overwriting the winning child', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'concurrent recovery' }),
    );
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const oldChildId = store.get(taskId)!.childSessionId!;
    await simulateApplicationRestart();
    harness.sessions.delete(oldChildId);
    await service.dispose();
    store = new XAgentTaskStore(() => join(tmpDir, 'xagent-tasks.json'));
    store.load(Date.now() + 1_000);

    const catalogGates: Array<(value: readonly XAgentEngineSnapshot[]) => void> = [];
    service = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => new Promise<readonly XAgentEngineSnapshot[]>((resolve) => catalogGates.push(resolve)),
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: (_pid, tasks) => notifications.tasks.push(tasks),
        onAskReturnReady: (parentSessionId, tasks) => notifications.askReady.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 3_000,
      settleOverrides: { settleMs: 10, verifyMs: 30, busyMaxWaitMs: 200, bgDrainMaxWaitMs: 200 },
    });

    const firstPromise = service.handleToolCall('p-1', 'agent_resume', { task_id: taskId });
    const secondPromise = service.handleToolCall('p-1', 'agent_resume', { task_id: taskId });
    expect(catalogGates).toHaveLength(2);
    catalogGates[0]!(catalogList);
    await vi.advanceTimersByTimeAsync(1);
    const winningChildId = store.get(taskId)!.childSessionId!;
    expect(store.get(taskId)!.status).toBe('running');
    catalogGates[1]!(catalogList);
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(parseResult(first).resumeMode).toBe('restarted_with_handover');
    expect(parseResult(second).alreadyActive).toBe(true);
    expect(store.get(taskId)!.childSessionId).toBe(winningChildId);
    expect(harness.prompts.filter((p) => p.sessionId === winningChildId)).toHaveLength(1);
  });

  it('rejects resume when neither the original child nor a persisted checkpoint exists', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'legacy task' }),
    );
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    await simulateApplicationRestart();
    store.update(taskId, { childSessionId: undefined, initialPrompt: undefined });

    const result = await service.handleToolCall('p-1', 'agent_resume', { task_id: taskId });

    expect(result.isError).toBe(true);
    expect(parseResult(result)).toMatchObject({ ok: false, code: 'checkpoint_unavailable' });
    expect(harness.prompts).toHaveLength(1);
  });

  it('retasks a completed agent with a new taskId and excludes previous session usage', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'first objective' }),
    );
    const oldTaskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(oldTaskId)!.childSessionId!;
    harness.completeChildTurn(childId, 'first result');
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(oldTaskId)).toMatchObject({ status: 'completed', resultSummary: 'first result' });
    expect(harness.closedIds).toContain(childId);
    expect(harness.deletedIds).not.toContain(childId);

    const retasked = parseResult(
      await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'second objective' }),
    );
    const newTaskId = retasked.taskId as string;
    expect(retasked).toMatchObject({ ok: true, sourceTaskId: oldTaskId, retaskMode: 'retasked' });
    expect(newTaskId).not.toBe(oldTaskId);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(newTaskId)).toMatchObject({
      childSessionId: childId,
      initialPrompt: 'second objective',
      retaskedFromTaskId: oldTaskId,
      usageBaselineForRetask: { inputTokens: 100, outputTokens: 50 },
    });
    expect(harness.prompts.at(-1)!.text).toContain('second objective');
    expect(harness.prompts.at(-1)!.text).toContain('supersedes the previous one');

    harness.usageSnapshots.set(childId, {
      usage: {
        inputTokens: 150,
        outputTokens: 75,
        cachedInputTokens: 20,
        apiCalls: 3,
        byModel: [{ model: 'gpt-5.4', inputTokens: 150, outputTokens: 75, cachedInputTokens: 20, calls: 3 }],
      },
      costUsd: 0.00225,
      resolvedModel: 'gpt-5.4',
    });
    harness.completeChildTurn(childId, 'second result', { inputTokens: 10, outputTokens: 5 });
    await vi.advanceTimersByTimeAsync(150);

    const oldTask = store.get(oldTaskId)!;
    const newTask = store.get(newTaskId)!;
    expect(oldTask).toMatchObject({ status: 'completed', resultSummary: 'first result' });
    expect(newTask).toMatchObject({ status: 'completed', resultSummary: 'second result', retaskMode: 'retasked' });
    expect(newTask.usage).toMatchObject({ inputTokens: 50, outputTokens: 25, cachedInputTokens: 20, apiCalls: 3 });
    expect(newTask.usage?.byModel).toEqual([
      { model: 'gpt-5.4', inputTokens: 50, outputTokens: 25, cachedInputTokens: 20, calls: 3 },
    ]);
    expect(newTask.costUsd).toBeCloseTo(0.00075, 8);
    store.update(oldTaskId, { returnedToParent: true });
    const derived = service.getDerivedUsageSnapshots('p-1');
    expect(derived.reduce((sum, item) => sum + item.input, 0)).toBe(150);
    expect(derived.reduce((sum, item) => sum + item.output, 0)).toBe(75);
    expect(derived.reduce((sum, item) => sum + (item.costUsd ?? 0), 0)).toBeCloseTo(0.00225, 8);

    harness.usageSnapshots.delete(childId);
    const third = parseResult(
      await service.handleToolCall('p-1', 'agent_retask', { task_id: newTaskId, prompt: 'third objective' }),
    );
    const thirdTaskId = third.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(thirdTaskId)).toMatchObject({
      childSessionId: childId,
      usageBaselineForRetask: { inputTokens: 150, outputTokens: 75 },
      costBaselineForRetask: 0.00225,
    });
    harness.usageSnapshots.set(childId, {
      usage: {
        inputTokens: 200,
        outputTokens: 100,
        cachedInputTokens: 30,
        apiCalls: 5,
        byModel: [{ model: 'gpt-5.4', inputTokens: 200, outputTokens: 100, cachedInputTokens: 30, calls: 5 }],
      },
      costUsd: 0.003,
      resolvedModel: 'gpt-5.4',
    });
    harness.completeChildTurn(childId, 'third result', { inputTokens: 10, outputTokens: 5 });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(thirdTaskId)!.usage).toMatchObject({ inputTokens: 50, outputTokens: 25, cachedInputTokens: 10, apiCalls: 2 });
    const derivedAfterThird = service.getDerivedUsageSnapshots('p-1');
    expect(derivedAfterThird.reduce((sum, item) => sum + item.input, 0)).toBe(200);
    expect(derivedAfterThird.reduce((sum, item) => sum + item.output, 0)).toBe(100);
    expect(derivedAfterThird.reduce((sum, item) => sum + (item.costUsd ?? 0), 0)).toBeCloseTo(0.003, 8);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('retasks a restart-interrupted agent and rejects another objective while that agent is busy', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'interrupted objective' }),
    );
    const oldTaskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(oldTaskId)!.childSessionId!;
    const activeSource = await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'too early' });
    expect(activeSource.isError).toBe(true);
    expect(parseResult(activeSource)).toMatchObject({ code: 'agent_busy', activeTaskId: oldTaskId });
    expect(harness.prompts).toHaveLength(1);
    await simulateApplicationRestart();

    const retasked = parseResult(
      await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'replacement objective' }),
    );
    const newTaskId = retasked.taskId as string;
    expect(retasked.retaskMode).toBe('retasked');
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(oldTaskId)).toMatchObject({ status: 'failed', interruptedByRestart: true });
    expect(store.get(newTaskId)).toMatchObject({ status: 'running', childSessionId: childId });

    const busy = await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'concurrent objective' });
    expect(busy.isError).toBe(true);
    expect(parseResult(busy)).toMatchObject({ code: 'agent_busy', activeTaskId: newTaskId });
    expect(harness.prompts).toHaveLength(2);
    harness.completeChildTurn(childId, 'replacement complete');
    await vi.advanceTimersByTimeAsync(150);
    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('retasks with an explicit handover when the completed child session is unavailable', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(
      await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'first objective' }),
    );
    const oldTaskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const oldChildId = store.get(oldTaskId)!.childSessionId!;
    harness.completeChildTurn(oldChildId, 'first result');
    await vi.advanceTimersByTimeAsync(150);
    harness.sessions.delete(oldChildId);

    const retasked = parseResult(
      await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'new audit objective' }),
    );
    expect(retasked).toMatchObject({ retaskMode: 'retasked_with_handover', degraded: true });
    await vi.advanceTimersByTimeAsync(1);
    const newChildId = store.get(retasked.taskId as string)!.childSessionId!;
    expect(newChildId).not.toBe(oldChildId);
    expect(harness.prompts.at(-1)!.text).toContain('new audit objective');
    expect(harness.prompts.at(-1)!.text).toContain('first result');
    expect(harness.prompts.at(-1)!.text).toContain('explicit handover');
  });

  it('deletes retained derived sessions on parent close and retention pruning', async () => {
    harness.addParent('p-1', 'claude');
    const first = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'parent cleanup' }));
    await vi.advanceTimersByTimeAsync(1);
    const firstId = first.taskId as string;
    const firstChild = store.get(firstId)!.childSessionId!;
    harness.completeChildTurn(firstChild, 'done');
    await vi.advanceTimersByTimeAsync(150);
    expect(harness.hasSession(firstChild)).toBe(true);
    await service.onParentSessionClosed('p-1');
    expect(harness.deletedIds).toContain(firstChild);
    const closedSource = await service.handleToolCall('p-1', 'agent_retask', { task_id: firstId, prompt: 'must not revive' });
    expect(closedSource.isError).toBe(true);
    expect(parseResult(closedSource).code).toBe('source_unavailable');

    harness.addParent('p-2', 'claude');
    const second = parseResult(await service.handleToolCall('p-2', 'agent_spawn', { engine: 'codex', prompt: 'expired cleanup' }));
    await vi.advanceTimersByTimeAsync(1);
    const secondId = second.taskId as string;
    const secondChild = store.get(secondId)!.childSessionId!;
    harness.completeChildTurn(secondChild, 'done');
    await vi.advanceTimersByTimeAsync(150);
    const third = parseResult(await service.handleToolCall('p-2', 'agent_retask', { task_id: secondId, prompt: 'active retask cleanup' }));
    const thirdId = third.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(thirdId)!.childSessionId).toBe(secondChild);
    store.update(secondId, { endedAt: Date.now() - 15 * 24 * 60 * 60_000 });
    store.flushNow();
    await Promise.resolve();
    expect(store.get(secondId)).toBeUndefined();
    expect(store.get(thirdId)).toMatchObject({
      usageCarriedForward: { inputTokens: 100, outputTokens: 50 },
      costCarriedForward: 0.0015,
    });
    expect(harness.hasSession(secondChild)).toBe(true);
    expect(harness.deletedIds).not.toContain(secondChild);

    harness.completeChildTurn(secondChild, 'retask done');
    await vi.advanceTimersByTimeAsync(150);
    store.update(thirdId, { endedAt: Date.now() - 15 * 24 * 60 * 60_000 });
    store.flushNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(thirdId)).toBeUndefined();
    expect(store.get(secondId)).toBeUndefined();
    expect(harness.deletedIds).toContain(secondChild);
  });

  it('rejects resume after retask supersession without interrupting the replacement agent', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'old objective' }));
    const oldTaskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(oldTaskId)!.childSessionId!;
    await simulateApplicationRestart();

    const retasked = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'new objective' }));
    const newTaskId = retasked.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(newTaskId)).toMatchObject({ status: 'running', childSessionId: childId });
    expect(store.get(oldTaskId)).toMatchObject({ status: 'failed', supersededByTaskId: newTaskId });
    expect(parseResult(await service.handleToolCall('p-1', 'agent_status', { task_id: oldTaskId })).task).not.toHaveProperty('resumable');

    const rejected = await service.handleToolCall('p-1', 'agent_resume', { task_id: oldTaskId });
    expect(rejected.isError).toBe(true);
    expect(parseResult(rejected)).toMatchObject({ code: 'task_superseded', supersededByTaskId: newTaskId });
    expect(store.get(newTaskId)).toMatchObject({ status: 'running', childSessionId: childId });
    expect(harness.prompts).toHaveLength(2);

    store.update(oldTaskId, { supersededByTaskId: undefined });
    const legacyBusy = await service.handleToolCall('p-1', 'agent_resume', { task_id: oldTaskId });
    expect(legacyBusy.isError).toBe(true);
    expect(parseResult(legacyBusy)).toMatchObject({ code: 'agent_busy', activeTaskId: newTaskId });
    expect(store.get(newTaskId)).toMatchObject({ status: 'running' });
    store.update(oldTaskId, { supersededByTaskId: newTaskId });

    harness.completeChildTurn(childId, 'replacement done');
    await vi.advanceTimersByTimeAsync(150);
    const afterCompletion = await service.handleToolCall('p-1', 'agent_resume', { task_id: oldTaskId });
    expect(afterCompletion.isError).toBe(true);
    expect(parseResult(afterCompletion).code).toBe('task_superseded');
    const retaskAncestor = await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'ambiguous third objective' });
    expect(retaskAncestor.isError).toBe(true);
    expect(parseResult(retaskAncestor).code).toBe('task_superseded');
    expect(harness.prompts).toHaveLength(2);
    expect(store.get(newTaskId)).toMatchObject({ status: 'completed', resultSummary: 'replacement done' });

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('compacts an expired ancestor into the retained retask without deleting their shared child', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'old retained objective' }));
    const oldTaskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(oldTaskId)!.childSessionId!;
    harness.completeChildTurn(childId, 'old result');
    await vi.advanceTimersByTimeAsync(150);
    const now = Date.now();
    for (let index = 0; index < 300; index += 1) {
      store.upsert({
        id: `filler-${index}`,
        parentSessionId: 'p-1',
        parentEngine: 'claude',
        parentPermissionMode: 'default',
        permissionMode: 'default',
        engine: 'codex',
        access: 'shared',
        status: 'completed',
        closeReason: 'normal',
        startedAt: now - 10_000 + index,
        updatedAt: now - 10_000 + index,
        endedAt: now - 10_000 + index,
      });
    }

    const retasked = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'new objective after capacity prune' }));
    const newTaskId = retasked.taskId as string;
    await vi.advanceTimersByTimeAsync(1);

    store.update(oldTaskId, { endedAt: 1, updatedAt: 1 });
    store.flushNow();
    expect(store.get(oldTaskId)).toBeUndefined();
    expect(store.get(newTaskId)).toMatchObject({
      status: 'running',
      childSessionId: childId,
      retaskedFromTaskId: undefined,
      usageCarriedForward: { inputTokens: 100, outputTokens: 50 },
      costCarriedForward: 0.0015,
    });
    expect(harness.hasSession(childId)).toBe(true);
    expect(harness.deletedIds).not.toContain(childId);
    expect(harness.prompts.at(-1)!.text).toContain('new objective after capacity prune');

    harness.completeChildTurn(childId, 'second generation result');
    await vi.advanceTimersByTimeAsync(150);
    const third = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: newTaskId, prompt: 'third generation' }));
    const thirdTaskId = third.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    store.update(newTaskId, { endedAt: 1, updatedAt: 1 });
    store.flushNow();
    expect(store.get(newTaskId)).toBeUndefined();
    expect(store.get(thirdTaskId)).toMatchObject({
      status: 'running',
      childSessionId: childId,
      retaskedFromTaskId: undefined,
      usageCarriedForward: { inputTokens: 200, outputTokens: 100 },
      costCarriedForward: 0.003,
    });
    expect(harness.deletedIds).not.toContain(childId);
  });

  it('waits for the source close, refreshes its final usage, and applies retask configuration before prompting', async () => {
    const parent = harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'first objective' }));
    const oldTaskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(oldTaskId)!.childSessionId!;
    let releaseClose!: () => void;
    harness.closeHook = () => new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    harness.completeChildTurn(childId, 'first result');
    await vi.advanceTimersByTimeAsync(20);
    expect(store.get(oldTaskId)).toMatchObject({ status: 'completed', usage: { inputTokens: 100, outputTokens: 50 } });
    expect(harness.closingSessions.has(childId)).toBe(true);

    parent.permissionMode = 'yolo';
    store.update(oldTaskId, { effort: 'high' });
    harness.metaOf(childId)!.modelId = 'legacy-model';
    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 120, outputTokens: 60, apiCalls: 2 },
      costUsd: 0.0018,
      resolvedModel: 'gpt-5.4',
    });
    const retaskPromise = service.handleToolCall('p-1', 'agent_retask', { task_id: oldTaskId, prompt: 'second objective' });
    await Promise.resolve();
    expect(harness.prompts).toHaveLength(1);
    expect(store.listByParent('p-1')).toHaveLength(1);

    harness.closeHook = undefined;
    releaseClose();
    const retasked = parseResult(await retaskPromise);
    const newTaskId = retasked.taskId as string;
    await vi.advanceTimersByTimeAsync(1);

    expect(store.get(oldTaskId)).toMatchObject({ usage: { inputTokens: 120, outputTokens: 60, apiCalls: 2 }, costUsd: 0.0018 });
    expect(store.get(newTaskId)).toMatchObject({
      status: 'running',
      childSessionId: childId,
      permissionMode: 'yolo',
      effort: 'high',
      usageBaselineForRetask: { inputTokens: 120, outputTokens: 60, apiCalls: 2 },
      costBaselineForRetask: 0.0018,
    });
    expect(harness.reconfigurations.at(-1)).toEqual({ sessionId: childId, modelId: 'gpt-5.4', effort: 'high', permissionMode: 'yolo' });
    expect(harness.metaOf(childId)).toMatchObject({ modelId: 'gpt-5.4', effort: 'high', permissionMode: 'yolo' });
    expect(harness.prompts.at(-1)!.text).toContain('second objective');

    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 140, outputTokens: 70, apiCalls: 3 },
      costUsd: 0.0021,
      resolvedModel: 'gpt-5.4',
    });
    harness.completeChildTurn(childId, 'second result');
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(newTaskId)).toMatchObject({ status: 'completed', usage: { inputTokens: 20, outputTokens: 10, apiCalls: 1 } });
    expect(store.get(newTaskId)!.costUsd).toBeCloseTo(0.0003, 8);
    const snapshots = service.getDerivedUsageSnapshots('p-1');
    expect(snapshots.reduce((sum, item) => sum + item.input, 0)).toBe(140);
    expect(snapshots.reduce((sum, item) => sum + item.output, 0)).toBe(70);
    expect(snapshots.reduce((sum, item) => sum + (item.costUsd ?? 0), 0)).toBeCloseTo(0.0021, 8);
  });

  it('rejects resume after parent close instead of creating an orphan replacement', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'interrupted objective' }));
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    await simulateApplicationRestart();
    await service.onParentSessionClosed('p-1');

    const result = await service.handleToolCall('p-1', 'agent_resume', { task_id: taskId });
    expect(result.isError).toBe(true);
    expect(parseResult(result)).toMatchObject({ code: 'source_unavailable' });
    expect(store.get(taskId)?.parentClosedAt).toBeDefined();
    expect(harness.prompts).toHaveLength(1);
  });

  it('persists a late child binding even when dispose wins the create race', async () => {
    harness.addParent('p-1', 'claude');
    const createDerived = harness.createDerivedSession.bind(harness);
    let releaseCreate!: () => void;
    harness.createDerivedSession = async (req) => {
      const meta = await createDerived(req);
      await new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      return meta;
    };
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'dispose during create' }));
    const taskId = spawned.taskId as string;
    await service.dispose();
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1);

    const persisted = JSON.parse(readFileSync(join(tmpDir, 'xagent-tasks.json'), 'utf8')) as { tasks: Array<Record<string, unknown>> };
    expect(persisted.tasks.find((task) => task.id === taskId)).toMatchObject({ childSessionId: 'child-1' });
    expect(harness.prompts).toHaveLength(0);
  });

  it('releases the child runtime even when terminal notification projection throws', async () => {
    harness.addParent('p-1', 'claude');
    let throwOnTerminal = false;
    service = new XAgentService({
      sessions: harness,
      catalog: { getCatalog: () => catalogList },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onTasksChanged: () => {
          if (throwOnTerminal) throw new Error('notification sink failed');
        },
      },
      returnDebounceMs: 3_000,
      settleOverrides: { settleMs: 10, verifyMs: 30, busyMaxWaitMs: 200, bgDrainMaxWaitMs: 200 },
    });
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'terminal projection' }));
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;
    const waitPromise = service.handleToolCall('p-1', 'agent_wait', { task_ids: [taskId] }, { callId: 'wait-projection-failure' });
    throwOnTerminal = true;
    harness.completeChildTurn(childId, 'done despite notification failure');
    await vi.advanceTimersByTimeAsync(150);

    expect(store.get(taskId)).toMatchObject({ status: 'completed', resultSummary: 'done despite notification failure' });
    expect(store.get(taskId)!.releasedAt).toBeDefined();
    expect(harness.closedIds).toContain(childId);
    expect(parseResult(await waitPromise)).toMatchObject({ settled: true, timedOut: false });
    expect(capturedLogs.some((entry) => entry.msg === 'child.projection_failed')).toBe(true);
  });

  it('clears a dangling supersession when the replacement task is pruned', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'recoverable source' }));
    const sourceId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(sourceId)!.childSessionId!;
    await simulateApplicationRestart();
    const replacement = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: sourceId, prompt: 'replacement' }));
    const replacementId = replacement.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(sourceId)?.supersededByTaskId).toBe(replacementId);

    harness.completeChildTurn(childId, 'replacement settled');
    await vi.advanceTimersByTimeAsync(150);
    store.update(replacementId, { endedAt: 1, updatedAt: 1 });
    store.flushNow();
    expect(store.get(replacementId)).toBeUndefined();
    expect(store.get(sourceId)).toMatchObject({ supersededByTaskId: undefined, childSessionId: childId });
    expect(harness.deletedIds).not.toContain(childId);
    expect(parseResult(await service.handleToolCall('p-1', 'agent_status', { task_id: sourceId })).task).toHaveProperty('resumable', true);

    const resumed = await service.handleToolCall('p-1', 'agent_resume', { task_id: sourceId });
    expect(resumed.isError).toBeFalsy();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(sourceId)).toMatchObject({ status: 'running', childSessionId: childId });
  });

  it('bounds the source release wait and lets retask proceed through its own close gate', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'slow close' }));
    const sourceId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(sourceId)!.childSessionId!;
    let releaseClose!: () => void;
    harness.closeHook = () => new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    harness.completeChildTurn(childId, 'done');
    await vi.advanceTimersByTimeAsync(20);
    expect(harness.closingSessions.has(childId)).toBe(true);

    const retaskPromise = service.handleToolCall('p-1', 'agent_retask', { task_id: sourceId, prompt: 'after slow close' });
    await vi.advanceTimersByTimeAsync(5_000);
    const retasked = parseResult(await retaskPromise);
    expect(retasked).toMatchObject({ ok: true, retaskMode: 'retasked' });
    expect(store.get(retasked.taskId as string)).toMatchObject({ status: 'spawning', childSessionId: childId });
    expect(harness.prompts.filter((prompt) => prompt.sessionId === childId)).toHaveLength(1);

    harness.closeHook = undefined;
    releaseClose();
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(retasked.taskId as string)).toMatchObject({ status: 'running' });
    expect(harness.prompts.filter((prompt) => prompt.sessionId === childId)).toHaveLength(2);
  });

  it('finishes release and allows retask when the post-close usage refresh throws', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'snapshot failure' }));
    const sourceId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(sourceId)!.childSessionId!;
    const capture = harness.captureUsageSnapshot.bind(harness);
    let throwSnapshot = false;
    harness.captureUsageSnapshot = (sessionId) => {
      if (throwSnapshot) throw new Error('snapshot read failed');
      return capture(sessionId);
    };
    harness.closeHook = () => {
      throwSnapshot = true;
    };
    harness.completeChildTurn(childId, 'done');
    await vi.advanceTimersByTimeAsync(150);

    expect(store.get(sourceId)).toMatchObject({ status: 'completed' });
    expect(store.get(sourceId)!.releasedAt).toBeDefined();
    expect(capturedLogs.some((entry) => entry.msg === 'child.projection_failed')).toBe(true);
    throwSnapshot = false;
    harness.closeHook = undefined;
    const retasked = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: sourceId, prompt: 'after snapshot failure' }));
    expect(retasked.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(retasked.taskId as string)).toMatchObject({ status: 'running', childSessionId: childId });
  });

  it('uses only the current child segment as the retask baseline after handover', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'handover source' }));
    const sourceId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const oldChildId = store.get(sourceId)!.childSessionId!;
    harness.usageSnapshots.set(oldChildId, {
      usage: { inputTokens: 100, outputTokens: 50, apiCalls: 1 },
      costUsd: 0.0015,
      resolvedModel: 'gpt-5.4',
    });
    await simulateApplicationRestart();
    harness.sessions.delete(oldChildId);
    await service.handleToolCall('p-1', 'agent_resume', { task_id: sourceId });
    await vi.advanceTimersByTimeAsync(1);
    const currentChildId = store.get(sourceId)!.childSessionId!;
    expect(currentChildId).not.toBe(oldChildId);
    harness.completeChildTurn(currentChildId, 'empty current turn', { inputTokens: 0, outputTokens: 0 });
    await vi.advanceTimersByTimeAsync(150);

    const retasked = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: sourceId, prompt: 'actual new work' }));
    const newTaskId = retasked.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(newTaskId)).toMatchObject({
      usageBaselineForRetask: { inputTokens: 0, outputTokens: 0 },
      costBaselineForRetask: 0,
    });
    harness.usageSnapshots.set(currentChildId, {
      usage: { inputTokens: 50, outputTokens: 25, apiCalls: 1 },
      costUsd: 0.00075,
      resolvedModel: 'gpt-5.4',
    });
    harness.completeChildTurn(currentChildId, 'new work done', { inputTokens: 0, outputTokens: 0 });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(newTaskId)).toMatchObject({ status: 'completed', usage: { inputTokens: 50, outputTokens: 25 } });
  });

  it('recomputes a stale terminal snapshot without allowing a smaller close snapshot to downgrade usage', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'snapshot monotonicity' }));
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(taskId)!.childSessionId!;
    harness.closeHook = () => {
      harness.usageSnapshots.set(childId, {
        usage: { inputTokens: 100, outputTokens: 50, apiCalls: 1 },
        costUsd: 0.0015,
        resolvedModel: 'gpt-5.4',
      });
    };
    harness.completeChildTurn(childId, 'larger turn result', { inputTokens: 1_000, outputTokens: 500, apiCalls: 10 });
    await vi.advanceTimersByTimeAsync(150);
    harness.closeHook = undefined;

    expect(store.get(taskId)).toMatchObject({ usage: { inputTokens: 1_000, outputTokens: 500, apiCalls: 10 } });
    const snapshotReads = vi.spyOn(harness, 'captureUsageSnapshot');
    expect(service.getDerivedUsageSnapshots('p-1')).toEqual([
      expect.objectContaining({ input: 1_000, output: 500, calls: 10 }),
    ]);
    expect(service.getDerivedUsageSnapshots('p-1')).toEqual([
      expect.objectContaining({ input: 1_000, output: 500, calls: 10 }),
    ]);
    expect(snapshotReads).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_001);
    harness.estimateCostUsd = () => undefined;
    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 1_000, outputTokens: 500, apiCalls: 10 },
      resolvedModel: 'gpt-5.4',
    });
    const withoutPricedRows = service.getDerivedUsageSnapshots('p-1');
    expect(withoutPricedRows).toEqual([
      expect.objectContaining({ input: 1_000, output: 500, calls: 10 }),
    ]);
    expect(withoutPricedRows[0]!.costUsd).toBeCloseTo(0.015, 12);
    expect(snapshotReads).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5_001);
    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 2_000, outputTokens: 1_000, apiCalls: 20 },
      costUsd: 0.03,
      resolvedModel: 'gpt-5.4',
    });
    expect(service.getDerivedUsageSnapshots('p-1')).toEqual([
      expect.objectContaining({ input: 2_000, output: 1_000, calls: 20, costUsd: 0.03 }),
    ]);
    expect(snapshotReads).toHaveBeenCalledTimes(3);
  });

  it('compacts shuffled multi-generation records by dependency rather than insertion order', async () => {
    const makeRecord = (id: string, startedAt: number, retaskedFromTaskId?: string) => ({
      id,
      parentSessionId: 'p-1',
      parentEngine: 'claude' as const,
      parentPermissionMode: 'default' as const,
      permissionMode: 'default' as const,
      engine: 'codex' as const,
      access: 'shared' as const,
      status: id === 'task-c' ? 'spawning' as const : 'completed' as const,
      closeReason: id === 'task-c' ? undefined : 'normal' as const,
      startedAt,
      updatedAt: startedAt,
      endedAt: id === 'task-c' ? undefined : 1,
      ...(retaskedFromTaskId ? { retaskedFromTaskId } : {}),
      usage: { inputTokens: 100, outputTokens: 50 },
      costUsd: 0.0015,
      genMs: 1_000,
      rateMs: 1_000,
      rateOutput: 50,
    });
    store.upsert(makeRecord('task-c', 100, 'task-b'));
    store.upsert(makeRecord('task-b', 300, 'task-a'));
    store.upsert(makeRecord('task-a', 200));

    store.flushNow();

    expect(store.get('task-a')).toBeUndefined();
    expect(store.get('task-b')).toBeUndefined();
    expect(store.get('task-c')).toMatchObject({
      retaskedFromTaskId: undefined,
      usageCarriedForward: { inputTokens: 200, outputTokens: 100 },
      costCarriedForward: 0.003,
      timingCarriedForward: { genMs: 2_000, rateMs: 2_000, rateOutput: 100 },
    });
    const carriedSnap = service.getDerivedUsageSnapshots('p-1').find((s) => s.snapshotKey === 'xagent:task-c:carried');
    expect(carriedSnap).toMatchObject({
      input: 200,
      output: 100,
      genMs: 2_000,
      rateMs: 2_000,
      rateOutput: 100,
    });
  });

  it('returns agent_cancel within the close timeout even when engine dispose hangs', async () => {
    harness.addParent('p-1', 'claude');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'cancel with hanging dispose' }));
    const taskId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    let releaseClose!: () => void;
    harness.closeHook = () => new Promise<void>((resolve) => {
      releaseClose = resolve;
    });

    const cancelPromise = service.handleToolCall('p-1', 'agent_cancel', { task_id: taskId });
    await vi.advanceTimersByTimeAsync(5_000);
    const cancelled = await cancelPromise;
    expect(cancelled.isError).toBeFalsy();
    expect(store.get(taskId)).toMatchObject({ status: 'cancelled' });
    expect(store.get(taskId)!.releasedAt).toBeDefined();

    harness.closeHook = undefined;
    releaseClose();
    await vi.advanceTimersByTimeAsync(1);
  });

  it('propagates genMs/rateMs/rateOutput in getDerivedUsageSnapshots and picks authoritative snapshot whole-source over partial turn result', async () => {
    harness.addParent('p-1', 'codex', 'yolo');
    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'kimi', prompt: 'rate check' }));
    expect(spawned.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const taskId = spawned.taskId as string;
    const childId = store.get(taskId)!.childSessionId!;

    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 800, outputTokens: 200, apiCalls: 2 },
      costUsd: 0.12,
      resolvedModel: 'kimi/k3.1-pro',
      genMs: 4_000,
      rateMs: 2_500,
      rateOutput: 200,
    });
    // turn.ended 只有更小总量但带 cachedInputTokens=99；整源胜出时不得把 cachedInputTokens=99 混拼进 snapshot 源
    harness.completeChildTurn(childId, 'done', { inputTokens: 100, outputTokens: 50, cachedInputTokens: 99, apiCalls: 1 });
    await vi.advanceTimersByTimeAsync(3_100);

    const rec = store.get(taskId)!;
    expect(rec.status).toBe('completed');
    expect(rec.usage).toEqual({ inputTokens: 800, outputTokens: 200, apiCalls: 2 });
    expect(rec.usage?.cachedInputTokens).toBeUndefined();
    expect(service.getDerivedUsageSnapshots('p-1')).toEqual([
      {
        derivedSessionId: childId,
        snapshotKey: `xagent:${taskId}`,
        model: 'kimi/k3.1-pro',
        engine: 'kimi',
        input: 800,
        output: 200,
        cached: 0,
        calls: 2,
        genMs: 4_000,
        rateMs: 2_500,
        rateOutput: 200,
        costUsd: 0.12,
        ts: rec.endedAt,
      },
    ]);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('subtracts retask timing baseline without N-counting, preserves timingBeforeHandover on resume, and keeps snapshot timing atomic', async () => {
    harness.addParent('p-1', 'codex', 'yolo');
    const firstSpawn = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'kimi', prompt: 'task 1' }));
    expect(firstSpawn.ok).toBe(true);
    const t1 = firstSpawn.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const childId = store.get(t1)!.childSessionId!;

    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 100, outputTokens: 40, apiCalls: 1 },
      costUsd: 0.01,
      resolvedModel: 'kimi-k2.5',
      genMs: 2_000,
      rateMs: 2_000,
      rateOutput: 40,
    });
    harness.completeChildTurn(childId, 'done 1', { inputTokens: 100, outputTokens: 40, apiCalls: 1 });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(t1)).toMatchObject({ genMs: 2_000, rateMs: 2_000, rateOutput: 40 });

    // Retask reuses childId: snapshot is cumulative, so baseline (2_000ms, 40out) must be subtracted
    const retask = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: t1, prompt: 'task 2' }));
    expect(retask.ok).toBe(true);
    const t2 = retask.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    expect(store.get(t2)?.timingBaselineForRetask).toEqual({
      genMs: 2_000,
      rateMs: 2_000,
      rateOutput: 40,
    });

    harness.usageSnapshots.set(childId, {
      usage: { inputTokens: 250, outputTokens: 70, apiCalls: 2 },
      costUsd: 0.025,
      resolvedModel: 'kimi-k2.5',
      genMs: 3_500,
      rateMs: 3_500,
      rateOutput: 70,
    });
    const midSnaps = service.getDerivedUsageSnapshots('p-1');
    expect(midSnaps).toHaveLength(2);
    expect(midSnaps.find((s) => s.snapshotKey === `xagent:${t1}`)).toMatchObject({
      genMs: 2_000,
      rateMs: 2_000,
      rateOutput: 40,
    });
    expect(midSnaps.find((s) => s.snapshotKey === `xagent:${t2}`)).toMatchObject({
      genMs: 1_500,
      rateMs: 1_500,
      rateOutput: 30,
    });

    harness.completeChildTurn(childId, 'done 2', { inputTokens: 150, outputTokens: 30, apiCalls: 1 });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(t2)).toMatchObject({
      status: 'completed',
      genMs: 1_500,
      rateMs: 1_500,
      rateOutput: 30,
    });

    // Atomic source test: untimed snapshot (rateMs undefined) wins over result and must NOT borrow result.rateMs
    const spawn3 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'task 3' }));
    expect(spawn3.ok).toBe(true);
    const t3 = spawn3.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const child3 = store.get(t3)!.childSessionId!;
    harness.usageSnapshots.set(child3, {
      usage: { inputTokens: 300, outputTokens: 80, untimedOutputTokens: 80, apiCalls: 2 },
      resolvedModel: 'gpt-5.4',
      genMs: 0,
    });
    harness.completeChildTurn(child3, 'done 3', {
      inputTokens: 100,
      outputTokens: 20,
      genMs: 900,
      apiCalls: 1,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(store.get(t3)?.rateMs).toBeUndefined();
    expect(store.get(t3)?.rateOutput).toBeUndefined();

    // Handover timing preservation test: getDerivedUsageSnapshots keeps timingBeforeHandover + post-handover delta
    store.upsert({
      id: 'xa_handover_timing',
      parentSessionId: 'p-1',
      parentEngine: 'codex',
      parentPermissionMode: 'yolo',
      permissionMode: 'yolo',
      engine: 'omp',
      access: 'shared',
      status: 'completed',
      closeReason: 'normal',
      startedAt: Date.now() - 5_000,
      updatedAt: Date.now(),
      endedAt: Date.now(),
      usageBeforeHandover: { inputTokens: 50, outputTokens: 20, apiCalls: 1 },
      timingBeforeHandover: { genMs: 1_000, rateMs: 1_000, rateOutput: 20 },
      usage: { inputTokens: 120, outputTokens: 50, apiCalls: 2 },
      genMs: 2_500,
      rateMs: 2_500,
      rateOutput: 50,
    });
    const snapsAfterHandover = service.getDerivedUsageSnapshots('p-1');
    expect(snapsAfterHandover.find((s) => s.snapshotKey === 'xagent:xa_handover_timing:before-handover')).toMatchObject({
      input: 50,
      output: 20,
      genMs: 1_000,
      rateMs: 1_000,
      rateOutput: 20,
    });
    expect(snapsAfterHandover.find((s) => s.snapshotKey === 'xagent:xa_handover_timing')).toMatchObject({
      input: 70,
      output: 30,
      genMs: 1_500,
      rateMs: 1_500,
      rateOutput: 30,
    });

    // Abort on retasked child where snapshot has 0 tokens and settleResult provides per-turn delta:
    // retask baseline must NOT be subtracted from settleResult.
    const retaskAbort = parseResult(await service.handleToolCall('p-1', 'agent_retask', { task_id: t2, prompt: 'task 4 abort' }));
    expect(retaskAbort.ok).toBe(true);
    const t4 = retaskAbort.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    harness.usageSnapshots.set(childId, { usage: { inputTokens: 0, outputTokens: 0 } });
    harness.cancelHook = async () => {
      harness.completeChildTurn(childId, 'partial', {
        inputTokens: 40,
        outputTokens: 15,
        genMs: 700,
        apiCalls: 1,
      });
      await vi.advanceTimersByTimeAsync(50);
    };
    const cancel4Promise = service.handleToolCall('p-1', 'agent_cancel', { task_id: t4 });
    await vi.advanceTimersByTimeAsync(200);
    await cancel4Promise;
    harness.cancelHook = undefined;
    expect(store.get(t4)).toMatchObject({
      status: 'cancelled',
      usage: { inputTokens: 40, outputTokens: 15 },
      genMs: 700,
      rateMs: 700,
      rateOutput: 15,
    });
  });

  it('returns and persists full conclusions above 12k chars without truncation across store, wait, status, TaskCard, Auto-Return, and recoverySnapshot', async () => {
    const longOutput1 = `FIRST-HEAD-${'A'.repeat(13_000)}-MID-${'B'.repeat(12_000)}-FIRST-TAIL`;
    const longOutput2 = `SECOND-HEAD-${'C'.repeat(15_000)}-SECOND-TAIL`;
    const longPartial = `PARTIAL-HEAD-${'D'.repeat(14_000)}-PARTIAL-TAIL`;
    expect(longOutput1.length).toBeGreaterThan(25_000);
    expect(longOutput2.length).toBeGreaterThan(15_000);
    expect(longPartial.length).toBeGreaterThan(14_000);

    // 1. XAgentTaskStore direct upsert/update must not clamp resultSummary
    const now = Date.now();
    store.upsert({
      id: 'xa_direct_long',
      parentSessionId: 'p-direct',
      parentEngine: 'codex',
      parentPermissionMode: 'yolo',
      permissionMode: 'yolo',
      engine: 'kimi',
      initialPrompt: 'direct',
      access: 'shared',
      status: 'completed',
      startedAt: now,
      updatedAt: now,
      endedAt: now,
      resultSummary: longOutput1,
    });
    expect(store.get('xa_direct_long')?.resultSummary).toBe(longOutput1);
    store.update('xa_direct_long', { resultSummary: longOutput2 });
    expect(store.get('xa_direct_long')?.resultSummary).toBe(longOutput2);

    // 2. End-to-end Auto-Return + store + agent_status + inline TaskCard
    harness.addParent('p-1', 'codex', 'yolo');
    harness.turnIds.set('p-1', 1);
    const s1 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'kimi', role: 'auditor', prompt: 'long auto-return' }));
    const t1 = s1.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const c1 = store.get(t1)!.childSessionId!;

    harness.completeChildTurn(c1, longOutput1);
    await vi.advanceTimersByTimeAsync(3_100);

    expect(store.get(t1)?.resultSummary).toBe(longOutput1);

    const status1 = parseResult(await service.handleToolCall('p-1', 'agent_status', { task_id: t1 }));
    expect((status1.task as Record<string, unknown>).resultSummary).toBe(longOutput1);

    const terminalCard = (harness.hostEvents.get('p-1') ?? []).find(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === `xagent:${t1}` && e.status === 'completed',
    );
    expect(terminalCard?.content?.text).toBe(longOutput1);

    const autoReturnPrompt = harness.prompts.find((p) => p.sessionId === 'p-1' && p.origin === 'auto');
    expect(autoReturnPrompt?.text).toContain(longOutput1);
    expect(autoReturnPrompt?.text).not.toContain('…[truncated]');

    // 3. End-to-end agent_wait
    const s2 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', prompt: 'long wait' }));
    const t2 = s2.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const c2 = store.get(t2)!.childSessionId!;
    const waitPromise = service.handleToolCall('p-1', 'agent_wait', { task_id: t2, timeout_sec: 10 });
    harness.completeChildTurn(c2, longOutput2);
    await vi.advanceTimersByTimeAsync(150);
    const waited = parseResult(await waitPromise);
    expect(((waited.tasks as Array<Record<string, unknown>>)[0]!).resultSummary).toBe(longOutput2);

    // 4. ChildRunner.dispose preserves full recoverySnapshot for handover resume
    const s3 = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'kimi', prompt: 'long interrupted handover' }));
    const t3 = s3.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const c3 = store.get(t3)!.childSessionId!;
    harness.sessions.get(c3)!.transcript = longPartial;

    await simulateApplicationRestart();
    expect(store.get(t3)?.recoverySnapshot).toBe(longPartial);
    harness.sessions.delete(c3);

    const resumed = parseResult(await service.handleToolCall('p-1', 'agent_resume', { task_id: t3 }));
    expect(resumed).toMatchObject({ ok: true, taskId: t3, resumeMode: 'restarted_with_handover' });
    await vi.advanceTimersByTimeAsync(1);
    const newC3 = store.get(t3)!.childSessionId!;
    const handoverPrompt = harness.prompts.findLast((p) => p.sessionId === newC3);
    expect(handoverPrompt?.text).toContain(longPartial);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('preserves >200k and >1.05M CJK/emoji conclusions across all wait branches, status, Auto-Return, retask handover, and disk store without duplicating recoverySnapshot', async () => {
    const megaOutput = `MEGA-CJK-首部-🚀-${'甲乙😀'.repeat(270_000)}-MEGA-END`;
    const mediumOutput = `MED-220K-${'中'.repeat(220_000)}-MED-TAIL`;
    expect(megaOutput.length).toBeGreaterThan(1_050_000);
    expect(mediumOutput.length).toBeGreaterThan(220_000);

    harness.addParent('p-mega', 'claude', 'yolo');
    harness.turnIds.set('p-mega', 1);

    // 1. active waiter 接收 >1.05M 结论；落盘后恢复不丢失且不重复写 recoverySnapshot
    const s1 = parseResult(await service.handleToolCall('p-mega', 'agent_spawn', { engine: 'kimi', role: 'auditor', prompt: 'mega task' }));
    const t1 = s1.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const c1 = store.get(t1)!.childSessionId!;

    const wait1Promise = service.handleToolCall('p-mega', 'agent_wait', { task_id: t1, timeout_sec: 10 });
    harness.completeChildTurn(c1, megaOutput);
    await vi.advanceTimersByTimeAsync(150);
    const wait1 = parseResult(await wait1Promise);
    expect(((wait1.tasks as Array<Record<string, unknown>>)[0]!).resultSummary).toBe(megaOutput);
    expect(store.get(t1)?.recoverySnapshot).toBeUndefined();

    // 单查 + 列表查 agent_status 均完整
    const st1 = parseResult(await service.handleToolCall('p-mega', 'agent_status', { task_id: t1 }));
    expect((st1.task as Record<string, unknown>).resultSummary).toBe(megaOutput);
    const list1 = parseResult(await service.handleToolCall('p-mega', 'agent_status', {}));
    expect(((list1.tasks as Array<Record<string, unknown>>)[0]!).resultSummary).toBe(megaOutput);

    // 落盘后检查原始 JSON 不含 recoverySnapshot，并用新 XAgentTaskStore 实例无损读回
    store.flushNow();
    const rawJson = JSON.parse(readFileSync(join(tmpDir, 'xagent-tasks.json'), 'utf8')) as {
      tasks: Array<Record<string, unknown>>;
    };
    const persisted = rawJson.tasks.find((item) => item.id === t1);
    expect(persisted?.resultSummary).toBe(megaOutput);
    expect(persisted?.recoverySnapshot).toBeUndefined();

    const reloadedStore = new XAgentTaskStore(() => join(tmpDir, 'xagent-tasks.json'));
    reloadedStore.load();
    expect(reloadedStore.get(t1)?.resultSummary).toBe(megaOutput);
    expect(reloadedStore.get(t1)?.recoverySnapshot).toBeUndefined();
    reloadedStore.dispose();

    // 2. agent_retask 降级交接（retasked_with_handover）：移除原 child 会话后继承 >1.05M 结论交接新子代
    harness.sessions.delete(c1);
    const retasked = parseResult(
      await service.handleToolCall('p-mega', 'agent_retask', { task_id: t1, prompt: 'continue based on prior conclusion' }),
    );
    expect(retasked).toMatchObject({ ok: true, sourceTaskId: t1, retaskMode: 'retasked_with_handover' });
    await vi.advanceTimersByTimeAsync(1);
    const tRetask = retasked.taskId as string;
    const cRetask = store.get(tRetask)!.childSessionId!;
    const retaskPrompt = harness.prompts.findLast((p) => p.sessionId === cRetask);
    expect(retaskPrompt?.text).toContain(megaOutput);
    harness.completeChildTurn(cRetask, 'done-after-handover');
    await vi.advanceTimersByTimeAsync(150);

    // 3. agent_wait 其余分支：timeout_sec=0 轮询 / already_settled / 无活动时的 recentTerminal
    const s2 = parseResult(await service.handleToolCall('p-mega', 'agent_spawn', { engine: 'codex', prompt: 'branch task' }));
    const t2 = s2.taskId as string;
    await vi.advanceTimersByTimeAsync(1);
    const c2 = store.get(t2)!.childSessionId!;

    const polled = parseResult(await service.handleToolCall('p-mega', 'agent_wait', { task_id: t2, timeout_sec: 0 }));
    expect(polled).toMatchObject({ ok: true, settled: false, reason: 'poll' });

    harness.completeChildTurn(c2, mediumOutput);
    await vi.advanceTimersByTimeAsync(150);

    // 无参数 agent_wait 命中 no-active recentTerminal 分支
    const recentRes = parseResult(await service.handleToolCall('p-mega', 'agent_wait', {}));
    expect(recentRes.settled).toBe(true);
    const recentTask = (recentRes.tasks as Array<Record<string, unknown>>).find((t) => t.taskId === t2);
    expect(recentTask?.resultSummary).toBe(mediumOutput);

    // 显式传已终态 task_id 命中 already_settled 分支
    const alreadyRes = parseResult(await service.handleToolCall('p-mega', 'agent_wait', { task_id: t2 }));
    expect(((alreadyRes.tasks as Array<Record<string, unknown>>)[0]!).resultSummary).toBe(mediumOutput);
  });

  it('preserves multiline >1000-char EngineStartError into task.error while redacting secrets', async () => {
    harness.addParent('p-err', 'claude', 'yolo');
    const longMultilineError = [
      'LINE-1: bootstrap handshake failed',
      'Authorization: Bearer sk-live-secret1234567890',
      `LINE-3-DETAIL: ${'E'.repeat(1_400)}-FINAL-STDERR-TAIL`,
    ].join('\n');

    const origPrompt = harness.prompt.bind(harness);
    harness.prompt = async (sessionId, text, attachments, effort, origin) => {
      if (sessionId.startsWith('child-')) {
        throw new EngineStartError(
          { cause: 'provider', impact: 'blocking', phase: 'spawn', code: 'E_START_BIG' },
          longMultilineError,
        );
      }
      return origPrompt(sessionId, text, attachments, effort, origin);
    };

    const spawned = parseResult(await service.handleToolCall('p-err', 'agent_spawn', { engine: 'kimi', prompt: 'fail startup' }));
    const tId = spawned.taskId as string;
    await vi.advanceTimersByTimeAsync(50);

    const rec = store.get(tId);
    expect(rec?.status).toBe('failed');
    expect(rec?.error?.length).toBeGreaterThan(1_200);
    expect(rec?.error).toContain('LINE-1: bootstrap handshake failed');
    expect(rec?.error).toContain('\n');
    expect(rec?.error).toContain('-FINAL-STDERR-TAIL');
    expect(rec?.error).not.toContain('sk-live-secret1234567890');
  });

  it('keeps dirty flag and retries persistence with exponential backoff when XAgentTaskStore write fails', async () => {
    const slotPath = join(tmpDir, 'blocked-store-target');
    mkdirSync(slotPath); // Linux 下同路径为目录时 atomic rename 必抛 EISDIR，无权限差异

    const retryStore = new XAgentTaskStore(() => slotPath);
    const largeSummary = 'RETRY-HEAD-' + 'R'.repeat(210_000) + '-RETRY-TAIL';
    try {
      const now = Date.now();
      retryStore.upsert({
        id: 'xa_retry_1',
        parentSessionId: 'p-retry',
        parentEngine: 'codex',
        parentPermissionMode: 'yolo',
        permissionMode: 'yolo',
        engine: 'kimi',
        initialPrompt: 'persist test',
        access: 'shared',
        status: 'completed',
        startedAt: now,
        updatedAt: now,
        endedAt: now,
        resultSummary: largeSummary,
      });

      // 第 1 次立即刷盘失败：触发 1_000ms 退避重试
      retryStore.flushNow();
      await vi.advanceTimersByTimeAsync(900);
      // 到 1_000ms 再次失败：触发第 2 次退避 2_000ms
      await vi.advanceTimersByTimeAsync(200);

      // 解除目录阻塞，验证第 2 次退避到点后自动落盘成功
      rmSync(slotPath, { recursive: true, force: true });
      await vi.advanceTimersByTimeAsync(1_850);
      expect(() => readFileSync(slotPath, 'utf8')).toThrow();
      await vi.advanceTimersByTimeAsync(200);

      const verifyStore = new XAgentTaskStore(() => slotPath);
      verifyStore.load();
      expect(verifyStore.get('xa_retry_1')?.resultSummary).toBe(largeSummary);
      verifyStore.dispose();
    } finally {
      retryStore.dispose();
    }
  });

  it('does not cancel the backoff timer when new updates arrive during retry backoff', async () => {
    const slotPath = join(tmpDir, 'blocked-store-backoff');
    mkdirSync(slotPath);
    const backoffStore = new XAgentTaskStore(() => slotPath);
    const base = {
      parentSessionId: 'p-backoff',
      parentEngine: 'codex' as const,
      parentPermissionMode: 'yolo' as const,
      permissionMode: 'yolo' as const,
      engine: 'kimi' as const,
      initialPrompt: 'backoff test',
      access: 'shared' as const,
      status: 'completed' as const,
    };
    try {
      const now = Date.now();
      backoffStore.upsert({ ...base, id: 'xa_bo_1', startedAt: now, updatedAt: now, endedAt: now });
      backoffStore.flushNow(); // 失败 → 1_000ms 退避
      rmSync(slotPath, { recursive: true, force: true }); // 后续写入可成功，才能观察「是否提前重试」
      await vi.advanceTimersByTimeAsync(100);
      backoffStore.upsert({ ...base, id: 'xa_bo_2', startedAt: now, updatedAt: now, endedAt: now });
      // 若新更新把退避打回 200ms 刷盘，此处（距更新 300ms）文件已落盘 → 本断言红。
      await vi.advanceTimersByTimeAsync(300);
      expect(() => readFileSync(slotPath, 'utf8')).toThrow();
      // 原退避到点后携带最新快照落盘（两条都在）。
      await vi.advanceTimersByTimeAsync(700);
      const verifyStore = new XAgentTaskStore(() => slotPath);
      verifyStore.load();
      expect(verifyStore.get('xa_bo_1')).toBeDefined();
      expect(verifyStore.get('xa_bo_2')).toBeDefined();
      verifyStore.dispose();
    } finally {
      backoffStore.dispose();
    }
  });

  it('P2-1：重试耗尽与手动失败推送全量待回传任务并尊重 off 模式，always 降级手动成功后清 askPromptActive', async () => {
    harness.addParent('p-conc', 'claude', 'yolo');
    const askPushes: string[][] = [];
    const concurrentService = new XAgentService({
      sessions: harness,
      catalog: { getCatalog: () => catalogList },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: {
        onAskReturnReady: (_pid, tasks) => askPushes.push(tasks.map((t) => t.taskId)),
      },
      returnDebounceMs: 1_000,
      maxAutoReturnsPerRound: 1,
      settleOverrides: { settleMs: 10, verifyMs: 30, busyMaxWaitMs: 200, bgDrainMaxWaitMs: 200 },
    });

    const addCompletedTask = (id: string) => {
      store.upsert({
        id,
        parentSessionId: 'p-conc',
        parentEngine: 'claude',
        parentPermissionMode: 'yolo',
        permissionMode: 'yolo',
        engine: 'codex',
        access: 'shared',
        status: 'completed',
        resultSummary: `res-${id}`,
        startedAt: Date.now() - 100,
        updatedAt: Date.now(),
        endedAt: Date.now(),
      });
    };

    try {
      // 1) 重试第 4 次在途期间并发到达 t-conc-2 -> 耗尽降级 ask 必须推送 [t-conc-1, t-conc-2] 全量，而非陈旧切片 [t-conc-1]
      addCompletedTask('t-conc-1');
      let failAttempt = 0;
      const origPrompt = harness.prompt.bind(harness);
      harness.prompt = async (sid, text, att, eff, origin, ack, onPostAckError) => {
        if (sid === 'p-conc' && origin === 'auto') {
          failAttempt += 1;
          if (failAttempt === 4) {
            addCompletedTask('t-conc-2');
          }
          throw new Error(`boom-${failAttempt}`);
        }
        return origPrompt(sid, text, att, eff, origin, ack, onPostAckError);
      };

      concurrentService.onParentTurnEnded('p-conc');
      await vi.advanceTimersByTimeAsync(1_050); // attempt 1 -> retry 1s
      await vi.advanceTimersByTimeAsync(1_050); // attempt 2 -> retry 2s
      await vi.advanceTimersByTimeAsync(2_050); // attempt 3 -> retry 4s
      await vi.advanceTimersByTimeAsync(4_050); // attempt 4 -> exhausted
      expect(failAttempt).toBe(4);
      expect(askPushes.at(-1)).toEqual(['t-conc-1', 't-conc-2']);
      expect(concurrentService.countPendingAskReturns('p-conc')).toBe(2);

      // 2) always 降级态下用户点手动回传，ensureRuntime 期间并发完成 t-conc-3 ->
      //    手动成功退出降级态后必须清掉 askPromptActive 并推送空 askReturnReady([])，countPendingAskReturns 归 0
      askPushes.length = 0;
      harness.prompt = async (sid, text, att, eff, origin, ack, onPostAckError) => {
        if (sid === 'p-conc') {
          addCompletedTask('t-conc-3');
        }
        return origPrompt(sid, text, att, eff, origin, ack, onPostAckError);
      };
      const manualOk = await concurrentService.dispatchPendingReturn('p-conc');
      expect(manualOk.dispatched).toBe(true);
      expect(askPushes.at(-1)).toEqual([]);
      expect(concurrentService.countPendingAskReturns('p-conc')).toBe(0);

      // 3) 切到 off 模式后手动派发失败不得误弹 Ask 横幅
      askPushes.length = 0;
      settingsState.defaultReturnMode = 'off';
      harness.prompt = async () => {
        throw new Error('manual boom in off');
      };
      const manualFailOff = await concurrentService.dispatchPendingReturn('p-conc');
      expect(manualFailOff.dispatched).toBe(false);
      expect(askPushes).toEqual([]);
      expect(concurrentService.countPendingAskReturns('p-conc')).toBe(0);
    } finally {
      await concurrentService.dispose();
    }
  });

  it('exposes liveProgress across wait/status/list/notify within 1.2s throttle and drops it at terminal', async () => {
    harness.addParent('p-lp', 'claude', 'yolo');
    harness.turnIds.set('p-lp', 1);

    const s1 = parseResult(await service.handleToolCall('p-lp', 'agent_spawn', { engine: 'kimi', prompt: 'live task 1' }));
    const s2 = parseResult(await service.handleToolCall('p-lp', 'agent_spawn', { engine: 'codex', prompt: 'live task 2' }));
    await vi.advanceTimersByTimeAsync(1);
    const tid1 = s1.taskId as string;
    const tid2 = s2.taskId as string;
    const child1 = store.get(tid1)!.childSessionId!;
    const child2 = store.get(tid2)!.childSessionId!;

    // Emit rapid deltas well inside the 1.2s pushProgress throttle window
    harness.emit(child1, { type: 'thinking.delta', turnId: 1, text: 'reasoning...' });
    harness.emit(child1, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-1',
      toolName: 'Read',
      title: 'Read file',
      status: 'in_progress',
    });
    harness.emit(child1, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-1',
      toolName: 'Read',
      title: 'Read file',
      status: 'completed',
    });
    harness.emit(child1, { type: 'text.delta', turnId: 1, text: 'Draft report body' });

    const singleStatus = parseResult(await service.handleToolCall('p-lp', 'agent_status', { task_id: tid1 })) as {
      task: XAgentTaskPublicView;
    };
    expect(singleStatus.task.liveProgress).toMatchObject({
      phase: 'writing',
      toolCallCount: 1,
      outputChars: 17,
      thinkingChars: 12,
    });
    expect(singleStatus.task.liveProgress!.idleMs).toBeGreaterThanOrEqual(0);

    const listStatus = parseResult(await service.handleToolCall('p-lp', 'agent_status', {})) as {
      tasks: XAgentTaskPublicView[];
    };
    expect(listStatus.tasks.find((t) => t.taskId === tid1)?.liveProgress?.phase).toBe('writing');
    expect(service.listTasksForParent('p-lp').find((t) => t.taskId === tid1)?.liveProgress?.outputChars).toBe(17);

    // Timeout wait returns current liveProgress for the still-running task
    const waitPromise = service.handleToolCall('p-lp', 'agent_wait', { task_id: tid1, timeout_sec: 1 });
    await vi.advanceTimersByTimeAsync(1_050);
    const waitRes = parseResult(await waitPromise) as { timedOut: boolean; tasks: XAgentTaskPublicView[] };
    expect(waitRes.timedOut).toBe(true);
    expect(waitRes.tasks[0]!.liveProgress).toMatchObject({
      phase: 'writing',
      toolCallCount: 1,
      outputChars: 17,
      thinkingChars: 12,
    });
    expect(waitRes.tasks[0]!.liveProgress!.idleMs).toBeGreaterThanOrEqual(1_000);

    // Complete sibling t2 -> ReturnScheduler.notifyParentTasks must preserve liveProgress on active t1
    notifications.tasks.length = 0;
    harness.completeChildTurn(child2, 't2 done');
    await vi.advanceTimersByTimeAsync(20);
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 20);
    const notifyWithT1 = notifications.tasks.find((batch) =>
      batch.some((t) => t.taskId === tid2 && t.status === 'completed') &&
      batch.some((t) => t.taskId === tid1 && t.status === 'running'),
    );
    expect(notifyWithT1?.find((t) => t.taskId === tid1)?.liveProgress?.phase).toBe('writing');

    // Awaiting approval maps phase cleanly, then terminal strips liveProgress
    harness.emit(child1, {
      type: 'permission.request',
      turnId: 1,
      isQuestion: false,
      requestId: 'perm-lp',
      toolCallId: 'tc-2',
      title: 'Run shell',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    expect(service.listTasksForParent('p-lp').find((t) => t.taskId === tid1)?.liveProgress?.phase).toBe('awaiting_approval');

    harness.emit(child1, { type: 'permission.resolved', requestId: 'perm-lp', optionId: 'allow_once' });
    harness.completeChildTurn(child1, 'final body');
    await vi.advanceTimersByTimeAsync(30);
    const doneStatus = parseResult(await service.handleToolCall('p-lp', 'agent_status', { task_id: tid1 })) as {
      task: XAgentTaskPublicView;
    };
    expect(doneStatus.task.status).toBe('completed');
    expect(doneStatus.task.liveProgress).toBeUndefined();
    expect('liveProgress' in doneStatus.task).toBe(false);
  });

  it('salvages partial transcript on cancel/timeout, survives transcript reset on abort, and prevents retask stale bleed', async () => {
    harness.addParent('p-salvage', 'claude', 'yolo');
    harness.turnIds.set('p-salvage', 1);

    // Case 1: agent_cancel when session transcript is cleared on cancel -> falls back to run.stream.transcript
    const s1 = parseResult(await service.handleToolCall('p-salvage', 'agent_spawn', { engine: 'kimi', prompt: 'cancel salvage' }));
    await vi.advanceTimersByTimeAsync(1);
    const tid1 = s1.taskId as string;
    const child1 = store.get(tid1)!.childSessionId!;
    const partialText = `STREAM-SALVAGE-${'S'.repeat(12_200)}-END`;
    harness.emit(child1, { type: 'text.delta', turnId: 1, text: partialText });
    harness.cancelHook = async (sid) => {
      const sess = harness.sessions.get(sid);
      if (sess) sess.transcript = '';
    };

    let deliveredOk = false;
    const cancel1 = parseResult(
      await service.handleToolCall(
        'p-salvage',
        'agent_cancel',
        { task_id: tid1, reason: 'user abort' },
        {
          onDeliverySettled: (cb) => {
            cb(true);
            deliveredOk = true;
          },
        },
      ),
    ) as { ok: boolean; task: XAgentTaskPublicView };
    expect(deliveredOk).toBe(true);
    expect(cancel1.task.status).toBe('cancelled');
    expect(cancel1.task.resultSummary).toBe(partialText);
    expect(store.get(tid1)?.returnedToParent).toBe(true);
    harness.cancelHook = undefined;

    // Advance past return debounce: agent_cancel must NOT emit a stale delayed Auto-Return
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.prompts.filter((p) => p.sessionId === 'p-salvage' && p.origin === 'auto')).toHaveLength(0);

    // Case 2: UI cancel still triggers Auto-Return carrying salvaged partial output
    const sUi = parseResult(await service.handleToolCall('p-salvage', 'agent_spawn', { engine: 'codex', prompt: 'ui cancel salvage' }));
    await vi.advanceTimersByTimeAsync(1);
    const tidUi = sUi.taskId as string;
    const childUi = store.get(tidUi)!.childSessionId!;
    harness.sessions.get(childUi)!.transcript = 'UI-CANCEL-PARTIAL-OUTPUT';
    harness.emit(childUi, { type: 'text.delta', turnId: 1, text: 'UI-CANCEL-PARTIAL-OUTPUT' });
    expect(await service.cancelTaskFromUi(tidUi, 'p-salvage')).toBe(true);
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    const uiAutoPrompts = harness.prompts.filter((p) => p.sessionId === 'p-salvage' && p.origin === 'auto');
    expect(uiAutoPrompts).toHaveLength(1);
    expect(uiAutoPrompts[0]!.text).toContain('Partial output (cancelled):');
    expect(uiAutoPrompts[0]!.text).toContain('UI-CANCEL-PARTIAL-OUTPUT');

    // Reset parent session status to idle after UI-cancel Auto-Return turned it 'running' in FakeSessionHarness
    harness.setStatus('p-salvage', 'idle');

    // Case 3: taskTimeoutMin timeout retains full >12k partial output alongside timeout Error in Auto-Return
    harness.prompts.length = 0;
    const sTo = parseResult(await service.handleToolCall('p-salvage', 'agent_spawn', { engine: 'kimi', prompt: 'timeout salvage' }));
    await vi.advanceTimersByTimeAsync(1);
    const tidTo = sTo.taskId as string;
    const childTo = store.get(tidTo)!.childSessionId!;
    const timeoutPartial = `TIMEOUT-PARTIAL-${'T'.repeat(12_300)}-TAIL`;
    harness.sessions.get(childTo)!.transcript = timeoutPartial;
    await vi.advanceTimersByTimeAsync(120 * 60_000 + XAGENT_RETURN_DEBOUNCE_MS + 100);
    const timedOutRec = store.get(tidTo)!;
    expect(timedOutRec.status).toBe('timed_out');
    expect(timedOutRec.resultSummary).toBe(timeoutPartial);
    const toAuto = harness.prompts.filter((p) => p.sessionId === 'p-salvage' && p.origin === 'auto');
    expect(toAuto).toHaveLength(1);
    expect(toAuto[0]!.text).toContain('Error: Subagent timed out after 120 minute(s)');
    expect(toAuto[0]!.text).toContain(`Partial output (timed_out):\n${timeoutPartial}`);
    harness.setStatus('p-salvage', 'idle');

    // Case 4: retask reuses childSessionId that still holds previous generation turnFallback/turnPlanDoc;
    // cancelling while only thinking.delta arrived must NOT bleed old generation transcript.
    const sSrc = parseResult(await service.handleToolCall('p-salvage', 'agent_spawn', { engine: 'claude', prompt: 'gen 1' }));
    await vi.advanceTimersByTimeAsync(1);
    const childReuse = store.get(sSrc.taskId as string)!.childSessionId!;
    harness.completeChildTurn(childReuse, 'GEN1-OLD-REPORT');
    await vi.advanceTimersByTimeAsync(50);

    const sRetask = parseResult(
      await service.handleToolCall('p-salvage', 'agent_retask', { task_id: sSrc.taskId, prompt: 'gen 2' }),
    );
    await vi.advanceTimersByTimeAsync(1);
    const tidGen2 = sRetask.taskId as string;
    expect(store.get(tidGen2)!.childSessionId).toBe(childReuse);
    harness.emit(childReuse, { type: 'turn.started', turnId: 2 });
    harness.emit(childReuse, { type: 'thinking.delta', turnId: 2, text: 'thinking gen 2 only' });
    const cancelGen2 = parseResult(
      await service.handleToolCall('p-salvage', 'agent_cancel', { task_id: tidGen2 }),
    ) as { task: XAgentTaskPublicView };
    expect(cancelGen2.task.status).toBe('cancelled');
    expect(cancelGen2.task.resultSummary).toBeUndefined();

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('handles agent_cancel alreadyTerminal + finishTerminal/absorbChanges race cleanly while satisfying I10', async () => {
    let absorbGate: (() => void) | undefined;
    harness.absorbChanges = async () => {
      await new Promise<void>((resolve) => {
        absorbGate = resolve;
      });
    };
    harness.addParent('p-race', 'claude', 'yolo');
    harness.turnIds.set('p-race', 1);

    // 1) Start task1, settle it so finishTerminal suspends inside absorbChanges; concurrently agent_cancel
    const s1 = parseResult(await service.handleToolCall('p-race', 'agent_spawn', { engine: 'claude', prompt: 'absorb race' }));
    await vi.advanceTimersByTimeAsync(1);
    const tid1 = s1.taskId as string;
    const child1 = store.get(tid1)!.childSessionId!;
    harness.completeChildTurn(child1, 'finished before cancel');
    await vi.advanceTimersByTimeAsync(20);
    expect(absorbGate).toBeDefined();

    const cancelPromise = service.handleToolCall(
      'p-race',
      'agent_cancel',
      { task_id: tid1 },
      { onDeliverySettled: (cb) => cb(true) },
    );
    absorbGate!();
    const cancelRaceRes = parseResult(await cancelPromise) as { ok: boolean; alreadyTerminal?: boolean; task: XAgentTaskPublicView };
    expect(cancelRaceRes.ok).toBe(true);
    expect(cancelRaceRes.task.status).toBe('completed');
    expect(cancelRaceRes.task.resultSummary).toBe('finished before cancel');
    expect(store.get(tid1)?.returnedToParent).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.prompts.filter((p) => p.sessionId === 'p-race' && p.origin === 'auto')).toHaveLength(0);

    // 2) alreadyTerminal agent_cancel while ReturnScheduler timer is armed -> clears pending timer cleanly (I10)
    harness.absorbChanges = undefined;
    const s2 = parseResult(await service.handleToolCall('p-race', 'agent_spawn', { engine: 'kimi', prompt: 'already terminal cancel' }));
    await vi.advanceTimersByTimeAsync(1);
    const tid2 = s2.taskId as string;
    const child2 = store.get(tid2)!.childSessionId!;
    harness.completeChildTurn(child2, 'completed just in time');
    await vi.advanceTimersByTimeAsync(20);
    expect(store.get(tid2)?.returnedToParent).not.toBe(true);

    const alreadyRes = parseResult(
      await service.handleToolCall(
        'p-race',
        'agent_cancel',
        { task_id: tid2 },
        { onDeliverySettled: (cb) => cb(true) },
      ),
    ) as { ok: boolean; alreadyTerminal?: boolean; task: XAgentTaskPublicView };
    expect(alreadyRes.alreadyTerminal).toBe(true);
    expect(alreadyRes.task.resultSummary).toBe('completed just in time');
    expect(store.get(tid2)?.returnedToParent).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.prompts.filter((p) => p.sessionId === 'p-race' && p.origin === 'auto')).toHaveLength(0);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('applies capped exponential backoff on parent_busy defer (<60s I10 threshold) and settles on idle', async () => {
    harness.addParent('p-busy', 'claude', 'yolo');
    harness.setStatus('p-busy', 'running');
    const s = parseResult(await service.handleToolCall('p-busy', 'agent_spawn', { engine: 'kimi', prompt: 'backoff check' }));
    await vi.advanceTimersByTimeAsync(1);
    const tid = s.taskId as string;
    const child = store.get(tid)!.childSessionId!;
    harness.completeChildTurn(child, 'done while parent busy');

    // Advance 70 seconds while parent remains running
    await vi.advanceTimersByTimeAsync(70_000);
    const defers = capturedLogs.filter(
      (e) => e.msg === 'return.deferred' && e.data.parentSessionId === 'p-busy' && e.data.reason === 'parent_busy',
    );
    expect(defers.length).toBeGreaterThanOrEqual(4);
    expect(defers.length).toBeLessThanOrEqual(8);
    expect(Number(defers[0]!.data.delayMs)).toBe(XAGENT_RETURN_DEBOUNCE_MS);
    expect(Number(defers.at(-1)!.data.delayMs)).toBeGreaterThan(XAGENT_RETURN_DEBOUNCE_MS);
    expect(Number(defers.at(-1)!.data.delayMs)).toBeLessThanOrEqual(30_000);

    harness.setStatus('p-busy', 'idle');
    service.onParentTurnEnded('p-busy');
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(store.get(tid)?.returnedToParent).toBe(true);
    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
  });

  it('prevents cross-gen transcript bleed in handleSettled, dispose recoverySnapshot, and pre-baseline cancel during retask', async () => {
    harness.addParent('p-gen', 'claude', 'yolo');
    harness.turnIds.set('p-gen', 1);

    // Gen 1 completes and leaves stale transcript (modeling retained turnFallback/turnPlanDoc across closeDerived)
    const s1 = parseResult(await service.handleToolCall('p-gen', 'agent_spawn', { engine: 'kimi', prompt: 'gen1' }));
    await vi.advanceTimersByTimeAsync(1);
    const t1Id = s1.taskId as string;
    const childId = store.get(t1Id)!.childSessionId!;
    harness.completeChildTurn(childId, 'GEN1-STALE-PLAN');
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    harness.setStatus('p-gen', 'idle');

    // Case A: handleSettled on reused child when Gen 2 only emits turn.started + quotaExhausted + thinking.delta + turn.ended
    const s2 = parseResult(await service.handleToolCall('p-gen', 'agent_retask', { task_id: t1Id, prompt: 'gen2 settle' }));
    await vi.advanceTimersByTimeAsync(1);
    const t2Id = s2.taskId as string;
    expect(store.get(t2Id)?.childSessionId).toBe(childId);
    const childSess = harness.sessions.get(childId)!;
    childSess.transcript = 'GEN1-STALE-PLAN';
    harness.emit(childId, { type: 'turn.started', turnId: 2 });
    harness.emit(childId, { type: 'thinking.delta', turnId: 2, text: 'gen2 thinking only' });
    childSess.meta.status = 'idle';
    childSess.blockingStatus = null;
    harness.emit(childId, {
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 0 },
      durationMs: 100,
    });
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    const afterGen2 = store.get(t2Id)!;
    expect(afterGen2.resultSummary).toBeUndefined();
    expect(afterGen2.status).toBe('completed');
    harness.setStatus('p-gen', 'idle');

    // Case B: pre-baseline cancel while start() is suspended in closeDerived (initialTranscriptBaseline === undefined)
    let releaseClose!: () => void;
    harness.closeHook = async () => {
      await new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
    };
    const s3 = parseResult(await service.handleToolCall('p-gen', 'agent_retask', { task_id: t2Id, prompt: 'gen3 pre-baseline' }));
    await vi.advanceTimersByTimeAsync(1);
    const t3Id = s3.taskId as string;
    const cancelGen3Promise = service.handleToolCall('p-gen', 'agent_cancel', { task_id: t3Id });
    await vi.advanceTimersByTimeAsync(5);
    releaseClose();
    await vi.advanceTimersByTimeAsync(20);
    const cancelGen3 = parseResult(await cancelGen3Promise) as { ok: boolean; task: XAgentTaskPublicView };
    expect(cancelGen3.ok).toBe(true);
    expect(cancelGen3.task.status).toBe('cancelled');
    expect(cancelGen3.task.resultSummary).toBeUndefined();
    harness.closeHook = undefined;

    // Case D1: bare text.delta WITHOUT turn.started on reused child where SessionManager retains GEN1-STALE-PLAN in turnPlanDoc ->
    // handleSettled masks GEN1-STALE-PLAN and rescues NEW_TEXT_SETTLED from run.stream.transcript.
    const sBareSettle = parseResult(
      await service.handleToolCall('p-gen', 'agent_retask', { task_id: t3Id, prompt: 'bare delta settle' }),
    );
    await vi.advanceTimersByTimeAsync(1);
    const tBareSettleId = sBareSettle.taskId as string;
    childSess.transcript = 'GEN1-STALE-PLAN';
    harness.emit(childId, { type: 'text.delta', turnId: 4, text: 'NEW_TEXT_SETTLED' });
    childSess.meta.status = 'idle';
    childSess.blockingStatus = null;
    harness.emit(childId, {
      type: 'turn.ended',
      turnId: 4,
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5 },
      durationMs: 100,
    });
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(store.get(tBareSettleId)?.resultSummary).toBe('NEW_TEXT_SETTLED');
    harness.setStatus('p-gen', 'idle');

    // Case D2: bare text.delta WITHOUT turn.started on reused child during agent_cancel -> rescues NEW_TEXT_CANCEL, not baseline NEW_TEXT_SETTLED.
    childSess.transcript = 'NEW_TEXT_SETTLED';
    const sBareCancel = parseResult(
      await service.handleToolCall('p-gen', 'agent_retask', { task_id: tBareSettleId, prompt: 'bare delta cancel' }),
    );
    await vi.advanceTimersByTimeAsync(1);
    const tBareCancelId = sBareCancel.taskId as string;
    harness.emit(childId, { type: 'text.delta', turnId: 5, text: 'NEW_TEXT_CANCEL' });
    const bareCancelRes = parseResult(
      await service.handleToolCall('p-gen', 'agent_cancel', { task_id: tBareCancelId }),
    ) as { task: XAgentTaskPublicView };
    expect(bareCancelRes.task.resultSummary).toBe('NEW_TEXT_CANCEL');

    // Case D3: turn.started -> turn.ended -> late bare text.delta inside settle window over retained baseline ->
    // turn.ended resets sawTurnOpen so baseline is still masked and LATE_NEW_TEXT is salvaged cleanly.
    childSess.transcript = 'OLD_PLAN_D3';
    const sLateBare = parseResult(
      await service.handleToolCall('p-gen', 'agent_retask', { task_id: tBareCancelId, prompt: 'late bare delta after turn.ended' }),
    );
    await vi.advanceTimersByTimeAsync(1);
    const tLateBareId = sLateBare.taskId as string;
    harness.emit(childId, { type: 'turn.started', turnId: 6 });
    childSess.meta.status = 'idle';
    childSess.blockingStatus = null;
    harness.emit(childId, {
      type: 'turn.ended',
      turnId: 6,
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 0 },
      durationMs: 50,
    });
    harness.emit(childId, { type: 'text.delta', turnId: 6, text: 'LATE_NEW_TEXT_D3' });
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(store.get(tLateBareId)?.resultSummary).toBe('LATE_NEW_TEXT_D3');
    harness.setStatus('p-gen', 'idle');

    // Case D4: turn.started -> turn.ended -> implicit bare text.delta -> tool.upsert before cancel over retained baseline ->
    // sawTurnOpen stays false so subsequent tool.upsert does NOT falsely unlock OLD_PLAN_D4 baseline.
    childSess.transcript = 'OLD_PLAN_D4';
    const sImplicitTool = parseResult(
      await service.handleToolCall('p-gen', 'agent_retask', { task_id: tLateBareId, prompt: 'implicit tool after turn.ended' }),
    );
    await vi.advanceTimersByTimeAsync(1);
    const tImplicitToolId = sImplicitTool.taskId as string;
    harness.emit(childId, { type: 'turn.started', turnId: 7 });
    harness.emit(childId, {
      type: 'turn.ended',
      turnId: 7,
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 0 },
      durationMs: 50,
    });
    harness.emit(childId, { type: 'text.delta', turnId: 7, text: 'IMPLICIT_PRE_TOOL_D4' });
    harness.emit(childId, {
      type: 'tool.upsert',
      turnId: 7,
      toolCallId: 'tc-d4',
      toolName: 'Read',
      title: 'Read file',
      status: 'in_progress',
    });
    const implicitToolCancel = parseResult(
      await service.handleToolCall('p-gen', 'agent_cancel', { task_id: tImplicitToolId }),
    ) as { task: XAgentTaskPublicView };
    expect(implicitToolCancel.task.resultSummary).toBe('IMPLICIT_PRE_TOOL_D4');

    // Case C: dispose() preserveForRestart on reused child before any text/tool/plan emits must not save old text,
    // and bare text.delta without turn.started preserves only new stream text.
    const s4 = parseResult(await service.handleToolCall('p-gen', 'agent_retask', { task_id: tImplicitToolId, prompt: 'gen4 dispose' }));
    await vi.advanceTimersByTimeAsync(1);
    const t4Id = s4.taskId as string;
    harness.emit(childId, { type: 'turn.started', turnId: 6 });
    harness.emit(childId, { type: 'thinking.delta', turnId: 6, text: 'gen4 thinking before shutdown' });
    await service.dispose();
    expect(store.get(t4Id)?.recoverySnapshot).toBeUndefined();
  });

  it('isolates approval projection throws, snapshot throws during timeout, double agent_cancel, and retask close failure vs cancel', async () => {
    harness.addParent('p-iso', 'claude', 'yolo');
    harness.turnIds.set('p-iso', 1);

    // 1) ApprovalRelay cancelForTask injectHostEvent throw inside finalizeTerminalRun must not block store/release/Auto-Return
    const s1 = parseResult(await service.handleToolCall('p-iso', 'agent_spawn', { engine: 'kimi', prompt: 'proj throw' }));
    await vi.advanceTimersByTimeAsync(1);
    const t1Id = s1.taskId as string;
    const child1 = store.get(t1Id)!.childSessionId!;
    harness.emit(child1, {
      type: 'permission.request',
      turnId: 1,
      isQuestion: false,
      requestId: 'req-throw',
      title: 'Bash',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const origInject = harness.injectHostEvent.bind(harness);
    harness.injectHostEvent = (sid, ev) => {
      if (sid === 'p-iso' && ev.type === 'permission.resolved') {
        throw new Error('projection sink crashed');
      }
      return origInject(sid, ev);
    };
    expect(await service.cancelTaskFromUi(t1Id, 'p-iso')).toBe(true);
    const afterUi = store.get(t1Id)!;
    expect(afterUi.status).toBe('cancelled');
    expect(afterUi.releasedAt).toBeDefined();
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(afterUi.returnedToParent || store.get(t1Id)?.returnedToParent).toBe(true);
    harness.injectHostEvent = origInject;
    harness.setStatus('p-iso', 'idle');

    // 2) captureUsageSnapshot throws inside terminateWithAbort during timeout -> still preserves salvaged text & settles as timed_out
    const s2 = parseResult(await service.handleToolCall('p-iso', 'agent_spawn', { engine: 'codex', prompt: 'snap throw' }));
    await vi.advanceTimersByTimeAsync(1);
    const t2Id = s2.taskId as string;
    const child2 = store.get(t2Id)!.childSessionId!;
    harness.emit(child2, { type: 'text.delta', turnId: 1, text: 'PARTIAL-DESPITE-SNAP-THROW' });
    const origSnap = harness.captureUsageSnapshot.bind(harness);
    harness.captureUsageSnapshot = (sid) => {
      if (sid === child2) throw new Error('snapshot boom');
      return origSnap(sid);
    };
    await vi.advanceTimersByTimeAsync(120 * 60_000 + XAGENT_RETURN_DEBOUNCE_MS + 100);
    expect(store.get(t2Id)?.status).toBe('timed_out');
    expect(store.get(t2Id)?.resultSummary).toBe('PARTIAL-DESPITE-SNAP-THROW');
    expect(store.get(t2Id)?.releasedAt).toBeDefined();

    // 2b) captureUsageSnapshot throws during normal handleSettled -> still settles cleanly with resultSummary
    const s2b = parseResult(await service.handleToolCall('p-iso', 'agent_spawn', { engine: 'codex', prompt: 'normal settle snap throw' }));
    await vi.advanceTimersByTimeAsync(1);
    const t2bId = s2b.taskId as string;
    const child2b = store.get(t2bId)!.childSessionId!;
    harness.captureUsageSnapshot = (sid) => {
      if (sid === child2b) throw new Error('normal settle snap boom');
      return origSnap(sid);
    };
    harness.setStatus('p-iso', 'idle');
    harness.completeChildTurn(child2b, 'COMPLETED-DESPITE-SNAP-THROW');
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(store.get(t2bId)?.status).toBe('completed');
    expect(store.get(t2bId)?.resultSummary).toBe('COMPLETED-DESPITE-SNAP-THROW');
    expect(store.get(t2bId)?.releasedAt).toBeDefined();
    expect(store.get(t2bId)?.returnedToParent).toBe(true);
    harness.captureUsageSnapshot = origSnap;
    harness.setStatus('p-iso', 'idle');

    // 3) Double concurrent agent_cancel keeps refcounted cancelReturnOwners until both settle
    const promptsBeforeDouble = harness.prompts.length;
    const s3 = parseResult(await service.handleToolCall('p-iso', 'agent_spawn', { engine: 'kimi', prompt: 'double cancel' }));
    await vi.advanceTimersByTimeAsync(1);
    const t3Id = s3.taskId as string;
    harness.cancelHook = async () => {
      await new Promise((r) => setTimeout(r, 30));
    };
    const pCancelA = service.handleToolCall('p-iso', 'agent_cancel', { task_id: t3Id }, { onDeliverySettled: (cb) => cb(true) });
    const pCancelB = service.handleToolCall('p-iso', 'agent_cancel', { task_id: t3Id }, { onDeliverySettled: (cb) => cb(true) });
    await vi.advanceTimersByTimeAsync(50);
    const [resA, resB] = [parseResult(await pCancelA), parseResult(await pCancelB)];
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.prompts.slice(promptsBeforeDouble).filter((p) => p.sessionId === 'p-iso' && p.origin === 'auto')).toHaveLength(0);
    harness.cancelHook = undefined;

    // 4) Close failure during retask while cancel is running: early return waits for terminalPromise
    const s4Src = parseResult(await service.handleToolCall('p-iso', 'agent_spawn', { engine: 'claude', prompt: 'fail race' }));
    await vi.advanceTimersByTimeAsync(1);
    const t4SrcId = s4Src.taskId as string;
    harness.completeChildTurn(store.get(t4SrcId)!.childSessionId!, 'done');
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    harness.setStatus('p-iso', 'idle');

    let rejectClose!: (err: Error) => void;
    let absorbGate!: () => void;
    harness.absorbChanges = async () => {
      await new Promise<void>((resolve) => {
        absorbGate = resolve;
      });
    };
    harness.closeHook = async () => {
      harness.closeHook = undefined;
      await new Promise<void>((_, reject) => {
        rejectClose = reject;
      });
    };
    harness.cancelHook = async () => {
      await new Promise((r) => setTimeout(r, 30));
    };
    const s4 = parseResult(await service.handleToolCall('p-iso', 'agent_retask', { task_id: t4SrcId, prompt: 'retask fail' }));
    await vi.advanceTimersByTimeAsync(1);
    const t4Id = s4.taskId as string;
    let cancelDone = false;
    const cancelT4Promise = service.handleToolCall('p-iso', 'agent_cancel', { task_id: t4Id }).then((res) => {
      cancelDone = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(5);
    rejectClose(new Error('close failed concurrently'));
    await vi.advanceTimersByTimeAsync(40);
    // terminateWithAbort finished sessions.cancel and saw run.settled=true -> MUST still be awaiting terminalPromise (blocked on absorbGate)
    expect(cancelDone).toBe(false);
    absorbGate();
    const cancelT4 = parseResult(await cancelT4Promise) as { ok: boolean; task: XAgentTaskPublicView };
    expect(cancelDone).toBe(true);
    expect(cancelT4.ok).toBe(true);
    expect(store.get(t4Id)?.status).toBe('failed');
    expect(store.get(t4Id)?.releasedAt).toBeDefined();
    harness.absorbChanges = undefined;
    harness.cancelHook = undefined;
  });

  it('ignores stale delayed onDeliverySettled ACK after task was resumed even with same-ms endedAt and matching status', async () => {
    harness.addParent('p-genack', 'claude', 'yolo');
    harness.turnIds.set('p-genack', 1);

    const s1 = parseResult(await service.handleToolCall('p-genack', 'agent_spawn', { engine: 'kimi', prompt: 'ack race' }));
    await vi.advanceTimersByTimeAsync(1);
    const tId = s1.taskId as string;
    const childId = store.get(tId)!.childSessionId!;
    harness.completeChildTurn(childId, 'gen1 result');
    await vi.advanceTimersByTimeAsync(20);
    const gen1EndedAt = store.get(tId)!.endedAt!;

    let delayedAck!: (ok: boolean) => void;
    const waitRes = parseResult(
      await service.handleToolCall(
        'p-genack',
        'agent_wait',
        { task_id: tId, timeout_sec: 1 },
        {
          onDeliverySettled: (cb) => {
            delayedAck = cb;
          },
        },
      ),
    );
    expect(waitRes.settled).toBe(true);
    expect(delayedAck).toBeDefined();

    // Resume into gen2 and freeze clock so gen2 finishes on the EXACT same millisecond endedAt and status as gen1
    store.update(tId, { status: 'failed', closeReason: 'failed', interruptedByRestart: true });
    const resRes = parseResult(await service.handleToolCall('p-genack', 'agent_resume', { task_id: tId }));
    expect(resRes.ok).toBe(true);
    expect(store.get(tId)?.returnedToParent).toBe(false);

    // Late ACK from gen1 delivery must NOT mark active gen2 returnedToParent=true
    delayedAck(true);
    expect(store.get(tId)?.returnedToParent).toBe(false);

    // Finish gen2 with the exact same status and endedAt timestamp -> resumeCount mismatch STILL rejects stale gen1 ACK
    await vi.advanceTimersByTimeAsync(5);
    vi.setSystemTime(gen1EndedAt);
    harness.completeChildTurn(childId, 'gen2 result');
    await vi.advanceTimersByTimeAsync(20);
    store.update(tId, { endedAt: gen1EndedAt });
    delayedAck(true);
    expect(store.get(tId)?.returnedToParent).toBe(false);

    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(store.get(tId)?.returnedToParent).toBe(true);
    expect(harness.prompts.some((p) => p.sessionId === 'p-genack' && p.text.includes('gen2 result'))).toBe(true);
  });

  it('keeps dismissed ask banner suppressed within active debounce, on sibling wait, onParentTurnIdle, and composer blur until new task settles', async () => {
    settingsState.defaultReturnMode = 'ask';
    harness.addParent('p-ask-idle', 'claude', 'yolo');
    harness.turnIds.set('p-ask-idle', 1);

    // 1) Dismiss DURING open 3s debounce window (timer active) -> must clear timer with return.skipped/no_pending and stay dismissed
    const s1 = parseResult(await service.handleToolCall('p-ask-idle', 'agent_spawn', { engine: 'kimi', prompt: 'ask 1' }));
    await vi.advanceTimersByTimeAsync(1);
    harness.completeChildTurn(store.get(s1.taskId as string)!.childSessionId!, 'done 1');
    await vi.advanceTimersByTimeAsync(500);
    notifications.askReady.length = 0;
    service.onParentUserTurn('p-ask-idle');
    expect(service.countPendingAskReturns('p-ask-idle')).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(notifications.askReady.filter((n) => n.tasks.length > 0)).toEqual([]);
    expect(
      capturedLogs.some((e) => e.msg === 'return.skipped' && e.data.parentSessionId === 'p-ask-idle' && e.data.reason === 'no_pending'),
    ).toBe(true);

    // 2) Subsequent parent idle / composer blur must NOT resurrect dismissed banner
    notifications.askReady.length = 0;
    service.onParentTurnEnded('p-ask-idle');
    service.setComposerPresence('p-ask-idle', true);
    service.setComposerPresence('p-ask-idle', false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(service.countPendingAskReturns('p-ask-idle')).toBe(0);
    expect(notifications.askReady).toEqual([]);

    // 3) Sibling completes (arms 3s timer) then gets synchronously consumed by agent_wait -> dismissed s1 MUST remain hidden!
    const sSib = parseResult(await service.handleToolCall('p-ask-idle', 'agent_spawn', { engine: 'kimi', prompt: 'ask sibling' }));
    await vi.advanceTimersByTimeAsync(1);
    const sibId = sSib.taskId as string;
    harness.completeChildTurn(store.get(sibId)!.childSessionId!, 'sib done');
    await vi.advanceTimersByTimeAsync(100);
    await service.handleToolCall('p-ask-idle', 'agent_wait', { task_id: sibId, timeout_sec: 1 });
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 100);
    expect(service.countPendingAskReturns('p-ask-idle')).toBe(0);
    expect(notifications.askReady.filter((n) => n.tasks.length > 0)).toEqual([]);

    // 4) New unconsumed completed task restores ask banner for pending tasks (s1 + s2)
    const s2 = parseResult(await service.handleToolCall('p-ask-idle', 'agent_spawn', { engine: 'kimi', prompt: 'ask 2' }));
    await vi.advanceTimersByTimeAsync(1);
    harness.completeChildTurn(store.get(s2.taskId as string)!.childSessionId!, 'done 2');
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 50);
    expect(service.countPendingAskReturns('p-ask-idle')).toBe(2);

    // Switch back to always mode and verify hasPendingAutoReturn stays false after retry_exhausted even when late sibling arms debounce timer
    settingsState.defaultReturnMode = 'always';
    harness.addParent('p-exh', 'claude', 'yolo');
    harness.turnIds.set('p-exh', 1);
    const origPrompt = harness.prompt.bind(harness);
    harness.prompt = async (sid, text, att, eff, origin, ack, onPostAckError) => {
      if (sid === 'p-exh' && origin === 'auto') throw new Error('auto fail');
      return origPrompt(sid, text, att, eff, origin, ack, onPostAckError);
    };
    const e1 = parseResult(await service.handleToolCall('p-exh', 'agent_spawn', { engine: 'kimi', prompt: 'fail loop 1' }));
    await vi.advanceTimersByTimeAsync(1);
    harness.completeChildTurn(store.get(e1.taskId as string)!.childSessionId!, 'res 1');
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 100);
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS + 100);
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS * 2 + 100);
    await vi.advanceTimersByTimeAsync(XAGENT_RETURN_DEBOUNCE_MS * 4 + 100);
    expect(service.hasPendingAutoReturn('p-exh')).toBe(false);

    // Late sibling arms a 3s timer for ask-refresh -> hasPendingAutoReturn MUST remain false
    const e2 = parseResult(await service.handleToolCall('p-exh', 'agent_spawn', { engine: 'kimi', prompt: 'fail loop 2' }));
    await vi.advanceTimersByTimeAsync(1);
    harness.completeChildTurn(store.get(e2.taskId as string)!.childSessionId!, 'res 2');
    await vi.advanceTimersByTimeAsync(25);
    expect(service.hasPendingAutoReturn('p-exh')).toBe(false);
    harness.prompt = origPrompt;
  });
});

describe('XAgentService real McpLoopback delivery settlement', () => {
  it('leaves returnedToParent unset when agent_wait HTTP response aborts and recovers via Auto-Return', async () => {
    vi.useRealTimers();
    const realTmp = mkdtempSync(join(tmpdir(), 'xagent-loop-'));
    const harness = new FakeSessionHarness();
    const store = new XAgentTaskStore(() => join(realTmp, 'xagent-tasks.json'));
    const settingsState: XAgentSettings = { ...DEFAULT_XAGENT_SETTINGS };
    const service = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'kimi', available: true, defaultModelId: 'kimi-k2.5', models: [{ id: 'kimi-k2.5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: { onTasksChanged: () => undefined, onAskReturnReady: () => undefined },
      returnDebounceMs: 120,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });
    const loop = new McpLoopback({
      dir: realTmp,
      scope: 'xagent.call',
      serverName: 'cyberslots-agents',
      manifestJson: () => '[]',
      serverScript: '// test',
      maxBodyBytes: 64 * 1024,
      onCall: (sid, name, args, meta) => service.handleToolCall(sid, name, args, meta),
    });

    try {
      await loop.ensure();
      const token = loop.manifestEnv('p-http').CYBERSLOTS_MCP_TOKEN!;
      harness.addParent('p-http', 'claude', 'yolo');
      harness.turnIds.set('p-http', 1);

      const spawnRes = JSON.parse(
        (await service.handleToolCall('p-http', 'agent_spawn', { engine: 'kimi', prompt: 'http abort test' })).content[0]!.text,
      ) as { taskId: string };
      await new Promise((r) => setTimeout(r, 20));
      const childId = store.get(spawnRes.taskId)!.childSessionId!;

      // 通过真实 McpLoopback 发起 agent_wait HTTP 请求并在完成前主动断开连接
      const req = httpRequest({
        host: '127.0.0.1',
        port: loop.port,
        method: 'POST',
        path: '/call',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-cyberslots-client': 'mcp-stdio pid=1',
        },
        agent: false,
      });
      req.on('error', () => undefined);
      req.end(
        JSON.stringify({
          sessionId: 'p-http',
          callId: 'http-wait-1',
          name: 'agent_wait',
          args: { task_id: spawnRes.taskId, timeout_sec: 10 },
        }),
      );
      await new Promise((r) => setTimeout(r, 30));

      const closed = new Promise<void>((resolve) => req.once('close', () => resolve()));
      req.destroy();
      await closed;

      const conclusion = `HTTP-ABORT-RECOVERY-${'H'.repeat(30_000)}-END`;
      harness.completeChildTurn(childId, conclusion);

      // 等 settleWindow + loopback 回调 + returnDebounceMs
      await new Promise((r) => setTimeout(r, 300));

      const autoPrompts = harness.prompts.filter((p) => p.sessionId === 'p-http' && p.origin === 'auto');
      expect(autoPrompts).toHaveLength(1);
      expect(autoPrompts[0]!.text).toContain(conclusion);
      expect(store.get(spawnRes.taskId)?.returnedToParent).toBe(true);
    } finally {
      await loop.close();
      await service.dispose();
      rmSync(realTmp, { recursive: true, force: true });
    }
  });

  it('settles returnedToParent on HTTP 200 agent_cancel and recovers with salvaged output when agent_cancel HTTP aborts', async () => {
    vi.useRealTimers();
    const realTmp = mkdtempSync(join(tmpdir(), 'xagent-loop-cancel-'));
    const harness = new FakeSessionHarness();
    const store = new XAgentTaskStore(() => join(realTmp, 'xagent-tasks.json'));
    const settingsState: XAgentSettings = { ...DEFAULT_XAGENT_SETTINGS };
    const service = new XAgentService({
      sessions: harness,
      catalog: {
        getCatalog: () => [{ id: 'kimi', available: true, defaultModelId: 'kimi-k2.5', models: [{ id: 'kimi-k2.5' }] }],
      },
      settings: { getSettings: () => ({ xagent: settingsState }) },
      store,
      notify: { onTasksChanged: () => undefined, onAskReturnReady: () => undefined },
      returnDebounceMs: 120,
      settleOverrides: { settleMs: 10, verifyMs: 20, busyMaxWaitMs: 100, bgDrainMaxWaitMs: 100 },
    });
    const loop = new McpLoopback({
      dir: realTmp,
      scope: 'xagent.call',
      serverName: 'cyberslots-agents',
      manifestJson: () => '[]',
      serverScript: '// test',
      maxBodyBytes: 64 * 1024,
      onCall: (sid, name, args, meta) => service.handleToolCall(sid, name, args, meta),
    });

    try {
      await loop.ensure();
      const token = loop.manifestEnv('p-http-c').CYBERSLOTS_MCP_TOKEN!;
      harness.addParent('p-http-c', 'claude', 'yolo');
      harness.turnIds.set('p-http-c', 1);

      // 1) Normal HTTP 200 agent_cancel -> returnedToParent=true, NO delayed Auto-Return
      const spawnOk = JSON.parse(
        (await service.handleToolCall('p-http-c', 'agent_spawn', { engine: 'kimi', prompt: 'http cancel ok' })).content[0]!.text,
      ) as { taskId: string };
      await new Promise((r) => setTimeout(r, 20));
      const childOk = store.get(spawnOk.taskId)!.childSessionId!;
      harness.emit(childOk, { type: 'text.delta', turnId: 1, text: 'PARTIAL-OK-BODY' });

      const okRespText = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: loop.port,
            method: 'POST',
            path: '/call',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
              'x-cyberslots-client': 'mcp-stdio pid=1',
            },
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          },
        );
        req.on('error', reject);
        req.end(
          JSON.stringify({
            sessionId: 'p-http-c',
            callId: 'http-cancel-ok',
            name: 'agent_cancel',
            args: { task_id: spawnOk.taskId },
          }),
        );
      });
      const parsedOk = JSON.parse(okRespText) as { content: Array<{ text: string }> };
      const bodyOk = JSON.parse(parsedOk.content[0]!.text) as { ok: boolean; task: XAgentTaskPublicView };
      expect(bodyOk.ok).toBe(true);
      expect(bodyOk.task.resultSummary).toBe('PARTIAL-OK-BODY');
      await vi.waitFor(
        () => expect(store.get(spawnOk.taskId)?.returnedToParent).toBe(true),
        { timeout: 10_000 },
      );
      expect(harness.prompts.filter((p) => p.sessionId === 'p-http-c' && p.origin === 'auto')).toHaveLength(0);

      // 2) Aborted agent_cancel HTTP response -> leaves returnedToParent unset and delivers via Auto-Return with salvaged partial text
      const spawnAbort = JSON.parse(
        (await service.handleToolCall('p-http-c', 'agent_spawn', { engine: 'kimi', prompt: 'http cancel abort' })).content[0]!.text,
      ) as { taskId: string };
      await new Promise((r) => setTimeout(r, 20));
      const childAbort = store.get(spawnAbort.taskId)!.childSessionId!;
      const salvagedOnAbort = 'SALVAGED-ON-CANCEL-HTTP-ABORT';
      harness.emit(childAbort, { type: 'text.delta', turnId: 1, text: salvagedOnAbort });
      harness.cancelHook = async () => {
        await new Promise((r) => setTimeout(r, 80));
      };

      const reqAbort = httpRequest({
        host: '127.0.0.1',
        port: loop.port,
        method: 'POST',
        path: '/call',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-cyberslots-client': 'mcp-stdio pid=1',
        },
        agent: false,
      });
      reqAbort.on('error', () => undefined);
      reqAbort.end(
        JSON.stringify({
          sessionId: 'p-http-c',
          callId: 'http-cancel-abort',
          name: 'agent_cancel',
          args: { task_id: spawnAbort.taskId },
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
      const closed = new Promise<void>((resolve) => reqAbort.once('close', () => resolve()));
      reqAbort.destroy();
      await closed;

      await vi.waitFor(
        () =>
          expect(
            harness.prompts.filter((p) => p.sessionId === 'p-http-c' && p.origin === 'auto'),
          ).toHaveLength(1),
        { timeout: 10_000 },
      );
      const autoAfterAbort = harness.prompts.filter((p) => p.sessionId === 'p-http-c' && p.origin === 'auto');
      expect(autoAfterAbort[0]!.text).toContain(salvagedOnAbort);
      expect(store.get(spawnAbort.taskId)?.returnedToParent).toBe(true);
    } finally {
      await loop.close();
      await service.dispose();
      rmSync(realTmp, { recursive: true, force: true });
    }
  });

  it('forwardChildToolUpsert 在 XAgent 子会话工具增量补全与结算时无损转发 locations / diff / counts 且不重复噪推', async () => {
    const { forwardChildToolUpsert } = await import('./childToolTranscript');
    const { buildTranscriptMessages } = await import('@shared/subagentTranscript');
    const frames: XAgentStreamFrame[] = [];
    const stream = new SubagentStream({ emit: (f) => frames.push(f) });
    const seenTools = new Map();
    let count = 0;

    // 1. 首帧缺 toolName 与 diff（类似 Antigravity ACP 初始帧）
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-e1',
        toolKind: 'edit',
        title: 'Edit scripts/engine-candidate-eval.mjs',
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    expect(count).toBe(1);

    // 2. 相同内容重复心跳不触发额外 patch 帧
    const beforeHeartbeat = frames.length;
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-e1',
        toolKind: 'edit',
        title: 'Edit scripts/engine-candidate-eval.mjs',
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    expect(count).toBe(1);
    expect(frames).toHaveLength(beforeHeartbeat);

    // 3. 增量补全结构化 diff 与 toolName
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-e1',
        toolKind: 'edit',
        toolName: 'replace_file_content',
        title: 'Edited scripts/engine-candidate-eval.mjs',
        status: 'completed',
        locations: ['scripts/engine-candidate-eval.mjs'],
        content: {
          text: 'Applied edit',
          diff: { path: 'scripts/engine-candidate-eval.mjs', oldText: 'v1\n', newText: 'v2\nv3\n' },
          changeKind: 'modify',
          additions: 2,
          deletions: 1,
        },
      },
      () => {
        count += 1;
      },
    );
    expect(count).toBe(1);

    // 4. 无正文的空壳 diff 降级为仅 locations，避免 EditCard 被空 DiffView 遮蔽
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-e2',
        toolKind: 'edit',
        toolName: 'edit_file',
        title: 'Edit src/empty-diff.ts',
        status: 'completed',
        content: {
          text: 'Applied patch text',
          diff: { path: 'src/empty-diff.ts' },
        },
      },
      () => {
        count += 1;
      },
    );

    // 5. mode: 'patch' 终态帧省略 title / toolName 时不得用 toolCallId 覆盖原条目 text
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-patch-settle',
        toolKind: 'edit',
        toolName: 'Edit',
        title: 'Edit src/keep-title.ts',
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    const beforePatchSettle = frames.length;
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-patch-settle',
        title: '',
        status: 'completed',
        content: { text: 'Updated file' },
      },
      () => {
        count += 1;
      },
    );
    // 只有 terminal tool_result 1 帧，不额外触发 patchTool 覆写标题
    expect(frames.slice(beforePatchSettle)).toHaveLength(1);

    // 6. mode: 'patch' 省略 title 但带 toolName 与 toolKind:'other'（如 pi 增量/终态帧），
    //    不得覆写已有 title（'git status'）与 toolKind（'execute'），且不触发多余 patchTool
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-pi-patch',
        toolKind: 'execute',
        toolName: 'bash',
        title: 'git status',
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    const beforePiUpdate = frames.length;
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-pi-patch',
        toolKind: 'other',
        toolName: 'bash',
        title: '',
        status: 'in_progress',
        content: { text: 'On branch main' },
      },
      () => {
        count += 1;
      },
    );
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-pi-patch',
        toolKind: 'other',
        title: '',
        status: 'completed',
        content: { text: 'clean' },
      },
      () => {
        count += 1;
      },
    );
    expect(frames.slice(beforePiUpdate)).toHaveLength(1);

    // 7. 多文件 locations 在先，后续局部 patch 只补单文件 diff（无 locations）时不得缩窄多文件 locations；
    //    首帧无 title/toolName 的条目先落 toolCallId，随后补 title 再终态只补 diff（不重复 patchTool）
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-multi-loc',
        toolKind: 'edit',
        toolName: 'apply_patch',
        title: 'apply_patch',
        locations: ['src/one.ts', 'src/two.ts'],
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-multi-loc',
        toolKind: 'edit',
        toolName: 'apply_patch',
        title: 'apply_patch (2 files)',
        status: 'completed',
        content: {
          text: 'Applied',
          diff: { path: 'src/one.ts', oldText: '1', newText: '2' },
        },
      },
      () => {
        count += 1;
      },
    );

    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-bare-start',
        toolKind: 'edit',
        title: '',
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    // 先仅补 toolName（无 title）：!seen.hasTitle 支路用 toolName 升格替换原 toolCallId
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-bare-start',
        toolKind: 'edit',
        toolName: 'edit_file',
        title: '',
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    expect(stream.transcript.at(-1)?.text).toBe('edit_file');
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-bare-start',
        toolKind: 'edit',
        toolName: 'edit_file',
        title: 'Edit src/late.ts',
        locations: ['src/late.ts'],
        status: 'in_progress',
      },
      () => {
        count += 1;
      },
    );
    const beforeBareSettle = frames.length;
    forwardChildToolUpsert(
      stream,
      seenTools,
      {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-bare-start',
        toolKind: 'edit',
        toolName: 'edit_file',
        title: 'Edit src/late.ts',
        locations: ['src/late.ts'],
        status: 'completed',
        content: { text: 'done', diff: { path: 'src/late.ts', oldText: 'x', newText: 'y' } },
      },
      () => {
        count += 1;
      },
    );
    expect(frames.slice(beforeBareSettle)).toHaveLength(1);

    const built = buildTranscriptMessages(stream.transcript, { closed: true }).filter(
      (m) => m.kind === 'tool_call',
    );
    expect(built).toHaveLength(6);
    expect(built[0]).toMatchObject({
      kind: 'tool_call',
      toolName: 'replace_file_content',
      toolKind: 'edit',
      locations: ['scripts/engine-candidate-eval.mjs'],
      content: {
        text: 'Applied edit',
        diff: { path: 'scripts/engine-candidate-eval.mjs', oldText: 'v1\n', newText: 'v2\nv3\n' },
        changeKind: 'modify',
        additions: 2,
        deletions: 1,
      },
    });
    expect(built[1]).toMatchObject({
      kind: 'tool_call',
      locations: ['src/empty-diff.ts'],
      content: { text: 'Applied patch text' },
    });
    expect(built[1]!.content?.diff).toBeUndefined();
    expect(built[2]).toMatchObject({
      kind: 'tool_call',
      title: 'Edit src/keep-title.ts',
      toolName: 'Edit',
      status: 'completed',
      locations: ['src/keep-title.ts'],
      content: { text: 'Updated file' },
    });
    expect(built[3]).toMatchObject({
      kind: 'tool_call',
      title: 'git status',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'completed',
      content: { text: 'clean' },
    });
    expect(built[4]).toMatchObject({
      kind: 'tool_call',
      locations: ['src/one.ts', 'src/two.ts'],
      content: { diff: { path: 'src/one.ts', oldText: '1', newText: '2' } },
    });
    expect(built[5]).toMatchObject({
      kind: 'tool_call',
      title: 'Edit src/late.ts',
      toolName: 'edit_file',
      locations: ['src/late.ts'],
      content: { text: 'done', diff: { path: 'src/late.ts', oldText: 'x', newText: 'y' } },
    });
  });
});
