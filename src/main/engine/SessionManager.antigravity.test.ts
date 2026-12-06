import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineEventEnvelope, SessionMeta } from '@shared/types';

import { antigravityAccountPool, disposeAntigravityAccountPool } from '../providers/antigravity/accountPool';
import {
  antigravityCatalogKeyForSlot,
  forgetAntigravityCatalog,
  rememberAntigravityCatalog,
} from './antigravity/antigravityCatalog';
import {
  antigravityPoolViews,
  createTestLiveSession,
  createTestSessionManager,
  hookMethod,
  makeFakeEngineAdapter,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { AntigravityAdapterOptions } from './antigravity/AntigravityAdapter';
import { createAntigravityHarness } from './antigravity/fixtures/fakeAgent';
import type { EngineAdapter, FacetedEngineAdapter } from './EngineAdapter';
import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const oldGeminiHome = process.env.GEMINI_HOME;
let manager: SessionManager | undefined;

beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-agy-account-'));
  mkdirSync(join(state.dir, 'logs'), { recursive: true });
  process.env.GEMINI_HOME = '';
  const source = `
const fs = require('node:fs');
const file = ${JSON.stringify(join(state.dir, 'usage-home.jsonl'))};
const fraction = process.env.GEMINI_HOME ? 1 : 0;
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
  { name: 'Gemini 4 Argon', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: '2030-01-01T00:00:00Z' },
  ] },
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
  writeFileSync(join(state.dir, 'usage.cjs'), source);
  // 备用槽现在要求“已登录才能选”：给交接/选槽用例预置占位凭据，避免被门禁挡在初始化。
  for (const slot of [2, 3, 4]) {
    const dir = join(state.dir, 'antigravity', 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'antigravity-oauth-token'), '{}');
  }
});

afterEach(async () => {
  await manager?.disposeAll();
  manager = undefined;
  await disposeAntigravityAccountPool();
  if (oldGeminiHome === undefined) delete process.env.GEMINI_HOME;
  else process.env.GEMINI_HOME = oldGeminiHome;
  vi.restoreAllMocks();
  rmSync(state.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function meta(id = 's1'): SessionMeta {
  return {
    id,
    engine: 'antigravity',
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'gemini-3.8-flash-low',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
}

let antigravityCliPathOverride: string | undefined;

function settings() {
  return {
    workspaces: [], notifications: {}, errorRetry: { enabled: false },
    browserUse: { enabled: false }, computerUse: false, mcpManager: false, mcpServers: [], engineDefaults: {},
    antigravityAutoSwitch: true, antigravityCliPath: antigravityCliPathOverride ?? join(state.dir, 'usage.cjs'),
  };
}

function managerWithSettings(): SessionManager {
  return new SessionManager(
    { get: settings } as never,
    {} as never, {} as never, {} as never, {} as never, {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function fakeMeta(id: string): SessionMeta {
  return meta(id);
}

describe('SessionManager · Antigravity 账号交接', () => {
  it('真实失败 + 同 HOME /usage → 新 conversationId + 原会话续跑，且不碰后续账号', async () => {
    writeFileSync(
      join(state.dir, 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      JSON.stringify({ id_token_email: 'slot2@example.com' }),
    );
    manager = managerWithSettings();
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    const id = 's1';
    const emit = (event: EngineEvent): void => {
      (manager as unknown as { onEngineEvent: (sessionId: string, event: EngineEvent) => void }).onEngineEvent(id, event);
    };
    const first: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conversation-1' }; },
      async prompt() {
        emit({ type: 'error', turnId: 1, source: 'provider', message: 'RESOURCE_EXHAUSTED', code: 'antigravity-quota-exhausted', quotaExhausted: true });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'error', quotaExhausted: true });
      },
      async cancel() {},
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      async dispose() {},
    };
    const secondPrompt = vi.fn(async (_text: string, _attachments?: string[], _effort?: string): Promise<void> => undefined);
    const second: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conversation-2' }; },
      prompt: secondPrompt,
      async cancel() {},
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
      meta: fakeMeta(id), adapter: first, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });
    const build = manager as unknown as { buildAdapter: () => Promise<EngineAdapter> };
    vi.spyOn(build, 'buildAdapter').mockResolvedValue(second);

    await manager.prompt(id, '继续完成这个任务', undefined, 'low', 'user-1');
    await (manager as unknown as { agyRecovery: { pending: (sessionId: string) => Promise<void> | undefined } }).agyRecovery.pending(id);

    const current = manager.list().find((item) => item.id === id);
    expect(current?.antigravityAccountSlot).toBe(2);
    expect(current?.engineSessionId).toBe('conversation-2');
    expect(pool.activeSlot).toBe(2);
    expect(secondPrompt).toHaveBeenCalledOnce();
    expect(secondPrompt.mock.calls[0]?.[0]).toContain('继续完成这个任务');
    expect(manager.getMessages(id).filter((message) => message.kind === 'user' && message.text === '继续完成这个任务')).toHaveLength(1);
    await vi.waitFor(() => {
      expect(
        manager!
          .getMessages(id)
          .some((message) => message.kind === 'system' && message.text.includes('#2 (slot2@example.com)')),
      ).toBe(true);
    });
    const delivered = secondPrompt.mock.calls[0]?.[0] ?? '';
    expect(delivered.match(/继续完成这个任务/g)).toHaveLength(1);

    const calls = readFileSync(join(state.dir, 'usage-home.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { home: string; args: string[] });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.home).toBe('');
    expect(calls[1]?.home).toBe(join(state.dir, 'antigravity', 'accounts', 'slot-2', 'home', '.gemini'));
    expect(calls.every((call) => call.args.includes('/usage'))).toBe(true);
    expect(calls.every((call) => !call.args.includes('slot-3'))).toBe(true);
  }, 60_000);

  it('二次交接替换未消费种子，不叠加两份完整历史', async () => {
    antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    manager = managerWithSettings();
    const id = 's1';
    const adapter: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conversation-1' }; },
      async prompt() {},
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(id, { meta: fakeMeta(id), adapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 });
    await manager.prompt(id, 'original task', undefined, undefined, 'user-1');
    const handover = manager as unknown as { handoverAntigravityAccount: (sessionId: string, slot: number, replayOriginal: boolean) => Promise<void> };
    await handover.handoverAntigravityAccount(id, 2, false);
    const firstSeed = manager.list().find((item) => item.id === id)?.contextSeed ?? '';
    expect(firstSeed).toContain('original task');
    await handover.handoverAntigravityAccount(id, 3, false);
    expect(manager.list().find((item) => item.id === id)?.contextSeed).toBe(firstSeed);
  });

  it('被拒绝的 steer 不改写恢复原文', async () => {
    antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    manager = managerWithSettings();
    const id = 's1';
    const adapter: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conversation-1' }; },
      async prompt() {},
      async steer() { return false; },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(id, { meta: fakeMeta(id), adapter, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0 });
    await manager.prompt(id, 'original task');
    await expect(manager.steer(id, 'rejected steer', undefined, 'm1')).resolves.toBe(false);
    const recovery = (manager as unknown as { agyRecovery: { attempts: Map<string, { text: string }> } }).agyRecovery;
    expect(recovery.attempts.get(id)?.text).toBe('original task');
  });

  it('构造器固定账号槽位，隔离 ACP 参数与目录缓存身份', async () => {
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    manager = managerWithSettings();
    const firstMeta = fakeMeta('s1');
    const first = await (manager as unknown as { buildAdapter: (meta: SessionMeta) => Promise<EngineAdapter> }).buildAdapter(firstMeta);
    expect(firstMeta.antigravityAccountSlot).toBe(1);
    const firstOpts = (first as unknown as { opts: AntigravityAdapterOptions }).opts;
    expect(firstOpts.acpArgs).toEqual(['acp']);
    expect(firstOpts.env).toBeUndefined();
    pool.setActiveSlot(2);

    const secondMeta = fakeMeta('s2');
    const second = await (manager as unknown as { buildAdapter: (meta: SessionMeta) => Promise<EngineAdapter> }).buildAdapter(secondMeta);
    const secondOpts = (second as unknown as { opts: AntigravityAdapterOptions }).opts;
    expect(secondMeta.antigravityAccountSlot).toBe(2);
    expect(secondOpts.acpArgs).toContain('--gemini-dir');
    expect(secondOpts.acpArgs).toContain('--app-data-dir');
    expect(secondOpts.env?.HOME).toBe(join(state.dir, 'antigravity', 'accounts', 'slot-2', 'home'));
    expect(secondOpts.env?.GEMINI_HOME).not.toBe(firstOpts.env?.GEMINI_HOME);
    await first?.dispose();
    await second?.dispose();
  });

  it('历史 ACP shell：仅误判形态降级+去重，真子代理与跨引擎历史保留，二次加载幂等', async () => {
    manager = managerWithSettings();
    const id = 'history';
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
      meta: fakeMeta(id),
      adapter: { dispose: async () => undefined },
      adapterLastUsedAt: Date.now(),
      bgAlive: 0,
      bgPending: 0,
    });
    const output = 'Command exited with code 0.\n\nCommand output:\nsrc/main/engine/kimi/KimiKapAdapter.ts';
    const command = 'cd /home/user/ai-agent/cyberslots && grep -rln "subagent" src/main/engine/kimi*';
    const foreignCommand = 'grep -rln subagent src/other';
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify([
      {
        kind: 'tool_call', id: 'shell', toolCallId: 'shell', turnId: 1,
        title: command, toolName: command, toolKind: 'task', status: 'completed',
        content: { command, text: `${output}\n${output}`, exitCode: 0 }, createdAt: 2,
      },
      {
        kind: 'tool_call', id: 'agent', toolCallId: 'agent', turnId: 1,
        title: 'Delegate', toolName: 'delegate', toolKind: 'task', status: 'completed',
        content: { command: 'delegate', subagent: { agentType: 'explore' }, taskPrompt: 'inspect', text: 'done' }, createdAt: 3,
      },
      {
        kind: 'tool_call', id: 'foreign', toolCallId: 'foreign', turnId: 1,
        title: 'Bash', toolName: 'Bash', toolKind: 'task', status: 'completed',
        content: { command: foreignCommand, text: `${output}\n${output}` }, createdAt: 4,
      },
    ]));
    const out = manager.getMessages(id);
    expect(out[0]).toMatchObject({ toolKind: 'execute', content: { command, text: output, exitCode: 0 } });
    expect(out[1]).toMatchObject({
      toolKind: 'task',
      content: { command: 'delegate', taskPrompt: 'inspect', text: 'done' },
    });
    expect(out[2]).toMatchObject({ toolKind: 'task', content: { command: foreignCommand, text: `${output}\n${output}` } });
    // 淘汰内存后从盘重读并再跑一遍收敛：结果必须逐字不变（幂等，不二次破坏真实历史）。
    const store = (manager as unknown as { messageStore: { evict: (sessionId: string) => Promise<void> } }).messageStore;
    await store.evict(id);
    expect(manager.getMessages(id)).toEqual(out);
  });

  it('支持动态新增账号槽位（slot 5）绑定隔离 HOME 与会话交接', async () => {
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.addSlot();
    const slot5CredDir = join(state.dir, 'antigravity', 'accounts', 'slot-5', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(slot5CredDir, { recursive: true });
    writeFileSync(join(slot5CredDir, 'antigravity-oauth-token'), JSON.stringify({ access_token: 'FAKE_TOKEN_SLOT5' }));
    pool.setActiveSlot(5);
    manager = managerWithSettings();
    const meta = fakeMeta('s-slot5');
    const adapter = await (manager as unknown as { buildAdapter: (m: SessionMeta) => Promise<EngineAdapter> }).buildAdapter(meta);
    expect(meta.antigravityAccountSlot).toBe(5);
    const opts = (adapter as unknown as { opts: AntigravityAdapterOptions }).opts;
    expect(opts.env?.HOME).toBe(join(state.dir, 'antigravity', 'accounts', 'slot-5', 'home'));
    await adapter.dispose();
  });

  it('handover 期间 close 不触发 onSessionClosed、保留宿主任务，并允许在 closed 交接窗口 injectHostEvent', async () => {
    antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    manager = managerWithSettings();
    const id = 's-handover-host';
    const closedEvents: string[] = [];
    const emitted: EngineEvent[] = [];
    manager.domainEvents.onSessionClosed((sid) => closedEvents.push(sid));
    manager.subscribe(id, (ev) => {
      emitted.push(ev);
    });

    let injectDuringClosedHandover: boolean | undefined;
    let statusDuringClosedHandover: string | undefined;
    const origClose = manager.close.bind(manager);
    vi.spyOn(manager, 'close').mockImplementation(async (sid: string) => {
      await origClose(sid);
      if (sid === id && injectDuringClosedHandover === undefined) {
        statusDuringClosedHandover = manager!.metaOf(id)?.status;
        // handover 调用 close(id) 完成后 status 已是 'closed'，但 isHandovering 为 true；此时仍应允许注入宿主任务进度。
        injectDuringClosedHandover = manager!.injectHostEvent(id, {
          type: 'background.task.upsert',
          task: {
            id: 'xagent:task-1',
            engine: 'antigravity',
            kind: 'subagent',
            status: 'running',
            title: 'child worker (during handover)',
            startedAt: 1,
            updatedAt: 2,
            cancellable: false,
            tracking: 'live',
            source: 'derived',
          },
        });
      }
    });
    const emitToSession = (ev: EngineEvent) => {
      sessionManagerSeam(manager!).onEngineEvent(id, ev);
    };
    const first: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-1' }; },
      async prompt() {
        emitToSession({ type: 'turn.started', turnId: 1 });
        emitToSession({ type: 'error', source: 'provider', message: 'Quota exhausted', code: 'quota-exhausted', quotaExhausted: true });
        emitToSession({ type: 'turn.ended', turnId: 1, stopReason: 'error', durationMs: 5 });
        emitToSession({ type: 'session.status', status: 'error', detail: 'Quota exhausted' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    const second: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-2' }; },
      async prompt() {
        emitToSession({ type: 'turn.started', turnId: 1 });
        emitToSession({ type: 'text.delta', turnId: 1, text: 'resumed on slot 2' });
        emitToSession({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        emitToSession({ type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
      meta: fakeMeta(id), adapter: first, adapterLastUsedAt: Date.now(), bgAlive: 0, bgPending: 0,
    });
    vi.spyOn(manager as unknown as { buildAdapter: () => Promise<EngineAdapter> }, 'buildAdapter').mockResolvedValue(second);

    // 预埋一条宿主 xagent 任务和一条引擎后台命令
    expect(
      manager.injectHostEvent(id, {
        type: 'background.task.upsert',
        task: {
          id: 'xagent:task-1',
          engine: 'antigravity',
          kind: 'subagent',
          status: 'running',
          title: 'child worker',
          startedAt: 1,
          updatedAt: 1,
          cancellable: false,
          tracking: 'live',
          source: 'derived',
        },
      }),
    ).toBe(true);
    emitToSession({
      type: 'background.task.upsert',
      task: {
        id: 'engine:cmd-1',
        engine: 'antigravity',
        kind: 'shell',
        status: 'running',
        title: 'sleep 10',
        startedAt: 1,
        updatedAt: 1,
        cancellable: true,
        tracking: 'live',
        source: 'engine',
      },
    });
    await manager.prompt(id, 'do work');
    const pendingRecovery = manager.pendingAccountRecovery(id);
    if (pendingRecovery) await pendingRecovery;

    // handover 期间未误关子代理通道，宿主任务完整保留而引擎命令已随进程重置
    expect(statusDuringClosedHandover).toBe('closed');
    expect(injectDuringClosedHandover).toBe(true);
    expect(closedEvents).toEqual([]);
    expect(emitted.some((e) => e.type === 'session.status' && e.status === 'closed')).toBe(false);
    expect(manager.backgroundTasksSnapshot(id)?.tasks.map((t) => ({ id: t.id, title: t.title }))).toEqual([
      { id: 'xagent:task-1', title: 'child worker (during handover)' },
    ]);

    // 显式关闭会话（非 handover）：必须触发 onSessionClosed，清台账并拒绝后续 injectHostEvent
    await manager.close(id);
    expect(closedEvents).toEqual([id]);
    expect(manager.backgroundTasksSnapshot(id)?.tasks ?? []).toEqual([]);
    expect(
      manager.injectHostEvent(id, {
        type: 'background.task.upsert',
        task: {
          id: 'xagent:late',
          engine: 'antigravity',
          kind: 'subagent',
          status: 'running',
          title: 'late',
          startedAt: 2,
          updatedAt: 2,
          cancellable: false,
          tracking: 'live',
          source: 'derived',
        },
      }),
    ).toBe(false);
  });

  it('已移除账号槽位在移除事件与冷启动时自动迁移到可用 Pro 槽，并携带本地上下文续聊且不重建已删槽位目录', async () => {
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.addSlot(); // slot 5
    const slot5CredDir = join(state.dir, 'antigravity', 'accounts', 'slot-5', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(slot5CredDir, { recursive: true });
    writeFileSync(join(slot5CredDir, 'antigravity-oauth-token'), '{}');

    manager = managerWithSettings();
    const id = 's-removed-slot5';
    const liveMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-4-hydrogen',
      effort: 'xhigh',
      antigravityAccountSlot: 5,
      engineSessionId: 'conv-on-slot-5',
      status: 'closed',
    };
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify([
      { kind: 'user', id: 'u-1', turnId: 1, text: '先前的架构讨论', createdAt: 1 },
      { kind: 'text', id: 'a-1', turnId: 1, text: '上一轮结论', createdAt: 2 },
    ]));
    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(liveMeta));

    // 1) 运行时移除槽 5：自动迁移并清除失效的 engineSessionId、种入历史种子，且不重建 slot-5
    await pool.removeSlot(5);
    await vi.waitFor(() => {
      const m = manager!.metaOf(id);
      expect(m?.antigravityAccountSlot).toBeDefined();
      expect(m?.antigravityAccountSlot).not.toBe(5);
      expect(m?.engineSessionId).toBeUndefined();
      expect(m?.contextSeed).toContain('先前的架构讨论');
    });
    expect(existsSync(join(state.dir, 'antigravity', 'accounts', 'slot-5'))).toBe(false);

    // 2) 冷启动读入仍指向已删槽 5 的 sessions.json：同样自动迁离并种子交接
    await manager.disposeAll();
    const sidCold = 's-cold-slot5';
    writeFileSync(join(state.dir, 'sessions.json'), JSON.stringify([
      {
        ...fakeMeta(sidCold),
        modelId: 'gemini-4-hydrogen',
        antigravityAccountSlot: 5,
        engineSessionId: 'dead-conv',
        status: 'closed',
      },
    ]));
    writeFileSync(join(state.dir, 'messages', `${sidCold}.json`), JSON.stringify([
      { kind: 'user', id: 'u-cold', turnId: 1, text: '冷启动待恢复任务', createdAt: 1 },
    ]));
    manager = managerWithSettings();
    await vi.waitFor(() => {
      const m = manager!.metaOf(sidCold);
      expect(m?.antigravityAccountSlot).toBeDefined();
      expect(m?.antigravityAccountSlot).not.toBe(5);
      expect(m?.engineSessionId).toBeUndefined();
      expect(m?.contextSeed).toContain('冷启动待恢复任务');
    });
    expect(existsSync(join(state.dir, 'antigravity', 'accounts', 'slot-5'))).toBe(false);
  });

  it('Pro 掉级在 start()/preparePrompt() 阶段报 antigravity-model-unavailable 时，首包前自动切 Pro 槽并带上下文续跑', async () => {
    const proOnlyUsage = `
const fs = require('node:fs');
const home = process.env.GEMINI_HOME ?? '';
const isPro = home.includes('slot-3');
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  ...(isPro ? [
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    ] },
  ] : []),
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(join(state.dir, 'usage.cjs'), proOnlyUsage);
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(2);
    manager = managerWithSettings();
    const id = 's-pro-drop-preturn';
    const sessionMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-4-hydrogen',
      effort: 'xhigh',
      antigravityAccountSlot: 2,
      engineSessionId: 'conv-slot-2',
      status: 'closed',
    };
    const promptsReceived: Array<{ slot?: number; text: string }> = [];
    const emitToSession = (ev: EngineEvent) => {
      sessionManagerSeam(manager!).onEngineEvent(id, ev);
    };

    sessionManagerSeam(manager).setBuildAdapter(
      async (m: SessionMeta): Promise<FacetedEngineAdapter> => ({
        commandsReady: Promise.resolve(),
        async start() {
          if (m.antigravityAccountSlot === 2) {
            throw Object.assign(new Error('selected model "gemini-4-hydrogen" is not among the models available to this account'), {
              code: 'antigravity-model-unavailable',
            });
          }
          return { engineSessionId: `conv-slot-${m.antigravityAccountSlot}` };
        },
        async preparePrompt() {},
        async prompt(text: string) {
          promptsReceived.push({ slot: m.antigravityAccountSlot, text });
          emitToSession({ type: 'turn.started', turnId: 1 });
          emitToSession({ type: 'text.delta', turnId: 1, text: 'recovered on slot 3' });
          emitToSession({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
          emitToSession({ type: 'session.status', status: 'idle' });
        },
        async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      }),
    );

    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(sessionMeta));
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user', id: 'prev-u', turnId: 1, text: '先前的上下文任务', createdAt: 1,
    });

    await manager.prompt(id, '继续', undefined, 'xhigh', 'user-2');

    expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(3);
    expect(promptsReceived).toHaveLength(1);
    expect(promptsReceived[0]?.slot).toBe(3);
    expect(promptsReceived[0]?.text).toContain('先前的上下文任务');
    expect(promptsReceived[0]?.text).toContain('继续');
    // 用户新消息只写一次（未重复发）
    expect(manager.getMessages(id).filter((m) => m.kind === 'user')).toHaveLength(2);
  }, 60_000);

  it('switchAntigravityAccount：手动切号只改目标对话槽与本地种子，不改全局 activeSlot 且拦截忙碌/受限/缺 Pro 槽', async () => {
    manager = managerWithSettings();
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    expect(pool.activeSlot).toBe(1);

    const id = 'agy-manual-switch';
    const otherId = 'agy-other-session';
    const sessionMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-4-neon',
      antigravityAccountSlot: 1,
      engineSessionId: 'conv-old-1',
      engineSessionCwd: '/repo/a',
      status: 'idle',
    };
    const otherMeta: SessionMeta = {
      ...fakeMeta(otherId),
      modelId: 'gemini-3-flash',
      antigravityAccountSlot: 2,
      status: 'idle',
    };
    const fakeDispose = vi.fn(async () => undefined);
    const idleAdapter: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: '' }; },
      async prompt() {},
      cancel: vi.fn(async () => undefined),
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      dispose: fakeDispose,
    };
    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(sessionMeta, { adapter: idleAdapter }));
    sessionManagerSeam(manager).sessions.set(otherId, createTestLiveSession(otherMeta));
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user',
      id: 'u-manual-1',
      turnId: 1,
      text: '保留这段历史用于手动切号交接',
      createdAt: 1,
    });

    const localEvents: EngineEvent[] = [];
    const forwardedEvents: EngineEvent[] = [];
    manager.subscribe(id, (ev) => localEvents.push(ev));
    manager.domainEvents.onEnvelopeBatch((batch) => {
      for (const item of batch) {
        if (item.sessionId === id) forwardedEvents.push(item.event);
      }
    });

    // 1. 忙碌中拒绝切号
    sessionMeta.status = 'running';
    await expect(manager.switchAntigravityAccount(id, 3)).rejects.toThrow(/进行中|active/);
    sessionMeta.status = 'idle';

    // 2. 不存在的槽位或非 Antigravity 引擎拒绝
    await expect(manager.switchAntigravityAccount(id, 99)).rejects.toThrow(/不存在|does not exist/);
    sessionMeta.engine = 'codex';
    await expect(manager.switchAntigravityAccount(id, 3)).rejects.toThrow(/仅 Antigravity|only supported/);
    sessionMeta.engine = 'antigravity';

    // 3. 受限账号 / 缺 Pro 账号拒绝（当前高阶模型 gemini-4-neon）；切回基础模型 gemini-4-hydrogen 时允许切往纯 Gemini 槽 4
    pool.markRestricted(2);
    await expect(manager.switchAntigravityAccount(id, 2)).rejects.toThrow(/不可用|unavailable/);
    antigravityPoolViews(pool).set(4, {
      slot: 4,
      isolated: true,
      status: 'ready',
      quota: { queriedAt: Date.now(), windows: [{ channel: 'gemini', window: '5h', remainingFraction: 1 }] },
    });
    await expect(manager.switchAntigravityAccount(id, 4)).rejects.toThrow(/Pro/);
    sessionMeta.modelId = 'gemini-4-hydrogen';
    const switchedToNon3p = await manager.switchAntigravityAccount(id, 4);
    expect(switchedToNon3p.antigravityAccountSlot).toBe(4);
    sessionMeta.modelId = 'gemini-4-neon';

    writeFileSync(
      join(state.dir, 'antigravity', 'accounts', 'slot-3', 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      JSON.stringify({ id_token_email: 'slot3@example.com' }),
    );
    // 4. 切到健康 Pro 槽 3：停掉旧 idle adapter、播入本地种子、推 session.meta 与系统通知，但不动全局 activeSlot
    const updated = await manager.switchAntigravityAccount(id, 3);
    expect(updated.antigravityAccountSlot).toBe(3);
    expect(updated.engineSessionId).toBeUndefined();
    expect(updated.contextSeed).toContain('保留这段历史用于手动切号交接');
    expect(fakeDispose).toHaveBeenCalledTimes(1);
    expect(pool.activeSlot).toBe(1);
    expect(manager.metaOf(otherId)?.antigravityAccountSlot).toBe(2);
    sessionManagerSeam(manager).flushBatch();
    expect(localEvents.some((e) => e.type === 'session.status' && e.status === 'closed')).toBe(false);
    expect(forwardedEvents.some((e) => e.type === 'session.meta' && e.patch.antigravityAccountSlot === 3)).toBe(true);
    expect(
      manager.getMessages(id).some((m) => m.kind === 'system' && m.text.includes('#3 (slot3@example.com)')),
    ).toBe(true);
  }, 60_000);

  it('手动切号期间并发 prompt 与排队消息互斥等待；完成后唤醒队列且系统通知失败不回滚已提交槽位', async () => {
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    manager = managerWithSettings();
    const id = 's-manual-lock';
    const baseMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-4-hydrogen',
      antigravityAccountSlot: 1,
      status: 'idle',
    };
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify([
      { kind: 'user', id: 'u-lock', turnId: 1, text: '先前的上下文问题', createdAt: 1 },
    ]));

    let resolveDispose!: () => void;
    let markDisposing!: () => void;
    const disposeEntered = new Promise<void>((resolve) => {
      markDisposing = resolve;
    });
    const disposeGate = new Promise<void>((resolve) => {
      resolveDispose = resolve;
    });

    const first: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-old' }; },
      async prompt() {},
      async cancel() {},
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      async dispose() {
        markDisposing();
        await disposeGate;
      },
    };
    const emitToSession = (ev: EngineEvent) => {
      sessionManagerSeam(manager!).onEngineEvent(id, ev);
    };
    const promptsOnNewSlot: string[] = [];
    const second: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-slot-3' }; },
      async prompt(text: string) {
        promptsOnNewSlot.push(text);
        const turnId = promptsOnNewSlot.length;
        emitToSession({ type: 'turn.started', turnId });
        emitToSession({ type: 'text.delta', turnId, text: 'ok' });
        emitToSession({ type: 'turn.ended', turnId, stopReason: 'end_turn', durationMs: 5 });
        emitToSession({ type: 'session.status', status: 'idle' });
      },
      async cancel() {},
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      async dispose() {},
    };
    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(baseMeta, { adapter: first }));
    sessionManagerSeam(manager).setBuildAdapter(async () => second);
    vi.spyOn(manager, 'appendSystemText').mockRejectedValueOnce(new Error('disk full'));

    const switchPromise = manager.switchAntigravityAccount(id, 3);
    await disposeEntered;

    // 交接在途：并发 prompt 与排队消息必须被锁住等待，不得在新槽交接完成前执行
    const promptPromise = manager.prompt(id, '并发补发消息');
    manager.outboxEnqueue({ sessionId: id, id: 'q-manual-lock', text: '排队后续消息' });
    await new Promise((r) => setTimeout(r, 80));
    expect(promptsOnNewSlot).toEqual([]);
    expect(manager.outboxList(id).map((q) => q.text)).toEqual(['排队后续消息']);

    resolveDispose();
    const updated = await switchPromise;
    expect(updated.antigravityAccountSlot).toBe(3);
    await promptPromise;
    await vi.waitFor(() => {
      expect(manager!.outboxList(id)).toEqual([]);
      expect(promptsOnNewSlot.length).toBe(2);
    });
    expect(promptsOnNewSlot.some((t) => t.includes('并发补发消息'))).toBe(true);
    expect(promptsOnNewSlot[1]).toBe('排队后续消息');
    expect(pool.activeSlot).toBe(1);
  }, 60_000);

  it('手动切号与槽位移除自动迁移共享互斥锁：reconcile 等待在途切号后跳过已被切走的新槽位且不改全局 activeSlot', async () => {
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    manager = managerWithSettings();
    const id = 's-manual-vs-remove';
    const baseMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-4-hydrogen',
      antigravityAccountSlot: 4,
      status: 'idle',
    };
    let resolveSeed!: () => void;
    let markSeedEntered!: () => void;
    const seedEntered = new Promise<void>((resolve) => {
      markSeedEntered = resolve;
    });
    const seedGate = new Promise<void>((resolve) => {
      resolveSeed = resolve;
    });
    const first: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-4' }; },
      async prompt() {},
      async cancel() {},
      async setModel() {},
      async setMode() {},
      async setPlanMode() {},
      answerPermission() {},
      async dispose() {},
    };
    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(baseMeta, { adapter: first }));
    let seedIntercepted = false;
    const seedHook = hookMethod<[string, { replayOriginal?: boolean }?], Promise<{ wrote: boolean }>>(
      manager,
      'seedHistoryFor',
      (orig) => async (sid, opts) => {
        if (!seedIntercepted) {
          seedIntercepted = true;
          seedHook.mockRestore();
          markSeedEntered();
          await seedGate;
        }
        return await orig(sid, opts);
      },
    );

    const manualPromise = manager.switchAntigravityAccount(id, 3);
    await seedEntered;

    // 手动切号已拿到独占锁但尚未提交新槽位（仍为 4）时，并发移除旧槽 4：
    // 自动迁移必须 await pending 等待在途切号完成，并在恢复后重新判定跳过，不得改写槽 3 或全局 activeSlot
    const runtimeLifecycle = sessionManagerSeam(manager).runtimeLifecycle;
    const origReconcile = runtimeLifecycle.reconcileInvalidatedAntigravitySlot.bind(runtimeLifecycle);
    let reconcilePromise: Promise<void> | undefined;
    let reconcileDone = false;
    vi.spyOn(runtimeLifecycle, 'reconcileInvalidatedAntigravitySlot').mockImplementation((slot, reason) => {
      reconcilePromise = origReconcile(slot, reason).finally(() => {
        reconcileDone = true;
      });
      return reconcilePromise;
    });

    await pool.removeSlot(4);
    await new Promise((r) => setTimeout(r, 30));
    expect(reconcilePromise).toBeDefined();
    expect(reconcileDone).toBe(false);

    resolveSeed();
    await manualPromise;
    await reconcilePromise;
    expect(reconcileDone).toBe(true);
    expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(3);
    expect(pool.activeSlot).toBe(1);
  }, 60_000);

  it('冷启动 setModel 失败前先推默认 models.update 不得覆盖 meta.modelId，切号提示与不可用标记保持原请求模型', async () => {
    const allProUsage = `
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  { name: 'Gemini 4 Argon', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(join(state.dir, 'usage.cjs'), allProUsage);
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    manager = managerWithSettings();
    const id = 's-start-model-preserve';
    const sessionMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'claude-opus-5-5',
      effort: 'high',
      antigravityAccountSlot: 1,
      status: 'closed',
    };
    const seenModelsUpdates: string[] = [];
    manager.subscribe(id, (ev) => {
      if (ev.type === 'models.update') seenModelsUpdates.push(ev.current);
    });
    const promptsOnSlot: number[] = [];

    sessionManagerSeam(manager).setBuildAdapter(
      async (m: SessionMeta, _resume, _facts, epoch = 0): Promise<FacetedEngineAdapter> => {
        const slot = m.antigravityAccountSlot ?? 1;
        const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(id, ev, epoch);
        return {
          commandsReady: Promise.resolve(),
          async start() {
            if (slot === 1) {
              emit({ type: 'models.update', current: 'gemini-4-carbon', available: ['gemini-4-carbon'] });
              throw Object.assign(new Error('Unknown model ID: claude-opus-5-5'), { code: 'antigravity-model-unavailable' });
            }
            if (slot === 2) {
              emit({ type: 'models.update', current: 'gemini-4-argon', available: ['gemini-4-argon'] });
              throw Object.assign(new Error('Unknown model ID: claude-opus-5-5'), { code: 'antigravity-model-unavailable' });
            }
            emit({ type: 'models.update', current: 'gemini-4-argon', available: ['gemini-4-argon', 'claude-opus-5-5'] });
            emit({ type: 'models.update', current: 'claude-opus-5-5', available: ['gemini-4-argon', 'claude-opus-5-5'] });
            return { engineSessionId: 'conv-3' };
          },
          async prompt() {
            promptsOnSlot.push(slot);
            emit({ type: 'turn.started', turnId: 1 });
            emit({ type: 'text.delta', turnId: 1, text: 'ok on slot 3' });
            emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
            emit({ type: 'session.status', status: 'idle' });
          },
          async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
        };
      },
    );

    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(sessionMeta));
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user', id: 'u-pre', turnId: 1, text: '赛马任务上下文', createdAt: 1,
    });

    await manager.prompt(id, '开始规划', undefined, 'high', 'u-run');

    expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(3);
    expect(manager.metaOf(id)?.modelId).toBe('claude-opus-5-5');
    expect(promptsOnSlot).toEqual([3]);
    expect(pool.isSlotModelUnavailable(1, 'claude-opus-5-5')).toBe(true);
    expect(pool.isSlotModelUnavailable(2, 'claude-opus-5-5')).toBe(true);
    expect(pool.isSlotModelUnavailable(1, 'gemini-4-carbon')).toBe(false);
    expect(pool.isSlotModelUnavailable(2, 'gemini-4-argon')).toBe(false);
    const systemTexts = manager.getMessages(id)
      .filter((m): m is Extract<typeof m, { kind: 'system' }> => m.kind === 'system')
      .map((m) => m.text);
    expect(systemTexts.some((t) => /#1(?: \([^)]+\))? 的模型 claude-opus-5-5 不可用/.test(t))).toBe(true);
    expect(systemTexts.some((t) => /#2(?: \([^)]+\))? 的模型 claude-opus-5-5 不可用/.test(t))).toBe(true);
    expect(systemTexts.some((t) => t.includes('gemini-4-carbon 不可用') || t.includes('gemini-4-argon 不可用'))).toBe(false);
    expect(seenModelsUpdates).toEqual(['claude-opus-5-5']);
  }, 60_000);

  it('运行中 config_option_update 静默掉级后不篡改 meta.modelId，下轮 preparePrompt 触发切号仍保留原模型', async () => {
    const allArgonUsage = `
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  { name: 'Gemini 4 Argon', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(join(state.dir, 'usage.cjs'), allArgonUsage);
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    manager = managerWithSettings();
    const id = 's-midturn-drop-preserve';
    const sessionMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-4-argon',
      effort: 'high',
      antigravityAccountSlot: 1,
      status: 'closed',
    };
    const promptsOnSlot2: string[] = [];
    let slot1Harness: ReturnType<typeof createAntigravityHarness> | undefined;

    sessionManagerSeam(manager).setBuildAdapter(
      async (m: SessionMeta, _resume, _facts, epoch = 0): Promise<FacetedEngineAdapter> => {
        const slot = m.antigravityAccountSlot ?? 1;
        const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(id, ev, epoch);
        if (slot === 1) {
          slot1Harness = createAntigravityHarness({
            promptHandler: `
              if (promptCount === 1) {
                update({
                  sessionUpdate: 'config_option_update',
                  configOptions: [
                    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
                    { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
                  ],
                });
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 1 ok' } });
                result(message.id, { stopReason: 'end_turn' });
              } else {
                result(message.id, { stopReason: 'end_turn' });
              }
            `,
            responseHandler: `
              if (message.method === 'session/set_model' && message.params?.modelId === 'gemini-4-argon' && promptCount >= 1) {
                send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'selected model "gemini-4-argon" is not among the models available to this account' } });
                continue;
              }
            `,
            adapter: {
              modelId: 'gemini-4-argon',
              env: { ...process.env, GEMINI_HOME: join(state.dir, 'slot1-gemini-home') },
            },
            eventSink: emit,
          });
          return slot1Harness.adapter;
        }
        return {
          commandsReady: Promise.resolve(),
          async start() {
            emit({ type: 'models.update', current: 'gemini-4-argon', available: ['gemini-4-argon'] });
            return { engineSessionId: 'conv-slot-2' };
          },
          async prompt(text: string) {
            promptsOnSlot2.push(text);
            emit({ type: 'turn.started', turnId: 1 });
            emit({ type: 'text.delta', turnId: 1, text: 'turn 2 ok on slot 2' });
            emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
            emit({ type: 'session.status', status: 'idle' });
          },
          async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
        };
      },
    );

    try {
      sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(sessionMeta));
      await manager.prompt(id, '第一轮任务', undefined, 'high', 'u-1');
      expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(1);
      expect(manager.metaOf(id)?.modelId).toBe('gemini-4-argon');

      await manager.prompt(id, '第二轮任务', undefined, 'high', 'u-2');
      expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(2);
      expect(manager.metaOf(id)?.modelId).toBe('gemini-4-argon');
      expect(promptsOnSlot2).toHaveLength(1);
      expect(promptsOnSlot2[0]).toContain('第二轮任务');
      expect(pool.isSlotModelUnavailable(1, 'gemini-4-argon')).toBe(true);
      expect(pool.isSlotModelUnavailable(1, 'gemini-3.8-flash')).toBe(false);
    } finally {
      await slot1Harness?.cleanup();
    }
  }, 60_000);

  it('已移除账号槽位使用独占模型时，迁槽同时按目标槽目录回落模型并校正思考档', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath, isolatedCredentialsSupported: true });
    pool.addSlot(); // slot 5
    const slot5CredDir = join(state.dir, 'antigravity', 'accounts', 'slot-5', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(slot5CredDir, { recursive: true });
    writeFileSync(join(slot5CredDir, 'antigravity-oauth-token'), '{}');

    for (const s of [1, 2, 3, 4] as const) {
      rememberAntigravityCatalog(
        [
          { slug: 'gemini-4-argon', efforts: ['low', 'high'], defaultEffort: 'high' },
          { slug: 'gemini-pro-orchestrator-g1-pro', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
        antigravityCatalogKeyForSlot(cliPath, s),
      );
    }

    manager = managerWithSettings();
    const id = 's-removed-exclusive';
    const liveMeta: SessionMeta = {
      ...fakeMeta(id),
      modelId: 'gemini-pro-orchestrator',
      effort: 'xhigh',
      antigravityAccountSlot: 5,
      engineSessionId: 'conv-slot-5',
      status: 'closed',
    };
    mkdirSync(join(state.dir, 'messages'), { recursive: true });
    writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify([
      { kind: 'user', id: 'u-1', turnId: 1, text: '独占模型历史上下文', createdAt: 1 },
    ]));
    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(liveMeta));

    await pool.removeSlot(5);
    await vi.waitFor(() => {
      const m = manager!.metaOf(id);
      expect(m?.antigravityAccountSlot).toBeDefined();
      expect(m?.antigravityAccountSlot).not.toBe(5);
      expect(m?.modelId).toBe('gemini-pro-orchestrator-g1-pro');
      expect(m?.effort).toBe('high');
      expect(m?.contextSeed).toContain('独占模型历史上下文');
    });
    const sysNotes = manager.getMessages(id)
      .filter((m): m is Extract<typeof m, { kind: 'system' }> => m.kind === 'system')
      .map((m) => m.text);
    expect(sysNotes.some((t) => t.includes('gemini-pro-orchestrator') && t.includes('gemini-pro-orchestrator-g1-pro'))).toBe(true);
  }, 60_000);

  it('全池确认不支持旧模型时，有目录自动回落重试；无目录时 warmUp 熔断防重复空跑', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath, isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);

    // 场景 A：所有可用槽位目录都不含 gemini-4-carbon → 0ms 跳过无谓切号，直接回落本槽可用模型并启动成功
    for (const s of [1, 2, 3, 4] as const) {
      rememberAntigravityCatalog(
        [
          { slug: 'gemini-4-argon', efforts: ['low', 'high'], defaultEffort: 'high' },
          { slug: 'gemini-3.8-flash', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
        antigravityCatalogKeyForSlot(cliPath, s),
      );
    }
    manager = managerWithSettings();
    const idFallback = 's-fullpool-fallback';
    sessionManagerSeam(manager).sessions.set(
      idFallback,
      createTestLiveSession({
        ...fakeMeta(idFallback),
        modelId: 'gemini-4-carbon',
        effort: 'xhigh',
        antigravityAccountSlot: 1,
        status: 'closed',
      }),
    );
    sessionManagerSeam(manager).messageStore.append(idFallback, {
      kind: 'user', id: 'u-fb', turnId: 1, text: '历史问题', createdAt: 1,
    });

    const attemptedModels: string[] = [];
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta) => {
      attemptedModels.push(m.modelId);
      return {
        commandsReady: Promise.resolve(),
        async start() {
          if (m.modelId === 'gemini-4-carbon') {
            throw Object.assign(new Error('Unknown model ID: gemini-4-carbon'), { code: 'antigravity-model-unavailable' });
          }
          return { engineSessionId: 'conv-healed' };
        },
        async prompt() {}, async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    await manager.warmUp(idFallback);
    expect(attemptedModels).toEqual(['gemini-4-carbon', 'gemini-4-argon']);
    expect(manager.metaOf(idFallback)?.modelId).toBe('gemini-4-argon');
    expect(manager.metaOf(idFallback)?.effort).toBe('high');
    expect(manager.metaOf(idFallback)?.status).toBe('idle');
    expect(
      manager.getMessages(idFallback).some((m) => m.kind === 'system' && m.text.includes('gemini-4-carbon') && m.text.includes('gemini-4-argon')),
    ).toBe(true);

    // 场景 B：所有槽均无目录缓存且全部报 model-unavailable（不可切换也无候选回落）→ warmUp 熔断，二次 warmUp 不重拉进程
    await manager.disposeAll();
    const noCatalogRoot = join(state.dir, 'no-cat-usage.cjs');
    writeFileSync(noCatalogRoot, readFileSync(cliPath, 'utf8'));
    antigravityCliPathOverride = noCatalogRoot;
    try {
      manager = managerWithSettings();
    } finally {
      antigravityCliPathOverride = undefined;
    }
    const idBreaker = 's-warmup-breaker';
    sessionManagerSeam(manager).sessions.set(
      idBreaker,
      createTestLiveSession({
        ...fakeMeta(idBreaker),
        modelId: 'gemini-4-carbon',
        antigravityAccountSlot: 1,
        status: 'closed',
      }),
    );
    let spawnCount = 0;
    sessionManagerSeam(manager).setBuildAdapter(async () => {
      spawnCount += 1;
      return {
        commandsReady: Promise.resolve(),
        async start() {
          throw Object.assign(new Error('Unknown model ID: gemini-4-carbon'), { code: 'antigravity-model-unavailable' });
        },
        async prompt() {}, async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    await manager.warmUp(idBreaker);
    const afterFirst = spawnCount;
    expect(afterFirst).toBeGreaterThan(0);
    await manager.warmUp(idBreaker);
    expect(spawnCount).toBe(afterFirst);
  }, 60_000);

  it('Antigravity fork 不唤醒源会话，且源为失效模型时分支仍可创建并按目标槽目录回落', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const pool = antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath, isolatedCredentialsSupported: true });
    pool.setActiveSlot(1);
    for (const s of [1, 2, 3, 4] as const) {
      rememberAntigravityCatalog(
        [
          { slug: 'gemini-4-hydrogen', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'xhigh' },
          { slug: 'gemini-pro-orchestrator-g1-pro', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
        antigravityCatalogKeyForSlot(cliPath, s),
      );
    }

    manager = managerWithSettings();
    const id = 's-fork-dead-model';
    sessionManagerSeam(manager).sessions.set(
      id,
      createTestLiveSession({
        ...fakeMeta(id),
        modelId: 'gemini-pro-orchestrator',
        effort: 'xhigh',
        antigravityAccountSlot: 1,
        status: 'closed',
      }),
    );
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user', id: 'u-fork-1', turnId: 1, text: '需要分叉出来的历史讨论', createdAt: 1,
    });
    const buildSpy = vi.fn(async () => {
      throw new Error('fork must not wake Antigravity runtime');
    });
    sessionManagerSeam(manager).setBuildAdapter(buildSpy);

    const branch = await manager.fork(id);
    expect(buildSpy).not.toHaveBeenCalled();
    expect(branch.modelId).toBe('gemini-pro-orchestrator-g1-pro');
    expect(branch.effort).toBe('high');
    expect(branch.contextSeed).toContain('需要分叉出来的历史讨论');
    expect(
      manager.getMessages(branch.id).some((m) => m.kind === 'system' && m.text.includes('gemini-pro-orchestrator') && m.text.includes('gemini-pro-orchestrator-g1-pro')),
    ).toBe(true);
  }, 60_000);

  it('Antigravity 原生 fork（adapter.fork 返回分支 sessionId）：落分支 engineSessionId 且不注入重放种子', async () => {
    antigravityAccountPool({ rootDir: join(state.dir, 'antigravity'), cliPath: join(state.dir, 'usage.cjs'), isolatedCredentialsSupported: true }).setActiveSlot(1);
    manager = managerWithSettings();
    const id = 's-fork-native';
    const fork = vi.fn(async () => ({ engineSessionId: 'conv-forked-1' }));
    const adapter = makeFakeEngineAdapter({ fork });
    sessionManagerSeam(manager).sessions.set(
      id,
      createTestLiveSession(
        {
          ...fakeMeta(id),
          engineSessionId: 'conv-parent-1',
          antigravityAccountSlot: 1,
          status: 'idle',
        },
        { adapter },
      ),
    );
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user', id: 'u-native-1', turnId: 1, text: '原生分叉保留的历史', createdAt: 1,
    });

    const branch = await manager.fork(id);
    expect(fork).toHaveBeenCalledTimes(1);
    expect(branch.engineSessionId).toBe('conv-forked-1');
    expect(branch.contextSeed).toBeUndefined();
  }, 60_000);
});

