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
 * 本表把这份判定收成一处：`EngineManifest` 编译期穷举（新引擎不填 = typecheck 红），
 * 双端只消费 `modelSwitchEffect`。
 *
 * ⚠ 这里登记引擎的默认生效方式。Codex 另受 `step_model_switching` 特性与活跃回合状态影响，
 * 双端以当次 `sessionSetModel` 返回的实际结果覆盖此默认值；旧主进程未返回值时才回落本表。
 *
 * ## 逐引擎判据（证据在各适配器 `setModel` 的实现注释里，不引用行号）
 *
 *   · `claude` —— 进程存活时发 `control_request{ subtype: 'set_model' }`（运行中热切；
 *     未起进程则下次 spawn 生效）。
 *   · `kimi`   —— `POST /sessions/{id}/profile` 写 `agent_config.model`（服务端会话级热切）。
 *   · `codex`  —— 默认只保证线程设置与下一条 `turn/start`；`turn/settings/update` 的
 *     `applied` 回执才把当次切换提升为 `hot`。
 *   · `opencode` —— 已建会话时立即 `POST /api/session/:id/model`，成功后才翻本地态。
 *   · `dsh`    —— 已建会话且 slug 为 `provider/model` 时立即 `session/selectModel`，失败上抛。
 *
 * ## 未知引擎
 *
 * 一律按 `next-turn`（最保守：不承诺热切）—— 与旧渲染层兜底行为逐字一致。
 */

import { mapEngineManifests } from './engines';
import type { EngineMap } from './types';

/** 生效方式：`hot` = 引擎会话级热切换（下一次模型调用即用新模型）；`next-turn` = 下一条消息生效。 */
export type ModelSwitchEffect = 'hot' | 'next-turn';

export const MODEL_SWITCH_EFFECT: EngineMap<ModelSwitchEffect> = mapEngineManifests((m) => m.modelSwitchEffect);

/** 该引擎的切模型生效方式；未知引擎返回 `next-turn`（保守侧：绝不谎报「已热切」）。 */
export function modelSwitchEffect(engine: string | undefined): ModelSwitchEffect {
  if (!engine) return 'next-turn';
  return (MODEL_SWITCH_EFFECT as Record<string, ModelSwitchEffect | undefined>)[engine] ?? 'next-turn';
}

/** 是否会话级热切换（桌面/手机端文案分派共用）。未知引擎 = false。 */
export function modelSwitchIsHot(engine: string | undefined): boolean {
  return modelSwitchEffect(engine) === 'hot';
}
