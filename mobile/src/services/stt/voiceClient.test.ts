/**
 * voiceClient.test.ts — 语音客户端 provider 工厂与回调归一化单测。
 */

import { describe, it, expect } from 'vitest';
import { createVoiceClient, resolveLiveOptions, VoiceClientHolder } from './voiceClient';
import type { PublicSTTSettings } from '@shared/stt';

describe('createVoiceClient', () => {
  it('provider=gemini-vertex 应当返回 Vertex 客户端', () => {
    const c = createVoiceClient('gemini-vertex');
    expect(c).toBeDefined();
    expect(typeof c.start).toBe('function');
    expect(typeof c.stop).toBe('function');
    expect(typeof c.abort).toBe('function');
    // 内部类型以构造函数名区分（避免为测试暴露内部字段）
    expect(c.constructor.name).toBe('VertexVoiceClient');
  });

  it('provider=tencent-asr 应当返回腾讯云客户端', () => {
    expect(createVoiceClient('tencent-asr').constructor.name).toBe('TencentVoiceClient');
  });

  it('provider 未定义时应当回退腾讯云（保持既有行为，语音入口不因配置异常整体不可用）', () => {
    expect(createVoiceClient(undefined).constructor.name).toBe('TencentVoiceClient');
  });

  it('未知 provider 应当回退腾讯云', () => {
    expect(createVoiceClient('bogus' as never).constructor.name).toBe('TencentVoiceClient');
  });
});

describe('VoiceClientHolder（provider 键控）', () => {
  it('同一 provider 重复 acquire 应当返回同一实例（保留缓存收益）', () => {
    const h = new VoiceClientHolder();
    const a = h.acquire('tencent-asr');
    const b = h.acquire('tencent-asr');
    expect(a).toBe(b);
  });

  it('provider 变化时应当作废旧实例并重建（切识别服务后必须换实现）', () => {
    const h = new VoiceClientHolder();
    const tencent = h.acquire('tencent-asr');
    expect(tencent.constructor.name).toBe('TencentVoiceClient');

    const vertex = h.acquire('gemini-vertex');
    expect(vertex.constructor.name).toBe('VertexVoiceClient');
    expect(vertex).not.toBe(tencent);
  });

  it('切回原 provider 应当再建新实例（不复用已作废的旧实例）', () => {
    const h = new VoiceClientHolder();
    const t1 = h.acquire('tencent-asr');
    h.acquire('gemini-vertex');
    const t2 = h.acquire('tencent-asr');
    expect(t2).not.toBe(t1);
    expect(t2.constructor.name).toBe('TencentVoiceClient');
  });

  it('provider 为 undefined 时应当按腾讯云键控（默认 provider 一致）', () => {
    const h = new VoiceClientHolder();
    const a = h.acquire(undefined);
    const b = h.acquire('tencent-asr');
    expect(a).toBe(b);
  });

  it('release 之后应当重建实例', () => {
    const h = new VoiceClientHolder();
    const a = h.acquire('tencent-asr');
    h.release();
    const b = h.acquire('tencent-asr');
    expect(b).not.toBe(a);
  });

  it('stop/abort 在无实例时应当安全空操作（不抛）', () => {
    const h = new VoiceClientHolder();
    expect(() => h.stop()).not.toThrow();
    expect(() => h.abort()).not.toThrow();
  });
});

describe('resolveLiveOptions', () => {
  it('应当从设置提取语言码与自定义词汇', () => {
    const stt: PublicSTTSettings = {
      enabled: true,
      provider: 'gemini-vertex',
      languageCodes: ['zh-Hans'],
      customVocabulary: ['CyberSlots'],
    };
    expect(resolveLiveOptions(stt)).toEqual({
      languageCodes: ['zh-Hans'],
      customVocabulary: ['CyberSlots'],
    });
  });

  it('设置缺失时应当返回空数组（Vertex 空语言码 = 自动检测）', () => {
    expect(resolveLiveOptions(undefined)).toEqual({ languageCodes: [], customVocabulary: [] });
  });
});
