/**
 * rpcSessionLinkRoutes — 手机端跨对话互读与委派（SessionLink）RPC 路由切片。
 *
 * 严格遵守 D12：全部动作收口经 `host.apps.sessionLink`，零直连 `src/main/sessionLink/`。
 */

import { promises as fsp } from 'node:fs';
import {
  computeWorkspaceScopeKey,
  deriveSessionLinkExecutionPlan,
  isSessionHiddenFromLinkCatalog,
  sanitizeSessionLinkDraftItems,
  validateRawSessionLinkDispatchRequest,
  type SessionLinkLoopAlert,
  type SessionLinkRecordView,
} from '@shared/sessionLink';
import { cutText } from '@shared/text';
import type { SessionMeta } from '@shared/types';
import type { SessionLinkAppService } from '../app/sessionLinkApp';
import { sessionAttachmentLimits } from './attachmentStore';
import { RemoteError } from './deviceRegistry';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import {
  MAX_SEND_TEXT_CHARS,
  ingestAttachments,
  ingestFileAttachments,
  ingestSelections,
  requireRemoteSession,
  str,
  type RpcCtx,
  type RpcDeps,
} from './rpcShared';

export interface RpcSessionLinkHost {
  apps: { sessionLink: SessionLinkAppService };
  deps?: RpcDeps;
  requireSession?: (sessionId: unknown) => { id: string };
}

function isHiddenSessionId(
  sessions: { metaOf?: (id: string) => SessionMeta | undefined; list?: () => SessionMeta[] } | undefined,
  sessionId: string | undefined,
): boolean {
  if (!sessions || !sessionId) return false;
  const meta =
    typeof sessions.metaOf === 'function'
      ? sessions.metaOf(sessionId)
      : sessions.list?.().find((m) => m.id === sessionId);
  return Boolean(meta && isSessionHiddenFromLinkCatalog(meta));
}

const MAX_REMOTE_SESSION_LINK_BYTES = 64 * 1024;
const MAX_REMOTE_ALERTS_BYTES = 16 * 1024;

function stripSingleRecordForRemote(r: SessionLinkRecordView): SessionLinkRecordView {
  const linkId = cutText(r.linkId, 64);
  const sourceSessionId = cutText(r.sourceSessionId, 64);
  const targetSessionId = cutText(r.targetSessionId, 64);
  const sourceTitle = cutText(r.sourceTitle || sourceSessionId, 80);
  const targetTitle = cutText(r.targetTitle || targetSessionId, 80);
  const rootSessionId = cutText(r.rootSessionId || sourceSessionId, 64);
  const copy: SessionLinkRecordView = {
    ...r,
    linkId,
    sourceSessionId,
    targetSessionId,
    sourceTitle,
    targetTitle,
    rootSessionId,
    ...(r.cancelReason ? { cancelReason: cutText(r.cancelReason, 64) } : {}),
  };
  delete copy.summary;
  delete copy.error;
  delete copy.clientNonce;
  delete copy.clientNonceKey;
  return copy;
}

function sanitizeRemoteAlert(a: SessionLinkLoopAlert): SessionLinkLoopAlert {
  return {
    ...a,
    id: cutText(a.id, 64),
    sessionId: cutText(a.sessionId, 64),
    ...(a.counterpartSessionId ? { counterpartSessionId: cutText(a.counterpartSessionId, 64) } : {}),
    message: cutText(a.message || a.reason, 200),
  };
}

function boundAlertsForRemote(alerts: readonly SessionLinkLoopAlert[]): SessionLinkLoopAlert[] {
  const compact = alerts.map(sanitizeRemoteAlert);
  const keepIndices = new Set<number>();
  let usedBytes = 2; // '[]'
  for (let i = compact.length - 1; i >= 0; i -= 1) {
    if (compact[i]!.resolved) continue;
    const bytes = Buffer.byteLength(JSON.stringify(compact[i]!), 'utf8') + 1;
    if (usedBytes + bytes > MAX_REMOTE_ALERTS_BYTES) continue;
    keepIndices.add(i);
    usedBytes += bytes;
  }
  for (let i = compact.length - 1; i >= 0; i -= 1) {
    if (keepIndices.has(i)) continue;
    const bytes = Buffer.byteLength(JSON.stringify(compact[i]!), 'utf8') + 1;
    if (usedBytes + bytes > MAX_REMOTE_ALERTS_BYTES) break;
    keepIndices.add(i);
    usedBytes += bytes;
  }
  return compact.filter((_a, idx) => keepIndices.has(idx));
}

