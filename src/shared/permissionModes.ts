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
  antigravity: ['default', 'auto', 'yolo'],
  claude: ['default', 'auto', 'yolo'],
  dsh: ['default', 'auto', 'yolo'],
  // Pi 核心无权限面：无逐工具审批、无沙箱档位；只有中性档 default。
  pi: ['default'],
  // Qoder ACP 的会话模式清单（session/new.modes）含 default/auto/bypass 三档；
  // 运行期若清单缺某档，setMode 显式失败（不静默改档）。
  qoder: ['default', 'auto', 'yolo'],
};

/** 该引擎可用的权限档（只读，按 UI 展示顺序）。 */
export function permissionModesFor(engine: EngineId): readonly PermissionMode[] {
  // 未知/已退役引擎（旧数据、滚动升级、手编载荷）按 default-only 兜底：
  // 这里若直接索引会抛错，一条脏 meta 就能让整个 sessions.json 加载中断。
  return PERMISSION_MODES[engine] ?? ['default'];
}

/** 该引擎是否支持指定权限档。 */
export function isPermissionModeSupported(engine: EngineId, mode: PermissionMode): boolean {
  return permissionModesFor(engine).includes(mode);
}

/** 把候选权限档收敛到该引擎可用的值域；不支持（或缺失）时回落 default。
 *
 *  只用于创建/恢复/fork/切引擎/未启动 runtime 投影等**读路径兜底**；写入口
 *  （setMode）必须用 {@link isPermissionModeSupported} 显式拒绝，不得静默改档。 */
export function normalizePermissionMode(engine: EngineId, mode: PermissionMode | undefined): PermissionMode {
  return mode && isPermissionModeSupported(engine, mode) ? mode : 'default';
}

/** 该引擎是否拥有**真正的审批轴**：值域只有中性一档时（Pi），那一档是能力下限，
 *  不是用户的选择 —— 切引擎/派生时不得把它当「用户偏好」带到目标会话。 */
export function hasPermissionAxis(engine: EngineId): boolean {
  return permissionModesFor(engine).length > 1;
}

/**
 * 切引擎（含派生分支）时目标会话应采用的权限档。
 *
 * 源引擎有审批轴 → **沿用源档**：那是用户在该对话的选择（codex 的 auto 不能被
 * 别处的全局默认覆盖）。源引擎没有审批轴 → 源档只是能力下限，沿用会把目标会话
 * 永久锁在「手动审批」，用户在通用设置里选的 yolo 再也回不来（Pi→codex 实证）；
 * 故回落到 `globalDefault`，再按目标引擎值域收敛。
 *
 * 调用方传的 `globalDefault` 必须是 `settings.defaultPermissionMode`（与 create
 * 同源），不要再写 engine 特判（契约 311/450）。
 */
export function inheritPermissionMode(
  srcEngine: EngineId,
  srcMode: PermissionMode,
  targetEngine: EngineId,
  globalDefault: PermissionMode,
): PermissionMode {
  return normalizePermissionMode(targetEngine, hasPermissionAxis(srcEngine) ? srcMode : globalDefault);
}
