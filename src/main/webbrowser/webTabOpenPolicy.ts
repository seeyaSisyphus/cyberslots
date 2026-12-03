import type { WebTabOwner, WebViewState } from '@shared/webBrowser';

export interface WebOpenTabCandidate {
  id: string;
  owner: WebTabOwner;
  url: string;
  pendingUrl?: string;
  status: WebViewState['status'];
  frozen: boolean;
  dead: boolean;
  navSeq: number;
}

export type WebOpenPlan =
  | { kind: 'activate'; tabId: string; reload: boolean }
  | { kind: 'reuse-blank'; tabId: string }
  | { kind: 'new-tab' }
  | { kind: 'limit-reached'; limit: number };

/** URL 规范化用于同页签去重比对（对齐大小写与默认尾斜杠，保留 query/hash）。 */
export function canonicalOpenUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

/** 空白标签页 URL 判据（空串或 about:blank 及其内部变体）。 */
export function isBlankTabUrl(url: string): boolean {
  const u = url.trim().toLowerCase();
  return u === '' || u === 'about:blank' || u.startsWith('about:blank#');
}

function effectiveTabUrl(tab: WebOpenTabCandidate): string {
  if ((tab.status === 'loading' || tab.status === 'error') && tab.pendingUrl) {
    return tab.pendingUrl;
  }
  return tab.url || tab.pendingUrl || '';
}

function isReusableBlankTab(tab: WebOpenTabCandidate): boolean {
  return (
    tab.owner === 'user' &&
    !tab.dead &&
    tab.status === 'ready' &&
    tab.navSeq === 0 &&
    !tab.pendingUrl &&
    isBlankTabUrl(tab.url)
  );
}

/**
 * 规划程序化打开 URL（对话 / 终端 / 文件预览点击）在既有浏览器组里的落点：
 *  1. 已有同 URL 的用户页签 → 直接切换激活（不重复开；崩溃/失败页触发重试）
 *  2. 当前活动页签是未导航过的空白用户页签 → 原位复用
 *  3. 未达页签上限 → 新建页签并激活（绝不抢占既有页签或 agent 页签）
 *  4. 达到上限 → 返回 limit-reached，交由调用方提示用户（不静默覆盖）
 */
export function planWebOpen(
  tabs: readonly WebOpenTabCandidate[],
  activeTabId: string,
  targetUrl: string,
  tabLimit: number,
): WebOpenPlan {
  const targetCanon = canonicalOpenUrl(targetUrl);
  if (targetCanon) {
    const active = tabs.find((t) => t.id === activeTabId);
    const ordered = active ? [active, ...tabs.filter((t) => t.id !== activeTabId)] : tabs;
    for (const tab of ordered) {
      if (tab.owner !== 'user') continue;
      if (canonicalOpenUrl(effectiveTabUrl(tab)) !== targetCanon) continue;
      const reload = !tab.frozen && (tab.dead || tab.status === 'error');
      return { kind: 'activate', tabId: tab.id, reload };
    }
  }

  const active = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  if (active && isReusableBlankTab(active)) {
    return { kind: 'reuse-blank', tabId: active.id };
  }

  if (tabs.length >= tabLimit) {
    return { kind: 'limit-reached', limit: tabLimit };
  }

  return { kind: 'new-tab' };
}
