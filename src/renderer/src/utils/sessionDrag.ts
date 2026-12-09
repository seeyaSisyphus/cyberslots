/**
 * sessionDrag — 桌面端对话节点（侧栏会话行 / 总控台卡片手柄）跨对话拖拽传输与幽灵预览工具。
 *
 * 严格与文件树拖拽（`TREE_NODE_MIME = 'application/x-cyberslots-tree'`）互斥隔离：
 * 使用独立 MIME `SESSION_NODE_MIME = 'application/x-cyberslots-session'`，避免触发附件落盘管线。
 */

import type { DragEvent as ReactDragEvent } from 'react';
import {
  computeWorkspaceScopeKey,
  createSessionLinkDraftId,
  isEligibleSessionLinkTarget,
  isSessionHiddenFromLinkCatalog,
  sanitizeSessionLinkDraftItem,
  type SessionLinkDefaultReadScope,
  type SessionLinkDraftItem,
  type SessionLinkMode,
  type WorkspaceScopeMeta,
} from '@shared/sessionLink';
import type { EngineId, SessionMeta } from '@shared/types';
import { truncateOneLine } from '@shared/text';

export const SESSION_NODE_MIME = 'application/x-cyberslots-session';

export interface SessionDragPayload {
  sessionId: string;
  title: string;
  engine: EngineId;
  kind?: 'chat' | 'project' | 'workspace';
  workspaceKey: string;
  archived?: boolean;
  sourceHost: 'sidebar' | 'mission-card';
}

export interface ActiveSessionDragSnapshot {
  sessionId: string;
  archived: boolean;
  workspaceKey: string;
  hidden: boolean;
}

let activeSessionDragSnapshot: ActiveSessionDragSnapshot | null = null;
let dragEndListenerAttached = false;

export function getActiveSessionDrag(): ActiveSessionDragSnapshot | null {
  return activeSessionDragSnapshot;
}

export function isActiveSessionDragAllowed(
  active: ActiveSessionDragSnapshot | null,
  hostSessionId: string,
  hostMeta: WorkspaceScopeMeta | undefined,
  allowCrossWorkspace: boolean,
): boolean {
  if (!active) return true;
  if (active.sessionId === hostSessionId || active.hidden) return false;
  if (!allowCrossWorkspace && hostMeta && active.workspaceKey !== computeWorkspaceScopeKey(hostMeta)) {
    return false;
  }
  return true;
}

export function clearActiveSessionDrag(): void {
  activeSessionDragSnapshot = null;
}

export function isSessionDragTransfer(dt: DataTransfer | null | undefined): boolean {
  if (!dt?.types) return false;
  return Array.from(dt.types).includes(SESSION_NODE_MIME);
}

export function buildSessionDragPayload(
  meta: SessionMeta,
  title: string,
  sourceHost: 'sidebar' | 'mission-card',
): SessionDragPayload {
  return {
    sessionId: meta.id,
    title: truncateOneLine(title || meta.title || meta.id, 120) || meta.id,
    engine: meta.engine,
    kind: meta.chatMode === 'work' ? (meta.workspaceId ? 'workspace' : 'project') : 'chat',
    workspaceKey: computeWorkspaceScopeKey(meta),
    ...(meta.archived ? { archived: true } : {}),
    sourceHost,
  };
}

export function serializeSessionDragPayload(payload: SessionDragPayload): string {
  return JSON.stringify(payload);
}

export function parseSessionDragPayload(dt: DataTransfer | null | undefined): SessionDragPayload | null {
  if (!dt) return null;
  let raw = '';
  try {
    raw = dt.getData(SESSION_NODE_MIME);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SessionDragPayload>;
    if (typeof parsed.sessionId !== 'string' || !parsed.sessionId.trim()) return null;
    if (typeof parsed.engine !== 'string' || !parsed.engine.trim()) return null;
    return {
      sessionId: parsed.sessionId.trim(),
      title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : parsed.sessionId.trim(),
      engine: parsed.engine.trim() as EngineId,
      kind: parsed.kind === 'workspace' || parsed.kind === 'project' ? parsed.kind : 'chat',
      workspaceKey: typeof parsed.workspaceKey === 'string' ? parsed.workspaceKey : 'chat:default',
      archived: parsed.archived === true,
      sourceHost: parsed.sourceHost === 'mission-card' ? 'mission-card' : 'sidebar',
    };
  } catch {
    return null;
  }
}

