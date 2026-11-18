import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { foldMessages } from '@shared/messageFold';
import { buildStream, foldFinishedTurns } from '@shared/turnFold';
import type { EngineEvent, EngineId, PermissionMode, SessionMeta, SessionStatus, UnifiedMessage, UsageInfo } from '@shared/types';
import type { XAgentEngineSnapshot } from '@shared/xagentResolve';
import type { XAgentSettings, XAgentTaskPublicView } from '@shared/xagent';
import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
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
  prompts: Array<{ sessionId: string; text: string; origin?: string }> = [];
  steers: Array<{ sessionId: string; text: string }> = [];
  permissionAnswers: Array<{ sessionId: string; requestId: string; optionId?: string }> = [];
  deletedIds: string[] = [];
  cancelledIds: string[] = [];
  lifecycleOps: string[] = [];
  usageSnapshots = new Map<string, XAgentSessionUsageSnapshot>();
  cancelHook?: (sessionId: string) => Promise<void> | void;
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
    if (s) s.meta.status = status;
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

  async prompt(sessionId: string, text: string, _attachments?: string[], _effort?: string, origin?: 'auto' | 'user') {
    const s = this.sessions.get(sessionId);
    if (!s) return { delivered: false, reason: 'missing_session' };
    this.prompts.push({ sessionId, text, origin });
    s.meta.status = 'running';
    s.blockingStatus = 'running';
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

  async closeAndDeleteDerived(sessionId: string): Promise<void> {
    this.lifecycleOps.push(`delete:${sessionId}`);
    this.deletedIds.push(sessionId);
    this.sessions.delete(sessionId);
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

  estimateCostUsd(_sessionId: string, usage: UsageInfo): number {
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

    // Change linking on shared access + child immediately torn down (I8)
    expect(harness.linkedPairs).toEqual([['p-1', childId]]);
    expect(harness.deletedIds).toContain(childId);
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

  it('refreshes task updatedAt during child streaming/follow-up/running status and retains parent signal after child deletion', async () => {
    const parent = harness.addParent('p-1', 'claude');
    const initParentUpdatedAt = parent.updatedAt;

    const spawned = parseResult(await service.handleToolCall('p-1', 'agent_spawn', { engine: 'codex', role: 'worker', prompt: 'work' }));
    await vi.advanceTimersByTimeAsync(1);
    const taskId = spawned.taskId as string;
    const childId = store.get(taskId)!.childSessionId!;
    const t0 = store.get(taskId)!.updatedAt;

    // 1. 子会话流式进度超过节流窗后刷新 task.updatedAt 与 parentSignal
    await vi.advanceTimersByTimeAsync(4_000);
    harness.emit(childId, { type: 'text.delta', turnId: 1, text: 'analyzing...' });
    const t1 = store.get(taskId)!.updatedAt;
    expect(t1).toBeGreaterThan(t0);
    expect(service.listParentSignals()['p-1']).toEqual({ activeAt: t1, active: true });
    expect(service.getDerivedFamilyNodes().find((n) => n.parentId === 'p-1')?.updatedAt).toBe(t1);

    // 2. agent_send 跟进指令刷新活跃时间
    await vi.advanceTimersByTimeAsync(4_000);
    const sent = await service.handleToolCall('p-1', 'agent_send', { task_id: taskId, message: 'next step' });
    expect(sent.isError).toBeFalsy();
    const t2 = store.get(taskId)!.updatedAt;
    expect(t2).toBeGreaterThan(t1);
    expect(service.getParentSignal('p-1')).toEqual({ activeAt: t2, active: true });

    // 3. 子会话进入 running 状态（如新一轮运行）再次刷新
    await vi.advanceTimersByTimeAsync(4_000);
    harness.emit(childId, { type: 'session.status', status: 'running' });
    const t3 = store.get(taskId)!.updatedAt;
    expect(t3).toBeGreaterThan(t2);

    // 4. 终态释放并删除派生子会话后，仍保留宿主冒泡时间戳且 active 转为 false，宿主 meta.updatedAt 不被篡改
    harness.completeChildTurn(childId, 'all done');
    await vi.advanceTimersByTimeAsync(3_100);
    expect(harness.deletedIds).toContain(childId);
    const sigAfterRelease = service.listParentSignals()['p-1'];
    expect(sigAfterRelease).toBeDefined();
    expect(sigAfterRelease!.active).toBe(false);
    expect(sigAfterRelease!.activeAt).toBeGreaterThanOrEqual(t3);
    expect(service.getDerivedFamilyNodes().find((n) => n.parentId === 'p-1')?.updatedAt).toBe(sigAfterRelease!.activeAt);
    expect(parent.updatedAt).toBe(initParentUpdatedAt);

    const audit = analyzeXAgentLogs(capturedLogs, { nowMs: Date.now() });
    expect(audit.ok, JSON.stringify(audit.violations)).toBe(true);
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

  it('cancels child session BEFORE closing/deleting it and persists snapshot usage, apiCalls, byModel, and costUsd on cancel & timeout', async () => {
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
      // Simulate adapter flushing final increment on abort AND stopGate preventing premature settle-delete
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
    expect(harness.lifecycleOps).toEqual([`cancel:${child1}`, `delete:${child1}`]);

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
    expect(harness.lifecycleOps).toEqual([`cancel:${child2}`, `delete:${child2}`]);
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
});
