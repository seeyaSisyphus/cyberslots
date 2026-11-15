import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';

import { antigravityAccountPool, disposeAntigravityAccountPool } from '../providers/antigravity/accountPool';
import type { AntigravityAdapterOptions } from './antigravity/AntigravityAdapter';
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
  rmSync(state.dir, { recursive: true, force: true });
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

function settings() {
  return {
    workspaces: [], notifications: {}, errorRetry: { enabled: false },
    browserUse: { enabled: false }, computerUse: false, mcpManager: false, mcpServers: [], engineDefaults: {},
    antigravityAutoSwitch: true, antigravityCliPath: join(state.dir, 'usage.cjs'),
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
      expect(manager!.getMessages(id).some((message) => message.kind === 'system' && message.text.includes('账号 2'))).toBe(true);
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
    manager = managerWithSettings();
    const id = 's-handover-host';
    const closedEvents: string[] = [];
    const emitted: EngineEvent[] = [];
    manager.onSessionClosed = (sid) => closedEvents.push(sid);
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
      (manager as unknown as { onEngineEvent: (sid: string, e: EngineEvent) => void }).onEngineEvent(id, ev);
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
});
