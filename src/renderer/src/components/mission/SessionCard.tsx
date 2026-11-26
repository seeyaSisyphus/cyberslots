/**
 * SessionCard — 总控制台看板卡片。一张卡 = 一个会话的完整驾驶舱：
 * 状态徽章、「正在做什么」实时行、plan 进度条、上下文占用环、费用角标、
 * Goal 预算条、permission/ask_user 卡面直批、错误一键重试、steer 迷你
 * 输入、停止/标记已读。所有操作都不必切入会话（IPC 本就按 sessionId 寻址）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CircleHelp,
  CornerDownLeft,
  FileDiff,
  Folder,
  FolderGit2,
  ListChecks,
  MessageSquarePlus,
  OctagonX,
  Pause,
  Play,
  RotateCcw,
  Target,
  Unplug,
} from 'lucide-react';

import type { GoalInfo, SessionMeta, UnifiedMessage } from '@shared/types';
import { cleanGoalObjective } from '@shared/goal';
import { isSessionTurnActive, NO_HOST_RACE, resolveSessionActivity } from '@shared/sessionActivity';
import { hasActiveBackgroundWork } from '@shared/toolPresentation';
import { useChatStore } from '../../store/chatStore';
import { useXAgentStore } from '../../store/xagentStore';
import { useT } from '../../i18n';
import { pathBaseName, sessionProjectKey, worktreeDisplayRoot } from '../../workspaceContext';
import { BrandSpinner } from '../brand';
import { EngineIcon } from '../EngineIcon';
import { RowIconSlot } from '../RowIconSlot';
import { fmtShort, splitPrefixEmoji, timeAgo } from '@shared/format';
import { Tip } from '../Tip';
import { WorkspaceFoldersTip } from '../Sidebar';
// ------------------------------------------------------------- helpers

/** 最后一条未应答的 permission/ask_user（卡面直批的数据源）。 */
export function findPendingRequest(
  messages: UnifiedMessage[] | undefined,
): Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if ((m.kind === 'permission' || m.kind === 'ask_user') && m.answeredOptionId === undefined) return m;
  }
  return null;
}

/** 默认批准项：第一个 allow 类选项（键盘流 a 键与卡面主按钮共用）。 */
export function defaultAllowOption(req: Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }>): string | undefined {
  return (req.options.find((o) => o.kind.startsWith('allow')) ?? req.options[0])?.optionId;
}

/** done 列成果摘要：最后一段正文的首两行。 */
function finalReply(messages: UnifiedMessage[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'text' && m.text.trim()) {
      return m.text.trim().split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 160);
    }
    if (m.kind === 'user') break; // 提问之后还没有产出
  }
  return null;
}

/** 被打断卡片「进行到哪一步」：从尾部找最近一次有内容的工具调用 / 回答 / 提问。 */
function lastStep(messages: UnifiedMessage[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'tool_call' && m.status !== 'canceled' && m.title.trim()) return m.title.trim().slice(0, 80);
    if (m.kind === 'text' && m.text.trim()) return m.text.trimStart().split('\n', 1)[0]!.slice(0, 80);
    if (m.kind === 'user' && m.text.trim()) return m.text.trimStart().split('\n', 1)[0]!.slice(0, 80);
  }
  return null;
}

function lastError(messages: UnifiedMessage[] | undefined): string | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'error') return m.message.split('\n', 1)[0]!.slice(0, 140);
    if (m.kind === 'user') break;
  }
  return null;
}
/** 错误卡双态分流守卫（契约：引擎失败 ≠ 回合失败）：
 *  尾扫消息流——最后一条 user 之前存在 turn_end（含 error 收尾，见
 *  messageFold：error/background 不产统计行、但「该提问已结案」不变）即
 *  「已应答」；只有「发出提问但从未收到任何 turn_end」才是真正的未应答
 *  回合，才允许重试提问。引擎启动/握手失败（reportRuntimeStartFailure）
 *  落的 error 消息前面恒有 turn_end（上一轮问答已完结）——此时点重试
 *  会把用户上一条提问原样再发一遍（重复提问事故根因），必须改为重连引擎。 */
