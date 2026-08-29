/**
 * STTService.ts — 桌面主进程语音转文字核心服务与 Driver 调度中心。
 *
 * 管理 Active Live Sessions、超时自愈与事件向 RemoteService / 本地通道分发。
 */

import type { STTLiveSessionOptions, STTSettings, VertexCredentials } from '@shared/stt';
import type { SettingsStore } from '../config/settings';
import type { ISTTDriver, ISTTLiveSession } from './types';
import {
  buildVertexLiveEndpoint,
  buildVertexModelPath,
  GEMINI_TRANSCRIBE_LIVE_MODEL,
  GeminiVertexLiveDriver,
} from './vertex/GeminiVertexLiveDriver';
import { createVertexJwtAssertion, parseVertexServiceAccountJson } from './vertex/VertexAuth';
import { TencentAsrLiveDriver } from './tencent/TencentAsrLiveDriver';
import { log } from '../log/logger';

const SCOPE = 'stt.service';
const SESSION_INACTIVE_TIMEOUT_MS = 120_000; // 2 分钟无分片自动清理

interface ActiveSessionEntry {
  session: ISTTLiveSession;
  connId?: string;
  lastActivity: number;
  timeoutTimer: NodeJS.Timeout;
}

export type STTEventCallback = (connId: string | undefined, method: string, params: Record<string, unknown>) => void;

export class STTService {
  private readonly drivers = new Map<string, ISTTDriver>();
  private readonly activeSessions = new Map<string, ActiveSessionEntry>();
  private eventCallback: STTEventCallback | null = null;

  constructor(private readonly settings: SettingsStore) {
    this.registerDriver(new GeminiVertexLiveDriver(() => this.settings.get().stt?.vertex));
    this.registerDriver(new TencentAsrLiveDriver(() => this.settings.get().stt?.tencentAsr));
  }

  registerDriver(driver: ISTTDriver): void {
    this.drivers.set(driver.id, driver);
    log.info(SCOPE, '已注册 STT Driver', { id: driver.id, name: driver.name });
  }

  setEventCallback(cb: STTEventCallback): void {
    this.eventCallback = cb;
  }

  /** 获取当前启用的 Driver。 */
  private getActiveDriver(): ISTTDriver {
    const stt = this.settings.get().stt;
    const provider = stt?.provider || 'gemini-vertex';
    const driver = this.drivers.get(provider);
    if (!driver) {
      throw new Error(`未找到对应的 STT 提供商驱动: ${provider}`);
    }
    return driver;
  }

  /** 开启实时语音识别流。 */
  async startLive(
    sessionId: string,
    connId?: string,
    options?: STTLiveSessionOptions,
  ): Promise<void> {
    // 若同一会话已存在旧连接，先安全关闭
    this.abortLive(sessionId);

    const driver = this.getActiveDriver();
    log.info(SCOPE, '启动实时 STT 会话', { sessionId, connId, provider: driver.id });

    // 先创建会话并挂事件监听，再执行连接握手，确保 setupComplete/ready 不丢事件。
    const session = driver.createLiveSession(options);
    const timer = setTimeout(() => {
      log.warn(SCOPE, 'STT 会话超时无活动，自动销毁', { sessionId });
      this.abortLive(sessionId);
    }, SESSION_INACTIVE_TIMEOUT_MS);

    const entry: ActiveSessionEntry = {
      session,
      connId,
      lastActivity: Date.now(),
      timeoutTimer: timer,
    };
    this.activeSessions.set(sessionId, entry);

    session.on('ready', () => {
      this.emitEvent(connId, 'stt.ready', { sessionId });
    });

    session.on('interim', (text: string) => {
      this.emitEvent(connId, 'stt.interim', { sessionId, text });
    });

    session.on('final', (text: string) => {
      this.emitEvent(connId, 'stt.final', { sessionId, text });
    });

    session.on('error', (err: Error) => {
      log.error(SCOPE, 'STT 会话异常', { sessionId }, err);
      this.emitEvent(connId, 'stt.error', { sessionId, message: err.message });
      this.cleanupSession(sessionId);
    });

    session.on('close', () => {
      log.debug(SCOPE, 'STT 会话关闭', { sessionId });
      this.emitEvent(connId, 'stt.closed', { sessionId });
      this.cleanupSession(sessionId);
    });

    try {
      await session.start();
    } catch (err) {
      this.cleanupSession(sessionId);
      throw err;
    }
  }

