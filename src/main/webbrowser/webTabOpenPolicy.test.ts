import { describe, expect, it } from 'vitest';

import {
  canonicalOpenUrl,
  isBlankTabUrl,
  planWebOpen,
  type WebOpenTabCandidate,
} from './webTabOpenPolicy';

function tab(over: Partial<WebOpenTabCandidate> & { id: string }): WebOpenTabCandidate {
  return {
    owner: 'user',
    url: 'https://example.com/',
    status: 'ready',
    frozen: false,
    dead: false,
    navSeq: 1,
    ...over,
  };
}

describe('webTabOpenPolicy', () => {
  it('canonicalOpenUrl 规范化大小写与尾斜杠并保留 query/hash', () => {
    expect(canonicalOpenUrl(' https://Example.COM/docs?a=1#s ')).toBe('https://example.com/docs?a=1#s');
    expect(canonicalOpenUrl('https://example.com')).toBe('https://example.com/');
    expect(canonicalOpenUrl('   ')).toBe('');
  });

  it('isBlankTabUrl 识别空串与 about:blank 变体', () => {
    expect(isBlankTabUrl('')).toBe(true);
    expect(isBlankTabUrl('  ')).toBe(true);
    expect(isBlankTabUrl('about:blank')).toBe(true);
    expect(isBlankTabUrl('ABOUT:BLANK#blocked')).toBe(true);
    expect(isBlankTabUrl('https://example.com/')).toBe(false);
  });

  it('连续打开多个不同链接时规划为 new-tab（绝不抢占既有页签）', () => {
    const tabs = [
      tab({ id: 'tab-1', url: 'https://a.example/1' }),
      tab({ id: 'tab-2', url: 'https://b.example/2' }),
    ];
    expect(planWebOpen(tabs, 'tab-2', 'https://c.example/3', 20)).toEqual({ kind: 'new-tab' });
  });

  it('当前活动页签为未导航过的空白用户页签时原位复用，已导航或 agent 页签不复用', () => {
    const blank = tab({ id: 'tab-2', url: '', navSeq: 0 });
    expect(planWebOpen([tab({ id: 'tab-1', url: 'https://a.example/' }), blank], 'tab-2', 'https://b.example/', 20)).toEqual({
      kind: 'reuse-blank',
      tabId: 'tab-2',
    });

    const navigatedBlank = tab({ id: 'tab-2', url: 'about:blank', navSeq: 1 });
    expect(planWebOpen([navigatedBlank], 'tab-2', 'https://b.example/', 20)).toEqual({ kind: 'new-tab' });

    const agentBlank = tab({ id: 'tab-2', owner: 'agent', url: '', navSeq: 0 });
    expect(planWebOpen([agentBlank], 'tab-2', 'https://b.example/', 20)).toEqual({ kind: 'new-tab' });
  });

  it('命中已有同 URL 用户页签时直接切换激活（不重复开页签）；不与 agent 页签混用', () => {
    const tabs = [
      tab({ id: 'tab-1', url: 'https://a.example/' }),
      tab({ id: 'tab-2', owner: 'agent', url: 'https://b.example/' }),
      tab({ id: 'tab-3', url: 'https://c.example/' }),
    ];
    // 规范化尾斜杠后精确命中 tab-1
    expect(planWebOpen(tabs, 'tab-3', 'https://a.example', 20)).toEqual({
      kind: 'activate',
      tabId: 'tab-1',
      reload: false,
    });
    // 仅在 agent 页签打开过 → 为用户新开独立页签
    expect(planWebOpen(tabs, 'tab-3', 'https://b.example/', 20)).toEqual({ kind: 'new-tab' });
  });

  it('命中失败/崩溃或加载中同 URL 页签：失败非冻结触发 reload，加载中按 pendingUrl 去重', () => {
    const errTab = tab({ id: 'tab-1', url: 'chrome-error://chromewebdata/', pendingUrl: 'https://err.example/', status: 'error' });
    const loadingTab = tab({ id: 'tab-2', url: '', pendingUrl: 'https://loading.example/', status: 'loading' });
    const frozenErrTab = tab({ id: 'tab-3', url: 'https://frozen.example/', status: 'error', frozen: true });

    expect(planWebOpen([errTab, loadingTab, frozenErrTab], 'tab-2', 'https://err.example/', 20)).toEqual({
      kind: 'activate',
      tabId: 'tab-1',
      reload: true,
    });
    expect(planWebOpen([errTab, loadingTab, frozenErrTab], 'tab-1', 'https://loading.example/', 20)).toEqual({
      kind: 'activate',
      tabId: 'tab-2',
      reload: false,
    });
    // 冻结页签由 activateTabImpl 负责解冻并重载，不额外触发二次 reload
    expect(planWebOpen([errTab, loadingTab, frozenErrTab], 'tab-1', 'https://frozen.example/', 20)).toEqual({
      kind: 'activate',
      tabId: 'tab-3',
      reload: false,
    });
  });

  it('达到页签上限时返回 limit-reached；但切换已打开同 URL 或复用空白页签仍允许', () => {
    const tabs = [
      tab({ id: 'tab-1', url: 'https://a.example/' }),
      tab({ id: 'tab-2', url: 'https://b.example/' }),
    ];
    expect(planWebOpen(tabs, 'tab-2', 'https://c.example/', 2)).toEqual({
      kind: 'limit-reached',
      limit: 2,
    });
    expect(planWebOpen(tabs, 'tab-2', 'https://a.example/', 2)).toEqual({
      kind: 'activate',
      tabId: 'tab-1',
      reload: false,
    });
    const withBlank = [
      tab({ id: 'tab-1', url: 'https://a.example/' }),
      tab({ id: 'tab-2', url: '', navSeq: 0 }),
    ];
    expect(planWebOpen(withBlank, 'tab-2', 'https://c.example/', 2)).toEqual({
      kind: 'reuse-blank',
      tabId: 'tab-2',
    });
  });
});
