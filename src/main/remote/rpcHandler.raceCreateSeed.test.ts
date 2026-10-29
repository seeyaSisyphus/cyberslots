/**
 * race.create 摘录参数契约单测：`contextSeed` **存在即为权威** ——
 * 传空串/空白表示用户关掉了携带，服务端**绝不**回落自动生成；只有参数
 * 缺席（老客户端）才由 buildRaceContextSeed 按同口径兜底；超长输入钳位 50k。
 *
 * 这条语义是「用户可见可编辑的摘录」不被静默替换的前提：一旦实现退化成
 * `params.contextSeed || buildRaceContextSeed(...)`，用户取消勾选的选择会被
 * 服务端悄悄补回全量摘录 —— 本文件的空串用例就是那个回归的锁。
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';

import { RpcHandler } from './rpcHandler';

const HOST_MESSAGES = [
  { kind: 'user', id: 'u1', turnId: 1, text: '不要动 X 模块', createdAt: 1 },
  { kind: 'text', id: 'a1', turnId: 1, text: '我来做', streaming: false, createdAt: 2 },
];

const RACE_ROLES_DEFAULT = {
  racerA: { engine: 'codex', modelId: '', effort: '' },
  racerB: { engine: 'codex', modelId: '', effort: '' },
  judge: { engine: 'codex', modelId: '', effort: '' },
  builder: { engine: 'codex', modelId: '', effort: '' },
  auditor: { engine: 'codex', modelId: '', effort: '' },
};

function makeHandler(): {
  raceCreate: (p: Record<string, unknown>) => Promise<unknown>;
  created: Record<string, unknown>[];
  getMessages: ReturnType<typeof vi.fn>;
} {
  const created: Record<string, unknown>[] = [];
  const getMessages = vi.fn(() => HOST_MESSAGES);
  const group = {
    id: 'race-1',
    prompt: '把 X 改成 Y',
    cwd: '',
    roles: RACE_ROLES_DEFAULT,
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
  };
  const deps = {
    sessions: {
      list: () => [{ id: 'sess-1', title: '测试会话', cwd: '', engine: 'codex', createdAt: 1, updatedAt: 1 }],
      getMessages,
      metaOf: (id: string) => [{ id: 'sess-1', title: '测试会话', cwd: '', engine: 'codex', createdAt: 1, updatedAt: 1 }].find((m) => m.id === id),
      linkChanges: () => undefined,
    },
    settings: {
      get: () => ({
        race: { enableRacerC: false, defaultPreJudgeMode: 'off', roles: RACE_ROLES_DEFAULT },
      }),
    },
    race: {
      create: (req: Record<string, unknown>) => {
        created.push(req);
        return group;
      },
      list: () => [],
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceCreate(p: Record<string, unknown>): Promise<unknown>;
  };
  return { raceCreate: (p) => handler.raceCreate(p), created, getMessages };
}

const baseParams = { parentSessionId: 'sess-1', prompt: '把 X 改成 Y' };

describe('race.create · 摘录参数权威性', () => {
  it('传入非空摘录 → 原样（去空白后）随创建请求下发，且不走服务端兜底', async () => {
    const { raceCreate, created, getMessages } = makeHandler();
    const seed = '【我此前的历次要求（按时间顺序）】\n1. 不要动 X 模块';
    await raceCreate({ ...baseParams, contextSeed: `  ${seed}  ` });
    expect(created[0]!.contextSeed).toBe(seed);
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('传空串 → 视为用户关掉携带（undefined），绝不回落自动生成', async () => {
    const { raceCreate, created, getMessages } = makeHandler();
    await raceCreate({ ...baseParams, contextSeed: '' });
    expect(created[0]!.contextSeed).toBeUndefined();
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('传纯空白 → 同为关掉，不回落', async () => {
    const { raceCreate, created, getMessages } = makeHandler();
    await raceCreate({ ...baseParams, contextSeed: '   \n  ' });
    expect(created[0]!.contextSeed).toBeUndefined();
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('参数缺席（老客户端）→ 按同口径兜底：仅用户原话、按条目序列化', async () => {
    const { raceCreate, created, getMessages } = makeHandler();
    await raceCreate({ ...baseParams });
    expect(getMessages).toHaveBeenCalledTimes(1);
    const seed = created[0]!.contextSeed as string;
    expect(seed).toBe(serializeContextSeed(buildSeedItems(HOST_MESSAGES, ''), 'zh'));
    expect(seed).toContain('1. 不要动 X 模块');
    expect(seed).not.toContain('我来做'); // 助手正文不进摘录
  });

  it('conversation 配方原样转发主进程，且不迫使手机上传完整历史', async () => {
    const { raceCreate, created } = makeHandler();
    const contextRecipe = { version: 1, mode: 'conversation', includedIds: ['u1'], stripAssistantIds: ['u1'], editedTexts: { u1: '编辑后的要求' } };
    await raceCreate({ ...baseParams, contextRecipe });
    expect(created[0]!.contextRecipe).toEqual(contextRecipe);
    expect(created[0]).not.toHaveProperty('messages');
  });

  it('conversation 空选择是权威，不触发旧 user-only 服务端兜底', async () => {
    const { raceCreate, created, getMessages } = makeHandler();
    await raceCreate({ ...baseParams, contextRecipe: { version: 1, mode: 'conversation', includedIds: [] } });
    expect(created[0]!.contextSeed).toBeUndefined();
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('none 配方即使夹带旧摘录也显式不携带', async () => {
    const { raceCreate, created, getMessages } = makeHandler();
    await raceCreate({ ...baseParams, contextSeed: 'STALE_DIGEST', contextRecipe: { version: 1, mode: 'none', includedIds: [] } });
    expect(created[0]!.contextSeed).toBeUndefined();
    expect(getMessages).not.toHaveBeenCalled();
  });

  it('畸形配方显式报错，不静默降级成另一份摘录', async () => {
    const { raceCreate, created } = makeHandler();
    await expect(raceCreate({ ...baseParams, contextRecipe: { version: 1, mode: 'conversation', includedIds: [''] } })).rejects.toThrow('invalid_params: contextRecipe');
    expect(created).toHaveLength(0);
  });

  it('超长摘录钳位到 50k（防手机端误传超大载荷）', async () => {
    const { raceCreate, created } = makeHandler();
    await raceCreate({ ...baseParams, contextSeed: 'x'.repeat(60_000) });
    expect((created[0]!.contextSeed as string).length).toBe(50_000);
  });
});
