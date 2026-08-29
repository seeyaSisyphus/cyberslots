/**
 * SettingsVoice.tsx — 设置页「工具」分类下的语音输入（STT / Voice Input）配置模块。
 */

import { useState } from 'react';
import { Eye, EyeOff, Mic, ShieldCheck, Sparkles } from 'lucide-react';
import type { AppSettings } from '@shared/types';
import type { STTProviderType, STTSettings } from '@shared/stt';
import { defaultSTTSettings } from '@shared/stt';
import { useT } from '../i18n';
import { Section, Segmented, Toggle } from './SettingsView';

interface VoiceSectionProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

const INPUT_CLS =
  'w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-soft';
const MONO_INPUT_CLS =
  'w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] outline-none placeholder:text-ink-soft';
const SELECT_CLS = 'w-full rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none';

export function VoiceSection({ settings, commit }: VoiceSectionProps): JSX.Element {
  const t = useT();
  const stt = settings.stt ?? defaultSTTSettings();
  const patchStt = (patch: Partial<STTSettings>): void => {
    commit({ stt: { ...stt, ...patch } });
  };

  const [showTencentKey, setShowTencentKey] = useState(false);
  const [showOpenAiKey, setShowOpenAiKey] = useState(false);

  const tencent = stt.tencentAsr ?? {
    secretId: '',
    secretKey: '',
    engineModelType: '16k_zh',
    voiceFormat: 1,
    filterDirty: 0,
    filterModal: 0,
    filterPunc: 0,
    convertNumMode: 1,
  };

  const patchTencent = (patch: Partial<NonNullable<STTSettings['tencentAsr']>>): void => {
    patchStt({
      tencentAsr: {
        ...tencent,
        ...patch,
      },
    });
  };

  const vertex = stt.vertex ?? {
    projectId: '',
    location: 'global',
    clientEmail: '',
    privateKey: '',
  };

  const patchVertex = (patch: Partial<NonNullable<STTSettings['vertex']>>): void => {
    patchStt({
      vertex: {
        ...vertex,
        ...patch,
      },
    });
  };

  const openai = stt.openaiCompatible ?? {
    baseUrl: '',
    apiKey: '',
    model: '',
  };

  const patchOpenAi = (patch: Partial<NonNullable<STTSettings['openaiCompatible']>>): void => {
    patchStt({
      openaiCompatible: {
        ...openai,
        ...patch,
      },
    });
  };

  return (
    <Section title={t('sttSection')}>
      <div className="space-y-4">
        {/* 全局开关 */}
        <div className="flex items-center justify-between rounded-xl border border-line px-4 py-3">
          <div>
            <div className="text-ui font-medium">{t('sttEnableLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('sttEnableHint')}</div>
          </div>
          <Toggle checked={stt.enabled} onChange={(v) => patchStt({ enabled: v })} />
        </div>

        {stt.enabled && (
          <>
            {/* 引擎/服务商选择 */}
            <div className="rounded-xl border border-line p-4">
              <div className="text-ui font-medium">{t('sttProvider')}</div>
              <div className="mt-2.5">
                <Segmented
                  value={stt.provider}
                  options={[
                    { id: 'tencent-asr', label: t('sttProviderTencent') },
                    { id: 'gemini-vertex', label: t('sttProviderVertex') },
                    { id: 'openai-compatible', label: t('sttProviderOpenAI') },
                    { id: 'native', label: t('sttProviderNative') },
                  ]}
                  onChange={(val) => patchStt({ provider: val as STTProviderType })}
                />
              </div>
            </div>

            {/* 1. 腾讯云 ASR 配置区域 */}
            {stt.provider === 'tencent-asr' && (
              <div className="space-y-3.5 rounded-xl border border-line p-4">
                <div className="flex items-center gap-2 text-ui font-medium">
                  <Mic size={15} className="text-accent" />
                  <span>腾讯云 ASR（实时语音识别）</span>
                </div>

                {/* 免费额度与安全提示卡片 */}
                <div className="flex items-start gap-2.5 rounded-lg border border-ok/30 bg-ok/5 px-3 py-2.5 text-[12px] text-ink-soft">
                  <ShieldCheck size={16} className="mt-0.5 shrink-0 text-ok" />
                  <div className="leading-relaxed">
                    <span className="font-medium text-ink">每月免费额度保障：</span>
                    {t('sttTencentFreeHint')}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                      {t('sttTencentSecretId')} <span className="text-err">*</span>
                    </label>
                    <input
                      type="text"
                      className={MONO_INPUT_CLS}
                      placeholder="AKID..."
                      value={tencent.secretId}
                      onChange={(e) => patchTencent({ secretId: e.target.value.trim() })}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                      {t('sttTencentSecretKey')} <span className="text-err">*</span>
                    </label>
                    <div className="relative">
                      <input
                        type={showTencentKey ? 'text' : 'password'}
                        className={`${MONO_INPUT_CLS} pr-8`}
                        placeholder="••••••••••••••••"
                        value={tencent.secretKey}
                        onChange={(e) => patchTencent({ secretKey: e.target.value.trim() })}
                      />
                      <button
                        type="button"
                        onClick={() => setShowTencentKey(!showTencentKey)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint transition hover:text-ink"
                      >
                        {showTencentKey ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                      {t('sttTencentAppId')}
                    </label>
                    <input
                      type="text"
                      className={INPUT_CLS}
                      placeholder="1250000000"
                      value={tencent.appId ?? ''}
                      onChange={(e) => patchTencent({ appId: e.target.value.trim() || undefined })}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                      {t('sttTencentEngine')}
                    </label>
                    <select
                      className={SELECT_CLS}
                      value={tencent.engineModelType ?? '16k_zh'}
                      onChange={(e) => patchTencent({ engineModelType: e.target.value })}
                    >
                      <option value="16k_zh">{t('sttTencentEngine16kZh')}</option>
                      <option value="16k_zh_large">{t('sttTencentEngine16kZhLarge')}</option>
                      <option value="16k_en">{t('sttTencentEngine16kEn')}</option>
                      <option value="16k_yue">{t('sttTencentEngine16kYue')}</option>
                      <option value="16k_ja">{t('sttTencentEngine16kJa')}</option>
                      <option value="16k_ko">{t('sttTencentEngine16kKo')}</option>
                    </select>
                  </div>
                </div>

                {/* 偏好细项 */}
                <div className="flex flex-wrap gap-4 pt-1">
                  <label className="flex items-center gap-2 text-[12px] text-ink-soft">
                    <input
                      type="checkbox"
                      className="rounded border-line"
                      checked={tencent.convertNumMode === 1}
                      onChange={(e) => patchTencent({ convertNumMode: e.target.checked ? 1 : 0 })}
                    />
                    <span>{t('sttTencentConvertNum')}</span>
                  </label>

                  <label className="flex items-center gap-2 text-[12px] text-ink-soft">
                    <input
                      type="checkbox"
                      className="rounded border-line"
                      checked={tencent.filterPunc === 1}
                      onChange={(e) => patchTencent({ filterPunc: e.target.checked ? 1 : 0 })}
                    />
                    <span>{t('sttTencentFilterPunc')}</span>
                  </label>

                  <label className="flex items-center gap-2 text-[12px] text-ink-soft">
                    <input
                      type="checkbox"
                      className="rounded border-line"
                      checked={tencent.filterModal === 1}
                      onChange={(e) => patchTencent({ filterModal: e.target.checked ? 1 : 0 })}
                    />
                    <span>{t('sttTencentFilterModal')}</span>
                  </label>
                </div>
              </div>
            )}

            {/* 2. Vertex AI 配置区域 */}
            {stt.provider === 'gemini-vertex' && (
              <div className="space-y-3 rounded-xl border border-line p-4">
                <div className="flex items-center gap-2 text-ui font-medium">
                  <Sparkles size={15} className="text-accent" />
                  <span>Google Cloud Vertex AI (Gemini 3.5 Transcribe Live)</span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">Project ID</label>
                    <input
                      type="text"
                      className={INPUT_CLS}
                      placeholder="my-gcp-project"
                      value={vertex.projectId}
                      onChange={(e) => patchVertex({ projectId: e.target.value.trim() })}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">Location</label>
                    <input
                      type="text"
                      className={INPUT_CLS}
                      placeholder="global"
                      value={vertex.location}
                      onChange={(e) => patchVertex({ location: e.target.value.trim() || 'global' })}
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">Client Email</label>
                  <input
                    type="text"
                    className={INPUT_CLS}
                    placeholder="service-account@project.iam.gserviceaccount.com"
                    value={vertex.clientEmail}
                    onChange={(e) => patchVertex({ clientEmail: e.target.value.trim() })}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">Private Key (PEM)</label>
                  <textarea
                    rows={3}
                    className={`${MONO_INPUT_CLS} resize-y`}
                    placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----"
                    value={vertex.privateKey}
                    onChange={(e) => patchVertex({ privateKey: e.target.value })}
                  />
                </div>
              </div>
            )}

            {/* 3. OpenAI 兼容配置区域 */}
            {stt.provider === 'openai-compatible' && (
              <div className="space-y-3 rounded-xl border border-line p-4">
                <div className="text-ui font-medium">OpenAI Compatible STT</div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">Base URL</label>
                    <input
                      type="text"
                      className={INPUT_CLS}
                      placeholder="https://api.openai.com/v1"
                      value={openai.baseUrl}
                      onChange={(e) => patchOpenAi({ baseUrl: e.target.value.trim() })}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">API Key</label>
                    <div className="relative">
                      <input
                        type={showOpenAiKey ? 'text' : 'password'}
                        className={`${MONO_INPUT_CLS} pr-8`}
                        placeholder="sk-..."
                        value={openai.apiKey}
                        onChange={(e) => patchOpenAi({ apiKey: e.target.value.trim() })}
                      />
                      <button
                        type="button"
                        onClick={() => setShowOpenAiKey(!showOpenAiKey)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-faint transition hover:text-ink"
                      >
                        {showOpenAiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">Model</label>
                  <input
                    type="text"
                    className={INPUT_CLS}
                    placeholder="whisper-1"
                    value={openai.model}
                    onChange={(e) => patchOpenAi({ model: e.target.value.trim() })}
                  />
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Section>
  );
}
