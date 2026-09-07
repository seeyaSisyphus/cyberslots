/**
 * RaceFireSheet — 手机端发起赛马（简化版 P2）：
 * - 六个角色可选引擎/模型/思考深度（默认来自桌面 settings.race）
 * - 仅图片附件，复用 addImageFiles（6 张 / ≤5MB）
 * - 信任/上下文由桌面 race.create 自动处理，手机无开关
 * - 无草稿：每次打开都从默认配置重新初始化，关闭即丢弃
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ImagePlus, X } from 'lucide-react';

import { useT } from '../i18n';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { client, useRemoteStore, type LocalImage } from '../store/remoteStore';
import { addImageFiles, triggerImagePicker } from '../services/images';
import { BrandHero } from './BrandHero';
import { EngineIcon } from './EngineIcon';
import { SelectSheet, type SelectOption } from './SelectSheet';
import { Sheet } from './Sheet';
import type {
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceAdoptStrategy,
  RemoteRaceDefaults,
  RemoteRacePreJudgeMode,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
} from '../rpc/protocol';

type RoleField = 'engine' | 'model' | 'effort';

const FALLBACK_DEFAULTS: RemoteRaceDefaults = {
  enableRacerC: false,
  defaultPreJudgeMode: 'off',
  roles: {
    racerA: { engine: 'codex', modelId: '', effort: '' },
    racerB: { engine: 'kimi', modelId: '', effort: '' },
    racerC: { engine: 'opencode', modelId: '', effort: '' },
    judge: { engine: 'codex', modelId: '', effort: '' },
    builder: { engine: 'codex', modelId: '', effort: '' },
    auditor: { engine: 'codex', modelId: '', effort: '' },
  },
};

const ROLE_ORDER: RemoteRaceRole[] = ['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'];
const ALL_ROLES: RemoteRaceRole[] = [...ROLE_ORDER, 'preJudge'];

function roleDefaults(defaults: RemoteRaceDefaults, role: RemoteRaceRole): RemoteRaceRoleConfig {
  const d = role === 'preJudge' ? defaults.roles.preJudge ?? defaults.roles.judge : defaults.roles[role];
  return { engine: d?.engine ?? 'codex', modelId: d?.modelId ?? '', effort: d?.effort || '' };
}

export default function RaceFireSheet({
  open,
  onClose,
  sessionId,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
}): JSX.Element | null {
  const t = useT();
  const raceDefaults = useRemoteStore((s) => s.raceDefaults);
  const refreshRaceDefaults = useRemoteStore((s) => s.refreshRaceDefaults);
  const fireRace = useRemoteStore((s) => s.fireRace);
  const showToast = useRemoteStore((s) => s.showToast);

  const [prompt, setPrompt] = useState('');
  const [roles, setRoles] = useState<Record<RemoteRaceRole, RemoteRaceRoleConfig>>(
      () => Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(FALLBACK_DEFAULTS, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>,
  );
  const [racerC, setRacerC] = useState(false);
  const [preJudgeMode, setPreJudgeMode] = useState<RemoteRacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RemoteRaceAdoptStrategy | ''>('');
  const [designateComment, setDesignateComment] = useState('');
  const [images, setImages] = useState<LocalImage[]>([]);
  const [sending, setSending] = useState(false);
  const [picker, setPicker] = useState<{ role: RemoteRaceRole; field: RoleField } | null>(null);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  const [defaultsApplied, setDefaultsApplied] = useState(false);
  const [loading, setLoading] = useState(true);

  const fileRef = useRef<HTMLInputElement>(null);

  // 每次打开：不保存草稿，重置为桌面默认（raceDefaults 尚未拉到时用内置兜底）。
  useEffect(() => {
    if (!open) return;
    const defaults = raceDefaults ?? FALLBACK_DEFAULTS;
    setPrompt('');
    setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(defaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
    setRacerC(defaults.enableRacerC);
    setPreJudgeMode(defaults.defaultPreJudgeMode);
    setDesignateStrategy(defaults.defaultDesignateStrategy ?? 'adoptA');
    setDesignateComment('');
    setImages([]);
    setSending(false);
    setPicker(null);
    setStrategyOpen(false);
    setDefaultsApplied(!!raceDefaults);
    setLoading(true);
    // 等 defaults / 引擎列表 / 模型目录全部收口后再展示表单，避免选项闪动。
    void Promise.allSettled([
      refreshRaceDefaults(),
      client.call<EngineInfo[]>('engine.listAvailable', {}, 30_000).then(setEngines).catch(() => undefined),
      client
        .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false }, 30_000)
        .then((cat) => setCatalog(cat ?? {}))
        .catch(() => undefined),
    ]).finally(() => setLoading(false));
  }, [open, sessionId]);

  // race.defaults 异步到达后的补种：面板已打开且尚未应用过真实默认时才回填，
  // 不会覆盖用户随后做的选择。
  useEffect(() => {
    if (!open || !raceDefaults || defaultsApplied) return;
    setRoles(Object.fromEntries(ALL_ROLES.map((r) => [r, roleDefaults(raceDefaults, r)])) as Record<RemoteRaceRole, RemoteRaceRoleConfig>);
    setRacerC(raceDefaults.enableRacerC);
    setPreJudgeMode(raceDefaults.defaultPreJudgeMode);
    setDesignateStrategy(raceDefaults.defaultDesignateStrategy ?? 'adoptA');
    setDefaultsApplied(true);
  }, [open, raceDefaults, defaultsApplied]);

  // 目录到达后把空模型/思考深度物化为实际值（不再显示「引擎默认」）。
  useEffect(() => {
    if (!open || Object.keys(catalog).length === 0) return;
    setRoles((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const role of ALL_ROLES) {
        const cfg = next[role];
        const models = catalog[cfg.engine]?.models ?? [];
        if (!cfg.modelId && models[0]) {
          next[role] = { ...cfg, modelId: models[0].value };
          changed = true;
        }
        const model = models.find((m) => m.value === next[role].modelId);
        if (!next[role].effort && model?.efforts?.[0]) {
          next[role] = { ...next[role], effort: model.efforts[0] };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [open, catalog]);

  // 系统返回：先关策略/字段选择器，再关整个发令 sheet。
  useBackIntercept(open && strategyOpen, () => setStrategyOpen(false), { modal: 'race-fire-strategy' });
  useBackIntercept(open && !!picker, () => setPicker(null), { modal: 'race-fire-picker' });
  useBackIntercept(open && !picker && !strategyOpen, onClose, { modal: 'race-fire-sheet' });

  const engineOptions = useMemo<SelectOption[]>(
    () => engines.map((e) => ({ value: e.id, label: e.label })),
    [engines],
  );

  const adoptOptions = useMemo<SelectOption<RemoteRaceAdoptStrategy>[]>(
    () => [
      { value: 'adoptA', label: t('raceAdoptAdoptA') },
      { value: 'adoptB', label: t('raceAdoptAdoptB') },
      { value: 'adoptC', label: t('raceAdoptAdoptC') },
      { value: 'preferA', label: t('raceAdoptPreferA') },
      { value: 'preferB', label: t('raceAdoptPreferB') },
      { value: 'preferC', label: t('raceAdoptPreferC') },
    ],
    [t],
  );

  const modelOptionsFor = (role: RemoteRaceRole): SelectOption[] => {
    const cfg = roles[role];
    const models = catalog[cfg.engine]?.models ?? [];
    const opts: SelectOption[] = models.map((m) => ({ value: m.value, label: m.label }));
    if (cfg.modelId && !opts.some((o) => o.value === cfg.modelId)) {
      opts.push({ value: cfg.modelId, label: cfg.modelId });
    }
    return opts;
  };

  const effortOptionsFor = (role: RemoteRaceRole): SelectOption[] => {
    const cfg = roles[role];
    const model = catalog[cfg.engine]?.models?.find((m) => m.value === cfg.modelId);
    const efforts = model?.efforts ?? [];
    const opts: SelectOption[] = efforts.map((e) => ({ value: e, label: e }));
    if (cfg.effort && !opts.some((o) => o.value === cfg.effort)) {
      opts.push({ value: cfg.effort, label: cfg.effort });
    }
    return opts;
  };

  const engineLabel = (engine: string): string => engines.find((e) => e.id === engine)?.label ?? engine;
  const modelLabel = (cfg: RemoteRaceRoleConfig): string => {
    if (!cfg.modelId) return '' ;
    return catalog[cfg.engine]?.models?.find((m) => m.value === cfg.modelId)?.label ?? cfg.modelId;
  };
  const effortLabel = (cfg: RemoteRaceRoleConfig): string => cfg.effort || '' ;
  const setRole = (role: RemoteRaceRole, patch: Partial<RemoteRaceRoleConfig>): void => {
    setRoles((prev) => ({ ...prev, [role]: { ...prev[role], ...patch } }));
  };

  const pickEngine = (value: string): void => {
    if (!picker) return;
    const models = catalog[value]?.models ?? [];
    const modelId = models[0]?.value ?? '' ;
    const effort = models[0]?.efforts?.[0] ?? '' ;
    setRole(picker.role, { engine: value, modelId, effort });
  };
  const pickModel = (value: string): void => {
    if (!picker) return;
    const model = catalog[roles[picker.role].engine]?.models?.find((m) => m.value === value);
    setRole(picker.role, { modelId: value, effort: model?.efforts?.[0] ?? '' });
  };
  const pickEffort = (value: string): void => {
    if (!picker) return;
    setRole(picker.role, { effort: value });
  };

  const imagesReady = images.every((im) => im.dataBase64.length > 0);
  const submit = async (): Promise<void> => {
    if (sending) return;
    if (!prompt.trim()) {
      showToast(t('raceFireNeedPrompt'));
      return;
    }
    if (!imagesReady) {
      showToast(t('raceFireImageProcessing'));
      return;
    }
    setSending(true);
    try {
        const payloadRoles: Partial<Record<RemoteRaceRole, RemoteRaceRoleConfig>> = {};
        for (const role of ROLE_ORDER) {
          if (role === 'racerC' && !racerC) continue;
          payloadRoles[role] = roles[role];
        }
        if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
          payloadRoles.preJudge = roles.preJudge;
        }
      const result = await fireRace({
        parentSessionId: sessionId,
        prompt: prompt.trim(),
        roles: payloadRoles,
        preJudgeMode,
        designateStrategy: preJudgeMode === 'designate' && designateStrategy ? designateStrategy : undefined,
        designateComment: preJudgeMode === 'designate' && designateComment.trim() ? designateComment.trim() : undefined,
        images: images.map((im) => ({ mime: im.mime, dataBase64: im.dataBase64 })),
      });
      onClose();
      showToast(t('raceFireSuccess'));
      // 发起成功直达赛马页（投影已就地入 store，页面立即可渲染）。
      if (result) location.hash = `race/${result.raceId}`;
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('raceFireError'));
    } finally {
      setSending(false);
    }
  };

  const visibleRoles = [...ROLE_ORDER.filter((r) => r !== 'racerC' || racerC), ...(preJudgeMode === 'suggest' || preJudgeMode === 'auto' ? (['preJudge'] as RemoteRaceRole[]) : [])];
  const pickerRole = picker?.role;
  const pickerField = picker?.field;

  return (
    <>
      <Sheet
        open={open}
        onClose={sending ? () => undefined : onClose}
        dock
        fullHeight
        dismissable={!sending && !picker && !strategyOpen}
        cardClassName="h-[100dvh] flex flex-col"
      >
        <div
          className="flex shrink-0 items-center justify-between px-4 py-3 select-none z-10"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <span className="text-[16px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
            🏇 {t('raceFireTitle')}
          </span>
          <button
            type="button"
            onClick={onClose}
            disabled={sending}
            className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
            aria-label={t('close')}
          >
            <X size={17} />
          </button>
        </div>
          <div className="relative min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {loading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2" style={{ background: 'var(--bg)' }}>
                <BrandHero size={44} />
                <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('loading')}</span>
              </div>
            )}

          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={4}
            placeholder={t('raceFirePromptPlaceholder')}
            className="no-scrollbar w-full resize-none rounded-xl px-3 py-2 text-[13px] outline-none"
            style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
          />

          {/* 图片附件：仅图片，复用现有选图/压缩/上限 */}
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
              <span>{t('raceFireImages')}</span>
              <button
                type="button"
                onClick={() => triggerImagePicker(fileRef.current)}
                className="flex items-center gap-1 rounded-md px-2 py-0.5"
                style={{ color: 'var(--accent)' }}
              >
                <ImagePlus size={12} /> {t('raceFireAddImage')}
              </button>
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              style={{
                position: 'fixed',
                top: '-9999px',
                left: '-9999px',
                opacity: 0,
                width: '1px',
                height: '1px',
                pointerEvents: 'none',
              }}
              onChange={(e) => {
                addImageFiles(e.target.files, images, setImages, showToast);
                e.target.value = '';
              }}
            />
            {images.length > 0 && (
              <div className="flex gap-1.5 overflow-x-auto py-1 no-scrollbar">
                {images.map((im) => (
                  <div key={im.previewUrl} className="relative shrink-0 pt-1.5 pr-1.5">
                    <img src={im.previewUrl} alt="" className="h-14 w-14 rounded-lg object-cover" style={{ border: '1px solid var(--line)' }} />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (im.previewUrl.startsWith('blob:')) {
                          try { URL.revokeObjectURL(im.previewUrl); } catch { /* ignore */ }
                        }
                        setImages((list) => list.filter((x) => x.previewUrl !== im.previewUrl));
                      }}
                      className="absolute right-0 top-0 flex h-4 w-4 items-center justify-center rounded-full text-white shadow-sm transition active:scale-90"
                      style={{ background: 'var(--err)' }}
                      aria-label="移除图片"
                    >
                      <X size={10} strokeWidth={2.5} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 角色配置 */}
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>{t('raceFireRoles')}</span>
              <label className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--ink-soft)' }}>
                <input
                  type="checkbox"
                  checked={racerC}
                  onChange={(e) => setRacerC(e.target.checked)}
                />
                {t('raceFireRacerC')}
              </label>
            </div>
            <div className="space-y-1.5">
              {visibleRoles.map((role) => {
                const cfg = roles[role];
                return (
                  <div key={role} className="flex items-center gap-1.5 rounded-xl border px-2 py-1.5" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
                    <EngineIcon engine={cfg.engine} size={14} />
                    <span className="w-14 shrink-0 text-[11.5px] font-semibold" style={{ color: 'var(--ink)' }}>{t(`raceRole${role[0].toUpperCase()}${role.slice(1)}` as never)}</span>
                    <button
                      type="button"
                      onClick={() => setPicker({ role, field: 'engine' })}
                      className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[11px]"
                      style={{ color: 'var(--ink-soft)' }}
                    >
                      {engineLabel(cfg.engine)}
                    </button>
                      <>
                        <button
                          type="button"
                          onClick={() => setPicker({ role, field: 'model' })}
                          className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[11px]"
                          style={{ color: 'var(--ink-soft)' }}
                        >
                          {modelLabel(cfg)}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPicker({ role, field: 'effort' })}
                          className="min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[11px]"
                          style={{ color: 'var(--ink-soft)' }}
                        >
                          {effortLabel(cfg)}
                        </button>
                      </>
                    <ChevronRight size={12} style={{ color: 'var(--ink-faint)' }} />
                    </div>
                );
              })}
            </div>
          </div>

          {/* AI 初审 */}
          <div className="mt-3">
            <span className="text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>{t('raceFirePreJudgeLabel')}</span>
            <div className="mt-1.5 grid grid-cols-4 gap-1">
              {(['off', 'suggest', 'auto', 'designate'] as RemoteRacePreJudgeMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPreJudgeMode(mode)}
                  className={`rounded-lg px-1 py-1.5 text-[11px] transition ${preJudgeMode === mode ? 'font-semibold' : ''}`}
                  style={{
                    background: preJudgeMode === mode ? 'var(--accent-soft)' : 'var(--bg-panel)',
                    color: preJudgeMode === mode ? 'var(--accent)' : 'var(--ink-soft)',
                    border: '1px solid var(--line)',
                  }}
                >
                  {t(`raceFirePreJudge${mode[0].toUpperCase()}${mode.slice(1)}` as never)}
                </button>
              ))}
            </div>
            {preJudgeMode === 'designate' && (
              <div className="mt-2 space-y-1.5">
                <button
                  type="button"
                  onClick={() => setStrategyOpen(true)}
                  className="flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11.5px]"
                  style={{ borderColor: 'var(--line)', color: 'var(--ink-soft)' }}
                >
                  <span>{t('raceFireDesignateStrategy')}</span>
                  <span>{adoptOptions.find((o) => o.value === designateStrategy)?.label ?? designateStrategy}</span>
                </button>
                <textarea
                  value={designateComment}
                  onChange={(e) => setDesignateComment(e.target.value)}
                  rows={2}
                  placeholder={t('raceFireDesignateCommentPlaceholder')}
                  className="w-full resize-none rounded-lg px-2.5 py-1.5 text-[12px] outline-none"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-input)', color: 'var(--ink)' }}
                />
              </div>
            )}
          </div>

          <div className="mt-3 space-y-1 text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
            <div>· {t('raceFireAutoContext')}</div>
            <div>· {t('raceFireAutoTrust')}</div>
          </div>
        </div>

        <div className="border-t px-4 py-2.5" style={{ borderColor: 'var(--line)' }}>
          <button
            type="button"
              disabled={sending || loading}
            onClick={() => void submit()}
            className="flex h-9 w-full items-center justify-center rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-50"
            style={{ background: 'var(--accent)' }}
          >
            {loading ? t('loading') : sending ? t('raceFireFiring') : t('raceFireSubmit')}
          </button>
        </div>
      </Sheet>

      {/* 角色字段选择器 */}
      {pickerRole && pickerField && (
        <>
          <SelectSheet
            open={pickerField === 'engine'}
            onClose={() => setPicker(null)}
            title={t(`raceRole${pickerRole[0].toUpperCase()}${pickerRole.slice(1)}` as never)}
            value={roles[pickerRole].engine}
            options={engineOptions}
              searchable={false}
            onChange={(v) => pickEngine(v)}
          />
          <SelectSheet
            open={pickerField === 'model'}
            onClose={() => setPicker(null)}
            title={t(`raceRole${pickerRole[0].toUpperCase()}${pickerRole.slice(1)}` as never)}
              value={roles[pickerRole].modelId ?? ''}
            options={modelOptionsFor(pickerRole)}
            onChange={(v) => pickModel(v)}
          />
          <SelectSheet
            open={pickerField === 'effort'}
            onClose={() => setPicker(null)}
            title={t(`raceRole${pickerRole[0].toUpperCase()}${pickerRole.slice(1)}` as never)}
            value={roles[pickerRole].effort || ''}
            options={effortOptionsFor(pickerRole)}
            onChange={(v) => pickEffort(v)}
          />
        </>
      )}

      {/* designate 策略选择器 */}
      <SelectSheet
        open={strategyOpen}
        onClose={() => setStrategyOpen(false)}
        title={t('raceFireDesignateStrategy')}
        value={designateStrategy || 'adoptA'}
        options={adoptOptions}
        onChange={(v) => setDesignateStrategy(v)}
      />
    </>
  );
}
