import { describe, expect, it } from 'vitest';

import type { EngineConfigsSnapshot } from './types';
import { engineAvailabilityFromSnapshot } from './engineAvailability';

const snap = {
  kimi: { exists: true },
  codex: { exists: false },
  opencode: { installed: true },
  omp: { installed: false },
  antigravity: { installed: true },
  claude: { installed: true },
  dsh: { installed: false },
  pi: { installed: true },
  qoder: { installed: false },
} as unknown as EngineConfigsSnapshot;

describe('engineAvailabilityFromSnapshot', () => {
  it('按各自安装/配置事实映射全引擎，缺 Antigravity 段时保守为不可用', () => {
    const result = engineAvailabilityFromSnapshot(snap);
    expect(Object.keys(result).sort()).toEqual(['antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi', 'qoder']);
    expect(result.antigravity).toBe(true);
    expect(result.codex).toBe(false);
    expect(result.qoder).toBe(false);
    const { antigravity: _removed, ...withoutAntigravity } = snap;
    expect(engineAvailabilityFromSnapshot(withoutAntigravity as EngineConfigsSnapshot).antigravity).toBe(false);
    const { pi: _pi, ...withoutPi } = snap;
    expect(engineAvailabilityFromSnapshot(withoutPi as EngineConfigsSnapshot).pi).toBe(false);
    expect(Object.values(engineAvailabilityFromSnapshot({} as EngineConfigsSnapshot)).every((available) => !available)).toBe(true);
  });
});
