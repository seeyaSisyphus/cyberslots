/**
 * SettingsWebBrowser — 设置页「工具」分类下的内置浏览器配置模块（方案 §11）。
 *
 * 覆盖 settings.browser 全部可编辑字段：链接打开方式 / 登录态共享粒度 /
 * URL 归属规则表 / 信任证书列表 / 数据清理（全部 partition）/ 高级项
 * （tab 上限、视图 LRU、视口档位、DevTools 模式、批注默认行为、NTLM 白名单）。
 * 全页实时保存：每个控件改动直接 commit 整个 browser 对象
 * （SettingsStore.set 经 sanitizeBrowserSettings 逐字段校验兜底）。
 */

import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';

import type { AppSettings } from '@shared/types';
import type { WebBrowserSettings, WebChromeProfile, WebOwnershipRule, WebPasswordSnapshot, WebPermission, WebPermissionPolicy, WebViewportPreset } from '@shared/webBrowser';
import { WEB_VIEWPORT_PRESETS } from '@shared/webBrowser';
import { useT } from '../i18n';
import { confirmAction } from '../store/confirmStore';
import { useChatStore } from '../store/chatStore';
import { Section, Segmented, Toggle } from './SettingsView';
import { IconButton } from './IconButton';
import { Select } from './Select';

interface WebBrowserPaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

const INPUT_CLS =
  'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-faint';
const MONO_INPUT_CLS =
  'rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] outline-none placeholder:text-ink-faint';
const SELECT_CLS = 'rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none';
const ROW_DEL_CLS =
  'flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-err';

/** 权限设置行（§7.4）：常见浏览器权限的 allow/deny/ask 三态。 */
const PERMISSION_ROWS: { id: WebPermission; labelKey: 'webPermGeolocation' | 'webPermNotifications' | 'webPermMedia' | 'webPermPointerLock' | 'webPermFullscreen' | 'webPermOpenExternal' }[] = [
  { id: 'geolocation', labelKey: 'webPermGeolocation' },
  { id: 'notifications', labelKey: 'webPermNotifications' },
  { id: 'media', labelKey: 'webPermMedia' },
  { id: 'pointerLock', labelKey: 'webPermPointerLock' },
  { id: 'fullscreen', labelKey: 'webPermFullscreen' },
  { id: 'openExternal', labelKey: 'webPermOpenExternal' },
];

/** 1–20 数字输入：草稿态 blur/Enter 提交，非法输入回退当前值（同 engineTurnTimeout 模式）。 */
function LimitField({ label, value, onCommit }: { label: string; value: number; onCommit: (n: number) => void }): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const save = (): void => {
    const raw = draft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(20, n)) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <label className="flex items-center gap-2">
      <span className="text-ui font-medium">{label}</span>
      <input
        value={draft}
        inputMode="numeric"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        className="w-16 rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-ui outline-none"
      />
    </label>
  );
}

