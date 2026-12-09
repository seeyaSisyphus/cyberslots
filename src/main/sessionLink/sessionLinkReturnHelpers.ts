/**
 * sessionLinkReturnHelpers — SessionLink 纯无状态摘要裁剪、XML 转义、错误脱敏与回传批装拼装器。
 */

import { createHash, randomUUID } from 'node:crypto';
import { redactErrorLine, redactErrorRaw } from '@shared/errorDetail';
import type { SessionLinkPromptMeta } from '@shared/sessionLink';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import {
  SESSION_LINK_TOTAL_READ_CHARS,
  buildSessionLinkDispatchModelEnvelope,
  createSessionLinkDraftId,
  sanitizeSessionLinkReadScope,
  type SessionLinkDefaultReadScope,
  type SessionLinkDispatchAck,
  type SessionLinkDraftItem,
  type SessionLinkLoopAlert,
  type SessionLinkLoopReason,
  type SessionLinkReadScope,
  type SessionLinkRecordView,
  type SessionLinkSystemNotice,
} from '@shared/sessionLink';
import { scopeDefaultBudget } from '@shared/sessionLinkSlice';
import {
  buildImplicitSessionLinkPrompt,
  expandSessionLinkDisplayText,
  extractSessionLinkMarkerIds,
  pruneOrphanSessionLinkMarkers,
} from '@shared/sessionLinkChips';
import {
  SESSION_LINK_RETURN_SUFFIX_EN,
  SESSION_LINK_RETURN_SUFFIX_ZH,
} from '@shared/sessionLinkReturn';
import { canAutoReturnSessionLink } from '@shared/sessionLinkLoopGuard';
import { cutTail, cutText, truncateOneLine } from '@shared/text';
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

export function trimDanglingXmlEntity(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d*|#x[\da-fA-F]*)?$/i, '');
}

function capMiddlePreservingTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars < 120) return trimDanglingXmlEntity(cutText(text, maxChars)).trimEnd();
  const headCap = Math.floor(maxChars * 0.55);
  const sepProbe = '\n\n…[truncated 00000 chars]…\n\n';
  const tailCap = Math.max(0, maxChars - headCap - sepProbe.length);
  const head = trimDanglingXmlEntity(cutText(text, headCap)).trimEnd();
  const rawTail = tailCap > 0 ? cutTail(text, tailCap).replace(/^[^&\s]*;/, '').trimStart() : '';
  const omitted = Math.max(0, text.length - head.length - rawTail.length);
  const marker = omitted > 0 ? `\n\n…[truncated ${omitted} chars]…\n\n` : '\n\n';
  const assembled = rawTail ? `${head}${marker}${rawTail}` : head;
  return assembled.length <= maxChars ? assembled : trimDanglingXmlEntity(cutText(assembled, maxChars)).trimEnd();
}

export function escapeReturnBody(value: string): string {
  return value
    .replace(/<(\/?)session_link_return\b([^>]*)>/gi, (_m, slash: string, attrs: string) => {
      return `&lt;${slash}session_link_return${attrs}&gt;`;
    })
    .replace(/<(\/?)session_link_return\b/gi, (_m, slash: string) => `&lt;${slash}session_link_return`);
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

  const answerParts: string[] = [];
  const planParts: string[] = [];
  const errorParts: string[] = [];
  for (const m of slice) {
    if (m.kind === 'text' && m.text.trim()) {
      const clean = redactErrorRaw(m.text.trim());
      if (m.planDoc) planParts.push(clean);
      else answerParts.push(clean);
    } else if (m.kind === 'error' && m.message.trim()) {
      errorParts.push(`[Error] ${redactErrorRaw(m.message.trim())}`);
    }
  }
  const primary = [...answerParts, ...errorParts];
  const combined = (primary.length > 0 ? primary : planParts).join('\n\n').trim();
  return combined ? capMiddlePreservingTail(combined, MAX_SUMMARY_CHARS) : '';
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
  const suffix = opts.lang === 'en' ? SESSION_LINK_RETURN_SUFFIX_EN : SESSION_LINK_RETURN_SUFFIX_ZH;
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
      0,
      MAX_AUTO_RETURN_BATCH_CHARS - suffix.length - openReturn.length - closeReturn.length - 6,
    );
    const escapedRawBody = escapeReturnBody(redactErrorRaw(rec.summary || '(empty)'));
    const safeBody =
      escapedRawBody.length > maxBodyForSingle
        ? capMiddlePreservingTail(escapedRawBody, maxBodyForSingle)
        : escapedRawBody;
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

