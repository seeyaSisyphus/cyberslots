/**
 * GeminiVertexLiveDriver.ts  Gemini 3.5 Transcribe Live 实时转写驱动。
 *
 * 模型：gemini-3.5-transcribe-live-preview
 * 协议：Vertex AI Agent Platform 的 Live WebSocket
 *   global:   wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent
 *   区域:     wss://{location}-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent
 *
 * 关键特性：
 *  - 严格握手状态机：收到 setupComplete 后才 resolve 并允许推流；
 *  - 16kHz PCM 音频实时分块推流；
 *  - interimInputTranscription 临时转写 + inputTranscription 正式结果分发。
 */

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { STTLiveSessionOptions, VertexCredentials } from '@shared/stt';
import type { ISTTDriver, ISTTLiveSession } from '../types';
import { getVertexAccessToken } from './VertexAuth';
import { resolveVertexProxyAgent } from './SystemProxy';
import { log } from '../../log/logger';

const SCOPE = 'stt.gemini.live.driver';
export const GEMINI_TRANSCRIBE_LIVE_MODEL = 'gemini-3.5-transcribe-live-preview';
// 注意：LlmBidiService 与 BidiGenerateContent 之间是斜杠 /，不是点 .
// 与 google-genai JS SDK 一致：/ws/google.cloud.aiplatform.${apiVersion}.LlmBidiService/BidiGenerateContent
const VERTEX_LIVE_SERVICE_PATH = '/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const SETUP_TIMEOUT_MS = 20_000;

/** 组装 Vertex AI Live WebSocket 地址（location 支持 global / us-central1 等）。 */
export function buildVertexLiveEndpoint(projectId: string, location: string): string {
  const normalizedLocation = location.trim().toLowerCase() || 'global';
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(normalizedLocation)) {
    throw new Error(`非法的 Vertex AI location: ${location}`);
  }
  if (!projectId.trim()) {
    throw new Error('缺少 Vertex AI projectId');
  }
  // 与 google-genai SDK 一致：
  // global  aiplatform.googleapis.com；us/eu  aiplatform.{loc}.rep.googleapis.com；
  // 其他单区  {location}-aiplatform.googleapis.com。
  const host = normalizedLocation === 'global'
    ? 'aiplatform.googleapis.com'
    : normalizedLocation === 'us' || normalizedLocation === 'eu'
      ? `aiplatform.${normalizedLocation}.rep.googleapis.com`
      : `${normalizedLocation}-aiplatform.googleapis.com`;
  return `wss://${host}${VERTEX_LIVE_SERVICE_PATH}`;
}

/** 组装 Vertex AI 模型资源名。 */
export function buildVertexModelPath(projectId: string, location: string, model: string): string {
  const normalizedLocation = location.trim().toLowerCase() || 'global';
  if (!projectId.trim()) {
    throw new Error('缺少 Vertex AI projectId');
  }
  if (!model.trim()) {
    throw new Error('缺少 Vertex AI 模型名');
  }
  return `projects/${projectId.trim()}/locations/${normalizedLocation}/publishers/google/models/${model.trim()}`;
}

/**
 * 生成与 google-genai SDK（enterprise=True）一致的 BidiGenerateContent setup 报文。
 * 注意：inputAudioTranscription 内部字段为 API 实际接受的 snake_case。
 */
export function buildLiveSetupMessage(
  modelPath: string,
  options?: STTLiveSessionOptions,
): Record<string, unknown> {
  const inputAudioTranscription: Record<string, unknown> = {};
  const languageCodes = options?.languageCodes?.filter((code) => typeof code === 'string' && code.trim().length > 0);
  const customVocabulary = options?.customVocabulary?.filter((word) => typeof word === 'string' && word.trim().length > 0);

  if (languageCodes && languageCodes.length > 0) {
    inputAudioTranscription.language_codes = languageCodes;
  }
  if (customVocabulary && customVocabulary.length > 0) {
    inputAudioTranscription.custom_vocabulary = customVocabulary;
  }

  const setup: Record<string, unknown> = {
    model: modelPath,
    generationConfig: {
      responseModalities: ['TEXT'],
    },
  };
  if (Object.keys(inputAudioTranscription).length > 0) {
    setup.inputAudioTranscription = inputAudioTranscription;
  }
  return { setup };
}