describe('SessionManager · Antigravity 三层 Pre-Turn 零撞墙预切与策略 C 分流', () => {
  beforeEach(() => {
    const resetIso = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(
      join(state.dir, 'usage.cjs'),
      `
const fs = require('node:fs');
const file = ${JSON.stringify(join(state.dir, 'usage-home.jsonl'))};
const fraction = process.env.GEMINI_HOME ? 1 : 0;
const home = process.env.GEMINI_HOME ?? '';
fs.appendFileSync(file, JSON.stringify({ home, args: process.argv.slice(2) }) + '\\n');
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
    { window: '5h', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
    { window: '5h', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
  ] },
  { name: 'Gemini 4 Argon', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
  ] },
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`,
    );
  });

  it('Pre-Turn 零撞墙预切：老会话绑定已冷却槽 1 时发消息 0 探测直切健康槽 2，不启槽 1、不改 activeSlot', async () => {
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);
    // 预热槽 2..4 使其具备同等 tierPenalty 并进入 ready 缓存，再令槽 1 冷却（usage.cjs 下 slot 1=0, slot 2..4=1）
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    await pool.queryAccount(4, true);
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 600_000 })).resolves.toEqual({
      kind: 'switch',
      slot: 2,
    });
    // 重置 usage 记录日志以验证发消息全程 0 次 /usage 探测
    writeFileSync(join(state.dir, 'usage-home.jsonl'), '');

    manager = managerWithSettings();
    const id = 's-preturn-old-session';
    const sessionMeta: SessionMeta = {
      ...fakeMeta(id),
      antigravityAccountSlot: 1,
      engineSessionId: 'conv-old-slot1',
      status: 'idle',
    };
    sessionManagerSeam(manager).sessions.set(id, createTestLiveSession(sessionMeta));
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user',
      id: 'u-hist-1',
      turnId: 1,
      text: '之前的讨论上下文',
      createdAt: 1,
    });

    const startedOnSlots: number[] = [];
    const promptsOnSlots: Array<{ slot: number | undefined; text: string }> = [];
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta, _r, _f, epoch = 0): Promise<FacetedEngineAdapter> => {
      const slot = m.antigravityAccountSlot ?? 1;
      startedOnSlots.push(slot);
      const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(id, ev, epoch);
      return {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: `conv-slot-${slot}` }; },
        async prompt(text: string) {
          promptsOnSlots.push({ slot: m.antigravityAccountSlot, text });
          emit({ type: 'turn.started', turnId: 1 });
          emit({ type: 'text.delta', turnId: 1, text: 'ok' });
          emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
          emit({ type: 'session.status', status: 'idle' });
        },
        async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    await manager.prompt(id, '新问题：继续推进', undefined, undefined, 'u-new-1');

    expect(startedOnSlots).toEqual([2]);
    expect(promptsOnSlots).toHaveLength(1);
    expect(promptsOnSlots[0]?.slot).toBe(2);
    expect(promptsOnSlots[0]?.text).toContain('之前的讨论上下文');
    expect(promptsOnSlots[0]?.text).toContain('新问题：继续推进');
    expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(2);
    expect(pool.activeSlot).toBe(1);
    expect(readFileSync(join(state.dir, 'usage-home.jsonl'), 'utf8').trim()).toBe('');
    expect(
      manager.getMessages(id).some((m) => m.kind === 'system' && m.text.includes('#1') && m.text.includes('#2') && m.text.includes('仍在额度冷却中')),
    ).toBe(true);
  }, 60_000);

  it('0 消息会话 Pre-Turn 预切保留 initialContextSeed，且 s.starting 竞态下复位 closedByUser 不丢消息', async () => {
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    await pool.queryAccount(4, true);
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 600_000 })).resolves.toEqual({
      kind: 'switch',
      slot: 2,
    });
    writeFileSync(join(state.dir, 'usage-home.jsonl'), '');

    manager = managerWithSettings();
    const id = 's-preturn-zero-msg';
    const sessionMeta: SessionMeta = {
      ...fakeMeta(id),
      antigravityAccountSlot: 1,
      contextSeed: 'PRESERVED_BRANCH_SEED',
      contextSeedIsHandover: true,
      status: 'closed',
    };
    const live = createTestLiveSession(sessionMeta);
    // 模拟在途/陈旧 s.starting 与 close 竞态
    live.starting = Promise.resolve();
    sessionManagerSeam(manager).sessions.set(id, live);

    const promptsDelivered: Array<{ slot: number | undefined; text: string }> = [];
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta, _r, _f, epoch = 0): Promise<FacetedEngineAdapter> => {
      const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(id, ev, epoch);
      return {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: 'conv-slot-2' }; },
        async prompt(text: string) {
          promptsDelivered.push({ slot: m.antigravityAccountSlot, text });
          emit({ type: 'turn.started', turnId: 1 });
          emit({ type: 'text.delta', turnId: 1, text: 'done' });
          emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
          emit({ type: 'session.status', status: 'idle' });
        },
        async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    await manager.prompt(id, '首条用户消息', undefined, undefined, 'u-first');

    expect(live.closedByUser).toBe(false);
    expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(2);
    expect(promptsDelivered).toHaveLength(1);
    expect(promptsDelivered[0]?.slot).toBe(2);
    expect(promptsDelivered[0]?.text).toContain('PRESERVED_BRANCH_SEED');
    expect(promptsDelivered[0]?.text).toContain('首条用户消息');
    expect(readFileSync(join(state.dir, 'usage-home.jsonl'), 'utf8').trim()).toBe('');
    expect(manager.getMessages(id).some((m) => m.kind === 'system' && m.text.includes('仍在额度冷却中'))).toBe(false);
  }, 60_000);

  it('Pre-Turn 命中 Signal (b) 切入目标槽 2 后若首包撞 429：实查写冷并单跳切槽 3 续跑，不打乒乓回槽 1', async () => {
    // 槽 1 已冷却；槽 2 仅靠 markSlotChannelHealthy (Signal b) 但实际已耗尽；槽 3 有满额可用
    const resetIso = new Date(Date.now() + 3_600_000).toISOString();
    const agyDir = join(state.dir, 'antigravity');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeSlot: 2,
        accounts: {
          1: { cooldownUntil: Date.now() + 600_000, cooldowns: { gemini: Date.now() + 600_000 } },
        },
      }),
    );
    writeFileSync(
      join(state.dir, 'usage.cjs'),
      `
const home = process.env.GEMINI_HOME ?? '';
const fraction = home.includes('slot-3') || home.includes('slot-4') ? 1 : 0;
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
    { window: '5h', remaining_fraction: fraction, reset_time: ${JSON.stringify(resetIso)} },
  ] },
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`,
    );
    const pool = antigravityAccountPool({
      rootDir: agyDir,
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    // 仅槽 2 具备 Signal (b) 最近成功打点，槽 3/4 尚未探测
    pool.markSlotChannelHealthy(2, 'gemini-3.8-flash-low');

    manager = managerWithSettings();
    const id = 's-preturn-bounce-to-3';
    sessionManagerSeam(manager).sessions.set(
      id,
      createTestLiveSession({
        ...fakeMeta(id),
        antigravityAccountSlot: 1,
        engineSessionId: 'conv-1',
        status: 'idle',
      }),
    );
    sessionManagerSeam(manager).messageStore.append(id, {
      kind: 'user',
      id: 'u-prev',
      turnId: 1,
      text: '前情上下文',
      createdAt: 1,
    });

    const attemptedSlots: number[] = [];
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta, _r, _f, epoch = 0): Promise<FacetedEngineAdapter> => {
      const slot = m.antigravityAccountSlot ?? 1;
      const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(id, ev, epoch);
      return {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: `conv-slot-${slot}` }; },
        async prompt() {
          attemptedSlots.push(slot);
          if (slot === 2) {
            emit({ type: 'turn.started', turnId: 1 });
            emit({ type: 'error', turnId: 1, source: 'provider', message: 'RESOURCE_EXHAUSTED', code: 'antigravity-quota-exhausted', quotaExhausted: true });
            emit({ type: 'turn.ended', turnId: 1, stopReason: 'error', quotaExhausted: true });
            return;
          }
          emit({ type: 'turn.started', turnId: 2 });
          emit({ type: 'text.delta', turnId: 2, text: 'recovered on slot 3' });
          emit({ type: 'turn.ended', turnId: 2, stopReason: 'end_turn', durationMs: 5 });
          emit({ type: 'session.status', status: 'idle' });
        },
        async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    await manager.prompt(id, '执行关键操作', undefined, undefined, 'u-op');
    await sessionManagerSeam(manager).pendingAgyRecovery(id);

    // Pre-Turn 直接跳过槽 1 切槽 2；槽 2 撞 429 后单跳切槽 3 完成，绝不碰槽 1
    expect(attemptedSlots).toEqual([2, 3]);
    expect(manager.metaOf(id)?.antigravityAccountSlot).toBe(3);
  }, 60_000);

  it('多会话并发策略 C 软上限分流：2 个在途会话已占满槽 2 时，第 3 个会话从冷却槽 1 自动分流到槽 3', async () => {
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    await pool.queryAccount(4, true);
    // 冷却槽 1
    await expect(pool.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 600_000 })).resolves.toEqual({
      kind: 'switch',
      slot: 2,
    });

    manager = managerWithSettings();
    // 构造 2 个正在运行中的 Antigravity 会话占用槽 2（达到软上限 2）
    for (const busyId of ['busy-slot2-a', 'busy-slot2-b']) {
      sessionManagerSeam(manager).sessions.set(
        busyId,
        createTestLiveSession({
          ...fakeMeta(busyId),
          antigravityAccountSlot: 2,
          status: 'running',
        }),
      );
    }

    const thirdId = 's-third-overflow';
    sessionManagerSeam(manager).sessions.set(
      thirdId,
      createTestLiveSession({
        ...fakeMeta(thirdId),
        antigravityAccountSlot: 1,
        status: 'closed',
      }),
    );

    const startedSlots: number[] = [];
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta, _r, _f, epoch = 0): Promise<FacetedEngineAdapter> => {
      const slot = m.antigravityAccountSlot ?? 1;
      startedSlots.push(slot);
      const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(thirdId, ev, epoch);
      return {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: `conv-${slot}` }; },
        async prompt() {
          emit({ type: 'turn.started', turnId: 1 });
          emit({ type: 'text.delta', turnId: 1, text: 'ok on overflow slot 3' });
          emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
          emit({ type: 'session.status', status: 'idle' });
        },
        async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    await manager.prompt(thirdId, '第 3 个并发会话任务', undefined, undefined, 'u-third');

    expect(startedSlots).toEqual([3]);
    expect(manager.metaOf(thirdId)?.antigravityAccountSlot).toBe(3);
  }, 60_000);

  it('Kimi 审核回归：同会话并发等待 Pre-Turn 交接锁、跨会话并发 Pre-Turn 租约分流、无 engineSessionId 历史补种、idle 后台任务计入负载、persistMetasNow 失败原子回滚与真实未决 s.starting 竞态', async () => {
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);
    await pool.queryAccount(2, true);
    await pool.queryAccount(3, true);
    await pool.queryAccount(4, true);
    const bgIdleId = 's-idle-with-bg-task';
    await expect(
      pool.findFailover(1, 'gemini-3.8-flash-low', { quotaResetMs: 600_000, sessionId: bgIdleId }),
    ).resolves.toEqual({
      kind: 'switch',
      slot: 2,
    });

    manager = managerWithSettings();

    const deliveredBySession = new Map<string, Array<{ slot: number | undefined; text: string }>>();
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta, _r, _f, epoch = 0): Promise<FacetedEngineAdapter> => {
      const sid = m.id;
      const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(sid, ev, epoch);
      return {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: `conv-${sid}-slot-${m.antigravityAccountSlot}` }; },
        async prompt(text: string) {
          const arr = deliveredBySession.get(sid) ?? [];
          arr.push({ slot: m.antigravityAccountSlot, text });
          deliveredBySession.set(sid, arr);
          emit({ type: 'turn.started', turnId: 1 });
          emit({ type: 'text.delta', turnId: 1, text: 'ok' });
          emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
          emit({ type: 'session.status', status: 'idle' });
        },
        async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
      };
    });

    // 1) B-P1-5 + B-P1-2：status='idle' 但引擎后台任务存活的会话计入槽 2 活跃负载（与 bgIdleId 自身租约去重后负载=1）；
    // 两个并发 Pre-Turn 在 handover 阻塞窗口分流至槽 2 与槽 3
    const bgIdleLive = createTestLiveSession({
      ...fakeMeta(bgIdleId),
      antigravityAccountSlot: 2,
      status: 'idle',
    });
    bgIdleLive.bgAlive = 1;
    sessionManagerSeam(manager).sessions.set(bgIdleId, bgIdleLive);

    const concA = 's-conc-preturn-a';
    const concB = 's-conc-preturn-b';
    for (const cid of [concA, concB]) {
      sessionManagerSeam(manager).sessions.set(
        cid,
        createTestLiveSession({
          ...fakeMeta(cid),
          antigravityAccountSlot: 1,
          engineSessionId: `conv-old-${cid}`,
          status: 'closed',
        }),
      );
      sessionManagerSeam(manager).messageStore.append(cid, {
        kind: 'user',
        id: `u-prev-${cid}`,
        turnId: 1,
        text: `历史 ${cid}`,
        createdAt: 1,
      });
    }

    // 拦截 concA 的 seedHistoryFor，使 concA 选完槽 2 后挂在异步补种阶段，此时并发启动 concB
    let releaseSeedA!: () => void;
    const seedAGate = new Promise<void>((r) => { releaseSeedA = r; });
    let seedAEntered!: () => void;
    const seedAEnteredPromise = new Promise<void>((r) => { seedAEntered = r; });
    const seedSpy = hookMethod<[string, { branchSeed?: 'replace' | 'add'; replayOriginal?: boolean }?], Promise<unknown>>(
      manager,
      'seedHistoryFor',
      (orig) => async (sid, opts) => {
        if (sid === concA) {
          seedAEntered();
          await seedAGate;
        }
        return orig(sid, opts);
      },
    );

    const pConcA = manager.prompt(concA, '并发 A', undefined, undefined, 'u-conc-a');
    await seedAEnteredPromise;
    // 此时 concA meta 仍在槽 1，但槽 2 已有 bgIdleId(1) + concA 预留租约(1) = 2（满软上限），concB 必须分流到槽 3
    const pConcB = manager.prompt(concB, '并发 B', undefined, undefined, 'u-conc-b');
    releaseSeedA();
    await Promise.all([pConcA, pConcB]);
    seedSpy.mockRestore();

    expect(manager.metaOf(concA)?.antigravityAccountSlot).toBe(2);
    expect(manager.metaOf(concB)?.antigravityAccountSlot).toBe(3);

    // 2) B-P1-3：无 engineSessionId 但有历史且无 contextSeed → 必须执行 seedHistoryFor 重建上下文；已有未消费 contextSeed → 不重复叠加
    const idNoAnchor = 's-no-anchor-with-history';
    sessionManagerSeam(manager).sessions.set(
      idNoAnchor,
      createTestLiveSession({
        ...fakeMeta(idNoAnchor),
        antigravityAccountSlot: 1,
        engineSessionId: undefined,
        contextSeed: undefined,
        status: 'closed',
      }),
    );
    sessionManagerSeam(manager).messageStore.append(idNoAnchor, {
      kind: 'user',
      id: 'u-hist-1',
      turnId: 1,
      text: '无锚点历史提问内容',
      createdAt: 1,
    });
    sessionManagerSeam(manager).messageStore.append(idNoAnchor, {
      kind: 'text',
      id: 'a-hist-1',
      turnId: 1,
      text: '无锚点历史回答内容',
      streaming: false,
      createdAt: 2,
    });

    const idWithUnconsumedSeed = 's-no-anchor-existing-seed';
    sessionManagerSeam(manager).sessions.set(
      idWithUnconsumedSeed,
      createTestLiveSession({
        ...fakeMeta(idWithUnconsumedSeed),
        antigravityAccountSlot: 1,
        engineSessionId: undefined,
        contextSeed: 'EXISTING_UNCONSUMED_SEED_BODY',
        status: 'closed',
      }),
    );
    sessionManagerSeam(manager).messageStore.append(idWithUnconsumedSeed, {
      kind: 'user',
      id: 'u-hist-2',
      turnId: 1,
      text: '已有种子的历史提问',
      createdAt: 1,
    });

    await manager.prompt(idNoAnchor, '新提问 A', undefined, undefined, 'u-no-anchor-new');
    expect(manager.metaOf(idNoAnchor)?.antigravityAccountSlot).not.toBe(1);
    expect(deliveredBySession.get(idNoAnchor)?.[0]?.text).toContain('无锚点历史提问内容');
    expect(deliveredBySession.get(idNoAnchor)?.[0]?.text).toContain('新提问 A');

    await manager.prompt(idWithUnconsumedSeed, '新提问 B', undefined, undefined, 'u-existing-seed-new');
    const deliveredSeedText = deliveredBySession.get(idWithUnconsumedSeed)?.[0]?.text ?? '';
    expect(deliveredSeedText).toContain('EXISTING_UNCONSUMED_SEED_BODY');
    expect(deliveredSeedText.split('EXISTING_UNCONSUMED_SEED_BODY').length - 1).toBe(1);

    // 3) B-P1-1：同会话第一条 Pre-Turn 阻塞在交接期时，第二条并发 prompt 必须等待 pending()，绝不触碰旧槽 1 的 idle adapter
    const sameId = 's-same-session-concurrent';
    const oldSlot1Prompts: string[] = [];
    const oldSlot1Adapter: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-old-1' }; },
      async prompt(t: string) { oldSlot1Prompts.push(t); },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    const sameLive = createTestLiveSession({
      ...fakeMeta(sameId),
      antigravityAccountSlot: 1,
      engineSessionId: 'conv-old-1',
      status: 'idle',
    });
    sameLive.adapter = oldSlot1Adapter;
    sessionManagerSeam(manager).sessions.set(sameId, sameLive);
    sessionManagerSeam(manager).messageStore.append(sameId, {
      kind: 'user',
      id: 'u-same-prev',
      turnId: 1,
      text: '同会话前序历史',
      createdAt: 1,
    });

    let releaseSameSeed!: () => void;
    const sameSeedGate = new Promise<void>((r) => { releaseSameSeed = r; });
    let sameSeedEntered!: () => void;
    const sameSeedEnteredP = new Promise<void>((r) => { sameSeedEntered = r; });
    const seedSpy2 = hookMethod<[string, { branchSeed?: 'replace' | 'add'; replayOriginal?: boolean }?], Promise<unknown>>(
      manager,
      'seedHistoryFor',
      (orig) => async (sid, opts) => {
        if (sid === sameId) {
          sameSeedEntered();
          await sameSeedGate;
        }
        return orig(sid, opts);
      },
    );

    const pSame1 = manager.prompt(sameId, '同会话消息 1', undefined, undefined, 'u-same-1');
    await sameSeedEnteredP;
    // 此时 oldSlot1Adapter 尚未被 close，发起第二条并发 prompt
    const pSame2 = manager.prompt(sameId, '同会话消息 2', undefined, undefined, 'u-same-2');
    await Promise.resolve();
    expect(oldSlot1Prompts).toEqual([]); // 第二条被 pending() 拦住，未落到旧槽 1 adapter
    releaseSameSeed();
    await Promise.all([pSame1, pSame2]);
    seedSpy2.mockRestore();

    expect(oldSlot1Prompts).toEqual([]);
    expect((deliveredBySession.get(sameId) ?? []).every((d) => d.slot !== 1)).toBe(true);

    // 4) B-P2-1：persistMetasNow 抛错时回滚 meta.antigravityAccountSlot 与 engineSessionId，继续旧槽执行时不发生账实分裂
    const atomicId = 's-atomic-rollback';
    const atomicOldSlotsSeen: Array<number | undefined> = [];
    const atomicOldAdapter: FacetedEngineAdapter = {
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: 'conv-atomic-1' }; },
      async prompt() {
        atomicOldSlotsSeen.push(manager!.metaOf(atomicId)?.antigravityAccountSlot);
        const emit = (ev: EngineEvent) => sessionManagerSeam(manager!).onEngineEvent(atomicId, ev, 0);
        emit({ type: 'turn.started', turnId: 1 });
        emit({ type: 'text.delta', turnId: 1, text: 'fallback on slot 1' });
        emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        emit({ type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    };
    const atomicLive = createTestLiveSession({
      ...fakeMeta(atomicId),
      antigravityAccountSlot: 1,
      engineSessionId: 'conv-atomic-1',
      status: 'idle',
    });
    atomicLive.adapter = atomicOldAdapter;
    sessionManagerSeam(manager).sessions.set(atomicId, atomicLive);

    const persistSpy = vi
      .spyOn(manager, 'persistMetasNow')
      .mockRejectedValueOnce(new Error('disk full during pre-turn handover'));
    await manager.prompt(atomicId, '回滚测试消息', undefined, undefined, 'u-atomic');
    persistSpy.mockRestore();

    expect(atomicOldSlotsSeen).toEqual([1]);
    expect(manager.metaOf(atomicId)?.antigravityAccountSlot).toBe(1);
    expect(manager.metaOf(atomicId)?.engineSessionId).toBe('conv-atomic-1');

    // 5) B-P2-2：真实未决（deferred）s.starting 竞态下触发 Pre-Turn 切换，旧启动迟到完成不破坏新槽会话且仅投递一次
    const raceStartId = 's-deferred-starting-race';
    const raceLive = createTestLiveSession({
      ...fakeMeta(raceStartId),
      antigravityAccountSlot: 1,
      status: 'starting',
    });
    let resolveLateStart!: () => void;
    const lateStartDeferred = new Promise<void>((r) => { resolveLateStart = r; });
    raceLive.starting = lateStartDeferred;
    sessionManagerSeam(manager).sessions.set(raceStartId, raceLive);

    const promptPromise = manager.prompt(raceStartId, '未决启动竞态提问', undefined, undefined, 'u-race-start');
    // Pre-Turn handover 内部会 close 并清理旧 starting 引用，随后在新槽启动并投递；此时再让迟到的旧启动 Promise 解决
    resolveLateStart();
    await promptPromise;

    const raceDelivered = deliveredBySession.get(raceStartId) ?? [];
    expect(raceDelivered).toHaveLength(1);
    expect(raceDelivered[0]?.slot).not.toBe(1);
    expect(manager.metaOf(raceStartId)?.antigravityAccountSlot).toBe(raceDelivered[0]?.slot);
  }, 60_000);

  it('普通父会话的 origin=auto（XAgent 回传/赛马结果/手动 Cron）允许预切与回合后切号，origin=cron 全链路禁止且保持安全门拦截', async () => {
    manager = managerWithSettings();
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    const emit = (sid: string, event: EngineEvent): void => {
      sessionManagerSeam(manager!).onEngineEvent(sid, event);
    };

    const slotsBySession = new Map<string, number[]>();
    const callCountBySession = new Map<string, number>();

    const makeAdapterFor = (sid: string, slot: number): FacetedEngineAdapter => ({
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: `conv-${sid}-slot-${slot}` }; },
      async prompt() {
        const seen = slotsBySession.get(sid) ?? [];
        seen.push(slot);
        slotsBySession.set(sid, seen);
        const count = (callCountBySession.get(sid) ?? 0) + 1;
        callCountBySession.set(sid, count);
        emit(sid, { type: 'turn.started', turnId: count });
        if (slot === 1) {
          emit(sid, {
            type: 'error',
            turnId: count,
            source: 'provider',
            message: 'RESOURCE_EXHAUSTED',
            code: 'antigravity-quota-exhausted',
            quotaExhausted: true,
          });
          emit(sid, { type: 'turn.ended', turnId: count, stopReason: 'error', quotaExhausted: true });
          emit(sid, { type: 'session.status', status: 'error', detail: 'RESOURCE_EXHAUSTED' });
          return;
        }
        emit(sid, { type: 'text.delta', turnId: count, text: `ok-on-slot-${slot}` });
        emit(sid, { type: 'turn.ended', turnId: count, stopReason: 'end_turn', durationMs: 5 });
        emit(sid, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    });

    sessionManagerSeam(manager).setBuildAdapter(
      async (m: SessionMeta) => makeAdapterFor(m.id, m.antigravityAccountSlot ?? 1),
    );

    const mountSession = (sid: string) => {
      const m: SessionMeta = { ...fakeMeta(sid), antigravityAccountSlot: 1, engineSessionId: `conv-${sid}-slot-1` };
      const live = createTestLiveSession(m, { adapter: makeAdapterFor(sid, 1), adapterLastUsedAt: Date.now() });
      sessionManagerSeam(manager!).sessions.set(sid, live);
    };

    // 1) 普通父会话（无 raceId / 无 derivedKind）收到 origin='auto' + raceResult → 回合后额度耗尽必须自动切号续跑
    mountSession('s-race-deliver');
    await manager.prompt('s-race-deliver', 'race summary', undefined, undefined, 'u-race-1', 'auto', {
      raceResult: {
        raceId: 'r-1',
        prompt: 'race task',
        delivered: true,
        auditPassed: true,
        repairRound: 0,
        version: 1,
        finalPlan: 'done',
      },
    });
    await vi.waitFor(() => {
      expect(manager!.metaOf('s-race-deliver')?.antigravityAccountSlot).toBe(2);
      expect(slotsBySession.get('s-race-deliver')).toEqual([1, 2]);
    }, { timeout: 15_000 });

    // 2) 此时 1 号槽已被记入冷却：普通父会话再收到 origin='auto' 应直接走回合前静默预切到 2 号槽（不打 1 号槽）
    mountSession('s-preturn-auto');
    await manager.prompt('s-preturn-auto', 'xagent return on cooled slot', undefined, undefined, undefined, 'auto');
    expect(manager.metaOf('s-preturn-auto')?.antigravityAccountSlot).toBe(2);
    expect(slotsBySession.get('s-preturn-auto')).toEqual([2]);

    // 3) 同一冷却状态下，定时 Cron（origin='cron'）禁止预切也禁止回合后切号，留在 1 号槽报错
    mountSession('s-preturn-cron');
    await manager.prompt('s-preturn-cron', 'scheduled nightly', undefined, undefined, undefined, 'cron');
    await new Promise((r) => setTimeout(r, 80));
    expect(manager.metaOf('s-preturn-cron')?.antigravityAccountSlot).toBe(1);
    expect(slotsBySession.get('s-preturn-cron')).toEqual([1]);

    // 4) origin='cron' 在 running/awaiting 态同样被自动化安全门拦截（AUTOMATED_PROMPT_BLOCKED）
    sessionManagerSeam(manager).sessions.get('s-preturn-cron')!.meta.status = 'running';
    await expect(
      manager.prompt('s-preturn-cron', 'blocked cron', undefined, undefined, undefined, 'cron'),
    ).rejects.toThrow(/AUTOMATED_PROMPT_BLOCKED/);
    sessionManagerSeam(manager).sessions.get('s-preturn-cron')!.meta.status = 'awaiting';
    await expect(
      manager.prompt('s-preturn-cron', 'blocked cron awaiting', undefined, undefined, undefined, 'cron'),
    ).rejects.toThrow(/AUTOMATED_PROMPT_BLOCKED/);
  }, 60_000);

  it('瞬时重试链保留原始来源：定时 Cron 重试再遇配额仍禁切号，普通 auto 重试再遇配额正常自动切号', async () => {
    const retryEnabledSettings = () => ({
      antigravityAutoSwitch: true,
      antigravityCliPath: antigravityCliPathOverride ?? join(state.dir, 'usage.cjs'),
      errorRetry: { enabled: true, maxAttempts: 2, initialDelayMs: 20, maxDelayMs: 50, jitterRatio: 0 },
    });
    manager = createTestSessionManager(state.dir, retryEnabledSettings).sm;
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    const emit = (sid: string, event: EngineEvent): void => {
      sessionManagerSeam(manager!).onEngineEvent(sid, event);
    };
    const slotsBySession = new Map<string, number[]>();
    const callCountBySession = new Map<string, number>();

    const makeAdapterFor = (sid: string, slot: number): FacetedEngineAdapter => ({
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: `conv-${sid}-slot-${slot}` }; },
      async prompt() {
        const seen = slotsBySession.get(sid) ?? [];
        seen.push(slot);
        slotsBySession.set(sid, seen);
        const count = (callCountBySession.get(sid) ?? 0) + 1;
        callCountBySession.set(sid, count);
        emit(sid, { type: 'turn.started', turnId: count });
        if (slot === 1 && count === 1) {
          emit(sid, { type: 'error', turnId: count, source: 'provider', message: '503 Service Unavailable', transient: true });
          emit(sid, { type: 'turn.ended', turnId: count, stopReason: 'error' });
          emit(sid, { type: 'session.status', status: 'error', detail: '503 Service Unavailable' });
          return;
        }
        if (slot === 1) {
          emit(sid, {
            type: 'error',
            turnId: count,
            source: 'provider',
            message: 'RESOURCE_EXHAUSTED',
            code: 'antigravity-quota-exhausted',
            quotaExhausted: true,
          });
          emit(sid, { type: 'turn.ended', turnId: count, stopReason: 'error', quotaExhausted: true });
          emit(sid, { type: 'session.status', status: 'error', detail: 'RESOURCE_EXHAUSTED' });
          return;
        }
        emit(sid, { type: 'text.delta', turnId: count, text: `ok-on-slot-${slot}` });
        emit(sid, { type: 'turn.ended', turnId: count, stopReason: 'end_turn', durationMs: 5 });
        emit(sid, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    });

    sessionManagerSeam(manager).setBuildAdapter(
      async (m: SessionMeta) => makeAdapterFor(m.id, m.antigravityAccountSlot ?? 1),
    );

    const mountSession = (sid: string) => {
      const m: SessionMeta = { ...fakeMeta(sid), antigravityAccountSlot: 1, engineSessionId: `conv-${sid}-slot-1` };
      const live = createTestLiveSession(m, { adapter: makeAdapterFor(sid, 1), adapterLastUsedAt: Date.now() });
      sessionManagerSeam(manager!).sessions.set(sid, live);
    };

    // 1) 定时 Cron 瞬时失败 → turnRetry 以 'cron' 重放 → 再遇配额耗尽：仍不得切号（且未触发 /usage 写冷）
    mountSession('s-cron-retry-quota');
    await manager.prompt('s-cron-retry-quota', 'scheduled flaky', undefined, undefined, undefined, 'cron');
    await vi.waitFor(() => {
      expect(slotsBySession.get('s-cron-retry-quota')).toEqual([1, 1]);
    }, { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 80));
    expect(manager.metaOf('s-cron-retry-quota')?.antigravityAccountSlot).toBe(1);

    // 清除 s-cron-retry-quota 留下的 suspect 标记（1 号槽尚未写冷），让下一个普通 auto 会话真正在 1 号槽上跑完「503→重试→配额→切 2 号槽」全链路
    pool.markSlotChannelHealthy(1, 'gemini-3.8-flash-low');

    // 2) 普通 auto 回合瞬时失败 → turnRetry 以 'auto' 重放 → 再遇配额耗尽：必须自动切号续跑
    mountSession('s-auto-retry-quota');
    await manager.prompt('s-auto-retry-quota', 'auto flaky', undefined, undefined, undefined, 'auto');
    await vi.waitFor(() => {
      expect(manager!.metaOf('s-auto-retry-quota')?.antigravityAccountSlot).toBe(2);
      expect(slotsBySession.get('s-auto-retry-quota')).toEqual([1, 1, 2]);
    }, { timeout: 15_000 });
  }, 60_000);

  it('preparePrompt 阶段交错 turn.ended 清理 Attempt 后报 model-unavailable：定时 Cron 禁止预切，普通 auto 正常切号续跑', async () => {
    const proOnlyUsage = `
const home = process.env.GEMINI_HOME ?? '';
const isPro = home.includes('slot-2');
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  ...(isPro ? [
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    ] },
  ] : []),
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(join(state.dir, 'usage.cjs'), proOnlyUsage);
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    manager = managerWithSettings();
    const promptsDelivered = new Map<string, number[]>();
    const makeAdapterFor = (sid: string, slot: number): FacetedEngineAdapter => ({
      commandsReady: Promise.resolve(),
      async start() { return { engineSessionId: `conv-${sid}-slot-${slot}` }; },
      async preparePrompt() {
        if (slot === 1) {
          // 模拟 prepare 期间前序/旁路回合正常结束清理 Attempt
          sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'turn.ended', turnId: 99, stopReason: 'end_turn', durationMs: 1 });
          throw Object.assign(new Error('selected model "gemini-4-hydrogen" is not among the models available to this account'), {
            code: 'antigravity-model-unavailable',
          });
        }
      },
      async prompt() {
        const list = promptsDelivered.get(sid) ?? [];
        list.push(slot);
        promptsDelivered.set(sid, list);
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'turn.started', turnId: 1 });
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'text.delta', turnId: 1, text: `ok-slot-${slot}` });
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    });

    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta) => makeAdapterFor(m.id, m.antigravityAccountSlot ?? 1));

    const mount = (sid: string) => {
      const m: SessionMeta = {
        ...fakeMeta(sid),
        modelId: 'gemini-4-hydrogen',
        antigravityAccountSlot: 1,
        engineSessionId: `conv-${sid}-slot-1`,
        status: 'idle',
      };
      sessionManagerSeam(manager!).sessions.set(sid, createTestLiveSession(m, { adapter: makeAdapterFor(sid, 1), adapterLastUsedAt: Date.now() }));
    };

    // 1) 定时 Cron：即便 prepare 期间 Attempt 被 turn.ended 清理，也绝不得预切到 2 号槽
    mount('s-cron-prepare-model-unavail');
    await expect(
      manager.prompt('s-cron-prepare-model-unavail', 'nightly cron', undefined, undefined, undefined, 'cron'),
    ).rejects.toThrow(/not among the models available/);
    expect(manager.metaOf('s-cron-prepare-model-unavail')?.antigravityAccountSlot).toBe(1);
    expect(promptsDelivered.get('s-cron-prepare-model-unavail')).toBeUndefined();

    // 2) 普通 auto：同条件必须预切到 2 号槽并成功送达
    mount('s-auto-prepare-model-unavail');
    await manager.prompt('s-auto-prepare-model-unavail', 'manual or xagent', undefined, undefined, undefined, 'auto');
    expect(manager.metaOf('s-auto-prepare-model-unavail')?.antigravityAccountSlot).toBe(2);
    expect(promptsDelivered.get('s-auto-prepare-model-unavail')).toEqual([2]);
  }, 60_000);

  it('定时 Cron 完成并挂起适配器后，用户 warmUp 冷唤醒撞 model-unavailable 允许自动切号；但真正 origin=cron 冷启撞 model-unavailable 仍禁止切号', async () => {
    const proOnlyUsage = `
const home = process.env.GEMINI_HOME ?? '';
const isPro = home.includes('slot-2');
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  ...(isPro ? [
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    ] },
  ] : []),
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(join(state.dir, 'usage.cjs'), proOnlyUsage);
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    manager = managerWithSettings();
    let failSlot1Start = false;
    let emitInterleavedTurnEndOnStart = false;
    const startedSlots = new Map<string, number[]>();

    const makeAdapterFor = (sid: string, slot: number): FacetedEngineAdapter => ({
      commandsReady: Promise.resolve(),
      async start() {
        const list = startedSlots.get(sid) ?? [];
        list.push(slot);
        startedSlots.set(sid, list);
        if (slot === 1 && failSlot1Start) {
          if (emitInterleavedTurnEndOnStart) {
            sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'turn.ended', turnId: 88, stopReason: 'end_turn', durationMs: 1 });
          }
          throw Object.assign(new Error('selected model "gemini-4-hydrogen" is not among the models available to this account'), {
            code: 'antigravity-model-unavailable',
          });
        }
        return { engineSessionId: `conv-${sid}-slot-${slot}` };
      },
      async prompt() {
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'turn.started', turnId: 1 });
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'text.delta', turnId: 1, text: `ok-slot-${slot}` });
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 5 });
        sessionManagerSeam(manager!).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
      },
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    });

    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta) => makeAdapterFor(m.id, m.antigravityAccountSlot ?? 1));

    // 1) 定时 Cron 正常完成后挂起适配器（Attempt 已清、lastContext.unattendedAuto === true）
    const warmSid = 's-cron-then-warmup';
    const warmMeta: SessionMeta = {
      ...fakeMeta(warmSid),
      modelId: 'gemini-4-hydrogen',
      antigravityAccountSlot: 1,
      engineSessionId: 'conv-warm-slot-1',
      status: 'idle',
    };
    const warmLive = createTestLiveSession(warmMeta, { adapter: makeAdapterFor(warmSid, 1), adapterLastUsedAt: Date.now() });
    sessionManagerSeam(manager).sessions.set(warmSid, warmLive);

    await manager.prompt(warmSid, 'nightly scheduled run', undefined, undefined, undefined, 'cron');
    warmLive.adapter = undefined;
    warmLive.meta.status = 'closed';

    // 用户选择会话触发 warmUp 冷启动撞 model-unavailable：不应被历史 Cron lastContext 误拦，自动切到 2 号 Pro 槽启动成功
    failSlot1Start = true;
    await manager.warmUp(warmSid);
    expect(manager.metaOf(warmSid)?.antigravityAccountSlot).toBe(2);
    expect(warmLive.adapter).toBeDefined();
    expect(startedSlots.get(warmSid)).toEqual([1, 2]);

    // 2) 真正的 origin='cron' 冷启动撞 model-unavailable（即便 start 期间交错 turn.ended 清掉 Attempt）：仍禁止切号
    const cronColdSid = 's-cron-cold-start-blocked';
    const cronColdMeta: SessionMeta = {
      ...fakeMeta(cronColdSid),
      modelId: 'gemini-4-hydrogen',
      antigravityAccountSlot: 1,
      status: 'closed',
    };
    sessionManagerSeam(manager).sessions.set(cronColdSid, createTestLiveSession(cronColdMeta));
    emitInterleavedTurnEndOnStart = true;
    await expect(
      manager.prompt(cronColdSid, 'scheduled cold start', undefined, undefined, undefined, 'cron'),
    ).rejects.toThrow(/not among the models available/);
    expect(manager.metaOf(cronColdSid)?.antigravityAccountSlot).toBe(1);
    expect(startedSlots.get(cronColdSid)).toEqual([1]);
  }, 60_000);

  it('非 Prompt warmUp 启动在途时被定时 Cron 汇合：无论在 start 前还是 findFailover 等待期间汇入且 Attempt 被清，均禁止切号留原槽', async () => {
    const proOnlyUsage = `
const home = process.env.GEMINI_HOME ?? '';
const isPro = home.includes('slot-2');
const groups = [
  { name: 'Gemini Models', buckets: [
    { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
  ] },
  ...(isPro ? [
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '2030-01-01T00:00:00Z' },
    ] },
  ] : []),
];
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups } } } }) + '\\n');
`;
    writeFileSync(join(state.dir, 'usage.cjs'), proOnlyUsage);
    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath: join(state.dir, 'usage.cjs'),
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    manager = managerWithSettings();
    const findFailoverSpy = vi.spyOn(pool, 'findFailover');

    // 场景 A：warmUp 先进入 start() 等待（opts=undefined），Cron 汇合进 s.starting 后交错 turn.ended 清 Attempt，再报 model-unavailable
    let releaseStartA!: () => void;
    let startAEntered!: () => void;
    const startAEnteredP = new Promise<void>((r) => { startAEntered = r; });
    const startAGate = new Promise<void>((r) => { releaseStartA = r; });
    const startedSlotsA: number[] = [];

    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta): Promise<FacetedEngineAdapter> => ({
      commandsReady: Promise.resolve(),
      async start() {
        const slot = m.antigravityAccountSlot ?? 1;
        startedSlotsA.push(slot);
        if (m.id === 's-coalesce-pre-failover' && slot === 1) {
          startAEntered();
          await startAGate;
          sessionManagerSeam(manager!).onEngineEvent(m.id, { type: 'turn.ended', turnId: 77, stopReason: 'end_turn', durationMs: 1 });
          throw Object.assign(new Error('selected model "gemini-4-hydrogen" is not among the models available to this account'), {
            code: 'antigravity-model-unavailable',
          });
        }
        return { engineSessionId: `conv-${m.id}-slot-${slot}` };
      },
      async prompt() {},
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    }));

    const sidA = 's-coalesce-pre-failover';
    const liveA = createTestLiveSession({
      ...fakeMeta(sidA),
      modelId: 'gemini-4-hydrogen',
      antigravityAccountSlot: 1,
      status: 'closed',
    });
    sessionManagerSeam(manager).sessions.set(sidA, liveA);

    const warmPromiseA = manager.warmUp(sidA);
    await startAEnteredP;
    expect(liveA.starting).toBeDefined();
    // 定时 Cron 汇合进 warmUp 已开启的 s.starting
    const cronPromiseA = manager.prompt(sidA, 'coalesced scheduled cron', undefined, undefined, undefined, 'cron');
    // 让 Cron prompt 执行到 ensureRuntime 汇合点
    await new Promise((r) => setTimeout(r, 20));
    releaseStartA();
    await expect(cronPromiseA).rejects.toThrow(/not among the models available/);
    await warmPromiseA;

    expect(findFailoverSpy).not.toHaveBeenCalled();
    expect(manager.metaOf(sidA)?.antigravityAccountSlot).toBe(1);
    expect(startedSlotsA).toEqual([1]);

    // 场景 B：warmUp 已经进入 await findFailover 期间，Cron 才汇合进 s.starting 且 Attempt 被清 → findFailover 返回后实时重查仍拒绝切号
    let probeBStarted!: () => void;
    const probeBStartedP = new Promise<void>((r) => { probeBStarted = r; });
    let releaseProbeB!: (res: { kind: 'switch'; slot: 2 }) => void;
    const probeBGate = new Promise<{ kind: 'switch'; slot: 2 }>((r) => { releaseProbeB = r; });
    findFailoverSpy.mockImplementationOnce(async () => {
      probeBStarted();
      return probeBGate;
    });

    const sidB = 's-coalesce-during-failover';
    const startedSlotsB: number[] = [];
    sessionManagerSeam(manager).setBuildAdapter(async (m: SessionMeta): Promise<FacetedEngineAdapter> => ({
      commandsReady: Promise.resolve(),
      async start() {
        const slot = m.antigravityAccountSlot ?? 1;
        startedSlotsB.push(slot);
        if (slot === 1) {
          throw Object.assign(new Error('selected model "gemini-4-hydrogen" is not among the models available to this account'), {
            code: 'antigravity-model-unavailable',
          });
        }
        return { engineSessionId: `conv-${m.id}-slot-${slot}` };
      },
      async prompt() {},
      async cancel() {}, async setModel() {}, async setMode() {}, async setPlanMode() {}, answerPermission() {}, async dispose() {},
    }));
    const liveB = createTestLiveSession({
      ...fakeMeta(sidB),
      modelId: 'gemini-4-hydrogen',
      antigravityAccountSlot: 1,
      status: 'closed',
    });
    sessionManagerSeam(manager).sessions.set(sidB, liveB);

    const warmPromiseB = manager.warmUp(sidB);
    await probeBStartedP;
    expect(liveB.starting).toBeDefined();
    // 仅在 findFailover 进行中 Cron 才汇合进 s.starting，随后交错 turn.ended 清掉 Attempt
    const cronPromiseB = manager.prompt(sidB, 'late coalesced cron', undefined, undefined, undefined, 'cron');
    await new Promise((r) => setTimeout(r, 20));
    sessionManagerSeam(manager).onEngineEvent(sidB, { type: 'turn.ended', turnId: 78, stopReason: 'end_turn', durationMs: 1 });
    releaseProbeB({ kind: 'switch', slot: 2 });
    await expect(cronPromiseB).rejects.toThrow(/not among the models available/);
    await warmPromiseB;

    expect(manager.metaOf(sidB)?.antigravityAccountSlot).toBe(1);
    expect(startedSlotsB).toEqual([1]);

    // 验证启动收尾后 activeStarts 已彻底清理：随后无 Cron 参与的 warmUp 仍可正常切到 2 号槽
    findFailoverSpy.mockRestore();
    liveB.modelFailureCount?.clear();
    await manager.warmUp(sidB);
    expect(manager.metaOf(sidB)?.antigravityAccountSlot).toBe(2);
    expect(startedSlotsB).toEqual([1, 1, 2]);
  }, 60_000);

  it('关闭 antigravityAutoSwitch 时，XAgent 与无头自动任务从总集选 Pro 模型仍开局路由到支持槽（不受 Free 父槽/默认槽束缚）', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const slot2TokenDir = join(state.dir, 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli');
    mkdirSync(slot2TokenDir, { recursive: true });
    writeFileSync(join(slot2TokenDir, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'pro@example.com' }));

    const pool = antigravityAccountPool({
      rootDir: join(state.dir, 'antigravity'),
      cliPath,
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      k1,
    );
    rememberAntigravityCatalog(
      [
        { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] },
        { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] },
      ],
      k2,
    );

    const offSettings = () => ({ ...settings(), antigravityAutoSwitch: false });
    manager = new SessionManager(
      { get: offSettings } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );

    try {
      // 父会话绑在 Free 槽 1
      const parentId = 's-parent-free';
      sessionManagerSeam(manager).sessions.set(
        parentId,
        createTestLiveSession({ ...fakeMeta(parentId), antigravityAccountSlot: 1, modelId: 'gemini-3-flash' }),
      );

      // 1) XAgent 从池级总集选了仅槽 2 支持的 claude-opus-4-6 → 开局直接落到槽 2（绝不继承不支持的父槽 1）
      const xagentChild = await manager.create({
        engine: 'antigravity',
        cwd: '',
        modelId: 'claude-opus-4-6',
        derivedKind: 'xagent',
        parentSessionId: parentId,
        title: 'xagent-pro',
      });
      expect(xagentChild.antigravityAccountSlot).toBe(2);

      // 2) 无头自动任务（scheduleAntigravitySlot: true）从池级总集选了 claude-opus-4-6 → 开局直接落到槽 2
      const cronSession = await manager.create({
        engine: 'antigravity',
        cwd: '',
        modelId: 'claude-opus-4-6',
        title: '⏰ agy-pro-cron',
        scheduleAntigravitySlot: true,
      });
      expect(cronSession.antigravityAccountSlot).toBe(2);

      // 3) 若 XAgent 选的模型父槽 1 也支持，且槽 1 能力面更窄（1 模型 < 槽 2 的 2 模型），Best-Fit 优先留槽 1
      const xagentBasic = await manager.create({
        engine: 'antigravity',
        cwd: '',
        modelId: 'gemini-3-flash',
        derivedKind: 'xagent',
        parentSessionId: parentId,
        title: 'xagent-basic',
      });
      expect(xagentBasic.antigravityAccountSlot).toBe(1);
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }
  }, 60_000);

  it('存在 403/ToS 受限槽全池熔断时，XAgent 与无头自动任务建会话禁止经 fallbackAgySlot 跨槽绕过熔断', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const agyDir = join(state.dir, 'antigravity');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeSlot: 1,
        slots: [1, 2, 3],
        accounts: { 3: { restrictedAt: Date.now() } },
      }),
    );
    antigravityAccountPool({
      rootDir: agyDir,
      cliPath,
      isolatedCredentialsSupported: true,
    });

    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
      k2,
    );

    const offSettings = () => ({ ...settings(), antigravityAutoSwitch: false });
    manager = new SessionManager(
      { get: offSettings } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );

    try {
      const parentId = 's-parent-restricted';
      sessionManagerSeam(manager).sessions.set(
        parentId,
        createTestLiveSession({ ...fakeMeta(parentId), antigravityAccountSlot: 1, modelId: 'gemini-3-flash' }),
      );

      const xagentChild = await manager.create({
        engine: 'antigravity',
        cwd: '',
        modelId: 'claude-opus-4-6',
        derivedKind: 'xagent',
        parentSessionId: parentId,
        title: 'xagent-restricted-pool',
      });
      // 全池熔断期间既不继承不兼容父槽，也绝不借道 fallbackAgySlot 路由到槽 2
      expect(xagentChild.antigravityAccountSlot).toBeUndefined();

      const cronChild = await manager.create({
        engine: 'antigravity',
        cwd: '',
        modelId: 'claude-opus-4-6',
        title: '⏰ cron-restricted-pool',
        scheduleAntigravitySlot: true,
      });
      expect(cronChild.antigravityAccountSlot).toBeUndefined();
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }
  }, 60_000);

  it('建会话时对目标槽不支持的 effort 自动钳制，且 XAgent 不继承已登出/不可用的父槽', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const agyDir = join(state.dir, 'antigravity');
    // 移除 beforeEach 预置的槽 3 凭据，真实模拟槽 3 已退出登录
    rmSync(join(agyDir, 'accounts', 'slot-3'), { recursive: true, force: true });
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeSlot: 1,
        slots: [1, 2, 3],
        accounts: { 3: { loggedOutAt: Date.now() } },
      }),
    );
    antigravityAccountPool({
      rootDir: agyDir,
      cliPath,
      isolatedCredentialsSupported: true,
    });

    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
      k2,
    );

    const offSettings = () => ({ ...settings(), antigravityAutoSwitch: false });
    manager = new SessionManager(
      { get: offSettings } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );

    try {
      // 1) 父会话绑在已登出的槽 3 → XAgent 子会话不能继承槽 3，而应落到健康支持槽 2 且将 xhigh 钳制到 high
      const parentId = 's-parent-logged-out';
      sessionManagerSeam(manager).sessions.set(
        parentId,
        createTestLiveSession({ ...fakeMeta(parentId), antigravityAccountSlot: 3, modelId: 'claude-opus-4-6' }),
      );
      const child = await manager.create({
        engine: 'antigravity',
        cwd: '',
        modelId: 'claude-opus-4-6',
        effort: 'xhigh',
        derivedKind: 'xagent',
        parentSessionId: parentId,
        title: 'xagent-clamp-effort',
      });
      expect(child.antigravityAccountSlot).toBe(2);
      expect(child.effort).toBe('high');

      // 2) 空会话原地切换目标模型到槽 1 不支持的模型 → 切换绑定槽位并广播 session.meta.antigravityAccountSlot
      const emptyId = 's-empty-inplace';
      sessionManagerSeam(manager).sessions.set(
        emptyId,
        createTestLiveSession({ ...fakeMeta(emptyId), antigravityAccountSlot: 1, modelId: 'gemini-3-flash', status: 'closed' }),
      );
      const emittedPatches: Array<Record<string, unknown>> = [];
      const unsubscribe = manager.domainEvents.onEnvelopeBatch((batch) => {
        for (const env of batch) {
          if (env.sessionId === emptyId && env.event.type === 'session.meta') {
            emittedPatches.push(env.event.patch as Record<string, unknown>);
          }
        }
      });
      try {
        const switched = await manager.forkToEngine(emptyId, 'antigravity', { modelId: 'claude-opus-4-6' });
        await new Promise((r) => setTimeout(r, 30));
        expect(switched.antigravityAccountSlot).toBe(2);
        expect(emittedPatches.some((p) => p.antigravityAccountSlot === 2)).toBe(true);
      } finally {
        unsubscribe();
      }
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }
  }, 60_000);

  it('rehomeAntigravitySlotForModel 在关闭 antigravityAutoSwitch 时可为复用会话/定时任务换绑支持槽，且遵守 403 全池熔断', async () => {
    const cliPath = join(state.dir, 'usage.cjs');
    const agyDir = join(state.dir, 'antigravity');
    const pool = antigravityAccountPool({
      rootDir: agyDir,
      cliPath,
      isolatedCredentialsSupported: true,
    });
    pool.setActiveSlot(1);

    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
      k2,
    );

    const offSettings = () => ({ ...settings(), antigravityAutoSwitch: false });
    manager = new SessionManager(
      { get: offSettings } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );

    try {
        const sid = 's-rehome-xagent';
        sessionManagerSeam(manager).sessions.set(
          sid,
          createTestLiveSession({
            ...fakeMeta(sid),
            antigravityAccountSlot: 1,
            modelId: 'gemini-3-flash',
            effort: 'xhigh',
            engineSessionId: 'old-conv-slot-1',
            status: 'idle',
          }),
        );
        const patches: Array<Record<string, unknown>> = [];
        const off = manager.domainEvents.onEnvelopeBatch((batch) => {
          for (const env of batch) {
            if (env.sessionId === sid && env.event.type === 'session.meta') {
              patches.push(env.event.patch as Record<string, unknown>);
            }
          }
        });
        try {
          // antigravityAutoSwitch = false 时仍能为复用会话换绑到支持 claude-opus-4-6 的槽 2，并同步向下钳制越界 effort（xhigh→high）
          const moved = await manager.rehomeAntigravitySlotForModel(sid, 'claude-opus-4-6', 'xhigh');
          await new Promise((r) => setTimeout(r, 30));
          expect(moved).toBe(true);
          expect(manager.metaOf(sid)?.antigravityAccountSlot).toBe(2);
          expect(manager.metaOf(sid)?.effort).toBe('high');
          expect(manager.metaOf(sid)?.engineSessionId).toBeUndefined();
          expect(patches.some((p) => p.antigravityAccountSlot === 2 && p.effort === 'high')).toBe(true);
          // setModel + setEffort 同样对目标槽做向下钳制
          await manager.setModel(sid, 'claude-opus-4-6');
          manager.setEffort(sid, 'xhigh');
          expect(manager.metaOf(sid)?.effort).toBe('high');
        } finally {
          off();
        }
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }

    // 403/ToS 全池熔断场景：rehomeAntigravitySlotForModel 拒绝跨槽换绑
    await manager.disposeAll();
    manager = undefined;
    await disposeAntigravityAccountPool();
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeSlot: 1,
        slots: [1, 2, 3],
        accounts: { 3: { restrictedAt: Date.now() } },
      }),
    );
    antigravityAccountPool({
      rootDir: agyDir,
      cliPath,
      isolatedCredentialsSupported: true,
    });
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low'] }],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
      k2,
    );
    manager = new SessionManager(
      { get: offSettings } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );
    try {
      const sid = 's-rehome-restricted';
      sessionManagerSeam(manager).sessions.set(
        sid,
        createTestLiveSession({
          ...fakeMeta(sid),
          antigravityAccountSlot: 1,
          modelId: 'gemini-3-flash',
          status: 'idle',
        }),
      );
      const moved = await manager.rehomeAntigravitySlotForModel(sid, 'claude-opus-4-6');
      expect(moved).toBe(false);
      expect(manager.metaOf(sid)?.antigravityAccountSlot).toBe(1);
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }
  }, 60_000);

  it('Round 2 回归：fork 将 auth-required 不可用槽重路由且不让健康冷槽降级到冷却实证槽；冷关会话按槽失效迁移自动夹紧 effort', async () => {
    const cliPath = join(state.dir, 'fake-agy-r2.cjs');
    const agyDir = join(state.dir, 'antigravity');
    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);
    mkdirSync(join(agyDir, 'accounts', 'slot-1', 'home', '.gemini'), { recursive: true });
    writeFileSync(join(agyDir, 'accounts', 'slot-1', 'home', '.gemini', 'oauth_creds.json'), '{}');
    mkdirSync(join(agyDir, 'accounts', 'slot-2', 'home', '.gemini'), { recursive: true });
    writeFileSync(join(agyDir, 'accounts', 'slot-2', 'home', '.gemini', 'oauth_creds.json'), '{}');

    // 1) slot 2 处于 auth-required（hasSlot=true, loggedOut=false, isSlotUsable=false）→ fork 应自动改路由到可用槽 1 并夹紧 effort
    const now = Date.now();
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeSlot: 1,
        slots: [1, 2],
        accounts: { 2: { authRequiredAt: now + 60_000 } },
      }),
    );
    antigravityAccountPool({
      rootDir: agyDir,
      cliPath,
      isolatedCredentialsSupported: true,
    });
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high'], defaultEffort: 'high' }],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'xhigh' }],
      k2,
    );
    manager = new SessionManager(
      { get: () => ({ ...settings(), antigravityCliPath: cliPath, antigravityAutoSwitch: false }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );
    try {
      const srcId = 's-fork-auth-req';
      sessionManagerSeam(manager).sessions.set(
        srcId,
        createTestLiveSession({
          ...fakeMeta(srcId),
          antigravityAccountSlot: 2,
          modelId: 'gemini-3-flash',
          effort: 'xhigh',
          status: 'closed',
        }),
      );
      const forked = await manager.fork(srcId);
      expect(forked.antigravityAccountSlot).toBe(1);
      expect(forked.effort).toBe('high');

      // 2) 冷关会话按槽失效迁移（slot 2 -> slot 1）时，即使目标槽支持同模型也必须夹紧不支持的 effort
      const coldId = 's-cold-migrate-clamp';
      sessionManagerSeam(manager).sessions.set(
        coldId,
        createTestLiveSession({
          ...fakeMeta(coldId),
          antigravityAccountSlot: 2,
          modelId: 'gemini-3-flash',
          effort: 'xhigh',
          status: 'closed',
        }),
      );
      await sessionManagerSeam(manager).runtimeLifecycle.reconcileInvalidatedAntigravitySlot(2, 'logged-out');
      expect(manager.metaOf(coldId)?.antigravityAccountSlot).toBe(1);
      expect(manager.metaOf(coldId)?.effort).toBe('high');
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }

    // 3) slot 1 目录冷态（unknown），唯一目录实证槽 2 处于 429 冷却 → fork 保留健康源槽 1，不降级到冷却槽 2
    await manager.disposeAll();
    manager = undefined;
    await disposeAntigravityAccountPool();
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeSlot: 1,
        slots: [1, 2],
        accounts: { 2: { cooldowns: { thirdParty: Date.now() + 60_000 } } },
      }),
    );
    antigravityAccountPool({
      rootDir: agyDir,
      cliPath,
      isolatedCredentialsSupported: true,
    });
    rememberAntigravityCatalog(
      [{ slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['high'] }],
      k2,
    );
    manager = new SessionManager(
      { get: () => ({ ...settings(), antigravityCliPath: cliPath, antigravityAutoSwitch: false }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );
    try {
      const srcId = 's-fork-cold-keep';
      sessionManagerSeam(manager).sessions.set(
        srcId,
        createTestLiveSession({
          ...fakeMeta(srcId),
          antigravityAccountSlot: 1,
          modelId: 'claude-opus-4-6',
          status: 'closed',
        }),
      );
      const forked = await manager.fork(srcId);
      expect(forked.antigravityAccountSlot).toBe(1);
    } finally {
      forgetAntigravityCatalog(k2);
    }
  }, 60_000);

  it('Round 3 回归：setModel 快速连切在 modelWriteChains 内按终态夹紧 effort、clearAntigravityRuntimeModels 按槽精准清理，且 coldClosed 迁移并发启动 adapter 不泄漏', async () => {
    const cliPath = join(state.dir, 'fake-agy-r3.cjs');
    const agyDir = join(state.dir, 'antigravity');
    const k1 = antigravityCatalogKeyForSlot(cliPath, 1);
    const k2 = antigravityCatalogKeyForSlot(cliPath, 2);
    mkdirSync(join(agyDir, 'accounts', 'slot-1', 'home', '.gemini'), { recursive: true });
    writeFileSync(join(agyDir, 'accounts', 'slot-1', 'home', '.gemini', 'oauth_creds.json'), '{}');
    mkdirSync(join(agyDir, 'accounts', 'slot-2', 'home', '.gemini'), { recursive: true });
    writeFileSync(join(agyDir, 'accounts', 'slot-2', 'home', '.gemini', 'oauth_creds.json'), '{}');
    writeFileSync(
      join(agyDir, 'accounts.json'),
      JSON.stringify({ version: 1, activeSlot: 1, slots: [1, 2], accounts: {} }),
    );
    antigravityAccountPool({ rootDir: agyDir, cliPath, isolatedCredentialsSupported: true });
    rememberAntigravityCatalog(
      [
        { slug: 'model-a', displayName: 'Model A', efforts: ['low', 'high'], defaultEffort: 'high' },
        { slug: 'model-b', displayName: 'Model B', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'xhigh' },
      ],
      k1,
    );
    rememberAntigravityCatalog(
      [{ slug: 'model-a', displayName: 'Model A', efforts: ['low', 'high'], defaultEffort: 'high' }],
      k2,
    );
    manager = new SessionManager(
      { get: () => ({ ...settings(), antigravityCliPath: cliPath, antigravityAutoSwitch: false }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );
    try {
      // 1) 快速连切 model-a（仅 [low,high]）-> model-b（支持 xhigh）：Call 1 已被取代，不得把 effort 错降到 high
      let releaseFirstSetModel!: () => void;
      const firstSetModelGate = new Promise<void>((r) => {
        releaseFirstSetModel = r;
      });
      const adapterSetEffort = vi.fn();
      const adapter = {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: 'conv-r3' }; },
        async prompt() {},
        async cancel() {},
        async setModel(m: string) {
          if (m === 'model-a') await firstSetModelGate;
        },
        setEffort: adapterSetEffort,
        async setMode() {},
        async setPlanMode() {},
        answerPermission() {},
        async dispose() {},
      } as unknown as FacetedEngineAdapter;
      const sRapid = 's-r3-rapid-model';
      sessionManagerSeam(manager).sessions.set(
        sRapid,
        createTestLiveSession(
          { ...fakeMeta(sRapid), antigravityAccountSlot: 1, modelId: 'model-b', effort: 'xhigh', status: 'idle' },
          { adapter },
        ),
      );
      const p1 = manager.setModel(sRapid, 'model-a');
      const p2 = manager.setModel(sRapid, 'model-b');
      releaseFirstSetModel();
      await Promise.all([p1, p2]);
      expect(manager.metaOf(sRapid)?.modelId).toBe('model-b');
      expect(manager.metaOf(sRapid)?.effort).toBe('xhigh');
      expect(adapterSetEffort).not.toHaveBeenCalled();

      // 2) clearAntigravityRuntimeModels(2) 只清槽 2 与未绑槽的 runtimeSnaps.models/thinking，不动槽 1
      const sSlot1 = 's-r3-snap-1';
      const sSlot2 = 's-r3-snap-2';
      const sActive = 's-r3-snap-active';
      sessionManagerSeam(manager).sessions.set(sSlot1, createTestLiveSession({ ...fakeMeta(sSlot1), antigravityAccountSlot: 1 }));
      sessionManagerSeam(manager).sessions.set(sSlot2, createTestLiveSession({ ...fakeMeta(sSlot2), antigravityAccountSlot: 2 }));
      sessionManagerSeam(manager).sessions.set(sActive, createTestLiveSession({ ...fakeMeta(sActive), antigravityAccountSlot: undefined }));
      const snaps = (manager as unknown as { smState: { runtimeSnaps: Map<string, Record<string, unknown>> } }).smState.runtimeSnaps;
      for (const sid of [sSlot1, sSlot2, sActive]) {
        snaps.set(sid, {
          models: { current: 'model-b', available: ['model-a', 'model-b'] },
          thinking: { current: 'xhigh', available: ['low', 'high', 'xhigh'] },
          commands: [{ name: 'help', description: 'help' }],
        });
      }
      manager.clearAntigravityRuntimeModels(2);
      expect(snaps.get(sSlot1)?.models).toBeDefined();
      expect(snaps.get(sSlot1)?.thinking).toBeDefined();
      expect(snaps.get(sSlot2)?.models).toBeUndefined();
      expect(snaps.get(sSlot2)?.thinking).toBeUndefined();
      expect(snaps.get(sSlot2)?.commands).toBeDefined();
      expect(snaps.get(sActive)?.models).toBeUndefined();
      expect(snaps.get(sActive)?.thinking).toBeUndefined();

      // 3) coldClosed 迁移 await seedHistoryFor 期间若有并发方拉起 live adapter，必须落入 handover 路径释放旧 adapter（不留孤儿进程）
      const sColdRace = 's-r3-cold-race';
      const liveRec = createTestLiveSession({
        ...fakeMeta(sColdRace),
        antigravityAccountSlot: 2,
        modelId: 'model-a',
        status: 'closed',
      });
      sessionManagerSeam(manager).sessions.set(sColdRace, liveRec);
      const orphanDispose = vi.fn(async () => undefined);
      const injectedAdapter = {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: 'conv-orphan' }; },
        async prompt() {},
        async cancel() {},
        async setModel() {},
        async setMode() {},
        async setPlanMode() {},
        answerPermission() {},
        dispose: orphanDispose,
      } as unknown as FacetedEngineAdapter;
      const runtimeLifecycle = sessionManagerSeam(manager).runtimeLifecycle as unknown as {
        host: { seedHistoryFor: (id: string, opts: { replayOriginal: boolean }) => Promise<void> };
        reconcileInvalidatedAntigravitySlot: (slot: number, reason: 'removed' | 'logged-out') => Promise<void>;
      };
      const origSeed = runtimeLifecycle.host.seedHistoryFor;
      runtimeLifecycle.host.seedHistoryFor = vi.fn(async (id, opts) => {
        await origSeed(id, opts);
        if (id === sColdRace) liveRec.adapter = injectedAdapter;
      });
      try {
        await runtimeLifecycle.reconcileInvalidatedAntigravitySlot(2, 'logged-out');
      } finally {
        runtimeLifecycle.host.seedHistoryFor = origSeed;
      }
      expect(orphanDispose).toHaveBeenCalledTimes(1);
      expect(liveRec.adapter).toBeUndefined();
      expect(manager.metaOf(sColdRace)?.antigravityAccountSlot).toBe(1);
    } finally {
      forgetAntigravityCatalog(k1);
      forgetAntigravityCatalog(k2);
    }
  }, 60_000);

  it('Round 4 回归：clearAntigravityRuntimeModels 同步清 runtimeFolds 防旧 Pro 模型复活，且竞态 buildAdapter 不污染活 meta', async () => {
    manager = new SessionManager(
      { get: () => ({ ...settings(), antigravityAutoSwitch: false }) } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
      { entries: () => [], record: () => undefined } as never,
    );

    // 1) P1-1: 同槽降级/重登清运行时模型后，下一次 setModel 发出的 session.meta 不得从 runtimeFolds 复活旧 Pro 列表
    const sFold = 's-r4-fold-clear';
    const liveFold = createTestLiveSession(
      { ...fakeMeta(sFold), antigravityAccountSlot: 2, modelId: 'claude-opus-4-6', status: 'idle' },
      { adapterEpoch: 1 },
    );
    sessionManagerSeam(manager).sessions.set(sFold, liveFold);

    const emittedEnvelopes: Array<{ sessionId: string; event: EngineEvent; runtimePatch?: Record<string, unknown> }> = [];
    const offBatch = manager.domainEvents.onEnvelopeBatch((batch: readonly EngineEventEnvelope[]) => {
      for (const env of batch) emittedEnvelopes.push(env as unknown as typeof emittedEnvelopes[number]);
    });
    const eventRouter = (manager as unknown as {
      eventRouter: {
        onEngineEvent: (sid: string, ev: EngineEvent, epoch: number) => void;
        flushBatchNow: () => void;
      };
    }).eventRouter;
    eventRouter.onEngineEvent(
      sFold,
      {
        type: 'models.update',
        current: 'claude-opus-4-6',
        available: ['claude-opus-4-6', 'gemini-4-hydrogen'],
      },
      1,
    );
    eventRouter.onEngineEvent(
      sFold,
      { type: 'thinking.update', current: 'xhigh', available: ['low', 'high', 'xhigh'] },
      1,
    );
    eventRouter.onEngineEvent(
      sFold,
      { type: 'modes.update', current: 'default', available: ['default', 'auto'], planMode: false },
      1,
    );
    eventRouter.flushBatchNow();

    // 模拟同槽 Pro→Free 降级：清理槽 2 运行时模型与思考档
    manager.clearAntigravityRuntimeModels(2);
    emittedEnvelopes.length = 0;

    // 随后用户切换模型：session.meta 不应携带复活的旧 Pro models.available
    await manager.setModel(sFold, 'gemini-4-hydrogen');
    eventRouter.flushBatchNow();
    offBatch();
    const metaEnv = emittedEnvelopes.find((e) => e.sessionId === sFold && e.event.type === 'session.meta');
    expect(metaEnv).toBeDefined();
    expect(metaEnv?.runtimePatch?.models).toBeUndefined();
    expect(metaEnv?.runtimePatch?.thinking).toBeUndefined();

    // 2) Track 1 P2: buildAdapter 在途时被 close() 或空会话切引擎打断，迟到的 buildAdapter 不得改写活 s.meta
    const sCloseRace = 's-r4-build-close-race';
    const liveCloseRace = createTestLiveSession(
      {
        ...fakeMeta(sCloseRace),
        engine: 'antigravity',
        antigravityAccountSlot: undefined,
        effort: 'high',
        status: 'closed',
      },
      { adapterLastUsedAt: 0 },
    );
    sessionManagerSeam(manager).sessions.set(sCloseRace, liveCloseRace);

    let releaseBuild!: () => void;
    const buildEntered = Promise.withResolvers<void>();
    const staleDispose = vi.fn(async () => undefined);
    sessionManagerSeam(manager).setBuildAdapter(async (meta: SessionMeta) => {
      buildEntered.resolve();
      await new Promise<void>((r) => {
        releaseBuild = r;
      });
      // 模拟 antigravity.plugin.createAdapter 在 await 恢复后回写解析到的槽位与收敛后的 effort
      meta.antigravityAccountSlot = 2;
      meta.effort = 'low';
      return {
        commandsReady: Promise.resolve(),
        async start() { return { engineSessionId: 'stale-conv' }; },
        async prompt() {},
        async cancel() {},
        async setModel() {},
        async setMode() {},
        async setPlanMode() {},
        answerPermission() {},
        dispose: staleDispose,
      } as unknown as FacetedEngineAdapter;
    });
    const startPromise = sessionManagerSeam(manager).startRuntime(liveCloseRace);
    await Promise.race([
      buildEntered.promise,
      startPromise.then(() => {
        throw new Error('startRuntime resolved before reaching buildAdapter');
      }),
    ]);

    // 在 buildAdapter await 期间关闭会话（并模拟切引擎写回 claude + max）
    await manager.close(sCloseRace);
    liveCloseRace.meta.engine = 'claude';
    liveCloseRace.meta.effort = 'max';

    releaseBuild();
    await startPromise;

    expect(staleDispose).toHaveBeenCalledTimes(1);
    expect(liveCloseRace.adapter).toBeUndefined();
    expect(liveCloseRace.meta.engine).toBe('claude');
    expect(liveCloseRace.meta.antigravityAccountSlot).toBeUndefined();
    expect(liveCloseRace.meta.effort).toBe('max');
  }, 60_000);
});
