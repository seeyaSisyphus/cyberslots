/**
 * race.stopRole 契约单测 —— 2026-10-27（赛马执行期单角色停止）。
 *
 * 背景：手机端此前只有整场「中止」（race.stop → aborted），停掉一个跑偏的角色
 * 只能连带终止整场赛马。新增 race.stopRole 后必须锁住三件事：
 *  ① 参数/状态门槛与编排器同源（`@shared/raceMachine`，不满足回 4009）；
 *  ② 无在飞回合（编排器返回 false）**不得假成功**，同样回 4009；
 *  ③ 合法路径把 raceId + role 原样交给编排器，不做端内二次判定。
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

import type { RaceRole, RaceRoleConfigs } from '@shared/race';

import { RpcHandler } from './rpcHandler';

const ROLES: RaceRoleConfigs = {
  racerA: { engine: 'codex', modelId: 'm' },
  racerB: { engine: 'codex', modelId: 'm' },
  judge: { engine: 'codex', modelId: 'm' },
  builder: { engine: 'codex', modelId: 'm' },
  auditor: { engine: 'codex', modelId: 'm' },
};

function makeHandler(opts: {
  stage?: string;
  roles?: RaceRoleConfigs;
  /** 编排器返回值：true = 真停掉了一个在飞回合。 */
  stopped?: boolean;
} = {}): {
  raceStopRole: (p: Record<string, unknown>) => unknown;
  calls: Array<{ raceId: string; role: RaceRole }>;
} {
  const calls: Array<{ raceId: string; role: RaceRole }> = [];
  const group = {
    id: 'race-1',
    prompt: 'p',
    cwd: '',
    roles: opts.roles ?? ROLES,
    stage: opts.stage ?? 'auditing',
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
      stopRole: (raceId: string, role: RaceRole) => {
        calls.push({ raceId, role });
        return opts.stopped ?? true;
      },
    },
  } as unknown as ConstructorParameters<typeof RpcHandler>[0];
  const handler = new RpcHandler(deps) as unknown as {
    raceStopRole(p: Record<string, unknown>): unknown;
  };
  return { raceStopRole: (p) => handler.raceStopRole(p), calls };
}

async function rpcError(run: () => unknown): Promise<{ code: number; message: string }> {
  try {
    await run();
  } catch (err) {
    return err as { code: number; message: string };
  }
  throw new Error('expected the RPC to reject');
}

describe('race.stopRole · 单角色停止', () => {
  it('合法角色 + 在飞回合 → 原样委托编排器并回投影', async () => {
    const { raceStopRole, calls } = makeHandler();
    const res = (await raceStopRole({ raceId: 'race-1', role: 'auditor' })) as { id: string; stage: string };
    expect(calls).toEqual([{ raceId: 'race-1', role: 'auditor' }]);
    expect(res.id).toBe('race-1');
    expect(res.stage).toBe('auditing');
  });

  it('AI 初审内部角色 → 放行并原样委托编排器', async () => {
    const { raceStopRole, calls } = makeHandler({ stage: 'judging' });
    const res = (await raceStopRole({ raceId: 'race-1', role: 'preJudge' })) as { id: string; stage: string };
    expect(calls).toEqual([{ raceId: 'race-1', role: 'preJudge' }]);
    expect(res.id).toBe('race-1');
    expect(res.stage).toBe('judging');
  });

  it('无在飞回合（编排器 false）→ 4009，不假成功', async () => {
    const { raceStopRole } = makeHandler({ stopped: false });
    const err = await rpcError(() => raceStopRole({ raceId: 'race-1', role: 'auditor' }));
    expect(err.code).toBe(4009);
    expect(err.message).toBe('race_invalid_state');
  });

  it('done 阶段 / 未参赛角色 → 4009（与编排器同源门禁）', async () => {
    const done = makeHandler({ stage: 'done' });
    expect((await rpcError(() => done.raceStopRole({ raceId: 'race-1', role: 'auditor' }))).code).toBe(4009);
    expect(done.calls).toHaveLength(0);

    const noRacerC = makeHandler();
    expect((await rpcError(() => noRacerC.raceStopRole({ raceId: 'race-1', role: 'racerC' }))).code).toBe(4009);
    expect(noRacerC.calls).toHaveLength(0);
  });

  it('垃圾 role → invalid_params，不触达编排器', async () => {
    const { raceStopRole, calls } = makeHandler();
    for (const role of ['builder2', undefined, 7]) {
      const err = await rpcError(() => raceStopRole({ raceId: 'race-1', role }));
      expect(err.code).toBe(-32602);
      expect(err.message).toBe('invalid_params: role');
    }
    expect(calls).toHaveLength(0);
  });
});
