import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { hiddenModelsSignature } from '@shared/modelCatalog';
import type { RemoteEngineSettingsCatalog } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';

let externalRefreshSeq = 0;
const refreshListeners = new Set<() => void>();

function subscribeCatalogRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => refreshListeners.delete(listener);
}

function catalogRefreshSnapshot(): number {
  return externalRefreshSeq;
}

/** 给目录消费面提供显式重试：让已挂载 hook 重新拉取并写回目录。 */
export function refreshEngineSettingsCatalog(): void {
  externalRefreshSeq += 1;
  for (const listener of refreshListeners) listener();
}

export interface EngineSettingsCatalogState {
  catalog: RemoteEngineSettingsCatalog;
  loading: boolean;
  error: boolean;
}

export function useEngineSettingsCatalogState(active: boolean): EngineSettingsCatalogState {
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState(false);
  const settings = useRemoteStore((s) => s.settings);
  const hiddenSig = useMemo(() => hiddenModelsSignature(settings), [settings]);
  const sigRef = useRef<string | null>(null);
  const requestSeq = useRef(0);
  const [reload, setReload] = useState(0);
  const refreshSeq = useSyncExternalStore(subscribeCatalogRefresh, catalogRefreshSnapshot);
  const lastRefreshSeq = useRef(refreshSeq);

  useEffect(() => {
    if (!active) {
      sigRef.current = null;
      return;
    }
    if (!settings) return;
    if (sigRef.current === null) {
      sigRef.current = hiddenSig;
      return;
    }
    if (sigRef.current === hiddenSig) return;
    sigRef.current = hiddenSig;
    setReload((n) => n + 1);
  }, [active, settings, hiddenSig]);

  useEffect(() => {
    if (!active) {
      lastRefreshSeq.current = refreshSeq;
      return;
    }
    let cancelled = false;
    const seq = ++requestSeq.current;
    const refresh = lastRefreshSeq.current !== refreshSeq;
    lastRefreshSeq.current = refreshSeq;
    setSettled(false);
    setError(false);
    void client.call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', refresh ? { refresh: true } : { force: false }, 60_000)
      .then((value) => {
        if (!cancelled && seq === requestSeq.current) {
          setCatalog(value ?? {});
          setSettled(true);
        }
      })
      .catch(() => {
        if (!cancelled && seq === requestSeq.current) {
          setError(true);
          setSettled(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, reload, refreshSeq]);

  return { catalog, loading: active && !settled, error };
}

export function useEngineSettingsCatalog(active: boolean): RemoteEngineSettingsCatalog {
  return useEngineSettingsCatalogState(active).catalog;
}
