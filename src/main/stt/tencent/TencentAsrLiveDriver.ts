/**
 * TencentAsrLiveDriver.ts — 腾讯云实时语音识别（WebSocket API v2）Live 驱动实现。
 */

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { STTLiveSessionOptions, TencentASRCredentials } from '@shared/stt';
import type { ISTTDriver, ISTTLiveSession } from '../types';
import { buildTencentAsrWsUrl, generateTencentVoiceId, TENCENT_ASR_HOST } from './TencentAsrAuth';
import { resolveVertexProxyAgent } from '../vertex/SystemProxy';
import { log } from '../../log/logger';

const SCOPE = 'stt.tencent.live.driver';
const CONNECT_TIMEOUT_MS = 15_000;

export class TencentAsrLiveSession extends EventEmitter implements ISTTLiveSession {
  private ws: WebSocket | null = null;
  private isConnected = false;
  private isEnded = false;
  private voiceId: string;
  private connectTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly getCredentials: () => TencentASRCredentials | undefined,
    private readonly options?: STTLiveSessionOptions,
  ) {
    super();
    this.voiceId = generateTencentVoiceId();
  }

  async start(): Promise<void> {
    const creds = this.getCredentials();
    if (!creds?.secretId || !creds?.secretKey) {
      throw new Error('未配置有效的腾讯云 ASR SecretId 或 SecretKey');
    }

    const wsUrl = buildTencentAsrWsUrl(creds, this.voiceId, this.options);
    const agent = await resolveVertexProxyAgent(TENCENT_ASR_HOST);

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const finish = () => {
        if (!settled) {
          settled = true;
          if (this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
          }
          this.isConnected = true;
          this.emit('ready');
          resolve();
        }
      };

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          if (this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
          }
          this.cleanup();
          reject(err);
        } else {
          this.emit('error', err);
        }
      };

      this.connectTimer = setTimeout(() => {
        fail(new Error('连接腾讯云语音识别服务超时'));
      }, CONNECT_TIMEOUT_MS);

      try {
        const ws = new WebSocket(wsUrl, agent ? { agent } : undefined);
        this.ws = ws;

        ws.on('open', () => {
          log.info(SCOPE, '腾讯云 ASR WebSocket 连接成功', { voiceId: this.voiceId });
          finish();
        });

        ws.on('message', (data: WebSocket.RawData) => {
          this.handleServerMessage(data);
        });

        ws.on('error', (err: Error) => {
          log.error(SCOPE, '腾讯云 ASR WebSocket 错误', { voiceId: this.voiceId }, err);
          fail(err);
        });

        ws.on('close', (code: number, reason: Buffer) => {
          log.info(SCOPE, '腾讯云 ASR WebSocket 关闭', {
            voiceId: this.voiceId,
            code,
            reason: reason.toString('utf8'),
          });
          this.cleanup();
          this.emit('close');
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendAudioChunk(pcmChunk: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isConnected) {
      return;
    }
    try {
      this.ws.send(pcmChunk, { binary: true });
    } catch (err) {
      log.warn(SCOPE, '发送音频分片失败', { voiceId: this.voiceId }, err);
    }
  }

  endStream(): void {
    if (this.isEnded) return;
    this.isEnded = true;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      // 腾讯云 ASR 规范：发送文本帧 {"type": "end"} 标识音频流结束
      this.ws.send(JSON.stringify({ type: 'end' }));
      log.debug(SCOPE, '发送 ASR 结束帧', { voiceId: this.voiceId });
    } catch (err) {
      log.warn(SCOPE, '发送 ASR 结束帧失败', { voiceId: this.voiceId }, err);
    }
  }

  abort(): void {
    this.cleanup();
  }

  private handleServerMessage(data: WebSocket.RawData): void {
    try {
      const text = typeof data === 'string' ? data : data.toString('utf8');
      const payload = JSON.parse(text) as {
        code?: number;
        message?: string;
        voice_id?: string;
        result?: {
          slice_type?: number; // 0-开始, 1-识别中, 2-单句结束
          index?: number;
          start_time?: number;
          end_time?: number;
          voice_text_str?: string;
        };
        final?: number; // 1-整个会话结束
      };

      if (typeof payload.code === 'number' && payload.code !== 0) {
        const errMsg = payload.message || `腾讯云 ASR 错误 (code=${payload.code})`;
        log.error(SCOPE, '服务端返回识别错误', { voiceId: this.voiceId, code: payload.code, message: errMsg });
        this.emit('error', new Error(errMsg));
        return;
      }

      const res = payload.result;
      if (res && typeof res.voice_text_str === 'string') {
        const recognizedText = res.voice_text_str;
        if (recognizedText.length > 0) {
          if (res.slice_type === 2) {
            // slice_type === 2 表示整句确认
            this.emit('final', recognizedText);
          } else {
            // slice_type === 0 或 1 表示中间临时结果
            this.emit('interim', recognizedText);
          }
        }
      }

      if (payload.final === 1) {
        log.debug(SCOPE, '收到 final=1 会话结束标志', { voiceId: this.voiceId });
        this.cleanup();
        this.emit('close');
      }
    } catch (err) {
      log.warn(SCOPE, '解析服务端返回数据失败', { voiceId: this.voiceId }, err);
    }
  }

  private cleanup(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.terminate();
        }
      } catch {}
      this.ws = null;
    }
    this.isConnected = false;
  }
}

export class TencentAsrLiveDriver implements ISTTDriver {
  readonly id = 'tencent-asr' as const;
  readonly name = 'Tencent Cloud ASR';

  constructor(private readonly getCredentials: () => TencentASRCredentials | undefined) {}

  createLiveSession(options?: STTLiveSessionOptions): ISTTLiveSession {
    return new TencentAsrLiveSession(this.getCredentials, options);
  }
}
