/**
 * sessionLinkMcpHandler — SessionLink MCP 工具调用分派与每回合读取/扇出配额账本。
 */

import type { SessionMeta } from '@shared/types';
import {
  DEFAULT_SESSION_LINK_SETTINGS,
  SESSION_LINK_TOTAL_READ_CHARS,
  isSessionHiddenFromLinkCatalog,
  type SessionLinkCandidate,
  type SessionLinkDispatchAck,
  type SessionLinkDraftItem,
  type SessionLinkOutlineResponse,
} from '@shared/sessionLink';
import { scopeDefaultBudget, type SessionSliceOutput } from '@shared/sessionLinkSlice';
import type { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
import type { McpToolResult } from '../infra/mcpLoopback';
import {
  mcpTextResult,
  parseMcpSessionDispatchArgs,
  parseMcpSessionOutlineArgs,
  parseMcpSessionReadArgs,
  safeSessionLinkError,
} from './sessionLinkReturnHelpers';
import type { SessionLinkReadSliceRequest, SessionLinkSettingsPort } from './ports';

interface TurnQuotaLedger {
  generation: number;
  readUsed: number;
  fanoutUsed: number;
}

/** 维护每个会话当前回合的跨对话读取字符帽（40K）与扇出计数，防止并发竞态越界。 */
export class SessionLinkTurnQuotaTracker {
  private readonly turnQuotas: Map<string, TurnQuotaLedger>;
  private nextQuotaGen = 1;

  constructor(registry: SessionScopedRegistry) {
    this.turnQuotas = registry.createMap<string, TurnQuotaLedger>();
  }

  clear(sessionId: string): void {
    this.turnQuotas.delete(sessionId);
  }

  private getOrCreate(sessionId: string): TurnQuotaLedger {
    let ledger = this.turnQuotas.get(sessionId);
    if (!ledger) {
      ledger = { generation: this.nextQuotaGen++, readUsed: 0, fanoutUsed: 0 };
      this.turnQuotas.set(sessionId, ledger);
    }
    return ledger;
  }

  reserveRead(
    sessionId: string,
    desiredChars: number,
    minChars: number,
  ):
    | { ok: true; generation: number; reserved: number; remainingBefore: number }
    | { ok: false; used: number } {
    const ledger = this.getOrCreate(sessionId);
    const remaining = SESSION_LINK_TOTAL_READ_CHARS - ledger.readUsed;
    if (remaining < minChars) {
      return { ok: false, used: ledger.readUsed };
    }
    const reserved = Math.min(remaining, Math.max(minChars, desiredChars));
    ledger.readUsed += reserved;
    return { ok: true, generation: ledger.generation, reserved, remainingBefore: remaining };
  }

  settleRead(
    sessionId: string,
    reservation: { generation: number; reserved: number; remainingBefore: number },
    actualChars: number,
  ): void {
    const ledger = this.turnQuotas.get(sessionId);
    if (!ledger || ledger.generation !== reservation.generation) return;
    const consumed = Math.min(reservation.remainingBefore, Math.max(0, actualChars));
    ledger.readUsed = Math.max(0, ledger.readUsed - reservation.reserved + consumed);
  }

  reserveFanout(sessionId: string): { generation: number; fanoutBefore: number } {
    const ledger = this.getOrCreate(sessionId);
    const fanoutBefore = ledger.fanoutUsed;
    ledger.fanoutUsed += 1;
    return { generation: ledger.generation, fanoutBefore };
  }

  rollbackFanout(sessionId: string, generation: number): void {
    const ledger = this.turnQuotas.get(sessionId);
    if (!ledger || ledger.generation !== generation) return;
    ledger.fanoutUsed = Math.max(0, ledger.fanoutUsed - 1);
  }
}

export interface SessionLinkMcpToolHost {
  isStopped: () => boolean;
  ensureStoreLoaded: () => Promise<void>;
  settings: SessionLinkSettingsPort;
  metaOf: (sessionId: string) => SessionMeta | undefined;
  markSessionActiveForMcp: (sessionId: string) => void;
  quotas: SessionLinkTurnQuotaTracker;
  listCandidates: (req: {
    hostSessionId: string;
    query?: string;
    includeArchived?: boolean;
  }) => SessionLinkCandidate[];
  getOutline: (req: {
    hostSessionId: string;
    targetSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }) => Promise<SessionLinkOutlineResponse>;
  readSlice: (req: SessionLinkReadSliceRequest) => Promise<SessionSliceOutput>;
  executeDispatch: (input: {
    sourceSessionId: string;
    targetSessionId: string;
    rawPrompt: string;
    readLinks: SessionLinkDraftItem[];
    awaitReturn: boolean;
    via: 'mcp';
    lang: 'zh' | 'en';
    fanoutCount: number;
    isAutomated: true;
    dispatchReadBudget?: number;
  }) => Promise<SessionLinkDispatchAck>;
}

/** 处理 `cyberslots-sessions` MCP 工具调用并统一执行权限、配额与异常收口。 */
export async function handleSessionLinkMcpToolCall(
  host: SessionLinkMcpToolHost,
  sessionId: string,
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<McpToolResult> {
  try {
    if (host.isStopped()) {
      return mcpTextResult('SessionLink service is stopped.', true);
    }
    await host.ensureStoreLoaded();
    if (host.isStopped()) {
      return mcpTextResult('SessionLink service is stopped.', true);
    }
    const settings = host.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!settings.enabled || !settings.mcpToolsEnabled) {
      return mcpTextResult('SessionLink MCP tools are disabled in CyberSlots settings.', true);
    }
    const hostMeta = host.metaOf(sessionId);
    if (!hostMeta || hostMeta.archived || isSessionHiddenFromLinkCatalog(hostMeta)) {
      return mcpTextResult(`Caller session ineligible or not found: ${sessionId}`, true);
    }
    host.markSessionActiveForMcp(sessionId);

    switch (name) {
      case 'session_list': {
        const query = typeof rawArgs.query === 'string' ? rawArgs.query : undefined;
        const includeArchived = rawArgs.include_archived === true;
        const items = host.listCandidates({ hostSessionId: sessionId, query, includeArchived });
        return mcpTextResult({ sessions: items });
      }
      case 'session_outline': {
        const parsedOutline = parseMcpSessionOutlineArgs(rawArgs);
        if (!parsedOutline.ok) return mcpTextResult(parsedOutline.error, true);
        const readRes = host.quotas.reserveRead(sessionId, 6_000, 350);
        if (!readRes.ok) {
          return mcpTextResult(
            `Per-turn SessionLink read budget exhausted (${readRes.used}/${SESSION_LINK_TOTAL_READ_CHARS} chars used).`,
            true,
          );
        }
        let committed = false;
        try {
          const outline = await host.getOutline({
            hostSessionId: sessionId,
            targetSessionId: parsedOutline.targetId,
            offset: parsedOutline.offset,
            limit: parsedOutline.limit,
            charBudget: readRes.reserved,
          });
          const serialized = JSON.stringify(outline);
          host.quotas.settleRead(sessionId, readRes, serialized.length);
          committed = true;
          return mcpTextResult(outline);
        } finally {
          if (!committed) host.quotas.settleRead(sessionId, readRes, 0);
        }
      }
      case 'session_read': {
        const parsedRead = parseMcpSessionReadArgs(rawArgs, settings.defaultReadScope);
        if (!parsedRead.ok) return mcpTextResult(parsedRead.error, true);
        const { targetId, scope, turnIds, includeTools, reqBudget } = parsedRead;

        const readRes = host.quotas.reserveRead(sessionId, reqBudget ?? scopeDefaultBudget(scope), 800);
        if (!readRes.ok) {
          return mcpTextResult(
            `Per-turn SessionLink read budget exhausted (${readRes.used}/${SESSION_LINK_TOTAL_READ_CHARS} chars used).`,
            true,
          );
        }
        let committed = false;
        try {
          const slice = await host.readSlice({
            hostSessionId: sessionId,
            targetSessionId: targetId,
            scope,
            turnIds,
            includeTools,
            charBudget: readRes.reserved,
          });
          host.quotas.settleRead(sessionId, readRes, slice.text.length);
          committed = true;
          return mcpTextResult(slice.text);
        } finally {
          if (!committed) host.quotas.settleRead(sessionId, readRes, 0);
        }
      }
      case 'session_dispatch': {
        const parsedDispatch = parseMcpSessionDispatchArgs(
          rawArgs,
          settings.defaultReadScope,
          settings.defaultAwaitReturn,
        );
        if (!parsedDispatch.ok) {
          return mcpTextResult(parsedDispatch.error, true);
        }
        const { targetId, prompt, readLinks, awaitReturn } = parsedDispatch;
        // 先以 generation token 原子预占扇出与读取配额，防止跨 turn 异步竞态或 dispatch.read_session_ids 绕过 40K 总帽。
        const fanoutRes = host.quotas.reserveFanout(sessionId);
        let readRes: { generation: number; reserved: number; remainingBefore: number } | undefined;
        if (readLinks.length > 0) {
          const desiredRead = readLinks.length * scopeDefaultBudget(settings.defaultReadScope);
          const r = host.quotas.reserveRead(sessionId, desiredRead, 350);
          if (!r.ok) {
            host.quotas.rollbackFanout(sessionId, fanoutRes.generation);
            return mcpTextResult(
              `Per-turn SessionLink read budget exhausted (${r.used}/${SESSION_LINK_TOTAL_READ_CHARS} chars used).`,
              true,
            );
          }
          readRes = r;
        }
        let succeeded = false;
        try {
          const ack = await host.executeDispatch({
            sourceSessionId: sessionId,
            targetSessionId: targetId,
            rawPrompt: prompt,
            readLinks,
            awaitReturn,
            via: 'mcp',
            lang: host.settings.getLanguage(),
            fanoutCount: fanoutRes.fanoutBefore,
            isAutomated: true,
            ...(readRes ? { dispatchReadBudget: readRes.reserved } : {}),
          });
          if (!ack.ok) {
            return mcpTextResult(ack.error || `Dispatch blocked (${ack.blockedReason ?? 'unknown'})`, true);
          }
          succeeded = true;
          return mcpTextResult({
            dispatched: true,
            link_id: ack.linkId,
            target_session_id: ack.targetSessionId,
            queued: Boolean(ack.queued),
          });
        } finally {
          if (!succeeded) {
            host.quotas.rollbackFanout(sessionId, fanoutRes.generation);
            if (readRes) host.quotas.settleRead(sessionId, readRes, 0);
          }
        }
      }
      default:
        return mcpTextResult(`Unknown tool: ${name}`, true);
    }
  } catch (err) {
    return mcpTextResult(safeSessionLinkError(err), true);
  }
}
