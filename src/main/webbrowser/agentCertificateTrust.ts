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

const MAX_GROUP_CLEAR_SEQ_ENTRIES = 128;

export class AgentCertificateTrust {
  private readonly errors = new WeakMap<WebTab, { epoch: number; record: AgentCertificateError }>();
  private readonly trusted = new WeakMap<WebTab, { epoch: number; keys: Set<string> }>();
  /** 按调用方 callerSessionId 隔离的会话级临时证书信任（纯内存，严禁持久化，隔离页签不继承）。 */
  private readonly sessionTrusted = new Map<string, Set<string>>();
  /** 会话级证书信任所属的根组 sessionId（确保衍生 XAgent 页签先关闭后再销毁父组仍能完整清零）。 */
  private readonly sessionGroup = new Map<string, string>();
  /** 单页签信任代次：clearAll() 时自增，O(1) 作废 BrowserService.stop() 后仍存活的 WebTab 弱引用条目。 */
  private tabTrustEpoch = 0;
  /** 全局清零代次与按根组 sessionId 计数的销毁代次（用于在途 new_page 证书审批跨组销毁失效）。 */
  private globalClearEpoch = 0;
  private readonly groupClearSeq = new Map<string, number>();

  noteError(tab: WebTab, rawUrl: string, error: string, fingerprint: string): void {
    if (tab.owner !== 'agent') return;
    const origin = httpsOriginOf(rawUrl);
    if (!origin || !fingerprint.trim()) return;
    let host = '';
    try { host = new URL(rawUrl).hostname; } catch { /* origin already proved URL valid */ }
    this.errors.set(tab, {
      epoch: this.globalClearEpoch,
      record: {
        origin,
        host,
        fingerprint,
        error,
        retryUrl: tab.pendingUrl || rawUrl,
      },
    });
  }

  clearError(tab: WebTab): void {
    this.errors.delete(tab);
  }

  clearSession(sessionId: string): void {
    if (!sessionId) return;
    this.sessionTrusted.delete(sessionId);
    this.sessionGroup.delete(sessionId);
  }

  /** 组销毁清理：清空根组会话、组内现存与历史派生调用方会话级信任，并移除现存页签弱引用条目。 */
  clearGroup(g: Pick<WebGroup, 'sessionId' | 'tabs'>): void {
    const ids = new Set<string>();
    if (g.sessionId) {
      ids.add(g.sessionId);
      const nextSeq = (this.groupClearSeq.get(g.sessionId) ?? 0) + 1;
      this.groupClearSeq.delete(g.sessionId);
      this.groupClearSeq.set(g.sessionId, nextSeq);
      // 有界淘汰防长驻进程 Map 无限增长；淘汰时同步自增 globalClearEpoch 确保在途令牌单调失效。
      if (this.groupClearSeq.size > MAX_GROUP_CLEAR_SEQ_ENTRIES) {
        const oldest = this.groupClearSeq.keys().next().value;
        if (oldest !== undefined) {
          this.groupClearSeq.delete(oldest);
          this.globalClearEpoch++;
        }
      }
      for (const [callerId, groupId] of this.sessionGroup) {
        if (groupId === g.sessionId) ids.add(callerId);
      }
    }
    for (const tab of g.tabs) {
      if (tab.sessionId) ids.add(tab.sessionId);
      this.trusted.delete(tab);
      this.errors.delete(tab);
    }
    for (const id of ids) {
      this.sessionTrusted.delete(id);
      this.sessionGroup.delete(id);
    }
  }

  clearAll(): void {
    this.sessionTrusted.clear();
    this.sessionGroup.clear();
    this.tabTrustEpoch++;
    this.globalClearEpoch++;
  }

  /** 当前根组的证书生命周期令牌：任意 clearGroup(g)、组重建（epoch 变化）或 clearAll() 都会使其变化。 */
  groupStateToken(groupSessionId: string, group?: Pick<WebGroup, 'epoch'>): string {
    const clearSeq = groupSessionId ? (this.groupClearSeq.get(groupSessionId) ?? 0) : 0;
    const epochPart = group ? String(group.epoch) : 'none';
    return `${this.globalClearEpoch}:${clearSeq}:${epochPart}`;
  }

  private hasTabKey(tab: WebTab, key: string): boolean {
    const entry = this.trusted.get(tab);
    return entry?.epoch === this.tabTrustEpoch && entry.keys.has(key);
  }

  isTrusted(tab: WebTab, rawUrl: string, fingerprint: string): boolean {
    if (tab.owner !== 'agent' || isIsolatedTab(tab)) return false;
    const origin = httpsOriginOf(rawUrl);
    if (!origin || !fingerprint.trim()) return false;
    const key = certificateKey(origin, fingerprint);
    if (this.hasTabKey(tab, key)) return true;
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
      if (this.hasTabKey(tab, key)) return true;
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
      const entry = this.errors.get(tab);
      const record = entry?.epoch === this.globalClearEpoch ? entry.record : undefined;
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
      && (() => {
        const entry = this.errors.get(candidate);
        return entry?.epoch === this.globalClearEpoch && entry.record.origin === origin;
      })()
      && candidate.certError?.fingerprint === fingerprint,
    );
    if (!tab) return { ok: false, reason: 'not-found' };
    if (isIsolatedTab(tab)) return { ok: false, reason: 'isolated-tab' };
    const key = certificateKey(origin, fingerprint);
    const existing = this.trusted.get(tab);
    const entry = existing?.epoch === this.tabTrustEpoch
      ? existing
      : { epoch: this.tabTrustEpoch, keys: new Set<string>() };
    entry.keys.add(key);
    this.trusted.set(tab, entry);
    const scope: 'tab' | 'session' = opts?.sessionScope === true && callerSessionId ? 'session' : 'tab';
    if (scope === 'session') {
      const sessSet = this.sessionTrusted.get(callerSessionId) ?? new Set<string>();
      sessSet.add(key);
      this.sessionTrusted.set(callerSessionId, sessSet);
      if (g!.sessionId) this.sessionGroup.set(callerSessionId, g!.sessionId);
    }
    return { ok: true, certificate: record, scope };
  }
}
