import { create } from 'zustand';

import {
  DEFAULT_SESSION_LINK_SETTINGS,
  MAX_SESSION_LINK_READ_TARGETS,
  SESSION_LINK_PROTOCOL_VERSION,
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
  settings: SessionLinkSettings;
  records: SessionLinkRecordView[];
  alerts: SessionLinkLoopAlert[];
  drafts: Record<string, SessionLinkDraftItem[] | undefined>;
  hydrated: boolean;
  syncHostCapabilities: (protocolVersion: number | undefined, settings?: SessionLinkSettings) => void;
  syncSnapshot: (snap: SessionLinkUiStateSnapshot) => void;
  syncRuntimeState: (records: SessionLinkRecordView[], alerts: SessionLinkLoopAlert[]) => void;
  resetHostState: () => void;
  hydrate: () => Promise<void>;
  getDraftLinks: (sessionId: string) => SessionLinkDraftItem[];
  setDraftLinks: (sessionId: string, links: readonly SessionLinkDraftItem[] | undefined) => void;
  upsertDraftLink: (sessionId: string, item: SessionLinkDraftItem) => boolean;
  updateDraftLink: (sessionId: string, linkId: string, patch: Partial<SessionLinkDraftItem>) => void;
  removeDraftLink: (sessionId: string, linkId: string) => void;
  clearDraftLinks: (sessionId: string) => void;
  cancelLink: (linkId: string) => Promise<boolean>;
  dismissAlerts: (sessionId?: string) => Promise<void>;
}

export const useMobileSessionLinkStore = create<MobileSessionLinkStoreState>((set, get) => ({
  protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
  hostSupported: false,
  settings: DEFAULT_SESSION_LINK_SETTINGS,
  records: [],
  alerts: [],
  drafts: {},
  hydrated: false,

  syncHostCapabilities: (protocolVersion, settings) => {
    const supported =
      typeof protocolVersion === 'number' &&
      Number.isInteger(protocolVersion) &&
      protocolVersion >= SESSION_LINK_PROTOCOL_VERSION;
    set((s) => ({
      protocolVersion: typeof protocolVersion === 'number' ? protocolVersion : 0,
      hostSupported: supported,
      settings: settings ?? s.settings,
    }));
  },

  syncSnapshot: (snap) => {
    set({
      protocolVersion: snap.protocolVersion,
      hostSupported: snap.protocolVersion >= SESSION_LINK_PROTOCOL_VERSION,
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
      records: [],
      alerts: [],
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
    if (!sessionId || !linkId) return;
    const defaultScope = get().settings.defaultReadScope;
    set((s) => {
      const cur = s.drafts[sessionId] ?? [];
      const target = cur.find((x) => x.id === linkId);
      if (!target) return s;
      const merged: SessionLinkDraftItem = { ...target, ...patch };
      if (merged.mode === 'dispatch' && merged.archived) return s;
      const mapped =
        merged.mode === 'dispatch' && target.mode !== 'dispatch'
          ? [...cur.filter((x) => x.id !== linkId && x.mode !== 'dispatch'), merged]
          : cur.map((x) => (x.id === linkId ? merged : x));
      const normalized = sanitizeSessionLinkDraftItems(mapped, defaultScope);
      const drafts = { ...s.drafts };
      if (normalized?.length) drafts[sessionId] = normalized;
      else delete drafts[sessionId];
      return { drafts };
    });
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
    if (!boundRpcClient) return;
    try {
      await boundRpcClient.call('sessionLink.dismissAlerts', sessionId ? { sessionId } : {}, 15_000);
    } catch {
      // ignore transient error
    }
  },
}));
