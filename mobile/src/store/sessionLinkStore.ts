import { create } from 'zustand';

import {
  DEFAULT_SESSION_LINK_SETTINGS,
  MAX_SESSION_LINK_READ_TARGETS,
  SESSION_LINK_MIN_PROTOCOL_VERSION,
  SESSION_LINK_PROTOCOL_VERSION,
  applySessionLinkDraftUpdateWithOutcome,
  pruneTargetFromSessionLinkDrafts,
  sanitizeSessionLinkDraftItems,
  type SessionLinkDraftItem,
  type SessionLinkLoopAlert,
  type SessionLinkRecordView,
  type SessionLinkSettings,
  type SessionLinkUiStateSnapshot,
} from '@shared/sessionLink';
import { readRpcSync } from '../rpc/client';
import { remoteSyncGate } from './syncRequestGate';

export interface MobileSessionLinkRpcClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

let boundRpcClient: MobileSessionLinkRpcClient | null = null;

/** 由 `remoteStore` 初始化时注入唯一 RpcClient，避免与 store 事件模块产生循环依赖。 */
export function bindMobileSessionLinkRpc(rpc: MobileSessionLinkRpcClient): void {
  boundRpcClient = rpc;
}

const EMPTY_LINKS: SessionLinkDraftItem[] = [];

export interface MobileSessionLinkStoreState {
  protocolVersion: number;
  hostSupported: boolean;
  sourceContextSupported: boolean;
  settings: SessionLinkSettings;
  records: SessionLinkRecordView[];
  alerts: SessionLinkLoopAlert[];
  drafts: Record<string, SessionLinkDraftItem[] | undefined>;
  linkNonces: Record<string, { fingerprint: string; nonce: string }>;
  hydrated: boolean;
  syncHostCapabilities: (protocolVersion: number | undefined, settings?: SessionLinkSettings) => void;
  syncSnapshot: (snap: SessionLinkUiStateSnapshot) => void;
  syncRuntimeState: (records: SessionLinkRecordView[], alerts: SessionLinkLoopAlert[]) => void;
  resetHostState: () => void;
  hydrate: () => Promise<void>;
  getDraftLinks: (sessionId: string) => SessionLinkDraftItem[];
  setDraftLinks: (sessionId: string, links: readonly SessionLinkDraftItem[] | undefined) => void;
  upsertDraftLink: (sessionId: string, item: SessionLinkDraftItem) => boolean;
  updateDraftLink: (sessionId: string, linkId: string, patch: Partial<SessionLinkDraftItem>) => boolean;
  removeDraftLink: (sessionId: string, linkId: string) => void;
  clearDraftLinks: (sessionId: string) => void;
  pruneTargetDraftLinks: (targetSessionId: string) => void;
  resolveLinkNonce: (sessionId: string, fingerprint: string) => string;
  clearLinkNonce: (sessionId: string) => void;
  cancelLink: (linkId: string) => Promise<boolean>;
  dismissAlerts: (sessionId?: string) => Promise<boolean>;
}

