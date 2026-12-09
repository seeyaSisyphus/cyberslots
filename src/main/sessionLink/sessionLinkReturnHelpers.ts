/**
 * sessionLinkReturnHelpers — SessionLink 纯无状态摘要裁剪、XML 转义、错误脱敏与回传批装拼装器。
 */

import { redactErrorLine, redactErrorRaw } from '@shared/errorDetail';
import type { UnifiedMessage } from '@shared/types';
import {
  type SessionLinkDispatchAck,
  type SessionLinkLoopReason,
  type SessionLinkRecordView,
  type SessionLinkSystemNotice,
} from '@shared/sessionLink';
import { canAutoReturnSessionLink } from '@shared/sessionLinkLoopGuard';
import { cutText, truncateOneLine } from '@shared/text';
import type { McpToolResult } from '../infra/mcpLoopback';

export const MAX_SUMMARY_CHARS = 4_000;
export const MAX_AUTO_RETURN_BATCH_LINKS = 4;
export const MAX_AUTO_RETURN_BATCH_CHARS = 16_000;

/** 先对完整原文脱敏，再单行化并安全截断（复用共享单一真源）。 */
export function safeSessionLinkError(err: unknown, maxChars = 400): string {
  return redactErrorLine(err, maxChars);
}

export function mcpTextResult(data: unknown, isError = false): McpToolResult {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeReturnBody(value: string): string {
  return value.replace(/<(\/?)session_link_return\b([^>]*)>/gi, (_m, slash: string, attrs: string) => {
    return `&lt;${slash}session_link_return${attrs}&gt;`;
  });
}

export function extractTurnSummary(
  messages: readonly UnifiedMessage[],
  settledTurnId?: number,
  targetMessageId?: string,
): string {
  let slice: readonly UnifiedMessage[] = [];
  if (typeof settledTurnId === 'number' && settledTurnId >= 0) {
    const exact = messages.filter((m) => m.turnId === settledTurnId);
    if (exact.length > 0) slice = exact;
  }
  if (slice.length === 0 && targetMessageId) {
    const startIdx = messages.findIndex((m) => m.id === targetMessageId);
    if (startIdx >= 0) {
      let endIdx = messages.length;
      for (let i = startIdx + 1; i < messages.length; i++) {
        const cur = messages[i]!;
        if (cur.kind === 'user' && !cur.steer) {
          endIdx = i;
          break;
        }
      }
      slice = messages.slice(startIdx, endIdx);
    }
  }
  if (slice.length === 0) {
    let startIdx = messages.length;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.kind === 'user') {
        startIdx = i;
        break;
      }
    }
    slice = startIdx < messages.length ? messages.slice(startIdx) : messages;
  }

  const parts: string[] = [];
  for (const m of slice) {
    if (m.kind === 'text' && m.text.trim()) {
      parts.push(redactErrorRaw(m.text.trim()));
    } else if (m.kind === 'error' && m.message.trim()) {
      parts.push(`[Error] ${redactErrorRaw(m.message.trim())}`);
    }
  }
  const combined = parts.join('\n\n').trim();
  return combined ? cutText(combined, MAX_SUMMARY_CHARS) : '';
}

export function formatLoopReasonText(reason: SessionLinkLoopReason, lang: 'zh' | 'en'): string {
  switch (reason) {
    case 'cycle':
      return lang === 'en'
        ? 'Cross-session delegation cycle detected and blocked.'
        : '检测到跨对话互调环路，已自动阻断。';
    case 'depth':
      return lang === 'en'
        ? 'Max cross-session delegation depth exceeded and blocked.'
        : '超过跨对话最大委派深度限制，已自动阻断。';
    case 'fanout':
      return lang === 'en'
        ? 'Max cross-session fanout dispatches per turn reached.'
        : '单轮扇出派发数量已达上限，已自动阻断。';
    case 'pair_rate':
      return lang === 'en'
        ? 'Back-and-forth dispatch rate limit exceeded for this session pair.'
        : '这对对话互调频率过高，已触发限流保护。';
    case 'user_stopped':
      return lang === 'en'
        ? 'Session was stopped manually by the user.'
        : '对话已被用户手动停止，跳过自动回传/派发。';
    case 'error_hold':
      return lang === 'en'
        ? 'Session is awaiting approval or held on error.'
        : '对话处于待审批或错误锁定态，暂不自动触发。';
    default:
      return lang === 'en'
        ? 'Cross-session action blocked by SessionLink guard.'
        : '已被跨对话安全保护机制拦截。';
  }
}

