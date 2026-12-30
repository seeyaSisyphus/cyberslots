import { describe, expect, it } from 'vitest';

import type { EngineConfigsSnapshot } from './types';
import {
  engineAvailabilityFromSnapshot,
  engineAvailabilityMapFromList,
  filterAvailableEngines,
} from './engineAvailability';

const snap = {
  kimi: { exists: true },
  codex: { exists: false },
  opencode: { installed: true },
  omp: { installed: false },
  antigravity: { installed: true },
  claude: { installed: true },
  dsh: { installed: false },
  pi: { installed: true },
} as unknown as EngineConfigsSnapshot;

describe('engineAvailabilityFromSnapshot', () => {
  it('按各自安装/配置事实映射全引擎，缺 Antigravity 段时保守为不可用', () => {
    const result = engineAvailabilityFromSnapshot(snap);
    expect(Object.keys(result).sort()).toEqual(['acp', 'antigravity', 'claude', 'codex', 'dsh', 'kimi', 'omp', 'opencode', 'pi']);
    expect(result.antigravity).toBe(true);
    expect(result.codex).toBe(false);
    // 自定义 ACP 未配置时（快照无 acp 段）保守为不可用。
    expect(result.acp).toBe(false);
    const { antigravity: _removed, ...withoutAntigravity } = snap;
    expect(engineAvailabilityFromSnapshot(withoutAntigravity as EngineConfigsSnapshot).antigravity).toBe(false);
    const { pi: _pi, ...withoutPi } = snap;
    expect(engineAvailabilityFromSnapshot(withoutPi as EngineConfigsSnapshot).pi).toBe(false);
    // 仅有 ~/.codex/config.toml（exists=true）但无 CLI version（未安装）→ 必须判为不可用
    const configOnlyCodex = { ...snap, codex: { exists: true } } as unknown as EngineConfigsSnapshot;
    expect(engineAvailabilityFromSnapshot(configOnlyCodex).codex).toBe(false);
    const installedCodex = { ...snap, codex: { exists: false, version: '0.174.0' } } as unknown as EngineConfigsSnapshot;
    expect(engineAvailabilityFromSnapshot(installedCodex).codex).toBe(true);
    expect(Object.values(engineAvailabilityFromSnapshot({} as EngineConfigsSnapshot)).every((available) => !available)).toBe(true);
  });
});

describe('filterAvailableEngines / engineAvailabilityMapFromList', () => {
  it('未就绪（null/undefined）时保留原列表；就绪后只保留本机可用引擎', () => {
    const order = ['codex', 'kimi', 'claude', 'dsh', 'antigravity'] as const;
    expect(filterAvailableEngines(order, null)).toEqual([...order]);
    expect(filterAvailableEngines(order, undefined)).toEqual([...order]);
    expect(
      filterAvailableEngines(order, {
        codex: false,
        kimi: true,
        claude: true,
        dsh: false,
        antigravity: false,
      }),
    ).toEqual(['kimi', 'claude']);
  });

  it('engineAvailabilityMapFromList 归一旧 id、过滤未知 id 并对空/非数组返回 null', () => {
    expect(engineAvailabilityMapFromList(null)).toBeNull();
    expect(engineAvailabilityMapFromList([])).toBeNull();
    expect(
      engineAvailabilityMapFromList([
        { id: 'omp-rpc', available: true },
        { id: 'retired-engine', available: true },
        { id: 'dsh', available: false },
      ]),
    ).toEqual({ omp: true, dsh: false });
  });
});
