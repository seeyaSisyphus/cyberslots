import { useEffect, useState } from 'react';

import type { RemoteEngineSettingsCatalog } from '../rpc/protocol';
import { client } from '../store/remoteStore';

export function useEngineSettingsCatalog(active: boolean): RemoteEngineSettingsCatalog {
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void client.call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false }, 60_000)
      .then((value) => {
        if (!cancelled) setCatalog(value ?? {});
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [active]);
  return catalog;
}
