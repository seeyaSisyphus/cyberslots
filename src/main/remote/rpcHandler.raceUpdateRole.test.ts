/**
 * race.updateRole 角色白名单契约单测 —— 2026-10-04。
 *
 * 背景：审计停摆横幅承诺「可调整/更换审计角色」，但 RPC 白名单曾是
 * `role !== 'judge' && !RACER_ROLES.includes(role)` → 手机端传 auditor/builder
 * 被 `invalid_params: role` 硬拒。放宽为 `RACE_ROLES`（含 builder/auditor）后，
 * 本文件钉住参数校验分支：合法角色放行、preJudge/垃圾值拒收、未配置角色拒收、
 * done 阶段拒收。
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

import type { RaceRole, RaceRoleConfig, RaceRoleConfigs } from '@shared/race';

import { RpcHandler } from './rpcHandler';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

function makeHandler(stage = 'auditing', roles: RaceRoleConfigs = ROLES): {
  raceUpdateRole: (p: Record<string, unknown>) => unknown;
  updates: Array<{ raceId: string; role: RaceRole; cfg: RaceRoleConfig }>;
} {
  const updates: Array<{ raceId: string; role: RaceRole; cfg: RaceRoleConfig }> = [];
  const group = {
    id: 'race-1',
    prompt: 'p',
    cwd: '',
    roles,
    stage,
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
  };
  const deps = {
    sessions: { list: () => [], getMessages: () => [] },
    settings: { get: () => ({ language: 'zh' }) },
    race: {
      get: (id: string) => (id === 'race-1' ? group : null),
      updateRole: (raceId: string, role: RaceRole, cfg: RaceRoleConfig) => {
        updates.push({ raceId, role, cfg });
      },
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceUpdateRole(p: Record<string, unknown>): unknown;
  };
  return { raceUpdateRole: (p) => handler.raceUpdateRole(p), updates };
}

const cfg = { engine: 'kimi', modelId: 'k3' };

describe('race.updateRole · dsh 模式（agentPreset）', () => {
  it('builder 的 dsh 模式随 updateRole 下发（建会话前可调）', () => {
    const roles: RaceRoleConfigs = { ...ROLES, builder: { engine: 'dsh', modelId: 'deepseek-r1' } };
    const { raceUpdateRole, updates } = makeHandler('building', roles);
    raceUpdateRole({
      raceId: 'race-1',
      role: 'builder',
      cfg: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.cfg.agentPreset).toBe('minimal');
  });

  it('非 builder 的 preset 一律丢弃（主进程硬编码 standard，契约 261）', () => {
    const { raceUpdateRole, updates } = makeHandler('planning');
    raceUpdateRole({
      raceId: 'race-1',
      role: 'racerA',
      cfg: { engine: 'dsh', modelId: 'deepseek-r1', agentPreset: 'minimal' },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.cfg).not.toHaveProperty('agentPreset');
  });
});

describe('race.updateRole · 角色白名单', () => {
  it('auditor 放行（报障：审计角色可换）', () => {
    const { raceUpdateRole, updates } = makeHandler();
    raceUpdateRole({ raceId: 'race-1', role: 'auditor', cfg });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.role).toBe('auditor');
    expect(updates[0]!.cfg).toMatchObject({ engine: 'kimi', modelId: 'k3' });
  });

  it('builder 放行', () => {
    const { raceUpdateRole, updates } = makeHandler('building');
    raceUpdateRole({ raceId: 'race-1', role: 'builder', cfg });
    expect(updates[0]!.role).toBe('builder');
  });

  it('judge / racerA 仍放行', () => {
    const { raceUpdateRole, updates } = makeHandler('judging');
    raceUpdateRole({ raceId: 'race-1', role: 'judge', cfg });
    raceUpdateRole({ raceId: 'race-1', role: 'racerA', cfg });
    expect(updates.map((u) => u.role)).toEqual(['judge', 'racerA']);
  });

  it('preJudge 放行（AI 初审可调整并丢弃 agentPreset）', () => {
    const roles: RaceRoleConfigs = { ...ROLES, preJudge: { engine: 'codex', modelId: 'm' } };
    const { raceUpdateRole, updates } = makeHandler('judging', roles);
    raceUpdateRole({
      raceId: 'race-1',
      role: 'preJudge',
      cfg: { engine: 'kimi', modelId: 'k3', effort: 'high', agentPreset: 'minimal' },
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.role).toBe('preJudge');
    expect(updates[0]!.cfg).toMatchObject({ engine: 'kimi', modelId: 'k3', effort: 'high' });
    expect(updates[0]!.cfg).not.toHaveProperty('agentPreset');
  });

  it('垃圾值 / 缺省 role → invalid_params: role', () => {
    const { raceUpdateRole } = makeHandler();
    expect(() => raceUpdateRole({ raceId: 'race-1', role: 'nope', cfg })).toThrow(/role/);
    expect(() => raceUpdateRole({ raceId: 'race-1', cfg })).toThrow(/role/);
  });

  it('未配置的角色（racerC 未启用）→ race_invalid_state', () => {
    const { raceUpdateRole } = makeHandler('planning');
    expect(() => raceUpdateRole({ raceId: 'race-1', role: 'racerC', cfg })).toThrow(/race_invalid_state|invalid_state/);
  });

  it('done 阶段 → race_invalid_state', () => {
    const { raceUpdateRole } = makeHandler('done');
    expect(() => raceUpdateRole({ raceId: 'race-1', role: 'auditor', cfg })).toThrow(/invalid_state/);
  });

  it('同步与异步 updateRoleWithReceipt 透传 effortEffect / effortRerun / effortPendingStart；await 期间赛马被删抛 4004', async () => {
    let alive = true;
    let mode: 'sync-rerun' | 'sync-pending' | 'async-hot' | 'async-deleted' = 'sync-rerun';
    const group = {
      id: 'race-1',
      prompt: 'p',
      cwd: '',
      roles: ROLES,
      stage: 'planning',
      sessions: { racerA: 's-a' },
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 1,
    };
    const deps = {
      sessions: { list: () => [], getMessages: () => [] },
      settings: { get: () => ({ language: 'zh' }) },
      race: {
        get: (id: string) => (alive && id === 'race-1' ? group : null),
        updateRole: vi.fn(),
        updateRoleWithReceipt: () => {
          if (mode === 'sync-rerun') return { effortRerun: true };
          if (mode === 'sync-pending') return { effortPendingStart: true };
          if (mode === 'async-hot') return Promise.resolve({ effortEffect: 'hot' as const });
          return Promise.resolve({ effortEffect: 'hot' as const }).then((r) => {
            alive = false;
            return r;
          });
        },
      },
    } as unknown as ConstructorParameters<typeof RpcHandler>[0];
    const handler = new RpcHandler(deps) as unknown as {
      raceUpdateRole(p: Record<string, unknown>): unknown;
    };

    expect(handler.raceUpdateRole({ raceId: 'race-1', role: 'racerA', cfg })).toMatchObject({ effortRerun: true });
    mode = 'sync-pending';
    expect(handler.raceUpdateRole({ raceId: 'race-1', role: 'racerA', cfg })).toMatchObject({ effortPendingStart: true });
    mode = 'async-hot';
    await expect(handler.raceUpdateRole({ raceId: 'race-1', role: 'racerA', cfg })).resolves.toMatchObject({
      effortEffect: 'hot',
    });
    mode = 'async-deleted';
    await expect(handler.raceUpdateRole({ raceId: 'race-1', role: 'racerA', cfg })).rejects.toMatchObject({
      code: 4004,
      message: 'race_not_found',
    });
  });
});
