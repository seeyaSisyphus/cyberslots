/**
 * KAP 子代理五类边界 / 标题 / 终态映射的**唯一真源**。
 *
 * 五类边界只在 `decideSubagentPlacement` 判定一次；ingress 与
 * `KimiKapAdapter.onSubagentLifecycle` 都只消费结果，不得再各自写
 * `parentTaken` / `parentTc` / `swarmIndex` 分支（否则就是第二套判据）。
 *
 * 协议事实：
 * - transcript 线没有 `parentToolCallId` 字段；父帧的 `agentRefs` 才是权威来源。
 * - `swarmIndex` 数字在 2.4.x 已丢失；只允许作展示序号，不能参与身份/账本。
 * - `subagentName`（profile slug）只从父工具帧 display 拿到；拿不到时按
 *   `description` 降级，绝不显示裸 agentId。
 */

import { TOWER_WORKER_PROFILE } from '@shared/towerRail';

import { L } from '../../i18n';
import type { TranscriptTask } from './kapTranscriptTypes';

export type KapSubagentPlacement = 'merge-parent' | 'independent';
export type KapSubagentReason =
  | 'foreground-child'
  | 'background-child'
  | 'swarm-member'
  | 'nested'
  | 'legacy-no-parent'
  | 'parent-taken'
  | 'no-ref';

export interface KapSubagentPolicyInput {
  agentId: string;
  /** 任务实体 id；只作调用方关联/审计，不参与边界判定（视图键是 agentId）。 */
  taskId?: string;
  subagentName?: string;
  description?: string;
  taskDetached: boolean;
  parentToolCallId?: string;
  /** 'main' = 父工具帧在主 agent transcript；child id = 嵌套；undefined = 没有主父帧。 */
  parentFrameAgentId?: string;
  /** 父工具帧是否在主时间线；缺省由 `parentFrameAgentId === 'main'` 推导。 */
  parentInMainTimeline?: boolean;
  swarmRole?: 'child' | 'member';
  /** 仅展示序号；无权威数字（`agentRefs` 数组顺序是近似值）。 */
  swarmIndex?: number;
  parentCardTaken: boolean;
  knownParentTool: boolean;
  legacy: boolean;
}

export interface KapSubagentPolicyResult {
  placement: KapSubagentPlacement;
  toolCallId: string;
  title: string;
  runInBackground: boolean;
  profile?: string;
  parentToolCallId?: string;
  swarmIndex?: number;
  reason: KapSubagentReason;
}

function asText(value: string | undefined): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 子代理卡标题：`#NN name · description`。
 *
 * `tower-worker` 是引擎内部 profile slug，必须本地化为「塔任务」；
 * description 原样保留（塔的 mission id / 成员名 / 标题都在里面）。
 * 没有 name 用 description；都没有用「子代理任务」——不显示裸 agentId。
 */
export function titleForSubagent(input: {
  name?: string;
  description?: string;
  swarmIndex?: number;
  tower?: boolean;
}): string {
  const name = asText(input.name);
  const description = asText(input.description);
  const tower = input.tower === true || name === TOWER_WORKER_PROFILE;
  const base = tower
    ? L('塔任务', 'Tower task')
    : name.trim().length > 0
      ? name
      : description.trim().length > 0
        ? description
        : L('子代理任务', 'Subagent task');
  const detail = description.length > 0 && description !== base ? ` · ${description}` : '';
  const index =
    typeof input.swarmIndex === 'number' && Number.isFinite(input.swarmIndex) && input.swarmIndex >= 0
      ? `#${String(Math.floor(input.swarmIndex) + 1).padStart(2, '0')} `
      : '';
  return `${index}${base}${detail}`;
}

function parentToolId(input: KapSubagentPolicyInput): string | undefined {
  const value = asText(input.parentToolCallId);
  return value.length > 0 ? value : undefined;
}

/**
 * 五类边界。判定顺序固定：swarm → 无父 ref → 父卡已占 → 嵌套 → 前台/后台归并。
 *
 * `legacy` 只表示旧引擎线；它在有父工具调用时保留既有 adopt 行为，不能因为
 * 没有 parentFrameAgentId 就降级成独立卡（171 例回归）。
 */
export function decideSubagentPlacement(input: KapSubagentPolicyInput): KapSubagentPolicyResult {
  const agentId = asText(input.agentId);
  const title = titleForSubagent({
    name: input.subagentName,
    description: input.description,
    swarmIndex: input.swarmIndex,
    tower: input.subagentName === TOWER_WORKER_PROFILE,
  });
  const profile = input.subagentName === TOWER_WORKER_PROFILE ? TOWER_WORKER_PROFILE : undefined;
  const base = {
    title,
    ...(profile === undefined ? {} : { profile }),
    ...(typeof input.swarmIndex === 'number' ? { swarmIndex: input.swarmIndex } : {}),
  };

  const independent = (reason: KapSubagentReason): KapSubagentPolicyResult => ({
    ...base,
    placement: 'independent',
    toolCallId: `subagent:${agentId}`,
    runInBackground: true,
    reason,
  });

  // swarmIndex 在旧引擎线是唯一可用的成员信号；保留旧行为（v2 只认 agentRefs.role）。
  if (input.swarmRole === 'member' || (input.legacy && input.swarmIndex !== undefined)) {
    return independent('swarm-member');
  }

  const parentId = parentToolId(input);
  const parentInMain =
    input.parentInMainTimeline ?? input.parentFrameAgentId === 'main';
  if (input.legacy) {
    if (parentId === undefined || !input.knownParentTool) return independent('legacy-no-parent');
    if (input.parentCardTaken) return independent('parent-taken');
    return {
      ...base,
      placement: 'merge-parent',
      toolCallId: parentId,
      runInBackground: input.taskDetached === true,
      parentToolCallId: parentId,
      reason: input.taskDetached === true ? 'background-child' : 'foreground-child',
    };
  }

  if (parentId === undefined || !input.knownParentTool) {
    const nestedParent =
      input.parentFrameAgentId !== undefined
        ? input.parentFrameAgentId !== 'main'
        : input.parentInMainTimeline === false;
    return independent(nestedParent ? 'nested' : 'no-ref');
  }
  if (input.parentCardTaken) return independent('parent-taken');
  if (!parentInMain) return independent('nested');

  return {
    ...base,
    placement: 'merge-parent',
    toolCallId: parentId,
    runInBackground: input.taskDetached === true,
    parentToolCallId: parentId,
    reason: input.taskDetached === true ? 'background-child' : 'foreground-child',
  };
}

/** task state → 子代理终态事件名；running 与未知值不发终态（调用方只做 audit）。 */
export function mapTaskTerminal(
  state: TranscriptTask['state'],
): 'subagent.completed' | 'subagent.failed' | 'subagent.cancelled' | undefined {
  switch (state) {
    case 'completed':
      return 'subagent.completed';
    case 'failed':
    case 'timed_out':
    case 'lost':
      return 'subagent.failed';
    case 'killed':
      return 'subagent.cancelled';
    default:
      return undefined;
  }
}
