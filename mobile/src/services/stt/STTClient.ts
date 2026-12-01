/**
 * STTClient.ts — 移动端腾讯云 ASR 实时语音转文字客户端（手机直连，无桌面中转）。
 *
 * 流程：
 * 1. 等桌面 RPC 就绪（仅用于申请签名，不传音频）
 * 2. 向桌面 RPC 申请预签名 WebSocket URL（stt.getTencentSignedUrl；桌面只做 HMAC-SHA1 签名计算，不访问网络）
 * 3. 手机浏览器直连 wss://asr.cloud.tencent.com/asr/v2/{appid}?...&signature=...
 * 4. 连接成功后麦克风采音（16kHz 16-bit PCM），二进制分片直发腾讯云
 * 5. 实时接收并分发转写结果（slice_type 0/1 = interim，2 = final，final=1 = 会话结束）
 *
 * 日志约定：console.info('[stt] ...') 输出关键链路节点（签名耗时/连接耗时/voiceId/
 * 关闭码/服务端错误码），用于手机端远程调试排查；签名与音频内容绝不打印。
 */

import { translate } from '../../i18n';
import { client } from '../../store/remoteStore';
import { AudioCapture } from './AudioCapture';
import { safeDispatch as safeSttDispatch, sttL, waitRpcReady } from './sttShared';

export interface STTClientCallbacks {
  onReady?: () => void;
  /** interim 跳字；sliceType 透传服务端分句类型（0=分句开始 1=分句进行中），供上层做未结算分句保护。 */
  onInterim?: (text: string, sliceType?: number) => void;
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
  /** stop() 的收尾冲刷窗口结束（收到 final=1 / 连接关闭 / 兜底超时），上层据此结算文本落框。 */
  onStopped?: () => void;
}

/** 连接超时：签名申请 15s / WebSocket 握手 10s。 */
const SIGN_RPC_TIMEOUT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 10_000;

/** 把预签名 URL 脱敏为可打印摘要：保留 host/path 与非敏感参数，signature 只留长度。 */
function summarizeWsUrl(wsUrl: string): Record<string, unknown> {
  try {
    const u = new URL(wsUrl);
    const summary: Record<string, unknown> = { host: u.host, path: u.pathname };
    u.searchParams.forEach((value, key) => {
      summary[key] = key === 'signature' ? `<len=${value.length}>` : value;
    });
    return summary;
  } catch {
    return { parseError: true };
  }
}

const safeDispatch = (fn: (() => void) | undefined): void => safeSttDispatch('stt', fn);

export class STTClient {
  private capture: AudioCapture = new AudioCapture();
  private ws: WebSocket | null = null;
  private isRunning = false;
  private isConnected = false;
  /** 代际号：每次 start 递增、cleanup（stop 收尾/异常/中止）再递增。异步续段（等待
   *  RPC、签名、握手）据此自我作废——旧流程迟到建连绝不能复活会话或重开麦克风。 */
  private generation = 0;
  private connectTimer: number | null = null;
  /** stop() 收尾冲刷定时器：必须跟踪并在 cleanup/start 时取消——否则旧定时器
   *  会在 600ms 内重开的新会话中段触发 cleanup()，静默杀死新录音（关 WS/停采集）。 */
  private stopTimer: number | null = null;
  /** stop() 收尾冲刷在途标记：cleanup() 据此向组件派发 onStopped 结算信号。 */
  private stopFlushPending = false;
  private callbacks: STTClientCallbacks | null = null;
  private sessionId = '';
  private voiceId = '';

