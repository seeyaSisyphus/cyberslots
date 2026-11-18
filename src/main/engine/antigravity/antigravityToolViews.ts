/**
 * antigravityToolViews — Antigravity 的**纯视图构造**（P3 减行第二刀）。
 *
 * 这三个函数原本是 `AntigravityAdapter` 的私有方法，但它们不碰适配器状态：
 *   · `toolCardFrameOf`   —— ToolCardState → ToolCardFrame（只做字段投影、丢 undefined）
 *   · `subagentViewOf`    —— ACP tool_call 的 rawInput/rawOutput → 子代理视图
 *   · `elicitationAnswersOf` —— 提问表单 + 已登记答案 → 整单回包
 *
 * 搬出来之后可以逐分支单测（原来只能靠整条权限/提问链路覆盖），适配器本身也少 60 余行。
 */
import type { ElicitationContentValue } from '@agentclientprotocol/sdk';
import { SWARM_WORKER_PROFILE } from '@shared/swarmRail';
import type { ToolCallContent } from '@shared/types';

import type { ToolCardState } from '../lifecycle/toolCardRegistry';
import type { ToolCardFrame } from '../toolCard';
import {
  acpSubagentConversationIds,
  acpSubagentIsDetached,
  acpSwarmWorkerAction,
  antigravityArg,
  isInvokeSubagent,
} from './antigravityAcp';
import { elicitationValue, type ElicitationForm } from './antigravityElicitation';

export interface SubagentViewOptions {
  /** 父会话当前模型：派发未显式指定 Model（或传 inherit）时，首步转录落盘前按继承推断。 */
  fallbackModel?: string;
  /** 已有卡上的子代理元数据：已获 engine 权威模型时绝不被后续帧退回推断值。 */
  existingSubagent?: ToolCallContent['subagent'];
}

const SUBAGENT_MODEL_SOURCE_PRIORITY: Readonly<
  Record<NonNullable<NonNullable<ToolCallContent['subagent']>['modelSource']>, number>
> = {
  inherited: 1,
  configured: 2,
  engine: 3,
};

function resolveSubagentModelFields(
  rawInput: Record<string, unknown> | undefined,
  options?: SubagentViewOptions,
): Pick<NonNullable<ToolCallContent['subagent']>, 'model' | 'modelSource' | 'modelsUsed'> {
  const existing = options?.existingSubagent;
  const existingModel = existing?.model?.trim() || undefined;
  const existingSource = existing?.modelSource;
  const existingPriority = existingModel
    ? SUBAGENT_MODEL_SOURCE_PRIORITY[existingSource ?? 'engine']
    : 0;

  const rawModel = antigravityArg(rawInput, 'model')?.trim();
  const explicitModel = rawModel && rawModel.toLowerCase() !== 'inherit' ? rawModel : undefined;
  const fallbackModel = options?.fallbackModel?.trim() || undefined;
  const candidateModel = explicitModel ?? fallbackModel;
  const candidateSource = explicitModel
    ? ('configured' as const)
    : fallbackModel
      ? ('inherited' as const)
      : undefined;
  const candidatePriority = candidateModel && candidateSource
    ? SUBAGENT_MODEL_SOURCE_PRIORITY[candidateSource]
    : 0;

  if (existingModel && (existingPriority > candidatePriority || !candidateModel || !candidateSource)) {
    return {
      model: existingModel,
      ...(existingSource !== undefined ? { modelSource: existingSource } : {}),
      ...(existing?.modelsUsed?.length ? { modelsUsed: [...existing.modelsUsed] } : {}),
    };
  }
  if (!candidateModel || !candidateSource) return {};
  return { model: candidateModel, modelSource: candidateSource };
}

/** ToolCardState → 帧：undefined 字段一律省略（下游按 key 存在与否判更新）。 */
export function toolCardFrameOf(state: ToolCardState, turnId: number): ToolCardFrame {
  return {
    turnId,
    toolCallId: state.toolCallId,
    ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
    ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
    ...(state.title === undefined ? {} : { title: state.title }),
    status: state.status,
    ...(state.content === undefined ? {} : { content: state.content }),
    ...(state.locations === undefined ? {} : { locations: state.locations }),
  };
}

