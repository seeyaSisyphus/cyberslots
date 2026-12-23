/**
 * bootstrapDisplay — 彻底隔离的 Display-Only 模型展示名兜底纯函数与类型。
 *
 * 红线（遵守契约 173 / 336 / 477）：
 * - 绝不进入 `EngineModelSource` 或 `enumerateRawEngineModelOptions`；
 * - 绝不驱动可用性 / 升级 / 清档决策；
 * - 必须按 `{ engine, cliIdentity, slot? }` 精确隔离（如 Antigravity `#account-<slot>`）。
 */

import type { EngineId } from './domain/engine';
import { engineManifest } from './engines';

export interface BootstrapDisplayEntry {
  readonly engine: string;
  readonly cliIdentity: string;
  readonly slot?: string;
  readonly revision: number;
  readonly updatedAt: number;
  readonly labels: Readonly<Record<string, string>>;
  /** 每个模型 key 的最近标签来源：KAP 运行时目录优先于 config 别名映射。 */
  readonly labelSources?: Readonly<Record<string, 'config' | 'runtime'>>;
}

export interface BootstrapCliPathHint {
  readonly claudeCliPath?: string;
  readonly dshCliPath?: string;
  readonly piCliPath?: string;
  readonly antigravityCliPath?: string;
}

/** 派生展示兜底缓存的稳定 `cliIdentity`（委托 EngineManifest 唯一真源；对退役/未知引擎 ID 安全降级为 'default'）。 */
export function bootstrapCliIdentityOf(engine: EngineId | string | undefined, hint?: BootstrapCliPathHint): string {
  const key = engineManifest(engine)?.cliPathSettingKey;
  return (key ? hint?.[key]?.trim() : undefined) || 'default';
}

export function bootstrapDisplayKey(engine: string, cliIdentity: string, slot?: string): string {
  return `${engine}\0${cliIdentity}\0${slot ?? ''}`;
}

/** 仅用于展示层的兜底标签查找（必须显式传递真实 cliIdentity；无命中返回 undefined）。 */
export function bootstrapDisplayLabel(
  entries: Readonly<Record<string, BootstrapDisplayEntry>> | undefined,
  params: { engine: string; cliIdentity: string; modelId: string; slot?: string },
): string | undefined {
  if (!entries || !params.cliIdentity || !params.modelId) return undefined;
  const key = bootstrapDisplayKey(params.engine, params.cliIdentity, params.slot);
  const entry = entries[key];
  if (!entry) return undefined;
  const label = entry.labels[params.modelId];
  return typeof label === 'string' && label.trim() ? label : undefined;
}
