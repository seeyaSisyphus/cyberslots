/**
 * Qoder ACP `tool_call` / `tool_call_update` → 卡片补丁（纯函数，契约 486 的 facet 精神：
 * 可测语义不进适配器）。
 *
 * 两条「update 帧不得洗回开卡信息」的规则是本模块的全部价值，都是实测踩出来的：
 *
 *  ① **toolKind 不洗回 `other`**：Qoder 的 ACP `kind` 实测恒为 `other`（Read/Edit/Search
 *     都一样），真正的工具类型在 `name` 前缀（`Edit <path>`）里。开卡帧已按 name 判出
 *     `edit` 之后，后续只带 `{status}` 的 update 帧会算出 `other`；若照抄进补丁，
 *     编辑卡会退化成一行普通明细（丢 diff/展开）。
 *  ② **title 不洗回工具 id**：update 帧常常不带 `title`/`name`。开卡时的兜底是
 *     `explicitTitle ?? id`，但 update 帧**必须**按「没有就不写」处理 —— 否则标题会被
 *     改写成那串工具调用 id（用户看到一张标题是 `call_abc123` 的卡）。
 *
 * 终态判定（completed / failed / canceled）一并放这里，避免适配器与注册表各写一套。
 */
import type { ToolCallStatus } from '@shared/types';

import type { ToolCardPatch } from '../lifecycle/toolCardRegistry';

export interface QoderToolPatchInput {
  /** 工具调用 id（开卡帧缺 title 时的兜底标题）。 */
  id: string;
  /** 本帧是 `tool_call_update`（true）还是 `tool_call`（false）。 */
  isUpdate: boolean;
  /** 注册表里已有同一 id 的卡。 */
  hasExisting: boolean;
  /** 引擎给的标题（`title` 或 `name`），缺省 = 本帧没给。 */
  explicitTitle?: string;
  /** 引擎给的 `name`（`Edit <path>` 这类），缺省 = 本帧没给。 */
  toolName?: string;
  /** 已归一的目标 kind：subagent 已折成 `'task'`，其余为映射后的工具类型。 */
  nextKind: string;
  status?: ToolCallStatus;
  content?: ToolCardPatch['content'];
  locations?: readonly string[];
}

export interface QoderToolPatchResult {
  /** 只含**本帧真的带了**的键（缺省键不落地，否则会覆盖注册表里的保活字段）。 */
  patch: ToolCardPatch;
  /** 终态（注册表据此走 settle 而不是 upsert）。 */
  terminal: boolean;
}

export function buildQoderToolPatch(input: QoderToolPatchInput): QoderToolPatchResult {
  const keepExisting = input.isUpdate && input.hasExisting;
  // 规则 ②：update 帧不写兜底标题。
  const title = keepExisting ? input.explicitTitle : (input.explicitTitle ?? input.id);
  // 规则 ①：update 帧算出 `other` 时不写 toolKind（保留开卡判定）。
  const patchKind = keepExisting && input.nextKind === 'other' ? undefined : input.nextKind;
  const patch: ToolCardPatch = {
    ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
    ...(title === undefined ? {} : { title }),
    ...(patchKind === undefined ? {} : { toolKind: patchKind }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.content === undefined ? {} : { content: input.content }),
    ...(input.locations === undefined ? {} : { locations: input.locations }),
  };
  const terminal =
    input.status === 'completed' || input.status === 'failed' || input.status === 'canceled';
  return { patch, terminal };
}
