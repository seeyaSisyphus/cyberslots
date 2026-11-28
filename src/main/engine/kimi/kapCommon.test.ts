import { describe, expect, it } from 'vitest';

import {
  KAP_ERROR_META,
  KAP_QUOTA_EXHAUSTED_ERROR_NAME,
  asRecord,
  errorMessage,
  formatKapNoticeMessage,
  mapKapNotice,
  mimeOf,
  stringifyOutputFull,
} from './kapCommon';

describe('kapCommon asRecord', () => {
  it('非数组对象原样返回（同一引用），数组与原始值一律 undefined', () => {
    const obj = { a: 1 };
    expect(asRecord(obj)).toBe(obj);
    expect(asRecord(Object.create(null))).toEqual({});
    expect(asRecord(new Date())).toBeInstanceOf(Date);

    for (const v of [null, undefined, [], [1], 'x', 1, true, () => 1, Symbol('s')]) {
      expect(asRecord(v)).toBeUndefined();
    }
  });

  it('键读取无需窄化：未知键读到 undefined 而不是抛错', () => {
    const rec = asRecord({ known: 1 });
    expect(rec?.missing).toBeUndefined();
    expect(rec?.known).toBe(1);
  });
});

describe('kapCommon errorMessage', () => {
  it('Error 取 message，其余 String 归一（不 duck-type message）', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage(new TypeError('bad'))).toBe('bad');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(undefined)).toBe('undefined');
    expect(errorMessage({ message: 'duck' })).toBe('[object Object]');
  });
});

describe('kapCommon stringifyOutputFull', () => {
  it('null/undefined 无输出；空串原样（可由调用方自行判空）', () => {
    expect(stringifyOutputFull(null)).toBeUndefined();
    expect(stringifyOutputFull(undefined)).toBeUndefined();
    expect(stringifyOutputFull('')).toBe('');
    expect(stringifyOutputFull(0)).toBe('0');
    expect(stringifyOutputFull(false)).toBe('false');
  });

  it('v2 数据层全文：5000 字符字符串/对象均不截断', () => {
    const text = 'a'.repeat(5000);
    expect(stringifyOutputFull(text)).toBe(text);
    expect(stringifyOutputFull(text)).toHaveLength(5000);

    const obj = { body: 'b'.repeat(5000) };
    const json = stringifyOutputFull(obj);
    expect(json).toBe(JSON.stringify(obj));
    expect(json!.length).toBeGreaterThan(5000);
    expect(json).not.toContain('[object Object]');
  });

  it('不可 JSON 序列化的值走 String 兜底（不抛错）', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(typeof stringifyOutputFull(circular)).toBe('string');
  });
});