export function hasUnansweredUserTurn(messages: UnifiedMessage[] | undefined): boolean {
  if (!messages) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.kind === 'turn_end') return false; // 该 user 之前已有回合收尾 → 已应答
    if (m.kind === 'user') return true; // 从尾部到该 user 之间无 turn_end → 未应答
  }
  return false;
}

/** 文件变更统计：聚合本会话 edit 类工具调用（去重路径 + 行数增减）。 */
function fileStats(messages: UnifiedMessage[] | undefined): { files: number; add: number; del: number } | null {
  if (!messages) return null;
  const paths = new Set<string>();
  let add = 0;
  let del = 0;
  for (const m of messages) {
    if (m.kind !== 'tool_call' || m.toolKind !== 'edit' || m.status !== 'completed') continue;
    for (const loc of m.locations ?? []) paths.add(loc);
    if (m.content?.diff?.path) paths.add(m.content.diff.path);
    add += m.content?.additions ?? 0;
    del += m.content?.deletions ?? 0;
  }
  if (paths.size === 0 && add === 0 && del === 0) return null;
  return { files: Math.max(paths.size, 1), add, del };
}

/** 最新 plan 的完成度（进度环数据源）。
 *
 *  **以最后一条 plan 为准**（含空表）：`entries: []` 是清空快照，必须收起进度环；
 *  倒扫跳过空 plan 会让更早的陈旧进度一直显示到下一次非空 plan（与主进程
 *  `digestPlan` 同口径）。 */
function planProgress(messages: UnifiedMessage[] | undefined): { done: number; total: number } | null {
  if (!messages) return null;
  const m = messages.findLast((x) => x.kind === 'plan');
  if (!m || m.entries.length === 0) return null;
  return { done: m.entries.filter((e) => e.status === 'completed').length, total: m.entries.length };
}

const STATUS_STYLE: Record<string, { dot: string; text: string }> = {
  // starting 只表示引擎启动，不属于对话进行中：静态金点 + 「正在启动」文字。
  starting: { dot: 'bg-accent', text: 'text-accent' },
  running: { dot: 'bg-accent animate-pulse', text: 'text-accent' },
  bgRunning: { dot: 'bg-accent', text: 'text-accent' },
  awaiting: { dot: 'bg-warn animate-pulse', text: 'text-warn' },
  interrupted: { dot: 'bg-warn', text: 'text-warn' },
  error: { dot: 'bg-err', text: 'text-err' },
  idle: { dot: 'bg-ok', text: 'text-ok' },
  // 已完成徽章不区分空闲与关闭态，避免引擎生命周期造成同文案异色。
  closed: { dot: 'bg-ok', text: 'text-ok' },
};

// -------------------------------------------------------------- sub-bits

/** 任务进度条：4px 细条 + n/m 标签，完成时变绿。 */
function PlanBar({ done, total }: { done: number; total: number }): JSX.Element {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const color = done >= total ? 'bg-ok' : 'bg-accent';
  return (
    <Tip content={`todo ${done}/${total}`}>
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-line">
        <span className={`block h-full rounded-full ${color} transition-[width] duration-500`} style={{ width: `${pct}%` }} />
      </span>
      <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">{done}/{total}</span>
    </span>
    </Tip>
  );
}

