/**
 * SettingsVision — 设置页「工具」分类下的视觉 MCP（Vision Bridge）配置模块。
 *
 * 全按用户配置执行：baseUrl/apiKey/模型/提示词显式配置；引擎 + 模型名单
 * 决定挂载 cyberslots-vision MCP 与自动转写的生效范围；失败策略 per-target
 * （note = 附注提示，block = 阻止发送）。模型名单从各引擎 catalog 勾选
 * （useRoleCatalogs 目录数据源，赛马配置同款），运行时精确匹配。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Eye, EyeOff, Plus, Search, Trash2, Zap } from 'lucide-react';

import type { AppSettings, EngineId, VisionSettings, VisionTarget } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { DEFAULT_VISION_PROMPT } from '@shared/vision';
import { stripModelVariantSuffix } from '@shared/modelName';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { useDismissOnAncestorScroll } from '../hooks/useDismissOnAncestorScroll';
import { useEscClose } from '../hooks/useEscClose';
import { useMenuAnimation } from '../hooks/useMenuAnimation';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { Section, Toggle } from './SettingsView';
import { SettingGroup, SettingInfoTip, SettingRow } from './SettingRow';
import { useRoleCatalogs, enumerateRoleModelOptions } from './race/modelCatalogs';
import type { ModelOption } from './race/modelCatalogs';
import { filterModelOptions } from '@shared/modelCatalog';
import { ModelList } from './ModelList';
import { Select } from './Select';

interface VisionPaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

/** 可选引擎（antigravity 无注入面不提供；kimi/opencode/dsh 供高级用户按需添加）。
 *  dsh 无 per-session MCP 挂载面，但主进程发送路径的自动转写照常生效 ——
 *  默认名单含 dsh（DeepSeek 纯文本模型，图片一律转写）。 */
const VISION_ENGINE_OPTIONS: EngineId[] = ['codex', 'claude', 'omp', 'dsh', 'kimi', 'opencode', 'pi'];

const INPUT_CLS =
  'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-faint';
const MONO_INPUT_CLS =
  'rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] outline-none placeholder:text-ink-faint';
const SELECT_CLS = 'rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none';
const ICON_BTN_CLS = 'flex h-5 w-5 items-center justify-center self-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink';

