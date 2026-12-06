import { useEffect, useRef, useState } from 'react';

import {
  antigravityMultiAccountSupported,
  type AntigravityAccountPoolSnapshot,
} from '@shared/antigravity';
import { antigravityPoolCatalogSignature } from '@shared/antigravityPoolCache';
import type { EngineConfigsSnapshot } from '@shared/types';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { AntigravityAccountsCard } from './AntigravityAccountsCard';
import { AntigravityWarmupSection } from './AntigravityWarmupSection';
import { SettingInfoTip, Toggle } from './SettingRow';

export function AntigravityConfigCard({
  snap,
  onSnap,
}: {
  snap: EngineConfigsSnapshot['antigravity'] | undefined;
  onSnap?: (snap: EngineConfigsSnapshot) => void;
}): JSX.Element {
  const t = useT();
  const cliPath = useChatStore((s) => s.settings?.antigravityCliPath ?? '');
  const autoSwitch = useChatStore((s) => s.settings?.antigravityAutoSwitch === true);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const loadCatalog = useChatStore((s) => s.loadAntigravityCatalog);
  const models = useChatStore((s) => s.antigravityModels);
  const [cliDraft, setCliDraft] = useState(cliPath);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot>();
  const multiAccount = antigravityMultiAccountSupported(pool);
  const poolCatalogKey = antigravityPoolCatalogSignature(pool);
  const poolInvalidationRev = pool?.invalidatedCatalogScopes ? (pool.revision ?? -1) : 0;
  const prevPoolCatalogKey = useRef('');
  const prevPoolInvalidationRev = useRef(0);
  const cliSnapKey = `${snap?.installed ? 1 : 0}:${snap?.version ?? ''}`;
  const prevCliSnapKey = useRef(cliSnapKey);
  useEffect(() => setCliDraft(cliPath), [cliPath]);
  useEffect(() => {
    setCatalogLoading(true);
    void loadCatalog(false).finally(() => setCatalogLoading(false));
  }, [loadCatalog]);
  useEffect(() => {
    if (prevCliSnapKey.current === cliSnapKey) return;
    prevCliSnapKey.current = cliSnapKey;
    if (!snap?.installed) return;
    setCatalogLoading(true);
    void loadCatalog(false).finally(() => setCatalogLoading(false));
  }, [cliSnapKey, snap?.installed, loadCatalog]);
  useEffect(() => {
    if (!poolCatalogKey) return;
    if (!prevPoolCatalogKey.current) {
      prevPoolCatalogKey.current = poolCatalogKey;
      if (poolInvalidationRev !== 0) prevPoolInvalidationRev.current = poolInvalidationRev;
      return;
    }
    const sigChanged = prevPoolCatalogKey.current !== poolCatalogKey;
    const invTriggered = poolInvalidationRev !== 0 && prevPoolInvalidationRev.current !== poolInvalidationRev;
    if (!sigChanged && !invTriggered) return;
    prevPoolCatalogKey.current = poolCatalogKey;
    if (poolInvalidationRev !== 0) prevPoolInvalidationRev.current = poolInvalidationRev;
    // chatStoreCatalogInit.onAntigravityAccountsUpdated 已先一步按代次失效并视需要启动重拉，
    // 这里不再二次 invalidate（防止取消在途加载），直接调用 loadCatalog(false) 合流即可。
    setCatalogLoading(true);
    void loadCatalog(false).finally(() => setCatalogLoading(false));
  }, [poolCatalogKey, poolInvalidationRev, loadCatalog]);

  const saveCliPath = (): void => {
    const next = cliDraft.trim();
    if (next === cliPath) return;
    setSaveError(null);
    void saveSettings({ antigravityCliPath: next })
      .then(async () => {
        // 缓存作废与会话运行时清理已由主进程推送 + chatStoreCatalogInit/saveSettings 统一去重完成，
        // 这里仅同步刷新引擎版本快照并合流加载目录，避免二次作废取消在途请求。
        const nextSnap = await refreshEngineConfigsTracked(true);
        if (!nextSnap.stale) onSnap?.(nextSnap.snap);
        setCatalogLoading(true);
        void loadCatalog(false).finally(() => setCatalogLoading(false));
      })
      .catch((error) => setSaveError(error instanceof Error ? error.message : String(error)));
  };

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
        <div className="mb-1 flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">Antigravity</span>
          <span className={`rounded-md px-1.5 text-[10px] ${snap?.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
            {snap?.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
          </span>
        </div>
        <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('antigravityConfigHint')}</p>
        <div className="flex items-center gap-2">
          <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('antigravityCliPath')}</span>
          <input
            value={cliDraft}
            placeholder={t('antigravityCliPathPlaceholder')}
            onChange={(event) => setCliDraft(event.target.value)}
            onBlur={saveCliPath}
            onKeyDown={(event) => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint focus:border-accent"
          />
        </div>
        {saveError && <div className="mt-2 text-[11px] text-err">{saveError}</div>}
        {multiAccount && (
          <div
            data-settings-row
            data-settings-hint={t('antigravityAutoSwitchHint')}
            className="group/row mt-3 flex items-center justify-between gap-4 border-t border-line/60 pt-3"
          >
            <div className="flex min-w-0 items-center gap-1 text-ui font-medium text-ink">
              <span>{t('antigravityAutoSwitch')}</span>
              <SettingInfoTip content={t('antigravityAutoSwitchHint')} />
            </div>
            <Toggle checked={autoSwitch} onChange={(checked) => void saveSettings({ antigravityAutoSwitch: checked })} />
          </div>
        )}
      </div>

      <AntigravityAccountsCard onPoolChange={setPool} />
      <AntigravityWarmupSection pool={pool} activeModels={models} activeCatalogLoading={catalogLoading} />
    </div>
  );
}
