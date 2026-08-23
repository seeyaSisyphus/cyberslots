/**
 * SettingsVision — 设置页「工具」分类下的视觉 MCP（Vision Bridge）配置模块。
 *
 * 全按用户配置执行：baseUrl/apiKey/模型/提示词显式配置；引擎 + 模型名单
 * 决定挂载 cyberslots-vision MCP 与自动转写的生效范围；失败策略 per-target
 * （note = 附注提示，block = 阻止发送）。
 */

import { useEffect, useState } from 'react';
import { Eye, EyeOff, Plus, Trash2, Zap } from 'lucide-react';

import type { AppSettings, EngineId, VisionSettings, VisionTarget } from '@shared/types';
import { ENGINE_LABELS } from '@shared/types';
import { DEFAULT_VISION_PROMPT } from '@shared/vision';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { Section, Toggle } from './SettingsView';

interface VisionPaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

/** 可选引擎（antigravity 无注入面不提供；kimi/opencode/dsh 供高级用户按需添加）。
 *  dsh 无 per-session MCP 挂载面，但主进程发送路径的自动转写照常生效 ——
 *  默认名单含 dsh（DeepSeek 纯文本模型，图片一律转写）。 */
const VISION_ENGINE_OPTIONS: EngineId[] = ['codex', 'claude', 'omp', 'dsh', 'kimi', 'opencode'];

const INPUT_CLS =
  'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-soft';
const MONO_INPUT_CLS =
  'rounded-lg border border-line bg-bg-input px-2 py-1 font-mono text-[12px] outline-none placeholder:text-ink-soft';
const SELECT_CLS = 'rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none';
const ICON_BTN_CLS = 'flex h-5 w-5 items-center justify-center self-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink';

