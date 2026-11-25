import { describe, expect, it } from 'vitest';

import { latestTestedVersion } from '@shared/engineCertification';
import { shouldEnableFlightRecorder } from './flightRecorder';

describe('FlightRecorder 启用判定（方案 A：高于实测基线自动零写盘护航）', () => {
  const baseSettings = { engineWireRuntime: false, flightRecorder: undefined };

  it('生产构建 + 非观察期 + 版本高于实测基线 → 自动开启', () => {
    expect(
      shouldEnableFlightRecorder({
        engine: 'claude',
        engineVersion: '9.9.9',
        settings: baseSettings,
        isDevBuild: false,
        isProbation: false,
        env: {},
      }),
    ).toBe(true);
  });

  it('生产构建 + 非观察期 + 版本命中实测基线 → 默认不开', () => {
    const tested = latestTestedVersion('claude')!;
    expect(
      shouldEnableFlightRecorder({
        engine: 'claude',
        engineVersion: tested,
        settings: baseSettings,
        isDevBuild: false,
        isProbation: false,
        env: {},
      }),
    ).toBe(false);
  });

  it('用户显式关闭 flightRecorder: false 时即使高于实测基线也不开启', () => {
    expect(
      shouldEnableFlightRecorder({
        engine: 'claude',
        engineVersion: '9.9.9',
        settings: { engineWireRuntime: false, flightRecorder: false },
        isDevBuild: false,
        isProbation: false,
        env: {},
      }),
    ).toBe(false);
  });
});