/**
 * 生成 Vertex Live 音频分片报文。
 * 注意：原始 WebSocket 协议顶层为 realtime_input，音频 Blob 内为 mime_type/data。
 */
export function buildLiveRealtimeAudioMessage(pcmChunk: Buffer): Record<string, unknown> {
  return {
    realtime_input: {
      audio: {
        mime_type: 'audio/pcm;rate=16000',
        data: pcmChunk.toString('base64'),
      },
    },
  };
}

/** 生成 Vertex Live 音频流结束报文。 */
export function buildLiveAudioStreamEndMessage(): Record<string, unknown> {
  return {
    realtime_input: {
      audioStreamEnd: true,
    },
  };
}
function errorMessageFromServer(raw: Buffer): string | null {
  try {
    const text = raw.toString('utf8');
    const msg = JSON.parse(text) as Record<string, unknown>;
    const err = (msg.error ?? msg.error_msg ?? msg.errorMessage) as Record<string, unknown> | string | undefined;
    if (typeof err === 'string') return err;
    if (err && typeof err === 'object') {
      const parts: string[] = [];
      if (typeof err.message === 'string') parts.push(err.message);
      if (typeof err.status === 'string') parts.push(`status=${err.status}`);
      if (typeof err.code === 'number' || typeof err.code === 'string') parts.push(`code=${err.code}`);
      return parts.length > 0 ? parts.join('; ') : null;
    }
  } catch {
    // 非 JSON 关闭原因/错误报文，返回 null
  }
  return null;
}

class GeminiVertexLiveSession extends EventEmitter implements ISTTLiveSession {
  private ws: WebSocket | null = null;
  private isSetupComplete = false;
  private isClosed = false;
  private startPromise: Promise<void> | null = null;
  private pendingChunks: Buffer[] = [];
  private endAfterSetup = false;

  constructor(
    private readonly credentials: VertexCredentials,
    private readonly options?: STTLiveSessionOptions,
  ) {
    super();
  }

  start(): Promise<void> {
    if (this.isSetupComplete) return Promise.resolve();
    if (!this.startPromise) {
      this.startPromise = this.connectAndSetup();
    }
    return this.startPromise;
  }

