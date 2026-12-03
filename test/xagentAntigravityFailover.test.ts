import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';
import { DEFAULT_XAGENT_SETTINGS, type XAgentTaskPublicView } from '@shared/xagent';
import type { XAgentEngineSnapshot } from '@shared/xagentResolve';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import { resolveProtocolProfile } from '../src/main/engine/ir';
import { ANTIGRAVITY_PLUGIN } from '../src/main/engine/plugins/antigravity.plugin';
import { AntigravityAdapter } from '../src/main/engine/antigravity/AntigravityAdapter';
import { fakeAgentSource } from '../src/main/engine/antigravity/fixtures/fakeAgent';
import { DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER } from '../src/main/providers/antigravity/antigravityQuota';
import { antigravityAccountPool, disposeAntigravityAccountPool } from '../src/main/providers/antigravity/accountPool';
import type { EngineAdapter } from '../src/main/engine/EngineAdapter';
import { SessionManager } from '../src/main/engine/SessionManager';
import { readTaskSubagentTranscriptFile, resolveDerivedSubagentSessionFile } from '../src/main/engine/subagentTranscriptFile';
import { createXAgentSessionPort } from '../src/main/xagent/sessionPortImpl';
import { XAgentTaskStore } from '../src/main/xagent/XAgentTaskStore';
import { XAgentService } from '../src/main/xagent/XAgentService';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function writeUsageStub(dir: string, options?: { alwaysAvailable?: boolean }): string {
  const usageFile = join(dir, options?.alwaysAvailable ? 'usage-available.cjs' : 'usage.cjs');
  const homeLog = join(dir, 'usage-home.jsonl');
  const fractionExpr = options?.alwaysAvailable ? '1' : '(process.env.GEMINI_HOME ? 1 : 0)';
  const source = `
const fs = require('node:fs');
const file = ${JSON.stringify(homeLog)};
const fraction = ${fractionExpr};
const home = process.env.GEMINI_HOME ?? '';
fs.appendFileSync(file, JSON.stringify({ home, args: process.argv.slice(2) }) + '\\n');
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: fraction, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: fraction, reset_time: '2030-01-01T00:00:00Z' },
  ] },
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
  writeFileSync(usageFile, source);
  for (const slot of [2, 3, 4]) {
    const credDir = join(dir, 'antigravity', 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(join(credDir, 'antigravity-oauth-token'), '{}');
  }
  return usageFile;
}

const oldGeminiHome = process.env.GEMINI_HOME;

describe('XAgent + Antigravity 真实接缝切号与结果回传集成测试', () => {
  let usageCliPath = '';
  let sm: SessionManager | undefined;
  let xagent: XAgentService | undefined;

  beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'xagent-agy-integ-'));
    mkdirSync(join(state.dir, 'logs'), { recursive: true });
    process.env.GEMINI_HOME = '';
    usageCliPath = writeUsageStub(state.dir);
  });

  afterEach(async () => {
    await xagent?.dispose();
    xagent = undefined;
    await sm?.disposeAll();
    sm = undefined;
    await disposeAntigravityAccountPool();
    if (oldGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = oldGeminiHome;
    vi.restoreAllMocks();
    rmSync(state.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function setupHarness(opts?: { autoSwitch?: boolean; cliPath?: string }) {
    const xagentSettings = { ...DEFAULT_XAGENT_SETTINGS };
    const settingsObj = {
      cnyRate: 7.2,
      workspaceAutoTrust: true,
      workspaces: [],
      notifications: {},
      errorRetry: { enabled: false },
      browserUse: { enabled: false },
      computerUse: false,
      mcpManager: false,
      mcpServers: [],
      engineDefaults: {},
      antigravityAutoSwitch: opts?.autoSwitch ?? true,
      antigravityCliPath: opts?.cliPath ?? usageCliPath,
      xagent: xagentSettings,
    };
    const settingsReader = { get: () => settingsObj, onChanged: () => () => undefined };

    const effectiveCliPath = opts?.cliPath ?? usageCliPath;
    antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: effectiveCliPath,
      isolatedCredentialsSupported: true,
    });
    sm = new SessionManager(
      settingsReader as never,
      {} as never,
      {} as never,
      {} as never,
      { ensure: vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 })), forgetSession: vi.fn() } as never,
      {} as never,
      { entries: () => [], record: () => undefined } as never,
    );

    const store = new XAgentTaskStore(() => join(state.dir, 'xagent-tasks.json'));
    const catalog: XAgentEngineSnapshot[] = [
      {
        id: 'antigravity',
        available: true,
        defaultModelId: 'gemini-3.8-flash-low',
        models: [{ id: 'gemini-3.8-flash-low' }],
      },
    ];
    const tasksChanged: Array<{ parentSessionId: string; tasks: XAgentTaskPublicView[] }> = [];

    xagent = new XAgentService({
      sessions: createXAgentSessionPort(sm, settingsReader as never, SessionManager.normalizeModelName, () => 10),
      catalog: { getCatalog: () => catalog },
      settings: { getSettings: () => ({ xagent: xagentSettings }) },
      store,
      notify: {
        onTasksChanged: (parentSessionId, tasks) => tasksChanged.push({ parentSessionId, tasks }),
      },
      returnDebounceMs: 25,
      settleOverrides: { settleMs: 10, verifyMs: 25, busyMaxWaitMs: 200, bgDrainMaxWaitMs: 200 },
    });

    sm.domainEvents.onSessionClosed((id) => xagent?.onParentSessionClosed(id));

    const emitToSession = (sessionId: string, ev: EngineEvent) => {
      (sm as unknown as { onEngineEvent: (id: string, e: EngineEvent) => void }).onEngineEvent(sessionId, ev);
    };

    const watchParentTurnEnd = (parentSessionId: string) =>
      sm!.subscribe(parentSessionId, (ev) => {
        if (ev.type === 'turn.ended') {
          xagent?.onParentTurnEnded(parentSessionId);
        }
      });

    return { sm, xagent, store, tasksChanged, emitToSession, watchParentTurnEnd };
  }

  function makeParentMeta(id: string): SessionMeta {
    return {
      id,
      engine: 'antigravity',
      title: id,
      cwd: state.dir,
      chatMode: 'work',
      modelId: 'gemini-3.8-flash-low',
      permissionMode: 'default',
      planMode: false,
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    };
  }

  it('antigravity xagent 子代理额度耗尽后在 SessionManager 内自动切号并把 2 号槽结果回传给父会话', async () => {
    const { sm: manager, xagent: svc, store, emitToSession, watchParentTurnEnd } = setupHarness();
    const parentId = 'p-agy-1';
    watchParentTurnEnd(parentId);
    const parentPrompts: Array<{ slot: number | undefined; text: string }> = [];

    const parentMeta = makeParentMeta(parentId);
    const parentAdapter: EngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'parent-conv-1' }; },
      async prompt(text) {
        parentPrompts.push({ slot: manager.metaOf(parentId)?.antigravityAccountSlot, text });
        emitToSession(parentId, { type: 'turn.started', turnId: 1 });
        emitToSession(parentId, { type: 'text.delta', turnId: 1, text: 'ack' });
        emitToSession(parentId, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        emitToSession(parentId, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(parentId, {
      meta: parentMeta, adapter: parentAdapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });

    const childAttempts: Array<{ slot: number | undefined; text: string }> = [];
    (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter = vi.fn(
      async (m: SessionMeta) => {
        const assignedSlot = m.antigravityAccountSlot ?? 1;
        return {
          commandsReady: Promise.resolve(),
          async start() {
            return { engineSessionId: `child-conv-slot-${assignedSlot}` };
          },
          async prompt(text: string) {
            childAttempts.push({ slot: assignedSlot, text });
            if (assignedSlot === 1) {
              emitToSession(m.id, { type: 'turn.started', turnId: 1 });
              emitToSession(m.id, { type: 'text.delta', turnId: 1, text: 'slot-1 partial ' });
              emitToSession(m.id, { type: 'error', message: 'Quota exhausted on slot 1', source: 'provider', quotaExhausted: true });
              emitToSession(m.id, { type: 'turn.ended', turnId: 1, stopReason: 'error', durationMs: 10 });
              emitToSession(m.id, { type: 'session.status', status: 'error', detail: 'Quota exhausted on slot 1' });
              return;
            }
            emitToSession(m.id, { type: 'turn.started', turnId: 1 });
            emitToSession(m.id, {
              type: 'tool.upsert',
              turnId: 1,
              toolCallId: 'tool-slot2',
              toolName: 'run_command',
              toolKind: 'execute',
              status: 'completed',
              title: 'echo ok',
              content: { command: 'echo ok', text: 'ok', exitCode: 0 },
            });
            emitToSession(m.id, { type: 'text.delta', turnId: 1, text: 'slot-2 final answer' });
            emitToSession(m.id, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 15 });
            emitToSession(m.id, { type: 'session.status', status: 'idle' });
          },
          async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
        };
      },
    );

    const spawnRes = await svc.handleToolCall(parentId, 'agent_spawn', {
      engine: 'antigravity',
      role: 'worker',
      prompt: 'compute answer across quota failover',
    });
    expect(spawnRes.isError).toBeFalsy();
    const { taskId } = JSON.parse(spawnRes.content[0]!.text!) as { taskId: string };

    await vi.waitFor(() => {
      const task = store.get(taskId);
      expect(task?.status).toBe('completed');
      expect(task?.returnedToParent).toBe(true);
    }, { timeout: 5_000 });

    const task = store.get(taskId)!;
    expect(childAttempts.map((a) => a.slot)).toEqual([1, 2]);
    expect(task.error).toBeUndefined();
    expect(task.resultSummary).toContain('slot-2 final answer');
    expect(parentPrompts.some((p) => p.text.includes('slot-2 final answer'))).toBe(true);
  });

  it('父 Antigravity 切号交接期间不误杀运行中 xagent 子代理，交接完毕后正确把结果回传给新槽位父会话', async () => {
    const { sm: manager, xagent: svc, store, emitToSession, watchParentTurnEnd } = setupHarness();
    const parentId = 'p-agy-handover';
    watchParentTurnEnd(parentId);
    const childGate = deferred<void>();
    const handoverMidGate = deferred<void>();
    const handoverEntered = deferred<void>();
    const parentPromptsOnSlot2: string[] = [];

    const origClose = manager.close.bind(manager);
    let pausedForHandover = false;
    vi.spyOn(manager, 'close').mockImplementation(async (sid: string) => {
      await origClose(sid);
      if (sid === parentId && !pausedForHandover) {
        pausedForHandover = true;
        handoverEntered.resolve();
        await handoverMidGate.promise;
      }
    });

    const parentMeta = makeParentMeta(parentId);
    const parentSlot1: EngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'p-conv-slot1' }; },
      async prompt() {
        emitToSession(parentId, { type: 'turn.started', turnId: 1 });
        emitToSession(parentId, { type: 'error', message: 'Parent quota exhausted', source: 'provider', quotaExhausted: true });
        emitToSession(parentId, { type: 'turn.ended', turnId: 1, stopReason: 'error', durationMs: 5 });
        emitToSession(parentId, { type: 'session.status', status: 'error', detail: 'Parent quota exhausted' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    let parentSlot2Turn = 1;
    const parentSlot2: EngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'p-conv-slot2' }; },
      async prompt(text: string) {
        parentSlot2Turn += 1;
        const turnId = parentSlot2Turn;
        parentPromptsOnSlot2.push(text);
        emitToSession(parentId, { type: 'turn.started', turnId });
        emitToSession(parentId, { type: 'text.delta', turnId, text: 'parent resumed' });
        emitToSession(parentId, { type: 'turn.ended', turnId, stopReason: 'end_turn', durationMs: 5 });
        emitToSession(parentId, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(parentId, {
      meta: parentMeta, adapter: parentSlot1, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });

    let childCancelCount = 0;
    (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter = vi.fn(
      async (m: SessionMeta) => {
        if (m.id === parentId) return parentSlot2;
        return {
          commandsReady: Promise.resolve(),
          async start() { return { engineSessionId: 'child-conv-1' }; },
          async prompt() {
            emitToSession(m.id, { type: 'turn.started', turnId: 1 });
            await childGate.promise;
            emitToSession(m.id, { type: 'text.delta', turnId: 1, text: 'survived parent handover' });
            emitToSession(m.id, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 10 });
            emitToSession(m.id, { type: 'session.status', status: 'idle' });
          },
          async cancel() {
            childCancelCount += 1;
          },
          async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
        };
      },
    );

    const spawnRes = await svc.handleToolCall(parentId, 'agent_spawn', {
      engine: 'antigravity',
      role: 'researcher',
      prompt: 'keep working while parent switches accounts',
    });
    expect(spawnRes.isError).toBeFalsy();
    const { taskId, childSessionId } = JSON.parse(spawnRes.content[0]!.text!) as {
      taskId: string;
      childSessionId?: string;
    };
    const taskRecord = store.get(taskId)!;
    const derivedId = childSessionId ?? taskRecord.childSessionId!;

    // 触发父会话 Turn 1（立即报 quotaExhausted 并进入 handoverAntigravityAccount）
    const parentPromptDone = manager.prompt(parentId, 'original parent prompt');
    await handoverEntered.promise;

    // 此时父会话正处于 handover 内部 close() 后的 transient 'closed' 窗口
    expect(manager.metaOf(parentId)?.status).toBe('closed');
    expect(manager.pendingAccountRecovery(parentId)).toBeDefined();
    expect(childCancelCount).toBe(0);
    expect(manager.metaOf(derivedId)?.status).not.toBe('closed');
    expect(
      manager.injectHostEvent(parentId, {
        type: 'background.task.upsert',
        task: {
          id: 'xagent:during-handover',
          engine: 'antigravity',
          kind: 'subagent',
          status: 'running',
          title: 'handover survivor',
          startedAt: 1,
          updatedAt: 2,
          cancellable: false,
          tracking: 'live',
          source: 'derived',
        },
      }),
    ).toBe(true);

    // 在父会话交接尚未完成、仍处于 closed 窗口时，让子代理直接完成！
    // ReturnScheduler 必须将其判定为暂忙（defer），绝不能因为 status === 'closed' 而放弃回传或报 parent_closed。
    childGate.resolve();
    await vi.waitFor(() => {
      expect(store.get(taskId)?.status).toBe('completed');
    }, { timeout: 5_000 });
    expect(store.get(taskId)?.returnedToParent).toBeFalsy();

    // 放行父会话切换到 2 号槽并续跑原回合
    handoverMidGate.resolve();
    await parentPromptDone;

    await vi.waitFor(() => {
      expect(store.get(taskId)?.returnedToParent).toBe(true);
    }, { timeout: 5_000 });

    expect(manager.metaOf(parentId)?.antigravityAccountSlot).toBe(2);
    expect(childCancelCount).toBe(0);
    expect(parentPromptsOnSlot2.some((t) => t.includes('survived parent handover'))).toBe(true);
  });

  it('subagentTranscriptFile 在槽位切换后仍可通过 resolveDerivedSubagentSessionFile / readTaskSubagentTranscriptFile 定位并读取旧槽转录', async () => {
    const childId = 'c3d4e5f6-7890-4abc-9def-222222222222';
    const slot2Dir = join(
      state.dir,
      'antigravity',
      'accounts',
      'slot-2',
      'home',
      '.gemini',
      'antigravity-cli',
      'brain',
      childId,
      '.system_generated',
      'logs',
    );
    mkdirSync(slot2Dir, { recursive: true });
    const slot2File = join(slot2Dir, 'transcript_full.jsonl');
    writeFileSync(
      slot2File,
      JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'native child output slot2' }) + '\n',
    );

    const switchedMeta = { engine: 'antigravity' as const, cwd: '/repo', antigravityAccountSlot: 3 };
    const resolved = resolveDerivedSubagentSessionFile({
      meta: switchedMeta,
      userDataDir: state.dir,
      primarySessionFile: undefined,
      agentId: childId,
    });
    expect(resolved).toBe(slot2File);

    const loaded = await readTaskSubagentTranscriptFile({
      meta: switchedMeta,
      userDataDir: state.dir,
      agentId: childId,
      fileToRead: undefined,
      fromByte: 0,
      seqBase: 0,
    });
    expect(loaded?.sessionFile).toBe(slot2File);
    expect(loaded?.result.unavailable).toBeUndefined();
    expect(loaded?.result.entries.map((e) => e.text)).toContain('native child output slot2');
  });

  it('并发派发多个 Antigravity XAgent 子代理时避开忙碌父槽位并分摊到不同健康账号槽', async () => {
    const { sm: manager, xagent: svc, store, emitToSession, watchParentTurnEnd } = setupHarness();
    const parentId = 'p-agy-bal';
    watchParentTurnEnd(parentId);
    const parentMeta: SessionMeta = {
      ...makeParentMeta(parentId),
      antigravityAccountSlot: 1,
      status: 'running',
    };
    const parentAdapter: EngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'parent-bal-conv' }; },
      async prompt() {
        emitToSession(parentId, { type: 'turn.started', turnId: 1 });
        emitToSession(parentId, { type: 'text.delta', turnId: 1, text: 'parent ack' });
        emitToSession(parentId, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        emitToSession(parentId, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(parentId, {
      meta: parentMeta, adapter: parentAdapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });

    const childSlots: number[] = [];
    (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter = vi.fn(
      async (m: SessionMeta) => {
        const assignedSlot = m.antigravityAccountSlot ?? 1;
        childSlots.push(assignedSlot);
        return {
          commandsReady: Promise.resolve(),
          async start() { return { engineSessionId: `bal-child-${assignedSlot}` }; },
          async prompt() {
            emitToSession(m.id, { type: 'turn.started', turnId: 1 });
            emitToSession(m.id, { type: 'text.delta', turnId: 1, text: `done-on-slot-${assignedSlot}` });
            emitToSession(m.id, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 10 });
            emitToSession(m.id, { type: 'session.status', status: 'idle' });
          },
          async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
        };
      },
    );

    const [r1, r2] = await Promise.all([
      svc.handleToolCall(parentId, 'agent_spawn', { engine: 'antigravity', role: 'worker-1', prompt: 'part 1' }),
      svc.handleToolCall(parentId, 'agent_spawn', { engine: 'antigravity', role: 'worker-2', prompt: 'part 2' }),
    ]);
    expect(r1.isError).toBeFalsy();
    expect(r2.isError).toBeFalsy();
    const t1 = (JSON.parse(r1.content[0]!.text!) as { taskId: string }).taskId;
    const t2 = (JSON.parse(r2.content[0]!.text!) as { taskId: string }).taskId;

    await vi.waitFor(() => {
      expect(store.get(t1)?.status).toBe('completed');
      expect(store.get(t2)?.status).toBe('completed');
    }, { timeout: 5_000 });

    // 父会话占着槽 1 正在运行，两个并发 XAgent 子代理应自动避开槽 1 并分摊到两个不同备用槽（如槽 2、槽 3）
    expect(childSlots).toHaveLength(2);
    expect(childSlots).not.toContain(1);
    expect(new Set(childSlots).size).toBe(2);
  });

  it('关闭 antigravityAutoSwitch 时 XAgent 子代理严格继承父槽位而不触发均衡分槽', async () => {
    const { sm: manager, xagent: svc, store, emitToSession } = setupHarness({ autoSwitch: false });
    const parentId = 'p-agy-inherit';
    const parentMeta: SessionMeta = {
      ...makeParentMeta(parentId),
      antigravityAccountSlot: 2,
      status: 'running',
    };
    const parentAdapter: EngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'parent-inh-conv' }; },
      async prompt() {},
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(parentId, {
      meta: parentMeta, adapter: parentAdapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });

    const childSlots: number[] = [];
    (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter = vi.fn(
      async (m: SessionMeta) => {
        const assignedSlot = m.antigravityAccountSlot ?? 1;
        childSlots.push(assignedSlot);
        return {
          commandsReady: Promise.resolve(),
          async start() { return { engineSessionId: `inh-child-${assignedSlot}` }; },
          async prompt() {
            emitToSession(m.id, { type: 'turn.started', turnId: 1 });
            emitToSession(m.id, { type: 'text.delta', turnId: 1, text: 'inherited-ok' });
            emitToSession(m.id, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
            emitToSession(m.id, { type: 'session.status', status: 'idle' });
          },
          async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
        };
      },
    );

    const res = await svc.handleToolCall(parentId, 'agent_spawn', {
      engine: 'antigravity',
      role: 'worker-inherit',
      prompt: 'stay on slot 2',
    });
    expect(res.isError).toBeFalsy();
    const { taskId } = JSON.parse(res.content[0]!.text!) as { taskId: string };
    await vi.waitFor(() => expect(store.get(taskId)?.status).toBe('completed'), { timeout: 5_000 });
    expect(childSlots).toEqual([2]);
  });

  async function runRealAdapterThirdPartyFailover(cliPath: string) {
    const { sm: manager, xagent: svc, store, emitToSession, watchParentTurnEnd } = setupHarness({ cliPath });
    const parentId = 'p-agy-3p-real';
    watchParentTurnEnd(parentId);

    const parentMeta: SessionMeta = {
      ...makeParentMeta(parentId),
      antigravityAccountSlot: 1,
    };
    const parentPrompts: string[] = [];
    const parentAdapter: EngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'parent-3p-conv' }; },
      async prompt(text: string) {
        parentPrompts.push(text);
        emitToSession(parentId, { type: 'turn.started', turnId: 1 });
        emitToSession(parentId, { type: 'text.delta', turnId: 1, text: 'parent ack' });
        emitToSession(parentId, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        emitToSession(parentId, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(parentId, {
      meta: parentMeta, adapter: parentAdapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });

    const beforeSpawnMs = Date.now();
    const childSlotsSeen: number[] = [];
    const slot1QuotaErrors: Array<{ code?: string; quotaExhausted?: boolean; message: string }> = [];
    (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter = vi.fn(
      async (m: SessionMeta) => {
        const assignedSlot = m.antigravityAccountSlot ?? 1;
        childSlotsSeen.push(assignedSlot);
        const agentDir = mkdtempSync(join(state.dir, `fake-3p-slot-${assignedSlot}-`));
        const logPath = join(agentDir, 'requests.jsonl');
        const script = join(agentDir, 'agent.cjs');
        const promptHandler = assignedSlot === 1
          ? `
            update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read', title: 'read diff', status: 'completed' });
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h56m47s.\\n' } });
            result(message.id, { stopReason: 'end_turn' });
          `
          : `
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slot-2 thirdParty review complete' } });
            result(message.id, { stopReason: 'end_turn' });
          `;
        writeFileSync(script, fakeAgentSource(logPath, { promptHandler }));
        return new AntigravityAdapter(
          {
            cwd: m.cwd,
            modelId: m.modelId,
            effort: m.effort,
            permissionMode: m.permissionMode,
            accountSlot: assignedSlot,
            probeVersion: () => '1.5.18',
            resolveSpawn: () => ({ command: process.execPath, args: [script], label: 'fake agy', installType: 'native' }),
            quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
            protocolProfile: resolveProtocolProfile(ANTIGRAVITY_PLUGIN.protocolProfile),
          },
          (event) => {
            if (assignedSlot === 1 && event.type === 'error' && event.quotaExhausted) {
              slot1QuotaErrors.push({ code: event.code, quotaExhausted: event.quotaExhausted, message: event.message });
            }
            emitToSession(m.id, event);
          },
        );
      },
    );

    const spawnRes = await svc.handleToolCall(parentId, 'agent_spawn', {
      engine: 'antigravity',
      model: 'claude-opus-5-5',
      role: 'reviewer',
      prompt: 'review changes on thirdParty model',
    });
    expect(spawnRes.isError).toBeFalsy();
    const { taskId } = JSON.parse(spawnRes.content[0]!.text!) as { taskId: string };

    await vi.waitFor(() => {
      const task = store.get(taskId);
      expect(task?.status).toBe('completed');
      expect(task?.returnedToParent).toBe(true);
    }, { timeout: 15_000 });

    const task = store.get(taskId)!;
    const slot1Snap = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath })
      .snapshot()
      .accounts.find((a) => a.slot === 1);
    expect(slot1QuotaErrors).toEqual([
      expect.objectContaining({ code: 'antigravity-quota-exhausted', quotaExhausted: true }),
    ]);
    expect(slot1QuotaErrors[0]!.message).toContain('Third-party quota reached');
    expect(slot1Snap?.cooldowns?.gemini).toBeUndefined();
    expect(childSlotsSeen.length).toBeGreaterThanOrEqual(2);
    expect(childSlotsSeen[0]).toBe(1);
    expect(childSlotsSeen[1]).not.toBe(1);
    expect(task.error).toBeUndefined();
    expect(task.resultSummary).toContain('slot-2 thirdParty review complete');
    expect(task.resultSummary).not.toContain('Third-party quota reached');
    expect(parentPrompts.some((p) => p.includes('slot-2 thirdParty review complete'))).toBe(true);
    expect(parentPrompts.some((p) => p.includes('Third-party quota reached'))).toBe(false);
    return { beforeSpawnMs, slot1Snap };
  }

  it('真实 AntigravityAdapter 遇到 Third-party quota reached（end_turn 伪装）时触发 XAgent 自动切号并回传 2 号槽结果', async () => {
    const { slot1Snap } = await runRealAdapterThirdPartyFailover(usageCliPath);
    expect(slot1Snap?.cooldowns?.thirdParty).toBe(Date.parse('2030-01-01T00:00:00Z'));
  });

  it('agy /usage 仍返回 1 号槽 thirdParty 100% 可用时，凭 Third-party quota reached 的 Resets in 4h56m47s 钉住冷却并切换 2 号槽', async () => {
    const staleAvailableCli = writeUsageStub(state.dir, { alwaysAvailable: true });
    const { beforeSpawnMs, slot1Snap } = await runRealAdapterThirdPartyFailover(staleAvailableCli);
    const expectedResetDeltaMs = ((4 * 60 + 56) * 60 + 47) * 1000;
    expect(slot1Snap?.cooldowns?.thirdParty).toBeGreaterThanOrEqual(beforeSpawnMs + expectedResetDeltaMs - 5_000);
    expect(slot1Snap?.cooldowns?.thirdParty).toBeLessThanOrEqual(Date.now() + expectedResetDeltaMs + 5_000);
  });

  it('普通 Antigravity 父会话收到 XAgent 自动回传后命中额度耗尽，必须自动切号并续跑（不被误判为 Cron 无人值守）', async () => {
    const { sm: manager, xagent: svc, store, emitToSession, watchParentTurnEnd } = setupHarness();
    const parentId = 'p-agy-return-failover';
    watchParentTurnEnd(parentId);

    const parentSlotPrompts: Array<{ slot: number; text: string }> = [];
    const makeParentAdapter = (slot: number): EngineAdapter => ({
      commandsReady: Promise.resolve(),
      async start() {
        return { engineSessionId: `parent-conv-slot-${slot}` };
      },
      async prompt(text: string) {
        parentSlotPrompts.push({ slot, text });
        if (slot === 1) {
          emitToSession(parentId, { type: 'turn.started', turnId: 1 });
          emitToSession(parentId, {
            type: 'error',
            turnId: 1,
            source: 'provider',
            code: 'antigravity-quota-exhausted',
            quotaExhausted: true,
            message: 'Antigravity quota is exhausted: ⚠ Individual quota reached. Resets in 3h16m31s.',
          });
          emitToSession(parentId, { type: 'turn.ended', turnId: 1, stopReason: 'error', quotaExhausted: true, durationMs: 10 });
          emitToSession(parentId, { type: 'session.status', status: 'error', detail: 'quota exhausted' });
          return;
        }
        emitToSession(parentId, { type: 'turn.started', turnId: 2 });
        emitToSession(parentId, { type: 'text.delta', turnId: 2, text: 'parent resumed on slot 2' });
        emitToSession(parentId, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn', durationMs: 12 });
        emitToSession(parentId, { type: 'session.status', status: 'idle' });
      },
      async cancel() {},
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      async dispose() {},
    });

    const parentMeta: SessionMeta = {
      ...makeParentMeta(parentId),
      antigravityAccountSlot: 1,
      engineSessionId: 'parent-conv-slot-1',
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(parentId, {
      meta: parentMeta,
      adapter: makeParentAdapter(1),
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });

    (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter = vi.fn(
      async (m: SessionMeta) => {
        if (m.id === parentId) {
          return makeParentAdapter(m.antigravityAccountSlot ?? 1);
        }
        return {
          commandsReady: Promise.resolve(),
          async start() {
            return { engineSessionId: `child-conv-${m.id}` };
          },
          async prompt() {
            emitToSession(m.id, { type: 'turn.started', turnId: 1 });
            emitToSession(m.id, { type: 'text.delta', turnId: 1, text: 'kimi review verdict: APPROVE' });
            emitToSession(m.id, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 8 });
            emitToSession(m.id, { type: 'session.status', status: 'idle' });
          },
          async cancel() {},
          async setModel() {},
          async setMode() {},
          async setPlanMode() {},
          answerPermission() {},
          async dispose() {},
        };
      },
    );

    const spawnRes = await svc.handleToolCall(parentId, 'agent_spawn', {
      engine: 'antigravity',
      role: 'reviewer',
      prompt: 'audit design',
    });
    expect(spawnRes.isError).toBeFalsy();
    const { taskId } = JSON.parse(spawnRes.content[0]!.text!) as { taskId: string };

    await vi.waitFor(() => {
      const task = store.get(taskId);
      expect(task?.status).toBe('completed');
      expect(task?.returnedToParent).toBe(true);
      expect(manager.metaOf(parentId)?.antigravityAccountSlot).toBe(2);
      expect(parentSlotPrompts.some((p) => p.slot === 2)).toBe(true);
    }, { timeout: 15_000 });

    expect(parentSlotPrompts[0]?.slot).toBe(1);
    expect(parentSlotPrompts[0]?.text).toContain('kimi review verdict: APPROVE');
    expect(parentSlotPrompts[1]?.slot).toBe(2);
    expect(manager.metaOf(parentId)?.status).toBe('idle');
  }, 60_000);
});
