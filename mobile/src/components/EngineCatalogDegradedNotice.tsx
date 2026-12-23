import { BrandSpinner } from './BrandSpinner';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';
import type { RemoteEngineSettingsCatalog } from '../rpc/protocol';

export function EngineCatalogDegradedNotice({
  catalog,
  engineIds,
  onRetry,
  loading = false,
  failed = false,
}: {
  catalog: RemoteEngineSettingsCatalog;
  engineIds: readonly (string | undefined)[];
  onRetry: () => void;
  loading?: boolean;
  failed?: boolean;
}): JSX.Element | null {
  const t = useT();
  const ids = [...new Set(engineIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return null;
  if (loading) {
    return (
      <div className="mb-2 flex items-center gap-2 rounded-xl bg-bg-panel px-3.5 py-2 text-[11.5px] text-ink-faint">
        <BrandSpinner size={12} color="var(--accent)" />
        <span>{t('loading')}</span>
      </div>
    );
  }
  const degraded = failed || ids.some((id) => catalog[id]?.modelsDegraded === true || !catalog[id]);
  if (!degraded) return null;
  return (
    <div className="mb-2 flex items-center justify-between gap-3 rounded-xl bg-bg-panel px-3.5 py-2 text-[11.5px] text-ink-faint">
      <span>{t('engineCatalogFailed')}</span>
      <button
        type="button"
        onClick={() => {
          haptics.impact('light');
          onRetry();
        }}
        className="shrink-0 font-medium text-accent transition active:scale-95"
      >
        {t('retry')}
      </button>
    </div>
  );
}
