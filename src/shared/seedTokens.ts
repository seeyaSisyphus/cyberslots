/**
 * seedTokens — 上下文种子上行 token 粗略估算真源。
 *
 * 从 `engine/historySeed` 拆至 shared，供定时任务/赛马等业务层估算历史交接体积而不耦合引擎适配器。
 */

/** 字符数 → 上行 token 的粗略估计（按 1 token/字符：只用于预算闸门，不做精确承诺）。 */
export function estimateSeedTokens(chars: number): number {
  return chars;
}
