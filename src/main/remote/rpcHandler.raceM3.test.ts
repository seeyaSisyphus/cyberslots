/**
 * rpcHandler.raceM3 — 远端 RPC M3 契约测试：
 *  - race.reopen 参数归一化与静默忽略旧版 forceConcurrentWrite
 *  - race.setPreJudgeMode 模式/strategy 白名单与 4009 状态门控
 *  - race.finalize 静默忽略旧版 forceConcurrentWrite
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
  it('race.reopen forwards addRounds/builderConfig/revertBuilderChanges and silently ignores legacy forceConcurrentWrite', async () => {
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
    });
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

  it('race.finalize ignores legacy forceConcurrentWrite and race.updateRole forwards M3 flags', async () => {
    const { handler, calls } = createTestHost({ stage: 'judging', outcome: undefined, adopt: { strategy: 'adoptA' } });
    await handler.handle('race.finalize', { raceId: 'race-1', forceConcurrentWrite: true }, RPC_CTX);
    expect(calls.finalize[0]!.opts).toBeUndefined();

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

  it('修复回环执行者活跃期间 race.overrideAudit 拒绝 (4009)，停止执行者后可正常人工放行', async () => {
    state.dir = mkdtempSync(join(tmpdir(), 'rpc-override-repair-guard-'));
    dirs.push(state.dir);
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify({
        schemaVersion: 2,
        races: [
          {
            id: 'race-repair-busy',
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

    const busySessions = new Set<string>(['s-bld1']);
    const sessions = {
      list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
      metaOf: (sid: string) =>
        sid === 's-bld1'
          ? { id: sid, status: busySessions.has(sid) ? 'running' : 'idle', engine: 'codex', title: 'b', cwd: '/repo/p', createdAt: 1, updatedAt: 1 }
          : undefined,
      getMessages: () => [],
      automatedPromptBlockingStatus: () => undefined,
      isSessionBusy: (sid: string) => busySessions.has(sid),
      createRaceRole: vi.fn(async () => ({ id: 'role-new' })),
      prompt: vi.fn(async () => ({ delivered: true })),
      onTurnEnded: vi.fn(() => () => undefined),
      cancel: vi.fn(async (sid: string) => {
        busySessions.delete(sid);
      }),
      persistMetas: () => undefined,
      linkRaceRoleFamilies: () => undefined,
      linkChanges: () => undefined,
      setRaceLookup: () => undefined,
    };
    const settings = { get: () => ({ language: 'zh', race: { roles: ROLES } }) };
    const raceManager = new RaceManager(sessions as never, settings as never);
    const handler = new RpcHandler({ sessions, settings, race: raceManager } as unknown as ConstructorParameters<typeof RpcHandler>[0]);

    await expect(
      handler.handle('race.overrideAudit', { raceId: 'race-repair-busy' }, RPC_CTX),
    ).rejects.toMatchObject({ code: 4009, message: 'race_override_blocked_by_repair' });
    expect(raceManager.get('race-repair-busy')?.stage).toBe('repairing');

    await handler.handle('race.stopRole', { raceId: 'race-repair-busy', role: 'builder' }, RPC_CTX);
    expect(busySessions.has('s-bld1')).toBe(false);

    const overridden = await handler.handle('race.overrideAudit', { raceId: 'race-repair-busy' }, RPC_CTX);
    expect((overridden as { stage: string; auditOverridden?: boolean }).stage).toBe('done');
    expect((overridden as { stage: string; auditOverridden?: boolean }).auditOverridden).toBe(true);
  });

  it('P0-2: 仅 remoteBackgroundCounts 或 backgroundTasksSnapshot 活跃时 race.overrideAudit 拒绝 (4009)，stopRole 可清理放行', async () => {
    state.dir = mkdtempSync(join(tmpdir(), 'rpc-override-bg-guard-'));
    dirs.push(state.dir);
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify({
        schemaVersion: 2,
        races: [
          {
            id: 'race-bg-counts',
            prompt: 'Fix counts',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-bg-counts', auditor: 's-aud' },
            builderSessions: ['s-bg-counts'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'race-bg-tasks',
            prompt: 'Fix tasks',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-bg-tasks', auditor: 's-aud' },
            builderSessions: ['s-bg-tasks'],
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

    const activeBgCounts = new Set<string>(['s-bg-counts']);
    const activeBgTasks = new Set<string>(['s-bg-tasks']);
    const sessions = {
      list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
      metaOf: (sid: string) =>
        sid === 's-bg-counts' || sid === 's-bg-tasks'
          ? { id: sid, status: 'idle', engine: 'codex', title: 'b', cwd: '/repo/p', createdAt: 1, updatedAt: 1 }
          : undefined,
      getMessages: () => [],
      automatedPromptBlockingStatus: () => undefined,
      isSessionBusy: () => false,
      remoteBackgroundCounts: (sid: string) =>
        activeBgCounts.has(sid) ? { alive: 1, pending: 1 } : undefined,
      backgroundTasksSnapshot: (sid: string) =>
        activeBgTasks.has(sid)
          ? {
              sessionId: sid,
              revision: 1,
              structuralRevision: 1,
              generation: 1,
              activeCount: 1,
              updatedAt: Date.now(),
              tasks: [
                {
                  id: 'sh-1',
                  engine: 'codex',
                  title: 'bash',
                  status: 'running',
                  kind: 'shell',
                  cancellable: true,
                  tracking: 'live',
                  source: 'engine',
                  updatedAt: Date.now(),
                },
              ],
            }
          : null,
      createRaceRole: vi.fn(async () => ({ id: 'role-new' })),
      prompt: vi.fn(async () => ({ delivered: true })),
      onTurnEnded: vi.fn(() => () => undefined),
      cancel: vi.fn(async (sid: string) => {
        activeBgCounts.delete(sid);
        activeBgTasks.delete(sid);
      }),
      persistMetas: () => undefined,
      linkRaceRoleFamilies: () => undefined,
      linkChanges: () => undefined,
      setRaceLookup: () => undefined,
    };
    const settings = { get: () => ({ language: 'zh', race: { roles: ROLES } }) };
    const raceManager = new RaceManager(sessions as never, settings as never);
    // RaceRepository 对落盘修复中赛马默认标 interrupted=true（重启语义）；清零模拟同进程在跑且回合退回 idle 但后台仍活跃
    raceManager.get('race-bg-counts')!.interrupted = false;
    raceManager.get('race-bg-tasks')!.interrupted = false;
    const handler = new RpcHandler({ sessions, settings, race: raceManager } as unknown as ConstructorParameters<typeof RpcHandler>[0]);

    for (const raceId of ['race-bg-counts', 'race-bg-tasks'] as const) {
      await expect(handler.handle('race.overrideAudit', { raceId }, RPC_CTX)).rejects.toMatchObject({
        code: 4009,
        message: 'race_override_blocked_by_repair',
      });
      await handler.handle('race.stopRole', { raceId, role: 'builder' }, RPC_CTX);
      const overridden = await handler.handle('race.overrideAudit', { raceId }, RPC_CTX);
      expect((overridden as { stage: string; auditOverridden?: boolean }).stage).toBe('done');
      expect((overridden as { stage: string; auditOverridden?: boolean }).auditOverridden).toBe(true);
    }
    expect(sessions.cancel).toHaveBeenCalledWith('s-bg-counts');
    expect(sessions.cancel).toHaveBeenCalledWith('s-bg-tasks');
  });

  it('P0 / P1-1 / P1-2: interrupted+后台残余放行清理与禁并发续跑、status=undefined 停止闭环、isWorkspaceBusy vs compacting', async () => {
    state.dir = mkdtempSync(join(tmpdir(), 'rpc-override-p0-p1-'));
    dirs.push(state.dir);
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify({
        schemaVersion: 2,
        races: [
          {
            id: 'race-int-bg',
            prompt: 'Interrupted with live bg',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-int-bg', auditor: 's-aud' },
            builderSessions: ['s-int-bg'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'race-missing-meta',
            prompt: 'Missing session status',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-missing', auditor: 's-aud' },
            builderSessions: ['s-missing'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'race-int-bg-resume',
            prompt: 'Interrupted with cancellable bg for resume',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-int-bg-resume', auditor: 's-aud' },
            builderSessions: ['s-int-bg-resume'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'race-ws-vs-compact',
            prompt: 'Workspace busy vs compacting',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-ws', auditor: 's-aud' },
            builderSessions: ['s-ws'],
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

    const bgCounts = new Set<string>(['s-int-bg', 's-int-bg-resume']);
    const stubbornBg = new Set<string>(['s-int-bg']);
    const workspaceBusy = new Set<string>(['s-ws']);
    const compacting = new Set<string>(['s-ws']);
    const customStatus = new Map<string, 'idle' | 'error' | 'closed'>();
    const order: string[] = [];
    const promptSpy = vi.fn(async (sid: string) => {
      order.push(`prompt:${sid}`);
      return { delivered: true };
    });
    const cancelSpy = vi.fn(async (sid: string) => {
      await Promise.resolve();
      order.push(`cancel:${sid}`);
      if (!stubbornBg.has(sid)) {
        bgCounts.delete(sid);
      }
    });
    const sessions = {
      list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
      metaOf: (sid: string) =>
        sid === 's-missing'
          ? undefined
          : {
              id: sid,
              status: customStatus.get(sid) ?? 'idle',
              engine: 'codex',
              title: 'b',
              cwd: '/repo/p',
              createdAt: 1,
              updatedAt: 1,
            },
      getMessages: () => [],
      automatedPromptBlockingStatus: () => undefined,
      hasSession: (sid: string) => sid !== 's-missing',
      changesDigest: async () => 'M a.ts (+1/-1)',
      announceUser: () => undefined,
      subscribe: () => () => undefined,
      commandIdForTurn: () => undefined,
      isSessionBusy: (sid: string) => workspaceBusy.has(sid) || compacting.has(sid),
      isWorkspaceBusy: (sid: string) => workspaceBusy.has(sid),
      remoteBackgroundCounts: (sid: string) => (bgCounts.has(sid) ? { alive: 1, pending: 1 } : undefined),
      createRaceRole: vi.fn(async () => ({ id: 'role-new' })),
      prompt: promptSpy,
      onTurnEnded: vi.fn(() => () => undefined),
      cancel: cancelSpy,
      persistMetas: () => undefined,
      linkRaceRoleFamilies: () => undefined,
      linkChanges: () => undefined,
      setRaceLookup: () => undefined,
    };
    const settings = { get: () => ({ language: 'zh', race: { roles: ROLES } }) };
    const raceManager = new RaceManager(sessions as never, settings as never);
    raceManager.get('race-missing-meta')!.interrupted = false;
    raceManager.get('race-ws-vs-compact')!.interrupted = false;
    const handler = new RpcHandler({ sessions, settings, race: raceManager } as unknown as ConstructorParameters<typeof RpcHandler>[0]);

    // P0 & P1-1:
    //  - 当 cancel 尚未能清掉后台时，resume 复查仍拦截且不得并发发 prompt；overrideAudit 仍先调 cancel 再收官
    await handler.handle('race.resume', { raceId: 'race-int-bg' }, RPC_CTX);
    await new Promise<void>((r) => setTimeout(r, 20));
    expect(cancelSpy).toHaveBeenCalledWith('s-int-bg');
    expect(promptSpy).not.toHaveBeenCalled();

    const intOverridden = await handler.handle('race.overrideAudit', { raceId: 'race-int-bg' }, RPC_CTX);
    expect((intOverridden as { stage: string; auditOverridden?: boolean }).stage).toBe('done');
    expect((intOverridden as { stage: string; auditOverridden?: boolean }).auditOverridden).toBe(true);
    await raceManager.flushHostDeliveries();

    //  - 当 cancel 正常清掉后台（SessionManager 异步清理完成），interrupted+idle 的 resume 先等 cancel 再安全续发 prompt
    order.length = 0;
    await handler.handle('race.resume', { raceId: 'race-int-bg-resume' }, RPC_CTX);
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(order).toEqual(['cancel:s-int-bg-resume', 'prompt:s-int-bg-resume']);

    // P1-1(missing): !interrupted + status=undefined → overrideAudit 拒 4009；stopRole 兜底落停稳且不误调 cancel；随后 overrideAudit 成功
    await expect(handler.handle('race.overrideAudit', { raceId: 'race-missing-meta' }, RPC_CTX)).rejects.toMatchObject({
      code: 4009,
      message: 'race_override_blocked_by_repair',
    });
    await handler.handle('race.stopRole', { raceId: 'race-missing-meta', role: 'builder' }, RPC_CTX);
    expect(cancelSpy).not.toHaveBeenCalledWith('s-missing');
    expect(raceManager.get('race-missing-meta')?.interrupted).toBe(true);
    const missingOverridden = await handler.handle('race.overrideAudit', { raceId: 'race-missing-meta' }, RPC_CTX);
    expect((missingOverridden as { stage: string; auditOverridden?: boolean }).stage).toBe('done');

    // P1-2: isWorkspaceBusy(undo/worktree) 在 idle/error/closed 三态下均阻断 4009；清掉 workspaceBusy 后即使仍在 compacting 也可放行
    for (const st of ['idle', 'error', 'closed'] as const) {
      customStatus.set('s-ws', st);
      await expect(handler.handle('race.overrideAudit', { raceId: 'race-ws-vs-compact' }, RPC_CTX)).rejects.toMatchObject({
        code: 4009,
        message: 'race_override_blocked_by_repair',
      });
    }
    customStatus.set('s-ws', 'idle');
    workspaceBusy.delete('s-ws');
    const compactOverridden = await handler.handle('race.overrideAudit', { raceId: 'race-ws-vs-compact' }, RPC_CTX);
    expect((compactOverridden as { stage: string; auditOverridden?: boolean }).stage).toBe('done');
    await raceManager.flushHostDeliveries();
  });

  it('P1: adapter cancel reject 时 race.stopRole / race.overrideAudit 不产生 unhandledRejection，且 interrupted+idle+活跃后台的 race.resume 失败停稳而不并发 prompt', async () => {
    state.dir = mkdtempSync(join(tmpdir(), 'rpc-override-cancel-reject-'));
    dirs.push(state.dir);
    writeFileSync(
      join(state.dir, 'races.json'),
      JSON.stringify({
        schemaVersion: 2,
        races: [
          {
            id: 'race-rej-stop',
            prompt: 'Stop reject',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-rej-stop', auditor: 's-aud' },
            builderSessions: ['s-rej-stop'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'race-rej-over',
            prompt: 'Override reject',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-rej-over', auditor: 's-aud' },
            builderSessions: ['s-rej-over'],
            audit: { passed: false, issues: ['fix bug'] },
            finalPlan: 'plan',
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 1,
            maxRepairRounds: 3,
            createdAt: 1,
            updatedAt: 2,
          },
          {
            id: 'race-rej-resume',
            prompt: 'Resume reject',
            cwd: '/repo/p',
            parentSessionId: 'host-1',
            roles: ROLES,
            stage: 'repairing',
            sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 's-rej-resume', auditor: 's-aud' },
            builderSessions: ['s-rej-resume'],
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

    const promptSpy = vi.fn(async () => ({ delivered: true }));
    const cancelSpy = vi.fn(async (sid: string) => {
      await Promise.resolve();
      throw new Error(`adapter cancel rejected:${sid}`);
    });
    const busy = new Set<string>(['s-rej-stop']);
    const bgCounts = new Set<string>(['s-rej-over', 's-rej-resume']);
    const sessions = {
      list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
      metaOf: (sid: string) => ({
        id: sid,
        status: busy.has(sid) ? 'running' : 'idle',
        engine: 'codex',
        title: 'b',
        cwd: '/repo/p',
        createdAt: 1,
        updatedAt: 1,
      }),
      getMessages: () => [],
      automatedPromptBlockingStatus: () => undefined,
      hasSession: () => true,
      changesDigest: async () => 'M a.ts (+1/-1)',
      announceUser: () => undefined,
      subscribe: () => () => undefined,
      commandIdForTurn: () => undefined,
      isSessionBusy: (sid: string) => busy.has(sid),
      remoteBackgroundCounts: (sid: string) => (bgCounts.has(sid) ? { alive: 1, pending: 1 } : undefined),
      createRaceRole: vi.fn(async () => ({ id: 'role-new' })),
      prompt: promptSpy,
      onTurnEnded: vi.fn(() => () => undefined),
      cancel: cancelSpy,
      persistMetas: () => undefined,
      linkRaceRoleFamilies: () => undefined,
      linkChanges: () => undefined,
      setRaceLookup: () => undefined,
    };
    const settings = { get: () => ({ language: 'zh', race: { roles: ROLES } }) };
    const raceManager = new RaceManager(sessions as never, settings as never);
    raceManager.get('race-rej-stop')!.interrupted = false;
    const handler = new RpcHandler({ sessions, settings, race: raceManager } as unknown as ConstructorParameters<typeof RpcHandler>[0]);

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      // 1) stopRole（user-stop -> RaceManager.cancelTurn）
      await handler.handle('race.stopRole', { raceId: 'race-rej-stop', role: 'builder' }, RPC_CTX);
      expect(cancelSpy).toHaveBeenCalledWith('s-rej-stop');

      // 2) interrupted+idle+后台 下 overrideAudit（supersede -> RaceManager.cancelTurnWait）
      const over = await handler.handle('race.overrideAudit', { raceId: 'race-rej-over' }, RPC_CTX);
      expect((over as { stage: string; auditOverridden?: boolean }).stage).toBe('done');
      expect((over as { stage: string; auditOverridden?: boolean }).auditOverridden).toBe(true);
      await raceManager.flushHostDeliveries();

      // 3) interrupted+idle+后台 下 resume（captureCancelPromise=true -> await cancelTurnWait）：失败并阻断发 builder prompt
      promptSpy.mockClear();
      await handler.handle('race.resume', { raceId: 'race-rej-resume' }, RPC_CTX);
      await new Promise<void>((r) => setTimeout(r, 30));
      expect(promptSpy).not.toHaveBeenCalled();
      expect(raceManager.get('race-rej-resume')?.interrupted).toBe(true);
      expect(raceManager.get('race-rej-resume')?.error).toContain('adapter cancel rejected:s-rej-resume');
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('race.create 按工作流模式校验 maxRepairRounds：plan_only 放行 0 并归一为 0，有修复回环模式仍拒 0', async () => {
    const created: Array<Record<string, unknown>> = [];
    const createDeps = {
      sessions: {
        list: () => [{ id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 }],
        metaOf: (id: string) =>
          id === 'host-1' ? { id: 'host-1', cwd: '/repo/p', engine: 'codex', title: 'host', createdAt: 1, updatedAt: 1 } : undefined,
        hasSession: (id: string) => id === 'host-1',
        isArchived: () => false,
        getMessages: () => [],
      },
      settings: {
        get: () => ({
          language: 'zh',
          race: { enableRacerC: false, defaultPreJudgeMode: 'off', defaultMaxRepairRounds: 5, roles: ROLES },
        }),
      },
      race: {
        create: (req: Record<string, unknown>) => {
          created.push(req);
          return {
            id: `race-${created.length}`,
            mode: req.mode,
            prompt: req.prompt,
            cwd: '/repo/p',
            roles: ROLES,
            stage: 'planning',
            sessions: {},
            finalPlanVersion: 1,
            annotations: [],
            repairRound: 0,
            maxRepairRounds: req.maxRepairRounds,
            createdAt: 1,
            updatedAt: 1,
          };
        },
        list: () => [],
      },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const handler = new RpcHandler(createDeps);

    // plan_only：手机端 RaceFireSheet 发 maxRepairRounds: 0，以及缺省 / 正整数均归一为 0
    await handler.handle(
      'race.create',
      { parentSessionId: 'host-1', prompt: '审核方案', mode: 'plan_only', maxRepairRounds: 0, roles: ROLES },
      RPC_CTX,
    );
    expect(created.at(-1)?.mode).toBe('plan_only');
    expect(created.at(-1)?.maxRepairRounds).toBe(0);

    await handler.handle(
      'race.create',
      { parentSessionId: 'host-1', prompt: '审核方案', mode: 'plan_only', roles: ROLES },
      RPC_CTX,
    );
    expect(created.at(-1)?.maxRepairRounds).toBe(0);

    await handler.handle(
      'race.create',
      { parentSessionId: 'host-1', prompt: '审核方案', mode: 'plan_only', maxRepairRounds: 5, roles: ROLES },
      RPC_CTX,
    );
    expect(created.at(-1)?.maxRepairRounds).toBe(0);

    // plan_only 非法值仍拒绝
    for (const bad of [-1, 1.5, 21, '0', null]) {
      await expect(
        handler.handle(
          'race.create',
          { parentSessionId: 'host-1', prompt: '审核方案', mode: 'plan_only', maxRepairRounds: bad, roles: ROLES },
          RPC_CTX,
        ),
      ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: maxRepairRounds' });
    }

    // 有修复回环的 3 档模式：0 仍被拒绝，合法值透传
    for (const mode of ['full', 'build_audit', 'audit_repair'] as const) {
      await expect(
        handler.handle(
          'race.create',
          { parentSessionId: 'host-1', prompt: '执行任务', mode, maxRepairRounds: 0, roles: ROLES },
          RPC_CTX,
        ),
      ).rejects.toMatchObject({ code: -32602, message: 'invalid_params: maxRepairRounds' });

      await handler.handle(
        'race.create',
        { parentSessionId: 'host-1', prompt: '执行任务', mode, maxRepairRounds: 4, roles: ROLES },
        RPC_CTX,
      );
      expect(created.at(-1)?.mode).toBe(mode);
      expect(created.at(-1)?.maxRepairRounds).toBe(4);
    }
  });
});
