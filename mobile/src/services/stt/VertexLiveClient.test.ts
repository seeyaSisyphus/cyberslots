/**
 * VertexLiveClient.test.ts — Vertex Live 客户端纯逻辑单测。
 *
 * 只测可离线验证的报文组装与响应解析（网络路径由 scripts/probe-vertex-live.mjs 真机探针覆盖）。
 * 重点：字段命名 snake_case/camelCase 双兼容——Vertex 在不同版本间混用，历史上踩过坑。
 */

import { describe, it, expect } from 'vitest';
import {
  buildVertexSetupMessage,
  buildVertexAudioMessage,
  buildVertexAudioStreamEndMessage,
  extractTranscript,
} from './VertexLiveClient';

describe('buildVertexSetupMessage', () => {
  it('应当使用 snake_case 的 inputAudioTranscription 与 realtime_input 形状', () => {
    const msg = buildVertexSetupMessage('my-project', 'global') as {
      setup: Record<string, unknown>;
    };
    expect(msg.setup).toBeDefined();
    expect(msg.setup.model).toBe(
      'projects/my-project/locations/global/publishers/google/models/gemini-3.5-transcribe-live-preview',
    );
    // 转写模式必须用 TEXT（用 AUDIO 会变成对话 agent 而非转写）
    expect(msg.setup.generationConfig).toEqual({ responseModalities: ['TEXT'] });
    expect(msg.setup.inputAudioTranscription).toEqual({});
  });

  it('带语言码与自定义词汇时应当填入对应字段', () => {
    const msg = buildVertexSetupMessage('p', 'global', {
      languageCodes: ['zh-Hans', 'en-US'],
      customVocabulary: ['CyberSlots', 'Electron'],
    }) as { setup: { inputAudioTranscription: Record<string, unknown> } };
    expect(msg.setup.inputAudioTranscription.language_codes).toEqual(['zh-Hans', 'en-US']);
    expect(msg.setup.inputAudioTranscription.custom_vocabulary).toEqual(['CyberSlots', 'Electron']);
  });

  it('空白项应当被过滤掉（不发送空字符串条目）', () => {
    const msg = buildVertexSetupMessage('p', 'global', {
      languageCodes: ['zh-Hans', '  ', ''],
      customVocabulary: ['  ', 'ok'],
    }) as { setup: { inputAudioTranscription: Record<string, unknown> } };
    expect(msg.setup.inputAudioTranscription.language_codes).toEqual(['zh-Hans']);
    expect(msg.setup.inputAudioTranscription.custom_vocabulary).toEqual(['ok']);
  });

  it('location 应当归一化（大小写/空白）', () => {
    const msg = buildVertexSetupMessage('p', '  GLOBAL  ') as { setup: { model: string } };
    expect(msg.setup.model).toContain('/locations/global/');
  });
});

describe('buildVertexAudioMessage', () => {
  it('应当使用 realtime_input + audio.mime_type（snake_case）', () => {
    const msg = buildVertexAudioMessage('AQID') as {
      realtime_input: { audio: { mime_type: string; data: string } };
    };
    expect(msg.realtime_input.audio.mime_type).toBe('audio/pcm;rate=16000');
    expect(msg.realtime_input.audio.data).toBe('AQID');
  });
});

describe('buildVertexAudioStreamEndMessage', () => {
  it('应当是 realtime_input.audioStreamEnd = true', () => {
    expect(buildVertexAudioStreamEndMessage()).toEqual({ realtime_input: { audioStreamEnd: true } });
  });
});

describe('extractTranscript', () => {
  it('应当从 camelCase serverContent 提取 interim 与 final', () => {
    expect(
      extractTranscript({
        serverContent: {
          interimInputTranscription: { text: '你好' },
          inputTranscription: { text: '你好世界' },
        },
      }),
    ).toEqual({ interim: '你好', final: '你好世界' });
  });

  it('应当兼容 snake_case server_content 形态', () => {
    expect(
      extractTranscript({
        server_content: {
          interim_input_transcription: { text: 'hi' },
          input_transcription: { text: 'hi there' },
        },
      }),
    ).toEqual({ interim: 'hi', final: 'hi there' });
  });

  it('无 serverContent 时应当返回空对象（不抛错）', () => {
    expect(extractTranscript({ setupComplete: {} })).toEqual({});
    expect(extractTranscript(null)).toEqual({});
    expect(extractTranscript('str')).toEqual({});
  });

  it('文本非字符串时应当忽略该字段', () => {
    expect(
      extractTranscript({ serverContent: { inputTranscription: { text: 123 } } }),
    ).toEqual({});
  });

  it('空文本应当原样返回（由调用方决定是否忽略）', () => {
    expect(extractTranscript({ serverContent: { inputTranscription: { text: '' } } })).toEqual({
      final: '',
    });
  });
});
