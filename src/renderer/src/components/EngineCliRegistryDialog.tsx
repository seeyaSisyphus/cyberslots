/**
 * EngineCliRegistryDialog — 设置页「引擎版本」区块的独立 npm 更新源配置弹窗。
 *
 * 为什么做成按需弹窗而非逐行 tag + 常驻大输入框：
 * 更改 npm 更新源属于低频高级操作，且所有 npm 形态引擎共享同一个覆盖源
 * （`settings.engineUpdateRegistry`）。平时只在标题栏保留轻量入口，点击后在
 * 宽裕的编辑弹窗内展示当前生效源、提供快捷预设与完整输入框。
 *
 * 编辑型弹窗契约（`docs/agents/ui.md`）：
 * - 不传 `closeOnBackdrop`（禁止 click-outside 误关闭丢失编辑内容）；
 * - 支持 Esc / 取消 / 右上角 1:1 正圆 × 关闭；
 * - 校验逻辑复用 `@shared/engineDefaults` 单一真源 `sanitizeEngineUpdateRegistry`。
 */

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Globe, X } from 'lucide-react';

import { sanitizeEngineUpdateRegistry } from '@shared/engineDefaults';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import DialogFrame from './DialogFrame';
import { SETTINGS_INPUT_CLS } from './SettingsPrimitives';
import { Tip } from './Tip';

const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org';

export function EngineCliRegistryDialog({
  open,
  savedRegistry,
  detectedRegistry,
  disabled,
  onSave,
  onClose,
}: {
  open: boolean;
  savedRegistry: string;
  /** 本轮版本探测实际用到的源（仅在未覆盖时反映本机 npmrc 默认源）。 */
  detectedRegistry?: string;
  /** 有引擎处于升级中时锁定保存入口。 */
  disabled?: boolean;
  onSave: (cleanRegistry: string) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const t = useT();
  const [draft, setDraft] = useState(savedRegistry);
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setDraft(savedRegistry);
    setInvalid(false);
    setSaving(false);
    setSaveError(null);
  }, [open, savedRegistry]);

  const handleClose = (): void => {
    if (saving) return;
    onClose();
  };

  const submit = async (): Promise<void> => {
    if (saving || disabled) return;
    const trimmed = draft.trim();
    const clean = sanitizeEngineUpdateRegistry(trimmed);
    if (trimmed !== '' && clean === '') {
      setInvalid(true);
      setSaveError(null);
      return;
    }
    setInvalid(false);
    setDraft(clean);
    if (clean === savedRegistry) {
      onClose();
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(clean);
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setSaveError(t('cliRegistrySaveFailed', { msg: err instanceof Error ? err.message : String(err) }));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const draftClean = sanitizeEngineUpdateRegistry(draft);
  const draftIsEmpty = draft.trim() === '';
  const activeUrl = savedRegistry || detectedRegistry || '';
  const activeSummary = savedRegistry
    ? t('cliRegistryCurrentCustom', { url: savedRegistry })
    : detectedRegistry
      ? t('cliRegistryCurrentDefault', { url: detectedRegistry })
      : t('cliRegistryCurrentDefaultPlain');

  // 仅对 URL 片段施加 font-mono，中文/英文说明与左侧标签同用 font-sans 并按基线对齐，
  // 避免 monospace 的 CJK 回退字体基线偏移导致「当前生效」与右侧文字错位。
  const renderActiveSummary = (): ReactNode => {
    if (!activeUrl) return activeSummary;
    const idx = activeSummary.indexOf(activeUrl);
    if (idx === -1) return activeSummary;
    return (
      <>
        {activeSummary.slice(0, idx)}
        <span className="font-mono">{activeUrl}</span>
        {activeSummary.slice(idx + activeUrl.length)}
      </>
    );
  };

  return (
    <DialogFrame
      open={open}
      onClose={handleClose}
      z="z-50"
      ariaLabel={t('cliRegistryDialogTitle')}
      className="w-[460px] rounded-2xl border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Globe size={16} className="shrink-0 text-accent" />
          <span className="truncate text-sm font-semibold text-ink">{t('cliRegistryDialogTitle')}</span>
        </div>
        <Tip content={t('close')} side="top">
          <button
            type="button"
            onClick={handleClose}
            disabled={saving}
            aria-label={t('close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:opacity-40"
          >
            <X size={14} />
          </button>
        </Tip>
      </div>

      <p className="mb-3 text-[11.5px] leading-5 text-ink-soft">{t('cliUpdateRegistryHint')}</p>

      <div className="mb-3 flex items-baseline gap-2 rounded-xl border border-line bg-bg-panel px-3 py-2 text-[11px] leading-4">
        <span className="shrink-0 text-ink-faint">{t('cliRegistryCurrentLabel')}</span>
        <span className="min-w-0 flex-1 break-all text-ink">{renderActiveSummary()}</span>
      </div>

      <label className="mb-1.5 block text-[11.5px] font-medium text-ink" htmlFor="engine-cli-registry-input">
        {t('cliUpdateRegistryLabel')}
      </label>
      <input
        id="engine-cli-registry-input"
        data-autofocus
        type="text"
        value={draft}
        placeholder={t('cliUpdateRegistryPlaceholder')}
        disabled={saving || disabled}
        onChange={(e) => {
          setDraft(e.target.value);
          if (invalid) setInvalid(false);
          if (saveError) setSaveError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void submit();
          }
        }}
        className={`${SETTINGS_INPUT_CLS} w-full font-mono text-[12px] ${
          invalid || saveError ? 'border-err focus:border-err' : ''
        } disabled:cursor-not-allowed disabled:opacity-40`}
      />

      {invalid && <div className="mt-1.5 text-[11px] text-err">{t('cliUpdateRegistryInvalid')}</div>}
      {saveError && <div className="mt-1.5 break-all text-[11px] text-err">{saveError}</div>}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-ink-faint">{t('cliRegistryPresetsLabel')}</span>
        <button
          type="button"
          disabled={saving || disabled}
          onClick={() => {
            setDraft('');
            setInvalid(false);
            setSaveError(null);
          }}
          className={`rounded-md border px-2 py-0.5 text-[11px] transition disabled:cursor-not-allowed disabled:opacity-40 ${
            draftIsEmpty
              ? 'border-accent/40 bg-accent/10 text-accent'
              : 'border-line text-ink-soft hover:bg-bg-hover'
          }`}
        >
          {t('cliRegistryPresetDefault')}
        </button>
        <button
          type="button"
          disabled={saving || disabled}
          onClick={() => {
            setDraft(OFFICIAL_NPM_REGISTRY);
            setInvalid(false);
            setSaveError(null);
          }}
          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition disabled:cursor-not-allowed disabled:opacity-40 ${
            draftClean === OFFICIAL_NPM_REGISTRY
              ? 'border-accent/40 bg-accent/10 text-accent'
              : 'border-line text-ink-soft hover:bg-bg-hover'
          }`}
        >
          <span>{t('cliRegistryPresetOfficial')}</span>
          <span className="font-mono text-[10px] opacity-75">registry.npmjs.org</span>
        </button>
      </div>

      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          onClick={handleClose}
          disabled={saving}
          className="rounded-xl border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover disabled:opacity-40"
        >
          {t('cancel')}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={saving || disabled}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-60"
        >
          {saving && <BrandSpinner size={12} color="#fff" />}
          {saving ? t('cliRegistrySaving') : t('cliRegistrySave')}
        </button>
      </div>
    </DialogFrame>
  );
}
