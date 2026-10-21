import { describe, expect, it } from 'vitest';
import {
  imageDraftIssue,
  imageLimitForEngine,
  MOBILE_FRAME_MAX_BYTES,
  MOBILE_IMAGE_BASE64_MAX,
  RACE_IMAGE_BASE64_MAX,
  raceImageLimitForEngines,
  utf8ByteLength,
} from './mobileImagePolicy';

describe('手机端图片配额：跨端单一真源', () => {
  it('omp-rpc 守 5 张（未知 provider 整请求预算）；其他引擎 10 张', () => {
    expect(imageLimitForEngine('omp-rpc')).toBe(5);
    for (const engine of ['codex', 'kimi', 'opencode', 'claude', 'dsh'] as const) {
      expect(imageLimitForEngine(engine)).toBe(10);
    }
    expect(imageLimitForEngine(undefined)).toBe(10);
  });

  it('赛马：无 omp-rpc 选手保持 6 张；任一收图选手是 omp-rpc 时收口到 5 张', () => {
    expect(raceImageLimitForEngines(['codex', 'kimi', 'claude'])).toBe(6);
    expect(raceImageLimitForEngines(['codex', 'omp-rpc'])).toBe(5);
    expect(raceImageLimitForEngines(['omp-rpc'])).toBe(5);
    expect(raceImageLimitForEngines([])).toBe(6);
  });

  it('张数、处理中、体积三态互斥且优先报张数', () => {
    const six = Array.from({ length: 6 }, () => ({ dataBase64: 'a' }));
    expect(imageDraftIssue(six, 'omp-rpc')).toBe('count');
    expect(imageDraftIssue(six, 'codex')).toBeUndefined();
    expect(imageDraftIssue([{ dataBase64: '' }], 'codex')).toBe('processing');
    expect(imageDraftIssue([{ dataBase64: 'a'.repeat(MOBILE_IMAGE_BASE64_MAX + 1) }], 'codex')).toBe('bytes');
    expect(
      imageDraftIssue([{ dataBase64: 'a'.repeat(RACE_IMAGE_BASE64_MAX + 1) }], undefined, {
        limit: 6,
        byteLimit: RACE_IMAGE_BASE64_MAX,
      }),
    ).toBe('bytes');
  });

  it('体积边界恰好等于额度时放行（> 才拒）', () => {
    expect(imageDraftIssue([{ dataBase64: 'a'.repeat(MOBILE_IMAGE_BASE64_MAX) }], 'codex')).toBeUndefined();
  });

  it('UTF-8 字节数：ASCII/中文/代理对各按真实字节计，且安全线低于 32MiB 硬闸', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('中')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(MOBILE_FRAME_MAX_BYTES).toBeLessThan(32 * 1024 * 1024);
  });
});
