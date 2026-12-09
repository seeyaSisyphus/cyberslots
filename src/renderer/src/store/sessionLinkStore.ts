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
import { rlog } from '../log/logger';

const EMPTY_LINKS: SessionLinkDraftItem[] = [];

interface SessionLinkStoreState {
  protocolVersion: number;
  settings: SessionLinkSettings;
  records: SessionLinkRecordView[];
  alerts: SessionLinkLoopAlert[];
  drafts: Record<string, SessionLinkDraftItem[] | undefined>;
  hydrated: boolean;
  syncSnapshot: (snap: SessionLinkUiStateSnapshot) => void;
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

let activeUnsub: (() => void) | undefined;

export const useSessionLinkStore = create<SessionLinkStoreState>((set, get) => ({
  protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
  settings: DEFAULT_SESSION_LINK_SETTINGS,
  records: [],
  alerts: [],
  drafts: {},
  hydrated: false,

  syncSnapshot: (snap) => {
    set({
      protocolVersion: snap.protocolVersion,
      settings: snap.settings,
      records: snap.records,
      alerts: snap.alerts,
      hydrated: true,
    });
  },

  hydrate: async () => {
    try {
      const snap = await window.cyberslots?.sessionLinkState?.();
      if (snap) get().syncSnapshot(snap);
    } catch (err) {
      rlog.warn('sessionLink', 'hydrate state failed', { err: err instanceof Error ? err.message : String(err) });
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
    try {
      const ok = await window.cyberslots?.sessionLinkCancel?.(linkId);
      return Boolean(ok);
    } catch (err) {
      rlog.warn('sessionLink', 'cancel link failed', { linkId, err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  dismissAlerts: async (sessionId) => {
    try {
      await window.cyberslots?.sessionLinkDismissAlerts?.(sessionId);
    } catch (err) {
      rlog.warn('sessionLink', 'dismiss alerts failed', { sessionId, err: err instanceof Error ? err.message : String(err) });
    }
  },
}));

export function initSessionLinkSubscriptions(): () => void {
  activeUnsub?.();
  const cs = window.cyberslots;
  void useSessionLinkStore.getState().hydrate();
  const unsub = cs?.onSessionLinkChanged?.((snap) => {
    useSessionLinkStore.getState().syncSnapshot(snap);
  });
  activeUnsub = () => {
    unsub?.();
  };
  return activeUnsub;
}