/** 校验并解析 MCP `session_dispatch` 入参，返回合法参数或错误文本。 */
export function parseMcpSessionDispatchArgs(
  rawArgs: Record<string, unknown>,
  defaultReadScope: SessionLinkDefaultReadScope,
  defaultAwaitReturn: boolean,
):
  | { ok: true; targetId: string; prompt: string; readLinks: SessionLinkDraftItem[]; awaitReturn: boolean }
  | { ok: false; error: string } {
  const targetId = typeof rawArgs.target_session_id === 'string' ? rawArgs.target_session_id.trim() : '';
  const prompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt.trim() : '';
  if (!targetId || !prompt) {
    return { ok: false, error: 'target_session_id and prompt are required' };
  }
  const rawReadIds = Array.isArray(rawArgs.read_session_ids)
    ? rawArgs.read_session_ids.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
    : [];
  const readIds = [...new Set(rawReadIds)].slice(0, 6);
  const readLinks: SessionLinkDraftItem[] = readIds.map((rid) => ({
    id: createSessionLinkDraftId(rid),
    targetSessionId: rid,
    mode: 'read',
    readScope: defaultReadScope,
  }));
  const awaitReturn = typeof rawArgs.await_return === 'boolean' ? rawArgs.await_return : defaultAwaitReturn;
  return { ok: true, targetId, prompt, readLinks, awaitReturn };
}

/** 生成目标会话投递用的模型文本（展开内联标签）与显示文案（保留行内读链接防重复渲染）。 */
export function buildDispatchTargetPromptArtifacts(opts: {
  linkId: string;
  rawPrompt: string;
  targetSessionId: string;
  readLinks: readonly SessionLinkDraftItem[];
  includeSourceContext?: boolean;
  lang: 'zh' | 'en';
}): { cleanText: string; cleanDisplayText: string } {
  const expanded = expandSessionLinkDisplayText(opts.rawPrompt, opts.readLinks);
  const cleanText =
    expanded.trim() ||
    buildImplicitSessionLinkPrompt(
      opts.rawPrompt,
      [
        ...opts.readLinks,
        {
          id: opts.linkId,
          targetSessionId: opts.targetSessionId,
          mode: 'dispatch',
          readScope: 'recent_3',
          ...(opts.includeSourceContext ? { includeSourceContext: true } : {}),
        },
      ],
      opts.lang,
    );
  const readMarkerIds = new Set(opts.readLinks.map((x) => x.id));
  const hasInlineReadMarkers = extractSessionLinkMarkerIds(opts.rawPrompt).some((id) => readMarkerIds.has(id));
  const cleanDisplayText = hasInlineReadMarkers
    ? pruneOrphanSessionLinkMarkers(opts.rawPrompt, opts.readLinks).trim() || cleanText
    : cleanText;
  return { cleanText, cleanDisplayText };
}

/** 从原始 UI 提交 links 中提取首个 dispatch 目标 sessionId（供在途删除纪元追踪）。 */
export function extractRawDispatchTargetId(rawLinks: unknown): string {
  if (!Array.isArray(rawLinks)) return '';
  for (const entry of rawLinks) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = entry as { mode?: unknown; targetSessionId?: unknown };
    if (raw.mode === 'dispatch' && typeof raw.targetSessionId === 'string' && raw.targetSessionId.trim()) {
      return raw.targetSessionId.trim();
    }
  }
  return '';
}

