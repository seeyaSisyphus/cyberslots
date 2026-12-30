/**
 * customAcpStore — 桌面自定义 ACP CLI 配置的渲染层单一真相源。
 *
 * 仅通过本地 Electron IPC（`customAcp*`）读写管理快照，绝不持有任何明文 env 值。
 */

import { create } from 'zustand';

import type {
  AdminCustomAcpProfile,
  AdminCustomAcpProfileInput,
  AdminCustomAcpStoreSnapshot,
  CustomAcpGroupAnchor,
  CustomAcpProbeResult,
  DiscoveredCustomAcpCandidate,
} from '@shared/customAcp';
import { rlog } from '../log/logger';

interface CustomAcpStore {
  snapshot: AdminCustomAcpStoreSnapshot;
  loaded: boolean;
  loading: boolean;
  loadError: string | null;
  discovered: DiscoveredCustomAcpCandidate[];
  discovering: boolean;
  discoverScannedAt: number | null;
  discoverError: string | null;
  probingId: string | null;
  lastProbeById: Record<string, CustomAcpProbeResult>;
  load(): Promise<void>;
  discover(): Promise<boolean>;
  pickExecutable(): Promise<string | null>;
  subscribe(): () => void;
  upsert(input: AdminCustomAcpProfileInput): Promise<AdminCustomAcpStoreSnapshot>;
  remove(id: string): Promise<AdminCustomAcpStoreSnapshot>;
  reorder(ids: string[]): Promise<AdminCustomAcpStoreSnapshot>;
  setGroupAnchor(anchor: CustomAcpGroupAnchor): Promise<AdminCustomAcpStoreSnapshot>;
  probe(id: string, mode: 'handshake' | 'session'): Promise<CustomAcpProbeResult>;
}

const EMPTY_SNAPSHOT: AdminCustomAcpStoreSnapshot = {
  profiles: [],
  groupAnchor: {},
  encryptionAvailable: false,
};

function probesAfterSnapshot(
  previous: AdminCustomAcpStoreSnapshot,
  probes: Record<string, CustomAcpProbeResult>,
  next: AdminCustomAcpStoreSnapshot,
): Record<string, CustomAcpProbeResult> {
  const out: Record<string, CustomAcpProbeResult> = {};
  for (const [id, probe] of Object.entries(probes)) {
    const before = previous.profiles.find((p) => p.id === id);
    const after = next.profiles.find((p) => p.id === id);
    if (after && before?.generation === after.generation && before?.configRevision === after.configRevision) out[id] = probe;
  }
  return out;
}

let customAcpLoadSeq = 0;
let customAcpDiscoverSeq = 0;

/**
 * 桥接层返回的快照形状校验：旧宿主 / 未注入的 IPC 会回 `undefined`，
 * 直接 `set({ snapshot })` 会把单一真相源冲成 undefined，随后所有读取
 * `snapshot.profiles` 的选择器（UsageView、SidebarMenus）当场崩溃。
 */
function isAdminSnapshot(value: unknown): value is AdminCustomAcpStoreSnapshot {
  const snapshot = value as AdminCustomAcpStoreSnapshot | null | undefined;
  return !!snapshot && Array.isArray(snapshot.profiles);
}

