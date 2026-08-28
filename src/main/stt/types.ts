/**
 * src/main/stt/types.ts  桌面主进程 STT 抽象接口定义。
 */

import { EventEmitter } from 'node:events';
import type { STTProviderType, STTLiveSessionOptions } from '@shared/stt';

export interface ISTTLiveSession extends EventEmitter {
  /** 建立 Live 会话：连接、发送 setup，并等待服务端 setupComplete。 */
  start(): Promise<void>;
  sendAudioChunk(pcmChunk: Buffer): void;
  endStream(): void;
  abort(): void;

  on(event: 'ready', listener: () => void): this;
  on(event: 'interim', listener: (text: string) => void): this;
  on(event: 'final', listener: (text: string) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: () => void): this;
}

export interface ISTTDriver {
  readonly id: STTProviderType;
  readonly name: string;
  createLiveSession(options?: STTLiveSessionOptions): ISTTLiveSession;
}