import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
vi.mock('electron', () => ({ app: { getPath: () => state.dir }, BrowserWindow: class {}, powerMonitor: { on: () => undefined }, safeStorage: { isEncryptionAvailable: () => false } }));
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../engine/antigravity/agyAccounts', () => ({ preSwitchAgyIfLagging: vi.fn() }));

import { RaceManager } from './RaceManager';
import { RaceNotDeliveredError, shouldRetryTurnError } from './raceChainError';
import type { SessionCreateRequest } from '@shared/ipc';
import type { RaceContextSnapshot } from '@shared/raceContext';
import type { UnifiedMessage } from '@shared/types';

function setup(prepareDir?: (dir: string) => void, reuseDir = false, hostAlive = false) {
  if (!reuseDir) {
    state.dir = mkdtempSync(join(tmpdir(), 'race-manager-context-'));
    dirs.push(state.dir);
  }
  prepareDir?.(state.dir);
  const created: SessionCreateRequest[] = [];
  const prepared: RaceContextSnapshot[] = [];
  const snapshotTitles: string[] = [];
  const sessions = {
    list: () => hostAlive ? [{ id: 'host' }] : [],
    getMessages: vi.fn((): UnifiedMessage[] => [
      { kind: 'user', id: 'u1', turnId: 1, text: 'host question', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'host answer', streaming: false, createdAt: 2 },
    ]),
    releaseRaceContext: () => undefined,
    metaOf: () => ({ forkSeedCount: 1 }),
    automatedPromptBlockingStatus: () => undefined,
    announceUser: vi.fn(),
    prompt: vi.fn(async (): Promise<{ delivered: boolean; reason?: 'aborted' | 'superseded' }> => ({ delivered: true })),
    prepareRaceContextHandover: async (snapshot: RaceContextSnapshot) => {
      prepared.push(snapshot);
      return { messages: snapshot.messages, receipt: { channel: 'text' as const, turns: 1, seedCount: 2, chars: 50 }, handover: { channel: 'text' as const, seed: 'seed' } };
    },
    createRaceRole: async (req: SessionCreateRequest, snapshot?: RaceContextSnapshot) => {
      created.push(req);
      if (snapshot) {
        prepared.push(snapshot);
        if (req.title) snapshotTitles.push(req.title);
      }
      return { id: `role-${created.length}` };
    },
    persistMetas: () => undefined,
    linkRaceRoleFamilies: () => undefined,
    setRaceLookup: () => undefined,
  };
  const manager = new RaceManager(sessions as never, { get: () => ({ race: { roles: {} } }) } as never);
  return { manager, created, prepared, snapshotTitles, hostMessages: sessions.getMessages, rawMessages: sessions.getMessages, announceUser: sessions.announceUser, promptMock: sessions.prompt };
}
const roles = {
  racerA: { engine: 'codex' as const, modelId: 'a' }, racerB: { engine: 'codex' as const, modelId: 'b' },
  judge: { engine: 'codex' as const, modelId: 'j' }, builder: { engine: 'codex' as const, modelId: 'x' }, auditor: { engine: 'codex' as const, modelId: 'x' },
};