/** 判断缓存回执当前是否仍可安全重放（目标必须存活且关联记录未进 cancelled/failed/blocked）。 */
export function isSessionLinkAckReplayable(
  ack: SessionLinkDispatchAck,
  hasSession: (id: string) => boolean,
  getRecord: (linkId: string) => SessionLinkRecordView | undefined,
): boolean {
  if (!ack.ok) return false;
  if (ack.targetSessionId && !hasSession(ack.targetSessionId)) return false;
  if (ack.linkId) {
    const rec = getRecord(ack.linkId);
    if (rec && (rec.status === 'cancelled' || rec.status === 'failed' || rec.status === 'blocked')) {
      return false;
    }
  }
  return true;
}

export function computeSubmitNonceKey(hostSessionId: string, clientNonce?: string): string {
  const raw = typeof clientNonce === 'string' ? clientNonce.trim() : '';
  return raw ? createHash('sha256').update(`${hostSessionId}\0${raw}`).digest('hex') : '';
}

export function hasMidFlightDispatchAborted(params: {
  stopped: boolean;
  srcDelEpochNow: number;
  srcDelEpochAtStart: number;
  sourceSessionId: string;
  resolvedTargetId: string;
  targetDelEpochNow: number;
  targetDelEpochAtStart: number;
  ack: SessionLinkDispatchAck;
  hasSession: (id: string) => boolean;
  getRecord: (linkId: string) => SessionLinkRecordView | undefined;
}): boolean {
  return (
    params.stopped ||
    params.srcDelEpochNow !== params.srcDelEpochAtStart ||
    !params.hasSession(params.sourceSessionId) ||
    (Boolean(params.resolvedTargetId) &&
      (params.targetDelEpochNow !== params.targetDelEpochAtStart || !params.hasSession(params.resolvedTargetId))) ||
    !isSessionLinkAckReplayable(params.ack, params.hasSession, params.getRecord)
  );
}

export function parseMcpSessionOutlineArgs(
  rawArgs: Record<string, unknown>,
): { ok: true; targetId: string; offset?: number; limit?: number } | { ok: false; error: string } {
  const targetId = typeof rawArgs.session_id === 'string' ? rawArgs.session_id.trim() : '';
  if (!targetId) return { ok: false, error: 'session_id is required' };
  return {
    ok: true,
    targetId,
    offset: typeof rawArgs.offset === 'number' ? rawArgs.offset : undefined,
    limit: typeof rawArgs.limit === 'number' ? rawArgs.limit : undefined,
  };
}

export function parseMcpSessionReadArgs(
  rawArgs: Record<string, unknown>,
  defaultReadScope: SessionLinkDefaultReadScope,
):
  | {
      ok: true;
      targetId: string;
      scope: SessionLinkReadScope;
      turnIds?: string[];
      includeTools: boolean;
      reqBudget?: number;
    }
  | { ok: false; error: string } {
  const targetId = typeof rawArgs.session_id === 'string' ? rawArgs.session_id.trim() : '';
  if (!targetId) return { ok: false, error: 'session_id is required' };
  const turnIds = Array.isArray(rawArgs.turn_ids)
    ? rawArgs.turn_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  return {
    ok: true,
    targetId,
    scope: sanitizeSessionLinkReadScope(rawArgs.scope, defaultReadScope),
    turnIds,
    includeTools: rawArgs.include_tools === true,
    reqBudget: typeof rawArgs.char_budget === 'number' ? rawArgs.char_budget : undefined,
  };
}

