/**
 * 权限档（审批轴）的**单一能力真源**。
 *
 * `PermissionMode` 是跨引擎的统一枚举，但并非每个引擎都有完整权限面：Pi 核心
 * 没有逐工具审批/沙箱档位，只接受中性档 `default`（PiAdapter.setMode 对
 * auto/yolo 显式失败）。创建/恢复/fork/切引擎/未启动 runtime 投影若各自用
 * `settings.defaultPermissionMode` 兜底，就会出现「全局默认 auto/yolo 时 Pi
 * 会话显示 auto、adapter 启动后才回 default」的投影漂移（M6 审查实证）。
 * 本表把「每引擎可用的权限档」收敛为一处，消费方只调下面的纯函数，禁止在
 * 消费点写 engine 特判（契约 311/450）。
 *
 * `Record<EngineId, …>` 是编译期穷举：新增引擎必须显式表态，漏填即 typecheck 红。
 */
import type { EngineId, PermissionMode } from './types';

export const PERMISSION_MODES: Record<EngineId, readonly PermissionMode[]> = {
  kimi: ['default', 'auto', 'yolo'],
  codex: ['default', 'auto', 'yolo'],
  opencode: ['default', 'auto', 'yolo'],
  omp: ['default', 'auto', 'yolo'],
  // antigravity 冻结：保持既有三档。其 headless 默认 auto 由 create/switch 的
  // 既有分支决定，本表只表态值域，不改变其行为。
  antigravity: ['default', 'auto', 'yolo'],
  claude: ['default', 'auto', 'yolo'],
  dsh: ['default', 'auto', 'yolo'],
  // Pi 核心无权限面：无逐工具审批、无沙箱档位；只有中性档 default。
  pi: ['default'],
};

/** 该引擎可用的权限档（只读，按 UI 展示顺序）。 */
export function permissionModesFor(engine: EngineId): readonly PermissionMode[] {
  return PERMISSION_MODES[engine];
}

/** 该引擎是否支持指定权限档。 */
export function isPermissionModeSupported(engine: EngineId, mode: PermissionMode): boolean {
  return PERMISSION_MODES[engine].includes(mode);
}

/** 把候选权限档收敛到该引擎可用的值域；不支持（或缺失）时回落 default。
 *
 *  只用于创建/恢复/fork/切引擎/未启动 runtime 投影等**读路径兜底**；写入口
 *  （setMode）必须用 {@link isPermissionModeSupported} 显式拒绝，不得静默改档。 */
export function normalizePermissionMode(engine: EngineId, mode: PermissionMode | undefined): PermissionMode {
  return mode && isPermissionModeSupported(engine, mode) ? mode : 'default';
}