export function VisionSection({ settings, commit }: VisionPaneProps): JSX.Element {
  const t = useT();
  const vision = settings.vision;
  const patchVision = (v: Partial<VisionSettings>): void => commit({ vision: { ...vision, ...v } });
  const [showKey, setShowKey] = useState(false);
  const [testState, setTestState] = useState<'idle' | 'running' | 'ok' | 'fail'>('idle');
  const [testInfo, setTestInfo] = useState('');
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
      <div className="space-y-3">
        <div className="flex items-center justify-between rounded-xl border border-line px-4 py-3">
          <div>
            <div className="text-ui font-medium">{t('visionEnabledLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('visionEnabledHint')}</div>
          </div>
          <Toggle checked={vision.enabled} onChange={(v) => patchVision({ enabled: v })} />
        </div>

        <div className="flex items-center gap-3 rounded-xl border border-line px-4 py-3">
          <button
            type="button"
            disabled={testState === 'running'}
            onClick={() => void runTest()}
            className="flex items-baseline gap-1.5 self-center rounded-lg bg-accent px-3 py-1 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {testState === 'running' ? (
              <BrandSpinner size={14} className="self-center" />
            ) : (
              <Zap size={14} className="self-center" />
            )}
            {t('visionTestConnection')}
          </button>
          {testState === 'ok' && <span className="text-[11.5px] text-green-600 dark:text-green-400">{testInfo}</span>}
          {testState === 'fail' && <span className="min-w-0 flex-1 break-all text-[11.5px] text-warn">{testInfo}</span>}
        </div>

        <div className="grid gap-3 rounded-xl border border-line px-4 py-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-ui font-medium">
              {t('visionBaseUrl')}
              <span className="ml-0.5 align-super text-[12px] font-semibold leading-none text-warn">{t('visionRequiredBadge')}</span>
            </span>
            <input
              value={vision.baseUrl}
              onChange={(e) => patchVision({ baseUrl: e.target.value })}
              className={`${MONO_INPUT_CLS} mt-1.5 w-full ${!vision.baseUrl.trim() ? 'border-warn' : ''}`}
              placeholder="https://your-provider.com/v1"
            />
            <span className="mt-1 block text-[11px] text-ink-faint">{t('visionBaseUrlHint')}</span>
          </label>
          <label className="block">
            <span className="text-ui font-medium">{t('visionApiKey')}</span>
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
            <span className="mt-1 block text-[11px] text-ink-faint">{t('visionApiKeyHint')}</span>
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
            <label className="block">
              <span className="text-ui font-medium">{t('visionMaxTokens')}</span>
              <input
                type="number"
                value={vision.maxTokens}
                min={256}
                max={8192}
                step={512}
                onChange={(e) => patchVision({ maxTokens: Number(e.target.value) || vision.maxTokens })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
              <span className="mt-1 block text-[11px] text-ink-faint">{t('visionMaxTokensHint')}</span>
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
            <label className="block">
              <span className="text-ui font-medium">{t('visionMaxConcurrent')}</span>
              <input
                type="number"
                value={vision.maxConcurrent}
                min={1}
                max={8}
                step={1}
                onChange={(e) => patchVision({ maxConcurrent: Number(e.target.value) || vision.maxConcurrent })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
              <span className="mt-1 block text-[11px] text-ink-faint">{t('visionMaxConcurrentHint')}</span>
            </label>
            <label className="block">
              <span className="text-ui font-medium">{t('visionDeadline')}</span>
              <input
                type="number"
                value={vision.deadlineMs}
                min={5000}
                max={300000}
                step={5000}
                onChange={(e) => patchVision({ deadlineMs: Number(e.target.value) || vision.deadlineMs })}
                className={`${INPUT_CLS} mt-1.5 w-full`}
              />
              <span className="mt-1 block text-[11px] text-ink-faint">{t('visionDeadlineHint')}</span>
            </label>
          </div>
          <label className="block sm:col-span-2">
            <span className="flex items-baseline justify-between">
              <span className="text-ui font-medium">{t('visionPrompt')}</span>
              <button
                type="button"
                onClick={() => patchVision({ prompt: DEFAULT_VISION_PROMPT })}
                className="text-[11px] text-ink-soft transition hover:text-ink"
              >
                {t('visionPromptReset')}
              </button>
            </span>
            <textarea
              value={vision.prompt}
              onChange={(e) => patchVision({ prompt: e.target.value })}
              rows={9}
              className={`${INPUT_CLS} mt-1.5 w-full resize-y leading-5`}
            />
            <span className="mt-1 block text-[11px] text-ink-faint">{t('visionPromptHint')}</span>
          </label>

          <div className="flex items-center justify-between sm:col-span-2">
            <div>
              <div className="text-ui font-medium">{t('visionQueryConditioned')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('visionQueryConditionedHint')}</div>
            </div>
            <Toggle checked={vision.queryConditioned} onChange={(v) => patchVision({ queryConditioned: v })} />
          </div>
        </div>

        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('visionTargets')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('visionTargetsHint')}</div>
          <div className="mt-3 space-y-2">
            {vision.targets.map((target, i) => (
              <VisionTargetRow
                key={`${target.engine}-${i}`}
                target={target}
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
  onChange,
  onRemove,
}: {
  target: VisionTarget;
  onChange: (patch: Partial<VisionTarget>) => void;
  onRemove: () => void;
}): JSX.Element {
  const t = useT();
  const [modelsDraft, setModelsDraft] = useState(target.models.join(', '));
  useEffect(() => setModelsDraft(target.models.join(', ')), [target.models]);
  const commitModels = (): void => {
    const next = modelsDraft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (next.join(', ') !== target.models.join(', ')) onChange({ models: next });
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
      <select
        value={target.engine}
        onChange={(e) => onChange({ engine: e.target.value as EngineId })}
        className={SELECT_CLS}
      >
        {VISION_ENGINE_OPTIONS.map((id) => (
          <option key={id} value={id}>
            {ENGINE_LABELS[id]}
          </option>
        ))}
      </select>
      <input
        value={modelsDraft}
        placeholder={t('visionModelsPlaceholder')}
        onChange={(e) => setModelsDraft(e.target.value)}
        onBlur={commitModels}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        className={`${MONO_INPUT_CLS} min-w-[180px] flex-1`}
      />
      <Tip content={t('visionOnError')}>
      <select
        value={target.onError}
        onChange={(e) => onChange({ onError: e.target.value === 'block' ? 'block' : 'note' })}
        className={SELECT_CLS}
      >
        <option value="note">{t('visionOnErrorNote')}</option>
        <option value="block">{t('visionOnErrorBlock')}</option>
      </select>
      </Tip>
      <Tip content={t('visionRemoveTarget')}><button type="button" onClick={onRemove} className={ICON_BTN_CLS}>
        <Trash2 size={13} />
      </button></Tip>
    </div>
  );
}