/** 远程广播/快照投影剥离重字段并把 records + alerts 合算体积严格控在 64KiB 内，避免撑爆 128KiB 回放环。 */
export function stripSessionLinkPayloadsForRemote(
  records: readonly SessionLinkRecordView[],
  byteBudget = MAX_REMOTE_SESSION_LINK_BYTES,
): SessionLinkRecordView[] {
  const stripped = records.map(stripSingleRecordForRemote);
  if (byteBudget >= MAX_REMOTE_SESSION_LINK_BYTES && Buffer.byteLength(JSON.stringify(stripped), 'utf8') <= byteBudget) {
    return stripped;
  }
  const safeBudget = Math.max(0, byteBudget);
  const keepIndices = new Set<number>();
  let usedBytes = 2; // '[]'
  for (let i = stripped.length - 1; i >= 0; i -= 1) {
    const rec = stripped[i]!;
    const active =
      rec.status === 'pending' ||
      rec.status === 'running' ||
      (rec.status === 'completed' && rec.awaitReturn && !rec.returnedAt);
    if (!active) continue;
    const itemBytes = Buffer.byteLength(JSON.stringify(rec), 'utf8') + 1;
    if (usedBytes + itemBytes <= safeBudget) {
      keepIndices.add(i);
      usedBytes += itemBytes;
    }
  }
  for (let i = stripped.length - 1; i >= 0; i -= 1) {
    if (keepIndices.has(i)) continue;
    const itemBytes = Buffer.byteLength(JSON.stringify(stripped[i]!), 'utf8') + 1;
    if (usedBytes + itemBytes > safeBudget) continue;
    keepIndices.add(i);
    usedBytes += itemBytes;
  }
  return stripped.filter((_r, idx) => keepIndices.has(idx));
}

export function filterVisibleSessionLinkState(
  sessions: { metaOf?: (id: string) => SessionMeta | undefined; list?: () => SessionMeta[] } | undefined,
  records: readonly SessionLinkRecordView[],
  alerts: readonly SessionLinkLoopAlert[],
): { records: SessionLinkRecordView[]; alerts: SessionLinkLoopAlert[] } {
  const visibleRecords = records.filter(
    (r) => !isHiddenSessionId(sessions, r.sourceSessionId) && !isHiddenSessionId(sessions, r.targetSessionId),
  );
  const visibleAlerts = alerts.filter(
    (a) => !isHiddenSessionId(sessions, a.sessionId) && !isHiddenSessionId(sessions, a.counterpartSessionId),
  );
  const boundedAlerts = boundAlertsForRemote(visibleAlerts);
  const alertsBytes = Buffer.byteLength(JSON.stringify(boundedAlerts), 'utf8');
  const recordsBudget = Math.max(512, MAX_REMOTE_SESSION_LINK_BYTES - alertsBytes - 256);
  return {
    records: stripSessionLinkPayloadsForRemote(visibleRecords, recordsBudget),
    alerts: boundedAlerts,
  };
}

function requireHost(host: RpcSessionLinkHost, rawId: unknown): SessionMeta {
  if (host.deps?.sessions) return requireRemoteSession(host.deps.sessions, rawId);
  if (host.requireSession) return host.requireSession(rawId) as SessionMeta;
  throw new RemoteError(-32602, 'invalid_params: hostSessionId');
}