/**
 * 子代理视图：agentType 来自 rawInput，子会话 id 同时从结构化 rawOutput 与
 * agy 的回执正文提取。`ids` 只供运行中取消；`transcriptIds` 保留全部历史寻址键，
 * 因而终态合并不再把开卡时的空 ids 当成「没有子会话」。
 */
export function subagentViewOf(
  rawInput: Record<string, unknown> | undefined,
  update: Record<string, unknown>,
  status: string | undefined,
  options?: SubagentViewOptions,
): NonNullable<ToolCallContent['subagent']> | undefined {
  if (acpSwarmWorkerAction(update, rawInput)) {
    const childIds = acpSubagentConversationIds(update);
    const modelFields = resolveSubagentModelFields(rawInput, options);
    return {
      agentType: SWARM_WORKER_PROFILE,
      ...modelFields,
      ...(childIds.length > 0 ? { transcriptIds: childIds } : {}),
      ...(status === 'in_progress' || status === 'pending' ? { ids: [] } : {}),
    };
  }
  const agentType = antigravityArg(rawInput, 'subagent_type', 'type_name', 'role');
  const childIds = acpSubagentConversationIds(update);
  const detached = acpSubagentIsDetached(update, rawInput, status);
  const rawModel = antigravityArg(rawInput, 'model')?.trim();
  const hasExplicitModel = Boolean(rawModel && rawModel.toLowerCase() !== 'inherit');
  const hasExistingModel = Boolean(options?.existingSubagent?.model);
  if (
    !agentType &&
    childIds.length === 0 &&
    !hasExplicitModel &&
    !hasExistingModel &&
    !isInvokeSubagent(rawInput, update)
  ) {
    return undefined;
  }
  const modelFields = resolveSubagentModelFields(rawInput, options);
  const out: NonNullable<ToolCallContent['subagent']> = {
    ...(agentType ? { agentType } : {}),
    ...modelFields,
    ...(childIds.length > 0 ? { transcriptIds: childIds } : {}),
    ...(status === 'in_progress' || status === 'pending' ? { ids: detached ? [] : childIds } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 单字段答案查询签名：返回 undefined = 该字段未作答（整单回包里就不出现这个 key）。 */
export type ElicitationAnswerLookup = (
  requestId: string,
  index: number,
) => { selected: readonly string[]; custom?: string } | undefined;

/**
 * 整单回包：按表单字段顺序推导（答案唯一真源在 registry，收卡不擦答案）。
 * `skip` 显式跳过的字段沿用迁移前语义：选项值原样回喂。
 */
export function elicitationAnswersOf(
  pending: { id: string; form: ElicitationForm },
  lookup: ElicitationAnswerLookup,
): Record<string, ElicitationContentValue> {
  const answers: Record<string, ElicitationContentValue> = {};
  pending.form.fields.forEach((field, index) => {
    const answer = lookup(pending.id, index);
    if (answer === undefined) return;
    if (field.otherKey !== undefined) {
      const hasSchemaSkip = field.options.some((option) => option.optionId === 'skip');
      const selected = answer.selected.filter((id) => Boolean(id) && (hasSchemaSkip || id !== 'skip'));
      if (selected.length > 0) {
        const value = elicitationValue(field, selected, undefined);
        if (value !== undefined) answers[field.key] = value;
      }
      // 自由文本路由到伴生 `*_other` 键（不把自由文本塞进 `oneOf` 选项字段，也不写入 `'skip'`）。
      if (answer.custom !== undefined && answer.custom.trim()) {
        answers[field.otherKey] = answer.custom;
      }
      return;
    }
    const value = elicitationValue(
      field,
      answer.selected.length > 0 ? [...answer.selected] : undefined,
      answer.custom,
    );
    if (value !== undefined) answers[field.key] = value;
  });
  return answers;
}
