import { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import {
  compatWarningDismissKey,
  selectEngineCompatWarning,
} from '@shared/engineCompatBanner';
import { ENGINE_LABELS, type EngineId } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { Tip } from './Tip';

/**
 * 会话顶部非阻塞兼容性警告条（与 `RaceCrumb` 同构风格）：
 * 发现本引擎运行期 `compatAudit` 降级帧或安装版本未认证时就地提醒，
 * 不阻断对话输入，支持直达设置页诊断或忽略当前版本/计数的提醒。
 */
export function EngineCompatBanner({ engine }: { engine: EngineId | undefined }): JSX.Element | null {
  const t = useT();
  const compatAudit = useChatStore((s) => s.compatAudit);
  const cliVersions = useChatStore((s) => s.cliVersions);
  const openSettings = useChatStore((s) => s.openSettings);
  const [dismissedKeys, setDismissedKeys] = useState<string[]>([]);

  const warning = selectEngineCompatWarning({ engine, compatAudit, cliVersions });
  if (!warning) return null;

  const dismissKey = compatWarningDismissKey(warning);
  if (dismissedKeys.includes(dismissKey)) return null;

  const label = ENGINE_LABELS[warning.engine] ?? warning.engine;
  const hasAudit = warning.reasons.includes('compat-audit');
  const message = hasAudit
    ? t('engineCompatBannerAudit', {
        engine: label,
        count: warning.auditCount,
        detail: warning.latestDetail ?? '',
      })
    : t('engineCompatBannerUncertified', {
        engine: label,
        version: warning.installedVersion ?? '',
        certified: warning.certifiedList.join(', ') || '—',
      });

  return (
    <div
      data-testid="engine-compat-banner"
      className="mx-5 mb-1 flex shrink-0 items-center gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-1.5 text-[12px] text-ink"
    >
      <AlertTriangle size={14} className="shrink-0 text-warn" />
      <Tip content={message}>
        <span className="min-w-0 flex-1 truncate">{message}</span>
      </Tip>
      <button
        type="button"
        onClick={() => openSettings({ engine: warning.engine })}
        className="shrink-0 rounded-md border border-warn/35 bg-bg-panel px-2 py-0.5 text-[11.5px] text-ink transition hover:bg-bg-hover"
      >
        {t('engineCompatOpenDiagnostics')}
      </button>
      <Tip content={t('engineCompatDismiss')}>
        <button
          type="button"
          aria-label={t('engineCompatDismiss')}
          onClick={() => setDismissedKeys((prev) => (prev.includes(dismissKey) ? prev : [...prev, dismissKey]))}
          className="shrink-0 rounded p-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
        >
          <X size={13} />
        </button>
      </Tip>
    </div>
  );
}
