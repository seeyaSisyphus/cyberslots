/**
 * skillProposalStatus — 技能提案状态查询的共享主进程逻辑。
 *
 * 桌面 IPC 与远程 RPC 只负责会话可见性 / 消息读取；消息校验、indexes 归一、
 * 消息级 unsupported 与 skillService 批量查询都收在这里（契约 202/448），
 * 避免两端复制后漂移，也避免把状态机塞回已经压在体量基线上的 rpcHandler。
 */

import type {
  SkillProposalItemStatus,
  SkillProposalStatusResult,
  SkillProposalUnsupportedReason,
} from '@shared/ipc';
import { isErrorToolResultText } from '@shared/skillProposal';
import type { EngineId, UnifiedMessage } from '@shared/types';

import { L } from '../i18n';
import { log } from '../log/logger';
import type { SkillProposalStatusInput, SkillService } from './skillService';

export interface SkillProposalStatusContext {
  sessionId: string;
  messageId: string;
  /** 主进程回读的权威消息；缺省 = 消息不存在。 */
  msg?: UnifiedMessage;
  cwd: string;
  engine?: EngineId;
  extraRoots: string[];
  skillManager: boolean;
}

/** indexes 归一：缺省 = 全部；非法 = undefined；显式空数组 = 空。 */
export function normalizeStatusIndexes(raw: unknown, count: number): number[] | undefined {
  if (raw === undefined) return Array.from({ length: count }, (_, i) => i);
  if (!Array.isArray(raw)) return undefined;
  const out: number[] = [];
  for (const v of raw) {
    if (!Number.isInteger(v) || v < 0 || v >= count) return undefined;
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** 消息级不可保存原因 → 逐条 unsupported（与保存侧严格拒绝分开）。 */
function unsupportedStatuses(
  indexes: number[],
  reason: SkillProposalUnsupportedReason,
  message: string,
): SkillProposalItemStatus[] {
  return indexes.map((index) => ({ index, state: 'unsupported', reason, message }));
}

/**
 * 只读状态查询：校验权威消息 → 归一 indexes → 消息级短路 → 批量解析目标。
 * 未完成/失败消息返回逐条 unsupported，而不是顶层失败（卡片在工具完成时自动重查）。
 */
export async function skillProposalStatuses(
  service: SkillService,
  ctx: SkillProposalStatusContext,
  indexesRaw: unknown,
): Promise<SkillProposalStatusResult> {
  const msg = ctx.msg;
  if (!msg) return { ok: false, code: 'message-not-found', error: L('找不到该技能提案消息', 'Skill proposal message not found') };
  if (msg.kind !== 'tool_call' || msg.toolKind !== 'skill_proposal') {
    return { ok: false, code: 'not-proposal', error: L('该消息不是技能提案', 'This message is not a skill proposal') };
  }
  const items = msg.content?.skillProposals?.items ?? [];
  const indexes = normalizeStatusIndexes(indexesRaw, items.length);
  if (!indexes) return { ok: false, code: 'index-out-of-range', error: L('提案下标越界', 'Proposal index out of range') };
  if (msg.status !== 'completed') {
    return { ok: true, items: unsupportedStatuses(indexes, 'not-completed', L('提案尚未完成', 'Proposal is not completed yet')) };
  }
  if (isErrorToolResultText(msg.content?.text)) {
    return { ok: true, items: unsupportedStatuses(indexes, 'tool-failed', L('提案工具执行失败', 'Proposal tool execution failed')) };
  }
  if (!ctx.skillManager) {
    return { ok: true, items: unsupportedStatuses(indexes, 'manager-off', L('技能管理器已关闭，请先在设置页开启', 'Skill manager is disabled; please enable it in Settings first')) };
  }
  const inputs: SkillProposalStatusInput[] = indexes.map((index) => ({
    sessionId: ctx.sessionId,
    messageId: ctx.messageId,
    index,
    proposal: items[index]!,
    cwd: ctx.cwd,
    engine: ctx.engine,
    extraRoots: ctx.extraRoots,
  }));
  try {
    return { ok: true, items: await service.proposalStatusBatch(inputs) };
  } catch (err) {
    log.warn(
      'extension',
      'skill proposal status batch failed',
      { sessionId: ctx.sessionId, messageId: ctx.messageId },
      err,
    );
    return { ok: false, code: 'io-error', error: err instanceof Error ? err.message : String(err) };
  }
}

/** expectedHash 边界校验：只认 sha256 hex；非法/缺省 = undefined（老客户端兼容）。 */
export function normalizeExpectedHash(raw: unknown): string | undefined {
  return typeof raw === 'string' && /^[0-9a-f]{64}$/.test(raw) ? raw : undefined;
}