  private async connectAndSetup(): Promise<void> {
    if (this.isClosed) {
      throw new Error('语音会话已关闭');
    }

    log.info(SCOPE, '[排查] 开始获取 OAuth2 access_token', {
      projectId: this.credentials.projectId,
      location: this.credentials.location,
      clientEmail: this.credentials.clientEmail,
      scope: CLOUD_PLATFORM_SCOPE,
    });
    const accessToken = await getVertexAccessToken(this.credentials, CLOUD_PLATFORM_SCOPE);
    log.info(SCOPE, '[排查] access_token 获取成功', {
      tokenPrefix: accessToken.slice(0, 12) + '…',
      tokenLength: accessToken.length,
    });

    if (this.isClosed) {
      throw new Error('语音会话已关闭');
    }
    const endpointUrl = buildVertexLiveEndpoint(this.credentials.projectId, this.credentials.location);
    const proxyAgent = await resolveVertexProxyAgent(new URL(endpointUrl).hostname);
    const modelPath = buildVertexModelPath(
      this.credentials.projectId,
      this.credentials.location,
      GEMINI_TRANSCRIBE_LIVE_MODEL,
    );
    const setupMessage = buildLiveSetupMessage(modelPath, this.options);

    log.info(SCOPE, '[排查] 正在建立 Vertex Live WebSocket 连接', {
      endpointUrl,
      modelPath,
      clientEmail: this.credentials.clientEmail,
      hasProxy: !!proxyAgent,
      setupMessageJson: JSON.stringify(setupMessage),
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let setupTimer: NodeJS.Timeout | null = null;

      const cleanupTimer = (): void => {
        if (setupTimer) {
          clearTimeout(setupTimer);
          setupTimer = null;
        }
      };

      const finishSetup = (): void => {
        if (settled) return;
        settled = true;
        cleanupTimer();
        this.isSetupComplete = true;
        this.emit('ready');

        // 冲刷握手期间缓冲的音频分片
        const buffered = this.pendingChunks;
        this.pendingChunks = [];
        for (const chunk of buffered) {
          this.sendChunkDirect(chunk);
        }
        if (this.endAfterSetup) {
          this.sendAudioStreamEnd();
        }
        resolve();
      };

      const failSetup = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanupTimer();
        this.isClosed = true;
        try {
          this.ws?.close();
        } catch {
          // 忽略关闭异常
        }
        reject(err);
      };

      try {
        const ws = new WebSocket(endpointUrl, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          handshakeTimeout: SETUP_TIMEOUT_MS,
          // 优先显式使用系统 HTTP 代理（CONNECT），避免 Clash/TUN 等透明代理
          // 按进程接管后对 WebSocket Upgrade 返回 400；无代理时直连。
          agent: proxyAgent || false,
        });
        this.ws = ws;

        ws.on('unexpected-response', (req, res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => {
            if (body.length < 2048) body += chunk.toString('utf8');
          });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            const cleanBody = body.trim().slice(0, 800);
            const requestHeader = (req as unknown as { _header?: string })._header ?? '';
            const requestLine = requestHeader.split(/\r?\n/)[0] ?? '';
            const sanitizedRequestHeader = requestHeader.replace(/Bearer [A-Za-z0-9._-]+/g, 'Bearer TOKEN');
            log.error(SCOPE, 'Vertex Live WebSocket 握手被拒绝', {
              requestLine: requestLine.replace(/Bearer [A-Za-z0-9._-]+/g, 'Bearer TOKEN'),
              requestHeader: sanitizedRequestHeader,
              status,
              statusMessage: res.statusMessage ?? '',
              responseHeaders: res.headers,
              body: cleanBody,
            });
            failSetup(new Error(
              cleanBody
                ? `Vertex Live WebSocket 握手失败 (HTTP ${status}: ${cleanBody})`
                : `Vertex Live WebSocket 握手失败 (HTTP ${status})`,
            ));
          });
          res.on('error', (err) => failSetup(err as Error));
        });
        ws.on('open', () => {
          log.info(SCOPE, '[排查] WebSocket open 事件触发，正在发送 setup 报文', {
            negotiatedSubprotocol: ws.protocol || null,
            setupPayload: JSON.stringify(setupMessage),
          });
          try {
            ws.send(JSON.stringify(setupMessage));
            log.info(SCOPE, '[排查] setup 报文已发送，等待 setupComplete（超时 ' + SETUP_TIMEOUT_MS + 'ms）');
            setupTimer = setTimeout(() => {
              failSetup(new Error('等待 Vertex setupComplete 超时，请检查模型名、Location 与 API 权限'));
            }, SETUP_TIMEOUT_MS);
          } catch (err) {
            log.error(SCOPE, '[排查] 发送 setup 报文异常', {}, err as Error);
            failSetup(err as Error);
          }
        });

        ws.on('message', (raw: WebSocket.RawData) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          const rawText = buf.toString('utf8');
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            log.warn(SCOPE, '[排查] 解析 Vertex Live WebSocket 消息失败（非 JSON）', { raw: rawText.slice(0, 512) });
            return;
          }

          // 全量记录前几条消息（限制长度），方便排查协议字段
          log.info(SCOPE, '[排查] 收到 WebSocket 消息', {
            isSetupComplete: this.isSetupComplete,
            topLevelKeys: Object.keys(msg).join(','),
            preview: rawText.slice(0, 800),
          });

          // 1. 握手阶段：等待 setupComplete
          if (!this.isSetupComplete) {
            if (msg.setupComplete || msg.setup_complete) {
              log.info(SCOPE, '[排查] ✓ 收到 setupComplete，握手成功，允许推流');
              finishSetup();
              return;
            }
            if (msg.error) {
              const errMsg = errorMessageFromServer(buf);
              log.error(SCOPE, '[排查] 握手阶段收到 error 消息', {
                errorDetail: errMsg,
                fullBody: rawText.slice(0, 1200),
              });
              failSetup(new Error(errMsg ?? 'Vertex 拒绝了 Live setup'));
              return;
            }
            log.debug(SCOPE, '[排查] 握手阶段收到非 setupComplete 消息，忽略', {
              keys: Object.keys(msg).join(','),
            });
            return;
          }

          // 2. 识别结果分发
          if (msg.error) {
            this.emit('error', new Error(errorMessageFromServer(buf) ?? 'Vertex Live 返回错误'));
            return;
          }
          if (msg.serverContent) {
            const content = msg.serverContent as Record<string, unknown>;
            const interim = content.interimInputTranscription ?? content.interim_input_transcription;
            if (interim && typeof interim === 'object') {
              const text = (interim as Record<string, unknown>).text;
              if (typeof text === 'string' && text.length > 0) {
                this.emit('interim', text);
              }
            }

            const final = content.inputTranscription ?? content.input_transcription;
            if (final && typeof final === 'object') {
              const text = (final as Record<string, unknown>).text;
              if (typeof text === 'string' && text.length > 0) {
                this.emit('final', text);
              }
            }
          }
        });

        ws.on('error', (err) => {
          log.error(SCOPE, '[排查] Vertex Live WebSocket error 事件', {
            settled,
            isSetupComplete: this.isSetupComplete,
            errorMessage: (err as Error).message,
          }, err);
          if (!settled) {
            failSetup(err);
          } else if (this.isSetupComplete) {
            this.emit('error', err);
          }
        });

        ws.on('close', (code, reason) => {
          const reasonStr = reason.toString('utf8');
          const wasAborted = this.isClosed;
          log.info(SCOPE, '[排查] Vertex Live WebSocket close 事件', {
            code,
            reason: reasonStr.slice(0, 500),
            wasAborted,
            settled,
            isSetupComplete: this.isSetupComplete,
          });
          this.isClosed = true;

          if (!settled) {
            failSetup(new Error(errorMessageFromServer(reason) ?? `Vertex Live 连接失败 (code=${code}, reason=${reasonStr || '未知'})`));
            return;
          }

          // setup 尚未成功就关闭时，错误已由 start() reject 抛给调用方，避免重复推送 stt.error/stt.closed。
          if (!this.isSetupComplete) return;

          if (!wasAborted && code !== 1000) {
            this.emit('error', new Error(errorMessageFromServer(reason) ?? `Vertex Live 连接异常关闭 (code=${code})`));
          }
          this.emit('close');
        });
      } catch (err) {
        failSetup(err as Error);
      }
    });
  }

  sendAudioChunk(pcmChunk: Buffer): void {
    if (this.isClosed) return;
    if (!this.isSetupComplete) {
      // setup 尚未完成时先缓冲；doStart 结束后统一冲刷。
      this.pendingChunks.push(pcmChunk);
      return;
    }
    this.sendChunkDirect(pcmChunk);
  }

  private sendChunkDirect(chunk: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSetupComplete) return;
    try {
      this.ws.send(JSON.stringify(buildLiveRealtimeAudioMessage(chunk)));
    } catch (err) {
      log.warn(SCOPE, '发送音频分片失败', {}, err);
    }
  }

  endStream(): void {
    if (this.isClosed) return;
    // setup 尚未完成时（例如用户快速点按了停止）先记录，握手成功后立即补发。
    if (!this.isSetupComplete || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.endAfterSetup = true;
      return;
    }
    this.sendAudioStreamEnd();
  }

  private sendAudioStreamEnd(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isSetupComplete) return;
    log.debug(SCOPE, '通知 Vertex 音频输入结束');
    try {
      this.ws.send(JSON.stringify(buildLiveAudioStreamEndMessage()));
    } catch (err) {
      log.warn(SCOPE, '发送 audioStreamEnd 失败', {}, err);
    }
  }

  abort(): void {
    this.isClosed = true;
    this.pendingChunks = [];
    if (this.ws) {
      try {
        this.ws.close(1000, 'client abort');
      } catch {
        // 忽略关闭异常
      }
      this.ws = null;
    }
  }
}

export class GeminiVertexLiveDriver implements ISTTDriver {
  readonly id = 'gemini-vertex';
  readonly name = 'Google Vertex AI (Gemini 3.5 Transcribe Live)';

  constructor(private readonly getCredentials: () => VertexCredentials | undefined) {}

  createLiveSession(options?: STTLiveSessionOptions): ISTTLiveSession {
    const creds = this.getCredentials();
    if (!creds || !creds.projectId || !creds.clientEmail || !creds.privateKey) {
      throw new Error('未配置有效的 Google Cloud 服务账号凭证');
    }

    return new GeminiVertexLiveSession(creds, options);
  }
}