/** 写入自定义拖拽协议数据并挂载 `.fs-drag-ghost` 胶囊拖影。 */
export function startSessionNodeDrag(
  e: ReactDragEvent<HTMLElement>,
  meta: SessionMeta,
  displayTitle: string,
  sourceHost: 'sidebar' | 'mission-card',
): void {
  const payload = buildSessionDragPayload(meta, displayTitle, sourceHost);
  activeSessionDragSnapshot = {
    sessionId: payload.sessionId,
    archived: Boolean(payload.archived),
    workspaceKey: payload.workspaceKey,
    hidden: isSessionHiddenFromLinkCatalog(meta),
  };
  if (typeof window !== 'undefined' && !dragEndListenerAttached) {
    dragEndListenerAttached = true;
    window.addEventListener('dragend', () => {
      activeSessionDragSnapshot = null;
    });
  }
  e.dataTransfer.setData(SESSION_NODE_MIME, serializeSessionDragPayload(payload));
  // 不写 text/plain 或 text/uri-list，避免外部应用或普通文本输入域误接收粘贴文本。
  e.dataTransfer.effectAllowed = 'copyLink';

  if (typeof document !== 'undefined' && typeof e.dataTransfer.setDragImage === 'function') {
    const ghost = document.createElement('div');
    ghost.className = 'fs-drag-ghost';
    const dot = document.createElement('span');
    dot.textContent = '🔗';
    dot.style.fontSize = '11px';
    const label = document.createElement('span');
    label.className = 'truncate text-[12px] font-medium';
    label.textContent = payload.title;
    ghost.append(dot, label);
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 12, 14);
    const cleanup = (): void => ghost.remove();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(cleanup);
    } else {
      setTimeout(cleanup, 0);
    }
  }
}

export type DroppedSessionLinkResult =
  | { ok: true; item: SessionLinkDraftItem }
  | { ok: false; reason: 'self' | 'hidden' | 'cross_workspace' | 'archived_dispatch' | 'invalid' };

/** 统一校验拖放目标资格（同源对齐粘贴/MCP 判据：隐藏会话拦截 + 跨工作区开关 + 归档降级）。 */
export function resolveDroppedSessionLinkDraft(
  payload: SessionDragPayload,
  hostMeta: WorkspaceScopeMeta | undefined,
  mode: SessionLinkMode,
  defaults: {
    defaultReadScope: SessionLinkDefaultReadScope;
    defaultAwaitReturn: boolean;
    defaultDispatchIncludeSourceContext?: boolean;
    defaultDispatchSourceScope?: SessionLinkDefaultReadScope;
    allowCrossWorkspace: boolean;
    targetMeta?: SessionMeta;
  },
): DroppedSessionLinkResult {
  const hostId = (hostMeta as { id?: string } | undefined)?.id ?? '';
  if (hostId && payload.sessionId === hostId) return { ok: false, reason: 'self' };
  if (defaults.targetMeta && isSessionHiddenFromLinkCatalog(defaults.targetMeta)) {
    return { ok: false, reason: 'hidden' };
  }
  const targetArchived = defaults.targetMeta?.archived ?? Boolean(payload.archived);
  const hostWs = hostMeta ? computeWorkspaceScopeKey(hostMeta) : '';
  const targetWs = defaults.targetMeta ? computeWorkspaceScopeKey(defaults.targetMeta) : payload.workspaceKey;
  if (mode === 'dispatch' && targetArchived) return { ok: false, reason: 'archived_dispatch' };
  const elig = isEligibleSessionLinkTarget({
    targetSessionId: payload.sessionId,
    hostSessionId: hostId,
    targetWorkspaceKey: targetWs,
    hostWorkspaceKey: hostWs,
    allowCrossWorkspace: defaults.allowCrossWorkspace,
    mode,
    archived: targetArchived,
  });
  if (!elig.ok) {
    return {
      ok: false,
      reason: elig.reason === 'cross_workspace_blocked' ? 'cross_workspace' : 'invalid',
    };
  }
  const item = payloadToSessionLinkDraft(
    {
      ...payload,
      ...(defaults.targetMeta ? { title: defaults.targetMeta.title || payload.title, archived: defaults.targetMeta.archived } : {}),
      workspaceKey: targetWs,
    },
    hostMeta,
    mode,
    defaults,
  );
  return item ? { ok: true, item } : { ok: false, reason: 'invalid' };
}

export function payloadToSessionLinkDraft(
  payload: SessionDragPayload,
  hostMeta: WorkspaceScopeMeta | undefined,
  mode: SessionLinkMode,
  defaults: {
    defaultReadScope: SessionLinkDefaultReadScope;
    defaultAwaitReturn: boolean;
    defaultDispatchIncludeSourceContext?: boolean;
    defaultDispatchSourceScope?: SessionLinkDefaultReadScope;
  },
): SessionLinkDraftItem | null {
  const effectiveMode: SessionLinkMode = mode === 'dispatch' && payload.archived ? 'read' : mode;
  const hostWorkspaceKey = hostMeta ? computeWorkspaceScopeKey(hostMeta) : '';
  const item = sanitizeSessionLinkDraftItem(
    {
      id: createSessionLinkDraftId(payload.sessionId),
      targetSessionId: payload.sessionId,
      targetTitle: payload.title,
      targetEngine: payload.engine,
      targetKind: payload.kind ?? 'chat',
      mode: effectiveMode,
      readScope:
        effectiveMode === 'dispatch'
          ? (defaults.defaultDispatchSourceScope ?? 'last_turn')
          : defaults.defaultReadScope,
      ...(effectiveMode === 'dispatch'
        ? {
            awaitReturn: defaults.defaultAwaitReturn,
            ...(defaults.defaultDispatchIncludeSourceContext ? { includeSourceContext: true } : {}),
          }
        : {}),
      crossWorkspace: Boolean(hostWorkspaceKey && hostWorkspaceKey !== payload.workspaceKey),
      ...(payload.archived ? { archived: true } : {}),
    },
    defaults.defaultReadScope,
  );
  return item ?? null;
}

