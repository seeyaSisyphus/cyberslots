/**
 * SettingsCustomAcp — 桌面设置页「自定义 ACP」本地 CLI 配置与探针管理面板。
 *
 * 严格遵守：
 *  - 零明文 env 回显：仅展示已设置的变量名与「已设置」徽标，新增/覆盖/删除通过 envPatch 提交；
 *  - 风险披露常驻：顶部明示本地进程执行风险与 Phase 1 桌面能力边界；
 *  - UI 公理 D1/D2：卡片内部控件采用柔和无框底衬（bg-bg-input / bg-bg-hover），杜绝 Box-in-Box 叠框。
 */

import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  FolderOpen,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';

import {
  CUSTOM_ACP_COLOR_TOKENS,
  defaultCustomAcpIconForProfile,
  defaultMonogramText,
  type AdminCustomAcpProfile,
  type CustomAcpColorToken,
  type CustomAcpDiscoveryKind,
  type CustomAcpProfileIcon,
  type CustomAcpProfileStatus,
  type DiscoveredCustomAcpCandidate,
} from '@shared/customAcp';
import { hasCustomAcpPresetGlyph } from '@shared/customAcpGlyphs';
import { ACP_MANIFEST, BUILT_IN_ENGINE_IDS, type BuiltInEngineId } from '@shared/engines';
import { stripIpcError } from '@shared/ipcError';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { useT, type MsgKey } from '../i18n';
import { useCustomAcpStore } from '../store/customAcpStore';
import { showToast } from '../store/toastStore';
import { BrandSpinner } from './brand';
import { ENGINE_LABELS, EngineIcon } from './EngineIcon';
import { Select } from './Select';
import { Toggle } from './SettingRow';

const STATUS_BADGE_MAP: Record<CustomAcpProfileStatus, { key: MsgKey; cls: string }> = {
  unverified: { key: 'customAcpStatusUnverified', cls: 'bg-bg-active text-ink-faint' },
  initialized: { key: 'customAcpStatusInitialized', cls: 'bg-ok/12 text-ok' },
  'session-ready': { key: 'customAcpStatusSessionReady', cls: 'bg-ok/15 text-ok' },
  'auth-required': { key: 'customAcpStatusAuthRequired', cls: 'bg-warn/15 text-warn' },
  'not-found': { key: 'customAcpStatusNotFound', cls: 'bg-err/12 text-err' },
  'spawn-failed': { key: 'customAcpStatusSpawnFailed', cls: 'bg-err/12 text-err' },
  unsupported: { key: 'customAcpStatusUnsupported', cls: 'bg-err/12 text-err' },
  disabled: { key: 'customAcpStatusDisabled', cls: 'bg-bg-active text-ink-faint' },
  deleted: { key: 'customAcpStatusDisabled', cls: 'bg-bg-active text-ink-faint' },
  'needs-rebind': { key: 'customAcpStatusNeedsRebind', cls: 'bg-warn/15 text-warn' },
};

const COLOR_SWATCH_CLS: Record<CustomAcpColorToken, string> = {
  slate: 'bg-slate-500',
  blue: 'bg-blue-500',
  emerald: 'bg-emerald-500',
  amber: 'bg-amber-500',
  rose: 'bg-rose-500',
  violet: 'bg-violet-500',
  cyan: 'bg-cyan-500',
  orange: 'bg-orange-500',
};

const TIER_BADGE_MAP: Record<CustomAcpDiscoveryKind, { key: MsgKey; cls: string }> = {
  popular: { key: 'customAcpTierPopular', cls: 'bg-accent/12 text-accent' },
  registry: { key: 'customAcpTierRegistry', cls: 'bg-bg-active text-ink-soft' },
  heuristic: { key: 'customAcpTierHeuristic', cls: 'bg-warn/14 text-warn' },
};

function isHarnessDeniedError(err: unknown): boolean {
  return stripIpcError(err).includes('CS_HARNESS_DENIED');
}

interface ProfileDraft {
  id?: string;
  label: string;
  enabled: boolean;
  command: string;
  nodeRuntime: string;
  argsText: string;
  defaultModel: string;
  defaultEffort: string;
  promptUsageMode?: AdminCustomAcpProfile['promptUsageMode'];
  systemPrompt: string;
  iconKind: 'preset' | 'monogram' | 'fallback';
  presetId?: string;
  iconText: string;
  colorToken: CustomAcpColorToken;
  existingEnvKeys: string[];
  envRemove: string[];
  envPendingSet: Array<{ key: string; value: string }>;
}

function emptyDraft(): ProfileDraft {
  return {
    label: '',
    enabled: true,
    command: '',
    nodeRuntime: '',
    argsText: '--acp',
    defaultModel: '',
    defaultEffort: '',
    systemPrompt: '',
    iconKind: 'monogram',
    iconText: '',
    colorToken: 'blue',
    existingEnvKeys: [],
    envRemove: [],
    envPendingSet: [],
  };
}

