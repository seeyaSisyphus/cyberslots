/**
 * STTClient.ts — 移动端 Vertex AI Live 实时语音转文字客户端。
 *
 * 直连优先 + 失败自动回退桌面中继：
 *
 * 直连模式（手机网络可达 Google 时）：
 * 1. 向桌面 RPC 请求 JWT Assertion + endpointUrl + modelPath（桌面只签名，不访问网络）
 * 2. 手机端用该 Assertion 直接向 Google OAuth2 换取 access_token（走手机自己的网络）
 * 3. 浏览器直连 Vertex WebSocket (wss://.../BidiGenerateContent?access_token=TOKEN)
 * 4. 握手完成后，手机端麦克风采音直接通过 WebSocket 发送 16kHz PCM，不经过桌面中继
 * 5. 实时接收并分发转写结果 (interim / final)
 *
 * 中继模式（直连任何一步失败时自动切换）：
 * 音频经桌面 RPC（stt.liveStart/liveChunk/liveEnd/liveAbort）转发，由桌面经自身
 * 网络/代理访问 Vertex；转写结果经 stt.interim/stt.final/stt.error 事件推回。
 * 此模式下手机无需能访问 Google，只需连得上桌面。
 */

import { client } from '../../store/remoteStore';
import { AudioCapture } from './AudioCapture';

export interface STTClientCallbacks {
  onReady?: () => void;
  onInterim?: (text: string) => void;
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
  /** 实际生效的连接路由（direct=手机直连 / relay=桌面中继）确定时回调，用于 UI 指示。 */
  onMode?: (mode: 'direct' | 'relay') => void;
}

/** 连接路由偏好：auto=直连优先失败回退中继；direct=仅直连；relay=仅桌面中继。 */
export type STTRoutePreference = 'auto' | 'direct' | 'relay';

export interface STTStartOptions {
  languageCodes?: string[];
  customVocabulary?: string[];
  mode?: STTRoutePreference;
}

interface VertexTokenResponse {
  assertion: string;
  endpointUrl: string;
  modelPath: string;
  languageCodes: string[];
  customVocabulary: string[];
}

// 直连模式的超时刻意收紧：任何一步失败后都会自动回退桌面中继，过长只会拖慢回退。
const SETUP_TIMEOUT_MS = 10_000;

const VERTEX_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const OAUTH_TIMEOUT_MS = 10_000;
const OAUTH_CACHE_MARGIN_MS = 5 * 60_000;

const RELAY_START_TIMEOUT_MS = 30_000;
const RELAY_RPC_TIMEOUT_MS = 5_000;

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

type SttMode = 'direct' | 'relay';

/** 等待与桌面的 RPC 连接就绪（手机回前台/网络切换后可能正在重连，瞬时 call 会被 'not connected' 拒绝）。 */
async function waitRpcReady(timeoutMs = 8_000): Promise<void> {
  if (client.state === 'ready' && client.isConnected()) return;
  client.ensureForegroundConnection();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('与桌面的连接尚未恢复，请稍后再试'));
    }, timeoutMs);
    const off = client.onState((s) => {
      if (s === 'ready' && client.isConnected()) {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  });
}

export class STTClient {
  private capture: AudioCapture = new AudioCapture();
  private ws: WebSocket | null = null;
  private isRunning = false;
  private isSetupComplete = false;
  private setupTimer: number | null = null;
  private mode: SttMode = 'direct';
  private sessionId = '';
  private relayUnsubscribe: (() => void) | null = null;