export function formatAuditNoticeFallbackText(notice: SessionLinkSystemNotice, lang: 'zh' | 'en'): string {
  if (notice.action === 'dispatched') {
    return lang === 'en' ? `Dispatched to ${notice.targetTitle}` : `已派给 ${notice.targetTitle} 执行`;
  }
  if (notice.action === 'returned') {
    return lang === 'en' ? `Result returned from ${notice.targetTitle}` : `${notice.targetTitle} 已回传结果`;
  }
  if (notice.action === 'loopBlocked') {
    return lang === 'en'
      ? `SessionLink blocked (${notice.reason ?? 'guard'})`
      : `跨对话互调已拦截（${notice.reason ?? '安全保护'}）`;
  }
  return lang === 'en' ? `Dispatch to ${notice.targetTitle} failed` : `派发给 ${notice.targetTitle} 失败`;
}

export interface AutoReturnBatchAssembly {
  alreadyAcceptedRecords: SessionLinkRecordView[];
  deliverRecords: SessionLinkRecordView[];
  overflowLinkIds: string[];
  envelope: string;
}

export function assembleAutoReturnBatch(opts: {
  allPending: readonly string[];
  getRecord: (id: string) => SessionLinkRecordView | undefined;
  userStopped?: boolean;
  hasErrorHold?: boolean;
  sourceArchived?: boolean;
  lang: 'zh' | 'en';
}): AutoReturnBatchAssembly {
  const suffix =
    opts.lang === 'en'
      ? 'The delegated session task above finished. Review the returned result and continue.'
      : '上述已委派的对话任务已完成并自动回传结果。请审阅结论并继续当前任务。';
  const alreadyAcceptedRecords: SessionLinkRecordView[] = [];
  const deliverRecords: SessionLinkRecordView[] = [];
  const overflowLinkIds: string[] = [];
  const blocks: string[] = [];
  let batchChars = suffix.length + 2;

  for (const id of opts.allPending) {
    const rec = opts.getRecord(id);
    if (!rec) continue;
    if (rec.returnAcceptedAt) {
      alreadyAcceptedRecords.push(rec);
      continue;
    }
    const check = canAutoReturnSessionLink({
      record: rec,
      alreadyReturned: Boolean(rec.returnedAt),
      sourceUserStopLatch: opts.userStopped,
      sourceErrorHoldLatch: opts.hasErrorHold,
      sourceExists: true,
      sourceArchived: opts.sourceArchived,
    });
    if (!check.ok) continue;

    const openReturn = `<session_link_return link_id="${escapeXmlAttr(rec.linkId)}" from_session="${escapeXmlAttr(cutText(rec.targetSessionId, 64))}" from_title="${escapeXmlAttr(truncateOneLine(redactErrorRaw(rec.targetTitle), 80))}">`;
    const closeReturn = '</session_link_return>';
    const maxBodyForSingle = Math.max(
      100,
      MAX_AUTO_RETURN_BATCH_CHARS - suffix.length - 4 - openReturn.length - closeReturn.length - 2,
    );
    const safeBody = cutText(escapeReturnBody(redactErrorRaw(rec.summary || '(empty)')), maxBodyForSingle);
    const block = `${openReturn}\n${safeBody}\n${closeReturn}`;
    if (
      deliverRecords.length > 0 &&
      (deliverRecords.length >= MAX_AUTO_RETURN_BATCH_LINKS ||
        batchChars + block.length + 2 > MAX_AUTO_RETURN_BATCH_CHARS)
    ) {
      overflowLinkIds.push(id);
      continue;
    }
    deliverRecords.push(rec);
    blocks.push(block);
    batchChars += block.length + 2;
  }

  return {
    alreadyAcceptedRecords,
    deliverRecords,
    overflowLinkIds,
    envelope: blocks.length > 0 ? `${blocks.join('\n\n')}\n\n${suffix}` : '',
  };
}

