/**
 * RaceManager 命令准入反馈（P3 W5）：
 * 桌面 IPC 的越界赛马命令不再静默空操作，而是经既有 race.error 事件反馈；
 * resume / cancel 保持幂等，不因已结束场次报错。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import type { RaceEventEnvelope, RaceGroup } from '@shared/race';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { RaceManager } from './RaceManager';

const dirs: string[] = [];
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'race-command-gate-'));
  dirs.push(state.dir);
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function raceGroup(over: Partial<RaceGroup>): RaceGroup {
  return {
    id: 'r-done',
    prompt: 'p',
    cwd: '/tmp',
    roles: {
      racerA: { engine: 'codex', modelId: '' },
      racerB: { engine: 'kimi', modelId: '' },
      judge: { engine: 'codex', modelId: '' },
      builder: { engine: 'codex', modelId: '' },
      auditor: { engine: 'codex', modelId: '' },
    },
    stage: 'done',
    sessions: {},
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function makeManager(
  groups: RaceGroup[] = [raceGroup({})],
  sessionOverrides: Record<string, unknown> = {},
): { manager: RaceManager; send: ReturnType<typeof vi.fn> } {
  writeFileSync(
    join(state.dir, 'races.json'),
    JSON.stringify({ schemaVersion: 1, races: groups }),
    'utf8',
  );
  const sessions = {
    list: () => [{ id: 'host', raceId: undefined }],
    linkRaceRoleFamilies: vi.fn(),
    setRaceLookup: vi.fn(),
    ...sessionOverrides,
  };
  const settings = { get: () => ({ race: { roles: {} } }) };
  const manager = new RaceManager(sessions as never, settings as never);
  const send = vi.fn();
  manager.attach({ send, isDestroyed: () => false } as never);
  return { manager, send };
}

function errorEvents(send: ReturnType<typeof vi.fn>): RaceEventEnvelope[] {
  return send.mock.calls
    .filter(([channel]) => channel === IPC.raceEvent)
    .map(([, envelope]) => envelope as RaceEventEnvelope)
    .filter((envelope) => envelope.event.type === 'race.error');
}

describe('RaceManager 命令准入反馈', () => {
  it('done 场次上 adopt 被拒 → emit race.error，不静默', () => {
    const { manager, send } = makeManager();
    manager.adopt('r-done', 'adoptA');
    const errors = errorEvents(send);
    expect(errors.length).toBe(1);
    expect(errors[0]!.raceId).toBe('r-done');
    expect(errors[0]!.event).toMatchObject({ type: 'race.error' });
  });

  it('不存在的赛马 → emit race.error（赛马不存在或已删除）', () => {
    const { manager, send } = makeManager();
    manager.finalize('missing-race');
    const errors = errorEvents(send);
    expect(errors.length).toBe(1);
    expect(errors[0]!.raceId).toBe('missing-race');
  });

  it('resume 保持幂等：done 场次不报错、不发 race.error', () => {
    const { manager, send } = makeManager();
    manager.resume('r-done');
    expect(errorEvents(send)).toEqual([]);
  });

  it('stopRole 在 done 场次被拒并发 race.error；规划期非活跃回合静默返回 false；活跃回合命中 sessions.cancel 返回 true', () => {
    const done = makeManager();
    expect(done.manager.stopRole('r-done', 'racerA')).toBe(false);
    expect(errorEvents(done.send).length).toBe(1);

    const cancel = vi.fn();
    let busy = false;
    const live = makeManager(
      [raceGroup({ id: 'r-plan', parentSessionId: 'host', stage: 'planning', sessions: { racerA: 's-a', racerB: 's-b' } })],
      {
        isSessionBusy: (sid: string) => busy && sid === 's-a',
        cancel,
      },
    );
    expect(live.manager.stopRole('r-plan', 'racerA')).toBe(false);
    expect(errorEvents(live.send)).toEqual([]);
    expect(cancel).not.toHaveBeenCalled();

    busy = true;
    expect(live.manager.stopRole('r-plan', 'racerA')).toBe(true);
    expect(cancel).toHaveBeenCalledWith('s-a');
  });
});
