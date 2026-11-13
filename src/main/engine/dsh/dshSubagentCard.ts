/**
 * dshSubagentCard — `subagent/catalog` 认领帧的卡面更新（叶子件）。
 *
 * 认领时把 v3 名字落到卡上（`subagent.name`），并给 `mode:'unknown'` 的卡打
 * `bgTracking:'detached'`（无逐任务终态通道）。返回 `ToolCardFrame` 交给
 * `ToolCardController.emitOpen` 统一进账与增量补发（terminalMode='full' 才会保留）。
 */
import { buildToolContent, type ToolCardFrame } from '../toolCard';

/** 认领帧：name 缺省（旧载荷）且非 unknown → 无内容，返回 undefined（不空发帧）。 */
export function dshSubagentClaimCard(
  turnId: number,
  callId: string,
  name: string | undefined,
  mode: string,
): ToolCardFrame | undefined {
  const content = buildToolContent({
    ...(name === undefined ? {} : { subagent: { name } }),
    ...(mode === 'unknown' ? { bgTracking: 'detached' as const } : {}),
  });
  return content === undefined ? undefined : { turnId, toolCallId: callId, content };
}