function draftFromProfile(profile: AdminCustomAcpProfile): ProfileDraft {
  const presetCandidate = profile.icon?.presetId ?? (hasCustomAcpPresetGlyph(profile.id) ? profile.id : undefined);
  const iconKind: ProfileDraft['iconKind'] =
    profile.icon?.kind === 'fallback'
      ? 'fallback'
      : profile.icon?.kind === 'preset' && presetCandidate && hasCustomAcpPresetGlyph(presetCandidate)
        ? 'preset'
        : 'monogram';
  return {
    id: profile.id,
    label: profile.label,
    enabled: profile.enabled,
    command: profile.command,
    nodeRuntime: profile.nodeRuntime ?? '',
    argsText: profile.args.join('\n'),
    defaultModel: profile.defaultModel ?? '',
    defaultEffort: profile.defaultEffort ?? '',
    ...(profile.promptUsageMode ? { promptUsageMode: profile.promptUsageMode } : {}),
    systemPrompt: profile.systemPrompt ?? '',
    iconKind,
    ...(presetCandidate ? { presetId: presetCandidate } : {}),
    iconText: profile.icon?.text ?? '',
    colorToken: profile.icon?.colorToken ?? 'slate',
    existingEnvKeys: profile.envMeta.map((e) => e.key),
    envRemove: [],
    envPendingSet: [],
  };
}

function buildDraftIcon(draft: ProfileDraft, labelForFallback: string): CustomAcpProfileIcon {
  const text = draft.iconText.trim() || defaultMonogramText(labelForFallback);
  if (draft.iconKind === 'fallback') {
    return { kind: 'fallback', colorToken: draft.colorToken };
  }
  const candidatePresetId = draft.presetId ?? draft.id;
  if (draft.iconKind === 'preset' && candidatePresetId && hasCustomAcpPresetGlyph(candidatePresetId)) {
    return { kind: 'preset', presetId: candidatePresetId, text, colorToken: draft.colorToken };
  }
  return { kind: 'monogram', text, colorToken: draft.colorToken };
}