  /** 发送 PCM 原始音频分片。 */
  sendChunk(sessionId: string, pcmBuffer: Buffer): void {
    const entry = this.activeSessions.get(sessionId);
    if (!entry) return;

    entry.lastActivity = Date.now();
    entry.timeoutTimer.refresh();
    entry.session.sendAudioChunk(pcmBuffer);
  }

  /** 正常结束输入音频流（等待尾部文本返回）。 */
  endStream(sessionId: string): void {
    const entry = this.activeSessions.get(sessionId);
    if (!entry) return;

    log.debug(SCOPE, '结束输入音频流', { sessionId });
    entry.session.endStream();
  }

  /** 强制中止识别。 */
  abortLive(sessionId: string): void {
    const entry = this.activeSessions.get(sessionId);
    if (!entry) return;

    entry.session.abort();
    this.cleanupSession(sessionId);
  }

  private cleanupSession(sessionId: string): void {
    const entry = this.activeSessions.get(sessionId);
    if (!entry) return;

    clearTimeout(entry.timeoutTimer);
    this.activeSessions.delete(sessionId);
  }

  private emitEvent(connId: string | undefined, method: string, params: Record<string, unknown>): void {
    if (this.eventCallback) {
      this.eventCallback(connId, method, params);
    }
  }

  /** 导入 Vertex Service Account 证书并落盘配置。 */
  importVertexCredentials(
    jsonContent: string,
    location?: string,
  ): { projectId: string; location: string; clientEmail: string; hasPrivateKey: boolean } {
    const { projectId, clientEmail, privateKey } = parseVertexServiceAccountJson(jsonContent);
    const loc = location?.trim() || 'global';

    const curStt = this.settings.get().stt;
    const nextVertex: VertexCredentials = {
      projectId,
      location: loc,
      clientEmail,
      privateKey,
    };

    const nextStt: STTSettings = {
      ...(curStt ?? {
        enabled: true,
        provider: 'gemini-vertex',
        languageCodes: ['cmn-Hans-CN', 'en-US'],
        customVocabulary: [],
      }),
      enabled: true,
      provider: 'gemini-vertex',
      vertex: nextVertex,
    };

    this.settings.set({ stt: nextStt });
    log.info(SCOPE, '成功导入 Vertex Service Account 证书', { projectId, clientEmail, location: loc });

    return {
      projectId,
      location: loc,
      clientEmail,
      hasPrivateKey: true,
    };
  }

  /** 获取供移动端/前端直连 Vertex Live 的 JWT Assertion 与配置（不访问网络）。 */
  async getVertexToken(): Promise<{
    assertion: string;
    endpointUrl: string;
    modelPath: string;
    languageCodes: string[];
    customVocabulary: string[];
  }> {
    const stt = this.settings.get().stt;
    const creds = stt?.vertex;
    if (!creds?.projectId || !creds?.clientEmail || !creds?.privateKey) {
      throw new Error('未配置有效的 Google Cloud Vertex AI 服务账号证书');
    }

    const assertion = createVertexJwtAssertion(creds, 'https://www.googleapis.com/auth/cloud-platform');
    const endpointUrl = buildVertexLiveEndpoint(creds.projectId, creds.location);
    const modelPath = buildVertexModelPath(creds.projectId, creds.location, GEMINI_TRANSCRIBE_LIVE_MODEL);

    return {
      assertion,
      endpointUrl,
      modelPath,
      languageCodes: stt?.languageCodes ?? ['cmn-Hans-CN', 'en-US'],
      customVocabulary: stt?.customVocabulary ?? [],
    };
  }
}
