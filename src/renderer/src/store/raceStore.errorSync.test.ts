// @vitest-environment jsdom
//
// P2 单调权威快照同步测试：
//  1. 收到带 viewModel 的 race.error 帧：一次写入 interrupted/error/canResumeDirectly，不再二次打 raceGet；
//  2. 同代际旧 seq 或旧 producerEpoch 帧按单调秩序静默丢弃；
//  3. seq 跳号或缺 viewModel 触发按需 raceGet 补拉，且补拉受 cursor 防回归保护；
//  4. 无序号遗留信封仅在带有完整 viewModel 时兼容应用。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceEventEnvelope, RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../test/raceViewModelFixture';

// chatStore 必须先于 raceStore 加载：二者经 i18n 成环（应用入口同序），反序会在
// 模块求值期读到未初始化的 useRaceStore。
import './chatStore';
import { useRaceStore } from './raceStore';

const RID = 'race-1';

function vm(patch: Partial<RaceGroup>, opts?: { producerEpoch?: number; seq?: number; revision?: number }): RaceViewModel {
  const epoch = opts?.producerEpoch ?? 1;
  const seq = opts?.seq ?? 1;
  const revision = opts?.revision ?? 1;
  return makeTestRaceViewModel(
    { id: RID, stage: 'auditing', revision, updatedAt: seq, ...patch },
    {},
    { head: { producerEpoch: epoch, seq, revision } },
  );
}

/** 测试替身：仅 raceStore 用到的三个 preload 方法。 */
interface RaceBridgeStub {
  raceList: () => Promise<RaceViewModel[]>;
  raceGet: (id: string) => Promise<RaceViewModel | null>;
  onRaceEvent: (cb: (e: RaceEventEnvelope) => void) => () => void;
}

let emit: (e: RaceEventEnvelope) => void = () => undefined;
let authoritative: RaceViewModel = vm({});
let raceGetCalls = 0;

