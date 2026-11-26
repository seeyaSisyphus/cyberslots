/**
 * rpcHandler.raceM3 — 远端 RPC M3 契约测试：
 *  - race.reopen 参数归一化与 race_cwd_write_conflict -> 4009
 *  - race.setPreJudgeMode 模式/strategy 白名单与 4009 状态门控
 *  - race.finalize forceConcurrentWrite 与冲突映射
 *  - race.updateRole revertBuilderChanges 透传
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

vi.mock('electron', () => ({
  app: { getPath: () => state.dir || '/tmp/cyberslots-rpc-m3-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { RaceManager } from '../race/RaceManager';
import type { SessionCreateRequest } from '@shared/ipc';

import type {
  RaceFinalizeOptions,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceRoleConfigs,
  RaceSetPreJudgeModeOptions,
  RaceUpdateRoleOptions,
} from '@shared/race';
import { RpcHandler } from './rpcHandler';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm-a' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  judge: { engine: 'codex', modelId: 'm-j' },
  builder: { engine: 'codex', modelId: 'm-b' },
  auditor: { engine: 'kimi', modelId: 'k3' },
};

function createTestHost(overrides: Record<string, unknown> = {}) {
  const group: Record<string, unknown> = {
    id: 'race-1',
    prompt: 'Fix M3',
    cwd: '/repo/p',
    roles: ROLES,
    stage: 'done',
    outcome: 'undelivered',
    delivered: false,
    sessions: {},
    finalPlan: 'FINAL',
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 2,
    maxRepairRounds: 2,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  const calls = {
    finalize: [] as Array<{ raceId: string; opts?: RaceFinalizeOptions }>,
    reopen: [] as Array<{ raceId: string; opts?: RaceReopenOptions }>,
    setPreJudgeMode: [] as Array<{ raceId: string; opts: RaceSetPreJudgeModeOptions }>,
    updateRole: [] as Array<{ raceId: string; role: RaceRole; cfg: RaceRoleConfig; opts?: RaceUpdateRoleOptions }>,
  };

  const deps = {
    sessions: { list: () => [], getMessages: () => [] },
    settings: { get: () => ({ language: 'zh' }) },
    race: {
      get: (id: string) => (id === 'race-1' ? group : null),
      list: () => [group],
      finalize: (raceId: string, opts?: RaceFinalizeOptions) => {
        calls.finalize.push({ raceId, opts });
        if (overrides.finalizeThrow) throw new Error(String(overrides.finalizeThrow));
      },
      reopen: (raceId: string, opts?: RaceReopenOptions) => {
        calls.reopen.push({ raceId, opts });
        if (overrides.reopenThrow) throw new Error(String(overrides.reopenThrow));
      },
      setPreJudgeMode: (raceId: string, opts: RaceSetPreJudgeModeOptions) => {
        calls.setPreJudgeMode.push({ raceId, opts });
      },
      updateRole: (raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions) => {
        calls.updateRole.push({ raceId, role, cfg, opts });
      },
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];

  const handler = new RpcHandler(deps);
  return { handler, calls };
}

const RPC_CTX = { deviceId: 'dev-1' } as never;

describe('rpcHandler race M3 endpoints', () => {
  it('race.reopen forwards addRounds/builderConfig/revertBuilderChanges/forceConcurrentWrite and maps conflict to 4009', async () => {
    const { handler, calls } = createTestHost();
    await handler.handle(
      'race.reopen',
      {
        raceId: 'race-1',
        addRounds: 3,
        builderConfig: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' },
        revertBuilderChanges: true,
        forceConcurrentWrite: true,
      },
      RPC_CTX,
    );
    expect(calls.reopen).toHaveLength(1);
    expect(calls.reopen[0]!.opts).toEqual({
      addRounds: 3,
      builderConfig: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' },
      revertBuilderChanges: true,
      forceConcurrentWrite: true,
    });

    const conflictHost = createTestHost({ reopenThrow: 'race_cwd_write_conflict' });
    await expect(
      conflictHost.handler.handle('race.reopen', { raceId: 'race-1', addRounds: 2 }, RPC_CTX),
    ).rejects.toMatchObject({ code: 4009 });
  });

  it('race.setPreJudgeMode validates mode and designateStrategy', async () => {
    const { handler, calls } = createTestHost({ stage: 'planning', outcome: undefined });
    await handler.handle(
      'race.setPreJudgeMode',
      {
        raceId: 'race-1',
        mode: 'designate',
        designateStrategy: 'adoptA',
        designateComment: 'prefer A cleanly',
      },
      RPC_CTX,
    );
    expect(calls.setPreJudgeMode[0]!.opts).toEqual({
      mode: 'designate',
      designateStrategy: 'adoptA',
      designateComment: 'prefer A cleanly',
    });

    await expect(
      handler.handle('race.setPreJudgeMode', { raceId: 'race-1', mode: 'bogus' }, RPC_CTX),
    ).rejects.toThrow(/invalid_params: mode/);
    await expect(
      handler.handle('race.setPreJudgeMode', { raceId: 'race-1', mode: 'designate' }, RPC_CTX),
    ).rejects.toThrow(/invalid_params: designateStrategy/);
  });

  it('race.finalize and race.updateRole forward M3 flags and map conflict', async () => {
    const { handler, calls } = createTestHost({ stage: 'judging', outcome: undefined, adopt: { strategy: 'adoptA' } });
    await handler.handle('race.finalize', { raceId: 'race-1', forceConcurrentWrite: true }, RPC_CTX);
    expect(calls.finalize[0]!.opts).toEqual({ forceConcurrentWrite: true });

    const { handler: roleH, calls: roleCalls } = createTestHost({ stage: 'building', outcome: undefined });
    await roleH.handle(
      'race.updateRole',
      {
        raceId: 'race-1',
        role: 'builder',
        cfg: { engine: 'kimi', modelId: 'k3' },
        revertBuilderChanges: true,
      },
      RPC_CTX,
    );
    expect(roleCalls.updateRole[0]!.opts).toEqual({ revertBuilderChanges: true });

    await roleH.handle(
      'race.updateRole',
      {
        raceId: 'race-1',
        role: 'auditor',
        cfg: { engine: 'codex', modelId: 'm-a-2' },
        deferResume: true,
      },
      RPC_CTX,
    );
    expect(roleCalls.updateRole[1]!.opts).toEqual({ deferResume: true });

    const conflictHost = createTestHost({
      stage: 'judging',
      outcome: undefined,
      adopt: { strategy: 'adoptA' },
      finalizeThrow: 'race_cwd_write_conflict',
    });
    await expect(conflictHost.handler.handle('race.finalize', { raceId: 'race-1' }, RPC_CTX)).rejects.toMatchObject({
      code: 4009,
    });
  });

  it('P2-1 parseRpcRoleConfig 拒绝非法 engine 抛出 -32602，P1-3 race.create 无 C 时拒绝 adoptC', async () => {
    const { handler } = createTestHost({ stage: 'planning', outcome: undefined });
    await expect(
      handler.handle(
        'race.updateRole',
        { raceId: 'race-1', role: 'builder', cfg: { engine: 'bogus-engine', modelId: 'm1' } },
        RPC_CTX,
      ),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: cfg.engine' });

    await expect(
      handler.handle(
        'race.setPreJudgeMode',
        { raceId: 'race-1', mode: 'suggest', preJudgeConfig: { engine: 'bogus-engine', modelId: 'k3' } },
        RPC_CTX,
      ),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: preJudgeConfig.engine' });

    const createDeps = {
      sessions: {
        list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
        metaOf: (id: string) =>
          id === 'host-1' ? { id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 } : undefined,
        getMessages: () => [],
      },
      settings: {
        get: () => ({ language: 'zh', race: { enableRacerC: false, defaultPreJudgeMode: 'off', roles: ROLES } }),
      },
      race: { create: vi.fn(), list: () => [] },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const createHandler = new RpcHandler(createDeps);
    await expect(
      createHandler.handle(
        'race.create',
        {
          parentSessionId: 'host-1',
          prompt: 'Fix M3',
          racerC: false,
          preJudgeMode: 'designate',
          designateStrategy: 'adoptC',
          roles: ROLES,
        },
        RPC_CTX,
      ),
    ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: designateStrategy' });
  });

  it('P0-1 真实 RaceManager + raceCommandAllowed：off 下禁直接 updateRole(preJudge)，但 setPreJudgeMode({ mode: suggest, preJudgeConfig }) 原子落盘并按新配置起跑', async () => {
    state.dir = mkdtempSync(join(tmpdir(), 'rpc-m3-real-race-'));
    dirs.push(state.dir);
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify({
        schemaVersion: 2,
        races: [
          {
            id: 'race-real-pj',
            prompt: 'Evaluate plans',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'judging',
            preJudgeMode: 'off',
            sessions: { racerA: 'sa', racerB: 'sb' },
            artifacts: { planA: 'PA', planB: 'PB', rebuttalA: 'RA', rebuttalB: 'RB' },
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 0,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      }),
    );

    const spawned: SessionCreateRequest[] = [];
    const sessions = {
      list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
      metaOf: () => undefined,
      getMessages: () => [],
      automatedPromptBlockingStatus: () => undefined,
      createRaceRole: async (req: SessionCreateRequest) => {
        spawned.push(req);
        return { id: `role-real-${spawned.length}` };
      },
      prompt: vi.fn(async () => ({ delivered: true })),
      onTurnEnded: vi.fn(() => () => undefined),
      cancel: vi.fn(async () => undefined),
      persistMetas: () => undefined,
      linkRaceRoleFamilies: () => undefined,
      linkChanges: () => undefined,
      setRaceLookup: () => undefined,
    };
    const settings = {
      get: () => ({ language: 'zh', race: { roles: ROLES } }),
    };
    const raceManager = new RaceManager(sessions as never, settings as never);
    const handler = new RpcHandler({ sessions, settings, race: raceManager } as unknown as ConstructorParameters<typeof RpcHandler>[0]);

    // off 模式下直接 updateRole('preJudge') 仍必须被真实 raceCommandAllowed 拒绝 (4009)
    await expect(
      handler.handle(
        'race.updateRole',
        { raceId: 'race-real-pj', role: 'preJudge', cfg: { engine: 'kimi', modelId: 'k3' } },
        RPC_CTX,
      ),
    ).rejects.toMatchObject({ code: 4009 });

    // 原子 setPreJudgeMode({ mode: 'suggest', preJudgeConfig }) 必须一次成功并按 kimi:k3 启动 preJudge
    const updated = await handler.handle(
      'race.setPreJudgeMode',
      {
        raceId: 'race-real-pj',
        mode: 'suggest',
        preJudgeConfig: { engine: 'kimi', modelId: 'k3', effort: 'high' },
      },
      RPC_CTX,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    const g = raceManager.get('race-real-pj')!;
    expect(g.preJudgeMode).toBe('suggest');
    expect(g.roles.preJudge).toEqual({ engine: 'kimi', modelId: 'k3', effort: 'high' });
    expect((updated as { preJudgeMode?: string }).preJudgeMode).toBe('suggest');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ engine: 'kimi', modelId: 'k3' });
  });

  it('NEW-P0-2 异步 revertingBuilder 期间真实 RaceManager + raceCommandAllowed 拒绝并发 updateRole 与 overrideAudit (4009)', async () => {
    state.dir = mkdtempSync(join(tmpdir(), 'rpc-m3-reverting-lock-'));
    dirs.push(state.dir);
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify({
        schemaVersion: 2,
        races: [
          {
            id: 'race-rev-lock',
            prompt: 'Fix build',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-bld1', auditor: 's-aud' },
            builderSessions: ['s-bld1'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      }),
    );

    let resolveRevert: ((res: { reverted: boolean; revertedFiles: string[]; reason?: string }) => void) | undefined;
    const sessions = {
      list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
      metaOf: () => undefined,
      getMessages: () => [],
      automatedPromptBlockingStatus: () => undefined,
      createRaceRole: vi.fn(async () => ({ id: 'role-new' })),
      prompt: vi.fn(async () => ({ delivered: true })),
      onTurnEnded: vi.fn(() => () => undefined),
      cancel: vi.fn(async () => undefined),
      revertBuilderSessions: vi.fn(
        () =>
          new Promise<{ reverted: boolean; revertedFiles: string[]; reason?: string }>((resolve) => {
            resolveRevert = resolve;
          }),
      ),
      persistMetas: () => undefined,
      linkRaceRoleFamilies: () => undefined,
      linkChanges: () => undefined,
      setRaceLookup: () => undefined,
    };
    const settings = { get: () => ({ language: 'zh', race: { roles: ROLES } }) };
    const raceManager = new RaceManager(sessions as never, settings as never);
    const handler = new RpcHandler({ sessions, settings, race: raceManager } as unknown as ConstructorParameters<typeof RpcHandler>[0]);

    await handler.handle(
      'race.updateRole',
      {
        raceId: 'race-rev-lock',
        role: 'builder',
        cfg: { engine: 'kimi', modelId: 'k3' },
        revertBuilderChanges: true,
      },
      RPC_CTX,
    );
    expect(raceManager.get('race-rev-lock')?.revertingBuilder).toBe(true);
    expect(sessions.revertBuilderSessions).toHaveBeenCalledTimes(1);

    await expect(
      handler.handle(
        'race.updateRole',
        { raceId: 'race-rev-lock', role: 'builder', cfg: { engine: 'claude', modelId: 'sonnet' }, revertBuilderChanges: false },
        RPC_CTX,
      ),
    ).rejects.toMatchObject({ code: 4009 });
    await expect(
      handler.handle(
        'race.updateRole',
        { raceId: 'race-rev-lock', role: 'auditor', cfg: { engine: 'claude', modelId: 'opus' } },
        RPC_CTX,
      ),
    ).rejects.toMatchObject({ code: 4009 });
    await expect(
      handler.handle('race.overrideAudit', { raceId: 'race-rev-lock' }, RPC_CTX),
    ).rejects.toMatchObject({ code: 4009 });

    expect(sessions.revertBuilderSessions).toHaveBeenCalledTimes(1);
    resolveRevert?.({ reverted: false, revertedFiles: [], reason: 'conflict' });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(raceManager.get('race-rev-lock')?.revertingBuilder).toBeUndefined();
  });
});