describe('RaceManager · 冻结历史接线', () => {
  it('conversation 在同一次创建中预置历史，builder/auditor 不加载，重试使用同一快照', async () => {
    const { manager, created, prepared, snapshotTitles, hostMessages } = setup();
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    created.length = 0;
    prepared.length = 0;
    expect(group.contextSnapshotId).toBe(group.id);
    expect(group.contextSeed).toBeUndefined();
    const a = await manager.spawn({ role: 'racerA', raceId: group.id, engine: 'codex', cwd: '/work', modelId: 'a', permissionMode: 'default', planMode: true, title: 'A', parentSessionId: 'host' });
    const builder = await manager.spawn({ role: 'builder', raceId: group.id, engine: 'codex', cwd: '/work', modelId: 'x', permissionMode: 'default', planMode: false, title: 'B', parentSessionId: 'host' });
    expect(a).toMatch(/^role-/);
    expect(builder).toMatch(/^role-/);
    expect(prepared[0]?.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(prepared[0]?.messages.every((m) => m.turnId > 0)).toBe(true);
    expect(snapshotTitles).toContain('A');
    expect(snapshotTitles).not.toContain('B');
    await manager.spawn({ role: 'judge', raceId: group.id, engine: 'opencode', cwd: '/work', modelId: 'j', permissionMode: 'default', planMode: true, title: 'J', parentSessionId: 'host' });
    await manager.spawn({ role: 'preJudge', raceId: group.id, engine: 'kimi', cwd: '/work', modelId: 'p', permissionMode: 'auto', planMode: false, title: 'P', parentSessionId: 'host' });
    await manager.spawn({ role: 'auditor', raceId: group.id, engine: 'codex', cwd: '/work', modelId: 'x', permissionMode: 'default', planMode: true, title: 'AU', parentSessionId: 'host' });
    expect(snapshotTitles).toContain('J');
    expect(snapshotTitles).toContain('P');
    expect(snapshotTitles).not.toContain('AU');
    await manager.spawn({ role: 'racerA', raceId: group.id, engine: 'antigravity', cwd: '/work', modelId: 'ag', permissionMode: 'auto', planMode: false, title: 'AG', parentSessionId: 'host' });
    expect(snapshotTitles).not.toContain('AG');
    const before = prepared[0]!.createdAt;
    const countBeforeRetry = prepared.length;
    await manager.spawn({ role: 'racerA', raceId: group.id, engine: 'kimi', cwd: '/work', modelId: 'a2', permissionMode: 'auto', planMode: false, title: 'A2', parentSessionId: 'host' });
    expect(prepared).toHaveLength(countBeforeRetry + 1);
    expect(prepared.at(-1)!.createdAt).toBe(before);
    expect(prepared[0]!.messages).toEqual(prepared.at(-1)!.messages);
    expect(hostMessages).toHaveBeenCalledTimes(1);
  });

  it('压缩宿主：原始选择 id 有效，选中旧轮次按原文保留而非被全量摘要替代', async () => {
    const { manager, prepared, rawMessages } = setup();
    rawMessages.mockReturnValue([
      { kind: 'user', id: 'u0', turnId: 0, text: '压缩前旧要求', createdAt: 0 },
      { kind: 'user', id: 'u1', turnId: 1, text: 'host question', createdAt: 1 },
      { kind: 'text', id: 'a1', turnId: 1, text: 'host answer', streaming: false, createdAt: 2 },
    ]);
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u0', 'u1'] } });
    await manager.spawn({ role: 'judge', raceId: group.id, engine: 'codex', cwd: '/work', modelId: 'j', permissionMode: 'default', planMode: true, title: 'J', parentSessionId: 'host' });
    expect(prepared.at(-1)?.messages.map((m) => m.id)).toEqual(['u0', 'u1', 'a1']);
    expect(prepared.at(-1)?.turns).toBe(2);
  });

  it('纯 Antigravity 席位不落无用快照，继续保留旧摘录', () => {
    const { manager } = setup();
    const agyRoles = {
      racerA: { ...roles.racerA, engine: 'antigravity' as const },
      racerB: { ...roles.racerB, engine: 'antigravity' as const },
      judge: { ...roles.judge, engine: 'antigravity' as const },
      builder: { ...roles.builder, engine: 'antigravity' as const },
      auditor: { ...roles.auditor, engine: 'antigravity' as const },
    };
    const group = manager.create({ prompt: 'task', cwd: '/work', roles: agyRoles, parentSessionId: 'host', contextSeed: 'digest', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] } });
    expect(group.contextSnapshotId).toBeUndefined();
    expect(group.contextSeed).toBe('digest');
  });

  it('user-only 的纯图片选择会把真实附件交给选手', () => {
    const { manager, rawMessages } = setup();
    rawMessages.mockReturnValue([{ kind: 'user', id: 'img', turnId: 1, text: '', attachments: ['shot.png'], createdAt: 1 }]);
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'user-only', includedIds: ['img'] } });
    expect(group.attachments).toEqual(['shot.png']);
  });

  it('合并继承图片后仍按实际收图选手引擎限额', () => {
    const { manager, rawMessages } = setup();
    rawMessages.mockReturnValue([{ kind: 'user', id: 'img', turnId: 1, text: '', attachments: ['1.png', '2.png', '3.png', '4.png', '5.png', '6.png'], createdAt: 1 }]);
    expect(() => manager.create({ prompt: 'task', cwd: '/work', roles: { ...roles, racerA: { ...roles.racerA, engine: 'omp' } }, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'user-only', includedIds: ['img'] } })).toThrow('图片数量超过本场比赛上限');
    expect(() => manager.create({ prompt: 'task', cwd: '/work', roles: { ...roles, racerA: { ...roles.racerA, engine: 'omp' } }, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['img'] } })).toThrow('图片数量超过本场比赛上限');
  });

  it('user-only 不创建快照，保留原 Prompt 摘录', () => {
    const { manager } = setup();
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextSeed: 'digest', contextRecipe: { version: 1, mode: 'user-only', includedIds: ['u1'] } });
    expect(group.contextSnapshotId).toBeUndefined();
    expect(group.contextSeed).toBe('digest');
  });

  it('none 与空 conversation 选择不会被旧 contextSeed 复活', () => {
    const { manager } = setup();
    const base = { prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextSeed: 'STALE_DIGEST' };
    const none = manager.create({ ...base, contextRecipe: { version: 1, mode: 'none', includedIds: [] } });
    const empty = manager.create({ ...base, contextRecipe: { version: 1, mode: 'conversation', includedIds: [] } });
    expect(none.contextSeed).toBeUndefined();
    expect(empty.contextSeed).toBeUndefined();
    expect(empty.contextSnapshotId).toBeUndefined();
  });

  it('delivery=false 在生产判定桥透传 aborted 原因并禁止自动重试', async () => {
    const { manager, promptMock } = setup();
    promptMock.mockResolvedValueOnce({ delivered: false, reason: 'aborted' });
    const error = await manager.prompt('role-live', 'task').catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RaceNotDeliveredError);
    expect((error as RaceNotDeliveredError).reason).toBe('aborted');
    expect(shouldRetryTurnError(error)).toBe(false);
  });

  it('继承的相同用户消息不把首次任务误判成同回合重试', async () => {
    const { manager, announceUser } = setup();
    await manager.prompt('role-live', 'host question');
    expect(announceUser).toHaveBeenCalledWith('role-live', 'host question', undefined, undefined);
  });

  it('非空选择已失效时拒绝发令，与主动全不选明确区分', () => {
    const { manager, created } = setup();
    expect(() => manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['ghost-id'] } })).toThrow('部分所选历史已变化');
    expect(created).toHaveLength(0);
  });

  it('未知 raceId 不得静默创建无上下文角色', async () => {
    const { manager, created } = setup();
    await expect(manager.spawn({ role: 'judge', raceId: 'ghost', engine: 'codex', cwd: '/work', modelId: 'j', permissionMode: 'default', planMode: true, title: 'J' })).rejects.toThrow('赛马不存在');
    expect(created).toHaveLength(0);
  });

  it('重启后从磁盘回读同一冻结快照，进行中的文件不会被清理', async () => {
    const { manager } = setup();
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const restarted = setup(undefined, true);
    await restarted.manager.spawn({ role: 'judge', raceId: group.id, engine: 'codex', cwd: '/work', modelId: 'j', permissionMode: 'default', planMode: true, title: 'J', parentSessionId: 'host' });
    expect(restarted.prepared.at(-1)?.messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(existsSync(join(state.dir, 'raceContext', `${group.id}.json`))).toBe(true);
  });

  it('进行中快照即使超过 30 天也不会被终态保留期误删', () => {
    const { manager } = setup(undefined, false, true);
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] } });
    const file = join(state.dir, 'races.json');
    const data = JSON.parse(readFileSync(file, 'utf8')) as { races: Array<Record<string, unknown>> };
    data.races[0] = { ...data.races[0], stage: 'planning', updatedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 };
    writeFileSync(file, JSON.stringify(data));
    setup(undefined, true, true);
    expect(existsSync(join(state.dir, 'raceContext', `${group.id}.json`))).toBe(true);
  });

  it('重启后快照丢失时明确停止角色创建，不静默发起无上下文赛马', async () => {
    const { manager } = setup();
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    rmSync(join(state.dir, 'raceContext', `${group.id}.json`), { force: true });
    const restarted = setup(undefined, true);
    await expect(restarted.manager.spawn({ role: 'judge', raceId: group.id, engine: 'codex', cwd: '/work', modelId: 'j', permissionMode: 'default', planMode: true, title: 'J', parentSessionId: 'host' })).rejects.toThrow('历史快照不可用');
    expect(restarted.created).toHaveLength(0);
  });

  it('终态超过保留期的快照在下次启动回收', () => {
    const { manager } = setup();
    const group = manager.create({ prompt: 'task', cwd: '/work', roles, parentSessionId: 'host', contextRecipe: { version: 1, mode: 'conversation', includedIds: ['u1'] } });
    const file = join(state.dir, 'races.json');
    const data = JSON.parse(readFileSync(file, 'utf8')) as { races: Array<Record<string, unknown>> };
    data.races[0] = { ...data.races[0], stage: 'done', updatedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 };
    writeFileSync(file, JSON.stringify(data));
    setup(undefined, true);
    expect(existsSync(join(state.dir, 'raceContext', `${group.id}.json`))).toBe(false);
  });

  it('races.json 缺失时同样不把空起步当成快照删除授权', () => {
    setup((dir) => {
      mkdirSync(join(dir, 'raceContext'), { recursive: true });
      writeFileSync(join(dir, 'raceContext', 'keep.json'), '{}');
    });
    expect(existsSync(join(state.dir, 'raceContext', 'keep.json'))).toBe(true);
  });

  it('races.json 损坏时保留现有快照，不把空兜底当成全量删除授权', () => {
    setup((dir) => {
      mkdirSync(join(dir, 'raceContext'), { recursive: true });
      writeFileSync(join(dir, 'raceContext', 'keep.json'), '{}');
      writeFileSync(join(dir, 'races.json'), '{broken');
    });
    expect(existsSync(join(state.dir, 'raceContext', 'keep.json'))).toBe(true);
  });
});