/** 上下文占用环：14px SVG 圆环，悬浮显示百分比。 */
function ContextRing({ used, size }: { used: number; size: number }): JSX.Element | null {
  if (!size) return null;
  const pct = Math.min(1, used / size);
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const color = pct >= 0.9 ? 'var(--err)' : pct >= 0.7 ? 'var(--warn)' : 'var(--ink-faint)';
  return (
    <Tip content={`Context ${Math.round(pct * 100)}%`}>
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        <svg width={14} height={14} viewBox="0 0 14 14" className="-rotate-90">
          <circle cx="7" cy="7" r={r} fill="none" stroke="var(--line)" strokeWidth="2" />
          <circle
            cx="7"
            cy="7"
            r={r}
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${c * pct} ${c}`}
            className="transition-[stroke-dasharray] duration-500"
          />
        </svg>
      </span>
    </Tip>
  );
}

// ------------------------------------------------------------------ card

export interface SessionCardProps {
  meta: SessionMeta;
  column: 'running' | 'inbox' | 'interrupted' | 'done';
  selected: boolean;
  /** done 列尾部卡片不水合（懒加载帽），其余列全水合。 */
  hydrate: boolean;
}

export default function SessionCard({ meta, column, selected, hydrate }: SessionCardProps): JSX.Element {
  const t = useT();
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const uiHydrated = useChatStore((s) => s.ui[meta.id]?.hydrated === true);
  const messages = useChatStore((s) => s.ui[meta.id]?.messages);
  const uiBgPending = useChatStore((s) => s.ui[meta.id]?.bgPending);
  const uiBgTasks = useChatStore((s) => s.ui[meta.id]?.backgroundTasks?.tasks);
  const uiUsage = useChatStore((s) => s.ui[meta.id]?.usage);
  const goal = useChatStore((s) => s.goals[meta.id]) as GoalInfo | undefined;
  const activity = useChatStore((s) => s.lastActivity[meta.id]);
  const queueLen = useChatStore((s) => s.queues[meta.id]?.length ?? 0);
  const cancelling = useChatStore((s) => !!s.cancelling[meta.id]);
  const sending = useChatStore((s) => !!s.sending[meta.id]);
  const workspaces = useChatStore((s) => s.settings?.workspaces);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState('');
  const [steerTip, setSteerTip] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [resuming, setResuming] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const tipTimer = useRef<ReturnType<typeof setTimeout>>();
  const pinHistory = useChatStore((s) => s.pinHistory);
  const unpinHistory = useChatStore((s) => s.unpinHistory);

  // 卡片挂载期间 pin 住历史。不能只靠「hydrated 后不卸载」：renderer LRU
  // 会把闲置历史卸下，一旦这里看到 hydrated 回退 false 就再次水合，
  // 形成 hydrate→evict→hydrate 抖动循环（总控台崩溃根因）。
  useEffect(() => {
    if (!hydrate) return;
    pinHistory(meta.id);
    return () => unpinHistory(meta.id);
  }, [hydrate, meta.id, pinHistory, unpinHistory]);

  // 懒水合：卡面直批/成果摘要都要读历史消息（只读拉取，不碰落盘）。
  useEffect(() => {
    if (hydrate && !uiHydrated) useChatStore.getState().hydrateSession(meta.id);
  }, [hydrate, uiHydrated, meta.id]);

  // 键盘流选中 → 滚入视野。
  useEffect(() => {
    if (selected) cardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selected]);

  useEffect(() => () => clearTimeout(tipTimer.current), []);
  useEffect(() => {
    const onSteer = (e: Event): void => {
      const ce = e as CustomEvent<{ sessionId: string }>;
      if (ce.detail?.sessionId === meta.id) setSteerOpen(true);
    };
    window.addEventListener('mc:steer', onSteer);
    return () => window.removeEventListener('mc:steer', onSteer);
  }, [meta.id]);


  const pending = useMemo(() => findPendingRequest(messages), [messages]);
  const plan = useMemo(() => planProgress(messages), [messages]);
  // 归属标识（workspace/project 名）：与侧栏 groupSessions 分组规则同源——
  // workspaceId 命中现有工作区 → 工作区名；否则（含孤儿 workspaceId）回退
  // 分组键末段目录名（worktree 会话 = 源仓库主工作区根，不显示检出目录名）；
  // 纯聊天会话无归属，不渲染该行。
  const origin = useMemo(() => {
    if (meta.chatMode !== 'work' || !meta.cwd) return null;
    const ws = meta.workspaceId ? workspaces?.find((w) => w.id === meta.workspaceId) : undefined;
    const key = sessionProjectKey(meta);
    return ws
      ? { name: ws.name, workspace: true, workspaceInfo: ws }
      : { name: pathBaseName(key), workspace: false };
  }, [meta, workspaces]);
  const err = meta.status === 'error' ? lastError(messages) : null;
  // 错误卡双态分流（hasUnansweredUserTurn 见上方注释）：未应答回合 → 重试提问；
  // 已应答/纯启动失败 → 只重连引擎（warmUp → ensureRuntime → startRuntime），
  // 绝不把上一条提问再发一遍。错误消息可能尚未入库（rendering 层 view 乐观
  // error 卡），守卫只看已水合消息流，天然容忍该竞态（倾向「重连」侧，安全）。
  const unanswered = hasUnansweredUserTurn(messages);
  const summary = column === 'done' ? finalReply(messages) : null;
  const stats = column === 'done' ? fileStats(messages) : null;
  const step = column === 'interrupted' ? lastStep(messages) : null;
  // 发送/主进程投递在途（消息已发出）属于真实对话在途。mainDispatching 覆盖
  // cron/赛马等主进程来源（无 sending 标记）。普通会话卡显式 NO_HOST_RACE：
  // 宿主赛马另有总控台条带，绝不把赛马当回合状态。
  const mainDispatching = useChatStore((s) => !!s.dispatching[meta.id]);
  const xagentActive = useXAgentStore((s) => !!s.parentSignals[meta.id]?.active);
  const sessionActivity = resolveSessionActivity({
    status: meta.status,
    sending,
    dispatching: mainDispatching,
    bgActive:
      hasActiveBackgroundWork(uiBgPending, uiBgTasks) || xagentActive,
    interrupted: Boolean(meta.interrupted),
    locked: meta.locked,
    hostRace: NO_HOST_RACE,
  });
  const { inFlight, conversationRunning, bgRunning, isInterrupted } = sessionActivity;
  // 仅「引擎还没进 running/awaiting、消息已发出」才把徽章显示成启动中；
  // 真实 running 的回合不受 inFlight 影响。
  const dispatchStarting =
    inFlight && (meta.status === 'idle' || meta.status === 'closed' || meta.status === 'starting');
  const showInterrupted = isInterrupted;
  const style = STATUS_STYLE[bgRunning ? 'bgRunning' : showInterrupted ? 'interrupted' : dispatchStarting ? 'starting' : meta.status] ?? STATUS_STYLE.idle!;
  // 对话进行中 = running / awaiting / 发送或主进程投递在途；starting 不在此列。
  // 停止/取消控制面：只认本体回合 + inFlight，绝不把后台任务或赛马当可取消回合。
  const live = isSessionTurnActive(meta.status) || inFlight;
  // 状态图标源：对话进行中用品牌三星动效；等待操作用黄问号；
  // starting 单独出现用静态金点，不表达「进行中」。
  const busyUi = conversationRunning;

  const showTip = (text: string): void => {
    setSteerTip(text);
    clearTimeout(tipTimer.current);
    tipTimer.current = setTimeout(() => setSteerTip(null), 2600);
  };

  const submitSteer = async (): Promise<void> => {
    const text = steerText.trim();
    if (!text) return;
    setSteerText('');
    setSteerOpen(false);
    const result = await useChatStore.getState().steerLive(meta.id, text);
    showTip(result === 'steered' ? t('mcSteered') : result === 'queued' ? t('mcQueuedTip') : t('mcSentTip'));
  };

  /** 被打断卡片一键续跑：直接往该会话发送续跑消息，留在总控台不切入会话。 */
  const resumeInterrupted = async (): Promise<void> => {
    if (resuming) return;
    setResuming(true);
    try {
      await useChatStore.getState().sendPromptTo(meta.id, t('mcInterruptedResumePrompt'));
      // 发送成功后主进程清 interrupted 标记并回推 patch，卡片自动移入「进行中」列。
    } catch {
      // 发送失败不弹错：卡片保留在「被打断」区块，按钮复位可重试。
    } finally {
      setResuming(false);
    }
  };

  /** 引擎重连（已应答错误态）：session:warm-up → 主进程 warmUp() →
   *  ensureRuntime()（adapter 为空时 startRuntime 重新 spawn+握手）。
   *  成功：session.status 事件回 idle，红卡消失；失败：错误事件再落新 error
   *  卡，按钮复位可再试。失败路径已由主进程捕获（warmUp 不抛），这里不再弹错。 */
  const restartEngine = async (): Promise<void> => {
    if (restarting) return;
    setRestarting(true);
    try {
      await window.cyberslots.sessionWarmUp(meta.id);
    } catch {
      // warmUp 主进程侧已吞错（错误经 session.status/error 事件呈现），此处静默。
    } finally {
      setRestarting(false);
    }
  };

  const statusLabel = bgRunning
    ? t('statusBgRunning')
    : showInterrupted
      ? t('interrupted')
      : meta.status === 'running'
        ? t('running')
        : meta.status === 'starting' || dispatchStarting
          ? t('startingEngine')
        : meta.status === 'awaiting'
          ? t('awaiting')
          : meta.status === 'error'
            ? t('failed')
            : t('statusDone');

  return (
    <div
      ref={cardRef}
      data-mc-card={meta.id}
      onClick={() => {
        // 总控台打开对话 = 导航：侧栏同步定位到该会话行。
        const cs = useChatStore.getState();
        cs.selectSession(meta.id);
        cs.requestSidebarReveal(meta.id);
      }}
      className={`group relative flex min-w-0 cursor-pointer flex-col rounded-xl border bg-bg-panel p-3 transition-all duration-200 hover:bg-bg-hover hover:shadow-md ${selected ? 'border-accent shadow-md ring-1 ring-accent/40' : 'border-line'
        }`}
    >
      {/* 头行：引擎 + 标题 + 状态 + 时间 */}
      <div className="flex items-center gap-2">
        <RowIconSlot>
          <EngineIcon engine={meta.engine} size={13} className="shrink-0 text-ink-soft" />
        </RowIconSlot>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{meta.title}</span>
        {/* 常规态右侧：未读点 + 状态指示 + 相对时间（hover/打开追加时淡出让位给操作胶囊） */}
        <div
          className={`flex shrink-0 items-center gap-1.5 transition-opacity duration-150 ${
            steerOpen
              ? 'pointer-events-none opacity-0'
              : 'group-hover:pointer-events-none group-hover:opacity-0 group-focus-within:pointer-events-none group-focus-within:opacity-0'
          }`}
        >
          {meta.unread && !showInterrupted && !bgRunning && !live && (
            <Tip content={t('unreadOnly')}>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
            </Tip>
          )}
          <span className={`flex shrink-0 items-center gap-1 text-[11px] ${style.text}`}>
            {/* 状态图标与左侧会话列表保持一致：执行中/后台挂起=品牌三星动效，
                等待操作=黄问号，其余状态=静态圆点（interrupted 优先走琥珀点）。 */}
            {bgRunning ? (
              <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
            ) : !showInterrupted && meta.status === 'awaiting' ? (
              <CircleHelp size={13} className="shrink-0 animate-pulse" />
            ) : !showInterrupted && busyUi ? (
              <BrandSpinner size={12} color="var(--accent)" className="shrink-0" />
            ) : (
              <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
            )}
            {statusLabel}
          </span>
          {/* done 列显示完成时刻（与列排序键一致），其余列显示最近活动。 */}
          <span className="shrink-0 text-[11px] tabular-nums text-ink-faint">
            {timeAgo(column === 'done' ? (meta.completedAt ?? meta.updatedAt) : meta.updatedAt, lang)}
          </span>
        </div>
      </div>

      {/* 操作行：右上角悬浮胶囊，hover 时平滑淡入置换，平时不占卡片高度 */}
      <div
        className={`absolute right-2.5 top-2.5 z-10 flex items-center gap-0.5 rounded-lg border border-line/60 bg-bg-panel/95 p-0.5 shadow-sm backdrop-blur-sm transition-opacity duration-150 ${
          steerOpen
            ? 'opacity-100'
            : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <Tip content={t('mcSteerTitle')}>
          <button
            onClick={() => setSteerOpen((v) => !v)}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition ${
              steerOpen ? 'bg-accent/15 text-accent' : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
            }`}
          >
            <MessageSquarePlus size={13} />
          </button>
        </Tip>
        {live && (
          <Tip content={cancelling ? t('stopping') : t('mcStop')}>
            <button
              disabled={cancelling}
              aria-label={cancelling ? t('stopping') : t('mcStop')}
              onClick={() => void useChatStore.getState().cancelSession(meta.id)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-err/15 hover:text-err disabled:opacity-40"
            >
              {cancelling ? <BrandSpinner size={12} color="var(--err)" /> : <OctagonX size={13} />}
            </button>
          </Tip>
        )}
        {(meta.unread || meta.interrupted) && (
          <Tip content={t('mcMarkRead')}>
            <button
              onClick={() => void useChatStore.getState().markSessionRead(meta.id)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <ListChecks size={13} />
            </button>
          </Tip>
        )}
      </div>

      {/* 归属行：workspace/project 小字标识（弱化一档墨色，truncate 截断，hover 见全路径）。
          固定紧贴标题行（mt-1），全卡片同一 y 偏移，列内扫读时纵向对齐。 */}
      {origin && (
        <div className="mt-1 flex">
          <Tip
            content={
              origin.workspace && origin.workspaceInfo ? (
                <WorkspaceFoldersTip workspace={origin.workspaceInfo} />
              ) : (
                worktreeDisplayRoot(meta.worktree, meta.cwd)
              )
            }
            side="bottom"
            align="start"
            maxWidth={origin.workspace ? 380 : undefined}
            interactive={Boolean(origin.workspace && origin.workspaceInfo)}
          >
            <div className="flex w-fit max-w-full items-baseline gap-1 text-[10.5px] text-ink-faint">
              {origin.workspace ? (
                <FolderGit2 size={10} className="shrink-0 self-center" />
              ) : (
                <Folder size={10} className="shrink-0 self-center" />
              )}
              <span className="min-w-0 truncate">{origin.name}</span>
            </div>
          </Tip>
        </div>
      )}

      {/* 「正在做什么」实时行（运行中 activity-text 双层流光——正文实色保 LCD 抗锯齿，
          ::after 高光层走 background-clip:text 遮罩；出错/完成列不显示避免噪音。
          前缀 emoji 独立渲染，避免 background-clip:text 遮罩将彩色 emoji 整体闪黑） */}
      {live && activity && (() => {
        const { emoji, text: actText } = splitPrefixEmoji(activity);
        const isStreaming = meta.status !== 'awaiting';
        return (
          <div className="mt-1.5 flex min-w-0 items-center text-[12px]">
            {emoji && <span className="mr-1 shrink-0 select-none">{emoji}</span>}
            <span
              className={`min-w-0 truncate ${isStreaming ? 'activity-text' : 'text-ink-soft'}`}
              data-text={actText}
            >
              {actText}
            </span>
          </div>
        );
      })()}

      {/* 被打断：一行「进行到哪一步」（实时活动缺失时从历史消息兜底取） */}
      {column === 'interrupted' && (activity ?? step) && (() => {
        const text = (activity ?? step)!;
        const { emoji, text: actText } = splitPrefixEmoji(text);
        return (
          <div className="mt-1.5 flex min-w-0 items-center text-[12px] text-ink-soft">
            {emoji && <span className="mr-1 shrink-0 select-none">{emoji}</span>}
            <span className="min-w-0 truncate">{actText}</span>
          </div>
        );
      })()}
      {/* 指标行：上下文占用环 · 任务进度条（主角）· 排队数 · 费用 */}
      {(plan || uiUsage || queueLen > 0) && (
        <div className="mt-2 flex items-center gap-2">
          {uiUsage && uiUsage.size > 0 && <ContextRing used={uiUsage.used} size={uiUsage.size} />}
          {plan && <PlanBar done={plan.done} total={plan.total} />}
          {queueLen > 0 && (
            <Tip content={t('mcQueueBadge')}>
            <span className="shrink-0 rounded bg-bg-hover px-1 text-[10.5px] tabular-nums text-ink-faint">
              +{queueLen}
            </span>
            </Tip>
          )}
        </div>
      )}

      {/* Goal 预算条：目标 + 暂停/续跑 + token 预算水位（契约 511 同轴中线对齐） */}
      {goal && (
        <div className="mt-2 flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <RowIconSlot>
              <Target size={13} className={`shrink-0 ${goal.status === 'paused' ? 'text-ink-faint' : 'text-accent'}`} />
            </RowIconSlot>
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-soft">{cleanGoalObjective(goal.objective)}</span>
            <Tip content={goal.status === 'paused' ? t('mcGoalResume') : t('mcGoalPause')}>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  void window.cyberslots.sessionGoalControl(meta.id, goal.status === 'paused' ? 'resume' : 'pause');
                }}
                className="shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-active hover:text-ink"
              >
                {goal.status === 'paused' ? <Play size={12} /> : <Pause size={12} />}
              </button>
            </Tip>
          </div>
          {goal.tokenBudget != null && goal.tokenBudget > 0 && (
            <div className="flex items-center gap-2 pl-[22px]">
              <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-line">
                <span
                  className="block h-full rounded-full bg-accent transition-[width] duration-500"
                  style={{ width: `${Math.min(100, (goal.tokensUsed / goal.tokenBudget) * 100)}%` }}
                />
              </span>
              <span className="shrink-0 text-[10px] tabular-nums text-ink-faint">
                {fmtShort(goal.tokensUsed, lang)}/{fmtShort(goal.tokenBudget, lang)}
              </span>
            </div>
          )}
        </div>
      )}

      {/* 待办直批：permission / ask_user 选项按钮直接放卡面 */}
      {pending && (
        <div className="mt-2 rounded-lg border border-warn/30 bg-warn/10 px-2.5 py-2" onClick={(e) => e.stopPropagation()}>
          <div className="line-clamp-2 pb-0.5 text-[12px] leading-normal text-ink">
            {pending.kind === 'permission' ? pending.title : pending.question}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {pending.options.slice(0, 4).map((o) => {
              const allow = o.kind.startsWith('allow');
              return (
                <button
                  key={o.optionId}
                  onClick={() => void useChatStore.getState().answerPermissionTo(meta.id, pending.requestId, o.optionId)}
                  className={`rounded-md px-2 py-0.5 text-[11.5px] transition ${allow
                      ? 'bg-accent text-white hover:opacity-85'
                      : 'border border-line bg-bg text-ink-soft hover:bg-bg-hover'
                    }`}
                >
                  {o.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 错误卡：错误首行 + 双态动作（未应答回合 → 重试提问；已应答/启动失败 → 重连引擎，
          绝不重复发送旧提问）。 */}
      {err && (
        <div className="mt-2 flex items-start gap-2 rounded-lg border border-err/30 bg-err/10 px-2.5 py-2" onClick={(e) => e.stopPropagation()}>
          <span className="line-clamp-2 min-w-0 flex-1 pb-0.5 text-[11.5px] leading-normal text-err">
            {err}
          </span>
          {unanswered ? (
            <button
              disabled={retrying}
              onClick={() => {
                setRetrying(true);
                void useChatStore
                  .getState()
                  .retryLast(meta.id)
                  .finally(() => setRetrying(false));
              }}
              className="flex shrink-0 items-center gap-1 rounded-md border border-err/40 px-2 py-0.5 text-[11.5px] text-err transition hover:bg-err/15 disabled:opacity-50"
            >
              {retrying ? <BrandSpinner size={11} color="var(--err)" /> : <RotateCcw size={11} />}
              {t('mcRetry')}
            </button>
          ) : (
            <button
              disabled={restarting}
              onClick={() => void restartEngine()}
              className="flex shrink-0 items-center gap-1 rounded-md border border-err/40 px-2 py-0.5 text-[11.5px] text-err transition hover:bg-err/15 disabled:opacity-50"
            >
              {restarting ? <BrandSpinner size={11} color="var(--err)" /> : <Unplug size={11} />}
              {t('mcReconnectEngine')}
            </button>
          )}
        </div>
      )}

      {/* 成果摘要（done 列）：最终回复首行 + 文件变更统计 */}
      {column === 'done' && (summary || stats) && (
        <div className="mt-2">
          {summary && (
            <div className="line-clamp-2 pb-0.5 text-[12px] leading-normal text-ink-soft">
              {summary}
            </div>
          )}
          {stats && (
            /* 【防破坏守卫——改好了之后不要动】：
             *  本行文件数图标（FileDiff 11px）与「+N / −N」增删行数必须使用 items-center 垂直居中对齐！
             *  【严禁改为 items-baseline】：第一项包含 FileDiff SVG 图标（嵌套 flex items-center 容器），
             *  在 Flexbox 规范下其合成基线会落在 SVG 底边；若外层使用 items-baseline，会导致后方普通
             *  文本基线与图标底边对齐，使加减数字相对图标整体下沉整整 2.00px，破坏单行水平对齐！
             *  items-center 下 DOM 盒坐标（y/bottom/h）100% 重合，墨迹中心绝对水平贯通（残差 ≤0.5px）。
             */
            <div className="mt-1 flex items-center gap-2 font-mono text-[11px] leading-none tabular-nums">
              <span className="flex items-center gap-1 font-sans text-ink-faint">
                <FileDiff size={11} />
                {stats.files}
              </span>
              {stats.add > 0 && <span className="text-ok">+{stats.add}</span>}
              {stats.del > 0 && <span className="text-err">−{stats.del}</span>}
            </div>
          )}
        </div>
      )}

      {/* steer 迷你输入（展开态） */}
      {steerOpen && (
        <div className="mt-2" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-1.5 rounded-lg border border-line bg-bg-input px-2 py-1 focus-within:border-accent/60">
            <input
              autoFocus
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitSteer();
                if (e.key === 'Escape') setSteerOpen(false);
              }}
              placeholder={t('mcSteerPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-faint"
            />
            <CornerDownLeft size={12} className="shrink-0 text-ink-faint" />
          </div>
        </div>
      )}
      {steerTip && <div className="mt-1 text-[11px] text-ok">{steerTip}</div>}

      {/* 被打断：一键续跑按钮（发送续跑消息，不离开总控台）；mt-auto 钉死在卡片底部，
          确保同排双卡内容高度不同时恢复按钮仍水平对齐。 */}
      {column === 'interrupted' && (
        <div className="mt-auto pt-2">
          <button
            disabled={resuming}
            onClick={(e) => {
              e.stopPropagation();
              void resumeInterrupted();
            }}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-warn/15 px-3 py-1.5 text-[11.5px] font-medium text-warn transition hover:bg-warn/25 disabled:opacity-60"
          >
            {resuming ? <BrandSpinner size={11} color="var(--warn)" /> : <Play size={11} />}
            {t('mcInterruptedResume')}
          </button>
        </div>
      )}

    </div>
  );
}