function ProfileDeleteButton({
  profileId,
  disabled,
  onConfirm,
}: {
  profileId: string;
  disabled: boolean;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const deleteConfirm = useArmedConfirm({
    disabled,
    resetKey: profileId,
    onConfirm,
  });
  const label = deleteConfirm.armed ? t('confirmDelete') : t('customAcpDelete');
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={label}
      data-armed={deleteConfirm.armed ? 'true' : undefined}
      onClick={() => deleteConfirm.trigger()}
      onBlur={() => deleteConfirm.reset()}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-40 ${
        deleteConfirm.armed
          ? 'bg-err/15 font-medium text-err hover:bg-err/20'
          : 'text-ink-faint hover:bg-bg-hover hover:text-err'
      }`}
    >
      <Trash2 size={11} />
      <span>{label}</span>
    </button>
  );
}

export function SettingsCustomAcp(): JSX.Element {
  const t = useT();
  const snapshot = useCustomAcpStore((s) => s.snapshot);
  const loaded = useCustomAcpStore((s) => s.loaded);
  const loading = useCustomAcpStore((s) => s.loading);
  const loadError = useCustomAcpStore((s) => s.loadError);
  const discovered = useCustomAcpStore((s) => s.discovered);
  const discovering = useCustomAcpStore((s) => s.discovering);
  const discoverScannedAt = useCustomAcpStore((s) => s.discoverScannedAt);
  const discoverError = useCustomAcpStore((s) => s.discoverError);
  const probingId = useCustomAcpStore((s) => s.probingId);
  const lastProbeById = useCustomAcpStore((s) => s.lastProbeById);
  const load = useCustomAcpStore((s) => s.load);
  const discover = useCustomAcpStore((s) => s.discover);
  const pickExecutable = useCustomAcpStore((s) => s.pickExecutable);
  const upsert = useCustomAcpStore((s) => s.upsert);
  const remove = useCustomAcpStore((s) => s.remove);
  const reorder = useCustomAcpStore((s) => s.reorder);
  const setGroupAnchor = useCustomAcpStore((s) => s.setGroupAnchor);
  const probe = useCustomAcpStore((s) => s.probe);

  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [addingCandidateId, setAddingCandidateId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [newEnvKey, setNewEnvKey] = useState('');
  const [newEnvVal, setNewEnvVal] = useState('');
  const [probeDisabledByHarness, setProbeDisabledByHarness] = useState(false);
  const rescanFeedback = useCopyFeedback();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  useEffect(() => {
    if (discoverScannedAt === null) void discover();
  }, [discoverScannedAt, discover]);

  const openCreate = (): void => {
    setFormError(null);
    setNewEnvKey('');
    setNewEnvVal('');
    setDraft(emptyDraft());
  };

  const openEdit = (profile: AdminCustomAcpProfile): void => {
    setFormError(null);
    setNewEnvKey('');
    setNewEnvVal('');
    setDraft(draftFromProfile(profile));
  };

  const isQuickAddableCandidate = (candidate: DiscoveredCustomAcpCandidate): boolean =>
    candidate.runnable && !candidate.deprioritizedForwarder;

  const openDraftForCandidate = (candidate: DiscoveredCustomAcpCandidate): void => {
    setFormError(null);
    setNewEnvKey('');
    setNewEnvVal('');
    const envPendingSet = snapshot.encryptionAvailable && candidate.defaultEnv
      ? Object.entries(candidate.defaultEnv).map(([key, value]) => ({ key, value }))
      : [];
    const isForwarder = candidate.deprioritizedForwarder === true;
    setDraft({
      id: candidate.id,
      label: candidate.label,
      enabled: true,
      command: isForwarder ? '' : candidate.runnable ? candidate.commandPath : (candidate.suggestedPath ?? ''),
      nodeRuntime: '',
      argsText: candidate.args.join('\n'),
      defaultModel: '',
      defaultEffort: '',
      ...(candidate.promptUsageMode ? { promptUsageMode: candidate.promptUsageMode } : {}),
      systemPrompt: '',
      iconKind: hasCustomAcpPresetGlyph(candidate.id) ? 'preset' : 'monogram',
      ...(hasCustomAcpPresetGlyph(candidate.id) ? { presetId: candidate.id } : {}),
      iconText: defaultMonogramText(candidate.label),
      colorToken: candidate.colorToken,
      existingEnvKeys: [],
      envRemove: [],
      envPendingSet,
    });
  };

  const handleBrowseExecutable = async (): Promise<void> => {
    try {
      const picked = await pickExecutable();
      if (!picked) return;
      setDraft((prev) => (prev ? { ...prev, command: picked } : prev));
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : String(err), kind: 'error' });
    }
  };

  const handleBrowseNodeRuntime = async (): Promise<void> => {
    try {
      const picked = await pickExecutable();
      if (!picked) return;
      setDraft((prev) => (prev ? { ...prev, nodeRuntime: picked } : prev));
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : String(err), kind: 'error' });
    }
  };

  const handleQuickAdd = async (candidate: DiscoveredCustomAcpCandidate): Promise<void> => {
    if (!isQuickAddableCandidate(candidate)) {
      openDraftForCandidate(candidate);
      return;
    }
    setAddingCandidateId(candidate.id);
    try {
      const defaultEnvKeys = candidate.defaultEnv ? Object.keys(candidate.defaultEnv) : [];
      const applyEnv = defaultEnvKeys.length > 0 && snapshot.encryptionAvailable;
      const nextSnap = await upsert({
        id: candidate.id,
        label: candidate.label,
        enabled: true,
        command: candidate.commandPath,
        args: candidate.args,
        ...(candidate.promptUsageMode ? { promptUsageMode: candidate.promptUsageMode } : {}),
        ...(applyEnv && candidate.defaultEnv ? { envPatch: { set: { ...candidate.defaultEnv } } } : {}),
        icon: defaultCustomAcpIconForProfile(candidate.id, candidate.label, candidate.colorToken),
      });
      if (defaultEnvKeys.length > 0 && !snapshot.encryptionAvailable) {
        showToast({
          message: t('customAcpDefaultEnvSkipped', { keys: defaultEnvKeys.join(', ') }),
          kind: 'warn',
        });
      }
      const createdId = nextSnap.profiles.find((p) => p.id === candidate.id)?.id ?? candidate.id;
      void discover();
      if (probeDisabledByHarness) {
        showToast({
          message: t('customAcpAddedProbeDisabled', { name: candidate.label }),
          kind: 'info',
        });
        return;
      }
      // 添加后自动执行一次握手验证（与写入解耦：探针失败不得误报为添加失败）。
      try {
        const res = await probe(createdId, 'handshake');
        const badge = STATUS_BADGE_MAP[res.status];
        showToast({
          message: `${candidate.label} · ${t(badge.key)}${res.agentName ? ` (${res.agentName})` : ''}`,
          kind: res.status === 'initialized' || res.status === 'session-ready' ? 'success' : 'warn',
        });
      } catch (probeErr) {
        if (isHarnessDeniedError(probeErr)) {
          setProbeDisabledByHarness(true);
          showToast({
            message: t('customAcpAddedProbeDisabled', { name: candidate.label }),
            kind: 'info',
          });
        } else {
          showToast({
            message: t('customAcpAddedProbeFailed', {
              name: candidate.label,
              error: stripIpcError(probeErr),
            }),
            kind: 'warn',
          });
        }
      }
    } catch (err) {
      showToast({ message: stripIpcError(err), kind: 'error' });
    } finally {
      setAddingCandidateId(null);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!draft) return;
    setFormError(null);
    const label = draft.label.trim();
    const command = draft.command.trim();
    if (!label || !command) {
      setFormError(`${t('customAcpName')} / ${t('customAcpCommand')}`);
      return;
    }
    const args = draft.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const envSet: Record<string, string> = {};
    for (const entry of draft.envPendingSet) {
      if (entry.key.trim()) envSet[entry.key.trim()] = entry.value;
    }
    const icon = buildDraftIcon(draft, label);

    setSaving(true);
    try {
      await upsert({
        ...(draft.id ? { id: draft.id } : {}),
        label,
        enabled: draft.enabled,
        command,
        args,
        nodeRuntime: draft.nodeRuntime.trim(),
        ...(Object.keys(envSet).length > 0 || draft.envRemove.length > 0
          ? {
              envPatch: {
                ...(Object.keys(envSet).length > 0 ? { set: envSet } : {}),
                ...(draft.envRemove.length > 0 ? { remove: draft.envRemove } : {}),
              },
            }
          : {}),
        systemPrompt: draft.systemPrompt.trim(),
        defaultModel: draft.defaultModel.trim(),
        defaultEffort: draft.defaultEffort.trim(),
        ...(draft.promptUsageMode ? { promptUsageMode: draft.promptUsageMode } : {}),
        icon,
      });
      setDraft(null);
      setNewEnvKey('');
      setNewEnvVal('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (profile: AdminCustomAcpProfile, nextEnabled: boolean): Promise<void> => {
    try {
      await upsert({
        id: profile.id,
        label: profile.label,
        enabled: nextEnabled,
        command: profile.command,
        args: profile.args,
        ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
        ...(profile.icon ? { icon: profile.icon } : {}),
      });
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : String(err), kind: 'error' });
    }
  };

  const handleMove = async (index: number, delta: -1 | 1): Promise<void> => {
    const ids = snapshot.profiles.map((p) => p.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    const copy = [...ids];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item!);
    try {
      await reorder(copy);
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : String(err), kind: 'error' });
    }
  };

  const handleProbe = async (profileId: string, mode: 'handshake' | 'session'): Promise<void> => {
    try {
      const res = await probe(profileId, mode);
      const badge = STATUS_BADGE_MAP[res.status];
      showToast({
        message: `${t(badge.key)}${res.agentName ? ` · ${res.agentName}` : ''}`,
        kind: res.status === 'initialized' || res.status === 'session-ready' ? 'success' : 'warn',
      });
    } catch (err) {
      if (isHarnessDeniedError(err)) {
        setProbeDisabledByHarness(true);
        showToast({ message: t('customAcpProbeDisabledInHarness'), kind: 'info' });
      } else {
        showToast({ message: stripIpcError(err), kind: 'error' });
      }
    }
  };

  const handleRescan = async (): Promise<void> => {
    rescanFeedback.reset();
    const ok = await discover();
    if (!mountedRef.current) return;
    if (ok) rescanFeedback.markCopied();
    else rescanFeedback.reset();
  };

  const handleDelete = async (id: string): Promise<void> => {
    try {
      await remove(id);
      if (draft?.id === id) setDraft(null);
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : String(err), kind: 'error' });
    }
  };

  const handleSetGroupAnchor = async (val: string): Promise<void> => {
    const next = val as BuiltInEngineId | '';
    try {
      await setGroupAnchor(next ? { afterBuiltin: next } : {});
    } catch (err) {
      showToast({ message: err instanceof Error ? err.message : String(err), kind: 'error' });
    }
  };

  const handleAddPendingEnv = (): void => {
    if (!draft) return;
    const key = newEnvKey.trim();
    if (!key) return;
    setDraft({
      ...draft,
      envRemove: draft.envRemove.filter((k) => k !== key),
      envPendingSet: [...draft.envPendingSet.filter((e) => e.key !== key), { key, value: newEnvVal }],
    });
    setNewEnvKey('');
    setNewEnvVal('');
  };

  const readOnlyStore = snapshot.storeCorrupt === true;
  const availableCandidates = discovered.filter(
    (c) => !c.alreadyAdded && !snapshot.profiles.some((p) => p.id === c.id),
  );
  const addableCandidatesCount = availableCandidates.filter(isQuickAddableCandidate).length;

  return (
    <div className="space-y-5">
      <p className="text-ui leading-6 text-ink-soft">{t('customAcpSubtitle')}</p>

      {readOnlyStore && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl bg-err/10 px-4 py-3 text-ui leading-5 text-err"
        >
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>{t('customAcpStoreCorruptBanner')}</span>
        </div>
      )}

      <div
        data-testid="custom-acp-security-notice"
        className="flex items-start gap-2.5 rounded-xl bg-bg-panel/80 px-4 py-3 text-[12px] leading-5 text-ink-soft"
      >
        <Shield size={15} className="mt-0.5 shrink-0 text-ink-faint" />
        <span>{t('customAcpRiskBanner')}</span>
      </div>

      {/* 顶部操作栏：手动添加 + 重新扫描 + 分组锚点 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={readOnlyStore}
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus size={14} />
            <span>{t('customAcpAdd')}</span>
          </button>
          <button
            type="button"
            disabled={discovering}
            onClick={() => void handleRescan()}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-bg-input px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-50"
          >
            {discovering ? (
              <RefreshCw size={13} className="animate-spin" />
            ) : rescanFeedback.isCopied() ? (
              <Check size={13} className="text-ok" />
            ) : (
              <RefreshCw size={13} />
            )}
            <span className={!discovering && rescanFeedback.isCopied() ? 'text-ok' : undefined}>
              {discovering
                ? t('customAcpScanning')
                : rescanFeedback.isCopied()
                  ? t('customAcpRescanned')
                  : t('customAcpRescan')}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2 text-[12px] text-ink-soft">
          <span className="shrink-0">{t('customAcpGroupAnchor')}</span>
          <Select
            disabled={readOnlyStore}
            value={snapshot.groupAnchor.afterBuiltin ?? ''}
            onChange={(val) => void handleSetGroupAnchor(val)}
            className="rounded-lg bg-bg-input px-2.5 py-1 text-[12px] text-ink outline-none"
          >
            <option value="">{t('customAcpGroupAnchorEnd')}</option>
            {BUILT_IN_ENGINE_IDS.map((id) => (
              <option key={id} value={id}>
                {t('customAcpGroupAnchorAfter', { engine: ENGINE_LABELS[id] })}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {/* 本机已检测到（自动发现） */}
      <div className="space-y-2.5 rounded-2xl border border-line bg-bg-panel p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Sparkles size={14} className="shrink-0 text-accent" />
              <span>{t('customAcpDiscoverTitle')}</span>
              {addableCandidatesCount > 0 && (
                <span className="shrink-0 rounded-md bg-accent/12 px-1.5 py-0.5 text-[10.5px] font-medium text-accent tabular-nums">
                  {addableCandidatesCount}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11.5px] leading-4 text-ink-faint">{t('customAcpDiscoverSubtitle')}</p>
          </div>
        </div>

        {discoverError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-3 rounded-lg bg-err/10 px-3 py-2 text-[12px] leading-5 text-err"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">{t('customAcpDiscoverFailed')}</div>
                <div className="font-mono text-[11px] leading-4 break-all opacity-90">{discoverError}</div>
              </div>
            </div>
            <button
              type="button"
              disabled={discovering}
              onClick={() => void discover()}
              className="shrink-0 whitespace-nowrap rounded-md bg-err/15 px-2.5 py-1 text-[11.5px] font-medium text-err transition hover:bg-err/25 disabled:opacity-50"
            >
              {t('retry')}
            </button>
          </div>
        )}

        {discovering && availableCandidates.length === 0 ? (
          <div className="flex items-center gap-2 py-2 text-[12px] text-ink-faint">
            <BrandSpinner size={12} color="var(--accent)" />
            <span>{t('customAcpScanning')}</span>
          </div>
        ) : availableCandidates.length === 0 ? (
          !discoverError ? (
            <p className="py-1 text-[12px] text-ink-faint">{t('customAcpDiscoverEmpty')}</p>
          ) : null
        ) : (
          <div className="divide-y divide-line/40">
            {availableCandidates.map((candidate) => {
              const tierMeta = TIER_BADGE_MAP[candidate.kind];
              const isAdding = addingCandidateId === candidate.id;
              const isForwarder = candidate.deprioritizedForwarder === true;
              const quickAddable = isQuickAddableCandidate(candidate);
              const envKeys = candidate.defaultEnv ? Object.keys(candidate.defaultEnv) : [];
              return (
                <div key={`${candidate.kind}:${candidate.id}:${candidate.commandPath}`} className="flex items-start gap-3 py-2.5 first:pt-1 last:pb-0.5">
                  <div className="mt-0.5 shrink-0">
                    <EngineIcon
                      engine={ACP_MANIFEST.id}
                      size={18}
                      customIcon={defaultCustomAcpIconForProfile(candidate.id, candidate.label, candidate.colorToken)}
                    />
                  </div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13px] font-medium text-ink">{candidate.label}</span>
                      <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${tierMeta.cls}`}>
                        {t(tierMeta.key)}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[11px] text-ink-faint">
                      {candidate.commandPath}
                      {!isForwarder && candidate.args.length > 0 ? ` ${candidate.args.join(' ')}` : ''}
                    </div>
                    {candidate.kind === 'heuristic' && (
                      <div className="text-[11px] leading-4 text-warn">{t('customAcpHeuristicHint')}</div>
                    )}
                    {isForwarder ? (
                      <div className="text-[11px] leading-4 text-warn">{t('customAcpForwarderShimHint')}</div>
                    ) : !candidate.runnable ? (
                      <div className="text-[11px] leading-4 text-warn">{t('customAcpShimRejectedHint')}</div>
                    ) : null}
                    {candidate.detectedNodeRuntime && quickAddable && (
                      <div className="truncate font-mono text-[11px] leading-4 text-ink-faint">
                        {t('customAcpDetectedNodeRuntime', { path: candidate.detectedNodeRuntime })}
                      </div>
                    )}
                    {envKeys.length > 0 && quickAddable && (
                      <div className="text-[11px] leading-4 text-ink-faint">
                        {t('customAcpDefaultEnvHint', { keys: envKeys.join(', ') })}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={readOnlyStore || isAdding}
                    onClick={() => void handleQuickAdd(candidate)}
                    className={`mt-0.5 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 py-1 text-[11.5px] font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                      quickAddable
                        ? 'bg-accent text-white hover:opacity-90'
                        : 'bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    {isAdding && <BrandSpinner size={11} color="#ffffff" />}
                    <span>
                      {isAdding
                        ? t('customAcpAdding')
                        : quickAddable
                          ? t('customAcpOneClickAdd')
                          : isForwarder
                            ? t('customAcpSelectRealCli')
                            : t('customAcpSelectBinary')}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 新建 / 编辑表单 */}
      {draft && (
        <div className="space-y-4 rounded-2xl border border-line bg-bg-panel p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <EngineIcon
                engine={ACP_MANIFEST.id}
                size={18}
                customIcon={buildDraftIcon(draft, draft.label || 'ACP')}
              />
              <span className="text-sm font-semibold">
                {draft.id ? `${t('customAcpEdit')} · ${draft.label || draft.id}` : t('customAcpAdd')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setDraft(null)}
              aria-label={t('customAcpCancel')}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <X size={14} />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpName')}</span>
              <input
                value={draft.label}
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                placeholder={t('customAcpNamePlaceholder')}
                className="w-full rounded-lg bg-bg-input px-3 py-1.5 text-ui text-ink outline-none placeholder:text-ink-faint"
              />
            </label>

            <div className="space-y-1">
              <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpCommand')}</span>
              <div className="flex items-center gap-1.5">
                <input
                  value={draft.command}
                  onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                  placeholder={t('customAcpCommandPlaceholder')}
                  className="min-w-0 flex-1 rounded-lg bg-bg-input px-3 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
                />
                <button
                  type="button"
                  onClick={() => void handleBrowseExecutable()}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-bg-active px-2.5 py-1.5 text-[12px] text-ink transition hover:bg-bg-hover"
                >
                  <FolderOpen size={13} />
                  <span>{t('customAcpBrowse')}</span>
                </button>
              </div>
              <span className="block text-[11px] leading-4 text-ink-faint">{t('customAcpCommandHint')}</span>
            </div>
          </div>

          <div className="space-y-1">
            <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpNodeRuntime')}</span>
            <div className="flex items-center gap-1.5">
              <input
                value={draft.nodeRuntime}
                onChange={(e) => setDraft({ ...draft, nodeRuntime: e.target.value })}
                placeholder={t('customAcpNodeRuntimePlaceholder')}
                className="min-w-0 flex-1 rounded-lg bg-bg-input px-3 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
              />
              <button
                type="button"
                onClick={() => void handleBrowseNodeRuntime()}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-bg-active px-2.5 py-1.5 text-[12px] text-ink transition hover:bg-bg-hover"
              >
                <FolderOpen size={13} />
                <span>{t('customAcpBrowse')}</span>
              </button>
            </div>
            <span className="block text-[11px] leading-4 text-ink-faint">{t('customAcpNodeRuntimeHint')}</span>
          </div>

          <label className="block space-y-1">
            <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpArgs')}</span>
            <textarea
              rows={2}
              value={draft.argsText}
              onChange={(e) => setDraft({ ...draft, argsText: e.target.value })}
              placeholder={t('customAcpArgsPlaceholder')}
              className="w-full resize-y rounded-lg bg-bg-input px-3 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
            />
            <span className="block text-[11px] leading-4 text-ink-faint">{t('customAcpArgsHint')}</span>
          </label>

          {/* 加密环境变量区（永不回显已存明文；安全存储不可用时仍可删除旧键） */}
          <div className="space-y-2">
            <div className="text-[11.5px] font-medium text-ink-soft">{t('customAcpEnv')}</div>
            {!snapshot.encryptionAvailable && (
              <div className="rounded-lg bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
                {t('customAcpEnvUnavailable')}
              </div>
            )}
            {(draft.existingEnvKeys.length > 0 || draft.envPendingSet.length > 0) && (
              <div className="space-y-1.5">
                {draft.existingEnvKeys
                  .filter((k) => !draft.envRemove.includes(k) && !draft.envPendingSet.some((p) => p.key === k))
                  .map((key) => (
                    <div key={key} className="flex items-center justify-between gap-2 rounded-lg bg-bg-input px-3 py-1.5 text-[12px]">
                      <span className="min-w-0 flex-1 truncate font-mono text-ink">{key}</span>
                      <span className="shrink-0 rounded-md bg-ok/12 px-1.5 py-0.5 text-[10.5px] text-ok">
                        {t('customAcpEnvSetBadge')}
                      </span>
                      <button
                        type="button"
                        onClick={() => setDraft({ ...draft, envRemove: [...draft.envRemove, key] })}
                        className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-err"
                      >
                        {t('customAcpDelete')}
                      </button>
                    </div>
                  ))}
                {draft.envPendingSet.map((entry) => (
                  <div key={entry.key} className="flex items-center justify-between gap-2 rounded-lg bg-bg-input px-3 py-1.5 text-[12px]">
                    <span className="min-w-0 flex-1 truncate font-mono text-ink">{entry.key}</span>
                    <span className="shrink-0 rounded-md bg-accent/15 px-1.5 py-0.5 text-[10.5px] text-accent">
                      ••••••••
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          envPendingSet: draft.envPendingSet.filter((p) => p.key !== entry.key),
                        })
                      }
                      className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-err"
                    >
                      {t('customAcpDelete')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {snapshot.encryptionAvailable && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={newEnvKey}
                  onChange={(e) => setNewEnvKey(e.target.value)}
                  placeholder={t('customAcpEnvKeyPlaceholder')}
                  className="min-w-[150px] flex-1 rounded-lg bg-bg-input px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
                />
                <input
                  type="password"
                  value={newEnvVal}
                  onChange={(e) => setNewEnvVal(e.target.value)}
                  placeholder={t('customAcpEnvValuePlaceholder')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddPendingEnv();
                    }
                  }}
                  className="min-w-[180px] flex-[1.4] rounded-lg bg-bg-input px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
                />
                <button
                  type="button"
                  disabled={!newEnvKey.trim()}
                  onClick={handleAddPendingEnv}
                  className="shrink-0 rounded-lg bg-bg-active px-3 py-1.5 text-[12px] font-medium text-ink transition hover:bg-bg-hover disabled:opacity-45"
                >
                  {t('customAcpEnvAdd')}
                </button>
              </div>
            )}
          </div>

          {/* 图标与强调色 */}
          <div className="space-y-2">
            <div className="text-[11.5px] font-medium text-ink-soft">{t('customAcpIconSection')}</div>
            <div className="flex flex-wrap items-center gap-2">
              {(() => {
                const availablePresetId = draft.presetId && hasCustomAcpPresetGlyph(draft.presetId)
                  ? draft.presetId
                  : draft.id && hasCustomAcpPresetGlyph(draft.id)
                    ? draft.id
                    : undefined;
                const modeBtn = (kind: ProfileDraft['iconKind'], labelKey: MsgKey): JSX.Element => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={draft.iconKind === kind}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        iconKind: kind,
                        ...(kind === 'preset' && availablePresetId ? { presetId: availablePresetId } : {}),
                      })
                    }
                    className={`rounded-full px-3 py-1 text-[11.5px] font-medium transition ${
                      draft.iconKind === kind
                        ? 'bg-accent/15 text-accent'
                        : 'bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
                    }`}
                  >
                    {t(labelKey)}
                  </button>
                );
                return (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {availablePresetId && modeBtn('preset', 'customAcpIconPreset')}
                    {modeBtn('monogram', 'customAcpIconModeMonogram')}
                    {modeBtn('fallback', 'customAcpIconFallback')}
                  </div>
                );
              })()}
              {draft.iconKind === 'monogram' && (
                <>
                  <input
                    maxLength={2}
                    value={draft.iconText}
                    onChange={(e) => setDraft({ ...draft, iconText: e.target.value })}
                    placeholder={t('customAcpIconMonogram')}
                    className="w-32 rounded-lg bg-bg-input px-2.5 py-1 text-[12px] text-ink outline-none placeholder:text-ink-faint"
                  />
                  <div className="flex items-center gap-1.5">
                    {CUSTOM_ACP_COLOR_TOKENS.map((token) => (
                      <button
                        key={token}
                        type="button"
                        aria-label={token}
                        onClick={() => setDraft({ ...draft, colorToken: token })}
                        className={`h-5 w-5 rounded-full transition ${COLOR_SWATCH_CLS[token]} ${
                          draft.colorToken === token ? 'ring-2 ring-accent ring-offset-2 ring-offset-bg-panel' : 'opacity-70 hover:opacity-100'
                        }`}
                      />
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* 自定义默认模型与思考深度（仅新建/切入会话生效，对话内临时切换绝不覆盖） */}
          {(() => {
            const draftProbe = draft.id ? lastProbeById[draft.id] : undefined;
            const modelListId = draft.id ? `acp-default-models-${draft.id}` : 'acp-default-models-new';
            const effortListId = draft.id ? `acp-default-efforts-${draft.id}` : 'acp-default-efforts-new';
            return (
              <div className="space-y-1.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="space-y-1">
                    <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpDefaultModel')}</span>
                    <input
                      list={draftProbe?.availableModels?.length ? modelListId : undefined}
                      value={draft.defaultModel}
                      onChange={(e) => setDraft({ ...draft, defaultModel: e.target.value })}
                      placeholder={t('customAcpDefaultModelPlaceholder')}
                      className="w-full rounded-lg bg-bg-input px-3 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
                    />
                    {draftProbe?.availableModels?.length ? (
                      <datalist id={modelListId}>
                        {draftProbe.availableModels.map((m) => (
                          <option key={m.id} value={m.id}>{m.name ? `${m.name} (${m.id})` : m.id}</option>
                        ))}
                      </datalist>
                    ) : null}
                  </label>
                  <label className="space-y-1">
                    <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpDefaultEffort')}</span>
                    <input
                      list={draftProbe?.effortOptions?.length ? effortListId : undefined}
                      value={draft.defaultEffort}
                      onChange={(e) => setDraft({ ...draft, defaultEffort: e.target.value })}
                      placeholder={t('customAcpDefaultEffortPlaceholder')}
                      className="w-full rounded-lg bg-bg-input px-3 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
                    />
                    {draftProbe?.effortOptions?.length ? (
                      <datalist id={effortListId}>
                        {draftProbe.effortOptions.map((eff) => (
                          <option key={eff} value={eff} />
                        ))}
                      </datalist>
                    ) : null}
                  </label>
                </div>
                <span className="block text-[11px] leading-4 text-ink-faint">{t('customAcpDefaultsHint')}</span>
              </div>
            );
          })()}

          <label className="block space-y-1">
            <span className="block text-[11.5px] font-medium text-ink-soft">{t('customAcpSystemPrompt')}</span>
            <textarea
              rows={2}
              value={draft.systemPrompt}
              onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })}
              placeholder={t('customAcpSystemPromptPlaceholder')}
              className="w-full resize-y rounded-lg bg-bg-input px-3 py-1.5 text-[12px] text-ink outline-none placeholder:text-ink-faint"
            />
          </label>

          {formError && (
            <div className="rounded-lg bg-err/10 px-3 py-2 text-[12px] text-err">{formError}</div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDraft(null)}
              className="rounded-full bg-bg-input px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
            >
              {t('customAcpCancel')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-full bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {saving && <BrandSpinner size={12} color="#ffffff" />}
              <span>{t('customAcpSave')}</span>
            </button>
          </div>
        </div>
      )}

      {/* 已配置 Profile 列表 */}
      {loadError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl bg-err/10 px-4 py-3 text-ui leading-5 text-err"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangle size={15} className="mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="font-medium">{t('customAcpLoadFailed')}</div>
              <div className="font-mono text-[11.5px] leading-4 break-all opacity-90">{loadError}</div>
            </div>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void load()}
            className="shrink-0 whitespace-nowrap rounded-md bg-err/15 px-2.5 py-1 text-[11.5px] font-medium text-err transition hover:bg-err/25 disabled:opacity-50"
          >
            {t('retry')}
          </button>
        </div>
      )}

      {snapshot.profiles.length === 0 ? (
        loadError ? null : loading && !loaded ? (
          <div className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-bg-panel px-4 py-6 text-ui text-ink-faint">
            <BrandSpinner size={13} color="var(--accent)" />
            <span>{t('customAcpLoading')}</span>
          </div>
        ) : (
          <div className="rounded-2xl border border-line bg-bg-panel px-4 py-6 text-center text-ui text-ink-faint">
            {readOnlyStore ? t('customAcpStoreCorruptEmpty') : t('customAcpEmpty')}
          </div>
        )
      ) : (
        <div className="space-y-3">
          {snapshot.profiles.map((profile, idx) => {
            const statusMeta = STATUS_BADGE_MAP[profile.status] ?? STATUS_BADGE_MAP.unverified;
            const probing = probingId === profile.id;
            const latestProbe = lastProbeById[profile.id];
            const resumableFlag =
              latestProbe?.supportsLoadSession !== undefined || latestProbe?.supportsResumeSession !== undefined
                ? Boolean(latestProbe.supportsLoadSession || latestProbe.supportsResumeSession)
                : undefined;

            return (
              <div
                key={profile.id}
                className="space-y-2.5 rounded-2xl border border-line bg-bg-panel px-4 py-3.5"
              >
                <div className="flex items-center gap-3">
                  <EngineIcon engine={ACP_MANIFEST.id} size={18} customIcon={profile.icon} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-[13.5px] font-semibold text-ink">{profile.label}</span>
                      <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${statusMeta.cls}`}>
                        {t(statusMeta.key)}
                      </span>
                      {resumableFlag !== undefined && (
                        <span className="shrink-0 rounded-md bg-bg-input px-1.5 py-0.5 text-[10.5px] text-ink-soft">
                          {resumableFlag ? t('customAcpResumableYes') : t('customAcpResumableNo')}
                        </span>
                      )}
                      {latestProbe?.modelCount !== undefined && latestProbe.modelCount > 0 && (
                        <span className="shrink-0 rounded-md bg-bg-input px-1.5 py-0.5 text-[10.5px] text-ink-soft tabular-nums">
                          {t('customAcpProbeModelsCount', { n: latestProbe.modelCount })}
                        </span>
                      )}
                      {latestProbe?.effortOptions && latestProbe.effortOptions.length > 0 && (
                        <span className="shrink-0 rounded-md bg-bg-input px-1.5 py-0.5 text-[10.5px] text-ink-soft tabular-nums">
                          {t('customAcpProbeEffortCount', { n: latestProbe.effortOptions.length })}
                        </span>
                      )}
                      {profile.defaultModel && (
                        <span className="shrink-0 rounded-md bg-bg-input px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft">
                          {t('customAcpDefaultModelBadge', { model: profile.defaultModel })}
                        </span>
                      )}
                      {profile.defaultEffort && (
                        <span className="shrink-0 rounded-md bg-bg-input px-1.5 py-0.5 font-mono text-[10.5px] text-ink-soft">
                          {t('customAcpDefaultEffortBadge', { effort: profile.defaultEffort })}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11.5px] text-ink-faint">
                      {profile.command}
                      {profile.args.length > 0 ? ` ${profile.args.join(' ')}` : ''}
                    </div>
                    {profile.nodeRuntime && (
                      <div className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">
                        {t('customAcpNodeRuntimeBadge', { path: profile.nodeRuntime })}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Toggle
                      checked={profile.enabled}
                      disabled={readOnlyStore}
                      onChange={(next) => void handleToggleEnabled(profile, next)}
                    />
                  </div>
                </div>

                {/* 错误 / 探测摘要（含持久化退出码与 stderr 摘要） */}
                {(() => {
                  const errorText = latestProbe?.error ?? profile.lastError;
                  const stderrSummary = latestProbe?.stderrSummary ?? profile.lastStderrSummary;
                  const exitCode = latestProbe ? latestProbe.exitCode : profile.lastExitCode;
                  const exitSignal = latestProbe ? latestProbe.exitSignal : profile.lastExitSignal;
                  if (!errorText && !stderrSummary) return null;
                  const showExitCode =
                    exitCode !== undefined &&
                    exitCode !== null &&
                    !(errorText && /\bexit code\b/i.test(errorText));
                  const showExitSignal =
                    Boolean(exitSignal) && !(errorText && /\bsignal\b/i.test(errorText));
                  const hasAbiMismatch = /NODE_MODULE_VERSION\s+\d+/i.test(
                    `${errorText ?? ''}\n${stderrSummary ?? ''}`,
                  );
                  return (
                    <div className="space-y-1.5 rounded-lg bg-err/8 px-3 py-2 text-[11px] leading-4 text-err">
                      {(errorText || showExitCode || showExitSignal) && (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono break-all">
                          {errorText && <span>{errorText}</span>}
                          {showExitCode && (
                            <span className="shrink-0 rounded bg-err/12 px-1.5 py-0.5 text-[10.5px] tabular-nums">
                              {t('customAcpExitCode', { code: String(exitCode) })}
                            </span>
                          )}
                          {showExitSignal && (
                            <span className="shrink-0 rounded bg-err/12 px-1.5 py-0.5 text-[10.5px]">
                              {t('customAcpExitSignal', { signal: String(exitSignal) })}
                            </span>
                          )}
                        </div>
                      )}
                      {stderrSummary && (
                        <div className="whitespace-pre-wrap font-mono text-[11px] leading-4 break-all opacity-90">
                          {stderrSummary}
                        </div>
                      )}
                      {hasAbiMismatch && (
                        <div className="text-[11px] leading-4 text-warn">{t('customAcpAbiMismatchHint')}</div>
                      )}
                    </div>
                  );
                })()}

                {/* 操作按钮行 */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={probing || probeDisabledByHarness}
                      onClick={() => void handleProbe(profile.id, 'handshake')}
                      className="inline-flex items-center gap-1 rounded-lg bg-bg-input px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {probing ? <BrandSpinner size={11} color="var(--accent)" /> : <Play size={11} />}
                      <span>{probing ? t('customAcpProbing') : t('customAcpProbeHandshake')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={probing || probeDisabledByHarness}
                      onClick={() => void handleProbe(profile.id, 'session')}
                      className="inline-flex items-center gap-1 rounded-lg bg-bg-input px-2.5 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <CheckCircle2 size={11} />
                      <span>{t('customAcpProbeSession')}</span>
                    </button>
                    {probeDisabledByHarness && (
                      <span className="text-[11px] leading-4 text-ink-faint">{t('customAcpProbeDisabledHint')}</span>
                    )}
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={readOnlyStore || idx === 0}
                      aria-label={t('customAcpMoveUp')}
                      onClick={() => void handleMove(idx, -1)}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      disabled={readOnlyStore || idx === snapshot.profiles.length - 1}
                      aria-label={t('customAcpMoveDown')}
                      onClick={() => void handleMove(idx, 1)}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink disabled:opacity-30"
                    >
                      <ArrowDown size={12} />
                    </button>
                    <button
                      type="button"
                      disabled={readOnlyStore}
                      aria-label={t('customAcpEdit')}
                      onClick={() => openEdit(profile)}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
                    >
                      <Pencil size={11} />
                      <span>{t('customAcpEdit')}</span>
                    </button>
                    <ProfileDeleteButton
                      profileId={profile.id}
                      disabled={readOnlyStore}
                      onConfirm={() => void handleDelete(profile.id)}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
