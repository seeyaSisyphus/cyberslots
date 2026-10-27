/**
 * 权限档能力真源回归：Pi 只有 default，其余引擎保持三档（对照）。
 *
 * 这些纯函数是创建/恢复/fork/切引擎/remote 投影的共同入口 —— 表本身写错或
 * normalize 把不支持的值透传出去，手机端就会再次出现「可发起不支持的 setMode」。
 */
import { describe, expect, it } from 'vitest';
import type { EngineId } from './types';
import {
  PERMISSION_MODES,
  isPermissionModeSupported,
  normalizePermissionMode,
  permissionModesFor,
} from './permissionModes';

const ALL_ENGINES: EngineId[] = ['kimi', 'codex', 'opencode', 'omp', 'antigravity', 'claude', 'dsh', 'pi'];

describe('permissionModes 单一能力真源', () => {
  it('Record<EngineId> 穷举：每个引擎都有非空值域且必含 default', () => {
    expect(Object.keys(PERMISSION_MODES).sort()).toEqual([...ALL_ENGINES].sort());
    for (const engine of ALL_ENGINES) {
      expect(permissionModesFor(engine).length).toBeGreaterThan(0);
      expect(permissionModesFor(engine)[0]).toBe('default');
    }
  });

  it('Pi 只有 default：auto/yolo 判不支持，normalize 收敛为 default', () => {
    expect(permissionModesFor('pi')).toEqual(['default']);
    expect(isPermissionModeSupported('pi', 'default')).toBe(true);
    expect(isPermissionModeSupported('pi', 'auto')).toBe(false);
    expect(isPermissionModeSupported('pi', 'yolo')).toBe(false);
    expect(normalizePermissionMode('pi', 'auto')).toBe('default');
    expect(normalizePermissionMode('pi', 'yolo')).toBe('default');
    expect(normalizePermissionMode('pi', undefined)).toBe('default');
  });

  it('其他引擎保持三档：normalize 不改变受支持的档（对照）', () => {
    for (const engine of ALL_ENGINES.filter((e) => e !== 'pi')) {
      expect(permissionModesFor(engine)).toEqual(['default', 'auto', 'yolo']);
      for (const mode of ['default', 'auto', 'yolo'] as const) {
        expect(isPermissionModeSupported(engine, mode)).toBe(true);
        expect(normalizePermissionMode(engine, mode)).toBe(mode);
      }
    }
  });
});