/** 依已持久化记录真实状态推导 `clientNonceKey` 查重回执。 */
export function ackFromExistingNonceRecord(existingRec: SessionLinkRecordView): SessionLinkDispatchAck {
  const existingOk =
    existingRec.status === 'pending' ||
    existingRec.status === 'running' ||
    existingRec.status === 'completed';
  if (existingOk) {
    return {
      ok: true,
      mode: 'dispatch',
      linkId: existingRec.linkId,
      targetSessionId: existingRec.targetSessionId,
      targetMessageId: existingRec.targetMessageId,
      queued: existingRec.status === 'pending',
    };
  }
  return {
    ok: false,
    mode: 'dispatch',
    linkId: existingRec.linkId,
    targetSessionId: existingRec.targetSessionId,
    targetMessageId: existingRec.targetMessageId,
    ...(existingRec.blockedReason ? { blockedReason: existingRec.blockedReason } : {}),
    error:
      existingRec.error ||
      (existingRec.cancelReason
        ? `Previous dispatch ${existingRec.cancelReason}`
        : `Previous dispatch ${existingRec.status}`),
  };
}

/** 将底层指令失败状态收敛为 SessionLink 记录状态与安全错误文本。 */
export function classifySettlementFailure(
  status: string,
  error?: string,
): { nextStatus: 'cancelled' | 'failed'; cancelReason?: string; safeError?: string } {
  const nextStatus =
    status === 'cancelled' || status === 'aborted' || status === 'superseded' ? 'cancelled' : 'failed';
  return {
    nextStatus,
    cancelReason: nextStatus === 'cancelled' ? status : undefined,
    safeError: error ? safeSessionLinkError(error) : undefined,
  };
}

const SESSIONS_MCP_MANIFEST_JSON = JSON.stringify([
  {
    name: 'session_list',
    description:
      'List eligible other CyberSlots conversations you can read from or dispatch tasks to (same workspace sorted first).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Optional filter substring (title, folder, engine, id).' },
        include_archived: { type: 'boolean', description: 'Include archived sessions for reading (default false).' },
      },
    },
  },
  {
    name: 'session_outline',
    description:
      'Read the turn-by-turn outline directory and changed files of another conversation before reading full turns.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: 'Target session id from session_list.' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'session_read',
    description:
      'Read bounded, untrusted turn slices from another conversation. Thinking blocks are omitted and tool logs collapsed unless requested.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: 'Target session id.' },
        scope: {
          type: 'string',
          enum: ['last_turn', 'recent_3', 'recent_6', 'full_summary', 'turns'],
        },
        turn_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific turn user message ids from session_outline when scope="turns".',
        },
        include_tools: { type: 'boolean' },
        char_budget: { type: 'integer', minimum: 800, maximum: 40000 },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'session_dispatch',
    description:
      'Delegate a concrete task to another existing conversation (subject to workspace & loop guards).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target_session_id: { type: 'string', description: 'Target existing session id.' },
        prompt: { type: 'string', description: 'Self-contained instructions for the target conversation.' },
        read_session_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional other session ids whose recent turns should be injected into target context.',
        },
        await_return: {
          type: 'boolean',
          description: 'If true, automatically return the completed turn summary back into this conversation.',
        },
      },
      required: ['target_session_id', 'prompt'],
    },
  },
]);

export function buildSessionsMcpManifestJson(): string {
  return SESSIONS_MCP_MANIFEST_JSON;
}
