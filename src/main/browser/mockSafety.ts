/**
 * mockSafety —— `mock_route` 未命中写保护策略、HTTP method 不符告警、
 * 规则遮蔽（shadowedBy）检测与脱敏环形记录叶子（S-2 P1）。
 */

import { L } from "../i18n";
import { redactUrlForTool } from "../util/urlRedact";
import type { MockRouteEntry } from "./mockRouteSpec";

export const MOCK_UNMATCHED_POLICIES = ["passthrough", "block-writes", "block-api"] as const;
export type MockUnmatchedPolicy = (typeof MOCK_UNMATCHED_POLICIES)[number];

export const MOCK_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export const MOCK_API_RESOURCE_TYPES = new Set(["xhr", "fetch"]);

export interface MockMethodMismatchRecord {
  ruleId: string;
  expectedMethod: string;
  actualMethod: string;
  url: string;
  ts: number;
}

export interface MockBlockedRequestRecord {
  method: string;
  url: string;
  resourceType: string;
  policy: MockUnmatchedPolicy;
  ts: number;
}

export interface MockShadowWarning {
  ruleId: string;
  shadowedBy: string;
  reason: string;
}

export interface ExpiredPageMockRecord {
  ruleId: string;
  urlPattern: string;
  scope: "page";
  expiredAt: number;
  reason: string;
}

/** 判定未命中任何 mock 规则的请求在给定策略下是否应当被本地阻断（fail-closed）而非透传真实后端。 */
export function shouldBlockUnmatchedRequest(
  policy: MockUnmatchedPolicy | undefined,
  method: string,
  resourceType: string,
): boolean {
  if (!policy || policy === "passthrough") return false;
  const upper = method.toUpperCase();
  // CORS OPTIONS 预检为浏览器自动发出的只读协商请求，阻断会直接连带掐断已 Mock 的跨域写接口
  if (upper === "OPTIONS") return false;
  if (policy === "block-writes") {
    return MOCK_WRITE_METHODS.has(upper);
  }
  if (policy === "block-api") {
    const rt = resourceType.toLowerCase();
    return MOCK_WRITE_METHODS.has(upper) || MOCK_API_RESOURCE_TYPES.has(rt);
  }
  return false;
}

/** 追加记录到有界环形缓冲（保留最新 max 条）。 */
export function recordBoundedRing<T>(list: T[] | undefined, item: T, max = 50): T[] {
  const next = list ? [...list, item] : [item];
  if (next.length > max) {
    next.splice(0, next.length - max);
  }
  return next;
}

/**
 * 扫描活跃候选中「URL 与 resourceType 兼容、仅 HTTP method 不符」的规则，
 * 以便即时在 `list_mocks` 与 `get_network` 中揭示配置偏差，避免静默打穿真实后端。
 */
export function findMethodMismatchRules(
  candidates: readonly MockRouteEntry[],
  url: URL,
  actualMethod: string,
  resourceType: string,
): MockMethodMismatchRecord[] {
  const upperMethod = actualMethod.toUpperCase();
  if (upperMethod === "OPTIONS") return [];
  const lowerRt = resourceType.toLowerCase();
  const cleanUrl = redactUrlForTool(url.href);
  const ts = Date.now();
  const out: MockMethodMismatchRecord[] = [];
  for (const entry of candidates) {
    if (!entry.active || !entry.enabled || entry.remainingTimes === 0) continue;
    const expected = entry.config.match.method;
    if (!expected || expected === upperMethod) continue;
    if (entry.config.match.resourceType && entry.config.match.resourceType !== lowerRt) continue;
    try {
      if (!entry.matcher(url)) continue;
    } catch {
      continue;
    }
    out.push({
      ruleId: entry.id,
      expectedMethod: expected,
      actualMethod: upperMethod,
      url: cleanUrl,
      ts,
    });
  }
  return out;
}

function sameHeaderMapSubset(
  broad: Record<string, string>,
  narrow: Record<string, string>,
): boolean {
  for (const [k, v] of Object.entries(broad)) {
    const found = Object.entries(narrow).find(([nk]) => nk.toLowerCase() === k.toLowerCase());
    if (!found || found[1] !== v) return false;
  }
  return true;
}

