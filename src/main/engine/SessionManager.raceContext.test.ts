import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 128_000 }));
import { SessionManager } from './SessionManager';
import type { RaceContextSnapshot, RaceSessionHandover } from '@shared/raceContext';
import type { SessionMeta, UnifiedMessage } from '@shared/types';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(engineDefaults: Record<string, { modelId?: string; systemPrompt?: string }> = {}) {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-race-context-'));
  dirs.push(state.dir);
  const settings = { cnyRate: 7.2, workspaceAutoTrust: true, workspaces: [], engineDefaults, browserUse: { enabled: false }, mcpManager: false, mcpServers: [] };
  const sm = new SessionManager({ get: () => settings } as never, {} as never, {} as never, {} as never, {} as never, {} as never, { entries: () => [], record: () => undefined } as never);
  const calls: string[] = [];
  (sm as unknown as { startRuntime: (live: { meta: { id: string } }) => Promise<void> }).startRuntime = vi.fn(async (live) => {
    calls.push(live.meta.id);
    expect(sm.getMessages(live.meta.id)).toHaveLength(2);
  });
  return { sm, calls };
}
const messages: RaceSessionHandover['messages'] = [
  { kind: 'user', id: 'u', turnId: 1, text: 'q', createdAt: 1 },
  { kind: 'text', id: 'a', turnId: 1, text: 'a', streaming: false, createdAt: 2 },
];
function handover(channel: 'text' | 'native-file' | 'native-pending'): RaceSessionHandover {
  return {
    messages, window: 128_000, seedTokens: 10,
    receipt: { channel: channel === 'text' ? 'text' : 'native', turns: 1, seedCount: 2, chars: 20, ...(channel !== 'native-file' ? { pending: true } : {}) },
    handover: channel === 'text' ? { channel, seed: 'history seed' } : channel === 'native-file' ? { channel, engineSessionId: 'native-1' } : { channel },
  };
}
const snapshot: RaceContextSnapshot = { version: 1, raceId: 'r', mode: 'conversation', messages, seedCount: 2, turns: 1, createdAt: 1 };
async function createWithHandover(sm: SessionManager, channel: 'text' | 'native-file' | 'native-pending', req: Parameters<SessionManager['createRaceRole']>[0]): Promise<SessionMeta> {
  vi.spyOn(sm, 'prepareRaceContextHandover').mockImplementation(async () => handover(channel));
  return sm.createRaceRole(req, snapshot);
}

describe('SessionManager.create · 赛马历史预置', () => {
  it('文本档在同一新会话落库并设置继承边界，随后才启动运行时', async () => {
    const { sm, calls } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm' });
    expect(calls).toEqual([meta.id]);
    expect(meta.forkSeedCount).toBe(2);
    expect(meta.contextSeed).toContain('history seed');
    expect(meta.contextSeedIsHandover).toBe(true);
    expect(meta.branchSeedTokens).toBe(10);
    expect(meta.engineSessionId).toBeUndefined();
  });

  it('文本待注入只在真实 prompt 投递成功后结算', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    expect(sm.metaOf(meta.id)?.raceHandoverReceipt?.pending).toBe(true);
    const live = (sm as unknown as { sessions: Map<string, { adapter?: { prompt: () => Promise<void> }; meta: { status: string } }> }).sessions.get(meta.id)!;
    live.adapter = { prompt: vi.fn(async () => undefined) };
    live.meta.status = 'idle';
    await sm.prompt(meta.id, 'task');
    expect(sm.metaOf(meta.id)?.raceHandoverReceipt?.pending).toBeUndefined();
  });

  it('文件级与协议级原生通道不重复注入文本种子', async () => {
    const { sm } = setup();
    const file = await createWithHandover(sm, 'native-file', { engine: 'codex', cwd: '', modelId: 'm' });
    expect(file.engineSessionId).toBe('native-1');
    expect(file.contextSeed).toBeUndefined();
    expect(file.nativeHandoverPending).toBeUndefined();
    const pending = await createWithHandover(sm, 'native-pending', { engine: 'opencode', cwd: '', modelId: 'm' });
    expect(pending.nativeHandoverPending).toBe('opencode');
    expect(pending.contextSeed).toBeUndefined();
    expect(pending.forkSeedCount).toBe(2);
  });

  it('文本交接保持系统提示词在前，且上下文占用包含初始种子', async () => {
    const { sm } = setup({ kimi: { modelId: 'm', systemPrompt: 'SYSTEM_FIRST' } });
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm' });
    expect(meta.contextSeed?.startsWith('SYSTEM_FIRST')).toBe(true);
    expect(meta.contextSeed).toContain('history seed');
    expect(meta.branchSeedTokens).toBeGreaterThan(10);
  });

  it('交接种子未消费时降级 resume 不重复叠加历史', async () => {
    const { sm } = setup({ kimi: { modelId: 'm', systemPrompt: 'SYSTEM_FIRST' } });
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    const before = meta.contextSeed;
    const result = await (sm as unknown as { seedHistoryFor: (id: string) => Promise<{ wrote: boolean }> }).seedHistoryFor(meta.id);
    expect(result.wrote).toBe(false);
    expect(sm.metaOf(meta.id)?.contextSeed).toBe(before);
  });

  it('无交接标记的赛马种子也会重建而不是叠加', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    const live = (sm as unknown as { sessions: Map<string, { meta: { contextSeed?: string; contextSeedIsHandover?: boolean } }> }).sessions.get(meta.id)!;
    live.meta.contextSeed = 'UNMARKED_HISTORY';
    live.meta.contextSeedIsHandover = undefined;
    const invoke = (): Promise<{ wrote: boolean }> => (sm as unknown as { seedHistoryFor: (id: string) => Promise<{ wrote: boolean }> }).seedHistoryFor(meta.id);
    await invoke();
    const once = live.meta.contextSeed;
    expect(once).not.toContain('UNMARKED_HISTORY');
    await invoke();
    expect(live.meta.contextSeed).toBe(once);
  });

  it('生产快照在 create 内使用最终 scratch cwd 与引擎默认模型准备原生交接', async () => {
    const { sm } = setup({ codex: { modelId: 'default-model' } });
    const prepare = vi.spyOn(sm, 'prepareRaceContextHandover').mockImplementation(async () => handover('native-file'));
    const meta = await sm.createRaceRole({ engine: 'codex', cwd: '', modelId: undefined }, snapshot);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]?.[2]).toBe('default-model');
    expect(prepare.mock.calls[0]?.[3]).toBe(meta.cwd);
    expect(meta.cwd).toContain(meta.id);
    expect(meta.engineSessionId).toBe('native-1');
  });

  it('活动摘要不回读继承正文，只读角色新产出', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    expect(sm.getLiveSnippet(meta.id)).toBeUndefined();
    const fresh: UnifiedMessage = { kind: 'text', id: 'new', turnId: 2, text: 'new output', streaming: false, createdAt: 3 };
    await sm.saveMessages(meta.id, [...messages, fresh]);
    expect(sm.getLiveSnippet(meta.id)).toBe('new output');
  });

  it('全局搜索不重复索引赛马角色的宿主副本', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    expect(await sm.search({ query: 'q' })).toEqual([]);
    await sm.saveMessages(meta.id, [...messages, { kind: 'text', id: 'new', turnId: 2, text: 'unique-role-output', streaming: false, createdAt: 3 }]);
    const hits = await sm.search({ query: 'unique-role-output' });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sessionId).toBe(meta.id);
  });
});