export function recoverOrphanRecordFromOutbox(
  targetMeta: SessionMeta,
  item: { id: string; commandId?: string; createdAt?: number; sessionLink?: SessionLinkPromptMeta },
  nowTs: number,
): SessionLinkRecordView | null {
  const slMeta = item.sessionLink;
  if (!slMeta?.linkId) return null;
  const ts = typeof item.createdAt === 'number' ? item.createdAt : nowTs;
  return {
    linkId: slMeta.linkId,
    sourceSessionId: slMeta.source.sessionId,
    sourceTitle: slMeta.source.title,
    targetSessionId: targetMeta.id,
    targetTitle: targetMeta.title || targetMeta.id,
    targetEngine: targetMeta.engine,
    targetMessageId: item.id,
    mode: 'dispatch',
    awaitReturn: Boolean(slMeta.awaitReturn),
    status: 'pending',
    createdAt: ts,
    updatedAt: ts,
    depth: slMeta.depth ?? 1,
    rootSessionId: slMeta.rootSessionId ?? slMeta.source.sessionId,
    via: slMeta.via ?? 'ui',
  };
}

export function buildLoopBlockedArtifacts(opts: {
  sourceMeta: SessionMeta;
  targetMeta: SessionMeta;
  reason: SessionLinkLoopReason;
  awaitReturn: boolean;
  via: 'ui' | 'mcp';
  depth: number;
  rootSessionId: string;
  lang: 'zh' | 'en';
  ts: number;
  linkId: string;
  alertId: string;
}): {
  record: SessionLinkRecordView;
  alert: SessionLinkLoopAlert;
  notice: SessionLinkSystemNotice;
  ack: SessionLinkDispatchAck;
} {
  const reasonMsg = formatLoopReasonText(opts.reason, opts.lang);
  const srcTitle = opts.sourceMeta.title || opts.sourceMeta.id;
  const dstTitle = opts.targetMeta.title || opts.targetMeta.id;
  return {
    record: {
      linkId: opts.linkId,
      sourceSessionId: opts.sourceMeta.id,
      sourceTitle: srcTitle,
      targetSessionId: opts.targetMeta.id,
      targetTitle: dstTitle,
      targetEngine: opts.targetMeta.engine,
      mode: 'dispatch',
      awaitReturn: opts.awaitReturn,
      status: 'blocked',
      blockedReason: opts.reason,
      createdAt: opts.ts,
      updatedAt: opts.ts,
      settledAt: opts.ts,
      depth: opts.depth,
      rootSessionId: opts.rootSessionId,
      via: opts.via,
      error: reasonMsg,
    },
    alert: {
      id: opts.alertId,
      sessionId: opts.sourceMeta.id,
      counterpartSessionId: opts.targetMeta.id,
      reason: opts.reason,
      message: reasonMsg,
      createdAt: opts.ts,
    },
    notice: {
      type: 'sessionLink',
      linkId: opts.linkId,
      action: 'loopBlocked',
      targetSessionId: opts.targetMeta.id,
      targetTitle: dstTitle,
      targetEngine: opts.targetMeta.engine,
      reason: opts.reason,
      error: reasonMsg,
      via: opts.via,
    },
    ack: {
      ok: false,
      mode: 'dispatch',
      linkId: opts.linkId,
      targetSessionId: opts.targetMeta.id,
      blockedReason: opts.reason,
      error: reasonMsg,
    },
  };
}

/** 从 nonceCache 淘汰最老的已结算条目，避免在途 Promise 被提前挤出。 */
export function evictNonceCacheIfFull(
  cache: Map<string, SessionLinkDispatchAck | Promise<SessionLinkDispatchAck>>,
  meta: Map<string, { sourceSessionId: string; targetSessionId?: string }>,
  maxSize: number,
): void {
  if (cache.size < maxSize) return;
  for (const [k, v] of cache) {
    if (!('then' in v)) {
      cache.delete(k);
      meta.delete(k);
      return;
    }
  }
  const oldest = cache.keys().next().value;
  if (oldest !== undefined) {
    cache.delete(oldest);
    meta.delete(oldest);
  }
}