  async start(
    sessionId: string,
    options: STTStartOptions | undefined,
    callbacks: STTClientCallbacks,
  ): Promise<void> {
    if (this.isRunning) {
      this.abort();
    }

    this.isRunning = true;
    this.isSetupComplete = false;
    this.sessionId = sessionId;

    // 两种模式都依赖桌面 RPC：连接重连中时先等就绪，避免双模式瞬时 'not connected' 失败。
    try {
      await waitRpcReady();
    } catch (err) {
      this.isRunning = false;
      throw err;
    }
    if (!this.isRunning) return; // 等待期间用户中止

    // 连接路由偏好：auto = 直连优先、失败自动回退中继；direct = 仅直连；relay = 仅中继。
    const pref: STTRoutePreference = options?.mode ?? 'auto';

    if (pref === 'relay') {
      try {
        await this.startRelay(sessionId, options, callbacks);
      } catch (err) {
        this.cleanup();
        throw err;
      }
      return;
    }

    // 直连优先；任何一步失败（取 assertion / 换 token / WS 握手 / setup 静默）
    // 自动回退桌面中继——手机网络不可达 Google 时语音仍可用。
    let directErr: Error;
    try {
      await this.startDirect(sessionId, options, callbacks);
      return;
    } catch (err) {
      directErr = err as Error;
      if (!this.isRunning) return; // 用户中止，不回退
      if (pref === 'direct') {
        this.cleanup();
        throw directErr; // 用户指定仅直连，不回退
      }
      console.warn('[stt] 手机直连 Vertex 失败，自动回退桌面中继模式', directErr);
    }

    try {
      await this.startRelay(sessionId, options, callbacks);
    } catch (relayErr) {
      this.cleanup();
      throw new Error(
        `手机直连失败（${directErr.message}）；桌面中继也失败: ${(relayErr as Error).message}`,
      );
    }
  }

  /** 直连模式：手机自己换 token 并直连 Vertex WebSocket（音频不过桌面）。 */
  private async startDirect(
    sessionId: string,
    options: STTStartOptions | undefined,
    callbacks: STTClientCallbacks,
  ): Promise<void> {
    this.mode = 'direct';
    callbacks.onMode?.('direct');

    console.info('[stt] 正在向桌面获取 Vertex JWT Assertion...', { sessionId });

    // 1. 从桌面获取 JWT Assertion（桌面只签名，不访问 Google）
    //    失败不做 cleanup：由编排层保留 isRunning 并回退中继。
    let tokenConfig: VertexTokenResponse;
    try {
      tokenConfig = (await client.call('stt.getToken', {}, 15_000)) as VertexTokenResponse;
    } catch (err) {
      console.warn('[stt] 获取 Vertex JWT Assertion 失败', err);
      throw new Error(`无法获取语音识别令牌: ${(err as Error).message}`);
    }

    if (!this.isRunning) return;

    // 2. 手机端用自己的网络向 Google OAuth2 换取 access_token
    let accessToken: string;
    try {
      accessToken = await exchangeAssertionForAccessToken(tokenConfig.assertion);
    } catch (err) {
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

    // 4. 建立 WebSocket 连接与握手
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let wsRef: WebSocket | null = null;

      const clearTimer = (): void => {
        if (this.setupTimer !== null) {
          clearTimeout(this.setupTimer);
          this.setupTimer = null;
        }
      };

      // 失败只拒绝 Promise 并脱离 ws 引用，不做整体 cleanup——
      // isRunning 必须保留给编排层判断「用户中止 vs 直连失败」以决定是否回退中继。
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        if (this.ws === wsRef) this.ws = null;
        try {
          wsRef?.close();
        } catch {
          // 忽略
        }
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
        wsRef = ws;
        this.ws = ws;

        ws.onopen = () => {
          console.info('[stt] Vertex WebSocket 已连接，发送 setup 报文');
          try {
            ws.send(JSON.stringify(setupMessage));
            this.setupTimer = window.setTimeout(() => {
              // 注意：此计时器只在 onopen 后启动，即 WS 握手已成功、令牌有效。
              // 此时服务端静默 = 手机当前网络路径吞掉了 WS 数据帧（HTTP 代理只转发握手、
              // 或国产浏览器云加速/转码拦截 WS 帧），与服务账号权限无关。
              fail(new Error(
                'Vertex 已连接但服务端无响应（setupComplete 超时，疑似手机网络/浏览器拦截了 WebSocket 数据帧）',
              ));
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
          } else if (this.ws === ws && this.isSetupComplete) {
            callbacks.onError?.(new Error('Vertex WebSocket 连接发生异常'));
          }
        };

        ws.onclose = (event: CloseEvent) => {
          console.info('[stt] Vertex WebSocket 已关闭', { code: event.code, reason: event.reason });
          if (!settled) {
            fail(new Error(`Vertex 连接关闭 (code=${event.code}, reason=${event.reason || '未知'})`));
            return;
          }
          // 旧连接的尾随 close（已失败/已回退中继）直接忽略，避免误报。
          if (this.ws !== ws) return;
          if (this.isRunning && event.code !== 1000) {
            callbacks.onError?.(new Error(`Vertex 连接意外断开 (code=${event.code})`));
          }
          this.cleanup();
        };
      } catch (err) {
        fail(err as Error);
      }
    });
  }

