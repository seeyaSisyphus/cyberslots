/**
 * settingSwitchEffect — 双端共用「运行期设置切换生效时机」统一门面（单一真源）。
 *
 * 设计边界：
 *   - `model` / `permission` 属于引擎差异面，底层继续消费 `EngineManifest` 穷举的
 *     `modelSwitchEffect` 与 `permissionSwitchEffect`（绝不建第二份真源）；
 *   - `effort`（思考深度）当前全 8 引擎均在编排层同步写 `meta.effort`、下次普通
 *     `prompt` / 自动重试起下发（零在途热切帧），属编排层平台不变量，故直接以窄常量
 *     `EFFORT_SWITCH_EFFECT = 'next-turn'` 表达，不写 8 份重复 manifest 与 `hot` 死枚举；
 *     未来若某引擎真实接入在途热切能力，先落 facet + conformance 行为锚点，再升级为按引擎映射。
 *   - `busy` 统一收敛到 `@shared/sessionActivity.isSessionTurnActive`（仅 `running || awaiting`），
 *     Sidechat 由调用方显式传层内 `turnActive`（排除 `starting`）。
 */

import { modelSwitchEffect, type ModelSwitchEffect } from './modelSwitchEffect';
import { permissionSwitchEffect, type PermissionSwitchEffect } from './permissionSwitchEffect';
import { isSessionTurnActive } from './sessionActivity';
import type { PermissionMode, SessionStatus } from './types';

export type { ModelSwitchEffect, PermissionSwitchEffect };

/** 思考深度切换生效方式（当前属编排层平台不变量，只读窄联合）。 */
export type EffortSwitchEffect = 'next-turn';

export const EFFORT_SWITCH_EFFECT: EffortSwitchEffect = 'next-turn';

export type StaticSettingAxis = 'model' | 'effort' | 'permission';

export type StaticSettingEffect =
  | { readonly axis: 'model'; readonly timing: ModelSwitchEffect }
  | { readonly axis: 'effort'; readonly timing: EffortSwitchEffect }
  | { readonly axis: 'permission'; readonly timing: PermissionSwitchEffect };

export type StaticSettingRequest =
  | { readonly axis: 'model'; readonly engine?: string }
  | { readonly axis: 'effort'; readonly engine?: string }
  | { readonly axis: 'permission'; readonly engine?: string; readonly to: PermissionMode };

export interface ResolveSettingEffectInput {
  readonly request: StaticSettingRequest;
  readonly changed: boolean;
  /** 主会话经 `isSessionTurnActive(status)` 判定；Sidechat 由调用方显式传 `turnActive`。 */
  readonly busy: boolean;
}

export interface SettingEffectDecision {
  readonly changed: boolean;
  readonly busy: boolean;
  readonly effect: StaticSettingEffect;
  /** 仅当 `changed && busy` 时为 true，表示应在写入被主进程接受后展示生效说明。 */
  readonly shouldNotifyEffect: boolean;
}

/** 按设置轴解析静态生效语义；未知引擎恒落最保守口径（`next-turn`）。 */
export function resolveStaticSettingEffect(request: StaticSettingRequest): StaticSettingEffect {
  if (request.axis === 'model') {
    return { axis: 'model', timing: modelSwitchEffect(request.engine) };
  }
  if (request.axis === 'effort') {
    return { axis: 'effort', timing: EFFORT_SWITCH_EFFECT };
  }
  return { axis: 'permission', timing: permissionSwitchEffect(request.engine, request.to) };
}

/** 写操作已返回实际生效时机时覆盖模型静态默认值；其余轴与缺失回执保持原判定。 */
export function withActualModelSwitchEffect(
  effect: Extract<StaticSettingEffect, { axis: 'model' }>,
  actual: ModelSwitchEffect | undefined,
): Extract<StaticSettingEffect, { axis: 'model' }>;
export function withActualModelSwitchEffect(
  effect: StaticSettingEffect,
  actual: ModelSwitchEffect | undefined,
): StaticSettingEffect;
export function withActualModelSwitchEffect(
  effect: StaticSettingEffect,
  actual: ModelSwitchEffect | undefined,
): StaticSettingEffect {
  return effect.axis === 'model' && actual ? { axis: 'model', timing: actual } : effect;
}

/** 计算单次静态设置变更的完整生效决策（是否发通知 + 冻结点击时刻的 `effect`）。 */
export function resolveSettingEffectDecision(input: ResolveSettingEffectInput): SettingEffectDecision {
  const effect = resolveStaticSettingEffect(input.request);
  return {
    changed: input.changed,
    busy: input.busy,
    effect,
    shouldNotifyEffect: input.changed && input.busy,
  };
}

/**
 * 统一的「运行中切换」忙碌判据：
 *   - 调用方显式提供 `explicitBusy`（如 Sidechat `turnActive`）时直接采信；
 *   - 否则按 `@shared/sessionActivity.isSessionTurnActive(status)`（仅 `running` / `awaiting`，
 *     排除 `starting` / `idle` / `closed` / `error` / `dispatching` / `sending`）。
 */
export function isSettingEffectBusy(status: SessionStatus | undefined, explicitBusy?: boolean): boolean {
  if (explicitBusy !== undefined) return explicitBusy;
  return status ? isSessionTurnActive(status) : false;
}