  async start(sessionId: string, callbacks: STTClientCallbacks): Promise<void> {
    if (this.isRunning) {
      this.abort();
    }

    const gen = ++this.generation;
    this.isRunning = true;
    this.isConnected = false;
    this.sessionId = sessionId;
    this.callbacks = callbacks;

    // 1. 等 RPC 就绪（签名申请要走桌面，瞬时断线先等重连）
    try {
      await waitRpcReady();
    } catch (err) {
      if (gen === this.generation) this.isRunning = false;
      throw err;
    }
    if (gen !== this.generation) return; // 等待期间用户中止/已被取代

    // 2. 申请预签名 URL
    console.info('[stt] 正在向桌面申请腾讯云 ASR 预签名 URL...', { sessionId });
    const signStart = Date.now();
    let signRes: { wsUrl: string; voiceId: string };
    try {
      signRes = (await client.call('stt.getTencentSignedUrl', {}, SIGN_RPC_TIMEOUT_MS)) as {
        wsUrl: string;
        voiceId: string;
      };
    } catch (err) {
      console.warn('[stt] 申请腾讯云 ASR 签名失败', {
        elapsedMs: Date.now() - signStart,
        error: (err as Error).message,
      });
      if (gen === this.generation) this.isRunning = false;
      throw new Error(
        sttL(
          `无法获取腾讯云语音识别签名: ${(err as Error).message}`,
          `Failed to get Tencent Cloud ASR signature: ${(err as Error).message}`,
        ),
      );
    }
    this.voiceId = signRes.voiceId;
    console.info('[stt] ✓ 签名获取成功', {
      voiceId: signRes.voiceId,
      signElapsedMs: Date.now() - signStart,
      url: summarizeWsUrl(signRes.wsUrl),
    });

    if (gen !== this.generation) return;

    // 3. 手机直连腾讯云 WebSocket
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const connectStart = Date.now();
      // 服务端业务错误（code!==0 帧）通常先于 close 帧到达；记下来避免被随后
      // 笼统的「连接断开 1006」掩盖掉真正的失败原因。
      let lastServerError: string | null = null;

      const clearTimer = (): void => {
        if (this.connectTimer !== null) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
      };

      const beginCapture = (ws: WebSocket): void => {
        if (gen !== this.generation) return; // 已被中止/取代：绝不重开麦克风
        // 服务端确认后才开始麦克风直推（二进制 PCM 分片，约 100ms 一帧）
        void this.capture.start({
          onChunk: (base64Pcm) => {
            if (gen !== this.generation || !this.isRunning || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
            try {
              // base64 → 二进制 ArrayBuffer 直发
              const binaryStr = atob(base64Pcm);
              const len = binaryStr.length;
              const bytes = new Uint8Array(len);
              for (let i = 0; i < len; i++) {
                bytes[i] = binaryStr.charCodeAt(i);
              }
              ws.send(bytes.buffer);
            } catch (err) {
              console.warn('[stt] 直推音频分片失败', err);
            }
          },
          onVolume: (vol) => {
            if (gen === this.generation && this.isRunning) safeDispatch(() => callbacks.onVolume?.(vol));
          },
          onError: (err) => {
            safeDispatch(() => callbacks.onError?.(err));
            this.abort();
          },
        }).catch((err) => {
          safeDispatch(() => callbacks.onError?.(err as Error));
          this.abort();
        });
      };

      const finish = (ws: WebSocket): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        // 迟到建连（期间已被中止/取代）：丢弃，不得复活会话或重开麦克风
        if (gen !== this.generation || this.ws !== ws) {
          console.info('[stt] 连接确认晚于中止，已丢弃该轮连接', { voiceId: this.voiceId });
          return;
        }
        this.isConnected = true;
        console.info('[stt] ✓ 腾讯云 ASR 服务端确认（code=0），启动麦克风直推', {
          voiceId: this.voiceId,
          readyElapsedMs: Date.now() - connectStart,
        });
        // onReady 抛异常（触觉/UI）也必须照常 resolve + 开采集，否则整轮识别静默死亡
        safeDispatch(callbacks.onReady);
        resolve();
        beginCapture(ws);
      };

      const fail = (err: Error): void => {
        if (!settled) {
          settled = true;
          clearTimer();
          console.warn('[stt] 腾讯云直连失败', {
            voiceId: this.voiceId,
            elapsedMs: Date.now() - connectStart,
            error: err.message,
          });
          reject(err);
        } else {
          safeDispatch(() => callbacks.onError?.(err));
        }
      };

      this.connectTimer = window.setTimeout(() => {
        fail(
          new Error(
            sttL(
              '连接腾讯云语音识别服务超时（10s 内未收到服务端确认），请检查手机网络',
              'Timed out connecting to Tencent Cloud ASR (no server acknowledgment within 10s); please check your mobile network',
            ),
          ),
        );
      }, CONNECT_TIMEOUT_MS);

      try {
        const ws = new WebSocket(signRes.wsUrl);
        this.ws = ws;
        ws.binaryType = 'arraybuffer';

        ws.onopen = () => {
          // 注意：onopen 只代表 WS 握手通过；按官方 SDK 时序，必须等服务端
          // 首帧 {"code":0,...} 确认后才算识别开始、才可发音频。
          console.info('[stt] 腾讯云 ASR WebSocket 已连接，等待服务端确认帧', {
            voiceId: this.voiceId,
            handshakeElapsedMs: Date.now() - connectStart,
          });
        };

        ws.onmessage = (event: MessageEvent) => {
          try {
            // 已被 cleanup/新会话取代的旧连接：帧一律丢弃（防旧会话结果串场或复活）
            if (this.ws !== ws) return;
            const rawText = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data);
            const payload = JSON.parse(rawText) as {
              code?: number;
              message?: string;
              message_id?: string;
              voice_id?: string;
              result?: {
                slice_type?: number;
                index?: number;
                start_time?: number;
                end_time?: number;
                voice_text_str?: string;
              };
              final?: number;
            };

            // 服务端业务错误（鉴权失败/参数非法/配额耗尽等都走这里）
            if (typeof payload.code === 'number' && payload.code !== 0) {
              const errMsg = payload.message || translate('tencentAsrError', { code: payload.code });
              lastServerError = `${errMsg} (code=${payload.code})`;
              console.warn('[stt] 服务端返回识别错误', {
                voiceId: this.voiceId,
                code: payload.code,
                message: payload.message,
                messageId: payload.message_id,
              });
              fail(new Error(errMsg));
              return;
            }

            // 首帧 code=0 = 服务端确认识别开始（对齐官方 SDK OnRecognitionStart 时序）
            if (!settled) {
              console.info('[stt] 收到服务端首帧确认', {
                voiceId: this.voiceId,
                serverVoiceId: payload.voice_id,
                message: payload.message,
              });
              finish(ws);
              return;
            }

            const res = payload.result;
            if (res && typeof res.voice_text_str === 'string') {
              const sliceText = res.voice_text_str;
              const sliceType = res.slice_type ?? 1;
              if (res.slice_type === 2) {
                // 上层回调抛异常（触觉/UI）不得阻断后续 final=1 收尾结算 → safeDispatch
                if (sliceText.length > 0) safeDispatch(() => callbacks.onFinal?.(sliceText));
              } else {
                // slice_type=0（新分句开始）即使文本为空也必须派发：上层据此把上一分句
                // 未收到 final 的 interim 提升结算，防止整句被新分句替换蒸发。
                safeDispatch(() => callbacks.onInterim?.(sliceText, sliceType));
              }
            }

            if (payload.final === 1) {
              console.info('[stt] 收到 final=1 会话结束标志', { voiceId: this.voiceId });
              this.cleanup();
            }
          } catch (err) {
            console.warn('[stt] 解析腾讯云返回数据失败', err);
          }
        };

        ws.onerror = (event: Event) => {
          // 浏览器 WS onerror 不带细节，真实原因看随后的 onclose code
          console.warn('[stt] 腾讯云 ASR WebSocket onerror', {
            voiceId: this.voiceId,
            readyState: ws.readyState,
            settled,
            lastServerError,
            eventType: event.type,
          });
          if (!settled) {
            fail(
              new Error(
                lastServerError ??
                  sttL(
                    '腾讯云语音识别连接失败（WebSocket 握手被拒），请检查 SecretId/SecretKey/APPID 配置与手机网络',
                    'Tencent Cloud ASR connection failed (WebSocket handshake rejected); check SecretId/SecretKey/APPID and your mobile network',
                  ),
              ),
            );
          } else if (this.ws === ws && this.isConnected) {
            callbacks.onError?.(
              new Error(lastServerError ?? sttL('腾讯云语音识别连接发生异常', 'Tencent Cloud ASR connection error')),
            );
          }
        };

        ws.onclose = (event: CloseEvent) => {
          console.info('[stt] 腾讯云 ASR WebSocket 已关闭', {
            voiceId: this.voiceId,
            code: event.code,
            reason: event.reason || '(空)',
            wasClean: event.wasClean,
            settled,
            lastServerError,
          });
          if (!settled) {
            fail(
              new Error(
                lastServerError ??
                  sttL(
                    `腾讯云连接在确认前被关闭 (code=${event.code}, reason=${event.reason || '未知'})——常见于签名/参数被服务端拒绝或网络中间设备拦截 WS 帧`,
                    `Tencent Cloud connection closed before confirmation (code=${event.code}, reason=${event.reason || 'unknown'}) — often due to rejected signature/params or network interception of WS frames`,
                  ),
              ),
            );
            return;
          }
          if (this.ws !== ws) return;
          if (this.isRunning && event.code !== 1000) {
            callbacks.onError?.(
              new Error(
                lastServerError
                  ? sttL(`${lastServerError}（连接已关闭 code=${event.code}）`, `${lastServerError} (connection closed, code=${event.code})`)
                  : sttL(
                      `腾讯云连接意外断开 (code=${event.code})——若反复出现请检查手机网络是否拦截长连接（云加速/代理/锁屏断网）`,
                      `Tencent Cloud connection dropped unexpectedly (code=${event.code}) — if this persists, check whether your mobile network/proxy/screen-lock is interrupting long-lived connections`,
                    ),
              ),
            );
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

    console.info('[stt] 正在结束语音识别（发送 end 帧）...', { voiceId: this.voiceId });

    // 先停采集把末尾残余样本（<100ms）直推出去，再发结束帧：顺序反了尾包会落在 end
    // 之后，服务端按无效帧丢弃甚至判协议错，句尾字词容易丢。
    this.stopFlushPending = true;
    try {
      this.capture.stop();
    } catch (err) {
      console.warn('[stt] 停止采集失败（继续走收尾结束流程）', err);
    }

    // 腾讯云 ASR 规范：发送文本帧 {"type": "end"} 标识音频流结束
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isConnected) {
      try {
        this.ws.send(JSON.stringify({ type: 'end' }));
      } catch (err) {
        console.warn('[stt] 发送 end 帧失败', err);
      }
    }

    // 给 600ms 窗口接收最后的转写文本（服务端会回冲当前分句的稳态结果）
    if (this.stopTimer !== null) clearTimeout(this.stopTimer);
    this.stopTimer = window.setTimeout(() => {
      this.stopTimer = null;
      this.cleanup();
    }, 600);
  }

  abort(): void {
    console.info('[stt] 中止语音识别', { voiceId: this.voiceId, sessionId: this.sessionId });
    this.cleanup();
  }

  private cleanup(): void {
    // 代际递增：让在途 start() 异步续段（等待 RPC/签名/握手）自我作废，迟到建连不得复活会话
    this.generation += 1;
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    // stop() 收尾冲刷结束：抢在状态清空前通知组件结算（onStopped 只发一次，
    // final=1 / onclose / 600ms 兜底任一路径先到即触发）。
    const flushCompleted = this.stopFlushPending;
    this.stopFlushPending = false;
    this.isRunning = false;
    this.isConnected = false;
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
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
    if (flushCompleted) {
      try {
        this.callbacks?.onStopped?.();
      } catch {
        // 组件结算异常不影响连接清理
      }
    }
  }
}