export const useCustomAcpStore = create<CustomAcpStore>((set, get) => ({
  snapshot: EMPTY_SNAPSHOT,
  loaded: false,
  loading: false,
  loadError: null,
  discovered: [],
  discovering: false,
  discoverScannedAt: null,
  discoverError: null,
  probingId: null,
  lastProbeById: {},

  async load() {
    if (get().loading) return;
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpList) return;
    const requestId = ++customAcpLoadSeq;
    set({ loading: true, loadError: null });
    try {
      const snapshot = await window.cyberslots.customAcpList();
      if (requestId !== customAcpLoadSeq) {
        set({ loading: false });
        return;
      }
      if (!isAdminSnapshot(snapshot)) {
        set({ loading: false, loaded: true, loadError: null });
        return;
      }
      set((s) => ({
        snapshot,
        loaded: true,
        loading: false,
        loadError: null,
        lastProbeById: probesAfterSnapshot(s.snapshot, s.lastProbeById, snapshot),
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rlog.warn('custom-acp', 'failed to load custom ACP profiles', { err: message });
      if (requestId !== customAcpLoadSeq) {
        set({ loading: false });
        return;
      }
      set({ loading: false, loadError: message });
    }
  },

  async discover() {
    if (get().discovering) return false;
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpDiscover) return false;
    const requestId = ++customAcpDiscoverSeq;
    set({ discovering: true, discoverError: null });
    try {
      const result = await window.cyberslots.customAcpDiscover();
      if (requestId !== customAcpDiscoverSeq) {
        set({ discovering: false });
        return false;
      }
      set({
        discovered: result.items,
        discoverScannedAt: result.scannedAt,
        discovering: false,
        discoverError: null,
      });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rlog.warn('custom-acp', 'failed to discover local ACP CLIs', { err: message });
      if (requestId !== customAcpDiscoverSeq) {
        set({ discovering: false });
        return false;
      }
      set({ discovering: false, discoverError: message });
      return false;
    }
  },

  async pickExecutable() {
    if (typeof window === 'undefined' || !window.cyberslots?.customAcpPickExecutable) return null;
    return window.cyberslots.customAcpPickExecutable();
  },

  subscribe() {
    if (typeof window === 'undefined' || !window.cyberslots?.onCustomAcpUpdated) {
      return () => undefined;
    }
    return window.cyberslots.onCustomAcpUpdated((snapshot) => {
      if (!isAdminSnapshot(snapshot)) return;
      customAcpLoadSeq += 1;
      set((s) => ({
        snapshot,
        loaded: true,
        loadError: null,
        lastProbeById: probesAfterSnapshot(s.snapshot, s.lastProbeById, snapshot),
      }));
    });
  },

  async upsert(input) {
    const snapshot = await window.cyberslots.customAcpUpsert(input);
    customAcpLoadSeq += 1;
    set((s) => ({
      snapshot,
      loaded: true,
      loadError: null,
      lastProbeById: probesAfterSnapshot(s.snapshot, s.lastProbeById, snapshot),
    }));
    return snapshot;
  },

  async remove(id) {
    const snapshot = await window.cyberslots.customAcpDelete(id);
    customAcpLoadSeq += 1;
    set((s) => {
      const nextProbes = { ...s.lastProbeById };
      delete nextProbes[id];
      return { snapshot, loaded: true, loadError: null, lastProbeById: nextProbes };
    });
    return snapshot;
  },

  async reorder(ids) {
    const snapshot = await window.cyberslots.customAcpReorder(ids);
    customAcpLoadSeq += 1;
    set({ snapshot, loaded: true, loadError: null });
    return snapshot;
  },

  async setGroupAnchor(anchor) {
    const snapshot = await window.cyberslots.customAcpSetGroupAnchor(anchor);
    customAcpLoadSeq += 1;
    set({ snapshot, loaded: true, loadError: null });
    return snapshot;
  },

  async probe(id, mode) {
    const started = get().snapshot.profiles.find((p) => p.id === id);
    set({ probingId: id });
    try {
      const result = await window.cyberslots.customAcpProbe(id, mode);
      set((s) => {
        const current = s.snapshot.profiles.find((p) => p.id === id);
        const currentMatches = current && current.generation === started?.generation && current.configRevision === started?.configRevision;
        return {
          probingId: s.probingId === id ? null : s.probingId,
          lastProbeById: currentMatches ? { ...s.lastProbeById, [id]: result } : s.lastProbeById,
        };
      });
      return result;
    } catch (err) {
      set((s) => ({ probingId: s.probingId === id ? null : s.probingId }));
      throw err;
    }
  },
}));

export function selectEnabledCustomAcpProfiles(snapshot: AdminCustomAcpStoreSnapshot): AdminCustomAcpProfile[] {
  return snapshot.profiles.filter((p) => p.enabled && !p.needsRebind);
}
