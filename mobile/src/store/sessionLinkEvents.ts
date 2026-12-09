import type { SessionLinkLoopAlert, SessionLinkRecordView, SessionLinkUiStateSnapshot } from '@shared/sessionLink';
import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import type { PublicSettings } from '../rpc/protocol';
import { remoteSyncGate } from './syncRequestGate';
import { useMobileSessionLinkStore } from './sessionLinkStore';

export function handleSessionLinkPushEvent(
  payload: Record<string, unknown>,
  sync?: RemoteSyncEnvelopeMeta,
): void {
  if (!remoteSyncGate.acceptPush('sessionLinks', '*', sync).accept) return;
  const snap = payload as Partial<SessionLinkUiStateSnapshot> & {
    records?: SessionLinkRecordView[];
    alerts?: SessionLinkLoopAlert[];
  };
  if (!snap || !Array.isArray(snap.records) || !Array.isArray(snap.alerts)) return;
  const store = useMobileSessionLinkStore.getState();
  if (typeof snap.protocolVersion === 'number' && snap.settings) {
    store.syncSnapshot(snap as SessionLinkUiStateSnapshot);
    return;
  }
  store.syncRuntimeState(snap.records, snap.alerts);
}

export function reconcileMobileSessionLinkSettings(
  settings: PublicSettings | null | undefined,
  opts?: { forceHydrate?: boolean },
): void {
  const store = useMobileSessionLinkStore.getState();
  if (!settings) {
    store.resetHostState();
    return;
  }
  const prevSupported = store.hostSupported;
  store.syncHostCapabilities(settings.sessionLinkProtocolVersion, settings.sessionLink);
  const nowSupported = useMobileSessionLinkStore.getState().hostSupported;
  if (nowSupported && (opts?.forceHydrate || !prevSupported || !store.hydrated)) {
    void useMobileSessionLinkStore.getState().hydrate();
  }
}
