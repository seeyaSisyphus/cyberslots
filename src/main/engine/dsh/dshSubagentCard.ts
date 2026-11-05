/**
 * dshSubagentCard — `subagent/catalog` 认领帧的卡面更新（叶子件）。
 *
 * 认领时把 v3 名字落到卡上（`subagent.name`），并给 `mode:'unknown'` 的卡打
 * `bgTracking:'detached'`（无逐任务终态通道）。条件与内容构造收在这里，适配器
 * 只做一次无分支的 emit（arch-budget）。
 */
import { buildToolCard, buildToolContent, type ToolUpsertEvent } from '../toolCard';

/** 认领帧：name 缺省（旧载荷）且非 unknown → 无内容，返回 undefined（不空发帧）。 */
export function dshSubagentClaimCard(
  turnId: number,
  callId: string,
  name: string | undefined,
  mode: string,
): ToolUpsertEvent | undefined {
  const content = buildToolContent({
    ...(name === undefined ? {} : { subagent: { name } }),
    ...(mode === 'unknown' ? { bgTracking: 'detached' as const } : {}),
  });
  return content === undefined
    ? undefined
    : buildToolCard({ turnId, toolCallId: callId, content });
}
