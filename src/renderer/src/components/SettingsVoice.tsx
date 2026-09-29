/**
 * SettingsVoice.tsx — 设置页「工具」分类下的语音输入（STT / Voice Input）配置模块。
 *
 * 仅支持腾讯云 ASR 实时语音识别；手机端直连腾讯云，桌面只签发预签名 URL，不做音频中转。
 */

import { useState } from 'react';
import { Eye, EyeOff, Mic, ShieldCheck } from 'lucide-react';
import type { AppSettings } from '@shared/types';
import type { STTSettings } from '@shared/stt';
import { defaultSTTSettings, parseVertexServiceAccountJson } from '@shared/stt';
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
  const [saJsonError, setSaJsonError] = useState('');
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

  const vertex = stt.vertex ?? {
    projectId: '',
    location: 'global',
    clientEmail: '',
    privateKey: '',
  };
  const hasVertexKey = !!stt.vertex?.privateKey;

  const patchTencent = (patch: Partial<NonNullable<STTSettings['tencentAsr']>>): void => {
    patchStt({
      tencentAsr: {
        ...tencent,
        ...patch,
      },
    });
  };

  /**
   * Vertex 凭据补丁。
   *
   * 私钥传空串表示「保留原有」（与手机端 RPC 同口径）——桌面表单不回显已存私钥，
   * 故空串必须视为「未改动」而非「清空」，否则用户改任何其他字段都会抹掉凭据。
   * serviceAccountJson 为整段导入通道，由主进程 sanitize 拆解（共享 resolveVertexCredentialsPatch）。
   */
  const patchVertex = (
    patch: Partial<NonNullable<STTSettings['vertex']>> & { serviceAccountJson?: string },
  ): void => {
    const next = {
      ...vertex,
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      ...(patch.location !== undefined ? { location: patch.location } : {}),
      ...(patch.clientEmail !== undefined ? { clientEmail: patch.clientEmail } : {}),
      // 私钥只在用户实际输入非空内容时才覆盖
      ...(patch.privateKey !== undefined && patch.privateKey.length > 0
        ? { privateKey: patch.privateKey }
        : {}),
      // 整段导入通道透传给主进程拆解
      ...(patch.serviceAccountJson ? { serviceAccountJson: patch.serviceAccountJson } : {}),
    };
    patchStt({ vertex: next as NonNullable<STTSettings['vertex']> });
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
            {/* 识别服务选择：认证与存储在桌面完成（桌面签短期 token 给手机直连） */}
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="text-ui font-medium">{t('sttProviderLabel')}</div>
                <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('sttProviderHint')}</div>
              </div>
              <Select
                className={`${SELECT_CLS} max-w-[220px]`}
                value={stt.provider}
                onChange={(v) => patchStt({ provider: v as STTSettings['provider'] })}
              >
                <option value="tencent-asr">{t('sttProviderTencent')}</option>
                <option value="gemini-vertex">{t('sttProviderVertex')}</option>
              </Select>
            </div>
          </div>
        )}

        {stt.enabled && stt.provider === 'gemini-vertex' && (
          <div className="space-y-3.5 rounded-xl border border-line p-4">
            <div className="flex items-center gap-2 text-ui font-medium">
              <Mic size={15} className="text-accent" />
              <span>{t('sttVertexTitle')}</span>
            </div>

            {/* 整段 SA JSON 一键导入（主路径） */}
            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                {t('sttVertexPasteJson')}
              </label>
              <textarea
                rows={3}
                className={`${MONO_INPUT_CLS} resize-y ${saJsonError ? 'border-err' : ''}`}
                placeholder='{"type":"service_account","project_id":"...","private_key":"..."}'
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  if (!raw.startsWith('{')) {
                    setSaJsonError('');
                    return;
                  }
                  // 就地校验并给出反馈：否则粘贴截断/损坏的 JSON 时界面毫无反应，
                  // 用户只能自己猜为什么没生效（凭据本身不会丢，但无从排查）。
                  try {
                    parseVertexServiceAccountJson(raw);
                    setSaJsonError('');
                  } catch (err) {
                    setSaJsonError((err as Error).message);
                    return; // 校验不通过不提交，保留原凭据
                  }
                  // 交给 sanitize 拆解（与手机端同一条链路）；非受控输入不吞用户编辑
                  patchVertex({ serviceAccountJson: raw });
                }}
              />
              {saJsonError ? (
                <div className="mt-1 text-[11px] text-err">
                  {t('sttVertexJsonInvalid')}：{saJsonError}
                </div>
              ) : (
                <div className="mt-1 text-[11px] text-ink-faint">{t('sttVertexPasteJsonHint')}</div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                  {t('sttVertexProjectId')}
                </label>
                <input
                  type="text"
                  className={MONO_INPUT_CLS}
                  placeholder="my-gcp-project"
                  value={vertex.projectId}
                  onChange={(e) => patchVertex({ projectId: e.target.value.trim() })}
                />
              </div>

              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                  {t('sttVertexLocation')}
                </label>
                <input
                  type="text"
                  className={MONO_INPUT_CLS}
                  placeholder="global"
                  value={vertex.location}
                  onChange={(e) => patchVertex({ location: e.target.value.trim().toLowerCase() })}
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                {t('sttVertexClientEmail')}
              </label>
              <input
                type="text"
                className={MONO_INPUT_CLS}
                placeholder="svc@project.iam.gserviceaccount.com"
                value={vertex.clientEmail}
                onChange={(e) => patchVertex({ clientEmail: e.target.value.trim() })}
              />
            </div>

            <div>
              <label className="mb-1 block text-[11.5px] font-medium text-ink-soft">
                {t('sttVertexPrivateKey')}
              </label>
              <div className="relative">
                <textarea
                  rows={3}
                  className={`${MONO_INPUT_CLS} resize-y pr-8`}
                  placeholder={hasVertexKey ? t('sttVertexKeyConfigured') : '-----BEGIN PRIVATE KEY-----'}
                  onChange={(e) => patchVertex({ privateKey: e.target.value })}
                />
                <span className="absolute right-2 top-2 text-ink-faint">
                  <ShieldCheck size={14} />
                </span>
              </div>
              <div className="mt-1 text-[11px] text-ink-faint">{t('sttVertexPrivateKeyHint')}</div>
            </div>
          </div>
        )}

        {stt.enabled && stt.provider === 'tencent-asr' && (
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
