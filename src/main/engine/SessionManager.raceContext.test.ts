import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./modelContextWindow', () => ({ resolveModelContextWindow: async () => 128_000 }));
import { SessionManager } from './SessionManager';
import type { RaceContextSnapshot, RaceSessionHandover } from '@shared/raceContext';
import { estimateSeedTokens } from './historySeed';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import {
  createTestSessionManager,
  makeFakeEngineAdapter,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup(engineDefaults: Record<string, { modelId?: string; systemPrompt?: string }> = {}) {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-race-context-'));
  dirs.push(state.dir);
  const { sm } = createTestSessionManager(state.dir, { engineDefaults, mcpManager: false });
  const calls: string[] = [];
  sessionManagerSeam(sm).setStartRuntime(async (live) => {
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
    expect(meta.branchSeedTokens).toBe(estimateSeedTokens(meta.contextSeed!));
    expect(meta.engineSessionId).toBeUndefined();
  });

  it('文本待注入只在真实 prompt 投递成功后结算', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    expect(sm.metaOf(meta.id)?.raceHandoverReceipt?.pending).toBe(true);
    const live = sessionManagerSeam(sm).sessions.get(meta.id)!;
    live.adapter = makeFakeEngineAdapter({ prompt: vi.fn(async () => undefined) });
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
    expect(meta.branchSeedTokens).toBe(estimateSeedTokens(meta.contextSeed!));
    expect(meta.branchSeedTokens!).toBeGreaterThan(estimateSeedTokens('history seed'));
  });

  it('交接种子未消费时降级 resume 不重复叠加历史', async () => {
    const { sm } = setup({ kimi: { modelId: 'm', systemPrompt: 'SYSTEM_FIRST' } });
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    const before = meta.contextSeed;
    const result = await sessionManagerSeam(sm).seedHistoryFor(meta.id);
    expect(result.wrote).toBe(false);
    expect(sm.metaOf(meta.id)?.contextSeed).toBe(before);
  });

  it('无交接标记的赛马种子也会重建而不是叠加', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    const live = sessionManagerSeam(sm).sessions.get(meta.id)!;
    live.meta.contextSeed = 'UNMARKED_HISTORY';
    live.meta.contextSeedIsHandover = undefined;
    const invoke = (): Promise<{ wrote: boolean }> => sessionManagerSeam(sm).seedHistoryFor(meta.id);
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

  it('活动摘要不回读继承正文，只读角色新产出，且未驻留会话零同步冷载', async () => {
    const { sm } = setup();
    const meta = await createWithHandover(sm, 'text', { engine: 'kimi', cwd: '', modelId: 'm', raceId: 'r' });
    expect(sm.getLiveSnippet(meta.id)).toBeUndefined();
    const fresh: UnifiedMessage = { kind: 'text', id: 'new', turnId: 2, text: 'new output', streaming: false, createdAt: 3 };
    await sm.saveMessages(meta.id, [...messages, fresh]);
    expect(sm.getLiveSnippet(meta.id)).toBe('new output');

    // 淘汰后 getLiveSnippet 必须直接返回 undefined，不得触发 messageStore.get 同步冷加载
    const store = sessionManagerSeam(sm).messageStore;
    await store.evict(meta.id);
    expect(store.isResident(meta.id)).toBe(false);
    const getSpy = vi.spyOn(store, 'get');
    expect(sm.getLiveSnippet(meta.id)).toBeUndefined();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('普通用户冷会话 prompt 不为 preAnnouncedTail / 原生切号预读全量 getMessages（且正常完成投递）', async () => {
    const { sm } = setup();
    const created = await sm.create({ engine: 'kimi', cwd: state.dir });
    const store = sessionManagerSeam(sm).messageStore;
    await sm.saveMessages(created.id, [
      { kind: 'user', id: 'u1', turnId: 1, text: 'old', createdAt: 1 },
      { kind: 'text', id: 't1', turnId: 1, text: 'reply', streaming: false, createdAt: 2 },
    ]);
    await store.evict(created.id);
    expect(store.isResident(created.id)).toBe(false);

    const promptMock = vi.fn(async () => undefined);
    const adapter = makeFakeEngineAdapter({ prompt: promptMock });
    sessionManagerSeam(sm).setStartRuntime(async (live) => {
      live.adapter = adapter;
      live.meta.status = 'idle';
    });
    const getSpy = vi.spyOn(store, 'get');
    const result = await sm.prompt(created.id, 'hello', undefined, undefined, 'u2', 'user');
    expect(result).toBeDefined();
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('赛马自动续发冷会话 prompt（needRaceTailCheck）仍读取 preAnnouncedTail', async () => {
    const { sm } = setup();
    const created = await sm.create({ engine: 'kimi', cwd: state.dir, raceId: 'race-1' });
    const store = sessionManagerSeam(sm).messageStore;
    await sm.saveMessages(created.id, [
      { kind: 'user', id: 'u1', turnId: 1, text: 'tail-user', createdAt: 1 },
    ]);
    await store.evict(created.id);
    expect(store.isResident(created.id)).toBe(false);

    const promptMock = vi.fn(async () => undefined);
    const adapter = makeFakeEngineAdapter({ prompt: promptMock });
    sessionManagerSeam(sm).setStartRuntime(async (live) => {
      live.adapter = adapter;
      live.meta.status = 'idle';
    });
    const getSpy = vi.spyOn(store, 'get');
    await sm.prompt(created.id, 'auto-continue', undefined, undefined, undefined, 'auto');
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledWith(created.id);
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
