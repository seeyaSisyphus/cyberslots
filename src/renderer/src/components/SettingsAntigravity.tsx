import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { antigravityMultiAccountSupported, type AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import type { EngineConfigsSnapshot } from '@shared/types';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { BrandSpinner } from './brand';
import { AntigravityAccountsCard } from './AntigravityAccountsCard';
import { AntigravityWarmupSection } from './AntigravityWarmupSection';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';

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
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot>();
  const multiAccount = antigravityMultiAccountSupported(pool);
  useEffect(() => setCliDraft(cliPath), [cliPath]);
  useEffect(() => {
    setCatalogLoading(true);
    void loadCatalog(false)
      .then((snapshot) => setCatalogError(snapshot?.error ?? null))
      .finally(() => setCatalogLoading(false));
  }, [loadCatalog]);

  const saveCliPath = (): void => {
    const next = cliDraft.trim();
    if (next === cliPath) return;
    setSaveError(null);
    void saveSettings({ antigravityCliPath: next })
      .then(async () => {
        useChatStore.setState({ antigravityModels: [] });
        const next = await refreshEngineConfigsTracked(true);
        if (!next.stale) onSnap?.(next.snap);
      })
      .catch((error) => setSaveError(error instanceof Error ? error.message : String(error)));
  };

  const refreshCatalog = (): void => {
    setCatalogLoading(true);
    setCatalogError(null);
    void loadCatalog(true)
      .then((snapshot) => setCatalogError(snapshot?.error ?? null))
      .finally(() => setCatalogLoading(false));
  };

  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">Antigravity</span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap?.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap?.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <p className="mb-3 text-[11px] leading-5 text-ink-faint">{t('antigravityConfigHint')}</p>
      <div className="mb-3 flex items-center gap-2">
        <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('antigravityCliPath')}</span>
        <input
          value={cliDraft}
          placeholder={t('antigravityCliPathPlaceholder')}
          onChange={(event) => setCliDraft(event.target.value)}
          onBlur={saveCliPath}
          onKeyDown={(event) => event.key === 'Enter' && (event.target as HTMLInputElement).blur()}
          className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
        />
      </div>
      {saveError && <div className="mb-2 text-[11px] text-err">{saveError}</div>}
      <div className="mb-2 text-[11px] font-medium text-ink-faint">{t('antigravityCatalogTitle')}</div>
      <SettingGroup>
        <SettingRow
          label={t('antigravityCatalogCount', { n: models.length })}
          hint={catalogError ?? t('antigravityCatalogHint')}
        >
          <button
            onClick={refreshCatalog}
            disabled={catalogLoading}
            aria-label={t('antigravityCatalogRefresh')}
            className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:cursor-default disabled:hover:bg-transparent"
          >
            {catalogLoading ? <BrandSpinner size={12} color="var(--accent)" /> : <RefreshCw size={12} />}
          </button>
        </SettingRow>
        {multiAccount && (
          <SettingRow
            label={t('antigravityAutoSwitch')}
            hint={t('antigravityAutoSwitchHint')}
          >
            <Toggle checked={autoSwitch} onChange={(checked) => void saveSettings({ antigravityAutoSwitch: checked })} />
          </SettingRow>
        )}
      </SettingGroup>
      <AntigravityAccountsCard onPoolChange={setPool} />
      <AntigravityWarmupSection pool={pool} activeModels={models} activeCatalogLoading={catalogLoading} />
    </div>
  );
}
