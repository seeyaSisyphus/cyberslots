/**
 * browserActivityModel — 顶栏浏览器控制入口与「浏览器活动中心」的纯视图模型。
 *
 * 保持纯计算与无组件/store 副作用，便于展示组件零耦合复用及单测直接覆盖。
 */

import type {
  BrowserPanelState,
  BrowserSessionActivity,
  BrowserSessionActivityState,
  ComputerPanelState,
  SessionMeta,
} from '@shared/types';
import type { MsgKey } from '../../i18n';

type ControlStatusKind = BrowserPanelState['status'] | ComputerPanelState['status'];

export const CONTROL_STATUS_DOT_CLS: Record<ControlStatusKind, string> = {
  off: 'bg-ink-faint',
  starting: 'bg-warn',
  running: 'bg-ok',
  error: 'bg-err',
};

export const BROWSER_STATUS_LABEL_KEY: Record<BrowserPanelState['status'], MsgKey> = {
  off: 'browserStatusOff',
  starting: 'browserStatusStarting',
  running: 'browserStatusRunning',
  error: 'browserStatusError',
};

export const COMPUTER_STATUS_LABEL_KEY: Record<ComputerPanelState['status'], MsgKey> = {
  off: 'computerStatusOff',
  starting: 'computerStatusStarting',
  running: 'computerStatusRunning',
  error: 'computerStatusError',
};

export type BrowserBadgeTone = 'off' | 'error' | 'awaiting' | 'busy' | 'ready';

export interface BrowserBadgeSignal {
  tone: BrowserBadgeTone;
  sessionCount: number;
  awaitingCount: number;
  actingCount: number;
  errorCount: number;
}

const STATE_BUCKET_RANK: Record<BrowserSessionActivityState, number> = {
  awaiting: 0,
  error: 1,
  acting: 2,
  idle: 3,
};

const IDLE_COLLAPSE_THRESHOLD = 6;
const IDLE_HEAD_KEEP_WHEN_ALL_IDLE = 3;

/** 推导顶栏浏览器入口的单一最高优先级状态信号（服务异常 > 待确认 > 会话异常 > 执行中 > 就绪 > 关闭）。 */
export function deriveBrowserBadgeSignal(browser: BrowserPanelState): BrowserBadgeSignal {
  const sessions = browser.sessions ?? [];
  let awaitingCount = 0;
  let actingCount = 0;
  let errorCount = 0;
  for (const s of sessions) {
    if (s.state === 'awaiting') awaitingCount += 1;
    else if (s.state === 'acting') actingCount += 1;
    else if (s.state === 'error') errorCount += 1;
  }
  const effectiveActing = actingCount > 0 ? actingCount : browser.acting ? 1 : 0;

  let tone: BrowserBadgeTone;
  if (browser.status === 'error') tone = 'error';
  else if (awaitingCount > 0) tone = 'awaiting';
  else if (errorCount > 0) tone = 'error';
  else if (browser.status === 'starting' || effectiveActing > 0) tone = 'busy';
  else if (browser.status === 'running') tone = 'ready';
  else tone = 'off';

  return {
    tone,
    sessionCount: sessions.length,
    awaitingCount,
    actingCount: effectiveActing,
    errorCount,
  };
}

/**
 * 分桶排序 + 空闲折叠：
 * - 桶间按介入优先级（待确认 > 出错 > 操作中 > 空闲）；
 * - 桶内严格按 `order` 递增（会话首次进浏览器服务顺序），避免高频工具调用导致行上下跳动；
 * - 会话总数 > 6 且空闲项 ≥ 2 时折收空闲项，保证需人工关注的条目永驻首屏。
 */
export function partitionBrowserSessions(sessions: ReadonlyArray<BrowserSessionActivity>): {
  primary: BrowserSessionActivity[];
  collapsedIdle: BrowserSessionActivity[];
} {
  if (sessions.length === 0) return { primary: [], collapsedIdle: [] };
  const sorted = [...sessions].sort((a, b) => {
    const rankDiff = STATE_BUCKET_RANK[a.state] - STATE_BUCKET_RANK[b.state];
    return rankDiff !== 0 ? rankDiff : a.order - b.order;
  });

  if (sorted.length <= IDLE_COLLAPSE_THRESHOLD) {
    return { primary: sorted, collapsedIdle: [] };
  }

  const nonIdle = sorted.filter((s) => s.state !== 'idle');
  const idle = sorted.filter((s) => s.state === 'idle');
  if (idle.length < 2) {
    return { primary: sorted, collapsedIdle: [] };
  }
  if (nonIdle.length === 0) {
    return {
      primary: idle.slice(0, IDLE_HEAD_KEEP_WHEN_ALL_IDLE),
      collapsedIdle: idle.slice(IDLE_HEAD_KEEP_WHEN_ALL_IDLE),
    };
  }
  return { primary: nonIdle, collapsedIdle: idle };
}

/** 从原始 URL 安全提取域名/语义标签（无异常抛错）。 */
export function formatUrlHost(
  url: string | undefined,
  labels: { blankPage: string; localFile: string },
): string | undefined {
  const raw = url?.trim();
  if (!raw) return undefined;
  if (raw === 'about:blank') return labels.blankPage;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'file:') return labels.localFile;
    if (parsed.host) return parsed.host;
    return parsed.protocol.replace(/:$/, '') || raw;
  } catch {
    return raw;
  }
}

/** 将会话 ID 解析为可读标题（优先直接匹配会话标题，次之以宿主标题+来源标签拼接，最后回退短 id）。 */
export function resolveSessionDisplayName(
  sessions: ReadonlyArray<{ id: string; title?: string }>,
  sessionId: string | undefined,
  opts?: { hostSessionId?: string; hostLabel?: string },
): string | undefined {
  if (!sessionId) return undefined;
  const direct = sessions.find((m) => m.id === sessionId)?.title;
  if (direct) return direct;
  const hostId = opts?.hostSessionId;
  if (hostId) {
    const hostTitle = sessions.find((m) => m.id === hostId)?.title || hostId.slice(0, 8);
    const label = opts?.hostLabel?.trim();
    return label ? `${hostTitle} · ${label}` : hostTitle;
  }
  return sessionId.slice(0, 8);
}

/** 判断会话是否属于无独立内置浏览器的子会话（sidechat 分支或赛马选手）。 */
export function isBrowserSubsession(
  meta: Pick<SessionMeta, 'sidechat' | 'raceId'> | undefined,
): boolean {
  return Boolean(meta?.sidechat || meta?.raceId);
}
