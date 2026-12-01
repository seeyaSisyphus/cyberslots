/**
 * stt.ts — 语音转文字（STT）共享协议与数据模型定义。
 *
 * 支持双 provider：
 *  - 'tencent-asr'   ：手机端直连腾讯云 WebSocket，桌面只签发 HMAC-SHA1 预签名 URL；
 *  - 'gemini-vertex' ：手机端直连 Vertex AI Live API，桌面持 Service Account JSON
 *                      仅签发短期 access_token（1 小时）。两条链路音频都不过桌面。
 *
 * 安全边界（强制）：Vertex 私钥（privateKey）只存在于桌面主进程 settings.json，
 * 绝不出现在任何 RPC 返回、事件推送或公开投影中（投影层只给 hasPrivateKey 布尔）。
 */

export type STTProviderType = 'tencent-asr' | 'gemini-vertex';

/** 默认 provider：保持既有腾讯云链路为默认，Vertex 需用户显式切换。 */
export const DEFAULT_STT_PROVIDER: STTProviderType = 'tencent-asr';

/**
 * Google Cloud Vertex AI Service Account 凭据（仅存在于桌面主进程 settings.json）。
 *
 * 由用户在 GCP 控制台导出的 Service Account JSON 直接导入；
 * projectId / clientEmail / privateKey 三项为必需，location 默认 'global'。
 */
export interface VertexCredentials {
  projectId: string;
  location: string; // 默认 'global'（该模型仅 global 可用）
  clientEmail: string;
  privateKey: string; // PEM RSA 私钥，绝不下发
}

/** Vertex 脱敏公开凭据（供前端/手机端查看配置状态）。 */
export interface PublicVertexCredentials {
  projectId: string;
  location: string;
  clientEmail: string;
  hasPrivateKey: boolean;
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
  hotwordId?: string;
}

/** STT 完整持久化配置。 */
export interface STTSettings {
  enabled: boolean;
  provider: STTProviderType;
  /** Vertex provider 专用：识别语言偏置（BCP-47，空数组 = 自动检测并允许代码混合）。 */
  languageCodes: string[];
  /** Vertex provider 专用：自定义词汇偏置（上限 1000，官方建议 ≤100 效果最佳）。 */
  customVocabulary: string[];
  vertex?: VertexCredentials;
  tencentAsr?: TencentASRCredentials;
}

/** STT 公开脱敏配置。 */
export interface PublicSTTSettings {
  enabled: boolean;
  provider: STTProviderType;
  languageCodes: string[];
  customVocabulary: string[];
  vertex?: PublicVertexCredentials;
  tencentAsr?: PublicTencentASRCredentials;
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
    /** 仅在更新私钥时传入；传空串或省略表示保留原有私钥。 */
    privateKey?: string;
    /**
     * 便捷导入：整段 Service Account JSON（用户在手机上最省事的路径）。
     * 桌面会拆解出 projectId / clientEmail / privateKey 并覆盖对应字段。
     */
    serviceAccountJson?: string;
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
}

/** 启动流式识别参数（provider 无关的通用选项）。 */
export interface STTLiveSessionOptions {
  languageCodes?: string[];
  customVocabulary?: string[];
}

// ─────────────────────────── Vertex Live 常量（双端共用） ───────────────────────────

/**
 * Vertex 实时转写模型 ID。
 *
 * 注意：Vertex 侧为 `gemini-3.5-transcribe-live-preview`（预览版，2026 年 8 月发布），
 * 与 AI Studio 侧的 `gemini-3.5-transcribe-live` **不同名**，勿混用。
 * 该模型目前仅 `global` 区域可用。
 */
export const GEMINI_TRANSCRIBE_LIVE_MODEL = 'gemini-3.5-transcribe-live-preview';

/** Vertex Live 服务路径（LlmBidiService 与 BidiGenerateContent 之间是斜杠，且用 v1beta1）。 */
export const VERTEX_LIVE_SERVICE_PATH =
  '/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent';

/**
 * 组装 Vertex AI Live WebSocket 端点 host。
 *
 * 规则与 google-genai SDK 一致：
 *  - global      → aiplatform.googleapis.com（无区域前缀）
 *  - us / eu     → aiplatform.{loc}.rep.googleapis.com
 *  - 其他单区     → {location}-aiplatform.googleapis.com
 */
export function buildVertexLiveHost(location: string): string {
  const loc = String(location || 'global').trim().toLowerCase() || 'global';
  if (loc === 'global') return 'aiplatform.googleapis.com';
  if (loc === 'us' || loc === 'eu') return `aiplatform.${loc}.rep.googleapis.com`;
  return `${loc}-aiplatform.googleapis.com`;
}

/** 组装完整端点 URL（accessToken 以查询参数附加——浏览器无法设置 Authorization 头）。 */
export function buildVertexLiveUrl(location: string, accessToken: string): string {
  return `wss://${buildVertexLiveHost(location)}${VERTEX_LIVE_SERVICE_PATH}?access_token=${encodeURIComponent(accessToken)}`;
}

