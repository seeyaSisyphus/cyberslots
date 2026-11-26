/**
 * rpcRaceHandlers 远程投影与 viewModelToRemoteRaceGroup 共享迁移单测：
 * - `race.get` / `race.list` 优先调用 `race.remoteViewModel(raceId)`，确保 `isRoleTurnSettling` / `isAwaitingBgDrain` 透传到远端；
 * - 无 `remoteViewModel` 的轻量替身回落 `toRemoteRaceGroup`，保持旧测试兼容；
 * - `viewModelToRemoteRaceGroup` 在 `@shared/raceSnapshotSync` 与 `raceProjection.ts` 为同一导出引用。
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

import { raceCwdGroupId, type RaceGroup } from '@shared/race';
import { viewModelToRemoteRaceGroup as sharedViewModelToRemoteRaceGroup } from '@shared/raceSnapshotSync';
import type { RemoteRaceGroup } from '@shared/remote';
import { viewModelToRemoteRaceGroup as projectionViewModelToRemoteRaceGroup } from './raceProjection';
import { raceGet, raceList } from './rpcRaceHandlers';

function baseGroup(): RaceGroup {
  return {
    id: 'race-proj-1',
    prompt: 'test',
    cwd: '/tmp/repo',
    parentSessionId: 'host-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'codex', modelId: 'gpt-5' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
    },
    stage: 'judging',
    sessions: { racerA: 's-a', racerB: 's-b', judge: 's-j' },
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 2,
  };
}

describe('rpcRaceHandlers · projectRace × remoteViewModel', () => {
  it('viewModelToRemoteRaceGroup 在 shared 与 raceProjection 间同源导出', () => {
    expect(projectionViewModelToRemoteRaceGroup).toBe(sharedViewModelToRemoteRaceGroup);
  });

  it('raceGet 与 raceList 优先调用 race.remoteViewModel，保留 settling status', () => {
    const group = baseGroup();
    const sentinel = {
      id: group.id,
      prompt: group.prompt,
      stage: group.stage,
      stageAt: 2,
      interrupted: false,
      repairRound: 0,
      roles: {},
      sessions: { ...group.sessions },
      roleViews: {
        judge: {
          status: 'running',
          activity: '',
          finished: false,
          active: true,
          contextHandover: false,
          inputTokens: 0,
          outputTokens: 0,
        },
      },
      artifacts: {},
      finalPlanVersion: 1,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 2,
      producerEpoch: 1,
      seq: 7,
      revision: 3,
    } as unknown as RemoteRaceGroup;

    const remoteViewModel = vi.fn(() => sentinel);
    const host = {
      deps: {
        race: {
          get: (id: string) => (id === group.id ? group : null),
          remoteViewModel,
          isAwaitingBgDrain: () => false,
        },
        sessions: {
          getMessages: () => [],
          metaOf: () => undefined,
          list: () => [],
        },
      },
      apps: {
        raceControl: {
          list: () => [group],
          get: (id: string) => (id === group.id ? group : undefined),
        },
      },
    } as unknown as Parameters<typeof raceGet>[0];

    expect(raceGet(host, { raceId: group.id })).toBe(sentinel);
    expect(raceList(host, { sessionId: 'host-1' })).toEqual([sentinel]);
    expect(remoteViewModel).toHaveBeenCalledTimes(2);
    expect(remoteViewModel).toHaveBeenCalledWith(group.id);
  });

  it('race 未实现 remoteViewModel 时回落 toRemoteRaceGroup，兼容现有单测替身', () => {
    const group = baseGroup();
    const host = {
      deps: {
        race: {
          get: (id: string) => (id === group.id ? group : null),
          remoteViewHead: () => ({ producerEpoch: 2, seq: 9, revision: 4 }),
          isAwaitingBgDrain: () => false,
        },
        sessions: {
          getMessages: () => [],
          metaOf: () => undefined,
          list: () => [],
        },
      },
      apps: {
        raceControl: {
          list: () => [group],
          get: (id: string) => (id === group.id ? group : undefined),
        },
      },
    } as unknown as Parameters<typeof raceGet>[0];

    const res = raceGet(host, { raceId: group.id });
    expect(res.id).toBe(group.id);
    expect(res.producerEpoch).toBe(2);
    expect(res.seq).toBe(9);
    expect(res.cwdGroupId).toBe(raceCwdGroupId(group.cwd));
    expect((res as unknown as { cwd?: string }).cwd).toBeUndefined();
  });
});