export function VisionSection({ settings, commit }: VisionPaneProps): JSX.Element {
  const t = useT();
  const vision = settings.vision;
  const patchVision = (v: Partial<VisionSettings>): void => commit({ vision: { ...vision, ...v } });
  const [showKey, setShowKey] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'running' | 'ok' | 'fail'>('idle');
  const [testInfo, setTestInfo] = useState('');
  // 模型名单从各引擎 catalog 勾选（赛马配置同款目录数据源，挂载即懒加载）。
  const { snap, ocCatalog, ompCatalog, dshCatalog } = useRoleCatalogs(true);
  const piModels = useChatStore((s) => s.piModels);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  // 视觉名单里有 Pi 目标且目录未就绪 → 懒拉一次（无活会话时一次性只读探针）。
  useEffect(() => {
    if (piModels.length > 0) return;
    if (!vision.targets.some((target) => needsPiCatalog(target.engine))) return;
    void loadPiCatalog();
  }, [vision.targets, piModels.length, loadPiCatalog]);
  const catalogReady = (engine: EngineId): boolean => {
    if (engine === 'opencode') return ocCatalog != null;
    if (engine === 'omp') return ompCatalog != null;
    if (engine === 'dsh') return dshCatalog != null;
    return snap != null;
  };
  // claude 对接第三方网关时按「实际下发模型 id」识别（运行时 resolveClaudeActualModelId
  // 解析别名后再匹配）——选择器值用快照 actualModels 的实际 id 而非别名；未映射别名原样。
  // **value 必须是原值**（它就是运行时与 modelId 比对的那个 id），只剥 label 的
  // `[1M]`/`[262k]` 变体后缀 —— 那只是 CLI 对变体加的标记，显示出来会让同一模型
  // 看起来像两个（用户裁决「显示到用户界面的不带 1M」）。
  const optionsFor = (engine: EngineId): ModelOption[] => {
    const base = enumerateRoleModelOptions(engine, {
      snap,
      ocCatalog,
      ompCatalog,
      dshCatalog,
      piModels,
      settings,
      lang: settings.language,
    });
    if (engine !== 'claude') return base;
    const actual = snap?.claude.actualModels;
    if (!actual) return base;
    const seen = new Set<string>();
    const out: ModelOption[] = [];
    for (const o of base) {
      const id = actual[o.value]?.trim() || o.value;
      // 多别名指向同一实际模型（如 default 与 sonnet 同档）只保留一项。
      if (seen.has(id)) continue;
      seen.add(id);
      // 未映射的别名（id === 槽位名）：保留内置友好名（`Claude Sonnet`），别拿裸 id 顶掉。
      if (id === o.value) {
        out.push(o);
        continue;
      }
      out.push({ value: id, label: `${stripModelVariantSuffix(id)}（${o.value}）` });
    }
    return out;
  };
  const runTest = async (): Promise<void> => {
    if (testState === 'running') return;
    setTestState('running');
    setTestInfo('');
    try {
      const r = await window.cyberslots.visionTest();
      if (r.ok) {
        setTestState('ok');
        setTestInfo(`${t('visionTestOk')}${r.ms ?? 0}ms)`);
      } else {
        setTestState('fail');
        setTestInfo(`${t('visionTestFail')}${r.error ?? ''}`);
      }
    } catch (err) {
      setTestState('fail');
      setTestInfo(`${t('visionTestFail')}${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <Section title={t('visionSection')}>
      <div className="space-y-4">
        <SettingGroup>
          <SettingRow label={t('visionEnabledLabel')} hint={t('visionEnabledHint')}>
            <Toggle checked={vision.enabled} onChange={(v) => patchVision({ enabled: v })} />
          </SettingRow>
          <div className="flex items-center gap-3 px-4 py-2.5">
            <button
            disabled={testState === 'running'}
            onClick={() => void runTest()}
            className="flex items-baseline gap-1.5 self-center rounded-lg bg-accent px-3 py-1 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {testState === 'running' ? (
              <BrandSpinner size={14} color="#fff" className="self-center" />
            ) : (
              <Zap size={14} className="self-center" />
            )}
            {t('visionTestConnection')}
          </button>
          {testState === 'ok' && <span className="text-[11.5px] text-green-600 dark:text-green-400">{testInfo}</span>}
          {testState === 'fail' && <span className="min-w-0 flex-1 break-all text-[11.5px] text-warn">{testInfo}</span>}
          </div>
        </SettingGroup>

        <div className="grid gap-3 rounded-xl border border-line bg-bg-panel/40 px-4 py-3 sm:grid-cols-2">
          <label data-settings-row data-settings-hint={t('visionBaseUrlHint')} className="group/row block">
            <span className="flex items-center gap-1 text-ui font-medium">
              <span>
                {t('visionBaseUrl')}
                <span className="ml-0.5 align-super text-[12px] font-semibold leading-none text-warn">{t('visionRequiredBadge')}</span>
              </span>
              <SettingInfoTip content={t('visionBaseUrlHint')} />
            </span>
            <input
              value={vision.baseUrl}
              onChange={(e) => patchVision({ baseUrl: e.target.value })}
              className={`${MONO_INPUT_CLS} mt-1.5 w-full ${!vision.baseUrl.trim() ? 'border-warn' : ''}`}
              placeholder="https://your-provider.com/v1"
            />
          </label>
          <label data-settings-row data-settings-hint={t('visionApiKeyHint')} className="group/row block">
            <span className="flex items-center gap-1 text-ui font-medium">
              <span>{t('visionApiKey')}</span>
              <SettingInfoTip content={t('visionApiKeyHint')} />
            </span>
            <span className="relative mt-1.5 block">
              <input
                type={showKey ? 'text' : 'password'}
                value={vision.apiKey}
                onChange={(e) => patchVision({ apiKey: e.target.value })}
                className={`${MONO_INPUT_CLS} w-full pr-8`}
                placeholder="sk-…"
                autoComplete="off"
              />
              <Tip content={showKey ? t('visionHideKey') : t('visionShowKey')}>
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className={`${ICON_BTN_CLS} absolute right-1 top-1/2 -translate-y-1/2`}
                >
                  {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                </button>
              </Tip>
            </span>
          </label>
          <label className="block">
            <span className="text-ui font-medium">
              {t('visionModel')}
              <span className="ml-0.5 align-super text-[12px] font-semibold leading-none text-warn">{t('visionRequiredBadge')}</span>
            </span>
            <input
              value={vision.model}
              onChange={(e) => patchVision({ model: e.target.value })}
              className={`${MONO_INPUT_CLS} mt-1.5 w-full ${!vision.model.trim() ? 'border-warn' : ''}`}
              placeholder="vision-model"
            />
          </label>
          <div className="grid gap-x-6 gap-y-4 sm:col-span-2 sm:grid-cols-2">
            <label className="block">
              <span className="text-ui font-medium">{t('visionTimeout')}</span>
              <input
                type="number"
                value={vision.timeoutMs}
                min={1000}
                max={120000}
                step={1000}
                onChange={(e) => patchVision({ timeoutMs: Number(e.target.value) || vision.timeoutMs })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
            </label>
            <label data-settings-row data-settings-hint={t('visionMaxTokensHint')} className="group/row block">
              <span className="flex items-center gap-1 text-ui font-medium">
                <span>{t('visionMaxTokens')}</span>
                <SettingInfoTip content={t('visionMaxTokensHint')} />
              </span>
              <input
                type="number"
                value={vision.maxTokens}
                min={256}
                max={8192}
                step={512}
                onChange={(e) => patchVision({ maxTokens: Number(e.target.value) || vision.maxTokens })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
            </label>
            <label className="block">
              <span className="text-ui font-medium">{t('visionMaxSide')}</span>
              <input
                type="number"
                value={vision.maxSide}
                min={256}
                max={4096}
                step={256}
                onChange={(e) => patchVision({ maxSide: Number(e.target.value) || vision.maxSide })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
            </label>
            <label data-settings-row data-settings-hint={t('visionMaxConcurrentHint')} className="group/row block">
              <span className="flex items-center gap-1 text-ui font-medium">
                <span>{t('visionMaxConcurrent')}</span>
                <SettingInfoTip content={t('visionMaxConcurrentHint')} />
              </span>
              <input
                type="number"
                value={vision.maxConcurrent}
                min={1}
                max={8}
                step={1}
                onChange={(e) => patchVision({ maxConcurrent: Number(e.target.value) || vision.maxConcurrent })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
            </label>
            <label data-settings-row data-settings-hint={t('visionDeadlineHint')} className="group/row block">
              <span className="flex items-center gap-1 text-ui font-medium">
                <span>{t('visionDeadline')}</span>
                <SettingInfoTip content={t('visionDeadlineHint')} />
              </span>
              <input
                type="number"
                value={vision.deadlineMs}
                min={5000}
                max={300000}
                step={5000}
                onChange={(e) => patchVision({ deadlineMs: Number(e.target.value) || vision.deadlineMs })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
            </label>
          </div>
          <div data-settings-row data-settings-hint={t('visionPromptHint')} className="group/row block sm:col-span-2">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1 text-ui font-medium">
                <span>{t('visionPrompt')}</span>
                <SettingInfoTip content={t('visionPromptHint')} />
              </span>
              <button
                type="button"
                onClick={() => patchVision({ prompt: DEFAULT_VISION_PROMPT })}
                className="text-[11px] text-ink-soft transition hover:text-ink"
              >
                {t('visionPromptReset')}
              </button>
            </div>
            <textarea
              value={vision.prompt}
              onChange={(e) => patchVision({ prompt: e.target.value })}
              rows={9}
              className={`${INPUT_CLS} mt-1.5 w-full resize-y leading-5`}
            />
          </div>

          <div data-settings-row data-settings-hint={t('visionQueryConditionedHint')} className="group/row flex items-center justify-between gap-6 sm:col-span-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 text-ui font-medium">
              <span>{t('visionQueryConditioned')}</span>
              <SettingInfoTip content={t('visionQueryConditionedHint')} />
            </div>
            <Toggle checked={vision.queryConditioned} onChange={(v) => patchVision({ queryConditioned: v })} />
          </div>
        </div>

        <div data-settings-row data-settings-hint={t('visionTargetsHint')} className="group/row rounded-xl border border-line bg-bg-panel/40 px-4 py-3">
          <div className="flex items-center gap-1 text-ui font-medium">
            <span>{t('visionTargets')}</span>
            <SettingInfoTip content={t('visionTargetsHint')} />
          </div>
          <div className="mt-3 space-y-2">
            {vision.targets.map((target, i) => (
              <VisionTargetRow
                key={`${target.engine}-${i}`}
                target={target}
                options={optionsFor(target.engine)}
                catalogReady={catalogReady(target.engine)}
                onChange={(patch) =>
                  patchVision({
                    targets: vision.targets.map((t2, j) => (j === i ? { ...t2, ...patch } : t2)),
                  })
                }
                onRemove={() => patchVision({ targets: vision.targets.filter((_, j) => j !== i) })}
              />
            ))}
          </div>
          <button
            type="button"
            onClick={() =>
              patchVision({
                targets: [...vision.targets, { engine: 'codex', models: [], onError: 'note' }],
              })
            }
            className="mt-3 flex items-baseline gap-1.5 rounded-lg px-2 py-1 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink"
          >
            <Plus size={14} className="self-center" />
            {t('visionAddTarget')}
          </button>
          {(!vision.baseUrl.trim() || !vision.model.trim()) && (
            <p className="mt-2 text-[11px] text-warn">{t('visionKeyMissing')}</p>
          )}
        </div>
      </div>
    </Section>
  );
}

function VisionTargetRow({
  target,
  options,
  catalogReady,
  onChange,
  onRemove,
}: {
  target: VisionTarget;
  options: ModelOption[];
  catalogReady: boolean;
  onChange: (patch: Partial<VisionTarget>) => void;
  onRemove: () => void;
}): JSX.Element {
  const t = useT();
  // 不兼容旧配置：目录就绪后把不在目录里的存量条目（旧通配模式等）一次性清掉。
  // 目录为空（引擎未配置/无凭据）时不清 —— 无法区分「失效」与「目录没拉全」，
  // 误清会把该引擎目标静默变为不生效（空名单 = 不选就是没有）。
  const optionValues = useMemo(() => new Set(options.map((o) => o.value)), [options]);
  useEffect(() => {
    if (!catalogReady || optionValues.size === 0) return;
    const cleaned = target.models.filter((m) => optionValues.has(m));
    if (cleaned.length !== target.models.length) onChange({ models: cleaned });
  }, [catalogReady, optionValues, target.models, onChange]);
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
      <Select
        value={target.engine}
        onChange={(v) => onChange({ engine: v as EngineId })}
        className={SELECT_CLS}
      >
        {VISION_ENGINE_OPTIONS.map((id) => (
          <option key={id} value={id}>
            {ENGINE_LABELS[id]}
          </option>
        ))}
      </Select>
      <VisionModelPicker
        options={options}
        catalogReady={catalogReady}
        selected={target.models}
        onChange={(models) => onChange({ models })}
      />
      <Tip content={t('visionOnError')}>
      <Select
        value={target.onError}
        onChange={(v) => onChange({ onError: v === 'block' ? 'block' : 'note' })}
        className={SELECT_CLS}
      >
        <option value="note">{t('visionOnErrorNote')}</option>
        <option value="block">{t('visionOnErrorBlock')}</option>
      </Select>
      </Tip>
      <Tip content={t('visionRemoveTarget')}><button type="button" onClick={onRemove} className={ICON_BTN_CLS}>
        <Trash2 size={13} />
      </button></Tip>
    </div>
  );
}

/** 视觉白名单模型选择器 —— 从该引擎模型目录勾选的弹层多选（空选择 = 不生效，
 *  不选就是没有，而非全部模型）。
 *  只展示目录内条目；存量里不在目录的条目由 VisionTargetRow 在目录就绪后清理。 */
function VisionModelPicker({
  options,
  catalogReady,
  selected,
  onChange,
}: {
  options: ModelOption[];
  catalogReady: boolean;
  selected: string[];
  onChange: (next: string[]) => void;
}): JSX.Element {
  const t = useT();
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const { menuOpen, leaving } = useMenuAnimation(open);
  useEscClose(open, () => setOpen(false));
  const [query, setQuery] = useState('');

  // 打开时重置过滤；只有触发钮祖先滚动才关闭（fixed 浮层会与锚点脱节）。
  // 弹层内部列表 / 无关容器（正文流式输出自动滚动）不关。
  const closeMenu = useCallback((): void => setOpen(false), []);
  useEffect(() => {
    if (open) setQuery('');
  }, [open]);
  useDismissOnAncestorScroll(open, btnRef, popRef, closeMenu);

  const q = query.trim();
  const shownOptions = filterModelOptions(options, query);

  const toggle = (v: string): void => {
    onChange(selected.includes(v) ? selected.filter((s) => s !== v) : [...selected, v]);
  };

  // 空间不足时向上翻（下方 <240px 且上方更宽裕），高度按实际可用空间收敛，
  // 防按钮靠近窗口底部时弹层顶出视口被截断。
  const popupStyle = (): CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const width = 320;
    const spaceBelow = window.innerHeight - r.bottom - 8;
    const spaceAbove = r.top - 8;
    const up = spaceBelow < 240 && spaceAbove > spaceBelow;
    return {
      position: 'fixed',
      left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
      width,
      maxHeight: Math.min(380, window.innerHeight * 0.7, up ? spaceAbove : spaceBelow),
      ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }),
    };
  };

  return (
    <div className="min-w-[180px] flex-1">
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none transition hover:bg-bg-hover"
      >
        <span className={`min-w-0 flex-1 truncate text-left ${selected.length ? '' : 'text-ink-soft'}`}>
          {selected.length ? t('visionModelsCount', { n: selected.length }) : t('visionModelsNone')}
        </span>
        <ChevronDown size={12} className="shrink-0 self-center text-ink-faint" />
      </button>
      {menuOpen &&
        createPortal(
          <>
            <div data-airspace-safe="settings-view-overlay" className={`fixed inset-0 z-30 ${leaving ? 'overlay-out' : 'overlay-in'}`} onClick={() => setOpen(false)} />
            <div
              ref={popRef}
              style={popupStyle()}
              className={`z-40 flex flex-col overflow-hidden rounded-xl border border-line bg-bg-input shadow-xl ${leaving ? 'pop-out pointer-events-none' : 'pop-in'}`}
            >
              <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                <Search size={13} className="shrink-0 self-center text-ink-faint" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('visionModelsSearch')}
                  className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-ink-faint"
                />
              </div>
              <div className="flex items-baseline gap-1 border-b border-line px-2 py-1 text-[12px]">
                <button
                  type="button"
                  onClick={() => onChange(options.map((o) => o.value))}
                  className="rounded px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('visionModelsSelectAll')}
                </button>
                <button
                  type="button"
                  onClick={() => onChange([])}
                  className="rounded px-1.5 py-0.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink"
                >
                  {t('visionModelsClearAll')}
                </button>
                <span className="flex-1" />
                <span className="self-center text-ink-faint">
                  {selected.length}/{options.length}
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
                {!catalogReady && (
                  <div className="flex items-center gap-2 px-3 py-2 text-[12px] text-ink-faint">
                    <BrandSpinner size={12} color="var(--accent)" />
                    {t('visionModelsLoading')}
                  </div>
                )}
                {catalogReady && options.length === 0 && !q && (
                  <div className="px-3 py-2 text-[12px] text-ink-faint">{t('visionModelsEmpty')}</div>
                )}
                {catalogReady && shownOptions.length === 0 && (options.length > 0 || !!q) && (
                  <div className="px-3 py-2 text-[12px] text-ink-faint">{t('ocNoMatch')}</div>
                )}
                {/* 多选语义（契约 149）：左侧 checkbox 是选中态 SSOT，行恒中性。
                    **不传 current** —— 白名单是「清理不在目录里的存量选择」的面，
                    传 current 会让被隐藏/已下架的存量值赖在列表里清不掉。 */}
                <ModelList
                  mode="multi"
                  items={shownOptions}
                  checked={selected}
                  onToggle={toggle}
                />
              </div>
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}