/** 组装模型资源名。 */
export function buildVertexModelPath(projectId: string, location: string, model = GEMINI_TRANSCRIBE_LIVE_MODEL): string {
  const loc = String(location || 'global').trim().toLowerCase() || 'global';
  return `projects/${projectId.trim()}/locations/${loc}/publishers/google/models/${model}`;
}

/**
 * 归一化 PEM 私钥中的**字面转义换行**。
 *
 * 用户从 GCP 导出的 Service Account JSON 里，`private_key` 的换行是 JSON 源文本中的
 * 字面两字符 `\n`（不是真换行）。直接把这种串交给签名会抛
 * `error:1E08010C:DECODER routines::unsupported`（已实测），而它又含 'PRIVATE KEY'
 * 字样能通过存在性校验，属于「存得进去、用起来必炸」。故统一还原；对已是真换行的
 * PEM 幂等无害。
 *
 * 放在 shared 是因为桌面渲染层与主进程都要用（渲染层无法 import 主进程模块）。
 */
export function normalizePrivateKeyPem(raw: string): string {
  if (!raw) return raw;
  // 仅当串里不含真换行时才需要还原，避免误伤正常 PEM
  const text = raw.includes('\n') ? raw : raw.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
  return text.trim() + '\n';
}

/**
 * 解析并校验 Service Account JSON 内容（整段导入用）。
 *
 * 输入是用户从 GCP 控制台导出的整个 JSON 文件内容；`JSON.parse` 天然把字面 `\n`
 * 反转义为真换行，这里再归一化一次兜底。
 */
export function parseVertexServiceAccountJson(
  jsonStr: string,
  lang: 'zh' | 'en' = 'zh',
): {
  projectId: string;
  clientEmail: string;
  privateKey: string;
} {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error(lang === 'en' ? 'Invalid JSON format' : '无效的 JSON 格式');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(lang === 'en' ? 'Service Account credentials must be a JSON object' : 'Service Account 证书必须是 JSON 对象');
  }

  const projectId = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : '';
  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const privateKey = normalizePrivateKeyPem(
    typeof parsed.private_key === 'string' ? parsed.private_key : '',
  );

  if (!projectId) {
    throw new Error(lang === 'en' ? 'Service Account JSON is missing project_id' : 'Service Account JSON 缺少 project_id 字段');
  }
  if (!clientEmail) {
    throw new Error(lang === 'en' ? 'Service Account JSON is missing client_email' : 'Service Account JSON 缺少 client_email 字段');
  }
  if (!privateKey || !privateKey.includes('PRIVATE KEY')) {
    throw new Error(lang === 'en' ? 'Service Account JSON is missing a valid private_key' : 'Service Account JSON 缺少有效的 private_key 字段');
  }

  return { projectId, clientEmail, privateKey };
}

/**
 * 从 Vertex 凭据补丁中解出最终三字段（整段 JSON 优先，逐字段兜底）。
 *
 * 桌面渲染层（SettingsVoice 的就地校验）与主进程（settings sanitize / RPC 消毒）共用同一实现，
 * 杜绝两端拆解口径漂移。
 * 返回 null 表示「三字段不齐备」——**写入路径调用方应保留原有凭据**而非写入半套配置；
 * 加载期消毒可不传 current（不完整即丢弃）。
 */
export function resolveVertexCredentialsPatch(
  raw: Record<string, unknown>,
  current?: { projectId: string; location: string; clientEmail: string; privateKey: string },
): { projectId: string; location: string; clientEmail: string; privateKey: string } | null {
  let blob: { projectId: string; clientEmail: string; privateKey: string } | null = null;
  const blobRaw = typeof raw.serviceAccountJson === 'string' ? raw.serviceAccountJson.trim() : '';
  if (blobRaw.startsWith('{')) {
    try {
      blob = parseVertexServiceAccountJson(blobRaw);
    } catch {
      blob = null;
    }
  }

  const privateKey = normalizePrivateKeyPem(
    blob?.privateKey ?? (typeof raw.privateKey === 'string' ? raw.privateKey : ''),
  );
  const projectId = blob?.projectId || (typeof raw.projectId === 'string' ? raw.projectId.trim() : '');
  const clientEmail = blob?.clientEmail || (typeof raw.clientEmail === 'string' ? raw.clientEmail.trim() : '');

  // 私钥为空（未改动）时回落当前值；其余字段同理
  const finalKey = privateKey.includes('PRIVATE KEY') ? privateKey : (current?.privateKey ?? '');
  const finalProject = projectId || (current?.projectId ?? '');
  const finalEmail = clientEmail || (current?.clientEmail ?? '');
  if (!finalProject || !finalEmail || !finalKey.includes('PRIVATE KEY')) return null;

  return {
    projectId: finalProject,
    location:
      typeof raw.location === 'string' && raw.location.trim()
        ? raw.location.trim().toLowerCase()
        : (current?.location ?? 'global'),
    clientEmail: finalEmail,
    privateKey: finalKey,
  };
}

/** 默认 STT 配置。 */
export function defaultSTTSettings(): STTSettings {
  return {
    enabled: false,
    provider: DEFAULT_STT_PROVIDER,
    languageCodes: [],
    customVocabulary: [],
  };
}
