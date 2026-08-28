/**
 * STTClient.ts — 移动端 Vertex AI Live 实时语音转文字直连客户端。
 *
 * 架构：
 * 1. 向桌面 RPC 请求 JWT Assertion + endpointUrl + modelPath（桌面只签名，不访问网络）
 * 2. 手机端用该 Assertion 直接向 Google OAuth2 换取 access_token（走手机自己的网络）
 * 3. 浏览器直连 Vertex WebSocket (wss://.../BidiGenerateContent?access_token=TOKEN)
 * 4. 握手完成后，手机端麦克风采音直接通过 WebSocket 发送 16kHz PCM，不经过桌面中继
 * 5. 实时接收并分发转写结果 (interim / final)
 */

import { client } from '../../store/remoteStore';
import { AudioCapture } from './AudioCapture';

export interface STTClientCallbacks {
  onReady?: () => void;
  onInterim?: (text: string) => void;
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
}

interface VertexTokenResponse {
  assertion: string;
  endpointUrl: string;
  modelPath: string;
  languageCodes: string[];
  customVocabulary: string[];
}

const SETUP_TIMEOUT_MS = 20_000;

const VERTEX_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_TIMEOUT_MS = 15_000;
const OAUTH_CACHE_MARGIN_MS = 5 * 60_000;

interface CachedOAuthAccessToken {
  accessToken: string;
  expiresAt: number;
}

let cachedOAuthAccessToken: CachedOAuthAccessToken | null = null;

