/**
 * SettingsDocuments — 设置页「工具」分类下的文档附件策略配置。
 *
 * 引擎协议能力固定，用户只配置真正有原生文档通道的组合：
 *  - Kimi KAP：PDF/Word/Excel 全部原生上传
 *  - opencode：仅 PDF 原生
 * 其他引擎没有原生文档 part，文档一律本地提取，无需配置。
 */

import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';

import type { AppSettings, DocumentAttachmentSettings, DocumentModelOverride, EngineId } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { useT } from '../i18n';
import { Section } from './SettingsView';
import { IconButton } from './IconButton';
import { Select } from './Select';

interface DocumentsSectionProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

/**
 * 「模型级覆盖」可选的引擎 —— **入选判据**（此前未成文，门禁据此记了一笔借款）：
 * **只有声明了 `adapter.nativeDocumentExtensions` 的引擎才可能出现**。
 *
 * 依据在主进程决策链里（`engine/documentPolicy.ts` 的 `resolveNativeDocumentExtensions`）：
 * 它**遍历 `engineNativeExtensions`** —— 未声明该能力的引擎集合为空，循环体一次都不进，
 * 用户覆盖（决策链第 2 步）**永不被查询** → 对这类引擎加覆盖规则是死配置。
 * 当前声明者只有 kimi（5 种扩展名）与 opencode（仅 .pdf）；codex / omp / claude / dsh / agy
 * 都未声明（codex 源码里也明写「原生文档 part（nativeDocumentExtensions 未声明）」）。
 *
 * ⚠ 新引擎接入时若给适配器加了 `nativeDocumentExtensions`，**必须同时**把它的 id 加到这里，
 * 否则用户无法为该引擎新建覆盖规则（门禁的 `registry.docOverrideEngines` 面盯这条）。
 *
 * **omp-rpc 刻意不入列**：它的适配器**未声明 `nativeDocumentExtensions`**
 * （RPC 的 `prompt` 只有文本与图片 part，无原生文档 part —— 见 `@shared/engineCapabilities`
 * 里 omp-rpc 的原生文档扩展行）—— 文档一律本地提取后注入，加覆盖规则是死配置。
 */
const OVERRIDE_ENGINES: EngineId[] = ['kimi', 'opencode'];

const SELECT_CLS = 'rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none';
const INPUT_CLS = 'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-faint';

function modeLabelKey(mode: DocumentAttachmentSettings['kimiKap']): 'docModeAuto' | 'docModeNative' | 'docModeExtract' {
  return mode === 'native' ? 'docModeNative' : mode === 'extract' ? 'docModeExtract' : 'docModeAuto';
}