function patternSubsumes(winner: MockRouteEntry, lp: string): boolean {
  const wp = winner.urlPattern.trim();
  if (wp === lp || wp === "*" || wp === "**" || wp === "*/*") return true;
  if (wp.endsWith("*") && lp.startsWith(wp.slice(0, -1))) return true;
  const winnerIsAbsolute = /^https?:\/\//i.test(wp);
  const loserIsAbsolute = /^https?:\/\//i.test(lp);
  if (winnerIsAbsolute && !loserIsAbsolute) return false;
  if (!lp.includes("*")) {
    try {
      const probeUrl = loserIsAbsolute
        ? new URL(lp)
        : new URL(lp.startsWith("/") ? lp : `/${lp}`, "http://pattern.invalid");
      if (wp.endsWith("*") && !winnerIsAbsolute && !loserIsAbsolute) {
        const normPath = `${probeUrl.pathname}${probeUrl.search}`;
        if (normPath.startsWith(wp.slice(0, -1))) return true;
      }
      return winner.matcher(probeUrl);
    } catch {
      return false;
    }
  }
  return false;
}

/** 仅保留当前仍活跃（启用且 expectedMethod 未变更、尚未成功命中）的规则对应 method 不符告警。 */
export function filterActiveMethodMismatches(
  mismatches: readonly MockMethodMismatchRecord[] | undefined,
  entries: readonly MockRouteEntry[] | undefined,
): MockMethodMismatchRecord[] {
  if (!mismatches?.length || !entries?.length) return [];
  const expectedByRule = new Map<string, string | undefined>();
  for (const e of entries) {
    if (e.active !== false && e.enabled && e.hitCount === 0) {
      expectedByRule.set(e.id, e.config.match.method);
    }
  }
  return mismatches.filter(
    (m) => expectedByRule.has(m.ruleId) && expectedByRule.get(m.ruleId) === m.expectedMethod,
  );
}

function ruleSubsumes(winner: MockRouteEntry, loser: MockRouteEntry): boolean {
  if (winner.remainingTimes !== undefined) return false; // 有限次数规则（如 times=1 首轮 500 回退 200）不判永久遮蔽
  const scopeOverlap =
    winner.scope === "session" ||
    (loser.scope !== "session" && winner.page === loser.page);
  if (!scopeOverlap) return false;

  const lp = loser.urlPattern.trim();
  if (!patternSubsumes(winner, lp)) return false;

  const wm = winner.config.match;
  const lm = loser.config.match;
  if (wm.method && wm.method !== lm.method) return false;
  if (wm.resourceType && wm.resourceType !== lm.resourceType) return false;
  if (!sameHeaderMapSubset(wm.headers, lm.headers)) return false;
  if (wm.body !== undefined && wm.body !== lm.body) return false;
  if (wm.bodyContains !== undefined) {
    const inExact = typeof lm.body === "string" && lm.body.includes(wm.bodyContains);
    const inSub = typeof lm.bodyContains === "string" && lm.bodyContains.includes(wm.bodyContains);
    if (!inExact && !inSub) return false;
  }
  return true;
}

/** 按实际调度顺序检测会被高优先级/同级后注册无界规则永久遮蔽的规则。 */
export function detectShadowedMockRules(
  entries: readonly MockRouteEntry[],
  specificityOf: (entry: MockRouteEntry) => number,
): Map<string, MockShadowWarning> {
  const ordered = entries
    .map((entry, order) => ({
      entry,
      priority: entry.config.priority ?? 0,
      specificity: specificityOf(entry),
      order,
    }))
    .filter((item) => item.entry.active && item.entry.enabled && item.entry.remainingTimes !== 0)
    .sort((a, b) => b.priority - a.priority || b.specificity - a.specificity || b.order - a.order);

  const shadowed = new Map<string, MockShadowWarning>();
  for (let i = 0; i < ordered.length; i++) {
    const loser = ordered[i]!.entry;
    for (let j = 0; j < i; j++) {
      const winner = ordered[j]!.entry;
      if (!ruleSubsumes(winner, loser)) continue;
      shadowed.set(loser.id, {
        ruleId: loser.id,
        shadowedBy: winner.id,
        reason: L(
          `规则 ${loser.id} 被同 URL 更高优先级或同优先级后注册的无界规则 ${winner.id} 永久遮蔽`,
          `Rule ${loser.id} is permanently shadowed by higher-priority or later unbounded rule ${winner.id}`,
        ),
      });
      break;
    }
  }
  return shadowed;
}
