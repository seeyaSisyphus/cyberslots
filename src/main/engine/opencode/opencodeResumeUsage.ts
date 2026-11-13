/**
 * opencodeResumeUsage — resume 后补推上下文水位的**纯扫描**（P3 第十刀）。
 *
 * 从 `OpencodeAdapter.backfillContextUsage` 搬出「从 message 列表挑当前上下文」的判定：
 *   · 遇 **completed 压缩即停**（压缩前的旧水位绝不能贴回环上；resume 刚压缩完、还没
 *     新回合时宁可不发帧）；
 *   · 非 completed 的压缩（running/failed）不停车 —— failed 压缩下旧上下文原样保留；
 *   · 只认 `assistant` 且有 `tokens` 的行；**零输出（夭折）行跳过继续找更旧一条**
 *     （与官方 TUI 的分叉，方向偏「有值优于空」，已如实标注）；
 *   · 命中后 `used = input+output+reasoning+cacheRead+cacheWrite`。
 *
 * 事故锚点：`GET /api/session/{id}` 的 `.data.tokens` 是**会话生命周期累计计费量**
 * （2026-10-03「45.15M 已超出 1M 窗口」事故），本函数只吃 message 行的 tokens，
 * 调用方严禁回落到累计字段。
 */
import { tokensOf } from './opencodeFrames';

/** 与模块内 `Json` 同形的局部别名（`opencodeFrames` 的 Json 未导出）。 */
type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export type PiLikeTokens = ReturnType<typeof tokensOf>;

export type ResumeContextUsage =
  | { kind: 'hit'; tokens: PiLikeTokens; used: number }
  /** 遇到 completed 压缩：只认压缩边界之后的 assistant（本次不发帧）。 */
  | { kind: 'stopped-at-compaction' }
  /** 找到行但可用水位 <= 0（或列表为空）：不发帧。 */
  | { kind: 'none' };

export function pickResumeContextUsage(rows: readonly unknown[]): ResumeContextUsage {
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const row: Json = raw;
    const type = String(row.type ?? '');
    // 压缩边界：最后一条 completed 压缩之后的 assistant 才是当前上下文。
    if (type === 'compaction') {
      if (String(row.status ?? '') === 'completed') return { kind: 'stopped-at-compaction' };
      continue;
    }
    if (type !== 'assistant') continue;
    const tokens = isRecord(row.tokens) ? row.tokens : undefined;
    if (!tokens) continue;
    const parsed = tokensOf(tokens);
    // 跳过夭折/未产出的 assistant（零输出），取更旧一条。
    if (parsed.output <= 0) continue;
    const used = parsed.input + parsed.output + parsed.reasoning + parsed.cacheRead + parsed.cacheWrite;
    if (used <= 0) return { kind: 'none' };
    return { kind: 'hit', tokens: parsed, used };
  }
  return { kind: 'none' };
}
