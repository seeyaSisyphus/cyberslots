/**
 * 权限档能力真源回归：Pi 只有 default，其余引擎保持三档（对照）。
 *
 * 这些纯函数是创建/恢复/fork/切引擎/remote 投影的共同入口 —— 表本身写错或
 * normalize 把不支持的值透传出去，手机端就会再次出现「可发起不支持的 setMode」。
 */
import { describe, expect, it } from 'vitest';
import { ENGINE_LABELS, type EngineId } from './types';
import {
  PERMISSION_MODES,
  hasPermissionAxis,
  inheritPermissionMode,
  isPermissionModeSupported,
  normalizePermissionMode,
  permissionModesFor,
} from './permissionModes';

const ALL_ENGINES = Object.keys(ENGINE_LABELS) as EngineId[];

describe('permissionModes 单一能力真源', () => {
  it('EngineManifest 穷举：每个引擎都有非空值域且必含 default', () => {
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

  it('Pi 与自定义 ACP 只有两档以内的下限，其余引擎保持三档（对照）', () => {
    for (const engine of ALL_ENGINES.filter((e) => e !== 'pi' && e !== 'acp')) {
      expect(permissionModesFor(engine)).toEqual(['default', 'auto', 'yolo']);
      for (const mode of ['default', 'auto', 'yolo'] as const) {
        expect(isPermissionModeSupported(engine, mode)).toBe(true);
        expect(normalizePermissionMode(engine, mode)).toBe(mode);
      }
    }
  });

  it('自定义 ACP 只有 default/yolo：auto 判不支持并收敛为 default', () => {
    expect(permissionModesFor('acp')).toEqual(['default', 'yolo']);
    expect(isPermissionModeSupported('acp', 'auto')).toBe(false);
    expect(normalizePermissionMode('acp', 'auto')).toBe('default');
    expect(normalizePermissionMode('acp', 'yolo')).toBe('yolo');
  });

  it('未知/已退役引擎按 default-only 兜底，不让脏存量数据抛错', () => {
    const legacy = 'legacy-unknown' as EngineId;
    expect(permissionModesFor(legacy)).toEqual(['default']);
    expect(isPermissionModeSupported(legacy, 'default')).toBe(true);
    expect(isPermissionModeSupported(legacy, 'auto')).toBe(false);
    expect(normalizePermissionMode(legacy, 'yolo')).toBe('default');
    expect(hasPermissionAxis(legacy)).toBe(false);
  });
});

describe('hasPermissionAxis：只有 Pi 没有真正的审批轴', () => {
  it('Pi=false（值域只有能力下限 default），其余引擎=true', () => {
    for (const engine of ALL_ENGINES) {
      expect(hasPermissionAxis(engine)).toBe(engine !== 'pi');
    }
  });
});

describe('inheritPermissionMode：切引擎/派生的带档口径', () => {
  it('Pi（无审批轴）→ codex/kimi：源 default 只是能力下限，回落全局默认', () => {
    // 事故场景：通用设置 yolo，Pi 会话切到 codex —— 新会话曾恒为手动审批。
    expect(inheritPermissionMode('pi', 'default', 'codex', 'yolo')).toBe('yolo');
    expect(inheritPermissionMode('pi', 'default', 'kimi', 'auto')).toBe('auto');
    expect(inheritPermissionMode('pi', 'default', 'omp', 'default')).toBe('default');
  });

  it('对照：源引擎有审批轴 → 沿用源档，不被全局默认覆盖', () => {
    expect(inheritPermissionMode('codex', 'auto', 'kimi', 'yolo')).toBe('auto');
    expect(inheritPermissionMode('codex', 'default', 'kimi', 'yolo')).toBe('default');
    expect(inheritPermissionMode('kimi', 'yolo', 'claude', 'default')).toBe('yolo');
  });

  it('目标无审批轴（→ Pi）：按目标值域收敛为 default（含 Pi→Pi）', () => {
    expect(inheritPermissionMode('codex', 'yolo', 'pi', 'yolo')).toBe('default');
    expect(inheritPermissionMode('pi', 'default', 'pi', 'yolo')).toBe('default');
  });
});