/** 会话被删除时同步清理内存态 nonceCache 与 nonceMeta，避免遗留旧回执或空悬元数据。 */
export function clearNonceEntriesForSession(
  nonceCache: Map<string, SessionLinkDispatchAck | Promise<SessionLinkDispatchAck>>,
  nonceMeta: Map<string, { sourceSessionId: string; targetSessionId?: string }>,
  records: readonly SessionLinkRecordView[],
  sessionId: string,
): void {
  for (const [k, meta] of [...nonceMeta.entries()]) {
    if (meta.sourceSessionId === sessionId || meta.targetSessionId === sessionId) {
      nonceCache.delete(k);
      nonceMeta.delete(k);
    }
  }
  for (const r of records) {
    if ((r.sourceSessionId === sessionId || r.targetSessionId === sessionId) && r.clientNonceKey) {
      nonceCache.delete(r.clientNonceKey);
      nonceMeta.delete(r.clientNonceKey);
    }
  }
}

/** 查重/复用 `submitFromUi` 幂等回执：在途 single-flight 优先，其次持久化记录真实状态，其次安全重放 ACK。 */
export function lookupNonceReplayAck(opts: {
  nonceKey: string;
  nonceCache: Map<string, SessionLinkDispatchAck | Promise<SessionLinkDispatchAck>>;
  nonceMeta: Map<string, { sourceSessionId: string; targetSessionId?: string }>;
  getRecordByNonceKey: (nonceKey: string) => SessionLinkRecordView | undefined;
  getPersistedAck: (nonceKey: string) => SessionLinkDispatchAck | undefined;
  hasSession: (id: string) => boolean;
  getRecord: (linkId: string) => SessionLinkRecordView | undefined;
}): SessionLinkDispatchAck | Promise<SessionLinkDispatchAck> | undefined {
  const { nonceKey, nonceCache, nonceMeta, getRecordByNonceKey, getPersistedAck, hasSession, getRecord } = opts;
  const cached = nonceCache.get(nonceKey);
  if (cached && 'then' in cached) {
    return cached;
  }
  const existingRec = getRecordByNonceKey(nonceKey);
  if (existingRec) {
    const isTerminalFailure =
      existingRec.status === 'cancelled' || existingRec.status === 'failed' || existingRec.status === 'blocked';
    if (isTerminalFailure || !existingRec.targetSessionId || hasSession(existingRec.targetSessionId)) {
      return ackFromExistingNonceRecord(existingRec);
    }
  }
  const persistedAck = getPersistedAck(nonceKey);
  if (persistedAck && isSessionLinkAckReplayable(persistedAck, hasSession, getRecord)) {
    return persistedAck;
  }
  if (cached) {
    if (isSessionLinkAckReplayable(cached, hasSession, getRecord)) return cached;
    nonceCache.delete(nonceKey);
    nonceMeta.delete(nonceKey);
  }
  return undefined;
}

export function createDispatchRecordAndPromptMeta(opts: {
  sourceMeta: SessionMeta;
  targetMeta: SessionMeta;
  hostWs: string;
  targetBusy: boolean;
  awaitReturn: boolean;
  depth: number;
  rootSessionId: string;
  activeLinkId?: string;
  clientNonce?: string;
  clientNonceKey?: string;
  via: 'ui' | 'mcp';
  now: number;
}): {
  linkId: string;
  commandId: string;
  targetMessageId: string;
  promptMeta: SessionLinkPromptMeta;
  record: SessionLinkRecordView;
} {
  const linkId = opts.clientNonce
    ? `sl_${createHash('sha256').update(`${opts.sourceMeta.id}:${opts.clientNonce}`).digest('hex').slice(0, 12)}`
    : `sl_${randomUUID().slice(0, 12)}`;
  const commandId = `sl_cmd_${linkId}`;
  const targetMessageId = opts.clientNonce
    ? `sl_msg_${createHash('sha256').update(`msg:${opts.sourceMeta.id}:${opts.clientNonce}`).digest('hex').slice(0, 16)}`
    : randomUUID();
  const promptMeta: SessionLinkPromptMeta = {
    version: 1,
    linkId,
    source: {
      sessionId: opts.sourceMeta.id,
      title: opts.sourceMeta.title || opts.sourceMeta.id,
      engine: opts.sourceMeta.engine,
      workspaceKey: opts.hostWs,
    },
    awaitReturn: opts.awaitReturn,
    depth: opts.depth,
    rootSessionId: opts.rootSessionId,
    via: opts.via,
  };
  const record: SessionLinkRecordView = {
    linkId,
    sourceSessionId: opts.sourceMeta.id,
    sourceTitle: opts.sourceMeta.title || opts.sourceMeta.id,
    targetSessionId: opts.targetMeta.id,
    targetTitle: opts.targetMeta.title || opts.targetMeta.id,
    targetEngine: opts.targetMeta.engine,
    targetMessageId,
    mode: 'dispatch',
    awaitReturn: opts.awaitReturn,
    status: opts.targetBusy ? 'pending' : 'running',
    createdAt: opts.now,
    updatedAt: opts.now,
    ...(opts.activeLinkId ? { parentLinkId: opts.activeLinkId } : {}),
    ...(opts.clientNonce ? { clientNonce: opts.clientNonce } : {}),
    ...(opts.clientNonceKey ? { clientNonceKey: opts.clientNonceKey } : {}),
    depth: opts.depth,
    rootSessionId: opts.rootSessionId,
    via: opts.via,
  };
  return { linkId, commandId, targetMessageId, promptMeta, record };
}

