/**
 * dsh 适配器会话回放 —— 把录制的 wire 帧经**真实** `normalizeFollowItem` 跑一遍，
 * 与 `expected.json` 逐字段比对。
 *
 * 与 `protocol.wire.test.ts` 的分工：那个文件用**手写单帧**验证「某个已知形态映射正确」；
 * 本文件用**整段录制**验证「一次真实会话的整体归一化结果没变」。前者挡不住
 * 「多帧交互后状态错位」与「上游整体改版」，后者能 —— 且改动的可见面是
 * expected.json 的 diff，评审者一眼能看出「这次上游升级到底改了什么」。
 *
 * 无密钥、无网络、无子进程：只跑纯归一化函数，CI 可跑（CS_SNAPSHOT=replay）。
 */
import { describe, expect, it } from 'vitest';

import { normalizeFollowItem, type DshNormalizedEvent } from '../../src/main/engine/dsh/protocol';
import {
  assertRecordAllowed,
  listScenarios,
  readMeta,
  replayScenario,
  snapshotMode,
  type ScenarioRef,
} from './replay';

const ENGINE = 'dsh';
/** 录制里的会话 id 在归一化时会被替换成 `<sessionId>` 令牌，这里给一个稳定值即可。 */
const SESSION_ID = 'ses-replay-fixture';

/**
 * 归一化：逐帧过真实函数，丢掉已知静默帧（null）。
 *
 * 刻意**保留** `unknown` 帧而不是过滤掉 —— 上游新增帧类型时会产出 unknown，
 * 那正是我们想看见的漂移信号（若过滤掉，漂移就静默了）。
 */
function normalizeFrames(frames: unknown[]): unknown[] {
  const out: DshNormalizedEvent[] = [];
  for (const frame of frames) {
    const normalized = normalizeFollowItem(SESSION_ID, frame);
    if (normalized) out.push(normalized);
  }
  return out;
}

const scenarios = listScenarios(ENGINE);

describe(`dsh 适配器会话回放（${scenarios.length} 个场景）`, () => {
  it('场景目录非空（防夹具被误删后测试静默通过）', () => {
    expect(scenarios.length).toBeGreaterThan(0);
  });

  for (const scenario of scenarios) {
    const ref: ScenarioRef = { engine: ENGINE, scenario };

    it(`${scenario}：归一化结果与录制期望一致`, () => {
      const mode = snapshotMode();
      assertRecordAllowed(mode);
      const meta = readMeta(ref);
      // 归一化器标识必须与本测试实际调用的一致 —— 防止「场景声明用 A、测试却跑 B」
      // 这种夹具与实现脱节的静默失效。
      expect(meta.normalizer, `${scenario}/snapshot.json 的 normalizer 与测试不符`).toBe(
        'dsh.normalizeFollowItem',
      );
      expect(meta.description.length, `${scenario} 缺少 description`).toBeGreaterThan(0);

      const result = replayScenario(ref, normalizeFrames);
      expect(result.diff, `${scenario} 归一化结果与期望不符：\n${result.diff}`).toBe('');
      expect(result.ok).toBe(true);
    });
  }
});
