/**
 * permissionSwitchEffect — 「执行中切权限档（default/auto/yolo）何时生效」的**单一真源**
 * （桌面与手机端共用）。
 *
 * ## 为什么需要它
 *
 * 权限档不像模型那样有统一的热切换语义：它可能是宿主侧自动放行（opencode / omp 的
 * YOLO）、引擎会话级热下发（claude / kimi / dsh），也可能必须重启引擎进程
 * （omp 的档位是 spawn 参数）。若两端各自就地按引擎名分派，必然一端说「已即时放行」、
 * 另一端说「下次提问生效」——且新增引擎时静默套用别家语义（契约 311）。
 *
 * 本表把「哪一刻切」收成一处：`Record<EngineId, …>` 编译期穷举（新引擎不填 = typecheck
 * 红）。手机端直接消费 {@link permissionSwitchEffect} 并按 kind 取文案；桌面
 * `SettingEffectToast` 仍按引擎给更细的说明（由 engineParity 的
 * `fallback.settingEffectToast` 面看守），但其口径**不得与本表矛盾** ——
 * 例如 omp 的「回合结束后重启」、codex 的「本回合不变」都以本表为准。
 *
 * ## 逐 kind 的证据（在各适配器 `setMode` / 审批出口的实现与注释里）
 *
 *   · `live`         —— 审批闸门完全在**宿主侧**：新请求即时按新档判定，切到 auto/yolo
 *     时挂起的授权卡也被一并自动应答（opencode `handlePermissionAsked` + `setMode`；
 *     dsh `assertPermissionPreset` + `setMode`）。切回 default 时挂起卡不会自动作答，
 *     故回落 `live-pending`。
 *   · `live-pending` —— 新询问即时按新档（claude `control_request{set_permission_mode}`、
 *     kimi profile 热写），但已弹出的授权卡仍需用户手动处理（适配器刻意不代答）。
 *   · `omp-yolo`     —— omp 的档位是进程 spawn 参数（bucket 变化必须重启进程，且重启
 *     被推迟到**本回合结束**，绝不取消回合）；只有 YOLO 例外：宿主侧 `autoApproves`
 *     对到达的审批即时放行、`setMode('yolo')` 还会放行已挂起的卡 —— 用户可见效果是
 *     「立即生效」。故单独一档，文案必须同时说明「即时放行」与「回合结束后重启固化」。
 *   · `turn-end`     —— omp 的其他档位切换（含从 YOLO 降档）：本回合仍按旧档执行，重启
 *     在回合收尾后发生。降档时若引擎仍处 YOLO，本回合不会被收紧。
 *   · `next-turn`    —— codex 的审批策略在 `turn/start` 就随回合固定（`thread/settings/update`
 *     只服务引擎自发回合 / 下一回合）。
 *   · `none`         —— Pi 核心没有权限面（`setMode` 对 auto/yolo 显式失败），无档可切。
 *
 * 未知引擎一律回落 `next-turn`（最保守：绝不承诺「已生效」）。
 */

import type { EngineId, PermissionMode } from './types';

/** 执行中切权限档的生效方式（文案分派用；语义见文件头逐条证据）。 */
export type PermissionSwitchEffect =
  | 'live'
  | 'live-pending'
  | 'omp-yolo'
  | 'turn-end'
  | 'next-turn'
  | 'none';

/** 每引擎的**基线**生效方式；omp 的 YOLO、opencode/dsh 的降档在函数里再细分。 */
export const PERMISSION_SWITCH_EFFECT: Record<EngineId, PermissionSwitchEffect> = {
  kimi: 'live-pending',
  codex: 'next-turn',
  opencode: 'live',
  omp: 'turn-end',
  antigravity: 'live-pending',
  claude: 'live-pending',
  dsh: 'live',
  pi: 'none',
  // Qoder 的 `session/set_mode` 是会话级热切；已弹出的审批卡仍需用户处理。
  qoder: 'live-pending',
};

/**
 * 该引擎**切到 `to` 档**时的生效方式。
 *
 * `to` 必须传目标档（不是当前档）：宿主侧自动放行只发生在切到 auto/yolo 时，
 * 而 omp 的 YOLO 是唯一能立即放行的档 —— 少了这一维就会把降档说成「已即时生效」。
 */
export function permissionSwitchEffect(
  engine: EngineId | string | undefined,
  to: PermissionMode | string,
): PermissionSwitchEffect {
  if (!engine) return 'next-turn';
  const base = (PERMISSION_SWITCH_EFFECT as Record<string, PermissionSwitchEffect | undefined>)[engine] ?? 'next-turn';
  // 宿主侧闸门：切到 auto/yolo 才会代答挂起卡；切回 default 只剩「新请求即时按新档」。
  if (base === 'live' && to === 'default') return 'live-pending';
  // omp 的大写 YOLO 只有宿主侧即时放行这一条路是即时的；引擎侧仍要等回合结束重启。
  if (base === 'turn-end' && to === 'yolo') return 'omp-yolo';
  return base;
}
