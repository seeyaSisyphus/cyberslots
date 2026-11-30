import { describe, expect, it } from 'vitest';

import {
  formatWebDebugCardQueuePreview,
  sanitizeWebDebugCard,
  WEB_DEBUG_CARD_MAX_COUNT,
  WEB_DEBUG_CARD_MAX_PROMPT_CHARS,
  WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS,
  WEB_DEBUG_CARD_MAX_SUMMARY_ITEMS,
  WEB_DEBUG_CARD_MAX_URL_CHARS,
  webDebugCardKindI18nKey,
  type WebDebugCardLabelKey,
} from './webDebugCard';

const ZH_DICT: Record<WebDebugCardLabelKey, string> = {
  dbgConsole: '控制台',
  dbgNetwork: '网络',
  dbgStorage: '存储',
  dbgMixed: '控制台+网络',
  dbgMagicTitle: '{kind} · {n} 条',
};

const tZh = (key: WebDebugCardLabelKey, params?: Record<string, string | number>): string => {
  let out = ZH_DICT[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) out = out.replace(`{${k}}`, String(v));
  }
  return out;
};

describe('webDebugCard shared helpers', () => {
  it('sanitizeWebDebugCard clones valid cards and strips empty prompt/summary entries', () => {
    const summary = ['GET /api/orders 500', '', 'POST /api/pay 200'];
    const res = sanitizeWebDebugCard({
      kind: 'network',
      url: 'https://app.example.com/orders',
      n: 22.9,
      prompt: '  查这两个监控点  ',
      summary,
      extraJunk: 'ignored',
    });
    expect(res).toEqual({
      kind: 'network',
      url: 'https://app.example.com/orders',
      n: 22,
      prompt: '查这两个监控点',
      summary: ['GET /api/orders 500', 'POST /api/pay 200'],
    });
    // Returns a fresh array copy so external mutation cannot alias stored state
    summary.push('mutated');
    expect(res?.summary).toEqual(['GET /api/orders 500', 'POST /api/pay 200']);
  });

  it('sanitizeWebDebugCard rejects invalid shapes or kinds', () => {
    expect(sanitizeWebDebugCard(null)).toBeUndefined();
    expect(sanitizeWebDebugCard([])).toBeUndefined();
    expect(sanitizeWebDebugCard({ kind: 'dom', url: 'https://x', n: 1 })).toBeUndefined();
    expect(sanitizeWebDebugCard({ kind: 'network', url: 123, n: 1 })).toBeUndefined();
    expect(sanitizeWebDebugCard({ kind: 'network', url: 'https://x', n: -1 })).toBeUndefined();
    expect(sanitizeWebDebugCard({ kind: 'network', url: 'https://x', n: Number.NaN })).toBeUndefined();
    expect(sanitizeWebDebugCard({ kind: 'network', url: 'https://x', n: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(sanitizeWebDebugCard({ kind: 'network', url: 'https://x', n: Number.MAX_SAFE_INTEGER + 10 })).toBeUndefined();
  });

  it('sanitizeWebDebugCard enforces security bounds on url/prompt/summary/count', () => {
    const res = sanitizeWebDebugCard({
      kind: 'mixed',
      url: 'https://a.test/' + 'u'.repeat(WEB_DEBUG_CARD_MAX_URL_CHARS + 500),
      n: WEB_DEBUG_CARD_MAX_COUNT + 999,
      prompt: 'p'.repeat(WEB_DEBUG_CARD_MAX_PROMPT_CHARS + 300),
      summary: [
        '1'.repeat(WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS + 50),
        'line-2',
        'line-3',
        'line-4-must-drop',
        'line-5-must-drop',
      ],
    });
    expect(res).toBeDefined();
    expect(res!.url).toHaveLength(WEB_DEBUG_CARD_MAX_URL_CHARS);
    expect(res!.prompt).toHaveLength(WEB_DEBUG_CARD_MAX_PROMPT_CHARS);
    expect(res!.n).toBe(WEB_DEBUG_CARD_MAX_COUNT);
    expect(res!.summary).toHaveLength(WEB_DEBUG_CARD_MAX_SUMMARY_ITEMS);
    expect(res!.summary![0]).toHaveLength(WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS);
    expect(res!.summary![2]).toBe('line-3');
  });

  it('sanitizeWebDebugCard cuts url/prompt/summary without splitting UTF-16 surrogate pairs (契约 456)', () => {
    const emoji = '😀'; // UTF-16 surrogate pair (2 code units: 0xD83D 0xDE00)
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i += 1;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const urlPrefix = 'https://a.test/';
    const urlStraddle = urlPrefix + 'a'.repeat(WEB_DEBUG_CARD_MAX_URL_CHARS - urlPrefix.length - 1) + emoji + 'z';
    const promptStraddle = 'p'.repeat(WEB_DEBUG_CARD_MAX_PROMPT_CHARS - 1) + emoji + 'z';
    const summaryStraddle = 's'.repeat(WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS - 1) + emoji + 'z';

    const res = sanitizeWebDebugCard({
      kind: 'console',
      url: urlStraddle,
      n: 1,
      prompt: promptStraddle,
      summary: [summaryStraddle],
    });
    expect(res).toBeDefined();
    expect(res!.url).toHaveLength(WEB_DEBUG_CARD_MAX_URL_CHARS - 1);
    expect(res!.prompt).toHaveLength(WEB_DEBUG_CARD_MAX_PROMPT_CHARS - 1);
    expect(res!.summary![0]).toHaveLength(WEB_DEBUG_CARD_MAX_SUMMARY_ITEM_CHARS - 1);
    expect(hasLoneSurrogate(res!.url)).toBe(false);
    expect(hasLoneSurrogate(res!.prompt!)).toBe(false);
    expect(hasLoneSurrogate(res!.summary![0]!)).toBe(false);
  });

  it('webDebugCardKindI18nKey maps all 4 kinds', () => {
    expect(webDebugCardKindI18nKey('console')).toBe('dbgConsole');
    expect(webDebugCardKindI18nKey('network')).toBe('dbgNetwork');
    expect(webDebugCardKindI18nKey('storage')).toBe('dbgStorage');
    expect(webDebugCardKindI18nKey('mixed')).toBe('dbgMixed');
  });

  it('formatWebDebugCardQueuePreview formats all 4 kinds with or without prompt', () => {
    expect(
      formatWebDebugCardQueuePreview({ kind: 'console', url: 'https://a.test', n: 3 }, tZh),
    ).toBe('控制台 · 3 条');
    expect(
      formatWebDebugCardQueuePreview({ kind: 'network', url: 'https://a.test', n: 22 }, tZh),
    ).toBe('网络 · 22 条');
    expect(
      formatWebDebugCardQueuePreview({ kind: 'storage', url: 'https://a.test', n: 5, prompt: '查 token' }, tZh),
    ).toBe('存储 · 5 条 · 查 token');
    expect(
      formatWebDebugCardQueuePreview(
        { kind: 'mixed', url: 'https://a.test', n: 9, prompt: '  接口返回最新数据吗  ' },
        tZh,
      ),
    ).toBe('控制台+网络 · 9 条 · 接口返回最新数据吗');
  });
});