export function WebBrowserSection({ settings, commit }: WebBrowserPaneProps): JSX.Element {
  const t = useT();
  const browser = settings.browser;
  /** 整对象替换式提交（与 trustCert 等主进程直写路径同构）。 */
  const patch = (p: Partial<WebBrowserSettings>): void => commit({ browser: { ...browser, ...p } });

  // 新规则草稿：pattern 非空才提交（sanitize 会丢弃空 pattern 行）。
  const [ruleDraft, setRuleDraft] = useState('');
  const [ruleKind, setRuleKind] = useState<WebOwnershipRule['kind']>('local');
  const addRule = (): void => {
    const pattern = ruleDraft.trim().toLowerCase();
    if (!pattern) return;
    patch({ ownershipRules: [...browser.ownershipRules, { pattern, kind: ruleKind }] });
    setRuleDraft('');
  };

  // NTLM 白名单草稿：输入过程不落盘，blur/Enter 提交（同 browserNavWhitelist 模式）。
  const [ntlmDraft, setNtlmDraft] = useState(browser.ntlmWhitelist);
  useEffect(() => setNtlmDraft(browser.ntlmWhitelist), [browser.ntlmWhitelist]);
  const commitNtlm = (): void => {
    if (ntlmDraft !== browser.ntlmWhitelist) patch({ ntlmWhitelist: ntlmDraft });
  };

  // 数据清理：busy 防重入，done 短暂反馈；清站点数据（含 cookies）二次确认。
  const [clearState, setClearState] = useState<'idle' | 'busy' | 'done'>('idle');
  const runClear = (keepCookies: boolean): void => {
    if (clearState === 'busy') return;
    const doClear = (): void => {
      setClearState('busy');
      // 全量会话的 root/sessionId 上送主进程，按 partition 命名规则复原存量分区
      // （含没有存活视图的分区；两种 scope 命名都覆盖）。
      const sessions = useChatStore.getState().sessions;
      const roots = [...new Set(sessions.map((s) => s.cwd))];
      void window.cyberslots
        .webClearAllData({ roots, sessionIds: sessions.map((s) => s.id), keepCookies })
        .catch(() => undefined)
        .finally(() => {
          setClearState('done');
          setTimeout(() => setClearState('idle'), 1500);
        });
    };
    if (keepCookies) {
      doClear();
      return;
    }
    void confirmAction({ message: t('webClearAllConfirm'), danger: true }).then((ok) => {
      if (ok) doClear();
    });
  };

  // Chrome 数据导入：枚举本机 Chrome/Edge profiles；历史与书签可分别勾选。
  const [chromeProfiles, setChromeProfiles] = useState<WebChromeProfile[]>([]);
  const [chromeProfileId, setChromeProfileId] = useState('');
  const [importKinds, setImportKinds] = useState({ history: true, bookmarks: true });
  const [importState, setImportState] = useState<'idle' | 'busy'>('idle');
  const [importMsg, setImportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    void window.cyberslots.webChromeProfiles().then((list) => {
      setChromeProfiles(list);
      setChromeProfileId((prev) => prev || list[0]?.id || '');
    }).catch(() => undefined);
  }, []);
  const selectedProfile = chromeProfiles.find((p) => p.id === chromeProfileId);
  const runChromeImport = (): void => {
    if (importState === 'busy' || !selectedProfile) return;
    const kinds: Array<'history' | 'bookmarks'> = [];
    if (importKinds.history && selectedProfile.hasHistory) kinds.push('history');
    if (importKinds.bookmarks && selectedProfile.hasBookmarks) kinds.push('bookmarks');
    if (!kinds.length) return;
    setImportState('busy');
    setImportMsg(null);
    void window.cyberslots
      .webChromeImport({ profileId: selectedProfile.id, kinds })
      .then((r) => {
        const parts = [
          r.historyImported > 0 ? t('webChromeImportHistoryDone', { n: r.historyImported }) : '',
          r.bookmarksImported > 0 ? t('webChromeImportBookmarksDone', { n: r.bookmarksImported }) : '',
        ].filter(Boolean);
        const text = r.ok
          ? (parts.length ? parts.join(' · ') : t('webChromeImportNothing'))
          : [parts.join(' · '), r.errors.join('；')].filter(Boolean).join(' · ');
        setImportMsg({ ok: r.ok, text });
      })
      .catch(() => setImportMsg({ ok: false, text: t('webChromeImportFail') }))
      .finally(() => setImportState('idle'));
  };

  // 密码管理器（V2）：快照懒加载，变更操作一律用 IPC 返回的新快照直替
  // （渲染层只见 origin/username，不见密码本体——安全红线）。
  const [pwSnap, setPwSnap] = useState<WebPasswordSnapshot | null>(null);
  useEffect(() => {
    void window.cyberslots.webPasswordList().then(setPwSnap).catch(() => undefined);
  }, []);
  const pwClearAll = (): void => {
    void confirmAction({ message: t('webPwClearConfirm'), danger: true }).then((ok) => {
      if (!ok) return;
      void window.cyberslots.webPasswordClear().then(setPwSnap).catch(() => undefined);
    });
  };

  return (
    <div className="space-y-7">
      {/* 通用 */}
      <Section title={t('settingsGeneral')}>
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('webSetUrlOpen')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetUrlOpenHint')}</div>
          <div className="mt-2">
            <Segmented
              value={browser.urlOpenPreference}
              options={[
                { id: 'internal', label: t('webSetUrlInternal') },
                { id: 'external', label: t('webSetUrlExternal') },
                { id: 'ask', label: t('webSetUrlAsk') },
              ]}
              onChange={(v) => patch({ urlOpenPreference: v as WebBrowserSettings['urlOpenPreference'] })}
            />
          </div>
        </div>

        <div className="mt-3 rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('webSecPermissions')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSecPermissionsHint')}</div>
          <div className="mt-2 space-y-2">
            {PERMISSION_ROWS.map((row) => (
              <div key={row.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 flex-1 truncate text-[12px] text-ink-soft">{t(row.labelKey)}</span>
                <Segmented
                  value={browser.permissions?.[row.id] ?? 'ask'}
                  options={[
                    { id: 'allow', label: t('webPermAllow') },
                    { id: 'ask', label: t('webPermAsk') },
                    { id: 'deny', label: t('webPermDeny') },
                  ]}
                  onChange={(v) => patch({ permissions: { ...(browser.permissions ?? {}), [row.id]: v as WebPermissionPolicy } })}
                />
              </div>
            ))}
          </div>
        </div>

        <div className="mt-3 flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t('webSetPageNotify')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetPageNotifyHint')}</div>
          </div>
          <Toggle checked={browser.pageNotifications} onChange={(v) => patch({ pageNotifications: v })} />
        </div>
      </Section>

      {/* Chrome 数据导入（历史 → 地址栏建议；书签 → 内置浏览器书签条） */}
      <Section title={t('webChromeImportSection')}>
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('webChromeImportSource')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webChromeImportHint')}</div>
          <Select
            value={chromeProfileId}
            onChange={(v) => setChromeProfileId(v)}
            className={`${SELECT_CLS} mt-2 w-full`}
          >
            {chromeProfiles.length === 0 && <option value="">{t('webChromeImportNoProfile')}</option>}
            {chromeProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.browserLabel} — {p.profileName}
              </option>
            ))}
          </Select>

          <div className="mt-3 space-y-1.5">
            <label className={`flex items-center gap-2 text-[12px] ${selectedProfile?.hasHistory ? 'text-ink' : 'opacity-40'}`}>
              <input
                type="checkbox"
                checked={importKinds.history}
                disabled={!selectedProfile?.hasHistory || importState === 'busy'}
                onChange={(e) => setImportKinds((v) => ({ ...v, history: e.target.checked }))}
              />
              {t('webChromeImportHistory')}
            </label>
            <label className={`flex items-center gap-2 text-[12px] ${selectedProfile?.hasBookmarks ? 'text-ink' : 'opacity-40'}`}>
              <input
                type="checkbox"
                checked={importKinds.bookmarks}
                disabled={!selectedProfile?.hasBookmarks || importState === 'busy'}
                onChange={(e) => setImportKinds((v) => ({ ...v, bookmarks: e.target.checked }))}
              />
              {t('webChromeImportBookmarks')}
            </label>
          </div>

          <button
            type="button"
            disabled={!selectedProfile || importState === 'busy'}
            onClick={runChromeImport}
            className="mt-3 rounded-lg border border-line px-3 py-1.5 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
          >
            {importState === 'busy' ? t('webChromeImporting') : t('webChromeImportRun')}
          </button>
          {importMsg && (
            <div className={`mt-2 text-[11.5px] leading-5 ${importMsg.ok ? 'text-ink-soft' : 'text-err'}`}>
              {importMsg.text}
            </div>
          )}
          <div className="mt-2 text-[11px] leading-5 text-ink-faint">{t('webChromeImportPrivacy')}</div>
        </div>
      </Section>

      {/* 密码（V2 密码管理器） */}
      <Section title={t('webSecPassword')}>
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('webSetPwManager')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetPwManagerHint')}</div>
            </div>
            <Toggle checked={browser.passwordManager} onChange={(v) => patch({ passwordManager: v })} />
          </div>

          {pwSnap && !pwSnap.available && (
            <div className="rounded-xl border border-line px-4 py-3 text-[11.5px] text-ink-faint">
              {t('webPwUnavailable')}
            </div>
          )}

          {pwSnap?.available && (
            <div className="rounded-xl border border-line px-4 py-3">
              <div className="flex items-center justify-between">
                <div className="text-ui font-medium">{t('webPwSavedList')}</div>
                {pwSnap.entries.length > 0 && (
                  <button
                    type="button"
                    onClick={pwClearAll}
                    className="rounded-lg border border-err/40 bg-err/10 px-2.5 py-1 text-[12px] text-err transition hover:bg-err/20"
                  >
                    {t('webPwClearAll')}
                  </button>
                )}
              </div>
              {pwSnap.entries.length === 0 ? (
                <div className="mt-2 text-[11.5px] text-ink-faint">{t('webPwEmpty')}</div>
              ) : (
                <div className="mt-2 space-y-1.5">
                  {pwSnap.entries.map((e) => (
                    <div key={e.id} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-soft" title={e.origin}>
                        {e.origin}
                      </span>
                      <span className="shrink-0 text-[12px] text-ink-soft">{e.username || t('webPwNoUsername')}</span>
                      <span className="shrink-0 text-[11px] text-ink-faint">
                        {t('webPwLastUsed', { time: new Date(e.lastUsed).toLocaleString() })}
                      </span>
                      <IconButton
                        bare
                        label={t('webPwRemove')}
                        onClick={() => void window.cyberslots.webPasswordDelete(e.id).then(setPwSnap).catch(() => undefined)}
                        className={ROW_DEL_CLS}
                      >
                        <Trash2 size={13} />
                      </IconButton>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {pwSnap?.available && (
            <div className="rounded-xl border border-line px-4 py-3">
              <div className="text-ui font-medium">{t('webPwBlacklist')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webPwBlacklistHint')}</div>
              {pwSnap.blacklist.length === 0 ? (
                <div className="mt-2 text-[11.5px] text-ink-faint">{t('webPwBlacklistEmpty')}</div>
              ) : (
                <div className="mt-2 space-y-1.5">
                  {pwSnap.blacklist.map((origin) => (
                    <div key={origin} className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-soft" title={origin}>
                        {origin}
                      </span>
                      <IconButton
                        bare
                        label={t('webPwBlacklistRemove')}
                        onClick={() => void window.cyberslots.webPasswordBlacklistRemove(origin).then(setPwSnap).catch(() => undefined)}
                        className={ROW_DEL_CLS}
                      >
                        <Trash2 size={13} />
                      </IconButton>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </Section>

      {/* 页面与归属 */}
      <Section title={t('webSecOwnership')}>
        <div className="space-y-3">
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetRules')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetRulesHint')}</div>
            {browser.ownershipRules.length > 0 && (
              <div className="mt-2 space-y-1.5">
                {browser.ownershipRules.map((rule, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <input
                      value={rule.pattern}
                      spellCheck={false}
                      placeholder={t('webSetRulePlaceholder')}
                      onChange={(e) =>
                        patch({ ownershipRules: browser.ownershipRules.map((r, j) => (j === i ? { ...r, pattern: e.target.value } : r)) })
                      }
                      className={`${MONO_INPUT_CLS} min-w-0 flex-1`}
                    />
                    <Select
                      value={rule.kind}
                      onChange={(v) =>
                        patch({
                          ownershipRules: browser.ownershipRules.map((r, j) =>
                            j === i ? { ...r, kind: v as WebOwnershipRule['kind'] } : r,
                          ),
                        })
                      }
                      className={SELECT_CLS}
                    >
                      <option value="local">{t('webKindLocal')}</option>
                      <option value="env">{t('webKindEnv')}</option>
                    </Select>
                    <IconButton
                      bare
                      label={t('webSetRuleRemove')}
                      onClick={() => patch({ ownershipRules: browser.ownershipRules.filter((_, j) => j !== i) })}
                      className={ROW_DEL_CLS}
                    >
                      <Trash2 size={13} />
                    </IconButton>
                  </div>
                ))}
              </div>
            )}
            {/* 添加行 */}
            <div className="mt-2 flex items-center gap-2">
              <input
                value={ruleDraft}
                spellCheck={false}
                placeholder={t('webSetRulePlaceholder')}
                onChange={(e) => setRuleDraft(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && addRule()}
                className={`${MONO_INPUT_CLS} min-w-0 flex-1`}
              />
              <Select value={ruleKind} onChange={(v) => setRuleKind(v as WebOwnershipRule['kind'])} className={SELECT_CLS}>
                <option value="local">{t('webKindLocal')}</option>
                <option value="env">{t('webKindEnv')}</option>
              </Select>
              <button
                type="button"
                disabled={!ruleDraft.trim()}
                onClick={addRule}
                className="flex shrink-0 items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
              >
                <Plus size={13} />
                {t('webSetRuleAdd')}
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetCerts')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetCertsHint')}</div>
            {browser.trustedCerts.length === 0 ? (
              <div className="mt-2 text-[11.5px] text-ink-faint">{t('webSetCertsEmpty')}</div>
            ) : (
              <div className="mt-2 space-y-1.5">
                {browser.trustedCerts.map((c, i) => (
                  <div key={`${c.host}-${c.fingerprint}`} className="flex items-center gap-2">
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-soft"
                      title={`${c.host}\n${c.fingerprint}`}
                    >
                      {c.host} · {c.fingerprint.slice(0, 24)}…
                    </span>
                    <IconButton
                      bare
                      label={t('webSetCertRemove')}
                      onClick={() => patch({ trustedCerts: browser.trustedCerts.filter((_, j) => j !== i) })}
                      className={ROW_DEL_CLS}
                    >
                      <Trash2 size={13} />
                    </IconButton>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Section>

      {/* 登录与数据 */}
      <Section title={t('webSecData')}>
        <div className="space-y-3">
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetPartition')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetPartitionHint')}</div>
            <div className="mt-2">
              <Segmented
                value={browser.partitionScope}
                options={[
                  { id: 'project', label: t('webSetPartitionProject') },
                  { id: 'session', label: t('webSetPartitionSession') },
                ]}
                onChange={(v) => patch({ partitionScope: v as WebBrowserSettings['partitionScope'] })}
              />
            </div>
          </div>

          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetDataCleanup')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webClearAllHint')}</div>
            <div className="mt-2.5 flex items-center gap-2">
              <button
                type="button"
                disabled={clearState === 'busy'}
                onClick={() => runClear(true)}
                className="rounded-lg border border-line px-3 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('webClearAllCache')}
              </button>
              <button
                type="button"
                disabled={clearState === 'busy'}
                onClick={() => runClear(false)}
                className="rounded-lg border border-err/40 bg-err/10 px-3 py-1.5 text-ui text-err transition hover:bg-err/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('webClearAllSiteData')}
              </button>
              {clearState === 'done' && <span className="text-[11.5px] text-ok">{t('webClearDone')}</span>}
            </div>
          </div>
        </div>
      </Section>

      {/* 高级 */}
      <Section title={t('webSecAdvanced')}>
        <div className="space-y-3">
          <div className="rounded-xl border border-line px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <LimitField label={t('webSetTabLimit')} value={browser.tabLimit} onCommit={(n) => patch({ tabLimit: n })} />
              <LimitField label={t('webSetViewLru')} value={browser.viewLruLimit} onCommit={(n) => patch({ viewLruLimit: n })} />
            </div>
            <p className="mt-2 text-[11px] leading-5 text-ink-faint">{t('webSetLimitHint')}</p>
          </div>

          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetViewport')}</div>
            <div className="mt-2">
              <Segmented
                value={browser.viewportDefault}
                options={[
                  { id: 'adaptive', label: t('webSetViewportAdaptive') },
                  ...WEB_VIEWPORT_PRESETS.map((p) => ({
                    id: p.id as string,
                    label: p.id === 'iphone14' ? 'iPhone 14' : p.id === 'ipad' ? 'iPad' : `${p.width}×${p.height}`,
                  })),
                ]}
                onChange={(v) => patch({ viewportDefault: v as WebViewportPreset })}
              />
            </div>
          </div>

          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetDevtools')}</div>
            <div className="mt-2">
              <Segmented
                value={browser.devtoolsMode}
                options={[
                  { id: 'detach', label: t('webSetDevtoolsDetach') },
                  { id: 'bottom', label: t('webSetDevtoolsBottom') },
                  { id: 'right', label: t('webSetDevtoolsRight') },
                ]}
                onChange={(v) => patch({ devtoolsMode: v as WebBrowserSettings['devtoolsMode'] })}
              />
            </div>
          </div>

          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetAnnotateAction')}</div>
            <div className="mt-2">
              <Segmented
                value={browser.annotateDefaultAction}
                options={[
                  { id: 'send', label: t('webSetAnnotateSend') },
                  { id: 'collect', label: t('webSetAnnotateCollect') },
                ]}
                onChange={(v) => patch({ annotateDefaultAction: v as WebBrowserSettings['annotateDefaultAction'] })}
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('webSetEnvConfirm')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetEnvConfirmHint')}</div>
            </div>
            <Toggle checked={browser.envAnnotateConfirm} onChange={(v) => patch({ envAnnotateConfirm: v })} />
          </div>

          <div className="rounded-xl border border-line px-4 py-3">
            <div className="text-ui font-medium">{t('webSetNtlm')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('webSetNtlmHint')}</div>
            <input
              value={ntlmDraft}
              spellCheck={false}
              placeholder="*.corp.example.com, intranet.example.com"
              onChange={(e) => setNtlmDraft(e.target.value)}
              onBlur={commitNtlm}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className={`${INPUT_CLS} mt-2 w-full max-w-md font-mono`}
            />
          </div>
        </div>
      </Section>
    </div>
  );
}
