/**
 * swarmRail —— Antigravity 原生 Swarm（Live Board）行条的**双端唯一真源**：
 * 类型契约 / 可见性判定 / 关闭签名 / 态势汇总 / 成员状态映射。
 *
 * 平台无关纯逻辑（契约 202）：桌面 `SwarmRail` 与手机 `SwarmPill` 共用本模块，
 * 严禁在 `src/renderer` 或 `mobile/src` 重复编写判据（`scripts/check-reuse.mjs` R1/R2）。
 * 本模块不触碰任何 DOM / Node / `localStorage` —— 关闭记忆的持久化留在各端 store。
 */

import { stampLabel } from './dates';
import type { WorkflowAgentState } from './types';

export const SWARM_WORKER_PROFILE = 'swarm-worker';

export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';

export type SwarmMemberDisplayState = 'working' | 'done' | 'waiting' | 'stopped' | 'killed';

export interface SwarmMemberView {
  name: string;
  conversationId?: string;
  role: string;
  model?: string;
  workspaceMode?: string;
  state: SwarmMemberState;
  /** `monitor` / `narrator`（含 `-N` 替补）属守护辅助成员，不计入业务交付分母。 */
  auxiliary: boolean;
  /** 该成员是否已在消息板上发布 `[done]` 结项汇报。 */
  completed: boolean;
  killed: boolean;
  lastReadSeq?: number;
  lastPostSeq?: number;
  lastPostTime?: string;
  channels?: string[];
}

