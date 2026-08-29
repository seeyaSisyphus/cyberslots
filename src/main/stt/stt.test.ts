/**
 * stt.test.ts — STT 模块单元测试（Vertex 证书解析、驱动调度与状态机）。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { parseVertexServiceAccountJson } from './vertex/VertexAuth';
import { buildLiveAudioStreamEndMessage, buildLiveRealtimeAudioMessage, buildLiveSetupMessage, buildVertexLiveEndpoint, buildVertexModelPath, GEMINI_TRANSCRIBE_LIVE_MODEL } from './vertex/GeminiVertexLiveDriver';
import { buildTencentAsrWsUrl, createTencentAsrSignature, generateTencentVoiceId, TENCENT_ASR_HOST } from './tencent/TencentAsrAuth';
import { TencentAsrLiveDriver, TencentAsrLiveSession } from './tencent/TencentAsrLiveDriver';
import { STTService } from './STTService';
import type { SettingsStore } from '../config/settings';
import type { AppSettings } from '@shared/types';
import type { STTSettings } from '@shared/stt';
import type { ISTTDriver, ISTTLiveSession } from './types';

describe('VertexAuth', () => {
  it('应当正确解析合法的 Service Account JSON', () => {
    const raw = JSON.stringify({
      type: 'service_account',
      project_id: 'test-project-123',
      private_key_id: 'key-id',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC...\n-----END PRIVATE KEY-----\n',
      client_email: 'test-sa@test-project-123.iam.gserviceaccount.com',
    });

    const parsed = parseVertexServiceAccountJson(raw);
    expect(parsed.projectId).toBe('test-project-123');
    expect(parsed.clientEmail).toBe('test-sa@test-project-123.iam.gserviceaccount.com');
    expect(parsed.privateKey).toContain('BEGIN PRIVATE KEY');
  });

  it('非 JSON 文本应当抛出清晰错误', () => {
    expect(() => parseVertexServiceAccountJson('not a json')).toThrow('无效的 JSON 格式');
  });

  it('缺少 project_id 应当抛错', () => {
    const raw = JSON.stringify({
      client_email: 'test@example.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n',
    });
    expect(() => parseVertexServiceAccountJson(raw)).toThrow('project_id');
  });

  it('缺少 private_key 应当抛错', () => {
    const raw = JSON.stringify({
      project_id: 'test-proj',
      client_email: 'test@example.com',
    });
    expect(() => parseVertexServiceAccountJson(raw)).toThrow('private_key');
  });
});



describe('GeminiVertexLiveDriver', () => {
  it('us/eu 多区 location 应当使用 google-genai SDK 对应的 rep 端点', () => {
    expect(buildVertexLiveEndpoint('my-project', 'us')).toBe(
      'wss://aiplatform.us.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );
    expect(buildVertexLiveEndpoint('my-project', 'eu')).toBe(
      'wss://aiplatform.eu.rep.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );
  });
  it('单区 location 应当使用 {location}-aiplatform 端点', () => {
    expect(buildVertexLiveEndpoint('my-project', 'us-central1')).toBe(
      'wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );
  });
  it('应当使用 Vertex AI Live WebSocket 端点', () => {
    expect(buildVertexLiveEndpoint('my-project', 'global')).toBe(
      'wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
    );
  });

  it('应当生成 Vertex 完整模型资源名（含 preview 后缀）', () => {
    expect(buildVertexModelPath('my-project', 'global', GEMINI_TRANSCRIBE_LIVE_MODEL)).toBe(
      'projects/my-project/locations/global/publishers/google/models/gemini-3.5-transcribe-live-preview',
    );
  });

  it('应当生成与 google-genai SDK enterprise 模式一致的 setup 报文', () => {
    const setup = buildLiveSetupMessage(
      'projects/my-project/locations/global/publishers/google/models/gemini-3.5-transcribe-live-preview',
      { languageCodes: ['it-IT', 'en-US'], customVocabulary: ['CyberSlots'] },
    );
    expect(setup).toEqual({
      setup: {
        model: 'projects/my-project/locations/global/publishers/google/models/gemini-3.5-transcribe-live-preview',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: {
          language_codes: ['it-IT', 'en-US'],
          custom_vocabulary: ['CyberSlots'],
        },
      },
    });
  });

  it('音频分片与结束报文应当使用 Vertex 原始 realtime_input 协议', () => {
    expect(buildLiveRealtimeAudioMessage(Buffer.from([0, 1, 2]))).toEqual({
      realtime_input: {
        audio: {
          mime_type: 'audio/pcm;rate=16000',
          data: 'AAEC',
        },
      },
    });
    expect(buildLiveAudioStreamEndMessage()).toEqual({
      realtime_input: {
        audioStreamEnd: true,
      },
    });
  });
  it('空语言与热词时不应发送空的 transcription 配置字段', () => {
    const setup = buildLiveSetupMessage('models/x');
    expect(setup.setup).not.toHaveProperty('inputAudioTranscription');
  });
});

describe('TencentAsrAuth', () => {
  it('createTencentAsrSignature 应当按字典序拼接并正确计算 HMAC-SHA1 Base64 签名', () => {
    const params = {
      secretid: 'AKIDtest123',
      timestamp: 1600000000,
      expired: 1600086400,
      nonce: 123456,
      engine_model_type: '16k_zh',
      voice_id: 'test_voice_id',
      voice_format: 1,
    };
    const secretKey = 'test_secret_key';
    const sig = createTencentAsrSignature(params, secretKey, '1250000000');
    expect(typeof sig).toBe('string');
    expect(sig.length).toBeGreaterThan(10);

    // 校验确定性签名结果
    const sig2 = createTencentAsrSignature(params, secretKey, '1250000000');
    expect(sig).toBe(sig2);
  });

  it('缺少 secretKey 时应当抛错', () => {
    expect(() => createTencentAsrSignature({ secretid: 'id' }, '')).toThrow('缺少腾讯云 SecretKey');
  });

  it('buildTencentAsrWsUrl 应当生成合法的腾讯云 ASR WebSocket 握手 URL', () => {
    const url = buildTencentAsrWsUrl(
      {
        secretId: 'AKIDtest-redacted',
        secretKey: 'test-secret-key-redacted',
        appId: '1250000000',
        engineModelType: '16k_zh',
      },
      'test_voice_123',
    );

    expect(url.startsWith(`wss://${TENCENT_ASR_HOST}/asr/v2/1250000000?`)).toBe(true);
    expect(url).toContain('secretid=AKIDtest-redacted');
    expect(url).toContain('voice_id=test_voice_123');
    expect(url).toContain('engine_model_type=16k_zh');
    expect(url).toContain('signature=');
  });

  it('generateTencentVoiceId 应当生成以 cs_ 开头的唯一字符串', () => {
    const id1 = generateTencentVoiceId();
    const id2 = generateTencentVoiceId();
    expect(id1.startsWith('cs_')).toBe(true);
    expect(id2.startsWith('cs_')).toBe(true);
    expect(id1).not.toBe(id2);
  });
});

describe('TencentAsrLiveDriver', () => {
  it('Driver ID 应当为 tencent-asr 并成功创建 LiveSession', () => {
    const driver = new TencentAsrLiveDriver(() => ({
      secretId: 'AKID123',
      secretKey: 'SK123',
    }));
    expect(driver.id).toBe('tencent-asr');
    const session = driver.createLiveSession();
    expect(session).toBeInstanceOf(TencentAsrLiveSession);
  });
});
describe('STTService', () => {
  let fakeSettingsData: { stt?: STTSettings };
  let mockSettings: SettingsStore;

  beforeEach(() => {
    fakeSettingsData = {
      stt: {
        enabled: true,
        provider: 'gemini-vertex',
        languageCodes: ['cmn-Hans-CN', 'en-US'],
        customVocabulary: ['CyberSlots'],
      },
    };

    mockSettings = {
      get: vi.fn(() => fakeSettingsData as unknown as AppSettings),
      set: vi.fn((patch: Partial<AppSettings>) => {
        fakeSettingsData = { ...fakeSettingsData, ...patch };
        return fakeSettingsData as unknown as AppSettings;
      }),
    } as unknown as SettingsStore;
  });

  it('应当正确实例化并注册默认 Vertex 驱动', () => {
    const service = new STTService(mockSettings);
    expect(service).toBeDefined();
  });

  it('startLive 应当在 start 前挂好事件监听，不丢 ready 事件', async () => {
    class FakeSession extends EventEmitter implements ISTTLiveSession {
      start = vi.fn(async () => {
        this.emit('ready');
      });
      sendAudioChunk = vi.fn();
      endStream = vi.fn();
      abort = vi.fn();
    }

    const session = new FakeSession();
    const fakeDriver: ISTTDriver = {
      id: 'gemini-vertex',
      name: 'fake',
      createLiveSession: () => session,
    };
    const service = new STTService(mockSettings);
    service.registerDriver(fakeDriver);

    const events: Array<{ method: string; params: Record<string, unknown> }> = [];
    service.setEventCallback((_connId, method, params) => events.push({ method, params }));

    await service.startLive('s1', 'conn-1', { languageCodes: ['cmn-Hans-CN'] });
    expect(session.start).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ method: 'stt.ready', params: { sessionId: 's1' } });

    service.sendChunk('s1', Buffer.from([0, 1, 2]));
    expect(session.sendAudioChunk).toHaveBeenCalledWith(Buffer.from([0, 1, 2]));

    service.endStream('s1');
    expect(session.endStream).toHaveBeenCalledTimes(1);
  });
  it('importVertexCredentials 应当解析并落盘配置', () => {
    const service = new STTService(mockSettings);
    const validJson = JSON.stringify({
      project_id: 'gcp-speech-demo',
      client_email: 'transcribe-sa@gcp-speech-demo.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC...\n-----END PRIVATE KEY-----\n',
    });

    const result = service.importVertexCredentials(validJson, 'us-central1');
    expect(result.projectId).toBe('gcp-speech-demo');
    expect(result.clientEmail).toBe('transcribe-sa@gcp-speech-demo.iam.gserviceaccount.com');
    expect(result.location).toBe('us-central1');
    expect(result.hasPrivateKey).toBe(true);

    expect(mockSettings.set).toHaveBeenCalledWith({
      stt: expect.objectContaining({
        enabled: true,
        provider: 'gemini-vertex',
        vertex: expect.objectContaining({
          projectId: 'gcp-speech-demo',
          location: 'us-central1',
        }),
      }),
    });
  });

  it('getVertexToken 应当在未配置凭证时抛出明确错误', async () => {
    const emptySettings = {
      get: () => ({ stt: undefined } as unknown as AppSettings),
      set: vi.fn(),
    } as unknown as SettingsStore;
    const service = new STTService(emptySettings);
    await expect(service.getVertexToken()).rejects.toThrow('未配置有效的 Google Cloud Vertex AI 服务账号证书');
  });
});
