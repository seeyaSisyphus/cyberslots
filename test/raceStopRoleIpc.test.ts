/**
 * IPC.raceStopRole 主进程通道与预加载暴露端到端单测：
 * - `registerRaceIpc` 注册 `IPC.raceStopRole`（`race:stop-role`），委托 `apps.raceControl.stopRole(raceId, role)` 并透传布尔返回值；
 * - 配合真实 `RaceControlAppService`，桌面端（未传 `checkAllowed`）在角色空闲/越界时返回 `false` 而不抛出异常；
 * - `RACE_COMMAND_SPECS.stopRole` 与 `IPC.raceStopRole` 口径严格一致。
 */

import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  handlers: new Map<string, (_e: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (ch: string, fn: (_e: unknown, ...args: unknown[]) => unknown) => {
      captured.handlers.set(ch, fn);
    },
  },
}));
vi.mock('../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { IPC } from '@shared/ipc';
import type { RaceGroup } from '@shared/race';
import { RACE_COMMAND_SPECS } from '@shared/raceSpec';
import { RaceControlAppService } from '../src/main/app/raceControl';
import { registerRaceIpc } from '../src/main/ipc/race.ipc';

function sampleGroup(over: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r-1',
    prompt: 'task',
    cwd: '/tmp/repo',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k2' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
    },
    stage: 'building',
    sessions: { builder: 's-builder' },
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

describe('IPC.raceStopRole · 注册与委托', () => {
  it('registerRaceIpc 注册 race:stop-role 并委托 apps.raceControl.stopRole 返回布尔值', async () => {
    captured.handlers.clear();
    const raceControl = {
      stopRole: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
    };
    registerRaceIpc({
      race: {} as never,
      apps: { raceControl } as never,
    } as never);

    const handler = captured.handlers.get(IPC[RACE_COMMAND_SPECS.stopRole.ipcKey!]);
    expect(handler).toBeDefined();
    await expect(handler?.({}, 'r-1', 'builder')).resolves.toBe(true);
    await expect(handler?.({}, 'r-1', 'auditor')).resolves.toBe(false);
    expect(raceControl.stopRole).toHaveBeenNthCalledWith(1, 'r-1', 'builder');
    expect(raceControl.stopRole).toHaveBeenNthCalledWith(2, 'r-1', 'auditor');
  });

  it('串联真实 RaceControlAppService 时，IPC 通道回传 RaceManager.stopRole 的布尔结果且不抛未捕获异常', async () => {
    captured.handlers.clear();
    const stopRoleMock = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const raceMock = {
      get: () => sampleGroup(),
      stopRole: stopRoleMock,
    };
    const raceControl = new RaceControlAppService({
      race: raceMock as never,
    });
    registerRaceIpc({
      race: raceMock as never,
      apps: { raceControl } as never,
    } as never);

    const handler = captured.handlers.get(IPC.raceStopRole)!;
    await expect(handler({}, 'r-1', 'builder')).resolves.toBe(true);
    await expect(handler({}, 'r-1', 'builder')).resolves.toBe(false);
    expect(stopRoleMock).toHaveBeenCalledTimes(2);
  });

  it('NEW-P1-2 & NEW-P0-2：IPC.raceSetPreJudgeMode 与 IPC.raceUpdateRole 透传 checkAllowed=true，在状态不允许时拒绝抛出', async () => {
    captured.handlers.clear();
    const adoptedGroup = sampleGroup({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      sessions: { racerA: 's-a', racerB: 's-b' },
    });
    const revertingGroup = sampleGroup({
      id: 'r-rev',
      stage: 'repairing',
      revertingBuilder: true,
    });
    const setPreJudgeModeMock = vi.fn();
    const updateRoleMock = vi.fn();
    const raceMock = {
      get: (id: string) => (id === 'r-rev' ? revertingGroup : adoptedGroup),
      setPreJudgeMode: setPreJudgeModeMock,
      updateRole: updateRoleMock,
    };
    const raceControl = new RaceControlAppService({ race: raceMock as never });
    registerRaceIpc({
      race: raceMock as never,
      apps: { raceControl } as never,
    } as never);

    const setPreJudgeHandler = captured.handlers.get(IPC.raceSetPreJudgeMode)!;
    await expect(setPreJudgeHandler({}, 'r-1', { mode: 'suggest' })).rejects.toThrow('race_invalid_state');
    expect(setPreJudgeModeMock).not.toHaveBeenCalled();

    const updateRoleHandler = captured.handlers.get(IPC.raceUpdateRole)!;
    await expect(
      updateRoleHandler({}, 'r-rev', 'builder', { engine: 'kimi', modelId: 'k3' }),
    ).rejects.toThrow('race_invalid_state');
    expect(updateRoleMock).not.toHaveBeenCalled();
  });

  it('IPC.raceUpdateRole 透传 auditRoleBinding 到 updateRoleWithReceipt 并回传异步回执', async () => {
    captured.handlers.clear();
    const binding = {
      presetId: 'security',
      nameSnapshot: '安全审计',
      promptSnapshot: 'check security',
    };
    const updateRoleWithReceipt = vi.fn().mockResolvedValueOnce({ effortEffect: 'hot' });
    const raceMock = {
      get: () => sampleGroup({ stage: 'auditing', sessions: { auditor: 's-a' } }),
      updateRole: vi.fn(),
      updateRoleWithReceipt,
    };
    const raceControl = new RaceControlAppService({ race: raceMock as never });
    registerRaceIpc({
      race: raceMock as never,
      apps: { raceControl } as never,
    } as never);

    const updateRoleHandler = captured.handlers.get(IPC.raceUpdateRole)!;
    await expect(
      updateRoleHandler(
        {},
        'r-1',
        'auditor',
        { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        { auditRoleBinding: binding },
      ),
    ).resolves.toEqual({ effortEffect: 'hot' });
    expect(updateRoleWithReceipt).toHaveBeenCalledWith(
      'r-1',
      'auditor',
      { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
      { auditRoleBinding: binding },
    );
  });
});
