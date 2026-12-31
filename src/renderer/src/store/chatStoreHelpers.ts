import { ABS_PATH_RE, filePathFromFileUrl, isPathInsideAnyRoot } from '@shared/localLinks';
import { rootAffinityOf, sessionRootsOf } from '@shared/sessionRoots';
import { subagentCapability } from '@shared/subagentCapabilities';
import { mergedSubagentRoles } from '@shared/subagentPresets';
import { isSidecarBlobRef, type DiffComment, type SessionMeta, type TurnRetryViewState, type UnifiedMessage } from '@shared/types';
import type { WebErrorReport } from '@shared/webBrowser';

import {
  panelPathEq,
  isPathSameOrUnder,
  isWindowsFlavorPath,
  rebaseCanonicalPath,
} from './rightPanelMemoryStore';
import { closeFileTabs, getOpenFiles } from '../components/workspace/workspaceTabs';
import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { removePendingMessage as removePendingMessageFromState } from './pendingMessages';
import { persistDismissMap } from './dismissMap';
import { bumpFileToolTick, messageMatchesFileTool } from './fileToolTick';
import { findPendingRequest, planProgress } from './sessionCardSummary';
import { isPagedSessionWindow, useSessionPageStore } from './chatStorePageState';
import { syncPlanVisibilityMap, type SyncPlanVisibilityOptions } from './chatStorePlanVisibility';
import { showToast } from './toastStore';
import type {
  ChatGetFn,
  ChatSetFn,
  ChatState,
  SessionFileResolution,
  SessionUiState,
  SubagentRow,
} from './chatStoreTypes';

export const emptyUi = (meta?: Pick<SessionMeta, 'permissionMode' | 'planMode'>): SessionUiState => ({
  messages: [],
  models: { current: '', available: [] },
  modes: { current: meta?.permissionMode ?? 'default', available: [], planMode: meta?.planMode === true },
  commands: [],
});

/** Seed the UI permission mode from persisted session metadata so the composer
 *  does not show "manual" before the first modes.update event arrives.
 *  planMode 同理补种（ui 未置真且 meta 为真时种入，不反向清除）。 */
export function seedMetaMode(ui: SessionUiState | undefined, meta: SessionMeta | undefined): SessionUiState {
  const base = ui ?? emptyUi(meta);
  if (!meta) return base;
  let modes = base.modes;
  if (modes.current === 'default' && meta.permissionMode !== 'default') modes = { ...modes, current: meta.permissionMode };
  if (!modes.planMode && meta.planMode) modes = { ...modes, planMode: true };
  return modes === base.modes ? base : { ...base, modes };
}

/** 手动关闭待办条的 localStorage 键（按会话 id 键控，重启保留）。 */
export const PLAN_DISMISS_KEY = 'cs.planDismissed';

/** 手动关闭行条的 localStorage 键（按会话 id 键控，重启保留）。 */
export const CHANGES_DISMISS_KEY = 'cs.changesDismissed';
export const SHADOW_DISMISS_KEY = 'cs.shadowRefusalDismissed';
/** 塔（Tower）行条的关闭记忆键（同构；签名含 mission 状态，塔推进即复活）。 */
export const TOWER_DISMISS_KEY = 'cs.towerDismissed';
/** Antigravity Swarm 行条的关闭记忆键（同构；签名含成员状态与板消息序号，有新进展即复活）。 */
export const SWARM_DISMISS_KEY = 'cs.swarmDismissed';

const swarmRefreshSeq = new Map<string, number>();

export function nextSwarmRefreshSeq(sessionId: string): number {
  const next = (swarmRefreshSeq.get(sessionId) ?? 0) + 1;
  swarmRefreshSeq.set(sessionId, next);
  return next;
}

export function currentSwarmRefreshSeq(sessionId: string): number | undefined {
  return swarmRefreshSeq.get(sessionId);
}

export function bumpSwarmRefreshSeq(sessionId: string): void {
  swarmRefreshSeq.set(sessionId, (swarmRefreshSeq.get(sessionId) ?? 0) + 1);
}

export function clearSwarmRefreshSeq(sessionId: string): void {
  swarmRefreshSeq.delete(sessionId);
}

export function clearSessionSwarmDismiss(set: ChatSetFn, get: ChatGetFn, sessionId: string): void {
  const cur = get().dismissedSwarm;
  if (!cur || !(sessionId in cur)) return;
  const next = { ...cur };
  delete next[sessionId];
  persistDismissMap(SWARM_DISMISS_KEY, next);
  set({ dismissedSwarm: next });
}
/** Workflow 行条的关闭记忆键（同构；签名含工作流态势，任一工作流有进展即复活）。 */
export const WORKFLOW_DISMISS_KEY = 'cs.workflowDismissed';

/** diff 行批注的 localStorage 键（按会话 id 键控；localStorage 大小有上限，
 *  仅保留 JSON 文本，长会话手动清理已发送批注即可）。 */
export const DIFF_COMMENTS_KEY = 'cs.diffComments.v1';