  /** 中继模式：音频经桌面 RPC 转发，桌面代理访问 Vertex，结果经事件推回。 */
  private async startRelay(
    sessionId: string,
    options: STTStartOptions | undefined,
    callbacks: STTClientCallbacks,
  ): Promise<void> {
    this.mode = 'relay';
    callbacks.onMode?.('relay');
    console.info('[stt] 启动桌面中继模式', { sessionId });

    // 先订阅 STT 事件再发 liveStart，确保 ready/interim/final 不丢。
    this.relayUnsubscribe = client.onEvent((method, params) => {
      if (this.mode !== 'relay' || !this.isRunning) return;
      const p = (params ?? {}) as { sessionId?: string; text?: string; message?: string };
      if (p.sessionId !== sessionId) return;
      switch (method) {
        case 'stt.interim':
          if (p.text) callbacks.onInterim?.(p.text);
          break;
        case 'stt.final':
          if (p.text) callbacks.onFinal?.(p.text);
          break;
        case 'stt.error':
          callbacks.onError?.(new Error(p.message || '桌面语音识别会话异常'));
          this.abort();
          break;
        case 'stt.closed':
          callbacks.onError?.(new Error('桌面语音识别会话已断开'));
          this.abort();
          break;
      }
    });

    try {
      await client.call('stt.liveStart', {
        sessionId,
        languageCodes: options?.languageCodes,
        customVocabulary: options?.customVocabulary,
      }, RELAY_START_TIMEOUT_MS);
    } catch (err) {
      console.warn('[stt] 桌面中继 liveStart 失败', err);
      throw new Error(`桌面中继启动失败: ${(err as Error).message}`);
    }

    if (!this.isRunning) return;

    // liveStart 在桌面侧 setupComplete 后才应答，此处即就绪。
    this.isSetupComplete = true;
    console.info('[stt] ✓ 桌面中继会话就绪，启动麦克风中继推流');
    callbacks.onReady?.();

    void this.capture.start({
      onChunk: (base64Pcm) => {
        if (!this.isRunning || this.mode !== 'relay') return;
        // 分片 fire-and-forget：丢片只损失 ~100ms 音频，不值得阻塞采集链路。
        void client.call('stt.liveChunk', { sessionId, pcmBase64: base64Pcm }, RELAY_RPC_TIMEOUT_MS)
          .catch(() => undefined);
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
  }

  stop(): void {
    if (!this.isRunning) return;

    if (this.mode === 'relay') {
      const sid = this.sessionId;
      console.info('[stt] 正在结束语音识别（桌面中继）...', { sessionId: sid });
      // 通知桌面结束输入流，桌面会把尾部转写推回；600ms 窗口后兜底中止释放 Vertex 会话。
      void client.call('stt.liveEnd', { sessionId: sid }, RELAY_RPC_TIMEOUT_MS).catch(() => undefined);
      this.capture.stop();
      setTimeout(() => {
        void client.call('stt.liveAbort', { sessionId: sid }, RELAY_RPC_TIMEOUT_MS).catch(() => undefined);
        this.cleanup();
      }, 600);
      return;
    }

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
    if (this.mode === 'relay' && this.sessionId) {
      void client.call('stt.liveAbort', { sessionId: this.sessionId }, RELAY_RPC_TIMEOUT_MS).catch(() => undefined);
    }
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
    if (this.relayUnsubscribe) {
      this.relayUnsubscribe();
      this.relayUnsubscribe = null;
    }
    this.mode = 'direct';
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
