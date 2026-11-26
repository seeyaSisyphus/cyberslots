/**
 * BackgroundRail — 输入框上方「后台任务」状态横条（TopRails 同款）。
 *
 * 覆盖没有专属 rail 的长驻后台工作：引擎主动上报的跨引擎台账任务（omp RPC 等，
 * `background.tasks` 快照），以及从消息流派生的旧式后台卡（Monitor、后台 Bash、
 * 异步子代理）。Workflow / Tower 各由专属 rail 承载，两条数据源都刻意排除，避免双份横条。
 *
 * 交互心智（对齐 WorkflowRail）：只看不跳、零视口破坏。默认折叠为一行态势；
 * 展开列出当前所有任务，点击有正文锚点的定位到对应工具卡，无锚点的就地展开
 * 详情（progressText / lastEvent / exitCode）。右侧 EyeOff 手动隐藏，隐藏记忆
 * 按任务结构签名比对 —— 任务集合/状态真变化即自动重现。
 */
import { useEffect, useMemo, useState } from 'react';
import { Activity, Bot, Radar, TerminalSquare } from 'lucide-react';

import { fmtCost, fmtDurationShort, fmtTokens } from '@shared/format';
import {
  backgroundTaskSignature,
  isTerminalBackgroundTaskStatus,
  visibleBackgroundTasks,
  type BackgroundTaskKind,
  type BackgroundTaskView,
} from '@shared/backgroundTask';
import { deriveBackgroundTasks, isGenericBackgroundTask } from '@shared/backgroundRailState';
import {
  backgroundKindLabelKey,
  isActiveBackgroundItem,
  mergeAskReturnSignature,
  resolveBackgroundCountsState,
  selectPrimaryBackgroundItem,
} from '@shared/backgroundRailView';
import type { UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { showToast } from '../store/toastStore';
import { useXAgentStore } from '../store/xagentStore';
import { useT } from '../i18n';
import { CollapsibleGroup } from './CollapsibleGroup';
import {
  RailHeaderRow,
  RailHint,
  RailLeadIcon,
  RailMetrics,
  RailRow,
  RailTrail,
} from './railRow';

const NO_MESSAGES: UnifiedMessage[] = [];
const EMPTY_TASKS: BackgroundTaskView[] = [];

export interface BackgroundRailData {
  tasks: BackgroundTaskView[];
  signature: string;
  source: 'native' | 'derived' | 'counts';
  /** 计数兜底的在途数（alive 存活 + pending 待接续）：引擎只上报计数、无任务级
   *  明细时，rail 仍须可见 —— 输入框 placeholder 已按同一计数提示「后台任务运行中」。 */
  counts?: { alive: number; pending: number };
  /** `ask` 模式已就绪待手动回传的子代理结果数（host-owned）。 */
  askReturnCount?: number;
}

/** 在途任务每秒重算耗时；无任务时不挂定时器。激活瞬间先对一次表（长时间隐藏
 *  后 `now` 可能陈旧，不能拿旧时钟算首帧耗时）。 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/**
 * 会话级后台任务数据（rail 可见性 + 渲染的唯一真源）。
 *
 * 优先级：原生台账快照的可见任务（活跃 + 终态保留窗口）→ 消息流派生任务。
 * 每拍只推进一次 `now`、只做一次筛选/派生（旧实现每秒把 messages 全量扫两遍）。
 * 返回 null = 不渲染（无任务，或用户已按当前结构签名隐藏）。
 */
const bgMsgStableCache = new Map<string, UnifiedMessage[]>();

/** 有原生台账时直接返回 NO_MESSAGES；回落派生路径下忽略纯 text/thinking 增量，避免 TopRails 60Hz 重渲染。 */
function selectBackgroundStableMessages(
  messages: UnifiedMessage[] | undefined,
  hasNativeLedger: boolean,
  sessionId: string,
): UnifiedMessage[] {
  if (hasNativeLedger || !messages || messages.length === 0) {
    bgMsgStableCache.delete(sessionId);
    return NO_MESSAGES;
  }
  const prev = bgMsgStableCache.get(sessionId);
  if (prev === messages) return prev;
  if (prev && prev.length === messages.length) {
    let same = true;
    for (let i = 0; i < messages.length; i += 1) {
      const a = prev[i]!;
      const b = messages[i]!;
      if (a === b) continue;
      if ((a.kind === 'text' || a.kind === 'thinking') && a.kind === b.kind && a.id === b.id) continue;
      same = false;
      break;
    }
    if (same) return prev;
  }
  if (bgMsgStableCache.size >= 64 && !bgMsgStableCache.has(sessionId)) {
    const oldest = bgMsgStableCache.keys().next().value;
    if (oldest !== undefined) bgMsgStableCache.delete(oldest);
  }
  bgMsgStableCache.set(sessionId, messages);
  return messages;
}

export function useBackgroundRailData(sessionId: string): BackgroundRailData | null {
  const snapshot = useChatStore((s) => s.ui[sessionId]?.backgroundTasks);
  const hasNativeLedger = snapshot !== undefined && snapshot.structuralRevision > 0;
  const messages = useChatStore((s) =>
    selectBackgroundStableMessages(s.ui[sessionId]?.messages, hasNativeLedger, sessionId),
  );
  const bgPending = useChatStore((s) => s.ui[sessionId]?.bgPending);
  const dismissed = useChatStore((s) => s.ui[sessionId]?.backgroundRailDismissed);
  // 派生任务只为填 BackgroundTaskView 的结构字段，rail 不展示引擎。
  const engine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine ?? 'claude');
  // 是否挂每秒时钟：隐藏/无任务期间必须停表，否则 Composer 会空转重渲染。
  const [ticking, setTicking] = useState(false);
  const now = useNow(ticking);
  const askReturn = useXAgentStore((s) => s.askReturn[sessionId]);

  const baseData = useMemo<BackgroundRailData | null>(() => {
    // `now` 只作「每秒重算」的触发器；取时一律用渲染时的墙钟 —— 起表首帧的
    // `now` 还是上次激活时的旧值（可能早于任务 createdAt），直接用会闪一帧负耗时。
    const at = Date.now();
    const nativeAll = (snapshot?.tasks ?? EMPTY_TASKS).filter(isGenericBackgroundTask);
    const native = visibleBackgroundTasks(nativeAll, at);
    const countsState = resolveBackgroundCountsState({
      counts: bgPending,
      hasTaskLedger: snapshot !== undefined && snapshot.structuralRevision > 0,
      visibleItemCount: native.length,
    });
    if (native.length > 0) {
      return { tasks: native, signature: backgroundTaskSignature(nativeAll), source: 'native' };
    }
    // 计数兜底（契约 502）：**没有任务级台账**的引擎（claude / codex / opencode）
    // 只发 `background.status` 的 alive/pending 计数；后台命令也不一定产出
    // `content.background` 工具卡。旧实现只认任务级明细，于是输入框说「后台任务运行中」、
    // rail 却整条消失（2026-10-31 kimi 跑后台全量测试的实证）。计数与 placeholder 同源，
    // 必须同样可见 —— 但**只在台账缺席时**（台账存在时计数已由台账解释，见下）。
    // 注册表确实上报过任务（structuralRevision > 0）→ 以原生为准：可见列表为空就是
    // 「没有通用后台任务」，**绝不回落消息派生**（否则已 lost / 已终态的任务会被正文里
    // 那张 `content.background:true` 的卡重新派生为 running），也**不再出 counts-only
    // 行条** —— 台账里的任务可能全被专属 rail（workflow / 塔）去重过滤，此时再出一行
    // 不可展开的「运行中」就是与专属 rail 重复的死行（2026-11-04 dsh workflow 实证）。
    // 未上报过（claude/codex/opencode 等）才用消息派生 + 计数兜底。
    if (snapshot && snapshot.structuralRevision > 0) return null;
    const derived = deriveBackgroundTasks(messages, at, engine);
    if (derived.length === 0) {
      if (!countsState.countsOnly) return null;
      return {
        tasks: [],
        signature: countsState.countsSignature,
        source: 'counts',
        counts: countsState.counts,
      };
    }
    return { tasks: derived, signature: backgroundTaskSignature(derived), source: 'derived' };
  }, [snapshot, messages, bgPending, now, engine]);

  const data = useMemo<BackgroundRailData | null>(() => {
    if (!askReturn || askReturn.length === 0) return baseData;
    const signature = mergeAskReturnSignature(
      baseData?.signature ?? null,
      askReturn.map((task) => task.taskId).join(','),
    );
    if (!baseData) {
      return {
        tasks: [],
        signature,
        source: 'native',
        askReturnCount: askReturn.length,
      };
    }
    return {
      ...baseData,
      signature,
      askReturnCount: askReturn.length,
    };
  }, [baseData, askReturn]);

  const visible = data !== null && dismissed !== data.signature;
  useEffect(() => {
    setTicking(visible);
  }, [visible]);

  if (!visible) return null;
  return data;
}

