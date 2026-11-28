/**
 * antigravityToolPatch — 从 ACP `tool_call{,_update}` 构造**工具卡补丁**（P3 减行第三刀）。
 *
 * 从 `AntigravityAdapter.upsertTool` 的前半段原样搬出（状态/种类/正文/标题/位置/计划
 * 文档的取值规则）。搬出来的理由：这一段的每一条都有历史事故形态 ——
 *   · 无 `toolCallId` 的帧必须丢弃（否则卡片无法合并，账本会挂空 id）；
 *   · 非 update 帧缺 status 时默认 `in_progress`（update 帧缺省 = 不改状态）；
 *   · 异步子代理的派发回执不是任务终态，真实子会话结果可以把它推进到 completed；
 *   · 计划正文只从**开卡帧**认领（`plan.document` 只发一次）；
 *   · `locations` 只取 ACP 显式下发的位置，不从标题猜。
 * 全部是「输入 → 输出」的纯映射（子代理视图由调用方以回调注入），所以能逐条单测。
 */
import type { ToolCallContent, ToolCallStatus } from '@shared/types';
import { acpToolLocations, acpToolStatus } from '../acp/acpWire';
import type { ToolCardPatch } from '../lifecycle/toolCardRegistry';
import { buildToolContent } from '../toolCard';
import {
  acpSubagentIsDetached,
  acpSubagentTitle,
  acpSwarmAuxiliaryAction,
  acpSwarmWorkerAction,
  acpToolContent,
  acpToolKind,
  acpToolOutputText,
  isExplicitNonSwarmTool,
} from './antigravityAcp';
import { antigravityBackgroundTaskId } from './antigravityBackgroundTask';
import { str } from './antigravityProtocol';
import { canonicalSwarmToolName } from './dialect';

type ToolContentInput = Parameters<typeof buildToolContent>[0];
type SubagentView = NonNullable<ToolContentInput['subagent']>;

export interface ToolPatchInput {
  /** 已校验的 toolCallId（调用方保证非空；标题缺失时用它兜底）。 */
  id: string;
  /** ACP 原始 update 载荷（`tool_call` / `tool_call_update` 的 update 字段）。 */
  update: Record<string, unknown>;
  /** 是否 `tool_call_update`（update 帧缺 status 表示「不改状态」）。 */
  isUpdate: boolean;
  /** 该 toolCallId 是否已在 ToolCardRegistry 建卡（update 帧缺省时不发兜底 `id`/`other` 覆写原卡）。 */
  hasExisting?: boolean;
  /** 已有卡记录的工具种类（update 帧缺 kind 时避免把非 execute 卡误当命令卡处理）。 */
  existingKind?: string;
  /** 已有卡记录的工具原名（update 帧缺 update.name/title 时保留 swarm 工具身份）。 */
  existingToolName?: string;
  /** 已合并的历史入参（调用方负责累积 `rawInput`）。 */
  rawInput?: Record<string, unknown>;
  /** 附加上下文（如后台派发注入的 content 片段）。 */
  extraContent?: ToolContentInput;
  /** task 类型时由调用方计算的子代理视图（不纯的部分隔离在这里）。 */
  subagentOf?: (
    rawInput: Record<string, unknown> | undefined,
    update: Record<string, unknown>,
    status: ToolCallStatus | undefined,
  ) => SubagentView | undefined;
}

export interface ToolPatchResult {
  status: ToolCallStatus | undefined;
  kind: string;
  content: ToolCallContent | undefined;
  toolName: string | undefined;
  title: string;
  locations: string[] | undefined;
  /** 开卡帧里的计划正文（调用方按 `isUpdate` 决定是否发 `plan.document`）。 */
  planText: string | undefined;
  patch: ToolCardPatch;
}

