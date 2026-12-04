/**
 * SettingsEngineCards — 设置页各引擎配置快照、模型可见性与审计/日志卡片。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Eye, EyeOff, RotateCcw, Search } from 'lucide-react';
import type { ClaudeConfigSnapshot, CodexConfigSnapshot, CompatAuditKind, CompatAuditSnapshot, DshConfigSnapshot, EngineCliUpdateResult, EngineCliVersionInfo, EngineId, KimiConfigProvider, KimiConfigSnapshot, OmpCatalog, OmpConfigSnapshot, OpencodeCatalog, OpencodeConfigSnapshot, OpencodeIntegrationEntry, PartialEngineMap } from '@shared/types';
import { engineUsesOpencodeCatalog, kimiProviderAuthKind } from '@shared/engines';
import { codexActiveCustomProvider, codexSnapshotAuthed } from '@shared/engines/codex.manifest';
import { isVersionAboveTestedBaseline, latestTestedVersion } from '@shared/engineCertification';
import { hiddenModelsDeltaForToggle, type HiddenModelsDelta } from '@shared/remote';
import type { ClaudeSkillProposalsProbeResult } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { confirmAction } from '../store/confirmStore';
import { useT, type MsgKey } from '../i18n';
import { ENGINE_LABELS } from './EngineIcon';
import { BrandSpinner } from './brand';
import { fmtCtxWindow } from '@shared/format';
import { filterModelOptions, groupModelOptions } from '@shared/modelCatalog';
import { IconButton } from './IconButton';
import { SettingInfoTip } from './SettingRow';
import { type PaneProps, Toggle } from './SettingsPrimitives';
import { EngineCliUpdateDialog } from './EngineCliUpdateDialog';

export function CardShell({
  title,
  configPath,
  children,
}: {
  title: string;
  configPath: string;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-3 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{title}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={configPath}>
          {configPath}
        </span>
      </div>
      {children}
    </div>
  );
}

export function CodexConfigCard({ snap }: { snap: CodexConfigSnapshot }): JSX.Element {
  const t = useT();
  const activeCustomHasKey = codexActiveCustomProvider(snap)?.hasKey === true;
  const authLabel =
    snap.authMode === 'chatgpt'
      ? t('cfgAuthChatGPT')
      : snap.authMode === 'apikey'
        ? t('cfgAuthApiKey')
        : snap.requiresOpenaiAuth === false || activeCustomHasKey
          ? undefined
          : t('cfgAuthNone');
  const hasCliOrAuth = snap.exists || snap.version !== undefined || codexSnapshotAuthed(snap);
  const activeModel =
    snap.model ??
    snap.catalogModels?.find((m) => m.isDefault)?.slug ??
    snap.catalogModels?.[0]?.slug;
  return (
    <CardShell title="Codex" configPath={snap.configPath}>
      {!hasCliOrAuth ? (
        <div className="text-ui text-ink-faint">{t('cfgNotFound')}</div>
      ) : snap.error ? (
        <div className="text-ui text-err">{snap.error}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {!snap.exists && <ReadonlyRow label="config.toml" value={t('setNotCreatedOptional')} />}
          <ReadonlyRow label={t('cfgActiveModel')} value={`${activeModel ?? '—'}${snap.reasoningEffort ? ` · ${snap.reasoningEffort}` : ''}`} />
          {authLabel && <ReadonlyRow label={t('cfgAuth')} value={authLabel} />}
          <ReadonlyRow label={t('cfgActiveProvider')} value={snap.activeProvider ?? t('setBuiltinOpenai')} />
          {snap.providers.length > 0 ? (
            snap.providers.map((p) => (
              <div key={p.id} className="rounded-lg border border-line bg-bg-input px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{p.name ?? p.id}</span>
                  <span className="rounded-md bg-bg-panel px-1.5 text-[10px] text-ink-faint">{p.wireApi}</span>
                  <span className={`rounded-md px-1.5 text-[10px] ${p.hasKey ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
                    {p.hasKey ? t('cfgKeySet') : `${t('cfgKeyMissing')}${p.envKey ? ` (${p.envKey})` : ''}`}
                  </span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{p.baseUrl}</div>
              </div>
            ))
          ) : (
            <div className="text-[11.5px] text-ink-faint">{t('cfgNoProviders')}</div>
          )}
        </div>
      )}
    </CardShell>
  );
}

export function KimiConfigCard({ snap }: { snap: KimiConfigSnapshot }): JSX.Element {
  const t = useT();
  return (
    <CardShell title="Kimi Code" configPath={snap.configPath}>
      {!snap.exists ? (
        <div className="text-ui text-ink-faint">{t('cfgNotFound')}</div>
      ) : snap.error ? (
        <div className="text-ui text-err">{snap.error}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          <ReadonlyRow label={t('cfgActiveModel')} value={snap.defaultModel ?? '—'} />
          {snap.hasModelAuth === true && <div className="text-[11px] text-ok">{t('cfgModelAuth')}</div>}
          {snap.providers.map((p) => (
            <div key={p.id} className="rounded-lg border border-line bg-bg-input px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="font-medium">{p.id}</span>
                <span className="rounded-md bg-bg-panel px-1.5 text-[10px] text-ink-faint">{p.type}</span>
                <KimiAuthBadge provider={p} />
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{p.baseUrl}</div>
              {p.models.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {p.models.map((m) => (
                    <span key={m.alias} title={m.model} className="rounded-md bg-bg-panel px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft">
                      {m.alias}
                      {m.maxContextSize ? ` · ${Math.round(m.maxContextSize / 1024)}K` : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </CardShell>
  );
}

/** Kimi provider 的认证徽章 —— 判据是 `@shared/engines` 的单一真源谓词（与首启引导同源），
 *  严禁在这里再手写一份「有没有凭据」的判断（OAuth / api_key_env / 子表键 / 云厂商环境凭据都算已认证）。 */
