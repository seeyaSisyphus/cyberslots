/**
 * Agent 自签 HTTPS 的临时证书信任：绑定真实 agent WebTab（或经用户显式「本会话允许」的调用方会话）+ origin + fingerprint。
 * 不写全局设置；单页签信任随 tab 关闭失效，会话级信任仅驻内存且严格按 callerSessionId 隔离，
 * 隔离/受保护分区永不继承，随会话回收/组销毁/应用退出清空。
 */
import type { WebGroup, WebTab } from './webBrowserTypes';
import { canCallerAccessTab } from './webAgentGroupScope';
import { httpsOriginOf, type AgentCertificateError, type AgentCertificateTrustResult, type AgentTabIdentity } from '../util/certificateTrust';

export { httpsOriginOf } from '../util/certificateTrust';
export type { AgentCertificateError, AgentCertificateTrustResult, AgentTabIdentity } from '../util/certificateTrust';

function certificateKey(origin: string, fingerprint: string): string {
  return `${origin.toLowerCase()}|${fingerprint.trim()}`;
}

function isIsolatedTab(tab: Pick<WebTab, 'partitionOverride' | 'secretContextId'>): boolean {
  return Boolean(tab.partitionOverride || tab.secretContextId);
}

export class AgentCertificateTrust {
  private readonly errors = new WeakMap<WebTab, AgentCertificateError>();
  private readonly trusted = new WeakMap<WebTab, Set<string>>();
  /** 按调用方 callerSessionId 隔离的会话级临时证书信任（纯内存，严禁持久化，隔离页签不继承）。 */
  private readonly sessionTrusted = new Map<string, Set<string>>();

  noteError(tab: WebTab, rawUrl: string, error: string, fingerprint: string): void {
    if (tab.owner !== 'agent') return;
    const origin = httpsOriginOf(rawUrl);
    if (!origin || !fingerprint.trim()) return;
    let host = '';
    try { host = new URL(rawUrl).hostname; } catch { /* origin already proved URL valid */ }
    this.errors.set(tab, {
      origin,
      host,
      fingerprint,
      error,
      retryUrl: tab.pendingUrl || rawUrl,
    });
  }

  clearError(tab: WebTab): void {
    this.errors.delete(tab);
  }

  clearSession(sessionId: string): void {
    if (!sessionId) return;
    this.sessionTrusted.delete(sessionId);
  }

  /** 组销毁清理：一并清空根组会话及组内全部派生调用方 tab.sessionId 的会话级证书信任。 */
  clearGroup(g: Pick<WebGroup, 'sessionId' | 'tabs'>): void {
    const ids = new Set<string>();
    if (g.sessionId) ids.add(g.sessionId);
    for (const tab of g.tabs) {
      if (tab.sessionId) ids.add(tab.sessionId);
    }
    for (const id of ids) this.sessionTrusted.delete(id);
  }

  clearAll(): void {
    this.sessionTrusted.clear();
  }

  isTrusted(tab: WebTab, rawUrl: string, fingerprint: string): boolean {
    if (tab.owner !== 'agent' || isIsolatedTab(tab)) return false;
    const origin = httpsOriginOf(rawUrl);
    if (!origin || !fingerprint.trim()) return false;
    const key = certificateKey(origin, fingerprint);
    if (this.trusted.get(tab)?.has(key) === true) return true;
    return Boolean(tab.sessionId && this.sessionTrusted.get(tab.sessionId)?.has(key) === true);
  }

  /** 判定调用方（会话级或指定非隔离 agent tab）是否已信任该精确 origin + 指纹（用于审批与导航幂等跳过）。 */
  isTrustedForCaller(
    g: WebGroup | undefined,
    callerSessionId: string,
    origin: string,
    fingerprint: string,
    identity?: AgentTabIdentity,
  ): boolean {
    const fp = fingerprint.trim();
    if (!callerSessionId || !origin || !fp) return false;
    const key = certificateKey(origin, fp);
    if (identity) {
      if (!g || g.epoch !== identity.epoch) return false;
      const tab = g.tabs.find(
        (candidate) =>
          candidate.id === identity.tabId
          && candidate.owner === 'agent'
          && canCallerAccessTab(g, candidate, callerSessionId),
      );
      if (!tab || isIsolatedTab(tab)) return false;
      if (this.trusted.get(tab)?.has(key) === true) return true;
    }
    return this.sessionTrusted.get(callerSessionId)?.has(key) === true;
  }

  errorFor(
    g: WebGroup | undefined,
    callerSessionId: string,
    origin: string,
    identity: AgentTabIdentity,
  ): AgentCertificateError | undefined {
    if (!g || g.epoch !== identity.epoch) return undefined;
    for (const tab of g.tabs) {
      if (tab.id !== identity.tabId || tab.owner !== 'agent' || !canCallerAccessTab(g, tab, callerSessionId)) continue;
      const record = this.errors.get(tab);
      if (record?.origin === origin && tab.certError?.fingerprint === record.fingerprint) return { ...record };
    }
    return undefined;
  }

  trust(
    g: WebGroup | undefined,
    callerSessionId: string,
    origin: string,
    fingerprint: string,
    identity: AgentTabIdentity,
    opts?: { sessionScope?: boolean },
  ): AgentCertificateTrustResult {
    const record = this.errorFor(g, callerSessionId, origin, identity);
    if (!record) return { ok: false, reason: 'not-found' };
    if (record.fingerprint !== fingerprint) return { ok: false, reason: 'fingerprint-mismatch' };
    const tab = g!.tabs.find((candidate) =>
      candidate.id === identity.tabId
      && candidate.owner === 'agent'
      && canCallerAccessTab(g!, candidate, callerSessionId)
      && this.errors.get(candidate)?.origin === origin
      && candidate.certError?.fingerprint === fingerprint,
    );
    if (!tab) return { ok: false, reason: 'not-found' };
    if (isIsolatedTab(tab)) return { ok: false, reason: 'isolated-tab' };
    const key = certificateKey(origin, fingerprint);
    const set = this.trusted.get(tab) ?? new Set<string>();
    set.add(key);
    this.trusted.set(tab, set);
    const scope: 'tab' | 'session' = opts?.sessionScope === true && callerSessionId ? 'session' : 'tab';
    if (scope === 'session') {
      const sessSet = this.sessionTrusted.get(callerSessionId) ?? new Set<string>();
      sessSet.add(key);
      this.sessionTrusted.set(callerSessionId, sessSet);
    }
    return { ok: true, certificate: record, scope };
  }
}