export function extractUiDispatchSourceContext(
  target: SessionLinkDraftItem,
): { scope: SessionLinkReadScope; turnIds?: string[]; turnIndices?: number[] } | undefined {
  if (!target.includeSourceContext) return undefined;
  return {
    scope: target.readScope,
    ...(target.turnIds ? { turnIds: target.turnIds } : {}),
    ...(target.turnIndices ? { turnIndices: target.turnIndices } : {}),
  };
}

export function resolveDispatchStopOrCancelError(
  stopped: boolean,
  rec: SessionLinkRecordView | undefined,
): string | null {
  if (stopped) return 'SessionLink service is stopped';
  if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
    return 'Link was cancelled before dispatch';
  }
  return null;
}

export type AutoReturnGateState =
  | 'missing'
  | 'closed_or_archived'
  | 'user_stopped'
  | 'error_hold'
  | 'busy'
  | 'ready';

export function classifyAutoReturnGate(opts: {
  hasMeta: boolean;
  archivedOrClosed: boolean;
  userStopped?: boolean;
  errorHeld?: boolean;
  busyOrTyping?: boolean;
}): AutoReturnGateState {
  if (!opts.hasMeta) return 'missing';
  if (opts.archivedOrClosed) return 'closed_or_archived';
  if (opts.userStopped) return 'user_stopped';
  if (opts.errorHeld) return 'error_hold';
  if (opts.busyOrTyping) return 'busy';
  return 'ready';
}

export function createSessionLinkAlert(
  sessionId: string,
  reason: SessionLinkLoopReason,
  lang: 'zh' | 'en',
  createdAt: number,
  counterpartSessionId?: string,
): SessionLinkLoopAlert {
  return {
    id: `sl_al_${randomUUID().slice(0, 10)}`,
    sessionId,
    ...(counterpartSessionId ? { counterpartSessionId } : {}),
    reason,
    message: formatLoopReasonText(reason, lang),
    createdAt,
  };
}

export function validateSourceContextDispatchSnapshot(input: {
  stopped: boolean;
  livePair: boolean;
  rawPrompt: string;
  readLinks: readonly SessionLinkDraftItem[];
  attachments?: readonly string[];
  selections?: readonly unknown[];
  sourceContext?: unknown;
  sourceSnapshot?: { text: string; turnCount: number };
}): string | null {
  if (input.stopped) return 'SessionLink service is stopped';
  if (!input.livePair) return 'Source or target session unavailable or archived before dispatch';
  if (hasMissingDispatchInstructionsWithEmptySource(input)) {
    return 'Selected source conversation context is empty; enter task instructions or select completed turns.';
  }
  return null;
}

