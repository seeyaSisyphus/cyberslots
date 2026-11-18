/**
 * 模型失效自愈的纯判据（2026-10-17 实机事故后的产品级修复）。
 *
 * ## 事故
 *
 * 用户改过 `~/.omp/agent/models.yml`（provider 重排/改名）后，会话落盘的
 * `modelId` 变成不存在的 slug（实证：`wb/global:deepseek-v4.1-flash` →
 * `wb/g:deepseek-flash`）。omp 家族启动时引擎打印
 *
 *     Model "wb/global:deepseek-v4.1-flash" not found. Run "omp models" …
 *
 * 后 exit 1；ACP 层只报 `ACP connection closed` → 会话**永久打不开**，只能手改模型。
 * 9 个会话同时中招。
 *
 * ## 判据只用引擎原文
 *
 * 不做启发式：错误里必须出现 `Model "<slug>" not found`（该文本随 stderr 透出，
 * 见 `OmpAdapter.withStartupStderr`）。别的失败（鉴权/quota/配置）一律不认。
 *
 * ## 回退顺序
 *
 * 引擎默认模型（**且必须在当前目录里**）→ 目录首项；排除当前值（避免选回同名）。
 * 两者都不可用则不自愈 —— 由调用方照常报失败，绝不编造一个模型。
 */

import { antigravityAccountPoolSupported } from '@shared/antigravity';
import type { EngineId } from '@shared/types';
import { isAntigravityModelUnavailableError } from './antigravity/antigravityTurnError';

/** 引擎错误是否表示「模型不存在」（模型失效的**唯一**判据）。 */
export function isModelNotFoundError(message: string): boolean {
  return /Model "[^"]+" not found/i.test(message);
}

/** 启动期异常是否代表目标模型或思考档在当前引擎/账号上不可用。 */
export function isStartupModelUnavailableError(
  supportsModelNotFoundHeal: boolean,
  engine: EngineId,
  err: unknown,
): boolean {
  if (supportsModelNotFoundHeal) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isModelNotFoundError(msg)) return true;
  }
  return antigravityAccountPoolSupported(engine) && isAntigravityModelUnavailableError(err);
}

/**
 * 从候选里挑一个可用的替代模型。
 *
 * @param current   会话当前落盘的（失效）模型，排除出候选。
 * @param preferred 引擎默认模型（`engineDefaults[engine].modelId`），可为空。
 * @param slugs     目标引擎**当前目录**里的全部 slug（判据真源）。
 * @returns 替代 slug；无可用候选时 undefined（调用方据此放弃自愈）。
 */
export function pickReplacementModel(
  current: string | undefined,
  preferred: string | undefined,
  slugs: readonly string[],
): string | undefined {
  const available = new Set(slugs.filter((s): s is string => typeof s === 'string' && s.length > 0));
  if (available.size === 0) return undefined;
  const candidates = [preferred, ...slugs];
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0 && available.has(c) && c !== current) return c;
  }
  return undefined;
}
