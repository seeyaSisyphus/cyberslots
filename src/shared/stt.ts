/**
 * stt.ts — 语音转文字（STT）共享协议与数据模型定义。
 *
 * 支持 Google Vertex AI (Gemini 3.5 Transcribe Live)、腾讯云 ASR、OpenAI-Compatible 及原生 Web Speech。
 */

export type STTProviderType = 'gemini-vertex' | 'tencent-asr' | 'openai-compatible' | 'native';

/** Google Cloud Vertex AI 完整服务账号证书凭据（仅存在于桌面主进程 settings.json 中）。 */
export interface VertexCredentials {
  projectId: string;
  location: string; // 默认 'global'，亦可为 'us-central1' 等
  clientEmail: string;
  privateKey: string; // PEM RSA 私钥
}

/** Google Cloud Vertex AI 脱敏公开凭据（供前端/手机端查看状态）。 */
export interface PublicVertexCredentials {
  projectId: string;
  location: string;
  clientEmail: string;
  hasPrivateKey: boolean;
}

/** OpenAI-Compatible STT 配置。 */
export interface OpenAICompatibleSTTCredentials {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** OpenAI-Compatible 脱敏公开凭据。 */
export interface PublicOpenAICompatibleSTTCredentials {
  baseUrl: string;
  hasApiKey: boolean;
  model: string;
}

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
}

/** STT 完整持久化配置。 */
export interface STTSettings {
  enabled: boolean;
  provider: STTProviderType;
  languageCodes: string[]; // 默认 ['cmn-Hans-CN', 'en-US']
  customVocabulary: string[]; // 领域热词
  vertex?: VertexCredentials;
  tencentAsr?: TencentASRCredentials;
  openaiCompatible?: OpenAICompatibleSTTCredentials;
}

/** STT 公开脱敏配置。 */
export interface PublicSTTSettings {
  enabled: boolean;
  provider: STTProviderType;
  languageCodes: string[];
  customVocabulary: string[];
  vertex?: PublicVertexCredentials;
  tencentAsr?: PublicTencentASRCredentials;
  openaiCompatible?: PublicOpenAICompatibleSTTCredentials;
}

/** STT 公开修改补丁。 */
export interface PublicSTTSettingsPatch {
  enabled?: boolean;
  provider?: STTProviderType;
  languageCodes?: string[];
  customVocabulary?: string[];
  vertex?: {
    projectId?: string;
    location?: string;
    clientEmail?: string;
    privateKey?: string; // 仅在更新私钥时传入，不传保留原有
  };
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
  openaiCompatible?: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  };
}

/** 启动流式识别参数。 */
export interface STTLiveSessionOptions {
  languageCodes?: string[];
  customVocabulary?: string[];
}

/** 默认 STT 配置。 */
export function defaultSTTSettings(): STTSettings {
  return {
    enabled: false,
    provider: 'gemini-vertex',
    languageCodes: ['cmn-Hans-CN', 'en-US'],
    customVocabulary: ['CyberSlots', 'Electron', 'TypeScript', 'React', 'Gemini'],
  };
}