describe('kapCommon mimeOf', () => {
  it('大小写不敏感地映射图片与常见附件类型', () => {
    expect(mimeOf('/tmp/a.PNG')).toBe('image/png');
    expect(mimeOf('/tmp/a.jpg')).toBe('image/jpeg');
    expect(mimeOf('/tmp/a.jpeg')).toBe('image/jpeg');
    expect(mimeOf('/tmp/a.gif')).toBe('image/gif');
    expect(mimeOf('/tmp/a.webp')).toBe('image/webp');
    expect(mimeOf('/tmp/a.md')).toBe('text/markdown');
    expect(mimeOf('/tmp/a.json')).toBe('application/json');
    expect(mimeOf('/tmp/a.csv')).toBe('text/csv');
    expect(mimeOf('/tmp/a.pdf')).toBe('application/pdf');
    expect(mimeOf('/tmp/a.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(mimeOf('/tmp/a.xlsx')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(mimeOf('/tmp/a.html')).toBe('text/html');
  });

  it('未知/无扩展名/非白名单图片一律 octet-stream（不按前缀猜）', () => {
    expect(mimeOf('/tmp/a.bin')).toBe('application/octet-stream');
    expect(mimeOf('/tmp/a.bmp')).toBe('application/octet-stream');
    expect(mimeOf('/tmp/noext')).toBe('application/octet-stream');
    expect(mimeOf('/tmp/dir.with.dot/file')).toBe('application/octet-stream');
  });
});

describe('kapCommon mapKapNotice（契约 496：整码枚举，禁止前缀/子串）', () => {
  it('登记码取整码表：provider 瞬时、engine 非瞬时', () => {
    expect(mapKapNotice({ code: 'model.not_configured' })).toEqual({
      source: 'engine',
      transient: false,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.rate_limit' })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.timeout' })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.overloaded' })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });
  });

  it('显式 source / retryable / quotaExhausted 优先于整码表', () => {
    expect(mapKapNotice({ code: 'provider.rate_limit', source: 'client' })).toEqual({
      source: 'client',
      transient: true,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.rate_limit', retryable: false })).toEqual({
      source: 'provider',
      transient: false,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.rate_limit', quotaExhausted: false })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.rate_limit', quotaExhausted: true })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: true,
    });
    expect(mapKapNotice({ source: 'engine', retryable: true, quotaExhausted: true })).toEqual({
      source: 'engine',
      transient: true,
      quotaExhausted: true,
    });
  });

  it('未登记码不按码名字面归类：policy/quota/rate_limit 子串一律无效', () => {
    for (const code of [
      'policyCapacityUnavailable',
      'CyberPolicy',
      'MisalignmentPolicyViolation',
      'provider.quota_exhausted',
      'provider.rate_limit_exceeded',
      'quota',
    ]) {
      expect(mapKapNotice({ code })).toEqual({ source: 'engine', transient: false, quotaExhausted: false });
    }
  });

  it('非法/缺失 source 回落引擎；空事件全默认', () => {
    expect(mapKapNotice({ code: 'provider.timeout', source: 'weird' }).source).toBe('provider');
    expect(mapKapNotice({ source: 'weird' }).source).toBe('engine');
    expect(mapKapNotice({})).toEqual({ source: 'engine', transient: false, quotaExhausted: false });
    expect(mapKapNotice({ code: '' })).toEqual({ source: 'engine', transient: false, quotaExhausted: false });
  });

  it('整码表白名单只含已核实码（新增未核实 code 必须改这里并说明来源）', () => {
    expect(Object.keys(KAP_ERROR_META).sort()).toEqual([
      'context.overflow',
      'model.not_configured',
      'provider.api_error',
      'provider.auth_error',
      'provider.connection_error',
      'provider.filtered',
      'provider.overloaded',
      'provider.rate_limit',
      'provider.timeout',
    ]);
  });

  it('2.7.3 已核实新增码归类：provider.filtered 非瞬时、context.overflow 瞬时', () => {
    expect(mapKapNotice({ code: 'provider.filtered' })).toEqual({
      source: 'provider',
      transient: false,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.auth_error' })).toEqual({
      source: 'provider',
      transient: false,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'provider.connection_error' })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });
    expect(mapKapNotice({ code: 'context.overflow' })).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });
  });

  it('provider.api_error 仅在准确命中 APIProviderQuotaExhaustedError 时标记 quotaExhausted', () => {
    expect(
      mapKapNotice({
        code: 'provider.api_error',
        name: KAP_QUOTA_EXHAUSTED_ERROR_NAME,
        retryable: false,
      }),
    ).toEqual({
      source: 'provider',
      transient: false,
      quotaExhausted: true,
    });

    expect(
      mapKapNotice({
        code: 'provider.api_error',
        name: 'APIProviderError',
        retryable: true,
      }),
    ).toEqual({
      source: 'provider',
      transient: true,
      quotaExhausted: false,
    });

    expect(
      mapKapNotice({
        code: 'provider.api_error',
        name: 'SomethingQuotaExhaustedSubstring',
        retryable: false,
      }),
    ).toEqual({
      source: 'provider',
      transient: false,
      quotaExhausted: false,
    });
  });

  it('formatKapNoticeMessage 处理拼接、去重与空串回落', () => {
    expect(formatKapNoticeMessage('Title', 'Detail')).toBe('Title: Detail');
    expect(formatKapNoticeMessage('Same', 'Same')).toBe('Same');
    expect(formatKapNoticeMessage('', 'Fallback detail')).toBe('Fallback detail');
    expect(formatKapNoticeMessage(undefined, undefined)).toBe('');
  });
});