export const useMobileSessionLinkStore = create<MobileSessionLinkStoreState>((set, get) => ({
  protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
  hostSupported: false,
  sourceContextSupported: false,
  settings: DEFAULT_SESSION_LINK_SETTINGS,
  records: [],
  alerts: [],
  drafts: {},
  linkNonces: {},
  hydrated: false,

  syncHostCapabilities: (protocolVersion, settings) => {
    const proto = typeof protocolVersion === 'number' && Number.isInteger(protocolVersion) ? protocolVersion : 0;
    set((s) => ({
      protocolVersion: proto,
      hostSupported: proto >= SESSION_LINK_MIN_PROTOCOL_VERSION,
      sourceContextSupported: proto >= SESSION_LINK_PROTOCOL_VERSION,
      settings: settings ?? s.settings,
    }));
  },

  syncSnapshot: (snap) => {
    set({
      protocolVersion: snap.protocolVersion,
      hostSupported: snap.protocolVersion >= SESSION_LINK_MIN_PROTOCOL_VERSION,
      sourceContextSupported: snap.protocolVersion >= SESSION_LINK_PROTOCOL_VERSION,
      settings: snap.settings,
      records: snap.records,
      alerts: snap.alerts,
      hydrated: true,
    });
  },

  syncRuntimeState: (records, alerts) => {
    set({ records, alerts, hydrated: true });
  },

  resetHostState: () => {
    set({
      hostSupported: false,
      sourceContextSupported: false,
      records: [],
      alerts: [],
      linkNonces: {},
      hydrated: false,
    });
  },

  hydrate: async () => {
    if (!get().hostSupported || !boundRpcClient) return;
    const token = remoteSyncGate.beginPull('sessionLinks');
    try {
      const req = boundRpcClient.call<SessionLinkUiStateSnapshot>('sessionLink.state', {}, 15_000);
      const snap = await req;
      const sync = readRpcSync(req);
      if (snap && Array.isArray(snap.records) && Array.isArray(snap.alerts)) {
        if (!remoteSyncGate.acceptScalarPull(token, sync).accept) return;
        get().syncSnapshot(snap);
      } else {
        remoteSyncGate.abortPull(token);
      }
    } catch {
      remoteSyncGate.abortPull(token);
      // 旧桌面或网络抖动期间静默等待下一次推送/刷新。
    }
  },

  getDraftLinks: (sessionId) => get().drafts[sessionId] ?? EMPTY_LINKS,

  setDraftLinks: (sessionId, links) => {
    if (!sessionId) return;
    const defaultScope = get().settings.defaultReadScope;
    const next = sanitizeSessionLinkDraftItems(links, defaultScope);
    set((s) => {
      const prev = s.drafts[sessionId];
      if (!next?.length && !prev?.length) return s;
      const drafts = { ...s.drafts };
      if (next?.length) drafts[sessionId] = next;
      else delete drafts[sessionId];
      return { drafts };
    });
  },

  upsertDraftLink: (sessionId, item) => {
    if (!sessionId) return false;
    const defaultScope = get().settings.defaultReadScope;
    const cur = get().drafts[sessionId] ?? [];
    let filtered = cur.filter((x) => x.id !== item.id);
    if (item.mode === 'dispatch') {
      if (item.archived) return false;
      filtered = filtered.filter((x) => x.mode !== 'dispatch' && x.targetSessionId !== item.targetSessionId);
      filtered.push(item);
    } else {
      const existingSameTarget = filtered.some(
        (x) => x.targetSessionId === item.targetSessionId && x.mode === 'read',
      );
      const currentReadCount = filtered.filter((x) => x.mode === 'read').length;
      if (!existingSameTarget && currentReadCount >= MAX_SESSION_LINK_READ_TARGETS) {
        return false;
      }
      filtered = filtered.filter((x) => x.targetSessionId !== item.targetSessionId || x.mode !== 'read');
      filtered.unshift(item);
    }
    const normalized = sanitizeSessionLinkDraftItems(filtered, defaultScope);
    set((s) => {
      const drafts = { ...s.drafts };
      if (normalized?.length) drafts[sessionId] = normalized;
      else delete drafts[sessionId];
      return { drafts };
    });
    return true;
  },

  updateDraftLink: (sessionId, linkId, patch) => {
    if (!sessionId || !linkId) return false;
    const {
      defaultReadScope,
      defaultAwaitReturn,
      defaultDispatchIncludeSourceContext,
      defaultDispatchSourceScope,
    } = get().settings;
    const cur = get().drafts[sessionId] ?? [];
    if (!cur.some((x) => x.id === linkId)) return false;
    const { next, rejectedReadCap } = applySessionLinkDraftUpdateWithOutcome(
      cur,
      linkId,
      patch,
      defaultReadScope,
      defaultAwaitReturn,
      defaultDispatchIncludeSourceContext,
      defaultDispatchSourceScope,
    );
    if (rejectedReadCap) return false;
    set((s) => {
      const drafts = { ...s.drafts };
      if (next?.length) drafts[sessionId] = next;
      else delete drafts[sessionId];
      return { drafts };
    });
    return true;
  },

  removeDraftLink: (sessionId, linkId) => {
    if (!sessionId || !linkId) return;
    const defaultScope = get().settings.defaultReadScope;
    set((s) => {
      const cur = s.drafts[sessionId] ?? [];
      const normalized = sanitizeSessionLinkDraftItems(
        cur.filter((x) => x.id !== linkId),
        defaultScope,
      );
      const drafts = { ...s.drafts };
      if (normalized?.length) drafts[sessionId] = normalized;
      else delete drafts[sessionId];
      return { drafts };
    });
  },

  clearDraftLinks: (sessionId) => {
    if (!sessionId) return;
    set((s) => {
      if (!s.drafts[sessionId]) return s;
      const drafts = { ...s.drafts };
      delete drafts[sessionId];
      return { drafts };
    });
  },

  pruneTargetDraftLinks: (targetSessionId) => {
    if (!targetSessionId) return;
    const defaultScope = get().settings.defaultReadScope;
    set((s) => {
      const drafts = pruneTargetFromSessionLinkDrafts(s.drafts, targetSessionId, defaultScope);
      const linkNonces = { ...s.linkNonces };
      delete linkNonces[targetSessionId];
      return { drafts, linkNonces };
    });
  },

  resolveLinkNonce: (sessionId, fingerprint) => {
    const existing = get().linkNonces[sessionId];
    if (existing && existing.fingerprint === fingerprint) return existing.nonce;
    const nonce =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    set((s) => ({
      linkNonces: { ...s.linkNonces, [sessionId]: { fingerprint, nonce } },
    }));
    return nonce;
  },

  clearLinkNonce: (sessionId) => {
    set((s) => {
      if (!(sessionId in s.linkNonces)) return s;
      const linkNonces = { ...s.linkNonces };
      delete linkNonces[sessionId];
      return { linkNonces };
    });
  },

  cancelLink: async (linkId) => {
    if (!boundRpcClient) return false;
    try {
      const res = await boundRpcClient.call<{ ok?: boolean }>('sessionLink.cancel', { linkId }, 15_000);
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  },

  dismissAlerts: async (sessionId) => {
    if (!boundRpcClient) return false;
    try {
      await boundRpcClient.call('sessionLink.dismissAlerts', sessionId ? { sessionId } : {}, 15_000);
      return true;
    } catch {
      return false;
    }
  },
}));
