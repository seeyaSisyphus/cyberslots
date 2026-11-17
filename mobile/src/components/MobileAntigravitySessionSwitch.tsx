import { useCallback, useEffect, useMemo, useState } from 'react';
import { Users } from 'lucide-react';

import {
  antigravityAccountPoolSupported,
  antigravityMultiAccountSupported,
  antigravitySessionSwitchOptions,
  type AntigravityAccountPoolSnapshot,
  type AntigravitySessionSwitchOption,
} from '@shared/antigravity';

import { useT, type MobileMsgKey } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { MobileSelect, type SelectOption } from './SelectSheet';

const DISABLED_REASON_KEY: Partial<Record<NonNullable<AntigravitySessionSwitchOption['disabledReason']>, MobileMsgKey>> = {
  'pro-missing': 'antigravitySessionSwitchProMissing',
  'channel-missing': 'antigravitySessionSwitchChannelMissing',
  restricted: 'antigravityAccountRestricted',
  'auth-required': 'antigravityAccountAuthRequired',
  unverified: 'antigravityAccountUnverified',
};

function formatOptionSublabel(
  opt: AntigravitySessionSwitchOption,
  t: (key: MobileMsgKey, vars?: Record<string, string | number>) => string,
): string | undefined {
  const parts: string[] = [];
  if (opt.current) parts.push(t('antigravityAccountCurrent'));
  else if (opt.disabledReason && DISABLED_REASON_KEY[opt.disabledReason]) {
    parts.push(t(DISABLED_REASON_KEY[opt.disabledReason]!));
  } else if (opt.hasPro === true) {
    parts.push(t('antigravitySessionSwitchTierPro'));
  } else if (opt.hasPro === false) {
    parts.push(t('antigravitySessionSwitchTierFree'));
  }
  const quotaText = opt.quotaSummary
    .map((q) => {
      const minPct = Math.min(...q.windows.map((w) => w.percent));
      return `${q.label} ${minPct}%`;
    })
    .join(' · ');
  if (quotaText) parts.push(quotaText);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function MobileAntigravitySessionSwitch({
  sessionId,
  session,
  currentModelId,
  busy,
  menuOpen,
  closeMenu,
  onToast,
}: {
  sessionId: string;
  session: SessionSummary;
  currentModelId: string | undefined;
  busy: boolean;
  menuOpen: boolean;
  closeMenu: () => void;
  onToast: (msg: string, opts?: { duration?: number }) => void;
}): JSX.Element | null {
  const t = useT();
  const [pool, setPool] = useState<AntigravityAccountPoolSnapshot | undefined>(undefined);
  const [switching, setSwitching] = useState(false);

  const supported = antigravityAccountPoolSupported(session.engine);
  const loadPool = useCallback(async (): Promise<void> => {
    try {
      const snap = await client.call<AntigravityAccountPoolSnapshot>('antigravity.accounts', { refresh: false }, 60_000);
      setPool(snap);
    } catch {
      /* 静默降级：不阻塞 + 菜单其余操作 */
    }
  }, []);

  useEffect(() => {
    if (!supported || !menuOpen) return;
    void loadPool();
  }, [supported, menuOpen, loadPool]);

  const currentSlot = session.antigravityAccountSlot ?? pool?.activeSlot ?? 1;
  const switchOptions = useMemo(
    () => antigravitySessionSwitchOptions(pool, session.antigravityAccountSlot, currentModelId ?? session.modelId),
    [pool, session.antigravityAccountSlot, currentModelId, session.modelId],
  );

  const selectOptions: SelectOption<string>[] = useMemo(
    () =>
      switchOptions.map((opt) => ({
        value: String(opt.slot),
        label: opt.email
          ? `${t('antigravityAccountN', { n: opt.slot })} · ${opt.email}`
          : t('antigravityAccountN', { n: opt.slot }),
        sublabel: formatOptionSublabel(opt, t),
        // 当前绑定槽保持可高亮（点选即无副作用关闭），仅禁选不可用/缺 Pro 的切换目标
        disabled: !opt.current && !opt.selectable,
      })),
    [switchOptions, t],
  );

  if (!supported || !antigravityMultiAccountSupported(pool)) return null;

  const handleSelect = async (rawValue: string): Promise<void> => {
    const slot = Number(rawValue);
    if (!Number.isInteger(slot) || slot < 1) return;
    if (slot === currentSlot) {
      closeMenu();
      return;
    }
    if (busy) {
      onToast(t('antigravitySessionSwitchBusy'));
      return;
    }
    setSwitching(true);
    try {
      const res = await client.call<{ session?: SessionSummary }>(
        'session.switchAntigravityAccount',
        { sessionId, slot },
        60_000,
      );
      if (res?.session) useRemoteStore.getState().upsertSession(res.session);
      void client
        .call<SessionRuntimeView>('session.getRuntime', { sessionId }, 60_000)
        .then((rt) => {
          if (rt?.models) useRemoteStore.getState().setRuntime?.(sessionId, rt);
        })
        .catch(() => undefined);
      onToast(t('antigravitySessionSwitchSwitched', { n: slot }));
      closeMenu();
    } catch (err) {
      onToast(
        t('antigravitySessionSwitchFailed', {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px]">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">
        <Users size={14} className="text-ink-soft" />
      </span>
      <span className="min-w-0 flex-1 text-ink">{t('antigravitySessionSwitchMenu')}</span>
      <MobileSelect<string>
        title={t('antigravitySessionSwitchTitle')}
        value={String(currentSlot)}
        options={selectOptions}
        onChange={(v) => void handleSelect(v)}
        disabled={busy || switching}
        searchable={selectOptions.length >= 7}
        emptyText={t('antigravitySessionSwitchNoAccounts')}
        renderTrigger={(_selected, handleOpen) => (
          <button
            type="button"
            disabled={switching}
            onClick={() => {
              if (busy) {
                haptics.impact('light');
                onToast(t('antigravitySessionSwitchBusy'));
                return;
              }
              handleOpen();
            }}
            className={`rounded-full border border-line/60 bg-bg-panel px-2.5 py-0.5 text-[11.5px] font-medium text-ink-soft transition active:scale-95 ${
              busy || switching ? 'opacity-50' : ''
            }`}
          >
            <span className="font-mono">{t('antigravityAccountN', { n: currentSlot })}</span>
          </button>
        )}
      />
    </div>
  );
}