beforeEach(async () => {
  authoritative = vm({ interrupted: true, error: '审计员未输出裁决行' }, { producerEpoch: 1, seq: 4, revision: 4 });
  raceGetCalls = 0;
  const stub: RaceBridgeStub = {
    raceList: async () => [vm({}, { producerEpoch: 1, seq: 1, revision: 1 })],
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
  useRaceStore.setState({ races: {}, raceCursors: {}, errorDismissed: {} });
  await useRaceStore.getState().init();
});

describe('raceStore 单调权威视图模型同步', () => {
  it('race.error 携带权威 viewModel 时就地对齐 interrupted/canResumeDirectly，零二次 raceGet', () => {
    expect(useRaceStore.getState().races[RID]!.canResumeDirectly).toBe(false);

    const errVm = vm({ interrupted: true, error: '审计员未输出裁决行' }, { producerEpoch: 1, seq: 2, revision: 2 });
    emit({
      raceId: RID,
      ts: 2,
      producerEpoch: 1,
      seq: 2,
      revision: 2,
      event: { type: 'race.error', message: '审计员未输出裁决行' },
      viewModel: errVm,
    });

    const cur = useRaceStore.getState().races[RID]!;
    expect(cur.interrupted).toBe(true);
    expect(cur.error).toBe('审计员未输出裁决行');
    expect(cur.canResumeDirectly).toBe(true);
    expect(raceGetCalls).toBe(0);
  });

  it('乱序旧 seq 与旧 producerEpoch 帧直接丢弃，不覆盖较新快照', () => {
    const epochHead = vm({ stage: 'judging' }, { producerEpoch: 2, seq: 1, revision: 2 });
    emit({
      raceId: RID,
      ts: 10,
      producerEpoch: 2,
      seq: 1,
      revision: 2,
      event: { type: 'race.sync' },
      viewModel: epochHead,
    });
    const newer = vm({ stage: 'building' }, { producerEpoch: 2, seq: 2, revision: 3 });
    emit({
      raceId: RID,
      ts: 11,
      producerEpoch: 2,
      seq: 2,
      revision: 3,
      event: { type: 'race.sync' },
      viewModel: newer,
    });
    expect(useRaceStore.getState().races[RID]!.stage).toBe('building');

    // 同代际旧 seq
    emit({
      raceId: RID,
      ts: 12,
      producerEpoch: 2,
      seq: 1,
      revision: 2,
      event: { type: 'race.sync' },
      viewModel: vm({ stage: 'planning' }, { producerEpoch: 2, seq: 1, revision: 2 }),
    });
    // 旧代际哪怕 seq 很大也必须丢弃
    emit({
      raceId: RID,
      ts: 13,
      producerEpoch: 1,
      seq: 99,
      revision: 99,
      event: { type: 'race.sync' },
      viewModel: vm({ stage: 'config' }, { producerEpoch: 1, seq: 99, revision: 99 }),
    });

    expect(useRaceStore.getState().races[RID]!.stage).toBe('building');
    expect(raceGetCalls).toBe(0);
  });

  it('seq 跳号触发按需 raceGet 补拉，且权威返回更新游标', async () => {
    emit({
      raceId: RID,
      ts: 3,
      producerEpoch: 1,
      seq: 4,
      revision: 4,
      event: { type: 'race.sync' },
      viewModel: authoritative,
    });
    await vi.waitFor(() => expect(raceGetCalls).toBe(1));
    expect(useRaceStore.getState().races[RID]!.error).toBe('审计员未输出裁决行');
    expect(useRaceStore.getState().raceCursors[RID]?.seq).toBe(4);
  });

  it('无序号遗留信封直接兼容应用（不强行抛错或卡死）', () => {
    const base = vm({ stage: 'repairing' });
    const fallbackVm = {
      ...base,
      head: { revision: 2 } as unknown as RaceViewModel['head'],
    };
    emit({
      raceId: RID,
      ts: 20,
      event: { type: 'race.sync' },
      viewModel: fallbackVm,
    });
    expect(useRaceStore.getState().races[RID]!.stage).toBe('repairing');
    expect(raceGetCalls).toBe(0);
  });

  it('高频 race.timer 信封直接按 viewModel 单调消费，不触发二次 raceGet；缺 viewModel 时补拉且旧 raceGet 不倒退游标', async () => {
    const timerVm = vm({ stage: 'planning', stageAt: 500 }, { producerEpoch: 1, seq: 2, revision: 2 });
    emit({
      raceId: RID,
      ts: 21,
      producerEpoch: 1,
      seq: 2,
      revision: 2,
      event: { type: 'race.timer', stageAt: 500 },
      viewModel: timerVm,
    });
    expect(useRaceStore.getState().races[RID]!.stageAt).toBe(500);
    expect(raceGetCalls).toBe(0);

    // 缺 viewModel 触发 raceGet 补拉（authoritative 为 seq=4）
    emit({
      raceId: RID,
      ts: 22,
      producerEpoch: 1,
      seq: 3,
      revision: 3,
      event: { type: 'race.sync' },
    });
    await vi.waitFor(() => expect(raceGetCalls).toBe(1));
    expect(useRaceStore.getState().raceCursors[RID]?.seq).toBe(4);

    // 若迟到的旧 raceGet 返回 seq=2，不得覆盖已推进到 seq=4 的快照
    authoritative = vm({ stage: 'config' }, { producerEpoch: 1, seq: 2, revision: 2 });
    useRaceStore.getState().openRace(RID);
    await vi.waitFor(() => expect(raceGetCalls).toBe(2));
    expect(useRaceStore.getState().races[RID]!.stage).toBe('auditing');
    expect(useRaceStore.getState().raceCursors[RID]?.seq).toBe(4);
  });

  it('errorDismissed 签名在收到新 race.error 或错误消除时自动清除；瞬态命令拒绝 race.error 可就地浮现', () => {
    const errVm = vm({ interrupted: true, error: '首次报错' }, { producerEpoch: 1, seq: 2, revision: 2 });
    emit({
      raceId: RID,
      ts: 30,
      producerEpoch: 1,
      seq: 2,
      revision: 2,
      event: { type: 'race.error', message: '首次报错' },
      viewModel: errVm,
    });
    useRaceStore.setState({ activeRaceId: RID });
    useRaceStore.getState().dismissError();
    expect(useRaceStore.getState().errorDismissed[RID]).toBeDefined();

    // 收到瞬态 race.error（如 done 场次命令准入拒绝，viewModel.error 为 undefined）仍浮现 message 并清除 dismiss
    const cleanVm = vm({ stage: 'done', error: undefined }, { producerEpoch: 1, seq: 3, revision: 3 });
    emit({
      raceId: RID,
      ts: 31,
      producerEpoch: 1,
      seq: 3,
      revision: 3,
      event: { type: 'race.error', message: '命令在当前阶段不可用' },
      viewModel: cleanVm,
    });
    expect(useRaceStore.getState().errorDismissed[RID]).toBeUndefined();
    expect(useRaceStore.getState().races[RID]!.error).toBe('命令在当前阶段不可用');
  });

  it('同阶段复播 race.stage 与裁判采纳/批注/初审采纳动作会清除瞬态 error 且不触发阶段飘字', async () => {
    useRaceStore.setState({
      activeRaceId: RID,
      races: { [RID]: vm({ stage: 'repairing', error: '旧拦截报错' }, { producerEpoch: 1, seq: 1, revision: 1 }) },
    });
    emit({
      raceId: RID,
      ts: 3,
      producerEpoch: 1,
      seq: 2,
      revision: 2,
      event: { type: 'race.stage', stage: 'repairing', stageAt: 10 },
      viewModel: vm({ stage: 'repairing', stageAt: 10, error: undefined }, { producerEpoch: 1, seq: 2, revision: 2 }),
    });
    expect(useRaceStore.getState().races[RID]!.error).toBeUndefined();
    expect(useRaceStore.getState().stageFlash).toBeNull();

    Object.assign(window.cyberslots, {
      raceAdopt: vi.fn().mockResolvedValue(undefined),
      raceRevise: vi.fn().mockResolvedValue(undefined),
      raceAcceptPreJudge: vi.fn().mockResolvedValue(undefined),
    });

    useRaceStore.setState({
      races: { [RID]: vm({ stage: 'judging', finalPlan: 'p', finalPlanVersion: 1, annotations: [], error: '裁判瞬态错误' }) },
    });
    await useRaceStore.getState().adopt('adoptA');
    expect(useRaceStore.getState().races[RID]!.error).toBeUndefined();

    useRaceStore.setState({
      races: { [RID]: vm({ stage: 'judging', finalPlan: 'p', finalPlanVersion: 1, annotations: [], error: '修订瞬态错误' }) },
    });
    await useRaceStore.getState().revise('再改一点');
    expect(useRaceStore.getState().races[RID]!.error).toBeUndefined();

    useRaceStore.setState({
      races: { [RID]: vm({ stage: 'judging', error: '初审前错误' }) },
    });
    await useRaceStore.getState().acceptPreJudge();
    expect(useRaceStore.getState().races[RID]!.error).toBeUndefined();
  });
});
