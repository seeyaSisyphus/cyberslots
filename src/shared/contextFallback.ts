/**
 * 满窗降切规则（settings.contextFallbackRules）的消毒/上限 —— 纯函数，桌面设置页与
 * 手机端 RPC 共用同一套校验口径：达自动压缩阈值且当前模型命中 match 时，不压缩而是
 * 热切到 to（在可用模型里找命中者）继续任务，属长任务续跑的关键配置。
 */

import type { ContextFallbackRule } from './types';

/** 规则条数上限（远程提交侧防滥用；桌面设置页同一上限）。 */
export const CONTEXT_FALLBACK_MAX_RULES = 16;

/** 只保留 match/to 皆非空且不相等的规则：trim + 去重 + 截断 + 上限。 */
export function sanitizeContextFallbackRules(raw: unknown): ContextFallbackRule[] {
  if (!Array.isArray(raw)) return [];
  const out: ContextFallbackRule[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const match = typeof r.match === 'string' ? r.match.trim().slice(0, 120) : '';
    const to = typeof r.to === 'string' ? r.to.trim().slice(0, 120) : '';
    if (!match || !to || match === to) continue;
    const key = match + '\u0000' + to;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ match, to });
    if (out.length >= CONTEXT_FALLBACK_MAX_RULES) break;
  }
  return out;
}
