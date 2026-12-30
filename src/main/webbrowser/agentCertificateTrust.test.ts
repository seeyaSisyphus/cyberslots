import { describe, expect, it } from 'vitest';

import { AgentCertificateTrust, httpsOriginOf } from './agentCertificateTrust';
import type { WebGroup, WebTab } from './webBrowserTypes';

function agentTab(sessionId: string): WebTab {
  return {
    id: `tab-${sessionId}`,
    owner: 'agent',
    sessionId,
    certError: { host: 'localhost', fingerprint: 'fp-old' },
    pendingUrl: 'https://localhost:9531/app',
  } as WebTab;
}

function group(tabs: WebTab[]): WebGroup {
  return { sessionId: 'parent', epoch: 1, tabs } as WebGroup;
}

function identity(tab: WebTab) {
  return { epoch: 1, tabId: tab.id };
}

describe('AgentCertificateTrust 会话/origin/指纹隔离', () => {
  it('只信任当前 agent tab 当前 origin 的当前指纹（变异点：按 host 全局放行或省略 owner → 红）', () => {
    const trust = new AgentCertificateTrust();
    const tab = agentTab('child');
    tab.certError = { host: 'localhost', fingerprint: 'fp-new' };
    const g = group([tab]);
    trust.noteError(tab, 'https://localhost:9531/app', 'ERR_CERT_AUTHORITY_INVALID', 'fp-new');

    expect(trust.errorFor(g, 'child', 'https://localhost:9531', identity(tab))).toMatchObject({
      origin: 'https://localhost:9531',
      fingerprint: 'fp-new',
      retryUrl: 'https://localhost:9531/app',
    });
    expect(trust.errorFor(g, 'sibling', 'https://localhost:9531', identity(tab))).toBeUndefined();
    expect(trust.errorFor(g, 'child', 'https://localhost:9532', identity(tab))).toBeUndefined();
    expect(trust.trust(g, 'child', 'https://localhost:9531', 'fp-old', identity(tab))).toEqual({ ok: false, reason: 'fingerprint-mismatch' });
    expect(trust.isTrusted(tab, 'https://localhost:9531/app', 'fp-old')).toBe(false);

    expect(trust.trust(g, 'child', 'https://localhost:9531', 'fp-new', identity(tab))).toMatchObject({ ok: true });
    expect(trust.isTrusted(tab, 'https://localhost:9531/app', 'fp-new')).toBe(true);
    expect(trust.isTrusted(tab, 'https://localhost:9532/app', 'fp-new')).toBe(false);
    expect(trust.isTrusted(tab, 'https://localhost:9531/app', 'fp-old')).toBe(false);
  });

  it('兄弟派生 tab 不共享信任；user tab 不记录；清错误后不得再信任（变异点：按组共享或弱引用改全局 Map → 红）', () => {
    const trust = new AgentCertificateTrust();
    const first = agentTab('child-1');
    const second = agentTab('child-2');
    first.certError = { host: 'localhost', fingerprint: 'fp-first' };
    second.certError = { host: 'localhost', fingerprint: 'fp-second' };
    const user = { id: 'user', owner: 'user', sessionId: '' } as WebTab;
    const g = group([first, second, user]);
    trust.noteError(first, 'https://localhost:9531/app', 'cert', 'fp-first');
    trust.noteError(second, 'https://localhost:9531/app', 'cert', 'fp-second');
    trust.noteError(user, 'https://localhost:9531/user', 'cert', 'fp-new');

    expect(trust.errorFor(g, 'child-2', 'https://localhost:9531', identity(second))).toMatchObject({ fingerprint: 'fp-second' });
    expect(trust.trust(g, 'child-1', 'https://localhost:9531', 'fp-first', identity(first))).toMatchObject({ ok: true });
    expect(trust.trust(g, 'child-2', 'https://localhost:9531', 'fp-second', identity(second))).toMatchObject({ ok: true });
    expect(trust.isTrusted(first, 'https://localhost:9531/app', 'fp-first')).toBe(true);
    expect(trust.isTrusted(first, 'https://localhost:9531/app', 'fp-second')).toBe(false);
    expect(trust.isTrusted(second, 'https://localhost:9531/app', 'fp-second')).toBe(true);
    expect(trust.isTrusted(second, 'https://localhost:9531/app', 'fp-first')).toBe(false);
    expect(trust.isTrusted(user, 'https://localhost:9531/user', 'fp-new')).toBe(false);
    expect(trust.errorFor(g, 'parent', 'https://localhost:9531', identity(first))).toBeUndefined();

    trust.clearError(first);
    expect(trust.trust(g, 'child-1', 'https://localhost:9531', 'fp-first', identity(first))).toEqual({ ok: false, reason: 'not-found' });
  });

  it('origin 只接受 https 并保留非默认端口', () => {
    expect(httpsOriginOf('https://localhost:9531/a?x=1')).toBe('https://localhost:9531');
    expect(httpsOriginOf('http://localhost:9531/a')).toBe('');
    expect(httpsOriginOf('not a url')).toBe('');
  });

  it('会话级证书信任支持同 callerSessionId 跨新页签复用，严格隔离兄弟会话/不同端口/不同指纹/隔离分区，并随 clearSession 清零', () => {
    const trust = new AgentCertificateTrust();
    const tab1 = agentTab('s1');
    tab1.id = 'tab-1';
    tab1.certError = { host: 'localhost', fingerprint: 'sha256/CaseFP' };
    const tab2SameSession = agentTab('s1');
    tab2SameSession.id = 'tab-2';
    const tabOtherSession = agentTab('s2');
    tabOtherSession.id = 'tab-3';
    const tabIsolated = {
      ...agentTab('s1'),
      id: 'tab-iso',
      partitionOverride: 'iso-agent-n:s1:secret',
    } as WebTab;
    const tabSecretCtx = {
      ...agentTab('s1'),
      id: 'tab-secret-ctx',
      secretContextId: 'ctx-secret-1',
    } as WebTab;
    const g = group([tab1, tab2SameSession, tabOtherSession, tabIsolated, tabSecretCtx]);

    trust.noteError(tab1, 'https://localhost:9531/a', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/CaseFP');
    expect(
      trust.trust(g, 's1', 'https://localhost:9531', 'sha256/CaseFP', identity(tab1), { sessionScope: true }),
    ).toMatchObject({ ok: true, scope: 'session' });

    // 对隔离页签调用 trust 返回 isolated-tab（不与 not-found 混淆）
    trust.noteError(tabIsolated, 'https://localhost:9531/a', 'ERR_CERT_AUTHORITY_INVALID', 'sha256/CaseFP');
    tabIsolated.certError = { host: 'localhost', fingerprint: 'sha256/CaseFP' };
    expect(
      trust.trust(g, 's1', 'https://localhost:9531', 'sha256/CaseFP', identity(tabIsolated), { sessionScope: true }),
    ).toEqual({ ok: false, reason: 'isolated-tab' });

    // 同会话新页签自动信任相同 exact origin + 区分大小写指纹
    expect(trust.isTrusted(tab2SameSession, 'https://localhost:9531/b', 'sha256/CaseFP')).toBe(true);
    expect(trust.isTrustedForCaller(g, 's1', 'https://localhost:9531', 'sha256/CaseFP')).toBe(true);
    // 不同指纹大小写、不同端口、兄弟会话、隔离分区、secretContextId 全部拒绝
    expect(trust.isTrusted(tab2SameSession, 'https://localhost:9531/b', 'sha256/casefp')).toBe(false);
    expect(trust.isTrusted(tab2SameSession, 'https://localhost:9532/b', 'sha256/CaseFP')).toBe(false);
    expect(trust.isTrusted(tabOtherSession, 'https://localhost:9531/b', 'sha256/CaseFP')).toBe(false);
    expect(trust.isTrusted(tabIsolated, 'https://localhost:9531/b', 'sha256/CaseFP')).toBe(false);
    expect(trust.isTrusted(tabSecretCtx, 'https://localhost:9531/b', 'sha256/CaseFP')).toBe(false);
    expect(trust.isTrustedForCaller(g, 's1', 'https://localhost:9531', 'sha256/CaseFP', identity(tabIsolated))).toBe(false);
    expect(trust.isTrustedForCaller(g, 's1', 'https://localhost:9531', 'sha256/CaseFP', identity(tabSecretCtx))).toBe(false);

    // 清理会话后会话级信任立即失效（单页签信任不跨 tab2）
    trust.clearSession('s1');
    expect(trust.isTrusted(tab2SameSession, 'https://localhost:9531/b', 'sha256/CaseFP')).toBe(false);
    expect(trust.isTrustedForCaller(g, 's1', 'https://localhost:9531', 'sha256/CaseFP')).toBe(false);
    // 原 tab1 自身页签级信任仍保留直至关闭
    expect(trust.isTrusted(tab1, 'https://localhost:9531/a', 'sha256/CaseFP')).toBe(true);

    // clearGroup 必须同时清理根组 sessionId 与组内派生 XAgent tab.sessionId
    const childTab = agentTab('child-xagent');
    childTab.certError = { host: 'localhost', fingerprint: 'sha256/ChildFP' };
    const parentTab = agentTab('parent');
    parentTab.certError = { host: 'localhost', fingerprint: 'sha256/ParentFP' };
    const g2 = group([parentTab, childTab]);
    trust.noteError(parentTab, 'https://localhost:9531/p', 'cert', 'sha256/ParentFP');
    trust.noteError(childTab, 'https://localhost:9531/c', 'cert', 'sha256/ChildFP');
    expect(trust.trust(g2, 'parent', 'https://localhost:9531', 'sha256/ParentFP', identity(parentTab), { sessionScope: true })).toMatchObject({ ok: true, scope: 'session' });
    expect(trust.trust(g2, 'child-xagent', 'https://localhost:9531', 'sha256/ChildFP', identity(childTab), { sessionScope: true })).toMatchObject({ ok: true, scope: 'session' });
    trust.clearGroup(g2);
    expect(trust.isTrustedForCaller(g2, 'parent', 'https://localhost:9531', 'sha256/ParentFP')).toBe(false);
    expect(trust.isTrustedForCaller(g2, 'child-xagent', 'https://localhost:9531', 'sha256/ChildFP')).toBe(false);

    // clearAll 清空全部会话级信任
    expect(trust.trust(g2, 'child-xagent', 'https://localhost:9531', 'sha256/ChildFP', identity(childTab), { sessionScope: true })).toMatchObject({ ok: true, scope: 'session' });
    trust.clearAll();
    expect(trust.isTrustedForCaller(g2, 'child-xagent', 'https://localhost:9531', 'sha256/ChildFP')).toBe(false);
  });
});