export interface ZoomHandoverDraftStore {
  getState: () => {
    drafts: Record<string, string | undefined>;
    draftSegments: Record<string, unknown>;
  };
  setState: (
    updater: (s: {
      drafts: Record<string, string | undefined>;
      draftSegments: Record<string, unknown>;
    }) => {
      drafts?: Record<string, string | undefined>;
      draftSegments?: Record<string, unknown>;
    },
  ) => void;
}

/**
 * 看板卡片内条展开到 QuickZoom 时，把卡条上未发送文本无损并入目标会话草稿（保留既有草稿文本并清除陈旧 segments 让 Composer 按最新草稿 + sessionLinks 重建）。
 */
export function applySessionLinkZoomHandover(
  sessionId: string,
  draftText: string,
  store: ZoomHandoverDraftStore,
): void {
  if (!sessionId || !draftText) return;
  const existing = store.getState().drafts[sessionId] ?? '';
  const nextText = existing
    ? existing.trimEnd().endsWith(draftText.trim())
      ? existing
      : `${existing.replace(/\s+$/, '')} ${draftText}`
    : draftText;
  store.setState((s) => ({
    drafts: { ...s.drafts, [sessionId]: nextText },
    draftSegments: { ...s.draftSegments, [sessionId]: undefined },
  }));
}

export function resolvePastedSessionLinkDraft(opts: {
  hostSessionId: string;
  hostMeta?: WorkspaceScopeMeta;
  targetMeta?: SessionMeta;
  pasted: { id: string; targetSessionId: string; targetTitle: string; mode: SessionLinkMode };
  currentDrafts: readonly SessionLinkDraftItem[];
  settings: {
    enabled: boolean;
    allowCrossWorkspace: boolean;
    defaultReadScope: SessionLinkDefaultReadScope;
    defaultAwaitReturn: boolean;
    defaultDispatchIncludeSourceContext?: boolean;
    defaultDispatchSourceScope?: SessionLinkDefaultReadScope;
  };
}): { candidate: SessionLinkDraftItem; replacedIds: string[] } | null {
  const { hostSessionId, hostMeta, targetMeta, pasted, currentDrafts, settings } = opts;
  if (!settings.enabled || !targetMeta || targetMeta.id === hostSessionId || isSessionHiddenFromLinkCatalog(targetMeta)) {
    return null;
  }
  const hostWs = hostMeta ? computeWorkspaceScopeKey(hostMeta) : '';
  const targetWs = computeWorkspaceScopeKey(targetMeta);
  const nextMode: SessionLinkMode = targetMeta.archived ? 'read' : pasted.mode;
  const elig = isEligibleSessionLinkTarget({
    targetSessionId: targetMeta.id,
    hostSessionId,
    targetWorkspaceKey: targetWs,
    hostWorkspaceKey: hostWs,
    allowCrossWorkspace: settings.allowCrossWorkspace,
    mode: nextMode,
    archived: targetMeta.archived,
  });
  if (!elig.ok) return null;
  const prevSame = currentDrafts.find((d) => d.targetSessionId === targetMeta.id && d.mode === nextMode);
  const id = prevSame?.id ?? createSessionLinkDraftId(targetMeta.id);
  const defaultScopeForMode =
    nextMode === 'dispatch'
      ? (settings.defaultDispatchSourceScope ?? 'last_turn')
      : settings.defaultReadScope;
  const candidate = sanitizeSessionLinkDraftItem(
    {
      id,
      targetSessionId: targetMeta.id,
      targetTitle: targetMeta.title || pasted.targetTitle || targetMeta.id,
      targetEngine: targetMeta.engine,
      mode: nextMode,
      readScope: prevSame?.readScope ?? defaultScopeForMode,
      ...(nextMode === 'dispatch'
        ? {
            awaitReturn: prevSame?.awaitReturn ?? settings.defaultAwaitReturn,
            ...(prevSame?.includeSourceContext ?? settings.defaultDispatchIncludeSourceContext
              ? { includeSourceContext: true }
              : {}),
          }
        : {}),
      crossWorkspace: elig.crossWorkspace,
      ...(targetMeta.archived ? { archived: true } : {}),
    },
    settings.defaultReadScope,
  );
  if (!candidate) return null;
  const replacedIds = currentDrafts
    .filter((d) => d.id === id || (nextMode === 'dispatch' ? d.mode === 'dispatch' || d.targetSessionId === targetMeta.id : false))
    .map((d) => d.id);
  return { candidate, replacedIds };
}
