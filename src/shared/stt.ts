/**
 * stt.ts — 语音转文字（STT）共享协议与数据模型定义。
 *
 * 仅支持腾讯云 ASR 实时语音识别；手机端一律直连腾讯云 WebSocket，
 * 桌面主进程只负责签发预签名 URL（HMAC-SHA1，不访问网络），不做音频中转。
 */

export type STTProviderType = 'tencent-asr';

/** 腾讯云 ASR（实时语音识别）配置。 */
export interface TencentASRCredentials {
  secretId: string;
  secretKey: string;
  appId?: string;
  engineModelType?: string; // 默认 '16k_zh'，可选 '16k_en', '16k_zh_large' 等
  voiceFormat?: number; // 默认 1 (16k PCM)
  filterDirty?: number; // 0 或 1，默认 0
  filterModal?: number; // 0 或 1，默认 0
  filterPunc?: number; // 0 或 1，默认 0
  convertNumMode?: number; // 0 或 1，默认 1
  hotwordId?: string;
  customizationId?: string;
}

/** 腾讯云 ASR 脱敏公开凭据。 */
export interface PublicTencentASRCredentials {
  secretId: string;
  hasSecretKey: boolean;
  appId?: string;
  engineModelType?: string;
  hotwordId?: string;
}

/** STT 完整持久化配置。 */
export interface STTSettings {
  enabled: boolean;
  /** 固定 'tencent-asr'；保留该字段仅为兼容旧配置（消毒时强制收敛）。 */
  provider: STTProviderType;
  tencentAsr?: TencentASRCredentials;
}

/** STT 公开脱敏配置。 */
export interface PublicSTTSettings {
  enabled: boolean;
  provider: STTProviderType;
  tencentAsr?: PublicTencentASRCredentials;
}

/** STT 公开修改补丁。 */
export interface PublicSTTSettingsPatch {
  enabled?: boolean;
  provider?: STTProviderType;
  tencentAsr?: {
    secretId?: string;
    secretKey?: string;
    appId?: string;
    engineModelType?: string;
    filterDirty?: number;
    filterModal?: number;
    filterPunc?: number;
    convertNumMode?: number;
    hotwordId?: string;
    customizationId?: string;
  };
}

/** 默认 STT 配置。 */
export function defaultSTTSettings(): STTSettings {
  return {
    enabled: false,
    provider: 'tencent-asr',
  };
}
