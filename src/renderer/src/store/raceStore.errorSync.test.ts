// @vitest-environment jsdom
//
// race.error 事件只带文案；主进程 safe() 同时把 interrupted/error 落进权威库。
// 渲染层若只记 errors 映射，races[id].interrupted 会停在旧值 —— 总控台赛马条
// （读 races[].interrupted）把已停摆的赛马继续画成「审计中」且无「继续」入口
// （2026-10-04 用户报障）。本用例锚定：收到 race.error 后 races[id] 被权威快照盖回。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { raceResumeDirectly } from '@shared/race';
import type { RaceEventEnvelope, RaceGroup } from '@shared/race';

// chatStore 必须先于 raceStore 加载：二者经 i18n 成环（应用入口同序），反序会在
// 模块求值期读到未初始化的 useRaceStore。
import './chatStore';
import { useRaceStore } from './raceStore';

const RID = 'race-1';

function race(patch: Partial<RaceGroup>): RaceGroup {
  return { id: RID, stage: 'auditing', updatedAt: 1, ...patch } as RaceGroup;
}

/** 测试替身：仅 raceStore 用到的三个 preload 方法。 */
interface RaceBridgeStub {
  raceList: () => Promise<RaceGroup[]>;
  raceGet: (id: string) => Promise<RaceGroup | null>;
  onRaceEvent: (cb: (e: RaceEventEnvelope) => void) => () => void;
}

let emit: (e: RaceEventEnvelope) => void = () => undefined;
let authoritative: RaceGroup = race({});
let raceGetCalls = 0;

beforeEach(async () => {
  authoritative = race({ interrupted: true, error: '审计员未输出裁决行' });
  raceGetCalls = 0;
  const stub: RaceBridgeStub = {
    raceList: async () => [race({})],
    raceGet: async () => {
      raceGetCalls++;
      return authoritative;
    },
    onRaceEvent: (cb) => {
      emit = cb;
      return () => undefined;
    },
  };
  Object.defineProperty(window, 'cyberslots', { value: stub, configurable: true, writable: true });
  useRaceStore.setState({ races: {}, errors: {} });
  await useRaceStore.getState().init();
});

describe('raceStore race.error 同步权威快照', () => {
  it('race.error 之后 interrupted 与主进程对齐，赛马条据此出「继续」入口', async () => {
    expect(raceResumeDirectly(useRaceStore.getState().races[RID]!)).toBe(false);

    emit({ raceId: RID, ts: 2, event: { type: 'race.error', message: '审计员未输出裁决行' } } as RaceEventEnvelope);
    await vi.waitFor(() => expect(useRaceStore.getState().races[RID]!.interrupted).toBe(true));

    expect(useRaceStore.getState().errors[RID]).toBe('审计员未输出裁决行');
    expect(raceResumeDirectly(useRaceStore.getState().races[RID]!)).toBe(true);
  });

  it('非 race.error 事件不额外拉快照（高频事件不打 IPC）', () => {
    emit({ raceId: RID, ts: 2, event: { type: 'race.timer', stageAt: 5 } } as RaceEventEnvelope);
    expect(raceGetCalls).toBe(0);
  });

  it('同阶段复播 race.stage 与裁判采纳/批注/初审采纳动作会清除本地 errors[raceId]', async () => {
    useRaceStore.setState({
      activeRaceId: RID,
      races: { [RID]: race({ stage: 'repairing', error: '旧拦截报错' }) },
      errors: { [RID]: '旧拦截报错' },
    });
    emit({ raceId: RID, ts: 3, event: { type: 'race.stage', stage: 'repairing', stageAt: 10 } });
    expect(useRaceStore.getState().errors[RID]).toBeUndefined();
    expect(useRaceStore.getState().stageFlash).toBeNull();

    Object.assign(window.cyberslots, {
      raceAdopt: vi.fn().mockResolvedValue(undefined),
      raceRevise: vi.fn().mockResolvedValue(undefined),
      raceAcceptPreJudge: vi.fn().mockResolvedValue(undefined),
    });

    useRaceStore.setState({
      races: { [RID]: race({ stage: 'judging', finalPlan: 'p', finalPlanVersion: 1, annotations: [] }) },
      errors: { [RID]: '裁判瞬态错误' },
    });
    await useRaceStore.getState().adopt('adoptA');
    expect(useRaceStore.getState().errors[RID]).toBeUndefined();

    useRaceStore.setState({ errors: { [RID]: '修订瞬态错误' } });
    await useRaceStore.getState().revise('再改一点');
    expect(useRaceStore.getState().errors[RID]).toBeUndefined();

    useRaceStore.setState({ errors: { [RID]: '初审前错误' } });
    await useRaceStore.getState().acceptPreJudge();
    expect(useRaceStore.getState().errors[RID]).toBeUndefined();
  });
});
