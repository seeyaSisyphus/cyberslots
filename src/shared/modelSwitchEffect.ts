/**
 * modelSwitchEffect — 「会话内切模型怎么生效」的**单一真源**（双端共用）。
 *
 * ## 为什么需要它
 *
 * 桌面 `SettingEffectToast` 的模型项文案此前在渲染层**就地硬编码引擎名列表**
 * （`engine === 'claude' || engine === 'kimi'`）—— 正是契约 311
 * 点名的形态：漏改不报错，只静默套用别家语义。手机端要显示「同款生效说明」时若各自
 * 再抄一份列表，两端必然各自漂移（一端说「已热切」、另一端说「下次提问生效」）。
 *
 * 本表把这份判定收成一处：`Record<EngineId, …>` 编译期穷举（新引擎不填 = typecheck 红），
 * 双端只消费 `modelSwitchEffect`。
 *
 * ⚠ 这里判的是**提示文案口径**（我们敢不敢承诺「已生效」），不是「引擎有没有这个协议面」——
 * 故不进 `@shared/engineCapabilities` 的能力面表：dsh 有 `session/selectModel` 端点
 * （协议面 native），但本端只在「已建会话 ∧ `provider/model` 复合 slug」时真下发且失败仅
 * 记 compatAudit，不足以承诺「已热切」，文案上按 `next-turn` 保守处理。
 *
 * ## 逐引擎判据（证据在各适配器 `setModel` 的实现注释里，不引用行号）
 *
 *   · `claude` —— 进程存活时发 `control_request{ subtype: 'set_model' }`（运行中热切；
 *     未起进程则下次 spawn 生效）。
 *   · `kimi`   —— `POST /sessions/{id}/profile` 写 `agent_config.model`（服务端会话级热切）。
 *   · `codex`  —— 适配器自陈「Applied on the next turn/start; codex has no hot-switch RPC」。
 *   · `opencode` —— 适配器自陈「下一次 prompt 生效（会话级切换在 syncSessionSelection 统一做）」。
 *   · `dsh`    —— 见上：有热切换端点，但 `setModel` 只在已建会话且 slug 为
 *     `provider/model` 时真下发；失败会**上抛**（渲染层回滚 + Toast，不再只记
 *     compatAudit）。生效仍受引擎会话状态约束，故文案上继续保守登记 `next-turn`。
 *
 * ## 未知引擎
 *
 * 一律按 `next-turn`（最保守：不承诺热切）—— 与旧渲染层兜底行为逐字一致。
 */

import type { EngineId } from './types';

/** 生效方式：`hot` = 引擎会话级热切换（下一次模型调用即用新模型）；`next-turn` = 下一条消息生效。 */
export type ModelSwitchEffect = 'hot' | 'next-turn';

export const MODEL_SWITCH_EFFECT: Record<EngineId, ModelSwitchEffect> = {
  kimi: 'hot',
  codex: 'next-turn',
  opencode: 'next-turn',
  // omp 的 `set_model` 是会话级 RPC 请求（有 data 回执，立即刷新目录/上下文水位）
  // —— 下一次模型调用即用新模型，故『hot』。
  'omp': 'hot',
  antigravity: 'hot',
  claude: 'hot',
  dsh: 'next-turn',
  // Pi 的 `set_model` 是**会话级** RPC（1.4.0 默认 persist:false），有 data 回执且
  // 下一次模型调用即生效 —— 与 omp 同口径『hot』。
  pi: 'hot',
  // Qoder ACP `session/set_model` 是会话级热切（有回执，下一次模型调用即生效）。
  qoder: 'hot',
};

/** 该引擎的切模型生效方式；未知引擎返回 `next-turn`（保守侧：绝不谎报「已热切」）。 */
export function modelSwitchEffect(engine: string | undefined): ModelSwitchEffect {
  if (!engine) return 'next-turn';
  return (MODEL_SWITCH_EFFECT as Record<string, ModelSwitchEffect | undefined>)[engine] ?? 'next-turn';
}

/** 是否会话级热切换（桌面/手机端文案分派共用）。未知引擎 = false。 */
export function modelSwitchIsHot(engine: string | undefined): boolean {
  return modelSwitchEffect(engine) === 'hot';
}