export function hasMissingDispatchInstructionsWithEmptySource(input: {
  rawPrompt: string;
  readLinks: readonly SessionLinkDraftItem[];
  attachments?: readonly string[];
  selections?: readonly unknown[];
  sourceContext?: unknown;
  sourceSnapshot?: { text: string; turnCount: number };
}): boolean {
  if (!input.sourceContext) return false;
  if (input.sourceSnapshot?.text && input.sourceSnapshot.turnCount > 0) return false;
  if (input.readLinks.length > 0 || (input.attachments?.length ?? 0) > 0 || (input.selections?.length ?? 0) > 0) {
    return false;
  }
  const plainPrompt = expandSessionLinkDisplayText(input.rawPrompt, input.readLinks).trim();
  return plainPrompt.length === 0;
}

export function computeDispatchBudgetAllocation(opts: {
  promptMeta: SessionLinkPromptMeta;
  lang: 'zh' | 'en';
  dispatchReadBudget?: number;
  readLinksCount: number;
  sourceScope?: SessionLinkReadScope;
}): { remainingBudget: number; sourceCap: number } {
  const totalCap = Math.max(0, opts.dispatchReadBudget ?? SESSION_LINK_TOTAL_READ_CHARS);
  const headerLen = buildSessionLinkDispatchModelEnvelope(opts.promptMeta, opts.lang).length;
  const headerCost = headerLen > 0 ? headerLen + 2 : 0;
  const remainingBudget = Math.max(0, totalCap - headerCost);
  if (!opts.sourceScope || remainingBudget < 350) return { remainingBudget, sourceCap: 0 };
  const shareDivisor = opts.readLinksCount > 0 ? opts.readLinksCount + 1 : 1;
  const sourceCap = Math.min(
    remainingBudget,
    scopeDefaultBudget(opts.sourceScope),
    Math.floor(remainingBudget / shareDivisor),
  );
  return { remainingBudget, sourceCap };
}

export function buildDispatchedAuditNotice(opts: {
  linkId: string;
  targetMeta: SessionMeta;
  targetMessageId: string;
  awaitReturn: boolean;
  cleanText: string;
  via: 'ui' | 'mcp';
  sourceContextScope?: SessionLinkReadScope;
  sourceSnapshot?: { scope: SessionLinkReadScope; turnCount: number };
}): SessionLinkSystemNotice {
  return {
    type: 'sessionLink',
    linkId: opts.linkId,
    action: 'dispatched',
    targetSessionId: opts.targetMeta.id,
    targetTitle: opts.targetMeta.title || opts.targetMeta.id,
    targetEngine: opts.targetMeta.engine,
    targetMessageId: opts.targetMessageId,
    awaitReturn: opts.awaitReturn,
    summary: truncateOneLine(redactErrorRaw(opts.cleanText), 240),
    ...(opts.sourceContextScope
      ? {
          sourceContextScope: opts.sourceSnapshot?.scope ?? opts.sourceContextScope,
          sourceContextTurnCount: opts.sourceSnapshot?.turnCount ?? 0,
        }
      : {}),
    via: opts.via,
  };
}

export function buildReturnedAuditNotice(rec: SessionLinkRecordView): SessionLinkSystemNotice {
  const redacted = rec.summary ? redactErrorRaw(rec.summary).trim() : '';
  const clippedOverCap = redacted.length > MAX_SUMMARY_CHARS;
  const cleanSummary = redacted
    ? clippedOverCap
      ? capMiddlePreservingTail(redacted, MAX_SUMMARY_CHARS).trim()
      : redacted
    : '';
  const summaryTruncated = Boolean(
    clippedOverCap || (cleanSummary && /\n…\[truncated \d+ chars\]…\n/.test(cleanSummary)),
  );
  return {
    type: 'sessionLink',
    linkId: rec.linkId,
    action: 'returned',
    targetSessionId: rec.targetSessionId,
    targetTitle: rec.targetTitle,
    targetEngine: rec.targetEngine,
    ...(cleanSummary ? { summary: cleanSummary } : {}),
    ...(summaryTruncated ? { summaryTruncated: true } : {}),
    via: rec.via,
  };
}