function requireReadTarget(host: RpcSessionLinkHost, rawId: unknown): { id: string } {
  const sessions = host.deps?.sessions;
  if (sessions) {
    if (typeof rawId !== 'string' || !rawId.trim()) throw new RemoteError(-32602, 'invalid_params');
    const meta = sessions.list().find((s) => s.id === rawId.trim());
    if (!meta || isSessionHiddenFromLinkCatalog(meta)) {
      throw new RemoteError(4004, 'session not found');
    }
    return meta;
  }
  if (host.requireSession) return host.requireSession(rawId);
  throw new RemoteError(-32602, 'invalid_params: targetSessionId');
}

export function createSessionLinkRoutes(getHost: () => RpcSessionLinkHost): RpcRouteTable {
  return defineRpcRoutes({
    'sessionLink.listCandidates': (params) => {
      const host = getHost();
      const meta = requireHost(host, params.hostSessionId ?? params.sessionId);
      const query = typeof params.query === 'string' ? cutText(params.query, 120) : undefined;
      const includeArchived = params.includeArchived === true;
      return {
        items: host.apps.sessionLink.listCandidates({
          hostSessionId: meta.id,
          query,
          includeArchived,
        }),
      };
    },
    'sessionLink.outline': async (params) => {
      const host = getHost();
      const hostMeta = requireHost(host, params.hostSessionId ?? params.sessionId);
      const target = requireReadTarget(host, params.targetSessionId);
      const offset =
        typeof params.offset === 'number' && Number.isInteger(params.offset) && params.offset >= 0
          ? params.offset
          : undefined;
      const limit =
        typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit > 0
          ? Math.min(50, params.limit)
          : undefined;
      return host.apps.sessionLink.getOutline({
        hostSessionId: hostMeta.id,
        targetSessionId: target.id,
        offset,
        limit,
      });
    },
    'sessionLink.sourceOutline': async (params) => {
      const host = getHost();
      const hostMeta = requireHost(host, params.hostSessionId ?? params.sessionId);
      const offset =
        typeof params.offset === 'number' && Number.isInteger(params.offset) && params.offset >= 0
          ? params.offset
          : undefined;
      const limit =
        typeof params.limit === 'number' && Number.isInteger(params.limit) && params.limit > 0
          ? Math.min(50, params.limit)
          : undefined;
      return host.apps.sessionLink.getSourceOutline({
        hostSessionId: hostMeta.id,
        offset,
        limit,
      });
    },
    'sessionLink.submit': async (params) => {
      const host = getHost();
      const meta = requireHost(host, params.hostSessionId ?? params.sessionId);
      const rawText = params.text === undefined ? '' : params.text;
      if (typeof rawText !== 'string' || rawText.length > MAX_SEND_TEXT_CHARS) {
        throw new RemoteError(-32602, 'invalid_params: text exceeds MAX_SEND_TEXT_CHARS');
      }
      const text = rawText;
      const rawCheck = validateRawSessionLinkDispatchRequest(
        params.links,
        host.deps?.sessions ? (id) => host.deps!.sessions.metaOf(id) : undefined,
        (t) => isSessionHiddenFromLinkCatalog(t as SessionMeta),
      );
      if (!rawCheck.ok) {
        throw new RemoteError(-32602, `invalid_params: ${rawCheck.error}`);
      }
      const hasRawDispatch =
        Array.isArray(params.links) &&
        params.links.some((r) => Boolean(r && typeof r === 'object' && (r as { mode?: unknown }).mode === 'dispatch'));
      const defaultScope = host.apps.sessionLink.getState().settings.defaultReadScope;
      const links = sanitizeSessionLinkDraftItems(params.links, defaultScope) ?? [];
      if (links.length === 0 || (hasRawDispatch && !links.some((l) => l.mode === 'dispatch'))) {
        throw new RemoteError(-32602, 'invalid_params: links');
      }
      const deps = host.deps;
      const plan = deriveSessionLinkExecutionPlan(links);
      const dispatchTargetId = plan.hasDispatch ? plan.dispatchTarget?.targetSessionId : undefined;
      const dispatchTargetMeta = dispatchTargetId && deps ? deps.sessions.metaOf(dispatchTargetId) : undefined;
      const hasAttachmentPayload =
        (Array.isArray(params.attachments) && params.attachments.length > 0) ||
        (Array.isArray(params.fileAttachments) && params.fileAttachments.length > 0) ||
        (Array.isArray(params.selections) && params.selections.length > 0);
      if (dispatchTargetId && deps && !dispatchTargetMeta) {
        if (hasAttachmentPayload) {
          throw new RemoteError(-32602, 'invalid_params: target session not found');
        }
      }
      if (
        dispatchTargetMeta &&
        hasAttachmentPayload &&
        computeWorkspaceScopeKey(meta) !== computeWorkspaceScopeKey(dispatchTargetMeta)
      ) {
        return {
          ok: false,
          mode: 'dispatch',
          error: 'Cross-workspace dispatch cannot forward attachments or workspace code selections',
        };
      }
      const attOwnerMeta = dispatchTargetMeta ?? meta;
      const allowedPathMetas = dispatchTargetMeta ? [meta, dispatchTargetMeta] : [meta];
      const fileRefPaths = deps ? ingestFileAttachments(deps, allowedPathMetas, params.fileAttachments) : [];
      const selections = deps ? ingestSelections(deps, params.selections, allowedPathMetas) : [];
      const clientNonce =
        typeof params.clientNonce === 'string' && params.clientNonce.trim()
          ? cutText(params.clientNonce.trim(), 64)
          : undefined;
      const stateBefore = host.apps.sessionLink.getState();
      if (!stateBefore.settings.enabled) {
        return {
          ok: false,
          mode: 'dispatch',
          error: 'SessionLink is disabled in settings',
        };
      }
      if (clientNonce) {
        const replayed = await host.apps.sessionLink.peekNonceReplay?.(meta.id, clientNonce);
        if (replayed) return replayed;
      }
      const preExistingLinkIds = new Set(stateBefore.records.map((r) => r.linkId));
      const uploadedPaths =
        deps && params.attachments
          ? await ingestAttachments(deps, attOwnerMeta.id, params.attachments, sessionAttachmentLimits(attOwnerMeta.engine))
          : [];
      const cleanupUploaded = async (): Promise<void> => {
        if (uploadedPaths.length === 0) return;
        await Promise.allSettled(uploadedPaths.map((p) => fsp.unlink(p).catch(() => undefined)));
      };
      const attachmentPaths = [...uploadedPaths, ...fileRefPaths];
      const effort =
        typeof params.effort === 'string' && params.effort.trim()
          ? cutText(params.effort.trim(), 32)
          : undefined;
      try {
        const ack = await host.apps.sessionLink.submit({
          hostSessionId: meta.id,
          text,
          ...(attachmentPaths.length ? { attachments: attachmentPaths } : {}),
          ...(selections.length ? { selections } : {}),
          links,
          displayText: text,
          ...(effort ? { effort } : {}),
          ...(clientNonce ? { clientNonce } : {}),
        });
        const isInFlightReplay = Boolean(ack.ok && ack.linkId && preExistingLinkIds.has(ack.linkId));
        if (!ack.ok || isInFlightReplay) {
          await cleanupUploaded();
        }
        return ack;
      } catch (err) {
        await cleanupUploaded();
        throw err;
      }
    },
    'sessionLink.state': (_params, ctx?: RpcCtx) => {
      const host = getHost();
      ctx?.stampSync?.('sessionLinks', '*', true);
      const state = host.apps.sessionLink.getState();
      const filtered = filterVisibleSessionLinkState(host.deps?.sessions, state.records, state.alerts);
      return {
        ...state,
        records: filtered.records,
        alerts: filtered.alerts,
      };
    },
    'sessionLink.cancel': async (params) => {
      const host = getHost();
      const linkId = str(params.linkId, 'linkId', 64);
      const ok = await host.apps.sessionLink.cancel(linkId);
      return { ok };
    },
    'sessionLink.dismissAlerts': (params) => {
      const host = getHost();
      const sid =
        typeof params.sessionId === 'string' && params.sessionId.trim()
          ? cutText(params.sessionId.trim(), 64)
          : undefined;
      host.apps.sessionLink.dismissAlerts(sid);
      return { ok: true };
    },
  });
}