export function buildAntigravityToolPatch(input: ToolPatchInput): ToolPatchResult {
  const { id, update, isUpdate, rawInput } = input;
  // 非 update 帧缺 status → 视为开卡（in_progress）；update 帧缺 status → 不改状态。
  let status = acpToolStatus(update.status) ?? (isUpdate ? undefined : 'in_progress');
  const rawKind = acpToolKind(update.kind, rawInput, str(update.title), str(update.name));
  const kind =
    rawKind === 'other' && input.extraContent?.subagent !== undefined
      ? 'task'
      : rawKind;
  const preserveExisting = isUpdate && input.hasExisting === true;
  const includeKind = !preserveExisting || kind !== 'other';
  const effectiveKind = includeKind ? kind : (input.existingKind ?? kind);
  const contentInput = { ...acpToolContent(update, rawInput, str(update.name)), ...input.extraContent };
  if (
    input.extraContent?.background === undefined &&
    effectiveKind === 'execute' &&
    antigravityBackgroundTaskId(acpToolOutputText(update) ?? '')
  ) {
    contentInput.background = true;
  }
  if (acpSubagentIsDetached(update, rawInput, status) && input.extraContent?.receipt !== false) {
    if (acpSwarmAuxiliaryAction(update, rawInput) || input.extraContent?.bgTracking === 'detached') {
      contentInput.bgTracking = 'detached';
      if (status === 'completed') contentInput.receipt = true;
    } else {
      // invoke_subagent 与业务 swarm 成员的 completed 只是派发回执；子会话通知/板上 [done] 才结算任务。
      contentInput.bgTracking = 'live';
      if (status === 'completed') status = 'in_progress';
      if (status === 'in_progress' || status === 'pending') contentInput.background = true;
      if (status === 'failed' || status === 'canceled') contentInput.background = false;
    }
  }
  const subagent = effectiveKind === 'task' ? input.subagentOf?.(rawInput, update, status) : undefined;
  const extraSubagent = effectiveKind === 'task' ? input.extraContent?.subagent : undefined;
  if (subagent || extraSubagent) {
    // 部分成员完成帧由调用方补 transcriptIds；浅合并且 extra 优先，避免计算视图
    // 只带 ids/agentType 时把已认领的历史寻址键洗掉。
    contentInput.subagent = { ...(subagent ?? {}), ...(extraSubagent ?? {}) };
  }
  const content = buildToolContent(contentInput);
  const planText = rawInput ? str(rawInput.plan) ?? str(rawInput.planText) : undefined;
  const swarmTool = !isExplicitNonSwarmTool(update, rawInput)
    ? canonicalSwarmToolName(str(update.name)) ??
      canonicalSwarmToolName(str(rawInput?.toolName)) ??
      canonicalSwarmToolName(str(rawInput?.name)) ??
      canonicalSwarmToolName(str(update.title)) ??
      canonicalSwarmToolName(input.existingToolName) ??
      (acpSwarmWorkerAction(update, rawInput) ? 'swarm' : undefined)
    : undefined;
  const toolName =
    swarmTool ?? (str(rawInput?.name) ?? str(rawInput?.toolName) ?? str(update.title));
  const rawTitle = str(update.title);
  // 已有卡的 update 帧若未携带 title/kind，绝不用兜底 `id`/`'other'` 把开卡时的可读标题与种类洗掉。
  const resolvedTitle = acpSubagentTitle(
    rawInput,
    preserveExisting ? rawTitle ?? '' : rawTitle ?? id,
    kind,
  ) || (preserveExisting ? undefined : id);
  const title = resolvedTitle ?? id;
  const locations = acpToolLocations(update);
  const patch: ToolCardPatch = {
    ...(toolName === undefined ? {} : { toolName }),
    ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
    ...(includeKind ? { toolKind: kind } : {}),
    ...(status === undefined ? {} : { status }),
    ...(content === undefined ? {} : { content }),
    ...(locations === undefined ? {} : { locations }),
  };
  return { status, kind, content, toolName, title, locations, planText, patch };
}
