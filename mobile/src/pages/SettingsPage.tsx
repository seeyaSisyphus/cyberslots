/** SettingsPage — 查看 + 修改桌面公开设置（像素级对齐桌面设置页的分段控件/开关/卡片行）。 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';

import { BrandSpinner } from '../components/BrandSpinner';
import { EngineIcon } from '../components/EngineIcon';
import { PushDeviceManager } from '../components/PushDeviceManager';
import { PushSettings } from '../components/PushSettings';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';
import { useThemeStore, type MobileThemeMode } from '../theme';
import { useT, useLocale, type MobileLocale, type MobileMsgKey } from '../i18n';
import type { EngineId, PublicSettings, PublicSettingsPatch, PublicSTTSettings, RemoteEngineSettingsCatalog } from '../rpc/protocol';
import { useHaptic, haptics } from '../hooks/useHaptic';

function encodeBase64Url(json: string): string {
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const ENGINE_LABELS: Record<string, string> = {
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'opencode',
  omp: 'Oh My Pi',
  antigravity: 'Antigravity',
  claude: 'Claude',
  dsh: 'DSH',
};

type Category = 'general' | 'permissions' | 'context' | 'engines' | 'notifications' | 'tools' | 'info';

interface CategoryItem {
  id: Category;
  key: MobileMsgKey;
}

const CATEGORIES: CategoryItem[] = [
  { id: 'general', key: 'catGeneral' },
  { id: 'permissions', key: 'catPermissions' },
  { id: 'context', key: 'catContext' },
  { id: 'engines', key: 'catEngines' },
  { id: 'notifications', key: 'catNotifications' },
  { id: 'tools', key: 'catTools' },
  { id: 'info', key: 'catDevice' },
];

function applyPublicSettingsPatch(prev: PublicSettings, patch: PublicSettingsPatch): PublicSettings {
  const engineDefaults = { ...(prev.engineDefaults ?? {}) };
  if (patch.engineDefaults) {
    for (const [engine, entry] of Object.entries(patch.engineDefaults)) {
      if (!entry) continue;
      engineDefaults[engine as EngineId] = { ...engineDefaults[engine as EngineId], ...entry };
    }
  }
  const stt: PublicSTTSettings | undefined = patch.stt
    ? {
        enabled: patch.stt.enabled ?? prev.stt?.enabled ?? false,
        provider: patch.stt.provider ?? prev.stt?.provider ?? 'gemini-vertex',
        languageCodes: patch.stt.languageCodes ?? prev.stt?.languageCodes ?? ['cmn-Hans-CN'],
        customVocabulary: patch.stt.customVocabulary ?? prev.stt?.customVocabulary ?? [],
        ...(patch.stt.vertex || prev.stt?.vertex
          ? {
              vertex: {
                projectId: patch.stt.vertex?.projectId ?? prev.stt?.vertex?.projectId ?? '',
                location: patch.stt.vertex?.location ?? prev.stt?.vertex?.location ?? '',
                clientEmail: patch.stt.vertex?.clientEmail ?? prev.stt?.vertex?.clientEmail ?? '',
                hasPrivateKey: patch.stt.vertex?.privateKey ? true : (prev.stt?.vertex?.hasPrivateKey ?? false),
              },
            }
          : {}),
        ...(patch.stt.tencentAsr || prev.stt?.tencentAsr
          ? {
              tencentAsr: {
                secretId: patch.stt.tencentAsr?.secretId ?? prev.stt?.tencentAsr?.secretId ?? '',
                hasSecretKey: patch.stt.tencentAsr?.secretKey ? true : (prev.stt?.tencentAsr?.hasSecretKey ?? false),
                appId: patch.stt.tencentAsr?.appId ?? prev.stt?.tencentAsr?.appId ?? '',
                engineModelType: patch.stt.tencentAsr?.engineModelType ?? prev.stt?.tencentAsr?.engineModelType ?? '16k_zh',
              },
            }
          : {}),
        ...(patch.stt.openaiCompatible || prev.stt?.openaiCompatible
          ? {
              openaiCompatible: {
                baseUrl: patch.stt.openaiCompatible?.baseUrl ?? prev.stt?.openaiCompatible?.baseUrl ?? '',
                hasApiKey: patch.stt.openaiCompatible?.apiKey ? true : (prev.stt?.openaiCompatible?.hasApiKey ?? false),
                model: patch.stt.openaiCompatible?.model ?? prev.stt?.openaiCompatible?.model ?? '',
              },
            }
          : {}),
      }
    : prev.stt;
  return {
    ...prev,
    ...patch,
    notifications: patch.notifications ? { ...prev.notifications, ...patch.notifications } : prev.notifications,
    vision: patch.vision ? { ...prev.vision, ...patch.vision } : prev.vision,
    browserUse: patch.browserUse ? { ...prev.browserUse, ...patch.browserUse } : prev.browserUse,
    stt,
    engineDefaults,
  };
}

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="mt-5">
      <div className="mb-2 text-[12px] font-semibold text-ink-soft">
        {title}
      </div>
      {children}
    </section>
  );
}

function Segmented({
  value,
  options,
  onChange,
}: {
  value: string;
  options: Array<{ id: string; label: string }>;
  onChange: (id: string) => void;
}): JSX.Element {
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [pill, setPill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = btnRefs.current[value];
    if (!el) return;
    setPill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [value, options]);

  return (
    <div className="relative inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-line bg-bg-panel p-1 shadow-sm">
      {pill && (
        <div
          className="pointer-events-none absolute rounded-md bg-bg shadow-sm transition-all duration-300 ease-out"
          style={{ left: pill.left, top: pill.top, width: pill.width, height: pill.height }}
        />
      )}
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            ref={(el) => {
              btnRefs.current[o.id] = el;
            }}
            onClick={() => {
              haptics.selection();
              onChange(o.id);
            }}
            className={`relative rounded-md px-3 py-1.5 text-[12.5px] transition ${
              active ? 'font-medium text-ink' : 'font-normal text-ink-soft'
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function Toggle({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }): JSX.Element {
  return (
    <button
      disabled={disabled}
      onClick={() => {
        haptics.impact('light');
        onChange(!checked);
      }}
      className="h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-40"
      style={{ background: checked ? 'var(--accent)' : 'var(--bg-active)' }}
      aria-pressed={checked}
    >
      <span
        className="block h-4 w-4 rounded-full bg-white shadow-sm transition"
        style={{ transform: checked ? 'translateX(18px)' : 'translateX(2px)' }}
      />
    </button>
  );
}

function SettingRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-bg px-4 py-3 shadow-[0_1px_3px_rgba(0,0,0,0.03)]">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-ink">
          {label}
        </div>
        {hint && (
          <div className="mt-0.5 text-[11.5px] text-ink-faint">
            {hint}
          </div>
        )}
      </div>
      <div className="min-w-0 max-w-full">{children}</div>
    </div>
  );
}

function NumberField({
  value,
  onCommit,
  min,
  max,
}: {
  value: number;
  onCommit: (next: number) => void;
  min: number;
  max: number;
}): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (): void => {
    const raw = draft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <input
      value={draft}
      inputMode="numeric"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
      className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-right font-mono text-[12.5px] text-ink outline-none"
    />
  );
}

export default function SettingsPage(): JSX.Element {
  const t = useT();
  const [currentLocale, setLocale] = useLocale();
  const themeMode = useThemeStore((s) => s.themeMode);
  const setThemeMode = useThemeStore((s) => s.setThemeMode);

  const { enabled: hapticEnabled, setEnabled: setHapticEnabled, selection: hapticSelection } = useHaptic();
  const deviceName = useRemoteStore((s) => s.deviceName);
  const deviceId = useRemoteStore((s) => s.deviceId);
  const sttMode = useRemoteStore((s) => s.sttMode);
  const setSttMode = useRemoteStore((s) => s.setSttMode);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const hostId = useRemoteStore((s) => s.hostId);
  const hostInfo = useRemoteStore((s) => s.hostInfo);
  const settings = useRemoteStore((s) => s.settings);
  const connState = useRemoteStore((s) => s.connState);
  const showToast = useRemoteStore((s) => s.showToast);
  const unpair = useRemoteStore((s) => s.unpair);
  const updateSettings = useRemoteStore((s) => s.updateSettings);
  const [copying, setCopying] = useState(false);
  const [pushRefreshKey, setPushRefreshKey] = useState(0);
  const [category, setCategory] = useState<Category>('general');
  const [selectedEngine, setSelectedEngine] = useState<string>(settings?.engineOrder[0] ?? 'codex');
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const vertexFileInputRef = useRef<HTMLInputElement>(null);
  const [importingJson, setImportingJson] = useState(false);

  const handleImportVertexJson = async (e: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportingJson(true);
    try {
      const text = await file.text();
      const r = await client.call<{ ok: boolean; vertex: PublicSTTSettings['vertex'] }>(
        'stt.importVertexCredentials',
        { jsonContent: text, location: settings?.stt?.vertex?.location || 'global' },
        20_000,
      );
      if (r && r.ok && r.vertex) {
        showToast(t('sttImportJsonSuccess'));
        commit({
          stt: {
            enabled: true,
            provider: 'gemini-vertex',
            vertex: {
              projectId: r.vertex.projectId,
              location: r.vertex.location,
              clientEmail: r.vertex.clientEmail,
            },
          },
        });
      }
    } catch {
      showToast(t('sttImportJsonFail'));
    } finally {
      setImportingJson(false);
      if (vertexFileInputRef.current) vertexFileInputRef.current.value = '';
    }
  };
  const commit = (patch: PublicSettingsPatch): void => {
    if (settings) useRemoteStore.setState({ settings: applyPublicSettingsPatch(settings, patch) });
    void updateSettings(patch);
  };

  const rows: Array<[string, string]> = [
    [t('buildTime'), __BUILD_AT__],
    [t('hostName'), hostInfo?.hostName ?? ''],
    [t('desktopVersion'), hostInfo?.appVersion ?? ''],
    [t('protocolVersion'), String(settings ? 1 : '')],
    [t('relayUrlText'), relayUrl],
    [t('deviceNameText'), deviceName],
    [t('deviceIdText'), deviceId || ''],
  ];

  const copyTransferCode = async (): Promise<void> => {
    if (connState !== 'ready' || !client.isConnected()) {
      showToast(t('connDisconnected'));
      return;
    }
    setCopying(true);
    try {
      const r = await client.call<{ ticket: string; expiresAt: number }>('device.createTransfer', {}, 20_000);
      const code = `cyberslots-transfer:v1:${encodeBase64Url(JSON.stringify({ v: 1, relay: relayUrl, hostId, ticket: r.ticket, expiresAt: r.expiresAt }))}`;
      await navigator.clipboard.writeText(code);
      showToast(t('copied'));
    } catch {
      showToast(t('failed'));
    } finally {
      setCopying(false);
    }
  };

  useEffect(() => {
    if (category !== 'engines') return;
    let cancelled = false;
    setCatalogLoading(true);
    client
      .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', {})
      .then((c) => {
        if (!cancelled) setCatalog(c);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [category, selectedEngine]);

  if (!settings) {
    return (
      <div className="mx-auto flex h-full w-full max-w-md flex-col items-center justify-center gap-2 px-5 text-ink-faint">
        <BrandSpinner size={32} />
        <span className="text-[13px]">{t('syncingSettings')}</span>
      </div>
    );
  }

  const moveEngine = (index: number, dir: -1 | 1): void => {
    const order = [...settings.engineOrder];
    const to = index + dir;
    if (to < 0 || to >= order.length) return;
    const [item] = order.splice(index, 1);
    if (!item) return;
    order.splice(to, 0, item);
    commit({ engineOrder: order });
  };

  const engineDef = settings.engineDefaults?.[selectedEngine] ?? {};
  const engineModels = catalog?.[selectedEngine]?.models ?? [];
  const selectedModel = engineModels.find((m) => m.value === engineDef.modelId);
  const engineEfforts = selectedModel?.efforts ?? [];

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col bg-canvas px-5 py-5 text-ink">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold tracking-tight">{t('settingsTitle')}</h1>
        <button
          onClick={() => (location.hash = '#home')}
          className="rounded-lg border border-line bg-bg px-3 py-1.5 text-[12.5px] font-medium text-ink-soft shadow-sm transition active:scale-95"
        >
          {t('navBack')}
        </button>
      </div>

      <div className="no-scrollbar mt-3 flex gap-1.5 overflow-x-auto pb-1">
        {CATEGORIES.map((c) => (
          <button
            key={c.id}
            onClick={() => {
              hapticSelection();
              setCategory(c.id);
            }}
            className={`shrink-0 rounded-lg border border-line px-3 py-1.5 text-[12.5px] transition ${
              category === c.id
                ? 'bg-bg-active font-medium text-ink shadow-sm'
                : 'bg-bg-panel font-normal text-ink-soft hover:bg-bg-hover'
            }`}
          >
            {t(c.key)}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto pb-6">
        {category === 'general' && (
          <>
            <Section title={t('catGeneral')}>
              <div className="space-y-3">
                <SettingRow label={t('langLabel')}>
                  <Segmented
                    value={currentLocale}
                    options={[
                      { id: 'zh', label: t('langZh') },
                      { id: 'en', label: t('langEn') },
                    ]}
                    onChange={(val) => {
                      const nextLang = val as MobileLocale;
                      setLocale(nextLang);
                      commit({ language: nextLang === 'zh' ? 'zh-CN' : 'en-US', mobileLanguage: nextLang });
                    }}
                  />
                </SettingRow>

                <SettingRow label={t('themeLabel')}>
                  <Segmented
                    value={themeMode}
                    options={[
                      { id: 'light', label: t('themeLight') },
                      { id: 'dark', label: t('themeDark') },
                      { id: 'system', label: t('themeSystem') },
                    ]}
                    onChange={(val) => {
                      const nextTheme = val as MobileThemeMode;
                      setThemeMode(nextTheme);
                      commit({ mobileTheme: nextTheme });
                    }}
                  />
                </SettingRow>
                <SettingRow label={t('hapticFeedbackLabel')} hint={t('hapticFeedbackHint')}>
                  <Toggle checked={hapticEnabled} onChange={setHapticEnabled} />
                </SettingRow>


                <SettingRow label={t('closeBehaviorLabel')} hint={t('closeBehaviorHint')}>
                  <Segmented
                    value={settings.closeBehavior}
                    options={[
                      { id: 'tray', label: t('closeBehaviorTray') },
                      { id: 'quit', label: t('closeBehaviorQuit') },
                    ]}
                    onChange={(closeBehavior) => commit({ closeBehavior: closeBehavior as PublicSettings['closeBehavior'] })}
                  />
                </SettingRow>

                <SettingRow label={t('timeoutLabel')} hint={t('timeoutHint')}>
                  <NumberField
                    value={settings.engineTurnTimeoutMin}
                    min={0}
                    max={720}
                    onCommit={(engineTurnTimeoutMin) => commit({ engineTurnTimeoutMin })}
                  />
                </SettingRow>
              </div>
            </Section>
          </>
        )}

        {category === 'permissions' && (
          <>
            <Section title={t('catPermissions')}>
              <div className="space-y-3">
                <SettingRow label={t('permDefaultPlan')}>
                  <Segmented
                    value={settings.defaultPlanMode ? 'plan' : 'agent'}
                    options={[
                      { id: 'agent', label: t('permModeAgent') },
                      { id: 'plan', label: t('permModePlan') },
                    ]}
                    onChange={(v) => commit({ defaultPlanMode: v === 'plan' })}
                  />
                </SettingRow>
                <SettingRow label={t('permDefaultMode')}>
                  <Segmented
                    value={settings.defaultPermissionMode}
                    options={[
                      { id: 'default', label: t('permAsk') },
                      { id: 'auto', label: t('permAuto') },
                      { id: 'yolo', label: 'YOLO' },
                    ]}
                    onChange={(defaultPermissionMode) => commit({ defaultPermissionMode: defaultPermissionMode as PublicSettings['defaultPermissionMode'] })}
                  />
                </SettingRow>
              </div>
            </Section>
          </>
        )}

        {category === 'context' && (
          <>
            <Section title={t('catContext')}>
              <div className="space-y-3">
                <SettingRow label={t('autoCompactRatio')} hint={t('autoCompactRatioHint')}>
                  <Segmented
                    value={String(settings.autoCompactRatio)}
                    options={[
                      { id: '0', label: t('close') },
                      { id: '50', label: '50%' },
                      { id: '60', label: '60%' },
                      { id: '70', label: '70%' },
                      { id: '80', label: '80%' },
                      { id: '90', label: '90%' },
                      { id: '95', label: '95%' },
                    ]}
                    onChange={(v) => commit({ autoCompactRatio: Number(v) })}
                  />
                </SettingRow>
              </div>
            </Section>
          </>
        )}

        {category === 'engines' && (
          <>
            <Section title={t('engineOrder')}>
              <div className="overflow-hidden rounded-xl border border-line bg-bg shadow-sm">
                {settings.engineOrder.map((id, i) => (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-2 px-3 py-2.5"
                    style={{ borderTop: i > 0 ? '1px solid var(--line)' : undefined, background: i % 2 === 0 ? 'var(--bg-panel)' : 'var(--bg)' }}
                  >
                    <span className="flex min-w-0 items-center gap-2 text-[12.5px] text-ink">
                      <EngineIcon engine={id} size={14} className="shrink-0" />
                      <span className="truncate font-medium">{ENGINE_LABELS[id] ?? id}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <button
                        onClick={() => moveEngine(i, -1)}
                        disabled={i === 0}
                        className="rounded-md p-1 text-ink-soft hover:bg-bg-hover disabled:opacity-30"
                        aria-label="上移"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        onClick={() => moveEngine(i, 1)}
                        disabled={i === settings.engineOrder.length - 1}
                        className="rounded-md p-1 text-ink-soft hover:bg-bg-hover disabled:opacity-30"
                        aria-label="下移"
                      >
                        <ArrowDown size={14} />
                      </button>
                    </span>
                  </div>
                ))}
              </div>
              <p className="mt-1.5 text-[11px] text-ink-faint">
                {t('engineOrderHint')}
              </p>
            </Section>

            <Section title={t('engineDefaults')}>
              <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-1">
                {settings.engineOrder.map((id) => (
                  <button
                    key={id}
                    onClick={() => setSelectedEngine(id)}
                    className={`shrink-0 rounded-lg border border-line px-3 py-1.5 text-[12.5px] transition ${
                      selectedEngine === id
                        ? 'bg-bg-active font-medium text-ink shadow-sm'
                        : 'bg-bg-panel font-normal text-ink-soft hover:bg-bg-hover'
                    }`}
                  >
                    {ENGINE_LABELS[id] ?? id}
                  </button>
                ))}
              </div>

              {catalogLoading ? (
                <div className="mt-3 rounded-xl border border-line bg-bg px-4 py-4 text-[12px] text-ink-faint shadow-sm">
                  {t('loading')}
                </div>
              ) : (
                <div className="mt-3 space-y-3">
                  <SettingRow label={t('engineDefaultModel')}>
                    <select
                      value={engineDef.modelId ?? ''}
                      onChange={(e) => {
                        const modelId = e.target.value;
                        commit({ engineDefaults: { ...settings.engineDefaults, [selectedEngine]: { ...engineDef, modelId: modelId || undefined, effort: '' } } });
                      }}
                      className="max-w-full rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink outline-none"
                    >
                      <option value="">{t('langAuto')}</option>
                      {engineModels.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </SettingRow>
                  <SettingRow label={t('engineDefaultEffort')}>
                    <select
                      value={engineDef.effort ?? ''}
                      onChange={(e) => {
                        const effort = e.target.value;
                        commit({ engineDefaults: { ...settings.engineDefaults, [selectedEngine]: { ...engineDef, effort: effort || undefined } } });
                      }}
                      disabled={!engineEfforts.length}
                      className="max-w-full rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink outline-none disabled:opacity-40"
                    >
                      <option value="">{t('langAuto')}</option>
                      {engineEfforts.map((ef) => (
                        <option key={ef} value={ef}>
                          {ef}
                        </option>
                      ))}
                    </select>
                  </SettingRow>
                </div>
              )}
            </Section>
          </>
        )}

        {category === 'notifications' && (
          <>
            <Section title={t('catNotifications')}>
              <div className="space-y-3">
                <SettingRow label={t('notiTaskComplete')}>
                  <Toggle checked={settings.notifications.taskComplete} onChange={(v) => commit({ notifications: { ...settings.notifications, taskComplete: v } })} />
                </SettingRow>
                <SettingRow label={t('notiQuestion')}>
                  <Toggle checked={settings.notifications.question} onChange={(v) => commit({ notifications: { ...settings.notifications, question: v } })} />
                </SettingRow>
                <SettingRow label={t('notiError')}>
                  <Toggle checked={settings.notifications.error} onChange={(v) => commit({ notifications: { ...settings.notifications, error: v } })} />
                </SettingRow>
              </div>
            </Section>

            <PushSettings key={pushRefreshKey} />
            <PushDeviceManager onChanged={() => setPushRefreshKey((k) => k + 1)} />
          </>
        )}

        {category === 'tools' && (
          <>
            <Section title={t('catTools')}>
              <div className="space-y-3">
                <SettingRow label={t('toolVision')}>
                  <Toggle checked={settings.vision.enabled} onChange={(v) => commit({ vision: { ...settings.vision, enabled: v } })} />
                </SettingRow>
                <SettingRow label={t('toolBrowser')}>
                  <Toggle checked={settings.browserUse.enabled} onChange={(v) => commit({ browserUse: { ...settings.browserUse, enabled: v } })} />
                </SettingRow>
                {settings.browserUse.enabled && (
                  <SettingRow label={t('toolBrowserMode')}>
                    <Segmented
                      value={settings.browserUse.mode}
                      options={[
                        { id: 'managed', label: t('toolBrowserManaged') },
                        { id: 'everyday', label: t('toolBrowserEveryday') },
                        { id: 'builtin', label: t('toolBrowserBuiltin') },
                      ]}
                      onChange={(mode) => commit({ browserUse: { ...settings.browserUse, mode: mode as PublicSettings['browserUse']['mode'] } })}
                    />
                  </SettingRow>
                )}
                <SettingRow label={t('toolComputer')}>
                  <Toggle checked={settings.computerUse} onChange={(v) => commit({ computerUse: v })} />
                </SettingRow>
                {settings.computerUse && (
                  <SettingRow label={t('toolComputerMode')}>
                    <Segmented
                      value={settings.computerUseMode}
                      options={[
                        { id: 'foreground', label: t('toolComputerForeground') },
                        { id: 'background', label: t('toolComputerBackground') },
                      ]}
                      onChange={(computerUseMode) => commit({ computerUseMode: computerUseMode as PublicSettings['computerUseMode'] })}
                    />
                  </SettingRow>
                )}
                <SettingRow label="Kimi KAP">
                  <Toggle checked={settings.kimiPreferKap} onChange={(v) => commit({ kimiPreferKap: v })} />
                </SettingRow>
                {settings.dshEnabled !== undefined && (
                  <SettingRow label="DSH">
                    <Toggle checked={settings.dshEnabled} onChange={(v) => commit({ dshEnabled: v })} />
                  </SettingRow>
                )}

                <div className="pt-2">
                  <SettingRow label={t('sttTitle')}>
                    <Toggle
                      checked={!!settings.stt?.enabled}
                      onChange={(v) =>
                        commit({
                          stt: {
                            ...(settings.stt ?? {
                              provider: 'gemini-vertex',
                              languageCodes: ['cmn-Hans-CN', 'en-US'],
                              customVocabulary: [],
                            }),
                            enabled: v,
                          },
                        })
                      }
                    />
                  </SettingRow>
                </div>

                {settings.stt?.enabled && (
                  <div className="space-y-3 rounded-xl border border-line bg-bg p-3 shadow-sm">
                    <SettingRow label={t('sttProvider')}>
                      <Segmented
                        value={settings.stt.provider}
                        options={[
                          { id: 'tencent-asr', label: t('sttProviderTencent') },
                          { id: 'gemini-vertex', label: t('sttProviderVertex') },
                          { id: 'openai-compatible', label: t('sttProviderOpenAI') },
                          { id: 'native', label: t('sttProviderNative') },
                        ]}
                        onChange={(p) =>
                          commit({
                            stt: {
                              ...settings.stt,
                              provider: p as PublicSTTSettings['provider'],
                            },
                          })
                        }
                      />
                    </SettingRow>

                    {settings.stt.provider === 'tencent-asr' && (
                      <div className="space-y-3 pt-1">
                        <SettingRow label={t('sttTencentSecretId')}>
                          <input
                            type="text"
                            value={settings.stt.tencentAsr?.secretId ?? ''}
                            onChange={(e) =>
                              commit({
                                stt: {
                                  ...settings.stt,
                                  tencentAsr: {
                                    ...settings.stt?.tencentAsr,
                                    secretId: e.target.value.trim(),
                                  },
                                },
                              })
                            }
                            placeholder="AKID..."
                            className="w-48 rounded-lg border border-line bg-bg px-2.5 py-1 text-[12px] font-mono text-ink outline-none"
                          />
                        </SettingRow>

                        <SettingRow label={t('sttTencentSecretKey')}>
                          <input
                            type="password"
                            onChange={(e) =>
                              commit({
                                stt: {
                                  ...settings.stt,
                                  tencentAsr: {
                                    ...settings.stt?.tencentAsr,
                                    secretKey: e.target.value.trim(),
                                  },
                                },
                              })
                            }
                            placeholder={settings.stt.tencentAsr?.hasSecretKey ? '已配置 (输入可覆盖)' : '••••••••••••••••'}
                            className="w-48 rounded-lg border border-line bg-bg px-2.5 py-1 text-[12px] font-mono text-ink outline-none"
                          />
                        </SettingRow>

                        <SettingRow label={t('sttTencentAppId')}>
                          <input
                            type="text"
                            value={settings.stt.tencentAsr?.appId ?? ''}
                            onChange={(e) =>
                              commit({
                                stt: {
                                  ...settings.stt,
                                  tencentAsr: {
                                    ...settings.stt?.tencentAsr,
                                    appId: e.target.value.trim(),
                                  },
                                },
                              })
                            }
                            placeholder="1250000000"
                            className="w-48 rounded-lg border border-line bg-bg px-2.5 py-1 text-[12px] text-ink outline-none"
                          />
                        </SettingRow>
                      </div>
                    )}

                    {settings.stt.provider === 'gemini-vertex' && (
                      <>
                        {/* 连接路由偏好（本机设置，存手机 localStorage，不写桌面） */}
                        <SettingRow label={t('sttRoute')}>
                          <Segmented
                            value={sttMode}
                            options={[
                              { id: 'auto', label: t('sttRouteAuto') },
                              { id: 'direct', label: t('sttRouteDirect') },
                              { id: 'relay', label: t('sttRouteRelay') },
                            ]}
                            onChange={(m) => setSttMode(m as 'auto' | 'direct' | 'relay')}
                          />
                        </SettingRow>

                        {/* Service Account 证书导入卡 */}
                        <div className="rounded-lg border border-line bg-bg-panel p-3">
                          <input
                            ref={vertexFileInputRef}
                            type="file"
                            accept=".json,application/json"
                            className="hidden"
                            onChange={handleImportVertexJson}
                          />
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[12px] font-medium text-ink">
                              {settings.stt.vertex?.hasPrivateKey ? t('sttCertImported') : t('sttCertTitle')}
                            </span>
                            <button
                              disabled={importingJson}
                              onClick={() => vertexFileInputRef.current?.click()}
                              className="flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition active:scale-95"
                              style={{
                                background: 'var(--accent)',
                                color: '#fff',
                              }}
                            >
                              {importingJson ? <BrandSpinner size={12} /> : '📁 ' + t('sttImportJson')}
                            </button>
                          </div>

                          <div className="mt-2 text-[11.5px] text-ink-soft">
                            {settings.stt.vertex?.hasPrivateKey ? (
                              <div className="space-y-0.5 font-mono text-[11px] text-ok">
                                <div>✓ {settings.stt.vertex.clientEmail}</div>
                                <div className="text-ink-faint">Project: {settings.stt.vertex.projectId}</div>
                              </div>
                            ) : (
                              <div className="text-[11px] text-warn">
                                {t('sttCertMissing')}
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Location 配置 */}
                        <SettingRow label={t('sttLocation')}>
                          <input
                            type="text"
                            value={settings.stt.vertex?.location ?? 'global'}
                            onChange={(e) =>
                              commit({
                                stt: {
                                  ...settings.stt,
                                  vertex: {
                                    ...settings.stt?.vertex,
                                    location: e.target.value.trim(),
                                  },
                                },
                              })
                            }
                            placeholder="global"
                            className="w-36 rounded-lg border border-line bg-bg px-2 py-1 text-right text-[12px] text-ink outline-none"
                          />
                        </SettingRow>

                        {/* 语言选择 */}
                        <SettingRow label={t('sttLanguages')}>
                          <select
                            value={(settings.stt.languageCodes || []).join(',')}
                            onChange={(e) => {
                              const codes = e.target.value ? e.target.value.split(',') : ['cmn-Hans-CN', 'en-US'];
                              commit({
                                stt: {
                                  ...settings.stt,
                                  languageCodes: codes,
                                },
                              });
                            }}
                            className="rounded-lg border border-line bg-bg px-2 py-1 text-[12px] text-ink outline-none"
                          >
                            <option value="cmn-Hans-CN,en-US">中英混说 (cmn-Hans-CN + en-US)</option>
                            <option value="cmn-Hans-CN">普通话 (cmn-Hans-CN)</option>
                            <option value="en-US">English (en-US)</option>
                            <option value="ja-JP">日本語 (ja-JP)</option>
                          </select>
                        </SettingRow>

                        {/* 专有名词偏置 */}
                        <div>
                          <div className="mb-1 text-[12px] text-ink-soft">{t('sttCustomVocabulary')}</div>
                          <input
                            type="text"
                            value={(settings.stt.customVocabulary || []).join(', ')}
                            onChange={(e) => {
                              const raw = e.target.value;
                              const terms = raw
                                .split(/[,，]/)
                                .map((s) => s.trim())
                                .filter(Boolean);
                              commit({
                                stt: {
                                  ...settings.stt,
                                  customVocabulary: terms,
                                },
                              });
                            }}
                            placeholder={t('sttCustomVocabularyHint')}
                            className="w-full rounded-lg border border-line bg-bg px-2.5 py-1.5 text-[12px] text-ink outline-none"
                          />
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            </Section>
          </>
        )}

        {category === 'info' && (
          <>
            <Section title={t('deviceInfo')}>
              <div className="overflow-hidden rounded-xl border border-line bg-bg shadow-sm">
                {rows.map(([k, v], i) => (
                  <div
                    key={k}
                    className="flex items-baseline justify-between gap-3 px-3 py-2.5 text-[12.5px]"
                    style={{ background: i % 2 === 0 ? 'var(--bg-panel)' : 'var(--bg)' }}
                  >
                    <span className="text-ink-soft">{k}</span>
                    <span className="min-w-0 truncate font-mono text-[11px] text-ink">{v}</span>
                  </div>
                ))}
              </div>
            </Section>

            <div className="mt-5 rounded-xl border border-line bg-bg p-3 text-[11.5px] text-ink-faint shadow-sm">
              {t('transferCodeHint')}
            </div>

            <button
              onClick={() => void copyTransferCode()}
              disabled={copying || connState !== 'ready'}
              className="mt-3 w-full rounded-xl py-2.5 text-[13.5px] font-medium text-white shadow-sm transition active:scale-[0.99]"
              style={{ background: 'var(--accent)', opacity: copying || connState !== 'ready' ? 0.5 : 1 }}
            >
              {copying ? t('loading') : t('copyTransfer')}
            </button>

            <button
              onClick={() => {
                if (!window.confirm(t('unpairConfirm'))) return;
                unpair();
                location.hash = '#pair';
              }}
              className="mt-4 w-full rounded-xl border border-err/40 bg-bg py-2.5 text-[13.5px] font-medium text-err shadow-sm transition hover:bg-err/5 active:scale-[0.99]"
            >
              {t('unpairBtn')}
            </button>

            <div className="mt-6 pb-2 text-center text-[10.5px] text-ink-faint">
              CyberSlots Remote
            </div>
          </>
        )}
      </div>
    </div>
  );
}
