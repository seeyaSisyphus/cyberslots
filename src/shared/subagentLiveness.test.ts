import { describe, expect, it } from 'vitest';
import {
  SUBAGENT_LIVENESS_KEYS,
  SUBAGENT_QUIET_AFTER_MS,
  remoteIdleMs,
  subagentIdleMs,
  subagentLiveness,
  subagentLivenessKey,
  toRemoteSubagentActivity,
} from './subagentLiveness';

describe('subagentLiveness 判据', () => {
  it('静默阈值边界：差 1ms 仍 active，到点即 quiet', () => {
    expect(subagentLiveness(SUBAGENT_QUIET_AFTER_MS - 1)).toBe('active');
    expect(subagentLiveness(SUBAGENT_QUIET_AFTER_MS)).toBe('quiet');
  });

  it('阈值高于实测单轮 max 思考上限（104s）：长思考不得被误报静默', () => {
    expect(subagentLiveness(104_000)).toBe('active');
  });

  it('桌面已静默时长：回拨时钟归零而非负数', () => {
    expect(subagentIdleMs({ at: 10_000 }, 12_500)).toBe(2_500);
    expect(subagentIdleMs({ at: 10_000 }, 9_000)).toBe(0);
  });

  it('★ 手机端钟差：投影折算 idleMs 后，手机本地时钟差多少都不影响读数', () => {
    const projected = toRemoteSubagentActivity({ at: 1_000_000, phase: 'tool', tool: 'bash' }, 1_030_000);
    expect(projected).toEqual({ idleMs: 30_000, phase: 'tool', tool: 'bash' });
    // 手机时钟比桌面快一小时：收帧本地时刻 = 4_600_000，5s 后读数 = 30s + 5s，与绝对时钟无关。
    expect(remoteIdleMs(projected, 4_600_000, 4_605_000)).toBe(35_000);
    // 手机时钟回拨：流逝量按 0 处理，不出现比投影值更小的读数。
    expect(remoteIdleMs(projected, 4_600_000, 4_599_000)).toBe(30_000);
  });

  it('投影不带无意义的 tool 键（phase 非 tool 时）', () => {
    expect(toRemoteSubagentActivity({ at: 1, phase: 'model' }, 2)).toEqual({ idleMs: 1, phase: 'model' });
  });

  it('文案键：静默压过阶段；否则按阶段', () => {
    expect(subagentLivenessKey('model', 'quiet')).toBe(SUBAGENT_LIVENESS_KEYS.quiet);
    expect(subagentLivenessKey('tool', 'quiet')).toBe(SUBAGENT_LIVENESS_KEYS.quiet);
    expect(subagentLivenessKey('model', 'active')).toBe('subagentPhaseModel');
    expect(subagentLivenessKey('tool', 'active')).toBe('subagentPhaseTool');
    expect(subagentLivenessKey('starting', 'active')).toBe('subagentPhaseStarting');
  });
});
