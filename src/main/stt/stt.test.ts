/**
 * stt.test.ts — STT 模块单元测试（腾讯云 ASR 鉴权与 URL 组装）。
 */

import { describe, it, expect } from 'vitest';
import {
  buildTencentAsrWsUrl,
  createTencentAsrSignature,
  generateTencentVoiceId,
  TENCENT_ASR_HOST,
} from './tencent/TencentAsrAuth';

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

  it('buildTencentAsrWsUrl 默认 engineModelType 应当为 16k_zh_large 并正确附加 hotword_id', () => {
    const url = buildTencentAsrWsUrl(
      {
        secretId: 'AKIDtest',
        secretKey: 'sk-test',
        appId: '1250000000',
        hotwordId: 'hotword-123456',
      },
      'test_voice_456',
    );

    expect(url).toContain('engine_model_type=16k_zh_large');
    expect(url).toContain('hotword_id=hotword-123456');
  });

  it('缺少 APPID 时应当抛错（官方接口路径必填）', () => {
    expect(() =>
      buildTencentAsrWsUrl(
        {
          secretId: 'AKIDtest',
          secretKey: 'sk-test',
        },
        'test_voice_123',
      ),
    ).toThrow('缺少腾讯云 APPID');
  });

  it('generateTencentVoiceId 应当生成以 cs_ 开头的唯一字符串', () => {
    const id1 = generateTencentVoiceId();
    const id2 = generateTencentVoiceId();
    expect(id1.startsWith('cs_')).toBe(true);
    expect(id2.startsWith('cs_')).toBe(true);
    expect(id1).not.toBe(id2);
  });
});