function KimiAuthBadge({ provider }: { provider: KimiConfigProvider }): JSX.Element {
  const t = useT();
  const kind = kimiProviderAuthKind(provider);
  const ok = kind === 'key' || kind === 'auth';
  return (
    <span className={`rounded-md px-1.5 text-[10px] ${ok ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
      {kind === 'key' ? t('cfgKeySet') : kind === 'auth' ? t('cfgAuthReady') : kind === 'conflict' ? t('cfgAuthConflict') : t('cfgKeyMissing')}
    </span>
  );
}

export function ReadonlyRow({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 text-[11px] text-ink-faint">{label}</span>
      <span className="min-w-0 truncate font-mono text-[11.5px] text-ink">{value}</span>
    </div>
  );
}

const OC_METHOD_LABEL: Record<'oauth' | 'key' | 'external' | 'env', MsgKey> = {
  oauth: 'ocAuthMethodOAuth',
  key: 'ocAuthMethodKey',
  external: 'ocAuthMethodExternal',
  env: 'ocAuthMethodEnv',
};

function safeHttpUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function OpencodeConnectionsBlock({ items }: { items: OpencodeIntegrationEntry[] }): JSX.Element {
  const t = useT();
  return (
    <div className="space-y-1 pt-0.5">
      <div className="text-[11px] text-ink-faint">{t('ocConnectionsLabel')}</div>
      {items.map((item) => (
        <div key={item.id} className="rounded-lg border border-line bg-bg-input px-3 py-2">
          {item.connections.map((conn, idx) => {
            const safeAuthUrl = safeHttpUrl(conn.needsAuth?.url);
            return (
              <div key={`${conn.type}-${conn.id}`} className={idx > 0 ? 'mt-1.5 border-t border-line/60 pt-1.5' : ''}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{item.name}</span>
                  <span className="rounded-md bg-bg-panel px-1.5 text-[10px] text-ink-faint">
                    {t(OC_METHOD_LABEL[conn.method])}
                  </span>
                  {conn.label && conn.label !== item.name && (
                    <span className="min-w-0 truncate font-mono text-[10.5px] text-ink-faint">{conn.label}</span>
                  )}
                  {conn.needsAuth && (
                    <span className="rounded-md bg-warn/10 px-1.5 text-[10px] text-warn">
                      {t('ocAuthNeedsReauth')}
                    </span>
                  )}
                </div>
                {conn.needsAuth && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-warn">
                    {conn.needsAuth.message && <span className="min-w-0 break-words">{conn.needsAuth.message}</span>}
                    {safeAuthUrl && (
                      <button
                        type="button"
                        onClick={() => void window.cyberslots?.openIn?.('browser', safeAuthUrl)?.catch?.(() => undefined)}
                        className="shrink-0 rounded-md border border-warn/40 px-1.5 py-0.5 text-[10.5px] text-warn transition hover:bg-warn/10"
                      >
                        {t('ocAuthOpenLink')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** opencode 区块 — 无 provider
 *  管理（凭据/模型完全委托 opencode 自身：zen 免费模型免登录可用）。
 *  catalog 加载后展示「模型展示」管理区 — openchamber 同款黑名单机制，
 *  隐藏的模型不再出现在选择器/赛马配置里（不碰 opencode 配置文件）。 */
export function OpencodeConfigCard({ snap }: { snap: OpencodeConfigSnapshot }): JSX.Element {
  const t = useT();
  const catalog = useChatStore((s) => s.opencodeCatalog);
  const loadCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const integrations = useChatStore((s) => s.opencodeIntegrations ?? null);
  const loadIntegrations = useChatStore((s) => s.loadOpencodeIntegrations);
  const hasActiveSession = useChatStore((s) =>
    (s.sessions ?? []).some(
      (m) => engineUsesOpencodeCatalog(m.engine) && (m.status === 'running' || m.status === 'starting' || m.status === 'awaiting'),
    ),
  );
  // 目录拉取进行中（本地态 — store 的 in-flight 标记非响应式，不驱动重绘）
  const [catalogBusy, setCatalogBusy] = useState(false);
  useEffect(() => {
    if (snap.installed && typeof loadIntegrations === 'function') void loadIntegrations();
  }, [snap.installed, loadIntegrations]);
  const connectedIntegrations = useMemo(
    () => (integrations?.integrations ?? []).filter((item) => item.connections.length > 0),
    [integrations],
  );
  const providerCount = useMemo(
    () => new Set((catalog?.models ?? []).map((m) => m.providerID)).size,
    [catalog],
  );
  const runLoadCatalog = async (force?: boolean): Promise<void> => {
    if (catalogBusy) return;
    if (force && (integrations?.credentialsStale || hasActiveSession)) {
      if (!(await confirmAction({ message: t('ocRestartActiveConfirm'), danger: true }))) return;
    }
    setCatalogBusy(true);
    try {
      await loadCatalog(force);
    } finally {
      setCatalogBusy(false);
    }
  };
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">opencode</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={snap.configPath}>
          {snap.configPath ?? ''}
        </span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('ocHint1')}<span className="font-mono">opencode auth login</span>{t('ocHint2')}
      </div>
      {!snap.installed ? (
        <div className="text-ui text-ink-faint">{t('ocNotFound')}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          <ReadonlyRow label="opencode.json" value={snap.configExists ? t('setExists') : t('setNotCreatedOptional')} />
          {integrations?.credentialsStale && (
            <div className="rounded-lg bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
              {t('ocCredentialsStale')}
            </div>
          )}
          {integrations?.error && (
            <div className="text-[11px] text-warn">{t('ocIntegrationsFailed', { err: integrations.error })}</div>
          )}
          {connectedIntegrations.length > 0 ? (
            <OpencodeConnectionsBlock items={connectedIntegrations} />
          ) : integrations?.serverStopped ? (
            <div className="text-[11px] text-ink-faint">{t('ocConnectionsStopped')}</div>
          ) : integrations && !integrations.error ? (
            <div className="text-[11px] text-ink-faint">{t('ocConnectionsEmpty')}</div>
          ) : null}
          {catalog ? (
            catalog.error ? (
              <div className="space-y-1.5">
                <div className="text-[11.5px] text-err">{t('ocProvidersFailed', { err: catalog.error })}</div>
                <button
                  type="button"
                  onClick={() => void runLoadCatalog(true)}
                  disabled={catalogBusy}
                  className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                >
                  {catalogBusy && <BrandSpinner size={11} color="var(--accent)" />}
                  {t('ocRestartReload')}
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 text-[11.5px] text-ink-faint">
                  <span>{t('ocCatalogCount', { n: catalog.models.length, p: providerCount })}</span>
                  <button
                    type="button"
                    onClick={() => void runLoadCatalog(true)}
                    disabled={catalogBusy}
                    className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                  >
                    {catalogBusy && <BrandSpinner size={11} color="var(--accent)" />}
                    {t('ocRestartReload')}
                  </button>
                </div>
                {catalog.settled === false && (
                  <div className="text-[11px] text-ink-faint">{t('ocCatalogPartial')}</div>
                )}
                <OpencodeModelVisibility catalog={catalog} />
              </>
            )
          ) : (
            <button
              type="button"
              onClick={() => void runLoadCatalog()}
              disabled={catalogBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
            >
              {catalogBusy && <BrandSpinner size={12} color="var(--accent)" />}
              {t('ocLoadModels')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** omp (Oh My Pi) 区块 — 无 provider 管理，凭据/模型完全委托 oh-my-pi
 *  自身（~/.omp，终端运行 `omp` 登录）。展示安装/版本（pin 基线 17.1.8，越线提示
 *  契约风险）与目录加载；并常驻两条行为提示：子代理免审批、魔法关键词。 */
export const OMP_PINNED_VERSION = '17.1.8';

/** omp 配置卡：`~/.omp` 配置与 `omp models --json` 目录。
 *
 *  导出供单测（`SettingsView.ompVisibility.test.tsx`）。 */
export function OmpConfigCard({ snap }: { snap: OmpConfigSnapshot }): JSX.Element {
  const t = useT();
  const catalog = useChatStore((s) => s.ompCatalog);
  const loadCatalog = useChatStore((s) => s.loadOmpCatalog);
  // 目录拉取进行中（本地态 — store 的 in-flight 标记非响应式，不驱动重绘）
  const [catalogBusy, setCatalogBusy] = useState(false);
  const runLoadCatalog = async (force?: boolean): Promise<void> => {
    setCatalogBusy(true);
    try {
      await loadCatalog(force);
    } finally {
      setCatalogBusy(false);
    }
  };
  const versionDrift = snap.installed && snap.version && snap.version !== OMP_PINNED_VERSION;
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">{ENGINE_LABELS['omp']}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={snap.configPath}>
          {snap.configPath ?? ''}
        </span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('ompHint1')}<span className="font-mono">omp</span>{t('ompHint2')}
        <span className="font-mono">ultrathink / orchestrate / workflowz</span>{t('ompHint3')}
      </div>
      {versionDrift && (
        <div className="mb-2 rounded-md bg-warn/10 px-2.5 py-1 text-[11px] text-warn">
          {t('ompVersionDrift', { v: snap.version ?? '', base: OMP_PINNED_VERSION })}
        </div>
      )}
      {!snap.installed ? (
        <div className="text-ui text-ink-faint">
          {t('ompNotFound1')}<span className="font-mono">irm https://omp.sh/install.ps1 | iex</span>{t('ompNotFound2')}
        </div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          <ReadonlyRow label="~/.omp/agent" value={snap.configExists ? t('setExists') : t('ompNotInited')} />
          {catalog ? (
            catalog.error ? (
              <div className="text-[11.5px] text-err">{t('ompCatalogFailed', { err: catalog.error })}</div>
            ) : catalog.models.length === 0 ? (
              <div className="text-[11.5px] text-ink-faint">{t('ompCatalogEmpty')}</div>
            ) : (
              <>
                <div className="flex items-center gap-2 text-[11.5px] text-ink-faint">
                  <span>{t('ompCatalogCount', { n: catalog.models.length, p: new Set(catalog.models.map((m) => m.provider)).size })}</span>
                  <button
                    onClick={() => void runLoadCatalog(true)}
                    disabled={catalogBusy}
                    className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
                  >
                    {catalogBusy && <BrandSpinner size={11} color="var(--accent)" />}
                    {t('ompRefetch')}
                  </button>
                </div>
                <OmpModelVisibility catalog={catalog} />
              </>
            )
          ) : (
            <button
              onClick={() => void runLoadCatalog()}
              disabled={catalogBusy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover disabled:cursor-default disabled:hover:bg-transparent"
            >
              {catalogBusy && <BrandSpinner size={12} color="var(--accent)" />}
              {t('ompLoadCatalog')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ConfigInputRow({
  label,
  value,
  placeholder,
  onChange,
  onBlur,
  rowClass = 'mb-3',
  blurOnEnter = true,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (v: string) => void;
  onBlur: () => void;
  rowClass?: string;
  blurOnEnter?: boolean;
}): JSX.Element {
  return (
    <div className={`${rowClass} flex items-center gap-2`}>
      <span className="w-20 shrink-0 text-[11px] text-ink-faint">{label}</span>
      <input
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        onKeyDown={blurOnEnter ? (e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur() : undefined}
        className="min-w-0 flex-1 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-[11px] outline-none placeholder:text-ink-faint"
      />
    </div>
  );
}

/** Claude Code 区块 — 无 provider 管理，凭据/模型完全委托 claude 自身
 *  （终端运行 `claude` 或 `claude login` 登录，或设 ANTHROPIC_API_KEY）。
 *  展示安装/版本/登录布尔态 — 本程序只读不写 ~/.claude，绝不外泄凭据。 */
export function ClaudeConfigCard({ snap }: { snap: ClaudeConfigSnapshot }): JSX.Element {
  const t = useT();
  const authLabel =
    snap.authMethod === 'oauth' ? t('clAuthOauth') : snap.authMethod === 'apikey' ? t('clAuthApiKey') : t('cfgAuthNone');
  const mcpConfig = useChatStore((s) => s.settings?.claudeMcpConfig ?? '');
  const cliPath = useChatStore((s) => s.settings?.claudeCliPath ?? '');
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const [mcpDraft, setMcpDraft] = useState(mcpConfig);
  const [cliDraft, setCliDraft] = useState(cliPath);
  const skillProposals = useChatStore((s) => s.settings?.claudeSkillProposals === true);
  const modelId = useChatStore((s) => s.settings?.engineDefaults?.claude?.modelId ?? '');
  const [probe, setProbe] = useState<ClaudeSkillProposalsProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const probeSeq = useRef(0);
  const probeKey = `${snap.cliPath ?? ''}\u0000${snap.version ?? ''}\u0000${modelId}`;
  useEffect(() => {
    // CLI 入口/版本/默认模型变了 → 旧探针结论立即作废（在途结果也靠 seq 丢弃）。
    probeSeq.current += 1;
    setProbe(null);
    setProbing(false);
  }, [probeKey]);
  useEffect(() => setMcpDraft(mcpConfig), [mcpConfig]);
  useEffect(() => setCliDraft(cliPath), [cliPath]);

  /** 能力探针：只在用户点「检测支持」时跑；主进程 5min 缓存，按钮 force 重测。 */
  const runProbe = async (force: boolean): Promise<void> => {
    const seq = ++probeSeq.current;
    setProbing(true);
    try {
      const fn = typeof window !== 'undefined' ? window.cyberslots?.claudeSkillProposalsProbe : undefined;
      if (typeof fn !== 'function') {
        if (seq === probeSeq.current) setProbe({ supported: null, envState: 'unset', error: 'probe channel unavailable' });
        return;
      }
      const res = await fn(force);
      if (seq === probeSeq.current) setProbe(res ?? { supported: null, envState: 'unset', error: 'no response' });
    } catch (e) {
      if (seq === probeSeq.current) {
        setProbe({ supported: null, envState: 'unset', error: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      if (seq === probeSeq.current) setProbing(false);
    }
  };
  // 探针只在用户点「检测支持」时跑：打开设置页不应真实 spawn CLI / 加载用户 MCP/hooks。

  // 自定义启动命令变更 → 存盘后重拉快照（入口变化会作废旧探针结论，需重新检测）。
  const saveCliPath = (): void => {
    const next = cliDraft.trim();
    if (next === cliPath) return;
    void saveSettings({ claudeCliPath: next }).then(() => void refreshEngineConfigs(true));
  };
  const envState = probe?.envState ?? 'unset';
  // 关闭永远可点；开启要求探针确认支持，且用户环境不是显式 off / remote 空值。
  const canTurnOn = probe?.supported === true && envState !== 'off' && envState !== 'remote-empty';
  const canToggle = !probing && (skillProposals || canTurnOn);
  const probeLabel = probing
    ? t('clSkillProposalsProbing')
    : !probe
      ? t('clSkillProposalsNotChecked')
      : probe.supported === true
        ? t('clSkillProposalsSupported')
        : probe.supported === false
          ? t('clSkillProposalsUnsupported')
          : t('clSkillProposalsUnknown');
  const envHint =
    envState === 'on'
      ? t('clSkillProposalsEnvOn')
      : envState === 'off'
        ? t('clSkillProposalsEnvOff')
        : envState === 'incomplete'
          ? t('clSkillProposalsEnvIncomplete')
          : envState === 'remote-empty'
            ? t('clSkillProposalsEnvRemoteEmpty')
            : null;
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="text-[13px] font-semibold">Claude Code</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={snap.cliPath}>
          {snap.cliPath ?? ''}
        </span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">
        {t('clHint1')}<span className="font-mono">claude login</span>{t('clHint2')}
        <span className="font-mono"> ANTHROPIC_API_KEY</span>{t('clHint3')}
      </div>
      {/* 自定义启动命令：始终可见（自动探测失败时，设它正是修复手段）。
          可填完整路径（cli.js/.cmd/.exe）或 PATH 上的命令名（如 cc）；
          不支持 shell 别名。仅对新开会话生效。 */}
      <ConfigInputRow
        label={t('clLaunchCmd')}
        value={cliDraft}
        placeholder={t('clLaunchPlaceholder')}
        onChange={setCliDraft}
        onBlur={saveCliPath}
      />
      {!snap.installed ? (
        <div className="text-ui text-ink-faint">
          {t('clNotFound1')}<span className="font-mono">npm i -g @anthropic-ai/claude-code</span>{t('clNotFound2')}
        </div>
      ) : snap.error ? (
        <div className="text-ui text-err">{snap.error}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          <ReadonlyRow label={t('cfgAuth')} value={authLabel} />
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('clLoginState')}</span>
            <span className={`rounded-md px-1.5 text-[10px] ${snap.loggedIn ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
              {snap.loggedIn ? t('clLoggedIn') : t('clNotLoggedIn')}
            </span>
          </div>
          {/* MCP：claude 自身 ~/.claude 的 MCP 服务器无需配置自动加载；此处只为叠加
              额外服务器（指向一个 MCP JSON 文件，→ --mcp-config），仅对新开会话生效。 */}
          <ConfigInputRow
            label={t('clExtraMcp')}
            value={mcpDraft}
            placeholder={t('clMcpPlaceholder')}
            onChange={setMcpDraft}
            onBlur={() => mcpDraft !== mcpConfig && void saveSettings({ claudeMcpConfig: mcpDraft.trim() })}
            rowClass="pt-1"
            blurOnEnter={false}
          />
          {/* ProposeSkills：上游 opt-in 能力；应用开关只在 spawn 时注入受控 env，
              不写 ~/.claude。能力必须先经探针确认，未确认/不支持时开关禁用。 */}
          <div className="flex items-center gap-2 pt-1">
            <span className="w-20 shrink-0 text-[11px] text-ink-faint">{t('clSkillProposals')}</span>
            <Toggle
              checked={skillProposals}
              onChange={(v) => void saveSettings({ claudeSkillProposals: v })}
              disabled={!canToggle}
            />
            <button
              type="button"
              onClick={() => void runProbe(true)}
              disabled={probing}
              className="rounded-md px-1.5 py-0.5 text-[10.5px] text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
            >
              {probing ? t('clSkillProposalsProbing') : t('clSkillProposalsProbe')}
            </button>
            <span
              className={`min-w-0 flex-1 truncate text-[10px] ${
                probe?.supported === true ? 'text-ok' : probe?.supported === false ? 'text-warn' : 'text-ink-faint'
              }`}
            >
              {probeLabel}
            </span>
          </div>
          <div className="pl-[88px] text-[10.5px] leading-4 text-ink-faint">
            {t('clSkillProposalsDesc')}
            {envHint && <span className="block text-warn">{envHint}</span>}
            {probe?.error && (
              <span className="block break-words text-err">{t('clSkillProposalsProbeError', { msg: probe.error })}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** DSH (deepseek-harness) 区块 — CLI 路径/源码目录覆盖（本程序侧 settings，
 *  仅对新开会话生效）；引擎默认启用，可用性只认安装态；凭据/模型完全委托 DSH 自身
 * （host 配置 llm.providers/models），本程序只读既有会话与凭据；仅为跨引擎交接
 *  写入本会话自己的新会话文件（见 src/main/engine/codec/dshCodec）。
 *  snap 对 undefined 防御 — 主进程 dsh 探测未填充时不炸。 */
export function DshConfigCard({ snap }: { snap: DshConfigSnapshot | undefined }): JSX.Element {
  const t = useT();
  const settings = useChatStore((s) => s.settings);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const cliPath = settings?.dshCliPath ?? '';
  const sourceDir = settings?.dshSourceDir ?? '';
  const [cliDraft, setCliDraft] = useState(cliPath);
  const [srcDraft, setSrcDraft] = useState(sourceDir);
  useEffect(() => setCliDraft(cliPath), [cliPath]);
  useEffect(() => setSrcDraft(sourceDir), [sourceDir]);
  // 路径变更 → 存盘后重拉快照（探测缓存按入口 keying）。
  const saveDshField = (draft: string, cur: string, key: 'dshCliPath' | 'dshSourceDir'): void => {
    const next = draft.trim();
    if (next !== cur) void saveSettings({ [key]: next }).then(() => void refreshEngineConfigs(true));
  };
  const saveCliPath = (): void => saveDshField(cliDraft, cliPath, 'dshCliPath');
  const saveSourceDir = (): void => saveDshField(srcDraft, sourceDir, 'dshSourceDir');
  return (
    <div className="rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">DeepSeek Harness</span>
        <span className={`rounded-md px-1.5 text-[10px] ${snap?.installed ? 'bg-ok/10 text-ok' : 'bg-warn/10 text-warn'}`}>
          {snap?.installed ? `${t('setInstalled')} ${snap.version ?? ''}` : t('engineNotInstalled')}
        </span>
      </div>
      <div className="mb-3 text-[11px] leading-5 text-ink-faint">{t('dshHint')}</div>
      {/* CLI 路径 / 源码目录覆盖：始终可见（自动探测失败时，设它正是修复手段）。 */}
      <ConfigInputRow
        label={t('dshCliPath')}
        value={cliDraft}
        placeholder={t('dshCliPathPlaceholder')}
        onChange={setCliDraft}
        onBlur={saveCliPath}
        rowClass="mb-2"
      />
      <ConfigInputRow
        label={t('dshSourceDir')}
        value={srcDraft}
        placeholder={t('dshSourceDirPlaceholder')}
        onChange={setSrcDraft}
        onBlur={saveSourceDir}
      />
      {!snap?.installed ? (
        <div className="text-ui text-ink-faint">{t('dshNotFound')}</div>
      ) : (
        <div className="space-y-1.5 text-[12px]">
          {snap.cliPath && <ReadonlyRow label="CLI" value={snap.cliPath} />}
          {snap.home && <ReadonlyRow label="DSH_HOME" value={snap.home} />}
          {snap.error && <div className="text-ui text-err">{snap.error}</div>}
        </div>
      )}
    </div>
  );
}

export const AUDIT_KIND_KEYS: Record<CompatAuditKind, MsgKey> = {
  'unknown-event': 'auditUnknownEvent',
  'rejected-method': 'auditRejectedMethod',
  'parse-error': 'auditParseError',
  'model-drift': 'auditModelDrift',
  'protocol-mismatch': 'auditProtocolMismatch',
  'deprecated-event': 'auditDeprecatedEvent',
  'usage-dropped': 'auditUsageDropped',
  'steer-unconfirmed': 'auditSteerUnconfirmed',
  'transcript-anomaly': 'auditTranscriptAnomaly',
};

/** 引擎兼容性诊断 — 各 adapter 降级点的审计计数（未知事件/被拒方法/
 *  解析失败）。用户侧降级静默，这里是维护者的可见入口：引擎升级后
 *  协议漂移（砍方法/加事件/改格式）第一时间在此显形，原始报文样本
 *  可从 JSONL 日志导出排查。传 engine 时只看该引擎（引擎子页内嵌）。 */
export function CompatAuditCard({ engine }: { engine?: EngineId }): JSX.Element {
  const t = useT();
  const audit = useChatStore((s) => s.compatAudit);
  const cliVersions = useChatStore((s) => s.cliVersions);
  const [rollbackPending, setRollbackPending] = useState<{
    info: EngineCliVersionInfo;
    initialVersion?: string;
  } | null>(null);
  const [rollingLocal, setRollingLocal] = useState<PartialEngineMap<boolean>>({});
  const [queuedLocal, setQueuedLocal] = useState<PartialEngineMap<boolean>>({});
  const [rollbackFailures, setRollbackFailures] = useState<
    PartialEngineMap<{ message: string; targetVersion?: string }>
  >({});

  const engines = (Object.entries(audit?.engines ?? {}) as Array<[EngineId, CompatAuditSnapshot['engines'][EngineId]]>).filter(
    ([id]) => !engine || id === engine,
  );
  const hasIssues = engines.some(([, list]) => (list?.length ?? 0) > 0);

  // 单引擎子页直接打开且全局尚无 cliVersions 时补拉一次，避免急救回退入口静默缺席。
  useEffect(() => {
    if (!hasIssues || cliVersions !== null) return;
    let active = true;
    void window.cyberslots
      .engineCliVersionsGet?.(false)
      .then((snap) => {
        if (active && snap && useChatStore.getState().cliVersions === null) {
          useChatStore.setState({ cliVersions: snap });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [hasIssues, cliVersions]);

  const handleConfirmRollback = useCallback(
    async (eng: EngineId, targetVersion: string): Promise<void> => {
      setRollbackPending(null);
      setRollbackFailures((cur) => ({ ...cur, [eng]: undefined }));
      setQueuedLocal((cur) => ({ ...cur, [eng]: undefined }));
      setRollingLocal((cur) => ({ ...cur, [eng]: true }));
      // 乐观标记全局 store：离开子页再返回或同页版本列表均可感知在途态。
      const snapBefore = useChatStore.getState().cliVersions;
      if (snapBefore) {
        useChatStore.setState({
          cliVersions: {
            ...snapBefore,
            updating: [...new Set([...snapBefore.updating, eng])],
            rollingBack: [...new Set([...(snapBefore.rollingBack ?? []), eng])],
          },
        });
      }
      try {
        const res = await window.cyberslots.engineCliRollback?.(eng, targetVersion);
        if (res?.queued) {
          setQueuedLocal((cur) => ({ ...cur, [eng]: true }));
        } else if (res && !res.ok && res.code !== 'cancelled') {
          setRollbackFailures((cur) => ({
            ...cur,
            [eng]: { message: res.message || t('cliRollbackFailed'), targetVersion },
          }));
        }
        const next = await window.cyberslots.engineCliVersionsGet?.(true);
        if (next) useChatStore.setState({ cliVersions: next });
        await useChatStore.getState().refreshEngineConfigs(true).catch(() => undefined);
      } catch (err) {
        setRollbackFailures((cur) => ({
          ...cur,
          [eng]: {
            message: err instanceof Error ? err.message : String(err),
            targetVersion,
          },
        }));
      } finally {
        setRollingLocal((cur) => ({ ...cur, [eng]: undefined }));
      }
    },
    [t],
  );

  const handleCancelQueued = useCallback(async (eng: EngineId): Promise<void> => {
    try {
      await window.cyberslots.engineCliUpdateCancel?.(eng);
      setQueuedLocal((cur) => ({ ...cur, [eng]: undefined }));
      const next = await window.cyberslots.engineCliVersionsGet?.(true);
      if (next) useChatStore.setState({ cliVersions: next });
    } catch (err) {
      setRollbackFailures((cur) => ({
        ...cur,
        [eng]: { message: err instanceof Error ? err.message : String(err) },
      }));
    }
  }, []);

  // 快照里的回退终态（用户在版本列表/其它页发起、或设置页关闭期间完成）也要落到这张卡：
  // 否则重进设置只剩「已回退/失败」都没有的静态读数，npm 超时这类失败会被静默吞掉。
  const seenTerminalAt = useRef<PartialEngineMap<number>>({});
  useEffect(() => {
    for (const [id, terminal] of Object.entries(cliVersions?.terminals ?? {}) as Array<
      [EngineId, EngineCliUpdateResult | undefined]
    >) {
      if (!terminal || terminal.action !== 'rollback') continue;
      const at = terminal.endedAt ?? 0;
      if (at <= (seenTerminalAt.current[id] ?? 0)) continue;
      seenTerminalAt.current[id] = at;
      if (terminal.ok || terminal.queued || terminal.code === 'cancelled') {
        setRollbackFailures((cur) => ({ ...cur, [id]: undefined }));
      } else if (terminal.message) {
        setRollbackFailures((cur) => ({ ...cur, [id]: { message: terminal.message, targetVersion: terminal.to } }));
      }
    }
  }, [cliVersions?.terminals]);

  return (
    <div data-settings-row data-settings-hint={t('auditHint')} className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-1 flex items-center gap-1.5">
        <span className="text-[13px] font-semibold">{t('auditTitle')}</span>
        <SettingInfoTip content={t('auditHint')} />
        <span className="min-w-0 flex-1" />
        <span className={`rounded-md px-1.5 text-[10px] ${hasIssues ? 'bg-warn/10 text-warn' : 'bg-ok/10 text-ok'}`}>
          {hasIssues ? t('auditHasIssues') : t('auditNoIssues')}
        </span>
      </div>
      {hasIssues && (
        <div className="mb-2 space-y-2.5">
          {engines.map(([id, list]) => {
            if (!list?.length) return null;
            const vInfo = cliVersions?.versions?.find((v) => v.engine === id);
            const primaryRollback = vInfo?.rollbackTargets?.[0];
            const tested = vInfo?.testedVersion ?? latestTestedVersion(id);
            const showVersionSummary = Boolean(vInfo?.current && tested && vInfo.current !== tested);
            const aboveBaseline = Boolean(vInfo?.current && isVersionAboveTestedBaseline(id, vInfo.current));
            const isRollingBack = Boolean(rollingLocal[id] || cliVersions?.rollingBack?.includes(id));
            const isUpdatingOnly = Boolean(!isRollingBack && cliVersions?.updating?.includes(id));
            const isQueued = Boolean(
              !isRollingBack && !isUpdatingOnly && (queuedLocal[id] || cliVersions?.queued?.includes(id)),
            );
            const isQueuedRollback = Boolean(queuedLocal[id] || cliVersions?.queuedRollingBack?.includes(id));
            const failure = rollbackFailures[id];
            const showManualHint = !primaryRollback && aboveBaseline && Boolean(tested);
            const showHeader =
              !engine ||
              showVersionSummary ||
              Boolean(primaryRollback) ||
              showManualHint ||
              isRollingBack ||
              isUpdatingOnly ||
              isQueued;
            return (
              <div key={id}>
                {showHeader && (
                  <div className="mb-1 flex flex-wrap items-center gap-2">
                    {!engine && <span className="text-[11px] font-medium text-ink-soft">{ENGINE_LABELS[id] ?? id}</span>}
                    {showVersionSummary && vInfo?.current && tested && (
                      <span className="font-mono text-[10.5px] text-ink-faint">
                        {t('auditVersionSummary', { current: vInfo.current, tested })}
                      </span>
                    )}
                    <span className="min-w-0 flex-1" />
                    {isRollingBack ? (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] text-ink-soft">
                        <BrandSpinner size={11} color="var(--warn)" />
                        {t('cliRollingBack')}
                      </span>
                    ) : isUpdatingOnly ? (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] text-ink-soft">
                        <BrandSpinner size={11} color="var(--accent)" />
                        {t('cliUpdating')}
                      </span>
                    ) : isQueued ? (
                      <div className="inline-flex shrink-0 items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 text-[10.5px] text-ink-soft">
                          <BrandSpinner size={11} color="var(--accent)" />
                          {t('cliQueued')}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCancelQueued(id)}
                          className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                        >
                          {t('cliQueueCancel')}
                        </button>
                      </div>
                    ) : primaryRollback && vInfo ? (
                      <button
                        type="button"
                        onClick={() => setRollbackPending({ info: vInfo })}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-bg px-2 py-0.5 text-[10px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                      >
                        <RotateCcw size={10} />
                        {t('cliRollbackToShort', { version: primaryRollback.version })}
                      </button>
                    ) : showManualHint && tested ? (
                      <span className="text-[10.5px] text-ink-faint">
                        {t('auditManualDowngradeHint', { tested })}
                      </span>
                    ) : null}
                  </div>
                )}
                {isQueued && (
                  <p className="mb-1 text-[10.5px] leading-4 text-ink-faint">
                    {isQueuedRollback ? t('cliQueuedRollbackHint') : t('cliQueuedHint')}
                  </p>
                )}
                {failure && !isRollingBack && (
                  <div className="mb-1.5 rounded-lg border border-err/30 bg-err/5 px-2.5 py-1.5">
                    <div className="mb-1 flex items-center gap-2">
                      <span className="text-[11px] font-medium text-err">{t('cliRollbackFailed')}</span>
                      <span className="min-w-0 flex-1" />
                      {primaryRollback && vInfo && (
                        <button
                          type="button"
                          onClick={() =>
                            setRollbackPending({ info: vInfo, initialVersion: failure.targetVersion })
                          }
                          className="rounded-md border border-line px-1.5 py-0.5 text-[10px] text-ink-soft transition hover:bg-bg-hover"
                        >
                          {t('cliRetry')}
                        </button>
                      )}
                      <IconButton
                        bare
                        label={t('cliDismiss')}
                        onClick={() => setRollbackFailures((cur) => ({ ...cur, [id]: undefined }))}
                        className="rounded-md p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                      >
                        <span className="text-[13px] leading-none">×</span>
                      </IconButton>
                    </div>
                    <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all font-mono text-[10px] leading-4 text-ink-soft">
                      {failure.message}
                    </pre>
                  </div>
                )}
                <div className="space-y-0.5">
                  {list.map((e) => (
                    <div key={`${e.kind}:${e.detail}`} className="flex items-center gap-2 text-[11.5px]">
                      <span className="shrink-0 rounded bg-warn/10 px-1 text-[10px] text-warn">{t(AUDIT_KIND_KEYS[e.kind])}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-ink-soft" title={e.detail}>{e.detail}</span>
                      <span className="shrink-0 text-ink-faint">×{e.count}</span>
                      <span className="shrink-0 text-[10.5px] text-ink-faint">{new Date(e.lastTs).toLocaleTimeString()}</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {/* 日志文件只在首条记账后才存在 — 无条目时不给定位按钮。 */}
      {audit && hasIssues && (
        <IconButton
          onClick={() => void window.cyberslots.openIn('explorer', audit.logFile)}
          className="rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover"
          bare
          label={audit.logFile}
        >
          {t('auditOpenLog')}
        </IconButton>
      )}
      <EngineCliUpdateDialog
        open={rollbackPending !== null}
        mode="rollback"
        info={rollbackPending?.info}
        from={rollbackPending?.info.current}
        initialRollbackVersion={rollbackPending?.initialVersion}
        onCancel={() => setRollbackPending(null)}
        onConfirm={() => undefined}
        onConfirmRollback={(eng, ver) => void handleConfirmRollback(eng, ver)}
      />
    </div>
  );
}

/** 程序日志卡 — 本程序自身运行日志（main-/renderer-*.jsonl）的落盘位置与
 *  入口。区别于上面的引擎兼容性审计（那是协议降级记账），这里是会话/
 *  引擎进程/赛马/定时任务等程序行为的排障现场。 */
export function LogsCard({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const [dir, setDir] = useState('');
  useEffect(() => {
    void window.cyberslots.logsDir().then(setDir).catch(() => undefined);
  }, []);
  // 日志保留时长（天，1–365）：非法/空输入回退默认 14；改动即存盘并触发主进程清理。
  const retention = settings.logRetentionDays ?? 14;
  const [retentionDraft, setRetentionDraft] = useState(String(retention));
  useEffect(() => setRetentionDraft(String(retention)), [retention]);
  const saveRetention = (): void => {
    const raw = retentionDraft.trim();
    const n = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(n) ? Math.max(1, Math.min(365, n)) : 14;
    setRetentionDraft(String(next));
    if (next !== retention) commit({ logRetentionDays: next });
  };
  return (
    <div data-settings-row data-settings-hint={`${t('logsHint')} ${t('logRetentionHint')}`} className="group/row rounded-xl border border-line bg-bg-panel px-4 py-3.5">
      <div className="mb-2.5 flex items-center gap-1.5">
        <span className="text-[13px] font-semibold">{t('logsTitle')}</span>
        <SettingInfoTip content={t('logsHint')} />
      </div>
      <div className="mb-3 flex items-center gap-2">
        <span className="flex shrink-0 items-center gap-1 text-[12px] text-ink-soft">
          <span>{t('logRetentionDays')}</span>
          <SettingInfoTip content={t('logRetentionHint')} />
        </span>
        <input
          value={retentionDraft}
          inputMode="numeric"
          onChange={(e) => setRetentionDraft(e.target.value)}
          onBlur={saveRetention}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="w-16 rounded-lg border border-line bg-bg-input px-2.5 py-1 font-mono text-ui outline-none"
        />
        <span className="text-[11px] text-ink-faint">{t('logRetentionUnit')}</span>
      </div>
      <div className="flex items-center gap-2">
        <button
          onClick={() => void window.cyberslots.logsOpenDir()}
          className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11px] text-ink-soft transition hover:bg-bg-hover"
        >
          {t('logsOpenDir')}
        </button>
        {dir && (
          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint" title={dir}>
            {dir}
          </span>
        )}
      </div>
    </div>
  );
}

/** 模型展示管理的归一化行 — opencode/omp 目录各自映射后交给 ModelVisibility 渲染。 */
export interface VisibilityRow {
  slug: string;
  providerID: string;
  providerName: string;
  label: string;
  contextWindow?: number;
}

export function OpencodeModelVisibility({ catalog }: { catalog: OpencodeCatalog }): JSX.Element {
  const t = useT();
  const hiddenList = useChatStore((s) => s.settings?.opencodeHiddenModels);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const rows = useMemo(
    () =>
      catalog.models.map((m) => ({
        slug: m.slug,
        providerID: m.providerID,
        providerName: m.providerName,
        label: m.displayName ?? m.modelID,
        contextWindow: m.contextWindow,
      })),
    [catalog],
  );
  return (
    <ModelVisibility
      rows={rows}
      hiddenList={hiddenList}
      hint={t('ocHideHint')}
      onPersist={(delta) => void saveSettings({ opencodeHiddenModelsDelta: delta })}
    />
  );
}

/** omp 的模型展示管理 — 与 opencode 同款 UI；黑名单为 `ompHiddenModels`。
 *  只影响本程序内的选择器/赛马配置，不限制引擎实际可用模型。
 *
 *  导出供单测。 */
export function OmpModelVisibility({ catalog }: { catalog: OmpCatalog }): JSX.Element {
  const t = useT();
  const hiddenList = useChatStore((s) => s.settings?.ompHiddenModels);
  const saveSettings = useChatStore((s) => s.saveSettings);
  const rows = useMemo(
    () =>
      catalog.models.map((m) => ({
        slug: m.slug,
        providerID: m.provider,
        providerName: m.providerName ?? m.provider,
        label: m.displayName ?? m.modelID,
        contextWindow: m.contextWindow,
      })),
    [catalog],
  );
  return (
    <ModelVisibility
      rows={rows}
      hiddenList={hiddenList}
      hint={t('ompHideHint')}
      onPersist={(delta) => void saveSettings({ ompHiddenModelsDelta: delta })}
    />
  );
}

/** 模型展示管理 — provider 可折叠分组，每行一个眼睛开关（隐藏行半透明
 *  保留在列表里可随时恢复），搭配 provider 级批量隐藏/显示与搜索过滤。
 *  黑名单经 onPersist 即时写回 settings（即时保存，不依赖底部保存按钮）。
 *
 *  `onPersist` 收的是**增量**（`{add,remove}`）而非整表：见 `persist()` 的注释
 *  —— 整表写入会替用户没看过的 slug 做断言，并把本地残缺目录的派生清理夹带出去。
 *
 *  导出以便单测直接钉住写入语义（`SettingsView.modelVisibility.test.tsx`）：
 *  该性质（不夹带派生元素）是**静默丢数据**级的，必须在组件层可测。 */
export function ModelVisibility({
  rows,
  hiddenList,
  hint,
  onPersist,
}: {
  rows: VisibilityRow[];
  hiddenList: string[] | undefined;
  hint: string;
  onPersist: (delta: HiddenModelsDelta) => void;
}): JSX.Element {
  const t = useT();
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const hidden = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
  const q = query.trim().toLowerCase();
  const optionRows = useMemo(
    () => rows.map((m) => ({ ...m, value: m.slug, group: m.providerID, groupLabel: m.providerName })),
    [rows],
  );
  const matched = useMemo(() => filterModelOptions(optionRows, query), [optionRows, query]);
  /** provider 分组（保持目录顺序）。 */
  const groups = useMemo(() => groupModelOptions(matched), [matched]);

  const persist = (delta: HiddenModelsDelta): void => {
    // **只提交本次真正改动的那几个 slug**（增量），不再整表写回。
    //
    // 原先这里还带一步「只保留当前目录仍存在的 slug」的清理，然后整表下发 —— 那是一个
    // 静默丢数据的通道：`rows` 来自本地目录，而本地目录**可以是残缺的**
    //（`loadOpencodeCatalog` 把加载失败也缓存成 `{models: []}`），一旦目录缺项，用户
    // 随手 toggle 另一个模型就会把对端隐藏的模型从全局数组里 GC 掉，且两端都一致地
    // 显示错误结果（主进程权威），任何「比对两端快照」的验收都发现不了。
    // 增量写不碰没被点过的 slug，这条通道从根上不存在。
    onPersist(delta);
  };
  const toggleOne = (slug: string): void => {
    persist(hiddenModelsDeltaForToggle(slug, hidden.has(slug)));
  };
  const setProvider = (models: VisibilityRow[], hide: boolean): void => {
    // 批量也只报「本组这一批」：整组 hide = add 该组全部；整组 show = remove 该组全部。
    const slugs = models.map((m) => m.slug);
    if (!slugs.length) return;
    persist(hide ? { add: slugs } : { remove: slugs });
  };
  const toggleExpand = (providerID: string): void => {
    const next = new Set(expanded);
    if (next.has(providerID)) next.delete(providerID);
    else next.add(providerID);
    setExpanded(next);
  };

  const visibleTotal = rows.filter((m) => !hidden.has(m.slug)).length;

  return (
    <div className="pt-2">
      <div className="mb-2 flex items-center gap-2.5">
        <span className="text-ui font-semibold text-ink">{t('mvTitle')}</span>
        <span className="rounded-md bg-bg-panel px-2 py-0.5 text-[11px] text-ink-faint">
          {t('mvShown', { a: visibleTotal, b: rows.length })}
        </span>
        <span className="flex-1" />
        <div className="flex items-center gap-2 rounded-lg border border-line bg-bg-input px-2.5 py-1.5">
          <Search size={13} className="shrink-0 text-ink-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('ocSearchModel')}
            className="w-44 bg-transparent text-ui outline-none placeholder:text-ink-faint"
          />
        </div>
      </div>
      <div className="mb-2 text-[12px] leading-5 text-ink-faint">{hint}</div>
      <div className="overflow-hidden rounded-lg border border-line bg-bg-input">
        {groups.map((g, i) => {
          const providerID = g.group;
          const open = !!q || expanded.has(providerID);
          const shown = g.items.filter((m) => !hidden.has(m.slug)).length;
          return (
            <div key={providerID} className={i > 0 ? 'border-t border-line' : ''}>
              {/* 组头：折叠开关 + 可见计数 + 批量操作 */}
              <div
                className="group flex cursor-pointer select-none items-center gap-2 px-3 py-2.5 transition hover:bg-bg-hover"
                onClick={() => toggleExpand(providerID)}
              >
                <ChevronRight size={14} className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`} />
                <span className="min-w-0 truncate text-ui font-medium">{g.groupLabel}</span>
                <span className={`text-[11.5px] ${shown === 0 ? 'text-warn' : 'text-ink-faint'}`}>
                  {shown}/{g.items.length}
                </span>
                <span className="flex-1" />
                <div className="flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setProvider(g.items, true);
                    }}
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft transition hover:bg-bg-active hover:text-ink"
                  >
                    {t('mvHideAll')}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setProvider(g.items, false);
                    }}
                    className="rounded-md px-2 py-1 text-[12px] text-ink-soft transition hover:bg-bg-active hover:text-ink"
                  >
                    {t('mvShowAll')}
                  </button>
                </div>
              </div>
              {open && (
                <div className="pb-1.5">
                  {g.items.map((m) => {
                    const off = hidden.has(m.slug);
                    return (
                      <div
                        key={m.slug}
                        className={`group flex cursor-pointer items-center gap-2.5 py-2 pl-9 pr-3 transition hover:bg-bg-hover ${off ? 'opacity-45' : ''}`}
                        onClick={() => toggleOne(m.slug)}
                        title={m.slug}
                      >
                        <span className="min-w-0 flex-1 truncate text-ui">{m.label}</span>
                        {m.contextWindow ? (
                          <span className="shrink-0 text-[11px] text-ink-faint">{fmtCtxWindow(m.contextWindow)}</span>
                        ) : null}
                        {/* 眼睛常驻可见 — 隐藏/显示的可操作性一目了然，hover 提亮 */}
                        <span
                          className={`shrink-0 rounded p-1 transition ${off ? 'text-ink-soft' : 'text-ink-faint/50 group-hover:text-ink-soft'}`}
                          title={off ? t('mvShowModel') : t('mvHideModel')}
                        >
                          {off ? <EyeOff size={15} /> : <Eye size={15} />}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {groups.length === 0 && <div className="px-3 py-2.5 text-[12px] text-ink-faint">{t('ocNoMatch')}</div>}
      </div>
    </div>
  );
}