export function readDiffComments(): Record<string, DiffComment[]> {
  try {
    const raw = localStorage.getItem(DIFF_COMMENTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, DiffComment[]> = {};
    for (const [sessionId, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      const comments: DiffComment[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const c = item as Record<string, unknown>;
        if (typeof c.id !== 'string' || typeof c.path !== 'string' || typeof c.line !== 'number' || typeof c.body !== 'string') continue;
        comments.push({
          id: c.id,
          path: c.path,
          line: c.line,
          body: c.body,
          createdAt: typeof c.createdAt === 'number' ? c.createdAt : Date.now(),
          sentAt: typeof c.sentAt === 'number' ? c.sentAt : undefined,
        });
      }
      out[sessionId] = comments;
    }
    return out;
  } catch {
    return {};
  }
}

export function persistDiffComments(value: Record<string, DiffComment[]>): void {
  try {
    localStorage.setItem(DIFF_COMMENTS_KEY, JSON.stringify(value));
  } catch {
    // 存储不可用时静默降级 — 仅本次运行内生效。
  }
}

/** 路径归一：去掉尾部斜杠、Windows 分隔符折成正斜杠（大小写不动；POSIX 保留大小写）。
 *  store 与 WorkspacePanel 共用，避免判据两处各写一遍。 */
export function normPath(p: string): string {
  const stripped = p.replace(/[\\/]+$/, '');
  return isWindowsFlavorPath(p) || p.includes('\\') ? stripped.replace(/\\/g, '/') : stripped;
}

/** 路径等价口径（Windows 形态不区分大小写、POSIX 严格保留大小写）。 */
export function pathKeyEq(a: string, b: string): boolean {
  return panelPathEq(a, b);
}

/** p 是否等于 dir 或位于 dir 之下（前端路径前缀判定，不解析 `..`；POSIX 区分大小写）。 */
export function isSameOrUnder(p: string, dir: string): boolean {
  return isPathSameOrUnder(p, dir);
}

/** 把 p 从 oldDir 之下重定位到 newDir 之下；不命中返回 null（POSIX 严格区分大小写）。 */
export function rebasePath(p: string, oldDir: string, newDir: string, dir: boolean): string | null {
  return rebaseCanonicalPath(p, oldDir, newDir, dir);
}

/** 会话类 IPC 的兜底超时：主进程卡口偶发无回应时，不再让 UI 永久停留在 creating。
 *  超时按各自 catch 路径复位 creating 并提示用户重试（不吞正常错误）。
 *  正常 IPC 返回后逻辑与原实现一致；错误照常上抛给 UI 提示。 */
export const SESSION_IPC_TIMEOUT_MS = 60_000;

export async function withIpcTimeout<T>(p: Promise<T>, label: string, ms: number = SESSION_IPC_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(translate('ipcTimeout', { label }))), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 水合合并：主进程消息库是唯一权威，视图只是同一份折叠的展示侧。
 *
 * 规则（对应两类真实事故形态）：
 *  - 库中存在的 id：一律采用**库的副本** —— 视图可能持更旧的半截流式副本
 *    （引擎事件早于磁盘读取返回），不能反过来覆盖库；直接拼接还会把视图里
 *    位置更靠前的陈旧副本扰动全局次序。
 *  - 库中不存在的视图消息：`turnId === -1` 是渲染层本地构造的消息（发送在途的
 *    乐观气泡、goal 气泡、本地错误卡），尚未/永不落库，必须保留；其余（已盖了
 *    真实回合号、库里却没有）是主进程已截断/已删除的陈旧幽灵，必须丢弃。
 *    2026-09-23 实测：手机端回退后桌面视图仍留幽灵提问，用户点它回退即报
 *    「未找到该提问」（主进程 `undoToMessage` 按 id 找不到）。
 *  - 顺序 = 库顺序 + 保留的本地消息（乐观气泡只可能追加在尾部）。
 * dropped = 被丢弃的「库中已无」条数：>0 说明视图落后于库，但也可能是「刚
 * 落库、本次快照尚未包含」的在途消息（视图消息必来自库折叠的 ops，所以库中
 * 没有只可能是这两种），调用方据此补一次读取收口（见 hydrateSession）。
 */
export function mergeHydratedMessages(
  persisted: UnifiedMessage[],
  live: UnifiedMessage[],
): { messages: UnifiedMessage[]; dropped: number } {
  const persistedIds = new Set(persisted.map((m) => m.id));
  const keptLive = live.filter((m) => m.turnId === -1 && !persistedIds.has(m.id));
  const dropped = live.length - keptLive.length - live.filter((m) => persistedIds.has(m.id)).length;
  // 库空且视图全是本地消息时原样返回入参（新建会话首次水合，避免无谓重渲染）。
  if (persisted.length === 0 && keptLive.length === live.length) return { messages: live, dropped: 0 };
  return { messages: [...persisted, ...keptLive], dropped };
}

/** 跨端回退截断通知的视图应用（导出供测试直喂，与 applyEnvelope 同口径）。
 *
 *  视图无该会话：不凭空建条目（会话已删/从未打开）。
 *  **未水合的视图并非没有消息**：引擎事件经 mutateUi 照常进 ui.messages，只是
 *  还没拉过磁盘历史。旧实现在这里按 hydrated 直接 return，截断就永远落不到这
 *  份视图上 —— 另一端（手机）回退后，本端那条幽灵提问气泡一直留着，用户点它
 *  回退即得「未找到该提问」（2026-09-23 实测）。
 *  锚点不在视图（已截断 / 本端本地回退已自行截断）：幂等跳过。 */
export function applySessionMessagesTruncated(
  set: ChatSetFn,
  get: ChatGetFn,
  payload: { sessionId: string; messageId: string },
): void {
  const ui = get().ui[payload.sessionId];
  bumpSwarmRefreshSeq(payload.sessionId);
  clearSessionSwarmDismiss(set, get, payload.sessionId);
  const wasPaged = isPagedSessionWindow(payload.sessionId);
  useSessionPageStore.getState().clearSession(payload.sessionId);
  if (!ui) return;
  const idx = ui.messages.findIndex((m) => m.kind === 'user' && m.id === payload.messageId);
  // 回退 = 引擎会话被换新（主进程 close → 台账 reset）。即使本端视图里已找不到
  // 锚点（本端发起的回退已自行截断），也必须清掉后台任务台账与隐藏签名 ——
  // 否则旧引擎的幽灵任务会一直留在 rail 上，直到下一次新任务出现。
  let removedFileTool = false;
  mutateUi(set, payload.sessionId, (u) => {
    const truncated = idx >= 0 ? u.messages.slice(0, idx) : undefined;
    removedFileTool = idx >= 0 && u.messages.slice(idx).some(messageMatchesFileTool);
    return {
      ...u,
      backgroundTasks: undefined,
      backgroundRailDismissed: undefined,
      swarmSnapshot: undefined,
      ...(truncated !== undefined
        ? {
            messages: truncated,
            planProgress: planProgress(truncated),
            pendingRequest: findPendingRequest(truncated),
            cardSummary: undefined,
          }
        : {}),
    };
  });
  if (removedFileTool) bumpFileToolTick(payload.sessionId);
  // 若当前视图处于分页局部窗口且回退锚点位于已加载起始页之前（idx < 0），立刻重拉新尾页清理幽灵消息。
  if (idx < 0 && wasPaged && ui.hydrated) {
    void get().hydrateSessionPage(payload.sessionId, { direction: 'tail' }).catch(() => undefined);
  }
}

/** 本地回退后同步截断视图消息并按需推进 `fileToolTick`。 */
export function applyLocalUndoUi(set: ChatSetFn, sessionId: string, messageId: string): void {
  useSessionPageStore.getState().clearSession(sessionId);
  let removedFileTool = false;
  mutateUi(set, sessionId, (ui) => {
    const idx = ui.messages.findIndex((m) => m.kind === 'user' && m.id === messageId);
    if (idx < 0) return { ...ui, swarmSnapshot: undefined };
    removedFileTool = ui.messages.slice(idx).some(messageMatchesFileTool);
    return { ...ui, swarmSnapshot: undefined, messages: ui.messages.slice(0, idx) };
  });
  if (removedFileTool) bumpFileToolTick(sessionId);
}

/**
 * 主进程已就地改写赛马结果卡（人工放行的交付态翻案）→ 同步内存视图：
 * 按 id 原位替换该卡、按 `removedIds` 删除被去重的旧卡。
 *
 * **未水合的视图是 no-op**（同 `onSessionPlanImplemented` 范式）：视图里只有
 * 乐观残片，凭空插入会让卡片落在错误位置；后续水合自然带上权威版本。
 *
 * 为什么必须有这条回声：视图若停留在旧交付态，下一次 `turn.ended` 的 digest
 * 对账（`messagesDigest` 含 `text.length`）会判定分叉并强制重水合，把卡片翻回
 * 旧态 —— 那正是「人工放行后仍显示未交付」的活体复发路径。
 *
 * 导出供测试直喂（与 `applySessionMessagesTruncated` 同口径）。
 */
export function applyRaceResultPatched(
  set: ChatSetFn,
  get: ChatGetFn,
  payload: { sessionId: string; message: UnifiedMessage; removedIds?: string[] },
): void {
  const ui = get().ui[payload.sessionId];
  if (!ui?.hydrated) return;
  const drop = new Set(payload.removedIds ?? []);
  const hasTarget = ui.messages.some((m) => m.id === payload.message.id);
  if (!hasTarget && drop.size === 0) return;
  mutateUi(set, payload.sessionId, (u) => ({
    ...u,
    messages: u.messages
      .filter((m) => !drop.has(m.id))
      .map((m) => (m.id === payload.message.id ? payload.message : m)),
  }));
}

/** 右侧面板路径解析：绝对路径原样；相对路径优先按「根基名/...」亲和到对应
 *  工作区根（多根会话里 AI 常把目录基名写进引用），否则按 cwd 拼接。
 *  这是**同步兜底**；存在磁盘实体时由主进程按全部根解析（见 requestChangePreview）。 */
export function resolvePanelPath(roots: readonly string[], cwd: string, rawPath: string): string {
  if (ABS_PATH_RE.test(rawPath)) return rawPath;
  const sep = cwd.includes('\\') ? '\\' : '/';
  const affinity = rootAffinityOf(roots, rawPath);
  if (affinity) {
    const rel = affinity.rel.replace(/\//g, sep);
    return `${affinity.root.replace(/[\\/]+$/, '')}${sep}${rel}`;
  }
  const rel = rawPath.replace(/^\.?[\\/]+/, '').replace(/[\\/]+/g, sep);
  return `${cwd.replace(/[\\/]+$/, '')}${sep}${rel}`;
}

/** 一键反馈报错消息模板：header 恒英文（agent 面向），归属标注跟随界面语言。 */
export function buildWebErrorReportMessage(rep: WebErrorReport, zh: boolean): string {
  const tag = rep.ownership === 'local'
    ? (zh ? '（工程本地）' : ' (project-local)')
    : rep.ownership === 'env'
      ? (zh ? '（工程环境）' : ' (project environment)')
      : '';
  const L: string[] = ['Browser error report — investigate and fix', ''];
  L.push(`Page: ${rep.title || rep.url} — ${rep.url}${tag}`);
  L.push(`Viewport: ${rep.viewport.width}×${rep.viewport.height}`);
  if (rep.consoleErrors.length) {
    L.push('', `Console errors (latest ${rep.consoleErrors.length}):`, ...rep.consoleErrors.map((e) => `  - ${e}`));
  }
  if (rep.netErrors.length) {
    L.push('', `Network errors (latest ${rep.netErrors.length}):`, ...rep.netErrors.map((e) => `  - ${e}`));
  }
  return L.join('\n');
}

/** 向指定会话发一条系统公告：主进程 appendSystemText 落库 + noteAppended 回声
 *  进视图（渲染层不再本地插入、不再落盘）。
 *  **适用面**：只承载「会话事实/持久成果」类公告（赛马交付、额度自动切号、
 *  上下文降级披露等）。一次性的操作失败/回执属瞬态 UI 反馈，一律走
 *  `showToast`（契约 306），严禁经此落盘。 */
export function announceSystem(sessionId: string, text: string): void {
  // 主进程落库 + noteAppended 回声进视图；会话已删等拒绝静默（公告级，不打断调用方）。
  void window.cyberslots.sessionAppendNote(sessionId, text).catch(() => undefined);
}

export function isBusyStatus(status: SessionMeta['status'] | undefined): boolean {
  // starting 是引擎启动，不是对话回合在途：不进入回合计时忙碌判定。
  return status === 'running' || status === 'awaiting';
}

type PromptDispatchKind = 'prompt' | 'goal';

interface PromptDispatchTrack {
  nextId: number;
  inFlight: Set<number>;
  goalInFlight: Set<number>;
  clearedAtId: number;
  armed: boolean;
  armedGoal: boolean;
}

const promptDispatchTracks = new Map<string, PromptDispatchTrack>();
const goalDispatchAckedSessions = new Set<string>();

export function beginPromptDispatchEpoch(sessionId: string, kind: PromptDispatchKind = 'prompt'): number {
  let track = promptDispatchTracks.get(sessionId);
  if (!track) {
    track = { nextId: 0, inFlight: new Set(), goalInFlight: new Set(), clearedAtId: 0, armed: false, armedGoal: false };
    promptDispatchTracks.set(sessionId, track);
  }
  const id = ++track.nextId;
  track.inFlight.add(id);
  if (kind === 'goal') track.goalInFlight.add(id);
  return id;
}

export function clearPromptDispatchEpoch(sessionId: string): void {
  goalDispatchAckedSessions.delete(sessionId);
  const track = promptDispatchTracks.get(sessionId);
  if (!track) return;
  track.clearedAtId = track.nextId;
  track.armed = false;
  track.armedGoal = false;
  if (track.inFlight.size === 0) promptDispatchTracks.delete(sessionId);
}

/** 会话销毁/卸载时彻底摘除在途轨道，防止未结算 IPC 造成内存残留与迟到回写。 */
export function forgetPromptDispatchTrack(sessionId: string): void {
  promptDispatchTracks.delete(sessionId);
  goalDispatchAckedSessions.delete(sessionId);
}

export function clearAllPromptDispatchEpochsForTest(): void {
  promptDispatchTracks.clear();
  goalDispatchAckedSessions.clear();
}

export function hasPromptDispatchTrackForTest(sessionId: string): boolean {
  return promptDispatchTracks.has(sessionId);
}

export function isPromptDispatchEpochActive(sessionId: string, token: number): boolean {
  const track = promptDispatchTracks.get(sessionId);
  return Boolean(track && token > track.clearedAtId);
}

/** goal 的 setGoal 回执只代表目标已创建，引擎可稍后自起回合；此交接不由 dispatching(false) 收口。 */
export function hasGoalDispatchHandoff(sessionId: string): boolean {
  if (goalDispatchAckedSessions.has(sessionId)) return true;
  const track = promptDispatchTracks.get(sessionId);
  if (!track) return false;
  if (track.armedGoal) return true;
  for (const epoch of track.goalInFlight) {
    if (epoch > track.clearedAtId) return true;
  }
  return false;
}

export function clearDispatchAckRecord(
  record: Record<string, boolean> | undefined,
  sessionId: string,
): Record<string, boolean> | undefined {
  if (!record?.[sessionId]) return record;
  const next = { ...record };
  delete next[sessionId];
  return next;
}

export function applyPromptSendingStart(
  s: Pick<ChatState, 'sending'>,
  sessionId: string,
): Partial<ChatState> {
  // 不清除前序已点亮的 dispatchAcked：若当前直调随后失败而前序仍在等 running，交接闩仍需保留。
  return { sending: { ...s.sending, [sessionId]: true } };
}

export function applyPromptSendingEnd(
  s: Pick<ChatState, 'sessions' | 'sending' | 'dispatchAcked'>,
  sessionId: string,
  ack: 'dispatch' | undefined,
  dispatchSucceeded: boolean,
  dispatchEpoch: number,
  kind: PromptDispatchKind = 'prompt',
): Partial<ChatState> {
  const sessionAlive = s.sessions.some((m) => m.id === sessionId);
  const track = promptDispatchTracks.get(sessionId);
  if (track) {
    track.inFlight.delete(dispatchEpoch);
    track.goalInFlight.delete(dispatchEpoch);
    if (ack === 'dispatch' && dispatchSucceeded && dispatchEpoch > track.clearedAtId) {
      track.armed = true;
      if (kind === 'goal') track.armedGoal = true;
    }
    if (track.inFlight.size > 0) return {};
    const shouldArm = track.armed || Boolean(s.dispatchAcked?.[sessionId]);
    const shouldArmGoal = track.armedGoal;
    promptDispatchTracks.delete(sessionId);
    if (!sessionAlive && !(sessionId in s.sending) && !s.dispatchAcked?.[sessionId]) return {};
    const sending = { ...s.sending, [sessionId]: false };
    if (shouldArm) {
      if (shouldArmGoal && sessionAlive) goalDispatchAckedSessions.add(sessionId);
      return { sending, dispatchAcked: { ...s.dispatchAcked, [sessionId]: true } };
    }
    const nextAcked = clearDispatchAckRecord(s.dispatchAcked, sessionId);
    return nextAcked === s.dispatchAcked ? { sending } : { sending, dispatchAcked: nextAcked };
  }
  // 会话已被销毁清理且无残留 track：绝不在迟到 finally 中复活已删除会话的 sending/dispatchAcked 键。
  if (!sessionAlive && !(sessionId in s.sending) && !s.dispatchAcked?.[sessionId]) return {};
  const sending = { ...s.sending, [sessionId]: false };
  if (s.dispatchAcked?.[sessionId]) return { sending };
  const nextAcked = clearDispatchAckRecord(s.dispatchAcked, sessionId);
  return nextAcked === s.dispatchAcked ? { sending } : { sending, dispatchAcked: nextAcked };
}

/** 会话当前是否忙碌（含 sending/dispatching/dispatchAcked 在途）——本轮计时的跳变判定口径。 */
export function sessionTurnBusy(get: ChatGetFn, sessionId: string): boolean {
  if (isBusyStatus(get().sessions.find((m) => m.id === sessionId)?.status)) return true;
  return !!get().sending[sessionId] || !!get().dispatching[sessionId] || !!get().dispatchAcked?.[sessionId];
}

/** 空闲→对话忙碌跳变时盖章本轮起点；已忙碌（running/awaiting、steer 注入 /
 *  排队续发、sending/dispatching 在途）不重盖。starting 只是引擎启动、不算
 *  忙碌，待其推进到 running 时才盖章。调用方必须在置位 sending/dispatching /
 *  新状态**之前**调用，否则内部守卫看到的已是忙碌态、永远盖不上。 */
export function stampTurnStart(set: ChatSetFn, get: ChatGetFn, sessionId: string): void {
  if (sessionTurnBusy(get, sessionId)) return;
  mutateUi(set, sessionId, (ui) => ({ ...ui, turnStartedAt: Date.now() }));
}

/** 会话子代理角色行：capability 门控 + 全局角色表 ⊕ 会话覆盖合并。 */
export function selectSubagentRows(s: ChatState, sessionId: string): SubagentRow[] {
  const meta = s.sessions.find((m) => m.id === sessionId);
  if (!meta || subagentCapability(meta.engine)?.level === 'none') return [];
  const roles = mergedSubagentRoles(meta.engine, s.settings?.subagentRoles?.[meta.engine]);
  const cap = subagentCapability(meta.engine);
  const overrides = cap?.scope === 'global' ? {} : (meta.subagentOverrides?.[meta.engine] ?? {});
  return roles.map((role) => ({ ...role, effective: overrides[role.slug] ?? role.model }));
}

export function removePendingMessage(set: ChatSetFn, sessionId: string, messageId: string): void {
  set((s) => removePendingMessageFromState(s, sessionId, messageId));
}

/** 秒级量化更新 lastActivityAt：同一秒内复用原引用，让 mutateUi / mutateUiBatch 的
 *  `updated === prev` 短路真正命中（UI 心跳本就按秒展示）。 */
export function touchActivity(ui: SessionUiState, now: number): SessionUiState {
  if (ui.lastActivityAt && Math.floor(ui.lastActivityAt / 1000) === Math.floor(now / 1000)) {
    return ui;
  }
  return { ...ui, lastActivityAt: now };
}

/** 检查指定待审批/提问请求当前是否仍处于 bodyRef 延迟占位态（未水合全文与选项前严禁任何面直接应答引擎）。 */
export function isDeferredPendingDecision(
  ui: SessionUiState | undefined,
  requestId: string,
): boolean {
  if (!ui) return false;
  if (
    ui.pendingRequest &&
    ui.pendingRequest.requestId === requestId &&
    ui.pendingRequest.answeredOptionId === undefined &&
    isSidecarBlobRef(ui.pendingRequest.bodyRef)
  ) {
    return true;
  }
  for (let i = ui.messages.length - 1; i >= 0; i -= 1) {
    const m = ui.messages[i]!;
    if (
      (m.kind === 'permission' || m.kind === 'ask_user') &&
      m.requestId === requestId &&
      m.answeredOptionId === undefined
    ) {
      return isSidecarBlobRef(m.bodyRef);
    }
  }
  return false;
}

export function mutateUi(
  set: ChatSetFn,
  sessionId: string,
  fn: (ui: SessionUiState) => SessionUiState,
  planOpts?: SyncPlanVisibilityOptions,
): void {
  set((s) => {
    const prev = s.ui[sessionId];
    const updated = fn(prev ?? emptyUi());
    if (updated === prev) return s;
    const nextPlanVisibility =
      updated.messages !== prev?.messages
        ? syncPlanVisibilityMap(s.planVisibilityBySession, sessionId, prev?.messages, updated.messages, planOpts)
        : s.planVisibilityBySession;
    return nextPlanVisibility !== s.planVisibilityBySession
      ? { ui: { ...s.ui, [sessionId]: updated }, planVisibilityBySession: nextPlanVisibility }
      : { ui: { ...s.ui, [sessionId]: updated } };
  });
}

/** 批量合并多个会话的 `ui` 更新为单次 Zustand `set()` 广播：消除 16+ 路交错流式信封每条触发一次全树 selector 重算。 */
export function mutateUiBatch(
  set: ChatSetFn,
  updates: ReadonlyMap<string, (ui: SessionUiState) => SessionUiState>,
): void {
  if (updates.size === 0) return;
  set((s) => {
    let nextUi: Record<string, SessionUiState> | undefined;
    let nextPlanVisibility = s.planVisibilityBySession;
    for (const [sessionId, fn] of updates) {
      const prev = s.ui[sessionId];
      const base = prev ?? emptyUi();
      const updated = fn(base);
      if (updated === prev) continue;
      if (!nextUi) nextUi = { ...s.ui };
      nextUi[sessionId] = updated;
      if (updated.messages !== prev?.messages) {
        nextPlanVisibility = syncPlanVisibilityMap(nextPlanVisibility, sessionId, prev?.messages, updated.messages);
      }
    }
    if (!nextUi) return s;
    return nextPlanVisibility !== s.planVisibilityBySession
      ? { ui: nextUi, planVisibilityBySession: nextPlanVisibility }
      : { ui: nextUi };
  });
}

/** 默认标题哨兵：主进程按当前语言建会话（新会话 / New chat），两种都视为未命名。 */
export function isDefaultTitle(title: string | undefined): boolean {
  return title === '新会话' || title === 'New chat';
}

/** 首条消息自动命名：设置为 AI 生成时等 AI 标题回来一次性落名（不先落
 *  截取式，避免「哨兵→截取→AI」两跳闪烁），失败/未配置回退截取式；
 *  未开 AI 则立即落截取式标题（侧栏不空窗）。期间用户手动改名（标题离开
 *  哨兵）则放弃，绝不阻塞发送链路。 */
export function autoTitleSession(get: ChatGetFn, set: ChatSetFn, sessionId: string, sourceText: string, fallback: string): void {
  const rename = (title: string): void => {
    void window.cyberslots.sessionRename(sessionId, title);
    set((s) => ({ sessions: s.sessions.map((m) => (m.id === sessionId ? { ...m, title } : m)) }));
  };
  const startTitle = get().sessions.find((s) => s.id === sessionId)?.title;
  const applyFallback = (): void => {
    const cur = get().sessions.find((s) => s.id === sessionId);
    if (cur && cur.title === startTitle && fallback !== startTitle) rename(fallback);
  };
  if (get().settings?.titleGen?.mode !== 'ai' || !sourceText.trim() || !startTitle) {
    rename(fallback);
    return;
  }
  void window.cyberslots.titleGenerate(sourceText)
    .then((ai) => {
      const cur = get().sessions.find((s) => s.id === sessionId);
      if (!cur || cur.title !== startTitle) return; // 期间已被改名 / 会话已删
      if (ai) rename(ai);
      else applyFallback();
    })
    .catch(applyFallback);
}

/** 活动时刷新该会话自身的 updatedAt — 与主进程 SessionManager 同规则：
 *  只刷本体，不沿祖先链物理改写父级（父卡片显示自身真实活动时间）。
 *  排序期的家族冒泡（computeFamilyTimestamps，侧栏/总控台）负责让有新进展
 *  的分支所在整棵树浮到顶层。导出供单测。 */
export function bumpSessionUpdatedAt(sessions: SessionMeta[], sessionId: string): SessionMeta[] {
  const now = Date.now();
  let found = false;
  const next = sessions.map((m) => {
    if (m.id !== sessionId) return m;
    found = true;
    return { ...m, updatedAt: now };
  });
  return found ? next : sessions;
}

/** 台账广播与本地快照是否等价（订阅侧去重判据；导出供单测）。
 *
 *  **不能只比 id + updatedAt**：主进程对展示态变更（改名/归档/置顶/锁定/未读/
 *  上下文窗口…）按规则不刷新 updatedAt（`touch` 只给真实回合活动，见
 *  SessionManager.touch 注释），只比时间戳会把这类广播误判成「内容未变」整表
 *  丢弃 —— 手机端 AI 自动命名的标题在桌面端永远不生效，直到下一次无关活动把
 *  updatedAt 顶起来（2026-10-17 报障：手机端标题已更新、PC 仍显示「新会话」）。
 *  逐字段比较（广播已剥 contextSeed 等大字段，成本可忽略）；嵌套对象按值比较。 */
export function sessionMetasEqual(prev: readonly SessionMeta[], next: readonly SessionMeta[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (!a || !b || !metaFieldsEqual(a, b)) return false;
  }
  return true;
}

/** SessionMeta 逐字段等价：基本类型严格比较，嵌套对象/数组按值（JSON）比较。
 *  JSON 口径的边界：嵌套对象里 `undefined` 值 vs 缺键、`NaN`/`Infinity`→null、
 *  `Date`→ISO 串、`Map`/`Set`→`{}` 会被判相等。当前 SessionMeta 的嵌套字段只有
 *  字符串/数字/布尔（worktree / subagentOverrides / capabilities / cronRail /
 *  interrupted / workspaceRoots），构造侧恒带同一组键，不会产生这些形态；
 *  将来若引入 Date/Map/NaN，必须改成按类型递归比较，否则会静默丢广播。 */
function metaFieldsEqual(a: SessionMeta, b: SessionMeta): boolean {
  const ka = Object.keys(a) as (keyof SessionMeta)[];
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    const va = a[k];
    const vb = b[k];
    if (Object.is(va, vb)) continue;
    if (typeof va !== 'object' || va === null || typeof vb !== 'object' || vb === null) return false;
    if (JSON.stringify(va) !== JSON.stringify(vb)) return false;
  }
  return true;
}

/** 会话级思考档 override 的内存水合兜底（导出供单测）。
 *
 *  渲染层只在「启动恢复 / 本机新建 / 本机 fork / 切引擎 / setEffort /
 *  session.meta patch」这几条路径写 `efforts`；手机远控新建或 fork 出来的会话
 *  不经过它们，内存里没有 override → 思考档控件回落到引擎回推档（与落盘 SSOT
 *  `meta.effort` 打架；omp 分支 explicit=true，发送时还会把兜底档当"用户选择"
 *  显式下发给引擎）。这里按 meta.effort 补齐缺失条目，已存在条目一律不覆盖
 *  （本机用户刚选的档优先）。
 *
 *  语义边界：用户显式清档（setSessionEffort(null)）会同时清掉主进程的
 *  meta.effort，因此「meta.effort 有值而内存无条目」只可能是未水合。
 *  返回值在无需变更时保持原引用，避免无谓的订阅者重渲染。 */
export function seedEffortsFromMetas(
  efforts: Record<string, string>,
  sessions: readonly SessionMeta[],
): Record<string, string> {
  let next = efforts;
  for (const m of sessions) {
    if (!m.effort || next[m.id]) continue;
    if (next === efforts) next = { ...efforts };
    next[m.id] = m.effort;
  }
  return next;
}

/** 错误回合的未读抑制判定（turn.ended 分支用）：仅当确实存在进行中的
 *  重试链（waiting/running）才抑制未读角标；无条目（不可重试的终态错误、
 *  重试被禁用）与 exhausted 都照常点亮，与主进程 turnRetries.has 口径一致。 */
export function turnErrorRetryInFlight(stopReason: string, retry: TurnRetryViewState | undefined): boolean {
  return stopReason === 'error' && !!retry && retry.phase !== 'exhausted';
}

/** 解析 RightDock 面板信号应落到的宿主会话 id：sidechat 分支活在父会话的
 *  RightDock tab 里，自身没有独立的 files / changes / web 面板；若父会话仍在
 *  台账内则返回 parentId，否则回退原 sessionId。 */
export function resolveRightDockHostSessionId(
  sessions: readonly SessionMeta[] | undefined,
  sessionId: string,
): string {
  const meta = sessions?.find((m) => m.id === sessionId);
  if (meta?.sidechat && meta.parentId && sessions?.some((m) => m.id === meta.parentId)) {
    return meta.parentId;
  }
  return sessionId;
}

/** 校验 sidechat 分支及其宿主会话是否均仍在台账中（异步等待后用于防关闭竞态）。 */
export function isSidechatRouteAlive(
  sessions: readonly SessionMeta[] | undefined,
  sideSessionId: string,
  expectedParentId?: string,
): boolean {
  const meta = sessions?.find((m) => m.id === sideSessionId);
  if (!meta?.sidechat) return false;
  const parentId = expectedParentId ?? meta.parentId;
  return Boolean(parentId && sessions?.some((m) => m.id === parentId));
}

/** 收集会话台账中除指定会话外其余存活会话的工作区根集合。 */
function collectRemainingRoots(remainingSessions: readonly SessionMeta[]): string[] {
  const keptRoots: string[] = [];
  for (const s of remainingSessions) {
    for (const r of sessionRootsOf(s)) keptRoots.push(r);
  }
  return keptRoots;
}

/** 严格判断路径是否仅归属已删除会话（在删除根内，且不在任何存活会话根内；绝不启用引擎产物放行）。 */
function isPathOwnedOnlyByDeleted(
  path: string,
  deletedRoots: readonly string[],
  keptRoots: readonly string[],
): boolean {
  return (
    deletedRoots.length > 0 &&
    isPathInsideAnyRoot(path, deletedRoots) &&
    !isPathInsideAnyRoot(path, keptRoots)
  );
}

/**
 * 收集已删除 sidechat 分支「独占」的工作区根（排除被存活根包含或反向包含存活根的路径）。
 * 用于判断分支独占 worktree 在销毁后哪些路径不再受任何存活会话引用。
 */
export function collectDeletedSidechatUniqueRoots(
  deletedMeta: SessionMeta,
  remainingSessions: readonly SessionMeta[],
): string[] {
  if (!deletedMeta.sidechat) return [];
  const deletedRoots = sessionRootsOf(deletedMeta);
  if (deletedRoots.length === 0) return [];
  const keptRoots = collectRemainingRoots(remainingSessions);
  return deletedRoots.filter(
    (r) => !isPathInsideAnyRoot(r, keptRoots) && !keptRoots.some((kr) => isPathInsideAnyRoot(kr, [r])),
  );
}

/** 关闭宿主 webViews 中仅归属已删除分支的本地 `file://` 页签（严格根匹配，保留其它网页与受管产物）。 */
export function closeBranchFileWebTabs(
  hostSessionId: string,
  tabs: readonly { id: string; url?: string }[] | undefined,
  deletedRoots: readonly string[],
  keptRoots: readonly string[] = [],
): void {
  if (!tabs?.length || deletedRoots.length === 0) return;
  const webTabClose = typeof window !== 'undefined' ? window.cyberslots?.webTabClose : undefined;
  if (typeof webTabClose !== 'function') return;
  for (const tab of tabs) {
    if (!tab.url) continue;
    const localPath = filePathFromFileUrl(tab.url);
    if (localPath && isPathOwnedOnlyByDeleted(localPath, deletedRoots, keptRoots)) {
      void webTabClose(hostSessionId, tab.id);
    }
  }
}

/**
 * 清理已删除 sidechat 分支在宿主 RightDock 留下的悬空信号/预览/查看快照/网页页签。
 * 统一服务本地 deleteSession 与远端/主进程广播的 onSessionMetasChanged 两条删除路径。
 */
export function cleanupDeletedSidechatHostArtifacts(
  state: Pick<ChatState, 'pendingFilePreview' | 'workspaceViews' | 'filePreviewViews' | 'webViews'>,
  deletedMeta: SessionMeta,
  remainingSessions: readonly SessionMeta[],
): {
  pendingFilePreview?: ChatState['pendingFilePreview'];
  workspaceViews?: ChatState['workspaceViews'];
  filePreviewViews?: ChatState['filePreviewViews'];
} {
  if (!deletedMeta.sidechat || !deletedMeta.parentId) return {};
  const parentId = deletedMeta.parentId;
  const deletedRoots = sessionRootsOf(deletedMeta);
  const keptRoots = collectRemainingRoots(remainingSessions);
  const out: {
    pendingFilePreview?: ChatState['pendingFilePreview'];
    workspaceViews?: ChatState['workspaceViews'];
    filePreviewViews?: ChatState['filePreviewViews'];
  } = {};

  const pending = state.pendingFilePreview[parentId];
  if (pending && isPathOwnedOnlyByDeleted(pending.path, deletedRoots, keptRoots)) {
    out.pendingFilePreview = { ...state.pendingFilePreview, [parentId]: undefined };
  }

  const parentView = state.workspaceViews[parentId];
  const openFiles = getOpenFiles(parentView);
  const removedOpenPaths = openFiles
    .filter(
      (f) =>
        f.sourceSessionId === deletedMeta.id &&
        isPathOwnedOnlyByDeleted(f.path, deletedRoots, keptRoots),
    )
    .map((f) => f.path);
  if (removedOpenPaths.length > 0 && parentView) {
    out.workspaceViews = {
      ...state.workspaceViews,
      [parentId]: closeFileTabs(parentView, removedOpenPaths),
    };
  }

  const parentSnapshots = state.filePreviewViews[parentId];
  if (parentSnapshots && deletedRoots.length > 0) {
    let changed = false;
    const keptSnapshots: Record<string, (typeof parentSnapshots)[string]> = {};
    for (const [filePath, snap] of Object.entries(parentSnapshots)) {
      if (isPathOwnedOnlyByDeleted(filePath, deletedRoots, keptRoots)) {
        changed = true;
      } else if (snap !== undefined) {
        keptSnapshots[filePath] = snap;
      }
    }
    if (changed) {
      out.filePreviewViews = {
        ...state.filePreviewViews,
        [parentId]: Object.keys(keptSnapshots).length > 0 ? keptSnapshots : undefined,
      };
    }
  }

  if (deletedRoots.length > 0) {
    closeBranchFileWebTabs(parentId, state.webViews[parentId]?.tabs, deletedRoots, keptRoots);
  }
  return out;
}

/** 统一文件链接/路径解析失败的瞬态 Toast 提示（放入 helpers 避免 store ↔ linkActions 循环依赖）。 */
export function reportFileResolutionFailure(sessionId: string | undefined, result: SessionFileResolution): void {
  if (result.ok) return;
  const text =
    result.reason === 'not-work'
      ? translate('fileLinkNotWorkMode')
      : result.reason === 'outside-workspace'
        ? translate('fileLinkOutsideWorkspace', { path: result.rawPath })
        : result.reason === 'not-found'
          ? translate('fileLinkNotFound', { path: result.rawPath })
          : result.reason === 'no-session'
            ? translate('fileLinkNoSession')
            : translate('fileLinkResolveFailed', { msg: result.detail ?? result.rawPath });
  rlog.warn('file-link', text, { sessionId, reason: result.reason });
  showToast({ message: text, kind: 'warn' });
}

/** 文件链接动作共用的工作区文件解析：校验会话 / work 模式 / 工作区边界，
 *  再交给主进程 fsResolve 在**全部会话根**上定位（不是只认 active cwd）。
 *  失败返回结构化原因而不是静默 return。 */
export async function resolveSessionFileFromSessions(
  sessions: readonly SessionMeta[],
  sessionId: string,
  rawPath: string,
): Promise<SessionFileResolution> {
  const meta = sessions.find((m) => m.id === sessionId);
  if (!meta) return { ok: false, reason: 'no-session', sessionId, rawPath };
  if (meta.chatMode !== 'work') return { ok: false, reason: 'not-work', sessionId, rawPath };
  const clean = rawPath.trim();
  const roots = sessionRootsOf(meta);
  if (ABS_PATH_RE.test(clean) && !isPathInsideAnyRoot(clean, roots, true)) {
    return { ok: false, reason: 'outside-workspace', sessionId, rawPath: clean };
  }
  try {
    const bridge = window.cyberslots;
    if (!bridge || typeof bridge.fsResolve !== 'function') {
      if (ABS_PATH_RE.test(clean)) return { ok: true, path: clean, meta };
      return { ok: false, reason: 'resolve-failed', sessionId, rawPath: clean, detail: 'fsResolve unavailable' };
    }
    const path = await bridge.fsResolve(sessionId, clean);
    if (!path) return { ok: false, reason: 'not-found', sessionId, rawPath: clean };
    return { ok: true, path, meta };
  } catch (err) {
    return { ok: false, reason: 'resolve-failed', sessionId, rawPath: clean, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 判定指定会话的右侧面板是否处于放大聚焦态（纯会话级状态，绝不跨会话共享）。 */
export function isSessionDockFocused(
  dockFocusBySession: Readonly<Record<string, boolean>> | undefined,
  sessionId: string | null | undefined,
): boolean {
  return Boolean(sessionId && dockFocusBySession?.[sessionId]);
}

/** 当前前景会话是否正因右侧面板放大而自动接管侧栏折叠态：
 *  显式收起面板（open === false）时释放侧栏、重新展开时自动接管；
 *  独立组件测试未写 rightPanels[id]（undefined）时仍视为挂载中的面板。 */
export function isActiveDockFocusTakingSidebar(
  state: Pick<ChatState, 'activeSessionId' | 'dockFocusBySession' | 'rightPanels'>,
): boolean {
  const id = state.activeSessionId;
  if (!id || !state.dockFocusBySession?.[id]) return false;
  return state.rightPanels?.[id]?.open !== false;
}

/** 计算 activeSessionId / dockFocusBySession / rightPanels 变更后的侧栏自动收起与恢复补丁。 */
export function resolveDockFocusSidebarPatch(
  prev: Pick<ChatState, 'activeSessionId' | 'dockFocusBySession' | 'rightPanels' | 'sidebarCollapsed' | 'dockFocusSidebar'>,
  next: Pick<ChatState, 'activeSessionId' | 'dockFocusBySession' | 'rightPanels'>,
): Partial<Pick<ChatState, 'sidebarCollapsed' | 'dockFocusSidebar'>> {
  const wasTaking = isActiveDockFocusTakingSidebar(prev);
  const willTake = isActiveDockFocusTakingSidebar(next);
  if (wasTaking === willTake) return {};
  if (willTake) {
    return {
      dockFocusSidebar: prev.sidebarCollapsed,
      sidebarCollapsed: true,
    };
  }
  return {
    dockFocusSidebar: null,
    ...(prev.dockFocusSidebar === null ? {} : { sidebarCollapsed: prev.dockFocusSidebar }),
  };
}