function kindIcon(kind: BackgroundTaskKind): JSX.Element {
  switch (kind) {
    case 'monitor':
      return <Radar size={13} strokeWidth={2} />;
    case 'subagent':
      return <Bot size={13} strokeWidth={2} />;
    case 'shell':
    case 'terminal':
      return <TerminalSquare size={13} strokeWidth={2} />;
    default:
      return <Activity size={13} strokeWidth={2} />;
  }
}

/** 进行中耗时：引擎上报值可能停在最后一帧（阻塞工具期可零帧 12s+），桌面与主进程
 *  同一台机器、同一时钟，直接用 `now - startedAt` 外推；终态任务用最终值。 */
function elapsedOf(task: BackgroundTaskView, now: number): number | undefined {
  if (task.startedAt !== undefined && !isTerminalBackgroundTaskStatus(task.status)) {
    return Math.max(task.elapsedMs ?? 0, Math.max(0, now - task.startedAt));
  }
  return task.elapsedMs;
}

function kindLabel(kind: BackgroundTaskKind, t: ReturnType<typeof useT>): string {
  return t(backgroundKindLabelKey(kind));
}

function formatTaskDetailMeta(detail: BackgroundTaskView['detail'], currency: 'usd' | 'cny'): string | null {
  if (!detail) return null;
  const parts: string[] = [];
  if (detail.agentType) parts.push(detail.agentType);
  if (detail.model) parts.push(detail.model);
  if (detail.tokens !== undefined) parts.push(`${fmtTokens(detail.tokens)} tok`);
  if (detail.cost !== undefined) parts.push(fmtCost(detail.cost, currency));
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function BackgroundRail({
  sessionId,
  data,
}: {
  sessionId: string;
  data: BackgroundRailData;
}): JSX.Element | null {
  const t = useT();
  const dismissBackgroundRail = useChatStore((s) => s.dismissBackgroundRail);
  const currency = useChatStore((s) => s.settings?.displayCurrency ?? 'usd');
  const isDispatching = useXAgentStore((s) => Boolean(s.dispatching[sessionId]));
  const [open, setOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);

  const activeTasks = data.tasks.filter(isActiveBackgroundItem);
  const current = selectPrimaryBackgroundItem(data.tasks);

  // 计数兜底（source='counts'）：只有 alive/pending，没有可列的任务明细 ——
  // 行条仍要出现（与输入框 placeholder 同源），但不可展开（没有内容可展开）。
  const { countsTotal, countsOnly, askCount: askReturnCount, hasAskReturn } = resolveBackgroundCountsState({
    counts: data.counts,
    hasTaskLedger: false,
    visibleItemCount: data.tasks.length,
    askReturnCount: data.askReturnCount,
  });
  if (!current && !countsOnly && !hasAskReturn) return null;

  const expandable = data.tasks.length > 0;
  const runningCount = countsOnly ? countsTotal : activeTasks.length;
  const at = Date.now();
  const currentElapsed = current ? elapsedOf(current, at) : undefined;

  const locate = (messageId: string): void => {
    // 工具组只把首条 entry 的 id 挂在 data-msg-id；后台 Bash 常不是组首条，
    // 因此同时查 data-message-ids（MessageList 已补全整组 id）。
    const el = document.querySelector(
      `[data-msg-id="${messageId}"], [data-message-ids~="${messageId}"]`,
    );
    if (el instanceof HTMLElement) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };


  return (
    <div className="border-b border-line bg-bg-panel/60">
      <RailHeaderRow
        icon={<Activity size={13} strokeWidth={2} />}
        iconTone="text-accent"
        iconClassName="relative"
        title={t('bgRailTitle')}
        badge={
          runningCount > 1 ? (
            <span className="shrink-0 text-[11px] leading-[19px] tabular-nums text-ink-faint">
              ({runningCount})
            </span>
          ) : undefined
        }
        summary={
          countsOnly
            ? t('bgRailRunning')
            : !current && hasAskReturn
              ? t('xagentAskReturnReady', { n: askReturnCount })
              : current?.title
        }
        actions={
          hasAskReturn ? (
            <button
              type="button"
              data-xagent-return-btn
              disabled={isDispatching}
              onClick={(e) => {
                e.stopPropagation();
                void useXAgentStore
                  .getState()
                  .dispatchReturn(sessionId)
                  .then((res) => {
                    if (!res.dispatched && res.reason !== 'no_pending' && res.reason !== 'in_flight') {
                      showToast({ message: t('xagentAskReturnFailed'), kind: 'error' });
                    }
                  });
              }}
              className="inline-flex h-5 shrink-0 items-center rounded bg-accent/15 px-1.5 text-[11px] font-medium leading-none text-accent transition hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('xagentAskReturnBtn', { n: askReturnCount })}
            </button>
          ) : undefined
        }
        onClick={!expandable ? undefined : () => setOpen((v) => !v)}
        expanded={!expandable ? undefined : open}
        ariaLabel={!expandable ? undefined : open ? t('bgRailCollapse') : t('bgRailExpand')}
        trail={!expandable ? 'none' : 'chevron'}
        metrics={
          expandable && (current?.eventCount != null || currentElapsed != null) ? (
            <>
              {current?.eventCount != null && <span>{t('bgRailEvents', { n: current.eventCount })}</span>}
              {currentElapsed != null && <span>{fmtDurationShort(currentElapsed)}</span>}
            </>
          ) : undefined
        }
        dismiss={{ label: t('bgRailDismissHint'), onClick: () => dismissBackgroundRail(sessionId, data.signature) }}
      />

      <CollapsibleGroup expanded={expandable && open}>
        <div className="pb-1.5">
          {data.tasks.map((task) => {
            const messageId = task.link?.messageId;
            const detailOpen = detailId === task.id;
            const detailMeta = formatTaskDetailMeta(task.detail, currency);
            const hasDetail =
              detailMeta != null ||
              task.progressText != null ||
              task.lastEvent != null ||
              task.exitCode != null ||
              task.error != null;
            return (
              <div key={task.id}>
                <div className="group/task relative">
                  <RailRow
                    as="button"
                    onClick={() => {
                      if (messageId) {
                        locate(messageId);
                        return;
                      }
                      setDetailId((prev) => (prev === task.id ? null : task.id));
                    }}
                  >
                    <RailLeadIcon tone="text-accent/80">{kindIcon(task.kind)}</RailLeadIcon>
                    <span className="shrink-0 rounded border border-line bg-bg-panel px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-soft">
                      {kindLabel(task.kind, t)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px] leading-[18px] text-ink">{task.title}</span>
                    <RailMetrics>
                      {task.eventCount != null && <span>{t('bgRailEvents', { n: task.eventCount })}</span>}
                      {elapsedOf(task, at) != null && <span>{fmtDurationShort(elapsedOf(task, at)!)}</span>}
                    </RailMetrics>
                    <RailTrail />
                  </RailRow>
                </div>
                {!messageId && detailOpen && hasDetail && (
                  <RailHint className="space-y-0.5 pb-1 text-[11px] leading-[16px] text-ink-faint">
                    {detailMeta != null && <div className="break-words text-ink-soft">{detailMeta}</div>}
                    {task.progressText != null && <div className="break-words">{task.progressText}</div>}
                    {task.lastEvent != null && (
                      <div className="break-words font-mono text-[10.5px]">{task.lastEvent}</div>
                    )}
                    {task.exitCode != null && <div>{t('bgMonitorExitCode', { code: task.exitCode })}</div>}
                    {task.error != null && <div className="break-words text-err">{task.error}</div>}
                  </RailHint>
                )}
              </div>
            );
          })}
        </div>
      </CollapsibleGroup>
    </div>
  );
}

export default BackgroundRail;