export interface SwarmPlanThreadView {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmPlanView {
  goalTitle?: string;
  goalLine?: string;
  tasks?: Record<string, string>;
  threads: SwarmPlanThreadView[];
}

export interface SwarmBoardPost {
  seq: number;
  agent: string;
  text: string;
  time?: string;
  kind?: string;
  channel?: string;
}

export type SwarmSnapshotStatus = 'ok' | 'not-initialized' | 'malformed' | 'unreadable';

export interface SwarmSnapshot {
  status: SwarmSnapshotStatus;
  title?: string;
  swarmId?: string;
  createdAt?: string;
  headSeq: number;
  postCount: number;
  /** Coordinator 已发 `[done]` 或全体业务成员均已结项/退役且无未读板消息。 */
  swarmDone: boolean;
  members: SwarmMemberView[];
  /** 最新若干条消息板摘要，供行条原地展开快速浏览；完整历史经 `SwarmBoardView` 按需读取。 */
  recentPosts: SwarmBoardPost[];
  plan?: SwarmPlanView;
  readAt: number;
}

export interface SwarmBoardView {
  ok: boolean;
  reason?: 'not-initialized' | 'malformed' | 'unreadable';
  title?: string;
  headSeq: number;
  posts: SwarmBoardPost[];
  omitted: number;
}

export interface SwarmWorkerCounts {
  /** 业务执行成员总数（剔除 `coordinator` 与 `monitor`/`narrator` 守护成员）。 */
  total: number;
  working: number;
  completed: number;
  waiting: number;
  stopped: number;
  killed: number;
  auxiliary: number;
}

export interface SwarmRailInput {
  snapshot?: SwarmSnapshot;
  /** 适配器实时在跑的 swarm 成员数（与快照层 `counts.working` 取较大值，防止落盘间隙漏报）。 */
  runningMembers?: number;
}

export type SwarmRailSummaryTone = 'err' | 'accent' | 'ok' | 'warn' | 'soft' | 'faint';

export type SwarmRailSummaryItem =
  | { readonly kind: 'running'; readonly n: number; readonly tone: 'accent' }
  | { readonly kind: 'stopped'; readonly n: number; readonly tone: 'warn' }
  | { readonly kind: 'allDone'; readonly n: number; readonly tone: 'ok' }
  | { readonly kind: 'progress'; readonly done: number; readonly total: number; readonly tone: 'soft' }
  | { readonly kind: 'ready'; readonly tone: 'faint' }
  | { readonly kind: 'posts'; readonly n: number; readonly tone: 'faint' };

export type SwarmRailSummaryKey =
  | 'swarmRailRunning'
  | 'swarmRailStopped'
  | 'swarmRailAllDone'
  | 'swarmRailProgress'
  | 'swarmRailReady'
  | 'swarmRailPosts';

export interface SwarmRailView {
  snapshot?: SwarmSnapshot;
  title?: string;
  runningMembers: number;
  counts: SwarmWorkerCounts;
  hasBoard: boolean;
  summary: readonly SwarmRailSummaryItem[];
  signature: string;
}

const AUXILIARY_MEMBER_RE = /^(?:monitor|narrator)(?:-\d+)?$/i;
// 仅在首段前缀（可选 `@name` / `#channel` 及冒号/逗号之后）识别 `[done]`（兼容 Markdown 包裹与中英文标点），避免指令句如 "post [done] when finished" 误触发结项。
const DONE_POST_RE =
  /^(?:(?:@[A-Za-z0-9_.-]+|#[A-Za-z0-9_.-]+)(?:[,，:：]\s*|\s+))*[*_`~]*\[done\][*_`~]*(?=$|[\s:：,，.!?！？])/i;
const SWARM_WAKEUP_RE = /^\[swarm\]\s+new board messages?\s+#(\d+)(?:\s*(?:\.{2,3}|-|–|to)\s*#?(\d+))?\b/i;

/** 识别 Swarm 协调者成员（按 `role` 或固定名 `coordinator` 归一，全仓唯一判据）。 */
export function isSwarmCoordinator(member: Pick<SwarmMemberView, 'name' | 'role'>): boolean {
  return member.role === 'coordinator' || member.name === 'coordinator';
}

/** 识别 `monitor` / `narrator`（及 `-2`, `-3` 替补）守护成员。 */
export function isSwarmAuxiliaryMember(name: string): boolean {
  return AUXILIARY_MEMBER_RE.test(name.trim());
}

/** 识别消息板上的 `[done]` 结项标记（兼容 `@coordinator [done] ...`、`@coordinator: [done] ...` 与 `[done] ...`）。 */
export function isSwarmDonePost(text: string): boolean {
  return DONE_POST_RE.test(text.trim());
}

/** 识别 agy 父会话收到的 `[swarm] new board message #N`（含 `#N...#M` 合并区间）唤醒短通知。 */
export function parseSwarmWakeupMessage(text: string): { seq: number; endSeq?: number } | undefined {
  const m = SWARM_WAKEUP_RE.exec(text.trim());
  if (!m?.[1]) return undefined;
  const seq = Number.parseInt(m[1], 10);
  if (!Number.isFinite(seq) || seq < 1) return undefined;
  const endRaw = m[2] ? Number.parseInt(m[2], 10) : undefined;
  const endSeq = endRaw !== undefined && Number.isFinite(endRaw) && endRaw >= seq ? endRaw : undefined;
  return endSeq !== undefined ? { seq, endSeq } : { seq };
}

export function countSwarmWorkers(snapshot: SwarmSnapshot | undefined): SwarmWorkerCounts {
  const c: SwarmWorkerCounts = {
    total: 0,
    working: 0,
    completed: 0,
    waiting: 0,
    stopped: 0,
    killed: 0,
    auxiliary: 0,
  };
  for (const m of snapshot?.members ?? []) {
    if (isSwarmCoordinator(m)) continue;
    if (m.auxiliary || isSwarmAuxiliaryMember(m.name)) {
      c.auxiliary += 1;
      continue;
    }
    c.total += 1;
    // 与 swarmMemberDisplayState 一致：各桶互斥，防止 retired（completed && killed）重复计数掩盖未完成成员。
    if (m.state === 'working') {
      c.working += 1;
    } else if (m.completed) {
      c.completed += 1;
    } else if (m.killed || m.state === 'killed') {
      c.killed += 1;
    } else if (m.state === 'stopped') {
      c.stopped += 1;
    } else {
      c.waiting += 1;
    }
  }
  return c;
}

/**
 * 行条可见性（未折入用户手动隐藏签名；隐藏在各端 store selector 层统一判定）。
 * 规则：当前会话已初始化 Swarm（有成员或消息，或磁盘存在损坏需提示，或实时层有在跑成员）即出现。
 */
export function swarmRailVisible(input: SwarmRailInput): boolean {
  const running = Math.max(0, input.runningMembers ?? 0);
  if (running > 0) return true;
  const s = input.snapshot;
  if (!s || s.status === 'not-initialized') return false;
  if (s.status !== 'ok') return true;
  return s.members.length > 0 || s.postCount > 0 || Boolean(s.title);
}

/**
 * Snooze 关闭签名 —— 同一态势保持隐藏；成员增减/状态变化、新消息上板或整组结项时自动重现。
 * 刻意不含 `readAt`，避免手动或后台静默重读把已隐藏的行条无故顶回。
 */
export function swarmRailSignature(input: SwarmRailInput): string {
  const s = input.snapshot;
  const running = Math.max(0, input.runningMembers ?? 0);
  const parts: string[] = [
    s?.status ?? 'no-snapshot',
    s?.title ?? '',
    s?.swarmDone ? 'done' : 'open',
    `head:${String(s?.headSeq ?? 0)}`,
    `posts:${String(s?.postCount ?? 0)}`,
  ];
  for (const m of s?.members ?? []) {
    parts.push(`${m.name}:${m.state}:${m.completed ? '1' : '0'}:${m.killed ? '1' : '0'}`);
  }
  parts.push(`live:${String(running)}`);
  return parts.join('|');
}

export function swarmRailSummary(input: {
  counts: SwarmWorkerCounts;
  runningMembers: number;
  postCount: number;
  swarmDone: boolean;
}): SwarmRailSummaryItem[] {
  const { counts, postCount, swarmDone } = input;
  const running = Math.max(counts.working, Math.max(0, input.runningMembers));
  const items: SwarmRailSummaryItem[] = [];

  if (running > 0) {
    items.push({ kind: 'running', n: running, tone: 'accent' });
  }
  if (counts.stopped > 0) {
    items.push({ kind: 'stopped', n: counts.stopped, tone: 'warn' });
  }

  if (counts.total > 0) {
    const effectiveDone = Math.min(counts.total, counts.completed + (swarmDone ? counts.waiting : 0));
    if (
      running === 0 &&
      counts.stopped === 0 &&
      counts.killed === 0 &&
      (swarmDone || counts.completed >= counts.total)
    ) {
      items.push({ kind: 'allDone', n: Math.max(counts.completed, effectiveDone), tone: 'ok' });
    } else {
      items.push({ kind: 'progress', done: counts.completed, total: counts.total, tone: 'soft' });
    }
  } else if (running === 0 && postCount === 0) {
    items.push({ kind: 'ready', tone: 'faint' });
  }

  if (postCount > 0) {
    items.push({ kind: 'posts', n: postCount, tone: 'faint' });
  }

  return items;
}

export function buildSwarmRailView(input: SwarmRailInput): SwarmRailView | null {
  if (!swarmRailVisible(input)) return null;
  const snapshot = input.snapshot;
  const counts = countSwarmWorkers(snapshot);
  const runningMembers = Math.max(counts.working, Math.max(0, input.runningMembers ?? 0));
  const hasBoard = snapshot?.status === 'ok' && (snapshot.members.length > 0 || snapshot.postCount > 0);
  return {
    snapshot,
    ...(snapshot?.title ? { title: snapshot.title } : {}),
    runningMembers,
    counts,
    hasBoard,
    summary: swarmRailSummary({
      counts,
      runningMembers,
      postCount: snapshot?.postCount ?? 0,
      swarmDone: snapshot?.swarmDone === true,
    }),
    signature: swarmRailSignature({ ...input, runningMembers }),
  };
}

export function formatSwarmSummaryItem(
  item: SwarmRailSummaryItem,
  t: (key: SwarmRailSummaryKey, params?: Record<string, string | number>) => string,
): string {
  switch (item.kind) {
    case 'running':
      return t('swarmRailRunning', { n: item.n });
    case 'stopped':
      return t('swarmRailStopped', { n: item.n });
    case 'allDone':
      return t('swarmRailAllDone', { n: item.n });
    case 'progress':
      return t('swarmRailProgress', { done: item.done, total: item.total });
    case 'ready':
      return t('swarmRailReady');
    case 'posts':
      return t('swarmRailPosts', { n: item.n });
  }
}

export type SwarmDegradeReason = 'malformed' | 'unreadable';

export function swarmDegradeReason(snapshot: SwarmSnapshot | undefined): SwarmDegradeReason | null {
  if (!snapshot || snapshot.status === 'ok' || snapshot.status === 'not-initialized') return null;
  return snapshot.status;
}

export function swarmDegradeKey(reason: SwarmDegradeReason): `swarmDegrade_${SwarmDegradeReason}` {
  return `swarmDegrade_${reason}`;
}

export function swarmMemberDisplayState(
  member: Pick<SwarmMemberView, 'role' | 'state' | 'completed' | 'killed'>,
): SwarmMemberDisplayState {
  if (member.killed || member.state === 'killed') return member.completed ? 'done' : 'killed';
  if (member.state === 'working') return 'working';
  if (member.completed) return 'done';
  if (member.state === 'stopped') return 'stopped';
  return 'waiting';
}

export function swarmMemberStateKey(
  state: SwarmMemberDisplayState,
): `swarmMemberState_${SwarmMemberDisplayState}` {
  return `swarmMemberState_${state}`;
}

export function swarmMemberTone(state: SwarmMemberDisplayState): SwarmRailSummaryTone {
  switch (state) {
    case 'working':
      return 'accent';
    case 'done':
      return 'ok';
    case 'stopped':
      return 'warn';
    case 'waiting':
      return 'soft';
    case 'killed':
      return 'faint';
  }
}

export function swarmMemberSymbol(state: SwarmMemberDisplayState): string {
  switch (state) {
    case 'working':
      return '●';
    case 'done':
      return '✓';
    case 'waiting':
      return '○';
    case 'stopped':
      return '■';
    case 'killed':
      return '✕';
  }
}

/** 成员角色标签：剔除引擎默认的裸 `'worker'` 字面量（防止中文界面残留英文 `worker`）。 */
export function swarmMemberRoleLabel(
  member: Pick<SwarmMemberView, 'name' | 'role' | 'auxiliary'>,
  labels: { coordinator: string; auxiliary: string },
): string {
  if (isSwarmCoordinator(member)) return labels.coordinator;
  if (member.auxiliary || isSwarmAuxiliaryMember(member.name)) return labels.auxiliary;
  const raw = member.role.trim();
  return raw && raw.toLowerCase() !== 'worker' ? raw : '';
}

/** 成员转录大窗/抽屉标题（`name` 或 `name — role`）。 */
export function formatSwarmMemberInspectLabel(member: Pick<SwarmMemberView, 'name' | 'role'>): string {
  const raw = member.role.trim();
  const customRole = raw && raw.toLowerCase() !== 'worker' && !isSwarmCoordinator(member) ? raw : '';
  return customRole ? `${member.name} — ${customRole}` : member.name;
}

/**
 * 成员状态 → 转录大窗顶栏 `WorkflowAgentState` 徽标（契约 343）：
 * 仅对确切运行/结项/强杀挂徽标；`waiting` / `stopped`（未结项）及未知态返回 `undefined`，绝不谎报「已完成」。
 */
export function swarmMemberWorkflowState(
  member: Pick<SwarmMemberView, 'state' | 'completed' | 'killed'> | undefined,
): WorkflowAgentState | undefined {
  if (!member) return undefined;
  if (member.state === 'working') return 'running';
  if (member.completed) return 'done';
  if (member.killed || member.state === 'killed') return 'cancelled';
  return undefined;
}

export function hasSwarmPlan(plan: SwarmPlanView | undefined): plan is SwarmPlanView {
  return Boolean(
    plan &&
      (plan.goalTitle ||
        plan.goalLine ||
        plan.threads.length > 0 ||
        Object.keys(plan.tasks ?? {}).length > 0),
  );
}

export function swarmPlanEntryCount(plan: SwarmPlanView): number {
  return plan.threads.length || Object.keys(plan.tasks ?? {}).length || 1;
}

export function fmtSwarmTime(iso: string | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? stampLabel(ts) : iso;
}

export function swarmPostPreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const SWARM_STATUS_SET = new Set<SwarmSnapshotStatus>(['ok', 'not-initialized', 'malformed', 'unreadable']);

/** 校验远程/IPC 回传的 SwarmSnapshot 基本形状（契约 75：坏包降级忽略，绝不拖垮 UI）。 */
export function isSwarmSnapshot(value: unknown): value is SwarmSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.status === 'string' &&
    SWARM_STATUS_SET.has(r.status as SwarmSnapshotStatus) &&
    typeof r.headSeq === 'number' &&
    Number.isFinite(r.headSeq) &&
    typeof r.postCount === 'number' &&
    Number.isFinite(r.postCount) &&
    typeof r.swarmDone === 'boolean' &&
    typeof r.readAt === 'number' &&
    Number.isFinite(r.readAt) &&
    Array.isArray(r.members) &&
    Array.isArray(r.recentPosts)
  );
}

/** 校验远程/IPC 回传的 SwarmBoardView 基本形状（契约 75）。 */
export function isSwarmBoardView(value: unknown): value is SwarmBoardView {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.ok === 'boolean' &&
    typeof r.headSeq === 'number' &&
    Number.isFinite(r.headSeq) &&
    typeof r.omitted === 'number' &&
    Number.isFinite(r.omitted) &&
    Array.isArray(r.posts)
  );
}

export function swarmBoardFailureKey(
  reason: SwarmBoardView['reason'],
): 'swarmDegrade_malformed' | 'swarmRailNoBoard' | 'swarmDegrade_unreadable' {
  if (reason === 'malformed') return 'swarmDegrade_malformed';
  if (reason === 'not-initialized') return 'swarmRailNoBoard';
  return 'swarmDegrade_unreadable';
}