async function exchangeAssertionForAccessToken(assertion: string): Promise<string> {
  if (cachedOAuthAccessToken && cachedOAuthAccessToken.expiresAt > Date.now() + OAUTH_CACHE_MARGIN_MS) {
    return cachedOAuthAccessToken.accessToken;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OAUTH_TIMEOUT_MS);
  try {
    const res = await fetch(VERTEX_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Google OAuth 换取令牌失败 (${res.status}): ${text.slice(0, 300)}`);
    }

    const data = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      throw new Error('Google OAuth 返回数据中缺少 access_token');
    }

    cachedOAuthAccessToken = {
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return data.access_token;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Google OAuth 换取令牌超时，请检查手机网络');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}


function parseErrorMessage(msg: Record<string, unknown>): string | null {
  const err = (msg.error ?? msg.error_msg ?? msg.errorMessage) as Record<string, unknown> | string | undefined;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const parts: string[] = [];
    if (typeof err.message === 'string') parts.push(err.message);
    if (typeof err.status === 'string') parts.push(`status=${err.status}`);
    if (typeof err.code === 'number' || typeof err.code === 'string') parts.push(`code=${err.code}`);
    return parts.length > 0 ? parts.join('; ') : null;
  }
  return null;
}

export class STTClient {
  private capture: AudioCapture = new AudioCapture();
  private ws: WebSocket | null = null;
  private isRunning = false;
  private isSetupComplete = false;
  private setupTimer: number | null = null;

  async start(
    sessionId: string,
    options: { languageCodes?: string[]; customVocabulary?: string[] } | undefined,
    callbacks: STTClientCallbacks,
  ): Promise<void> {
    if (this.isRunning) {
      this.abort();
    }

    this.isRunning = true;
    this.isSetupComplete = false;

      console.info('[stt] 正在向桌面获取 Vertex JWT Assertion...', { sessionId });

      // 1. 从桌面获取 JWT Assertion（桌面只签名，不访问 Google）
      let tokenConfig: VertexTokenResponse;
      try {
        tokenConfig = (await client.call('stt.getToken', {}, 15_000)) as VertexTokenResponse;
      } catch (err) {
        this.cleanup();
        console.warn('[stt] 获取 Vertex JWT Assertion 失败', err);
        throw new Error(`无法获取语音识别令牌: ${(err as Error).message}`);
      }

      if (!this.isRunning) return;

      // 2. 手机端用自己的网络向 Google OAuth2 换取 access_token
      let accessToken: string;
      try {
        accessToken = await exchangeAssertionForAccessToken(tokenConfig.assertion);
      } catch (err) {
        this.cleanup();
        console.warn('[stt] 手机端换取 Google access_token 失败', err);
        throw new Error(`语音识别令牌换取失败: ${(err as Error).message}`);
      }

      if (!this.isRunning) return;

      // 3. 组装 WebSocket URL（通过 query parameter 传递 access_token，绕过浏览器无法设置自定义 Header 的限制）
      const wsUrl = `${tokenConfig.endpointUrl}?access_token=${encodeURIComponent(accessToken)}`;
    const effectiveLanguages = options?.languageCodes?.filter(Boolean).length
      ? options.languageCodes.filter(Boolean)
      : tokenConfig.languageCodes;
    const effectiveVocabulary = options?.customVocabulary?.filter(Boolean).length
      ? options.customVocabulary.filter(Boolean)
      : tokenConfig.customVocabulary;

    const setupPayload: Record<string, unknown> = {
      model: tokenConfig.modelPath,
      generationConfig: {
        responseModalities: ['TEXT'],
      },
    };

    const inputAudioTranscription: Record<string, unknown> = {};
    if (effectiveLanguages && effectiveLanguages.length > 0) {
      inputAudioTranscription.language_codes = effectiveLanguages;
    }
    if (effectiveVocabulary && effectiveVocabulary.length > 0) {
      inputAudioTranscription.custom_vocabulary = effectiveVocabulary;
    }
    if (Object.keys(inputAudioTranscription).length > 0) {
      setupPayload.inputAudioTranscription = inputAudioTranscription;
    }

    const setupMessage = { setup: setupPayload };

    console.info('[stt] 正在直连 Vertex AI WebSocket...', {
      endpoint: tokenConfig.endpointUrl,
      model: tokenConfig.modelPath,
      languages: effectiveLanguages,
    });

    // 3. 建立 WebSocket 连接与握手
    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const clearTimer = (): void => {
        if (this.setupTimer !== null) {
          clearTimeout(this.setupTimer);
          this.setupTimer = null;
        }
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        this.cleanup();
        reject(err);
      };

      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        this.isSetupComplete = true;
        callbacks.onReady?.();
        resolve();
      };

      try {
        const ws = new WebSocket(wsUrl);
        this.ws = ws;

        ws.onopen = () => {
          console.info('[stt] Vertex WebSocket 已连接，发送 setup 报文');
          try {
            ws.send(JSON.stringify(setupMessage));
            this.setupTimer = window.setTimeout(() => {
              fail(new Error('等待 Vertex setupComplete 超时，请检查网络或服务账号权限'));
            }, SETUP_TIMEOUT_MS);
          } catch (err) {
            fail(err as Error);
          }
        };

        ws.onmessage = (event: MessageEvent) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(event.data as string) as Record<string, unknown>;
          } catch {
            console.warn('[stt] 解析 Vertex 消息失败');
            return;
          }

          // 握手阶段
          if (!this.isSetupComplete) {
            if (msg.setupComplete || msg.setup_complete) {
              console.info('[stt] ✓ 收到 Vertex setupComplete，启动麦克风直推');
              finish();

              // 启动麦克风录音并直推
              void this.capture.start({
                onChunk: (base64Pcm) => {
                  if (!this.isRunning || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
                  try {
                    this.ws.send(JSON.stringify({
                      realtime_input: {
                        audio: {
                          mime_type: 'audio/pcm;rate=16000',
                          data: base64Pcm,
                        },
                      },
                    }));
                  } catch (err) {
                    console.warn('[stt] 推送音频分片失败', err);
                  }
                },
                onVolume: (vol) => {
                  if (this.isRunning) {
                    callbacks.onVolume?.(vol);
                  }
                },
                onError: (err) => {
                  callbacks.onError?.(err);
                  this.abort();
                },
              }).catch((err) => {
                callbacks.onError?.(err as Error);
                this.abort();
              });
              return;
            }

            if (msg.error) {
              const errStr = parseErrorMessage(msg) ?? 'Vertex 拒绝了 Live setup';
              fail(new Error(errStr));
              return;
            }
            return;
          }

          // 识别结果阶段
          if (msg.error) {
            const errStr = parseErrorMessage(msg) ?? 'Vertex Live 返回错误';
            callbacks.onError?.(new Error(errStr));
            return;
          }

          if (msg.serverContent) {
            const content = msg.serverContent as Record<string, unknown>;
            const interim = content.interimInputTranscription ?? content.interim_input_transcription;
            if (interim && typeof interim === 'object') {
              const text = (interim as Record<string, unknown>).text;
              if (typeof text === 'string' && text.length > 0) {
                callbacks.onInterim?.(text);
              }
            }

            const final = content.inputTranscription ?? content.input_transcription;
            if (final && typeof final === 'object') {
              const text = (final as Record<string, unknown>).text;
              if (typeof text === 'string' && text.length > 0) {
                callbacks.onFinal?.(text);
              }
            }
          }
        };

        ws.onerror = (event: Event) => {
          console.error('[stt] Vertex WebSocket onerror', event);
          if (!settled) {
            fail(new Error('Vertex WebSocket 连接失败，请检查网络或代理设置'));
          } else if (this.isSetupComplete) {
            callbacks.onError?.(new Error('Vertex WebSocket 连接发生异常'));
          }
        };

        ws.onclose = (event: CloseEvent) => {
          console.info('[stt] Vertex WebSocket 已关闭', { code: event.code, reason: event.reason });
          if (!settled) {
            fail(new Error(`Vertex 连接关闭 (code=${event.code}, reason=${event.reason || '未知'})`));
          } else if (this.isRunning && event.code !== 1000) {
            callbacks.onError?.(new Error(`Vertex 连接意外断开 (code=${event.code})`));
          }
          this.cleanup();
        };
      } catch (err) {
        fail(err as Error);
      }
    });
  }

  stop(): void {
    if (!this.isRunning) return;
    console.info('[stt] 正在结束语音识别...');

    // 发送音频流结束标识
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isSetupComplete) {
      try {
        this.ws.send(JSON.stringify({
          realtime_input: {
            audioStreamEnd: true,
          },
        }));
      } catch {
        // 忽略
      }
    }

    // 停止采集，但给 500ms 窗口接收最后的转写文本
    this.capture.stop();
    setTimeout(() => {
      this.cleanup();
    }, 600);
  }

  abort(): void {
    this.cleanup();
  }

  private cleanup(): void {
    this.isRunning = false;
    this.isSetupComplete = false;
    if (this.setupTimer !== null) {
      clearTimeout(this.setupTimer);
      this.setupTimer = null;
    }
    this.capture.stop();
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close(1000, 'client cleanup');
        }
      } catch {
        // 忽略
      }
      this.ws = null;
    }
  }
}
