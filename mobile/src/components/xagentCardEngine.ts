/**
 * xagentCardEngine — 跨引擎子代理卡（`toolName === 'xagent'`）的引擎身份还原（纯函数）。
 *
 * 宿主投影（`src/main/xagent/projections.ts` 的 `buildXAgentSubagentMeta`）把子代理目标引擎的
 * **短名**写进 `subagent.agentType`（契约 580 的「引擎徽标」），卡面拿不到机器可读的引擎 id。
 * 这里按短名反查引擎 id，只为把卡头图标换成该引擎的品牌字形（用户 2026-12-03 裁决）。
 *
 * 两条硬约束：
 *  - 只认 `toolName === 'xagent'` 的卡：原生子代理的 `agentType` 是角色 slug，绝不能被当成引擎名。
 *  - 短名**唯一命中**才给 id：命中 0 个（未知引擎 / 短名改了）或多个（两引擎短名相同）一律返回
 *    `undefined`，调用方回落既有 Bot 图标 + 文字徽标 —— 宁可少画一个图标，绝不画错引擎。
 */
import { ENGINE_SHORT_LABELS, coerceEngineId, type EngineId } from '@shared/types';

/** 宿主为跨引擎子代理内联卡固定的工具名（契约 580）。 */
export const XAGENT_TOOL_NAME = 'xagent';

export function resolveXAgentCardEngine(
  toolName: string | undefined,
  agentType: string | undefined,
): EngineId | undefined {
  if (toolName !== XAGENT_TOOL_NAME) return undefined;
  const label = agentType?.trim();
  if (!label) return undefined;
  const hits = Object.entries(ENGINE_SHORT_LABELS).filter(([, shortLabel]) => shortLabel === label);
  return hits.length === 1 ? coerceEngineId(hits[0][0]) : undefined;
}
