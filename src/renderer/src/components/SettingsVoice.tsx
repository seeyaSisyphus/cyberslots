/**
 * SettingsVoice.tsx — 设置页「工具」分类下的语音输入（STT / Voice Input）配置模块。
 *
 * 仅支持腾讯云 ASR 实时语音识别；手机端直连腾讯云，桌面只签发预签名 URL，不做音频中转。
 */

import { useState } from 'react';
import { Eye, EyeOff, Mic, ShieldCheck } from 'lucide-react';
import type { AppSettings } from '@shared/types';
import type { STTSettings } from '@shared/stt';
import { defaultSTTSettings } from '@shared/stt';
import { useT } from '../i18n';
import { Section, Toggle } from './SettingsView';
import { Select } from './Select';

interface VoiceSectionProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

const INPUT_CLS =
  'w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui text-ink outline-none placeholder:text-ink-faint';
const MONO_INPUT_CLS =
  'w-full rounded-lg border border-line bg-bg-input px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint';
const SELECT_CLS = 'w-full rounded-lg border border-line bg-bg-input px-2 py-1.5 text-ui outline-none';

export function VoiceSection({ settings, commit }: VoiceSectionProps): JSX.Element {
  const t = useT();
  const stt = settings.stt ?? defaultSTTSettings();
  const patchStt = (patch: Partial<STTSettings>): void => {
    commit({ stt: { ...stt, ...patch } });
  };

  const [showTencentKey, setShowTencentKey] = useState(false);
  const tencent = stt.tencentAsr ?? {
    secretId: '',
    secretKey: '',
    engineModelType: '16k_zh_large',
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

  return (
    <Section title={t('sttSection')}>
      <div className="space-y-4">
        {/* 全局开关 */}
        <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t('sttEnableLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('sttEnableHint')}</div>
          </div>
          <Toggle checked={stt.enabled} onChange={(v) => patchStt({ enabled: v })} />
        </div>

        {stt.enabled && (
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
                  placeholder={t('sttTencentSecretIdPlaceholder')}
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
                    placeholder={t('sttTencentSecretKeyPlaceholder')}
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
                  {t('sttTencentAppId')} <span className="text-err">*</span>
                </label>
                <input
                  type="text"
                  className={INPUT_CLS}
                  placeholder={t('sttTencentAppIdPlaceholder')}
                  value={tencent.appId ?? ''}
                  onChange={(e) => patchTencent({ appId: e.target.value.trim() || undefined })}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                  {t('sttTencentEngine')}
                </label>
                <Select
                  className={SELECT_CLS}
                  value={tencent.engineModelType ?? '16k_zh_large'}
                  onChange={(v) => patchTencent({ engineModelType: v })}
                >
                  <option value="16k_zh_large">{t('sttTencentEngine16kZhLarge')}</option>
                  <option value="16k_zh">{t('sttTencentEngine16kZh')}</option>
                  <option value="16k_en">{t('sttTencentEngine16kEn')}</option>
                  <option value="16k_yue">{t('sttTencentEngine16kYue')}</option>
                  <option value="16k_ja">{t('sttTencentEngine16kJa')}</option>
                  <option value="16k_ko">{t('sttTencentEngine16kKo')}</option>
                </Select>
              </div>
            </div>

            {/* 热词表 ID 配置 */}
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                {t('sttTencentHotwordId')}
              </label>
              <input
                type="text"
                className={MONO_INPUT_CLS}
                placeholder={t('sttTencentHotwordIdPlaceholder')}
                value={tencent.hotwordId ?? ''}
                onChange={(e) => patchTencent({ hotwordId: e.target.value.trim() || undefined })}
              />
              <div className="mt-1 text-[11px] text-ink-faint">
                {t('sttTencentHotwordIdHint')}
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
      </div>
    </Section>
  );
}