export function DocumentsSection({ settings, commit }: DocumentsSectionProps): JSX.Element {
  const t = useT();
  const cfg: DocumentAttachmentSettings = settings.documentAttachments ?? {
    kimiKap: 'auto',
    opencodePdf: 'auto',
    overrides: [],
  };
  const patch = (p: Partial<DocumentAttachmentSettings>): void => {
    commit({ documentAttachments: { ...cfg, ...p } });
  };
  const [engine, setEngine] = useState<EngineId>('kimi');
  const [pattern, setPattern] = useState('');
  const [mode, setMode] = useState<DocumentModelOverride['mode']>('extract');
  const [extensions, setExtensions] = useState('');

  const addOverride = (): void => {
    const modelPattern = pattern.trim();
    if (!modelPattern) return;
    const exts = extensions
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.startsWith('.') ? s : `.${s}`));
    const next: DocumentModelOverride = {
      engine,
      modelPattern,
      mode,
      ...(exts.length ? { extensions: [...new Set(exts)] } : {}),
    };
    patch({ overrides: [...cfg.overrides, next] });
    setPattern('');
    setExtensions('');
  };

  return (
    <Section title={t('docSection')}>
      <div className="space-y-3">
        <p className="rounded-xl border border-line bg-bg-panel px-4 py-3 text-[11.5px] leading-5 text-ink-faint">
          {t('docEngineAbilityHint')}
        </p>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block rounded-xl border border-line px-4 py-3">
            <span className="text-ui font-medium">{t('docKimiKapLabel')}</span>
            <Select
              value={cfg.kimiKap}
              onChange={(v) => patch({ kimiKap: v as DocumentAttachmentSettings['kimiKap'] })}
              className={`${SELECT_CLS} mt-2 w-full`}
            >
              <option value="auto">{t('docModeAuto')}</option>
              <option value="native">{t('docModeNative')}</option>
              <option value="extract">{t('docModeExtract')}</option>
            </Select>
            <span className="mt-1.5 block text-[11px] leading-5 text-ink-faint">{t('docKimiKapHint')}</span>
          </label>

          <label className="block rounded-xl border border-line px-4 py-3">
            <span className="text-ui font-medium">{t('docOpencodePdfLabel')}</span>
            <Select
              value={cfg.opencodePdf}
              onChange={(v) => patch({ opencodePdf: v as DocumentAttachmentSettings['opencodePdf'] })}
              className={`${SELECT_CLS} mt-2 w-full`}
            >
              <option value="auto">{t('docModeAuto')}</option>
              <option value="native">{t('docModeNative')}</option>
              <option value="extract">{t('docModeExtract')}</option>
            </Select>
            <span className="mt-1.5 block text-[11px] leading-5 text-ink-faint">{t('docOpencodePdfHint')}</span>
          </label>
        </div>

        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('docOtherEnginesLabel')}</div>
          <div className="mt-1 text-[11px] leading-5 text-ink-faint">{t('docOtherEnginesHint')}</div>
        </div>

        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('docOverridesLabel')}</div>
          <div className="mt-1 text-[11px] leading-5 text-ink-faint">{t('docOverridesHint')}</div>

          <div className="mt-3 space-y-2">
            {cfg.overrides.length === 0 && (
              <div className="rounded-lg bg-bg-hover px-3 py-2 text-[11.5px] text-ink-faint">{t('docOverrideEmpty')}</div>
            )}
            {cfg.overrides.map((o, i) => (
              <div key={`${o.engine}-${o.modelPattern}-${i}`} className="flex items-center gap-2 rounded-lg bg-bg-hover px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-[12px]">
                  <span className="font-semibold text-ink">{ENGINE_LABELS[o.engine]}</span>
                  <span className="mx-1.5 text-ink-faint">·</span>
                  <span className="font-mono text-ink-soft">{o.modelPattern}</span>
                  <span className="mx-1.5 text-ink-faint">→</span>
                  <span className="text-ink-soft">{t(o.mode === 'native' ? 'docModeNative' : 'docModeExtract')}</span>
                  {o.extensions?.length ? (
                    <span className="ml-1.5 font-mono text-[10.5px] text-ink-faint">{o.extensions.join(', ')}</span>
                  ) : null}
                </span>
                <IconButton
                  bare
                  label={t('docOverrideRemove')}
                  onClick={() => patch({ overrides: cfg.overrides.filter((_, idx) => idx !== i) })}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Trash2 size={12} />
                </IconButton>
              </div>
            ))}
          </div>

          <div className="mt-3 grid gap-2 sm:grid-cols-[110px_1fr_120px]">
            <Select value={engine} onChange={(v) => setEngine(v as EngineId)} className={`${SELECT_CLS} w-full`}>
              {OVERRIDE_ENGINES.map((id) => (
                <option key={id} value={id}>{ENGINE_LABELS[id]}</option>
              ))}
            </Select>
            <input
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              placeholder={t('docOverrideModelPattern')}
              className={`${INPUT_CLS} w-full font-mono text-[12px]`}
            />
            <Select
              value={mode}
              onChange={(v) => setMode(v as DocumentModelOverride['mode'])}
              className={`${SELECT_CLS} w-full`}
            >
              <option value="native">{t('docModeNative')}</option>
              <option value="extract">{t('docModeExtract')}</option>
            </Select>
            <input
              value={extensions}
              onChange={(e) => setExtensions(e.target.value)}
              placeholder={t('docOverrideExtensions')}
              className={`${INPUT_CLS} w-full font-mono text-[12px] sm:col-span-2`}
            />
            <button
              type="button"
              onClick={addOverride}
              disabled={!pattern.trim()}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 sm:col-span-1"
            >
              <Plus size={13} />
              {t('docOverrideAdd')}
            </button>
          </div>
        </div>

        <p className="text-[11px] leading-5 text-ink-faint">{t('docFailureCacheHint')}</p>
      </div>
    </Section>
  );
}
